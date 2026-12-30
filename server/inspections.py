"""SQLite inspection drafts. I2 owns HTTP routes and trusted checklist lookup."""

from contextlib import contextmanager
from datetime import date
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from unicodedata import category


SCHEMA = Path(__file__).with_name("schema.sql")
LABELS = ("normal_wear", "damage", "maintenance")
IDENTITY = ("unitId", "tenancyId", "kind", "baselineId")
URI_PREFIXES = ("file:", "http:", "https:", "content:", "data:", "blob:", "javascript:", "mailto:", "tel:")
REQUEST_FIELDS = {*IDENTITY, "operationId", "inspectionId", "revision", "step", "observations"}
FIELDS = {"itemId", "state", "rating", "note", "mediaIds", "finalLabel", "observationDate"}


class DraftError(ValueError):
    """A validation, lookup or concurrency error for the API adapter."""

    def __init__(self, message, status=422, unresolved=()):
        super().__init__(message)
        self.status = status
        self.unresolved_item_ids = list(unresolved)


def initialize(db: sqlite3.Connection):
    """Install once at startup on an idle connection, after demo setup."""
    if db.in_transaction:
        raise RuntimeError("Initialize inspections outside a transaction")
    db.executescript(SCHEMA.read_text(encoding="utf-8"))


@contextmanager
def _write_transaction(db):
    if db.in_transaction:
        raise RuntimeError("Save a draft on an idle connection")
    previous_fk = db.execute("PRAGMA foreign_keys").fetchone()[0]
    if not previous_fk:
        db.execute("PRAGMA foreign_keys = ON")
    try:
        # Serialize receipt lookup, revision check and writes. Explicit SQL also
        # commits on connections where Python's autocommit mode disables with db.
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


def _valid_id(value):
    return (isinstance(value, str) and bool(value) and value not in (".", "..")
            and "/" not in value and "\\" not in value and not value.lower().startswith(URI_PREFIXES)
            and not any(ch.isspace() or category(ch) in ("Cc", "Cf", "Cs") for ch in value))


def _valid_rating(value):
    return type(value) is int and 1 <= value <= 5


def _validate_request(inspection_id, payload):
    if not isinstance(payload, dict) or payload.get("inspectionId") != inspection_id:
        raise DraftError("Expected an inspection matching the route")
    if payload.keys() - REQUEST_FIELDS:
        raise DraftError("Unknown inspection request field")
    for key in ("operationId", "inspectionId", "unitId", "tenancyId"):
        if not _valid_id(payload.get(key)):
            raise DraftError(f"Invalid {key}")
    kind, baseline = payload.get("kind"), payload.get("baselineId")
    if kind == "move_in":
        if baseline is not None:
            raise DraftError("A move-in cannot have a baseline")
    elif kind == "move_out":
        if not _valid_id(baseline) or baseline == inspection_id:
            raise DraftError("A move-out requires a separate move-in baseline")
    else:
        raise DraftError("Invalid kind")
    revision = payload.get("revision")
    if type(revision) is not int or revision < 0:
        raise DraftError("Expected a nonnegative integer revision")
    if payload.get("step") not in ("capture", "review", "repairs"):
        raise DraftError("Invalid draft step")
    if not isinstance(payload.get("observations"), list):
        raise DraftError("Expected an observations array")


def _new_checklist(payload, source):
    """Only the server supplies source. Never infer expected items from edits."""
    if not isinstance(source, dict) or any(source.get(key) != payload.get(key) for key in IDENTITY):
        raise DraftError("No matching inspection source for this tenancy and baseline")
    items = source.get("items")
    if not isinstance(items, list) or not items:
        raise DraftError("A nonempty checklist is required")
    checklist = []
    seen = set()
    for item in items:
        if not isinstance(item, dict):
            raise DraftError("Invalid checklist item")
        key = item.get("itemId")
        if not _valid_id(key) or key in seen:
            raise DraftError("Expected unique checklist item IDs")
        seen.add(key)
        for field in ("room", "name", "ageAtMoveIn", "note"):
            if item.get(field) is not None and not isinstance(item[field], str):
                raise DraftError(f"Expected checklist {field} to be text or null")
        # Exclude synthetic move-outs and any unrelated unit data.
        entry = {k: item[k] for k in ("itemId", "room", "name", "ageAtMoveIn") if k in item}
        if payload["kind"] == "move_out":
            rating = item.get("rating")
            if rating is not None and not _valid_rating(rating):
                raise DraftError("Invalid historical rating")
            media = item.get("mediaIds", [])
            _validate_media(media)
            entry.update(rating=rating, note=item.get("note") or "", mediaIds=media)
        checklist.append(entry)
    return checklist


