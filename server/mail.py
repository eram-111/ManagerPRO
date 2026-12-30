"""Contractor email drafting, photo readiness gate, confirmed send, and retry reconciliation.

Pure Python standard-library module with no Flask or fixture dependency.
Installs durable SQLite tables alongside (never inside) the rebuildable ``demo``
table. Integrates seamlessly with P1 (``work_orders``, ``work_order_lines``,
``apartment_workflow_state``), P2 (``contractors``), and B4 (``media_objects``,
``media_links``) when those tables exist in the database, while also supporting
standalone snapshots/resolvers for isolated module tests and phased integration.

Key invariants:
- No external mail service or live credentials are configured; delivery uses an
  explicit pluggable ``MailTransport`` interface (with ``FakeMailTransport`` for
  deterministic tests).
- AI drafting requires an explicit online request, checks that every selected
  repair line has a clear verified photo first, passes only relevant scoped
  evidence to the model, preserves the original AI draft separately from manual
  edits, and rejects stale revisions so late responses never overwrite edits.
- Sending requires explicit confirmation, verified photo attachments (never
  local file paths or internal object keys), and an itemized cost-estimate
  request. A durable ``mail_send_requests`` row is committed before calling the
  transport. On timeout, delivery is recorded as ``uncertain`` (never ``sent``)
  and the work order stays unchanged until reconciled with the provider.
- Sending failures never roll back a completed inspection or trigger D6 exports.
"""

from __future__ import annotations

import base64
from collections.abc import Callable, Iterable, Mapping
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import re
import sqlite3
import struct
import threading
from typing import Any
from unicodedata import category
from urllib.parse import urlsplit
from uuid import uuid4

from server import gemini

DEFAULT_REPLY_DOMAIN = "inspections.invalid"
DEFAULT_SENDER_ADDRESS = "manager@inspections.invalid"
DEFAULT_STORAGE_ROOT = Path(__file__).resolve().parent / "runtime" / "media"

MAX_ID_LEN = 128
MAX_EMAIL_LEN = 254
MAX_SUBJECT_LEN = 200
MAX_BODY_LEN = 20_000
MAX_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024
MAX_AI_EVIDENCE_BYTES = 2 * 1024 * 1024
MAX_AI_RESPONSE_BYTES = 128 * 1024
MIN_PHOTO_DIMENSION = 120

URI_PREFIXES = (
    "file:", "http:", "https:", "content:", "data:", "blob:",
    "javascript:", "mailto:", "tel:",
)
EMAIL_LOCAL_BAD_CHARS = set(' ,;<>"\'\\/@?:#%')
EMAIL_DOMAIN_LABEL_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")
EMAIL_TLD_RE = re.compile(r"^[A-Za-z]{2,63}$")

COST_REQUEST_RE = re.compile(
    r"\b(?:itemi[sz]ed\s+(?:cost\s+)?(?:estimate|quote|pricing|breakdown)"
    r"|cost\s+(?:estimate|breakdown|quote)"
    r"|written\s+(?:cost|estimate|quote)"
    r"|estimate|quote|quotation|pricing"
    r"|price\s+(?:breakdown|for\s+(?:each|the))"
    r"|cost\s+for\s+(?:each|the))\b",
    re.IGNORECASE,
)
ITEMIZED_RE = re.compile(
    r"\b(?:itemi[sz]ed|per[\s-]item|each\s+item|line[\s-]by[\s-]line|breakdown)\b",
    re.IGNORECASE,
)
LIABILITY_RE = re.compile(
    r"\b(?:tenant\s+(?:is\s+)?(?:liable|at\s+fault|responsible\s+for\s+(?:paying|costs?|the\s+bill))"
    r"|tenant\s+must\s+pay"
    r"|charge\s+the\s+tenant"
    r"|bill\s+the\s+tenant"
    r"|deduct(?:ed|ion)?\s+from\s+(?:the\s+)?(?:security\s+)?deposit"
    r"|security\s+deposit\s+deduction"
    r"|who\s+pays)\b",
    re.IGNORECASE,
)

PHOTO_EXTENSIONS = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/heic": ".heic",
    "image/heif": ".heif",
}

START_DRAFT_FIELDS = {
    "operationId",
    "workOrderId",
    "contractorId",
    "unitLabel",
    "order",
    "contractor",
    "attachmentMediaIds",
    "photoClarity",
    "createNew",
}
SAVE_DRAFT_FIELDS = {
    "operationId",
    "revision",
    "recipientEmail",
    "subject",
    "body",
    "attachmentMediaIds",
    "photoClarity",
    "costRequestConfirmed",
}
REPLACE_PHOTO_FIELDS = {
    "operationId",
    "revision",
    "itemId",
    "newMediaId",
    "replaceMediaId",
    "photoClarity",
}
AI_DRAFT_FIELDS = {
    "revision",
    "explicitRequest",
    "applyToDraft",
    "photoClarity",
    "includeImageData",
    "unitLabel",
}
SEND_DRAFT_FIELDS = {
    "sendRequestId",
    "revision",
    "confirmed",
    "preview",
    "photoClarity",
}

DRAFT_AI_INSTRUCTIONS = (
    "You draft concise, professional repair estimate request emails from a property manager "
    "to a contractor using only the provided JSON work order lines and verified photo evidence. "
    "Never assign liability, fault, blame, deposit deductions, or who pays. "
    "Always include the building/unit, each listed room and item, the observed condition, "
    "and an explicit request for an itemized cost estimate (labour and materials). "
    "If any provided photo is unclear, blurry, dark, or does not show the item clearly, "
    "return JSON {\"status\":\"retake_required\",\"retakeRequests\":[{\"itemId\":\"...\",\"mediaId\":\"...\",\"reason\":\"...\",\"prompt\":\"...\"}]}. "
    "Otherwise return JSON {\"status\":\"ready\",\"subject\":\"...\",\"body\":\"...\",\"usedItemIds\":[\"...\"],\"usedMediaIds\":[\"...\"]}. "
    "Do not output markdown or invent item or media IDs."
)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS mail_threads (
    thread_id TEXT PRIMARY KEY NOT NULL,
    work_order_id TEXT NOT NULL,
    inspection_id TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    tenancy_id TEXT NOT NULL,
    unit_label TEXT NOT NULL,
    contractor_id TEXT NOT NULL,
    contractor_snapshot_json TEXT NOT NULL,
    reply_to_address TEXT NOT NULL UNIQUE,
    provider_thread_id TEXT UNIQUE,
    subject TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'awaiting_delivery', 'sent', 'replied')),
    created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    updated_at TEXT NOT NULL CHECK (length(updated_at) = 20 AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    UNIQUE (work_order_id, contractor_id)
);

