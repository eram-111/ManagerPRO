"""Contractor directory tests. Run with python3 -m unittest server.test_contractors -v."""

from contextlib import closing
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest

from server import contractors
from server.seed import seed


class ContractorTests(unittest.TestCase):
    def setUp(self):
        self.folder = TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.db_path = Path(self.folder.name) / "test.sqlite"
        self.seeded = seed(self.db_path)
        self.db = sqlite3.connect(self.db_path)
        self.addCleanup(self.db.close)
        contractors.initialize(self.db)

    def test_seed_from_demo_preserves_ids_and_is_separate_from_demo_table(self):
        demo_before = self.db.execute("SELECT body FROM demo WHERE key = 'portfolio'").fetchone()[0]
        inserted = contractors.seed_from_demo(self.db, now="2026-12-29T12:00:00Z")
        self.assertEqual(inserted, 24)

        all_items = contractors.list_contractors(self.db)
        self.assertEqual(len(all_items), 24)
        matches = contractors.list_contractors(self.db, "north 4165550100")
        self.assertEqual([item["contractorId"] for item in matches], ["C01"])
        self.assertEqual(
            {item["contractorId"] for item in all_items},
            {item["contractorId"] for item in self.seeded["contractors"]},
        )

        # Re-seeding never overwrites edits or resurrects deleted contractors.
        first = contractors.get_contractor(self.db, "C01")
        contractors.update_contractor(
            self.db,
            "C01",
            {"operationId": "op-edit-c01", "revision": first["revision"], "name": "Renamed Plumbing"},
            now="2026-12-29T12:05:00Z",
        )
        second = contractors.get_contractor(self.db, "C02")
        contractors.delete_contractor(
            self.db,
            "C02",
            {"operationId": "op-del-c02", "revision": second["revision"]},
            now="2026-12-29T12:06:00Z",
        )

        self.assertEqual(contractors.seed_from_demo(self.db, now="2026-12-29T12:10:00Z"), 0)
        self.assertEqual(contractors.get_contractor(self.db, "C01")["name"], "Renamed Plumbing")
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.get_contractor(self.db, "C02")
        self.assertEqual(ctx.exception.status, 404)

        demo_after = self.db.execute("SELECT body FROM demo WHERE key = 'portfolio'").fetchone()[0]
        self.assertEqual(demo_before, demo_after)

    def test_create_search_edit_delete_and_history_preservation(self):
        # Create a fictional order/message history table referencing contractors(contractor_id).
        self.db.execute(
            "CREATE TABLE history_orders ("
            "order_id TEXT PRIMARY KEY, "
            "contractor_id TEXT NOT NULL REFERENCES contractors(contractor_id), "
            "summary TEXT NOT NULL)"
        )
        self.db.execute(
            "CREATE TABLE history_messages ("
            "message_id TEXT PRIMARY KEY, "
            "contractor_id TEXT NOT NULL REFERENCES contractors(contractor_id), "
            "body TEXT NOT NULL)"
        )
        self.db.commit()

        created = contractors.create_contractor(
            self.db,
            {
                "operationId": "op-create-1",
                "contractorId": "ctr-demo-1",
                "name": "  Harbour   Electrical  ",
                "trade": "Electrical",
                "phone": "+1 416 555 0199",
                "email": "ops@harbour-electric.invalid",
            },
            now="2026-12-29T13:00:00.000Z",
        )
        self.assertEqual(created["contractorId"], "ctr-demo-1")
        self.assertEqual(created["name"], "Harbour Electrical")
        self.assertEqual(created["revision"], 1)
        self.assertTrue(created["active"])
        self.assertEqual(created["createdAt"], "2026-12-29T13:00:00Z")
        self.assertIsNone(created["deletedAt"])

        # Attach historical order and message references.
        self.db.execute(
            "INSERT INTO history_orders VALUES ('ord-1', 'ctr-demo-1', 'Replace alarm')"
        )
        self.db.execute(
            "INSERT INTO history_messages VALUES ('msg-1', 'ctr-demo-1', 'Estimate attached')"
        )
        self.db.commit()

        # Multi-word search across name, trade, phone, email.
        self.assertEqual(
            [c["contractorId"] for c in contractors.list_contractors(self.db, query="harbour 0199")],
            ["ctr-demo-1"],
        )
        self.assertEqual(
            [c["contractorId"] for c in contractors.list_contractors(self.db, query="electrical", trade="Electrical")],
            ["ctr-demo-1"],
        )
        self.assertEqual(contractors.list_contractors(self.db, query="plumbing", trade="Electrical"), [])

        # Edit bumps revision and updates contact info.
        updated = contractors.update_contractor(
            self.db,
            "ctr-demo-1",
            {
                "operationId": "op-upd-1",
                "revision": 1,
                "phone": "",
                "email": "dispatch@harbour-electric.invalid",
            },
            now="2026-12-29T13:05:00+00:00",
        )
        self.assertEqual(updated["revision"], 2)
        self.assertEqual(updated["phone"], "")
        self.assertEqual(updated["email"], "dispatch@harbour-electric.invalid")

        # Soft delete hides from active directory while preserving history and snapshots.
        deleted = contractors.delete_contractor(
            self.db,
            "ctr-demo-1",
            {"operationId": "op-del-1", "revision": 2},
            now="2026-12-29T13:10:00Z",
        )
        self.assertTrue(deleted["deleted"])
        self.assertFalse(deleted["contractor"]["active"])
        self.assertEqual(deleted["contractor"]["revision"], 3)
        self.assertEqual(deleted["contractor"]["deletedAt"], "2026-12-29T13:10:00Z")

        self.assertEqual(contractors.list_contractors(self.db, query="harbour"), [])
        self.assertEqual(
            [c["contractorId"] for c in contractors.list_contractors(self.db, query="harbour", include_deleted=True)],
            ["ctr-demo-1"],
        )
        snapshot = contractors.get_contact_snapshot(self.db, "ctr-demo-1", now="2026-12-29T13:20:00Z")
        self.assertEqual(snapshot["name"], "Harbour Electrical")
        self.assertEqual(snapshot["email"], "dispatch@harbour-electric.invalid")
        self.assertFalse(snapshot["active"])
        self.assertEqual(snapshot["capturedAt"], "2026-12-29T13:20:00Z")

        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(
            self.db.execute("SELECT order_id FROM history_orders WHERE contractor_id = 'ctr-demo-1'").fetchall(),
            [("ord-1",)],
        )
        self.assertEqual(
            self.db.execute("SELECT message_id FROM history_messages WHERE contractor_id = 'ctr-demo-1'").fetchall(),
            [("msg-1",)],
        )

    def test_idempotency_and_revision_conflicts(self):
        payload = {
            "operationId": "op-idem-create",
            "name": "River Carpentry",
            "trade": "Carpentry",
            "phone": "416-555-0144",
        }
        first = contractors.create_contractor(self.db, payload, now="2026-12-29T14:00:00Z")
        replay = contractors.create_contractor(self.db, payload, now="2026-12-29T14:01:00Z")
        self.assertEqual(first, replay)
        self.assertEqual(len(contractors.list_contractors(self.db)), 1)

        # Reusing operationId with a different payload conflicts.
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.create_contractor(
                self.db, {**payload, "trade": "Painting"}, now="2026-12-29T14:02:00Z"
            )
        self.assertEqual(ctx.exception.status, 409)

        # Duplicate explicit contractorId conflicts without overwriting.
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.create_contractor(
                self.db,
                {
                    "operationId": "op-dup-id",
                    "contractorId": first["contractorId"],
                    "name": "Impostor",
                    "trade": "Painting",
                    "phone": "416-555-0155",
                },
            )
        self.assertEqual(ctx.exception.status, 409)

        # Update replay succeeds even after a subsequent update.
        upd1 = {
            "operationId": "op-idem-upd-1",
            "revision": 1,
            "name": "River Carpentry Ltd",
        }
        res1 = contractors.update_contractor(self.db, first["contractorId"], upd1, now="2026-12-29T14:03:00Z")
        res2 = contractors.update_contractor(
            self.db,
            first["contractorId"],
            {"operationId": "op-idem-upd-2", "revision": 2, "name": "River Finish Carpentry"},
            now="2026-12-29T14:04:00Z",
        )
        self.assertEqual(res2["revision"], 3)
        self.assertEqual(
            contractors.update_contractor(self.db, first["contractorId"], upd1, now="2026-12-29T14:05:00Z"),
            res1,
        )

        # Stale revision fails with 409.
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.update_contractor(
                self.db,
                first["contractorId"],
                {"operationId": "op-stale-upd", "revision": 1, "trade": "Flooring"},
            )
        self.assertEqual(ctx.exception.status, 409)

        # Delete replay returns same payload; second delete with new opId conflicts.
        del_payload = {"operationId": "op-idem-del", "revision": 3}
        del1 = contractors.delete_contractor(self.db, first["contractorId"], del_payload, now="2026-12-29T14:06:00Z")
        del_replay = contractors.delete_contractor(self.db, first["contractorId"], del_payload, now="2026-12-29T14:07:00Z")
        self.assertEqual(del1, del_replay)

        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.delete_contractor(
                self.db, first["contractorId"], {"operationId": "op-del-again", "revision": 4}
            )
        self.assertEqual(ctx.exception.status, 409)

        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.update_contractor(
                self.db,
                first["contractorId"],
                {"operationId": "op-edit-deleted", "revision": 4, "name": "Resurrected"},
            )
        self.assertEqual(ctx.exception.status, 409)

        # Unknown ID returns 404.
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.delete_contractor(
                self.db, "missing-id", {"operationId": "op-del-missing", "revision": 1}
            )
        self.assertEqual(ctx.exception.status, 404)

    def test_validation_and_dialer_uri_safety(self):
        # Every demo contractor produces a clean number-only tel: URI.
        for item in self.seeded["contractors"]:
            uri = contractors.phone_to_tel_uri(item["phone"])
            self.assertIsNotNone(uri)
            self.assertTrue(uri.startswith("tel:+1416555"))

        bad_phones = [
            "",
            "123",
            "+1 416 555 0100;ext=9",
            "tel:+14165550100",
            "+1 416 555 0100?body=hi",
            "+1 416 555 CALL",
            "++14165550100",
            "+1 416 555 0100\n",
            "1234567890123456",
            "+１２３４５６７",
            "-416-555-0100-",
            "((416)))555-0100",
            "416...555...0100",
            "+ 1 416 555 0100",
        ]
        for phone in bad_phones:
            self.assertIsNone(contractors.phone_to_tel_uri(phone), phone)

        invalid_creates = [
            {"operationId": "op-v1", "name": "", "trade": "Plumbing", "phone": "416-555-0100"},
            {"operationId": "op-v2", "name": "Acme", "trade": " ", "phone": "416-555-0100"},
            {"operationId": "op-v3", "name": "Acme", "trade": "Plumbing"},
            {"operationId": "op-v4", "name": "Acme", "trade": "Plumbing", "phone": "+1 416 555 0100;ext=1"},
            {"operationId": "op-v5", "name": "Acme", "trade": "Plumbing", "email": "mailto:a@b.invalid"},
            {"operationId": "op-v6", "name": "Acme", "trade": "Plumbing", "email": "a@b.invalid,c@d.invalid"},
            {"operationId": "op-v7", "name": "Acme", "trade": "Plumbing", "email": "not-an-email"},
            {"operationId": "op-v7b", "name": "Acme", "trade": "Plumbing", "email": "a@b.com?subject=hi"},
            {"operationId": "op-v7c", "name": "Acme", "trade": "Plumbing", "email": "a@b.com#frag"},
            {"operationId": "op-v7d", "name": "Acme", "trade": "Plumbing", "email": "a@b.com:80"},
            {"operationId": "op-v7e", "name": "Acme", "trade": "Plumbing", "email": "a..b@c.invalid"},
            {"operationId": "op-v7f", "name": "Acme", "trade": "Plumbing", "email": "a@b..invalid"},
            {"operationId": "op-v7g", "name": "Acme", "trade": "Plumbing", "email": "a@-b.invalid"},
            {"operationId": "op-v7h", "name": "Acme", "trade": "Plumbing", "email": "a@b.c"},
            {"operationId": "op-v7i", "name": "Acme", "trade": "Plumbing", "email": "a@b.123"},
            {"operationId": "op-v7j", "name": "Acme", "trade": "Plumbing", "email": "a%20b@c.invalid"},
            {"operationId": "bad/id", "name": "Acme", "trade": "Plumbing", "phone": "416-555-0100"},
            {"operationId": "op-v8", "contractorId": "tel:123", "name": "Acme", "trade": "Plumbing", "phone": "416-555-0100"},
            {"operationId": "op-v9", "name": "Acme\u202e", "trade": "Plumbing", "phone": "416-555-0100"},
            {"operationId": "op-v10", "name": "Acme", "trade": "Plumbing", "phone": "416-555-0100", "extra": 1},
            {"operationId": "op-v11", "name": "Acme", "trade": "Plumbing", "phone": 4165550100},
            {"operationId": "op-v12", "name": "Acme", "trade": "Plumbing", "phone": "+１２３４５６７"},
        ]
        for payload in invalid_creates:
            with self.assertRaises(contractors.ContractorError, msg=str(payload)) as ctx:
                contractors.create_contractor(self.db, payload)
            self.assertEqual(ctx.exception.status, 422)

        # Updating both phone and email to empty is rejected without losing existing values.
        created = contractors.create_contractor(
            self.db,
            {"operationId": "op-valid-pair", "name": "Oak Paint", "trade": "Painting", "phone": "416-555-0188"},
        )
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.update_contractor(
                self.db,
                created["contractorId"],
                {"operationId": "op-clear-both", "revision": 1, "phone": ""},
            )
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(contractors.get_contractor(self.db, created["contractorId"])["phone"], "416-555-0188")

    def test_unicode_trade_filter_timestamp_checks_and_seed_atomicity(self):
        # Unicode trade filtering matches both exact and lowercase forms.
        uni = contractors.create_contractor(
            self.db,
            {
                "operationId": "op-uni-trade",
                "name": "Électrique René",
                "trade": "Électricité",
                "email": "rene+dispatch@example.invalid",
            },
            now="2026-12-29T15:00:00Z",
        )
        self.assertEqual([c["contractorId"] for c in contractors.list_contractors(self.db, trade="Électricité")], [uni["contractorId"]])
        self.assertEqual([c["contractorId"] for c in contractors.list_contractors(self.db, trade="électricité")], [uni["contractorId"]])

        # Space-separated timestamp is rejected; SQLite CHECK blocks non-ISO timestamps directly.
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.create_contractor(
                self.db,
                {"operationId": "op-bad-ts", "name": "Ts Co", "trade": "Plumbing", "phone": "416-555-0100"},
                now="2026-12-29 10:00:00Z",
            )
        self.assertEqual(ctx.exception.status, 422)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO contractors VALUES "
                "('raw-ts','N','T','416-555-0100','',1,1,'not-a-timestamp-1234','not-a-timestamp-1234',NULL)"
            )

        # Invalid seed entry fails atomically without partial writes.
        before_count = len(contractors.list_contractors(self.db))
        with self.assertRaises(contractors.ContractorError):
            contractors.seed_from_demo(
                self.db,
                contractors=[
                    {"contractorId": "S-ok", "name": "Valid Co", "trade": "Plumbing", "phone": "416-555-0111", "email": ""},
                    {"contractorId": "S-bad", "name": "Bad Co", "trade": "Plumbing", "phone": "123", "email": ""},
                ],
            )
        self.assertEqual(len(contractors.list_contractors(self.db)), before_count)

        # Delete rejects bool revision and extra contractorId fields.
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.delete_contractor(self.db, uni["contractorId"], {"operationId": "op-d-bool", "revision": True})
        self.assertEqual(ctx.exception.status, 422)
        with self.assertRaises(contractors.ContractorError) as ctx:
            contractors.delete_contractor(
                self.db,
                uni["contractorId"],
                {"operationId": "op-d-extra", "revision": 1, "contractorId": uni["contractorId"]},
            )
        self.assertEqual(ctx.exception.status, 422)

    def test_foreign_keys_pragma_restored_across_connection_modes(self):
        for label, kwargs in [
            ("default", {}),
            ("isolation_none", {"isolation_level": None}),
            ("row_factory", {"isolation_level": None}),
        ]:
            path = Path(self.folder.name) / f"{label}.sqlite"
            with closing(sqlite3.connect(path, **kwargs)) as conn:
                if label == "row_factory":
                    conn.row_factory = sqlite3.Row
                conn.execute("PRAGMA foreign_keys = OFF")
                contractors.initialize(conn)
                self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 0)
                created = contractors.create_contractor(
                    conn,
                    {
                        "operationId": f"op-{label}",
                        "name": "Mode Test",
                        "trade": "Flooring",
                        "email": "mode@example.invalid",
                    },
                )
                self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 0)
                self.assertEqual(created["revision"], 1)

                conn.execute("PRAGMA foreign_keys = ON")
                contractors.update_contractor(
                    conn,
                    created["contractorId"],
                    {"operationId": f"op-u-{label}", "revision": 1, "trade": "Carpentry"},
                )
                self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
