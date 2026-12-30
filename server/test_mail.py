"""Automated tests for P3 contractor email drafting, photo gate, and retry reconciliation."""

from __future__ import annotations

from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
import struct
import tempfile
import threading
import unittest
from unittest import mock
import zlib

from server import mail


def make_png(width: int, height: int) -> bytes:
    """Build a minimal valid PNG image with exact width and height."""
    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw_scanlines = b"".join(b"\x00" + b"\x80\x80\x80" * min(width, 4) for _ in range(min(height, 4)))
    idat = zlib.compress(raw_scanlines)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def make_jpeg(width: int, height: int) -> bytes:
    """Build a minimal valid JPEG with a SOF0 header carrying width and height."""
    sof0_payload = struct.pack(">BHHB", 8, height, width, 1) + b"\x01\x11\x00"
    sof0 = b"\xff\xc0" + struct.pack(">H", len(sof0_payload) + 2) + sof0_payload
    return b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00" + sof0 + b"\xff\xd9"


def make_webp_vp8x(width: int, height: int) -> bytes:
    """Build a minimal valid WebP VP8X container carrying width and height."""
    vp8x = b"VP8X" + struct.pack("<I", 10) + b"\x00\x00\x00\x00"
    vp8x += (width - 1).to_bytes(3, "little") + (height - 1).to_bytes(3, "little")
    return b"RIFF" + struct.pack("<I", 4 + len(vp8x)) + b"WEBP" + vp8x


def sample_order() -> dict:
    return {
        "workOrderId": "wo-demo-210",
        "inspectionId": "insp-maple-210-out",
        "unitId": "maple-210",
        "tenancyId": "stay-maple-210",
        "status": "Pending contractor contact",
        "priority": "Urgent",
        "lines": [
            {
                "itemId": "1",
                "room": "Entrance",
                "name": "Smoke alarm",
                "action": "replace",
                "afterRating": 1,
                "note": "Smoke alarm missing from ceiling bracket",
                "mediaIds": ["photo-smoke-1"],
            },
            {
                "itemId": "4",
                "room": "Hallway",
                "name": "Stair railing",
                "action": "repair",
                "afterRating": 1,
                "note": "Wall bracket pulled loose and railing shifts under hand pressure",
                "mediaIds": ["photo-rail-blur"],
            },
        ],
    }


def sample_contractor(email: str = "service@northstar-repairs.invalid") -> dict:
    return {
        "contractorId": "ctr-northstar",
        "name": "Northstar Maintenance Ltd.",
        "trade": "General Repairs",
        "phone": "555-0101",
        "email": email,
        "revision": 1,
        "active": True,
    }


class InMemoryMediaStore:
    """Test double mimicking B4 media_objects + media_links receipts and verified bytes."""

    def __init__(self) -> None:
        self.items: dict[str, dict] = {}

    def add(
        self,
        media_id: str,
        *,
        data: bytes,
        inspection_id: str = "insp-maple-210-out",
        unit_id: str = "maple-210",
        tenancy_id: str = "stay-maple-210",
        item_ids: list[str],
        room: str = "Entrance",
        content_type: str = "image/png",
        media_kind: str = "photo",
        verified: bool = True,
        observation_date: str = "2026-12-15",
        clarity: str | None = None,
        clarity_reason: str | None = None,
    ) -> None:
        rec = {
            "mediaId": media_id,
            "contentType": content_type,
            "mediaKind": media_kind,
            "sizeBytes": len(data),
            "sha256": sha256(data).hexdigest(),
            "owner": {
                "unitId": unit_id,
                "tenancyId": tenancy_id,
                "inspectionId": inspection_id,
            },
            "room": room,
            "observationDate": observation_date,
            "verified": verified,
            "itemIds": list(item_ids),
            "data": data,
        }
        if clarity is not None:
            rec["clarity"] = clarity
        if clarity_reason is not None:
            rec["clarityReason"] = clarity_reason
        self.items[media_id] = rec

    def resolve(self, media_id: str, load_bytes: bool) -> dict | None:
        rec = self.items.get(media_id)
        if rec is None:
            return None
        if load_bytes:
            return dict(rec)
        return {k: v for k, v in rec.items() if k != "data"}


