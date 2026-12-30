"""Durable offline sync change feed, tombstones, and operation receipts.

Pure Python standard-library module with no Flask or fixture dependency.
Installs durable SQLite tables alongside (never inside) the rebuildable
``demo`` table so re-seeding never discards sync history, tombstones, or
idempotency receipts.

Supports:
- Strictly monotonic cursor pagination for ``GET /v1/changes?after={cursor}``
- Ordered upserts and deletions (with tombstones guarding against stale
  resurrection)
- Retry-safe operation receipts so lost acknowledgements never double-write
- Atomic participation inside caller transactions (or standalone transactions)
- Integration bridges for B1 inspections, B4 verified media, P1 order changes,
  and P2 contractors
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import itertools
import json
import sqlite3
from typing import Any
from unicodedata import category

ENTITY_TYPES = (
    "inspection",
    "media",
    "work_order",
    "contractor",
    "task",
    "apartment_status",
    "reply",
    "message",
    "thread",
    "report",
    "inspection_completion",
    "export_job",
)
_ENTITY_TYPE_SET = frozenset(ENTITY_TYPES)

ACTIONS = ("upsert", "delete")
_ACTION_SET = frozenset(ACTIONS)

DEFAULT_LIMIT = 100
MAX_LIMIT = 500
MAX_ID_LEN = 256
MAX_REASON_LEN = 500
MAX_PAYLOAD_BYTES = 1024 * 1024  # 1 MiB guard so binary media uses B4

URI_PREFIXES = (
    "file:",
    "http:",
    "https:",
    "content:",
    "data:",
    "blob:",
    "javascript:",
    "mailto:",
    "tel:",
)

FORBIDDEN_PAYLOAD_KEYS = frozenset(
    {
        "object_key",
        "objectKey",
        "file_path",
        "filePath",
        "local_path",
        "localPath",
        "local_uri",
        "localUri",
        "storage_path",
        "storagePath",
        "storage_key",
        "storageKey",
        "storage_root",
        "storageRoot",
        "password",
        "secret",
        "api_key",
        "apiKey",
        "access_token",
        "accessToken",
        "refresh_token",
        "refreshToken",
        "private_key",
        "privateKey",
    }
)

_SAVEPOINT_COUNTER = itertools.count(1)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS sync_changes (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL,
    entity_type TEXT NOT NULL CHECK (entity_type IN (
        'inspection',
        'media',
        'work_order',
        'contractor',
        'task',
        'apartment_status',
        'reply',
        'message',
        'thread',
        'report',
        'inspection_completion',
        'export_job'
    )),
    entity_id TEXT NOT NULL,
    unit_id TEXT,
    action TEXT NOT NULL CHECK (action IN ('upsert', 'delete')),
    revision INTEGER CHECK (revision IS NULL OR revision >= 0),
    payload_json TEXT,
    request_hash BLOB NOT NULL,
    occurred_at TEXT NOT NULL,
    UNIQUE (operation_id, entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_changes_entity
    ON sync_changes (entity_type, entity_id, cursor);

CREATE INDEX IF NOT EXISTS idx_sync_changes_unit
    ON sync_changes (unit_id, cursor);

CREATE INDEX IF NOT EXISTS idx_sync_changes_operation
    ON sync_changes (operation_id, cursor);

CREATE TABLE IF NOT EXISTS sync_tombstones (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    unit_id TEXT,
    operation_id TEXT NOT NULL,
    deleted_revision INTEGER CHECK (deleted_revision IS NULL OR deleted_revision >= 0),
    deleted_at TEXT NOT NULL,
    cursor INTEGER NOT NULL REFERENCES sync_changes(cursor),
    reason TEXT,
    PRIMARY KEY (entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_tombstones_unit
    ON sync_tombstones (unit_id, entity_type);

CREATE TABLE IF NOT EXISTS sync_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    request_hash BLOB NOT NULL,
    status_code INTEGER NOT NULL CHECK (status_code BETWEEN 100 AND 599),
    response_json TEXT NOT NULL,
    cursor INTEGER REFERENCES sync_changes(cursor),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_bridges (
    source_name TEXT PRIMARY KEY NOT NULL,
    last_cursor INTEGER NOT NULL DEFAULT 0 CHECK (last_cursor >= 0),
    updated_at TEXT NOT NULL
);
"""


class SyncError(ValueError):
    """Structured domain, validation, or concurrency error for HTTP adapters."""

    def __init__(
        self,
        message: str,
        *,
        status: int = 422,
        field: str | None = None,
        entity_type: str | None = None,
        entity_id: str | None = None,
        operation_id: str | None = None,
        latest_cursor: int | None = None,
        reset_required: bool = False,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.field = field
        self.entity_type = entity_type
        self.entity_id = entity_id
        self.operation_id = operation_id
        self.latest_cursor = latest_cursor
        self.reset_required = reset_required

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"error": self.message}
        if self.field is not None:
            payload["field"] = self.field
        if self.entity_type is not None:
            payload["entityType"] = self.entity_type
        if self.entity_id is not None:
            payload["entityId"] = self.entity_id
        if self.operation_id is not None:
            payload["operationId"] = self.operation_id
        if self.latest_cursor is not None:
            payload["latestCursor"] = self.latest_cursor
        if self.reset_required:
            payload["resetRequired"] = True
        return payload


def initialize(db: sqlite3.Connection) -> None:
    """Install durable sync tables once at startup on an idle connection."""
    if db.in_transaction:
        raise RuntimeError("Initialize sync tables outside a transaction")
    previous_fk = db.execute("PRAGMA foreign_keys").fetchone()[0]
    try:
        db.executescript(SCHEMA_SQL)
    finally:
        if not db.in_transaction:
            db.execute(f"PRAGMA foreign_keys = {1 if previous_fk else 0}")


