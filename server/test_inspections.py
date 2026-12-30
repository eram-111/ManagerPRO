"""B1 integration tests against real, temporary SQLite files."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest

from server.inspections import DraftError, get_draft, initialize, require_ready, save_draft
from server.seed import seed


def rated(key, score=3, **fields):
    return {"itemId": key, "state": "rated", "rating": score, **fields}


class InspectionTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "test.sqlite"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        initialize(self.db)
        self.source = {
            "unitId": "unit-demo", "tenancyId": "stay-demo",
            "kind": "move_out", "baselineId": "arrival-demo",
            "items": [
                {"itemId": "7", "room": "Hall", "name": "Trim", "rating": 4},
                {"itemId": "8", "room": "Hall", "name": "Walls", "rating": None},
            ],
        }
        self.request = {
            "operationId": "op-1", "inspectionId": "walk-demo", "revision": 0,
            "unitId": "unit-demo", "tenancyId": "stay-demo", "kind": "move_out",
            "baselineId": "arrival-demo", "step": "review",
            "observations": [rated("7", note="Scuffed", mediaIds=["photo-1"])],
        }

    def save(self, **changes):
        payload = {**self.request, **changes}
        return save_draft(self.db, payload["inspectionId"], payload, source=self.source)

    def assert_invalid_save(self, **changes):
        with self.assertRaises(DraftError) as error:
            self.save(**changes)
        self.assertEqual(error.exception.status, 422)

    def test_partial_save_reopen_edit_and_replay_original_receipt(self):
        first = self.save()
        self.assertEqual(first["revision"], 1)
        self.assertEqual(first["unresolvedItemIds"], ["8"])
        self.assertEqual(first["observations"][1]["state"], "pending")
        with closing(sqlite3.connect(self.path)) as other:
            initialize(other)
            self.assertEqual(get_draft(other, "walk-demo"), first)
            second = save_draft(other, "walk-demo", {
                **self.request, "operationId": "op-2", "revision": 1,
                "observations": [rated("8"), {"itemId": "7", "finalLabel": "damage"}],
            })
        self.assertEqual(second["unresolvedItemIds"], [])
        self.assertEqual(second["observations"][0]["note"], "Scuffed")
        self.assertEqual(second["observations"][0]["mediaIds"], ["photo-1"])
        self.assertEqual(second["observations"][0]["finalLabel"], "damage")
        reordered = dict(reversed(list(self.request.items())))
        self.assertEqual(save_draft(self.db, "walk-demo", reordered), first)
        self.assertEqual(get_draft(self.db, "walk-demo"), second)
        self.assertEqual(get_draft(self.db, "walk-demo", 1), first)

    def test_gate_uses_every_current_item_and_retains_original_date(self):
        self.source["items"].append({"itemId": "extra", "rating": 5})
        skipped = {"itemId": "7", "state": "not_inspected", "rating": None,
                   "note": "Blocked", "observationDate": "2026-12-15"}
        first = self.save(observations=[rated("8"), skipped])
        self.assertEqual(first["unresolvedItemIds"], ["7", "extra"])
        with self.assertRaises(DraftError) as error:
            require_ready(self.db, "walk-demo", 1)
        self.assertEqual(error.exception.unresolved_item_ids, ["7", "extra"])
        changes = dict(operationId="advance", revision=1, step="repairs")
        followup = rated("7", observationDate="2026-12-18")
        with self.assertRaises(DraftError) as error:
            self.save(**changes, observations=[followup])
        self.assertEqual(error.exception.status, 422)
        self.assertEqual(error.exception.unresolved_item_ids, ["extra"])
        self.assertEqual(get_draft(self.db, "walk-demo"), first)
        ready = self.save(**changes, observations=[followup, rated("extra")])
        self.assertEqual(require_ready(self.db, "walk-demo", 2), ready)
        self.assertEqual(ready["observations"][0]["observationDate"], "2026-12-18")
        self.assertEqual(ready["observations"][0]["note"], "")
        self.assertEqual(get_draft(self.db, "walk-demo", 1), first)
        with self.assertRaises(DraftError) as stale:
            require_ready(self.db, "walk-demo", 1)
        self.assertEqual(stale.exception.status, 409)

    def test_no_bypass_on_creation_or_after_a_rating_is_cleared(self):
        with self.assertRaises(DraftError) as error:
            self.save(step="repairs")
        self.assertEqual(error.exception.unresolved_item_ids, ["8"])
        self.assertEqual(self.db.execute("SELECT count(*) FROM inspections").fetchone()[0], 0)
        self.save(step="repairs", observations=[rated("7"), rated("8")])
        with self.assertRaises(DraftError):
            self.save(step="repairs", revision=1, operationId="again",
                      observations=[{"itemId": "8", "state": "pending"}])
        revision = self.save(step="review", revision=1, operationId="back",
                             observations=[{"itemId": "8", "state": "pending"}])
        self.assertEqual(revision["unresolvedItemIds"], ["8"])
        self.assertIsNone(revision["observations"][1]["rating"])

    def test_bad_observations_reject_the_whole_batch(self):
        invalid = [
            None, {}, {"itemId": []}, rated("unknown"), rated("8"), rated("7", True),
            rated("7", 0), rated("7", 6), rated("7", 3.0), rated("7", "3"), rated("7", None),
            rated("7", note=1), rated("7", mediaIds="file"), rated("7", mediaIds=["a", "a"]),
            rated("7", mediaIds=["file:///photo.png"]), rated("7", mediaIds=["/uploads/photo"]),
            rated("7", mediaIds=[{}]), rated("7", mediaIds=[" "]), rated("7", state="done"),
            rated("7", state="pending"), rated("7", state="not_inspected", note="Blocked"),
            {"itemId": "7", "state": "not_inspected", "note": " "},
            rated("7", observationDate="2026-02-30"), rated("7", suggestion="damage"),
            rated("7", finalLabel="other"), rated("7", 4, finalLabel="damage"),
            rated("7", 5, finalLabel="maintenance"),
        ]
        for row in invalid:
            with self.subTest(row=row), self.assertRaises(DraftError) as error:
                self.save(observations=[rated("8"), row])
            self.assertEqual(error.exception.status, 422)
        with self.assertRaises(DraftError) as error:
            get_draft(self.db, "walk-demo")
        self.assertEqual(error.exception.status, 404)
        self.assertEqual(self.save()["revision"], 1)

    def test_unknown_request_fields_rejected_even_on_partial_saves(self):
        for extra in ({"checklist": [{"itemId": "7"}]}, {"observatons": []}, {"extra": None}):
            with self.subTest(extra=extra):
                self.assert_invalid_save(**extra)
        self.assertEqual(self.save()["revision"], 1)

    def test_nonfinite_numbers_rejected_before_receipt_lookup(self):
        first = self.save()
        for value in (float("nan"), float("inf"), float("-inf")):
            with self.subTest(value=value):
                self.assert_invalid_save(observations=[rated("7", value)])
        self.assertEqual(get_draft(self.db, "walk-demo"), first)

    def test_media_ids_checked_on_baseline_and_edits(self):
        invalid = [
            "data:abc", "BLOB:123", "JavaScript:example", ".", "..", "folder/photo",
            "folder\\photo", "file://img", "http://img", "https://img", "content://img",
            "a b", "a\tb", "a\nb", "a\u00a0b", "a\x00b", "a\x1fb", "a\x7fb",
            "FiLe:img", "http:x", "https:x", "content:x", "tel:123", "mailto:x",
            "a\u200bb", "a\u202eb",
        ]
        item = self.source["items"][0]
        cases = [["ok", value] for value in invalid]
        cases.append(["same", "same"])
        for media in cases:
            with self.subTest(media=media, side="before"):
                item["mediaIds"] = media
                self.assert_invalid_save()
            del item["mediaIds"]
            with self.subTest(media=media, side="after"):
                self.assert_invalid_save(observations=[rated("7", mediaIds=media)])
        item["mediaIds"] = ["old.1"]
        saved = self.save(observations=[rated("7", mediaIds=["photo-1", "voice_2"])])
        self.assertEqual(saved["checklist"][0]["mediaIds"], ["old.1"])
        self.assertEqual(saved["observations"][0]["mediaIds"], ["photo-1", "voice_2"])

    def test_draft_ids_are_opaque_and_keep_mobile_composite_ids(self):
        for key in ("a\nb", "a b", "..", "a/b", "a\u200bb", "a\u202eb", "file:x"):
            with self.subTest(key=key):
                self.assert_invalid_save(operationId=key)
                self.source["items"][0]["itemId"] = key
                self.assert_invalid_save(observations=[rated(key)])
        self.source["items"][0]["itemId"] = "7"
        mobile_id = "move_out:unit-demo:2026-01-02:task-3"
        self.assertEqual(self.save(inspectionId=mobile_id)["inspectionId"], mobile_id)

    def test_checklist_metadata_validated_before_freezing(self):
        item = self.source["items"][0]
        for field, value in (("room", 123), ("name", []), ("ageAtMoveIn", False), ("note", {})):
            with self.subTest(field=field):
                item[field] = value
                self.assert_invalid_save()
            item[field] = None
        saved = self.save()
        self.assertEqual(saved["checklist"][0]["note"], "")
        self.assertIsNone(saved["checklist"][0]["room"])
        self.assertEqual(get_draft(self.db, "walk-demo"), saved)

    def test_invalid_request_or_mismatched_source(self):
        for fields in ({"operationId": " "}, {"inspectionId": None}, {"revision": True},
                       {"revision": -1}, {"step": "finish"}, {"observations": {}},
                       {"unitId": "other"}, {"tenancyId": "other"}, {"baselineId": "other"},
                       {"baselineId": "walk-demo"}, {"kind": "move_in"}, {"kind": "other"},
                       {"baselineId": None}):
            with self.subTest(fields=fields), self.assertRaises(DraftError):
                self.save(**fields)
        with self.assertRaises(DraftError):
            save_draft(self.db, "wrong-id", self.request, source=self.source)
        with self.assertRaises(DraftError):
            save_draft(self.db, "walk-demo", self.request)
        for items in ([], [{"itemId": "7"}, {"itemId": "7"}], [{"itemId": "7", "rating": 0}]):
            self.source["items"] = items
            with self.assertRaises(DraftError):
                self.save()

    def test_move_in_and_missing_baseline_rating_never_get_labels(self):
        with self.assertRaises(DraftError):
            self.save(observations=[rated("8", finalLabel="damage")])
        self.source.update(kind="move_in", baselineId=None)
        fields = dict(kind="move_in", baselineId=None)
        with self.assertRaises(DraftError):
            self.save(**fields, observations=[rated("7", finalLabel="damage")])
        draft = self.save(**fields, observations=[rated("7"), rated("8")], step="repairs")
        self.assertEqual(draft["unresolvedItemIds"], [])
        self.assertNotIn("rating", draft["checklist"][0])

    def test_correction_survives_other_edits_and_no_longer_applies_after_improvement(self):
        self.save(observations=[rated("7", finalLabel="normal_wear")])
        corrected = self.save(revision=1, operationId="correct",
                              observations=[{"itemId": "7", "finalLabel": "maintenance"}])
        self.save(revision=2, operationId="another", observations=[rated("8")])
        self.assertEqual(get_draft(self.db, "walk-demo")["observations"][0]["finalLabel"],
                         "maintenance")
        improved = self.save(revision=3, operationId="improve", observations=[rated("7", 5)])
        self.assertIsNone(improved["observations"][0]["finalLabel"])
        self.assertEqual(get_draft(self.db, "walk-demo", 2), corrected)

    def test_stale_edits_operation_collisions_and_identity_changes(self):
        first = self.save()
        for fields in ({"observations": []}, {"inspectionId": "other"},
                       {"operationId": "stale"}, {"operationId": "future", "revision": 2}):
            with self.subTest(fields=fields), self.assertRaises(DraftError) as error:
                self.save(**fields)
            self.assertEqual(error.exception.status, 409)
        for key in ("unitId", "tenancyId", "baselineId"):
            with self.subTest(key=key), self.assertRaises(DraftError) as error:
                self.save(revision=1, operationId="edit", **{key: "other"})
            self.assertEqual(error.exception.status, 409)
        self.assertEqual(get_draft(self.db, "walk-demo"), first)
        self.save(inspectionId="other", operationId="new", observations=[rated("7", 1)])
        self.assertEqual(get_draft(self.db, "walk-demo"), first)

    def test_database_failure_rolls_back_receipt_and_observations(self):
        self.db.execute("""
            CREATE TRIGGER fail_second BEFORE INSERT ON inspection_observations
            WHEN NEW.item_id = '8' BEGIN SELECT RAISE(ABORT, 'interrupted'); END
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.save(observations=[rated("7"), rated("8")])
        self.db.execute("DROP TRIGGER fail_second")
        self.assertEqual(self.save(observations=[rated("7"), rated("8")])["revision"], 1)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_explicit_autocommit_closes_success_and_failure(self):
        options = {"autocommit": True} if hasattr(sqlite3, "LEGACY_TRANSACTION_CONTROL") else {
            "isolation_level": None
        }
        with closing(sqlite3.connect(self.path, **options)) as db:
            with self.assertRaises(DraftError):
                save_draft(db, "walk-demo", {**self.request, "step": "repairs"}, source=self.source)
            self.assertFalse(db.in_transaction)
            saved = save_draft(db, "walk-demo", self.request, source=self.source)
            self.assertFalse(db.in_transaction)
            self.assertEqual(get_draft(self.db, "walk-demo"), saved)

    def test_save_cannot_commit_a_callers_open_transaction(self):
        self.db.execute("BEGIN IMMEDIATE")
        with self.assertRaises(RuntimeError):
            self.save()
        self.assertTrue(self.db.in_transaction)
        self.db.rollback()

    def test_schema_checks_and_foreign_keys_pragma_restored(self):
        self.db.execute("PRAGMA foreign_keys = OFF")
        self.save()
        self.assertEqual(self.db.execute("PRAGMA foreign_keys").fetchone()[0], 0)
        self.db.execute("PRAGMA foreign_keys = ON")
        self.save(revision=1, operationId="op-fk-on", observations=[rated("8")])
        self.assertEqual(self.db.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO inspections VALUES ('bad-cl', 'u', 't', 'move_in', NULL, '   ')"
            )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO inspection_observations VALUES "
                "('walk-demo', '7', 1, 'rated', 3, '', '[]', NULL, 'garbage')"
            )

    def test_concurrent_retries_and_competing_writers(self):
        barrier = Barrier(2)

        def save(payload):
            with closing(sqlite3.connect(self.path)) as db:
                barrier.wait(timeout=5)
                try:
                    return save_draft(db, "walk-demo", payload, source=self.source)
                except DraftError as error:
                    return error.status

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(save, [self.request, self.request]))
            self.assertEqual(results, [get_draft(self.db, "walk-demo")] * 2)
            edits = [{**self.request, "revision": 1, "operationId": f"edit-{i}",
                      "observations": [rated("7", i)]} for i in (1, 2)]
            results = list(pool.map(save, edits))
            self.assertIn(409, results)
            self.assertIn(get_draft(self.db, "walk-demo"), results)
        self.assertEqual(self.db.execute("SELECT count(*) FROM inspection_revisions").fetchone()[0], 2)
        self.assertEqual(self.db.execute("SELECT count(*) FROM inspection_observations").fetchone()[0], 2)

    def test_maple_checklist_survives_reseed_and_source_changes(self):
        seed(self.path)
        unit = json.loads(self.db.execute("SELECT body FROM demo WHERE key = 'maple-210'").fetchone()[0])
        self.source.update(unitId=unit["unitId"], items=unit["items"])
        draft = self.save(unitId=unit["unitId"], observations=[rated("1")])
        self.assertEqual(len(draft["unresolvedItemIds"]), 25)
        self.assertEqual(draft["observations"][21]["state"], "pending")
        self.assertIsNone(draft["checklist"][21]["rating"])
        self.source["items"].clear()
        seed(self.path)
        initialize(self.db)
        self.assertEqual(get_draft(self.db, "walk-demo"), draft)
        next_draft = self.save(unitId="maple-210", revision=1, operationId="op-2",
                               observations=[rated("22")])
        self.assertEqual(len(next_draft["unresolvedItemIds"]), 24)
        self.assertEqual(next_draft["checklist"], draft["checklist"])


if __name__ == "__main__":
    unittest.main()
