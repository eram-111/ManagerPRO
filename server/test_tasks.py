"""P7 tests against the P1 log and P4/P6 module boundaries."""
import json
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import Mock

from server import tasks


def task(tid="move", kind="Move-out", due="2027-01-01"):
    return {"kind": kind, "taskId": tid, "description": "Visit", "due": due,
            "itemId": None, "priority": "Normal", "status": "Open"}


class Tasks(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute("""CREATE TABLE order_changes(cursor INTEGER PRIMARY KEY, entity_type,
                         entity_id, unit_id, payload_json, created_at)""")
        self.units = [{"unitId": "east", "tasks": [task()]}, {"unitId": "west", "tasks": []}]
        tasks.initialize(self.db, self.units)
        self.sync = Mock()
        self.replies = Mock()
        self.replies.list_inbox.return_value = []

    def save(self, row, op="op", **extra):
        return tasks.save_task(self.db, row["taskId"], {"unitId": "east", "operationId": op,
                               "task": row, **extra}, sync=self.sync)

    def project(self):
        tasks.project_changes(self.db, sync=self.sync, replies=self.replies)

    def order(self, kind, tid, **data):
        self.db.execute("INSERT INTO order_changes VALUES(NULL, ?, ?, 'east', ?, ?)",
                        (kind, tid, json.dumps(data), "2026-12-30T12:00:00Z"))

    def days(self):
        return [r["day"] for r in tasks.reminder_days(self.db, {"east": "America/Toronto"})]

    def test_full_seed_and_reseed(self):
        units = json.loads((Path(__file__).parents[1] / "shared/portfolio.json").read_text())["units"]
        tasks.initialize(self.db, units)
        tasks.initialize(self.db, units)
        self.assertEqual(len(tasks.list_open(self.db)), 202)
        self.assertEqual(tasks.list_history(self.db), [])
        self.assertEqual(len(tasks.reminder_days(self.db, {u["unitId"]: "America/Vancouver"
                                                          for u in units + self.units})), 196)

    def test_reschedule_completion_and_stale_retry(self):
        self.assertEqual(self.days(), ["2026-12-31", "2027-01-01"])
        edit = task(due="2028-03-01")
        receipt = self.save(edit)
        self.assertEqual(self.days(), ["2028-02-29", "2028-03-01"])
        tasks.initialize(self.db, self.units)
        self.order("task_resolution", "move", inspectionId="walk")
        self.project()
        self.project()
        self.assertEqual(self.days(), [])
        self.assertEqual(self.save(edit), receipt)
        edit_change, date_change = self.sync.record_change.call_args_list
        self.assertEqual(edit_change.kwargs["entity_type"], "task")
        self.assertEqual(date_change.kwargs["payload"], {"moveOutDate": "2028-03-01"})
        with self.assertRaises(tasks.TaskError) as stale:
            self.save(task(), "late")
        self.assertEqual(stale.exception.status, 409)
        self.assertEqual([e["task"]["status"] for e in tasks.list_history(self.db)], ["Open", "Completed"])

    def test_todo_edit_complete_delete_and_history_pages(self):
        row = task("todo", "To-do", None)
        created = self.save(row)
        self.assertEqual(created["revision"], 1)
        self.assertEqual(self.save(row), created)
        self.save({**row, "description": "Keys"}, "edit", revision=1)
        self.save({**row, "status": "Completed"}, "finish")
        self.assertEqual(len(tasks.list_open(self.db)), 1)
        payload = {"operationId": "delete", "unitId": "east", "taskId": "todo", "reason": None}
        for _ in range(2):
            tasks.delete_task(self.db, "todo", payload, sync=self.sync)
        self.assertEqual(self.sync.record_change.call_count, 4)
        self.assertEqual(self.sync.record_change.call_args.kwargs["action"], "delete")
        page = tasks.list_history(self.db, limit=1)
        self.assertEqual(page, [created])
        rest = tasks.list_history(self.db, after_cursor=created["cursor"], unit_id="east")
        self.assertEqual([e["revision"] for e in rest], [2, 3, 4])
        self.assertEqual(tasks.list_history(self.db, unit_id="west"), [])
        with self.assertRaises(tasks.TaskError):
            self.save(row, "resurrect")

    def test_reject_identity_mismatch_bad_dates_and_finish_bypass(self):
        for row in (task(due="2026-02-29"), task(due="20261201"), task(due=None),
                    task("../x", "To-do"), task("unknown"), {**task(), "status": "Completed"},
                    task(kind="To-do"), {**task("t", "To-do"), "description": " "}):
            with self.subTest(row=row), self.assertRaises(tasks.TaskError):
                self.save(row)
        with self.assertRaises(tasks.TaskError):
            tasks.delete_task(self.db, "move", {"unitId": "east", "taskId": "move",
                              "operationId": "op"}, sync=self.sync)
        with self.assertRaises(tasks.TaskError):
            tasks.reminder_days(self.db, {"east": "Invalid/Zone"})
        self.assertEqual(tasks.list_history(self.db), [])
        self.save(task())
        for kwargs in ({"op": "other", "unitId": "west"}, {"op": "other", "revision": 1}, {}):
            with self.assertRaises(tasks.TaskError) as err:
                self.save(task(due="2027-02-01"), **kwargs)
            self.assertEqual(err.exception.status, 409)

    def test_transaction_and_sync_rollback(self):
        self.sync.record_change.side_effect = RuntimeError()
        with self.assertRaises(RuntimeError):
            self.save(task(due="2027-02-01"))
        self.assertEqual(self.days()[1], "2027-01-01")
        self.sync.record_change.side_effect = None
        self.db.execute("BEGIN")
        self.save(task(due="2027-03-01"))
        self.db.rollback()
        self.assertEqual(tasks.list_history(self.db), [])

    def test_partial_order_updates_preserve_unsafe_and_other_work(self):
        self.order("work_order", "order", status="Pending contractor contact", priority="Urgent",
                   dueDate="2027-01-01", lines=[{"name": "Rail"}])
        self.order("work_order", "order", status="Awaiting estimate")
        self.order("work_order", "order", status="Estimate received", lines=[{"estimateCents": 0}])
        self.project()
        self.project()
        self.assertEqual(len(tasks.list_history(self.db)), 3)
        latest = tasks.list_open(self.db)[-1]["task"]
        self.assertEqual((latest["priority"], latest["description"], latest["status"]),
                         ("Urgent", "Rail", "Estimate received"))
        self.order("work_order", "order", status="Completed")
        self.project()
        self.assertEqual([e["task"]["taskId"] for e in tasks.list_open(self.db)], ["move"])

    def test_remote_read_after_arrival_cursor(self):
        self.db.execute("CREATE TABLE reply_events(cursor INTEGER PRIMARY KEY, message_id, read_at)")
        self.db.execute("INSERT INTO reply_events VALUES(1, 'first', NULL), (2, 'second', NULL)")
        self.assertEqual(tasks.read_reply_ids(self.db), [])
        self.db.execute("UPDATE reply_events SET read_at='2027-01-01T00:00:00Z' WHERE cursor=1")
        self.assertEqual(tasks.read_reply_ids(self.db), ['first'])

    def test_reply_cursor_replay_and_retry(self):
        def page(db, after_cursor):
            if after_cursor == 2:
                return []
            return [{"cursor": after_cursor + 1, "replyId": f"reply-{after_cursor}",
                     "threadId": "thread", "unitId": "east", "unread": True,
                     "receivedAt": "2026-12-30T12:00:00Z"}]
        self.replies.list_inbox.side_effect = page
        self.sync.record_change.side_effect = RuntimeError()
        with self.assertRaises(RuntimeError):
            self.project()
        self.sync.record_change.side_effect = None
        self.sync.reset_mock()
        self.project()
        self.project()
        self.assertEqual([c.kwargs["entity_id"] for c in self.sync.record_change.call_args_list],
                         ["reply-0", "reply-1"])
        self.replies.notify_next.assert_not_called()
