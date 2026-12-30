"""Atomic inspection completion, work orders, and D6 export scheduling.

Pure Python standard-library module with no Flask or fixture dependency.
Installs durable SQLite tables alongside (never inside) the rebuildable
``demo`` table. Inside one ``BEGIN IMMEDIATE`` transaction, ``finish_inspection``
rechecks B1's D2 gate via ``require_ready(db, inspection_id, revision)``,
records completion, updates apartment workflow state, resolves an optional
open inspection task, creates at most one ``Pending contractor contact`` work
order when repairs are selected, schedules both D6 export jobs
(per-completion workbook and monthly roll-up), and records monotonic change
events for sync and task projections.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from contextlib import contextmanager
from datetime import date, datetime, timezone
from hashlib import sha256
import json
import sqlite3
from typing import Any
from unicodedata import category
from uuid import uuid4

MAX_ID_LEN = 128
INITIAL_ORDER_STATUS = "Pending contractor contact"
ORDER_STATUSES = (
    "Pending contractor contact",
    "Awaiting estimate",
    "Estimate received",
    "Repair in progress",
    "Completed",
)
REPAIR_ACTIONS = ("repair", "replace")
LABELS = ("normal_wear", "damage", "maintenance")
PRIORITIES = ("Normal", "Urgent")
REQUEST_FIELDS = {
    "operationId",
    "revision",
    "selectedItemIds",
    "itemActions",
    "suggestionItemIds",
    "completionDate",
    "dueDate",
}
URI_PREFIXES = (
    "file:", "http:", "https:", "content:", "data:", "blob:",
    "javascript:", "mailto:", "tel:",
)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS inspection_completions (
    completion_event_id TEXT PRIMARY KEY NOT NULL,
    inspection_id TEXT NOT NULL UNIQUE,
    operation_id TEXT NOT NULL UNIQUE,
    request_hash BLOB NOT NULL,
    unit_id TEXT NOT NULL,
    tenancy_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('move_in', 'move_out')),
    confirmed_revision INTEGER NOT NULL CHECK (confirmed_revision > 0),
    completion_date TEXT NOT NULL,
    reporting_month TEXT NOT NULL,
    resolved_task_id TEXT UNIQUE,
    work_order_id TEXT UNIQUE,
    selected_count INTEGER NOT NULL CHECK (selected_count >= 0),
    completed_at TEXT NOT NULL,
    receipt_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_orders (
    work_order_id TEXT PRIMARY KEY NOT NULL,
    inspection_id TEXT NOT NULL UNIQUE,
    completion_event_id TEXT NOT NULL UNIQUE
        REFERENCES inspection_completions(completion_event_id),
    unit_id TEXT NOT NULL,
    tenancy_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
        'Pending contractor contact',
        'Awaiting estimate',
        'Estimate received',
        'Repair in progress',
        'Completed'
    )),
    priority TEXT NOT NULL CHECK (priority IN ('Normal', 'Urgent')),
    due_date TEXT,
    contractor_id TEXT,
    contractor_snapshot_json TEXT,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_order_lines (
    work_order_id TEXT NOT NULL REFERENCES work_orders(work_order_id),
    position INTEGER NOT NULL CHECK (position >= 0),
    item_id TEXT NOT NULL,
    room TEXT NOT NULL,
    name TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('repair', 'replace')),
    before_rating INTEGER CHECK (before_rating IS NULL OR before_rating BETWEEN 1 AND 5),
    after_rating INTEGER NOT NULL CHECK (after_rating BETWEEN 1 AND 5),
    note TEXT NOT NULL,
    media_ids_json TEXT NOT NULL,
    final_label TEXT CHECK (final_label IS NULL OR final_label IN ('normal_wear', 'damage', 'maintenance')),
    source TEXT NOT NULL CHECK (source IN ('manual', 'suggestion')),
    estimate_cents INTEGER CHECK (estimate_cents IS NULL OR estimate_cents >= 0),
    PRIMARY KEY (work_order_id, item_id),
    UNIQUE (work_order_id, position)
);

CREATE TABLE IF NOT EXISTS export_jobs (
    job_key TEXT PRIMARY KEY NOT NULL,
    job_kind TEXT NOT NULL CHECK (job_kind IN ('completion_workbook', 'monthly_rollup')),
    inspection_id TEXT,
    completion_event_id TEXT REFERENCES inspection_completions(completion_event_id),
    reporting_month TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    source_revision INTEGER NOT NULL DEFAULT 1 CHECK (source_revision > 0),
    output_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS apartment_workflow_state (
    unit_id TEXT PRIMARY KEY NOT NULL,
    last_completed_inspection_id TEXT NOT NULL
        REFERENCES inspection_completions(inspection_id),
    last_completion_kind TEXT NOT NULL CHECK (last_completion_kind IN ('move_in', 'move_out')),
    last_completed_at TEXT NOT NULL,
    open_work_order_id TEXT REFERENCES work_orders(work_order_id),
    stage TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_changes (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL,
    entity_type TEXT NOT NULL CHECK (entity_type IN (
        'inspection_completion',
        'work_order',
        'apartment_status',
        'task_resolution',
        'export_job'
    )),
    entity_id TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('upsert', 'resolve')),
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"""