@contextmanager
def _write_scope(db: sqlite3.Connection):
    """Run atomically in a new BEGIN IMMEDIATE transaction or nested SAVEPOINT."""
    if db.in_transaction:
        sp = f"sync_sp_{next(_SAVEPOINT_COUNTER)}"
        db.execute(f"SAVEPOINT {sp}")
        try:
            yield
        except BaseException:
            db.execute(f"ROLLBACK TO SAVEPOINT {sp}")
            db.execute(f"RELEASE SAVEPOINT {sp}")
            raise
        else:
            db.execute(f"RELEASE SAVEPOINT {sp}")
        return

    previous_fk = db.execute("PRAGMA foreign_keys").fetchone()[0]
    try:
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("BEGIN IMMEDIATE")
        try:
            yield
            db.execute("COMMIT")
        finally:
            if db.in_transaction:
                db.execute("ROLLBACK")
    finally:
        if not db.in_transaction:
            db.execute(f"PRAGMA foreign_keys = {1 if previous_fk else 0}")


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _normalize_timestamp(value: Any, *, field: str = "occurredAt") -> str:
    if value is None:
        return _utc_now()
    if not isinstance(value, str):
        raise SyncError(f"{field} must be an ISO-8601 UTC timestamp", status=422, field=field)
    raw = value.strip()
    if not raw or "T" not in raw or not (raw.endswith("Z") or raw.endswith("+00:00")):
        raise SyncError(
            f"{field} must use ISO-8601 UTC format ending in Z or +00:00",
            status=422,
            field=field,
        )
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        raise SyncError(f"Invalid {field} timestamp", status=422, field=field) from None
    if parsed.tzinfo is None or parsed.utcoffset() is None or parsed.utcoffset().total_seconds() != 0:
        raise SyncError(f"{field} must be in UTC", status=422, field=field)
    utc = parsed.astimezone(timezone.utc)
    return utc.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _validate_opaque_id(
    value: Any,
    *,
    field: str,
    allow_none: bool = False,
) -> str | None:
    if value is None:
        if allow_none:
            return None
        raise SyncError(f"{field} is required", status=422, field=field)
    if (
        not isinstance(value, str)
        or not value
        or len(value) > MAX_ID_LEN
        or value in (".", "..")
        or "/" in value
        or "\\" in value
        or value.lower().startswith(URI_PREFIXES)
        or any(ch.isspace() or category(ch) in ("Cc", "Cf", "Cs") for ch in value)
    ):
        raise SyncError(
            f"{field} must be a non-empty opaque ID without paths, URLs, or whitespace",
            status=422,
            field=field,
        )
    return value


def _validate_entity_type(value: Any, *, field: str = "entityType") -> str:
    if not isinstance(value, str) or value not in _ENTITY_TYPE_SET:
        raise SyncError(f"Unsupported {field}", status=422, field=field)
    return value


def _validate_action(value: Any, *, field: str = "action") -> str:
    if not isinstance(value, str) or value not in _ACTION_SET:
        raise SyncError(f"Invalid {field}; expected 'upsert' or 'delete'", status=422, field=field)
    return value


def _validate_revision(value: Any, *, field: str = "revision") -> int | None:
    if value is None:
        return None
    if type(value) is not int or value < 0 or value >= 2**63:
        raise SyncError(f"{field} must be a non-negative integer or null", status=422, field=field)
    return value


def _validate_reason(value: Any, *, field: str = "reason") -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise SyncError(f"{field} must be text or null", status=422, field=field)
    if any(category(ch) in ("Cc", "Cf", "Cs") for ch in value):
        raise SyncError(f"{field} contains forbidden control characters", status=422, field=field)
    cleaned = value.strip()
    if len(cleaned) > MAX_REASON_LEN:
        raise SyncError(f"{field} exceeds maximum length", status=422, field=field)
    return cleaned or None


def _check_safe_payload(obj: Any, *, field: str = "payload", depth: int = 0) -> None:
    """Reject forbidden private storage paths, credentials, and deeply nested payloads."""
    if depth > 24:
        raise SyncError(f"{field} exceeds maximum nesting depth", status=422, field=field)
    if isinstance(obj, Mapping):
        for key, val in obj.items():
            if not isinstance(key, str):
                raise SyncError(f"{field} keys must be strings", status=422, field=field)
            if key in FORBIDDEN_PAYLOAD_KEYS:
                raise SyncError(
                    f"{field} cannot include private storage or credential field {key!r}",
                    status=422,
                    field=field,
                )
            _check_safe_payload(val, field=field, depth=depth + 1)
    elif isinstance(obj, list):
        for entry in obj:
            _check_safe_payload(entry, field=field, depth=depth + 1)


def _canonical_json(value: Any, *, field: str = "payload", check_safe: bool = True) -> str:
    if check_safe:
        _check_safe_payload(value, field=field)
    try:
        encoded = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)
        raw_bytes = encoded.encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError):
        raise SyncError(
            f"{field} must be valid UTF-8 JSON with finite numbers",
            status=422,
            field=field,
        ) from None
    if len(raw_bytes) > MAX_PAYLOAD_BYTES:
        raise SyncError(f"{field} exceeds maximum allowed size", status=413, field=field)
    return encoded


def _hash_canonical(data: Any, *, field: str = "payload") -> bytes:
    return sha256(_canonical_json(data, field=field, check_safe=False).encode("utf-8")).digest()


