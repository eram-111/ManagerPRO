"""P4. Verified provider replies, durable Inbox events and reviewed CAD estimates.

Initialize after P3 mail and P1 orders. The provider adapter verifies the raw
request before returning normalized fields. No email HTML, attachments, links
or instructions are executed. Push workers receive opaque IDs only.
"""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable, Mapping
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
import sqlite3
import time
from unicodedata import category
from uuid import uuid4


class ReplyError(ValueError):
    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.status = status

    def to_dict(self):
        return {"error": str(self)}


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@contextmanager
def _write(db):
    if db.in_transaction:
        raise RuntimeError("Reply writes require an idle connection")
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
        db.execute("COMMIT")
    except BaseException:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise


def initialize(db: sqlite3.Connection):
    """The event itself doubles as the push outbox. Matched text lives only in P3."""
    with _write(db):
        db.execute("""
            CREATE TABLE IF NOT EXISTS reply_receipts (
                provider_id TEXT PRIMARY KEY NOT NULL,
                fingerprint TEXT NOT NULL,
                received_at TEXT NOT NULL,
                unmatched_json TEXT,
                message_id TEXT UNIQUE REFERENCES mail_messages(message_id),
                CHECK ((unmatched_json IS NULL) <> (message_id IS NULL))
            )""")
        db.execute("""
            CREATE TABLE IF NOT EXISTS reply_events (
                cursor INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id TEXT UNIQUE NOT NULL REFERENCES mail_messages(message_id),
                read_at TEXT,
                notified_at TEXT,
                lease_until INTEGER NOT NULL DEFAULT 0
            )""")
        db.execute("""
            CREATE TABLE IF NOT EXISTS estimate_operations (
                operation_id TEXT PRIMARY KEY NOT NULL,
                request_json TEXT NOT NULL,
                result_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            )""")


def _text(value, limit=512, *, multiline=False, blank=False):
    if (not isinstance(value, str) or len(value) > limit or (not blank and not value.strip())
            or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]", value)
            or (not multiline and any(c in value for c in "\n\r\t"))):
        raise ReplyError("Invalid reply field")
    return value if multiline else value.strip()


# P3 mail IDs flow into P6's order bridge. A URI-like operation ID would
# otherwise commit locally and block every later order in the sync cursor.
_URI_PREFIXES = ("file:", "http:", "https:", "content:", "data:", "blob:",
                 "javascript:", "mailto:", "tel:")


def _opaque_id(value):
    if (not isinstance(value, str) or not 0 < len(value) <= 128 or value in (".", "..")
            or "/" in value or "\\" in value or value.lower().startswith(_URI_PREFIXES)
            or any(ch.isspace() or category(ch) in ("Cc", "Cf", "Cs") for ch in value)):
        raise ReplyError("Invalid identifier")
    return value


def _normalize(event):
    if not isinstance(event, Mapping):
        raise ReplyError("Unverified event", 403)
    return {
        "providerMessageId": _text(event.get("providerMessageId")),
        "providerThreadId": _text(event["providerThreadId"]) if event.get("providerThreadId") is not None else None,
        "recipientAddress": _text(event.get("recipientAddress"), 320).lower(),
        "senderAddress": _text(event.get("senderAddress"), 320),
        "subject": _text(event.get("subject", ""), 1000, blank=True),
        "body": _text(event.get("body"), 100_000, multiline=True, blank=True),
    }


def receive_reply(db, raw: bytes, headers: Mapping, *, verify: Callable):
    """verify(raw, headers) must authenticate AND decode the same bytes, or fail."""
    if not isinstance(raw, bytes) or len(raw) > 1_000_000:
        raise ReplyError("Invalid provider envelope")
    try:
        decoded = verify(raw, headers)
    except Exception:
        raise ReplyError("Unverified event", 403) from None
    event = _normalize(decoded)
    provider_id = event["providerMessageId"]
    encoded = json.dumps(event, sort_keys=True)
    fingerprint = sha256(encoded.encode()).hexdigest()
    with _write(db):
        prior = db.execute("""
            SELECT fingerprint, message_id FROM reply_receipts WHERE provider_id = ?
        """, (provider_id,)).fetchone()
        if prior:
            if prior[0] != fingerprint:
                raise ReplyError("Provider message ID reused", 409)
            return _receipt(db, prior[1])
        now = _now()
        db.execute("INSERT INTO reply_receipts VALUES (?, ?, ?, ?, NULL)",
                   (provider_id, fingerprint, now, encoded))
        return _match(db, event, now)