class OrderError(ValueError):
    """Domain validation, lookup, or conflict error ready for HTTP mapping."""

    def __init__(
        self,
        message: str,
        status: int = 422,
        *,
        field: str | None = None,
        item_id: str | None = None,
        unresolved_item_ids: list[str] | tuple[str, ...] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.field = field
        self.item_id = item_id
        self.unresolved_item_ids = list(unresolved_item_ids or [])

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"error": str(self)}
        if self.field is not None:
            payload["field"] = self.field
        if self.item_id is not None:
            payload["itemId"] = self.item_id
        if self.unresolved_item_ids:
            payload["unresolvedItemIds"] = list(self.unresolved_item_ids)
        return payload


def _valid_id(value: Any) -> bool:
    return (
        isinstance(value, str)
        and 0 < len(value) <= MAX_ID_LEN
        and value not in (".", "..")
        and "/" not in value
        and "\\" not in value
        and not value.lower().startswith(URI_PREFIXES)
        and not any(ch.isspace() or category(ch) in ("Cc", "Cf", "Cs") for ch in value)
    )


def _work_order_id(db: sqlite3.Connection, inspection_id: str) -> str:
    candidate = f"wo:{inspection_id}"
    if len(candidate) > MAX_ID_LEN:
        candidate = "wo-long:" + sha256(inspection_id.encode()).hexdigest()
    # Repair tasks share the task ID space with user-created to-dos. A collision
    # here would otherwise block every task projection after finish commits.
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_events'").fetchone():
        while db.execute("SELECT 1 FROM task_events WHERE task_id = ?", (candidate,)).fetchone():
            candidate = "wo-alt:" + uuid4().hex
    return candidate


def _valid_rating(value: Any) -> bool:
    return type(value) is int and 1 <= value <= 5


def _valid_int(value: Any, *, minimum: int = 1) -> bool:
    return type(value) is int and minimum <= value < 2**63


def _validate_iso_date(value: Any, *, field: str) -> str:
    if not isinstance(value, str) or len(value) != 10:
        raise OrderError(f"{field} must be an ISO calendar date (YYYY-MM-DD)", field=field)
    try:
        parsed = date.fromisoformat(value)
        if parsed.isoformat() != value:
            raise ValueError
    except ValueError:
        raise OrderError(f"{field} must be an ISO calendar date (YYYY-MM-DD)", field=field) from None
    return value


def _validate_unique_ids(value: Any, *, field: str) -> list[str]:
    if not isinstance(value, list):
        raise OrderError(f"{field} must be a list of item IDs", field=field)
    seen: set[str] = set()
    out: list[str] = []
    for entry in value:
        if not _valid_id(entry):
            raise OrderError(
                f"{field} must contain opaque IDs without paths, URLs or whitespace",
                field=field,
            )
        if entry in seen:
            raise OrderError(f"Duplicate item ID in {field}", field=field, item_id=entry)
        seen.add(entry)
        out.append(entry)
    return out


def _utc_now(now_fn: Callable[[], datetime] | None) -> datetime:
    current = now_fn() if now_fn is not None else datetime.now(timezone.utc)
    if current.tzinfo is None:
        return current.replace(tzinfo=timezone.utc)
    return current.astimezone(timezone.utc)


def _utc_iso(instant: datetime) -> str:
    return instant.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _row_val(row: Any, index: int) -> Any:
    return row[index]


@contextmanager
def _write_transaction(db: sqlite3.Connection):
    if db.in_transaction:
        raise RuntimeError("Run finish_inspection on an idle SQLite connection")
    prior_fk = _row_val(db.execute("PRAGMA foreign_keys").fetchone(), 0)
    db.execute("PRAGMA foreign_keys = ON")
    try:
        db.execute("BEGIN IMMEDIATE")
        yield
        db.execute("COMMIT")
    except BaseException:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise
    finally:
        if db.in_transaction:
            db.execute("ROLLBACK")
        db.execute(f"PRAGMA foreign_keys = {'ON' if prior_fk else 'OFF'}")


def initialize(db: sqlite3.Connection) -> None:
    """Create durable order, completion, export-job, and change tables outside a transaction."""
    if db.in_transaction:
        raise RuntimeError("Initialize orders outside a transaction")
    prior_fk = _row_val(db.execute("PRAGMA foreign_keys").fetchone(), 0)
    try:
        db.executescript(SCHEMA_SQL)
    finally:
        db.execute(f"PRAGMA foreign_keys = {'ON' if prior_fk else 'OFF'}")


def _default_require_ready(db: sqlite3.Connection, inspection_id: str, revision: int) -> Mapping[str, Any]:
    try:
        from server.inspections import require_ready
    except ImportError as exc:
        raise OrderError("Inspection draft store is not available", 500) from exc
    return require_ready(db, inspection_id, revision)