def _row_to_change(row: Any) -> dict[str, Any]:
    return {
        "cursor": row[0],
        "operationId": row[1],
        "entityType": row[2],
        "entityId": row[3],
        "unitId": row[4],
        "action": row[5],
        "revision": row[6],
        "occurredAt": row[8],
        "payload": json.loads(row[7]) if row[7] is not None else None,
    }


def _row_to_tombstone(row: Any) -> dict[str, Any]:
    return {
        "entityType": row[0],
        "entityId": row[1],
        "unitId": row[2],
        "operationId": row[3],
        "deletedRevision": row[4],
        "deletedAt": row[5],
        "cursor": row[6],
        "reason": row[7],
    }


def _latest_cursor_in_snapshot(db: sqlite3.Connection) -> int:
    max_row = db.execute("SELECT COALESCE(MAX(cursor), 0) FROM sync_changes").fetchone()
    max_cursor = int(max_row[0]) if max_row else 0
    seq_exists = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'"
    ).fetchone()
    if seq_exists:
        seq_row = db.execute(
            "SELECT seq FROM sqlite_sequence WHERE name = 'sync_changes'"
        ).fetchone()
        if seq_row and seq_row[0] is not None:
            max_cursor = max(max_cursor, int(seq_row[0]))
    return max_cursor


def get_latest_cursor(db: sqlite3.Connection) -> int:
    """Return the latest monotonic change cursor (0 when no changes exist)."""
    return _latest_cursor_in_snapshot(db)