def list_unmatched(db):
    """Private review queue, never included in apartment feeds."""
    return [dict(json.loads(raw), receivedAt=ts) for raw, ts in db.execute("""
        SELECT unmatched_json, received_at FROM reply_receipts
        WHERE unmatched_json IS NOT NULL ORDER BY received_at, provider_id
    """)]


def retry_match(db, provider_id):
    """Explicitly retry a previously verified message after send reconciliation."""
    with _write(db):
        row = db.execute("""
            SELECT unmatched_json, received_at, message_id FROM reply_receipts WHERE provider_id = ?
        """, (provider_id,)).fetchone()
        if not row:
            raise ReplyError("Unknown receipt", 404)
        return _receipt(db, row[2]) if row[2] else _match(db, json.loads(row[0]), row[1])


def _receipt(db, message_id):
    if message_id is None:
        return {"status": "unmatched"}
    thread_id, unit_id = db.execute("""
        SELECT t.thread_id, t.unit_id FROM mail_threads t JOIN mail_messages m USING(thread_id)
        WHERE m.message_id = ?
    """, (message_id,)).fetchone()
    return {"status": "matched", "replyId": message_id, "threadId": thread_id, "unitId": unit_id}


def _match(db, event, received):
    # Recheck even on retry: P3 may have reconciled a send since initial receipt.
    if db.execute("SELECT 1 FROM mail_messages WHERE provider_message_id = ?",
                  (event["providerMessageId"],)).fetchone():
        raise ReplyError("Provider message ID already recorded", 409)
    # Check BOTH identifiers. P3's first-match lookup alone would miss conflicts.
    provider_thread = event["providerThreadId"]
    recipient = event["recipientAddress"]
    rows = db.execute("""
        SELECT thread_id, status, provider_thread_id, reply_to_address, contractor_snapshot_json
        FROM mail_threads WHERE provider_thread_id = ? OR lower(reply_to_address) = ?
    """, (provider_thread, recipient)).fetchall()
    if len(rows) != 1:
        return _receipt(db, None)
    thread, status, known, address, contact = rows[0]
    if status not in ("sent", "replied") or (provider_thread and known and provider_thread != known):
        return _receipt(db, None)
    message_id = "reply-" + uuid4().hex
    db.execute("""
        INSERT INTO mail_messages (
            message_id, thread_id, direction, provider_message_id, provider_thread_id,
            sender_address, recipient_address, reply_to_address, subject, body,
            attachments_json, contractor_snapshot_json, sent_at, created_at
        ) VALUES (?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
    """, (message_id, thread, event["providerMessageId"], provider_thread, event["senderAddress"],
          recipient, address, event["subject"], event["body"], contact, received, received))
    db.execute("""
        UPDATE mail_threads SET status = 'replied', updated_at = max(updated_at, ?)
        WHERE thread_id = ?
    """, (received, thread))
    db.execute("""
        UPDATE reply_receipts SET unmatched_json = NULL, message_id = ? WHERE provider_id = ?
    """, (message_id, event["providerMessageId"]))
    db.execute("INSERT INTO reply_events (message_id) VALUES (?)", (message_id,))
    return _receipt(db, message_id)


def list_inbox(db, *, after_cursor=0, limit=100):
    """P6/P7 can page new arrivals independently of push permission or Home filters."""
    if type(after_cursor) is not int or not 0 <= after_cursor < 2**63 or type(limit) is not int or not 1 <= limit <= 500:
        raise ReplyError("Invalid Inbox page")
    rows = db.execute("""
        SELECT e.cursor, m.message_id, m.thread_id, t.unit_id, t.work_order_id, t.contractor_id,
               m.subject, m.body, m.created_at, e.read_at
        FROM reply_events e JOIN mail_messages m USING(message_id) JOIN mail_threads t USING(thread_id)
        WHERE e.cursor > ? ORDER BY e.cursor LIMIT ?
    """, (after_cursor, limit))
    return [{"cursor": cursor, "replyId": mid, "threadId": thread, "unitId": unit,
             "workOrderId": order, "contractorId": contractor, "taskId": None,
             "direction": "inbound", "subject": subject, "body": body, "receivedAt": ts,
             "unread": read_at is None, "deleted": False}
            for cursor, mid, thread, unit, order, contractor, subject, body, ts, read_at in rows]


