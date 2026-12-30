"""Tests for D6 export job queue aligned with origin/work/P1 schema."""

from datetime import datetime, timedelta, timezone
import io
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest

from openpyxl import load_workbook

from server import jobs
from server.jobs import ExportJobError


def _make_b1_tables(db: sqlite3.Connection) -> None:
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS inspections (
            inspection_id TEXT PRIMARY KEY NOT NULL,
            unit_id TEXT NOT NULL,
            tenancy_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('move_in', 'move_out')),
            baseline_id TEXT,
            checklist_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inspection_revisions (
            inspection_id TEXT NOT NULL REFERENCES inspections(inspection_id),
            revision INTEGER NOT NULL CHECK (revision > 0),
            operation_id TEXT NOT NULL UNIQUE,
            request_hash BLOB NOT NULL,
            step TEXT NOT NULL CHECK (step IN ('capture', 'review', 'repairs')),
            saved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            PRIMARY KEY (inspection_id, revision)
        );
        CREATE TABLE IF NOT EXISTS inspection_observations (
            inspection_id TEXT NOT NULL,
            item_id TEXT NOT NULL,
            revision INTEGER NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('pending', 'rated', 'not_inspected')),
            rating INTEGER,
            note TEXT NOT NULL,
            media_ids_json TEXT NOT NULL,
            final_label TEXT,
            observation_date TEXT,
            PRIMARY KEY (inspection_id, item_id, revision)
        );
        """
    )


def _make_p1_tables(db: sqlite3.Connection) -> None:
    """Exact schema from origin/work/P1 (server/orders.py)."""
    db.executescript(
        """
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
        """
    )


def _seed_completed_pair(
    db: sqlite3.Connection,
    *,
    inspection_id: str,
    event_id: str,
    unit_id: str,
    tenancy_id: str,
    completion_date: str,
    op_suffix: str,
    work_order_id: str | None = None,
    estimate_cents: int | None = None,
    priority: str = "Normal",
    include_draft_after_completion: bool = False,
) -> None:
    baseline_id = f"base:{inspection_id}"
    checklist = [
        {"itemId": "1", "room": "Entrance", "name": "Door", "ageAtMoveIn": "2 years"},
        {"itemId": "2", "room": "Kitchen", "name": "Sink", "ageAtMoveIn": "5 years"},
    ]
    db.execute(
        "INSERT INTO inspections VALUES (?, ?, ?, 'move_in', NULL, ?)",
        (baseline_id, unit_id, tenancy_id, json.dumps(checklist)),
    )
    db.execute(
        "INSERT INTO inspection_revisions VALUES (?, 1, ?, X'01', 'review', '2024-09-01T10:00:00Z')",
        (baseline_id, f"op-base-{op_suffix}"),
    )
    db.execute(
        "INSERT INTO inspection_observations VALUES (?, '1', 1, 'rated', 5, 'New', '[]', NULL, '2024-09-01')",
        (baseline_id,),
    )
    db.execute(
        "INSERT INTO inspection_observations VALUES (?, '2', 1, 'rated', 4, 'Good', '[]', NULL, '2024-09-01')",
        (baseline_id,),
    )
    db.execute(
        "INSERT INTO inspections VALUES (?, ?, ?, 'move_out', ?, ?)",
        (inspection_id, unit_id, tenancy_id, baseline_id, json.dumps(checklist)),
    )
    db.execute(
        "INSERT INTO inspection_revisions VALUES (?, 1, ?, X'02', 'repairs', ?)",
        (inspection_id, f"op-cur-{op_suffix}", f"{completion_date}T12:00:00Z"),
    )
    db.execute(
        "INSERT INTO inspection_observations VALUES (?, '1', 1, 'rated', 3, 'Scuffed', '[\"m1\"]', 'normal_wear', ?)",
        (inspection_id, completion_date),
    )
    db.execute(
        "INSERT INTO inspection_observations VALUES (?, '2', 1, 'rated', 4, 'Fine', '[]', NULL, ?)",
        (inspection_id, completion_date),
    )
    if include_draft_after_completion:
        db.execute(
            "INSERT INTO inspection_revisions VALUES (?, 2, ?, X'03', 'repairs', ?)",
            (inspection_id, f"op-later-{op_suffix}", f"{completion_date}T18:00:00Z"),
        )
        db.execute(
            "INSERT INTO inspection_observations VALUES (?, '1', 2, 'rated', 2, 'LATER EDIT', '[]', 'damage', ?)",
            (inspection_id, completion_date),
        )
    now_iso = f"{completion_date}T12:05:00Z"
    receipt = {
        "inspectionId": inspection_id,
        "unitId": unit_id,
        "tenancyId": tenancy_id,
        "revision": 1,
        "completionEventId": event_id,
        "completionDate": completion_date,
        "reportingMonth": completion_date[:7],
        "completedAt": now_iso,
        "workOrderId": work_order_id,
    }
    db.execute(
        """
        INSERT INTO inspection_completions (
            completion_event_id, inspection_id, operation_id, request_hash,
            unit_id, tenancy_id, kind, confirmed_revision, completion_date,
            reporting_month, resolved_task_id, work_order_id, selected_count,
            completed_at, receipt_json
        ) VALUES (?, ?, ?, X'04', ?, ?, 'move_out', 1, ?, ?, NULL, ?, ?, ?, ?)
        """,
        (
            event_id,
            inspection_id,
            f"op-fin-{op_suffix}",
            unit_id,
            tenancy_id,
            completion_date,
            completion_date[:7],
            work_order_id,
            1 if work_order_id else 0,
            now_iso,
            json.dumps(receipt),
        ),
    )
    if work_order_id:
        db.execute(
            """
            INSERT INTO work_orders VALUES (
                ?, ?, ?, ?, ?, 'Pending contractor contact', ?, NULL, NULL, NULL, 1, ?, ?
            )
            """,
            (work_order_id, inspection_id, event_id, unit_id, tenancy_id, priority, now_iso, now_iso),
        )
        db.execute(
            """
            INSERT INTO work_order_lines VALUES (
                ?, 0, '1', 'Entrance', 'Door', 'repair',
                5, 3, 'Scuffed', '[\"m1\"]', 'normal_wear', 'manual', ?
            )
            """,
            (work_order_id, estimate_cents),
        )
    db.commit()


def _sheet_rows(xlsx_bytes: bytes, sheet_name: str) -> list[tuple[object, ...]]:
    wb = load_workbook(io.BytesIO(xlsx_bytes), read_only=True, data_only=False)
    try:
        return list(wb[sheet_name].iter_rows(values_only=True))
    finally:
        wb.close()


class ExportJobsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.storage = Path(self.tmp.name) / "exports"
        self.db = sqlite3.connect(Path(self.tmp.name) / "test.sqlite")
        self.db.row_factory = sqlite3.Row
        _make_b1_tables(self.db)
        _make_p1_tables(self.db)
        jobs.initialize(self.db)

    def tearDown(self):
        self.db.close()

    def test_draft_save_cannot_trigger_d6_export(self):
        checklist = [{"itemId": "1", "room": "Hall", "name": "Door"}]
        self.db.execute(
            "INSERT INTO inspections VALUES ('draft-1', 'u-1', 't-1', 'move_in', NULL, ?)",
            (json.dumps(checklist),),
        )
        self.db.execute(
            "INSERT INTO inspection_revisions VALUES ('draft-1', 1, 'op-d1', X'01', 'capture', '2026-12-20T09:00:00Z')"
        )
        self.db.execute(
            "INSERT INTO inspection_observations VALUES ('draft-1', '1', 1, 'not_inspected', NULL, 'Blocked', '[]', NULL, '2026-12-20')"
        )
        self.db.commit()
        with self.assertRaises(ExportJobError) as ctx:
            jobs.enqueue_completion_exports(
                self.db,
                inspection_id="draft-1",
                completion_event_id="evt-draft",
                completion_date="2026-12-20",
            )
        self.assertIn(ctx.exception.status, (404, 422))
        self.assertEqual(jobs.list_jobs(self.db), [])
        self.assertFalse(self.storage.exists())

    def test_no_jobs_without_completion_ledger_even_when_draft_is_fully_rated(self):
        with sqlite3.connect(":memory:") as db:
            self.addCleanup(db.close)
            _make_b1_tables(db)
            jobs.initialize(db)
            db.execute("INSERT INTO inspections VALUES ('draft','u','t','move_in',NULL,?)",
                       (json.dumps([{"itemId": "1", "room": "Hall", "name": "Door"}]),))
            db.execute("INSERT INTO inspection_revisions VALUES ('draft',1,'save',X'01','review','2026-12-20T09:00:00Z')")
            db.execute("INSERT INTO inspection_observations VALUES ('draft','1',1,'rated',4,'','[]',NULL,NULL)")
            db.commit()
            with self.assertRaises(ExportJobError):
                jobs.enqueue_completion_exports(db, inspection_id="draft", completion_event_id="made-up",
                                                completion_date="2026-12-20")
            self.assertEqual(jobs.list_jobs(db), [])

    def test_frozen_b1_baseline_and_exact_completion_date(self):
        _seed_completed_pair(self.db, inspection_id="out", event_id="event", unit_id="unit",
                             tenancy_id="stay", completion_date="2026-12-31", op_suffix="frozen")
        checklist = [
            {"itemId": "1", "room": "Entrance", "name": "Door", "rating": 4, "note": "Frozen"},
            {"itemId": "2", "room": "Kitchen", "name": "Sink", "rating": None, "note": "Blocked"},
        ]
        self.db.execute("UPDATE inspections SET checklist_json=? WHERE inspection_id='out'", (json.dumps(checklist),))
        self.db.commit()
        rows = jobs.load_completion_snapshot(self.db, "out")["items"]
        self.assertEqual([(r["beforeRating"], r["beforeNote"]) for r in rows], [(4, "Frozen"), (None, "Blocked")])
        with self.assertRaises(ExportJobError) as caught:
            jobs.enqueue_completion_exports(self.db, inspection_id="out", completion_event_id="event",
                                            completion_date="2026-12-01")
        self.assertEqual(caught.exception.status, 409)

    def test_completion_and_monthly_idempotency_and_immutable_snapshot_revision(self):
        _seed_completed_pair(
            self.db,
            inspection_id="insp-dec-1",
            event_id="evt-dec-1",
            unit_id="b1-101",
            tenancy_id="stay-1",
            completion_date="2026-12-31",
            op_suffix="1",
            work_order_id="wo-1",
            estimate_cents=12500,
            priority="Urgent",
            include_draft_after_completion=True,
        )
        queued = jobs.enqueue_completion_exports(
            self.db,
            inspection_id="insp-dec-1",
            completion_event_id="evt-dec-1",
            completion_date="2026-12-31",
        )
        self.assertFalse(queued["reused"])
        self.assertEqual(queued["completionJob"]["jobKey"], "completion:evt-dec-1")
        self.assertEqual(queued["monthlyJob"]["jobKey"], "monthly:2026-12")
        self.assertIsNone(queued["monthlyJob"]["inspectionId"])

        queued_again = jobs.enqueue_completion_exports(
            self.db,
            inspection_id="insp-dec-1",
            completion_event_id="evt-dec-1",
            completion_date="2026-12-31",
        )
        self.assertTrue(queued_again["reused"])
        self.assertEqual(queued_again["monthlyJob"]["sourceRevision"], 1)

        batch = jobs.process_pending_jobs(self.db, self.storage)
        self.assertEqual(batch["errors"], [])
        self.assertEqual(len(batch["processed"]), 2)
        xlsx_files = sorted(p.name for p in self.storage.glob("*.xlsx"))
        self.assertEqual(len(xlsx_files), 2)

        comp_key = queued["completionJob"]["jobKey"]
        first_out = jobs.get_job(self.db, comp_key)["outputKey"]
        meta, comp_bytes = jobs.read_artifact_bytes(self.db, first_out, self.storage)
        self.assertEqual(meta["contentType"], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        summary = dict(_sheet_rows(comp_bytes, "Summary")[1:])
        self.assertEqual(summary["Work Order Priority"], "Urgent")
        item_rows = _sheet_rows(comp_bytes, "Items")[1:]
        self.assertEqual(item_rows[0][6], 3)
        self.assertEqual(item_rows[0][7], "Scuffed")
        self.assertEqual(item_rows[0][9], "Normal wear")
        repairs = _sheet_rows(comp_bytes, "Repairs")[1:]
        self.assertEqual(repairs[0][0], "wo-1:0")

        retry = jobs.process_job(self.db, comp_key, self.storage)
        self.assertTrue(retry["reused"])
        self.assertEqual(retry["artifact"]["outputKey"], first_out)
        self.assertEqual(sorted(p.name for p in self.storage.glob("*.xlsx")), xlsx_files)

    def test_month_boundary_and_same_month_rollup_supersedes_cleanly(self):
        _seed_completed_pair(
            self.db,
            inspection_id="insp-dec-31",
            event_id="evt-dec-31",
            unit_id="b1-101",
            tenancy_id="stay-d1",
            completion_date="2026-12-31",
            op_suffix="d1",
            work_order_id="wo-d1",
            estimate_cents=25000,
        )
        jobs.enqueue_completion_exports(
            self.db,
            inspection_id="insp-dec-31",
            completion_event_id="evt-dec-31",
            completion_date="2026-12-31",
        )
        jobs.process_pending_jobs(self.db, self.storage)

        _seed_completed_pair(
            self.db,
            inspection_id="insp-dec-15",
            event_id="evt-dec-15",
            unit_id="b1-102",
            tenancy_id="stay-d2",
            completion_date="2026-12-15",
            op_suffix="d2",
            work_order_id=None,
        )
        jobs.enqueue_completion_exports(
            self.db,
            inspection_id="insp-dec-15",
            completion_event_id="evt-dec-15",
            completion_date="2026-12-15",
        )
        _seed_completed_pair(
            self.db,
            inspection_id="insp-jan-01",
            event_id="evt-jan-01",
            unit_id="b1-103",
            tenancy_id="stay-j1",
            completion_date="2027-01-01",
            op_suffix="j1",
            work_order_id="wo-j1",
            estimate_cents=0,
        )
        jobs.enqueue_completion_exports(
            self.db,
            inspection_id="insp-jan-01",
            completion_event_id="evt-jan-01",
            completion_date="2027-01-01",
        )
        batch = jobs.process_pending_jobs(self.db, self.storage)
        self.assertEqual(batch["errors"], [])

        files = sorted(p.name for p in self.storage.glob("*.xlsx"))
        self.assertEqual(len(files), 5)
        self.assertEqual(sum(1 for f in files if f.startswith("monthly-2026-12")), 1)
        self.assertEqual(sum(1 for f in files if f.startswith("monthly-2027-01")), 1)
        self.assertEqual(len(jobs.list_artifacts(self.db)), 5)

        dec_job = jobs.list_jobs(self.db, reporting_month="2026-12", job_kind="monthly_rollup")[0]
        self.assertEqual(dec_job["sourceRevision"], 2)
        _, dec_bytes = jobs.read_artifact_bytes(self.db, dec_job["outputKey"], self.storage)
        dec_insp = _sheet_rows(dec_bytes, "Inspections")[1:]
        self.assertEqual([r[1] for r in dec_insp], ["insp-dec-15", "insp-dec-31"])

        jan_job = jobs.list_jobs(self.db, reporting_month="2027-01", job_kind="monthly_rollup")[0]
        self.assertEqual(jan_job["sourceRevision"], 1)
        _, jan_bytes = jobs.read_artifact_bytes(self.db, jan_job["outputKey"], self.storage)
        jan_summary = dict(_sheet_rows(jan_bytes, "Monthly Summary")[1:])
        self.assertEqual(jan_summary["Completed Inspections"], 1)
        self.assertEqual(jan_summary["Total Priced Estimates (CAD cents)"], 0)

    def test_failure_retry_stale_revision_and_reclaim_fencing_token(self):
        _seed_completed_pair(
            self.db,
            inspection_id="insp-1",
            event_id="evt-1",
            unit_id="u-1",
            tenancy_id="t-1",
            completion_date="2026-12-10",
            op_suffix="f1",
        )
        queued = jobs.enqueue_completion_exports(
            self.db,
            inspection_id="insp-1",
            completion_event_id="evt-1",
            completion_date="2026-12-10",
        )
        comp_key = queued["completionJob"]["jobKey"]
        month_key = queued["monthlyJob"]["jobKey"]

        def boom(_db, _iid):
            raise RuntimeError("transient read error")

        with self.assertRaises(RuntimeError):
            jobs.process_job(self.db, comp_key, self.storage, snapshot_loader=boom)
        failed = jobs.get_job(self.db, comp_key)
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["attempts"], 1)

        skip = jobs.process_job(self.db, comp_key, self.storage)
        self.assertIsNone(skip["artifact"])
        self.assertEqual(skip["job"]["status"], "failed")

        jobs.retry_failed_job(self.db, comp_key)
        recovered = jobs.process_job(self.db, comp_key, self.storage)
        self.assertEqual(recovered["job"]["status"], "completed")
        self.assertEqual(recovered["job"]["attempts"], 2)

        # Simulate stalled running job reclaimed while worker A is mid-build (fencing token check).
        def fencing_month_loader(conn, month):
            snaps = jobs.load_month_snapshots(conn, month)
            future = datetime.now(timezone.utc) + timedelta(minutes=10)
            reclaimed = jobs.reclaim_stale_running_jobs(conn, older_than_seconds=300, now=future)
            self.assertEqual([j["jobKey"] for j in reclaimed], [month_key])
            # Worker B claims and completes attempt 2 before Worker A finishes!
            b_res = jobs.process_job(conn, month_key, self.storage)
            self.assertFalse(b_res["stale"])
            self.assertEqual(b_res["job"]["attempts"], 2)
            # Different bytes even when both workers run in the same clock second.
            snaps[0]["building"] = "Obsolete snapshot from worker A"
            return snaps

        worker_a = jobs.process_job(
            self.db, month_key, self.storage, month_loader=fencing_month_loader
        )
        self.assertTrue(worker_a["stale"])
        self.assertEqual(worker_a["job"]["status"], "completed")
        self.assertEqual(worker_a["job"]["attempts"], 2)
        # Worker A must NOT have deleted Worker B's committed monthly-2026-12-r1.xlsx!
        out_key = worker_a["job"]["outputKey"]
        self.assertTrue((self.storage / out_key).is_file())
        _, ok_bytes = jobs.read_artifact_bytes(self.db, out_key, self.storage)
        self.assertEqual(len(_sheet_rows(ok_bytes, "Inspections")), 2)

        # Also test revision bump mid-build.
        _seed_completed_pair(
            self.db,
            inspection_id="insp-2",
            event_id="evt-2",
            unit_id="u-2",
            tenancy_id="t-2",
            completion_date="2026-12-12",
            op_suffix="f2",
        )
        self.db.execute(
            "UPDATE export_jobs SET source_revision = 2, status = 'pending', attempts = 0, output_key = NULL WHERE job_key = ?",
            (month_key,),
        )
        self.db.commit()

        def bumping_month_loader(conn, month):
            snaps = jobs.load_month_snapshots(conn, month)
            conn.execute(
                "UPDATE export_jobs SET source_revision = 3, status = 'pending', attempts = 0, output_key = NULL WHERE job_key = ?",
                (month_key,),
            )
            conn.commit()
            return snaps

        stale_res = jobs.process_job(
            self.db, month_key, self.storage, month_loader=bumping_month_loader
        )
        self.assertTrue(stale_res["stale"])
        self.assertEqual(stale_res["job"]["status"], "pending")
        self.assertEqual(stale_res["job"]["sourceRevision"], 3)
        self.assertFalse((self.storage / "monthly-2026-12-r2.xlsx").exists())

        fresh = jobs.process_job(self.db, month_key, self.storage)
        self.assertFalse(fresh["stale"])
        self.assertEqual(fresh["artifact"]["sourceRevision"], 3)

    def test_artifact_security_symlink_traversal_and_checksum_self_heal(self):
        _seed_completed_pair(
            self.db,
            inspection_id="insp-sec",
            event_id="evt-sec",
            unit_id="u-sec",
            tenancy_id="t-sec",
            completion_date="2026-12-05",
            op_suffix="sec",
        )
        queued = jobs.enqueue_completion_exports(
            self.db,
            inspection_id="insp-sec",
            completion_event_id="evt-sec",
            completion_date="2026-12-05",
        )
        res = jobs.process_job(self.db, queued["completionJob"]["jobKey"], self.storage)
        key = res["artifact"]["outputKey"]

        with self.assertRaises(ExportJobError):
            jobs.read_artifact_bytes(self.db, "../outside.xlsx", self.storage)

        target = self.storage / key
        original = target.read_bytes()
        target.write_bytes(original + b"tampered")
        with self.assertRaises(ExportJobError) as ctx:
            jobs.read_artifact_bytes(self.db, key, self.storage)
        self.assertEqual(ctx.exception.status, 500)

        target.unlink()
        healed = jobs.process_job(self.db, queued["completionJob"]["jobKey"], self.storage)
        self.assertFalse(healed["reused"])
        self.assertEqual(healed["artifact"]["outputKey"], key)
        _, bytes_back = jobs.read_artifact_bytes(self.db, key, self.storage)
        self.assertEqual(bytes_back, original)

        outside = Path(self.tmp.name) / "secret.xlsx"
        outside.write_bytes(original)
        target.unlink()
        os.symlink(outside, target)
        with self.assertRaises(ExportJobError) as ctx:
            jobs.read_artifact_bytes(self.db, key, self.storage)
        self.assertEqual(ctx.exception.status, 422)

    def test_demo_move_out_never_leaks_and_no_b1_demo_mixing(self):
        self.db.execute("CREATE TABLE demo (key TEXT PRIMARY KEY, body TEXT NOT NULL)")
        self.db.execute(
            "INSERT INTO demo VALUES ('maple-210', ?)",
            (
                json.dumps(
                    {
                        "unitId": "maple-210",
                        "building": "Maple Court",
                        "unit": "210",
                        "items": [
                            {
                                "itemId": "1",
                                "room": "Entrance",
                                "name": "Door",
                                "ageAtMoveIn": "2 years",
                                "rating": 5,
                                "note": "Baseline only",
                                "moveOut": {"rating": 1, "note": "MUST NOT LEAK"},
                            }
                        ],
                    }
                ),
            ),
        )
        self.db.execute(
            "INSERT INTO inspections VALUES ('mi-1', 'maple-210', 'stay-m', 'move_out', 'seed-base', ?)",
            (json.dumps([{"itemId": "1", "room": "Entrance", "name": "Door"}]),),
        )
        self.db.execute(
            "INSERT INTO inspection_revisions VALUES ('mi-1', 1, 'op-m1', X'01', 'repairs', '2026-12-15T10:00:00Z')"
        )
        self.db.execute(
            "INSERT INTO inspection_observations VALUES ('mi-1', '1', 1, 'rated', 5, 'Live note', '[]', NULL, '2026-12-15')"
        )
        self.db.execute(
            """
            INSERT INTO inspection_completions VALUES (
                'evt-m', 'mi-1', 'op-mf', X'02', 'maple-210', 'stay-m', 'move_out', 1,
                '2026-12-15', '2026-12', NULL, NULL, 0, '2026-12-15T10:05:00Z', '{}'
            )
            """
        )
        self.db.commit()
        snap = jobs.load_completion_snapshot(self.db, "mi-1")
        self.assertEqual(snap["building"], "Maple Court")
        self.assertEqual(snap["items"][0]["beforeRating"], 5)
        self.assertEqual(snap["items"][0]["afterRating"], 5)
        self.assertEqual(snap["items"][0]["afterNote"], "Live note")
        self.assertEqual(snap["items"][0]["change"], "same")

        # When B1 baseline exists, missing item rows do NOT fall back to demo.
        checklist = [{"itemId": "1", "room": "Entrance", "name": "Door"}]
        self.db.execute(
            "INSERT INTO inspections VALUES ('base-mix', 'maple-210', 'stay-mix', 'move_in', NULL, ?)",
            (json.dumps(checklist),),
        )
        self.db.execute(
            "INSERT INTO inspection_revisions VALUES ('base-mix', 1, 'op-bm', X'01', 'review', '2024-09-01T10:00:00Z')"
        )
        self.db.execute(
            "INSERT INTO inspections VALUES ('out-mix', 'maple-210', 'stay-mix', 'move_out', 'base-mix', ?)",
            (json.dumps(checklist),),
        )
        self.db.execute(
            "INSERT INTO inspection_revisions VALUES ('out-mix', 1, 'op-om', X'02', 'repairs', '2026-12-18T10:00:00Z')"
        )
        self.db.execute(
            "INSERT INTO inspection_observations VALUES ('out-mix', '1', 1, 'rated', 4, 'Checked', '[]', NULL, '2026-12-18')"
        )
        self.db.execute(
            """
            INSERT INTO inspection_completions VALUES (
                'evt-fm', 'out-mix', 'op-fm', X'03', 'maple-210', 'stay-mix', 'move_out', 1,
                '2026-12-18', '2026-12', NULL, NULL, 0, '2026-12-18T10:05:00Z', '{}'
            )
            """
        )
        self.db.commit()
        mix_snap = jobs.load_completion_snapshot(self.db, "out-mix")
        self.assertIsNone(mix_snap["items"][0]["beforeRating"])
        self.assertEqual(mix_snap["items"][0]["change"], "uncomparable")

    def test_empty_checklist_and_event_conflict_guards(self):
        self.db.execute(
            "INSERT INTO inspections VALUES ('empty-1', 'u-1', 't-1', 'move_in', NULL, '[]')"
        )
        self.db.execute(
            "INSERT INTO inspection_revisions VALUES ('empty-1', 1, 'op-e1', X'01', 'repairs', '2026-12-20T09:00:00Z')"
        )
        self.db.execute(
            """
            INSERT INTO inspection_completions VALUES (
                'evt-empty', 'empty-1', 'op-ee', X'02', 'u-1', 't-1', 'move_in', 1,
                '2026-12-20', '2026-12', NULL, NULL, 0, '2026-12-20T09:05:00Z', '{}'
            )
            """
        )
        self.db.commit()
        with self.assertRaises(ExportJobError) as ctx:
            jobs.enqueue_completion_exports(
                self.db,
                inspection_id="empty-1",
                completion_event_id="evt-empty",
                completion_date="2026-12-20",
            )
        self.assertEqual(ctx.exception.status, 422)

        _seed_completed_pair(
            self.db,
            inspection_id="insp-c1",
            event_id="evt-shared",
            unit_id="u-c1",
            tenancy_id="t-c1",
            completion_date="2026-12-10",
            op_suffix="c1",
        )
        _seed_completed_pair(
            self.db,
            inspection_id="insp-c2",
            event_id="evt-other",
            unit_id="u-c2",
            tenancy_id="t-c2",
            completion_date="2027-01-10",
            op_suffix="c2",
        )
        jobs.enqueue_completion_exports(
            self.db,
            inspection_id="insp-c1",
            completion_event_id="evt-shared",
            completion_date="2026-12-10",
        )
        with self.assertRaises(ExportJobError) as ctx:
            jobs.enqueue_completion_exports(
                self.db,
                inspection_id="insp-c2",
                completion_event_id="evt-shared",
                completion_date="2027-01-10",
            )
        self.assertEqual(ctx.exception.status, 409)


if __name__ == "__main__":
    unittest.main()
