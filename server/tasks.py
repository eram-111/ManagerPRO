"""P7 task revisions and Inbox projections. No writes to the demo snapshot.

I2 supplies the P6 sync and P4 replies modules. Project before serving changes
or history. P1 still owns completion and P4 still owns delivery/read receipts.
"""
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
import json
import unicodedata
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


MOVES = ("Move-in", "Move-out")
CLOSED = ("Completed", "Resolved", "Cancelled", "Canceled", "Deleted")


class TaskError(ValueError):
    def __init__(self, message, status=422):
        super().__init__(message)
        self.status = status

    def to_dict(self):
        return {"error": str(self)}


@contextmanager
def _write(db):
    nested = db.in_transaction
    db.execute("SAVEPOINT p7" if nested else "BEGIN IMMEDIATE")
    try:
        yield
        db.execute("RELEASE p7" if nested else "COMMIT")
    except BaseException:
        if nested:
            db.execute("ROLLBACK TO p7")
            db.execute("RELEASE p7")
        elif db.in_transaction:
            db.execute("ROLLBACK")
        raise


def _id(value):
    if (not isinstance(value, str) or not 1 <= len(value) <= 256 or value in (".", "..")
            or value.lower().startswith(("file:", "http:", "https:", "content:", "data:",
                                         "blob:", "javascript:", "mailto:", "tel:"))
            or any(c in "/\\" or c.isspace() or unicodedata.category(c) in ("Cf", "Cc", "Cs")
                   for c in value)):
        raise TaskError("Expected an opaque ID")
    return value


def _json(value):
    try:
        return json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise TaskError("Invalid JSON") from exc


def _day(value):
    try:
        day = date.fromisoformat(value)
        if day.isoformat() != value or day == date.min:
            raise ValueError
        return day
    except (TypeError, ValueError) as exc:
        raise TaskError("Expected a local YYYY-MM-DD date") from exc


def initialize(db, units):
    """Bootstrap from trusted portfolio units. Reseeding never undoes edits."""
    with _write(db):
        db.execute("CREATE TABLE IF NOT EXISTS task_units (unit_id TEXT PRIMARY KEY NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS task_events (
            cursor INTEGER PRIMARY KEY AUTOINCREMENT,
            unit_id TEXT NOT NULL, task_id TEXT NOT NULL, revision INTEGER NOT NULL,
            source TEXT NOT NULL, body TEXT NOT NULL, occurred_at TEXT,
            operation_id TEXT UNIQUE, request TEXT, UNIQUE(task_id, revision))""")
        db.execute("""CREATE TABLE IF NOT EXISTS task_offsets (
            source TEXT PRIMARY KEY NOT NULL, last_cursor INTEGER NOT NULL)""")
        for unit in units:
            uid = _id(unit["unitId"])
            db.execute("INSERT OR IGNORE INTO task_units VALUES (?)", (uid,))
            for task in unit["tasks"]:
                previous = _latest(db, _id(task["taskId"]))
                if previous is None:
                    _append(db, uid, task, 1, "seed", None)
                elif previous["unitId"] != uid:
                    raise TaskError("Task belongs to another apartment", 409)


def _event(row):
    cursor, uid, revision, source, body, when = row
    return {"cursor": cursor, "unitId": uid, "revision": revision, "source": source,
            "task": json.loads(body), "occurredAt": when}


_FIELDS = "cursor, unit_id, revision, source, body, occurred_at"


def _latest(db, tid):
    row = db.execute(f"""SELECT {_FIELDS} FROM task_events WHERE task_id = ?
                         ORDER BY revision DESC LIMIT 1""", (tid,)).fetchone()
    return _event(row) if row else None


def _append(db, uid, task, revision, source, when, op=None, request=None):
    db.execute("""INSERT INTO task_events
        (unit_id, task_id, revision, source, body, occurred_at, operation_id, request)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
               (uid, task["taskId"], revision, source, _json(task), when, op, request))