def _validate_and_normalize_request(
    inspection_id: str,
    payload: Mapping[str, Any],
    *,
    task_id: str | None,
    completion_date: str | None,
    due_date: str | None,
    now_instant: datetime,
) -> dict[str, Any]:
    if not _valid_id(inspection_id):
        raise OrderError("Invalid inspection ID", field="inspectionId")
    if not isinstance(payload, Mapping):
        raise OrderError("Expected a JSON object payload")
    extra_keys = set(payload.keys()) - REQUEST_FIELDS
    if extra_keys:
        raise OrderError("Unknown finish request field", field=sorted(extra_keys)[0])

    # Ensure strictly finite JSON values across the raw payload before processing.
    try:
        json.dumps(dict(payload), allow_nan=False)
    except (TypeError, ValueError):
        raise OrderError("Finish payload must contain valid finite JSON values") from None

    operation_id = payload.get("operationId")
    if not _valid_id(operation_id):
        raise OrderError("Invalid operationId", field="operationId")

    revision = payload.get("revision")
    if not _valid_int(revision, minimum=1):
        raise OrderError("Expected a positive integer revision", field="revision")

    selected_ids = _validate_unique_ids(payload.get("selectedItemIds"), field="selectedItemIds")
    selected_set = set(selected_ids)

    raw_actions = payload.get("itemActions")
    item_actions: dict[str, str] = {}
    if raw_actions is not None:
        if not isinstance(raw_actions, Mapping):
            raise OrderError("itemActions must be a mapping of itemId to action", field="itemActions")
        for key, action in raw_actions.items():
            if not _valid_id(key):
                raise OrderError("Invalid itemId in itemActions", field="itemActions")
            if key not in selected_set:
                raise OrderError(
                    "itemActions may only specify actions for selected items",
                    field="itemActions",
                    item_id=key,
                )
            if not isinstance(action, str) or action not in REPAIR_ACTIONS:
                raise OrderError(
                    "action must be 'repair' or 'replace'",
                    field="itemActions",
                    item_id=key,
                )
            item_actions[key] = action

    raw_suggested = payload.get("suggestionItemIds")
    suggestion_ids: list[str] = []
    if raw_suggested is not None:
        suggestion_ids = _validate_unique_ids(raw_suggested, field="suggestionItemIds")
        for item_id in suggestion_ids:
            if item_id not in selected_set:
                raise OrderError(
                    "suggestionItemIds must be a subset of selectedItemIds",
                    field="suggestionItemIds",
                    item_id=item_id,
                )

    payload_date = payload.get("completionDate")
    if completion_date is not None and payload_date is not None:
        norm_arg = _validate_iso_date(completion_date, field="completionDate")
        norm_body = _validate_iso_date(payload_date, field="completionDate")
        if norm_arg != norm_body:
            raise OrderError("Conflicting completionDate values", field="completionDate")
        resolved_date = norm_arg
    elif completion_date is not None:
        resolved_date = _validate_iso_date(completion_date, field="completionDate")
    elif payload_date is not None:
        resolved_date = _validate_iso_date(payload_date, field="completionDate")
    else:
        resolved_date = now_instant.date().isoformat()

    payload_due = payload.get("dueDate")
    if due_date is not None and payload_due is not None:
        norm_due_arg = _validate_iso_date(due_date, field="dueDate")
        norm_due_body = _validate_iso_date(payload_due, field="dueDate")
        if norm_due_arg != norm_due_body:
            raise OrderError("Conflicting dueDate values", field="dueDate")
        resolved_due: str | None = norm_due_arg
    elif due_date is not None:
        resolved_due = _validate_iso_date(due_date, field="dueDate")
    elif payload_due is not None:
        resolved_due = _validate_iso_date(payload_due, field="dueDate")
    else:
        resolved_due = None

    if task_id is not None and not _valid_id(task_id):
        raise OrderError("Invalid task_id", field="taskId")

    return {
        "inspectionId": inspection_id,
        "operationId": operation_id,
        "revision": revision,
        "selectedItemIds": selected_ids,
        "itemActions": {item_id: item_actions.get(item_id, "repair") for item_id in selected_ids},
        "suggestionItemIds": sorted(suggestion_ids),
        "completionDate": resolved_date,
        "dueDate": resolved_due,
        "taskId": task_id,
    }


