"""HTTP integration checks using only temporary storage and fictional data."""

from base64 import b64encode
from hashlib import sha256
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from urllib.parse import quote
from zipfile import ZipFile

from demo.check import EXPECTED, WORKBOOK, rating, read_sheet
from server.api import create_app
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

    def restart(self):
        app = create_app(self.path)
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

    def test_shared_contract_examples(self):
        text = (ROOT / "shared/README.md").read_text(encoding="utf-8")
        examples = re.findall(r"```json\n(.*?)\n```", text, re.DOTALL)
        identity, body, row, request, response, metadata, export = map(json.loads, examples)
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
        self.check(self.api.post(self.route + "/reports", json=self.report_request), 422)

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
            for change in ({"purpose": "rating"}, {"itemIds": ["1"]}, {"evidenceIds": ["file"]}):
                self.check(self.api.post(endpoint, json={**self.label_request, **change}), 422)
            abstained = self.check(self.api.post(endpoint, json={**self.label_request, "itemIds": ["3"]}))
            self.assertEqual(abstained["unresolvedItemIds"], ["3"])
            model.assert_not_called()
            self.check(self.api.post(endpoint, json=self.label_request), 503)
            self.check(self.save([{"itemId": "2", "finalLabel": "damage"}], 1))
            model.assert_called_once()

    def test_report_requires_a_current_review_and_all_ratings(self):
        path = self.route + "/reports"
        edits = [rated(item["itemId"]) for item in self.unit["items"]]
        edits[-1] = {"itemId": edits[-1]["itemId"], "state": "not_inspected", "note": "Blocked"}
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