def install_p1_p2_b4_tables(db: sqlite3.Connection) -> None:
    """Install minimal compatible P1, P2, and B4 tables for cross-module integration tests."""
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS work_orders (
            work_order_id TEXT PRIMARY KEY NOT NULL,
            inspection_id TEXT NOT NULL UNIQUE,
            completion_event_id TEXT NOT NULL UNIQUE,
            unit_id TEXT NOT NULL,
            tenancy_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN (
                'Pending contractor contact',
                'Awaiting estimate',
                'Estimate received',
                'Repair in progress',
                'Completed'
            )),
            priority TEXT NOT NULL,
            due_date TEXT,
            contractor_id TEXT,
            contractor_snapshot_json TEXT,
            revision INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS work_order_lines (
            work_order_id TEXT NOT NULL REFERENCES work_orders(work_order_id),
            position INTEGER NOT NULL,
            item_id TEXT NOT NULL,
            room TEXT NOT NULL,
            name TEXT NOT NULL,
            action TEXT NOT NULL,
            before_rating INTEGER,
            after_rating INTEGER NOT NULL,
            note TEXT NOT NULL,
            media_ids_json TEXT NOT NULL,
            final_label TEXT,
            source TEXT NOT NULL,
            estimate_cents INTEGER,
            PRIMARY KEY (work_order_id, item_id)
        );
        CREATE TABLE IF NOT EXISTS apartment_workflow_state (
            unit_id TEXT PRIMARY KEY NOT NULL,
            last_completed_inspection_id TEXT NOT NULL,
            last_completion_kind TEXT NOT NULL,
            last_completed_at TEXT NOT NULL,
            open_work_order_id TEXT,
            stage TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inspection_completions (
            completion_event_id TEXT PRIMARY KEY NOT NULL,
            inspection_id TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS contractors (
            contractor_id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            trade TEXT NOT NULL,
            phone TEXT NOT NULL,
            email TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
        """
    )
    install_b4_tables(db)


def install_b4_tables(db: sqlite3.Connection) -> None:
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS media_objects (
            media_id TEXT PRIMARY KEY NOT NULL,
            object_key TEXT NOT NULL UNIQUE,
            content_type TEXT NOT NULL,
            media_kind TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            owner_unit_id TEXT NOT NULL,
            owner_tenancy_id TEXT NOT NULL,
            owner_inspection_id TEXT NOT NULL,
            room TEXT NOT NULL DEFAULT '',
            observation_date TEXT,
            captured_at TEXT,
            initial_item_ids_json TEXT NOT NULL,
            verified INTEGER NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS media_links (
            media_id TEXT NOT NULL REFERENCES media_objects(media_id),
            inspection_id TEXT NOT NULL,
            item_id TEXT NOT NULL,
            observation_date TEXT,
            PRIMARY KEY (media_id, inspection_id, item_id)
        );
        """
    )


class MailModuleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.db = sqlite3.connect(":memory:")
        mail.initialize(self.db)
        self.media = InMemoryMediaStore()
        self.clear_png = make_png(640, 480)
        self.tiny_png = make_png(48, 48)
        self.media.add(
            "photo-smoke-1",
            data=self.clear_png,
            item_ids=["1"],
            room="Entrance",
        )
        self.media.add(
            "photo-rail-blur",
            data=self.clear_png,
            item_ids=["4"],
            room="Hallway",
        )
        self.media.add(
            "photo-rail-clear",
            data=make_jpeg(800, 600),
            content_type="image/jpeg",
            item_ids=["4"],
            room="Hallway",
        )
        self.media.add(
            "voice-note-1",
            data=b"RIFF\x24\x00\x00\x00WAVEfmt ",
            content_type="audio/wav",
            media_kind="voice",
            item_ids=["1"],
            room="Entrance",
        )

    def tearDown(self) -> None:
        self.db.close()

    def _start_default_draft(self, *, contractor: dict | None = None, order: dict | None = None, op: str = "op-start-1") -> dict:
        return mail.start_draft(
            self.db,
            {
                "operationId": op,
                "workOrderId": (order or sample_order())["workOrderId"],
                "contractorId": (contractor or sample_contractor())["contractorId"],
                "unitLabel": "Maple Court · Unit 210",
                "order": order or sample_order(),
                "contractor": contractor or sample_contractor(),
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:00:00Z",
        )

    def test_replacement_cannot_remove_another_items_photo(self):
        draft = self._start_default_draft()
        with self.assertRaises(mail.MailError) as err:
            mail.replace_draft_photo(self.db, draft["draftId"], {
                "operationId": "swap", "revision": 1, "itemId": "4",
                "newMediaId": "photo-rail-clear", "replaceMediaId": "photo-smoke-1"
            }, media_resolver=self.media.resolve)
        self.assertEqual(err.exception.field, "replaceMediaId")
        self.assertEqual(mail.get_draft(self.db, draft["draftId"], media_resolver=self.media.resolve), draft)

    def test_ai_retake_must_reference_its_own_item(self):
        draft = self._start_default_draft()
        with self.assertRaises(mail.MailError) as err:
            mail.request_ai_draft(self.db, draft["draftId"], {"revision": 1},
                media_resolver=self.media.resolve, model=lambda evidence: {
                    "status": "retake_required", "retakeRequests": [{
                        "itemId": "4", "mediaId": "photo-smoke-1", "reason": "Blur", "prompt": "Retake"
                    }]})
        self.assertEqual(err.exception.status, 502)
        self.assertEqual(mail.get_draft(self.db, draft["draftId"], media_resolver=self.media.resolve)["revision"], 1)

    def test_invalid_delivery_timestamp_is_uncertain_and_recoverable(self):
        draft = self._start_default_draft()
        transport = mail.FakeMailTransport(now_fn=lambda: "invalid")
        payload = {"sendRequestId": "invalid-time", "revision": 1, "confirmed": True}
        with self.assertRaises(mail.MailError) as err:
            mail.send_draft(self.db, draft["draftId"], payload, transport=transport, media_resolver=self.media.resolve)
        self.assertEqual(err.exception.delivery_state, "uncertain")
        transport.delivered_by_request["invalid-time"]["sentAt"] = "2026-12-29T17:00:00Z"
        receipt = mail.reconcile_send(self.db, draft["draftId"], "invalid-time", transport=transport)
        self.assertEqual(receipt["deliveryState"], "sent")
        self.media.items.clear()
        self.assertEqual(mail.send_draft(self.db, draft["draftId"], payload,
                         transport=transport, media_resolver=self.media.resolve), receipt)
        self.assertEqual(len(transport.send_calls), 1)

    def test_manual_draft_edit_idempotency_and_validation(self) -> None:
        draft = self._start_default_draft()
        self.assertEqual(draft["status"], "draft")
        self.assertEqual(draft["draftSource"], "manual")
        self.assertEqual(draft["revision"], 1)
        self.assertEqual(draft["recipientEmail"], "service@northstar-repairs.invalid")
        self.assertTrue(draft["replyTo"].endswith("@inspections.invalid"))
        self.assertIn("Maple Court · Unit 210", draft["subject"])
        self.assertIn("Smoke alarm", draft["body"])
        self.assertIn("Stair railing", draft["body"])
        self.assertIn("1/5 (Unsafe)", draft["body"])
        self.assertTrue(draft["costRequest"]["present"])
        self.assertTrue(draft["costRequest"]["itemized"])
        self.assertFalse(mail.has_liability_language(draft["body"]))
        self.assertEqual(draft["attachmentMediaIds"], ["photo-smoke-1", "photo-rail-blur"])
        for att in draft["attachments"]:
            self.assertNotIn("object_key", att)
            self.assertNotIn("path", att)

        # Idempotent replay with same operationId returns identical draft.
        replayed = self._start_default_draft()
        self.assertEqual(replayed["draftId"], draft["draftId"])
        self.assertEqual(replayed["threadId"], draft["threadId"])

        # Mismatched reuse of operationId raises 409.
        with self.assertRaises(mail.MailError) as ctx:
            mail.start_draft(
                self.db,
                {
                    "operationId": "op-start-1",
                    "workOrderId": "wo-demo-210",
                    "contractorId": "ctr-northstar",
                    "unitLabel": "Different Label",
                    "order": sample_order(),
                    "contractor": sample_contractor(),
                },
                media_resolver=self.media.resolve,
            )
        self.assertEqual(ctx.exception.status, 409)

        # Edit draft text & recipient email; revision bumps to 2.
        edited = mail.save_draft(
            self.db,
            draft["draftId"],
            {
                "operationId": "op-edit-1",
                "revision": 1,
                "recipientEmail": "quotes@northstar-repairs.invalid",
                "subject": "Estimate request — Maple Court 210 urgent repairs",
                "body": "Please provide an itemized cost estimate for the smoke alarm and stair railing.",
                "costRequestConfirmed": True,
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:05:00Z",
        )
        self.assertEqual(edited["revision"], 2)
        self.assertEqual(edited["recipientEmail"], "quotes@northstar-repairs.invalid")
        self.assertTrue(edited["costRequestConfirmed"])

        # Exact edit replay returns identical snapshot; stale revision raises 409.
        edited_replay = mail.save_draft(
            self.db,
            draft["draftId"],
            {
                "operationId": "op-edit-1",
                "revision": 1,
                "recipientEmail": "quotes@northstar-repairs.invalid",
                "subject": "Estimate request — Maple Court 210 urgent repairs",
                "body": "Please provide an itemized cost estimate for the smoke alarm and stair railing.",
                "costRequestConfirmed": True,
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:06:00Z",
        )
        self.assertEqual(edited_replay["revision"], 2)
        with self.assertRaises(mail.MailError) as stale:
            mail.save_draft(
                self.db,
                draft["draftId"],
                {"operationId": "op-edit-stale", "revision": 1, "subject": "Stale edit"},
                media_resolver=self.media.resolve,
            )
        self.assertEqual(stale.exception.status, 409)

        # Reject header injection, mailto:, and voice attachment.
        with self.assertRaises(mail.MailError) as bad_subj:
            mail.save_draft(
                self.db,
                draft["draftId"],
                {"operationId": "op-bad-subj", "revision": 2, "subject": "Line1\r\nBcc: x@example.invalid"},
                media_resolver=self.media.resolve,
            )
        self.assertEqual(bad_subj.exception.status, 422)

        with self.assertRaises(mail.MailError) as bad_email:
            mail.save_draft(
                self.db,
                draft["draftId"],
                {"operationId": "op-bad-mail", "revision": 2, "recipientEmail": "mailto:test@example.invalid"},
                media_resolver=self.media.resolve,
            )
        self.assertEqual(bad_email.exception.status, 422)

        with self.assertRaises(mail.MailError) as bad_att:
            mail.save_draft(
                self.db,
                draft["draftId"],
                {"operationId": "op-bad-att", "revision": 2, "attachmentMediaIds": ["voice-note-1"]},
                media_resolver=self.media.resolve,
            )
        self.assertEqual(bad_att.exception.status, 422)

    def test_missing_and_unclear_photo_retake_loop_and_ai_drafting(self) -> None:
        # 1. Missing photo blocks AI drafting BEFORE invoking model.
        order_missing = sample_order()
        order_missing["lines"][1]["mediaIds"] = []
        draft_missing = self._start_default_draft(order=order_missing, op="op-start-missing")
        self.assertFalse(draft_missing["photoReadiness"]["allLinesClear"])
        self.assertEqual(len(draft_missing["photoReadiness"]["retakeRequests"]), 1)
        self.assertEqual(draft_missing["photoReadiness"]["retakeRequests"][0]["itemId"], "4")
        self.assertEqual(draft_missing["photoReadiness"]["retakeRequests"][0]["reasonCode"], "missing_photo")

        model_calls = []

        def fake_model(evidence: dict) -> dict:
            model_calls.append(evidence)
            return {
                "status": "ready",
                "subject": "Itemized estimate request — Maple Court · Unit 210",
                "body": "Hello, please send an itemized cost estimate for the smoke alarm and stair railing.",
                "usedItemIds": ["1", "4"],
                "usedMediaIds": ["photo-smoke-1", "photo-rail-clear"],
            }

        gated = mail.request_ai_draft(
            self.db,
            draft_missing["draftId"],
            {"revision": 1, "explicitRequest": True},
            model=fake_model,
            media_resolver=self.media.resolve,
            now="2026-12-29T15:10:00Z",
        )
        self.assertEqual(gated["status"], "retake_required")
        self.assertEqual(len(model_calls), 0)

        # 2. Tiny low-resolution photo (<120px) is also caught before calling model.
        self.media.add("photo-rail-tiny", data=self.tiny_png, item_ids=["4"], room="Hallway")
        draft_tiny = mail.replace_draft_photo(
            self.db,
            draft_missing["draftId"],
            {"operationId": "op-tiny-1", "revision": 1, "itemId": "4", "newMediaId": "photo-rail-tiny"},
            media_resolver=self.media.resolve,
            now="2026-12-29T15:11:00Z",
        )
        self.assertEqual(draft_tiny["revision"], 2)
        gated_tiny = mail.request_ai_draft(
            self.db,
            draft_tiny["draftId"],
            {"revision": 2, "explicitRequest": True},
            model=fake_model,
            media_resolver=self.media.resolve,
            now="2026-12-29T15:12:00Z",
        )
        self.assertEqual(gated_tiny["status"], "retake_required")
        self.assertEqual(gated_tiny["retakeRequests"][0]["reasonCode"], "unclear_photo")
        self.assertEqual(len(model_calls), 0)

        # 3. Acceptance walkthrough #5: photo passes local check, AI flags it as blurry -> retake -> succeed!
        draft_blur = mail.replace_draft_photo(
            self.db,
            draft_tiny["draftId"],
            {
                "operationId": "op-blur-1",
                "revision": 2,
                "itemId": "4",
                "newMediaId": "photo-rail-blur",
                "replaceMediaId": "photo-rail-tiny",
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:13:00Z",
        )
        self.assertEqual(draft_blur["revision"], 3)

        # Also make a manual note edit before requesting AI retake to confirm retake preserves manual text.
        manual_edit = mail.save_draft(
            self.db,
            draft_blur["draftId"],
            {
                "operationId": "op-note-keep",
                "revision": 3,
                "body": "Custom manager note: please send an itemized quote for unit 210 access between 9am and 4pm.",
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:14:00Z",
        )
        self.assertEqual(manual_edit["revision"], 4)

        def vision_flags_blur(evidence: dict) -> dict:
            model_calls.append(evidence)
            # Verify strictly scoped evidence: no unrelated items, no local file paths.
            self.assertEqual([l["itemId"] for l in evidence["lines"]], ["1", "4"])
            self.assertEqual(sorted(p["mediaId"] for p in evidence["photos"]), ["photo-rail-blur", "photo-smoke-1"])
            for p in evidence["photos"]:
                self.assertNotIn("path", p)
                self.assertNotIn("object_key", p)
            return {
                "status": "retake_required",
                "retakeRequests": [
                    {
                        "itemId": "4",
                        "mediaId": "photo-rail-blur",
                        "reason": "Railing bracket is motion-blurred and out of focus.",
                        "prompt": "Retake a steady close-up photo of the loose stair railing wall bracket.",
                    }
                ],
            }

        retake_res = mail.request_ai_draft(
            self.db,
            manual_edit["draftId"],
            {"revision": 4, "explicitRequest": True},
            model=vision_flags_blur,
            media_resolver=self.media.resolve,
            now="2026-12-29T15:15:00Z",
        )
        self.assertEqual(retake_res["status"], "retake_required")
        self.assertEqual(retake_res["retakeRequests"][0]["mediaIds"], ["photo-rail-blur"])
        self.assertEqual(retake_res["draft"]["body"], manual_edit["body"])
        self.assertEqual(retake_res["revision"], 5)

        # Sending while the unclear photo is still attached must be blocked.
        transport = mail.FakeMailTransport()
        with self.assertRaises(mail.MailError) as unclear_send:
            mail.send_draft(
                self.db,
                manual_edit["draftId"],
                {"sendRequestId": "sr-unclear-1", "revision": 5, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
            )
        self.assertEqual(unclear_send.exception.status, 422)
        self.assertEqual(len(transport.send_calls), 0)

        # Retake the unclear railing photo with a sharp JPEG; manual text survives!
        after_retake = mail.replace_draft_photo(
            self.db,
            manual_edit["draftId"],
            {
                "operationId": "op-retake-clear",
                "revision": 5,
                "itemId": "4",
                "newMediaId": "photo-rail-clear",
                "replaceMediaId": "photo-rail-blur",
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:16:00Z",
        )
        self.assertEqual(after_retake["revision"], 6)
        self.assertEqual(after_retake["body"], manual_edit["body"])
        self.assertTrue(after_retake["photoReadiness"]["allLinesClear"])
        self.assertEqual(after_retake["attachmentMediaIds"], ["photo-smoke-1", "photo-rail-clear"])

        # Request AI draft again -> succeeds, stores original aiDraft, applies cleanly.
        ai_ok = mail.request_ai_draft(
            self.db,
            after_retake["draftId"],
            {"revision": 6, "explicitRequest": True, "applyToDraft": True},
            model=fake_model,
            media_resolver=self.media.resolve,
            now="2026-12-29T15:17:00Z",
        )
        self.assertEqual(ai_ok["status"], "ready")
        self.assertEqual(ai_ok["draft"]["draftSource"], "ai")
        self.assertIsNotNone(ai_ok["draft"]["aiDraft"])
        self.assertEqual(ai_ok["draft"]["aiDraft"]["usedMediaIds"], ["photo-smoke-1", "photo-rail-clear"])

        # Subsequent human edit transitions draftSource to 'ai_edited' while retaining original aiDraft!
        human_tweak = mail.save_draft(
            self.db,
            after_retake["draftId"],
            {
                "operationId": "op-human-tweak",
                "revision": ai_ok["revision"],
                "body": ai_ok["draft"]["body"] + "\nPlease reply by Friday with itemized pricing.",
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:18:00Z",
        )
        self.assertEqual(human_tweak["draftSource"], "ai_edited")
        self.assertEqual(human_tweak["aiDraft"]["body"], ai_ok["aiDraft"]["body"])

    def test_ai_rejects_stale_edits_liability_bad_ids_and_missing_cost_request(self) -> None:
        draft = self._start_default_draft()
        draft = mail.replace_draft_photo(
            self.db,
            draft["draftId"],
            {
                "operationId": "op-clear-1",
                "revision": 1,
                "itemId": "4",
                "newMediaId": "photo-rail-clear",
                "replaceMediaId": "photo-rail-blur",
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:20:00Z",
        )

        # Late AI response after concurrent manual edit must be rejected (409) and never overwrite!
        def slow_model(_evidence: dict) -> dict:
            mail.save_draft(
                self.db,
                draft["draftId"],
                {
                    "operationId": "op-concurrent-edit",
                    "revision": 2,
                    "body": "Manager edited text with itemized estimate request.",
                },
                media_resolver=self.media.resolve,
                now="2026-12-29T15:21:00Z",
            )
            return {
                "status": "ready",
                "subject": "Stale AI subject",
                "body": "Stale AI itemized estimate request.",
                "usedItemIds": ["1", "4"],
                "usedMediaIds": ["photo-smoke-1", "photo-rail-clear"],
            }

        with self.assertRaises(mail.MailError) as stale_ai:
            mail.request_ai_draft(
                self.db,
                draft["draftId"],
                {"revision": 2, "explicitRequest": True},
                model=slow_model,
                media_resolver=self.media.resolve,
                now="2026-12-29T15:22:00Z",
            )
        self.assertEqual(stale_ai.exception.status, 409)
        reloaded = mail.get_draft(self.db, draft["draftId"], media_resolver=self.media.resolve)
        self.assertEqual(reloaded["body"], "Manager edited text with itemized estimate request.")
        self.assertEqual(reloaded["revision"], 3)

        # Reject liability language, missing cost estimate request, and hallucinated media/item IDs.
        bad_responses = [
            {
                "status": "ready",
                "subject": "Estimate request",
                "body": "The tenant is liable and we will deduct from the security deposit. Please send an estimate.",
                "usedItemIds": ["1", "4"],
                "usedMediaIds": ["photo-smoke-1", "photo-rail-clear"],
            },
            {
                "status": "ready",
                "subject": "Unit 210 visit",
                "body": "Please come check the smoke alarm and stair railing tomorrow.",
                "usedItemIds": ["1", "4"],
                "usedMediaIds": ["photo-smoke-1", "photo-rail-clear"],
            },
            {
                "status": "ready",
                "subject": "Estimate request",
                "body": "Please send an itemized estimate.",
                "usedItemIds": ["1", "999"],
                "usedMediaIds": ["photo-smoke-1", "photo-rail-clear"],
            },
            {
                "status": "ready",
                "subject": "Estimate request",
                "body": "Please send an itemized estimate.",
                "usedItemIds": ["1", "4"],
                "usedMediaIds": ["photo-smoke-1", "photo-hallucinated"],
            },
        ]
        for bad in bad_responses:
            with self.assertRaises(mail.MailError) as err:
                mail.request_ai_draft(
                    self.db,
                    draft["draftId"],
                    {"revision": 3, "explicitRequest": True},
                    model=lambda _ev, resp=bad: resp,
                    media_resolver=self.media.resolve,
                )
            self.assertEqual(err.exception.status, 502)

        # Preview-only mode (applyToDraft=False) stores aiDraft without overwriting manual text.
        preview = mail.request_ai_draft(
            self.db,
            draft["draftId"],
            {"revision": 3, "explicitRequest": True, "applyToDraft": False},
            model=lambda _ev: {
                "status": "ready",
                "subject": "AI proposed subject",
                "body": "AI proposed itemized cost estimate email.",
                "usedItemIds": ["1", "4"],
                "usedMediaIds": ["photo-smoke-1", "photo-rail-clear"],
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T15:23:00Z",
        )
        self.assertFalse(preview["applied"])
        self.assertEqual(preview["draft"]["body"], "Manager edited text with itemized estimate request.")
        self.assertEqual(preview["draft"]["aiDraft"]["subject"], "AI proposed subject")

    def test_confirmed_send_timeout_reconciliation_and_work_order_transition(self) -> None:
        install_p1_p2_b4_tables(self.db)
        self.db.execute(
            "INSERT INTO inspection_completions (completion_event_id, inspection_id) VALUES (?, ?)",
            ("comp-1", "insp-maple-210-out"),
        )
        self.db.execute(
            """
            INSERT INTO work_orders (
                work_order_id, inspection_id, completion_event_id, unit_id, tenancy_id,
                status, priority, due_date, contractor_id, contractor_snapshot_json,
                revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'Pending contractor contact', 'Urgent', '2026-12-30',
                      NULL, NULL, 1, '2026-12-29T14:00:00Z', '2026-12-29T14:00:00Z')
            """,
            ("wo-demo-210", "insp-maple-210-out", "comp-1", "maple-210", "stay-maple-210"),
        )
        for idx, line in enumerate(sample_order()["lines"]):
            self.db.execute(
                """
                INSERT INTO work_order_lines (
                    work_order_id, position, item_id, room, name, action, before_rating,
                    after_rating, note, media_ids_json, final_label, source, estimate_cents
                ) VALUES (?, ?, ?, ?, ?, ?, 4, ?, ?, ?, 'damage', 'manual', NULL)
                """,
                (
                    "wo-demo-210",
                    idx,
                    line["itemId"],
                    line["room"],
                    line["name"],
                    line["action"],
                    line["afterRating"],
                    line["note"],
                    json.dumps(["photo-smoke-1"] if line["itemId"] == "1" else ["photo-rail-clear"]),
                ),
            )
        self.db.execute(
            """
            INSERT INTO apartment_workflow_state (
                unit_id, last_completed_inspection_id, last_completion_kind,
                last_completed_at, open_work_order_id, stage, updated_at
            ) VALUES ('maple-210', 'insp-maple-210-out', 'move_out',
                      '2026-12-29T14:00:00Z', 'wo-demo-210', 'Pending contractor contact',
                      '2026-12-29T14:00:00Z')
            """
        )
        self.db.execute(
            """
            INSERT INTO contractors (
                contractor_id, name, trade, phone, email, revision, active,
                created_at, updated_at, deleted_at
            ) VALUES ('ctr-northstar', 'Northstar Maintenance Ltd.', 'General Repairs',
                      '555-0101', 'service@northstar-repairs.invalid', 1, 1,
                      '2026-12-29T12:00:00Z', '2026-12-29T12:00:00Z', NULL)
            """
        )
        self.db.commit()

        # Start draft directly from P1 work_orders + P2 contractors tables!
        draft = mail.start_draft(
            self.db,
            {
                "operationId": "op-live-start",
                "workOrderId": "wo-demo-210",
                "contractorId": "ctr-northstar",
                "unitLabel": "Maple Court · Unit 210",
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T16:00:00Z",
        )
        self.assertEqual(draft["attachmentMediaIds"], ["photo-smoke-1", "photo-rail-clear"])

        # Missing confirmation and missing cost-estimate request must block send.
        transport = mail.FakeMailTransport(send_plan=["timeout_after_accept"], reconcile_plan=["pending", "auto"])
        with self.assertRaises(mail.MailError) as unconfirmed:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-1", "revision": 1, "confirmed": False},
                transport=transport,
                media_resolver=self.media.resolve,
            )
        self.assertEqual(unconfirmed.exception.status, 422)
        self.assertEqual(len(transport.send_calls), 0)

        # Step 1: Send times out AFTER provider accepted -> delivery is UNCERTAIN (never sent!).
        with self.assertRaises(mail.MailError) as timed_out:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-1", "revision": 1, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
                now="2026-12-29T16:01:00Z",
            )
        self.assertEqual(timed_out.exception.status, 504)
        self.assertEqual(timed_out.exception.delivery_state, "uncertain")
        self.assertEqual(len(transport.send_calls), 1)
        self.assertEqual(len(transport.delivered_envelopes), 1)

        # Verify DB did NOT mark sent, did NOT advance work order, and blocks a brand-new sendRequestId!
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM mail_messages").fetchone()[0], 0)
        self.assertEqual(
            self.db.execute("SELECT status FROM work_orders WHERE work_order_id = 'wo-demo-210'").fetchone()[0],
            "Pending contractor contact",
        )
        with self.assertRaises(mail.MailError) as dup_req:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-different", "revision": 1, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
            )
        self.assertEqual(dup_req.exception.status, 409)
        self.assertEqual(dup_req.exception.pending_send_request_id, "sr-1")

        # Step 2: Retry with same sendRequestId while provider reports 'pending' -> stays uncertain, NO resend!
        with self.assertRaises(mail.MailError) as still_pending:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-1", "revision": 1, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
                now="2026-12-29T16:02:00Z",
            )
        self.assertEqual(still_pending.exception.status, 504)
        self.assertEqual(still_pending.exception.delivery_state, "uncertain")
        self.assertEqual(len(transport.send_calls), 1)
        self.assertEqual(len(transport.reconcile_calls), 1)

        # Step 3: Retry with same sendRequestId -> provider reconciles 'sent' -> confirms WITHOUT resending!
        receipt = mail.send_draft(
            self.db,
            draft["draftId"],
            {"sendRequestId": "sr-1", "revision": 1, "confirmed": True},
            transport=transport,
            media_resolver=self.media.resolve,
            now="2026-12-29T16:03:00Z",
        )
        self.assertEqual(receipt["deliveryState"], "sent")
        self.assertTrue(receipt["reconciled"])
        self.assertEqual(receipt["workOrderStatus"], "Awaiting estimate")
        self.assertEqual(len(transport.send_calls), 1)  # NEVER sent a duplicate!
        self.assertEqual(len(transport.reconcile_calls), 2)
        self.assertEqual(len(receipt["attachments"]), 2)

        # Verify P1 work_orders & apartment_workflow_state transitioned atomically.
        wo_row = self.db.execute(
            "SELECT status, contractor_id, revision FROM work_orders WHERE work_order_id = 'wo-demo-210'"
        ).fetchone()
        self.assertEqual(wo_row, ("Awaiting estimate", "ctr-northstar", 2))
        apt_stage = self.db.execute(
            "SELECT stage FROM apartment_workflow_state WHERE unit_id = 'maple-210'"
        ).fetchone()[0]
        self.assertEqual(apt_stage, "Awaiting estimate")

        # Step 4: Lost-acknowledgement replay returns stored receipt without calling transport at all!
        replay = mail.send_draft(
            self.db,
            draft["draftId"],
            {"sendRequestId": "sr-1", "revision": 1, "confirmed": True},
            transport=transport,
            media_resolver=self.media.resolve,
            now="2026-12-29T16:04:00Z",
        )
        self.assertEqual(replay["messageId"], receipt["messageId"])
        self.assertEqual(len(transport.send_calls), 1)
        self.assertEqual(len(transport.reconcile_calls), 2)

        # Step 5: Soft-deleting the contractor in P2 preserves thread history & P4 reply lookup!
        self.db.execute(
            "UPDATE contractors SET active = 0, deleted_at = '2026-12-29T17:00:00Z' WHERE contractor_id = 'ctr-northstar'"
        )
        self.db.commit()
        by_provider = mail.find_thread_for_reply(self.db, provider_thread_id=receipt["providerThreadId"])
        self.assertIsNotNone(by_provider)
        self.assertEqual(by_provider["contractorSnapshot"]["name"], "Northstar Maintenance Ltd.")
        self.assertEqual(len(by_provider["messages"]), 1)

        by_reply_to = mail.find_thread_for_reply(self.db, reply_to_address=receipt["replyTo"].upper())
        self.assertEqual(by_reply_to["threadId"], receipt["threadId"])

        with self.assertRaises(mail.MailError) as deleted_start:
            mail.start_draft(
                self.db,
                {
                    "operationId": "op-deleted-ctr",
                    "workOrderId": "wo-demo-210",
                    "contractorId": "ctr-northstar",
                },
                media_resolver=self.media.resolve,
            )
        self.assertEqual(deleted_start.exception.status, 409)

    def test_timeout_before_accept_reconciles_not_found_then_delivers_once(self) -> None:
        draft = self._start_default_draft()
        transport = mail.FakeMailTransport(
            send_plan=["timeout_before_accept", "deliver"],
            reconcile_plan=["auto"],
        )

        # First attempt times out before reaching provider.
        with self.assertRaises(mail.MailError) as err:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-before-1", "revision": 1, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
                now="2026-12-29T16:10:00Z",
            )
        self.assertEqual(err.exception.status, 504)
        self.assertEqual(len(transport.delivered_envelopes), 0)

        # Retry reconciles -> not_found -> safely sends once!
        receipt = mail.send_draft(
            self.db,
            draft["draftId"],
            {"sendRequestId": "sr-before-1", "revision": 1, "confirmed": True},
            transport=transport,
            media_resolver=self.media.resolve,
            now="2026-12-29T16:11:00Z",
        )
        self.assertEqual(receipt["deliveryState"], "sent")
        self.assertFalse(receipt["reconciled"])
        self.assertEqual(len(transport.reconcile_calls), 1)
        self.assertEqual(len(transport.send_calls), 2)
        self.assertEqual(len(transport.delivered_envelopes), 1)

    def test_definitive_send_failure_and_explicit_reconcile_helper(self) -> None:
        # This test supplies snapshots. Empty authoritative order and
        # directory tables would correctly reject the missing records.
        self.db.execute("CREATE TABLE inspection_completions (completion_event_id, inspection_id)")
        self.db.execute(
            "INSERT INTO inspection_completions (completion_event_id, inspection_id) VALUES ('c1', 'insp-maple-210-out')"
        )
        self.db.commit()

        # Contractor with phone only (blank email) can start draft, fill email, hit failure, fix email, and send.
        draft = self._start_default_draft(contractor=sample_contractor(email=""))
        self.assertEqual(draft["recipientEmail"], "")

        transport = mail.FakeMailTransport(send_plan=["reject", "timeout_before_accept", "deliver"])
        with self.assertRaises(mail.MailError) as missing_email:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-no-email", "revision": 1, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
            )
        self.assertEqual(missing_email.exception.status, 422)

        # Save valid email but remove cost estimate wording -> blocked by cost-request check!
        no_cost = mail.save_draft(
            self.db,
            draft["draftId"],
            {
                "operationId": "op-no-cost",
                "revision": 1,
                "recipientEmail": "desk@northstar-repairs.invalid",
                "subject": "Maple Court 210",
                "body": "Please come look at the smoke alarm and railing tomorrow morning.",
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T16:20:00Z",
        )
        self.assertFalse(no_cost["costRequest"]["present"])
        with self.assertRaises(mail.MailError) as cost_err:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-no-cost", "revision": 2, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
            )
        self.assertEqual(cost_err.exception.status, 422)
        self.assertTrue(cost_err.exception.missing_cost_request)

        # Restore cost request, then simulate definitive provider rejection -> inspection stays intact!
        ready = mail.save_draft(
            self.db,
            draft["draftId"],
            {
                "operationId": "op-with-cost",
                "revision": 2,
                "body": "Please provide an itemized cost estimate for the smoke alarm and railing.",
            },
            media_resolver=self.media.resolve,
            now="2026-12-29T16:21:00Z",
        )
        with self.assertRaises(mail.MailError) as rejected:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-reject-1", "revision": 3, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
                now="2026-12-29T16:22:00Z",
            )
        self.assertEqual(rejected.exception.status, 502)
        self.assertEqual(rejected.exception.delivery_state, "failed")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM inspection_completions").fetchone()[0], 1)

        # Retry after timeout using explicit reconcile_send() -> marks not_sent so manager can send cleanly.
        with self.assertRaises(mail.MailError) as to_err:
            mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-rec-2", "revision": 3, "confirmed": True},
                transport=transport,
                media_resolver=self.media.resolve,
                now="2026-12-29T16:23:00Z",
            )
        self.assertEqual(to_err.exception.status, 504)
        recon_res = mail.reconcile_send(
            self.db,
            draft["draftId"],
            "sr-rec-2",
            transport=transport,
            now="2026-12-29T16:24:00Z",
        )
        self.assertEqual(recon_res["deliveryState"], "not_sent")
        self.assertTrue(recon_res["canRetrySend"])

        # Now send succeeds cleanly!
        sent = mail.send_draft(
            self.db,
            draft["draftId"],
            {"sendRequestId": "sr-rec-2", "revision": 3, "confirmed": True},
            transport=transport,
            media_resolver=self.media.resolve,
            now="2026-12-29T16:25:00Z",
        )
        self.assertEqual(sent["deliveryState"], "sent")
        self.assertEqual(len(transport.delivered_envelopes), 1)

    def test_b4_filesystem_blob_verification_and_security_checks(self) -> None:
        install_b4_tables(self.db)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "media"
            root.mkdir()
            png_bytes = make_png(400, 300)
            jpeg_bytes = make_jpeg(640, 480)
            (root / "ab").mkdir()
            (root / "ab" / "obj-smoke.png").write_bytes(png_bytes)
            (root / "cd").mkdir()
            (root / "cd" / "obj-rail.jpg").write_bytes(jpeg_bytes)
            (root / "obj-other.png").write_bytes(png_bytes)
            (root / "obj-unverified.png").write_bytes(png_bytes)
            (root / "obj-unselected.png").write_bytes(png_bytes)
            outside = Path(tmp) / "outside.png"
            outside.write_bytes(png_bytes)
            (root / "obj-symlink.png").symlink_to(outside)

            self.db.execute(
                """
                INSERT INTO media_objects (
                    media_id, object_key, content_type, media_kind, size_bytes, sha256,
                    owner_unit_id, owner_tenancy_id, owner_inspection_id, room,
                    observation_date, captured_at, initial_item_ids_json, verified, created_at
                ) VALUES
                    ('b4-smoke', 'ab/obj-smoke.png', 'image/png', 'photo', ?, ?,
                     'maple-210', 'stay-maple-210', 'insp-maple-210-out', 'Entrance',
                     '2026-12-15', '2026-12-15T14:00:00Z', '["1"]', 1, '2026-12-15T14:01:00Z'),
                    ('b4-rail', 'cd/obj-rail.jpg', 'image/jpeg', 'photo', ?, ?,
                     'maple-210', 'stay-maple-210', 'insp-maple-210-out', 'Hallway',
                     '2026-12-15', '2026-12-15T14:02:00Z', '["4"]', 1, '2026-12-15T14:03:00Z'),
                    ('b4-other-insp', 'obj-other.png', 'image/png', 'photo', ?, ?,
                     'b1-101', 'stay-b1-101', 'insp-other', 'Entrance',
                     '2026-12-15', '2026-12-15T14:02:00Z', '["1"]', 1, '2026-12-15T14:03:00Z'),
                    ('b4-unverified', 'obj-unverified.png', 'image/png', 'photo', ?, ?,
                     'maple-210', 'stay-maple-210', 'insp-maple-210-out', 'Entrance',
                     '2026-12-15', '2026-12-15T14:02:00Z', '["1"]', 0, '2026-12-15T14:03:00Z'),
                    ('b4-unselected', 'obj-unselected.png', 'image/png', 'photo', ?, ?,
                     'maple-210', 'stay-maple-210', 'insp-maple-210-out', 'Kitchen',
                     '2026-12-15', '2026-12-15T14:02:00Z', '["9"]', 1, '2026-12-15T14:03:00Z'),
                    ('b4-symlink', 'obj-symlink.png', 'image/png', 'photo', ?, ?,
                     'maple-210', 'stay-maple-210', 'insp-maple-210-out', 'Entrance',
                     '2026-12-15', '2026-12-15T14:02:00Z', '["1"]', 1, '2026-12-15T14:03:00Z')
                """,
                (
                    len(png_bytes), sha256(png_bytes).hexdigest(),
                    len(jpeg_bytes), sha256(jpeg_bytes).hexdigest(),
                    len(png_bytes), sha256(png_bytes).hexdigest(),
                    len(png_bytes), sha256(png_bytes).hexdigest(),
                    len(png_bytes), sha256(png_bytes).hexdigest(),
                    len(png_bytes), sha256(png_bytes).hexdigest(),
                ),
            )
            self.db.executemany(
                "INSERT INTO media_links (media_id, inspection_id, item_id, observation_date) VALUES (?, ?, ?, '2026-12-15')",
                [
                    ("b4-smoke", "insp-maple-210-out", "1"),
                    ("b4-rail", "insp-maple-210-out", "4"),
                    ("b4-other-insp", "insp-other", "1"),
                    ("b4-unverified", "insp-maple-210-out", "1"),
                    ("b4-unselected", "insp-maple-210-out", "9"),
                    ("b4-symlink", "insp-maple-210-out", "1"),
                ],
            )
            self.db.commit()

            order = sample_order()
            order["lines"][0]["mediaIds"] = ["b4-smoke"]
            order["lines"][1]["mediaIds"] = ["b4-rail"]

            # Reject cross-inspection and unverified attachments.
            with self.assertRaises(mail.MailError) as cross:
                mail.start_draft(
                    self.db,
                    {
                        "operationId": "op-cross",
                        "workOrderId": order["workOrderId"],
                        "contractorId": "ctr-northstar",
                        "order": order,
                        "contractor": sample_contractor(),
                        "attachmentMediaIds": ["b4-other-insp"],
                    },
                    storage_root=root,
                )
            self.assertEqual(cross.exception.status, 403)

            with self.assertRaises(mail.MailError) as unv:
                mail.start_draft(
                    self.db,
                    {
                        "operationId": "op-unv",
                        "workOrderId": order["workOrderId"],
                        "contractorId": "ctr-northstar",
                        "order": order,
                        "contractor": sample_contractor(),
                        "attachmentMediaIds": ["b4-unverified"],
                    },
                    storage_root=root,
                )
            self.assertEqual(unv.exception.status, 409)

            # Reject unselected-item photo (422).
            with self.assertRaises(mail.MailError) as unsel:
                mail.start_draft(
                    self.db,
                    {
                        "operationId": "op-unsel",
                        "workOrderId": order["workOrderId"],
                        "contractorId": "ctr-northstar",
                        "order": order,
                        "contractor": sample_contractor(),
                        "attachmentMediaIds": ["b4-unselected"],
                    },
                    storage_root=root,
                )
            self.assertEqual(unsel.exception.status, 422)

            # Reject symlinked blob on disk (500).
            draft_sym = mail.start_draft(
                self.db,
                {
                    "operationId": "op-sym",
                    "workOrderId": order["workOrderId"],
                    "contractorId": "ctr-northstar",
                    "order": order,
                    "contractor": sample_contractor(),
                    "attachmentMediaIds": ["b4-symlink"],
                },
                storage_root=root,
                now="2026-12-29T16:29:00Z",
            )
            with self.assertRaises(mail.MailError) as sym_err:
                mail.send_draft(
                    self.db,
                    draft_sym["draftId"],
                    {"sendRequestId": "sr-sym", "revision": 1, "confirmed": True},
                    transport=mail.FakeMailTransport(),
                    storage_root=root,
                )
            self.assertEqual(sym_err.exception.status, 500)

            # Valid B4 draft + send loads exact verified bytes from disk.
            draft = mail.start_draft(
                self.db,
                {
                    "operationId": "op-b4-ok",
                    "workOrderId": order["workOrderId"],
                    "contractorId": "ctr-northstar",
                    "order": order,
                    "contractor": sample_contractor(),
                    "createNew": True,
                },
                storage_root=root,
                now="2026-12-29T16:30:00Z",
            )
            self.assertEqual(draft["attachmentMediaIds"], ["b4-smoke", "b4-rail"])
            transport = mail.FakeMailTransport()
            receipt = mail.send_draft(
                self.db,
                draft["draftId"],
                {"sendRequestId": "sr-b4-ok", "revision": 1, "confirmed": True},
                transport=transport,
                storage_root=root,
                now="2026-12-29T16:31:00Z",
            )
            self.assertEqual(receipt["deliveryState"], "sent")
            delivered = transport.delivered_envelopes[0]
            self.assertEqual([a["byteLength"] for a in delivered["attachments"]], [len(png_bytes), len(jpeg_bytes)])

            # Tampered blob on disk fails integrity verification (500).
            (root / "ab" / "obj-smoke.png").write_bytes(b"corrupted")
            draft2 = mail.start_draft(
                self.db,
                {
                    "operationId": "op-b4-tamper",
                    "workOrderId": order["workOrderId"],
                    "contractorId": "ctr-northstar",
                    "order": order,
                    "contractor": sample_contractor(),
                    "createNew": True,
                },
                storage_root=root,
                now="2026-12-29T16:32:00Z",
            )
            with self.assertRaises(mail.MailError) as corrupt:
                mail.send_draft(
                    self.db,
                    draft2["draftId"],
                    {"sendRequestId": "sr-b4-corrupt", "revision": 1, "confirmed": True},
                    transport=transport,
                    storage_root=root,
                )
            self.assertEqual(corrupt.exception.status, 500)

    def test_connection_modes_foreign_keys_changes_pagination_and_helpers(self) -> None:
        # Image dimension inspection across PNG, JPEG, WebP.
        self.assertEqual(mail.inspect_image_dimensions(make_png(320, 240), "image/png"), (320, 240))
        self.assertEqual(mail.inspect_image_dimensions(make_jpeg(800, 600), "image/jpeg"), (800, 600))
        self.assertEqual(mail.inspect_image_dimensions(make_webp_vp8x(1024, 768), "image/webp"), (1024, 768))

        # ChatDraftModel rejects unconfigured or insecure HTTP non-loopback endpoints.
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(mail.MailError) as uncfg:
                mail.ChatDraftModel()
            self.assertEqual(uncfg.exception.status, 503)
        with mock.patch.dict(
            os.environ,
            {"INSPECTION_AI_PROVIDER": "custom", "INSPECTION_MAIL_MODEL": "demo-model",
             "INSPECTION_MAIL_MODEL_URL": "http://example.invalid/v1/chat"},
            clear=True,
        ):
            with self.assertRaises(mail.MailError) as insecure:
                mail.ChatDraftModel()
            self.assertEqual(insecure.exception.status, 503)

        # Verify PRAGMA foreign_keys preservation across default, isolation_level=None, and sqlite3.Row.
        for isolation_level in ("", None):
            for use_row_factory in (False, True):
                for initial_fk in (0, 1):
                    conn = sqlite3.connect(":memory:", isolation_level=isolation_level)
                    if use_row_factory:
                        conn.row_factory = sqlite3.Row
                    conn.execute(f"PRAGMA foreign_keys = {initial_fk}")
                    mail.initialize(conn)
                    self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], initial_fk)
                    drf = mail.start_draft(
                        conn,
                        {
                            "operationId": f"op-fk-{isolation_level}-{use_row_factory}-{initial_fk}",
                            "workOrderId": "wo-demo-210",
                            "contractorId": "ctr-northstar",
                            "order": sample_order(),
                            "contractor": sample_contractor(),
                        },
                        media_resolver=self.media.resolve,
                        now="2026-12-29T16:40:00Z",
                    )
                    self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], initial_fk)
                    page1 = mail.list_mail_changes(conn, after_cursor=0, limit=1)
                    self.assertEqual(len(page1["changes"]), 1)
                    self.assertTrue(page1["hasMore"])
                    page2 = mail.list_mail_changes(conn, after_cursor=page1["nextCursor"], limit=10)
                    self.assertGreaterEqual(len(page2["changes"]), 1)
                    self.assertFalse(page2["hasMore"])
                    self.assertEqual(len(mail.list_threads(conn, unit_id="maple-210")), 1)
                    self.assertEqual(mail.get_thread(conn, drf["threadId"])["workOrderId"], "wo-demo-210")
                    conn.close()

    def test_concurrent_send_retries_and_oversized_attachments_and_reseed_isolation(self) -> None:
        # 1. Oversized total attachments (> 20 MiB) rejected with 413.
        huge = b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">IIBBBBB", 640, 480, 8, 2, 0, 0, 0)
        huge += b"\x00" * (mail.MAX_ATTACHMENT_TOTAL_BYTES + 16)
        self.media.add("photo-huge", data=huge, item_ids=["1"], room="Entrance")
        draft_huge = self._start_default_draft(op="op-huge-start")
        mail.save_draft(
            self.db,
            draft_huge["draftId"],
            {"operationId": "op-huge-att", "revision": 1, "attachmentMediaIds": ["photo-huge"]},
            media_resolver=self.media.resolve,
            now="2026-12-29T17:00:00Z",
        )
        with self.assertRaises(mail.MailError) as too_big:
            mail.send_draft(
                self.db,
                draft_huge["draftId"],
                {"sendRequestId": "sr-huge", "revision": 2, "confirmed": True},
                transport=mail.FakeMailTransport(),
                media_resolver=self.media.resolve,
            )
        self.assertEqual(too_big.exception.status, 413)

        # 2. 6-thread concurrent retry with identical sendRequestId delivers exactly once!
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "mail.sqlite"
            init_conn = sqlite3.connect(db_path)
            mail.initialize(init_conn)
            # Also seed a demo table and verify reseeding demo never touches mail tables.
            init_conn.execute("CREATE TABLE demo (key TEXT PRIMARY KEY, body TEXT NOT NULL)")
            init_conn.execute("INSERT INTO demo VALUES ('maple-210', '{\"building\":\"Maple Court\",\"unit\":\"210\"}')")
            init_conn.commit()
            drf = mail.start_draft(
                init_conn,
                {
                    "operationId": "op-conc-start",
                    "workOrderId": "wo-demo-210",
                    "contractorId": "ctr-northstar",
                    "order": sample_order(),
                    "contractor": sample_contractor(),
                },
                media_resolver=self.media.resolve,
                now="2026-12-29T17:05:00Z",
            )
            init_conn.close()

            transport = mail.FakeMailTransport()
            results: list[dict] = []
            errors: list[Exception] = []
            barrier = threading.Barrier(6)

            def worker() -> None:
                conn = sqlite3.connect(db_path, timeout=10)
                try:
                    barrier.wait()
                    res = mail.send_draft(
                        conn,
                        drf["draftId"],
                        {"sendRequestId": "sr-conc-1", "revision": 1, "confirmed": True},
                        transport=transport,
                        media_resolver=self.media.resolve,
                        now="2026-12-29T17:06:00Z",
                    )
                    results.append(res)
                except Exception as exc:  # pragma: no cover
                    errors.append(exc)
                finally:
                    conn.close()

            threads = [threading.Thread(target=worker) for _ in range(6)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

            self.assertEqual(errors, [])
            self.assertEqual(len(results), 6)
            self.assertEqual(len({r["messageId"] for r in results}), 1)
            self.assertEqual(len(transport.send_calls), 1)
            self.assertEqual(len(transport.delivered_envelopes), 1)

            # Reseed demo table and verify thread/message durability.
            check_conn = sqlite3.connect(db_path)
            check_conn.execute("DELETE FROM demo")
            check_conn.commit()
            thr = mail.get_thread(check_conn, drf["threadId"])
            self.assertEqual(thr["status"], "sent")
            self.assertEqual(len(thr["messages"]), 1)
            check_conn.close()


if __name__ == "__main__":
    unittest.main()