def _validate_draft_snapshot(
    draft: Mapping[str, Any],
    inspection_id: str,
    expected_revision: int,
    selected_ids: list[str],
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], list[str]]:
    if not isinstance(draft, Mapping):
        raise OrderError("Invalid inspection snapshot returned by draft store", 500)
    if draft.get("inspectionId") != inspection_id:
        raise OrderError("Inspection ID mismatch", 409)
    if draft.get("revision") != expected_revision:
        raise OrderError("Inspection revision conflict", 409)
    if draft.get("step") != "repairs":
        raise OrderError("Advance to the repairs step before finishing the inspection", 409, field="step")
    if draft.get("kind") not in ("move_in", "move_out"):
        raise OrderError("Invalid inspection kind", 422, field="kind")
    for key in ("unitId", "tenancyId"):
        if not _valid_id(draft.get(key)):
            raise OrderError(f"Invalid draft {key}", 422, field=key)

    unresolved = draft.get("unresolvedItemIds") or []
    if unresolved:
        raise OrderError(
            "Rate every current item before finishing the inspection",
            422,
            unresolved_item_ids=list(unresolved),
        )

    checklist = draft.get("checklist")
    observations = draft.get("observations")
    if not isinstance(checklist, list) or not checklist or not isinstance(observations, list):
        raise OrderError("Inspection snapshot has an invalid checklist", 422)

    checklist_by_id: dict[str, dict[str, Any]] = {}
    ordered_ids: list[str] = []
    for entry in checklist:
        if not isinstance(entry, Mapping):
            raise OrderError("Invalid checklist entry", 422)
        item_id = entry.get("itemId")
        if not _valid_id(item_id) or item_id in checklist_by_id:
            raise OrderError("Expected unique opaque checklist item IDs", 422)
        for text_field in ("room", "name", "note"):
            val = entry.get(text_field)
            if val is not None and not isinstance(val, str):
                raise OrderError(f"Expected checklist {text_field} to be text or null", 422, item_id=item_id, field=text_field)
        before_rating = entry.get("rating")
        if before_rating is not None and not _valid_rating(before_rating):
            raise OrderError("Invalid baseline rating", 422, item_id=item_id, field="rating")
        checklist_by_id[item_id] = dict(entry)
        ordered_ids.append(item_id)

    obs_by_id: dict[str, dict[str, Any]] = {}
    for obs in observations:
        if not isinstance(obs, Mapping):
            raise OrderError("Invalid observation entry", 422)
        item_id = obs.get("itemId")
        if not _valid_id(item_id) or item_id not in checklist_by_id or item_id in obs_by_id:
            raise OrderError("Unknown or duplicate observation item ID", 422, item_id=item_id if isinstance(item_id, str) else None)
        obs_by_id[item_id] = dict(obs)

    # Re-verify every checklist item is rated (D2 gate, even if caller bypassed unresolvedItemIds).
    missing_ratings = [
        item_id for item_id in ordered_ids
        if item_id not in obs_by_id
        or obs_by_id[item_id].get("state") != "rated"
        or not _valid_rating(obs_by_id[item_id].get("rating"))
    ]
    if missing_ratings:
        raise OrderError(
            "Rate every current item before finishing the inspection",
            422,
            unresolved_item_ids=missing_ratings,
        )

    for item_id in ordered_ids:
        obs = obs_by_id[item_id]
        note = obs.get("note")
        if note is not None and not isinstance(note, str):
            raise OrderError("Observation note must be text or null", 422, item_id=item_id, field="note")
        _validate_unique_ids(obs.get("mediaIds", []), field="mediaIds")
        final_label = obs.get("finalLabel")
        before_rating = checklist_by_id[item_id].get("rating") if draft["kind"] == "move_out" else None
        after_rating = obs["rating"]
        is_worse = draft["kind"] == "move_out" and before_rating is not None and after_rating < before_rating
        if final_label is not None:
            if not is_worse:
                raise OrderError("finalLabel is only allowed on declined items", 422, item_id=item_id, field="finalLabel")
            if final_label not in LABELS:
                raise OrderError("Invalid finalLabel", 422, item_id=item_id, field="finalLabel")

    for item_id in selected_ids:
        if item_id not in checklist_by_id:
            raise OrderError("Selected repair item is not in this inspection's checklist", 422, field="selectedItemIds", item_id=item_id)

    return checklist_by_id, obs_by_id, ordered_ids


