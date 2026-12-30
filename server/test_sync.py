"""Automated tests for server/sync.py offline sync change feed, tombstones, and receipts."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path
import re
import sqlite3
from tempfile import TemporaryDirectory
import unittest

from server import sync
from server.seed import ROOT, seed


def _connect(path: Path | str = ":memory:", *, isolation_level="", row_factory=None) -> sqlite3.Connection:
    db = sqlite3.connect(path, isolation_level=isolation_level)
    if row_factory is not None:
        db.row_factory = row_factory
    sync.initialize(db)
    return db


class SyncServerTests(unittest.TestCase):
    def test_schema_survives_demo_reseed_and_preserves_connection_pragmas(self):
        with TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "sync_test.sqlite"
            seed(db_path)

            for isolation, factory in [("", None), (None, None), ("", sqlite3.Row)]:
                db = _connect(db_path, isolation_level=isolation, row_factory=factory)
                try:
                    db.execute("PRAGMA foreign_keys = OFF")
                    event = sync.record_upsert(
                        db,
                        operation_id=f"op-mode-{isolation}-{factory is not None}",
                        entity_type="task",
                        entity_id=f"T-{isolation}-{factory is not None}",
                        unit_id="b1-103",
                        revision=1,
                        payload={"taskId": "T1", "status": "Open"},
                    )
                    self.assertGreater(event["cursor"], 0)
                    # Caller foreign_keys pragma must be restored after transaction.
                    self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone()[0], 0)
                finally:
                    db.close()

            # Re-seed rebuilds demo table; sync tables must remain completely intact.
            seed(db_path)
            db = sqlite3.connect(db_path)
            try:
                page = sync.list_changes(db, after=0, limit=50)
                self.assertEqual(len(page["changes"]), 3)
                self.assertEqual(page["latestCursor"], 3)
                self.assertEqual(page["nextCursor"], 3)
                self.assertFalse(page["hasMore"])
            finally:
                db.close()

    def test_monotonic_cursor_pagination_and_filters(self):
        db = _connect()
        try:
            empty = sync.list_changes(db, after=0)
            self.assertEqual(
                empty,
                {"cursor": 0, "nextCursor": 0, "latestCursor": 0, "hasMore": False, "changes": []},
            )

            e1 = sync.record_upsert(
                db,
                operation_id="op-1",
                entity_type="inspection",
                entity_id="move_out:b1-103:2025-03-29:T0004",
                unit_id="b1-103",
                revision=1,
                payload={"step": "capture"},
            )
            e2 = sync.record_upsert(
                db,
                operation_id="op-2",
                entity_type="contractor",
                entity_id="C01",
                revision=1,
                payload={"name": "North Shore Plumbing", "active": True},
            )
            e3 = sync.record_upsert(
                db,
                operation_id="op-3",
                entity_type="inspection",
                entity_id="move_out:maple-210:2024-09-01:sample-out",
                unit_id="maple-210",
                revision=1,
                payload={"step": "review"},
            )
            e4 = sync.record_delete(
                db,
                operation_id="op-4",
                entity_type="contractor",
                entity_id="C01",
                revision=2,
                reason="Retired",
            )
            self.assertEqual([e1["cursor"], e2["cursor"], e3["cursor"], e4["cursor"]], [1, 2, 3, 4])

            p1 = sync.list_changes(db, after=0, limit=2)
            self.assertTrue(p1["hasMore"])
            self.assertEqual([c["cursor"] for c in p1["changes"]], [1, 2])
            self.assertEqual(p1["nextCursor"], 2)
            self.assertEqual(p1["latestCursor"], 4)

            p2 = sync.list_changes(db, after=p1["nextCursor"], limit=2)
            self.assertFalse(p2["hasMore"])
            self.assertEqual([c["cursor"] for c in p2["changes"]], [3, 4])
            self.assertEqual(p2["nextCursor"], 4)
            self.assertEqual(p2["changes"][1]["action"], "delete")

            # Filtered query advances nextCursor to latestCursor when exhausted.
            filtered = sync.list_changes(db, after=0, limit=10, entity_types=["contractor"])
            self.assertFalse(filtered["hasMore"])
            self.assertEqual([c["cursor"] for c in filtered["changes"]], [2, 4])
            self.assertEqual(filtered["nextCursor"], 4)

            by_unit = sync.list_changes(db, after=0, limit=10, unit_id="maple-210")
            self.assertEqual([c["cursor"] for c in by_unit["changes"]], [3])
            self.assertEqual(by_unit["nextCursor"], 4)

            # Cursor ahead of server history returns 409 resetRequired.
            with self.assertRaises(sync.SyncError) as ctx:
                sync.list_changes(db, after=99)
            self.assertEqual(ctx.exception.status, 409)
            self.assertTrue(ctx.exception.reset_required)
            self.assertEqual(ctx.exception.latest_cursor, 4)
            self.assertTrue(ctx.exception.to_dict()["resetRequired"])
        finally:
            db.close()

    def test_idempotent_replay_and_operation_conflicts(self):
        db = _connect()
        try:
            first = sync.record_upsert(
                db,
                operation_id="op-replay-1",
                entity_type="inspection",
                entity_id="move_out:maple-210:2024-09-01:sample-out",
                unit_id="maple-210",
                revision=1,
                payload={"step": "capture", "observations": [{"itemId": "1", "rating": 5}]},
                occurred_at="2026-12-29T18:00:00Z",
            )
            # Identical semantic payload replayed later returns exact original cursor.
            replay = sync.record_upsert(
                db,
                operation_id="op-replay-1",
                entity_type="inspection",
                entity_id="move_out:maple-210:2024-09-01:sample-out",
                unit_id="maple-210",
                revision=1,
                payload={"observations": [{"rating": 5, "itemId": "1"}], "step": "capture"},
                occurred_at="2026-12-29T18:05:00Z",
            )
            self.assertEqual(first["cursor"], replay["cursor"])
            self.assertEqual(sync.get_latest_cursor(db), 1)

            # Same operationId with different payload -> 409.
            with self.assertRaises(sync.SyncError) as ctx:
                sync.record_upsert(
                    db,
                    operation_id="op-replay-1",
                    entity_type="inspection",
                    entity_id="move_out:maple-210:2024-09-01:sample-out",
                    unit_id="maple-210",
                    revision=1,
                    payload={"step": "review"},
                )
            self.assertEqual(ctx.exception.status, 409)

            # Same operationId with different action on same entity -> 409.
            with self.assertRaises(sync.SyncError) as ctx2:
                sync.record_delete(
                    db,
                    operation_id="op-replay-1",
                    entity_type="inspection",
                    entity_id="move_out:maple-210:2024-09-01:sample-out",
                    unit_id="maple-210",
                    revision=1,
                )
            self.assertEqual(ctx2.exception.status, 409)
        finally:
            db.close()

    def test_execute_idempotent_protects_lost_acknowledgements(self):
        db = _connect()
        try:
            calls = []

            def handler(conn):
                calls.append(1)
                ev = sync.record_upsert(
                    conn,
                    operation_id="op-idem-9",
                    entity_type="task",
                    entity_id="T99",
                    unit_id="b1-103",
                    revision=1,
                    payload={"taskId": "T99", "due": "2027-01-02"},
                )
                return {"taskId": "T99", "cursor": ev["cursor"]}, 200, ev["cursor"]

            req = {"taskId": "T99", "due": "2027-01-02"}
            resp1, code1, replayed1 = sync.execute_idempotent(
                db,
                operation_id="op-idem-9",
                resource_type="task",
                resource_id="T99",
                request_payload=req,
                handler=handler,
            )
            self.assertEqual((code1, replayed1, len(calls)), (200, False, 1))

            # Replay twice simulating two lost acknowledgements.
            for _ in range(2):
                resp2, code2, replayed2 = sync.execute_idempotent(
                    db,
                    operation_id="op-idem-9",
                    resource_type="task",
                    resource_id="T99",
                    request_payload={"due": "2027-01-02", "taskId": "T99"},
                    handler=handler,
                )
                self.assertEqual((resp2, code2, replayed2, len(calls)), (resp1, 200, True, 1))

            # Mismatched payload with same operationId -> 409.
            with self.assertRaises(sync.SyncError) as ctx:
                sync.execute_idempotent(
                    db,
                    operation_id="op-idem-9",
                    resource_type="task",
                    resource_id="T99",
                    request_payload={"taskId": "T99", "due": "2027-02-01"},
                    handler=handler,
                )
            self.assertEqual(ctx.exception.status, 409)
        finally:
            db.close()

    def test_tombstones_block_stale_resurrection_and_allow_newer_revision(self):
        db = _connect()
        try:
            sync.record_upsert(
                db,
                operation_id="op-c1-create",
                entity_type="contractor",
                entity_id="C10",
                revision=1,
                payload={"name": "Oak Electric", "active": True},
            )
            del_ev = sync.record_delete(
                db,
                operation_id="op-c1-del",
                entity_type="contractor",
                entity_id="C10",
                revision=2,
                reason="Removed",
            )
            tomb = sync.get_tombstone(db, "contractor", "C10")
            self.assertIsNotNone(tomb)
            self.assertEqual(tomb["cursor"], del_ev["cursor"])
            self.assertEqual(tomb["deletedRevision"], 2)
            self.assertEqual(tomb["reason"], "Removed")

            # Stale upsert (revision <= 2) must be rejected with 409.
            with self.assertRaises(sync.SyncError) as ctx:
                sync.record_upsert(
                    db,
                    operation_id="op-c1-stale",
                    entity_type="contractor",
                    entity_id="C10",
                    revision=2,
                    payload={"name": "Oak Electric", "active": True},
                )
            self.assertEqual(ctx.exception.status, 409)

            # Newer revision (> 2) clears tombstone cleanly.
            revived = sync.record_upsert(
                db,
                operation_id="op-c1-restore",
                entity_type="contractor",
                entity_id="C10",
                revision=3,
                payload={"name": "Oak Electric", "active": True},
            )
            self.assertEqual(revived["revision"], 3)
            self.assertIsNone(sync.get_tombstone(db, "contractor", "C10"))
            self.assertEqual(sync.list_tombstones(db), [])
        finally:
            db.close()

    def test_atomic_batch_and_nested_transaction_savepoint_rollback(self):
        db = _connect()
        try:
            # Batch with one bad event rolls back entire batch.
            with self.assertRaises(sync.SyncError):
                sync.record_batch(
                    db,
                    operation_id="op-bad-batch",
                    events=[
                        {
                            "entityType": "work_order",
                            "entityId": "WO-1",
                            "unitId": "b1-103",
                            "payload": {"status": "Pending contractor contact"},
                        },
                        {
                            "entityType": "work_order",
                            "entityId": "WO-2",
                            "unitId": "b1-103",
                            "payload": {"localPath": "/tmp/leaked.jpg"},
                        },
                    ],
                )
            self.assertEqual(sync.get_latest_cursor(db), 0)

            # Participates inside an outer transaction using SAVEPOINT.
            db.execute("BEGIN IMMEDIATE")
            ev = sync.record_upsert(
                db,
                operation_id="op-outer-tx",
                entity_type="apartment_status",
                entity_id="b1-103",
                unit_id="b1-103",
                payload={"stage": "Moved out"},
            )
            self.assertEqual(ev["cursor"], 1)
            db.execute("ROLLBACK")
            self.assertEqual(sync.list_changes(db, after=0)["changes"], [])
        finally:
            db.close()

    def test_validation_rejects_paths_secrets_nonfinite_and_bad_queries(self):
        db = _connect()
        try:
            for forbidden in [
                {"object_key": "media/abc.jpg"},
                {"nested": [{"filePath": "/home/user/photo.jpg"}]},
                {"apiKey": "sk-123"},
                {"localUri": "file:///var/photo.jpg"},
            ]:
                with self.assertRaises(sync.SyncError) as ctx:
                    sync.record_upsert(
                        db,
                        operation_id="op-sec",
                        entity_type="media",
                        entity_id="photo-1",
                        payload=forbidden,
                    )
                self.assertEqual(ctx.exception.status, 422)

            with self.assertRaises(sync.SyncError):
                sync.record_upsert(
                    db,
                    operation_id="op-nan",
                    entity_type="task",
                    entity_id="T1",
                    payload={"value": float("nan")},
                )

            for bad_id in ["", "a/b", "a\\b", "..", "file://x", "http://x", "has space", "bad\x00id"]:
                with self.assertRaises(sync.SyncError):
                    sync.record_upsert(
                        db,
                        operation_id="op-bad-id",
                        entity_type="task",
                        entity_id=bad_id,
                        payload={"ok": True},
                    )

            for bad_query in [
                {"after": "-1"},
                {"after": "abc"},
                {"after": True},
                {"limit": "0"},
                {"limit": "501"},
                {"entityTypes": "unknown_type"},
                {"unitId": "../etc/passwd"},
            ]:
                with self.assertRaises(sync.SyncError) as ctx:
                    sync.parse_changes_query(bad_query)
                self.assertEqual(ctx.exception.status, 422)

            parsed = sync.parse_changes_query(
                {"after": "12", "limit": "50", "entityTypes": "inspection,media", "unitId": "b1-103"}
            )
            self.assertEqual(
                parsed,
                {"after": 12, "limit": 50, "entity_types": ["inspection", "media"], "unit_id": "b1-103"},
            )
        finally:
            db.close()

    def test_media_bridge_accepts_maximum_id_and_rejects_invalid_digest(self):
        db = _connect()
        self.addCleanup(db.close)
        receipt = {
            "mediaId": "a" * sync.MAX_ID_LEN, "verified": True,
            "owner": {"unitId": "U", "tenancyId": "T", "inspectionId": "I"},
            "sizeBytes": 5, "sha256": sha256(b"photo").hexdigest(),
        }
        first = sync.record_media_change(db, receipt)
        self.assertEqual(first["entityId"], receipt["mediaId"])
        self.assertEqual(sync.record_media_change(db, receipt)["cursor"], first["cursor"])
        with self.assertRaises(sync.SyncError) as caught:
            sync.record_media_change(db, {**receipt, "mediaId": "other", "sha256": "z" * 64})
        self.assertEqual(caught.exception.field, "sha256")

    def test_bridges_for_b1_b4_p1_and_p2(self):
        db = _connect()
        try:
            # B1 inspection bridge
            draft = {
                "inspectionId": "move_out:b1-103:2025-03-29:T0004",
                "unitId": "b1-103",
                "tenancyId": "stay:b1-103:2025-03-29",
                "kind": "move_out",
                "baselineId": "move_in:b1-103:2025-03-29",
                "revision": 1,
                "step": "review",
                "savedAt": "2026-12-29T18:10:00Z",
                "checklist": [{"itemId": "2", "room": "Entrance", "name": "Walls"}],
                "observations": [{"itemId": "2", "state": "rated", "rating": 3, "note": "Scuffed", "mediaIds": []}],
                "unresolvedItemIds": [],
            }
            ins_ev = sync.record_inspection_change(db, draft, operation_id="op-b1-1")
            self.assertEqual(ins_ev["entityType"], "inspection")
            self.assertEqual(ins_ev["revision"], 1)

            # B4 verified media bridge (rejects unverified, deduplicates retries)
            digest = sha256(b"fake-photo-bytes").hexdigest()
            receipt = {
                "mediaId": "photo-1",
                "verified": True,
                "mediaKind": "photo",
                "contentType": "image/jpeg",
                "sizeBytes": 16,
                "sha256": digest,
                "owner": {
                    "unitId": "b1-103",
                    "tenancyId": "stay:b1-103:2025-03-29",
                    "inspectionId": "move_out:b1-103:2025-03-29:T0004",
                },
                "room": "Entrance",
                "itemIds": ["2"],
                "observationDate": "2026-12-29",
                "capturedAt": None,
                "createdAt": "2026-12-29T18:11:00Z",
            }
            m1 = sync.record_media_change(db, receipt)
            m2 = sync.record_media_change(db, receipt)
            self.assertEqual(m1["cursor"], m2["cursor"])

            with self.assertRaises(sync.SyncError) as ctx:
                sync.record_media_change(db, {**receipt, "mediaId": "photo-2", "verified": False})
            self.assertEqual(ctx.exception.status, 409)

            del_m = sync.record_media_deletion(
                db,
                "photo-1",
                operation_id="op-media-del-1",
                unit_id="b1-103",
                inspection_id="move_out:b1-103:2025-03-29:T0004",
                revision=1,
                reason="Retaken",
            )
            self.assertEqual(del_m["action"], "delete")
            self.assertIsNotNone(sync.get_tombstone(db, "media", "photo-1"))

            # P2 contractor bridge (upsert + soft-delete tombstone)
            c_up = sync.record_contractor_change(
                db,
                {
                    "contractorId": "C05",
                    "name": "Harbour Paint",
                    "trade": "Painting",
                    "phone": "613-555-0105",
                    "email": "paint@example.test",
                    "revision": 1,
                    "active": True,
                    "deletedAt": None,
                    "updatedAt": "2026-12-29T18:12:00Z",
                },
                operation_id="op-c05-1",
            )
            self.assertEqual(c_up["action"], "upsert")

            c_del = sync.record_contractor_change(
                db,
                {
                    "deleted": True,
                    "contractor": {
                        "contractorId": "C05",
                        "active": False,
                        "deletedAt": "2026-12-29T18:13:00Z",
                        "revision": 2,
                    },
                },
                operation_id="op-c05-2",
            )
            self.assertEqual(c_del["action"], "delete")
            self.assertIsNotNone(sync.get_tombstone(db, "contractor", "C05"))

            # P1 order_changes bridge
            db.executescript(
                """
                CREATE TABLE order_changes (
                    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
                    operation_id TEXT NOT NULL,
                    entity_type TEXT NOT NULL,
                    entity_id TEXT NOT NULL,
                    unit_id TEXT NOT NULL,
                    action TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                """
            )
            db.execute(
                """
                INSERT INTO order_changes (operation_id, entity_type, entity_id, unit_id, action, payload_json, created_at)
                VALUES
                  ('op-fin-1', 'inspection_completion', 'move_out:b1-103:2025-03-29:T0004', 'b1-103', 'upsert',
                   '{"inspectionId":"move_out:b1-103:2025-03-29:T0004","workOrderId":"wo-1"}', '2026-12-29T18:14:00Z'),
                  ('op-fin-1', 'work_order', 'wo-1', 'b1-103', 'upsert',
                   '{"workOrderId":"wo-1","status":"Pending contractor contact","revision":1}', '2026-12-29T18:14:00Z'),
                  ('op-fin-1', 'task_resolution', 'T0004', 'b1-103', 'resolve',
                   '{"taskId":"T0004","unitId":"b1-103"}', '2026-12-29T18:14:00Z')
                """
            )
            db.commit()

            projected = sync.ingest_order_changes(db)
            self.assertEqual(len(projected), 3)
            self.assertEqual(projected[2]["entityType"], "task")
            self.assertTrue(projected[2]["payload"]["resolved"])

            # Repeating ingestion is idempotent and yields no duplicates.
            self.assertEqual(sync.ingest_order_changes(db), [])

            summary = sync.health_summary(db)
            self.assertEqual(summary["changeCount"], 8)
            self.assertEqual(summary["tombstoneCount"], 2)
        finally:
            db.close()

    def test_mobile_local_sqlite_schema_is_valid_sqlite_ddl(self):
        storage_ts = (ROOT / "mobile" / "storage.ts").read_text(encoding="utf-8")
        match = re.search(r"export const LOCAL_SQLITE_SCHEMA = `([\s\S]*?)`;", storage_ts)
        self.assertIsNotNone(match, "LOCAL_SQLITE_SCHEMA must be exported from mobile/storage.ts")
        ddl = match.group(1)
        db = sqlite3.connect(":memory:")
        try:
            db.executescript(ddl)
            tables = {
                row[0]
                for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
            }
            expected = {
                "meta",
                "units",
                "contractors",
                "inspections",
                "media_records",
                "work_orders",
                "replies",
                "email_drafts",
                "outbox",
                "applied_operations",
                "tombstones",
            }
            self.assertTrue(expected.issubset(tables))
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
