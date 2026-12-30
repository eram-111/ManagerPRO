"""HTTP integration checks using only temporary storage and fictional data."""

from base64 import b64encode
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from urllib.parse import quote
from zipfile import ZipFile

from openpyxl import load_workbook

from demo.check import EXPECTED, WORKBOOK, rating, read_sheet
from server import mail
from server.api import _load_settings, create_app
from server.seed import ROOT, seed
from server.suggestions import SuggestionError
from server.test_media import fake_wav


def draft(unit, observations, revision=0, **changes):
    return {
        "unitId": unit["unitId"], "tenancyId": unit["tenancyId"], "baselineId": unit["baselineId"],
        "inspectionId": unit["inspectionId"], "kind": unit["inspectionKind"],
        "operationId": f"op-{unit['unitId']}-{revision}", "revision": revision,
        "step": "review", "observations": observations, **changes,
    }


def rated(key, value=5, **changes):
    return {"itemId": key, "state": "rated", "rating": value, **changes}


def model_response(request):
    return {"revision": request["revision"], "items": [
        {"itemId": row["itemId"], "room": row["room"], "observation": row["after"]["note"],
         "value": "normal_wear", "reason": "Surface scuffing suggests everyday use.", "uncertain": False}
        for row in request["items"]
    ]}


class ApiTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "test.sqlite"
        self.restart()
        self.unit = self.api.get("/v1/units/maple-210").json
        self.route = "/v1/inspections/" + quote(self.unit["inspectionId"], safe="")
        self.owner = {k: self.unit[k] for k in ("unitId", "tenancyId", "inspectionId")}
        self.label_request = {"revision": 1, "purpose": "label", "itemIds": ["2"], "evidenceIds": []}
        self.report_request = {"revision": 1, "observationDate": self.unit["moveOutDate"]}

    def restart(self, **kwargs):
        app = create_app(self.path, **kwargs)
        app.testing = True
        self.api = app.test_client()

    def check(self, response, status=200):
        self.assertEqual(response.status_code, status, response.get_data()[:350])
        self.assertTrue(response.is_json)
        if status >= 400:
            self.assertIsInstance(response.json["error"], str)
        return response.json

    def upload(self, key, data, meta, mime="image/jpeg"):
        headers = {"X-Media-Metadata": quote(json.dumps(meta), safe="")}
        return self.api.put("/v1/media/" + key, data=data, headers=headers, content_type=mime)

    def save(self, observations, revision=0, **changes):
        return self.api.put(self.route, json=draft(self.unit, observations, revision, **changes))

    def test_root_env_is_optional_and_never_overrides_process_settings(self):
        with patch("server.api.ROOT", self.path.parent), patch.dict(os.environ, {"INSPECTION_PORT": "8100"}, clear=True):
            self.assertEqual(_load_settings(), {})
            (self.path.parent / ".env").write_text(
                'INSPECTION_BUILDING_ZONES={"Maple Court":"America/Toronto"}\n'
                'INSPECTION_PORT=8001\nINSPECTION_MODEL=local-example\n', encoding="utf-8")
            self.assertEqual(_load_settings(), {"Maple Court": "America/Toronto"})
            self.assertEqual(os.environ["INSPECTION_PORT"], "8100")
            self.assertEqual(os.environ["INSPECTION_MODEL"], "local-example")

    def test_shared_contract_examples(self):
        text = (ROOT / "shared/README.md").read_text(encoding="utf-8")
        examples = re.findall(r"```json\n(.*?)\n```", text, re.DOTALL)
        (
            identity,
            body,
            row,
            request,
            response,
            metadata,
            export,
            finish_example,
            contractor_example,
            task_example,
        ) = map(json.loads, examples)
        unit = self.check(self.api.get("/v1/units/" + identity["unitId"]))
        self.assertEqual(identity, {field: unit[field] for field in identity})
        route = "/v1/inspections/" + quote(identity["inspectionId"], safe="")
        saved = self.check(self.api.put(route, json=body))
        self.assertEqual(saved, self.check(self.api.get(route)))
        self.assertEqual(row, self.check(self.api.get(route + "/comparison"))["rows"][1])
        provider = Mock(model="test", side_effect=model_response)
        with patch("server.suggestions.ChatModel", return_value=provider):
            self.assertEqual(response, self.check(self.api.post(route + "/suggestions", json=request)))
        receipt = self.check(self.upload("demo-wav", fake_wav(), metadata, "audio/wav"))
        self.assertEqual(receipt["sha256"], metadata["checksum"])
        edits = [rated(key) for key in saved["unresolvedItemIds"]]
        edits.append({"itemId": "2", "finalLabel": "damage", "mediaIds": [receipt["mediaId"]]})
        self.check(self.api.put(route, json=draft(unit, edits, saved["revision"])))
        result = self.check(self.api.post(route + "/reports", json=export), 201)
        self.assertEqual(result["metadata"]["revision"], export["revision"])
        self.assertEqual(result["metadata"]["observationDate"], export["observationDate"])
        self.assertEqual(self.api.get(result["downloadPath"]).status_code, 200)
        # Advance to repairs (revision 3) and execute the finish, contractor and task examples.
        self.check(self.api.put(route, json=draft(unit, [], 2, step="repairs")))
        finished = self.check(self.api.post(route + "/finish", json=finish_example))
        self.assertIsNotNone(finished["workOrderId"])
        created_c = self.check(self.api.post("/v1/contractors", json=contractor_example), 201)
        self.assertEqual(created_c["contractorId"], contractor_example["contractorId"])
        saved_task = self.check(
            self.api.put("/v1/tasks/" + task_example["task"]["taskId"], json=task_example)
        )
        self.assertEqual(saved_task["task"]["taskId"], task_example["task"]["taskId"])

    def test_partial_save_lost_acknowledgement_history_and_reseed(self):
        pending = {"itemId": "1", "state": "not_inspected", "rating": None,
                   "observationDate": "2026-12-15", "note": "Access blocked"}
        original = self.check(self.save([pending]))
        self.assertEqual(original["revision"], 1)
        self.assertEqual(len(original["unresolvedItemIds"]), len(self.unit["items"]))
        self.check(self.save([], 1, step="repairs"), 422)
        saved = self.check(self.save([rated("1", observationDate="2026-12-16")], 1))
        self.assertEqual(saved["observations"][0]["note"], "")
        self.assertEqual(saved["observations"][0]["observationDate"], "2026-12-16")
        seed(self.path)
        self.restart()
        self.assertEqual(self.check(self.save([pending])), original)
        self.assertEqual(self.check(self.api.get(self.route + "?revision=1")), original)
        self.assertEqual(self.check(self.api.get(self.route)), saved)
        self.check(self.save([], 1, operationId="stale"), 409)
        self.check(self.save([rated("2")], 1), 409)
        self.check(self.api.get(self.route + "?revision=3"), 404)
        self.check(self.api.get(self.route + "?revision=abc"), 422)

    def test_failed_sync_publication_does_not_consume_a_revision(self):
        # The sync feed rejects operation IDs longer than 256 characters.
        self.check(self.save([rated("1")], operationId="x" * 257), 422)
        self.check(self.api.get(self.route), 404)
        self.assertEqual(self.check(self.save([rated("1")]))["revision"], 1)

        key = "i" * 129
        self.check(self.api.put("/v1/inspections/" + key,
                                json=draft(self.unit, [], inspectionId=key, operationId="long-id")), 422)

    def test_missing_draft_is_distinct_from_a_missing_route_or_old_revision(self):
        missing = self.check(self.api.get(self.route), 404)
        self.assertEqual(missing["code"], "missing_draft")
        self.assertEqual(missing["inspectionId"], self.unit["inspectionId"])
        self.assertNotIn("code", self.check(self.api.get(self.route + "?revision=1"), 404))
        self.check(self.save([rated("1", mediaIds=["previous-photo"])], 2), 409)
        self.check(self.api.post(self.route + "/finish", json={
            "operationId": "finish-after-reset", "revision": 2, "selectedItemIds": [],
        }), 409)

    def test_source_is_server_owned_and_scoped_to_one_unit(self):
        other = self.api.get("/v1/units/b1-103").json
        for changes in ({"unitId": "portfolio"}, {"tenancyId": other["tenancyId"]},
                        {"baselineId": other["baselineId"]}, {"checklist": self.unit["items"][:1]},
                        {"inspectionId": "another"}, {"kind": "move_in", "baselineId": None}):
            self.check(self.save([], **changes), 422)
        self.check(self.api.put(self.route, json=draft(other, [], inspectionId=self.unit["inspectionId"])), 422)
        self.check(self.api.get(self.route), 404)
        self.check(self.save([], unitId="unknown"), 404)
        saved = self.check(self.api.put("/v1/inspections/walk", json=draft(other, [], inspectionId="walk")))
        self.assertEqual(len(saved["checklist"]), len(other["items"]))
        self.assertEqual(saved["checklist"][0]["note"], other["items"][0]["note"])
        self.check(self.api.put("/v1/inspections/walk", json=draft(self.unit, [], 1, inspectionId="walk")), 409)

    def test_move_in_has_a_blank_checklist_and_no_change_labels(self):
        unit = self.api.get("/v1/units/b1-101").json
        self.assertEqual(unit["items"], [])
        self.assertIsNone(unit["baselineId"])
        route = "/v1/inspections/" + unit["inspectionId"]
        edits = [rated(item["itemId"], 3) for item in unit["checklist"]]
        self.check(self.api.put(route, json=draft(unit, [rated("1", 3, finalLabel="damage")])), 422)
        saved = self.check(self.api.put(route, json=draft(unit, edits)))
        self.assertEqual(saved["checklist"], unit["checklist"])
        self.assertTrue(all(set(item) == {"itemId", "room", "name"} for item in saved["checklist"]))
        comparison = self.check(self.api.get(route + "/comparison"))
        self.assertEqual(comparison["summary"]["counts"]["uncomparable"], len(edits))
        self.assertEqual(comparison["rows"][0]["after"]["rating"], 3)
        exported = self.check(self.api.post(route + "/reports", json={
            "revision": 1, "observationDate": unit["moveInDate"]}), 201)
        self.assertEqual(exported["metadata"]["kind"], "move_in")
        self.check(self.api.put(route, json=draft(unit, [
            {"itemId": "1", "state": "not_inspected", "note": "Access blocked"},
        ], 1)))
        self.check(self.api.post(route + "/reports", json={
            "revision": 2, "observationDate": unit["moveInDate"]}), 422)

    def test_sample_counts_and_d2_without_guessing_missing_ratings(self):
        # Read the workbook move-out sheet only in this temporary test database.
        with ZipFile(WORKBOOK) as book:
            entries = read_sheet(book, 3)
        edits = [{"itemId": key, "state": "rated" if cells.get("D") else "not_inspected",
                  "rating": rating(cells.get("D")), "note": cells.get("E", "")}
                 for key, cells in reversed(list(entries.items()))]
        self.assertEqual(self.check(self.save(edits))["unresolvedItemIds"], ["26"])
        comparison = self.check(self.api.get(self.route + "/comparison"))
        self.assertEqual(comparison["summary"]["counts"], EXPECTED)
        self.assertEqual(comparison["summary"]["missingBaselineItemIds"], ["22"])
        self.assertEqual(comparison["rows"][15]["after"]["note"], entries["16"]["E"])
        self.assertIsNone(comparison["rows"][25]["after"]["rating"])
        self.assertEqual(self.check(self.save([], 1, step="repairs"), 422)["unresolvedItemIds"], ["26"])
        path = self.route + "/reports"
        missing = self.check(self.api.post(path, json=self.report_request), 422)
        declines = [row["itemId"] for row in comparison["rows"] if row["change"] == "worse"]
        self.assertEqual(missing["unresolvedItemIds"], declines)

        # Test-only decisions. The actual inspection requires a manager to review each decline.
        saved = self.check(self.save([{"itemId": key, "finalLabel": "maintenance"} for key in declines], 1))
        result = self.check(self.api.post(path, json={**self.report_request, "revision": 2}), 201)
        self.assertEqual(result["summary"]["counts"], EXPECTED)
        self.assertEqual(result["summary"]["notInspectedItemIds"], ["26"])
        self.assertEqual(result["summary"]["readiness"], "reviewed_with_uninspected")
        html = self.api.get(result["downloadPath"]).get_data(as_text=True)
        balcony = html.split('<span class="item-id-tag">#26</span>', 1)[1].split("</article>", 1)[0]
        self.assertIn("Can't compare", balcony)
        self.assertIn("Covered in snow, not checked", balcony)
        self.assertIn("No score has been estimated", balcony)
        self.assertEqual(self.check(self.api.get(self.route)), saved)
        self.assertEqual(self.check(self.save([], 2, step="repairs"), 422)["unresolvedItemIds"], ["26"])
        self.check(self.api.get(self.route + "/completion"), 404)
        self.assertEqual(self.check(self.api.get("/v1/exports/jobs"))["jobs"], [])
        self.check(self.save([rated("26", 5, observationDate="2026-12-20")], 2))
        self.assertEqual(self.api.get(result["downloadPath"]).get_data(as_text=True), html)

    def test_invalid_json_errors_and_local_web_preflight(self):
        for raw in ('{', '[]', '{"revision":0,"revision":1}', '{"x":NaN}', '{"x":1e999}',
                    r'{"x":"\ud800"}'):
            self.check(self.api.put(self.route, data=raw, content_type="application/json"), 422)
        self.check(self.api.put(self.route, data="{}"), 415)
        self.check(self.save([{"itemId": "1", "state": "not_inspected", "note": "\x00"}]), 422)
        self.check(self.api.get(self.route + "/comparison"), 404)
        for origin in ("http://localhost:8081", "http://127.0.0.1:8081"):
            for path, method in ((self.route, "PUT"), (self.route + "/suggestions", "POST"),
                                 ("/v1/media/photo", "PUT")):
                headers = self.api.options(path, headers={
                    "Origin": origin, "Access-Control-Request-Method": method,
                    "Access-Control-Request-Headers": "content-type,x-media-metadata",
                }).headers
                self.assertEqual(headers["Access-Control-Allow-Origin"], origin)
                self.assertIn(method, headers["Access-Control-Allow-Methods"])
                self.assertIn("X-Media-Metadata", headers["Access-Control-Allow-Headers"])
        denied = self.api.options(self.route, headers={"Origin": "https://example.invalid"})
        self.assertNotIn("Access-Control-Allow-Origin", denied.headers)

    def test_upload_checks_and_owner_scoped_retrieval(self):
        data = fake_wav()
        meta = {"owner": self.owner, "itemIds": ["1", "2"], "room": "Entrance",
                "observationDate": self.unit["moveOutDate"], "capturedAt": None,
                "checksum": sha256(data).hexdigest()}
        path = "/v1/media/voice"
        for extra, status in (({"room": "Bedroom"}, 422), ({"itemIds": ["1", "5"]}, 422),
                              ({"observationDate": self.unit["moveInDate"]}, 422),
                              ({"checksum": "0" * 64}, 422), ({"owner": None}, 422),
                              ({"owner": {**self.owner, "inspectionId": "missing"}}, 403),
                              ({"owner": {**self.owner, "tenancyId": "different"}}, 403)):
            self.check(self.upload("voice", data, {**meta, **extra}, "audio/wav"), status)
        self.check(self.api.put(path, data=data, headers={"X-Media-Metadata": "%FF"}), 422)
        self.check(self.api.put(path, data=data), 422)
        self.check(self.api.put(path, data=data, content_type="image/jpeg",
                                headers={"X-Media-Metadata": quote(json.dumps(meta))},
                                environ_overrides={"CONTENT_LENGTH": str(16 * 1024 * 1024)}), 413)
        receipt = self.check(self.upload("voice", data, meta, "audio/wav"))
        self.assertEqual(receipt, self.check(self.upload("voice", data, meta, "audio/wav")))
        self.assertTrue(receipt["verified"])
        self.assertNotIn("objectKey", receipt)
        self.check(self.upload("voice", data, {**meta, "itemIds": ["2"]}, "audio/wav"), 409)
        self.check(self.api.get(path), 422)
        self.check(self.api.get(path, query_string={**self.owner, "unitId": "other"}), 403)
        download = self.api.get(path, query_string=self.owner)
        self.assertEqual(download.data, data)
        self.assertEqual(download.mimetype, "audio/wav")
        self.assertIn("no-store", download.headers["Cache-Control"])
        self.check(self.save([rated("1", mediaIds=["unknown"])]), 422)
        self.check(self.save([rated("3", mediaIds=["voice"])]), 422)
        self.check(self.api.get(self.route), 404)
        self.check(self.save([rated("2", mediaIds=["voice"])]))

    def test_gemini_label_suggestion_is_explicit_and_preserves_review(self):
        with patch.dict(os.environ, {"GEMINI_API_KEY": "fixture-only"}, clear=True), \
                patch("server.gemini.http.client.HTTPSConnection") as transport:
            saved = self.check(self.save([rated("2", 3, note="Surface scuffing")]))
            transport.assert_not_called()
            client = transport.return_value
            response = client.getresponse.return_value
            response.status = 200

            def reply(limit):
                body = json.loads(client.request.call_args.args[2])
                evidence = json.loads(body["contents"][0]["parts"][0]["text"])
                self.assertEqual([item["itemId"] for item in evidence["items"]], ["2"])
                result = json.dumps(model_response(evidence))
                return json.dumps({"candidates": [{"finishReason": "STOP",
                                    "content": {"parts": [{"text": result}]}}]}).encode()

            response.read.side_effect = reply
            result = self.check(self.api.post(self.route + "/suggestions", json=self.label_request))
            self.assertEqual(result["suggestions"][0]["model"], "gemini-3.1-flash-lite")
            self.assertEqual(result["suggestions"][0]["value"], "normal_wear")
            self.assertEqual(self.check(self.api.get(self.route)), saved)
            client.request.assert_called_once()

    def test_delayed_model_response_cannot_replace_a_decision(self):
        def delayed(evidence):
            self.check(self.save([{"itemId": "2", "finalLabel": "maintenance"}], 1))
            return model_response(evidence)

        provider = Mock(model="test", side_effect=delayed)
        with patch("server.suggestions.ChatModel", return_value=provider):
            self.check(self.save([rated("2", 3, note="Surface scuffing")]))
            self.check(self.api.get(self.route + "/comparison"))
            provider.assert_not_called()
            self.check(self.api.post(self.route + "/suggestions", json=self.label_request), 409)
            provider.assert_called_once()
        row = self.check(self.api.get(self.route + "/comparison"))["rows"][1]
        self.assertIsNone(row["suggestion"])
        self.assertEqual(row["finalLabel"], "maintenance")

    def test_model_fallback_and_request_scope(self):
        endpoint = self.route + "/suggestions"
        self.check(self.save([rated("2", 3, note="Surface scuffing"), rated("3", 4)]))
        with patch("server.suggestions.ChatModel", side_effect=SuggestionError("Offline", 503)) as model:
            for change in ({"purpose": "unknown"}, {"itemIds": ["1"]}, {"evidenceIds": ["file"]}):
                self.check(self.api.post(endpoint, json={**self.label_request, **change}), 422)
            abstained = self.check(self.api.post(endpoint, json={**self.label_request, "itemIds": ["3"]}))
            self.assertEqual(abstained["unresolvedItemIds"], ["3"])
            model.assert_not_called()
            self.check(self.api.post(endpoint, json=self.label_request), 503)
            self.check(self.save([{"itemId": "2", "finalLabel": "damage"}], 1))
            model.assert_called_once()

    def test_report_requires_a_current_review_and_no_pending_observations(self):
        path = self.route + "/reports"
        edits = [rated(item["itemId"]) for item in self.unit["items"]]
        edits[-1] = {"itemId": edits[-1]["itemId"], "state": "pending", "note": "Blocked"}
        self.check(self.save(edits))
        error = self.check(self.api.post(path, json=self.report_request), 422)
        self.assertEqual(error["unresolvedItemIds"], [edits[-1]["itemId"]])
        self.check(self.save([rated(edits[-1]["itemId"])], 1, step="capture"))
        self.check(self.api.post(path, json=self.report_request), 409)
        self.check(self.api.post(path, json={**self.report_request, "revision": 2}), 409)
        self.check(self.save([], 2, step="review"))
        for change in ({"revision": True}, {"observationDate": "2026-02-30"},
                       {"require_reviewed": False}, {"propertyName": "Client override"}):
            self.check(self.api.post(path, json={**self.report_request, "revision": 3, **change}), 422)
        self.check(self.api.post(path, json={**self.report_request, "revision": 3}), 201)
        self.check(self.save([], 3, step="repairs"))  # Missing historical score is allowed.

    def test_three_photo_pairs_review_correction_and_immutable_download(self):
        images = []
        edits = {item["itemId"]: rated(item["itemId"]) for item in self.unit["items"]}
        edits["2"] = rated("2", 3, note="Surface scuffing")
        for pair, key in enumerate(("3", "2", "5"), start=1):
            item = next(item for item in self.unit["items"] if item["itemId"] == key)
            for side in ("moveIn", "moveOut"):
                day = self.unit[side + "Date"]
                image = next((ROOT / "demo/photos").glob(f"pair-{pair:02d}-*-{day}.jpg")).read_bytes()
                images.append(image)
                owner = dict(self.owner)
                media_id = f"{side}-{key}"
                if side == "moveIn":
                    owner["inspectionId"] = self.unit["baselineId"]
                else:
                    edits[key]["mediaIds"] = [media_id]
                meta = {"owner": owner, "room": item["room"], "itemIds": [key],
                        "observationDate": day, "capturedAt": None, "checksum": sha256(image).hexdigest()}
                receipt = self.check(self.upload(media_id, image, meta))
                self.assertEqual(receipt["sha256"], meta["checksum"])
        self.check(self.save([rated("2", mediaIds=["moveIn-2"])]), 403)
        self.check(self.save(list(edits.values())))
        model = Mock(model="test", side_effect=model_response)
        with patch("server.suggestions.ChatModel", return_value=model):
            response = self.check(self.api.post(self.route + "/suggestions", json=self.label_request))
            self.assertEqual(response["suggestions"][0]["value"], "normal_wear")
        self.assertNotIn("mediaIds", model.call_args.args[0]["items"][0]["after"])
        row = self.check(self.api.get(self.route + "/comparison"))["rows"][1]
        self.assertEqual(row["before"]["mediaIds"], ["moveIn-2"])
        self.assertEqual(row["after"]["mediaIds"], ["moveOut-2"])
        self.assertFalse(row["suggestion"]["stale"])
        self.assertIsNone(row["finalLabel"])
        path = self.route + "/reports"
        self.assertEqual(self.check(self.api.post(path, json=self.report_request), 422)["unresolvedItemIds"], ["2"])
        saved = self.check(self.save([{"itemId": "2", "finalLabel": "damage"}], 1))
        self.restart()
        row = self.check(self.api.get(self.route + "/comparison"))["rows"][1]
        self.assertTrue(row["suggestion"]["stale"])
        self.assertEqual(row["suggestion"]["value"], "normal_wear")
        self.assertEqual(row["finalLabel"], "damage")
        result = self.check(self.api.post(path, json={**self.report_request, "revision": 2}), 201)
        self.assertEqual(self.check(self.api.get(self.route)), saved)
        self.assertNotIn("html", result)
        self.assertEqual(result["summary"]["pairedPhotoItemCount"], 3)
        url = result["downloadPath"]
        download = self.api.get(url)
        self.assertEqual(download.mimetype, "text/html")
        self.assertIn("attachment", download.headers["Content-Disposition"])
        self.assertEqual(sha256(download.data).hexdigest(), result["sha256"])
        self.assertEqual(len(download.data), result["sizeBytes"])
        self.assertIn(b"Damage", download.data)
        self.assertIn(b"Surface scuffing suggests everyday use.", download.data)
        for image in images:
            self.assertIn(b"data:image/jpeg;base64," + b64encode(image), download.data)
        self.check(self.save([{"itemId": "2", "finalLabel": "maintenance"}], 2))
        self.restart()
        self.assertEqual(self.api.get(url).data, download.data)
        self.check(self.api.get("/v1/inspections/other/reports/" + result["reportId"]), 404)

    def test_room_ai_rating_and_repair_suggestions(self):
        image = next((ROOT / "demo/photos").glob("pair-01-*-2026-12-15.jpg")).read_bytes()
        voice = fake_wav()
        photo_meta = {
            "owner": self.owner, "room": "Entrance", "itemIds": ["3"],
            "observationDate": self.unit["moveOutDate"], "capturedAt": None,
            "checksum": sha256(image).hexdigest(),
        }
        voice_meta = {
            "owner": self.owner, "room": "Entrance", "itemIds": ["3"],
            "observationDate": self.unit["moveOutDate"], "capturedAt": None,
            "checksum": sha256(voice).hexdigest(),
        }
        self.check(self.upload("room-photo-3", image, photo_meta, "image/jpeg"))
        self.check(self.upload("room-voice-3", voice, voice_meta, "audio/wav"))
        self.check(self.save([
            {"itemId": "3", "state": "pending", "note": "", "mediaIds": ["room-photo-3", "room-voice-3"]},
        ], step="capture"))
        endpoint = self.route + "/suggestions"

        # Empty evidence asks for targeted retakes without invoking a model.
        missing = self.check(self.api.post(endpoint, json={
            "purpose": "rating", "revision": 1, "room": "Entrance",
            "itemIds": ["3"], "evidenceIds": [],
        }))
        self.assertEqual(missing["suggestions"], [])
        self.assertEqual(missing["resubmitItemIds"], ["3"])

        # Default app has no room provider configured -> 503 when evidence is supplied.
        with patch.dict("os.environ", {}, clear=True):
            self.check(self.api.post(endpoint, json={
                "purpose": "rating", "revision": 1, "room": "Entrance",
                "itemIds": ["3"], "evidenceIds": ["room-photo-3"],
            }), 503)

        def room_provider(bundle):
            if bundle["purpose"] == "rating":
                return {
                    "revision": bundle["revision"],
                    "items": [{
                        "itemId": "3", "room": "Entrance",
                        "evidenceIds": ["room-photo-3", "room-voice-3"],
                        "observation": "Smoke alarm missing from mounting bracket with exposed wires.",
                        "value": 1, "uncertain": False,
                        "reason": "Missing safety alarm confirmed by photo and voice note.",
                    }],
                }
            return {
                "revision": bundle["revision"],
                "items": [{
                    "itemId": "3", "room": "Entrance",
                    "evidenceIds": ["room-photo-3"],
                    "observation": "Missing smoke alarm needs replacement.",
                    "value": "replace", "uncertain": False,
                    "reason": "Install a replacement smoke alarm before occupancy.",
                }],
            }

        room_provider.model = "test-room-model"
        self.restart(room_provider=room_provider, room_transcriber=lambda *_a: "Smoke alarm is missing.")

        rated_out = self.check(self.api.post(endpoint, json={
            "purpose": "rating", "revision": 1, "room": "Entrance",
            "itemIds": ["3"], "evidenceIds": ["room-photo-3", "room-voice-3"],
        }))
        self.assertEqual(rated_out["suggestions"][0]["value"], 1)
        self.assertEqual(rated_out["suggestions"][0]["source"], "photo+voice")
        self.assertEqual(self.check(self.api.get(self.route))["revision"], 1)

        repair_out = self.check(self.api.post(endpoint, json={
            "purpose": "repair", "revision": 1, "room": "Entrance",
            "itemIds": ["3"], "evidenceIds": ["room-photo-3"],
        }))
        self.assertEqual(repair_out["suggestions"][0]["action"], "replace")

        # Mid-flight edit causes room AI to reject stale output with 409.
        def delayed_provider(bundle):
            self.check(self.save([rated("3", 2, note="Manual score")], 1, step="capture"))
            return room_provider(bundle)

        delayed_provider.model = "test-room-model"
        self.restart(room_provider=delayed_provider)
        self.check(self.api.post(endpoint, json={
            "purpose": "rating", "revision": 1, "room": "Entrance",
            "itemIds": ["3"], "evidenceIds": ["room-photo-3"],
        }), 409)
        self.assertEqual(self.check(self.api.get(self.route))["observations"][2]["rating"], 2)

    def test_finish_preserves_existing_todo_and_freezes_the_saved_inspection(self):
        self.restart(auto_process_exports=False)
        tid = "wo:" + self.unit["inspectionId"]
        todo = {"taskId": tid, "kind": "To-do", "description": "Collect keys", "due": None,
                "status": "Open", "priority": "Normal", "itemId": None}
        self.check(self.api.put("/v1/tasks/" + quote(tid, safe=""), json={
            "operationId": "keys", "unitId": self.unit["unitId"], "task": todo, "revision": 0,
        }))
        edits = [rated(item["itemId"]) for item in self.unit["items"]]
        saved = self.check(self.save(edits, step="repairs"))
        request = {"operationId": "finish-move", "revision": 1, "selectedItemIds": ["1"]}
        receipt = self.check(self.api.post(self.route + "/finish", json=request))
        self.assertNotEqual(receipt["workOrderId"], tid)
        self.assertEqual(self.check(self.api.post(self.route + "/finish", json=request)), receipt)
        self.check(self.save([rated("1", 2)], 1), 409)
        self.assertEqual(self.check(self.save(edits, step="repairs")), saved)
        self.assertEqual(self.check(self.api.get(self.route)), saved)

        detail = self.check(self.api.get("/v1/units/" + self.unit["unitId"]))
        self.assertIsNone(detail["inspectionId"])
        self.assertIsNone(detail["inspectionKind"])
        self.assertEqual(detail["stage"], "Pending contractor contact")
        self.assertEqual({t["taskId"]: t["kind"] for t in detail["tasks"]},
                         {tid: "To-do", receipt["workOrderId"]: "Repair"})

    def test_finish_work_order_contractor_email_reply_estimate_and_d6_exports(self):
        unit = self.check(self.api.get("/v1/units/b1-103"))
        route = "/v1/inspections/" + quote(unit["inspectionId"], safe="")
        owner = {k: unit[k] for k in ("unitId", "tenancyId", "inspectionId")}
        smoke_photo = next((ROOT / "demo/photos").glob("pair-01-*-2026-12-15.jpg")).read_bytes()
        wall_photo = next((ROOT / "demo/photos").glob("pair-02-*-2026-12-15.jpg")).read_bytes()

        for mid, data, item_id in (("wo-photo-3", smoke_photo, "3"), ("wo-photo-2", wall_photo, "2")):
            meta = {
                "owner": owner, "room": "Entrance", "itemIds": [item_id],
                "observationDate": unit["moveOutDate"], "capturedAt": None,
                "checksum": sha256(data).hexdigest(),
            }
            self.check(self.upload(mid, data, meta, "image/jpeg"))

        edits = [rated(item["itemId"], 4) for item in unit["items"]]
        edits[1] = rated("2", 3, note="Wall scuffs", mediaIds=["wo-photo-2"], finalLabel="normal_wear")
        edits[2] = rated("3", 1, note="Smoke alarm missing", mediaIds=["wo-photo-3"], finalLabel="maintenance")

        # Draft save in review never creates export jobs or completions; finish requires repairs step.
        self.check(self.api.put(route, json=draft(unit, edits, 0, step="review")))
        self.assertEqual(self.check(self.api.get("/v1/exports/jobs"))["jobs"], [])
        self.check(self.api.get(route + "/completion"), 404)
        finish_payload = {
            "operationId": "op-finish-b1-103",
            "revision": 1,
            "selectedItemIds": ["3"],
            "itemActions": {"3": "replace"},
            "suggestionItemIds": ["3"],
            "completionDate": "2027-01-07",
        }
        self.check(self.api.post(route + "/finish", json=finish_payload), 409)

        # Advance to repairs and finish atomically.
        self.check(self.api.put(route, json=draft(unit, [], 1, step="repairs")))
        finish_payload["revision"] = 2
        finished = self.check(self.api.post(route + "/finish", json=finish_payload))
        work_order_id = finished["workOrderId"]
        self.assertIsNotNone(work_order_id)
        self.assertEqual(finished["workOrder"]["priority"], "Urgent")
        self.assertEqual(finished["workOrder"]["status"], "Pending contractor contact")
        self.assertEqual(finished["workOrder"]["lines"][0]["action"], "replace")
        self.assertEqual(finished["workOrder"]["lines"][0]["source"], "suggestion")

        # Replay after restart returns the exact receipt with no duplicate work orders or exports.
        seed(self.path)
        transport = mail.FakeMailTransport(send_plan=["timeout_after_accept"])
        alerts = []

        def verify_webhook(raw, headers):
            if headers.get("X-Webhook-Signature") != "valid-test-sig":
                raise ValueError("bad signature")
            return json.loads(raw)

        def ai_mail_model(evidence):
            return {
                "status": "ready",
                "subject": f"Estimate request - {evidence['unitLabel']}",
                "body": (
                    "Hello,\n\nPlease provide an itemized cost estimate for the Entrance Smoke alarm "
                    "replacement shown in the attached photo.\n"
                ),
                "usedItemIds": [line["itemId"] for line in evidence["lines"]],
                "usedMediaIds": [att["mediaId"] for att in evidence["photos"]],
            }

        self.restart(
            mail_transport=transport,
            mail_model=ai_mail_model,
            reply_verifier=verify_webhook,
            reply_notifier=alerts.append,
        )
        self.assertEqual(self.check(self.api.post(route + "/finish", json=finish_payload)), finished)
        self.assertEqual(self.check(self.api.get(route + "/completion"))["workOrderId"], work_order_id)
        self.assertEqual(self.check(self.api.get("/v1/work-orders/" + work_order_id))["priority"], "Urgent")
        self.assertEqual(len(self.check(self.api.get("/v1/work-orders?unitId=b1-103"))["workOrders"]), 1)
        state = self.check(self.api.get("/v1/units/b1-103/state"))
        self.assertEqual(state["openWorkOrderId"], work_order_id)
        self.assertEqual(state["stage"], "Pending contractor contact")

        # Starting a new move-out draft on an already-completed move task is rejected.
        self.check(self.api.put("/v1/inspections/duplicate-walk", json=draft(
            unit, [], 0, inspectionId="duplicate-walk",
        )), 409)

        # Finish a second inspection (zero repairs move-in in same month) to exercise monthly roll-up update.
        move_in_unit = self.check(self.api.get("/v1/units/b1-101"))
        move_in_route = "/v1/inspections/" + quote(move_in_unit["inspectionId"], safe="")
        move_in_edits = [rated(item["itemId"], 5) for item in move_in_unit["checklist"]]
        self.check(self.api.put(move_in_route, json=draft(move_in_unit, move_in_edits, 0, step="repairs")))
        zero_finish = self.check(self.api.post(move_in_route + "/finish", json={
            "operationId": "op-finish-b1-101", "revision": 1,
            "selectedItemIds": [], "completionDate": "2027-01-08",
        }))
        self.assertIsNone(zero_finish["workOrderId"])

        # D6 export jobs produced completion workbooks + one active 2027-01 monthly roll-up, formula-free.
        jobs_list = self.check(self.api.get("/v1/exports/jobs?reportingMonth=2027-01"))["jobs"]
        self.assertEqual(len(jobs_list), 3)
        self.assertTrue(all(j["status"] == "completed" for j in jobs_list))
        monthly_job = next(j for j in jobs_list if j["jobKind"] == "monthly_rollup")
        self.assertEqual(monthly_job["sourceRevision"], 2)
        artifacts = self.check(self.api.get("/v1/exports/artifacts"))["artifacts"]
        self.assertEqual(len(artifacts), 3)
        for art in artifacts:
            dl = self.api.get(art["downloadPath"])
            self.assertEqual(dl.status_code, 200)
            self.assertEqual(
                dl.mimetype,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
            self.assertIn("attachment", dl.headers["Content-Disposition"])
            self.assertEqual(sha256(dl.data).hexdigest(), art["sha256"])
            wb = load_workbook(BytesIO(dl.data), data_only=False)
            for sheet in wb.worksheets:
                for row_vals in sheet.iter_rows(values_only=True):
                    for cell in row_vals:
                        if isinstance(cell, str):
                            self.assertFalse(cell.startswith("="))
            wb.close()

        # P2 contractor CRUD + search + soft delete preserving history.
        directory = self.check(self.api.get("/v1/contractors?q=Electrical"))["contractors"]
        self.assertGreaterEqual(len(directory), 1)
        created_c = self.check(self.api.post("/v1/contractors", json={
            "operationId": "op-c-create", "contractorId": "c-northstar",
            "name": "Northstar Electric", "trade": "Electrical",
            "phone": "555-0142", "email": "service@northstar-demo.invalid",
        }), 201)
        self.assertEqual(created_c["revision"], 1)
        # Replay create idempotently.
        self.assertEqual(self.check(self.api.post("/v1/contractors", json={
            "operationId": "op-c-create", "contractorId": "c-northstar",
            "name": "Northstar Electric", "trade": "Electrical",
            "phone": "555-0142", "email": "service@northstar-demo.invalid",
        }), 201), created_c)
        updated_c = self.check(self.api.patch("/v1/contractors/c-northstar", json={
            "operationId": "op-c-patch", "revision": 1,
            "name": "Northstar Electrical Co.", "trade": "Electrical",
            "phone": "555-0142", "email": "service@northstar-demo.invalid",
        }))
        self.assertEqual(updated_c["revision"], 2)
        self.check(self.api.patch("/v1/contractors/c-northstar", json={
            "operationId": "op-c-stale", "revision": 1, "name": "Stale",
        }), 409)

        # P3 contractor email: reject untrusted snapshots, draft, AI draft, preview guard, timeout + reconcile.
        self.check(self.api.post("/v1/mail/drafts", json={
            "operationId": "op-bad-snap", "workOrderId": work_order_id,
            "contractorId": "c-northstar", "order": {"workOrderId": work_order_id},
        }), 422)
        mail_draft = self.check(self.api.post("/v1/mail/drafts", json={
            "operationId": "op-draft-1", "workOrderId": work_order_id,
            "contractorId": "c-northstar", "attachmentMediaIds": ["wo-photo-3"],
        }))
        draft_id = mail_draft["draftId"]
        self.assertEqual(self.check(self.api.get("/v1/mail/drafts/" + draft_id))["revision"], 1)

        # Retake replacement via POST /v1/mail/drafts/<id>/photos swaps attachment cleanly.
        retake_photo = next((ROOT / "demo/photos").glob("pair-01-*-2024-09-01.jpg")).read_bytes()
        self.check(self.upload("wo-photo-3-clear", retake_photo, {
            "owner": owner, "room": "Entrance", "itemIds": ["3"],
            "observationDate": unit["moveOutDate"], "capturedAt": None,
            "checksum": sha256(retake_photo).hexdigest(),
        }, "image/jpeg"))
        replaced = self.check(self.api.post(f"/v1/mail/drafts/{draft_id}/photos", json={
            "operationId": "op-photo-swap", "revision": 1, "itemId": "3",
            "replaceMediaId": "wo-photo-3", "newMediaId": "wo-photo-3-clear",
        }))
        self.assertEqual(replaced["revision"], 2)
        self.assertEqual(replaced["attachmentMediaIds"], ["wo-photo-3-clear"])

        ai_preview = self.check(self.api.post(f"/v1/mail/drafts/{draft_id}/ai-draft", json={
            "revision": 2, "explicitRequest": True, "applyToDraft": False,
        }))
        self.assertEqual(ai_preview["status"], "ready")
        self.assertFalse(ai_preview["applied"])
        saved_mail = self.check(self.api.put("/v1/mail/drafts/" + draft_id, json={
            "operationId": "op-mail-save-1", "revision": ai_preview["revision"],
            "recipientEmail": "service@northstar-demo.invalid",
            "subject": ai_preview["aiDraft"]["subject"], "body": ai_preview["aiDraft"]["body"],
            "attachmentMediaIds": ["wo-photo-3-clear"],
        }))
        self.assertEqual(saved_mail["revision"], ai_preview["revision"] + 1)
        send_rev = saved_mail["revision"]

        # Public send requires matching preview (422 missing, 409 mismatch).
        self.check(self.api.post(f"/v1/mail/drafts/{draft_id}/send", json={
            "sendRequestId": "send-req-1", "revision": send_rev, "confirmed": True,
        }), 422)
        preview = {
            "workOrderId": work_order_id, "contractorId": "c-northstar",
            "recipientEmail": saved_mail["recipientEmail"],
            "subject": saved_mail["subject"], "body": saved_mail["body"],
            "attachmentMediaIds": saved_mail["attachmentMediaIds"],
        }
        self.check(self.api.post(f"/v1/mail/drafts/{draft_id}/send", json={
            "sendRequestId": "send-req-mismatch", "revision": send_rev, "confirmed": True,
            "preview": {**preview, "subject": "Edited elsewhere"},
        }), 409)

        # First send times out after provider acceptance -> 504 uncertain, order still Pending.
        timed_out = self.check(self.api.post(f"/v1/mail/drafts/{draft_id}/send", json={
            "sendRequestId": "send-req-1", "revision": send_rev, "confirmed": True, "preview": preview,
        }), 504)
        self.assertEqual(timed_out["deliveryState"], "uncertain")
        self.assertEqual(self.check(self.api.get("/v1/work-orders/" + work_order_id))["status"],
                         "Pending contractor contact")

        # Reconcile confirms delivery once without re-sending and advances work order to Awaiting estimate.
        sent = self.check(self.api.post(f"/v1/mail/drafts/{draft_id}/reconcile", json={
            "sendRequestId": "send-req-1",
        }))
        self.assertEqual(sent["deliveryState"], "sent")
        self.assertTrue(sent["reconciled"])
        self.assertEqual(len(transport.send_calls), 1)
        self.assertEqual(self.check(self.api.get("/v1/work-orders/" + work_order_id))["status"],
                         "Awaiting estimate")
        self.assertEqual(self.check(self.api.get("/v1/units/b1-103/state"))["stage"],
                         "Awaiting estimate")

        # Soft-delete contractor after send; historical thread and inbound reply still work.
        deleted_c = self.check(self.api.delete("/v1/contractors/c-northstar", json={
            "operationId": "op-c-del", "revision": 2,
        }))
        self.assertTrue(deleted_c["deleted"])
        self.check(self.api.get("/v1/contractors/c-northstar"), 404)
        self.assertFalse(self.check(self.api.get("/v1/contractors/c-northstar?includeDeleted=1"))["active"])
        threads = self.check(self.api.get(f"/v1/mail/threads?workOrderId={work_order_id}"))["threads"]
        self.assertEqual(len(threads), 1)
        thread_id = threads[0]["threadId"]
        self.assertEqual(self.check(self.api.get("/v1/mail/threads/" + thread_id))["threadId"], thread_id)

        # P4 inbound webhook verification, replay deduplication, unmatched review, analyze & estimates.
        inbound_body = json.dumps({
            "providerMessageId": "prov-msg-1",
            "providerThreadId": sent["providerThreadId"],
            "recipientAddress": sent["replyTo"],
            "senderAddress": "service@northstar-demo.invalid",
            "subject": "Re: Estimate",
            "body": "Smoke alarm: CAD 85.50\nTotal: CAD 96.62",
        }).encode()
        self.check(self.api.post("/v1/replies/webhook", data=inbound_body,
                                 headers={"X-Webhook-Signature": "wrong"}), 403)
        for _ in range(3):
            r = self.check(self.api.post("/v1/replies/webhook", data=inbound_body,
                                         headers={"X-Webhook-Signature": "valid-test-sig"}))
            self.assertEqual(r["status"], "matched")
        self.assertEqual(len(alerts), 1)
        reply_id = r["replyId"]

        # Unmatched inbound stays in private queue, never enters /v1/changes.
        unmatched_raw = json.dumps({
            "providerMessageId": "prov-unmatched-1",
            "recipientAddress": "unknown@inspections.invalid",
            "senderAddress": "someone@demo.invalid",
            "subject": "Misc",
            "body": "Hello",
        }).encode()
        self.assertEqual(
            self.check(self.api.post("/v1/replies/webhook", data=unmatched_raw,
                                     headers={"X-Webhook-Signature": "valid-test-sig"}))["status"],
            "unmatched",
        )
        self.assertEqual(len(self.check(self.api.get("/v1/replies/unmatched"))["unmatched"]), 1)
        self.assertEqual(
            self.check(self.api.post("/v1/replies/unmatched/prov-unmatched-1/retry"))["status"],
            "unmatched",
        )

        # Thread projection, Inbox read receipts, explicit estimate analysis, and confirmed CAD saves.
        inbox = self.check(self.api.get("/v1/replies/inbox"))
        self.assertEqual(len(inbox["items"]), 1)
        self.assertEqual(inbox["readReplyIds"], [])
        self.check(self.api.post(f"/v1/replies/threads/{thread_id}/messages/{reply_id}/read"))
        self.assertEqual(self.check(self.api.get("/v1/replies/read-ids"))["replyIds"], [reply_id])

        thread_view = self.check(self.api.get(f"/v1/replies/threads/{thread_id}"))
        self.assertEqual(thread_view["status"], "Awaiting estimate")
        self.assertTrue(thread_view["editable"])
        analyzed = self.check(self.api.post(
            f"/v1/replies/threads/{thread_id}/messages/{reply_id}/analyze"
        ))
        self.assertEqual(analyzed["suggestions"][0]["amountCents"], 8550)
        self.assertEqual(analyzed["separate"][0]["amountCents"], 9662)

        est_saved = self.check(self.api.post(f"/v1/replies/threads/{thread_id}/estimates", json={
            "operationId": "op-est-1",
            "revision": thread_view["revision"],
            "edits": [{"itemId": "3", "amountCents": 8550, "replyId": reply_id}],
        }))
        self.assertEqual(est_saved["status"], "Estimate received")
        # Manual $0 override survives re-analysis without triggering new export jobs.
        est_zero = self.check(self.api.post(f"/v1/replies/threads/{thread_id}/estimates", json={
            "operationId": "op-est-2",
            "revision": est_saved["revision"],
            "edits": [{"itemId": "3", "amountCents": 0}],
        }))
        self.assertEqual(est_zero["lines"][0]["estimateCents"], 0)
        self.check(self.api.post(f"/v1/replies/threads/{thread_id}/messages/{reply_id}/analyze"))
        self.assertEqual(
            self.check(self.api.get(f"/v1/replies/threads/{thread_id}"))["lines"][0]["estimateCents"],
            0,
        )
        self.assertEqual(len(self.check(self.api.get("/v1/exports/jobs?reportingMonth=2027-01"))["jobs"]), 3)

        # Unconfigured webhook/mail transport fail closed with 503.
        self.restart()
        self.check(self.api.post("/v1/replies/webhook", data=inbound_body), 503)
        self.check(self.api.post("/v1/replies/notifications/drain"), 503)
        self.check(self.api.post(f"/v1/mail/drafts/{draft_id}/send", json={
            "sendRequestId": "send-no-transport", "revision": send_rev, "confirmed": True, "preview": preview,
        }), 503)

    def test_rescheduled_move_media_upload_reminders_tasks_and_sync_feed(self):
        # 1. Reschedule Move-in (b1-101) across New Year while preserving tenancyId and inspectionId.
        before_unit = self.check(self.api.get("/v1/units/b1-101"))
        move_in_task = next(t for t in before_unit["tasks"] if t["kind"] == "Move-in")
        rescheduled = self.check(self.api.put(f"/v1/tasks/{move_in_task['taskId']}", json={
            "operationId": "op-resched-b1-101",
            "unitId": "b1-101",
            "revision": 1,
            "task": {**move_in_task, "due": "2027-01-02"},
        }))
        self.assertEqual(rescheduled["revision"], 2)

        after_unit = self.check(self.api.get("/v1/units/b1-101"))
        self.assertEqual(after_unit["tenancyId"], before_unit["tenancyId"])
        self.assertEqual(after_unit["inspectionId"], before_unit["inspectionId"])
        self.assertEqual(after_unit["moveInDate"], "2027-01-02")
        self.assertIn(rescheduled["task"], after_unit["tasks"])

        # Evidence for rescheduled move-in succeeds with new date and rejects stale fixture date.
        wav = fake_wav()
        mi_owner = {k: after_unit[k] for k in ("unitId", "tenancyId", "inspectionId")}
        stale_meta = {
            "owner": mi_owner, "room": "Entrance", "itemIds": ["1"],
            "observationDate": before_unit["moveInDate"], "capturedAt": None,
            "checksum": sha256(wav).hexdigest(),
        }
        self.check(self.upload("mi-stale", wav, stale_meta, "audio/wav"), 422)
        new_meta = {**stale_meta, "observationDate": "2027-01-02"}
        self.check(self.upload("mi-resched", wav, new_meta, "audio/wav"))

        # 2. Pre-reschedule upload replay remains idempotent after Move-out reschedule.
        mo_unit = self.check(self.api.get("/v1/units/b1-103"))
        mo_task = next(t for t in mo_unit["tasks"] if t["kind"] == "Move-out")
        mo_owner = {k: mo_unit[k] for k in ("unitId", "tenancyId", "inspectionId")}
        pre_meta = {
            "owner": mo_owner, "room": "Entrance", "itemIds": ["1"],
            "observationDate": mo_unit["moveOutDate"], "capturedAt": None,
            "checksum": sha256(wav).hexdigest(),
        }
        pre_receipt = self.check(self.upload("mo-pre", wav, pre_meta, "audio/wav"))
        self.check(self.api.put(f"/v1/tasks/{mo_task['taskId']}", json={
            "operationId": "op-resched-b1-103",
            "unitId": "b1-103",
            "revision": 1,
            "task": {**mo_task, "due": "2027-01-12"},
        }))
        self.assertEqual(self.check(self.upload("mo-pre", wav, pre_meta, "audio/wav")), pre_receipt)
        self.check(self.upload("mo-stale-new", wav, pre_meta, "audio/wav"), 422)
        self.check(self.upload("mo-post", wav, {**pre_meta, "observationDate": "2027-01-12"}, "audio/wav"))

        # 3. Reminders reflect rescheduled dates and disappear after completion.
        reminders = self.check(self.api.get("/v1/tasks/reminders?timeZone=America/Toronto"))["reminders"]
        b1_101_days = [r["day"] for r in reminders if r["unitId"] == "b1-101"]
        self.assertEqual(b1_101_days, ["2027-01-01", "2027-01-02"])
        post_reminders = self.check(self.api.post("/v1/tasks/reminders", json={
            "zones": {r["unitId"]: "America/Toronto" for r in reminders},
        }))["reminders"]
        self.assertEqual([r["day"] for r in post_reminders if r["unitId"] == "b1-103"],
                         ["2027-01-11", "2027-01-12"])

        # 4. To-do CRUD, history pagination and media deletion tombstones.
        todo_payload = {
            "operationId": "op-todo-1", "unitId": "b1-101", "revision": 0,
            "task": {
                "taskId": "todo-keys", "kind": "To-do", "description": "Collect lobby key",
                "due": "2027-01-02", "status": "Open", "priority": "Normal", "itemId": None,
            },
        }
        self.check(self.api.put("/v1/tasks/todo-keys", json=todo_payload))
        self.check(self.api.delete("/v1/tasks/todo-keys", json={
            "operationId": "op-todo-del", "unitId": "b1-101", "taskId": "todo-keys",
            "revision": 1, "reason": "No longer needed",
        }))
        history = self.check(self.api.get("/v1/tasks/history?unitId=b1-101"))["events"]
        self.assertGreaterEqual(len(history), 3)

        # DELETE /v1/media/<id>: owner check, 404 unknown, idempotent delete, and tombstone guard.
        del_payload = {
            "operationId": "op-del-media-1", "mediaId": "mi-resched",
            "owner": mi_owner, "reason": "retake",
        }
        self.check(self.api.delete("/v1/media/mi-resched", json={
            **del_payload, "owner": {**mi_owner, "unitId": "b1-103"},
        }), 403)
        self.check(self.api.delete("/v1/media/missing-media", json={
            **del_payload, "operationId": "op-del-missing", "mediaId": "missing-media",
        }), 404)
        deleted_media = self.check(self.api.delete("/v1/media/mi-resched", json=del_payload))
        self.assertTrue(deleted_media["deleted"])
        self.assertEqual(self.check(self.api.delete("/v1/media/mi-resched", json=del_payload)), deleted_media)
        self.check(self.api.delete("/v1/media/mi-resched", json={**del_payload, "reason": "other"}), 409)
        self.check(self.api.get("/v1/media/mi-resched", query_string=mi_owner), 404)
        self.check(self.upload("mi-resched", wav, new_meta, "audio/wav"), 409)

        # 5. GET /v1/changes monotonic pagination and out-of-range cursor reset.
        page = self.check(self.api.get("/v1/changes?after=0&limit=100"))
        self.assertGreater(page["latestCursor"], 0)
        cursors = [c["cursor"] for c in page["changes"]]
        self.assertEqual(cursors, sorted(cursors))
        entity_types = {c["entityType"] for c in page["changes"]}
        self.assertTrue({"media", "task", "apartment_status"}.issubset(entity_types))
        reset = self.check(self.api.get(f"/v1/changes?after={page['latestCursor'] + 5}"), 409)
        self.assertTrue(reset["resetRequired"])

    def test_workbook_import_preview_commit_and_manual_job_controls(self):
        self.restart(auto_process_exports=False)
        xlsx_bytes = WORKBOOK.read_bytes()
        meta_hdr = {
            "X-Workbook-Metadata": quote(json.dumps({
                "workbookFormat": "move_in_baseline",
                "filename": "sample.xlsx",
                "unitId": "import-unit-1",
                "tenancyId": "stay:import-unit-1:2024-09-01",
            }), safe=""),
        }

        # Invalid bytes fail preview with 422.
        self.check(self.api.post(
            "/v1/workbooks/imports/preview", data=b"not-an-xlsx",
            content_type="application/octet-stream", headers=meta_hdr,
        ), 422)

        # Preview succeeds without committing durable import rows.
        preview = self.check(self.api.post(
            "/v1/workbooks/imports/preview", data=xlsx_bytes,
            content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers=meta_hdr,
        ))
        self.assertTrue(preview["valid"])
        self.assertEqual(self.check(self.api.get("/v1/workbooks/imports"))["imports"], [])

        # Commit creates durable import once; repeat deduplicates cleanly.
        committed = self.check(self.api.post(
            "/v1/workbooks/imports", data=xlsx_bytes,
            content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers=meta_hdr,
        ), 201)
        self.assertFalse(committed["duplicate"])
        deduped = self.check(self.api.post(
            "/v1/workbooks/imports", data=xlsx_bytes,
            content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers=meta_hdr,
        ), 200)
        self.assertTrue(deduped["duplicate"])
        import_id = committed["imports"][0]["importId"]
        self.assertEqual(self.check(self.api.get("/v1/workbooks/imports/" + import_id))["importId"], import_id)
        self.assertEqual(len(self.check(self.api.get("/v1/workbooks/imports?unitId=import-unit-1"))["imports"]), 1)

        # Manual export runner & reclaim endpoints with auto_process_exports=False.
        unit = self.check(self.api.get("/v1/units/b1-101"))
        route = "/v1/inspections/" + quote(unit["inspectionId"], safe="")
        edits = [rated(item["itemId"], 4) for item in unit["checklist"]]
        self.check(self.api.put(route, json=draft(unit, edits, 0, step="repairs")))
        self.check(self.api.post(route + "/finish", json={
            "operationId": "op-finish-manual-jobs", "revision": 1,
            "selectedItemIds": [], "completionDate": "2027-02-05",
        }))
        pending = self.check(self.api.get("/v1/exports/jobs?status=pending"))["jobs"]
        self.assertEqual(len(pending), 2)
        self.assertEqual(self.check(self.api.post("/v1/exports/jobs/reclaim"))["reclaimed"], [])
        ran = self.check(self.api.post("/v1/exports/jobs/run", json={"limit": 10}))["results"]
        self.assertEqual(len(ran), 2)
        job_key = pending[0]["jobKey"]
        rerun = self.check(self.api.post(f"/v1/exports/jobs/{quote(job_key, safe='')}/run"))
        self.assertEqual(rerun["job"]["status"], "completed")
        self.assertEqual(self.check(self.api.get(f"/v1/exports/jobs/{quote(job_key, safe='')}"))["status"],
                         "completed")

    def test_cors_preflight_for_new_routes(self):
        for path, method in (
            ("/v1/contractors/c-1", "PATCH"),
            ("/v1/contractors/c-1", "DELETE"),
            ("/v1/tasks/T0001", "PUT"),
            ("/v1/tasks/T0001", "DELETE"),
            ("/v1/media/m-1", "DELETE"),
            ("/v1/workbooks/imports/preview", "POST"),
            ("/v1/mail/drafts/d-1/send", "POST"),
            ("/v1/changes", "GET"),
        ):
            headers = self.api.options(path, headers={
                "Origin": "http://localhost:8081",
                "Access-Control-Request-Method": method,
                "Access-Control-Request-Headers": "content-type,x-workbook-metadata",
            }).headers
            self.assertEqual(headers["Access-Control-Allow-Origin"], "http://localhost:8081")
            self.assertIn(method, headers["Access-Control-Allow-Methods"])
            self.assertIn("X-Workbook-Metadata", headers["Access-Control-Allow-Headers"])
            self.assertEqual(headers["Access-Control-Expose-Headers"], "Content-Disposition")

    def test_midnight_finish_replay_notification_drain_retry_and_query_validation(self):
        # 1. Midnight finish replay when building_zones is configured and completionDate is omitted.
        self.restart(building_zones={"b1-101": "America/Toronto"}, auto_process_exports=False)
        unit = self.check(self.api.get("/v1/units/b1-101"))
        route = "/v1/inspections/" + quote(unit["inspectionId"], safe="")
        edits = [rated(item["itemId"], 5) for item in unit["checklist"]]
        self.check(self.api.put(route, json=draft(unit, edits, 0, step="repairs")))
        req = {"operationId": "op-midnight-1", "revision": 1, "selectedItemIds": []}
        with patch("server.api._local_today_for_unit", return_value="2027-01-31"):
            first = self.check(self.api.post(route + "/finish", json=req))
        self.assertEqual(first["completionDate"], "2027-01-31")
        with patch("server.api._local_today_for_unit", return_value="2027-02-01"):
            self.assertEqual(self.check(self.api.post(route + "/finish", json=req)), first)
            self.check(self.api.post(route + "/finish", json={**req, "selectedItemIds": ["1"]}), 409)

        # Retry endpoint resets failed/pending jobs idempotently and rejects unknown keys with 404.
        jobs_list = self.check(self.api.get("/v1/exports/jobs"))["jobs"]
        retried = self.check(self.api.post(f"/v1/exports/jobs/{quote(jobs_list[0]['jobKey'], safe='')}/retry"))
        self.assertEqual(retried["status"], "pending")
        self.check(self.api.post("/v1/exports/jobs/missing-job/retry"), 404)

        # 2. Deferred reply notification drain when webhook runs without a notifier, then drains later.
        b103 = self.check(self.api.get("/v1/units/b1-103"))
        b103_route = "/v1/inspections/" + quote(b103["inspectionId"], safe="")
        b103_edits = [rated(item["itemId"], 4) for item in b103["items"]]
        b103_edits[2] = rated("3", 1, note="Missing smoke alarm", finalLabel="maintenance")
        self.check(self.api.put(b103_route, json=draft(b103, b103_edits, 0, step="repairs")))
        finished = self.check(self.api.post(b103_route + "/finish", json={
            "operationId": "op-drain-finish", "revision": 1,
            "selectedItemIds": ["3"], "completionDate": "2027-02-01",
        }))
        transport = mail.FakeMailTransport()
        self.restart(
            mail_transport=transport,
            reply_verifier=lambda raw, _h: json.loads(raw),
            reply_notifier=None,
        )
        c = self.check(self.api.post("/v1/contractors", json={
            "operationId": "op-drain-c", "name": "Drain Test Co", "trade": "General",
            "email": "drain@demo.invalid",
        }), 201)
        d = self.check(self.api.post("/v1/mail/drafts", json={
            "operationId": "op-drain-d", "workOrderId": finished["workOrderId"],
            "contractorId": c["contractorId"], "attachmentMediaIds": [],
        }))
        sent = self.check(self.api.post(f"/v1/mail/drafts/{d['draftId']}/send", json={
            "sendRequestId": "send-drain-1", "revision": d["revision"], "confirmed": True,
            "preview": {
                "workOrderId": finished["workOrderId"], "contractorId": c["contractorId"],
                "recipientEmail": d["recipientEmail"], "subject": d["subject"],
                "body": d["body"], "attachmentMediaIds": d["attachmentMediaIds"],
            },
        }))
        raw_reply = json.dumps({
            "providerMessageId": "drain-msg-1",
            "providerThreadId": sent["providerThreadId"],
            "recipientAddress": sent["replyTo"],
            "senderAddress": "drain@demo.invalid",
            "subject": "Re: Quote",
            "body": "Smoke alarm: CAD 40.00",
        }).encode()
        self.assertEqual(self.check(self.api.post("/v1/replies/webhook", data=raw_reply))["status"], "matched")
        # Unmatched reply must never leak into /v1/changes.
        raw_unmatched = json.dumps({
            "providerMessageId": "drain-unmatched-1",
            "recipientAddress": "nobody@inspections.invalid",
            "senderAddress": "stranger@demo.invalid",
            "subject": "Secret",
            "body": "Should stay private",
        }).encode()
        self.assertEqual(self.check(self.api.post("/v1/replies/webhook", data=raw_unmatched))["status"], "unmatched")
        changes = self.check(self.api.get("/v1/changes?after=0&limit=500"))["changes"]
        reply_changes = [ch for ch in changes if ch["entityType"] == "reply"]
        self.assertEqual(len(reply_changes), 1)
        self.assertNotIn("Should stay private", json.dumps(changes))

        delivered = []
        self.restart(reply_notifier=delivered.append)
        self.assertEqual(self.check(self.api.post("/v1/replies/notifications/drain"))["delivered"], 1)
        self.assertEqual(len(delivered), 1)
        self.assertEqual(self.check(self.api.post("/v1/replies/notifications/drain"))["delivered"], 0)

        # 3. Strict query parameter and workbook upload validation.
        self.check(self.api.get("/v1/contractors?includeDeleted=maybe"), 422)
        self.check(self.api.get("/v1/replies/inbox?after=-1"), 422)
        self.check(self.api.get("/v1/tasks/history?limit=abc"), 422)
        self.check(self.api.get("/v1/tasks?unitId=../escape"), 422)
        self.check(self.api.post(
            "/v1/workbooks/imports/preview", data=b"x",
            headers={"X-Workbook-Metadata": "%FF"},
        ), 422)
        self.check(self.api.post(
            "/v1/workbooks/imports/preview", data=b"x",
            environ_overrides={"CONTENT_LENGTH": str(11 * 1024 * 1024)},
        ), 413)
