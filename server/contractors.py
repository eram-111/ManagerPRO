"""SQLite contractor directory. I2 owns HTTP routes and startup wiring."""

from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
import sqlite3
from unicodedata import category
from uuid import uuid4


URI_PREFIXES = ("file:", "http:", "https:", "content:", "data:", "blob:", "javascript:", "mailto:", "tel:")
PHONE_CHARS_RE = re.compile(r"^\+?[0-9\s\-().]+$", re.ASCII)
PHONE_DIGITS_RE = re.compile(r"^\+?[0-9]{7,15}$", re.ASCII)
EMAIL_LOCAL_BAD_CHARS = set(" \t\r\n\v\f,;<>\"'\\/@?:#%")
EMAIL_DOMAIN_LABEL_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$", re.ASCII)
EMAIL_TLD_RE = re.compile(r"^[A-Za-z]{2,63}$", re.ASCII)
PHONE_BAD_SEQ_RE = re.compile(r"(?:--|\.\.|\(\(|\)\)|\(\)|\+\s)", re.ASCII)

CREATE_FIELDS = {"operationId", "contractorId", "name", "trade", "phone", "email"}
UPDATE_FIELDS = {"operationId", "revision", "name", "trade", "phone", "email"}
DELETE_FIELDS = {"operationId", "revision"}
MAX_ID_LEN = 128
MAX_NAME_LEN = 120
MAX_TRADE_LEN = 80
MAX_PHONE_LEN = 40
MAX_EMAIL_LEN = 254

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS contractors (
    contractor_id TEXT PRIMARY KEY CHECK (length(contractor_id) > 0 AND length(contractor_id) <= 128),
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    trade TEXT NOT NULL CHECK (length(trim(trade)) > 0),
    phone TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL CHECK (revision >= 1),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    updated_at TEXT NOT NULL CHECK (length(updated_at) = 20 AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    deleted_at TEXT CHECK (deleted_at IS NULL OR (length(deleted_at) = 20 AND deleted_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z')),
    CHECK (length(trim(phone)) > 0 OR length(trim(email)) > 0),
    CHECK ((active = 1 AND deleted_at IS NULL) OR (active = 0 AND deleted_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_contractors_active_name
    ON contractors (active, lower(name), lower(trade));

CREATE TABLE IF NOT EXISTS contractor_operations (
    operation_id TEXT PRIMARY KEY CHECK (length(operation_id) > 0 AND length(operation_id) <= 128),
    contractor_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
    request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
    response_json TEXT NOT NULL CHECK (length(trim(response_json)) > 0),
    created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    FOREIGN KEY (contractor_id) REFERENCES contractors(contractor_id)
);
"""


class ContractorError(ValueError):
    """A validation, lookup or concurrency error for the API adapter."""

    def __init__(self, message, status=422):
        super().__init__(message)
        self.status = status


def initialize(db: sqlite3.Connection):
    """Create durable contractor tables once at startup, separate from demo."""
    if db.in_transaction:
        raise RuntimeError("Initialize contractors outside a transaction")
    previous_fk = db.execute("PRAGMA foreign_keys").fetchone()[0]
    try:
        db.executescript(SCHEMA_SQL)
    finally:
        if not db.in_transaction:
            db.execute(f"PRAGMA foreign_keys = {1 if previous_fk else 0}")


@contextmanager
def _write_transaction(db: sqlite3.Connection):
    if db.in_transaction:
        raise RuntimeError("Modify contractors on an idle connection")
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


def _valid_id(value):
    return (
        isinstance(value, str)
        and 0 < len(value) <= MAX_ID_LEN
        and value not in (".", "..")
        and "/" not in value
        and "\\" not in value
        and not value.lower().startswith(URI_PREFIXES)
        and not any(ch.isspace() or category(ch) in ("Cc", "Cf", "Cs") for ch in value)
    )


def _has_forbidden_chars(value):
    return any(category(ch) in ("Cc", "Cf", "Cs") for ch in value)


def _normalize_timestamp(value=None):
    if value is None:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if not isinstance(value, str):
        raise ContractorError("Timestamp must be an ISO-8601 UTC string")
    raw = value.strip()
    if not raw or "T" not in raw or not (raw.endswith("Z") or raw.endswith("+00:00")):
        raise ContractorError("Timestamp must use ISO-8601 UTC format with T and Z/+00:00")
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ContractorError("Invalid ISO-8601 timestamp") from exc
    if parsed.tzinfo is None or parsed.utcoffset().total_seconds() != 0:
        raise ContractorError("Timestamp must be in UTC")
    return parsed.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _clean_text(value, field, max_len, required=True):
    if value is None:
        if required:
            raise ContractorError(f"{field} is required")
        return ""
    if not isinstance(value, str):
        raise ContractorError(f"{field} must be text")
    if _has_forbidden_chars(value):
        raise ContractorError(f"{field} contains unsupported characters")
    cleaned = " ".join(value.split())
    if required and not cleaned:
        raise ContractorError(f"{field} is required")
    if len(cleaned) > max_len:
        raise ContractorError(f"{field} must be {max_len} characters or fewer")
    return cleaned


def _has_balanced_phone_parens(value):
    depth = 0
    for ch in value:
        if ch == "(":
            depth += 1
            if depth > 1:
                return False
        elif ch == ")":
            depth -= 1
            if depth < 0:
                return False
    return depth == 0


def phone_to_tel_uri(phone):
    """Return a tel: URI containing only ASCII phone digits and optional leading +, or None."""
    if not isinstance(phone, str):
        return None
    if _has_forbidden_chars(phone):
        return None
    cleaned = phone.replace("\u00a0", " ").strip()
    if not cleaned or len(cleaned) > MAX_PHONE_LEN:
        return None
    if not PHONE_CHARS_RE.match(cleaned) or PHONE_BAD_SEQ_RE.search(cleaned):
        return None
    if cleaned[0] not in "+0123456789(" or cleaned[-1] not in "0123456789)":
        return None
    if not _has_balanced_phone_parens(cleaned):
        return None
    compact = re.sub(r"[\s\-().]", "", cleaned)
    if not PHONE_DIGITS_RE.match(compact):
        return None
    return f"tel:{compact}"


def _clean_phone(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ContractorError("phone must be text")
    if _has_forbidden_chars(value):
        raise ContractorError("phone contains unsupported characters")
    cleaned = " ".join(value.split())
    if not cleaned:
        return ""
    if len(cleaned) > MAX_PHONE_LEN:
        raise ContractorError(f"phone must be {MAX_PHONE_LEN} characters or fewer")
    if phone_to_tel_uri(cleaned) is None:
        raise ContractorError("phone must contain only a valid phone number (7-15 digits, optional leading +)")
    return cleaned


def _valid_email(cleaned):
    if cleaned.lower().startswith("mailto:") or cleaned.count("@") != 1:
        return False
    local, domain = cleaned.split("@", 1)
    if not local or not domain or len(local) > 64:
        return False
    if local[0] == "." or local[-1] == "." or ".." in local:
        return False
    if any(ch.isspace() or ch in EMAIL_LOCAL_BAD_CHARS for ch in local):
        return False
    if not domain.isascii():
        return False
    labels = domain.split(".")
    if len(labels) < 2:
        return False
    if not all(EMAIL_DOMAIN_LABEL_RE.match(label) for label in labels):
        return False
    return bool(EMAIL_TLD_RE.match(labels[-1]))


def _clean_email(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ContractorError("email must be text")
    if _has_forbidden_chars(value):
        raise ContractorError("email contains unsupported characters")
    cleaned = value.strip()
    if not cleaned:
        return ""
    if len(cleaned) > MAX_EMAIL_LEN:
        raise ContractorError(f"email must be {MAX_EMAIL_LEN} characters or fewer")
    if not _valid_email(cleaned):
        raise ContractorError("email must be a valid email address")
    return cleaned


def _canonical_hash(action, contractor_id, payload):
    material = json.dumps(
        {"action": action, "contractorId": contractor_id, "payload": payload},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")
    return sha256(material).hexdigest()


def _check_operation_replay(db, operation_id, action, contractor_id, request_hash):
    row = db.execute(
        "SELECT contractor_id, action, request_hash, response_json "
        "FROM contractor_operations WHERE operation_id = ?",
        (operation_id,),
    ).fetchone()
    if row is None:
        return None
    stored_cid, stored_action, stored_hash, stored_json = row
    if stored_action != action or stored_hash != request_hash:
        raise ContractorError("operationId was already used with a different request", status=409)
    if contractor_id is not None and stored_cid != contractor_id:
        raise ContractorError("operationId was already used for a different contractor", status=409)
    return json.loads(stored_json)


def _record_operation(db, operation_id, contractor_id, action, request_hash, response, now):
    db.execute(
        "INSERT INTO contractor_operations "
        "(operation_id, contractor_id, action, request_hash, response_json, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (
            operation_id,
            contractor_id,
            action,
            request_hash,
            json.dumps(response, sort_keys=True, ensure_ascii=False, allow_nan=False),
            now,
        ),
    )


def _row_to_dict(row):
    contractor_id, name, trade, phone, email, revision, active, created_at, updated_at, deleted_at = row
    return {
        "contractorId": contractor_id,
        "name": name,
        "trade": trade,
        "phone": phone,
        "email": email,
        "revision": revision,
        "active": bool(active),
        "createdAt": created_at,
        "updatedAt": updated_at,
        "deletedAt": deleted_at,
    }


def _fetch_row(db, contractor_id):
    return db.execute(
        "SELECT contractor_id, name, trade, phone, email, revision, active, created_at, updated_at, deleted_at "
        "FROM contractors WHERE contractor_id = ?",
        (contractor_id,),
    ).fetchone()


def _validate_contact_pair(phone, email):
    if not phone and not email:
        raise ContractorError("Provide at least a phone number or an email address")


def _validate_revision(value):
    if type(value) is not int or value < 1:
        raise ContractorError("revision must be a positive integer")
    return value


def _validate_operation_id(payload):
    operation_id = payload.get("operationId")
    if not _valid_id(operation_id):
        raise ContractorError("Invalid operationId")
    return operation_id


def _validate_payload_dict(payload, allowed_fields):
    if not isinstance(payload, dict):
        raise ContractorError("Expected a JSON object payload")
    unknown = payload.keys() - allowed_fields
    if unknown:
        raise ContractorError(f"Unknown contractor field: {sorted(unknown)[0]}")


def seed_from_demo(db: sqlite3.Connection, contractors=None, now=None):
    """Copy starter contractors into the durable table without overwriting edits or deletes.

    Requires demo table to be initialized first via server.seed.seed().
    """
    timestamp = _normalize_timestamp(now)
    if contractors is None:
        row = db.execute("SELECT body FROM demo WHERE key = 'portfolio'").fetchone()
        if not row:
            return 0
        portfolio = json.loads(row[0])
        contractors = portfolio.get("contractors", [])
    if not isinstance(contractors, list):
        raise ContractorError("Expected a contractors array")

    validated = []
    for entry in contractors:
        if not isinstance(entry, dict):
            raise ContractorError("Invalid contractor seed entry")
        contractor_id = entry.get("contractorId")
        if not _valid_id(contractor_id):
            raise ContractorError("Invalid contractorId in seed data")
        name = _clean_text(entry.get("name"), "name", MAX_NAME_LEN)
        trade = _clean_text(entry.get("trade"), "trade", MAX_TRADE_LEN)
        phone = _clean_phone(entry.get("phone"))
        email = _clean_email(entry.get("email"))
        _validate_contact_pair(phone, email)
        validated.append((contractor_id, name, trade, phone, email, 1, 1, timestamp, timestamp, None))

    inserted = 0
    with _write_transaction(db):
        for params in validated:
            cursor = db.execute(
                "INSERT OR IGNORE INTO contractors "
                "(contractor_id, name, trade, phone, email, revision, active, created_at, updated_at, deleted_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params,
            )
            inserted += cursor.rowcount
    return inserted


def list_contractors(db: sqlite3.Connection, query="", include_deleted=False, trade=None):
    """List contractors ordered by name, trade and ID with multi-word search."""
    if not isinstance(query, str):
        raise ContractorError("query must be text")
    if trade is not None and not isinstance(trade, str):
        raise ContractorError("trade filter must be text")

    sql = (
        "SELECT contractor_id, name, trade, phone, email, revision, active, created_at, updated_at, deleted_at "
        "FROM contractors"
    )
    if not include_deleted:
        sql += " WHERE active = 1"

    rows = db.execute(sql).fetchall()
    trade_filter = trade.strip().casefold() if trade is not None else ""
    words = query.casefold().split()
    items = []
    for row in rows:
        item = _row_to_dict(row)
        # Filter trade and search text in Python so Unicode case folding works
        # (SQLite lower() only folds ASCII characters).
        if trade_filter and item["trade"].casefold() != trade_filter:
            continue
        if words:
            digits = re.sub("[^0-9]", "", item["phone"])
            haystack = " ".join((item["name"], item["trade"], item["phone"], item["email"], digits)).casefold()
            if not all(word in haystack for word in words):
                continue
        items.append(item)
    items.sort(key=lambda item: (item["name"].casefold(), item["trade"].casefold(), item["contractorId"]))
    return items


def get_contractor(db: sqlite3.Connection, contractor_id, include_deleted=False):
    """Return one contractor by ID; pass include_deleted=True for historical records."""
    if not _valid_id(contractor_id):
        raise ContractorError("Invalid contractorId")
    row = _fetch_row(db, contractor_id)
    if row is None:
        raise ContractorError("Contractor not found", status=404)
    item = _row_to_dict(row)
    if not include_deleted and not item["active"]:
        raise ContractorError("Contractor not found", status=404)
    return item


def get_contact_snapshot(db: sqlite3.Connection, contractor_id, now=None):
    """Return a historical contact snapshot even after a contractor is deleted."""
    captured_at = _normalize_timestamp(now)
    item = get_contractor(db, contractor_id, include_deleted=True)
    return {
        "contractorId": item["contractorId"],
        "name": item["name"],
        "trade": item["trade"],
        "phone": item["phone"],
        "email": item["email"],
        "revision": item["revision"],
        "active": item["active"],
        "deletedAt": item["deletedAt"],
        "capturedAt": captured_at,
    }


def create_contractor(db: sqlite3.Connection, payload, now=None):
    """Create a contractor idempotently by operationId."""
    _validate_payload_dict(payload, CREATE_FIELDS)
    operation_id = _validate_operation_id(payload)
    provided_id = payload.get("contractorId")
    if provided_id is not None and not _valid_id(provided_id):
        raise ContractorError("Invalid contractorId")
    name = _clean_text(payload.get("name"), "name", MAX_NAME_LEN)
    trade = _clean_text(payload.get("trade"), "trade", MAX_TRADE_LEN)
    phone = _clean_phone(payload.get("phone"))
    email = _clean_email(payload.get("email"))
    _validate_contact_pair(phone, email)
    timestamp = _normalize_timestamp(now)
    request_hash = _canonical_hash("create", provided_id, payload)

    with _write_transaction(db):
        replay = _check_operation_replay(db, operation_id, "create", provided_id, request_hash)
        if replay is not None:
            return replay
        contractor_id = provided_id or f"ctr-{uuid4().hex[:12]}"
        if _fetch_row(db, contractor_id) is not None:
            raise ContractorError("A contractor with this contractorId already exists", status=409)
        db.execute(
            "INSERT INTO contractors "
            "(contractor_id, name, trade, phone, email, revision, active, created_at, updated_at, deleted_at) "
            "VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, NULL)",
            (contractor_id, name, trade, phone, email, timestamp, timestamp),
        )
        created = _row_to_dict(_fetch_row(db, contractor_id))
        _record_operation(db, operation_id, contractor_id, "create", request_hash, created, timestamp)
        return created


def update_contractor(db: sqlite3.Connection, contractor_id, payload, now=None):
    """Edit an active contractor with revision check and idempotent operationId."""
    if not _valid_id(contractor_id):
        raise ContractorError("Invalid contractorId")
    _validate_payload_dict(payload, UPDATE_FIELDS)
    operation_id = _validate_operation_id(payload)
    expected_revision = _validate_revision(payload.get("revision"))
    timestamp = _normalize_timestamp(now)

    # Validate provided patch fields before entering the write lock.
    updates = {}
    if "name" in payload:
        updates["name"] = _clean_text(payload["name"], "name", MAX_NAME_LEN)
    if "trade" in payload:
        updates["trade"] = _clean_text(payload["trade"], "trade", MAX_TRADE_LEN)
    if "phone" in payload:
        updates["phone"] = _clean_phone(payload["phone"])
    if "email" in payload:
        updates["email"] = _clean_email(payload["email"])
    if not updates:
        raise ContractorError("Provide at least one field to update")

    request_hash = _canonical_hash("update", contractor_id, payload)

    with _write_transaction(db):
        replay = _check_operation_replay(db, operation_id, "update", contractor_id, request_hash)
        if replay is not None:
            return replay
        row = _fetch_row(db, contractor_id)
        if row is None:
            raise ContractorError("Contractor not found", status=404)
        current = _row_to_dict(row)
        if not current["active"]:
            raise ContractorError("Contractor has been deleted and cannot be edited", status=409)
        if current["revision"] != expected_revision:
            raise ContractorError("Contractor revision conflict", status=409)

        next_name = updates.get("name", current["name"])
        next_trade = updates.get("trade", current["trade"])
        next_phone = updates.get("phone", current["phone"])
        next_email = updates.get("email", current["email"])
        _validate_contact_pair(next_phone, next_email)
        next_revision = current["revision"] + 1

        db.execute(
            "UPDATE contractors SET name = ?, trade = ?, phone = ?, email = ?, revision = ?, updated_at = ? "
            "WHERE contractor_id = ?",
            (next_name, next_trade, next_phone, next_email, next_revision, timestamp, contractor_id),
        )
        updated = _row_to_dict(_fetch_row(db, contractor_id))
        _record_operation(db, operation_id, contractor_id, "update", request_hash, updated, timestamp)
        return updated


def delete_contractor(db: sqlite3.Connection, contractor_id, payload, now=None):
    """Soft-delete a contractor so historical correspondence and assignments stay intact."""
    if not _valid_id(contractor_id):
        raise ContractorError("Invalid contractorId")
    _validate_payload_dict(payload, DELETE_FIELDS)
    operation_id = _validate_operation_id(payload)
    expected_revision = _validate_revision(payload.get("revision"))
    timestamp = _normalize_timestamp(now)
    request_hash = _canonical_hash("delete", contractor_id, payload)

    with _write_transaction(db):
        replay = _check_operation_replay(db, operation_id, "delete", contractor_id, request_hash)
        if replay is not None:
            return replay
        row = _fetch_row(db, contractor_id)
        if row is None:
            raise ContractorError("Contractor not found", status=404)
        current = _row_to_dict(row)
        if not current["active"]:
            raise ContractorError("Contractor was already deleted", status=409)
        if current["revision"] != expected_revision:
            raise ContractorError("Contractor revision conflict", status=409)

        next_revision = current["revision"] + 1
        db.execute(
            "UPDATE contractors SET active = 0, revision = ?, updated_at = ?, deleted_at = ? "
            "WHERE contractor_id = ?",
            (next_revision, timestamp, timestamp, contractor_id),
        )
        deleted = _row_to_dict(_fetch_row(db, contractor_id))
        response = {"contractor": deleted, "deleted": True}
        _record_operation(db, operation_id, contractor_id, "delete", request_hash, response, timestamp)
        return response