def _append_change(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    entity_type: str,
    entity_id: str,
    unit_id: str,
    action: str,
    payload: Mapping[str, Any],
    created_at: str,
) -> int:
    cur = db.execute(
        """
        INSERT INTO order_changes
            (operation_id, entity_type, entity_id, unit_id, action, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            operation_id,
            entity_type,
            entity_id,
            unit_id,
            action,
            json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False),
            created_at,
        ),
    )
    return int(cur.lastrowid)


def finish_inspection(
    db: sqlite3.Connection,
    inspection_id: str,
    payload: Mapping[str, Any],
    *,
    task_id: str | None = None,
    completion_date: str | None = None,
    due_date: str | None = None,
    require_ready_fn: Callable[[sqlite3.Connection, str, int], Mapping[str, Any]] | None = None,
    now_fn: Callable[[], datetime] | None = None,
) -> dict[str, Any]:
    """Commit inspection completion, optional single pending work order, and D6 export jobs atomically.

    Idempotent on ``operationId``: replaying the exact same finish request returns
    the original receipt without creating duplicate work orders, change records,
    or export jobs. Reusing ``operationId`` with different parameters or finishing
    an already-completed inspection returns HTTP 409 via ``OrderError``.
    """
    now_instant = _utc_now(now_fn)
    normalized = _validate_and_normalize_request(
        inspection_id,
        payload,
        task_id=task_id,
        completion_date=completion_date,
        due_date=due_date,
        now_instant=now_instant,
    )
    canonical_request = {
        "inspectionId": normalized["inspectionId"],
        "operationId": normalized["operationId"],
        "revision": normalized["revision"],
        "selectedItemIds": sorted(normalized["selectedItemIds"]),
        "itemActions": normalized["itemActions"],
        "suggestionItemIds": normalized["suggestionItemIds"],
        "completionDate": normalized["completionDate"],
        "dueDate": normalized["dueDate"],
        "taskId": normalized["taskId"],
    }

    def request_digest(completed_on: str) -> bytes:
        data = {**canonical_request, "completionDate": completed_on}
        return sha256(json.dumps(data, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).digest()

    request_hash = request_digest(normalized["completionDate"])

    checker = require_ready_fn if require_ready_fn is not None else _default_require_ready
    now_iso = _utc_iso(now_instant)
    reporting_month = normalized["completionDate"][:7]

    with _write_transaction(db):
        # 1. Idempotent operation replay check.
        op_row = db.execute(
            """
            SELECT inspection_id, request_hash, receipt_json
            FROM inspection_completions
            WHERE operation_id = ?
            """,
            (normalized["operationId"],),
        ).fetchone()
        if op_row is not None:
            stored_inspection = _row_val(op_row, 0)
            stored_hash = _row_val(op_row, 1)
            stored_receipt = _row_val(op_row, 2)
            # A lost acknowledgement can be retried after midnight. Only a
            # caller-supplied date is part of the original request.
            if completion_date is None and payload.get("completionDate") is None:
                request_hash = request_digest(json.loads(stored_receipt)["completionDate"])
            if stored_inspection != inspection_id or stored_hash != request_hash:
                raise OrderError("Operation ID already used for a different request", 409, field="operationId")
            return json.loads(stored_receipt)

        # 2. Prevent finishing the same inspection or resolving the same task twice.
        existing = db.execute(
            "SELECT completion_event_id FROM inspection_completions WHERE inspection_id = ?",
            (inspection_id,),
        ).fetchone()
        if existing is not None:
            raise OrderError("Inspection has already been finished", 409, field="inspectionId")

        if normalized["taskId"] is not None:
            existing_task = db.execute(
                "SELECT inspection_id FROM inspection_completions WHERE resolved_task_id = ?",
                (normalized["taskId"],),
            ).fetchone()
            if existing_task is not None:
                raise OrderError("Inspection task has already been resolved", 409, field="taskId")

        # 3. Recheck B1's D2 readiness gate inside the same transaction.
        try:
            draft = checker(db, inspection_id, normalized["revision"])
        except OrderError:
            raise
        except Exception as err:
            status = getattr(err, "status", None)
            if type(status) is int and status in (404, 409, 422):
                raise OrderError(
                    str(err),
                    status,
                    unresolved_item_ids=getattr(err, "unresolved_item_ids", None),
                ) from None
            raise

        checklist_by_id, obs_by_id, ordered_ids = _validate_draft_snapshot(
            draft,
            inspection_id,
            normalized["revision"],
            normalized["selectedItemIds"],
        )

        unit_id = draft["unitId"]
        tenancy_id = draft["tenancyId"]
        kind = draft["kind"]
        selected_set = set(normalized["selectedItemIds"])
        ordered_selected = [item_id for item_id in ordered_ids if item_id in selected_set]
        suggested_set = set(normalized["suggestionItemIds"])

        completion_event_id = f"cmp:{inspection_id}"
        work_order_id = _work_order_id(db, inspection_id) if ordered_selected else None
        completion_job_key = f"completion:{completion_event_id}"
        monthly_job_key = f"monthly:{reporting_month}"

        # 4. Insert completion record (receipt_json updated after lines/jobs are recorded).
        db.execute(
            """
            INSERT INTO inspection_completions (
                completion_event_id, inspection_id, operation_id, request_hash,
                unit_id, tenancy_id, kind, confirmed_revision,
                completion_date, reporting_month, resolved_task_id,
                work_order_id, selected_count, completed_at, receipt_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                completion_event_id,
                inspection_id,
                normalized["operationId"],
                request_hash,
                unit_id,
                tenancy_id,
                kind,
                normalized["revision"],
                normalized["completionDate"],
                reporting_month,
                normalized["taskId"],
                work_order_id,
                len(ordered_selected),
                now_iso,
                "{}",
            ),
        )

        # 5. Create at most one pending work order when one or more items are selected.
        work_order_payload: dict[str, Any] | None = None
        if work_order_id is not None:
            lines_payload: list[dict[str, Any]] = []
            has_unsafe = False
            for position, item_id in enumerate(ordered_selected):
                base_item = checklist_by_id[item_id]
                obs = obs_by_id[item_id]
                before_rating = base_item.get("rating") if kind == "move_out" else None
                after_rating = obs["rating"]
                if after_rating == 1:
                    has_unsafe = True
                action = normalized["itemActions"][item_id]
                source = "suggestion" if item_id in suggested_set else "manual"
                room = (base_item.get("room") or "").strip() or "Other"
                name = (base_item.get("name") or "").strip() or f"Item {item_id}"
                note = obs.get("note") or ""
                media_ids = list(obs.get("mediaIds") or [])
                final_label = obs.get("finalLabel")
                lines_payload.append({
                    "position": position,
                    "itemId": item_id,
                    "room": room,
                    "name": name,
                    "action": action,
                    "beforeRating": before_rating,
                    "afterRating": after_rating,
                    "note": note,
                    "mediaIds": media_ids,
                    "finalLabel": final_label,
                    "source": source,
                    "estimateCents": None,
                })

            priority = "Urgent" if has_unsafe else "Normal"
            db.execute(
                """
                INSERT INTO work_orders (
                    work_order_id, inspection_id, completion_event_id,
                    unit_id, tenancy_id, status, priority, due_date,
                    contractor_id, contractor_snapshot_json, revision,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?)
                """,
                (
                    work_order_id,
                    inspection_id,
                    completion_event_id,
                    unit_id,
                    tenancy_id,
                    INITIAL_ORDER_STATUS,
                    priority,
                    normalized["dueDate"],
                    now_iso,
                    now_iso,
                ),
            )
            db.executemany(
                """
                INSERT INTO work_order_lines (
                    work_order_id, position, item_id, room, name, action,
                    before_rating, after_rating, note, media_ids_json,
                    final_label, source, estimate_cents
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
                """,
                [
                    (
                        work_order_id,
                        line["position"],
                        line["itemId"],
                        line["room"],
                        line["name"],
                        line["action"],
                        line["beforeRating"],
                        line["afterRating"],
                        line["note"],
                        json.dumps(line["mediaIds"]),
                        line["finalLabel"],
                        line["source"],
                    )
                    for line in lines_payload
                ],
            )
            work_order_payload = {
                "workOrderId": work_order_id,
                "inspectionId": inspection_id,
                "unitId": unit_id,
                "tenancyId": tenancy_id,
                "status": INITIAL_ORDER_STATUS,
                "priority": priority,
                "dueDate": normalized["dueDate"],
                "contractorId": None,
                "revision": 1,
                "createdAt": now_iso,
                "lines": lines_payload,
            }

        # 6. Update durable apartment workflow projection (never mutates demo table).
        # The receipt describes THIS inspection. The apartment also reflects
        # earlier work, with unsafe and then earliest due repairs first.
        active = db.execute("""
            SELECT work_order_id, status FROM work_orders
            WHERE unit_id = ? AND status <> 'Completed'
            ORDER BY priority = 'Urgent' DESC, due_date IS NULL, due_date, rowid DESC LIMIT 1
        """, (unit_id,)).fetchone()
        open_order_id, next_stage = active if active else (None, "Inspection complete")
        db.execute(
            """
            INSERT INTO apartment_workflow_state (
                unit_id, last_completed_inspection_id, last_completion_kind,
                last_completed_at, open_work_order_id, stage, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(unit_id) DO UPDATE SET
                last_completed_inspection_id = excluded.last_completed_inspection_id,
                last_completion_kind = excluded.last_completion_kind,
                last_completed_at = excluded.last_completed_at,
                open_work_order_id = excluded.open_work_order_id,
                stage = excluded.stage,
                updated_at = excluded.updated_at
            """,
            (unit_id, inspection_id, kind, now_iso, open_order_id, next_stage, now_iso),
        )

        # 7. Enqueue D6 export jobs: one unique completion workbook + one monthly roll-up.
        db.execute(
            """
            INSERT INTO export_jobs (
                job_key, job_kind, inspection_id, completion_event_id,
                reporting_month, status, attempts, source_revision,
                output_key, created_at, updated_at
            ) VALUES (?, 'completion_workbook', ?, ?, ?, 'pending', 0, 1, NULL, ?, ?)
            """,
            (completion_job_key, inspection_id, completion_event_id, reporting_month, now_iso, now_iso),
        )
        db.execute(
            """
            INSERT INTO export_jobs (
                job_key, job_kind, inspection_id, completion_event_id,
                reporting_month, status, attempts, source_revision,
                output_key, created_at, updated_at
            ) VALUES (?, 'monthly_rollup', NULL, ?, ?, 'pending', 0, 1, NULL, ?, ?)
            ON CONFLICT(job_key) DO UPDATE SET
                completion_event_id = excluded.completion_event_id,
                status = 'pending',
                attempts = 0,
                source_revision = export_jobs.source_revision + 1,
                output_key = NULL,
                updated_at = excluded.updated_at
            """,
            (monthly_job_key, completion_event_id, reporting_month, now_iso, now_iso),
        )
        monthly_rev = int(
            _row_val(
                db.execute(
                    "SELECT source_revision FROM export_jobs WHERE job_key = ?",
                    (monthly_job_key,),
                ).fetchone(),
                0,
            )
        )

        # 8. Record monotonic change log entries for sync and task/reminder projections.
        _append_change(
            db,
            operation_id=normalized["operationId"],
            entity_type="inspection_completion",
            entity_id=completion_event_id,
            unit_id=unit_id,
            action="upsert",
            payload={
                "completionEventId": completion_event_id,
                "inspectionId": inspection_id,
                "revision": normalized["revision"],
                "completionDate": normalized["completionDate"],
                "reportingMonth": reporting_month,
                "workOrderId": work_order_id,
            },
            created_at=now_iso,
        )
        if work_order_payload is not None:
            _append_change(
                db,
                operation_id=normalized["operationId"],
                entity_type="work_order",
                entity_id=work_order_id,
                unit_id=unit_id,
                action="upsert",
                payload=work_order_payload,
                created_at=now_iso,
            )
        _append_change(
            db,
            operation_id=normalized["operationId"],
            entity_type="apartment_status",
            entity_id=unit_id,
            unit_id=unit_id,
            action="upsert",
            payload={
                "unitId": unit_id,
                "stage": next_stage,
                "lastCompletedInspectionId": inspection_id,
                "openWorkOrderId": open_order_id,
            },
            created_at=now_iso,
        )
        if normalized["taskId"] is not None:
            _append_change(
                db,
                operation_id=normalized["operationId"],
                entity_type="task_resolution",
                entity_id=normalized["taskId"],
                unit_id=unit_id,
                action="resolve",
                payload={
                    "taskId": normalized["taskId"],
                    "inspectionId": inspection_id,
                    "resolvedAt": now_iso,
                },
                created_at=now_iso,
            )
        _append_change(
            db,
            operation_id=normalized["operationId"],
            entity_type="export_job",
            entity_id=completion_job_key,
            unit_id=unit_id,
            action="upsert",
            payload={
                "jobKey": completion_job_key,
                "jobKind": "completion_workbook",
                "reportingMonth": reporting_month,
            },
            created_at=now_iso,
        )
        _append_change(
            db,
            operation_id=normalized["operationId"],
            entity_type="export_job",
            entity_id=monthly_job_key,
            unit_id=unit_id,
            action="upsert",
            payload={
                "jobKey": monthly_job_key,
                "jobKind": "monthly_rollup",
                "reportingMonth": reporting_month,
                "sourceRevision": monthly_rev,
            },
            created_at=now_iso,
        )

        receipt: dict[str, Any] = {
            "inspectionId": inspection_id,
            "unitId": unit_id,
            "tenancyId": tenancy_id,
            "revision": normalized["revision"],
            "completionEventId": completion_event_id,
            "completionDate": normalized["completionDate"],
            "reportingMonth": reporting_month,
            "completedAt": now_iso,
            "resolvedTaskId": normalized["taskId"],
            "apartmentStage": next_stage,
            "workOrderId": work_order_id,
            "workOrder": work_order_payload,
            "exportJobs": {
                "completionJobKey": completion_job_key,
                "monthlyJobKey": monthly_job_key,
                "monthlySourceRevision": monthly_rev,
            },
        }
        db.execute(
            "UPDATE inspection_completions SET receipt_json = ? WHERE completion_event_id = ?",
            (json.dumps(receipt, sort_keys=True, separators=(",", ":"), allow_nan=False), completion_event_id),
        )
        return receipt