def list_history(db, *, after_cursor=0, unit_id=None, limit=100):
    """Page immutable changes, including closed work. Seed rows are not new events."""
    if (type(after_cursor) is not int or not 0 <= after_cursor < 2**63
            or type(limit) is not int or not 1 <= limit <= 500):
        raise TaskError("Invalid history page")
    if unit_id is not None:
        _id(unit_id)
    rows = db.execute(f"""SELECT {_FIELDS} FROM task_events
        WHERE cursor > ? AND source != 'seed' AND (? IS NULL OR unit_id = ?)
        ORDER BY cursor LIMIT ?""", (after_cursor, unit_id, unit_id, limit))
    return [_event(row) for row in rows]


def list_open(db):
    rows = db.execute(f"""SELECT {_FIELDS} FROM task_events WHERE cursor IN
        (SELECT MAX(cursor) FROM task_events GROUP BY task_id) ORDER BY cursor""")
    return [event for event in map(_event, rows) if event["task"]["status"] not in CLOSED]


def reminder_days(db, zones):
    """Current desired schedule, keyed by task and local day. No fixed alert hour."""
    result = []
    for event in list_open(db):
        task, uid = event["task"], event["unitId"]
        if task["kind"] not in MOVES or not task["due"]:
            continue
        try:
            zone = ZoneInfo(zones[uid])
        except (KeyError, TypeError, ValueError, ZoneInfoNotFoundError) as exc:
            raise TaskError("Missing or invalid building time zone") from exc
        due = _day(task["due"])
        for day in (due - timedelta(days=1), due):
            result.append({"unitId": uid, "taskId": task["taskId"], "due": task["due"],
                           "day": day.isoformat(), "timeZone": zone.key})
    return result


def _edited_task(tid, previous, task):
    if not isinstance(task, dict) or task.get("taskId") != tid:
        raise TaskError("Task ID does not match the resource")
    if set(task) != {"taskId", "kind", "description", "due", "status", "priority", "itemId"}:
        raise TaskError("Expected a complete task")
    if task["due"] is not None:
        _day(task["due"])
    if previous and previous["kind"] in MOVES:
        # An ordinary task edit must never bypass the inspection finish gate.
        if task["due"] is None or {**previous, "due": task["due"]} != task:
            raise TaskError("Only the open move date can be edited")
    elif (task["kind"] != "To-do" or task["status"] not in ("Open", "Completed")
          or task["priority"] != "Normal" or task["itemId"] is not None
          or not isinstance(task["description"], str)
          or not task["description"].strip() or len(task["description"]) > 1000):
        raise TaskError("Invalid to-do")
    return task


def save_task(db, task_id, payload, *, sync):
    """P6 saveTaskEdit envelope. A move edit changes its scheduled date only."""
    return _edit(db, task_id, payload, "upsert", sync)


def delete_task(db, task_id, payload, *, sync):
    return _edit(db, task_id, payload, "delete", sync)


def _edit(db, tid, payload, action, sync):
    _id(tid)
    if not isinstance(payload, dict):
        raise TaskError("Expected task request")
    uid, op = _id(payload.get("unitId")), _id(payload.get("operationId"))
    if op.startswith("p7:"):
        raise TaskError("Reserved projection operation ID")
    allowed = {"taskId", "reason"} if action == "delete" else {"task"}
    if set(payload) - allowed - {"operationId", "unitId", "revision"}:
        raise TaskError("Unexpected task request fields")
    request = _json([action, tid, payload])
    with _write(db):
        row = db.execute(f"SELECT {_FIELDS}, request FROM task_events WHERE operation_id=?", (op,)).fetchone()
        if row:
            if row[-1] != request:
                raise TaskError("Operation already used", 409)
            return _event(row[:-1])
        if not db.execute("SELECT 1 FROM task_units WHERE unit_id=?", (uid,)).fetchone():
            raise TaskError("Unknown apartment", 404)
        _project_orders(db)
        before = _latest(db, tid)
        revision = before["revision"] if before else 0
        expected = payload.get("revision", revision)
        if type(expected) is not int or expected < 0:
            raise TaskError("Invalid revision")
        if expected != revision:
            raise TaskError("Task revision changed", 409)
        old = before["task"] if before else None
        if before and (before["unitId"] != uid or old["kind"] == "Repair"
                       or old["status"] == "Deleted"
                       or (old["kind"] in MOVES and old["status"] != "Open")):
            raise TaskError("Task cannot be edited", 409)
        if action == "delete":
            if payload.get("taskId") != tid:
                raise TaskError("Mismatched task ID")
            if not old:
                raise TaskError("Unknown task", 404)
            if old["kind"] != "To-do":
                raise TaskError("Only to-dos may be deleted")
            task = {**old, "status": "Deleted"}
        else:
            task = _edited_task(tid, old, payload.get("task"))
        now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        _append(db, uid, task, revision + 1, action, now, op, request)
        event = _latest(db, tid)
        sync.record_change(db, operation_id=op, entity_type="task", entity_id=tid,
                           unit_id=uid, revision=revision + 1, action=action,
                           occurred_at=now, reason=payload.get("reason"),
                           payload={"unitId": uid, "task": task} if action == "upsert" else None)
        if task["kind"] in MOVES and task["due"] != old["due"]:
            # P6 skips the echo of its own task operation. Publish the unit date
            # separately so it survives completion, without changing tenancy IDs.
            field = "moveInDate" if task["kind"] == "Move-in" else "moveOutDate"
            sync.record_change(db, operation_id=f"p7:date:{event['cursor']}",
                               entity_type="apartment_status", entity_id=uid, unit_id=uid,
                               action="upsert", occurred_at=now, payload={field: task["due"]})
        return event


