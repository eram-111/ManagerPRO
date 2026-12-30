"""Unit and concurrency tests for server/orders.py (P1)."""

from datetime import datetime, timezone
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import threading
import unittest

from server.orders import (
    INITIAL_ORDER_STATUS,
    OrderError,
    finish_inspection,
    get_apartment_state,
    get_completion,
    get_work_order,
    initialize,
    list_export_jobs,
    list_order_changes,
    list_work_orders,
)


class FakeDraftError(ValueError):
    def __init__(self, message: str, status: int = 422, unresolved=()):
        super().__init__(message)
        self.status = status
        self.unresolved_item_ids = list(unresolved)


def sample_draft(
    inspection_id: str = "move_out:unit-a:2025-01-01:task-1",
    *,
    unit_id: str = "unit-a",
    tenancy_id: str = "stay-a",
    kind: str = "move_out",
    revision: int = 3,
    step: str = "repairs",
    observations=None,
    unresolved=None,
):
    checklist = [
        {"itemId": "item-1", "room": "Entry", "name": "Smoke alarm", "ageAtMoveIn": "2 years", "rating": 5, "note": "Working"},
        {"itemId": "item-2", "room": "Kitchen", "name": "Sink", "ageAtMoveIn": "6 years", "rating": 4, "note": "Clean"},
        {"itemId": "item-3", "room": "Kitchen", "name": "Dishwasher", "ageAtMoveIn": "8 years", "rating": 2, "note": "Noisy"},
        {"itemId": "item-4", "room": "Bedroom", "name": "Walls", "ageAtMoveIn": "Painted", "rating": None, "note": "Blocked"},
        {"itemId": "item-5", "room": "Patio", "name": "Railing", "ageAtMoveIn": "9 years", "rating": 4, "note": "Solid"},
    ]
    if observations is None:
        observations = [
            {"itemId": "item-1", "state": "rated", "rating": 1, "note": "Missing alarm", "mediaIds": ["img-1"], "finalLabel": "maintenance"},
            {"itemId": "item-2", "state": "rated", "rating": 4, "note": "New hairline chip", "mediaIds": ["img-2"], "finalLabel": None},
            {"itemId": "item-3", "state": "rated", "rating": 5, "note": "Replaced", "mediaIds": [], "finalLabel": None},
            {"itemId": "item-4", "state": "rated", "rating": 3, "note": "Small scuff", "mediaIds": [], "finalLabel": None},
            {"itemId": "item-5", "state": "rated", "rating": 2, "note": "Loose bracket", "mediaIds": ["img-5"], "finalLabel": "damage"},
        ]
    return {
        "inspectionId": inspection_id,
        "unitId": unit_id,
        "tenancyId": tenancy_id,
        "kind": kind,
        "baselineId": None if kind == "move_in" else "arrival-a",
        "revision": revision,
        "step": step,
        "checklist": checklist,
        "observations": observations,
        "unresolvedItemIds": list(unresolved or []),
    }


def ready_checker(draft_map):
    def _check(_db, inspection_id, revision):
        if inspection_id not in draft_map:
            raise FakeDraftError("Inspection revision not found", 404)
        draft = draft_map[inspection_id]
        if draft["revision"] != revision:
            raise FakeDraftError("Inspection revision conflict", 409)
        if draft["unresolvedItemIds"]:
            raise FakeDraftError("Rate every current item before advancing", 422, draft["unresolvedItemIds"])
        return draft
    return _check


class OrderTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        # Verify orders tables stay isolated from disposable demo snapshot.
        self.db.execute("CREATE TABLE demo (key TEXT PRIMARY KEY, body TEXT NOT NULL)")
        self.db.execute("INSERT INTO demo VALUES ('unit-a', '{\"unitId\":\"unit-a\"}')")
        self.db.commit()
        initialize(self.db)

    def test_zero_selected_items_finishes_cleanly_without_work_order(self):
        draft = sample_draft()
        fixed_now = lambda: datetime(2026, 12, 29, 18, 30, 0, tzinfo=timezone.utc)
        receipt = finish_inspection(
            self.db,
            draft["inspectionId"],
            {"operationId": "op-zero-1", "revision": 3, "selectedItemIds": []},
            task_id="task-moveout-1",
            completion_date="2026-12-29",
            require_ready_fn=ready_checker({draft["inspectionId"]: draft}),
            now_fn=fixed_now,
        )

        self.assertEqual(receipt["inspectionId"], draft["inspectionId"])
        self.assertIsNone(receipt["workOrderId"])
        self.assertIsNone(receipt["workOrder"])
        self.assertEqual(receipt["apartmentStage"], "Inspection complete")
        self.assertEqual(receipt["resolvedTaskId"], "task-moveout-1")
        self.assertEqual(receipt["reportingMonth"], "2026-12")
        self.assertEqual(list_work_orders(self.db), [])

        state = get_apartment_state(self.db, "unit-a")
        self.assertIsNotNone(state)
        self.assertEqual(state["stage"], "Inspection complete")
        self.assertIsNone(state["openWorkOrderId"])

        jobs = list_export_jobs(self.db, status="pending")
        self.assertEqual(len(jobs), 2)
        self.assertEqual({j["jobKind"] for j in jobs}, {"completion_workbook", "monthly_rollup"})

        # Demo table remains untouched.
        demo_row = self.db.execute("SELECT body FROM demo WHERE key = 'unit-a'").fetchone()
        self.assertEqual(demo_row[0], '{"unitId":"unit-a"}')

    def test_selected_items_create_single_pending_order_in_checklist_order_independent_of_labels(self):
        draft = sample_draft()
        # Pass selected items out of checklist order, including equal-score (#2),
        # improved (#3), missing-baseline (#4), and unsafe (#1) items.
        receipt = finish_inspection(
            self.db,
            draft["inspectionId"],
            {
                "operationId": "op-order-1",
                "revision": 3,
                "selectedItemIds": ["item-5", "item-2", "item-4", "item-1"],
                "itemActions": {"item-1": "replace", "item-5": "repair"},
                "suggestionItemIds": ["item-1", "item-5"],
                "dueDate": "2027-01-05",
            },
            completion_date="2026-12-29",
            require_ready_fn=ready_checker({draft["inspectionId"]: draft}),
        )

        self.assertEqual(receipt["workOrderId"], f"wo:{draft['inspectionId']}")
        order = get_work_order(self.db, receipt["workOrderId"])
        self.assertIsNotNone(order)
        self.assertEqual(order["status"], INITIAL_ORDER_STATUS)
        self.assertEqual(order["priority"], "Urgent")  # item-1 has rating 1 (Unsafe)
        self.assertEqual(order["dueDate"], "2027-01-05")
        self.assertIsNone(order["contractorId"])
        self.assertEqual([line["itemId"] for line in order["lines"]], ["item-1", "item-2", "item-4", "item-5"])
        self.assertEqual([line["action"] for line in order["lines"]], ["replace", "repair", "repair", "repair"])
        self.assertEqual([line["source"] for line in order["lines"]], ["suggestion", "manual", "manual", "suggestion"])
        self.assertTrue(all(line["estimateCents"] is None for line in order["lines"]))
        self.assertEqual(order["lines"][1]["note"], "New hairline chip")
        self.assertIsNone(order["lines"][2]["beforeRating"])
        self.assertEqual(order["lines"][2]["afterRating"], 3)

        # Apartment workflow reflects pending contractor contact.
        state = get_apartment_state(self.db, "unit-a")
        self.assertEqual(state["stage"], INITIAL_ORDER_STATUS)
        self.assertEqual(state["openWorkOrderId"], order["workOrderId"])
        self.assertEqual(len(list_work_orders(self.db, unit_id="unit-a", status=INITIAL_ORDER_STATUS)), 1)

    def test_normal_priority_when_no_selected_item_is_unsafe(self):
        draft = sample_draft()
        receipt = finish_inspection(
            self.db,
            draft["inspectionId"],
            {"operationId": "op-norm-1", "revision": 3, "selectedItemIds": ["item-5"]},
            completion_date="2026-12-29",
            require_ready_fn=ready_checker({draft["inspectionId"]: draft}),
        )
        self.assertEqual(receipt["workOrder"]["priority"], "Normal")

    def test_idempotent_replay_and_monthly_rollup_across_completions_and_months(self):
        d1 = sample_draft("walk-dec-1", unit_id="unit-1", tenancy_id="stay-1")
        d2 = sample_draft("walk-dec-2", unit_id="unit-2", tenancy_id="stay-2")
        d3 = sample_draft("walk-jan-1", unit_id="unit-3", tenancy_id="stay-3")
        checker = ready_checker({d1["inspectionId"]: d1, d2["inspectionId"]: d2, d3["inspectionId"]: d3})

        r1 = finish_inspection(
            self.db,
            "walk-dec-1",
            {"operationId": "op-dec-1", "revision": 3, "selectedItemIds": ["item-5", "item-2"]},
            completion_date="2026-12-20",
            require_ready_fn=checker,
        )
        self.assertEqual(r1["exportJobs"]["monthlySourceRevision"], 1)

        # Replay with reordered selectedItemIds under same operationId returns identical receipt.
        r1_replay = finish_inspection(
            self.db,
            "walk-dec-1",
            {"operationId": "op-dec-1", "revision": 3, "selectedItemIds": ["item-2", "item-5"]},
            completion_date="2026-12-20",
            require_ready_fn=checker,
        )
        self.assertEqual(r1_replay, r1)
        self.assertEqual(len(list_work_orders(self.db)), 1)
        self.assertEqual(len(list_export_jobs(self.db)), 2)

        # Simulate P8 completing the December monthly workbook before the second December inspection finishes.
        self.db.execute(
            "UPDATE export_jobs SET status = 'completed', attempts = 2, output_key = 'exports/2026-12.xlsx' "
            "WHERE job_key = 'monthly:2026-12'"
        )
        self.db.commit()

        # Second inspection in same month resets monthly:2026-12 back to pending with attempts=0 and rev=2.
        r2 = finish_inspection(
            self.db,
            "walk-dec-2",
            {"operationId": "op-dec-2", "revision": 3, "selectedItemIds": []},
            completion_date="2026-12-31",
            require_ready_fn=checker,
        )
        self.assertEqual(r2["exportJobs"]["monthlySourceRevision"], 2)
        dec_monthly = [j for j in list_export_jobs(self.db, reporting_month="2026-12") if j["jobKind"] == "monthly_rollup"][0]
        self.assertEqual(dec_monthly["status"], "pending")
        self.assertEqual(dec_monthly["attempts"], 0)
        self.assertIsNone(dec_monthly["outputKey"])
        self.assertEqual(dec_monthly["sourceRevision"], 2)

        # Replaying r1 AFTER r2 still returns r1's original receipt and does not bump monthly rev!
        r1_late_replay = finish_inspection(
            self.db,
            "walk-dec-1",
            {"operationId": "op-dec-1", "revision": 3, "selectedItemIds": ["item-5", "item-2"]},
            completion_date="2026-12-20",
            require_ready_fn=checker,
        )
        self.assertEqual(r1_late_replay["exportJobs"]["monthlySourceRevision"], 1)
        dec_monthly_after = [j for j in list_export_jobs(self.db, reporting_month="2026-12") if j["jobKind"] == "monthly_rollup"][0]
        self.assertEqual(dec_monthly_after["sourceRevision"], 2)

        # Completion across month boundary creates distinct monthly:2027-01 job.
        r3 = finish_inspection(
            self.db,
            "walk-jan-1",
            {"operationId": "op-jan-1", "revision": 3, "selectedItemIds": []},
            completion_date="2027-01-01",
            require_ready_fn=checker,
        )
        self.assertEqual(r3["exportJobs"]["monthlyJobKey"], "monthly:2027-01")
        self.assertEqual(len(list_export_jobs(self.db)), 5)  # 3 completion workbooks + 2 monthly roll-ups

    def test_conflicts_and_readiness_gates(self):
        d1 = sample_draft("walk-1", unit_id="unit-1", revision=3, step="repairs")
        d2 = sample_draft("walk-2", unit_id="unit-2", revision=3, step="review")
        d3 = sample_draft(
            "walk-3",
            unit_id="unit-3",
            revision=3,
            step="repairs",
            observations=[
                {"itemId": "item-1", "state": "rated", "rating": 3, "note": "", "mediaIds": [], "finalLabel": None},
                {"itemId": "item-2", "state": "not_inspected", "rating": None, "note": "Snow", "mediaIds": [], "finalLabel": None},
                {"itemId": "item-3", "state": "rated", "rating": 5, "note": "", "mediaIds": [], "finalLabel": None},
                {"itemId": "item-4", "state": "rated", "rating": 3, "note": "", "mediaIds": [], "finalLabel": None},
                {"itemId": "item-5", "state": "rated", "rating": 4, "note": "", "mediaIds": [], "finalLabel": None},
            ],
            unresolved=["item-2"],
        )
        d4 = sample_draft("walk-4", unit_id="unit-4", revision=3, step="repairs")
        checker = ready_checker({"walk-1": d1, "walk-2": d2, "walk-3": d3, "walk-4": d4})

        # Missing inspection -> 404.
        with self.assertRaises(OrderError) as ctx:
            finish_inspection(self.db, "walk-missing", {"operationId": "op-404", "revision": 1, "selectedItemIds": []}, require_ready_fn=checker)
        self.assertEqual(ctx.exception.status, 404)

        # Wrong step ('review') -> 409.
        with self.assertRaises(OrderError) as ctx:
            finish_inspection(self.db, "walk-2", {"operationId": "op-step", "revision": 3, "selectedItemIds": []}, require_ready_fn=checker)
        self.assertEqual(ctx.exception.status, 409)

        # Revision mismatch -> 409.
        with self.assertRaises(OrderError) as ctx:
            finish_inspection(self.db, "walk-1", {"operationId": "op-rev", "revision": 2, "selectedItemIds": []}, require_ready_fn=checker)
        self.assertEqual(ctx.exception.status, 409)

        # D2 unrated item -> 422 with unresolvedItemIds.
        with self.assertRaises(OrderError) as ctx:
            finish_inspection(self.db, "walk-3", {"operationId": "op-d2", "revision": 3, "selectedItemIds": []}, require_ready_fn=checker)
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(ctx.exception.unresolved_item_ids, ["item-2"])
        self.assertEqual(ctx.exception.to_dict()["unresolvedItemIds"], ["item-2"])

        # Finish walk-1 with task-77.
        finish_inspection(
            self.db, "walk-1",
            {"operationId": "op-ok", "revision": 3, "selectedItemIds": ["item-1"]},
            task_id="task-77", completion_date="2026-12-29", require_ready_fn=checker,
        )

        # Reused operationId with different payload -> 409.
        with self.assertRaises(OrderError) as ctx:
            finish_inspection(
                self.db, "walk-1",
                {"operationId": "op-ok", "revision": 3, "selectedItemIds": []},
                task_id="task-77", completion_date="2026-12-29", require_ready_fn=checker,
            )
        self.assertEqual(ctx.exception.status, 409)

        # Finishing walk-1 again with new operationId -> 409.
        with self.assertRaises(OrderError) as ctx:
            finish_inspection(
                self.db, "walk-1",
                {"operationId": "op-second", "revision": 3, "selectedItemIds": ["item-1"]},
                completion_date="2026-12-29", require_ready_fn=checker,
            )
        self.assertEqual(ctx.exception.status, 409)

        # Reusing already-resolved task_id on walk-4 -> 409.
        with self.assertRaises(OrderError) as ctx:
            finish_inspection(
                self.db, "walk-4",
                {"operationId": "op-task-dup", "revision": 3, "selectedItemIds": []},
                task_id="task-77", completion_date="2026-12-29", require_ready_fn=checker,
            )
        self.assertEqual(ctx.exception.status, 409)

    def test_validation_rejects_bad_ids_actions_dates_extra_fields_and_nonfinite(self):
        draft = sample_draft()
        checker = ready_checker({draft["inspectionId"]: draft})

        bad_cases = [
            ("../bad", {"operationId": "op-1", "revision": 3, "selectedItemIds": []}),
            (draft["inspectionId"], {"operationId": "file:///etc/passwd", "revision": 3, "selectedItemIds": []}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": True, "selectedItemIds": []}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 0, "selectedItemIds": []}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 3, "selectedItemIds": ["item-1", "item-1"]}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 3, "selectedItemIds": ["unknown-item"]}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 3, "selectedItemIds": ["item-1"], "itemActions": {"item-2": "repair"}}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 3, "selectedItemIds": ["item-1"], "itemActions": {"item-1": "demolish"}}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 3, "selectedItemIds": [], "suggestionItemIds": ["item-1"]}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 3, "selectedItemIds": [], "completionDate": "2026-02-30"}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 3, "selectedItemIds": [], "extraField": 1}),
            (draft["inspectionId"], {"operationId": "op-1", "revision": 3, "selectedItemIds": [], "dueDate": float("nan")}),
        ]
        for insp_id, payload in bad_cases:
            with self.assertRaises(OrderError, msg=f"Expected 422 for {insp_id} / {payload}") as ctx:
                finish_inspection(self.db, insp_id, payload, require_ready_fn=checker)
            self.assertEqual(ctx.exception.status, 422)

    def test_connection_modes_row_factory_foreign_keys_and_change_pagination(self):
        for isolation in ("", None):
            for use_row_factory in (False, True):
                for initial_fk in (0, 1):
                    conn = sqlite3.connect(":memory:", isolation_level=isolation)
                    try:
                        if use_row_factory:
                            conn.row_factory = sqlite3.Row
                        conn.execute(f"PRAGMA foreign_keys = {'ON' if initial_fk else 'OFF'}")
                        initialize(conn)
                        draft = sample_draft()
                        receipt = finish_inspection(
                            conn,
                            draft["inspectionId"],
                            {"operationId": "op-mode-1", "revision": 3, "selectedItemIds": ["item-1"]},
                            task_id="task-mode-1",
                            completion_date="2026-12-29",
                            require_ready_fn=ready_checker({draft["inspectionId"]: draft}),
                        )
                        after_fk = conn.execute("PRAGMA foreign_keys").fetchone()[0]
                        self.assertEqual(after_fk, initial_fk)
                        self.assertEqual(get_completion(conn, draft["inspectionId"]), receipt)

                        page1 = list_order_changes(conn, after_cursor=0, limit=3)
                        self.assertEqual(len(page1["changes"]), 3)
                        self.assertTrue(page1["hasMore"])
                        page2 = list_order_changes(conn, after_cursor=page1["nextCursor"], limit=10)
                        self.assertEqual(len(page2["changes"]), 3)
                        self.assertFalse(page2["hasMore"])
                    finally:
                        conn.close()

    def test_concurrent_retries_deduplicate_cleanly(self):
        with TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "concurrent.sqlite"
            init_conn = sqlite3.connect(db_path)
            initialize(init_conn)
            init_conn.close()

            draft = sample_draft("walk-conc")
            checker = ready_checker({"walk-conc": draft})
            results = []
            errors = []
            barrier = threading.Barrier(6)

            def worker():
                conn = sqlite3.connect(db_path, timeout=10.0)
                try:
                    barrier.wait()
                    res = finish_inspection(
                        conn,
                        "walk-conc",
                        {"operationId": "op-conc-1", "revision": 3, "selectedItemIds": ["item-1", "item-5"]},
                        completion_date="2026-12-29",
                        require_ready_fn=checker,
                    )
                    results.append(res)
                except BaseException as exc:
                    errors.append(exc)
                finally:
                    conn.close()

            threads = [threading.Thread(target=worker) for _ in range(6)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

            self.assertEqual(errors, [])
            self.assertEqual(len(results), 6)
            for res in results[1:]:
                self.assertEqual(res, results[0])

            check_conn = sqlite3.connect(db_path)
            try:
                self.assertEqual(len(list_work_orders(check_conn)), 1)
                self.assertEqual(len(list_export_jobs(check_conn)), 2)
            finally:
                check_conn.close()


if __name__ == "__main__":
    unittest.main()