def record_change(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    entity_type: str,
    entity_id: str,
    action: str,
    payload: Mapping[str, Any] | None = None,
    unit_id: str | None = None,
    revision: int | None = None,
    occurred_at: str | None = None,
    reason: str | None = None,
    allow_resurrect: bool = False,
) -> dict[str, Any]:
    """Append an ordered upsert or deletion to ``sync_changes``.

    Idempotent on exact replay of ``(operation_id, entity_type, entity_id, action)``
    with the same semantic content. Raises HTTP 409 ``SyncError`` when an
    operation ID is reused with a different payload or when a stale upsert tries
    to overwrite a tombstoned entity.
    """
    valid_op = _validate_opaque_id(operation_id, field="operationId")
    assert valid_op is not None
    valid_type = _validate_entity_type(entity_type)
    valid_entity = _validate_opaque_id(entity_id, field="entityId")
    assert valid_entity is not None
    valid_action = _validate_action(action)
    valid_unit = _validate_opaque_id(unit_id, field="unitId", allow_none=True)
    valid_rev = _validate_revision(revision)
    valid_reason = _validate_reason(reason)
    timestamp = _normalize_timestamp(occurred_at)

    if valid_action == "upsert":
        if not isinstance(payload, Mapping):
            raise SyncError("Upsert change requires a JSON object payload", status=422, field="payload")
        payload_dict = dict(payload)
        payload_json: str | None = _canonical_json(payload_dict, field="payload")
    else:
        if payload is not None:
            if not isinstance(payload, Mapping):
                raise SyncError("Delete payload must be a JSON object or null", status=422, field="payload")
            payload_dict = dict(payload)
            if valid_reason is not None and "reason" not in payload_dict:
                payload_dict["reason"] = valid_reason
            payload_json = _canonical_json(payload_dict, field="payload")
        elif valid_reason is not None:
            payload_json = _canonical_json({"reason": valid_reason}, field="payload")
        else:
            payload_json = None

    request_hash = _hash_canonical(
        {
            "operationId": valid_op,
            "entityType": valid_type,
            "entityId": valid_entity,
            "unitId": valid_unit,
            "action": valid_action,
            "revision": valid_rev,
            "payload": json.loads(payload_json) if payload_json is not None else None,
            "reason": valid_reason,
        },
        field="payload",
    )

    with _write_scope(db):
        existing = db.execute(
            """
            SELECT cursor, operation_id, entity_type, entity_id, unit_id,
                   action, revision, payload_json, occurred_at, request_hash
            FROM sync_changes
            WHERE operation_id = ? AND entity_type = ? AND entity_id = ?
            """,
            (valid_op, valid_type, valid_entity),
        ).fetchone()
        if existing is not None:
            if existing[9] != request_hash:
                raise SyncError(
                    "Operation ID already used for a different sync change",
                    status=409,
                    field="operationId",
                    entity_type=valid_type,
                    entity_id=valid_entity,
                    operation_id=valid_op,
                )
            return _row_to_change(existing)

        if valid_action == "upsert":
            tomb = db.execute(
                """
                SELECT deleted_revision
                FROM sync_tombstones
                WHERE entity_type = ? AND entity_id = ?
                """,
                (valid_type, valid_entity),
            ).fetchone()
            if tomb is not None:
                deleted_rev = tomb[0]
                is_stale = (
                    not allow_resurrect
                    and (
                        deleted_rev is None
                        or valid_rev is None
                        or valid_rev <= deleted_rev
                    )
                )
                if is_stale:
                    raise SyncError(
                        "Cannot apply stale upsert to a deleted entity",
                        status=409,
                        entity_type=valid_type,
                        entity_id=valid_entity,
                        operation_id=valid_op,
                    )
                db.execute(
                    "DELETE FROM sync_tombstones WHERE entity_type = ? AND entity_id = ?",
                    (valid_type, valid_entity),
                )

        cur = db.execute(
            """
            INSERT INTO sync_changes
                (operation_id, entity_type, entity_id, unit_id, action,
                 revision, payload_json, request_hash, occurred_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                valid_op,
                valid_type,
                valid_entity,
                valid_unit,
                valid_action,
                valid_rev,
                payload_json,
                request_hash,
                timestamp,
            ),
        )
        new_cursor = int(cur.lastrowid)

        if valid_action == "delete":
            db.execute(
                """
                INSERT INTO sync_tombstones
                    (entity_type, entity_id, unit_id, operation_id,
                     deleted_revision, deleted_at, cursor, reason)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(entity_type, entity_id) DO UPDATE SET
                    unit_id = excluded.unit_id,
                    operation_id = excluded.operation_id,
                    deleted_revision = excluded.deleted_revision,
                    deleted_at = excluded.deleted_at,
                    cursor = excluded.cursor,
                    reason = excluded.reason
                """,
                (
                    valid_type,
                    valid_entity,
                    valid_unit,
                    valid_op,
                    valid_rev,
                    timestamp,
                    new_cursor,
                    valid_reason,
                ),
            )

        row = db.execute(
            """
            SELECT cursor, operation_id, entity_type, entity_id, unit_id,
                   action, revision, payload_json, occurred_at
            FROM sync_changes
            WHERE cursor = ?
            """,
            (new_cursor,),
        ).fetchone()
        assert row is not None
        return _row_to_change(row)


def record_upsert(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    entity_type: str,
    entity_id: str,
    payload: Mapping[str, Any],
    unit_id: str | None = None,
    revision: int | None = None,
    occurred_at: str | None = None,
    allow_resurrect: bool = False,
) -> dict[str, Any]:
    """Convenience wrapper to append an upsert change."""
    return record_change(
        db,
        operation_id=operation_id,
        entity_type=entity_type,
        entity_id=entity_id,
        action="upsert",
        payload=payload,
        unit_id=unit_id,
        revision=revision,
        occurred_at=occurred_at,
        allow_resurrect=allow_resurrect,
    )


def record_delete(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    entity_type: str,
    entity_id: str,
    unit_id: str | None = None,
    revision: int | None = None,
    reason: str | None = None,
    payload: Mapping[str, Any] | None = None,
    occurred_at: str | None = None,
) -> dict[str, Any]:
    """Convenience wrapper to append a deletion change and update tombstones."""
    return record_change(
        db,
        operation_id=operation_id,
        entity_type=entity_type,
        entity_id=entity_id,
        action="delete",
        payload=payload,
        unit_id=unit_id,
        revision=revision,
        reason=reason,
        occurred_at=occurred_at,
    )


def record_batch(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    events: Iterable[Mapping[str, Any]],
    occurred_at: str | None = None,
) -> list[dict[str, Any]]:
    """Atomically append multiple entity changes belonging to one operation."""
    valid_op = _validate_opaque_id(operation_id, field="operationId")
    assert valid_op is not None
    event_list = list(events)
    if not event_list:
        raise SyncError("Batch must contain at least one change event", status=422, field="events")
    timestamp = _normalize_timestamp(occurred_at)
    results: list[dict[str, Any]] = []
    with _write_scope(db):
        for event in event_list:
            if not isinstance(event, Mapping):
                raise SyncError("Each batch event must be an object", status=422, field="events")
            results.append(
                record_change(
                    db,
                    operation_id=valid_op,
                    entity_type=event.get("entityType"),
                    entity_id=event.get("entityId"),
                    action=event.get("action", "upsert"),
                    payload=event.get("payload"),
                    unit_id=event.get("unitId"),
                    revision=event.get("revision"),
                    reason=event.get("reason"),
                    occurred_at=event.get("occurredAt", timestamp),
                    allow_resurrect=bool(event.get("allowResurrect", False)),
                )
            )
    return results


def parse_changes_query(args: Mapping[str, Any]) -> dict[str, Any]:
    """Validate HTTP query parameters for ``GET /v1/changes``."""
    raw_after = args.get("after")
    if raw_after is None or raw_after == "":
        after = 0
    elif isinstance(raw_after, str):
        if len(raw_after) > 19 or not raw_after.isascii() or not raw_after.isdecimal():
            raise SyncError("Cursor 'after' must be a non-negative integer", status=422, field="after")
        after = int(raw_after)
        if after >= 2**63:
            raise SyncError("Cursor 'after' is out of range", status=422, field="after")
    elif type(raw_after) is int and 0 <= raw_after < 2**63:
        after = raw_after
    else:
        raise SyncError("Cursor 'after' must be a non-negative integer", status=422, field="after")

    raw_limit = args.get("limit")
    if raw_limit is None or raw_limit == "":
        limit = DEFAULT_LIMIT
    elif isinstance(raw_limit, str):
        if len(raw_limit) > 10 or not raw_limit.isascii() or not raw_limit.isdecimal():
            raise SyncError("Query 'limit' must be a positive integer", status=422, field="limit")
        limit = int(raw_limit)
    elif type(raw_limit) is int:
        limit = raw_limit
    else:
        raise SyncError("Query 'limit' must be a positive integer", status=422, field="limit")
    if limit < 1 or limit > MAX_LIMIT:
        raise SyncError(
            f"Query 'limit' must be between 1 and {MAX_LIMIT}",
            status=422,
            field="limit",
        )

    raw_types = args.get("entityTypes")
    if raw_types is None:
        raw_types = args.get("entityType")
    entity_types: list[str] | None = None
    if raw_types is not None and raw_types != "":
        if isinstance(raw_types, str):
            parts = [part.strip() for part in raw_types.split(",") if part.strip()]
        elif isinstance(raw_types, Iterable):
            parts = list(raw_types)
        else:
            raise SyncError("entityTypes must be a comma-separated list", status=422, field="entityTypes")
        if not parts:
            raise SyncError("entityTypes cannot be empty", status=422, field="entityTypes")
        entity_types = [_validate_entity_type(part, field="entityTypes") for part in parts]

    raw_unit = args.get("unitId")
    unit_id = (
        _validate_opaque_id(raw_unit, field="unitId")
        if raw_unit is not None and raw_unit != ""
        else None
    )

    return {
        "after": after,
        "limit": limit,
        "entity_types": entity_types,
        "unit_id": unit_id,
    }


def list_changes(
    db: sqlite3.Connection,
    *,
    after: int = 0,
    limit: int = DEFAULT_LIMIT,
    entity_types: Iterable[str] | None = None,
    unit_id: str | None = None,
) -> dict[str, Any]:
    """Return ordered upserts and deletions after ``after`` with pagination metadata.

    Implements ``GET /v1/changes?after={cursor}``. Reads ``latestCursor`` and
    the page rows from the same snapshot so concurrent writes are never skipped.
    Raises HTTP 409 (``resetRequired=True``) when ``after > latestCursor``.
    """
    if type(after) is not int or after < 0 or after >= 2**63:
        raise SyncError("Cursor 'after' must be a non-negative integer", status=422, field="after")
    if type(limit) is not int or limit < 1 or limit > MAX_LIMIT:
        raise SyncError(
            f"Query 'limit' must be between 1 and {MAX_LIMIT}",
            status=422,
            field="limit",
        )
    valid_unit = _validate_opaque_id(unit_id, field="unitId", allow_none=True)

    valid_types: list[str] | None = None
    if entity_types is not None:
        raw_list = list(entity_types)
        if not raw_list:
            raise SyncError("entityTypes cannot be empty", status=422, field="entityTypes")
        valid_types = list(dict.fromkeys(_validate_entity_type(t, field="entityTypes") for t in raw_list))

    started_read_tx = False
    if not db.in_transaction:
        db.execute("BEGIN DEFERRED")
        started_read_tx = True
    try:
        latest_cursor = _latest_cursor_in_snapshot(db)
        if after > latest_cursor:
            raise SyncError(
                "Sync cursor is ahead of server history; reset cursor to resync",
                status=409,
                field="after",
                latest_cursor=latest_cursor,
                reset_required=True,
            )

        clauses = ["cursor > ?", "cursor <= ?"]
        params: list[Any] = [after, latest_cursor]
        if valid_types is not None:
            placeholders = ", ".join("?" for _ in valid_types)
            clauses.append(f"entity_type IN ({placeholders})")
            params.extend(valid_types)
        if valid_unit is not None:
            clauses.append("unit_id = ?")
            params.append(valid_unit)

        rows = db.execute(
            f"""
            SELECT cursor, operation_id, entity_type, entity_id, unit_id,
                   action, revision, payload_json, occurred_at
            FROM sync_changes
            WHERE {' AND '.join(clauses)}
            ORDER BY cursor ASC
            LIMIT ?
            """,
            (*params, limit + 1),
        ).fetchall()
    finally:
        if started_read_tx and db.in_transaction:
            db.execute("ROLLBACK")

    has_more = len(rows) > limit
    page_rows = rows[:limit]
    changes = [_row_to_change(row) for row in page_rows]
    next_cursor = changes[-1]["cursor"] if has_more else latest_cursor

    return {
        "cursor": after,
        "nextCursor": next_cursor,
        "latestCursor": latest_cursor,
        "hasMore": has_more,
        "changes": changes,
    }


def get_tombstone(
    db: sqlite3.Connection,
    entity_type: str,
    entity_id: str,
) -> dict[str, Any] | None:
    """Look up the active deletion tombstone for an entity, if deleted."""
    valid_type = _validate_entity_type(entity_type)
    valid_entity = _validate_opaque_id(entity_id, field="entityId")
    row = db.execute(
        """
        SELECT entity_type, entity_id, unit_id, operation_id,
               deleted_revision, deleted_at, cursor, reason
        FROM sync_tombstones
        WHERE entity_type = ? AND entity_id = ?
        """,
        (valid_type, valid_entity),
    ).fetchone()
    return _row_to_tombstone(row) if row is not None else None


def list_tombstones(
    db: sqlite3.Connection,
    *,
    entity_types: Iterable[str] | None = None,
    unit_id: str | None = None,
) -> list[dict[str, Any]]:
    """List active deletion tombstones ordered by cursor."""
    valid_unit = _validate_opaque_id(unit_id, field="unitId", allow_none=True)
    clauses: list[str] = []
    params: list[Any] = []
    if entity_types is not None:
        valid_types = list(dict.fromkeys(_validate_entity_type(t, field="entityTypes") for t in entity_types))
        if not valid_types:
            raise SyncError("entityTypes cannot be empty", status=422, field="entityTypes")
        clauses.append(f"entity_type IN ({', '.join('?' for _ in valid_types)})")
        params.extend(valid_types)
    if valid_unit is not None:
        clauses.append("unit_id = ?")
        params.append(valid_unit)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = db.execute(
        f"""
        SELECT entity_type, entity_id, unit_id, operation_id,
               deleted_revision, deleted_at, cursor, reason
        FROM sync_tombstones
        {where}
        ORDER BY cursor ASC
        """,
        params,
    ).fetchall()
    return [_row_to_tombstone(row) for row in rows]


def get_operation_receipt(
    db: sqlite3.Connection,
    operation_id: str,
    *,
    request_payload: Any,
    resource_type: str | None = None,
    resource_id: str | None = None,
) -> dict[str, Any] | None:
    """Return a previously stored operation receipt or raise 409 on payload mismatch."""
    valid_op = _validate_opaque_id(operation_id, field="operationId")
    assert valid_op is not None
    valid_type = _validate_entity_type(resource_type, field="resourceType") if resource_type is not None else None
    valid_res_id = _validate_opaque_id(resource_id, field="resourceId", allow_none=True)
    digest = _hash_canonical(request_payload, field="requestPayload")

    row = db.execute(
        """
        SELECT operation_id, resource_type, resource_id, request_hash,
               status_code, response_json, cursor, created_at
        FROM sync_operations
        WHERE operation_id = ?
        """,
        (valid_op,),
    ).fetchone()
    if row is None:
        return None
    if row[3] != digest:
        raise SyncError(
            "Operation ID already used for a different request",
            status=409,
            field="operationId",
            operation_id=valid_op,
        )
    if valid_type is not None and row[1] != valid_type:
        raise SyncError(
            "Operation ID already used for a different resource type",
            status=409,
            field="operationId",
            operation_id=valid_op,
        )
    if valid_res_id is not None and row[2] != valid_res_id:
        raise SyncError(
            "Operation ID already used for a different resource",
            status=409,
            field="operationId",
            operation_id=valid_op,
        )
    return {
        "operationId": row[0],
        "resourceType": row[1],
        "resourceId": row[2],
        "statusCode": row[4],
        "response": json.loads(row[5]),
        "cursor": row[6],
        "createdAt": row[7],
    }


def save_operation_receipt(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    resource_type: str,
    resource_id: str,
    request_payload: Any,
    response_payload: Any,
    status_code: int = 200,
    cursor: int | None = None,
    created_at: str | None = None,
) -> dict[str, Any]:
    """Persist an idempotent operation receipt for lost-acknowledgement retries."""
    valid_op = _validate_opaque_id(operation_id, field="operationId")
    assert valid_op is not None
    valid_type = _validate_entity_type(resource_type, field="resourceType")
    valid_res_id = _validate_opaque_id(resource_id, field="resourceId")
    assert valid_res_id is not None
    if type(status_code) is not int or not (100 <= status_code <= 599):
        raise SyncError("Invalid HTTP status code", status=422, field="statusCode")
    if cursor is not None and (type(cursor) is not int or cursor < 1):
        raise SyncError("Invalid sync cursor", status=422, field="cursor")
    timestamp = _normalize_timestamp(created_at, field="createdAt")
    digest = _hash_canonical(request_payload, field="requestPayload")
    response_json = _canonical_json(response_payload, field="responsePayload")

    with _write_scope(db):
        existing = get_operation_receipt(
            db,
            valid_op,
            request_payload=request_payload,
            resource_type=valid_type,
            resource_id=valid_res_id,
        )
        if existing is not None:
            return existing
        db.execute(
            """
            INSERT INTO sync_operations
                (operation_id, resource_type, resource_id, request_hash,
                 status_code, response_json, cursor, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                valid_op,
                valid_type,
                valid_res_id,
                digest,
                status_code,
                response_json,
                cursor,
                timestamp,
            ),
        )
    return {
        "operationId": valid_op,
        "resourceType": valid_type,
        "resourceId": valid_res_id,
        "statusCode": status_code,
        "response": json.loads(response_json),
        "cursor": cursor,
        "createdAt": timestamp,
    }