def get_completion(db: sqlite3.Connection, inspection_id: str) -> dict[str, Any] | None:
    """Return the stored completion receipt for an inspection, or None if not completed."""
    if not _valid_id(inspection_id):
        raise OrderError("Invalid inspection ID", field="inspectionId")
    row = db.execute(
        "SELECT receipt_json FROM inspection_completions WHERE inspection_id = ?",
        (inspection_id,),
    ).fetchone()
    if row is None:
        return None
    return json.loads(_row_val(row, 0))


def _load_order_lines(db: sqlite3.Connection, work_order_id: str) -> list[dict[str, Any]]:
    rows = db.execute(
        """
        SELECT position, item_id, room, name, action, before_rating, after_rating,
               note, media_ids_json, final_label, source, estimate_cents
        FROM work_order_lines
        WHERE work_order_id = ?
        ORDER BY position ASC
        """,
        (work_order_id,),
    ).fetchall()
    return [
        {
            "position": _row_val(r, 0),
            "itemId": _row_val(r, 1),
            "room": _row_val(r, 2),
            "name": _row_val(r, 3),
            "action": _row_val(r, 4),
            "beforeRating": _row_val(r, 5),
            "afterRating": _row_val(r, 6),
            "note": _row_val(r, 7),
            "mediaIds": json.loads(_row_val(r, 8)),
            "finalLabel": _row_val(r, 9),
            "source": _row_val(r, 10),
            "estimateCents": _row_val(r, 11),
        }
        for r in rows
    ]