CREATE TABLE IF NOT EXISTS mail_drafts (
    draft_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL REFERENCES mail_threads(thread_id),
    work_order_id TEXT NOT NULL,
    inspection_id TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    tenancy_id TEXT NOT NULL,
    contractor_id TEXT NOT NULL,
    recipient_name TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    lines_snapshot_json TEXT NOT NULL,
    line_item_ids_json TEXT NOT NULL,
    attachment_media_ids_json TEXT NOT NULL,
    photo_clarity_json TEXT NOT NULL DEFAULT '{}',
    draft_source TEXT NOT NULL CHECK (draft_source IN ('manual', 'ai', 'ai_edited')),
    ai_draft_json TEXT,
    cost_request_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (cost_request_confirmed IN (0, 1)),
    status TEXT NOT NULL CHECK (status IN ('draft', 'sending', 'uncertain', 'sent', 'failed')),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    last_error TEXT,
    created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    updated_at TEXT NOT NULL CHECK (length(updated_at) = 20 AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z')
);

CREATE TABLE IF NOT EXISTS mail_send_requests (
    send_request_id TEXT PRIMARY KEY NOT NULL,
    draft_id TEXT NOT NULL REFERENCES mail_drafts(draft_id),
    thread_id TEXT NOT NULL REFERENCES mail_threads(thread_id),
    draft_revision INTEGER NOT NULL CHECK (draft_revision > 0),
    payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
    status TEXT NOT NULL CHECK (status IN ('pending', 'uncertain', 'sent', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    provider_message_id TEXT,
    provider_thread_id TEXT,
    last_error TEXT,
    attachments_meta_json TEXT NOT NULL DEFAULT '[]',
    receipt_json TEXT,
    created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    updated_at TEXT NOT NULL CHECK (length(updated_at) = 20 AND updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    sent_at TEXT CHECK (sent_at IS NULL OR (length(sent_at) = 20 AND sent_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'))
);

CREATE TABLE IF NOT EXISTS mail_messages (
    message_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL REFERENCES mail_threads(thread_id),
    draft_id TEXT UNIQUE REFERENCES mail_drafts(draft_id),
    send_request_id TEXT UNIQUE REFERENCES mail_send_requests(send_request_id),
    direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
    provider_message_id TEXT UNIQUE,
    provider_thread_id TEXT,
    sender_address TEXT NOT NULL,
    recipient_address TEXT NOT NULL,
    reply_to_address TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    attachments_json TEXT NOT NULL,
    contractor_snapshot_json TEXT NOT NULL,
    sent_at TEXT NOT NULL CHECK (length(sent_at) = 20 AND sent_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'),
    created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z')
);

CREATE TABLE IF NOT EXISTS mail_operations (
    operation_id TEXT PRIMARY KEY NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('start_draft', 'save_draft', 'replace_photo')),
    entity_id TEXT NOT NULL,
    request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z')
);

CREATE TABLE IF NOT EXISTS mail_changes (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('mail_thread', 'mail_draft', 'mail_message', 'work_order')),
    entity_id TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('upsert', 'sent', 'uncertain', 'failed')),
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z')
);

CREATE INDEX IF NOT EXISTS idx_mail_threads_order
    ON mail_threads (work_order_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_mail_threads_unit
    ON mail_threads (unit_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_mail_drafts_thread
    ON mail_drafts (thread_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_mail_send_requests_draft
    ON mail_send_requests (draft_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_mail_messages_thread
    ON mail_messages (thread_id, sent_at, message_id);
CREATE INDEX IF NOT EXISTS idx_mail_changes_unit
    ON mail_changes (unit_id, cursor);
"""


class MailError(ValueError):
    """Structured error carrying HTTP status and field/delivery context for API adapters."""

    def __init__(
        self,
        message: str,
        status: int = 422,
        *,
        field: str | None = None,
        item_id: str | None = None,
        media_id: str | None = None,
        send_request_id: str | None = None,
        delivery_state: str | None = None,
        missing_cost_request: bool = False,
        retake_requests: list[dict[str, Any]] | None = None,
        pending_send_request_id: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.field = field
        self.item_id = item_id
        self.media_id = media_id
        self.send_request_id = send_request_id
        self.delivery_state = delivery_state
        self.missing_cost_request = missing_cost_request
        self.retake_requests = list(retake_requests or [])
        self.pending_send_request_id = pending_send_request_id

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"error": str(self)}
        if self.field is not None:
            payload["field"] = self.field
        if self.item_id is not None:
            payload["itemId"] = self.item_id
        if self.media_id is not None:
            payload["mediaId"] = self.media_id
        if self.send_request_id is not None:
            payload["sendRequestId"] = self.send_request_id
        if self.delivery_state is not None:
            payload["deliveryState"] = self.delivery_state
        if self.missing_cost_request:
            payload["missingCostRequest"] = True
        if self.retake_requests:
            payload["retakeRequests"] = list(self.retake_requests)
        if self.pending_send_request_id is not None:
            payload["pendingSendRequestId"] = self.pending_send_request_id
        return payload


class MailTransportError(RuntimeError):
    """Base error raised by pluggable mail transports."""


class TransportTimeoutError(MailTransportError):
    """Raised when transport transmission or reconciliation timed out; delivery is uncertain."""


class TransportFailureError(MailTransportError):
    """Raised when the mail provider definitively rejected or failed to accept a message."""


class MailTransport:
    """Protocol for pluggable mail delivery and send-request reconciliation."""

    def send(self, envelope: Mapping[str, Any]) -> Mapping[str, Any]:
        raise NotImplementedError("Configure a mail transport or pass FakeMailTransport in tests")

    def reconcile(self, send_request_id: str) -> Mapping[str, Any]:
        raise NotImplementedError("Configure a mail transport or pass FakeMailTransport in tests")


class FakeMailTransport(MailTransport):
    """In-memory deterministic fake transport for testing sends, timeouts, failures, and reconciliation.

    Supports scripted behaviors per call (``send_plan`` and ``reconcile_plan``):
    - ``"deliver"``: accept and record the message once, returning provider IDs.
    - ``"timeout_after_accept"``: record the message at the provider (simulating
      an accepted email whose response was lost) and raise ``TransportTimeoutError``.
    - ``"timeout_before_accept"``: do not record the message and raise ``TransportTimeoutError``.
    - ``"reject"``: definitively reject the message with ``TransportFailureError``.
    - Reconcile plan entries: ``"auto"`` (return ``sent`` if accepted else ``not_found``),
      ``"pending"``, ``"timeout"``, or ``"not_found"``.
    """

    def __init__(
        self,
        *,
        send_plan: Iterable[str] | None = None,
        reconcile_plan: Iterable[str] | None = None,
        now_fn: Callable[[], str] | None = None,
    ) -> None:
        self._send_plan = list(send_plan or [])
        self._reconcile_plan = list(reconcile_plan or [])
        self._now_fn = now_fn
        self.send_calls: list[dict[str, Any]] = []
        self.reconcile_calls: list[str] = []
        self.delivered_by_request: dict[str, dict[str, Any]] = {}
        self.delivered_envelopes: list[dict[str, Any]] = []
        self._seq = 0

    def _next_ids(self, envelope: Mapping[str, Any]) -> tuple[str, str, str]:
        self._seq += 1
        msg_id = f"prov-msg-{self._seq:04d}-{envelope['sendRequestId'][:8]}"
        thread_id = envelope.get("providerThreadId") or f"prov-thr-{self._seq:04d}-{envelope['threadId'][:8]}"
        sent_at = self._now_fn() if self._now_fn is not None else _normalize_timestamp(None)
        return msg_id, thread_id, sent_at

    def send(self, envelope: Mapping[str, Any]) -> dict[str, Any]:
        snapshot = {
            **{k: v for k, v in envelope.items() if k != "attachments"},
            "attachments": [
                {
                    "mediaId": att["mediaId"],
                    "filename": att["filename"],
                    "contentType": att["contentType"],
                    "sizeBytes": att["sizeBytes"],
                    "sha256": att["sha256"],
                    "byteLength": len(att["data"]),
                }
                for att in envelope.get("attachments", [])
            ],
        }
        self.send_calls.append(snapshot)
        action = self._send_plan.pop(0) if self._send_plan else "deliver"
        req_id = str(envelope["sendRequestId"])

        if action == "reject":
            raise TransportFailureError("Fake provider rejected the recipient address")
        if action == "timeout_before_accept":
            raise TransportTimeoutError("Simulated network timeout before provider acceptance")
        if action in ("deliver", "timeout_after_accept"):
            existing = self.delivered_by_request.get(req_id)
            if existing is None:
                msg_id, thread_id, sent_at = self._next_ids(envelope)
                existing = {
                    "providerMessageId": msg_id,
                    "providerThreadId": thread_id,
                    "sentAt": sent_at,
                }
                self.delivered_by_request[req_id] = existing
                self.delivered_envelopes.append(snapshot)
            if action == "timeout_after_accept":
                raise TransportTimeoutError("Simulated network timeout after provider acceptance")
            return dict(existing)
        raise ValueError(f"Unknown FakeMailTransport send action: {action!r}")

    def reconcile(self, send_request_id: str) -> dict[str, Any]:
        self.reconcile_calls.append(send_request_id)
        action = self._reconcile_plan.pop(0) if self._reconcile_plan else "auto"
        if action == "timeout":
            raise TransportTimeoutError("Simulated timeout while reconciling with provider")
        if action == "pending":
            return {"state": "pending"}
        if action == "not_found":
            return {"state": "not_found"}
        if action == "auto":
            record = self.delivered_by_request.get(send_request_id)
            if record is not None:
                return {"state": "sent", **record}
            return {"state": "not_found"}
        raise ValueError(f"Unknown FakeMailTransport reconcile action: {action!r}")


def _json_object_no_dupes(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("Duplicate JSON key")
        out[key] = value
    return out


def _reject_json_constant(value: str) -> Any:
    raise ValueError(f"Invalid JSON constant: {value}")


def _decode_strict_json(raw: bytes | str) -> Any:
    return json.loads(raw, object_pairs_hook=_json_object_no_dupes, parse_constant=_reject_json_constant)


class ChatDraftModel:
    """Draft with Gemini or an explicitly configured custom endpoint."""

    def __init__(self) -> None:
        self.gemini = None
        if gemini.selected():
            self.gemini = gemini.Client(MailError, _decode_strict_json, MAX_AI_RESPONSE_BYTES)
            self.model = self.gemini.model
            return
        self.model = (
            os.getenv("INSPECTION_MAIL_MODEL") or os.getenv("INSPECTION_MODEL") or ""
        ).strip()
        endpoint = (
            os.getenv("INSPECTION_MAIL_MODEL_URL") or os.getenv("INSPECTION_MODEL_URL") or ""
        ).strip()
        self.key = (
            os.getenv("INSPECTION_MAIL_MODEL_API_KEY") or os.getenv("INSPECTION_MODEL_API_KEY") or ""
        ).strip()
        try:
            url = urlsplit(endpoint)
            if (
                not self.model
                or not url.hostname
                or url.username is not None
                or url.port == 0
                or "?" in endpoint
                or "#" in endpoint
                or any(ch.isspace() for ch in endpoint)
            ):
                raise ValueError("Invalid model URL")
            if url.scheme == "https":
                self.connection = http.client.HTTPSConnection
            elif url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost", "::1"):
                self.connection = http.client.HTTPConnection
            else:
                raise ValueError("Use HTTPS or a loopback model")
        except ValueError:
            raise MailError("Check the server email drafting model configuration.", status=503) from None
        self.url = url

    def __call__(self, evidence: Mapping[str, Any]) -> dict[str, Any]:
        content = json.dumps(evidence, ensure_ascii=False, allow_nan=False)
        if len(content.encode("utf-8")) > MAX_AI_EVIDENCE_BYTES:
            raise MailError("Attached drafting evidence exceeds size limit.", status=413)
        if self.gemini:
            # Preserve the caller's image opt-in. Send bytes as actual media, never as prompt text.
            photos = [dict(photo) for photo in evidence["photos"]]
            attachments = []
            for photo in photos:
                data = photo.pop("dataBase64", None)
                if data:
                    attachments.extend(gemini.attachment(photo["mediaId"], photo["contentType"], data))
            metadata = json.dumps({**evidence, "photos": photos}, ensure_ascii=False, allow_nan=False)
            return self.gemini.generate(DRAFT_AI_INSTRUCTIONS, [{"text": metadata}, *attachments])
        try:
            client = self.connection(self.url.hostname, self.url.port, timeout=120)
            headers = {"Content-Type": "application/json"}
            if self.key:
                headers["Authorization"] = "Bearer " + self.key
            body = json.dumps(
                {
                    "model": self.model,
                    "messages": [
                        {"role": "system", "content": DRAFT_AI_INSTRUCTIONS},
                        {"role": "user", "content": content},
                    ],
                    "response_format": {"type": "json_object"},
                    "stream": False,
                },
                ensure_ascii=False,
                allow_nan=False,
            )
            try:
                client.request("POST", self.url.path or "/", body, headers)
                response = client.getresponse()
                if response.status != 200:
                    raise ValueError("Model request failed")
                raw = response.read(MAX_AI_RESPONSE_BYTES + 1)
                if len(raw) > MAX_AI_RESPONSE_BYTES:
                    raise ValueError("Model response too large")
            finally:
                client.close()
            choice = _decode_strict_json(raw)["choices"][0]
            if choice.get("finish_reason") != "stop" or choice.get("message", {}).get("refusal"):
                raise ValueError("Incomplete model response")
            parsed = _decode_strict_json(choice["message"]["content"])
            if not isinstance(parsed, dict):
                raise ValueError("Expected JSON object from model")
            return parsed
        except (
            OSError,
            http.client.HTTPException,
            ValueError,
            TypeError,
            KeyError,
            AttributeError,
            IndexError,
            RecursionError,
        ):
            raise MailError("AI email drafting is unavailable. Edit manually or retry later.", status=502) from None


_DRAFT_LOCKS_GUARD = threading.Lock()
_DRAFT_LOCKS: dict[str, tuple[threading.Lock, int]] = {}


@contextmanager
def _draft_send_lock(draft_id: str):
    """Serialize in-process send/reconcile calls for the same draft without leaking locks."""
    with _DRAFT_LOCKS_GUARD:
        lock, refs = _DRAFT_LOCKS.get(draft_id, (threading.Lock(), 0))
        _DRAFT_LOCKS[draft_id] = (lock, refs + 1)
    lock.acquire()
    try:
        yield
    finally:
        lock.release()
        with _DRAFT_LOCKS_GUARD:
            cur_lock, cur_refs = _DRAFT_LOCKS[draft_id]
            if cur_refs <= 1:
                _DRAFT_LOCKS.pop(draft_id, None)
            else:
                _DRAFT_LOCKS[draft_id] = (cur_lock, cur_refs - 1)


def _row_val(row: Any, index: int) -> Any:
    return row[index]


def _has_forbidden_inline_chars(value: str) -> bool:
    return any(category(ch) in ("Cc", "Cf", "Cs") for ch in value)


def _has_forbidden_multiline_chars(value: str) -> bool:
    for ch in value:
        cat = category(ch)
        if cat in ("Cf", "Cs"):
            return True
        if cat == "Cc" and ch not in ("\n", "\r", "\t"):
            return True
    return False


def valid_id(value: Any) -> bool:
    """Validate an opaque ID matching B1, B2, B4, P1, and P2 rules."""
    return (
        isinstance(value, str)
        and 0 < len(value) <= MAX_ID_LEN
        and value not in (".", "..")
        and "/" not in value
        and "\\" not in value
        and "://" not in value
        and not value.lower().startswith(URI_PREFIXES)
        and not any(ch.isspace() or category(ch) in ("Cc", "Cf", "Cs") for ch in value)
    )


def valid_email(value: Any) -> bool:
    """Validate a single email address matching P2 contractor validation parity."""
    if not isinstance(value, str) or _has_forbidden_inline_chars(value):
        return False
    cleaned = value.strip()
    if not cleaned or len(cleaned) > MAX_EMAIL_LEN:
        return False
    if cleaned.lower().startswith("mailto:") or cleaned.count("@") != 1:
        return False
    local, domain = cleaned.split("@", 1)
    if not local or not domain or len(local) > 64:
        return False
    if local[0] == "." or local[-1] == "." or ".." in local:
        return False
    if any(ch.isspace() or ch in EMAIL_LOCAL_BAD_CHARS for ch in local):
        return False
    if not domain.isascii():
        return False
    labels = domain.split(".")
    if len(labels) < 2:
        return False
    if not all(EMAIL_DOMAIN_LABEL_RE.match(label) for label in labels):
        return False
    return bool(EMAIL_TLD_RE.match(labels[-1]))


def _clean_email(value: Any, *, field: str = "recipientEmail", required: bool = True) -> str:
    if value is None:
        if required:
            raise MailError(f"{field} is required", field=field)
        return ""
    if not isinstance(value, str):
        raise MailError(f"{field} must be text", field=field)
    if _has_forbidden_inline_chars(value):
        raise MailError(f"{field} contains unsupported characters", field=field)
    cleaned = value.strip()
    if not cleaned:
        if required:
            raise MailError(f"{field} is required", field=field)
        return ""
    if not valid_email(cleaned):
        raise MailError(f"{field} must be a valid email address", field=field)
    return cleaned


def _clean_subject(value: Any, *, required: bool = True) -> str:
    if value is None:
        if required:
            raise MailError("Subject is required", field="subject")
        return ""
    if not isinstance(value, str):
        raise MailError("Subject must be text", field="subject")
    if "\r" in value or "\n" in value or _has_forbidden_inline_chars(value):
        raise MailError("Subject must be a single line without control characters", field="subject")
    cleaned = " ".join(value.split())
    if required and not cleaned:
        raise MailError("Subject is required", field="subject")
    if len(cleaned) > MAX_SUBJECT_LEN:
        raise MailError(f"Subject must be {MAX_SUBJECT_LEN} characters or fewer", field="subject")
    return cleaned


def _clean_body(value: Any, *, required: bool = True) -> str:
    if value is None:
        if required:
            raise MailError("Message body is required", field="body")
        return ""
    if not isinstance(value, str):
        raise MailError("Message body must be text", field="body")
    if _has_forbidden_multiline_chars(value):
        raise MailError("Message body contains unsupported control characters", field="body")
    normalized = value.replace("\r\n", "\n").replace("\r", "\n").strip()
    if required and not normalized:
        raise MailError("Message body is required", field="body")
    if len(normalized) > MAX_BODY_LEN:
        raise MailError(f"Message body must be {MAX_BODY_LEN} characters or fewer", field="body")
    return normalized


def _clean_inline_label(value: Any, *, field: str, max_len: int = 160, required: bool = True) -> str:
    if value is None:
        if required:
            raise MailError(f"{field} is required", field=field)
        return ""
    if not isinstance(value, str):
        raise MailError(f"{field} must be text", field=field)
    if _has_forbidden_inline_chars(value):
        raise MailError(f"{field} contains unsupported characters", field=field)
    cleaned = " ".join(value.split())
    if required and not cleaned:
        raise MailError(f"{field} is required", field=field)
    if len(cleaned) > max_len:
        raise MailError(f"{field} must be {max_len} characters or fewer", field=field)
    return cleaned


def _normalize_timestamp(value: Any = None) -> str:
    if value is None:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if not isinstance(value, str):
        raise MailError("Timestamp must be an ISO-8601 UTC string")
    raw = value.strip()
    if not raw or "T" not in raw or not (raw.endswith("Z") or raw.endswith("+00:00")):
        raise MailError("Timestamp must use ISO-8601 UTC format with T and Z/+00:00")
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError as exc:
        raise MailError("Invalid ISO-8601 timestamp") from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None or parsed.utcoffset().total_seconds() != 0:
        raise MailError("Timestamp must be in UTC")
    return parsed.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _validate_unique_id_list(values: Any, *, field: str) -> list[str]:
    if not isinstance(values, list):
        raise MailError(f"{field} must be a list of IDs", field=field)
    seen: set[str] = set()
    result: list[str] = []
    for entry in values:
        if not valid_id(entry):
            raise MailError(
                f"{field} must contain opaque IDs without paths, URLs, or whitespace",
                field=field,
            )
        if entry in seen:
            raise MailError(f"Duplicate ID {entry!r} in {field}", field=field)
        seen.add(entry)
        result.append(entry)
    return result


def _validate_photo_clarity_map(value: Any) -> dict[str, dict[str, Any]]:
    if value is None:
        return {}
    if not isinstance(value, Mapping):
        raise MailError("photoClarity must be an object keyed by mediaId", field="photoClarity")
    out: dict[str, dict[str, Any]] = {}
    for media_id, entry in value.items():
        if not valid_id(media_id):
            raise MailError("Invalid mediaId in photoClarity", field="photoClarity")
        if not isinstance(entry, Mapping):
            raise MailError("Each photoClarity entry must be an object", field="photoClarity", media_id=media_id)
        clear = entry.get("clear")
        if type(clear) is not bool:
            raise MailError("photoClarity.clear must be a boolean", field="photoClarity", media_id=media_id)
        reason_raw = entry.get("reason", "")
        reason = _clean_inline_label(reason_raw, field="photoClarity.reason", max_len=240, required=not clear)
        out[media_id] = {"clear": clear, "reason": reason}
    return out


def _validate_payload_dict(payload: Any, allowed_fields: set[str]) -> Mapping[str, Any]:
    if not isinstance(payload, Mapping):
        raise MailError("Expected a JSON object payload")
    unknown = set(payload.keys()) - allowed_fields
    if unknown:
        raise MailError(f"Unknown field: {sorted(unknown)[0]}")
    try:
        json.dumps(dict(payload), allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise MailError("Payload must be valid finite JSON") from exc
    return payload


def _canonical_hash(material: Any) -> str:
    encoded = json.dumps(
        material,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")
    return sha256(encoded).hexdigest()


def check_cost_estimate_request(subject: str, body: str) -> dict[str, Any]:
    """Check whether the email clearly asks the contractor for a cost estimate."""
    combined = f"{subject or ''}\n{body or ''}"
    present = bool(COST_REQUEST_RE.search(combined))
    itemized = bool(ITEMIZED_RE.search(combined))
    reason = None if present else "Include a request for an itemized cost estimate before sending."
    return {"present": present, "itemized": itemized, "reason": reason}


def has_liability_language(text: str) -> bool:
    """Return True if text assigns tenant fault, liability, or payment responsibility."""
    return bool(LIABILITY_RE.search(text or ""))


def inspect_image_dimensions(data: bytes, content_type: str) -> tuple[int, int] | None:
    """Parse pixel width and height from PNG, JPEG, or WebP headers using stdlib only."""
    if not isinstance(data, (bytes, bytearray)) or len(data) < 12:
        return None
    if content_type == "image/png":
        if len(data) >= 24 and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
            width, height = struct.unpack_from(">II", data, 16)
            return (width, height) if width > 0 and height > 0 else None
        return None
    if content_type == "image/jpeg":
        if data[:2] != b"\xff\xd8":
            return None
        pos = 2
        length = len(data)
        sof_markers = {
            0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
            0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF,
        }
        while pos + 4 <= length:
            if data[pos] != 0xFF:
                return None
            while pos < length and data[pos] == 0xFF:
                pos += 1
            if pos >= length:
                return None
            marker = data[pos]
            pos += 1
            if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
                continue
            if pos + 2 > length:
                return None
            seg_len = struct.unpack_from(">H", data, pos)[0]
            if seg_len < 2 or pos + seg_len > length:
                return None
            if marker in sof_markers:
                if seg_len < 7:
                    return None
                height, width = struct.unpack_from(">HH", data, pos + 3)
                return (width, height) if width > 0 and height > 0 else None
            pos += seg_len
        return None
    if content_type == "image/webp":
        if len(data) < 30 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
            return None
        chunk = data[12:16]
        if chunk == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
            width, height = struct.unpack_from("<HH", data, 26)
            return (width & 0x3FFF, height & 0x3FFF)
        if chunk == b"VP8L" and len(data) >= 25 and data[20] == 0x2F:
            bits = struct.unpack_from("<I", data, 21)[0]
            width = (bits & 0x3FFF) + 1
            height = ((bits >> 14) & 0x3FFF) + 1
            return (width, height)
        if chunk == b"VP8X" and len(data) >= 30:
            width = 1 + int.from_bytes(data[24:27], "little")
            height = 1 + int.from_bytes(data[27:30], "little")
            return (width, height)
        return None
    return None


def _safe_attachment_filename(room: str, name: str, media_id: str, content_type: str) -> str:
    ext = PHOTO_EXTENSIONS.get(content_type, ".img")
    slug_source = f"{room}-{name}".lower()
    slug = re.sub(r"[^a-z0-9]+", "-", slug_source).strip("-")[:48] or "photo"
    short_id = re.sub(r"[^a-z0-9]+", "", media_id.lower())[-8:] or "item"
    return f"{slug}-{short_id}{ext}"


def _rating_label(rating: Any) -> str:
    labels = {
        5: "5/5 (Excellent)",
        4: "4/5 (Good)",
        3: "3/5 (Fair)",
        2: "2/5 (Poor)",
        1: "1/5 (Unsafe)",
    }
    return labels.get(rating, "Unrated")


def build_manual_draft_content(
    *,
    unit_label: str,
    contractor: Mapping[str, Any],
    lines: list[Mapping[str, Any]],
) -> tuple[str, str]:
    """Generate a neutral, editable estimate-request subject and body from order lines."""
    count = len(lines)
    noun = "item" if count == 1 else "items"
    has_unsafe = any(line.get("afterRating") == 1 for line in lines)
    urgency_prefix = "Urgent estimate request" if has_unsafe else "Estimate request"
    subject = _clean_subject(f"{urgency_prefix} — {unit_label} ({count} repair {noun})")

    greeting_name = contractor.get("name") or "Contractor"
    body_lines = [
        f"Hello {greeting_name},",
        "",
        f"Could you please provide an itemized cost estimate (labour and materials) for the following work at {unit_label}?",
        "",
    ]
    for idx, line in enumerate(lines, start=1):
        action = "Replace" if line.get("action") == "replace" else "Repair"
        room = line.get("room") or "General"
        name = line.get("name") or f"Item {line.get('itemId', idx)}"
        condition = _rating_label(line.get("afterRating"))
        note = (line.get("note") or "").strip()
        detail = f"{idx}. {room} — {name} ({action}, condition: {condition})"
        if note:
            detail += f": {note}"
        body_lines.append(detail)
    body_lines.extend([
        "",
        "Please reply with an itemized quote per line item and your earliest availability.",
        "Verified inspection photos for the listed items are attached where available.",
        "",
        "Thank you,",
        "Property Management",
    ])
    return subject, _clean_body("\n".join(body_lines))


def _table_exists(db: sqlite3.Connection, table_name: str) -> bool:
    row = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table_name,),
    ).fetchone()
    return row is not None


@contextmanager
def _write_transaction(db: sqlite3.Connection):
    if db.in_transaction:
        raise RuntimeError("Modify mail records on an idle SQLite connection")
    prior_fk = _row_val(db.execute("PRAGMA foreign_keys").fetchone(), 0)
    db.execute("PRAGMA foreign_keys = ON")
    try:
        db.execute("BEGIN IMMEDIATE")
        yield
        db.execute("COMMIT")
    except BaseException:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise
    finally:
        if db.in_transaction:
            db.execute("ROLLBACK")
        db.execute(f"PRAGMA foreign_keys = {'ON' if prior_fk else 'OFF'}")


def initialize(db: sqlite3.Connection) -> None:
    """Create durable contractor mail tables outside a transaction, separate from demo."""
    if db.in_transaction:
        raise RuntimeError("Initialize mail tables outside a transaction")
    prior_fk = _row_val(db.execute("PRAGMA foreign_keys").fetchone(), 0)
    try:
        db.executescript(SCHEMA_SQL)
    finally:
        if not db.in_transaction:
            db.execute(f"PRAGMA foreign_keys = {'ON' if prior_fk else 'OFF'}")


def _validate_order_snapshot(order: Any, expected_work_order_id: str) -> dict[str, Any]:
    if not isinstance(order, Mapping):
        raise MailError("Work order details are required", field="order")
    work_order_id = order.get("workOrderId")
    if work_order_id != expected_work_order_id or not valid_id(work_order_id):
        raise MailError("workOrderId does not match order snapshot", field="workOrderId")
    inspection_id = order.get("inspectionId")
    unit_id = order.get("unitId")
    tenancy_id = order.get("tenancyId")
    for field_name, val in (
        ("inspectionId", inspection_id),
        ("unitId", unit_id),
        ("tenancyId", tenancy_id),
    ):
        if not valid_id(val):
            raise MailError(f"Invalid {field_name} in work order", field=field_name)
    raw_lines = order.get("lines")
    if not isinstance(raw_lines, list) or not raw_lines:
        raise MailError("Work order must include at least one repair line", field="lines")
    seen_items: set[str] = set()
    lines: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw_lines):
        if not isinstance(entry, Mapping):
            raise MailError("Each work order line must be an object", field="lines")
        item_id = entry.get("itemId")
        if not valid_id(item_id):
            raise MailError("Invalid itemId in work order line", field="lines")
        if item_id in seen_items:
            raise MailError("Duplicate itemId in work order lines", field="lines", item_id=item_id)
        seen_items.add(item_id)
        room = _clean_inline_label(entry.get("room"), field="room", max_len=120)
        name = _clean_inline_label(entry.get("name"), field="name", max_len=160)
        action = entry.get("action", "repair")
        if action not in ("repair", "replace"):
            raise MailError("Line action must be 'repair' or 'replace'", field="lines", item_id=item_id)
        after_rating = entry.get("afterRating")
        if after_rating is not None and (type(after_rating) is not int or not 1 <= after_rating <= 5):
            raise MailError("Line afterRating must be an integer 1-5 or null", field="lines", item_id=item_id)
        note_raw = entry.get("note", "")
        if note_raw is None:
            note_raw = ""
        if not isinstance(note_raw, str) or _has_forbidden_multiline_chars(note_raw):
            raise MailError("Line note contains unsupported characters", field="lines", item_id=item_id)
        media_ids = _validate_unique_id_list(entry.get("mediaIds", []), field="mediaIds")
        lines.append({
            "position": idx,
            "itemId": item_id,
            "room": room,
            "name": name,
            "action": action,
            "afterRating": after_rating,
            "note": note_raw.replace("\r\n", "\n").replace("\r", "\n").strip(),
            "mediaIds": media_ids,
        })
    return {
        "workOrderId": work_order_id,
        "inspectionId": inspection_id,
        "unitId": unit_id,
        "tenancyId": tenancy_id,
        "status": order.get("status", "Pending contractor contact"),
        "priority": order.get("priority", "Normal"),
        "lines": lines,
    }


def _load_work_order(
    db: sqlite3.Connection,
    work_order_id: str,
    *,
    order_snapshot: Any = None,
    order_loader: Callable[[sqlite3.Connection, str], Mapping[str, Any] | None] | None = None,
) -> dict[str, Any]:
    if not valid_id(work_order_id):
        raise MailError("Invalid workOrderId", field="workOrderId")
    if order_loader is not None:
        loaded = order_loader(db, work_order_id)
        if loaded is None:
            raise MailError("Work order not found", status=404, field="workOrderId")
        return _validate_order_snapshot(loaded, work_order_id)
    if _table_exists(db, "work_orders") and _table_exists(db, "work_order_lines"):
        row = db.execute(
            """
            SELECT work_order_id, inspection_id, unit_id, tenancy_id, status, priority
            FROM work_orders
            WHERE work_order_id = ?
            """,
            (work_order_id,),
        ).fetchone()
        if row is not None:
            line_rows = db.execute(
                """
                SELECT position, item_id, room, name, action, after_rating, note, media_ids_json
                FROM work_order_lines
                WHERE work_order_id = ?
                ORDER BY position ASC
                """,
                (work_order_id,),
            ).fetchall()
            loaded = {
                "workOrderId": _row_val(row, 0),
                "inspectionId": _row_val(row, 1),
                "unitId": _row_val(row, 2),
                "tenancyId": _row_val(row, 3),
                "status": _row_val(row, 4),
                "priority": _row_val(row, 5),
                "lines": [
                    {
                        "position": _row_val(lr, 0),
                        "itemId": _row_val(lr, 1),
                        "room": _row_val(lr, 2),
                        "name": _row_val(lr, 3),
                        "action": _row_val(lr, 4),
                        "afterRating": _row_val(lr, 5),
                        "note": _row_val(lr, 6),
                        "mediaIds": json.loads(_row_val(lr, 7)),
                    }
                    for lr in line_rows
                ],
            }
            return _validate_order_snapshot(loaded, work_order_id)
        raise MailError("Work order not found", status=404, field="workOrderId")
    if order_snapshot is not None:
        return _validate_order_snapshot(order_snapshot, work_order_id)
    raise MailError("Work order not found", status=404, field="workOrderId")


def _validate_contractor_snapshot(contractor: Any, expected_contractor_id: str, timestamp: str) -> dict[str, Any]:
    if not isinstance(contractor, Mapping):
        raise MailError("Contractor details are required", field="contractor")
    contractor_id = contractor.get("contractorId")
    if contractor_id != expected_contractor_id or not valid_id(contractor_id):
        raise MailError("contractorId does not match contractor snapshot", field="contractorId")
    if contractor.get("active") is False:
        raise MailError("Deleted contractors cannot receive new email drafts", status=409, field="contractorId")
    name = _clean_inline_label(contractor.get("name"), field="contractor.name", max_len=120)
    trade = _clean_inline_label(contractor.get("trade", "General"), field="contractor.trade", max_len=80, required=False)
    phone = _clean_inline_label(contractor.get("phone", ""), field="contractor.phone", max_len=40, required=False)
    email = _clean_email(contractor.get("email", ""), field="contractor.email", required=False)
    return {
        "contractorId": contractor_id,
        "name": name,
        "trade": trade,
        "phone": phone,
        "email": email,
        "revision": contractor.get("revision", 1),
        "active": True,
        "deletedAt": None,
        "capturedAt": timestamp,
    }


def _load_contractor_snapshot(
    db: sqlite3.Connection,
    contractor_id: str,
    *,
    timestamp: str,
    contractor_snapshot: Any = None,
    contractor_loader: Callable[[sqlite3.Connection, str], Mapping[str, Any] | None] | None = None,
) -> dict[str, Any]:
    if not valid_id(contractor_id):
        raise MailError("Invalid contractorId", field="contractorId")
    if contractor_loader is not None:
        loaded = contractor_loader(db, contractor_id)
        if loaded is None:
            raise MailError("Contractor not found", status=404, field="contractorId")
        return _validate_contractor_snapshot(loaded, contractor_id, timestamp)
    if _table_exists(db, "contractors"):
        row = db.execute(
            """
            SELECT contractor_id, name, trade, phone, email, revision, active, deleted_at
            FROM contractors
            WHERE contractor_id = ?
            """,
            (contractor_id,),
        ).fetchone()
        if row is not None:
            if not bool(_row_val(row, 6)):
                raise MailError("Deleted contractors cannot receive new email drafts", status=409, field="contractorId")
            return {
                "contractorId": _row_val(row, 0),
                "name": _row_val(row, 1),
                "trade": _row_val(row, 2),
                "phone": _row_val(row, 3),
                "email": _row_val(row, 4),
                "revision": _row_val(row, 5),
                "active": True,
                "deletedAt": None,
                "capturedAt": timestamp,
            }
        raise MailError("Contractor not found", status=404, field="contractorId")
    if contractor_snapshot is not None:
        return _validate_contractor_snapshot(contractor_snapshot, contractor_id, timestamp)
    raise MailError("Contractor not found", status=404, field="contractorId")


def _resolve_unit_label(db: sqlite3.Connection, unit_id: str, provided_label: Any = None) -> str:
    if provided_label is not None:
        return _clean_inline_label(provided_label, field="unitLabel", max_len=160)
    if _table_exists(db, "demo"):
        row = db.execute("SELECT body FROM demo WHERE key = ?", (unit_id,)).fetchone()
        if row is not None:
            try:
                unit = json.loads(_row_val(row, 0))
                building = unit.get("building") or ""
                number = unit.get("unit") or ""
                if building and number:
                    return f"{building} · Unit {number}"
            except ValueError:
                pass
    return f"Unit {unit_id}"


def _build_reply_to_address(work_order_id: str, contractor_id: str, reply_domain: str) -> str:
    domain = reply_domain.strip().lower()
    if not domain or not valid_email(f"reply@{domain}"):
        raise MailError("Invalid reply domain configuration", status=500)
    # IDs may themselves contain colons. Encode the pair without ambiguity.
    token = _canonical_hash([work_order_id, contractor_id])[:24]
    return f"reply+{token}@{domain}"


def _fetch_media_record_from_b4(
    db: sqlite3.Connection,
    media_id: str,
    *,
    load_bytes: bool,
    storage_root: Path | str,
) -> dict[str, Any] | None:
    if not (_table_exists(db, "media_objects") and _table_exists(db, "media_links")):
        return None
    row = db.execute(
        """
        SELECT media_id, object_key, content_type, media_kind, size_bytes, sha256,
               owner_unit_id, owner_tenancy_id, owner_inspection_id,
               room, observation_date, captured_at, verified
        FROM media_objects
        WHERE media_id = ?
        """,
        (media_id,),
    ).fetchone()
    if row is None:
        return None
    link_rows = db.execute(
        "SELECT item_id FROM media_links WHERE media_id = ? AND inspection_id = ? ORDER BY item_id ASC",
        (media_id, _row_val(row, 8)),
    ).fetchall()
    linked_items = [_row_val(lr, 0) for lr in link_rows]
    record: dict[str, Any] = {
        "mediaId": _row_val(row, 0),
        "contentType": _row_val(row, 2),
        "mediaKind": _row_val(row, 3),
        "sizeBytes": _row_val(row, 4),
        "sha256": _row_val(row, 5),
        "owner": {
            "unitId": _row_val(row, 6),
            "tenancyId": _row_val(row, 7),
            "inspectionId": _row_val(row, 8),
        },
        "room": _row_val(row, 9),
        "observationDate": _row_val(row, 10),
        "capturedAt": _row_val(row, 11),
        "verified": bool(_row_val(row, 12)),
        "itemIds": linked_items,
    }
    if load_bytes and record["verified"]:
        object_key = _row_val(row, 1)
        data = _read_b4_blob_verified(
            Path(storage_root),
            object_key,
            expected_size=record["sizeBytes"],
            expected_sha256=record["sha256"],
            media_id=media_id,
        )
        record["data"] = data
    return record


def _read_b4_blob_verified(
    storage_root: Path,
    object_key: str,
    *,
    expected_size: int,
    expected_sha256: str,
    media_id: str,
) -> bytes:
    if (
        not isinstance(object_key, str)
        or not object_key
        or "\\" in object_key
        or Path(object_key).is_absolute()
    ):
        raise MailError("Stored attachment metadata is invalid", status=500, media_id=media_id)
    parts = Path(object_key).parts
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise MailError("Stored attachment metadata is invalid", status=500, media_id=media_id)
    root_resolved = storage_root.resolve()
    raw_target = root_resolved.joinpath(*parts)
    probe = raw_target
    while probe != root_resolved:
        if probe.is_symlink():
            raise MailError("Stored media object cannot be a symlink", status=500, media_id=media_id)
        parent = probe.parent
        if parent == probe:
            break
        probe = parent
    resolved = raw_target.resolve()
    if not resolved.is_relative_to(root_resolved) or resolved == root_resolved:
        raise MailError("Stored media object path escapes storage root", status=500, media_id=media_id)
    if not resolved.is_file() or resolved.is_symlink():
        raise MailError("Verified photo file is missing from storage", status=500, media_id=media_id)
    data = resolved.read_bytes()
    if len(data) != expected_size or sha256(data).hexdigest() != expected_sha256:
        raise MailError("Verified photo file failed integrity check", status=500, media_id=media_id)
    return data


def _list_b4_item_photos(
    db: sqlite3.Connection,
    inspection_id: str,
    item_id: str,
    *,
    load_bytes: bool,
    storage_root: Path | str,
) -> list[dict[str, Any]]:
    if not (_table_exists(db, "media_objects") and _table_exists(db, "media_links")):
        return []
    rows = db.execute(
        """
        SELECT m.media_id
        FROM media_objects m
        JOIN media_links l ON l.media_id = m.media_id
        WHERE m.owner_inspection_id = ?
          AND l.inspection_id = ?
          AND l.item_id = ?
          AND m.media_kind = 'photo'
          AND m.verified = 1
        ORDER BY COALESCE(m.observation_date, ''), m.created_at, m.media_id
        """,
        (inspection_id, inspection_id, item_id),
    ).fetchall()
    result: list[dict[str, Any]] = []
    for r in rows:
        rec = _fetch_media_record_from_b4(
            db, _row_val(r, 0), load_bytes=load_bytes, storage_root=storage_root
        )
        if rec is not None:
            result.append(rec)
    return result


def _normalize_resolved_media(record: Mapping[str, Any], media_id: str) -> dict[str, Any]:
    owner = record.get("owner") or {}
    content_type = str(record.get("contentType") or "")
    media_kind = str(record.get("mediaKind") or ("photo" if content_type.startswith("image/") else "voice"))
    item_ids = list(record.get("itemIds") or [])
    data = record.get("data")
    size_bytes = record.get("sizeBytes")
    if size_bytes is None and isinstance(data, (bytes, bytearray)):
        size_bytes = len(data)
    digest = record.get("sha256")
    if digest is None and isinstance(data, (bytes, bytearray)):
        digest = sha256(data).hexdigest()
    if record.get("mediaId", media_id) != media_id:
        raise MailError("Media receipt ID mismatch", status=409, media_id=media_id)
    if isinstance(data, (bytes, bytearray)) and (len(data) != size_bytes or sha256(data).hexdigest() != digest):
        raise MailError("Media bytes differ from the verified receipt", status=409, media_id=media_id)
    normalized = {
        "mediaId": media_id,
        "contentType": content_type,
        "mediaKind": media_kind,
        "sizeBytes": int(size_bytes or 0),
        "sha256": str(digest or ""),
        "owner": {
            "unitId": owner.get("unitId"),
            "tenancyId": owner.get("tenancyId"),
            "inspectionId": owner.get("inspectionId"),
        },
        "room": str(record.get("room") or ""),
        "observationDate": record.get("observationDate"),
        "capturedAt": record.get("capturedAt"),
        "verified": record.get("verified") is True,
        "itemIds": item_ids,
    }
    if "clarity" in record:
        normalized["clarity"] = record["clarity"]
    if "clarityReason" in record:
        normalized["clarityReason"] = record["clarityReason"]
    if isinstance(data, (bytes, bytearray)):
        normalized["data"] = bytes(data)
    return normalized


def _resolve_media(
    db: sqlite3.Connection,
    media_id: str,
    *,
    load_bytes: bool,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None,
    storage_root: Path | str,
) -> dict[str, Any] | None:
    if media_resolver is not None:
        raw = media_resolver(media_id, load_bytes)
        if raw is None:
            return None
        return _normalize_resolved_media(raw, media_id)
    return _fetch_media_record_from_b4(db, media_id, load_bytes=load_bytes, storage_root=storage_root)


def _public_attachment_meta(
    record: Mapping[str, Any],
    *,
    lines_by_id: Mapping[str, Mapping[str, Any]],
    clarity_info: Mapping[str, Any],
) -> dict[str, Any]:
    """Build client-safe attachment metadata (never includes file paths or object keys)."""
    matching_items = [iid for iid in record.get("itemIds", []) if iid in lines_by_id]
    first_line = lines_by_id[matching_items[0]] if matching_items else {}
    room = first_line.get("room") or record.get("room") or ""
    name = first_line.get("name") or "Item"
    return {
        "mediaId": record["mediaId"],
        "filename": _safe_attachment_filename(room, name, record["mediaId"], record["contentType"]),
        "contentType": record["contentType"],
        "sizeBytes": record["sizeBytes"],
        "sha256": record["sha256"],
        "room": room,
        "itemIds": matching_items,
        "observationDate": record.get("observationDate"),
        "verified": bool(record.get("verified")),
        "clear": bool(clarity_info.get("clear", True)),
        "clarityReason": clarity_info.get("reason") or None,
    }


def _evaluate_photo_clarity(
    record: Mapping[str, Any],
    *,
    photo_clarity: Mapping[str, Mapping[str, Any]],
    min_dimension: int,
) -> dict[str, Any]:
    media_id = record["mediaId"]
    if media_id in photo_clarity and not photo_clarity[media_id]["clear"]:
        entry = photo_clarity[media_id]
        return {"clear": bool(entry["clear"]), "reason": entry.get("reason") or ""}
    if record.get("clarity") == "unclear":
        return {
            "clear": False,
            "reason": str(record.get("clarityReason") or "Photo is unclear and needs a retake."),
        }
    data = record.get("data")
    if isinstance(data, (bytes, bytearray)) and min_dimension > 0:
        dims = inspect_image_dimensions(data, record.get("contentType", ""))
        if dims is not None and (dims[0] < min_dimension or dims[1] < min_dimension):
            return {
                "clear": False,
                "reason": (
                    f"Photo resolution ({dims[0]}×{dims[1]}px) is too low to show repair detail clearly."
                ),
            }
    return {"clear": True, "reason": ""}


def _validate_attached_media_ids(
    db: sqlite3.Connection,
    *,
    inspection_id: str,
    lines_by_id: Mapping[str, Mapping[str, Any]],
    media_ids: list[str],
    load_bytes: bool,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None,
    storage_root: Path | str,
) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    line_item_set = set(lines_by_id.keys())
    for media_id in media_ids:
        rec = _resolve_media(
            db,
            media_id,
            load_bytes=load_bytes,
            media_resolver=media_resolver,
            storage_root=storage_root,
        )
        if rec is None:
            raise MailError(
                f"Unknown mediaId {media_id!r}",
                status=422,
                field="attachmentMediaIds",
                media_id=media_id,
            )
        if not rec["verified"]:
            raise MailError(
                "Attached photo is pending upload verification",
                status=409,
                field="attachmentMediaIds",
                media_id=media_id,
            )
        if rec["mediaKind"] != "photo":
            raise MailError(
                "Only verified photos can be attached to contractor emails",
                status=422,
                field="attachmentMediaIds",
                media_id=media_id,
            )
        if rec["owner"].get("inspectionId") != inspection_id:
            raise MailError(
                "Attached photo belongs to a different inspection",
                status=403,
                field="attachmentMediaIds",
                media_id=media_id,
            )
        linked_for_order = [iid for iid in rec["itemIds"] if iid in line_item_set]
        if not linked_for_order:
            raise MailError(
                "Attached photo is not linked to any repair item in this work order",
                status=422,
                field="attachmentMediaIds",
                media_id=media_id,
            )
        records.append(rec)
    return records


def assess_photo_readiness(
    db: sqlite3.Connection,
    *,
    inspection_id: str,
    lines: list[Mapping[str, Any]],
    attached_media_ids: list[str] | None = None,
    photo_clarity: Mapping[str, Mapping[str, Any]] | None = None,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    load_bytes: bool = False,
    min_dimension: int = MIN_PHOTO_DIMENSION,
) -> dict[str, Any]:
    """Assess whether every work order line has at least one clear verified linked photo."""
    clarity_map = photo_clarity or {}
    lines_by_id = {line["itemId"]: line for line in lines}
    records_by_id: dict[str, dict[str, Any]] = {}

    if attached_media_ids is not None:
        candidate_ids = list(attached_media_ids)
        for media_id in candidate_ids:
            rec = _resolve_media(
                db,
                media_id,
                load_bytes=load_bytes,
                media_resolver=media_resolver,
                storage_root=storage_root,
            )
            if (
                rec is not None
                and rec["verified"]
                and rec["mediaKind"] == "photo"
                and rec["owner"].get("inspectionId") == inspection_id
            ):
                records_by_id[media_id] = rec
    else:
        for line in lines:
            for media_id in line.get("mediaIds", []):
                if media_id in records_by_id:
                    continue
                rec = _resolve_media(
                    db,
                    media_id,
                    load_bytes=load_bytes,
                    media_resolver=media_resolver,
                    storage_root=storage_root,
                )
                if (
                    rec is not None
                    and rec["verified"]
                    and rec["mediaKind"] == "photo"
                    and rec["owner"].get("inspectionId") == inspection_id
                    and line["itemId"] in rec["itemIds"]
                ):
                    records_by_id[media_id] = rec
            if media_resolver is None and not line.get("mediaIds"):
                for rec in _list_b4_item_photos(
                    db, inspection_id, line["itemId"], load_bytes=load_bytes, storage_root=storage_root
                ):
                    records_by_id.setdefault(rec["mediaId"], rec)

    clarity_by_media: dict[str, dict[str, Any]] = {}
    for media_id, rec in records_by_id.items():
        clarity_by_media[media_id] = _evaluate_photo_clarity(
            rec, photo_clarity=clarity_map, min_dimension=min_dimension
        )

    per_line: list[dict[str, Any]] = []
    retake_requests: list[dict[str, Any]] = []
    ready_media_ids: list[str] = []
    unclear_media_ids: list[str] = []
    seen_ready: set[str] = set()
    seen_unclear: set[str] = set()

    for line in lines:
        item_id = line["itemId"]
        room = line["room"]
        name = line["name"]
        line_records = [
            rec for rec in records_by_id.values() if item_id in rec["itemIds"]
        ]
        clear_ids: list[str] = []
        unclear_ids: list[str] = []
        unclear_reasons: list[str] = []
        for rec in line_records:
            mid = rec["mediaId"]
            cl = clarity_by_media[mid]
            if cl["clear"]:
                clear_ids.append(mid)
                if mid not in seen_ready:
                    seen_ready.add(mid)
                    ready_media_ids.append(mid)
            else:
                unclear_ids.append(mid)
                if cl["reason"]:
                    unclear_reasons.append(cl["reason"])
                if mid not in seen_unclear:
                    seen_unclear.add(mid)
                    unclear_media_ids.append(mid)

        if clear_ids:
            per_line.append({
                "itemId": item_id,
                "room": room,
                "name": name,
                "status": "ready",
                "clearMediaIds": clear_ids,
                "unclearMediaIds": unclear_ids,
                "reason": None,
                "prompt": None,
            })
        elif unclear_ids:
            reason = unclear_reasons[0] if unclear_reasons else f"Photo for {room} · {name} is unclear."
            prompt = f"Retake a clear, well-lit photo of {name} in {room} showing the needed repair."
            per_line.append({
                "itemId": item_id,
                "room": room,
                "name": name,
                "status": "unclear_photo",
                "clearMediaIds": [],
                "unclearMediaIds": unclear_ids,
                "reason": reason,
                "prompt": prompt,
            })
            retake_requests.append({
                "itemId": item_id,
                "room": room,
                "name": name,
                "reasonCode": "unclear_photo",
                "mediaIds": unclear_ids,
                "reason": reason,
                "prompt": prompt,
            })
        else:
            reason = f"No verified photo attached for {room} · {name}."
            prompt = f"Take and attach a clear photo of {name} in {room} before requesting an AI draft."
            per_line.append({
                "itemId": item_id,
                "room": room,
                "name": name,
                "status": "missing_photo",
                "clearMediaIds": [],
                "unclearMediaIds": [],
                "reason": reason,
                "prompt": prompt,
            })
            retake_requests.append({
                "itemId": item_id,
                "room": room,
                "name": name,
                "reasonCode": "missing_photo",
                "mediaIds": [],
                "reason": reason,
                "prompt": prompt,
            })

    attachments = [
        _public_attachment_meta(
            rec,
            lines_by_id=lines_by_id,
            clarity_info=clarity_by_media[rec["mediaId"]],
        )
        for rec in records_by_id.values()
        if any(iid in lines_by_id for iid in rec["itemIds"])
    ]
    return {
        "allLinesClear": len(retake_requests) == 0,
        "perLine": per_line,
        "retakeRequests": retake_requests,
        "readyMediaIds": ready_media_ids,
        "unclearMediaIds": unclear_media_ids,
        "attachments": attachments,
    }


def _check_operation_replay(
    db: sqlite3.Connection,
    operation_id: str,
    action: str,
    entity_id: str | None,
    request_hash: str,
) -> dict[str, Any] | None:
    row = db.execute(
        "SELECT action, entity_id, request_hash, response_json FROM mail_operations WHERE operation_id = ?",
        (operation_id,),
    ).fetchone()
    if row is None:
        return None
    stored_action, stored_entity, stored_hash, stored_json = (
        _row_val(row, 0), _row_val(row, 1), _row_val(row, 2), _row_val(row, 3)
    )
    if stored_action != action or stored_hash != request_hash:
        raise MailError("operationId was already used with a different request", status=409, field="operationId")
    if entity_id is not None and stored_entity != entity_id:
        raise MailError("operationId was already used for a different draft", status=409, field="operationId")
    return json.loads(stored_json)


def _record_operation(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    action: str,
    entity_id: str,
    request_hash: str,
    response: Mapping[str, Any],
    timestamp: str,
) -> None:
    db.execute(
        """
        INSERT INTO mail_operations
            (operation_id, action, entity_id, request_hash, response_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            operation_id,
            action,
            entity_id,
            request_hash,
            json.dumps(response, sort_keys=True, ensure_ascii=False, allow_nan=False),
            timestamp,
        ),
    )


def _append_change(
    db: sqlite3.Connection,
    *,
    operation_id: str,
    entity_type: str,
    entity_id: str,
    unit_id: str,
    action: str,
    payload: Mapping[str, Any],
    timestamp: str,
) -> int:
    cur = db.execute(
        """
        INSERT INTO mail_changes
            (operation_id, entity_type, entity_id, unit_id, action, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            operation_id,
            entity_type,
            entity_id,
            unit_id,
            action,
            json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False),
            timestamp,
        ),
    )
    return int(cur.lastrowid)


def _fetch_draft_row(db: sqlite3.Connection, draft_id: str) -> Any:
    return db.execute(
        """
        SELECT d.draft_id, d.thread_id, d.work_order_id, d.inspection_id, d.unit_id,
               d.tenancy_id, d.contractor_id, d.recipient_name, d.recipient_email,
               d.subject, d.body, d.lines_snapshot_json, d.line_item_ids_json,
               d.attachment_media_ids_json, d.photo_clarity_json, d.draft_source,
               d.ai_draft_json, d.cost_request_confirmed, d.status, d.revision,
               d.last_error, d.created_at, d.updated_at,
               t.unit_label, t.reply_to_address, t.provider_thread_id, t.contractor_snapshot_json
        FROM mail_drafts d
        JOIN mail_threads t ON t.thread_id = d.thread_id
        WHERE d.draft_id = ?
        """,
        (draft_id,),
    ).fetchone()


def _serialize_draft(
    db: sqlite3.Connection,
    row: Any,
    *,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    min_dimension: int = MIN_PHOTO_DIMENSION,
) -> dict[str, Any]:
    lines = json.loads(_row_val(row, 11))
    attachment_ids = json.loads(_row_val(row, 13))
    photo_clarity = json.loads(_row_val(row, 14))
    ai_draft_raw = _row_val(row, 16)
    subject = _row_val(row, 9)
    body = _row_val(row, 10)
    inspection_id = _row_val(row, 3)

    readiness = assess_photo_readiness(
        db,
        inspection_id=inspection_id,
        lines=lines,
        attached_media_ids=attachment_ids,
        photo_clarity=photo_clarity,
        media_resolver=media_resolver,
        storage_root=storage_root,
        load_bytes=False,
        min_dimension=min_dimension,
    )

    pending_row = db.execute(
        """
        SELECT send_request_id, status, attempts, last_error, updated_at
        FROM mail_send_requests
        WHERE draft_id = ? AND status IN ('pending', 'uncertain')
        ORDER BY updated_at DESC
        LIMIT 1
        """,
        (_row_val(row, 0),),
    ).fetchone()
    pending_send = None
    if pending_row is not None:
        pending_send = {
            "sendRequestId": _row_val(pending_row, 0),
            "status": _row_val(pending_row, 1),
            "attempts": _row_val(pending_row, 2),
            "lastError": _row_val(pending_row, 3),
            "updatedAt": _row_val(pending_row, 4),
        }

    return {
        "draftId": _row_val(row, 0),
        "threadId": _row_val(row, 1),
        "workOrderId": _row_val(row, 2),
        "inspectionId": inspection_id,
        "unitId": _row_val(row, 4),
        "tenancyId": _row_val(row, 5),
        "unitLabel": _row_val(row, 23),
        "contractorId": _row_val(row, 6),
        "contractorSnapshot": json.loads(_row_val(row, 26)),
        "recipientName": _row_val(row, 7),
        "recipientEmail": _row_val(row, 8),
        "replyTo": _row_val(row, 24),
        "providerThreadId": _row_val(row, 25),
        "subject": subject,
        "body": body,
        "lines": lines,
        "lineItemIds": json.loads(_row_val(row, 12)),
        "attachmentMediaIds": attachment_ids,
        "attachments": readiness["attachments"],
        "photoReadiness": {
            "allLinesClear": readiness["allLinesClear"],
            "perLine": readiness["perLine"],
            "retakeRequests": readiness["retakeRequests"],
            "readyMediaIds": readiness["readyMediaIds"],
            "unclearMediaIds": readiness["unclearMediaIds"],
        },
        "costRequest": check_cost_estimate_request(subject, body),
        "costRequestConfirmed": bool(_row_val(row, 17)),
        "draftSource": _row_val(row, 15),
        "aiDraft": json.loads(ai_draft_raw) if ai_draft_raw else None,
        "status": _row_val(row, 18),
        "revision": _row_val(row, 19),
        "lastError": _row_val(row, 20),
        "pendingSendRequest": pending_send,
        "createdAt": _row_val(row, 21),
        "updatedAt": _row_val(row, 22),
    }


def start_draft(
    db: sqlite3.Connection,
    payload: Mapping[str, Any],
    *,
    order_loader: Callable[[sqlite3.Connection, str], Mapping[str, Any] | None] | None = None,
    contractor_loader: Callable[[sqlite3.Connection, str], Mapping[str, Any] | None] | None = None,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    reply_domain: str = DEFAULT_REPLY_DOMAIN,
    min_dimension: int = MIN_PHOTO_DIMENSION,
    now: str | None = None,
) -> dict[str, Any]:
    """Start (or resume) a manual contractor email draft for a work order and contractor.

    Idempotent on ``operationId``. Captures a durable contractor snapshot and
    populates verified linked photos without calling AI or sending email.
    """
    _validate_payload_dict(payload, START_DRAFT_FIELDS)
    operation_id = payload.get("operationId")
    if not valid_id(operation_id):
        raise MailError("Invalid operationId", field="operationId")
    work_order_id = payload.get("workOrderId")
    contractor_id = payload.get("contractorId")
    if not valid_id(work_order_id):
        raise MailError("Invalid workOrderId", field="workOrderId")
    if not valid_id(contractor_id):
        raise MailError("Invalid contractorId", field="contractorId")
    create_new = payload.get("createNew", False)
    if type(create_new) is not bool:
        raise MailError("createNew must be a boolean", field="createNew")
    explicit_attachments = None
    if "attachmentMediaIds" in payload and payload["attachmentMediaIds"] is not None:
        explicit_attachments = _validate_unique_id_list(
            payload["attachmentMediaIds"], field="attachmentMediaIds"
        )
    photo_clarity = _validate_photo_clarity_map(payload.get("photoClarity"))
    timestamp = _normalize_timestamp(now)

    order = _load_work_order(
        db, work_order_id, order_snapshot=payload.get("order"), order_loader=order_loader
    )
    contractor = _load_contractor_snapshot(
        db,
        contractor_id,
        timestamp=timestamp,
        contractor_snapshot=payload.get("contractor"),
        contractor_loader=contractor_loader,
    )
    unit_label = _resolve_unit_label(db, order["unitId"], payload.get("unitLabel"))
    lines = order["lines"]
    lines_by_id = {line["itemId"]: line for line in lines}
    line_item_ids = [line["itemId"] for line in lines]

    if explicit_attachments is not None:
        _validate_attached_media_ids(
            db,
            inspection_id=order["inspectionId"],
            lines_by_id=lines_by_id,
            media_ids=explicit_attachments,
            load_bytes=False,
            media_resolver=media_resolver,
            storage_root=storage_root,
        )
        attachment_ids = explicit_attachments
    else:
        readiness = assess_photo_readiness(
            db,
            inspection_id=order["inspectionId"],
            lines=lines,
            attached_media_ids=None,
            photo_clarity=photo_clarity,
            media_resolver=media_resolver,
            storage_root=storage_root,
            load_bytes=False,
            min_dimension=min_dimension,
        )
        attachment_ids = list(readiness["readyMediaIds"]) + [
            mid for mid in readiness["unclearMediaIds"] if mid not in readiness["readyMediaIds"]
        ]

    subject, body = build_manual_draft_content(
        unit_label=unit_label, contractor=contractor, lines=lines
    )
    reply_to = _build_reply_to_address(work_order_id, contractor_id, reply_domain)

    request_hash = _canonical_hash({
        "action": "start_draft",
        "workOrderId": work_order_id,
        "contractorId": contractor_id,
        "unitLabel": unit_label,
        "lineItemIds": line_item_ids,
        "attachmentMediaIds": attachment_ids,
        "photoClarity": photo_clarity,
        "createNew": create_new,
    })

    with _write_transaction(db):
        replay = _check_operation_replay(db, operation_id, "start_draft", None, request_hash)
        if replay is not None:
            return replay

        thread_row = db.execute(
            "SELECT thread_id FROM mail_threads WHERE work_order_id = ? AND contractor_id = ?",
            (work_order_id, contractor_id),
        ).fetchone()
        if thread_row is None:
            thread_id = f"thr-{uuid4().hex[:12]}"
            db.execute(
                """
                INSERT INTO mail_threads (
                    thread_id, work_order_id, inspection_id, unit_id, tenancy_id,
                    unit_label, contractor_id, contractor_snapshot_json,
                    reply_to_address, provider_thread_id, subject, status,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'draft', ?, ?)
                """,
                (
                    thread_id,
                    work_order_id,
                    order["inspectionId"],
                    order["unitId"],
                    order["tenancyId"],
                    unit_label,
                    contractor_id,
                    json.dumps(contractor, sort_keys=True, ensure_ascii=False, allow_nan=False),
                    reply_to,
                    subject,
                    timestamp,
                    timestamp,
                ),
            )
            _append_change(
                db,
                operation_id=operation_id,
                entity_type="mail_thread",
                entity_id=thread_id,
                unit_id=order["unitId"],
                action="upsert",
                payload={
                    "threadId": thread_id,
                    "workOrderId": work_order_id,
                    "contractorId": contractor_id,
                    "status": "draft",
                },
                timestamp=timestamp,
            )
        else:
            thread_id = _row_val(thread_row, 0)

        existing_draft = None
        if not create_new:
            existing_draft = db.execute(
                """
                SELECT draft_id FROM mail_drafts
                WHERE thread_id = ? AND status IN ('draft', 'sending', 'uncertain', 'failed')
                ORDER BY status IN ('sending', 'uncertain') DESC, updated_at DESC, rowid DESC
                LIMIT 1
                """,
                (thread_id,),
            ).fetchone()

        if existing_draft is not None:
            draft_id = _row_val(existing_draft, 0)
        else:
            draft_id = f"drf-{uuid4().hex[:12]}"
            db.execute(
                """
                INSERT INTO mail_drafts (
                    draft_id, thread_id, work_order_id, inspection_id, unit_id,
                    tenancy_id, contractor_id, recipient_name, recipient_email,
                    subject, body, lines_snapshot_json, line_item_ids_json,
                    attachment_media_ids_json, photo_clarity_json, draft_source,
                    ai_draft_json, cost_request_confirmed, status, revision,
                    last_error, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', NULL, 0, 'draft', 1, NULL, ?, ?)
                """,
                (
                    draft_id,
                    thread_id,
                    work_order_id,
                    order["inspectionId"],
                    order["unitId"],
                    order["tenancyId"],
                    contractor_id,
                    contractor["name"],
                    contractor["email"],
                    subject,
                    body,
                    json.dumps(lines, ensure_ascii=False, allow_nan=False),
                    json.dumps(line_item_ids),
                    json.dumps(attachment_ids),
                    json.dumps(photo_clarity, sort_keys=True, ensure_ascii=False, allow_nan=False),
                    timestamp,
                    timestamp,
                ),
            )
            _append_change(
                db,
                operation_id=operation_id,
                entity_type="mail_draft",
                entity_id=draft_id,
                unit_id=order["unitId"],
                action="upsert",
                payload={
                    "draftId": draft_id,
                    "threadId": thread_id,
                    "workOrderId": work_order_id,
                    "revision": 1,
                    "status": "draft",
                },
                timestamp=timestamp,
            )

        serialized = _serialize_draft(
            db,
            _fetch_draft_row(db, draft_id),
            media_resolver=media_resolver,
            storage_root=storage_root,
            min_dimension=min_dimension,
        )
        _record_operation(
            db,
            operation_id=operation_id,
            action="start_draft",
            entity_id=draft_id,
            request_hash=request_hash,
            response=serialized,
            timestamp=timestamp,
        )
        return serialized


def save_draft(
    db: sqlite3.Connection,
    draft_id: str,
    payload: Mapping[str, Any],
    *,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    min_dimension: int = MIN_PHOTO_DIMENSION,
    now: str | None = None,
) -> dict[str, Any]:
    """Save manager edits to a contractor email draft with optimistic revision checking."""
    if not valid_id(draft_id):
        raise MailError("Invalid draftId", field="draftId")
    _validate_payload_dict(payload, SAVE_DRAFT_FIELDS)
    operation_id = payload.get("operationId")
    if not valid_id(operation_id):
        raise MailError("Invalid operationId", field="operationId")
    expected_revision = payload.get("revision")
    if type(expected_revision) is not int or expected_revision < 1:
        raise MailError("revision must be a positive integer", field="revision")
    timestamp = _normalize_timestamp(now)

    has_updates = any(
        key in payload
        for key in (
            "recipientEmail",
            "subject",
            "body",
            "attachmentMediaIds",
            "photoClarity",
            "costRequestConfirmed",
        )
    )
    if not has_updates:
        raise MailError("Provide at least one draft field to update")

    new_recipient = None
    if "recipientEmail" in payload:
        new_recipient = _clean_email(payload["recipientEmail"], field="recipientEmail", required=False)
    new_subject = None
    if "subject" in payload:
        new_subject = _clean_subject(payload["subject"], required=False)
    new_body = None
    if "body" in payload:
        new_body = _clean_body(payload["body"], required=False)
    new_attachments = None
    if "attachmentMediaIds" in payload:
        new_attachments = _validate_unique_id_list(payload["attachmentMediaIds"], field="attachmentMediaIds")
    new_clarity = None
    if "photoClarity" in payload:
        new_clarity = _validate_photo_clarity_map(payload["photoClarity"])
    new_cost_confirmed = None
    if "costRequestConfirmed" in payload:
        if type(payload["costRequestConfirmed"]) is not bool:
            raise MailError("costRequestConfirmed must be a boolean", field="costRequestConfirmed")
        new_cost_confirmed = payload["costRequestConfirmed"]

    request_hash = _canonical_hash({
        "action": "save_draft",
        "draftId": draft_id,
        "payload": dict(payload),
    })

    with _write_transaction(db):
        replay = _check_operation_replay(db, operation_id, "save_draft", draft_id, request_hash)
        if replay is not None:
            return replay

        row = _fetch_draft_row(db, draft_id)
        if row is None:
            raise MailError("Email draft not found", status=404, field="draftId")
        status = _row_val(row, 18)
        if status == "sent":
            raise MailError("Sent email drafts cannot be edited", status=409)
        if status in ("sending", "uncertain"):
            raise MailError(
                "Delivery is pending or uncertain; reconcile status before editing this draft",
                status=409,
                delivery_state="uncertain",
            )
        current_revision = _row_val(row, 19)
        if current_revision != expected_revision:
            raise MailError("Email draft revision conflict", status=409, field="revision")

        inspection_id = _row_val(row, 3)
        unit_id = _row_val(row, 4)
        thread_id = _row_val(row, 1)
        lines = json.loads(_row_val(row, 11))
        lines_by_id = {line["itemId"]: line for line in lines}

        final_attachments = (
            new_attachments if new_attachments is not None else json.loads(_row_val(row, 13))
        )
        if new_attachments is not None:
            _validate_attached_media_ids(
                db,
                inspection_id=inspection_id,
                lines_by_id=lines_by_id,
                media_ids=final_attachments,
                load_bytes=False,
                media_resolver=media_resolver,
                storage_root=storage_root,
            )

        current_clarity = json.loads(_row_val(row, 14))
        final_clarity = {**current_clarity, **new_clarity} if new_clarity is not None else current_clarity

        current_subject = _row_val(row, 9)
        current_body = _row_val(row, 10)
        final_recipient = new_recipient if new_recipient is not None else _row_val(row, 8)
        final_subject = new_subject if new_subject is not None else current_subject
        final_body = new_body if new_body is not None else current_body
        final_cost_confirmed = (
            int(new_cost_confirmed) if new_cost_confirmed is not None else int(_row_val(row, 17))
        )
        current_source = _row_val(row, 15)
        text_changed = (final_subject != current_subject) or (final_body != current_body)
        final_source = "ai_edited" if (current_source == "ai" and text_changed) else current_source
        next_revision = current_revision + 1

        db.execute(
            """
            UPDATE mail_drafts
            SET recipient_email = ?,
                subject = ?,
                body = ?,
                attachment_media_ids_json = ?,
                photo_clarity_json = ?,
                draft_source = ?,
                cost_request_confirmed = ?,
                status = 'draft',
                revision = ?,
                last_error = NULL,
                updated_at = ?
            WHERE draft_id = ?
            """,
            (
                final_recipient,
                final_subject,
                final_body,
                json.dumps(final_attachments),
                json.dumps(final_clarity, sort_keys=True, ensure_ascii=False, allow_nan=False),
                final_source,
                final_cost_confirmed,
                next_revision,
                timestamp,
                draft_id,
            ),
        )
        if final_subject:
            db.execute(
                "UPDATE mail_threads SET subject = ?, updated_at = ? WHERE thread_id = ?",
                (final_subject, timestamp, thread_id),
            )
        _append_change(
            db,
            operation_id=operation_id,
            entity_type="mail_draft",
            entity_id=draft_id,
            unit_id=unit_id,
            action="upsert",
            payload={
                "draftId": draft_id,
                "threadId": thread_id,
                "revision": next_revision,
                "draftSource": final_source,
                "status": "draft",
            },
            timestamp=timestamp,
        )

        serialized = _serialize_draft(
            db,
            _fetch_draft_row(db, draft_id),
            media_resolver=media_resolver,
            storage_root=storage_root,
            min_dimension=min_dimension,
        )
        _record_operation(
            db,
            operation_id=operation_id,
            action="save_draft",
            entity_id=draft_id,
            request_hash=request_hash,
            response=serialized,
            timestamp=timestamp,
        )
        return serialized


def replace_draft_photo(
    db: sqlite3.Connection,
    draft_id: str,
    payload: Mapping[str, Any],
    *,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    min_dimension: int = MIN_PHOTO_DIMENSION,
    now: str | None = None,
) -> dict[str, Any]:
    """Attach a newly retaken verified photo for an item, preserving manual draft edits."""
    if not valid_id(draft_id):
        raise MailError("Invalid draftId", field="draftId")
    _validate_payload_dict(payload, REPLACE_PHOTO_FIELDS)
    operation_id = payload.get("operationId")
    if not valid_id(operation_id):
        raise MailError("Invalid operationId", field="operationId")
    expected_revision = payload.get("revision")
    if type(expected_revision) is not int or expected_revision < 1:
        raise MailError("revision must be a positive integer", field="revision")
    item_id = payload.get("itemId")
    new_media_id = payload.get("newMediaId")
    replace_media_id = payload.get("replaceMediaId")
    if not valid_id(item_id):
        raise MailError("Invalid itemId", field="itemId")
    if not valid_id(new_media_id):
        raise MailError("Invalid newMediaId", field="newMediaId")
    if replace_media_id is not None and not valid_id(replace_media_id):
        raise MailError("Invalid replaceMediaId", field="replaceMediaId")
    clarity_override = _validate_photo_clarity_map(payload.get("photoClarity"))
    timestamp = _normalize_timestamp(now)

    request_hash = _canonical_hash({
        "action": "replace_photo",
        "draftId": draft_id,
        "payload": dict(payload),
    })

    with _write_transaction(db):
        replay = _check_operation_replay(db, operation_id, "replace_photo", draft_id, request_hash)
        if replay is not None:
            return replay

        row = _fetch_draft_row(db, draft_id)
        if row is None:
            raise MailError("Email draft not found", status=404, field="draftId")
        status = _row_val(row, 18)
        if status in ("sent", "sending", "uncertain"):
            raise MailError("Cannot replace photos while draft is sent or pending delivery", status=409)
        current_revision = _row_val(row, 19)
        if current_revision != expected_revision:
            raise MailError("Email draft revision conflict", status=409, field="revision")

        inspection_id = _row_val(row, 3)
        unit_id = _row_val(row, 4)
        thread_id = _row_val(row, 1)
        lines = json.loads(_row_val(row, 11))
        lines_by_id = {line["itemId"]: line for line in lines}
        if item_id not in lines_by_id:
            raise MailError("itemId is not part of this work order", status=422, field="itemId", item_id=item_id)

        rec = _resolve_media(
            db,
            new_media_id,
            load_bytes=True,
            media_resolver=media_resolver,
            storage_root=storage_root,
        )
        if rec is None:
            raise MailError("Replacement photo not found", status=422, field="newMediaId", media_id=new_media_id)
        if not rec["verified"]:
            raise MailError("Replacement photo is pending verification", status=409, field="newMediaId", media_id=new_media_id)
        if rec["mediaKind"] != "photo":
            raise MailError("Replacement evidence must be a verified photo", status=422, field="newMediaId", media_id=new_media_id)
        if rec["owner"].get("inspectionId") != inspection_id:
            raise MailError("Replacement photo belongs to a different inspection", status=403, field="newMediaId", media_id=new_media_id)
        if item_id not in rec["itemIds"]:
            raise MailError("Replacement photo is not linked to this item", status=422, field="newMediaId", media_id=new_media_id, item_id=item_id)

        current_attachments = list(json.loads(_row_val(row, 13)))
        if replace_media_id is not None:
            old = _resolve_media(db, replace_media_id, load_bytes=False,
                                 media_resolver=media_resolver, storage_root=storage_root)
            if (replace_media_id not in current_attachments or old is None
                    or item_id not in old["itemIds"] or old["owner"]["inspectionId"] != inspection_id):
                raise MailError("The photo to replace is not attached to this item",
                                status=422, field="replaceMediaId", item_id=item_id)
        next_attachments: list[str] = []
        replaced = False
        for existing_id in current_attachments:
            if replace_media_id is not None and existing_id == replace_media_id:
                if new_media_id not in next_attachments:
                    next_attachments.append(new_media_id)
                replaced = True
            elif existing_id != new_media_id:
                next_attachments.append(existing_id)
        if not replaced and new_media_id not in next_attachments:
            next_attachments.append(new_media_id)

        current_clarity = json.loads(_row_val(row, 14))
        if replace_media_id is not None:
            current_clarity.pop(replace_media_id, None)
        next_clarity = {**current_clarity, **clarity_override}
        if new_media_id not in next_clarity:
            eval_result = _evaluate_photo_clarity(
                rec, photo_clarity={}, min_dimension=min_dimension
            )
            next_clarity[new_media_id] = eval_result

        next_revision = current_revision + 1
        db.execute(
            """
            UPDATE mail_drafts
            SET attachment_media_ids_json = ?,
                photo_clarity_json = ?,
                status = 'draft',
                revision = ?,
                last_error = NULL,
                updated_at = ?
            WHERE draft_id = ?
            """,
            (
                json.dumps(next_attachments),
                json.dumps(next_clarity, sort_keys=True, ensure_ascii=False, allow_nan=False),
                next_revision,
                timestamp,
                draft_id,
            ),
        )
        _append_change(
            db,
            operation_id=operation_id,
            entity_type="mail_draft",
            entity_id=draft_id,
            unit_id=unit_id,
            action="upsert",
            payload={
                "draftId": draft_id,
                "threadId": thread_id,
                "revision": next_revision,
                "replacedMediaId": replace_media_id,
                "newMediaId": new_media_id,
            },
            timestamp=timestamp,
        )

        serialized = _serialize_draft(
            db,
            _fetch_draft_row(db, draft_id),
            media_resolver=media_resolver,
            storage_root=storage_root,
            min_dimension=min_dimension,
        )
        _record_operation(
            db,
            operation_id=operation_id,
            action="replace_photo",
            entity_id=draft_id,
            request_hash=request_hash,
            response=serialized,
            timestamp=timestamp,
        )
        return serialized


def _validate_ai_draft_response(
    raw: Any,
    *,
    lines_by_id: Mapping[str, Mapping[str, Any]],
    media_by_item: Mapping[str, set[str]],
) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise MailError("AI draft response was malformed. Edit manually or retry.", status=502)
    sent_media_ids = set().union(*media_by_item.values())
    status = raw.get("status")
    if status == "retake_required":
        raw_retakes = raw.get("retakeRequests")
        if not isinstance(raw_retakes, list) or not raw_retakes:
            raise MailError("AI retake response listed no items. Edit manually or retry.", status=502)
        validated_retakes: list[dict[str, Any]] = []
        seen_items: set[str] = set()
        for entry in raw_retakes:
            if not isinstance(entry, Mapping):
                raise MailError("AI retake entry was malformed.", status=502)
            item_id = entry.get("itemId")
            if not isinstance(item_id, str) or item_id not in lines_by_id or item_id in seen_items:
                raise MailError("AI retake response referenced an unknown or duplicate item.", status=502)
            seen_items.add(item_id)
            media_id = entry.get("mediaId")
            media_ids = sorted(media_by_item[item_id])
            if media_id is not None:
                if not isinstance(media_id, str) or media_id not in media_by_item[item_id]:
                    raise MailError("AI retake response referenced an unattached photo.", status=502)
                media_ids = [media_id]
            reason = _clean_inline_label(entry.get("reason"), field="reason", max_len=240)
            prompt = _clean_inline_label(entry.get("prompt"), field="prompt", max_len=240)
            line = lines_by_id[item_id]
            validated_retakes.append({
                "itemId": item_id,
                "room": line["room"],
                "name": line["name"],
                "reasonCode": "unclear_photo",
                "mediaIds": media_ids,
                "reason": reason,
                "prompt": prompt,
            })
        return {"status": "retake_required", "retakeRequests": validated_retakes}

    if status != "ready":
        raise MailError("AI draft response had an unsupported status. Edit manually or retry.", status=502)

    try:
        subject = _clean_subject(raw.get("subject"))
        body = _clean_body(raw.get("body"))
    except MailError:
        raise MailError("AI draft returned an invalid subject or message body.", status=502) from None

    if has_liability_language(f"{subject}\n{body}"):
        raise MailError(
            "AI draft included liability or payment-fault language and was rejected. Edit manually or retry.",
            status=502,
        )
    cost_check = check_cost_estimate_request(subject, body)
    if not cost_check["present"]:
        raise MailError(
            "AI draft omitted an itemized cost estimate request and was rejected. Edit manually or retry.",
            status=502,
        )

    used_items = raw.get("usedItemIds")
    used_media = raw.get("usedMediaIds")
    if not isinstance(used_items, list) or not used_items:
        raise MailError("AI draft omitted supporting item references.", status=502)
    if not isinstance(used_media, list) or not used_media:
        raise MailError("AI draft omitted supporting photo references.", status=502)
    clean_used_items: list[str] = []
    for item_id in used_items:
        if not isinstance(item_id, str) or item_id not in lines_by_id:
            raise MailError("AI draft referenced an unknown repair item.", status=502)
        if item_id not in clean_used_items:
            clean_used_items.append(item_id)
    if set(clean_used_items) != set(lines_by_id.keys()):
        raise MailError("AI draft did not cover every selected repair item.", status=502)
    clean_used_media: list[str] = []
    for media_id in used_media:
        if not isinstance(media_id, str) or media_id not in sent_media_ids:
            raise MailError("AI draft referenced an unattached or invalid photo.", status=502)
        if media_id not in clean_used_media:
            clean_used_media.append(media_id)

    if any(not ids.intersection(clean_used_media) for ids in media_by_item.values()):
        raise MailError("AI draft omitted photo evidence for a repair item.", status=502)
    return {
        "status": "ready",
        "subject": subject,
        "body": body,
        "usedItemIds": clean_used_items,
        "usedMediaIds": clean_used_media,
    }


def request_ai_draft(
    db: sqlite3.Connection,
    draft_id: str,
    payload: Mapping[str, Any],
    *,
    model: Callable[[Mapping[str, Any]], Mapping[str, Any]] | None = None,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    min_dimension: int = MIN_PHOTO_DIMENSION,
    now: str | None = None,
) -> dict[str, Any]:
    """Explicitly request an AI contractor email draft after verifying photo clarity.

    1. Checks that every selected line has a clear verified linked photo. If any
       line is missing a photo or has an unclear photo, returns targeted retake
       prompts immediately without calling the AI model.
    2. Passes only relevant work order lines and verified clear photo evidence to
       the AI model outside any SQLite write lock.
    3. Validates structured output, rejects stale revisions so late AI responses
       never overwrite manual edits, and stores the original AI draft separately.
    """
    if not valid_id(draft_id):
        raise MailError("Invalid draftId", field="draftId")
    _validate_payload_dict(payload, AI_DRAFT_FIELDS)
    expected_revision = payload.get("revision")
    if type(expected_revision) is not int or expected_revision < 1:
        raise MailError("revision must be a positive integer", field="revision")
    explicit = payload.get("explicitRequest", True)
    if explicit is not True:
        raise MailError("AI drafting requires an explicit online request", status=422, field="explicitRequest")
    apply_to_draft = payload.get("applyToDraft", False)
    if type(apply_to_draft) is not bool:
        raise MailError("applyToDraft must be a boolean", field="applyToDraft")
    include_image_data = payload.get("includeImageData", False)
    if type(include_image_data) is not bool:
        raise MailError("includeImageData must be a boolean", field="includeImageData")
    clarity_override = _validate_photo_clarity_map(payload.get("photoClarity"))
    timestamp = _normalize_timestamp(now)

    row = _fetch_draft_row(db, draft_id)
    if row is None:
        raise MailError("Email draft not found", status=404, field="draftId")
    status = _row_val(row, 18)
    if status in ("sent", "sending", "uncertain"):
        raise MailError("Cannot generate an AI draft after sending has started", status=409)
    current_revision = _row_val(row, 19)
    if current_revision != expected_revision:
        raise MailError("Email draft revision conflict", status=409, field="revision")

    inspection_id = _row_val(row, 3)
    unit_id = _row_val(row, 4)
    thread_id = _row_val(row, 1)
    unit_label = payload.get("unitLabel") or _row_val(row, 23)
    unit_label = _clean_inline_label(unit_label, field="unitLabel", max_len=160)
    contractor_snapshot = json.loads(_row_val(row, 26))
    lines = json.loads(_row_val(row, 11))
    lines_by_id = {line["itemId"]: line for line in lines}
    attachment_ids = json.loads(_row_val(row, 13))
    stored_clarity = json.loads(_row_val(row, 14))
    merged_clarity = {**stored_clarity, **clarity_override}

    readiness = assess_photo_readiness(
        db,
        inspection_id=inspection_id,
        lines=lines,
        attached_media_ids=attachment_ids,
        photo_clarity=merged_clarity,
        media_resolver=media_resolver,
        storage_root=storage_root,
        load_bytes=True,
        min_dimension=min_dimension,
    )
    if not readiness["allLinesClear"]:
        # Persist any newly provided clarity flags? No — keep draft revision untouched on pre-check retake!
        serialized = _serialize_draft(
            db,
            row,
            media_resolver=media_resolver,
            storage_root=storage_root,
            min_dimension=min_dimension,
        )
        return {
            "status": "retake_required",
            "draftId": draft_id,
            "revision": current_revision,
            "retakeRequests": readiness["retakeRequests"],
            "photoReadiness": {
                "allLinesClear": False,
                "perLine": readiness["perLine"],
                "retakeRequests": readiness["retakeRequests"],
                "readyMediaIds": readiness["readyMediaIds"],
                "unclearMediaIds": readiness["unclearMediaIds"],
            },
            "draft": serialized,
        }

    # Build strictly scoped evidence containing ONLY selected lines and clear verified photos.
    ready_ids = list(readiness["readyMediaIds"])
    ready_records = _validate_attached_media_ids(
        db,
        inspection_id=inspection_id,
        lines_by_id=lines_by_id,
        media_ids=ready_ids,
        load_bytes=include_image_data,
        media_resolver=media_resolver,
        storage_root=storage_root,
    )
    photo_evidence: list[dict[str, Any]] = []
    for rec in ready_records:
        entry: dict[str, Any] = {
            "mediaId": rec["mediaId"],
            "itemIds": [iid for iid in rec["itemIds"] if iid in lines_by_id],
            "room": rec.get("room") or "",
            "contentType": rec["contentType"],
            "sizeBytes": rec["sizeBytes"],
            "sha256": rec["sha256"],
            "observationDate": rec.get("observationDate"),
        }
        if include_image_data and "data" in rec:
            entry["dataBase64"] = base64.b64encode(rec["data"]).decode("ascii")
        photo_evidence.append(entry)

    scoped_evidence = {
        "purpose": "contractor_email_draft",
        "unitLabel": unit_label,
        "contractor": {
            "name": contractor_snapshot.get("name", ""),
            "trade": contractor_snapshot.get("trade", ""),
        },
        "lines": [
            {
                "itemId": line["itemId"],
                "room": line["room"],
                "name": line["name"],
                "action": line["action"],
                "afterRating": line["afterRating"],
                "note": line["note"],
                "mediaIds": [
                    rec["mediaId"] for rec in ready_records if line["itemId"] in rec["itemIds"]
                ],
            }
            for line in lines
        ],
        "photos": photo_evidence,
    }

    provider = model if model is not None else ChatDraftModel()
    raw_result = provider(scoped_evidence)
    validated = _validate_ai_draft_response(
        raw_result,
        lines_by_id=lines_by_id,
        media_by_item={line["itemId"]: set(line["mediaIds"]) for line in scoped_evidence["lines"]},
    )

    if validated["status"] == "retake_required":
        # Update photo clarity flags for unclear media identified by the AI model, without overwriting text.
        with _write_transaction(db):
            latest_row = _fetch_draft_row(db, draft_id)
            if latest_row is None:
                raise MailError("Email draft not found", status=404, field="draftId")
            if _row_val(latest_row, 18) in ("sent", "sending", "uncertain"):
                raise MailError("Cannot apply retake feedback after sending has started", status=409)
            if _row_val(latest_row, 19) != expected_revision:
                raise MailError(
                    "Draft was edited while AI check was running; stale response discarded.",
                    status=409,
                    field="revision",
                )
            updated_clarity = dict(merged_clarity)
            for retake in validated["retakeRequests"]:
                for mid in retake["mediaIds"]:
                    updated_clarity[mid] = {"clear": False, "reason": retake["reason"]}
            next_revision = expected_revision + 1
            db.execute(
                """
                UPDATE mail_drafts
                SET photo_clarity_json = ?,
                    revision = ?,
                    updated_at = ?
                WHERE draft_id = ?
                """,
                (
                    json.dumps(updated_clarity, sort_keys=True, ensure_ascii=False, allow_nan=False),
                    next_revision,
                    timestamp,
                    draft_id,
                ),
            )
            serialized = _serialize_draft(
                db,
                _fetch_draft_row(db, draft_id),
                media_resolver=media_resolver,
                storage_root=storage_root,
                min_dimension=min_dimension,
            )
        return {
            "status": "retake_required",
            "draftId": draft_id,
            "revision": serialized["revision"],
            "retakeRequests": validated["retakeRequests"],
            "photoReadiness": serialized["photoReadiness"],
            "draft": serialized,
        }

    ai_draft_record = {
        "subject": validated["subject"],
        "body": validated["body"],
        "usedItemIds": validated["usedItemIds"],
        "usedMediaIds": validated["usedMediaIds"],
        "model": getattr(provider, "model", "configured-model"),
        "sourceRevision": expected_revision,
        "generatedAt": timestamp,
    }

    with _write_transaction(db):
        latest_row = _fetch_draft_row(db, draft_id)
        if latest_row is None:
            raise MailError("Email draft not found", status=404, field="draftId")
        if _row_val(latest_row, 18) in ("sent", "sending", "uncertain"):
            raise MailError("Cannot apply AI draft after sending has started", status=409)
        if _row_val(latest_row, 19) != expected_revision:
            raise MailError(
                "Draft was edited while AI draft was running; stale suggestion discarded.",
                status=409,
                field="revision",
            )

        next_revision = expected_revision + 1
        if apply_to_draft:
            db.execute(
                """
                UPDATE mail_drafts
                SET subject = ?,
                    body = ?,
                    attachment_media_ids_json = ?,
                    photo_clarity_json = ?,
                    draft_source = 'ai',
                    ai_draft_json = ?,
                    status = 'draft',
                    revision = ?,
                    last_error = NULL,
                    updated_at = ?
                WHERE draft_id = ?
                """,
                (
                    validated["subject"],
                    validated["body"],
                    json.dumps(ready_ids),
                    json.dumps(merged_clarity, sort_keys=True, ensure_ascii=False, allow_nan=False),
                    json.dumps(ai_draft_record, sort_keys=True, ensure_ascii=False, allow_nan=False),
                    next_revision,
                    timestamp,
                    draft_id,
                ),
            )
            db.execute(
                "UPDATE mail_threads SET subject = ?, updated_at = ? WHERE thread_id = ?",
                (validated["subject"], timestamp, thread_id),
            )
        else:
            db.execute(
                """
                UPDATE mail_drafts
                SET ai_draft_json = ?,
                    photo_clarity_json = ?,
                    revision = ?,
                    updated_at = ?
                WHERE draft_id = ?
                """,
                (
                    json.dumps(ai_draft_record, sort_keys=True, ensure_ascii=False, allow_nan=False),
                    json.dumps(merged_clarity, sort_keys=True, ensure_ascii=False, allow_nan=False),
                    next_revision,
                    timestamp,
                    draft_id,
                ),
            )
        _append_change(
            db,
            operation_id=f"ai-{draft_id}-r{next_revision}",
            entity_type="mail_draft",
            entity_id=draft_id,
            unit_id=unit_id,
            action="upsert",
            payload={
                "draftId": draft_id,
                "threadId": thread_id,
                "revision": next_revision,
                "applied": apply_to_draft,
            },
            timestamp=timestamp,
        )
        serialized = _serialize_draft(
            db,
            _fetch_draft_row(db, draft_id),
            media_resolver=media_resolver,
            storage_root=storage_root,
            min_dimension=min_dimension,
        )

    return {
        "status": "ready",
        "draftId": draft_id,
        "revision": serialized["revision"],
        "applied": apply_to_draft,
        "aiDraft": ai_draft_record,
        "draft": serialized,
    }


def _commit_confirmed_send(
    db: sqlite3.Connection,
    *,
    send_request_id: str,
    draft_id: str,
    provider_message_id: str,
    provider_thread_id: str | None,
    sent_at: str,
    sender_address: str,
    attachments_meta: list[dict[str, Any]],
    reconciled: bool,
    timestamp: str,
) -> dict[str, Any]:
    """Atomically record a provider-confirmed delivery and transition pending work order."""
    with _write_transaction(db):
        req_row = db.execute(
            "SELECT status, receipt_json FROM mail_send_requests WHERE send_request_id = ?",
            (send_request_id,),
        ).fetchone()
        if req_row is not None and _row_val(req_row, 0) == "sent" and _row_val(req_row, 1):
            return json.loads(_row_val(req_row, 1))

        row = _fetch_draft_row(db, draft_id)
        if row is None:
            raise MailError("Email draft not found", status=404, field="draftId")

        thread_id = _row_val(row, 1)
        work_order_id = _row_val(row, 2)
        unit_id = _row_val(row, 4)
        contractor_id = _row_val(row, 6)
        recipient_email = _row_val(row, 8)
        subject = _row_val(row, 9)
        body = _row_val(row, 10)
        reply_to = _row_val(row, 24)
        existing_provider_thread = _row_val(row, 25)
        contractor_snapshot_json = _row_val(row, 26)
        effective_provider_thread = existing_provider_thread or provider_thread_id

        message_id = f"msg-{uuid4().hex[:12]}"
        db.execute(
            """
            INSERT INTO mail_messages (
                message_id, thread_id, draft_id, send_request_id, direction,
                provider_message_id, provider_thread_id, sender_address,
                recipient_address, reply_to_address, subject, body,
                attachments_json, contractor_snapshot_json, sent_at, created_at
            ) VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                message_id,
                thread_id,
                draft_id,
                send_request_id,
                provider_message_id,
                effective_provider_thread,
                sender_address,
                recipient_email,
                reply_to,
                subject,
                body,
                json.dumps(attachments_meta, ensure_ascii=False, allow_nan=False),
                contractor_snapshot_json,
                sent_at,
                timestamp,
            ),
        )
        db.execute(
            """
            UPDATE mail_drafts
            SET status = 'sent', last_error = NULL, updated_at = ?
            WHERE draft_id = ?
            """,
            (timestamp, draft_id),
        )
        db.execute(
            """
            UPDATE mail_threads
            SET provider_thread_id = COALESCE(provider_thread_id, ?),
                subject = ?,
                status = CASE WHEN status = 'replied' THEN 'replied' ELSE 'sent' END,
                updated_at = ?
            WHERE thread_id = ?
            """,
            (effective_provider_thread, subject, timestamp, thread_id),
        )

        # Advance P1 work order from Pending contractor contact -> Awaiting estimate if present.
        work_order_status: str | None = None
        if _table_exists(db, "work_orders"):
            wo_row = db.execute(
                "SELECT status, revision FROM work_orders WHERE work_order_id = ?",
                (work_order_id,),
            ).fetchone()
            if wo_row is not None:
                current_wo_status = _row_val(wo_row, 0)
                if current_wo_status == "Pending contractor contact":
                    work_order_status = "Awaiting estimate"
                    db.execute(
                        """
                        UPDATE work_orders
                        SET status = 'Awaiting estimate',
                            contractor_id = ?,
                            contractor_snapshot_json = ?,
                            revision = revision + 1,
                            updated_at = ?
                        WHERE work_order_id = ?
                        """,
                        (contractor_id, contractor_snapshot_json, timestamp, work_order_id),
                    )
                    apartment_changed = False
                    if _table_exists(db, "apartment_workflow_state"):
                        apartment_changed = db.execute(
                            """
                            UPDATE apartment_workflow_state
                            SET stage = 'Awaiting estimate', updated_at = ?
                            WHERE unit_id = ?
                              AND open_work_order_id = ?
                              AND stage = 'Pending contractor contact'
                            """,
                            (timestamp, unit_id, work_order_id),
                        ).rowcount > 0
                    # P6 and P7 fold order_changes, independently of the mail feed.
                    if _table_exists(db, "order_changes"):
                        changes = [("work_order", work_order_id, {
                            "workOrderId": work_order_id, "unitId": unit_id,
                            "revision": wo_row[1] + 1, "status": work_order_status,
                            "contractorId": contractor_id, "threadId": thread_id,
                        })]
                        if apartment_changed:
                            changes.append(("apartment_status", unit_id, {
                                "unitId": unit_id, "openWorkOrderId": work_order_id, "stage": work_order_status,
                            }))
                        for kind, key, change in changes:
                            db.execute("""
                                INSERT INTO order_changes
                                    (operation_id, entity_type, entity_id, unit_id, action, payload_json, created_at)
                                VALUES (?, ?, ?, ?, 'upsert', ?, ?)
                            """, (send_request_id, kind, key, unit_id, json.dumps(change), timestamp))
                    _append_change(
                        db,
                        operation_id=send_request_id,
                        entity_type="work_order",
                        entity_id=work_order_id,
                        unit_id=unit_id,
                        action="upsert",
                        payload={
                            "workOrderId": work_order_id,
                            "status": "Awaiting estimate",
                            "contractorId": contractor_id,
                            "threadId": thread_id,
                        },
                        timestamp=timestamp,
                    )
                else:
                    work_order_status = current_wo_status

        message_payload = {
            "messageId": message_id,
            "threadId": thread_id,
            "draftId": draft_id,
            "sendRequestId": send_request_id,
            "direction": "outbound",
            "providerMessageId": provider_message_id,
            "providerThreadId": effective_provider_thread,
            "senderAddress": sender_address,
            "recipientAddress": recipient_email,
            "replyTo": reply_to,
            "subject": subject,
            "body": body,
            "attachments": attachments_meta,
            "contractorSnapshot": json.loads(contractor_snapshot_json),
            "sentAt": sent_at,
        }
        receipt = {
            "deliveryState": "sent",
            "reconciled": reconciled,
            "sendRequestId": send_request_id,
            "draftId": draft_id,
            "threadId": thread_id,
            "workOrderId": work_order_id,
            "messageId": message_id,
            "providerMessageId": provider_message_id,
            "providerThreadId": effective_provider_thread,
            "replyTo": reply_to,
            "sentAt": sent_at,
            "workOrderStatus": work_order_status,
            "attachments": attachments_meta,
            "message": message_payload,
        }
        db.execute(
            """
            UPDATE mail_send_requests
            SET status = 'sent',
                provider_message_id = ?,
                provider_thread_id = ?,
                last_error = NULL,
                receipt_json = ?,
                sent_at = ?,
                updated_at = ?
            WHERE send_request_id = ?
            """,
            (
                provider_message_id,
                effective_provider_thread,
                json.dumps(receipt, sort_keys=True, ensure_ascii=False, allow_nan=False),
                sent_at,
                timestamp,
                send_request_id,
            ),
        )
        _append_change(
            db,
            operation_id=send_request_id,
            entity_type="mail_message",
            entity_id=message_id,
            unit_id=unit_id,
            action="sent",
            payload={
                "messageId": message_id,
                "threadId": thread_id,
                "workOrderId": work_order_id,
                "providerMessageId": provider_message_id,
                "sentAt": sent_at,
            },
            timestamp=timestamp,
        )
        _append_change(
            db,
            operation_id=send_request_id,
            entity_type="mail_thread",
            entity_id=thread_id,
            unit_id=unit_id,
            action="upsert",
            payload={
                "threadId": thread_id,
                "workOrderId": work_order_id,
                "status": "sent",
                "providerThreadId": effective_provider_thread,
            },
            timestamp=timestamp,
        )
        return receipt


def _mark_send_uncertain_or_failed(
    db: sqlite3.Connection,
    *,
    send_request_id: str,
    draft_id: str,
    thread_id: str,
    unit_id: str,
    new_status: str,
    error_message: str,
    timestamp: str,
    receipt: dict[str, Any] | None = None,
) -> None:
    with _write_transaction(db):
        changed = db.execute(
            """
            UPDATE mail_send_requests
            SET status = ?, last_error = ?, updated_at = ?, receipt_json = ?
            WHERE send_request_id = ? AND status IN ('pending', 'uncertain')
            """,
            (new_status, error_message, timestamp, json.dumps(receipt) if receipt else None, send_request_id),
        )
        if not changed.rowcount:
            raise MailError("Delivery status changed. Refresh the draft.", status=409)
        db.execute(
            """
            UPDATE mail_drafts
            SET status = ?, last_error = ?, updated_at = ?
            WHERE draft_id = ? AND status != 'sent'
            """,
            (new_status, error_message, timestamp, draft_id),
        )
        thread_status = "awaiting_delivery" if new_status == "uncertain" else "draft"
        db.execute(
            """
            UPDATE mail_threads
            SET status = CASE WHEN status IN ('sent', 'replied') THEN status ELSE ? END,
                updated_at = ?
            WHERE thread_id = ?
            """,
            (thread_status, timestamp, thread_id),
        )
        _append_change(
            db,
            operation_id=send_request_id,
            entity_type="mail_draft",
            entity_id=draft_id,
            unit_id=unit_id,
            action=new_status,
            payload={
                "draftId": draft_id,
                "sendRequestId": send_request_id,
                "status": new_status,
                "error": error_message,
            },
            timestamp=timestamp,
        )


def _validate_provider_send_result(result: Any, fallback_timestamp: str) -> tuple[str, str | None, str]:
    if not isinstance(result, Mapping):
        raise TransportTimeoutError("Mail provider returned an unreadable delivery response")
    provider_msg_id = result.get("providerMessageId")
    if not isinstance(provider_msg_id, str) or not provider_msg_id.strip() or _has_forbidden_inline_chars(provider_msg_id):
        raise TransportTimeoutError("Mail provider response omitted a valid providerMessageId")
    provider_thr_id = result.get("providerThreadId")
    if provider_thr_id is not None:
        if not isinstance(provider_thr_id, str) or not provider_thr_id.strip() or _has_forbidden_inline_chars(provider_thr_id):
            raise TransportTimeoutError("Mail provider returned an invalid providerThreadId")
        provider_thr_id = provider_thr_id.strip()
    raw_sent_at = result.get("sentAt")
    try:
        sent_at = _normalize_timestamp(raw_sent_at) if raw_sent_at is not None else fallback_timestamp
    except MailError:
        raise TransportTimeoutError("Mail provider returned an invalid delivery time") from None
    return provider_msg_id.strip(), provider_thr_id, sent_at


def send_draft(
    db: sqlite3.Connection,
    draft_id: str,
    payload: Mapping[str, Any],
    *,
    transport: MailTransport,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    sender_address: str = DEFAULT_SENDER_ADDRESS,
    min_dimension: int = MIN_PHOTO_DIMENSION,
    now: str | None = None,
) -> dict[str, Any]:
    """Send a confirmed contractor email with verified attachments and timeout reconciliation.

    - Requires ``confirmed: True``, valid recipient email, subject, body, and an
      itemized cost-estimate request.
    - Verifies every attached photo (existence, ownership, item link, SHA-256 bytes,
      clarity, and total size limit) before persisting durable send intent.
    - If a prior attempt with ``sendRequestId`` timed out (``uncertain`` or
      ``pending``), reconciles with ``transport.reconcile(send_request_id)``
      BEFORE deciding whether to retransmit. Never sends a duplicate when the
      provider already accepted the message, and never marks uncertain delivery
      as sent.
    - Never rolls back a completed inspection on failure.
    """
    if not valid_id(draft_id):
        raise MailError("Invalid draftId", field="draftId")
    if transport is None:
        raise MailError("Mail transport is not configured.", status=503)
    _validate_payload_dict(payload, SEND_DRAFT_FIELDS)
    if "preview" in payload and not isinstance(payload["preview"], Mapping):
        raise MailError("Expected an email preview", field="preview")
    send_request_id = payload.get("sendRequestId")
    if not valid_id(send_request_id):
        raise MailError("Invalid sendRequestId", field="sendRequestId")
    expected_revision = payload.get("revision")
    if type(expected_revision) is not int or expected_revision < 1:
        raise MailError("revision must be a positive integer", field="revision")
    if payload.get("confirmed") is not True:
        raise MailError(
            "Explicit manager confirmation is required before sending an email.",
            status=422,
            field="confirmed",
        )
    clarity_override = _validate_photo_clarity_map(payload.get("photoClarity"))
    sender_clean = _clean_email(sender_address, field="senderAddress", required=True)
    timestamp = _normalize_timestamp(now)

    with _draft_send_lock(draft_id):
        return _send_draft_locked(
            db,
            draft_id,
            send_request_id=send_request_id,
            expected_revision=expected_revision,
            preview=payload.get("preview"),
            clarity_override=clarity_override,
            transport=transport,
            media_resolver=media_resolver,
            storage_root=storage_root,
            sender_clean=sender_clean,
            min_dimension=min_dimension,
            timestamp=timestamp,
        )


def _send_draft_locked(
    db: sqlite3.Connection,
    draft_id: str,
    *,
    send_request_id: str,
    expected_revision: int,
    preview: Any,
    clarity_override: dict[str, dict[str, Any]],
    transport: MailTransport,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None,
    storage_root: Path | str,
    sender_clean: str,
    min_dimension: int,
    timestamp: str,
) -> dict[str, Any]:
    # Read current draft snapshot and validate content + verified attachments BEFORE write lock.
    row = _fetch_draft_row(db, draft_id)
    if row is None:
        raise MailError("Email draft not found", status=404, field="draftId")

    thread_id = _row_val(row, 1)
    work_order_id = _row_val(row, 2)
    inspection_id = _row_val(row, 3)
    unit_id = _row_val(row, 4)
    recipient_email = _clean_email(_row_val(row, 8), field="recipientEmail", required=True)
    subject = _clean_subject(_row_val(row, 9), required=True)
    body = _clean_body(_row_val(row, 10), required=True)
    reply_to = _row_val(row, 24)
    provider_thread_id = _row_val(row, 25)
    lines = json.loads(_row_val(row, 11))
    lines_by_id = {line["itemId"]: line for line in lines}
    attachment_ids = json.loads(_row_val(row, 13))
    merged_clarity = {**json.loads(_row_val(row, 14)), **clarity_override}

    if preview is not None:
        if not isinstance(preview, Mapping) or (
            preview.get("workOrderId") != work_order_id
            or preview.get("contractorId") != row[6]
            or _clean_email(preview.get("recipientEmail")) != recipient_email
            or _clean_subject(preview.get("subject")) != subject
            or _clean_body(preview.get("body")) != body
            or preview.get("attachmentMediaIds") != attachment_ids
        ):
            raise MailError("Preview differs from the saved draft. Save changes and review again.",
                            status=409, field="preview")

    cost_check = check_cost_estimate_request(subject, body)
    if not cost_check["present"]:
        raise MailError(
            cost_check["reason"],
            status=422,
            field="body",
            missing_cost_request=True,
        )

    # Replaying an acknowledged send must not depend on the media still
    # being available. A sent draft is immutable.
    if row[18] == "sent":
        previous = db.execute("""
            SELECT receipt_json FROM mail_send_requests
            WHERE draft_id = ? AND send_request_id = ? AND draft_revision = ? AND status = 'sent'
        """, (draft_id, send_request_id, expected_revision)).fetchone()
        if previous:
            return json.loads(previous[0])
        raise MailError("Email draft has already been sent", status=409)

    attachment_records = _validate_attached_media_ids(
        db,
        inspection_id=inspection_id,
        lines_by_id=lines_by_id,
        media_ids=attachment_ids,
        load_bytes=True,
        media_resolver=media_resolver,
        storage_root=storage_root,
    )
    total_bytes = 0
    attachments_meta: list[dict[str, Any]] = []
    envelope_attachments: list[dict[str, Any]] = []
    for rec in attachment_records:
        clarity = _evaluate_photo_clarity(rec, photo_clarity=merged_clarity, min_dimension=min_dimension)
        if not clarity["clear"]:
            raise MailError(
                f"Attached photo {rec['mediaId']} is marked unclear ({clarity['reason']}); retake or remove it before sending.",
                status=422,
                field="attachmentMediaIds",
                media_id=rec["mediaId"],
            )
        data = rec.get("data")
        if not isinstance(data, (bytes, bytearray)) or len(data) == 0:
            raise MailError(
                "Verified attachment bytes could not be loaded for sending",
                status=500,
                media_id=rec["mediaId"],
            )
        total_bytes += len(data)
        if total_bytes > MAX_ATTACHMENT_TOTAL_BYTES:
            raise MailError(
                "Total email attachment size exceeds the 20 MiB limit",
                status=413,
                field="attachmentMediaIds",
            )
        meta = _public_attachment_meta(rec, lines_by_id=lines_by_id, clarity_info=clarity)
        attachments_meta.append(meta)
        envelope_attachments.append({**meta, "data": bytes(data)})

    payload_hash = _canonical_hash({
        "draftId": draft_id,
        "recipientEmail": recipient_email,
        "replyTo": reply_to,
        "subject": subject,
        "body": body,
        "attachments": [
            {"mediaId": att["mediaId"], "sha256": att["sha256"]}
            for att in attachments_meta
        ],
    })

    # Phase 1: Durable intent and idempotency / uncertain-send gating inside BEGIN IMMEDIATE.
    needs_reconcile = False
    with _write_transaction(db):
        existing_req = db.execute(
            """
            SELECT draft_id, draft_revision, payload_hash, status, receipt_json
            FROM mail_send_requests
            WHERE send_request_id = ?
            """,
            (send_request_id,),
        ).fetchone()
        if existing_req is not None:
            if existing_req[0] != draft_id or existing_req[1] != expected_revision or existing_req[2] != payload_hash:
                raise MailError("sendRequestId was already used with a different email payload",
                                status=409, field="sendRequestId", send_request_id=send_request_id)
            if existing_req[3] == "sent" and existing_req[4]:
                return json.loads(existing_req[4])
            needs_reconcile = existing_req[3] in ("uncertain", "pending")

        # Apply the same gates to retries. A previously rejected key must
        # never reopen a delivered draft or supersede another pending send.
        latest_row = _fetch_draft_row(db, draft_id)
        if latest_row is None:
            raise MailError("Email draft not found", status=404, field="draftId")
        if latest_row[18] == "sent":
            raise MailError("Email draft has already been sent", status=409)
        if row[19] != expected_revision or latest_row[19] != expected_revision:
            raise MailError("Email draft revision conflict", status=409, field="revision")
        other_draft = db.execute("""
            SELECT 1 FROM mail_send_requests
            WHERE thread_id = ? AND draft_id <> ? AND status IN ('pending', 'uncertain')
            LIMIT 1
        """, (thread_id, draft_id)).fetchone()
        if other_draft:
            raise MailError("Check delivery of the earlier draft in this thread before sending.", status=409)
        unresolved = db.execute("""
            SELECT send_request_id FROM mail_send_requests
            WHERE draft_id = ? AND send_request_id <> ? AND status IN ('pending', 'uncertain')
            LIMIT 1
        """, (draft_id, send_request_id)).fetchone()
        if unresolved is not None:
            raise MailError("Reconcile the earlier send attempt before resending.",
                            status=409, field="sendRequestId", delivery_state="uncertain",
                            pending_send_request_id=unresolved[0])
        if not needs_reconcile and _table_exists(db, "contractors"):
            _load_contractor_snapshot(db, row[6], timestamp=timestamp)
        if existing_req is not None:
            db.execute("""
                UPDATE mail_send_requests SET status = 'pending', receipt_json = NULL, attempts = attempts + 1, updated_at = ?
                WHERE send_request_id = ?
            """, (timestamp, send_request_id))
        else:
            db.execute(
                """
                INSERT INTO mail_send_requests (
                    send_request_id, draft_id, thread_id, draft_revision,
                    payload_hash, status, attempts, provider_message_id,
                    provider_thread_id, last_error, attachments_meta_json, receipt_json,
                    created_at, updated_at, sent_at
                ) VALUES (?, ?, ?, ?, ?, 'pending', 1, NULL, NULL, NULL, ?, NULL, ?, ?, NULL)
                """,
                (
                    send_request_id,
                    draft_id,
                    thread_id,
                    expected_revision,
                    payload_hash,
                    json.dumps(attachments_meta, ensure_ascii=False, allow_nan=False),
                    timestamp,
                    timestamp,
                ),
            )
        db.execute(
            "UPDATE mail_drafts SET status = 'sending', last_error = NULL, updated_at = ? WHERE draft_id = ?",
            (timestamp, draft_id),
        )

    # Phase 2: External provider reconcile and/or send (strictly outside SQLite write lock).
    should_send = True
    if needs_reconcile:
        try:
            recon = transport.reconcile(send_request_id)
        except (TransportTimeoutError, OSError) as exc:
            err = str(exc) or "Provider reconciliation timed out; delivery status remains uncertain."
            _mark_send_uncertain_or_failed(
                db,
                send_request_id=send_request_id,
                draft_id=draft_id,
                thread_id=thread_id,
                unit_id=unit_id,
                new_status="uncertain",
                error_message=err,
                timestamp=timestamp,
            )
            raise MailError(
                "Delivery status is still uncertain. Check status again before resending.",
                status=504,
                send_request_id=send_request_id,
                delivery_state="uncertain",
            ) from None
        except MailTransportError as exc:
            err = str(exc) or "Provider reconciliation failed; delivery status remains uncertain."
            _mark_send_uncertain_or_failed(
                db,
                send_request_id=send_request_id,
                draft_id=draft_id,
                thread_id=thread_id,
                unit_id=unit_id,
                new_status="uncertain",
                error_message=err,
                timestamp=timestamp,
            )
            raise MailError(
                "Could not confirm prior delivery with the mail provider. Retry status check before resending.",
                status=504,
                send_request_id=send_request_id,
                delivery_state="uncertain",
            ) from None

        state = recon.get("state") if isinstance(recon, Mapping) else None
        if state == "sent":
            try:
                prov_msg_id, prov_thr_id, sent_at = _validate_provider_send_result(recon, timestamp)
            except TransportTimeoutError as exc:
                _mark_send_uncertain_or_failed(
                    db,
                    send_request_id=send_request_id,
                    draft_id=draft_id,
                    thread_id=thread_id,
                    unit_id=unit_id,
                    new_status="uncertain",
                    error_message=str(exc),
                    timestamp=timestamp,
                )
                raise MailError(
                    "Mail provider reconciliation response was incomplete; status remains uncertain.",
                    status=504,
                    send_request_id=send_request_id,
                    delivery_state="uncertain",
                ) from None
            return _commit_confirmed_send(
                db,
                send_request_id=send_request_id,
                draft_id=draft_id,
                provider_message_id=prov_msg_id,
                provider_thread_id=prov_thr_id,
                sent_at=sent_at,
                sender_address=sender_clean,
                attachments_meta=attachments_meta,
                reconciled=True,
                timestamp=timestamp,
            )
        if state == "not_found":
            should_send = True
        else:
            # 'pending' or unknown state: NEVER resend blindly!
            _mark_send_uncertain_or_failed(
                db,
                send_request_id=send_request_id,
                draft_id=draft_id,
                thread_id=thread_id,
                unit_id=unit_id,
                new_status="uncertain",
                error_message="Provider is still processing the previous send request.",
                timestamp=timestamp,
            )
            raise MailError(
                "Delivery is still pending with the mail provider. Check again before retrying.",
                status=504,
                send_request_id=send_request_id,
                delivery_state="uncertain",
            )

    if should_send:
        if needs_reconcile and _table_exists(db, "contractors"):
            # A past acceptance may still be recorded after removal, but
            # provider-confirmed non-delivery must not trigger new contact.
            try:
                _load_contractor_snapshot(db, row[6], timestamp=timestamp)
            except MailError as exc:
                _mark_send_uncertain_or_failed(
                    db, send_request_id=send_request_id, draft_id=draft_id,
                    thread_id=thread_id, unit_id=unit_id, new_status="failed",
                    error_message=str(exc), timestamp=timestamp,
                )
                raise MailError(str(exc), status=exc.status, delivery_state="failed") from None
        envelope = {
            "sendRequestId": send_request_id,
            "draftId": draft_id,
            "threadId": thread_id,
            "workOrderId": work_order_id,
            "providerThreadId": provider_thread_id,
            "from": sender_clean,
            "to": recipient_email,
            "replyTo": reply_to,
            "subject": subject,
            "body": body,
            "attachments": envelope_attachments,
        }
        try:
            send_result = transport.send(envelope)
            prov_msg_id, prov_thr_id, sent_at = _validate_provider_send_result(send_result, timestamp)
        except (TransportTimeoutError, OSError) as exc:
            err = str(exc) or "Email transmission timed out; delivery is uncertain."
            _mark_send_uncertain_or_failed(
                db,
                send_request_id=send_request_id,
                draft_id=draft_id,
                thread_id=thread_id,
                unit_id=unit_id,
                new_status="uncertain",
                error_message=err,
                timestamp=timestamp,
            )
            raise MailError(
                "Email delivery timed out and status is uncertain. Reconcile before retrying.",
                status=504,
                send_request_id=send_request_id,
                delivery_state="uncertain",
            ) from None
        except TransportFailureError as exc:
            err = str(exc) or "Email could not be delivered by the mail provider."
            _mark_send_uncertain_or_failed(
                db,
                send_request_id=send_request_id,
                draft_id=draft_id,
                thread_id=thread_id,
                unit_id=unit_id,
                new_status="failed",
                error_message=err,
                timestamp=timestamp,
            )
            raise MailError(
                err,
                status=502,
                send_request_id=send_request_id,
                delivery_state="failed",
            ) from None

        return _commit_confirmed_send(
            db,
            send_request_id=send_request_id,
            draft_id=draft_id,
            provider_message_id=prov_msg_id,
            provider_thread_id=prov_thr_id,
            sent_at=sent_at,
            sender_address=sender_clean,
            attachments_meta=attachments_meta,
            reconciled=False,
            timestamp=timestamp,
        )

    raise MailError("Unexpected delivery state", status=500)


def reconcile_send(
    db: sqlite3.Connection,
    draft_id: str,
    send_request_id: str,
    *,
    transport: MailTransport,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    sender_address: str = DEFAULT_SENDER_ADDRESS,
    min_dimension: int = MIN_PHOTO_DIMENSION,
    now: str | None = None,
) -> dict[str, Any]:
    """Check provider status for a pending/uncertain send request without blindly resending."""
    if not valid_id(draft_id):
        raise MailError("Invalid draftId", field="draftId")
    if not valid_id(send_request_id):
        raise MailError("Invalid sendRequestId", field="sendRequestId")
    if transport is None:
        raise MailError("Mail transport is not configured.", status=503)
    sender_clean = _clean_email(sender_address, field="senderAddress", required=True)
    timestamp = _normalize_timestamp(now)

    with _draft_send_lock(draft_id):
        return _reconcile_send_locked(
            db,
            draft_id,
            send_request_id,
            transport=transport,
            sender_clean=sender_clean,
            timestamp=timestamp,
        )


def _reconcile_send_locked(
    db: sqlite3.Connection,
    draft_id: str,
    send_request_id: str,
    *,
    transport: MailTransport,
    sender_clean: str,
    timestamp: str,
) -> dict[str, Any]:
    req_row = db.execute(
        """
        SELECT draft_id, thread_id, status, attachments_meta_json, receipt_json, draft_revision
        FROM mail_send_requests
        WHERE send_request_id = ?
        """,
        (send_request_id,),
    ).fetchone()
    if req_row is None or _row_val(req_row, 0) != draft_id:
        raise MailError("Send request not found for this draft", status=404, field="sendRequestId")
    if _row_val(req_row, 2) == "sent" and _row_val(req_row, 4):
        return json.loads(_row_val(req_row, 4))
    if req_row[2] == "failed":
        # Replay a lost "not sent" acknowledgement only while the same
        # draft revision is still eligible for a retry.
        current = _fetch_draft_row(db, draft_id)
        if req_row[4] and current and current[18] == "failed" and current[19] == req_row[5]:
            return json.loads(req_row[4])
        raise MailError("This attempt has already failed. Refresh the draft before retrying.", status=409)
    stored_attachments_meta = json.loads(_row_val(req_row, 3) or "[]")

    row = _fetch_draft_row(db, draft_id)
    if row is None:
        raise MailError("Email draft not found", status=404, field="draftId")
    thread_id = _row_val(row, 1)
    unit_id = _row_val(row, 4)

    try:
        recon = transport.reconcile(send_request_id)
    except (OSError, MailTransportError) as exc:
        err = str(exc) or "Provider reconciliation timed out."
        _mark_send_uncertain_or_failed(
            db,
            send_request_id=send_request_id,
            draft_id=draft_id,
            thread_id=thread_id,
            unit_id=unit_id,
            new_status="uncertain",
            error_message=err,
            timestamp=timestamp,
        )
        return {
            "deliveryState": "uncertain",
            "reconciled": False,
            "sendRequestId": send_request_id,
            "draftId": draft_id,
            "canRetrySend": False,
            "error": err,
        }

    state = recon.get("state") if isinstance(recon, Mapping) else None
    if state == "sent":
        try:
            prov_msg_id, prov_thr_id, sent_at = _validate_provider_send_result(recon, timestamp)
        except TransportTimeoutError as exc:
            err = str(exc)
            _mark_send_uncertain_or_failed(
                db,
                send_request_id=send_request_id,
                draft_id=draft_id,
                thread_id=thread_id,
                unit_id=unit_id,
                new_status="uncertain",
                error_message=err,
                timestamp=timestamp,
            )
            return {
                "deliveryState": "uncertain",
                "reconciled": False,
                "sendRequestId": send_request_id,
                "draftId": draft_id,
                "canRetrySend": False,
                "error": err,
            }
        return _commit_confirmed_send(
            db,
            send_request_id=send_request_id,
            draft_id=draft_id,
            provider_message_id=prov_msg_id,
            provider_thread_id=prov_thr_id,
            sent_at=sent_at,
            sender_address=sender_clean,
            attachments_meta=stored_attachments_meta,
            reconciled=True,
            timestamp=timestamp,
        )
    if state == "not_found":
        receipt = {
            "deliveryState": "not_sent",
            "reconciled": True,
            "sendRequestId": send_request_id,
            "draftId": draft_id,
            "canRetrySend": True,
        }
        _mark_send_uncertain_or_failed(
            db,
            send_request_id=send_request_id,
            draft_id=draft_id,
            thread_id=thread_id,
            unit_id=unit_id,
            new_status="failed",
            error_message="Provider confirmed the timed-out email was not sent. Safe to retry.",
            timestamp=timestamp,
            receipt=receipt,
        )
        return receipt

    _mark_send_uncertain_or_failed(
        db,
        send_request_id=send_request_id,
        draft_id=draft_id,
        thread_id=thread_id,
        unit_id=unit_id,
        new_status="uncertain",
        error_message="Provider reports delivery is still pending.",
        timestamp=timestamp,
    )
    return {
        "deliveryState": "uncertain",
        "reconciled": False,
        "sendRequestId": send_request_id,
        "draftId": draft_id,
        "canRetrySend": False,
    }


def get_draft(
    db: sqlite3.Connection,
    draft_id: str,
    *,
    media_resolver: Callable[[str, bool], Mapping[str, Any] | None] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    min_dimension: int = MIN_PHOTO_DIMENSION,
) -> dict[str, Any]:
    """Fetch a contractor email draft by ID with live photo-readiness and cost-request status."""
    if not valid_id(draft_id):
        raise MailError("Invalid draftId", field="draftId")
    row = _fetch_draft_row(db, draft_id)
    if row is None:
        raise MailError("Email draft not found", status=404, field="draftId")
    return _serialize_draft(
        db,
        row,
        media_resolver=media_resolver,
        storage_root=storage_root,
        min_dimension=min_dimension,
    )


def _serialize_message(row: Any) -> dict[str, Any]:
    return {
        "messageId": _row_val(row, 0),
        "threadId": _row_val(row, 1),
        "draftId": _row_val(row, 2),
        "sendRequestId": _row_val(row, 3),
        "direction": _row_val(row, 4),
        "providerMessageId": _row_val(row, 5),
        "providerThreadId": _row_val(row, 6),
        "senderAddress": _row_val(row, 7),
        "recipientAddress": _row_val(row, 8),
        "replyTo": _row_val(row, 9),
        "subject": _row_val(row, 10),
        "body": _row_val(row, 11),
        "attachments": json.loads(_row_val(row, 12)),
        "contractorSnapshot": json.loads(_row_val(row, 13)),
        "sentAt": _row_val(row, 14),
        "createdAt": _row_val(row, 15),
    }


def _serialize_thread(db: sqlite3.Connection, row: Any) -> dict[str, Any]:
    thread_id = _row_val(row, 0)
    msg_rows = db.execute(
        """
        SELECT message_id, thread_id, draft_id, send_request_id, direction,
               provider_message_id, provider_thread_id, sender_address,
               recipient_address, reply_to_address, subject, body,
               attachments_json, contractor_snapshot_json, sent_at, created_at
        FROM mail_messages
        WHERE thread_id = ?
        ORDER BY sent_at ASC, message_id ASC
        """,
        (thread_id,),
    ).fetchall()
    draft_rows = db.execute(
        """
        SELECT draft_id, status, revision, updated_at
        FROM mail_drafts
        WHERE thread_id = ?
        ORDER BY updated_at DESC, draft_id DESC
        """,
        (thread_id,),
    ).fetchall()
    return {
        "threadId": thread_id,
        "workOrderId": _row_val(row, 1),
        "inspectionId": _row_val(row, 2),
        "unitId": _row_val(row, 3),
        "tenancyId": _row_val(row, 4),
        "unitLabel": _row_val(row, 5),
        "contractorId": _row_val(row, 6),
        "contractorSnapshot": json.loads(_row_val(row, 7)),
        "replyTo": _row_val(row, 8),
        "providerThreadId": _row_val(row, 9),
        "subject": _row_val(row, 10),
        "status": _row_val(row, 11),
        "createdAt": _row_val(row, 12),
        "updatedAt": _row_val(row, 13),
        "messages": [_serialize_message(m) for m in msg_rows],
        "drafts": [
            {
                "draftId": _row_val(d, 0),
                "status": _row_val(d, 1),
                "revision": _row_val(d, 2),
                "updatedAt": _row_val(d, 3),
            }
            for d in draft_rows
        ],
    }


def get_thread(db: sqlite3.Connection, thread_id: str) -> dict[str, Any]:
    """Fetch a contractor correspondence thread and its historical messages/contact snapshot."""
    if not valid_id(thread_id):
        raise MailError("Invalid threadId", field="threadId")
    row = db.execute(
        """
        SELECT thread_id, work_order_id, inspection_id, unit_id, tenancy_id,
               unit_label, contractor_id, contractor_snapshot_json,
               reply_to_address, provider_thread_id, subject, status,
               created_at, updated_at
        FROM mail_threads
        WHERE thread_id = ?
        """,
        (thread_id,),
    ).fetchone()
    if row is None:
        raise MailError("Mail thread not found", status=404, field="threadId")
    return _serialize_thread(db, row)


def list_threads(
    db: sqlite3.Connection,
    *,
    work_order_id: str | None = None,
    unit_id: str | None = None,
    contractor_id: str | None = None,
) -> list[dict[str, Any]]:
    """List contractor email threads filtered by work order, unit, or contractor."""
    clauses: list[str] = []
    params: list[Any] = []
    for col, field_name, val in (
        ("work_order_id", "workOrderId", work_order_id),
        ("unit_id", "unitId", unit_id),
        ("contractor_id", "contractorId", contractor_id),
    ):
        if val is not None:
            if not valid_id(val):
                raise MailError(f"Invalid {field_name}", field=field_name)
            clauses.append(f"{col} = ?")
            params.append(val)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = db.execute(
        f"""
        SELECT thread_id, work_order_id, inspection_id, unit_id, tenancy_id,
               unit_label, contractor_id, contractor_snapshot_json,
               reply_to_address, provider_thread_id, subject, status,
               created_at, updated_at
        FROM mail_threads
        {where}
        ORDER BY updated_at DESC, thread_id ASC
        """,
        params,
    ).fetchall()
    return [_serialize_thread(db, r) for r in rows]


def find_thread_for_reply(
    db: sqlite3.Connection,
    *,
    provider_thread_id: str | None = None,
    reply_to_address: str | None = None,
) -> dict[str, Any] | None:
    """Match an inbound contractor reply to its thread by provider thread ID or unique reply address (P4)."""
    row = None
    if provider_thread_id and isinstance(provider_thread_id, str):
        row = db.execute(
            """
            SELECT thread_id, work_order_id, inspection_id, unit_id, tenancy_id,
                   unit_label, contractor_id, contractor_snapshot_json,
                   reply_to_address, provider_thread_id, subject, status,
                   created_at, updated_at
            FROM mail_threads
            WHERE provider_thread_id = ?
            """,
            (provider_thread_id.strip(),),
        ).fetchone()
    if row is None and reply_to_address and isinstance(reply_to_address, str):
        row = db.execute(
            """
            SELECT thread_id, work_order_id, inspection_id, unit_id, tenancy_id,
                   unit_label, contractor_id, contractor_snapshot_json,
                   reply_to_address, provider_thread_id, subject, status,
                   created_at, updated_at
            FROM mail_threads
            WHERE lower(reply_to_address) = lower(?)
            """,
            (reply_to_address.strip(),),
        ).fetchone()
    if row is None:
        return None
    return _serialize_thread(db, row)


def list_mail_changes(
    db: sqlite3.Connection,
    *,
    after_cursor: int = 0,
    limit: int = 100,
) -> dict[str, Any]:
    """Return ordered mail change records after ``after_cursor`` for sync (P6/P7)."""
    if type(after_cursor) is not int or after_cursor < 0:
        raise MailError("after_cursor must be a non-negative integer", field="after")
    if type(limit) is not int or not 1 <= limit <= 500:
        raise MailError("limit must be between 1 and 500", field="limit")
    rows = db.execute(
        """
        SELECT cursor, operation_id, entity_type, entity_id, unit_id,
               action, payload_json, created_at
        FROM mail_changes
        WHERE cursor > ?
        ORDER BY cursor ASC
        LIMIT ?
        """,
        (after_cursor, limit + 1),
    ).fetchall()
    has_more = len(rows) > limit
    page = rows[:limit]
    changes = [
        {
            "cursor": _row_val(r, 0),
            "operationId": _row_val(r, 1),
            "entityType": _row_val(r, 2),
            "entityId": _row_val(r, 3),
            "unitId": _row_val(r, 4),
            "action": _row_val(r, 5),
            "payload": json.loads(_row_val(r, 6)),
            "createdAt": _row_val(r, 7),
        }
        for r in page
    ]
    next_cursor = changes[-1]["cursor"] if changes else after_cursor
    return {
        "changes": changes,
        "nextCursor": next_cursor,
        "hasMore": has_more,
    }
