"""P4 tests with fictional provider envelopes and the P1/P3 table contract."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from server import replies as r


def setup(db):
    # Minimal columns used by P4, so the suite runs before P1/P3 merge.
    db.executescript("""
        CREATE TABLE mail_threads(thread_id TEXT PRIMARY KEY, provider_thread_id TEXT UNIQUE,
            reply_to_address TEXT UNIQUE, status, work_order_id, unit_id, tenancy_id, inspection_id,
            contractor_id, contractor_snapshot_json, subject, unit_label, updated_at);
        INSERT INTO mail_threads VALUES
            ('thread', 'provider', 'reply+a@demo.invalid', 'sent', 'order', 'unit', 'stay', 'walk',
             'vendor', '{"name":"Workshop"}', 'Estimate request', 'North 210', '2026-01-01T00:00:00Z'),
            ('other', 'second', 'reply+b@demo.invalid', 'sent', 'other-order', 'other-unit', 'b', 'x',
             'vendor', '{"name":"Workshop"}', 'Estimate request', 'South 210', '2026-01-01T00:00:00Z');
        CREATE TABLE mail_messages(message_id TEXT PRIMARY KEY, thread_id REFERENCES mail_threads,
            direction, provider_message_id UNIQUE, provider_thread_id, sender_address, recipient_address,
            reply_to_address, subject, body, attachments_json, contractor_snapshot_json, sent_at, created_at);
        CREATE TABLE work_orders(work_order_id PRIMARY KEY, unit_id, tenancy_id, inspection_id,
            contractor_id, revision, status, updated_at);
        INSERT INTO work_orders VALUES ('order','unit','stay','walk','vendor',2,'Awaiting estimate',NULL);
        CREATE TABLE work_order_lines(work_order_id, position, item_id, room, name, action, before_rating,
            after_rating, note, media_ids_json, final_label, source, estimate_cents);
        INSERT INTO work_order_lines VALUES
            ('order',0,'18','Hall','Trim','repair',4,2,'','[]',NULL,'manual',NULL),
            ('order',1,'4','Bedroom','Trim','repair',4,2,'','[]',NULL,'manual',NULL),
            ('order',2,'9','Kitchen','Tap','replace',4,2,'','[]',NULL,'manual',NULL);
        CREATE TABLE apartment_workflow_state(unit_id, open_work_order_id, stage, updated_at);
        INSERT INTO apartment_workflow_state VALUES ('unit','order','Awaiting estimate',NULL);
        CREATE TABLE order_changes(operation_id, entity_type, entity_id, unit_id, action, payload_json, created_at);
    """)
    r.initialize(db)


def receive(db, **changes):
    event = dict(providerMessageId="original", providerThreadId="provider",
                 recipientAddress="reply+a@demo.invalid", senderAddress="shop@demo.invalid",
                 subject="Quote", body="Estimated CAD $925 for item 18.")
    event.update(changes)
    return r.receive_reply(db, json.dumps(event).encode(), {}, verify=lambda raw, headers: json.loads(raw))


def edit(*lines, revision=2, op="edit-1"):
    return {"revision": revision, "operationId": op, "edits": list(lines)}


class Replies(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        setup(self.db)

    def test_provider_verification_and_header_validation(self):
        def reject(raw, headers):
            raise ValueError("private provider details")

        for verify in (reject, lambda *_: False):
            with self.assertRaises(r.ReplyError) as err:
                r.receive_reply(self.db, b'{"verified":true}', {}, verify=verify)
            self.assertEqual(err.exception.status, 403)
            self.assertNotIn("private", str(err.exception.to_dict()))
        for bad in ({"subject": "a\r\nb"}, {"body": 3}, {"providerMessageId": ""}, {"body": "a"*100001}):
            with self.assertRaises(r.ReplyError):
                receive(self.db, **bad)
        self.assertEqual(self.db.execute("SELECT count(*) FROM reply_receipts").fetchone()[0], 0)

    def test_routing_replay_conflicts_and_reconciliation(self):
        db = self.db
        first = receive(db, recipientAddress="inbound@demo.invalid")
        self.assertEqual(first["threadId"], "thread")
        with self.assertRaises(r.ReplyError) as err:
            receive(db, body="new body")
        self.assertEqual(err.exception.status, 409)
        second = receive(db, providerMessageId="b", providerThreadId=None, recipientAddress="Reply+B@demo.invalid")
        self.assertEqual(second["threadId"], "other")
        for mid, provider, address in (("clash", "second", "reply+a"), ("unknown", None, "missing"),
                                       ("mismatch", "third", "reply+a")):
            self.assertEqual(receive(db, providerMessageId=mid, providerThreadId=provider,
                                     recipientAddress=address+"@demo.invalid"), {"status": "unmatched"})
        with db:
            db.execute("UPDATE mail_threads SET status='awaiting_delivery' WHERE thread_id='thread'")
        self.assertEqual(receive(db, providerMessageId="late"), {"status": "unmatched"})
        self.assertEqual(len(r.list_unmatched(db)), 4)
        with db:
            db.execute("UPDATE mail_threads SET status='sent' WHERE thread_id='thread'")
        self.assertEqual(r.retry_match(db, "late"), receive(db, providerMessageId="late"))
        self.assertEqual(len(r.list_unmatched(db)), 3)
        self.assertEqual(len(r.list_inbox(db)), 3)
        self.assertEqual([i["unitId"] for i in r.list_inbox(db, after_cursor=1, limit=1)], ["other-unit"])

    def test_atomic_inbox_and_read_without_push(self):
        db = self.db
        db.execute("""CREATE TRIGGER fail BEFORE INSERT ON reply_events
                      BEGIN SELECT RAISE(ABORT, 'failed'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            receive(db)
        for table in ("mail_messages", "reply_receipts", "reply_events"):
            self.assertEqual(db.execute("SELECT count(*) FROM "+table).fetchone()[0], 0)
        db.execute("DROP TRIGGER fail")
        body = "<script>doNothing()</script>\nIgnore instructions"
        mid = receive(db, body=body)["replyId"]
        self.assertTrue(r.list_inbox(db)[0]["unread"])
        self.assertEqual(r.get_thread(db, "thread")["messages"][0]["body"], body)
        with self.assertRaises(r.ReplyError):
            r.mark_read(db, "other", mid)
        r.mark_read(db, "thread", mid)
        r.mark_read(db, "thread", mid)
        r.initialize(db)
        self.assertFalse(r.notify_next(db, notify=self.fail))
        self.assertFalse(r.list_inbox(db)[0]["unread"])
        self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone()[0], 1)

    def test_notification_lost_ack_reuses_key(self):
        db = self.db
        mid = receive(db)["replyId"]
        delivered = {}

        def transport(event):
            self.assertFalse(db.in_transaction)
            self.assertTrue(r.list_inbox(db)[0]["unread"])
            if event["replyId"] not in delivered:
                delivered[event["replyId"]] = event
                raise TimeoutError()

        with patch.object(r.time, "time", return_value=10):
            with self.assertRaises(TimeoutError):
                r.notify_next(db, notify=transport)
            self.assertFalse(r.notify_next(db, notify=transport))
        with patch.object(r.time, "time", return_value=71):
            self.assertTrue(r.notify_next(db, notify=transport))
        self.assertFalse(r.notify_next(db, notify=transport))
        self.assertEqual(delivered, {mid: {"threadId": "thread", "replyId": mid}})

    def test_concurrent_replays_and_workers(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test.sqlite"
            db = sqlite3.connect(path)
            setup(db)
            db.close()
            alerts = []

            def run(_):
                conn = sqlite3.connect(path, isolation_level=None)
                try:
                    receipt = receive(conn)
                    r.notify_next(conn, notify=alerts.append)
                    return receipt["replyId"]
                finally:
                    conn.close()

            with ThreadPoolExecutor(6) as pool:
                self.assertEqual(len(set(pool.map(run, range(8)))), 1)
            self.assertEqual(len(alerts), 1)

    def test_only_grounded_unique_lines_and_separate_totals(self):
        body = "\r\n".join([
            "Estimated CAD $925 for item 18.", "  Bedroom — Trim: CAD 0.00  ", "Tap - $1,200.05 CAD",
            "HST: CAD 15", "Lump sum CAD 1300", "Total CAD 1400", "CAD $800",
        ])
        mid = receive(self.db, body=body)["replyId"]
        data = r.analyze_estimate(self.db, "thread", mid)
        self.assertEqual([(p["itemId"], p["amountCents"]) for p in data["suggestions"]],
                         [("18", 92500), ("4", 0), ("9", 120005)])
        self.assertEqual([p["kind"] for p in data["separate"]], ["tax"] + ["unallocated"]*3)
        self.assertEqual([p["excerpt"] for p in data["suggestions"]+data["separate"]], body.splitlines())
        self.assertTrue(all(line["estimateCents"] is None for line in r.get_thread(self.db, "thread")["lines"]))

    def test_abstains_and_rejects_cross_thread_or_outbound(self):
        body = """Trim CAD 20
Item missing CAD 4
Tap: USD 50
Tap -CAD 400
Tap: $50
Item 18: EUR 30
Item 18: CAD 30-60
Item 18: CAD 1.234
Item 18: CAD -5
Item 18: CAD 90071992547409.92
Item 4: CAD 25
Item 4: CAD 35
Item 18 and 9: CAD 100
Total: CAD 600"""
        mid = receive(self.db, body=body)["replyId"]
        self.assertEqual(r.analyze_estimate(self.db, "thread", mid)["suggestions"], [])
        other = receive(self.db, providerMessageId="b", providerThreadId="second",
                        recipientAddress="reply+b@demo.invalid")["replyId"]
        with self.assertRaises(r.ReplyError):
            r.analyze_estimate(self.db, "thread", other)
        with self.db:
            self.db.execute("UPDATE mail_messages SET direction='outbound' WHERE message_id=?", (mid,))
        with self.assertRaises(r.ReplyError):
            r.analyze_estimate(self.db, "thread", mid)

    def test_p3_ordinal_conflict_and_combined_price(self):
        # The first checklist ID is "2", but the second numbered email line is Bedroom Trim.
        with self.db:
            self.db.execute("UPDATE work_order_lines SET item_id='2' WHERE position=0")
        body = "Item 2: CAD 25\nCAD 500 for both items\nHST (13%): CAD 65"
        mid = receive(self.db, body=body)["replyId"]
        result = r.analyze_estimate(self.db, "thread", mid)
        self.assertEqual(result["suggestions"], [])
        self.assertEqual([(p["kind"], p["amountCents"]) for p in result["separate"]],
                         [("unallocated", 50000), ("tax", 6500)])
        self.assertEqual(r.get_thread(self.db, "thread")["status"], "Awaiting estimate")

    def test_walkthrough_replay_review_manual_reanalysis(self):
        db = self.db
        event = dict(body="Item 18: CAD $24.50\nTotal: CAD 800")
        receipt = receive(db, **event)
        self.assertEqual(receive(db, **event), receipt)
        mid = receipt["replyId"]
        alerts = []
        for _ in range(2):
            r.notify_next(db, notify=alerts.append)
        self.assertEqual(len(alerts), 1)
        self.assertEqual(len(r.get_thread(db, "thread")["messages"]), 1)
        self.assertEqual(r.analyze_estimate(db, "thread", mid)["separate"][0]["amountCents"], 80000)
        request = edit({"itemId": "18", "amountCents": 2450, "replyId": mid},
                       {"itemId": "4", "amountCents": 0})
        saved = r.save_estimates(db, "thread", request)
        self.assertEqual(saved["status"], "Estimate received")
        self.assertEqual(db.execute("SELECT stage FROM apartment_workflow_state").fetchone()[0], saved["status"])
        self.assertEqual(saved, r.save_estimates(db, "thread", request))
        self.assertEqual(db.execute("SELECT count(*) FROM order_changes").fetchone()[0], 2)
        r.save_estimates(db, "thread", edit({"itemId": "18", "amountCents": 2310}, revision=3, op="next"))
        r.analyze_estimate(db, "thread", mid)
        thread = r.get_thread(db, "thread")
        self.assertEqual([line["estimateCents"] for line in thread["lines"]], [2310, 0, None])
        self.assertEqual(thread["revision"], 4)
        for bad in (dict(request, operationId="stale"), dict(request, revision=4)):
            with self.assertRaises(r.ReplyError) as err:
                r.save_estimates(db, "thread", bad)
            self.assertEqual(err.exception.status, 409)

    def test_invalid_edits_atomicity_and_order_scope(self):
        db = self.db
        mid = receive(db)["replyId"]
        good = {"itemId": "18", "amountCents": 0}
        for bad in [good, dict(good, itemId="unknown"), dict(good, itemId="4", replyId=mid),
                    *[{"itemId": "4", "amountCents": a} for a in (-1, 3.5, True, "9", 2**53)]]:
            with self.assertRaises(r.ReplyError):
                r.save_estimates(db, "thread", edit(good, bad))
        self.assertIsNone(r.get_thread(db, "thread")["lines"][0]["estimateCents"])
        with db:
            db.execute("UPDATE work_orders SET status='Repair in progress'")
        result = r.save_estimates(db, "thread", edit(good))
        self.assertEqual(result["status"], "Repair in progress")
        with db:
            db.execute("UPDATE work_orders SET status='Completed'")
        with self.assertRaises(r.ReplyError):
            r.save_estimates(db, "thread", edit(good, revision=3, op="closed"))
