"""Tests for P5 room AI photo, voice, and combined evidence suggestions."""

from __future__ import annotations

from hashlib import sha256
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import struct
import threading
import unittest
from unittest.mock import patch

from server.room_ai import (
    AudioTranscriber,
    MAX_TOTAL_MEDIA_BYTES,
    RoomAIError,
    RoomModel,
    is_opaque_id,
    snapshot_from_draft,
    suggest_from_room_media,
    suggest_room_ratings,
    suggest_room_repairs,
)


def fake_jpeg(tag: bytes = b"demo") -> bytes:
    return b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00" + tag + b"\xff\xd9"


def fake_wav(tag: bytes = b"voice") -> bytes:
    fmt_chunk = b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16)
    data_chunk = b"data" + struct.pack("<I", len(tag)) + tag
    body = b"WAVE" + fmt_chunk + data_chunk
    return b"RIFF" + struct.pack("<I", len(body)) + body


def make_receipt(
    media_id: str,
    data: bytes,
    *,
    media_kind: str,
    content_type: str,
    owner: dict[str, str],
    room: str,
    item_ids: list[str],
    observation_date: str = "2026-12-15",
    captured_at: str | None = "2026-12-15T15:00:00Z",
    verified: bool = True,
) -> dict:
    return {
        "mediaId": media_id,
        "verified": verified,
        "mediaKind": media_kind,
        "contentType": content_type,
        "sizeBytes": len(data),
        "sha256": sha256(data).hexdigest(),
        "owner": dict(owner),
        "room": room,
        "itemIds": list(item_ids),
        "observationDate": observation_date,
        "capturedAt": captured_at,
        "createdAt": "2026-12-15T15:00:01Z",
    }


def make_b1_draft(
    *,
    inspection_id: str = "move_out:u-210:2024-09-01:T10",
    unit_id: str = "u-210",
    tenancy_id: str = "stay:u-210:2024-09-01",
    kind: str = "move_out",
    revision: int = 2,
    step: str = "capture",
    items: list[dict] | None = None,
    observations: list[dict] | None = None,
) -> dict:
    checklist = items if items is not None else [
        {"itemId": "1", "room": "Entrance", "name": "Door and lock", "ageAtMoveIn": "2 years", "rating": 5, "note": ""},
        {"itemId": "2", "room": "Entrance", "name": "Walls", "ageAtMoveIn": "Fresh paint", "rating": 5, "note": "Fresh paint"},
        {"itemId": "3", "room": "Entrance", "name": "Smoke alarm", "ageAtMoveIn": "2 years", "rating": 5, "note": "Tested, working"},
        {"itemId": "12", "room": "Kitchen", "name": "Dishwasher", "ageAtMoveIn": "8 years", "rating": 4, "note": "Clean"},
    ]
    obs = observations if observations is not None else [
        {"itemId": c["itemId"], "state": "pending", "rating": None, "note": "", "mediaIds": [], "finalLabel": None}
        for c in checklist
    ]
    return {
        "inspectionId": inspection_id,
        "unitId": unit_id,
        "tenancyId": tenancy_id,
        "kind": kind,
        "baselineId": "move_in:u-210:2024-09-01" if kind == "move_out" else None,
        "revision": revision,
        "step": step,
        "checklist": checklist,
        "observations": obs,
    }


class FakeProvider:
    def __init__(self, handler, *, model: str = "test-room-vlm"):
        self.model = model
        self.handler = handler
        self.calls: list[dict] = []

    def __call__(self, bundle: dict):
        self.calls.append(bundle)
        return self.handler(bundle)


