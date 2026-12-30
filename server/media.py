"""Private photo and voice evidence storage with byte and checksum verification.

Pure Python stdlib module using SQLite for durable metadata/links and a private
server-local object directory under ``server/runtime/media`` by default.
Never returns local filesystem paths or internal object keys in receipts.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
import struct
import tempfile
from typing import Any
import unicodedata

DEFAULT_STORAGE_ROOT = Path(__file__).resolve().parent / "runtime" / "media"
DEFAULT_MAX_PHOTO_BYTES = 15 * 1024 * 1024
DEFAULT_MAX_VOICE_BYTES = 25 * 1024 * 1024

_MEDIA_SCHEMA = """
CREATE TABLE IF NOT EXISTS media_objects (
    media_id TEXT PRIMARY KEY NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    content_type TEXT NOT NULL,
    media_kind TEXT NOT NULL CHECK (media_kind IN ('photo', 'voice')),
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    owner_unit_id TEXT NOT NULL,
    owner_tenancy_id TEXT NOT NULL,
    owner_inspection_id TEXT NOT NULL,
    room TEXT NOT NULL DEFAULT '',
    observation_date TEXT,
    captured_at TEXT,
    initial_item_ids_json TEXT NOT NULL,
    verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS media_links (
    media_id TEXT NOT NULL REFERENCES media_objects(media_id),
    inspection_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    observation_date TEXT,
    PRIMARY KEY (media_id, inspection_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_media_objects_inspection
    ON media_objects (owner_inspection_id, observation_date, created_at);
CREATE INDEX IF NOT EXISTS idx_media_links_item
    ON media_links (inspection_id, item_id);
"""

_URI_PREFIXES = ("file:", "http:", "https:", "content:", "data:", "blob:", "javascript:", "mailto:", "tel:")
_HEX_CHARS = frozenset("0123456789abcdef")

_CONTENT_TYPE_ALIASES = {
    "image/jpg": "image/jpeg",
    "audio/m4a": "audio/mp4",
    "audio/x-m4a": "audio/mp4",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/mp3": "audio/mpeg",
}

_FORMAT_SPECS: dict[str, tuple[str, str]] = {
    "image/jpeg": ("photo", ".jpg"),
    "image/png": ("photo", ".png"),
    "image/webp": ("photo", ".webp"),
    "image/heic": ("photo", ".heic"),
    "image/heif": ("photo", ".heif"),
    "audio/mp4": ("voice", ".m4a"),
    "audio/wav": ("voice", ".wav"),
    "audio/webm": ("voice", ".webm"),
    "audio/ogg": ("voice", ".ogg"),
    "audio/mpeg": ("voice", ".mp3"),
    "audio/aac": ("voice", ".aac"),
}

_HEIF_BRANDS = frozenset(
    {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"hevm", b"hevs", b"mif1", b"msf1"}
)
_AUDIO_MP4_BRANDS = frozenset({b"M4A ", b"M4B ", b"mp41", b"mp42", b"isom", b"iso2", b"mp4a"})
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_PNG_IEND = b"\x00\x00\x00\x00IEND\xaeB`\x82"
_WEBM_EBML = b"\x1a\x45\xdf\xa3"


class MediaError(ValueError):
    """Structured error carrying HTTP status and field context for API adapters."""

    def __init__(
        self,
        message: str,
        *,
        status: int = 422,
        media_id: str | None = None,
        field: str | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.media_id = media_id
        self.field = field

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"error": self.message}
        if self.media_id is not None:
            payload["mediaId"] = self.media_id
        if self.field is not None:
            payload["field"] = self.field
        return payload


def initialize(db: sqlite3.Connection) -> None:
    """Install media metadata and link tables on an idle connection."""
    if db.in_transaction:
        raise RuntimeError("Initialize media tables outside a transaction")
    db.executescript(_MEDIA_SCHEMA)


@contextmanager
def _write_transaction(db: sqlite3.Connection):
    if db.in_transaction:
        raise RuntimeError("Modify media records on an idle connection")
    previous_fk = db.execute("PRAGMA foreign_keys").fetchone()[0]
    if not previous_fk:
        db.execute("PRAGMA foreign_keys = ON")
    try:
        db.execute("BEGIN IMMEDIATE")
        try:
            yield
            db.execute("COMMIT")
        finally:
            if db.in_transaction:
                db.execute("ROLLBACK")
    finally:
        if not previous_fk and not db.in_transaction:
            db.execute("PRAGMA foreign_keys = OFF")


def _validate_opaque_id(value: Any, *, field: str, media_id: str | None = None) -> str:
    if not isinstance(value, str) or not value:
        raise MediaError(f"{field} must be a non-empty string", status=422, media_id=media_id, field=field)
    if any(ch.isspace() or unicodedata.category(ch) in ("Cc", "Cf", "Cs") for ch in value):
        raise MediaError(
            f"{field} cannot contain whitespace, control, or invisible format characters",
            status=422,
            media_id=media_id,
            field=field,
        )
    if (
        value in (".", "..")
        or "/" in value
        or "\\" in value
        or "://" in value
        or value.lower().startswith(_URI_PREFIXES)
    ):
        raise MediaError(
            f"{field} must be an opaque ID, not a path or URL",
            status=422,
            media_id=media_id,
            field=field,
        )
    return value


def _validate_owner(owner: Any, *, media_id: str | None = None) -> dict[str, str]:
    if not isinstance(owner, Mapping):
        raise MediaError("owner must be a mapping", status=422, media_id=media_id, field="owner")
    required = ("unitId", "tenancyId", "inspectionId")
    extra = set(owner.keys()) - set(required)
    if extra:
        raise MediaError("Unknown owner field", status=422, media_id=media_id, field="owner")
    return {
        key: _validate_opaque_id(owner.get(key), field=f"owner.{key}", media_id=media_id)
        for key in required
    }


def _validate_id_list(
    values: Iterable[str] | None,
    *,
    field: str = "itemIds",
    media_id: str | None = None,
) -> list[str]:
    if values is None:
        return []
    if isinstance(values, (str, bytes, Mapping)) or not isinstance(values, Iterable):
        raise MediaError(f"{field} must be a list of ID strings", status=422, media_id=media_id, field=field)
    seen: set[str] = set()
    result: list[str] = []
    for entry in values:
        valid = _validate_opaque_id(entry, field=field, media_id=media_id)
        if valid in seen:
            raise MediaError(f"Duplicate ID {valid!r} in {field}", status=422, media_id=media_id, field=field)
        seen.add(valid)
        result.append(valid)
    return result


def _validate_text(value: Any, *, field: str, media_id: str | None = None) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise MediaError(f"{field} must be a string or null", status=422, media_id=media_id, field=field)
    return value


def _validate_date(value: Any, *, media_id: str | None = None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise MediaError(
            "observationDate must be YYYY-MM-DD or null",
            status=422,
            media_id=media_id,
            field="observationDate",
        )
    try:
        if date.fromisoformat(value).isoformat() != value:
            raise ValueError
    except ValueError:
        raise MediaError(
            "observationDate must be YYYY-MM-DD or null",
            status=422,
            media_id=media_id,
            field="observationDate",
        ) from None
    return value


def _validate_utc_instant(value: Any, *, media_id: str | None = None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value or any(ch.isspace() for ch in value):
        raise MediaError(
            "capturedAt must be a UTC ISO-8601 timestamp or null",
            status=422,
            media_id=media_id,
            field="capturedAt",
        )
    parsed_input = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        parsed = datetime.fromisoformat(parsed_input)
    except ValueError:
        raise MediaError(
            "capturedAt must be a UTC ISO-8601 timestamp or null",
            status=422,
            media_id=media_id,
            field="capturedAt",
        ) from None
    if parsed.tzinfo is None or parsed.utcoffset() != timedelta(0):
        raise MediaError(
            "capturedAt must be a UTC ISO-8601 timestamp",
            status=422,
            media_id=media_id,
            field="capturedAt",
        )
    return parsed.isoformat().replace("+00:00", "Z")


def _validate_checksum(value: Any, *, media_id: str | None = None) -> str:
    if not isinstance(value, str) or not value or any(ch.isspace() for ch in value):
        raise MediaError(
            "checksum must be a 64-character SHA-256 hex digest",
            status=422,
            media_id=media_id,
            field="checksum",
        )
    digest = value.lower()
    if digest.startswith("sha256:"):
        digest = digest[len("sha256:"):]
    if len(digest) != 64 or any(ch not in _HEX_CHARS for ch in digest):
        raise MediaError(
            "checksum must be a 64-character SHA-256 hex digest",
            status=422,
            media_id=media_id,
            field="checksum",
        )
    return digest


def _normalize_content_type(value: Any, *, media_id: str | None = None) -> tuple[str, str, str]:
    if not isinstance(value, str) or not value.strip():
        raise MediaError("contentType is required", status=422, media_id=media_id, field="contentType")
    base = value.split(";", 1)[0].strip().lower()
    canonical = _CONTENT_TYPE_ALIASES.get(base, base)
    spec = _FORMAT_SPECS.get(canonical)
    if spec is None:
        raise MediaError(
            f"Unsupported media contentType {base!r}",
            status=422,
            media_id=media_id,
            field="contentType",
        )
    return canonical, spec[0], spec[1]


def _extract_ftyp_brands(data: bytes) -> tuple[bytes, set[bytes]] | None:
    if len(data) < 16 or data[4:8] != b"ftyp":
        return None
    box_size = struct.unpack_from(">I", data, 0)[0]
    if box_size == 0:
        box_size = len(data)
    if box_size < 16 or box_size > len(data) or (box_size - 16) % 4 != 0:
        return None
    major = data[8:12]
    compatible = {data[offset:offset + 4] for offset in range(16, box_size, 4)}
    return major, compatible


def _bytes_match_content_type(data: bytes, content_type: str) -> bool:
    size = len(data)
    if content_type == "image/jpeg":
        return size >= 12 and data[:3] == b"\xff\xd8\xff" and data.rstrip(b"\x00").endswith(b"\xff\xd9")
    if content_type == "image/png":
        if not (
            size >= 45
            and data[:8] == _PNG_SIGNATURE
            and struct.unpack_from(">I", data, 8)[0] == 13
            and data[12:16] == b"IHDR"
            and data.endswith(_PNG_IEND)
        ):
            return False
        width, height = struct.unpack_from(">II", data, 16)
        return width > 0 and height > 0
    if content_type == "image/webp":
        if size < 20 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
            return False
        riff_size = struct.unpack_from("<I", data, 4)[0]
        return 12 <= riff_size and riff_size + 8 <= size and data[12:16] in (b"VP8 ", b"VP8L", b"VP8X")
    if content_type in ("image/heic", "image/heif"):
        parsed = _extract_ftyp_brands(data)
        if parsed is None:
            return False
        major, compatible = parsed
        return major in _HEIF_BRANDS or bool(compatible & _HEIF_BRANDS)
    if content_type == "audio/mp4":
        parsed = _extract_ftyp_brands(data)
        if parsed is None:
            return False
        major, compatible = parsed
        if major in _HEIF_BRANDS or (compatible & _HEIF_BRANDS):
            return False
        return major in _AUDIO_MP4_BRANDS or bool(compatible & _AUDIO_MP4_BRANDS)
    if content_type == "audio/wav":
        if size < 12 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
            return False
        riff_size = struct.unpack_from("<I", data, 4)[0]
        return 4 <= riff_size and riff_size + 8 <= size and b"fmt " in data[12:min(size, 4096)]
    if content_type == "audio/webm":
        return size >= 16 and data[:4] == _WEBM_EBML
    if content_type == "audio/ogg":
        return size >= 28 and data[:4] == b"OggS"
    if content_type == "audio/mpeg":
        if size > 10 and data[:3] == b"ID3":
            return data[3] in (2, 3, 4) and data[4] != 0xFF and all(b < 0x80 for b in data[6:10])
        if size >= 4 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0:
            version_bits = (data[1] >> 3) & 0x03
            layer_bits = (data[1] >> 1) & 0x03
            bitrate_bits = (data[2] >> 4) & 0x0F
            sample_bits = (data[2] >> 2) & 0x03
            return version_bits != 1 and layer_bits != 0 and bitrate_bits != 0x0F and sample_bits != 3
        return False
    if content_type == "audio/aac":
        if size >= 4 and data[:4] == b"ADIF":
            return True
        if size >= 7 and data[0] == 0xFF and (data[1] & 0xF6) == 0xF0:
            sample_freq_idx = (data[2] >> 2) & 0x0F
            return sample_freq_idx <= 12
        return False
    return False


def _prepare_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass


def _resolve_object_path(storage_root: Path, object_key: str) -> Path:
    if Path(object_key).is_absolute():
        raise MediaError("Object key must be relative", status=500)
    root = Path(storage_root).resolve()
    raw_target = root / object_key
    probe = raw_target
    while probe != root:
        if probe.is_symlink():
            raise MediaError("Symlinked media objects are not allowed", status=500)
        parent = probe.parent
        if parent == probe:
            break
        probe = parent
    target = raw_target.resolve()
    if not target.is_relative_to(root):
        raise MediaError("Resolved media path escapes storage root", status=500)
    return target


def _verify_file_on_disk(path: Path, *, expected_size: int, expected_sha256: str, media_id: str) -> bytes:
    if not path.is_file() or path.is_symlink():
        raise MediaError("Stored media object is missing", status=500, media_id=media_id)
    data = path.read_bytes()
    if len(data) != expected_size or sha256(data).hexdigest() != expected_sha256:
        raise MediaError("Stored media failed integrity verification", status=500, media_id=media_id)
    return data


def _fetch_row(db: sqlite3.Connection, media_id: str) -> tuple[Any, ...] | None:
    return db.execute(
        """
        SELECT media_id, object_key, content_type, media_kind, size_bytes, sha256,
               owner_unit_id, owner_tenancy_id, owner_inspection_id,
               room, observation_date, captured_at, initial_item_ids_json,
               verified, created_at
        FROM media_objects
        WHERE media_id = ?
        """,
        (media_id,),
    ).fetchone()


def _fetch_item_ids(db: sqlite3.Connection, media_id: str) -> list[str]:
    rows = db.execute(
        "SELECT item_id FROM media_links WHERE media_id = ? ORDER BY item_id",
        (media_id,),
    ).fetchall()
    return [row[0] for row in rows]


def _receipt_from_row(db: sqlite3.Connection, row: tuple[Any, ...]) -> dict[str, Any]:
    (
        media_id,
        _object_key,
        content_type,
        media_kind,
        size_bytes,
        digest,
        unit_id,
        tenancy_id,
        inspection_id,
        room,
        observation_date,
        captured_at,
        _initial_item_ids_json,
        verified,
        created_at,
    ) = row
    return {
        "mediaId": media_id,
        "contentType": content_type,
        "mediaKind": media_kind,
        "sizeBytes": size_bytes,
        "sha256": digest,
        "owner": {
            "unitId": unit_id,
            "tenancyId": tenancy_id,
            "inspectionId": inspection_id,
        },
        "room": room,
        "observationDate": observation_date,
        "capturedAt": captured_at,
        "itemIds": _fetch_item_ids(db, media_id),
        "verified": bool(verified),
        "createdAt": created_at,
    }


def _check_owner_match(row: tuple[Any, ...], owner: Mapping[str, str] | None, *, media_id: str) -> None:
    if owner is None:
        return
    expected = _validate_owner(owner, media_id=media_id)
    actual = {"unitId": row[6], "tenancyId": row[7], "inspectionId": row[8]}
    if actual != expected:
        raise MediaError("Media does not belong to the requested owner", status=403, media_id=media_id, field="owner")


def _write_verified_temp(storage_root: Path, data: bytes, expected_sha256: str, *, media_id: str) -> Path:
    root = Path(storage_root).resolve()
    _prepare_dir(root)
    tmp_dir = root / ".tmp"
    if tmp_dir.is_symlink():
        raise MediaError("Symlinked temp media directory is not allowed", status=500, media_id=media_id)
    _prepare_dir(tmp_dir)
    if not tmp_dir.resolve().is_relative_to(root):
        raise MediaError("Resolved temp media directory escapes storage root", status=500, media_id=media_id)
    fd, raw_tmp = tempfile.mkstemp(prefix=".upload-", dir=tmp_dir)
    tmp_path = Path(raw_tmp)
    try:
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        _verify_file_on_disk(tmp_path, expected_size=len(data), expected_sha256=expected_sha256, media_id=media_id)
        return tmp_path
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def _check_existing_media(
    db: sqlite3.Connection,
    root: Path,
    existing: tuple[Any, ...],
    *,
    valid_id: str,
    canonical_type: str,
    payload_len: int,
    actual_sha256: str,
    valid_owner: dict[str, str],
    valid_room: str,
    valid_date: str | None,
    valid_captured_at: str | None,
    valid_item_ids: list[str],
) -> dict[str, Any]:
    if existing[13] != 1:
        raise MediaError(
            "Existing media record is not verified",
            status=409,
            media_id=valid_id,
        )
    existing_initial_items = json.loads(existing[12])
    if (
        existing[2] != canonical_type
        or existing[4] != payload_len
        or existing[5] != actual_sha256
        or existing[6] != valid_owner["unitId"]
        or existing[7] != valid_owner["tenancyId"]
        or existing[8] != valid_owner["inspectionId"]
        or existing[9] != valid_room
        or existing[10] != valid_date
        or existing[11] != valid_captured_at
        or existing_initial_items != valid_item_ids
    ):
        raise MediaError(
            "mediaId already exists with a different payload or metadata",
            status=409,
            media_id=valid_id,
        )
    existing_path = _resolve_object_path(root, existing[1])
    _verify_file_on_disk(
        existing_path,
        expected_size=existing[4],
        expected_sha256=existing[5],
        media_id=valid_id,
    )
    return _receipt_from_row(db, existing)


def store_media(
    db: sqlite3.Connection,
    media_id: str,
    data: bytes,
    *,
    content_type: str,
    owner: Mapping[str, str],
    checksum: str,
    room: str | None = None,
    observation_date: str | None = None,
    captured_at: str | None = None,
    item_ids: Iterable[str] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    max_photo_bytes: int = DEFAULT_MAX_PHOTO_BYTES,
    max_voice_bytes: int = DEFAULT_MAX_VOICE_BYTES,
) -> dict[str, Any]:
    """Validate, verify, privately store, and register a photo or voice upload.

    Retrying the exact same payload, metadata, owner, checksum, and initial
    ``item_ids`` under an existing ``media_id`` returns the same verified
    receipt without writing a duplicate object. Any differing field or payload
    under an existing ``media_id`` raises ``MediaError(status=409)``.
    """
    valid_id = _validate_opaque_id(media_id, field="mediaId")
    canonical_type, media_kind, extension = _normalize_content_type(content_type, media_id=valid_id)
    valid_owner = _validate_owner(owner, media_id=valid_id)
    expected_sha256 = _validate_checksum(checksum, media_id=valid_id)
    valid_room = _validate_text(room, field="room", media_id=valid_id)
    valid_date = _validate_date(observation_date, media_id=valid_id)
    valid_captured_at = _validate_utc_instant(captured_at, media_id=valid_id)
    valid_item_ids = sorted(_validate_id_list(item_ids, field="itemIds", media_id=valid_id))

    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise MediaError("Media payload must be bytes", status=422, media_id=valid_id, field="bytes")
    payload = bytes(data)
    if not payload:
        raise MediaError("Media payload cannot be empty", status=422, media_id=valid_id, field="bytes")

    limit = max_photo_bytes if media_kind == "photo" else max_voice_bytes
    if type(limit) is not int or limit <= 0:
        raise ValueError("Media byte limit must be a positive integer")
    if len(payload) > limit:
        raise MediaError(
            f"{media_kind} exceeds maximum size of {limit} bytes",
            status=413,
            media_id=valid_id,
            field="bytes",
        )

    actual_sha256 = sha256(payload).hexdigest()
    if actual_sha256 != expected_sha256:
        raise MediaError(
            "Uploaded bytes do not match declared SHA-256 checksum",
            status=422,
            media_id=valid_id,
            field="checksum",
        )

    if not _bytes_match_content_type(payload, canonical_type):
        raise MediaError(
            f"Uploaded bytes do not match declared contentType {canonical_type!r}",
            status=422,
            media_id=valid_id,
            field="contentType",
        )

    root = Path(storage_root).resolve()
    id_digest = sha256(valid_id.encode("utf-8")).hexdigest()
    object_key = f"objects/{id_digest[:2]}/{id_digest}{extension}"
    target_path = _resolve_object_path(root, object_key)

    if db.in_transaction:
        raise RuntimeError("Modify media records on an idle connection")
    existing = _fetch_row(db, valid_id)
    if existing is not None:
        return _check_existing_media(
            db,
            root,
            existing,
            valid_id=valid_id,
            canonical_type=canonical_type,
            payload_len=len(payload),
            actual_sha256=actual_sha256,
            valid_owner=valid_owner,
            valid_room=valid_room,
            valid_date=valid_date,
            valid_captured_at=valid_captured_at,
            valid_item_ids=valid_item_ids,
        )

    tmp_path = _write_verified_temp(root, payload, actual_sha256, media_id=valid_id)
    moved_new_object = False
    try:
        with _write_transaction(db):
            existing = _fetch_row(db, valid_id)
            if existing is not None:
                return _check_existing_media(
                    db,
                    root,
                    existing,
                    valid_id=valid_id,
                    canonical_type=canonical_type,
                    payload_len=len(payload),
                    actual_sha256=actual_sha256,
                    valid_owner=valid_owner,
                    valid_room=valid_room,
                    valid_date=valid_date,
                    valid_captured_at=valid_captured_at,
                    valid_item_ids=valid_item_ids,
                )

            _prepare_dir(root / "objects")
            _prepare_dir(target_path.parent)
            os.replace(tmp_path, target_path)
            moved_new_object = True
            try:
                os.chmod(target_path, 0o600)
            except OSError:
                pass
            db.execute(
                """
                INSERT INTO media_objects (
                    media_id, object_key, content_type, media_kind, size_bytes, sha256,
                    owner_unit_id, owner_tenancy_id, owner_inspection_id,
                    room, observation_date, captured_at, initial_item_ids_json, verified
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                """,
                (
                    valid_id,
                    object_key,
                    canonical_type,
                    media_kind,
                    len(payload),
                    actual_sha256,
                    valid_owner["unitId"],
                    valid_owner["tenancyId"],
                    valid_owner["inspectionId"],
                    valid_room,
                    valid_date,
                    valid_captured_at,
                    json.dumps(valid_item_ids),
                ),
            )
            if valid_item_ids:
                db.executemany(
                    """
                    INSERT INTO media_links (media_id, inspection_id, item_id, observation_date)
                    VALUES (?, ?, ?, ?)
                    """,
                    [(valid_id, valid_owner["inspectionId"], item_id, valid_date) for item_id in valid_item_ids],
                )
            row = _fetch_row(db, valid_id)
            assert row is not None
            return _receipt_from_row(db, row)
    except Exception:
        if moved_new_object:
            target_path.unlink(missing_ok=True)
        raise
    finally:
        tmp_path.unlink(missing_ok=True)


def link_media(
    db: sqlite3.Connection,
    media_id: str,
    *,
    inspection_id: str,
    item_id: str,
    observation_date: str | None = None,
) -> dict[str, Any]:
    """Attach a verified media object to an item within its owning inspection."""
    valid_id = _validate_opaque_id(media_id, field="mediaId")
    valid_inspection = _validate_opaque_id(inspection_id, field="inspectionId", media_id=valid_id)
    valid_item = _validate_opaque_id(item_id, field="itemId", media_id=valid_id)
    valid_date = _validate_date(observation_date, media_id=valid_id)

    with _write_transaction(db):
        row = _fetch_row(db, valid_id)
        if row is None:
            raise MediaError("Media not found", status=404, media_id=valid_id)
        if row[13] != 1:
            raise MediaError("Media is not verified", status=409, media_id=valid_id)
        if row[8] != valid_inspection:
            raise MediaError(
                "Media belongs to a different inspection",
                status=403,
                media_id=valid_id,
                field="inspectionId",
            )
        media_date = row[10]
        if valid_date is not None and media_date is not None and valid_date != media_date:
            raise MediaError(
                "observationDate does not match media capture date",
                status=409,
                media_id=valid_id,
                field="observationDate",
            )
        effective_date = valid_date if valid_date is not None else media_date
        existing_link = db.execute(
            """
            SELECT observation_date FROM media_links
            WHERE media_id = ? AND inspection_id = ? AND item_id = ?
            """,
            (valid_id, valid_inspection, valid_item),
        ).fetchone()
        if existing_link is not None:
            if valid_date is not None and existing_link[0] != valid_date:
                raise MediaError(
                    "Media is already linked to this item with a different observationDate",
                    status=409,
                    media_id=valid_id,
                    field="observationDate",
                )
        else:
            db.execute(
                """
                INSERT INTO media_links (media_id, inspection_id, item_id, observation_date)
                VALUES (?, ?, ?, ?)
                """,
                (valid_id, valid_inspection, valid_item, effective_date),
            )
        return _receipt_from_row(db, row)


def get_media_receipt(
    db: sqlite3.Connection,
    media_id: str,
    *,
    owner: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Return the metadata receipt for a stored media object without file paths."""
    valid_id = _validate_opaque_id(media_id, field="mediaId")
    row = _fetch_row(db, valid_id)
    if row is None:
        raise MediaError("Media not found", status=404, media_id=valid_id)
    _check_owner_match(row, owner, media_id=valid_id)
    return _receipt_from_row(db, row)


def retrieve_media(
    db: sqlite3.Connection,
    media_id: str,
    *,
    owner: Mapping[str, str] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    verify: bool = True,
) -> tuple[dict[str, Any], bytes]:
    """Retrieve a verified media receipt and its bytes from private storage."""
    valid_id = _validate_opaque_id(media_id, field="mediaId")
    row = _fetch_row(db, valid_id)
    if row is None:
        raise MediaError("Media not found", status=404, media_id=valid_id)
    _check_owner_match(row, owner, media_id=valid_id)
    if row[13] != 1:
        raise MediaError("Media is pending verification", status=409, media_id=valid_id)
    target_path = _resolve_object_path(Path(storage_root), row[1])
    if verify:
        data = _verify_file_on_disk(
            target_path,
            expected_size=row[4],
            expected_sha256=row[5],
            media_id=valid_id,
        )
    else:
        if not target_path.is_file() or target_path.is_symlink():
            raise MediaError("Stored media object is missing", status=500, media_id=valid_id)
        data = target_path.read_bytes()
    return _receipt_from_row(db, row), data


def list_media(
    db: sqlite3.Connection,
    *,
    inspection_id: str,
    item_id: str | None = None,
    observation_date: str | None = None,
    media_kind: str | None = None,
) -> list[dict[str, Any]]:
    """List verified media receipts for an inspection, optionally filtered by item/date/kind."""
    valid_inspection = _validate_opaque_id(inspection_id, field="inspectionId")
    valid_item = _validate_opaque_id(item_id, field="itemId") if item_id is not None else None
    valid_date = _validate_date(observation_date)
    if media_kind is not None and media_kind not in ("photo", "voice"):
        raise MediaError("mediaKind must be 'photo' or 'voice'", status=422, field="mediaKind")

    clauses = ["m.owner_inspection_id = ?", "m.verified = 1"]
    params: list[Any] = [valid_inspection]
    join = ""
    if valid_item is not None:
        join = "JOIN media_links l ON l.media_id = m.media_id"
        clauses.append("l.inspection_id = ?")
        clauses.append("l.item_id = ?")
        params.extend([valid_inspection, valid_item])
    if valid_date is not None:
        if join:
            clauses.append("COALESCE(l.observation_date, m.observation_date) = ?")
            params.append(valid_date)
        else:
            clauses.append(
                "(m.observation_date = ? OR EXISTS ("
                "SELECT 1 FROM media_links l2 "
                "WHERE l2.media_id = m.media_id AND l2.inspection_id = m.owner_inspection_id "
                "AND l2.observation_date = ?"
                "))"
            )
            params.extend([valid_date, valid_date])
    if media_kind is not None:
        clauses.append("m.media_kind = ?")
        params.append(media_kind)

    rows = db.execute(
        f"""
        SELECT m.media_id, m.object_key, m.content_type, m.media_kind, m.size_bytes, m.sha256,
               m.owner_unit_id, m.owner_tenancy_id, m.owner_inspection_id,
               m.room, m.observation_date, m.captured_at, m.initial_item_ids_json,
               m.verified, m.created_at
        FROM media_objects m
        {join}
        WHERE {' AND '.join(clauses)}
        ORDER BY COALESCE(m.observation_date, ''), m.created_at, m.media_id
        """,
        params,
    ).fetchall()
    return [_receipt_from_row(db, row) for row in rows]


def verify_item_media(
    db: sqlite3.Connection,
    *,
    inspection_id: str,
    item_id: str,
    media_ids: Iterable[str],
) -> list[dict[str, Any]]:
    """Confirm every referenced media ID exists, is verified, and is linked to this item."""
    valid_inspection = _validate_opaque_id(inspection_id, field="inspectionId")
    valid_item = _validate_opaque_id(item_id, field="itemId")
    valid_ids = _validate_id_list(media_ids, field="mediaIds")
    receipts: list[dict[str, Any]] = []
    for media_id in valid_ids:
        row = _fetch_row(db, media_id)
        if row is None:
            raise MediaError(f"Unknown mediaId {media_id!r}", status=422, media_id=media_id, field="mediaIds")
        if row[13] != 1:
            raise MediaError("Media is pending verification", status=409, media_id=media_id, field="mediaIds")
        if row[8] != valid_inspection:
            raise MediaError(
                "Media belongs to a different inspection",
                status=403,
                media_id=media_id,
                field="mediaIds",
            )
        linked = db.execute(
            "SELECT 1 FROM media_links WHERE media_id = ? AND inspection_id = ? AND item_id = ?",
            (media_id, valid_inspection, valid_item),
        ).fetchone()
        if linked is None:
            raise MediaError(
                "Media is not linked to this item",
                status=422,
                media_id=media_id,
                field="mediaIds",
            )
        receipts.append(_receipt_from_row(db, row))
    return receipts