def execute_idempotent(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    resource_type: str,
    resource_id: str,
    request_payload: Any,
    handler: Callable[[sqlite3.Connection], tuple[dict[str, Any], int, int | None]],
) -> tuple[dict[str, Any], int, bool]:
    """Execute ``handler(db)`` at most once for ``operation_id`` in one transaction.

    ``handler`` returns ``(response_dict, status_code, change_cursor_or_none)``.
    Returns ``(response_dict, status_code, replayed)``.
    """
    valid_op = _validate_opaque_id(operation_id, field="operationId")
    assert valid_op is not None
    valid_type = _validate_entity_type(resource_type, field="resourceType")
    valid_res_id = _validate_opaque_id(resource_id, field="resourceId")
    assert valid_res_id is not None

    with _write_scope(db):
        existing = get_operation_receipt(
            db,
            valid_op,
            request_payload=request_payload,
            resource_type=valid_type,
            resource_id=valid_res_id,
        )
        if existing is not None:
            return existing["response"], existing["statusCode"], True
        response, status_code, change_cursor = handler(db)
        save_operation_receipt(
            db,
            operation_id=valid_op,
            resource_type=valid_type,
            resource_id=valid_res_id,
            request_payload=request_payload,
            response_payload=response,
            status_code=status_code,
            cursor=change_cursor,
        )
        return response, status_code, False


