"""Server-only Gemini Developer API transport for explicit inspection requests."""

import http.client
import json
import os
import re


DEFAULT_MODEL = "gemini-3.1-flash-lite"
HOST = "generativelanguage.googleapis.com"


def selected():
    # Stale endpoint settings must not send data to a previous provider.
    return os.getenv("INSPECTION_AI_PROVIDER", "gemini").strip().lower() != "custom"


def attachment(media_id, mime, data):
    # The mobile recorder stores M4A clips under the audio/mp4 container type.
    if mime == "audio/mp4":
        mime = "audio/m4a"
    return [{"text": f"Evidence ID: {media_id}"},
            {"inlineData": {"mimeType": mime, "data": data}}]


class Client:
    def __init__(self, error_type, decode, response_limit):
        if os.getenv("INSPECTION_AI_PROVIDER", "gemini").strip().lower() != "gemini":
            raise error_type("Check INSPECTION_AI_PROVIDER on the server.", status=503)
        self.error_type = error_type
        self.decode = decode
        self.response_limit = response_limit
        self.model = os.getenv("GEMINI_MODEL", "").strip() or DEFAULT_MODEL
        self._key = os.getenv("GEMINI_API_KEY", "").strip()
        if not self._key or not self._key.isascii() or not self._key.isprintable() or " " in self._key:
            raise error_type("Configure GEMINI_API_KEY on the server to enable AI.", status=503)
        if not re.fullmatch(r"gemini-[a-zA-Z0-9._-]{1,100}", self.model):
            raise error_type("Check GEMINI_MODEL on the server.", status=503)

    def generate(self, instructions, parts):
        payload = {
            "systemInstruction": {"parts": [{"text": instructions}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {"responseMimeType": "application/json"},
        }
        try:
            body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
            client = http.client.HTTPSConnection(HOST, timeout=120)
            try:
                client.request("POST", f"/v1beta/models/{self.model}:generateContent", body,
                               {"Content-Type": "application/json", "x-goog-api-key": self._key})
                response = client.getresponse()
                if response.status != 200:
                    raise ValueError("Gemini request failed")
                raw = response.read(self.response_limit + 1)
            finally:
                client.close()
            if len(raw) > self.response_limit:
                raise ValueError("Gemini response too large")
            envelope = self.decode(raw)
            candidates = envelope["candidates"]
            if (envelope.get("promptFeedback", {}).get("blockReason")
                    or len(candidates) != 1 or candidates[0]["finishReason"] != "STOP"):
                raise ValueError("Blocked or incomplete response")
            reply_parts = candidates[0]["content"]["parts"]
            output = self.decode("".join(part["text"] for part in reply_parts if not part.get("thought")))
            if not isinstance(output, dict):
                raise ValueError("Expected a JSON object")
            return output
        except (OSError, http.client.HTTPException, ValueError, TypeError, KeyError,
                AttributeError, IndexError, RecursionError):
            # Neither provider diagnostics nor submitted evidence belongs in API errors.
            raise self.error_type("Gemini unavailable. Retry or continue manually.", status=502) from None
