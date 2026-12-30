"""D5 contract and transport tests. No live endpoint or credentials required."""

from copy import deepcopy
import http.client
import json
import os
import unittest
from unittest.mock import Mock, patch

from server.suggestions import ChatModel, SuggestionError, suggest_labels


def comparison_row(key, note="Finish is thin along the walkway"):
    return {
        "itemId": key, "room": "Hall", "name": "Floor", "ageAtMoveIn": "9 years",
        "before": {"rating": 4, "note": "Light marks", "mediaIds": ["earlier"]},
        "after": {"rating": 3, "note": note, "mediaIds": ["later"]},
        "change": "worse", "finalLabel": None, "selectedForRepair": False, "suggestion": None,
    }


def answer(row):
    return {"itemId": row["itemId"], "room": row["room"], "value": "normal_wear",
            "observation": row["after"]["note"], "uncertain": False,
            "reason": "Thinning along the usual walking path suggests gradual wear."}


class SuggestionTests(unittest.TestCase):
    def setUp(self):
        self.row = comparison_row("7")
        self.other = comparison_row("8", "Latch will not catch")
        self.other.update(name="Door", room="Bedroom")
        self.snapshot = {"inspectionId": "walk", "revision": 3, "step": "review",
                         "rows": [self.row, self.other]}
        self.request = {"purpose": "label", "itemIds": ["7"], "revision": 3}
        self.load = Mock(return_value=self.snapshot)
        self.result = answer(self.row)
        self.provider = Mock(model="test-model", return_value={"revision": 3, "items": [self.result]})

    def suggest(self, **fields):
        return suggest_labels("walk", {**self.request, **fields}, load_comparison=self.load,
                              provider=self.provider)

    def test_scoped_request_and_separate_review_result(self):
        self.row["suggestion"] = {"value": "maintenance", "revision": 1}
        self.other["finalLabel"] = "damage"
        original = deepcopy(self.snapshot)
        result = self.suggest(evidenceIds=[])
        self.assertEqual(self.load.call_count, 2)
        self.load.assert_called_with("walk")
        self.provider.assert_called_once_with({"revision": 3, "items": [{
            "itemId": "7", "room": "Hall", "name": "Floor", "ageAtMoveIn": "9 years",
            "before": {"rating": 4, "note": "Light marks"},
            "after": {"rating": 3, "note": "Finish is thin along the walkway"},
        }]})
        self.assertEqual(result["suggestions"], [{
            "itemId": "7", "revision": 3, "purpose": "label", "value": "normal_wear",
            "reason": self.result["reason"], "observation": self.result["observation"],
            "evidenceIds": [], "model": "test-model", "source": "after.note",
            "beforeRating": 4, "afterRating": 3,
        }])
        self.assertEqual(result["unresolvedItemIds"], [])
        self.assertEqual(self.snapshot, original)

    def test_without_media_all_labels_and_reordered_results(self):
        self.row["before"]["mediaIds"] = []
        self.row["after"]["mediaIds"] = []
        other = answer(self.other)
        other.update(value="maintenance", reason="The latch needs adjustment.")
        self.provider.return_value["items"].insert(0, other)
        for label in ("normal_wear", "maintenance", "damage"):
            self.result["value"] = label
            result = self.suggest(itemIds=["7", "8"])
            self.assertEqual([s["itemId"] for s in result["suggestions"]], ["7", "8"])
            self.assertEqual([s["value"] for s in result["suggestions"]], [label, "maintenance"])

    def test_invalid_or_implicit_requests_never_call_model(self):
        for fields in ({"purpose": "repair"}, {"purpose": "rating"}, {"purpose": None},
                       {"revision": True}, {"revision": "3"}, {"revision": 0},
                       {"itemIds": []}, {"itemIds": ["7", "7"]}, {"itemIds": ["7", "bad"]},
                       {"itemIds": [" 7"]}, {"itemIds": [7]}, {"itemIds": "7"},
                       {"evidenceIds": ["later"]}, {"after": {"note": "client override"}},
                       {"model": "untrusted"}):
            with self.subTest(fields=fields), self.assertRaises(SuggestionError) as error:
                self.suggest(**fields)
            self.assertEqual(error.exception.status, 422)
        self.provider.assert_not_called()

    def test_only_saved_review_can_request_or_receive_suggestions(self):
        for step in ("capture", "repairs", None):
            self.load.return_value = {**self.snapshot, "step": step}
            with self.assertRaises(SuggestionError) as error:
                self.suggest()
            self.assertEqual(error.exception.status, 409)
        self.provider.assert_not_called()
        self.load.side_effect = [self.snapshot, {**self.snapshot, "step": "capture"}]
        with self.assertRaises(SuggestionError) as error:
            self.suggest()
        self.assertEqual(error.exception.status, 409)

    def test_invalid_identifiers_rejected_before_loading(self):
        for key in ("a/b", "a\nb", "a\u00a0b", "a\u202eb", "a\u200bb", "..", "file:img"):
            with self.subTest(key=key), self.assertRaises(SuggestionError):
                self.suggest(itemIds=[key])
        self.load.assert_not_called()

    def test_misconfigured_provider_rejected_before_inference(self):
        del self.provider.model
        with self.assertRaises(SuggestionError) as error:
            self.suggest()
        self.assertEqual(error.exception.status, 503)
        self.provider.assert_not_called()

    def test_non_declines_missing_scores_and_corrections_excluded(self):
        for change, before, after in (("uncomparable", None, 2), ("worse", 5, None),
                                      ("same", 3, 3), ("better", 2, 4), ("worse", 2, 4),
                                      ("worse", 4, True), ("worse", 5, 2.0), ("worse", 6, 2)):
            self.row["change"] = change
            self.row["before"]["rating"] = before
            self.row["after"]["rating"] = after
            with self.assertRaises(SuggestionError):
                self.suggest()
        self.other["finalLabel"] = "damage"
        with self.assertRaises(SuggestionError):
            self.suggest(itemIds=["8"])
        self.assertEqual(self.other["finalLabel"], "damage")
        self.provider.assert_not_called()

    def test_no_notes_abstains_even_with_good_baseline_and_scores(self):
        self.row["after"]["note"] = " "
        result = self.suggest()
        self.provider.assert_not_called()
        self.assertEqual(result["suggestions"], [])
        self.assertEqual(result["unresolvedItemIds"], ["7"])
        self.assertIn("Floor", result["unresolved"][0]["prompt"])

    def test_fallback_prompts_with_missing_metadata(self):
        self.row.update(room="", name="")
        self.row["after"]["note"] = ""
        self.assertEqual(self.suggest()["unresolved"][0]["prompt"],
                         "Describe the current condition of item 7.")
        self.row["after"]["note"] = "A scratch"
        self.assertIn("Review item 7.", self.suggest()["unresolved"][0]["prompt"])

    def test_echo_can_trim_edges_but_must_preserve_note_content(self):
        note = "  Finish is thin along the walkway\n"
        self.row["after"]["note"] = note
        self.assertEqual(self.suggest()["suggestions"][0]["observation"], note)
        self.result["observation"] = "Finish is thin"
        self.assertEqual(self.suggest()["suggestions"], [])

    def test_partial_answers_and_abstentions_preserve_other_items(self):
        for extra in ([], [{**answer(self.other), "uncertain": True, "value": None}]):
            self.provider.return_value["items"] = [self.result, *extra]
            result = self.suggest(itemIds=["8", "7"])
            self.assertEqual([s["itemId"] for s in result["suggestions"]], ["7"])
            self.assertEqual(result["unresolvedItemIds"], ["8"])
            self.assertIn("Bedroom", result["unresolved"][0]["prompt"])

    def test_verified_abstention_can_ask_for_more_evidence(self):
        self.result.update(value=None, uncertain=True, reason="Is the finish worn through?")
        result = self.suggest()
        self.assertEqual(result["suggestions"], [])
        self.assertEqual(result["unresolved"], [{"itemId": "7", "prompt": self.result["reason"]}])
        self.result["room"] = "Other room"
        self.assertNotEqual(self.suggest()["unresolved"][0]["prompt"], self.result["reason"])

    def test_symptoms_do_not_justify_an_unobserved_diagnosis(self):
        self.row["after"]["note"] = "Dark spots on the surface"
        self.result.update(observation=self.row["after"]["note"], value="maintenance",
                           reason="Mould needs inspection.")
        self.assertEqual(self.suggest()["unresolvedItemIds"], ["7"])
        self.row["after"]["note"] = "Mould confirmed by inspection"
        self.result.update(observation=self.row["after"]["note"])
        self.assertEqual(self.suggest()["suggestions"][0]["value"], "maintenance")

    def test_substrings_do_not_establish_cause(self):
        for note, reason in (("Chipped molding", "Mold needs inspection."),
                             ("Loose moulding", "Mould is visible."),
                             ("Heater stops early", "Heat caused damage."),
                             ("Railing moves", "Structural issue requires repair."),
                             ("Panel loose", "Heating system needs inspection.")):
            self.row["after"]["note"] = note
            self.result.update(observation=note, reason=reason)
            with self.subTest(reason=reason):
                self.assertEqual(self.suggest()["suggestions"], [])

    def test_uncertainty_questions_and_battery_observations_are_valid(self):
        self.result.update(reason="The depth is unclear. How deep is the mark?",
                           value=None, uncertain=True)
        self.assertEqual(self.suggest()["unresolved"][0]["prompt"], self.result["reason"])
        self.row["after"]["note"] = "Alarm stopped with the battery charged"
        self.result.update(reason="Check the alarm with the battery charged.", value="maintenance",
                           uncertain=False, observation=self.row["after"]["note"])
        self.assertEqual(len(self.suggest()["suggestions"]), 1)

    def test_unsupported_media_billing_and_blame_are_withheld(self):
        for reason in ("Bill the renter.", "The landlord is responsible.", "Cost is $100.",
                       "Deduct a fee from the security deposit.", "Send an invoice.",
                       "At fault for paying.", "The picture shows a crack.",
                       "Audio recording confirms damage."):
            self.result["reason"] = reason
            with self.subTest(reason=reason):
                self.assertEqual(self.suggest()["suggestions"], [])

    def test_invalid_support_withholds_suggestion(self):
        for fields in ({"room": "Kitchen"}, {"observation": "Invented leak"},
                       {"observation": "Light marks"}, {"evidenceIds": ["foreign"]},
                       {"uncertain": True}, {"uncertain": 0}, {"uncertain": None},
                       {"value": "unsafe"}, {"value": None}, {"reason": " "},
                       {"reason": "The tenant must pay."}, {"reason": "The photo shows damage."},
                       {"reason": "The floor was installed 1 year ago."},
                       {"reason": "The cause is unclear."}, {"reason": 1}, {"finalLabel": "damage"}):
            self.provider.return_value["items"] = [{**self.result, **fields}]
            with self.subTest(fields=fields):
                result = self.suggest()
                self.assertEqual(result["suggestions"], [])
                self.assertEqual(result["unresolvedItemIds"], ["7"])

    def test_no_config_needed_for_manual_review_or_blank_notes(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(SuggestionError) as error:
                suggest_labels("walk", self.request, load_comparison=self.load)
            self.assertEqual(error.exception.status, 503)
            self.row["after"]["note"] = ""
            result = suggest_labels("walk", self.request, load_comparison=self.load)
            self.assertEqual(result["unresolvedItemIds"], ["7"])

    def test_invalid_ids_or_malformed_envelope_reject_batch(self):
        for output in (None, {}, {"items": "invalid"}, {"revision": 3, "items": [None]},
                       {"revision": 3, "items": [answer(self.other)]},
                       {"revision": 3, "items": [self.result, self.result]},
                       {"revision": 3, "items": [{**self.result, "itemId": 7}]}):
            self.provider.return_value = output
            with self.assertRaises(SuggestionError) as error:
                self.suggest()
            self.assertEqual(error.exception.status, 502)

    def test_old_request_or_provider_revision_rejected(self):
        with self.assertRaises(SuggestionError) as stale:
            self.suggest(revision=2)
        self.assertEqual(stale.exception.status, 409)
        self.provider.assert_not_called()
        self.provider.return_value["revision"] = 2
        with self.assertRaises(SuggestionError) as stale:
            self.suggest()
        self.assertEqual(stale.exception.status, 409)

    def test_edits_during_inference_discard_response(self):
        for change in ("revision", "inspection", "rating", "note", "decision"):
            updated = deepcopy(self.snapshot)
            item = updated["rows"][0]
            if change == "revision":
                updated["revision"] += 1
            elif change == "inspection":
                updated["inspectionId"] = "different"
            elif change == "rating":
                item["after"]["rating"] = 2
            elif change == "note":
                item["after"]["note"] = "Updated observation"
            else:
                item["finalLabel"] = "damage"
            original = deepcopy(updated)
            self.load.side_effect = [self.snapshot, updated]
            with self.subTest(change=change), self.assertRaises(SuggestionError) as error:
                self.suggest()
            self.assertEqual(error.exception.status, 409)
            self.assertEqual(updated, original)


class TransportTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"INSPECTION_AI_PROVIDER": "custom",
                                      "INSPECTION_MODEL_URL": "https://model.invalid/v1/chat/completions",
                                      "INSPECTION_MODEL": "fixture"}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        transport = patch("server.suggestions.http.client.HTTPSConnection")
        self.connection = transport.start().return_value
        self.addCleanup(transport.stop)
        self.response = self.connection.getresponse.return_value
        self.response.status = 200

    def test_chat_completions_request(self):
        os.environ["INSPECTION_MODEL_API_KEY"] = "  "
        output = {"revision": 3, "items": []}
        self.response.read.return_value = json.dumps({"choices": [
            {"message": {"content": json.dumps(output)}, "finish_reason": "stop"}
        ]}).encode()
        evidence = {"revision": 3, "items": [{"itemId": "7", "note": "Text from a manager"}]}
        self.assertEqual(ChatModel()(evidence), output)
        method, path, body, headers = self.connection.request.call_args.args
        self.assertEqual((method, path), ("POST", "/v1/chat/completions"))
        self.assertNotIn("Authorization", headers)
        data = json.loads(body)
        self.assertEqual(data["model"], "fixture")
        self.assertEqual(json.loads(data["messages"][1]["content"]), evidence)
        self.connection.close.assert_called_once()

    def test_configuration_and_plaintext_remote_fail_closed(self):
        for endpoint in ("http://model.invalid/chat", "ftp://model.invalid/chat",
                         "https://model.invalid:99999", "https://model.invalid/chat?key=x"):
            os.environ["INSPECTION_MODEL_URL"] = endpoint
            with self.assertRaises(SuggestionError) as error:
                ChatModel()({})
            self.assertEqual(error.exception.status, 503)
        del os.environ["INSPECTION_MODEL"]
        with self.assertRaises(SuggestionError) as error:
            ChatModel()
        self.assertEqual(error.exception.status, 503)
        self.connection.request.assert_not_called()

    def test_oversized_evidence_never_leaves_server(self):
        with self.assertRaises(SuggestionError) as error:
            ChatModel()({"items": [{"note": "X" * 65536}]})
        self.assertEqual(error.exception.status, 413)
        self.connection.request.assert_not_called()

    def test_reject_nonfinite_numbers_in_envelope_and_model_content(self):
        for number in (float("nan"), float("inf"), float("-inf")):
            for envelope, content in ((number, 1), (1, number)):
                self.response.read.return_value = json.dumps({
                    "extra": envelope, "choices": [{"finish_reason": "stop",
                    "message": {"content": json.dumps({"extra": content})}}]
                }).encode()
                with self.assertRaises(SuggestionError) as error:
                    ChatModel()({})
                self.assertEqual(error.exception.status, 502)

    def test_provider_failures_are_sanitized(self):
        for failure in (TimeoutError("private detail"), http.client.IncompleteRead(b"private detail")):
            self.connection.request.side_effect = failure
            with self.assertRaises(SuggestionError) as error:
                ChatModel()({})
            self.assertEqual(error.exception.status, 502)
            self.assertNotIn("private detail", str(error.exception))
        self.assertEqual(self.connection.close.call_count, 2)

    def test_http_errors_truncation_duplicate_keys_and_refusal(self):
        for status, raw in ((429, b"provider info"), (302, b""), (200, b"invalid"),
                            (200, b'{"choices":[]}'), (200, b"x" * 262145),
                            (200, b'{"choices":[{"finish_reason":"length","message":{"content":"{}"}}]}'),
                            (200, b'{"choices":[{"finish_reason":"stop","message":{"refusal":"no"}}]}'),
                            (200, b'{"choices":[{"finish_reason":"stop","message":{"content":"{\\"x\\":1,\\"x\\":2}"}}]}')):
            self.response.status = status
            self.response.read.return_value = raw
            with self.assertRaises(SuggestionError) as error:
                ChatModel()({})
            self.assertEqual(error.exception.status, 502)


if __name__ == "__main__":
    unittest.main()