def _serialize_order(db: sqlite3.Connection, row: Any) -> dict[str, Any]:
    work_order_id = _row_val(row, 0)
    snapshot_raw = _row_val(row, 9)
    return {
        "workOrderId": work_order_id,
        "inspectionId": _row_val(row, 1),
        "completionEventId": _row_val(row, 2),
        "unitId": _row_val(row, 3),
        "tenancyId": _row_val(row, 4),
        "status": _row_val(row, 5),
        "priority": _row_val(row, 6),
        "dueDate": _row_val(row, 7),
        "contractorId": _row_val(row, 8),
        "contractorSnapshot": json.loads(snapshot_raw) if snapshot_raw else None,
        "revision": _row_val(row, 10),
        "createdAt": _row_val(row, 11),
        "updatedAt": _row_val(row, 12),
        "lines": _load_order_lines(db, work_order_id),
    }


def get_work_order(db: sqlite3.Connection, work_order_id: str) -> dict[str, Any] | None:
    """Return one work order with its ordered repair lines, or None if not found."""
    if not _valid_id(work_order_id):
        raise OrderError("Invalid work order ID", field="workOrderId")
    row = db.execute(
        """
        SELECT work_order_id, inspection_id, completion_event_id, unit_id, tenancy_id,
               status, priority, due_date, contractor_id, contractor_snapshot_json,
               revision, created_at, updated_at
        FROM work_orders
        WHERE work_order_id = ?
        """,
        (work_order_id,),
    ).fetchone()
    if row is None:
        return None
    return _serialize_order(db, row)