def _pending(key):
    return {"itemId": key, "state": "pending", "rating": None, "note": "",
            "mediaIds": [], "finalLabel": None, "observationDate": None}


def _validate_media(media):
    if not isinstance(media, list):
        raise DraftError("Expected an array of media IDs")
    # Match the comparison reader for both historical and current evidence.
    if not all(_valid_id(key) for key in media):
        raise DraftError("Expected opaque media IDs without paths, URLs or whitespace")
    if len(set(media)) != len(media):
        raise DraftError("Duplicate media ID")


def _edit(previous, patch, baseline_rating):
    if patch.keys() - FIELDS:
        raise DraftError("Unknown observation field")
    item = {**previous, **patch}
    state = item["state"]
    if state not in ("pending", "rated", "not_inspected"):
        raise DraftError("Invalid observation state")
    if state != previous["state"]:
        # A prior note must not silently become a reason for skipping an item.
        if state == "not_inspected" or previous["state"] == "not_inspected":
            item["note"] = patch.get("note", "")
        item["observationDate"] = patch.get("observationDate")
        if state != "rated":
            item["rating"] = patch.get("rating")
    rating = item["rating"]
    if state == "rated" and not _valid_rating(rating):
        raise DraftError("Rated items need an integer rating from 1 to 5")
    if state != "rated" and rating is not None:
        raise DraftError("Only rated items can have a rating")
    if not isinstance(item["note"], str):
        raise DraftError("Expected a text note")
    if state == "not_inspected" and not item["note"].strip():
        raise DraftError("Not inspected requires a reason")
    day = item["observationDate"]
    if day is not None:
        try:
            if date.fromisoformat(day).isoformat() != day:
                raise ValueError
        except (TypeError, ValueError):
            raise DraftError("Expected observationDate as YYYY-MM-DD") from None
    _validate_media(item["mediaIds"])
    if baseline_rating is None or rating is None or rating >= baseline_rating:
        if patch.get("finalLabel") is not None:
            raise DraftError("Only a decline may have a final label")
        item["finalLabel"] = None
    elif item["finalLabel"] is not None and item["finalLabel"] not in LABELS:
        raise DraftError("Unknown final label")
    return item


def _snapshot(db, inspection_id, revision=None):
    if revision is not None and (type(revision) is not int or not 1 <= revision < 2**63):
        raise DraftError("Invalid saved revision")
    row = db.execute("""
        SELECT unit_id, tenancy_id, kind, baseline_id, checklist_json,
               revision, step, saved_at
        FROM inspections JOIN inspection_revisions USING (inspection_id)
        WHERE inspection_id = ? AND (? IS NULL OR revision = ?)
        ORDER BY revision DESC LIMIT 1
    """, (inspection_id, revision, revision)).fetchone()
    if row is None:
        return None
    unit, tenancy, kind, baseline, checklist, revision, step, saved_at = row
    items = json.loads(checklist)
    observations = {item["itemId"]: _pending(item["itemId"]) for item in items}
    rows = db.execute("""
        SELECT item_id, state, rating, note, media_ids_json, final_label, observation_date
        FROM inspection_observations JOIN (
            SELECT inspection_id, item_id, MAX(revision) AS revision
            FROM inspection_observations
            WHERE inspection_id = ? AND revision <= ? GROUP BY inspection_id, item_id
        ) USING (inspection_id, item_id, revision)
    """, (inspection_id, revision))
    for key, state, rating, note, media, label, day in rows:
        observations[key] = {"itemId": key, "state": state, "rating": rating,
                             "note": note, "mediaIds": json.loads(media),
                             "finalLabel": label, "observationDate": day}
    return {"inspectionId": inspection_id, "unitId": unit, "tenancyId": tenancy,
            "kind": kind, "baselineId": baseline, "revision": revision, "step": step,
            "savedAt": saved_at, "checklist": items, "observations": list(observations.values()),
            "unresolvedItemIds": _unresolved(observations.values())}


def _unresolved(observations):
    return [item["itemId"] for item in observations if item["state"] != "rated"]


def get_draft(db, inspection_id, revision=None):
    """Return an ordered snapshot, including pending rows and frozen checklist."""
    draft = _snapshot(db, inspection_id, revision)
    if draft is None:
        raise DraftError("Inspection revision not found", 404)
    return draft


