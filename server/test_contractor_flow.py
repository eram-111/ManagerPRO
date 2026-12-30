"""Cross-module regression tests with real SQLite tables and fictional mail."""
from datetime import datetime, timezone
import json
import sqlite3
import unittest

from server import contractors, mail, orders, replies
from server.test_orders import ready_checker, sample_draft


class ContractorFlow(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        for module in (orders, contractors, mail, replies):
            module.initialize(self.db)
        self.contact = contractors.create_contractor(self.db, {
            "operationId": "create", "name": "Example Repairs", "trade": "General",
            "email": "shop@demo.invalid",
        })
        self.transport = mail.FakeMailTransport()

    def finish(self, walk="walk", items=("item-1",), year=2026):
        return orders.finish_inspection(
            self.db, walk, {"operationId": "finish-" + walk[:60], "revision": 3, "selectedItemIds": list(items)},
            require_ready_fn=ready_checker({walk: sample_draft(walk)}),
            now_fn=lambda: datetime(year, 1, 1, tzinfo=timezone.utc),
        )

    def draft(self, walk="walk"):
        result = self.finish(walk)
        return mail.start_draft(self.db, {
            "operationId": "draft", "workOrderId": result["workOrderId"],
            "contractorId": self.contact["contractorId"], "attachmentMediaIds": [],
        })

    def send(self, draft, key, **fields):
        return mail.send_draft(self.db, draft["draftId"], {
            "sendRequestId": key, "revision": draft["revision"], "confirmed": True, **fields,
        }, transport=self.transport)

    def test_finish_retry_after_date_change(self):
        receipt = self.finish()
        self.assertEqual(self.finish(year=2027), receipt)
        self.assertEqual(len(orders.list_export_jobs(self.db)), 2)

    def test_later_zero_repair_inspection_does_not_hide_urgent_work(self):
        first = self.finish()
        self.assertIsNone(self.finish("next", ())["workOrderId"])
        state = orders.get_apartment_state(self.db, "unit-a")
        self.assertEqual(state["openWorkOrderId"], first["workOrderId"])
        self.assertEqual(state["stage"], "Pending contractor contact")
        self.assertEqual(state["lastCompletedInspectionId"], "next")

    def test_long_inspection_id_can_be_emailed(self):
        self.assertEqual(self.draft("x" * 128)["inspectionId"], "x" * 128)

    def test_delivery_replay_inbox_and_manual_correction(self):
        draft = self.draft()
        jobs = orders.list_export_jobs(self.db)
        self.transport = mail.FakeMailTransport(send_plan=["timeout_after_accept"])
        with self.assertRaises(mail.MailError):
            self.send(draft, "send")
        self.assertEqual(orders.get_work_order(self.db, draft["workOrderId"])["revision"], 1)
        receipt = self.send(draft, "send")
        self.assertEqual(self.send(draft, "send"), receipt)
        self.assertEqual(len(self.transport.send_calls), 1)
        contractors.delete_contractor(self.db, self.contact["contractorId"], {"operationId": "delete", "revision": 1})
        raw = json.dumps({
            "providerMessageId": "inbound", "providerThreadId": receipt["providerThreadId"],
            "recipientAddress": receipt["replyTo"], "senderAddress": self.contact["email"],
            "body": "Smoke alarm: CAD 90.25\nTotal: CAD 100",
        }).encode()
        alerts = []
        for _ in range(3):
            event = replies.receive_reply(self.db, raw, {}, verify=lambda data, _: json.loads(data))
            replies.notify_next(self.db, notify=alerts.append)
        self.assertEqual(len(alerts), 1)
        self.assertEqual(len(replies.list_inbox(self.db)), 1)
        thread = event["threadId"]
        mid = event["replyId"]
        quote = replies.analyze_estimate(self.db, thread, mid)
        self.assertEqual(quote["separate"][0]["amountCents"], 10000)
        self.assertEqual(quote["suggestions"][0]["amountCents"], 9025)
        for rev, edit in enumerate([{"amountCents": 9025, "replyId": mid}, {"amountCents": 0}], 2):
            payload = {"operationId": f"save-{rev}", "revision": rev, "edits": [dict(edit, itemId="item-1")]}
            saved = replies.save_estimates(self.db, thread, payload)
            self.assertEqual(replies.save_estimates(self.db, thread, payload), saved)
        replies.analyze_estimate(self.db, thread, mid)
        self.assertEqual(replies.get_thread(self.db, thread)["lines"][0]["estimateCents"], 0)
        self.assertEqual(orders.list_export_jobs(self.db), jobs)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        statuses = [json.loads(row[0])["status"] for row in self.db.execute(
            "SELECT payload_json FROM order_changes WHERE entity_type='work_order' ORDER BY cursor")]
        self.assertEqual(statuses, ["Pending contractor contact", "Awaiting estimate", "Estimate received", "Estimate received"])

    def test_failed_send_cannot_be_replayed_after_success(self):
        draft = self.draft()
        self.transport = mail.FakeMailTransport(send_plan=["reject", "deliver"])
        with self.assertRaises(mail.MailError):
            self.send(draft, "failed")
        self.send(draft, "winner")
        with self.assertRaises(mail.MailError):
            self.send(draft, "failed")
        self.assertEqual(len(self.transport.send_calls), 2)

    def test_preview_mismatch_blocks_send_until_edits_are_saved(self):
        draft = self.draft()
        preview = {key: draft[key] for key in (
            "workOrderId", "contractorId", "recipientEmail", "subject", "body", "attachmentMediaIds")}
        for changes in ({"body": "New quote request"}, {"recipientEmail": "elsewhere@demo.invalid"},
                        {"attachmentMediaIds": ["other"]}, {"contractorId": "different"}):
            with self.assertRaises(mail.MailError) as err:
                self.send(draft, "send", preview={**preview, **changes})
            self.assertEqual(err.exception.status, 409)
        self.assertEqual(self.transport.send_calls, [])
        preview["recipientEmail"] = "edited@demo.invalid"
        saved = mail.save_draft(self.db, draft["draftId"], {
            "operationId": "edit", "revision": 1, "recipientEmail": preview["recipientEmail"]})
        self.send(saved, "send", preview=preview)
        self.assertEqual(self.transport.send_calls[0]["to"], preview["recipientEmail"])

    def test_old_failure_cannot_supersede_an_uncertain_send(self):
        draft = self.draft()
        self.transport = mail.FakeMailTransport(send_plan=["reject", "timeout_after_accept"])
        for key in ("rejected", "uncertain", "rejected"):
            with self.assertRaises(mail.MailError):
                self.send(draft, key)
        self.assertEqual(len(self.transport.send_calls), 2)
        self.assertTrue(self.send(draft, "uncertain")["reconciled"])
        self.assertEqual(len(self.transport.delivered_envelopes), 1)

    def test_deleted_contact_blocks_new_send_but_not_reconciliation(self):
        draft = self.draft()
        self.transport = mail.FakeMailTransport(send_plan=["timeout_before_accept"])
        with self.assertRaises(mail.MailError):
            self.send(draft, "first")
        contractors.delete_contractor(self.db, self.contact["contractorId"], {"operationId": "remove", "revision": 1})
        for key in ("first", "new"):
            with self.assertRaises(mail.MailError) as err:
                self.send(draft, key)
            self.assertEqual(err.exception.status, 409)
        self.assertEqual(len(self.transport.reconcile_calls), 1)
        self.assertEqual(len(self.transport.send_calls), 1)
        self.assertEqual(len(self.transport.delivered_envelopes), 0)

    def test_client_snapshots_cannot_replace_missing_order_or_contact(self):
        finished = self.finish()
        for field, key in (("workOrderId", "order"), ("contractorId", "contractor")):
            data = {"operationId": "unknown", "workOrderId": finished["workOrderId"],
                    "contractorId": self.contact["contractorId"], field: "missing", key: {field: "missing"}}
            with self.assertRaises(mail.MailError) as err:
                mail.start_draft(self.db, data)
            self.assertEqual(err.exception.status, 404)
        self.assertEqual(self.db.execute("SELECT count(*) FROM mail_threads").fetchone()[0], 0)

    def test_lost_not_sent_acknowledgement_and_second_draft(self):
        first = self.draft()
        second = mail.start_draft(self.db, {
            "operationId": "other", "workOrderId": first["workOrderId"], "createNew": True,
            "contractorId": self.contact["contractorId"], "attachmentMediaIds": [],
        })
        self.transport = mail.FakeMailTransport(send_plan=["timeout_before_accept"])
        with self.assertRaises(mail.MailError):
            self.send(first, "original")
        with self.assertRaises(mail.MailError) as err:
            self.send(second, "new")
        self.assertEqual(err.exception.status, 409)
        for _ in range(2):
            result = mail.reconcile_send(self.db, first["draftId"], "original", transport=self.transport)
            self.assertEqual(result["deliveryState"], "not_sent")
            self.assertTrue(result["canRetrySend"])
        self.assertEqual(len(self.transport.reconcile_calls), 1)
        self.assertEqual(self.send(first, "original")["deliveryState"], "sent")
        self.assertEqual(len(self.transport.delivered_envelopes), 1)
