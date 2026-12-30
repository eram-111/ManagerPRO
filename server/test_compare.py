"""Unit tests for server.compare. Run with python3 -m unittest server.test_compare -v."""

import copy
import json
from random import Random
import unittest
from zipfile import ZipFile

from demo.check import BASELINE, EXPECTED, WORKBOOK, rating as parse_rating, read_sheet
from server.compare import (
    CHANGES,
    LABELS,
    ComparisonError,
    compare_inspections,
    compare_ratings,
    compare_row,
    validate_label,
    validate_rating,
)
from server.seed import load as load_demo_data

ROW_KEYS = {
    "itemId",
    "room",
    "name",
    "ageAtMoveIn",
    "before",
    "after",
    "change",
    "suggestion",
    "finalLabel",
    "selectedForRepair",
}
OBS_KEYS = {"rating", "note", "mediaIds"}


def load_sample_move_out_for_test():
    """Read organizer Move-out rows strictly inside tests to verify comparison logic."""
    with ZipFile(WORKBOOK) as book:
        sheet = read_sheet(book, 3)
    return [
        {
            "itemId": item_id,
            "room": cells["B"],
            "name": cells["C"],
            "rating": parse_rating(cells.get("D")),
            "note": cells.get("E", ""),
        }
        for item_id, cells in sheet.items()
    ]