def _check_revision(expected, actual):
    if type(expected) is not int or expected != actual:
        raise DraftError("Inspection revision conflict", 409)


def _check_ready(unresolved):
    if unresolved:
        raise DraftError("Rate every current item before advancing", unresolved=unresolved)


def _current_revision(db, inspection_id, revision):
    draft = get_draft(db, inspection_id)
    _check_revision(revision, draft["revision"])
    return draft


def require_report_draft(db, inspection_id, revision):
    """A move-out comparison can document why a rating was unavailable."""
    draft = _current_revision(db, inspection_id, revision)
    if draft["kind"] == "move_in":
        _check_ready(draft["unresolvedItemIds"])
    # The report's require_reviewed check rejects pending rows and unlabeled declines.
    return draft


def require_ready(db, inspection_id, revision):
    """Recheck D2 inside the caller's finish transaction before any side effects."""
    draft = _current_revision(db, inspection_id, revision)
    _check_ready(draft["unresolvedItemIds"])
    return draft


def save_draft(db: sqlite3.Connection, inspection_id, payload, *, source=None,
               prepare_save=None, record_change=None):
    """Apply a partial save on an idle connection. New drafts start at revision 0.

    On creation pass server-resolved unitId, tenancyId, kind, baselineId and
    ordered items in source. Later saves always use the original checklist.
    The HTTP adapter can resolve the source and validate evidence in prepare_save,
    then publish the revision with record_change, all under the same write lock.
    """
    _validate_request(inspection_id, payload)
    try:
        request_json = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False)
    except (ValueError, TypeError):
        raise DraftError("Expected a valid JSON inspection request with finite numbers") from None
    digest = sha256(request_json.encode()).digest()

    def publish(revision):
        saved = get_draft(db, inspection_id, revision)
        if record_change is not None:
            # Idempotent even for a retry of a pre-upgrade save whose feed write failed.
            record_change(db, saved, operation_id=payload["operationId"])
        return saved

    with _write_transaction(db):
        receipt = db.execute("""
            SELECT request_hash, revision FROM inspection_revisions WHERE operation_id = ?
        """, (payload["operationId"],)).fetchone()
        if receipt:
            if receipt[0] != digest:
                raise DraftError("Operation ID already used for a different request", 409)
            return publish(receipt[1])

        current = _snapshot(db, inspection_id)
        _check_revision(payload["revision"], current["revision"] if current else 0)
        if prepare_save is not None:
            source = prepare_save(db, inspection_id, payload)
        if current:
            if any(payload.get(key) != current[key] for key in IDENTITY):
                raise DraftError("Inspection identity cannot change", 409)
            checklist = current["checklist"]
            observations = {item["itemId"]: item for item in current["observations"]}
        else:
            checklist = _new_checklist(payload, source)
            observations = {item["itemId"]: _pending(item["itemId"]) for item in checklist}
            db.execute("""
                INSERT INTO inspections
                    (inspection_id, unit_id, tenancy_id, kind, baseline_id, checklist_json)
                VALUES (?, ?, ?, ?, ?, ?)
            """, (inspection_id, payload["unitId"], payload["tenancyId"], payload["kind"],
                  payload.get("baselineId"), json.dumps(checklist)))

        before = {item["itemId"]: item.get("rating") for item in checklist}
        edits = {}
        for patch in payload["observations"]:
            if not isinstance(patch, dict) or not _valid_id(patch.get("itemId")):
                raise DraftError("Each observation needs an item ID")
            key = patch["itemId"]
            if key not in observations or key in edits:
                raise DraftError(f"Unknown or duplicate item ID: {key}")
            edits[key] = _edit(observations[key], patch, before[key])
        observations.update(edits)
        if payload["step"] == "repairs":
            _check_ready(_unresolved(observations.values()))

        revision = payload["revision"] + 1
        db.execute("""
            INSERT INTO inspection_revisions
                (inspection_id, revision, operation_id, request_hash, step)
            VALUES (?, ?, ?, ?, ?)
        """, (inspection_id, revision, payload["operationId"], digest, payload["step"]))
        db.executemany("""
            INSERT INTO inspection_observations
                (inspection_id, item_id, revision, state, rating, note,
                 media_ids_json, final_label, observation_date)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, [(inspection_id, key, revision, item["state"], item["rating"], item["note"],
               json.dumps(item["mediaIds"]), item["finalLabel"], item["observationDate"])
              for key, item in edits.items()])
        return publish(revision)