# ---------------------------------------------------------------------------
# Integration bridges for B1, B4, P1, and P2 durable modules
# ---------------------------------------------------------------------------


def record_inspection_change(
    db: sqlite3.Connection,
    draft: Mapping[str, Any],
    *,
    operation_id: str,
    occurred_at: str | None = None,
) -> dict[str, Any]:
    """Record a B1 ``save_draft`` snapshot into ``sync_changes``."""
    if not isinstance(draft, Mapping):
        raise SyncError("Inspection snapshot must be an object", status=422, field="draft")
    inspection_id = _validate_opaque_id(draft.get("inspectionId"), field="inspectionId")
    unit_id = _validate_opaque_id(draft.get("unitId"), field="unitId")
    tenancy_id = _validate_opaque_id(draft.get("tenancyId"), field="tenancyId")
    revision = _validate_revision(draft.get("revision"))
    if revision is None or revision < 1:
        raise SyncError("Saved inspection requires revision >= 1", status=422, field="revision")
    assert inspection_id is not None and unit_id is not None and tenancy_id is not None
    kind = draft.get("kind")
    if kind not in ("move_in", "move_out"):
        raise SyncError("Inspection kind must be 'move_in' or 'move_out'", status=422, field="kind")
    step = draft.get("step")
    if step not in ("capture", "review", "repairs"):
        raise SyncError("Inspection step must be 'capture', 'review', or 'repairs'", status=422, field="step")
    baseline_id = _validate_opaque_id(draft.get("baselineId"), field="baselineId", allow_none=True)
    if kind == "move_in" and baseline_id is not None:
        raise SyncError("A move_in inspection cannot have a baselineId", status=422, field="baselineId")
    if kind == "move_out" and (baseline_id is None or baseline_id == inspection_id):
        raise SyncError("A move_out inspection requires a distinct baselineId", status=422, field="baselineId")

    payload = {
        "inspectionId": inspection_id,
        "unitId": unit_id,
        "tenancyId": tenancy_id,
        "kind": kind,
        "baselineId": baseline_id,
        "revision": revision,
        "step": step,
        "savedAt": draft.get("savedAt"),
        "checklist": draft.get("checklist", []),
        "observations": draft.get("observations", []),
        "unresolvedItemIds": draft.get("unresolvedItemIds", []),
    }
    return record_upsert(
        db,
        operation_id=operation_id,
        entity_type="inspection",
        entity_id=inspection_id,
        unit_id=unit_id,
        revision=revision,
        payload=payload,
        occurred_at=occurred_at or draft.get("savedAt"),
    )


