"""Exercise the Gemini wire format without credentials or outbound traffic."""

import json
import os
import unittest
from unittest.mock import patch

from server import gemini, mail, room_ai, suggestions


def response(content, finish="STOP"):
    return json.dumps({"candidates": [{"finishReason": finish, "content": {
        "parts": [{"thought": True, "text": "ignored"}, {"text": content}],
    }}]}).encode()


class GeminiTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {
            "GEMINI_API_KEY": "fixture-only",
            "INSPECTION_MODEL_URL": "https://old.invalid/chat",
            "INSPECTION_TRANSCRIBE_URL": "https://old.invalid/transcribe",
        }, clear=True)
        env.start()
        self.addCleanup(env.stop)
        transport = patch("server.gemini.http.client.HTTPSConnection")
        self.connection = transport.start()
        self.addCleanup(transport.stop)
        self.client = self.connection.return_value
        self.reply = self.client.getresponse.return_value
        self.reply.status = 200
        self.reply.read.return_value = response('{"revision":1,"items":[]}')

    def parts(self, model=gemini.DEFAULT_MODEL):
        self.connection.assert_called_once_with("generativelanguage.googleapis.com", timeout=120)
        method, path, raw, headers = self.client.request.call_args.args
        self.assertEqual((method, path), ("POST", f"/v1beta/models/{model}:generateContent"))
        self.assertEqual(headers["x-goog-api-key"], "fixture-only")
        self.assertNotIn("Authorization", headers)
        self.assertNotIn(b"fixture-only", raw)
        body = json.loads(raw)
        self.assertEqual(body["generationConfig"]["responseMimeType"], "application/json")
        self.assertTrue(body["systemInstruction"]["parts"][0]["text"])
        self.client.close.assert_called_once()
        return body["contents"][0]["parts"]

    def test_note_request_with_model_override(self):
        os.environ["GEMINI_MODEL"] = "gemini-test"
        evidence = {"revision": 1, "items": [{"note": "Paint chipped – côté gauche"}]}
        self.assertEqual(suggestions.ChatModel()(evidence), {"revision": 1, "items": []})
        self.assertEqual(json.loads(self.parts("gemini-test")[0]["text"]), evidence)

    def test_room_photo_and_voice_are_inline_media(self):
        room_ai.RoomModel()({
            "purpose": "rating", "kind": "move_out", "revision": 1, "items": [],
            "evidence": [{"mediaId": "p", "mediaKind": "photo", "contentType": "image/jpeg"},
                         {"mediaId": "v", "mediaKind": "voice", "contentType": "audio/wav"}],
            "mediaBytes": {"p": b"pic", "v": b"wav", "unlinked": b"ignore"},
        })
        parts = self.parts()
        self.assertEqual(len(parts), 5)
        self.assertEqual(parts[2]["inlineData"], {"mimeType": "image/jpeg", "data": "cGlj"})
        self.assertEqual(parts[4]["inlineData"], {"mimeType": "audio/wav", "data": "d2F2"})

    def test_draft_only_includes_opted_in_image_bytes(self):
        evidence = {"photos": [{"mediaId": "p", "contentType": "image/jpeg", "dataBase64": "cGlj"},
                               {"mediaId": "metadata-only", "contentType": "image/png"}]}
        self.reply.read.return_value = response('{"status":"ready"}')
        self.assertEqual(mail.ChatDraftModel()(evidence), {"status": "ready"})
        parts = self.parts()
        self.assertEqual(len(parts), 3)
        self.assertNotIn("dataBase64", parts[0]["text"])
        self.assertEqual(parts[2]["inlineData"]["data"], "cGlj")
        self.assertIn("dataBase64", evidence["photos"][0])

    def test_repair_uses_native_recorder_m4a_mime(self):
        room_ai.RoomModel()({
            "purpose": "repair", "kind": "move_out", "revision": 2, "items": [],
            "evidence": [{"mediaId": "v", "mediaKind": "voice", "contentType": "audio/mp4"}],
            "mediaBytes": {"v": b"clip"},
        })
        self.assertEqual(self.parts()[2]["inlineData"]["mimeType"], "audio/m4a")
        body = json.loads(self.client.request.call_args.args[2])
        self.assertEqual(body["systemInstruction"]["parts"][0]["text"], room_ai.REPAIR_INSTRUCTIONS)

    def test_missing_key_and_invalid_model_do_not_use_old_endpoint(self):
        for key, model in [("", "gemini-test"), ("test", "gemini-bad/path")]:
            os.environ.update(GEMINI_API_KEY=key, GEMINI_MODEL=model)
            for factory, error in [(suggestions.ChatModel, suggestions.SuggestionError),
                                   (room_ai.RoomModel, room_ai.RoomAIError),
                                   (mail.ChatDraftModel, mail.MailError)]:
                with self.assertRaises(error) as caught:
                    factory()
                self.assertEqual(caught.exception.status, 503)
        self.connection.assert_not_called()

    def test_incomplete_blocked_or_malformed_replies_fail_closed(self):
        for raw in [response("{}", "MAX_TOKENS"), response("{}", "SAFETY"),
                    b'{"promptFeedback":{"blockReason":"SAFETY"}}',
                    response('{"x":1,"x":2}'), response('{"x":NaN}'), response("[]"),
                    b"x" * (suggestions.MAX_RESPONSE_BYTES + 1)]:
            self.reply.read.return_value = raw
            with self.assertRaises(suggestions.SuggestionError) as caught:
                suggestions.ChatModel()({})
            self.assertEqual(caught.exception.status, 502)

    def test_provider_error_does_not_leak_or_retry(self):
        self.reply.status = 429
        with self.assertRaises(suggestions.SuggestionError) as caught:
            suggestions.ChatModel()({})
        self.assertEqual(caught.exception.status, 502)
        self.assertNotIn("fixture-only", str(caught.exception))
        self.client.request.assert_called_once()
        self.reply.read.assert_not_called()
        self.client.close.assert_called_once()