def list_work_orders(
    db: sqlite3.Connection,
    *,
    unit_id: str | None = None,
    status: str | None = None,
) -> list[dict[str, Any]]:
    """List work orders optionally filtered by unitId and/or status."""
    clauses: list[str] = []
    params: list[Any] = []
    if unit_id is not None:
        if not _valid_id(unit_id):
            raise OrderError("Invalid unitId", field="unitId")
        clauses.append("unit_id = ?")
        params.append(unit_id)
    if status is not None:
        if status not in ORDER_STATUSES:
            raise OrderError("Invalid work order status", field="status")
        clauses.append("status = ?")
        params.append(status)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = db.execute(
        f"""
        SELECT work_order_id, inspection_id, completion_event_id, unit_id, tenancy_id,
               status, priority, due_date, contractor_id, contractor_snapshot_json,
               revision, created_at, updated_at
        FROM work_orders
        {where}
        ORDER BY created_at ASC, work_order_id ASC
        """,
        params,
    ).fetchall()
    return [_serialize_order(db, row) for row in rows]


def list_export_jobs(
    db: sqlite3.Connection,
    *,
    status: str | None = None,
    reporting_month: str | None = None,
) -> list[dict[str, Any]]:
    """List queued or completed D6 export jobs."""
    clauses: list[str] = []
    params: list[Any] = []
    if status is not None:
        if status not in ("pending", "running", "completed", "failed"):
            raise OrderError("Invalid export job status", field="status")
        clauses.append("status = ?")
        params.append(status)
    if reporting_month is not None:
        if not isinstance(reporting_month, str) or len(reporting_month) != 7:
            raise OrderError("reportingMonth must be YYYY-MM", field="reportingMonth")
        clauses.append("reporting_month = ?")
        params.append(reporting_month)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = db.execute(
        f"""
        SELECT job_key, job_kind, inspection_id, completion_event_id,
               reporting_month, status, attempts, source_revision,
               output_key, created_at, updated_at
        FROM export_jobs
        {where}
        ORDER BY created_at ASC, job_key ASC
        """,
        params,
    ).fetchall()
    return [
        {
            "jobKey": _row_val(r, 0),
            "jobKind": _row_val(r, 1),
            "inspectionId": _row_val(r, 2),
            "completionEventId": _row_val(r, 3),
            "reportingMonth": _row_val(r, 4),
            "status": _row_val(r, 5),
            "attempts": _row_val(r, 6),
            "sourceRevision": _row_val(r, 7),
            "outputKey": _row_val(r, 8),
            "createdAt": _row_val(r, 9),
            "updatedAt": _row_val(r, 10),
        }
        for r in rows
    ]


def get_apartment_state(db: sqlite3.Connection, unit_id: str) -> dict[str, Any] | None:
    """Return durable workflow projection for a unit, or None if never finished."""
    if not _valid_id(unit_id):
        raise OrderError("Invalid unitId", field="unitId")
    row = db.execute(
        """
        SELECT unit_id, last_completed_inspection_id, last_completion_kind,
               last_completed_at, open_work_order_id, stage, updated_at
        FROM apartment_workflow_state
        WHERE unit_id = ?
        """,
        (unit_id,),
    ).fetchone()
    if row is None:
        return None
    return {
        "unitId": _row_val(row, 0),
        "lastCompletedInspectionId": _row_val(row, 1),
        "lastCompletionKind": _row_val(row, 2),
        "lastCompletedAt": _row_val(row, 3),
        "openWorkOrderId": _row_val(row, 4),
        "stage": _row_val(row, 5),
        "updatedAt": _row_val(row, 6),
    }


def list_order_changes(
    db: sqlite3.Connection,
    *,
    after_cursor: int = 0,
    limit: int = 100,
) -> dict[str, Any]:
    """Return ordered change records after ``after_cursor`` for sync (P6/P7)."""
    if type(after_cursor) is not int or after_cursor < 0:
        raise OrderError("after_cursor must be a non-negative integer", field="after")
    if type(limit) is not int or not 1 <= limit <= 500:
        raise OrderError("limit must be between 1 and 500", field="limit")
    rows = db.execute(
        """
        SELECT cursor, operation_id, entity_type, entity_id, unit_id,
               action, payload_json, created_at
        FROM order_changes
        WHERE cursor > ?
        ORDER BY cursor ASC
        LIMIT ?
        """,
        (after_cursor, limit + 1),
    ).fetchall()
    has_more = len(rows) > limit
    page = rows[:limit]
    changes = [
        {
            "cursor": _row_val(r, 0),
            "operationId": _row_val(r, 1),
            "entityType": _row_val(r, 2),
            "entityId": _row_val(r, 3),
            "unitId": _row_val(r, 4),
            "action": _row_val(r, 5),
            "payload": json.loads(_row_val(r, 6)),
            "createdAt": _row_val(r, 7),
        }
        for r in page
    ]
    next_cursor = changes[-1]["cursor"] if changes else after_cursor
    return {
        "changes": changes,
        "nextCursor": next_cursor,
        "hasMore": has_more,
    }