def record_media_change(
    db: sqlite3.Connection,
    receipt: Mapping[str, Any],
    *,
    operation_id: str | None = None,
    occurred_at: str | None = None,
) -> dict[str, Any]:
    """Record a verified B4 media receipt into ``sync_changes``.

    Unverified media stays pending and is rejected here. Never stores local
    filesystem paths or internal object keys.
    """
    if not isinstance(receipt, Mapping):
        raise SyncError("Media receipt must be an object", status=422, field="receipt")
    if receipt.get("verified") is not True:
        raise SyncError("Unverified media cannot be published to sync feed", status=409, field="verified")
    media_id = _validate_opaque_id(receipt.get("mediaId"), field="mediaId")
    assert media_id is not None
    owner = receipt.get("owner")
    if not isinstance(owner, Mapping):
        raise SyncError("Media receipt requires an owner object", status=422, field="owner")
    unit_id = _validate_opaque_id(owner.get("unitId"), field="owner.unitId")
    tenancy_id = _validate_opaque_id(owner.get("tenancyId"), field="owner.tenancyId")
    inspection_id = _validate_opaque_id(owner.get("inspectionId"), field="owner.inspectionId")
    assert unit_id is not None and tenancy_id is not None and inspection_id is not None
    digest = receipt.get("sha256")
    if (not isinstance(digest, str) or len(digest) != 64
            or any(ch not in "0123456789abcdefABCDEF" for ch in digest)):
        raise SyncError("Media receipt requires a 64-char sha256 digest", status=422, field="sha256")
    size_bytes = receipt.get("sizeBytes")
    if type(size_bytes) is not int or size_bytes <= 0:
        raise SyncError("Media receipt requires positive sizeBytes", status=422, field="sizeBytes")
    raw_item_ids = receipt.get("itemIds", [])
    if not isinstance(raw_item_ids, list):
        raise SyncError("Media receipt itemIds must be a list", status=422, field="itemIds")
    valid_item_ids = [_validate_opaque_id(item_id, field="itemIds") for item_id in raw_item_ids]

    resolved_op = operation_id
    if resolved_op is None:
        resolved_op = f"media:upsert:{media_id}:{digest[:16]}"
        if len(resolved_op) > MAX_ID_LEN:
            resolved_op = f"media:upsert:{sha256(resolved_op.encode('utf-8')).hexdigest()}"
    payload = {
        "mediaId": media_id,
        "verified": True,
        "mediaKind": receipt.get("mediaKind"),
        "contentType": receipt.get("contentType"),
        "sizeBytes": size_bytes,
        "sha256": digest,
        "owner": {
            "unitId": unit_id,
            "tenancyId": tenancy_id,
            "inspectionId": inspection_id,
        },
        "room": receipt.get("room", ""),
        "itemIds": valid_item_ids,
        "observationDate": receipt.get("observationDate"),
        "capturedAt": receipt.get("capturedAt"),
        "createdAt": receipt.get("createdAt"),
    }
    return record_upsert(
        db,
        operation_id=resolved_op,
        entity_type="media",
        entity_id=media_id,
        unit_id=unit_id,
        revision=1,
        payload=payload,
        occurred_at=occurred_at or receipt.get("createdAt"),
    )


def record_media_deletion(
    db: sqlite3.Connection,
    media_id: str,
    *,
    operation_id: str,
    unit_id: str | None = None,
    inspection_id: str | None = None,
    revision: int | None = None,
    reason: str | None = None,
    occurred_at: str | None = None,
) -> dict[str, Any]:
    """Record a media deletion/unlink tombstone."""
    valid_media = _validate_opaque_id(media_id, field="mediaId")
    assert valid_media is not None
    valid_inspection = _validate_opaque_id(inspection_id, field="inspectionId", allow_none=True)
    extra: dict[str, Any] = {"mediaId": valid_media}
    if valid_inspection is not None:
        extra["inspectionId"] = valid_inspection
    return record_delete(
        db,
        operation_id=operation_id,
        entity_type="media",
        entity_id=valid_media,
        unit_id=unit_id,
        revision=revision,
        reason=reason,
        payload=extra,
        occurred_at=occurred_at,
    )