def _offset(db, source):
    row = db.execute("SELECT last_cursor FROM task_offsets WHERE source=?", (source,)).fetchone()
    return row[0] if row else 0


def _advance(db, source, cursor):
    db.execute("INSERT OR REPLACE INTO task_offsets VALUES (?, ?)", (source, cursor))


def _project_orders(db):
    """Fold P1 creation, P3 contact and P4 partial estimate updates in order."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='order_changes'").fetchone():
        return
    rows = db.execute("""SELECT cursor, entity_type, entity_id, unit_id, payload_json, created_at
        FROM order_changes WHERE cursor > ? AND entity_type IN ('task_resolution', 'work_order')
        ORDER BY cursor""", (_offset(db, "orders"),))
    for cursor, source, tid, uid, raw, when in rows:
        data = json.loads(raw)
        before = _latest(db, tid)
        if before and before["unitId"] != uid:
            raise TaskError("Mismatched apartment in order change", 409)
        old = before["task"] if before else None
        if source == "task_resolution":
            if not old or old["kind"] not in MOVES:
                raise TaskError("Missing move task for completion", 409)
            task = {**old, "status": "Completed"}
        else:
            if old and before["source"] != "work_order":
                raise TaskError("Work order ID collides with a task", 409)
            names = [line["name"] for line in data.get("lines", []) if line.get("name")]
            task = {"taskId": tid, "kind": "Repair", "itemId": None, "due": None,
                    "priority": "Normal", "description": ", ".join(names) or "Repair",
                    **(old or {}), "status": data["status"]}
            if "priority" in data:
                task["priority"] = data["priority"]
            if "dueDate" in data:
                task["due"] = data["dueDate"]
        _append(db, uid, task, before["revision"] + 1 if before else 1, source, when)
        _advance(db, "orders", cursor)


def read_reply_ids(db):
    """P4 reads update existing events, so an arrival cursor alone misses them."""
    return [row[0] for row in db.execute(
        "SELECT message_id FROM reply_events WHERE read_at IS NOT NULL ORDER BY cursor"
    )]


def project_changes(db, *, sync, replies):
    """Drain before P6 pulls, including after a crash between finish and projection.

    P6 already publishes task resolutions and order changes. Only new matched
    P4 messages need another change. No second notification job is created.
    """
    with _write(db):
        _project_orders(db)
        sync.ingest_order_changes(db)
        cursor = _offset(db, "replies")
        while page := replies.list_inbox(db, after_cursor=cursor):
            for row in page:
                cursor = row["cursor"]
                sync.record_change(db, operation_id=f"p7:reply:{cursor}", entity_type="reply",
                                   entity_id=row["replyId"], unit_id=row["unitId"],
                                   action="upsert", payload=row, occurred_at=row["receivedAt"])
            _advance(db, "replies", cursor)