class CompareEngineTests(unittest.TestCase):
    def setUp(self):
        self.baseline_doc = json.loads(BASELINE.read_text(encoding="utf-8"))
        self.sample_baseline = self.baseline_doc["items"]
        self.sample_move_out = load_sample_move_out_for_test()

    def test_compare_ratings_matrix(self):
        values = [None, 1, 2, 3, 4, 5]
        for start in values:
            for end in values:
                result = compare_ratings(start, end)
                self.assertIn(result, CHANGES)
                if start is None or end is None:
                    self.assertEqual(result, "uncomparable")
                elif end < start:
                    self.assertEqual(result, "worse")
                elif end > start:
                    self.assertEqual(result, "better")
                else:
                    self.assertEqual(result, "same")

    def test_contract_row_shape(self):
        baseline = [
            {
                "itemId": "7",
                "room": "Hall",
                "name": "Trim",
                "ageAtMoveIn": "8 years",
                "rating": 4,
                "note": "Light marks",
            }
        ]
        observations = [
            {
                "itemId": "7",
                "state": "rated",
                "rating": 3,
                "note": "Surface is scuffed",
                "mediaIds": ["photo-demo"],
                "finalLabel": None,
            }
        ]
        result = compare_inspections(baseline, observations)
        self.assertEqual(len(result["rows"]), 1)
        row = result["rows"][0]
        self.assertEqual(
            row,
            {
                "itemId": "7",
                "room": "Hall",
                "name": "Trim",
                "ageAtMoveIn": "8 years",
                "before": {"rating": 4, "note": "Light marks", "mediaIds": []},
                "after": {"rating": 3, "note": "Surface is scuffed", "mediaIds": ["photo-demo"]},
                "change": "worse",
                "suggestion": None,
                "finalLabel": None,
                "selectedForRepair": False,
            },
        )
        self.assertEqual(set(row.keys()), ROW_KEYS)
        self.assertEqual(set(row["before"].keys()), OBS_KEYS)
        self.assertEqual(set(row["after"].keys()), OBS_KEYS)

    def test_sample_workbook_checks(self):
        result = compare_inspections(self.sample_baseline, self.sample_move_out)
        rows = result["rows"]
        summary = result["summary"]
        by_id = {row["itemId"]: row for row in rows}

        self.assertEqual([row["itemId"] for row in rows], [item["itemId"] for item in self.sample_baseline])
        self.assertEqual(summary["totalItems"], 26)
        self.assertEqual(summary["changedCount"], 19)
        self.assertEqual(summary["counts"], EXPECTED)
        self.assertEqual(len(summary["unresolvedDeclineItemIds"]), 18)
        self.assertEqual(summary["missingBaselineItemIds"], ["22"])
        self.assertEqual(summary["notInspectedItemIds"], ["26"])
        self.assertEqual(summary["pendingItemIds"], [])
        self.assertEqual(summary["unratedCurrentItemIds"], ["26"])
        self.assertEqual(summary["newItemIds"], [])
        self.assertEqual(summary["staleSuggestionItemIds"], [])

        # Unsafe ratings remain 1 and worse.
        for unsafe_id in ("3", "25"):
            self.assertEqual(by_id[unsafe_id]["change"], "worse")
            self.assertEqual(by_id[unsafe_id]["after"]["rating"], 1)

        # Item 12 dishwasher improves from 2 to 5 (change without label).
        self.assertEqual(by_id["12"]["change"], "better")
        self.assertEqual((by_id["12"]["before"]["rating"], by_id["12"]["after"]["rating"]), (2, 5))

        # Item 16 sink keeps its note despite equal 4 -> 4 scores.
        self.assertEqual(by_id["16"]["change"], "same")
        self.assertEqual(by_id["16"]["after"]["note"], "New chip on the edge of the sink, 1 cm")

        # Item 22 missing baseline is uncomparable and not counted as unrated current.
        self.assertEqual(by_id["22"]["change"], "uncomparable")
        self.assertIsNone(by_id["22"]["before"]["rating"])
        self.assertEqual(by_id["22"]["after"]["rating"], 3)

        # Item 26 snow-covered balcony floor stays uncomparable and unrated.
        self.assertEqual(by_id["26"]["change"], "uncomparable")
        self.assertEqual(by_id["26"]["before"]["rating"], 4)
        self.assertIsNone(by_id["26"]["after"]["rating"])
        self.assertEqual(by_id["26"]["after"]["note"], "Covered in snow, not checked")

    def test_reordered_observations_preserve_baseline_order(self):
        expected = compare_inspections(self.sample_baseline, self.sample_move_out)

        reversed_obs = list(reversed(self.sample_move_out))
        self.assertEqual(compare_inspections(self.sample_baseline, reversed_obs), expected)

        shuffled_obs = list(self.sample_move_out)
        Random(42).shuffle(shuffled_obs)
        self.assertEqual(compare_inspections(self.sample_baseline, shuffled_obs), expected)

    def test_joins_on_item_id_even_if_display_name_changes(self):
        baseline = [
            {
                "itemId": "10",
                "room": "Kitchen",
                "name": "Fridge and stove",
                "ageAtMoveIn": "4 years",
                "rating": 5,
                "note": "Clean",
            }
        ]
        observations = [
            {
                "itemId": "10",
                "room": "Kitchen",
                "name": "Appliances (stove/fridge)",
                "rating": 4,
                "note": "Door seal worn",
                "mediaIds": [],
            }
        ]
        result = compare_inspections(baseline, observations)
        self.assertEqual(result["rows"][0]["name"], "Fridge and stove")
        self.assertEqual(result["rows"][0]["change"], "worse")

    def test_new_items_and_variable_checklist_lengths(self):
        baseline = [
            {"itemId": "a1", "room": "Hall", "name": "Light", "ageAtMoveIn": "3 years", "rating": 4, "note": ""},
            {"itemId": "a2", "room": "Hall", "name": "Door", "ageAtMoveIn": "3 years", "rating": 4, "note": ""},
        ]
        observations = [
            {
                "itemId": "a3",
                "room": "Hall",
                "name": "Smart keypad",
                "ageAtMoveIn": "1 year",
                "state": "rated",
                "rating": 5,
                "note": "Added after move-in",
                "mediaIds": ["p-new"],
            },
            {"itemId": "a2", "state": "rated", "rating": 4, "note": "Minor scuff", "mediaIds": ["p-a2"]},
            {
                "itemId": "a4",
                "room": "Patio",
                "name": "Planter box",
                "state": "not_inspected",
                "rating": None,
                "note": "Covered by tarp",
                "mediaIds": [],
            },
        ]
        result = compare_inspections(baseline, observations)
        rows = result["rows"]
        self.assertEqual([r["itemId"] for r in rows], ["a1", "a2", "a3", "a4"])
        self.assertEqual(result["summary"]["totalItems"], 4)
        self.assertEqual(result["summary"]["newItemIds"], ["a3", "a4"])
        self.assertEqual(result["summary"]["missingBaselineItemIds"], ["a3", "a4"])
        self.assertEqual(result["summary"]["pendingItemIds"], ["a1"])
        self.assertEqual(result["summary"]["notInspectedItemIds"], ["a4"])
        self.assertEqual(result["summary"]["unratedCurrentItemIds"], ["a1", "a4"])
        self.assertEqual(result["summary"]["counts"], {"worse": 0, "better": 0, "same": 1, "uncomparable": 3})
        self.assertEqual(rows[0]["after"], {"rating": None, "note": "", "mediaIds": []})
        self.assertEqual(rows[1]["after"]["note"], "Minor scuff")
        self.assertEqual(rows[1]["after"]["mediaIds"], ["p-a2"])
        self.assertEqual(rows[2]["before"], {"rating": None, "note": "", "mediaIds": []})
        self.assertEqual(rows[2]["name"], "Smart keypad")
        self.assertEqual(rows[2]["ageAtMoveIn"], "1 year")

    def test_empty_baseline_for_move_in(self):
        observations = [
            {"itemId": "1", "room": "Entry", "name": "Door", "state": "rated", "rating": 5, "note": ""},
            {"itemId": "2", "room": "Entry", "name": "Walls", "state": "not_inspected", "rating": None, "note": "Boxes"},
        ]
        result = compare_inspections([], observations)
        self.assertEqual(result["summary"]["counts"]["uncomparable"], 2)
        self.assertEqual(result["summary"]["changedCount"], 0)
        self.assertEqual(result["summary"]["newItemIds"], ["1", "2"])
        self.assertEqual(result["summary"]["notInspectedItemIds"], ["2"])
        self.assertEqual(result["summary"]["unresolvedDeclineItemIds"], [])

    def test_equal_scores_preserve_notes_and_media_on_both_sides(self):
        baseline = [
            {
                "itemId": "16",
                "room": "Bathroom",
                "name": "Sink and mirror",
                "ageAtMoveIn": "10 years",
                "rating": 4,
                "note": "No chip",
                "mediaIds": ["in-16"],
            }
        ]
        observations = [
            {
                "itemId": "16",
                "state": "rated",
                "rating": 4,
                "note": "New chip on the edge of the sink, 1 cm",
                "mediaIds": ["out-16", "out-16-close"],
            }
        ]
        row = compare_inspections(baseline, observations)["rows"][0]
        self.assertEqual(row["change"], "same")
        self.assertEqual(row["before"]["note"], "No chip")
        self.assertEqual(row["before"]["mediaIds"], ["in-16"])
        self.assertEqual(row["after"]["note"], "New chip on the edge of the sink, 1 cm")
        self.assertEqual(row["after"]["mediaIds"], ["out-16", "out-16-close"])

    def test_suggestions_never_override_final_label_and_human_override_works(self):
        baseline = [
            {"itemId": "5", "room": "Living room", "name": "Walls", "ageAtMoveIn": "Painted", "rating": 5, "note": ""},
            {"itemId": "15", "room": "Bathroom", "name": "Ceiling", "ageAtMoveIn": "10 years", "rating": 4, "note": ""},
            {"itemId": "19", "room": "Bedroom", "name": "Carpet", "ageAtMoveIn": "9 years", "rating": 3, "note": ""},
        ]
        observations = [
            {"itemId": "5", "state": "rated", "rating": 4, "note": "Six small nail holes", "finalLabel": "damage"},
            {"itemId": "15", "state": "rated", "rating": 2, "note": "Water stain from above",
             "mediaIds": ["p-15"], "finalLabel": None},
            {"itemId": "19", "state": "rated", "rating": 2, "note": "Worn thin along walkway", "finalLabel": None},
        ]
        suggestions = [
            {
                "itemId": "5",
                "value": "normal_wear",
                "reason": "Small picture nail holes are typical wear",
                "evidenceIds": [],
                "revision": 3,
                "source": "ai",
            },
            {
                "itemId": "15",
                "value": "maintenance",
                "reason": "Leak reported from unit above",
                "evidenceIds": ["p-15"],
                "revision": 3,
                "source": "ai",
            },
            {
                "itemId": "19",
                "value": None,
                "reason": "Need close-up photo to confirm walkway wear",
                "evidenceIds": [],
                "revision": 3,
                "source": "ai",
            },
        ]
        result = compare_inspections(
            baseline,
            observations,
            suggestions=suggestions,
            current_revision=3,
        )
        by_id = {row["itemId"]: row for row in result["rows"]}

        # Human override preserved alongside original AI suggestion.
        self.assertEqual(by_id["5"]["suggestion"]["value"], "normal_wear")
        self.assertEqual(by_id["5"]["suggestion"]["stale"], False)
        self.assertEqual(by_id["5"]["finalLabel"], "damage")

        # Unreviewed suggestion is NEVER substituted into finalLabel.
        self.assertEqual(by_id["15"]["suggestion"]["value"], "maintenance")
        self.assertIsNone(by_id["15"]["finalLabel"])

        # Abstention stays valid and unresolved until manager chooses a label.
        self.assertIsNone(by_id["19"]["suggestion"]["value"])
        self.assertIsNone(by_id["19"]["finalLabel"])

        self.assertEqual(result["summary"]["unresolvedDeclineItemIds"], ["15", "19"])
        self.assertEqual(result["summary"]["staleSuggestionItemIds"], [])

    def test_suggestions_mapping_and_stale_detection(self):
        baseline = [
            {"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4, "note": ""},
            {"itemId": "2", "room": "Hall", "name": "Door", "rating": 4, "note": ""},
        ]
        observations = [
            {"itemId": "1", "state": "rated", "rating": 2, "note": "Updated note"},
            {"itemId": "2", "state": "rated", "rating": 4, "note": "Corrected score"},
        ]
        suggestions = {
            "1": {
                "itemId": "1",
                "value": "damage",
                "reason": "Older revision suggestion",
                "evidenceIds": [],
                "revision": 2,
            },
            "2": {
                "itemId": "2",
                "value": "damage",
                "reason": "Produced when item was rated 2",
                "evidenceIds": [],
                "revision": 2,
                "beforeRating": 4,
                "afterRating": 2,
            },
        }
        result = compare_inspections(baseline, observations, suggestions=suggestions, current_revision=4)
        by_id = {row["itemId"]: row for row in result["rows"]}

        self.assertTrue(by_id["1"]["suggestion"]["stale"])
        self.assertEqual(by_id["1"]["suggestion"]["staleReasons"], ["revision_mismatch"])
        self.assertIsNone(by_id["1"]["finalLabel"])

        self.assertTrue(by_id["2"]["suggestion"]["stale"])
        self.assertEqual(
            by_id["2"]["suggestion"]["staleReasons"],
            ["revision_mismatch", "rating_changed", "not_worse"],
        )
        self.assertEqual(by_id["2"]["change"], "same")
        self.assertIsNone(by_id["2"]["finalLabel"])

        self.assertEqual(result["summary"]["staleSuggestionItemIds"], ["1", "2"])
        self.assertEqual(result["summary"]["unresolvedDeclineItemIds"], ["1"])

    def test_stale_suggestion_detected_from_rating_change_without_revision(self):
        baseline = [{"itemId": "2", "room": "Hall", "name": "Door", "rating": 4, "note": ""}]
        observations = [{"itemId": "2", "state": "rated", "rating": 5, "note": "Replaced"}]
        suggestions = [
            {"itemId": "2", "value": "maintenance", "reason": "Old rating", "beforeRating": 4, "afterRating": 2}
        ]
        result = compare_inspections(baseline, observations, suggestions=suggestions)
        row = result["rows"][0]
        self.assertEqual(row["change"], "better")
        self.assertTrue(row["suggestion"]["stale"])
        self.assertEqual(row["suggestion"]["staleReasons"], ["rating_changed", "not_worse"])
        self.assertEqual(result["summary"]["staleSuggestionItemIds"], ["2"])

    def test_selected_for_repair_from_param_and_observation(self):
        baseline = [
            {"itemId": "1", "room": "Entry", "name": "Lock", "rating": 5, "note": ""},
            {"itemId": "2", "room": "Entry", "name": "Alarm", "rating": 5, "note": ""},
        ]
        observations = [
            {"itemId": "1", "state": "rated", "rating": 5, "note": "", "selectedForRepair": True},
            {"itemId": "2", "state": "rated", "rating": 1, "note": "Missing", "selectedForRepair": False},
        ]
        from_obs = compare_inspections(baseline, observations)
        self.assertEqual(from_obs["summary"]["selectedForRepairItemIds"], ["1"])
        self.assertTrue(from_obs["rows"][0]["selectedForRepair"])
        self.assertFalse(from_obs["rows"][1]["selectedForRepair"])

        from_param = compare_inspections(baseline, observations, selected_for_repair={"2"})
        self.assertEqual(from_param["summary"]["selectedForRepairItemIds"], ["2"])
        self.assertFalse(from_param["rows"][0]["selectedForRepair"])
        self.assertTrue(from_param["rows"][1]["selectedForRepair"])

        cleared = compare_inspections(baseline, observations, selected_for_repair=[])
        self.assertEqual(cleared["summary"]["selectedForRepairItemIds"], [])
        self.assertFalse(cleared["rows"][0]["selectedForRepair"])
        self.assertFalse(cleared["rows"][1]["selectedForRepair"])

    def test_all_labels_allowed_only_on_worse(self):
        for label in LABELS:
            self.assertEqual(validate_label(label, change="worse"), label)
            for other in ("better", "same", "uncomparable"):
                with self.assertRaises(ComparisonError):
                    validate_label(label, change=other)
        with self.assertRaises(ComparisonError):
            validate_label("tenant_fault", change="worse")

        # Non-stale label suggestion on non-worse item is rejected.
        baseline = [{"itemId": "12", "room": "Kitchen", "name": "Dishwasher", "rating": 2, "note": ""}]
        observations = [{"itemId": "12", "state": "rated", "rating": 5, "note": "Replaced"}]
        with self.assertRaises(ComparisonError):
            compare_inspections(
                baseline,
                observations,
                suggestions=[{"itemId": "12", "value": "maintenance", "reason": "Wrong", "revision": 1}],
                current_revision=1,
            )

        # Abstention (value=None) on non-worse item is allowed.
        abstention = compare_inspections(
            baseline,
            observations,
            suggestions=[{"itemId": "12", "value": None, "reason": "No label needed", "revision": 1}],
            current_revision=1,
        )
        self.assertIsNone(abstention["rows"][0]["suggestion"]["value"])
        self.assertFalse(abstention["rows"][0]["suggestion"]["stale"])

    def test_validation_errors(self):
        for bad_rating in (0, 6, -1, True, False, "3", 3.0, ""):
            with self.assertRaises(ComparisonError) as ctx:
                validate_rating(bad_rating, item_id="1")
            payload = ctx.exception.to_dict()
            self.assertEqual(payload["itemId"], "1")
            self.assertIn("error", payload)

        # Duplicate baseline or observation IDs.
        dup_item = {"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4, "note": ""}
        with self.assertRaises(ComparisonError):
            compare_inspections([dup_item, dup_item], [])
        with self.assertRaises(ComparisonError):
            compare_inspections([dup_item], [dup_item, dup_item])

        # Invalid item IDs (including surrounding whitespace).
        for bad_id in (None, "", "   ", " 1", "1 ", 1, True, "a b", "a\nb", "a/b",
                       "a\u00a0b", "a\u200bb", "a\u202eb", "..", "file:a"):
            with self.assertRaises(ComparisonError):
                compare_inspections([{"itemId": bad_id, "rating": 4}], [])

        # Wrong room mismatch.
        with self.assertRaises(ComparisonError) as ctx:
            compare_inspections(
                [{"itemId": "1", "room": "Entrance", "name": "Door", "rating": 5, "note": ""}],
                [{"itemId": "1", "room": "Kitchen", "rating": 3, "note": "Scratch"}],
            )
        self.assertEqual(ctx.exception.field, "room")

        # Unknown itemId in suggestions or selected_for_repair.
        with self.assertRaises(ComparisonError):
            compare_inspections([dup_item], [], suggestions=[{"itemId": "99", "value": "damage", "reason": "Bad ID"}])
        with self.assertRaises(ComparisonError):
            compare_inspections([dup_item], [], selected_for_repair=["99"])

        # Mismatched dict key vs suggestion itemId.
        with self.assertRaises(ComparisonError):
            compare_inspections(
                [dup_item],
                [],
                suggestions={"1": {"itemId": "2", "value": None, "reason": ""}},
            )

        # State and rating inconsistencies.
        bad_observations = [
            {"itemId": "1", "state": "invalid", "rating": 4},
            {"itemId": "1", "state": "rated", "rating": None},
            {"itemId": "1", "state": "pending", "rating": 3},
            {"itemId": "1", "state": "not_inspected", "rating": 2, "note": "Blocked"},
            {"itemId": "1", "state": "not_inspected", "rating": None, "note": "   "},
        ]
        for bad_obs in bad_observations:
            with self.assertRaises(ComparisonError):
                compare_inspections([dup_item], [bad_obs])

        # Media ID validation: reject paths, relative paths, URLs, dot segments, control chars, any whitespace, duplicates, bare strings, blanks.
        for bad_media in (
            "photo-1",
            ["file:///tmp/a.jpg"],
            ["https://example.invalid/a.jpg"],
            ["ftp://example.invalid/a.jpg"],
            ["data:image/png;base64,abc"],
            ["blob:abc"],
            ["file:a"], ["HTTPS:a"], ["content:a"], ["tel:123"], ["mailto:a"],
            ["x\u200by"], ["x\u202ey"],
            ["javascript:void(0)"],
            ["/abs/a.jpg"],
            ["photos/a.jpg"],
            ["a\\b"],
            ["."],
            [".."],
            ["photo\n1"],
            ["photo\t1"],
            ["photo\x001"],
            ["photo 1"],
            ["photo\u00a01"],
            [" photo-1"],
            ["photo-1 "],
            [" "],
            ["dup-1", "dup-1"],
        ):
            with self.assertRaises(ComparisonError):
                compare_inspections([dup_item], [{"itemId": "1", "rating": 3, "mediaIds": bad_media}])

        # Reject duplicate IDs on baseline mediaIds and suggestion evidenceIds as well.
        with self.assertRaises(ComparisonError) as ctx:
            compare_inspections([{**dup_item, "mediaIds": ["in-1", "in-1"]}], [])
        self.assertEqual(ctx.exception.field, "before.mediaIds")
        with self.assertRaises(ComparisonError) as ctx:
            compare_inspections(
                [dup_item],
                [{"itemId": "1", "rating": 2, "note": "Scratch"}],
                suggestions=[
                    {
                        "itemId": "1",
                        "value": "damage",
                        "reason": "Scratch visible",
                        "evidenceIds": ["ev-1", "ev-1"],
                        "revision": 1,
                    }
                ],
                current_revision=1,
            )
        self.assertEqual(ctx.exception.field, "suggestion.evidenceIds")

        # Invalid container / bool / revision types.
        with self.assertRaises(ComparisonError):
            compare_inspections({"1": dup_item}, [])
        with self.assertRaises(ComparisonError):
            compare_inspections([dup_item], [], selected_for_repair="1")
        with self.assertRaises(ComparisonError):
            compare_inspections([dup_item], [{"itemId": "1", "rating": 3, "selectedForRepair": "yes"}])
        for bad_rev in (-1, True, "3", 1.5):
            with self.assertRaises(ComparisonError):
                compare_inspections([dup_item], [], current_revision=bad_rev)

    def test_current_evidence_is_scoped_to_the_item_and_stale_history_survives(self):
        baseline = [{"itemId": "1", "rating": 4, "mediaIds": ["prior"]},
                    {"itemId": "2", "rating": 3, "mediaIds": ["foreign"]}]
        observations = [{"itemId": "1", "rating": 2, "mediaIds": ["current"]}]
        suggestion = {"itemId": "1", "value": "damage", "reason": "Broken",
                      "revision": 2, "evidenceIds": ["prior", "current"]}
        result = compare_inspections(baseline, observations, suggestions=[suggestion], current_revision=2)
        self.assertFalse(result["rows"][0]["suggestion"]["stale"])
        suggestion["evidenceIds"] = ["foreign"]
        with self.assertRaises(ComparisonError) as error:
            compare_inspections(baseline, observations, suggestions=[suggestion], current_revision=2)
        self.assertEqual(error.exception.field, "suggestion.evidenceIds")
        suggestion["evidenceIds"] = ["removed"]
        history = compare_inspections(baseline, observations, suggestions=[suggestion], current_revision=3)
        self.assertTrue(history["rows"][0]["suggestion"]["stale"])

    def test_nonfinite_provider_metadata_rejected(self):
        for value in (float("nan"), float("inf"), float("-inf")):
            with self.subTest(value=value), self.assertRaises(ComparisonError):
                compare_row({"itemId": "7", "rating": 5}, {"itemId": "7", "rating": 3},
                            suggestion={"value": "damage", "reason": "Hole",
                                        "details": {"confidence": value}})

    def test_unversioned_and_premarked_stale_suggestions_stay_stale(self):
        baseline = [
            {"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4, "note": ""},
            {"itemId": "2", "room": "Hall", "name": "Door", "rating": 4, "note": ""},
            {"itemId": "3", "room": "Hall", "name": "Trim", "rating": 4, "note": ""},
        ]
        observations = [
            {"itemId": "1", "state": "rated", "rating": 2, "note": "Scuffed"},
            {"itemId": "2", "state": "rated", "rating": 2, "note": "Dent"},
            {"itemId": "3", "state": "rated", "rating": 4, "note": "Repainted"},
        ]
        suggestions = [
            {"itemId": "1", "value": "damage", "reason": "No revision attached", "evidenceIds": []},
            {"itemId": "2", "value": "damage", "reason": "", "evidenceIds": [], "revision": 3, "stale": True},
            {
                "itemId": "3",
                "value": "damage",
                "reason": "Pre-flagged stale",
                "evidenceIds": [],
                "revision": 3,
                "stale": True,
                "staleReasons": [" evidence_changed ", "evidence_changed"],
            },
        ]
        result = compare_inspections(baseline, observations, suggestions=suggestions, current_revision=3)
        by_id = {row["itemId"]: row for row in result["rows"]}

        self.assertTrue(by_id["1"]["suggestion"]["stale"])
        self.assertEqual(by_id["1"]["suggestion"]["staleReasons"], ["revision_missing"])
        self.assertTrue(by_id["2"]["suggestion"]["stale"])
        self.assertEqual(by_id["2"]["suggestion"]["staleReasons"], ["marked_stale"])
        self.assertTrue(by_id["3"]["suggestion"]["stale"])
        self.assertEqual(by_id["3"]["suggestion"]["staleReasons"], ["evidence_changed", "not_worse"])
        self.assertEqual(result["summary"]["staleSuggestionItemIds"], ["1", "2", "3"])

        # Sparse mapping with None means no suggestion for known item; unknown ID still rejected.
        sparse = compare_inspections(
            [baseline[0]],
            [observations[0]],
            suggestions={"1": None},
            current_revision=3,
        )
        self.assertIsNone(sparse["rows"][0]["suggestion"])
        with self.assertRaises(ComparisonError):
            compare_inspections([baseline[0]], [observations[0]], suggestions={"99": None})

        # Non-stale label suggestion requires a non-empty reason.
        for bad_reason in ("", "   "):
            with self.assertRaises(ComparisonError) as ctx:
                compare_inspections(
                    [baseline[0]],
                    [observations[0]],
                    suggestions=[{"itemId": "1", "value": "maintenance", "reason": bad_reason, "revision": 3}],
                    current_revision=3,
                )
            self.assertEqual(ctx.exception.field, "suggestion.reason")

        with self.assertRaises(ComparisonError):
            compare_inspections(
                [baseline[0]],
                [observations[0]],
                suggestions=[{"itemId": "1", "value": "damage", "reason": "Bad flag", "stale": "yes"}],
            )

    def test_b1_draft_snapshot_shapes_interoperate(self):
        # Move-out draft shape emitted by server/inspections.py (extra observationDate allowed).
        move_out_checklist = [
            {"itemId": "1", "room": "Entry", "name": "Door", "ageAtMoveIn": "2 years", "rating": 5, "note": "", "mediaIds": ["in-1"]},
            {"itemId": "2", "room": "Entry", "name": "Walls", "ageAtMoveIn": "Fresh", "rating": None, "note": "Blocked", "mediaIds": []},
        ]
        move_out_obs = [
            {
                "itemId": "1",
                "state": "rated",
                "rating": 3,
                "note": "Deep scratch",
                "mediaIds": ["out-1"],
                "finalLabel": "damage",
                "observationDate": "2026-12-15",
            },
            {
                "itemId": "2",
                "state": "not_inspected",
                "rating": None,
                "note": "Still blocked",
                "mediaIds": [],
                "finalLabel": None,
                "observationDate": "2026-12-15",
            },
        ]
        out = compare_inspections(move_out_checklist, move_out_obs)
        self.assertEqual(out["summary"]["counts"], {"worse": 1, "better": 0, "same": 0, "uncomparable": 1})
        self.assertEqual(out["summary"]["unresolvedDeclineItemIds"], [])
        self.assertEqual(out["summary"]["missingBaselineItemIds"], ["2"])
        self.assertEqual(out["summary"]["notInspectedItemIds"], ["2"])
        self.assertEqual(set(out["rows"][0]["after"].keys()), OBS_KEYS)

        # Move-in draft checklist omits historical rating/note/mediaIds.
        move_in_checklist = [{"itemId": "1", "room": "Entry", "name": "Door", "ageAtMoveIn": "2 years"}]
        move_in_obs = [
            {
                "itemId": "1",
                "state": "rated",
                "rating": 5,
                "note": "Clean",
                "mediaIds": [],
                "finalLabel": None,
                "observationDate": "2024-09-01",
            }
        ]
        mi = compare_inspections(move_in_checklist, move_in_obs)
        self.assertEqual(mi["summary"]["counts"], {"worse": 0, "better": 0, "same": 0, "uncomparable": 1})
        self.assertEqual(mi["summary"]["newItemIds"], [])
        self.assertEqual(mi["summary"]["unratedCurrentItemIds"], [])

    def test_inputs_are_not_mutated(self):
        baseline = [{"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4, "note": "", "mediaIds": ["in-1"]}]
        observations = [{"itemId": "1", "state": "rated", "rating": 2, "note": "Dent", "mediaIds": ["out-1"]}]
        suggestions = [
            {
                "itemId": "1",
                "value": "damage",
                "reason": "Hole",
                "evidenceIds": ["out-1"],
                "revision": 1,
                "details": {"source": "model-a"},
            }
        ]
        before_snap = copy.deepcopy((baseline, observations, suggestions))

        result = compare_inspections(baseline, observations, suggestions=suggestions, current_revision=2)
        result["rows"][0]["before"]["mediaIds"].append("mutated")
        result["rows"][0]["after"]["mediaIds"].append("mutated")
        result["rows"][0]["suggestion"]["evidenceIds"].append("mutated")
        result["rows"][0]["suggestion"]["details"]["source"] = "tampered"

        self.assertEqual((baseline, observations, suggestions), before_snap)

    def test_compare_row_direct(self):
        with self.assertRaises(ComparisonError):
            compare_row(None, None)
        with self.assertRaises(ComparisonError):
            compare_row(
                {"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4},
                {"itemId": "2", "rating": 3},
            )
        row, meta = compare_row(
            None,
            {"itemId": "x1", "room": "Balcony", "name": "Hook", "rating": 4, "note": "Added"},
        )
        self.assertEqual(row["change"], "uncomparable")
        self.assertTrue(meta["isNew"])
        self.assertEqual(meta["afterState"], "rated")

    def test_generated_portfolio_moved_out_units(self):
        data = load_demo_data()
        moved_out = [unit for unit in data["units"] if unit["stage"] == "Moved out"]
        self.assertEqual(len(moved_out), 96)
        for unit in moved_out:
            baseline = [
                {k: v for k, v in item.items() if k != "moveOut"}
                for item in unit["items"]
            ]
            observations = [
                {
                    "itemId": item["itemId"],
                    "rating": item["moveOut"]["rating"],
                    "note": item["moveOut"]["note"],
                }
                for item in unit["items"]
            ]
            result = compare_inspections(baseline, observations)
            summary = result["summary"]
            self.assertEqual(summary["totalItems"], 26)
            self.assertEqual(sum(summary["counts"].values()), 26)
            self.assertEqual(summary["pendingItemIds"], [])
            self.assertEqual(summary["newItemIds"], [])
            self.assertEqual(len(summary["unresolvedDeclineItemIds"]), summary["counts"]["worse"])
            # Every blank move-out score is tracked as not inspected and uncomparable.
            for row in result["rows"]:
                if row["after"]["rating"] is None:
                    self.assertEqual(row["change"], "uncomparable")
                    self.assertIn(row["itemId"], summary["notInspectedItemIds"])


if __name__ == "__main__":
    unittest.main()