def record_contractor_change(
    db: sqlite3.Connection,
    contractor: Mapping[str, Any],
    *,
    operation_id: str,
    occurred_at: str | None = None,
) -> dict[str, Any]:
    """Record a P2 contractor upsert or soft-delete tombstone.

    Accepts either a flat contractor dict (from ``create_contractor`` /
    ``update_contractor``) or P2's ``{"contractor": ..., "deleted": True}``
    envelope (from ``delete_contractor``).
    """
    if not isinstance(contractor, Mapping):
        raise SyncError("Contractor must be an object", status=422, field="contractor")
    wrapped_deleted = contractor.get("deleted") is True
    record = contractor.get("contractor") if isinstance(contractor.get("contractor"), Mapping) else contractor
    contractor_id = _validate_opaque_id(record.get("contractorId"), field="contractorId")
    assert contractor_id is not None
    revision = _validate_revision(record.get("revision"))
    is_deleted = wrapped_deleted or record.get("active") is False or record.get("deletedAt") is not None
    if is_deleted:
        return record_delete(
            db,
            operation_id=operation_id,
            entity_type="contractor",
            entity_id=contractor_id,
            revision=revision,
            reason="Removed from directory",
            payload={
                "contractorId": contractor_id,
                "active": False,
                "deletedAt": record.get("deletedAt"),
                "revision": revision,
            },
            occurred_at=occurred_at or record.get("deletedAt") or record.get("updatedAt"),
        )
    payload = {
        "contractorId": contractor_id,
        "name": record.get("name", ""),
        "trade": record.get("trade", ""),
        "phone": record.get("phone", ""),
        "email": record.get("email", ""),
        "revision": revision if revision is not None else 1,
        "active": True,
        "updatedAt": record.get("updatedAt"),
    }
    return record_upsert(
        db,
        operation_id=operation_id,
        entity_type="contractor",
        entity_id=contractor_id,
        revision=revision if revision is not None else 1,
        payload=payload,
        occurred_at=occurred_at or record.get("updatedAt"),
        allow_resurrect=True,
    )


def _table_exists(db: sqlite3.Connection, table_name: str) -> bool:
    row = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table_name,),
    ).fetchone()
    return row is not None


def ingest_order_changes(db: sqlite3.Connection) -> list[dict[str, Any]]:
    """Project any un-ingested P1 ``order_changes`` rows into ``sync_changes``.

    Safe to call repeatedly; uses ``sync_bridges`` to advance monotonically and
    returns only newly ingested change events.
    """
    if not _table_exists(db, "order_changes"):
        return []
    ingested: list[dict[str, Any]] = []
    with _write_scope(db):
        bridge = db.execute(
            "SELECT last_cursor FROM sync_bridges WHERE source_name = 'order_changes'"
        ).fetchone()
        last_cursor = int(bridge[0]) if bridge is not None else 0
        rows = db.execute(
            """
            SELECT cursor, operation_id, entity_type, entity_id,
                   unit_id, action, payload_json, created_at
            FROM order_changes
            WHERE cursor > ?
            ORDER BY cursor ASC
            """,
            (last_cursor,),
        ).fetchall()
        max_seen = last_cursor
        for row in rows:
            src_cursor, op_id, src_type, entity_id, unit_id, src_action, raw_payload, created_at = row
            max_seen = max(max_seen, int(src_cursor))
            payload = json.loads(raw_payload) if raw_payload else {}
            mapped_type = "task" if src_type == "task_resolution" else src_type
            if src_type == "task_resolution" or src_action == "resolve":
                payload = {**payload, "resolved": True, "sourceAction": src_action}
            revision = payload.get("revision") if isinstance(payload, dict) else None
            if type(revision) is not int or revision < 0:
                revision = None
            bridge_op = f"{op_id}:oc:{src_cursor}"
            if len(bridge_op) > MAX_ID_LEN:
                bridge_op = f"oc:{src_cursor}:{sha256(op_id.encode('utf-8')).hexdigest()[:32]}"
            change = record_upsert(
                db,
                operation_id=bridge_op,
                entity_type=mapped_type,
                entity_id=entity_id,
                unit_id=unit_id,
                revision=revision,
                payload=payload,
                occurred_at=created_at,
                allow_resurrect=True,
            )
            ingested.append(change)
        if max_seen > last_cursor:
            db.execute(
                """
                INSERT INTO sync_bridges (source_name, last_cursor, updated_at)
                VALUES ('order_changes', ?, ?)
                ON CONFLICT(source_name) DO UPDATE SET
                    last_cursor = excluded.last_cursor,
                    updated_at = excluded.updated_at
                """,
                (max_seen, _utc_now()),
            )
    return ingested


def health_summary(db: sqlite3.Connection) -> dict[str, Any]:
    """Return compact diagnostic counters without exposing internal paths."""
    latest_cursor = get_latest_cursor(db)
    changes_count = int(db.execute("SELECT COUNT(*) FROM sync_changes").fetchone()[0])
    tombstones_count = int(db.execute("SELECT COUNT(*) FROM sync_tombstones").fetchone()[0])
    operations_count = int(db.execute("SELECT COUNT(*) FROM sync_operations").fetchone()[0])
    return {
        "latestCursor": latest_cursor,
        "changeCount": changes_count,
        "tombstoneCount": tombstones_count,
        "operationCount": operations_count,
    }