def mark_read(db, thread_id, reply_id):
    _opaque_id(thread_id)
    _opaque_id(reply_id)
    with _write(db):
        changed = db.execute("""
            UPDATE reply_events SET read_at = COALESCE(read_at, ?)
            WHERE message_id = ? AND message_id IN (SELECT message_id FROM mail_messages WHERE thread_id = ?)
        """, (_now(), reply_id, thread_id))
        if not changed.rowcount:
            raise ReplyError("Reply not in thread", 404)


def notify_next(db, *, notify: Callable):
    """Deliver one committed unread alert. Transport must dedupe on replyId on lost ACK."""
    with _write(db):
        now = int(time.time())
        row = db.execute("""
            SELECT e.message_id, m.thread_id FROM reply_events e JOIN mail_messages m USING(message_id)
            WHERE notified_at IS NULL AND read_at IS NULL AND lease_until <= ? ORDER BY cursor LIMIT 1
        """, (now,)).fetchone()
        if not row:
            return False
        db.execute("UPDATE reply_events SET lease_until = ? WHERE message_id = ?", (now + 60, row[0]))
    # On timeout or worker death the lease expires, leaving the same idempotency key.
    if notify({"replyId": row[0], "threadId": row[1]}) is False:
        raise ReplyError("Notification delivery unconfirmed", 503)
    with _write(db):
        db.execute("UPDATE reply_events SET notified_at = ? WHERE message_id = ?", (_now(), row[0]))
    return True


def _order(db, thread_id):
    _opaque_id(thread_id)
    row = db.execute("""
        SELECT t.unit_label, t.unit_id, t.work_order_id, t.subject, t.contractor_snapshot_json,
               o.revision, o.status, o.contractor_id = t.contractor_id
        FROM mail_threads t JOIN work_orders o
          ON t.work_order_id = o.work_order_id AND t.unit_id = o.unit_id
         AND t.tenancy_id = o.tenancy_id AND t.inspection_id = o.inspection_id
        WHERE t.thread_id = ?
    """, (thread_id,)).fetchone()
    if row is None:
        raise ReplyError("Thread or work order not found", 404)
    label, unit, order, subject, contact, revision, status, assigned = row
    lines = db.execute("""
        SELECT position, item_id, room, name, action, before_rating, after_rating, note,
               media_ids_json, final_label, source, estimate_cents
        FROM work_order_lines WHERE work_order_id = ? ORDER BY position
    """, (order,))
    return {
        "threadId": thread_id, "unitId": unit, "unitLabel": label, "workOrderId": order,
        "subject": subject, "contractorName": json.loads(contact)["name"],
        "revision": revision, "status": status,
        "editable": bool(assigned and status in ("Awaiting estimate", "Estimate received", "Repair in progress")),
        "lines": [{"position": pos, "itemId": item, "room": room, "name": name, "action": action,
                   "beforeRating": before, "afterRating": after, "note": note, "mediaIds": json.loads(media),
                   "finalLabel": final, "source": source, "estimateCents": price}
                  for pos, item, room, name, action, before, after, note, media, final, source, price in lines],
    }


def get_thread(db, thread_id):
    """Thread screen projection. Reading does not acknowledge unseen replies."""
    db.execute("SAVEPOINT thread_snapshot")
    try:
        thread = _order(db, thread_id)
        rows = db.execute("""
            SELECT m.message_id, m.direction, m.subject, m.body, m.sent_at, e.read_at
            FROM mail_messages m LEFT JOIN reply_events e USING(message_id)
            WHERE m.thread_id = ? ORDER BY m.sent_at, m.rowid
        """, (thread_id,))
        thread["messages"] = [
            {"messageId": mid, "direction": direction, "subject": subject, "body": body,
             "sentAt": sent, "unread": direction == "inbound" and read is None}
            for mid, direction, subject, body, sent, read in rows]
        return thread
    finally:
        db.execute("RELEASE thread_snapshot")


