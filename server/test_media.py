"""Unit tests for server.media. Run with python3 -m unittest server.test_media -v."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import os
from pathlib import Path
import shutil
import sqlite3
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from server.media import (
    MediaError,
    get_media_receipt,
    initialize,
    link_media,
    list_media,
    retrieve_media,
    store_media,
    verify_item_media,
)


def digest(data: bytes) -> str:
    return sha256(data).hexdigest()


def fake_jpeg(tag: bytes = b"a") -> bytes:
    return b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00" + tag + b"\xff\xd9"


def fake_png() -> bytes:
    ihdr_data = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    ihdr = struct.pack(">I", len(ihdr_data)) + b"IHDR" + ihdr_data + b"\x00\x00\x00\x00"
    iend = b"\x00\x00\x00\x00IEND\xaeB`\x82"
    return b"\x89PNG\r\n\x1a\n" + ihdr + iend


def fake_webp() -> bytes:
    body = b"WEBPVP8 " + struct.pack("<I", 4) + b"test"
    return b"RIFF" + struct.pack("<I", len(body)) + body


def fake_ftyp(brand: bytes, compatible: bytes = b"") -> bytes:
    payload = brand + b"\x00\x00\x00\x00" + compatible
    return struct.pack(">I", 8 + len(payload)) + b"ftyp" + payload + b"\x00\x00\x00\x08free"


def fake_wav() -> bytes:
    fmt = b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16)
    data = b"data" + struct.pack("<I", 4) + b"\x00\x00\x00\x00"
    body = b"WAVE" + fmt + data
    return b"RIFF" + struct.pack("<I", len(body)) + body


def fake_webm() -> bytes:
    return b"\x1a\x45\xdf\xa3" + b"\x01\x00\x00\x00\x00\x00\x00\x10" + b"webm"


def fake_ogg() -> bytes:
    return b"OggS" + b"\x00" * 24


def fake_mp3_id3() -> bytes:
    return b"ID3\x03\x00\x00\x00\x00\x00\x10" + b"\x00" * 16


def fake_mp3_frame() -> bytes:
    return b"\xff\xfb\x90\x00" + b"\x00" * 16


def fake_aac_adts() -> bytes:
    return b"\xff\xf1\x50\x80\x00\x1f\xfc" + b"\x00" * 4


def stored_files(storage_root: Path) -> list[Path]:
    objects = storage_root / "objects"
    if not objects.exists():
        return []
    return [p for p in objects.rglob("*") if p.is_file()]


def temp_files(storage_root: Path) -> list[Path]:
    tmp = storage_root / ".tmp"
    if not tmp.exists():
        return []
    return [p for p in tmp.iterdir() if p.is_file()]


class MediaStoreTests(unittest.TestCase):
    def setUp(self):
        self.folder = TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name) / "media"
        self.db_path = Path(self.folder.name) / "media.sqlite"
        self.db = sqlite3.connect(self.db_path)
        self.addCleanup(self.db.close)
        initialize(self.db)
        self.owner_in = {"unitId": "unit-demo", "tenancyId": "stay-demo", "inspectionId": "in-demo"}
        self.owner_out = {"unitId": "unit-demo", "tenancyId": "stay-demo", "inspectionId": "out-demo"}
        self.other_owner = {"unitId": "unit-other", "tenancyId": "stay-other", "inspectionId": "out-other"}

    def test_upload_retrieve_and_receipt_hides_paths(self):
        photo = fake_jpeg(b"entrance-smoke-alarm")
        receipt = store_media(
            self.db,
            "photo-in-3",
            photo,
            content_type="image/jpeg",
            owner=self.owner_in,
            checksum=digest(photo),
            room="Entrance",
            observation_date="2024-09-01",
            captured_at="2024-09-01T14:20:00Z",
            item_ids=["3"],
            storage_root=self.root,
        )
        self.assertEqual(receipt["mediaId"], "photo-in-3")
        self.assertEqual(receipt["contentType"], "image/jpeg")
        self.assertEqual(receipt["mediaKind"], "photo")
        self.assertEqual(receipt["sizeBytes"], len(photo))
        self.assertEqual(receipt["sha256"], digest(photo))
        self.assertEqual(receipt["owner"], self.owner_in)
        self.assertEqual(receipt["room"], "Entrance")
        self.assertEqual(receipt["observationDate"], "2024-09-01")
        self.assertEqual(receipt["capturedAt"], "2024-09-01T14:20:00Z")
        self.assertEqual(receipt["itemIds"], ["3"])
        self.assertTrue(receipt["verified"])
        self.assertNotIn("objectKey", receipt)
        self.assertNotIn("object_key", receipt)
        self.assertNotIn("path", receipt)
        self.assertNotIn(str(self.root), repr(receipt))

        got_receipt, got_bytes = retrieve_media(
            self.db,
            "photo-in-3",
            owner=self.owner_in,
            storage_root=self.root,
        )
        self.assertEqual(got_receipt, receipt)
        self.assertEqual(got_bytes, photo)
        self.assertEqual(len(stored_files(self.root)), 1)
        self.assertEqual(temp_files(self.root), [])
        # Private POSIX permissions on directories (0700) and stored object (0600).
        if os.name == "posix":
            for private_dir in (self.root, self.root / ".tmp", self.root / "objects", stored_files(self.root)[0].parent):
                self.assertEqual(private_dir.stat().st_mode & 0o777, 0o700)
            self.assertEqual(stored_files(self.root)[0].stat().st_mode & 0o777, 0o600)

    def test_all_supported_photo_and_voice_formats(self):
        cases = [
            ("fmt-jpg", fake_jpeg(), "image/jpg", "image/jpeg", "photo"),
            ("fmt-jpg-nul", fake_jpeg(b"padded") + b"\x00\x00", "image/jpeg", "image/jpeg", "photo"),
            ("fmt-png", fake_png(), "image/png", "image/png", "photo"),
            ("fmt-webp", fake_webp(), "image/webp", "image/webp", "photo"),
            ("fmt-heic", fake_ftyp(b"heic"), "image/heic", "image/heic", "photo"),
            ("fmt-heif", fake_ftyp(b"mif1", b"heic"), "image/heif", "image/heif", "photo"),
            ("fmt-m4a", fake_ftyp(b"M4A "), "audio/x-m4a", "audio/mp4", "voice"),
            ("fmt-wav", fake_wav(), "audio/x-wav", "audio/wav", "voice"),
            ("fmt-webm", fake_webm(), "audio/webm;codecs=opus", "audio/webm", "voice"),
            ("fmt-ogg", fake_ogg(), "audio/ogg; codecs=opus", "audio/ogg", "voice"),
            ("fmt-mp3-id3", fake_mp3_id3(), "audio/mp3", "audio/mpeg", "voice"),
            ("fmt-mp3-frame", fake_mp3_frame(), "audio/mpeg", "audio/mpeg", "voice"),
            ("fmt-aac", fake_aac_adts(), "audio/aac", "audio/aac", "voice"),
        ]
        for media_id, payload, declared, canonical, kind in cases:
            receipt = store_media(
                self.db,
                media_id,
                payload,
                content_type=declared,
                owner=self.owner_out,
                checksum="sha256:" + digest(payload).upper(),
                storage_root=self.root,
            )
            self.assertEqual(receipt["contentType"], canonical)
            self.assertEqual(receipt["mediaKind"], kind)
            _, got = retrieve_media(self.db, media_id, storage_root=self.root)
            self.assertEqual(got, payload)

    def test_retry_deduplicates_and_conflicts_on_different_payload_or_metadata(self):
        photo_a = fake_jpeg(b"smoke-alarm")
        photo_b = fake_jpeg(b"walls")
        first = store_media(
            self.db,
            "media-n10",
            photo_a,
            content_type="image/jpeg",
            owner=self.owner_in,
            checksum=digest(photo_a),
            room="Entrance",
            observation_date="2024-09-01",
            item_ids=["3"],
            storage_root=self.root,
        )
        # Retrying identical payload returns the exact same receipt and one file.
        second = store_media(
            self.db,
            "media-n10",
            photo_a,
            content_type="image/jpeg",
            owner=self.owner_in,
            checksum=digest(photo_a),
            room="Entrance",
            observation_date="2024-09-01",
            item_ids=["3"],
            storage_root=self.root,
        )
        self.assertEqual(second, first)
        self.assertEqual(len(stored_files(self.root)), 1)
        self.assertEqual(temp_files(self.root), [])

        # Linking to another item later must not break a late replay of the original upload.
        linked = link_media(self.db, "media-n10", inspection_id="in-demo", item_id="2", observation_date="2024-09-01")
        self.assertEqual(linked["itemIds"], ["2", "3"])
        replayed = store_media(
            self.db,
            "media-n10",
            photo_a,
            content_type="image/jpeg",
            owner=self.owner_in,
            checksum=digest(photo_a),
            room="Entrance",
            observation_date="2024-09-01",
            item_ids=["3"],
            storage_root=self.root,
        )
        self.assertEqual(replayed["itemIds"], ["2", "3"])

        # N10: Different bytes under the same mediaId -> 409 Conflict.
        conflict_cases = [
            {"data": photo_b, "checksum": digest(photo_b)},
            {"owner": self.owner_out},
            {"room": "Kitchen"},
            {"observation_date": "2026-12-15"},
            {"item_ids": ["9"]},
            {"item_ids": ["2", "3"]},
            {"captured_at": "2024-09-01T15:00:00Z"},
        ]
        for override in conflict_cases:
            kwargs = {
                "content_type": "image/jpeg",
                "owner": self.owner_in,
                "checksum": digest(photo_a),
                "room": "Entrance",
                "observation_date": "2024-09-01",
                "item_ids": ["3"],
                "storage_root": self.root,
                **override,
            }
            payload = kwargs.pop("data", photo_a)
            with self.assertRaises(MediaError) as ctx:
                store_media(self.db, "media-n10", payload, **kwargs)
            self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(len(stored_files(self.root)), 1)
        self.assertEqual(temp_files(self.root), [])

    def test_identical_bytes_under_distinct_media_ids_stay_isolated(self):
        photo = fake_jpeg(b"same-bytes")
        r1 = store_media(
            self.db,
            "m-one",
            photo,
            content_type="image/jpeg",
            owner=self.owner_in,
            checksum=digest(photo),
            storage_root=self.root,
        )
        r2 = store_media(
            self.db,
            "m-two",
            photo,
            content_type="image/jpeg",
            owner=self.other_owner,
            checksum=digest(photo),
            storage_root=self.root,
        )
        self.assertNotEqual(r1["mediaId"], r2["mediaId"])
        self.assertEqual(len(stored_files(self.root)), 2)

    def test_linking_listing_and_ownership_checks(self):
        p_in = fake_jpeg(b"in-3")
        p_out = fake_jpeg(b"out-3")
        voice_out = fake_wav()
        store_media(
            self.db,
            "p-in-3",
            p_in,
            content_type="image/jpeg",
            owner=self.owner_in,
            checksum=digest(p_in),
            room="Entrance",
            observation_date="2024-09-01",
            item_ids=["3"],
            storage_root=self.root,
        )
        store_media(
            self.db,
            "p-out-3",
            p_out,
            content_type="image/jpeg",
            owner=self.owner_out,
            checksum=digest(p_out),
            room="Entrance",
            observation_date="2026-12-15",
            storage_root=self.root,
        )
        store_media(
            self.db,
            "v-out-3",
            voice_out,
            content_type="audio/wav",
            owner=self.owner_out,
            checksum=digest(voice_out),
            room="Entrance",
            observation_date="2026-12-15",
            item_ids=["3"],
            storage_root=self.root,
        )

        # Link p-out-3 to two items in the same inspection; repeat link is idempotent.
        link_media(self.db, "p-out-3", inspection_id="out-demo", item_id="3", observation_date="2026-12-15")
        link_media(self.db, "p-out-3", inspection_id="out-demo", item_id="3", observation_date="2026-12-15")
        multi = link_media(self.db, "p-out-3", inspection_id="out-demo", item_id="2", observation_date="2026-12-15")
        self.assertEqual(multi["itemIds"], ["2", "3"])

        # Reject cross-inspection link and mismatched date.
        with self.assertRaises(MediaError) as ctx:
            link_media(self.db, "p-in-3", inspection_id="out-demo", item_id="3", observation_date="2026-12-15")
        self.assertEqual(ctx.exception.status, 403)
        with self.assertRaises(MediaError) as ctx:
            link_media(self.db, "p-out-3", inspection_id="out-demo", item_id="1", observation_date="2024-09-01")
        self.assertEqual(ctx.exception.status, 409)

        # List filters by inspection, item, date, and kind.
        out_item3_photos = list_media(
            self.db,
            inspection_id="out-demo",
            item_id="3",
            observation_date="2026-12-15",
            media_kind="photo",
        )
        self.assertEqual([r["mediaId"] for r in out_item3_photos], ["p-out-3"])
        out_item3_all = list_media(self.db, inspection_id="out-demo", item_id="3")
        self.assertEqual([r["mediaId"] for r in out_item3_all], ["p-out-3", "v-out-3"])
        in_photos = list_media(self.db, inspection_id="in-demo", observation_date="2024-09-01")
        self.assertEqual([r["mediaId"] for r in in_photos], ["p-in-3"])

        # Undated media linked with a specific observation_date still appears when filtering by date without item_id.
        undated = fake_jpeg(b"undated-link")
        store_media(
            self.db,
            "p-undated",
            undated,
            content_type="image/jpeg",
            owner=self.owner_out,
            checksum=digest(undated),
            storage_root=self.root,
        )
        link_media(self.db, "p-undated", inspection_id="out-demo", item_id="4", observation_date="2026-12-18")
        # Repeating link_media with omitted observation_date is an idempotent no-op.
        noop = link_media(self.db, "p-undated", inspection_id="out-demo", item_id="4")
        self.assertEqual(noop["itemIds"], ["4"])
        with self.assertRaises(MediaError) as ctx:
            link_media(self.db, "p-undated", inspection_id="out-demo", item_id="4", observation_date="2026-12-19")
        self.assertEqual(ctx.exception.status, 409)
        dec18 = list_media(self.db, inspection_id="out-demo", observation_date="2026-12-18")
        self.assertEqual([r["mediaId"] for r in dec18], ["p-undated"])

        # verify_item_media confirms ownership and linkage.
        verified = verify_item_media(self.db, inspection_id="out-demo", item_id="3", media_ids=["p-out-3", "v-out-3"])
        self.assertEqual([r["mediaId"] for r in verified], ["p-out-3", "v-out-3"])
        with self.assertRaises(MediaError) as ctx:
            verify_item_media(self.db, inspection_id="out-demo", item_id="3", media_ids=["p-in-3"])
        self.assertEqual(ctx.exception.status, 403)
        with self.assertRaises(MediaError) as ctx:
            verify_item_media(self.db, inspection_id="out-demo", item_id="1", media_ids=["p-out-3"])
        self.assertEqual(ctx.exception.status, 422)
        with self.assertRaises(MediaError) as ctx:
            verify_item_media(self.db, inspection_id="out-demo", item_id="3", media_ids=["missing-id"])
        self.assertEqual(ctx.exception.status, 422)
        with self.assertRaises(MediaError) as ctx:
            verify_item_media(self.db, inspection_id="out-demo", item_id="3", media_ids=["p-out-3", "p-out-3"])
        self.assertEqual(ctx.exception.field, "mediaIds")

        # Cross-owner read/retrieve rejected with 403.
        with self.assertRaises(MediaError) as ctx:
            get_media_receipt(self.db, "p-in-3", owner=self.owner_out)
        self.assertEqual(ctx.exception.status, 403)
        with self.assertRaises(MediaError) as ctx:
            retrieve_media(self.db, "p-in-3", owner=self.other_owner, storage_root=self.root)
        self.assertEqual(ctx.exception.status, 403)
        with self.assertRaises(MediaError) as ctx:
            retrieve_media(self.db, "does-not-exist", storage_root=self.root)
        self.assertEqual(ctx.exception.status, 404)

    def test_validation_checksum_signature_and_size_limits(self):
        photo = fake_jpeg()
        # Wrong checksum leaves zero stored files.
        with self.assertRaises(MediaError) as ctx:
            store_media(
                self.db,
                "bad-sum",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum="0" * 64,
                storage_root=self.root,
            )
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(ctx.exception.field, "checksum")

        # Empty payload and oversized payload.
        with self.assertRaises(MediaError) as ctx:
            store_media(
                self.db,
                "empty-file",
                b"",
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(b""),
                storage_root=self.root,
            )
        self.assertEqual(ctx.exception.status, 422)
        with self.assertRaises(MediaError) as ctx:
            store_media(
                self.db,
                "too-big",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(photo),
                storage_root=self.root,
                max_photo_bytes=len(photo) - 1,
            )
        self.assertEqual(ctx.exception.status, 413)

        # Unsupported types and mismatched magic bytes.
        bad_payloads = [
            (b"<svg></svg>", "image/svg+xml"),
            (b"<script>alert(1)</script>", "image/jpeg"),
            (b"\xff\xd8\xff\xd9", "image/jpeg"),
            (fake_png(), "image/jpeg"),
            (b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + b"\x00\x00\x00\x00IEND\xaeB`\x82", "image/png"),
            (b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + b"\x00" * 17 + b"\x00\x00\x00\x00IEND\xaeB`\x82", "image/png"),
            (b"RIFF\x04\x00\x00\x00WEBP", "image/webp"),
            (fake_jpeg()[:-2], "image/jpeg"),
            (fake_jpeg(), "audio/mp4"),
            (fake_ftyp(b"heic"), "audio/mp4"),
            (fake_ftyp(b"isom", b"heic"), "audio/mp4"),
            (b"ID3\x03\x00\x00\x00\x00\x00\x00", "audio/mpeg"),
            (b"ID3<script>alert(1)</script>", "audio/mpeg"),
            (b"not-a-wav-file-at-all", "audio/wav"),
        ]
        for payload, mime in bad_payloads:
            with self.assertRaises(MediaError) as ctx:
                store_media(
                    self.db,
                    "bad-sig",
                    payload,
                    content_type=mime,
                    owner=self.owner_in,
                    checksum=digest(payload),
                    storage_root=self.root,
                )
            self.assertEqual(ctx.exception.status, 422)

        # Reject invalid opaque media IDs aligned with B1/B2.
        for bad_id in (
            "",
            " ",
            "a b",
            "a\u00a0b",
            "a\nb",
            "a\x00b",
            "a\u200bb",
            "a\u202eb",
            ".",
            "..",
            "dir/file",
            "dir\\file",
            "data:abc",
            "blob:abc",
            "javascript:x",
            "mailto:a",
            "tel:123",
            "a\ud800b",
            "file:///tmp/x.jpg",
            "https://example.invalid/x.jpg",
            "ftp://example.invalid/x.jpg",
        ):
            with self.assertRaises(MediaError) as ctx:
                store_media(
                    self.db,
                    bad_id,
                    photo,
                    content_type="image/jpeg",
                    owner=self.owner_in,
                    checksum=digest(photo),
                    storage_root=self.root,
                )
            self.assertEqual(ctx.exception.status, 422)
            self.assertEqual(ctx.exception.field, "mediaId")

        # Reject bad owner, date, non-UTC capturedAt, and duplicate itemIds.
        with self.assertRaises(MediaError):
            store_media(
                self.db,
                "bad-owner",
                photo,
                content_type="image/jpeg",
                owner={**self.owner_in, "extra": "x"},
                checksum=digest(photo),
                storage_root=self.root,
            )
        with self.assertRaises(MediaError):
            store_media(
                self.db,
                "bad-date",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(photo),
                observation_date="2024/09/01",
                storage_root=self.root,
            )
        with self.assertRaises(MediaError):
            store_media(
                self.db,
                "bad-utc",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(photo),
                captured_at="2024-09-01T14:20:00-05:00",
                storage_root=self.root,
            )
        with self.assertRaises(MediaError):
            store_media(
                self.db,
                "dup-items",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(photo),
                item_ids=["3", "3"],
                storage_root=self.root,
            )

        self.assertEqual(stored_files(self.root), [])
        self.assertEqual(temp_files(self.root), [])

    def test_detects_corrupted_missing_and_symlinked_objects(self):
        photo = fake_jpeg(b"integrity")
        store_media(
            self.db,
            "int-1",
            photo,
            content_type="image/jpeg",
            owner=self.owner_in,
            checksum=digest(photo),
            storage_root=self.root,
        )
        obj_file = stored_files(self.root)[0]
        obj_file.write_bytes(b"corrupted" + photo[9:])
        with self.assertRaises(MediaError) as ctx:
            retrieve_media(self.db, "int-1", storage_root=self.root)
        self.assertEqual(ctx.exception.status, 500)

        # Replay of upload must also fail integrity verification rather than trusting stale DB row.
        with self.assertRaises(MediaError) as ctx:
            store_media(
                self.db,
                "int-1",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(photo),
                storage_root=self.root,
            )
        self.assertEqual(ctx.exception.status, 500)

        # Symlinked object is rejected.
        outside = Path(self.folder.name) / "outside.jpg"
        outside.write_bytes(photo)
        obj_file.unlink()
        os.symlink(outside, obj_file)
        with self.assertRaises(MediaError) as ctx:
            retrieve_media(self.db, "int-1", storage_root=self.root)
        self.assertEqual(ctx.exception.status, 500)

        # Missing object is rejected.
        obj_file.unlink()
        with self.assertRaises(MediaError) as ctx:
            retrieve_media(self.db, "int-1", storage_root=self.root)
        self.assertEqual(ctx.exception.status, 500)

        # Symlinked ancestor directory (`objects/`) is rejected.
        objects_dir = self.root / "objects"
        real_copy = Path(self.folder.name) / "objects_real"
        shutil.move(str(objects_dir), str(real_copy))
        os.symlink(real_copy, objects_dir)
        with self.assertRaises(MediaError) as ctx:
            retrieve_media(self.db, "int-1", storage_root=self.root)
        self.assertEqual(ctx.exception.status, 500)

        # Symlinked `.tmp` directory is rejected before chmod or temp write.
        tmp_dir = self.root / ".tmp"
        outside_tmp = Path(self.folder.name) / "outside_tmp"
        outside_tmp.mkdir(mode=0o755)
        shutil.rmtree(tmp_dir)
        os.symlink(outside_tmp, tmp_dir)
        with self.assertRaises(MediaError) as ctx:
            store_media(
                self.db,
                "tmp-symlink-test",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(photo),
                storage_root=self.root,
            )
        self.assertEqual(ctx.exception.status, 500)
        self.assertEqual(list(outside_tmp.iterdir()), [])
        self.assertEqual(outside_tmp.stat().st_mode & 0o777, 0o755)

    def test_db_failure_cleans_up_new_object_file(self):
        photo = fake_jpeg(b"rollback")
        with patch("server.media.os.replace", side_effect=OSError("disk error")):
            with self.assertRaises(OSError):
                store_media(
                    self.db,
                    "fail-1",
                    photo,
                    content_type="image/jpeg",
                    owner=self.owner_in,
                    checksum=digest(photo),
                    storage_root=self.root,
                )
        self.assertEqual(stored_files(self.root), [])
        self.assertEqual(temp_files(self.root), [])

        # Simulate SQLite error after file move via a trigger.
        self.db.execute(
            """
            CREATE TRIGGER fail_media_insert BEFORE INSERT ON media_objects
            BEGIN SELECT RAISE(ABORT, 'forced insert failure'); END
            """
        )
        with self.assertRaises(sqlite3.IntegrityError):
            store_media(
                self.db,
                "fail-2",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(photo),
                storage_root=self.root,
            )
        self.assertEqual(stored_files(self.root), [])
        self.assertEqual(temp_files(self.root), [])

    def test_unverified_record_cannot_be_retrieved_or_linked(self):
        self.db.execute(
            """
            INSERT INTO media_objects (
                media_id, object_key, content_type, media_kind, size_bytes, sha256,
                owner_unit_id, owner_tenancy_id, owner_inspection_id,
                room, observation_date, captured_at, initial_item_ids_json, verified
            )
            VALUES ('pend-1', 'objects/00/00.jpg', 'image/jpeg', 'photo', 10, ?,
                    'unit-demo', 'stay-demo', 'in-demo', '', NULL, NULL, '[]', 0)
            """,
            ("a" * 64,),
        )
        self.db.commit()
        with self.assertRaises(MediaError) as ctx:
            retrieve_media(self.db, "pend-1", storage_root=self.root)
        self.assertEqual(ctx.exception.status, 409)
        with self.assertRaises(MediaError) as ctx:
            link_media(self.db, "pend-1", inspection_id="in-demo", item_id="1")
        self.assertEqual(ctx.exception.status, 409)
        with self.assertRaises(MediaError) as ctx:
            verify_item_media(self.db, inspection_id="in-demo", item_id="1", media_ids=["pend-1"])
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(list_media(self.db, inspection_id="in-demo"), [])

    def test_concurrent_retries_keep_single_copy(self):
        photo = fake_jpeg(b"concurrent")
        checksum = digest(photo)

        def upload(_):
            conn = sqlite3.connect(self.db_path, timeout=10)
            try:
                return store_media(
                    conn,
                    "race-1",
                    photo,
                    content_type="image/jpeg",
                    owner=self.owner_out,
                    checksum=checksum,
                    room="Entrance",
                    observation_date="2026-12-15",
                    item_ids=["3"],
                    storage_root=self.root,
                )
            finally:
                conn.close()

        with ThreadPoolExecutor(max_workers=6) as pool:
            receipts = list(pool.map(upload, range(6)))
        self.assertTrue(all(r == receipts[0] for r in receipts))
        self.assertEqual(len(stored_files(self.root)), 1)
        self.assertEqual(temp_files(self.root), [])

    def test_retry_conflict_and_busy_tx_skip_temp_write_and_restore_fk_pragma(self):
        photo = fake_jpeg(b"fast-path")
        other = fake_jpeg(b"different")
        self.db.execute("PRAGMA foreign_keys = OFF")
        first = store_media(
            self.db,
            "fast-1",
            photo,
            content_type="image/jpeg",
            owner=self.owner_in,
            checksum=digest(photo),
            storage_root=self.root,
        )
        self.assertEqual(self.db.execute("PRAGMA foreign_keys").fetchone()[0], 0)
        self.db.execute("PRAGMA foreign_keys = ON")
        with patch("server.media._write_verified_temp", side_effect=AssertionError("should skip temp write")):
            replayed = store_media(
                self.db,
                "fast-1",
                photo,
                content_type="image/jpeg",
                owner=self.owner_in,
                checksum=digest(photo),
                storage_root=self.root,
            )
            self.assertEqual(replayed, first)
            with self.assertRaises(MediaError) as ctx:
                store_media(
                    self.db,
                    "fast-1",
                    other,
                    content_type="image/jpeg",
                    owner=self.owner_in,
                    checksum=digest(other),
                    storage_root=self.root,
                )
            self.assertEqual(ctx.exception.status, 409)
            self.db.execute("BEGIN IMMEDIATE")
            try:
                with self.assertRaises(RuntimeError):
                    store_media(
                        self.db,
                        "fast-busy",
                        photo,
                        content_type="image/jpeg",
                        owner=self.owner_in,
                        checksum=digest(photo),
                        storage_root=self.root,
                    )
            finally:
                self.db.rollback()
        self.assertEqual(self.db.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        self.assertEqual(temp_files(self.root), [])


if __name__ == "__main__":
    unittest.main()