class RoomAITests(unittest.TestCase):
    def setUp(self):
        self.draft = make_b1_draft()
        self.owner = {
            "unitId": self.draft["unitId"],
            "tenancyId": self.draft["tenancyId"],
            "inspectionId": self.draft["inspectionId"],
        }
        self.media_store: dict[str, tuple[dict, bytes]] = {}

    def add_photo(self, media_id: str, room: str, item_ids: list[str], *, tag: bytes = b"img", owner=None, verified=True):
        blob = fake_jpeg(tag)
        rec = make_receipt(
            media_id,
            blob,
            media_kind="photo",
            content_type="image/jpeg",
            owner=owner or self.owner,
            room=room,
            item_ids=item_ids,
            verified=verified,
        )
        self.media_store[media_id] = (rec, blob)
        return rec, blob

    def add_voice(self, media_id: str, room: str, item_ids: list[str], *, tag: bytes = b"pcm", owner=None, verified=True):
        blob = fake_wav(tag)
        rec = make_receipt(
            media_id,
            blob,
            media_kind="voice",
            content_type="audio/wav",
            owner=owner or self.owner,
            room=room,
            item_ids=item_ids,
            verified=verified,
        )
        self.media_store[media_id] = (rec, blob)
        return rec, blob

    def load_snapshot(self, inspection_id: str) -> dict:
        self.assertEqual(inspection_id, self.draft["inspectionId"])
        return json.loads(json.dumps(self.draft))

    def load_media(self, media_id: str, owner: dict[str, str]):
        if media_id not in self.media_store:
            err = ValueError("Media not found")
            err.status = 404  # type: ignore[attr-defined]
            raise err
        rec, blob = self.media_store[media_id]
        if rec["owner"] != owner:
            err = ValueError("Media owner mismatch")
            err.status = 403  # type: ignore[attr-defined]
            raise err
        return dict(rec), blob

    def test_photo_only_ratings_and_visible_smoke_alarm_defect(self):
        self.add_photo("p-walls", "Entrance", ["2"])
        self.add_photo("p-alarm", "Entrance", ["3"])
        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [
                {
                    "itemId": "2",
                    "room": "Entrance",
                    "evidenceIds": ["p-walls"],
                    "observation": "Scuff marks along the lower wall near the coat hooks.",
                    "value": 3,
                    "uncertain": False,
                    "reason": "Visible scuffing along lower painted wall indicates fair condition.",
                },
                {
                    "itemId": "3",
                    "room": "Entrance",
                    "evidenceIds": ["p-alarm"],
                    "observation": "Smoke alarm unit is missing with empty mounting bracket and exposed wires.",
                    "value": 1,
                    "uncertain": False,
                    "reason": "Missing smoke alarm with exposed wires is an unsafe condition.",
                },
            ],
        })

        before_draft = json.dumps(self.draft)
        result = suggest_room_ratings(
            self.draft["inspectionId"],
            {
                "purpose": "rating",
                "revision": 2,
                "room": "Entrance",
                "itemIds": ["2", "3"],
                "evidenceIds": ["p-walls", "p-alarm"],
            },
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
        )

        self.assertEqual(json.dumps(self.draft), before_draft)
        self.assertEqual(result["purpose"], "rating")
        self.assertEqual(result["unresolvedItemIds"], [])
        self.assertEqual(len(result["suggestions"]), 2)
        by_id = {s["itemId"]: s for s in result["suggestions"]}
        self.assertEqual(by_id["2"]["value"], 3)
        self.assertEqual(by_id["2"]["source"], "photo")
        self.assertEqual(by_id["2"]["evidenceIds"], ["p-walls"])
        self.assertEqual(by_id["3"]["value"], 1)
        self.assertEqual(by_id["3"]["source"], "photo")
        self.assertFalse(by_id["3"]["stale"])

    def test_voice_only_with_transcriber_and_targeted_retakes_for_missing_items(self):
        self.add_voice("v-entrance", "Entrance", ["1", "2"])
        transcribed_calls: list[str] = []

        def fake_transcriber(evidence, data):
            transcribed_calls.append(evidence["mediaId"])
            self.assertGreater(len(data), 12)
            return {
                "text": "Entrance door and lock close smoothly with no damage; entrance walls have light scuffs.",
                "ambiguous": False,
            }

        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [
                {
                    "itemId": "1",
                    "room": "Entrance",
                    "evidenceIds": ["v-entrance"],
                    "observation": "Door and lock operate smoothly with no marks noted.",
                    "value": 5,
                    "uncertain": False,
                    "reason": "Spoken note confirms clean door and smooth lock operation.",
                },
                {
                    "itemId": "2",
                    "room": "Entrance",
                    "evidenceIds": ["v-entrance"],
                    "observation": "Walls have light scuffs.",
                    "value": 4,
                    "uncertain": False,
                    "reason": "Spoken observation notes only minor wall scuffing.",
                },
            ],
        })

        # Item "3" has no verified evidence linked -> must not be sent to model and must produce retake prompt.
        result = suggest_from_room_media(
            self.draft["inspectionId"],
            {
                "purpose": "rating",
                "revision": 2,
                "room": "Entrance",
                "itemIds": ["1", "2", "3"],
                "evidenceIds": ["v-entrance"],
            },
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
            transcriber=fake_transcriber,
        )

        self.assertEqual(transcribed_calls, ["v-entrance"])
        self.assertEqual(len(provider.calls), 1)
        sent_ids = [item["itemId"] for item in provider.calls[0]["items"]]
        self.assertEqual(sent_ids, ["1", "2"])
        self.assertIn("transcript", provider.calls[0]["evidence"][0])
        self.assertEqual([s["itemId"] for s in result["suggestions"]], ["1", "2"])
        self.assertTrue(all(s["source"] == "voice" for s in result["suggestions"]))
        self.assertEqual(result["unresolvedItemIds"], ["3"])
        self.assertEqual(result["resubmitItemIds"], ["3"])
        self.assertEqual(result["unresolved"][0]["code"], "missing_evidence")
        self.assertIn("Smoke alarm", result["unresolved"][0]["prompt"])

    def test_zero_evidence_returns_targeted_retakes_without_calling_provider(self):
        provider = FakeProvider(lambda b: self.fail("Provider should not be called without evidence"))
        result = suggest_room_ratings(
            self.draft["inspectionId"],
            {"purpose": "rating", "revision": 2, "room": "Entrance", "itemIds": ["2", "3"], "evidenceIds": []},
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
        )
        self.assertEqual(provider.calls, [])
        self.assertEqual(result["suggestions"], [])
        self.assertEqual(result["unresolvedItemIds"], ["2", "3"])
        self.assertEqual(result["resubmitItemIds"], ["2", "3"])

    def test_combined_photo_and_voice_enables_appliance_functional_check_and_repair_suggestions(self):
        self.draft["step"] = "review"
        self.draft["observations"][3] = {
            "itemId": "12",
            "state": "rated",
            "rating": 2,
            "note": "Door sticks and motor hums loudly",
            "mediaIds": ["p-dw", "v-dw"],
            "finalLabel": None,
        }
        self.add_photo("p-dw", "Kitchen", ["12"])
        self.add_voice("v-dw", "Kitchen", ["12"])

        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [{
                "itemId": "12",
                "room": "Kitchen",
                "evidenceIds": ["p-dw", "v-dw"],
                "observation": "Closed dishwasher exterior looks intact, and voice check reports sticking latch and loud cycle noise.",
                "value": "repair",
                "uncertain": False,
                "reason": "Sticking door latch and loud cycle reported during check warrant appliance servicing.",
            }],
        })

        result = suggest_room_repairs(
            self.draft["inspectionId"],
            {
                "purpose": "repair",
                "revision": 2,
                "room": "Kitchen",
                "itemIds": ["12"],
                "evidenceIds": ["p-dw", "v-dw"],
            },
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
        )

        self.assertEqual(result["unresolvedItemIds"], [])
        self.assertEqual(result["noRepairItemIds"], [])
        self.assertEqual(len(result["suggestions"]), 1)
        sug = result["suggestions"][0]
        # Compatible with both shared contract (`value`) and P1 RepairSuggestion (`action`)
        self.assertEqual(sug["value"], "repair")
        self.assertEqual(sug["action"], "repair")
        self.assertEqual(sug["source"], "photo+voice")
        self.assertEqual(sug["evidenceIds"], ["p-dw", "v-dw"])
        self.assertEqual(sug["revision"], 2)
        self.assertEqual(sug["room"], "Kitchen")
        self.assertEqual(sug["beforeRating"], 4)
        self.assertEqual(sug["afterRating"], 2)
        self.assertFalse(sug["uncertainty"])
        self.assertFalse(sug["stale"])

    def test_repair_distinguishes_no_repair_from_unresolved(self):
        self.draft["step"] = "repairs"
        self.add_photo("p-walls", "Entrance", ["2"])
        self.add_photo("p-alarm", "Entrance", ["3"])
        self.add_photo("p-door", "Entrance", ["1"])

        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [
                {
                    "itemId": "1",
                    "room": "Entrance",
                    "evidenceIds": ["p-door"],
                    "observation": "Door and lock frame are intact with no damage.",
                    "value": None,
                    "uncertain": False,
                    "reason": "Surface and hardware appear intact; no repair needed.",
                },
                {
                    "itemId": "2",
                    "room": "Entrance",
                    "evidenceIds": ["p-walls"],
                    "observation": "Photo is dark and blurry.",
                    "value": None,
                    "uncertain": True,
                    "poorVisibility": True,
                    "reason": "Can you take a clearer, well-lit photo of the Entrance walls?",
                },
                {
                    "itemId": "3",
                    "room": "Entrance",
                    "evidenceIds": ["p-alarm"],
                    "observation": "Smoke alarm removed with empty mounting bracket and exposed wires.",
                    "value": "replace",
                    "uncertain": False,
                    "reason": "Missing smoke alarm must be replaced immediately.",
                },
            ],
        })

        result = suggest_room_repairs(
            self.draft["inspectionId"],
            {
                "purpose": "repair",
                "revision": 2,
                "room": "Entrance",
                "itemIds": ["1", "2", "3"],
                "evidenceIds": ["p-door", "p-walls", "p-alarm"],
            },
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
        )

        self.assertEqual([s["itemId"] for s in result["suggestions"]], ["3"])
        self.assertEqual(result["suggestions"][0]["action"], "replace")
        self.assertEqual(result["noRepairItemIds"], ["1"])
        self.assertEqual(result["unresolvedItemIds"], ["2"])
        self.assertEqual(result["unresolved"][0]["code"], "poor_visibility")
        self.assertEqual(result["unresolved"][0]["retakeKind"], "photo")
        self.assertTrue(result["unresolved"][0]["prompt"].endswith("?"))

    def test_appliance_exterior_photo_alone_forces_abstention_even_with_high_confidence(self):
        self.add_photo("p-dw-ext", "Kitchen", ["12"])
        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [{
                "itemId": "12",
                "room": "Kitchen",
                "evidenceIds": ["p-dw-ext"],
                "observation": "Closed dishwasher front panel is clean and unmarked.",
                "value": 5,
                "uncertain": False,
                "confidence": 0.99,
                "reason": "Clean exterior suggests excellent condition.",
            }],
        })

        rating_result = suggest_room_ratings(
            self.draft["inspectionId"],
            {"purpose": "rating", "revision": 2, "room": "Kitchen", "itemIds": ["12"], "evidenceIds": ["p-dw-ext"]},
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
        )
        self.assertEqual(rating_result["suggestions"], [])
        self.assertEqual(rating_result["unresolvedItemIds"], ["12"])
        self.assertEqual(rating_result["unresolved"][0]["code"], "functional_unverified")
        self.assertEqual(rating_result["unresolved"][0]["retakeKind"], "voice")

        # Same exterior photo claiming no repair needed must also abstain.
        repair_provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [{
                "itemId": "12",
                "room": "Kitchen",
                "evidenceIds": ["p-dw-ext"],
                "observation": "Closed dishwasher front panel has no dents.",
                "value": None,
                "uncertain": False,
                "reason": "Exterior has no visible wear.",
            }],
        })
        repair_result = suggest_room_repairs(
            self.draft["inspectionId"],
            {"purpose": "repair", "revision": 2, "room": "Kitchen", "itemIds": ["12"], "evidenceIds": ["p-dw-ext"]},
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=repair_provider,
        )
        self.assertEqual(repair_result["suggestions"], [])
        self.assertEqual(repair_result["noRepairItemIds"], [])
        self.assertEqual(repair_result["unresolvedItemIds"], ["12"])
        self.assertEqual(repair_result["unresolved"][0]["code"], "functional_unverified")

    def test_photo_of_appliance_needs_visible_damage_and_cannot_prove_operation(self):
        self.add_photo("front", "Kitchen", ["12"])
        for purpose, value, observation, extra in (
            ("rating", 1, "The dishwasher door is closed.", {}),
            ("repair", "replace", "The dishwasher door is closed.", {}),
            ("rating", 5, "There are no missing handles.", {}),
            ("rating", 4, "The handle is broken but the machine runs.", {}),
            ("rating", 2, "The door is cracked.", {"roomMismatch": "false"}),
            ("repair", "repair", "The door is cracked.", {"uncertaintyReason": "poor_visibility"}),
        ):
            with self.subTest(observation=observation, value=value):
                provider = FakeProvider(lambda b: {"revision": 2, "items": [{
                    "itemId": "12", "room": "Kitchen", "evidenceIds": ["front"],
                    "observation": observation, "reason": "Exterior panel shown in photo.",
                    "uncertain": False, "value": value, **extra,
                }]})
                result = suggest_from_room_media(
                    self.draft["inspectionId"],
                    {"purpose": purpose, "revision": 2, "itemIds": ["12"], "evidenceIds": ["front"]},
                    load_snapshot=self.load_snapshot, load_media=self.load_media, provider=provider,
                )
                self.assertEqual(result["suggestions"], [])
                self.assertEqual(result["resubmitItemIds"], ["12"])

    def test_guardrails_reject_contradiction_room_mismatch_zero_rating_confidence_blame_and_modality_hallucination(self):
        self.draft = make_b1_draft(
            items=[
                {"itemId": "a", "room": "Hall", "name": "Walls", "ageAtMoveIn": "2 years", "rating": 5, "note": ""},
                {"itemId": "b", "room": "Hall", "name": "Floor", "ageAtMoveIn": "2 years", "rating": 5, "note": ""},
                {"itemId": "c", "room": "Hall", "name": "Trim", "ageAtMoveIn": "2 years", "rating": 5, "note": ""},
                {"itemId": "d", "room": "Hall", "name": "Door", "ageAtMoveIn": "2 years", "rating": 5, "note": ""},
                {"itemId": "e", "room": "Hall", "name": "Ceiling", "ageAtMoveIn": "2 years", "rating": 5, "note": ""},
                {"itemId": "f", "room": "Hall", "name": "Closet", "ageAtMoveIn": "2 years", "rating": 5, "note": ""},
                {"itemId": "g", "room": "Hall", "name": "Window", "ageAtMoveIn": "2 years", "rating": 5, "note": ""},
            ]
        )
        self.owner["inspectionId"] = self.draft["inspectionId"]
        self.add_photo("p-hall", "Hall", ["a", "b", "c", "d", "e", "f"])
        self.add_voice("v-hall", "Hall", ["a", "g"])

        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [
                # a: contradiction flag even though model set value=3
                {
                    "itemId": "a", "room": "Hall", "evidenceIds": ["p-hall", "v-hall"],
                    "observation": "Photo shows deep scrape while voice says spotless.",
                    "value": 3, "uncertain": False, "contradiction": True,
                    "reason": "Averaging conflicting signals.",
                },
                # b: model returned wrong room
                {
                    "itemId": "b", "room": "Kitchen", "evidenceIds": ["p-hall"],
                    "observation": "Floor tiles visible.",
                    "value": 4, "uncertain": False,
                    "reason": "Good condition.",
                },
                # c: invalid rating 0 (never convert missing data to zero)
                {
                    "itemId": "c", "room": "Hall", "evidenceIds": ["p-hall"],
                    "observation": "Trim not visible.",
                    "value": 0, "uncertain": False,
                    "reason": "Default score zero.",
                },
                # d: confidence-only observation
                {
                    "itemId": "d", "room": "Hall", "evidenceIds": ["p-hall"],
                    "observation": "95% confidence",
                    "value": 4, "uncertain": False, "confidence": 0.95,
                    "reason": "High confidence.",
                },
                # e: blame / billing language
                {
                    "itemId": "e", "room": "Hall", "evidenceIds": ["p-hall"],
                    "observation": "Water stain on ceiling.",
                    "value": 2, "uncertain": False,
                    "reason": "Tenant is liable and should pay $250 from deposit.",
                },
                # f: photo-only claiming spoken evidence
                {
                    "itemId": "f", "room": "Hall", "evidenceIds": ["p-hall"],
                    "observation": "Voice recording states closet door sticks.",
                    "value": 3, "uncertain": False,
                    "reason": "Spoken note describes sticking door.",
                },
                # g: voice-only claiming photo evidence
                {
                    "itemId": "g", "room": "Hall", "evidenceIds": ["v-hall"],
                    "observation": "Photo shows cracked window glass.",
                    "value": 2, "uncertain": False,
                    "reason": "Visible in photo.",
                },
            ],
        })

        result = suggest_room_ratings(
            self.draft["inspectionId"],
            {
                "purpose": "rating",
                "revision": 2,
                "room": "Hall",
                "itemIds": ["a", "b", "c", "d", "e", "f", "g"],
                "evidenceIds": ["p-hall", "v-hall"],
            },
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
        )

        self.assertEqual(result["suggestions"], [])
        self.assertEqual(result["unresolvedItemIds"], ["a", "b", "c", "d", "e", "f", "g"])
        codes = {u["itemId"]: u["code"] for u in result["unresolved"]}
        self.assertEqual(codes["a"], "contradiction")
        self.assertEqual(codes["b"], "room_mismatch")

    def test_ambiguous_transcriber_abstains_without_calling_llm(self):
        self.add_voice("v-muffled", "Entrance", ["2"])
        provider = FakeProvider(lambda b: self.fail("Should not call model when only voice clip is ambiguous"))
        result = suggest_room_ratings(
            self.draft["inspectionId"],
            {"purpose": "rating", "revision": 2, "room": "Entrance", "itemIds": ["2"], "evidenceIds": ["v-muffled"]},
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
            transcriber=lambda ev, data: {"text": "", "ambiguous": True},
        )
        self.assertEqual(result["suggestions"], [])
        self.assertEqual(result["unresolvedItemIds"], ["2"])
        self.assertEqual(result["unresolved"][0]["code"], "ambiguous_speech")
        self.assertEqual(result["unresolved"][0]["retakeKind"], "voice")

    def test_mid_flight_edit_or_revision_bump_returns_409_and_never_overwrites(self):
        self.add_photo("p-walls", "Entrance", ["2"])

        def mutating_provider(bundle):
            # Simulate manager manually rating the item while AI request was in flight.
            self.draft["revision"] = 3
            self.draft["observations"][1] = {
                "itemId": "2",
                "state": "rated",
                "rating": 4,
                "note": "Manual rating entered",
                "mediaIds": ["p-walls"],
                "finalLabel": None,
            }
            return {
                "revision": bundle["revision"],
                "items": [{
                    "itemId": "2",
                    "room": "Entrance",
                    "evidenceIds": ["p-walls"],
                    "observation": "Minor scuffs on wall.",
                    "value": 3,
                    "uncertain": False,
                    "reason": "Scuffs suggest fair condition.",
                }],
            }

        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "room": "Entrance", "itemIds": ["2"], "evidenceIds": ["p-walls"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(mutating_provider),
            )
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(self.draft["observations"][1]["rating"], 4)

    def test_cross_item_evidence_hallucination_rejected(self):
        self.add_photo("p-walls", "Entrance", ["2"])
        self.add_photo("p-door", "Entrance", ["1"])
        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [
                {
                    "itemId": "2",
                    "room": "Entrance",
                    # Hallucinated: cites p-door which is linked to item 1, not item 2!
                    "evidenceIds": ["p-door"],
                    "observation": "Walls look clean.",
                    "value": 5,
                    "uncertain": False,
                    "reason": "No marks seen.",
                },
            ],
        })
        result = suggest_room_ratings(
            self.draft["inspectionId"],
            {"purpose": "rating", "revision": 2, "room": "Entrance", "itemIds": ["1", "2"], "evidenceIds": ["p-door", "p-walls"]},
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
        )
        self.assertEqual(result["suggestions"], [])
        self.assertEqual(result["unresolvedItemIds"], ["1", "2"])

    def test_media_security_ownership_unverified_corrupt_room_and_size_checks(self):
        # Cross-inspection media -> 403
        other_owner = {**self.owner, "inspectionId": "move_out:other-unit:2024-09-01:T99"}
        self.add_photo("p-other", "Entrance", ["2"], owner=other_owner)
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "itemIds": ["2"], "evidenceIds": ["p-other"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {}),
            )
        self.assertEqual(ctx.exception.status, 403)

        # Unverified media -> 409
        self.add_photo("p-unverified", "Entrance", ["2"], verified=False)
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "itemIds": ["2"], "evidenceIds": ["p-unverified"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {}),
            )
        self.assertEqual(ctx.exception.status, 409)

        # Unknown media -> 422
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "itemIds": ["2"], "evidenceIds": ["missing-media"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {}),
            )
        self.assertEqual(ctx.exception.status, 422)

        # Wrong room metadata -> 422
        self.add_photo("p-kitchen", "Kitchen", ["12"])
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "room": "Entrance", "itemIds": ["2"], "evidenceIds": ["p-kitchen"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {}),
            )
        self.assertEqual(ctx.exception.status, 422)

        # Corrupted bytes on disk -> 500
        rec, blob = self.add_photo("p-corrupt", "Entrance", ["2"])
        self.media_store["p-corrupt"] = (rec, blob + b"tampered")
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "itemIds": ["2"], "evidenceIds": ["p-corrupt"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {}),
            )
        self.assertEqual(ctx.exception.status, 500)

        # Oversized total media -> 413
        big_blob = fake_jpeg(b"x" * (MAX_TOTAL_MEDIA_BYTES + 100))
        big_rec = make_receipt(
            "p-huge",
            big_blob,
            media_kind="photo",
            content_type="image/jpeg",
            owner=self.owner,
            room="Entrance",
            item_ids=["2"],
        )
        self.media_store["p-huge"] = (big_rec, big_blob)
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "itemIds": ["2"], "evidenceIds": ["p-huge"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {}),
            )
        self.assertEqual(ctx.exception.status, 413)

    def test_request_validation_purpose_step_and_protocol_errors(self):
        # Rejects purpose == "label" (B3 owns note-based labels)
        with self.assertRaises(RoomAIError) as ctx:
            suggest_from_room_media(
                self.draft["inspectionId"],
                {"purpose": "label", "revision": 2, "itemIds": ["2"], "evidenceIds": []},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
            )
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(ctx.exception.to_dict()["field"], "purpose")

        # Rejects rating request when draft is already on repairs step -> 409
        self.draft["step"] = "repairs"
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "itemIds": ["2"], "evidenceIds": []},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
            )
        self.assertEqual(ctx.exception.status, 409)

        # Rejects unknown itemId returned by model -> 502; wrong revision -> 409
        self.draft["step"] = "capture"
        self.add_photo("p-walls", "Entrance", ["2"])
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "itemIds": ["2"], "evidenceIds": ["p-walls"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {"revision": 2, "items": [{"itemId": "hallucinated"}]}),
            )
        self.assertEqual(ctx.exception.status, 502)

        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_ratings(
                self.draft["inspectionId"],
                {"purpose": "rating", "revision": 2, "itemIds": ["2"], "evidenceIds": ["p-walls"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {"revision": 99, "items": []}),
            )
        self.assertEqual(ctx.exception.status, 409)

    def test_snapshot_from_draft_supports_move_in_and_comparison_rows_and_dynamic_checklists(self):
        move_in = make_b1_draft(
            inspection_id="move_in:u-99:2026-12-29",
            unit_id="u-99",
            tenancy_id="stay:u-99:2026-12-29",
            kind="move_in",
            revision=1,
            step="capture",
            items=[{"itemId": "custom-1", "room": "Sunroom", "name": "Skylight", "ageAtMoveIn": ""}],
        )
        snap = snapshot_from_draft(move_in)
        self.assertEqual(snap["kind"], "move_in")
        self.assertEqual(len(snap["items"]), 1)
        self.assertIsNone(snap["items"][0]["before"]["rating"])

        # B2 rows format
        b2_snap = snapshot_from_draft({
            "inspectionId": "move_out:u-99:2025-01-01:T1",
            "unitId": "u-99",
            "tenancyId": "stay:u-99:2025-01-01",
            "kind": "move_out",
            "revision": 4,
            "step": "review",
            "rows": [{
                "itemId": "custom-1",
                "room": "Sunroom",
                "name": "Skylight",
                "ageAtMoveIn": "3 years",
                "before": {"rating": 5, "note": "Clear", "mediaIds": []},
                "after": {"rating": 3, "note": "Seal weathered", "mediaIds": ["p1"]},
                "finalLabel": None,
            }],
        })
        self.assertEqual(b2_snap["items"][0]["after"]["state"], "rated")
        self.assertEqual(b2_snap["items"][0]["after"]["rating"], 3)

    def test_opaque_id_36_case_parity(self):
        valid = ["1", "item-7", "move_out:b1-103:2025-03-29:T0004", "stay:maple-210:2024-09-01", "photo_1.jpg"]
        invalid = [
            "", " ", "a b", "\t1", "1\n", ".", "..", "a/b", "a\\b", "/etc/passwd",
            "file:a", "FILE:/x", "http://x", "https://x", "content://a", "data:text/plain,a",
            "blob:abc", "javascript:alert(1)", "mailto:a@b", "tel:123",
            "bad\x00id", "bad\u200bid", "bad\ufeffid", "bad\ud800id", None, 123,
        ]
        for v in valid:
            self.assertTrue(is_opaque_id(v), f"Expected valid: {v!r}")
        for bad in invalid:
            self.assertFalse(is_opaque_id(bad), f"Expected invalid: {bad!r}")

    def test_room_model_and_transcriber_config_and_loopback_http(self):
        # Missing or insecure config -> 503
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(RoomAIError) as ctx:
                RoomModel()
            self.assertEqual(ctx.exception.status, 503)
            with self.assertRaises(RoomAIError) as ctx2:
                AudioTranscriber()
            self.assertEqual(ctx2.exception.status, 503)

        with patch.dict(
            os.environ,
            {"INSPECTION_AI_PROVIDER": "custom", "INSPECTION_ROOM_MODEL": "m",
             "INSPECTION_ROOM_MODEL_URL": "http://example.com/v1/chat/completions"},
            clear=True,
        ):
            with self.assertRaises(RoomAIError) as ctx:
                RoomModel()
            self.assertEqual(ctx.exception.status, 503)

        # Real loopback HTTP server verifying both AudioTranscriber and RoomModel end-to-end
        seen_paths: list[str] = []
        seen_bodies: list[dict] = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                seen_paths.append(self.path)
                if self.path == "/v1/audio/transcriptions":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"text": "Entrance walls have light scuff marks."}).encode())
                    return
                if self.path == "/v1/chat/completions":
                    payload = json.loads(raw)
                    seen_bodies.append(payload)
                    reply = {
                        "revision": 2,
                        "items": [{
                            "itemId": "2",
                            "room": "Entrance",
                            "evidenceIds": ["p-walls", "v-walls"],
                            "observation": "Scuff marks visible on wall and confirmed in voice note.",
                            "value": 3,
                            "uncertain": False,
                            "reason": "Visible and spoken wall scuffing indicates fair condition.",
                        }],
                    }
                    envelope = {
                        "choices": [{
                            "finish_reason": "stop",
                            "message": {"content": json.dumps(reply)},
                        }]
                    }
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps(envelope).encode())
                    return
                self.send_response(500)
                self.end_headers()

        server = HTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            self.add_photo("p-walls", "Entrance", ["2"])
            self.add_voice("v-walls", "Entrance", ["2"])
            env = {
                "INSPECTION_AI_PROVIDER": "custom",
                "INSPECTION_ROOM_MODEL": "local-vlm",
                "INSPECTION_ROOM_MODEL_URL": f"http://127.0.0.1:{port}/v1/chat/completions",
                "INSPECTION_TRANSCRIBE_MODEL": "local-whisper",
                "INSPECTION_TRANSCRIBE_URL": f"http://127.0.0.1:{port}/v1/audio/transcriptions",
            }
            with patch.dict(os.environ, env, clear=True):
                result = suggest_room_ratings(
                    self.draft["inspectionId"],
                    {
                        "purpose": "rating",
                        "revision": 2,
                        "room": "Entrance",
                        "itemIds": ["2"],
                        "evidenceIds": ["p-walls", "v-walls"],
                    },
                    load_snapshot=self.load_snapshot,
                    load_media=self.load_media,
                )
            self.assertEqual(seen_paths, ["/v1/audio/transcriptions", "/v1/chat/completions"])
            self.assertEqual(len(result["suggestions"]), 1)
            self.assertEqual(result["suggestions"][0]["source"], "photo+voice")
            self.assertEqual(result["suggestions"][0]["value"], 3)
            # Confirm multimodal image_url was attached and transcript replaced raw audio
            user_parts = seen_bodies[0]["messages"][1]["content"]
            part_types = [p["type"] for p in user_parts]
            self.assertIn("image_url", part_types)
            self.assertNotIn("input_audio", part_types)

            # Without transcriber configured, RoomModel sends input_audio directly.
            seen_paths.clear()
            seen_bodies.clear()
            env_direct = {
                "INSPECTION_AI_PROVIDER": "custom",
                "INSPECTION_ROOM_MODEL": "local-vlm",
                "INSPECTION_ROOM_MODEL_URL": f"http://127.0.0.1:{port}/v1/chat/completions",
            }
            with patch.dict(os.environ, env_direct, clear=True):
                result_direct = suggest_room_ratings(
                    self.draft["inspectionId"],
                    {
                        "purpose": "rating",
                        "revision": 2,
                        "room": "Entrance",
                        "itemIds": ["2"],
                        "evidenceIds": ["p-walls", "v-walls"],
                    },
                    load_snapshot=self.load_snapshot,
                    load_media=self.load_media,
                )
            self.assertEqual(seen_paths, ["/v1/chat/completions"])
            self.assertEqual(result_direct["suggestions"][0]["source"], "photo+voice")
            direct_parts = [p["type"] for p in seen_bodies[0]["messages"][1]["content"]]
            self.assertIn("image_url", direct_parts)
            self.assertIn("input_audio", direct_parts)
        finally:
            server.shutdown()
            server.server_close()

    def test_multi_room_single_evidence_rejected_and_whole_unit_repair_allowed(self):
        # Single evidence spanning Entrance + Kitchen is rejected with 422
        self.add_voice("v-multi", "Entrance", ["2", "12"])
        with self.assertRaises(RoomAIError) as ctx:
            suggest_room_repairs(
                self.draft["inspectionId"],
                {"purpose": "repair", "revision": 2, "itemIds": ["2", "12"], "evidenceIds": ["v-multi"]},
                load_snapshot=self.load_snapshot,
                load_media=self.load_media,
                provider=FakeProvider(lambda b: {}),
            )
        self.assertEqual(ctx.exception.status, 422)

        # Separate properly room-scoped evidence across rooms succeeds when `room` filter is omitted
        self.add_photo("p-alarm", "Entrance", ["3"])
        self.add_voice("v-dw", "Kitchen", ["12"])
        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [
                {
                    "itemId": "3", "room": "Entrance", "evidenceIds": ["p-alarm"],
                    "observation": "Smoke alarm missing with empty bracket.",
                    "value": "replace", "uncertain": False,
                    "reason": "Missing smoke alarm requires replacement.",
                },
                {
                    "itemId": "12", "room": "Kitchen", "evidenceIds": ["v-dw"],
                    "observation": "Dishwasher latch sticks during spoken check.",
                    "value": "repair", "uncertain": False,
                    "reason": "Sticking latch needs adjustment.",
                },
            ],
        })
        result = suggest_room_repairs(
            self.draft["inspectionId"],
            {"purpose": "repair", "revision": 2, "itemIds": ["3", "12"], "evidenceIds": ["p-alarm", "v-dw"]},
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
        )
        self.assertEqual([s["itemId"] for s in result["suggestions"]], ["3", "12"])
        self.assertEqual([s["source"] for s in result["suggestions"]], ["photo", "voice"])

    def test_muffled_voice_plus_dishwasher_photo_falls_back_to_functional_retake(self):
        self.add_photo("p-dw", "Kitchen", ["12"])
        self.add_voice("v-muffled", "Kitchen", ["12"])
        provider = FakeProvider(lambda b: {
            "revision": b["revision"],
            "items": [{
                "itemId": "12", "room": "Kitchen", "evidenceIds": ["p-dw"],
                "observation": "Closed dishwasher front looks clean.",
                "value": 5, "uncertain": False,
                "reason": "Clean exterior.",
            }],
        })
        result = suggest_room_ratings(
            self.draft["inspectionId"],
            {"purpose": "rating", "revision": 2, "room": "Kitchen", "itemIds": ["12"], "evidenceIds": ["p-dw", "v-muffled"]},
            load_snapshot=self.load_snapshot,
            load_media=self.load_media,
            provider=provider,
            transcriber=lambda ev, data: {"text": "", "ambiguous": True},
        )
        self.assertEqual(result["suggestions"], [])
        self.assertEqual(result["unresolvedItemIds"], ["12"])
        self.assertEqual(result["unresolved"][0]["code"], "functional_unverified")

    def test_room_model_rejects_nonfinite_json_and_refusal(self):
        responses = [
            (200, b'{"choices":[{"finish_reason":"stop","message":{"content":"{\\"revision\\":2,\\"items\\":[{\\"confidence\\":NaN}]}"}}]}'),
            (200, b'{"choices":[{"finish_reason":"stop","message":{"refusal":"Cannot assist","content":""}}]}'),
            (500, b'{"error":"upstream"}'),
        ]
        idx = {"n": 0}

        class BadHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                self.rfile.read(length)
                status, payload = responses[idx["n"]]
                idx["n"] += 1
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(payload)

        server = HTTPServer(("127.0.0.1", 0), BadHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            self.add_photo("p-walls", "Entrance", ["2"])
            env = {
                "INSPECTION_AI_PROVIDER": "custom",
                "INSPECTION_ROOM_MODEL": "local-vlm",
                "INSPECTION_ROOM_MODEL_URL": f"http://127.0.0.1:{port}/v1/chat/completions",
            }
            with patch.dict(os.environ, env, clear=True):
                for _ in range(3):
                    with self.assertRaises(RoomAIError) as ctx:
                        suggest_room_ratings(
                            self.draft["inspectionId"],
                            {"purpose": "rating", "revision": 2, "room": "Entrance", "itemIds": ["2"], "evidenceIds": ["p-walls"]},
                            load_snapshot=self.load_snapshot,
                            load_media=self.load_media,
                        )
                    self.assertEqual(ctx.exception.status, 502)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