# Only complete, independently priced lines in explicit CAD. Never infer a
# currency from "$", spread a total, or treat a P3 display ordinal as an item ID.
_MAX_CENTS = 2**53 - 1
_NUMBER = r"(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,14})(?:\.[0-9]{1,2})?"
_PRICE = rf"(?:(?:CAD(?:\s*\$)?|CA?\$)\s*{_NUMBER}|\$?{_NUMBER}\s*CAD)"
_AMOUNT_FIRST = re.compile(rf"(?:estimated?\s+)?({_PRICE})\s+for\s+(.+?)\.?", re.I)
_AMOUNT_LAST = re.compile(rf"(.+?)(?:[:–—]\s*| -\s+|\s+)({_PRICE})\.?", re.I)
_TAX = re.compile(r"(?:tax(?:es)?|[hgpq]st)(?:\s*\(?[0-9]{1,2}(?:\.[0-9]+)?%\)?)?")
_TOTAL = re.compile(r"(?:grand total|total|subtotal|lump[ -]sum|all work|estimate|quote)(?: for .+)?"
                    r"|(?:both|all)(?: items| repairs)?")


# Common reply separators. Never extract prices from quoted correspondence.
_HISTORY = re.compile(r"(?:-+\s*(?:original|forwarded) message\s*-+|on .+ wrote:|"
                      r"begin forwarded message:|from:\s+.+|_{5,}|--)", re.I)


def _extract(body, lines):
    aliases = defaultdict(set)
    ordinals = {}
    for number, line in enumerate(lines, 1):
        item, room, name = line["itemId"], line["room"], line["name"]
        ordinals[str(number)] = item
        aliases[name.casefold()].add(item)
        for sep in (" — ", " - ", " "):
            aliases[(room + sep + name).casefold()].add(item)
    ids = set(ordinals.values())

    def resolve(label):
        key = label.strip().casefold()
        matches = aliases.get(key, set())
        if explicit := re.fullmatch(r"item\s+#?(.+)", label.strip(), re.I):
            item = explicit[1]
            # P3 numbers its email lines independently of the checklist.
            if item in ids and ordinals.get(item, item) == item and not matches - {item}:
                return item
        elif len(matches) == 1:
            return next(iter(matches))
        return None

    def dispute(text):
        # Handle the same separators as valid quotes, including room - name.
        # A later range, withdrawal or foreign price makes the line ambiguous.
        for sep in re.finditer(r"[:–—]|\s+-\s+|\s+(?=(?:CAD|USD|EUR|withdrawn|cancelled|retracted)\b)", text, re.I):
            item = resolve(text[:sep.start()])
            if item is not None:
                disputed.add(item)
        if match := re.fullmatch(r".+?\s+for\s+(.+?)\.?", text, re.I):
            item = resolve(match[1])
            if item is not None:
                disputed.add(item)

    candidates = defaultdict(list)
    disputed = set()
    separate = []
    for excerpt in body.splitlines():
        text = excerpt.strip()
        if _HISTORY.fullmatch(text):
            break
        if len(text) > 512 or text.startswith(">"):
            continue
        if match := _AMOUNT_FIRST.fullmatch(text):
            price, label = match.groups()
        elif match := _AMOUNT_LAST.fullmatch(text):
            label, price = match.groups()
        elif re.fullmatch(_PRICE, text, re.I):
            label, price = "total", text
        else:
            # A second explicit line can retract or contradict a parseable price,
            # even when its amount is a range or in an unsupported currency.
            dispute(text)
            continue
        digits = re.search(_NUMBER, price)[0].replace(",", "")
        dollars, _, fraction = digits.partition(".")
        if len(dollars) > 14:
            dispute(text)
            continue
        cents = int(dollars) * 100 + int(fraction.ljust(2, "0"))
        if cents > _MAX_CENTS:
            dispute(text)
            continue
        value = {"amountCents": cents, "excerpt": excerpt}
        key = label.strip().casefold()
        tax = _TAX.fullmatch(key)
        if tax or _TOTAL.fullmatch(key):
            separate.append(dict(value, kind="tax" if tax else "unallocated"))
            continue
        item = resolve(label)
        if item is not None:
            candidates[item].append(value)
        else:
            dispute(text)
    return {"suggestions": [dict(values[0], itemId=item) for item, values in candidates.items()
                            if len(values) == 1 and item not in disputed], "separate": separate}


def analyze_estimate(db, thread_id, reply_id):
    """Read-only, explicitly requested proposals from one stored inbound message."""
    _opaque_id(thread_id)
    _opaque_id(reply_id)
    row = db.execute("""
        SELECT body FROM mail_messages
        WHERE thread_id = ? AND message_id = ? AND direction = 'inbound'
    """, (thread_id, reply_id)).fetchone()
    if not row:
        raise ReplyError("Reply not in thread", 404)
    thread = _order(db, thread_id)
    return {"threadId": thread_id, "replyId": reply_id, "revision": thread["revision"],
            **_extract(row[0], thread["lines"])}


def _validate_edits(payload):
    if not isinstance(payload, dict) or set(payload) != {"operationId", "revision", "edits"}:
        raise ReplyError("Expected operationId, revision and edits")
    op = _opaque_id(payload["operationId"])
    if type(payload["revision"]) is not int or payload["revision"] < 1:
        raise ReplyError("Invalid revision")
    if not isinstance(payload["edits"], list) or not payload["edits"]:
        raise ReplyError("No estimates to save")
    seen = set()
    for edit in payload["edits"]:
        if not isinstance(edit, dict) or set(edit) not in ({"itemId", "amountCents"}, {"itemId", "amountCents", "replyId"}):
            raise ReplyError("Invalid estimate edit")
        item = _text(edit["itemId"])
        if item != edit["itemId"] or item in seen:
            raise ReplyError("Invalid or repeated item")
        seen.add(item)
        amount = edit["amountCents"]
        if amount is not None and (type(amount) is not int or not 0 <= amount <= _MAX_CENTS):
            raise ReplyError("Use nonnegative integer CAD cents or null")
        if "replyId" in edit:
            _opaque_id(edit["replyId"])
    return op


def save_estimates(db, thread_id, payload):
    """Patch reviewed lines only. replyId indicates acceptance of an exact proposal."""
    _opaque_id(thread_id)
    op = _validate_edits(payload)
    request = json.dumps([thread_id, payload], sort_keys=True)
    with _write(db):
        prior = db.execute("""
            SELECT request_json, result_json FROM estimate_operations WHERE operation_id = ?
        """, (op,)).fetchone()
        if prior:
            if prior[0] != request:
                raise ReplyError("Operation ID reused", 409)
            return json.loads(prior[1])
        thread = _order(db, thread_id)
        if not thread["editable"] or thread["revision"] != payload["revision"]:
            raise ReplyError("Work order changed or read only", 409)
        lines = {line["itemId"]: line for line in thread["lines"]}
        sources = {}
        for edit in payload["edits"]:
            item, cents = edit["itemId"], edit["amountCents"]
            if item not in lines:
                raise ReplyError("Unknown work order item")
            if "replyId" in edit:
                reply = edit["replyId"]
                if reply not in sources:
                    proposals = analyze_estimate(db, thread_id, reply)["suggestions"]
                    sources[reply] = {p["itemId"]: p["amountCents"] for p in proposals}
                if cents is None or sources[reply].get(item) != cents:
                    raise ReplyError("Accepted amount does not match source")
            lines[item]["estimateCents"] = cents
            db.execute("""
                UPDATE work_order_lines SET estimate_cents = ? WHERE work_order_id = ? AND item_id = ?
            """, (cents, thread["workOrderId"], item))
        return _commit_estimates(db, thread, op, request)


def _commit_estimates(db, thread, op, request):
    order, unit, now = thread["workOrderId"], thread["unitId"], _now()
    status = thread["status"]
    if status == "Awaiting estimate" and any(line["estimateCents"] is not None for line in thread["lines"]):
        status = "Estimate received"
        updated = db.execute("""
            UPDATE apartment_workflow_state SET stage = ?, updated_at = ?
            WHERE unit_id = ? AND open_work_order_id = ? AND stage = 'Awaiting estimate'
        """, (status, now, unit, order))
        if updated.rowcount:
            db.execute("""
                INSERT INTO order_changes (operation_id, entity_type, entity_id, unit_id, action, payload_json, created_at)
                VALUES (?, 'apartment_status', ?, ?, 'upsert', ?, ?)
            """, (op, unit, unit, json.dumps({"unitId": unit, "openWorkOrderId": order, "stage": status}), now))
    db.execute("""
        UPDATE work_orders SET status = ?, revision = revision + 1, updated_at = ? WHERE work_order_id = ?
    """, (status, now, order))
    result = {"threadId": thread["threadId"], "workOrderId": order, "unitId": unit,
              "revision": thread["revision"] + 1, "status": status, "lines": thread["lines"]}
    db.execute("""
        INSERT INTO order_changes (operation_id, entity_type, entity_id, unit_id, action, payload_json, created_at)
        VALUES (?, 'work_order', ?, ?, 'upsert', ?, ?)
    """, (op, order, unit, json.dumps(result), now))
    db.execute("INSERT INTO estimate_operations VALUES (?, ?, ?, ?)", (op, request, json.dumps(result), now))
    return result
