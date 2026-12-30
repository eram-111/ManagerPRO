"""Unit and integration tests for server.report (R1)."""

from __future__ import annotations

import base64
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path
import re
import sqlite3
import tempfile
import unittest
from xml.etree import ElementTree as XML
from zipfile import ZipFile

from demo.check import rating as parse_rating, read_sheet
from server import inspections, media, report

ROOT = Path(__file__).resolve().parent.parent
SAMPLE_XLSX = ROOT / "demo" / "sample.xlsx"
PHOTOS_DIR = ROOT / "demo" / "photos"

TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII="
)
FAKE_HEIC = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic"
FAKE_WAV = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80>\x00\x00\x00}\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00"


def _load_sample_workbook() -> tuple[list[dict], list[dict]]:
    """Read organizer workbook strictly inside tests (never imported by app code)."""
    with ZipFile(SAMPLE_XLSX) as book:
        before_rows = read_sheet(book, 2)
        after_rows = read_sheet(book, 3)

    baseline_items = []
    observations = []
    for key, src in before_rows.items():
        dst = after_rows[key]
        start = parse_rating(src.get("E"))
        end = parse_rating(dst.get("D"))
        note = dst.get("E", "")
        if end is not None:
            state = "rated"
        elif note.strip():
            state = "not_inspected"
        else:
            state = "pending"
        baseline_items.append({
            "itemId": key,
            "room": src["B"],
            "name": src["C"],
            "ageAtMoveIn": src["D"],
            "rating": start,
            "note": src.get("F", ""),
            "mediaIds": [],
        })
        observations.append({
            "itemId": key,
            "room": dst["B"],
            "state": state,
            "rating": end,
            "note": note,
            "mediaIds": [],
            "finalLabel": None,
        })
    return baseline_items, observations


class _HtmlInspector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.ids: set[str] = set()
        self.hrefs: list[str] = []
        self.img_srcs: list[str] = []
        self.img_alts: list[str] = []
        self.tags: list[str] = []
        self.csp: str | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.tags.append(tag)
        attr_map = dict(attrs)
        if attr_map.get("id"):
            self.ids.add(attr_map["id"] or "")
        if tag == "a" and attr_map.get("href"):
            self.hrefs.append(attr_map["href"] or "")
        if tag == "img":
            self.img_srcs.append(attr_map.get("src") or "")
            self.img_alts.append(attr_map.get("alt") or "")
        if tag == "meta" and (attr_map.get("http-equiv") or "").lower() == "content-security-policy":
            self.csp = attr_map.get("content")


def _dump_db_state(db: sqlite3.Connection) -> dict[str, list[tuple]]:
    tables = ("inspections", "inspection_revisions", "inspection_observations", "media_objects", "media_links")
    return {
        table: sorted(db.execute(f"SELECT * FROM {table}").fetchall())
        for table in tables
    }


class ReportTests(unittest.TestCase):
    def test_organizer_sample_counts_photo_pairs_and_overrides(self) -> None:
        baseline, observations = _load_sample_workbook()
        by_base = {item["itemId"]: item for item in baseline}
        by_obs = {item["itemId"]: item for item in observations}

        pair_files = {
            "3": ("pair-01-smoke-alarm-2024-09-01.jpg", "pair-01-smoke-alarm-2026-12-15.jpg"),
            "2": ("pair-02-entrance-walls-2024-09-01.jpg", "pair-02-entrance-walls-2026-12-15.jpg"),
            "5": ("pair-03-living-walls-2024-09-01.jpg", "pair-03-living-walls-2026-12-15.jpg"),
        }
        assets: dict[str, bytes] = {}
        expected_digests: set[str] = set()
        for item_id, (before_name, after_name) in pair_files.items():
            before_bytes = (PHOTOS_DIR / before_name).read_bytes()
            after_bytes = (PHOTOS_DIR / after_name).read_bytes()
            before_mid = f"qa-before-{item_id}"
            after_mid = f"qa-after-{item_id}"
            by_base[item_id]["mediaIds"] = [before_mid]
            by_obs[item_id]["mediaIds"] = [after_mid]
            assets[before_mid] = before_bytes
            assets[after_mid] = after_bytes
            expected_digests.add(sha256(before_bytes).hexdigest())
            expected_digests.add(sha256(after_bytes).hexdigest())

        # Synthetic test-only suggestions exercising accepted, overridden, unreviewed, and abstained paths.
        suggestions = {
            "2": {"itemId": "2", "value": "normal_wear", "reason": "Light scuffs near coat hooks after move-in.", "evidenceIds": ["qa-after-2"], "revision": 4},
            "3": {"itemId": "3", "value": "damage", "reason": "Smoke alarm removed; mounting bracket remains.", "evidenceIds": ["qa-after-3"], "revision": 4},
            "5": {"itemId": "5", "value": "normal_wear", "reason": "Small nail holes can vary by local policy.", "evidenceIds": ["qa-after-5"], "revision": 4},
            "15": {"itemId": "15", "value": "maintenance", "reason": "Note cites leak from unit above.", "evidenceIds": [], "revision": 4},
            "19": {"itemId": "19", "value": None, "reason": "Insufficient context to decide without age policy review.", "evidenceIds": [], "revision": 4},
        }
        # Accepted on #2, manager override on #5 (normal_wear -> damage), left unreviewed on #3 and #15.
        by_obs["2"]["finalLabel"] = "normal_wear"
        by_obs["5"]["finalLabel"] = "damage"

        result = report.generate_report(
            baseline,
            observations,
            metadata={
                "reportId": "rpt-sample-check",
                "propertyName": "Maple Court",
                "unit": "210",
                "unitId": "maple-210",
                "tenancyId": "stay-sample",
                "inspectionId": "walk-sample",
                "baselineId": "arrival-sample",
                "kind": "move_out",
                "revision": 4,
                "moveInDate": "2024-09-01",
                "moveOutDate": "2026-12-15",
                "generatedAt": "2026-12-29T23:45:00Z",
            },
            suggestions=suggestions,
            selected_for_repair=["3", "25"],
            media_assets=assets,
        )

        summary = result["summary"]
        self.assertEqual(summary["totalItems"], 26)
        self.assertEqual(summary["roomCount"], 7)
        self.assertEqual(summary["counts"], {"worse": 18, "better": 1, "same": 5, "uncomparable": 2})
        self.assertEqual(summary["changedCount"], 19)
        self.assertEqual(summary["unsafeCount"], 2)
        self.assertEqual(summary["unsafeItemIds"], ["3", "25"])
        self.assertEqual(summary["pairedPhotoItemCount"], 3)
        self.assertEqual(summary["embeddedPhotoCount"], 6)
        self.assertEqual(summary["unavailablePhotoCount"], 0)
        self.assertEqual(summary["declinesReviewedCount"], 2)
        self.assertEqual(summary["readiness"], "draft")
        self.assertEqual(result["filename"], "inspection-report-maple-court-210-2026-12-15.html")

        html = result["html"]
        self.assertNotIn("<script", html.lower())
        self.assertNotIn("http://", html.lower())
        self.assertNotIn("https://", html.lower())
        self.assertNotIn("file://", html.lower())
        self.assertIn("does not assign fault, decide liability, or determine who pays", html.lower())

        # Manager override shown alongside original AI suggestion.
        self.assertIn("Manager override", html)
        self.assertIn("Confirmed suggestion", html)
        self.assertIn("Withheld / abstained", html)
        self.assertIn("Awaiting manager review", html)

        # Item #3 has an unapplied AI suggestion ("damage") — ensure its Final label pill says Awaiting manager review.
        item3_chunk = html.split('<span class="item-id-tag">#3</span>', 1)[1].split("</article>", 1)[0]
        self.assertIn("Awaiting manager review", item3_chunk)
        self.assertIn("Not applied", item3_chunk)
        self.assertNotIn('<span class="decision-label-key">Final label</span><span class="pill pill-worse">Damage</span>', item3_chunk)

        # Item #12 improved without a decline label; #16 retains its new-chip note; #22 and #26 stay uncomparable.
        item12_chunk = html.split('<span class="item-id-tag">#12</span>', 1)[1].split("</article>", 1)[0]
        self.assertIn("Improved", item12_chunk)
        self.assertNotIn("Final label", item12_chunk)
        item16_chunk = html.split('<span class="item-id-tag">#16</span>', 1)[1].split("</article>", 1)[0]
        self.assertIn("Unchanged", item16_chunk)
        self.assertIn("chip", item16_chunk.lower())
        item22_chunk = html.split('<span class="item-id-tag">#22</span>', 1)[1].split("</article>", 1)[0]
        self.assertIn("No move-in baseline rating was recorded", item22_chunk)
        item26_chunk = html.split('<span class="item-id-tag">#26</span>', 1)[1].split("</article>", 1)[0]
        self.assertIn("Not inspected at move-out", item26_chunk)
        self.assertIn("Covered in snow, not checked", item26_chunk)

        # Write to disk and verify offline structure + round-tripped embedded image digests.
        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = report.write_report(result, Path(tmpdir) / result["filename"])
            parsed = _HtmlInspector()
            parsed.feed(out_path.read_text(encoding="utf-8"))

        self.assertIsNotNone(parsed.csp)
        self.assertIn("default-src 'none'", parsed.csp or "")
        self.assertIn("img-src data:", parsed.csp or "")
        self.assertEqual(len(parsed.img_srcs), 6)
        self.assertTrue(all(alt.strip() for alt in parsed.img_alts))
        for href in parsed.hrefs:
            self.assertTrue(href.startswith("#"), f"Unexpected external link: {href}")
            self.assertIn(href[1:], parsed.ids)

        decoded_digests = set()
        for src in parsed.img_srcs:
            self.assertTrue(src.startswith("data:image/jpeg;base64,"))
            raw = base64.b64decode(src.split(",", 1)[1])
            decoded_digests.add(sha256(raw).hexdigest())
        self.assertEqual(decoded_digests, expected_digests)

    def test_dynamic_apartment_reordered_rows_and_new_items(self) -> None:
        baseline = [
            {"itemId": "f1", "room": "Foyer", "name": "Light fixture", "ageAtMoveIn": "4 years", "rating": 5, "note": ""},
            {"itemId": "l1", "room": "Loft", "name": "Skylight", "ageAtMoveIn": "6 years", "rating": 4, "note": "Clear"},
            {"itemId": "f2", "room": "Foyer", "name": "Tile floor", "ageAtMoveIn": "2 years", "rating": 3, "note": "Minor haze"},
        ]
        # Shuffled order plus a brand-new Sunroom item not present at move-in.
        observations = [
            {"itemId": "s1", "room": "Sunroom", "state": "rated", "rating": 4, "note": "Added shelf", "mediaIds": []},
            {"itemId": "f2", "room": "Foyer", "state": "rated", "rating": 4, "note": "Deep cleaned", "mediaIds": []},
            {"itemId": "l1", "room": "Loft", "state": "rated", "rating": 1, "note": "Cracked glass pane", "mediaIds": [], "finalLabel": "maintenance"},
            {"itemId": "f1", "room": "Foyer", "state": "rated", "rating": 5, "note": "", "mediaIds": []},
        ]

        result = report.generate_report(
            baseline,
            observations,
            metadata={
                "propertyName": "Pine Terrace",
                "unit": "404",
                "unitId": "b7-404",
                "moveInDate": "2025-01-15",
                "moveOutDate": "2026-12-20",
            },
        )
        html = result["html"]
        self.assertEqual(result["summary"]["totalItems"], 4)
        self.assertEqual(result["summary"]["roomCount"], 3)
        self.assertEqual(result["summary"]["newItemIds"], ["s1"])
        self.assertEqual(result["summary"]["counts"], {"worse": 1, "better": 1, "same": 1, "uncomparable": 1})
        self.assertEqual(result["summary"]["unsafeItemIds"], ["l1"])
        self.assertIn("Pine Terrace · Unit 404", html)
        self.assertIn("b7-404", html)
        self.assertNotIn("Maple Court", html)
        # Baseline room order (Foyer before Loft) and new room appended (Sunroom last).
        self.assertLess(html.index(">Foyer<"), html.index(">Loft<"))
        self.assertLess(html.index(">Loft<"), html.index(">Sunroom<"))
        # Within Foyer, f1 precedes f2 even though input observations were shuffled.
        self.assertLess(html.index(">#f1<"), html.index(">#f2<"))
        # Newly added item #s1 has no move-in baseline — must say "No baseline rating", not amber "Pending rating".
        s1_chunk = html.split('<span class="item-id-tag">#s1</span>', 1)[1].split("</article>", 1)[0]
        self.assertIn("No baseline rating", s1_chunk)
        self.assertNotIn("Pending rating", s1_chunk)

    def test_missing_unavailable_voice_heic_and_multi_photos(self) -> None:
        baseline = [
            {"itemId": "1", "room": "Room A", "name": "Wall", "ageAtMoveIn": "1 year", "rating": 5, "note": "", "mediaIds": []},
            {"itemId": "2", "room": "Room A", "name": "Door", "ageAtMoveIn": "2 years", "rating": 4, "note": "", "mediaIds": ["missing-in"]},
        ]
        observations = [
            {"itemId": "1", "room": "Room A", "state": "rated", "rating": 3, "note": "Two photos and voice", "mediaIds": ["p1", "p2", "v1"], "finalLabel": "normal_wear"},
            {"itemId": "2", "room": "Room A", "state": "rated", "rating": 4, "note": "HEIC only", "mediaIds": ["h1"]},
        ]
        assets = {
            "p1": TINY_PNG,
            "p2": {"bytes": (PHOTOS_DIR / "pair-02-entrance-walls-2026-12-15.jpg").read_bytes(), "contentType": "image/jpeg", "observationDate": "2026-12-18"},
            "v1": {"bytes": FAKE_WAV, "contentType": "audio/wav", "mediaKind": "voice"},
            "h1": {"bytes": FAKE_HEIC, "contentType": "image/heic"},
        }
        result = report.generate_report(
            baseline,
            observations,
            metadata={"propertyName": "Oak View", "unit": "12", "moveInDate": "2025-05-01", "moveOutDate": "2026-12-10"},
            media_assets=assets,
        )
        html = result["html"]
        self.assertEqual(result["summary"]["embeddedPhotoCount"], 2)
        self.assertEqual(result["summary"]["unavailablePhotoCount"], 1)
        self.assertEqual(result["summary"]["pairedPhotoItemCount"], 0)
        self.assertIn("No move-in photo", html)
        self.assertIn("Move-in photo unavailable (ID: missing-in)", html)
        self.assertIn("Voice note attached (ID: v1)", html)
        self.assertIn("image/heic attached (ID: h1", html)
        self.assertIn("photo-gallery multi", html)
        self.assertIn("data:image/png;base64,", html)
        self.assertIn("data:image/jpeg;base64,", html)
        self.assertIn("Dec 18, 2026", html)

    def test_xss_escaping_token_injection_and_media_validation(self) -> None:
        xss_text = '<script>alert(1)</script>"><img src=x onerror=alert(2)> __REPORT_ROOMS__ __REPORT_TITLE__ & \'quotes\''
        baseline = [
            {"itemId": "x1", "room": xss_text, "name": xss_text, "ageAtMoveIn": xss_text, "rating": 5, "note": xss_text},
        ]
        observations = [
            {"itemId": "x1", "room": xss_text, "state": "rated", "rating": 3, "note": xss_text, "mediaIds": []},
        ]
        suggestions = {
            "x1": {"itemId": "x1", "value": "damage", "reason": xss_text, "evidenceIds": [], "revision": 1},
        }
        result = report.generate_report(
            baseline,
            observations,
            metadata={
                "propertyName": "../../Evil <Property>",
                "unit": "101/A",
                "moveOutDate": "2026-12-15",
                "revision": 1,
            },
            suggestions=suggestions,
        )
        html = result["html"]
        self.assertNotIn("<script>alert(1)</script>", html)
        self.assertNotIn("<img src=x", html)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", html)
        self.assertIn("&lt;img src=x onerror=alert(2)&gt;", html)
        self.assertIn("__REPORT_ROOMS__", html)
        parsed_xss = _HtmlInspector()
        parsed_xss.feed(html)
        self.assertNotIn("script", parsed_xss.tags)
        self.assertEqual(parsed_xss.img_srcs, [])
        # Only one room section — token did not expand recursively.
        self.assertEqual(html.count('<section class="room-section"'), 1)
        self.assertEqual(result["filename"], "inspection-report-evil-property-101-a-2026-12-15.html")

        for bad_mid in ("../secret.jpg", "/etc/passwd", "file:///tmp/x.jpg", "https://example.com/a.jpg", "data:image/svg+xml,abc"):
            with self.assertRaises(report.ReportError) as ctx:
                report.generate_report(
                    [{"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4}],
                    [{"itemId": "1", "state": "rated", "rating": 3, "mediaIds": [bad_mid]}],
                )
            self.assertEqual(ctx.exception.status, 422)

        # SVG disguised as image/svg+xml is rejected.
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                [{"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4, "mediaIds": ["svg1"]}],
                [{"itemId": "1", "state": "rated", "rating": 4}],
                media_assets={"svg1": {"bytes": b"<svg onload=alert(1)></svg>", "contentType": "image/svg+xml"}},
            )
        self.assertEqual(ctx.exception.status, 422)

        # Content-type / magic-byte mismatch rejected.
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                [{"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4, "mediaIds": ["bad1"]}],
                [{"itemId": "1", "state": "rated", "rating": 4}],
                media_assets={"bad1": {"bytes": TINY_PNG, "contentType": "image/jpeg"}},
            )
        self.assertEqual(ctx.exception.status, 422)

        # Embedded size caps return HTTP 413.
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                [{"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4, "mediaIds": ["big1"]}],
                [{"itemId": "1", "state": "rated", "rating": 4}],
                media_assets={"big1": TINY_PNG},
                max_image_bytes=16,
            )
        self.assertEqual(ctx.exception.status, 413)

        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                [{"itemId": "1", "room": "Hall", "name": "Wall", "rating": 4, "mediaIds": ["m1", "m2"]}],
                [{"itemId": "1", "state": "rated", "rating": 4}],
                media_assets={"m1": TINY_PNG, "m2": TINY_PNG},
                max_image_bytes=len(TINY_PNG),
                max_total_media_bytes=len(TINY_PNG),
            )
        self.assertEqual(ctx.exception.status, 413)

    def test_stale_suggestions_and_review_gates(self) -> None:
        baseline = [
            {"itemId": "1", "room": "Hall", "name": "Walls", "rating": 5},
            {"itemId": "2", "room": "Hall", "name": "Trim", "rating": 4},
            {"itemId": "3", "room": "Balcony", "name": "Floor", "rating": 4},
        ]
        observations = [
            {"itemId": "1", "state": "rated", "rating": 3, "note": "Scuffed", "finalLabel": None},
            {"itemId": "2", "state": "rated", "rating": 4, "note": "Actually fine", "finalLabel": None},
            {"itemId": "3", "state": "not_inspected", "rating": None, "note": "Snow-covered", "observationDate": "2026-12-15"},
        ]
        suggestions = {
            "1": {"itemId": "1", "value": "damage", "reason": "Prior revision note", "evidenceIds": [], "revision": 1},
            "2": {"itemId": "2", "value": "normal_wear", "reason": "Was rated lower in rev 1", "evidenceIds": [], "revision": 1, "afterRating": 2},
        }
        # Default allows draft export with stale warnings clearly visible.
        draft_report = report.generate_report(
            baseline,
            observations,
            metadata={"propertyName": "Birch Mews", "unit": "2B", "revision": 2},
            suggestions=suggestions,
        )
        self.assertEqual(draft_report["summary"]["staleSuggestionItemIds"], ["1", "2"])
        self.assertEqual(draft_report["summary"]["readiness"], "draft")
        self.assertIn("Stale &mdash; not applied", draft_report["html"])
        self.assertIn("Created for an earlier draft revision", draft_report["html"])
        self.assertIn("Item is no longer a decline", draft_report["html"])

        # require_reviewed blocks unresolved decline #1.
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                baseline,
                observations,
                metadata={"revision": 2},
                suggestions=suggestions,
                require_reviewed=True,
            )
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(ctx.exception.unresolved_item_ids, ["1"])

        # Resolving #1 lets require_reviewed pass while keeping #3 uninspected (D2 respected).
        observations[0]["finalLabel"] = "normal_wear"
        reviewed = report.generate_report(
            baseline,
            observations,
            metadata={"propertyName": "Birch Mews", "unit": "2B", "revision": 2},
            suggestions=suggestions,
            require_reviewed=True,
        )
        self.assertEqual(reviewed["summary"]["readiness"], "reviewed_with_uninspected")
        self.assertIn("Manager decision (suggestion was stale)", reviewed["html"])
        self.assertIn("Snow-covered", reviewed["html"])

        # Strict require_all_rated still enforces D2 and blocks not_inspected #3.
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                baseline,
                observations,
                metadata={"revision": 2},
                require_all_rated=True,
            )
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(ctx.exception.unresolved_item_ids, ["3"])

    def test_generate_report_from_db_with_b1_b4_is_read_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "media"
            db_path = Path(tmpdir) / "test.db"
            db = sqlite3.connect(db_path)
            try:
                inspections.initialize(db)
                media.initialize(db)

                unit_id, tenancy_id = "unit-qa-9", "stay-qa-9"
                baseline_id, inspection_id = "arrival-qa-9", "walk-qa-9"
                other_inspection = "walk-other-unit"

                b_items = [
                    {"itemId": "3", "room": "Entrance", "name": "Smoke alarm", "ageAtMoveIn": "2 years", "rating": 5, "note": "Working", "mediaIds": ["m-in-3"]},
                    {"itemId": "2", "room": "Entrance", "name": "Walls", "ageAtMoveIn": "Fresh", "rating": 5, "note": "", "mediaIds": ["m-in-2"]},
                    {"itemId": "5", "room": "Living room", "name": "Walls", "ageAtMoveIn": "Fresh", "rating": 5, "note": "", "mediaIds": ["m-in-5"]},
                    {"itemId": "26", "room": "Balcony", "name": "Floor", "ageAtMoveIn": "9 years", "rating": 4, "note": "Small crack", "mediaIds": []},
                ]
                for item_id, fname in (
                    ("3", "pair-01-smoke-alarm-2024-09-01.jpg"),
                    ("2", "pair-02-entrance-walls-2024-09-01.jpg"),
                    ("5", "pair-03-living-walls-2024-09-01.jpg"),
                ):
                    raw = (PHOTOS_DIR / fname).read_bytes()
                    media.store_media(
                        db,
                        f"m-in-{item_id}",
                        raw,
                        content_type="image/jpeg",
                        owner={"unitId": unit_id, "tenancyId": tenancy_id, "inspectionId": baseline_id},
                        checksum=sha256(raw).hexdigest(),
                        observation_date="2024-09-01",
                        item_ids=[item_id],
                        storage_root=root,
                    )
                for item_id, fname in (
                    ("3", "pair-01-smoke-alarm-2026-12-15.jpg"),
                    ("2", "pair-02-entrance-walls-2026-12-15.jpg"),
                    ("5", "pair-03-living-walls-2026-12-15.jpg"),
                ):
                    raw = (PHOTOS_DIR / fname).read_bytes()
                    media.store_media(
                        db,
                        f"m-out-{item_id}",
                        raw,
                        content_type="image/jpeg",
                        owner={"unitId": unit_id, "tenancyId": tenancy_id, "inspectionId": inspection_id},
                        checksum=sha256(raw).hexdigest(),
                        observation_date="2026-12-15",
                        item_ids=[item_id],
                        storage_root=root,
                    )
                # Another inspection's media object for cross-inspection rejection test.
                media.store_media(
                    db,
                    "m-foreign",
                    TINY_PNG,
                    content_type="image/png",
                    owner={"unitId": "unit-other", "tenancyId": "stay-other", "inspectionId": other_inspection},
                    checksum=sha256(TINY_PNG).hexdigest(),
                    item_ids=["3"],
                    storage_root=root,
                )

                source = {"unitId": unit_id, "tenancyId": tenancy_id, "kind": "move_out", "baselineId": baseline_id, "items": b_items}
                # Rev 1: partial draft before rating item #5.
                inspections.save_draft(
                    db,
                    inspection_id,
                    {
                        "operationId": "op-r1-1",
                        "inspectionId": inspection_id,
                        "unitId": unit_id,
                        "tenancyId": tenancy_id,
                        "kind": "move_out",
                        "baselineId": baseline_id,
                        "revision": 0,
                        "step": "review",
                        "observations": [
                            {"itemId": "3", "state": "rated", "rating": 1, "note": "Missing alarm", "mediaIds": ["m-out-3"], "finalLabel": "damage", "observationDate": "2026-12-15"},
                            {"itemId": "2", "state": "rated", "rating": 4, "note": "Small scuffs", "mediaIds": ["m-out-2"], "finalLabel": "normal_wear"},
                            {"itemId": "26", "state": "not_inspected", "rating": None, "note": "Snow on floor", "mediaIds": [], "observationDate": "2026-12-15"},
                        ],
                    },
                    source=source,
                )
                # Rev 2: rate item #5 with manager override and attach move-out photo.
                inspections.save_draft(
                    db,
                    inspection_id,
                    {
                        "operationId": "op-r1-2",
                        "inspectionId": inspection_id,
                        "unitId": unit_id,
                        "tenancyId": tenancy_id,
                        "kind": "move_out",
                        "baselineId": baseline_id,
                        "revision": 1,
                        "step": "review",
                        "observations": [
                            {"itemId": "5", "state": "rated", "rating": 4, "note": "Six nail holes", "mediaIds": ["m-out-5"], "finalLabel": "damage", "observationDate": "2026-12-16"},
                        ],
                    },
                )

                before_state = _dump_db_state(db)
                exported = report.generate_report_from_db(
                    db,
                    inspection_id,
                    property_name="Willow Court",
                    unit="9",
                    move_in_date="2024-09-01",
                    move_out_date="2026-12-15",
                    suggestions={"5": {"itemId": "5", "value": "normal_wear", "reason": "Small pinholes", "evidenceIds": ["m-out-5"], "revision": 2}},
                    storage_root=root,
                )
                after_state = _dump_db_state(db)
                self.assertEqual(before_state, after_state)
                self.assertEqual(exported["summary"]["pairedPhotoItemCount"], 3)
                self.assertEqual(exported["summary"]["embeddedPhotoCount"], 6)
                self.assertEqual(exported["summary"]["unsafeItemIds"], ["3"])
                self.assertEqual(exported["summary"]["notInspectedItemIds"], ["26"])
                self.assertIn("Recorded Dec 16, 2026", exported["html"])
                self.assertNotIn(str(root), exported["html"])
                self.assertNotIn("objects/", exported["html"])

                # Historical revision=1 export does not include revision=2 rating for #5.
                rev1 = report.generate_report_from_db(
                    db,
                    inspection_id,
                    property_name="Willow Court",
                    unit="9",
                    move_in_date="2024-09-01",
                    move_out_date="2026-12-15",
                    revision=1,
                    storage_root=root,
                )
                self.assertEqual(rev1["metadata"]["revision"], 1)
                self.assertEqual(rev1["summary"]["pendingItemIds"], ["5"])
                self.assertEqual(rev1["summary"]["pairedPhotoItemCount"], 2)

                # Missing media ID: strict_media=True raises; strict_media=False renders unavailable state.
                inspections.save_draft(
                    db,
                    inspection_id,
                    {
                        "operationId": "op-r1-3",
                        "inspectionId": inspection_id,
                        "unitId": unit_id,
                        "tenancyId": tenancy_id,
                        "kind": "move_out",
                        "baselineId": baseline_id,
                        "revision": 2,
                        "step": "review",
                        "observations": [{"itemId": "26", "mediaIds": ["not-uploaded-yet"]}],
                    },
                )
                with self.assertRaises(report.ReportError) as ctx:
                    report.generate_report_from_db(db, inspection_id, storage_root=root, strict_media=True)
                self.assertEqual(ctx.exception.status, 422)
                lenient = report.generate_report_from_db(db, inspection_id, storage_root=root, strict_media=False)
                self.assertIn("Move-out photo unavailable (ID: not-uploaded-yet)", lenient["html"])

                # Cross-inspection media ID is ALWAYS blocked (even with strict_media=False).
                inspections.save_draft(
                    db,
                    inspection_id,
                    {
                        "operationId": "op-r1-4",
                        "inspectionId": inspection_id,
                        "unitId": unit_id,
                        "tenancyId": tenancy_id,
                        "kind": "move_out",
                        "baselineId": baseline_id,
                        "revision": 3,
                        "step": "review",
                        "observations": [{"itemId": "26", "mediaIds": ["m-foreign"]}],
                    },
                )
                with self.assertRaises(report.ReportError) as ctx:
                    report.generate_report_from_db(db, inspection_id, storage_root=root, strict_media=False)
                self.assertEqual(ctx.exception.status, 403)

                # Corrupting stored bytes on disk raises 500 even with strict_media=False.
                row = db.execute("SELECT object_key FROM media_objects WHERE media_id = 'm-out-3'").fetchone()
                (root / row[0]).write_bytes(b"corrupted-bytes")
                with self.assertRaises(report.ReportError) as ctx:
                    report.generate_report_from_db(db, inspection_id, revision=2, storage_root=root, strict_media=False)
                self.assertEqual(ctx.exception.status, 500)
            finally:
                db.close()

    def test_move_in_baseline_report_and_guards(self) -> None:
        baseline = [
            {"itemId": "1", "room": "Entry", "name": "Lock", "rating": 5, "note": "Fresh", "mediaIds": ["p1"]},
            {"itemId": "2", "room": "Entry", "name": "Alarm", "rating": 1, "note": "Needs replacement"},
            {"itemId": "3", "room": "Bedroom", "name": "Walls", "rating": None, "note": "Boxes in way"},
        ]
        res = report.generate_report(
            baseline,
            [],
            metadata={"propertyName": "Cedar Row", "unit": "302", "kind": "move_in", "moveInDate": "2026-09-01"},
            media_assets={"p1": TINY_PNG},
        )
        self.assertEqual(res["summary"]["readiness"], "baseline")
        self.assertEqual(res["summary"]["unsafeItemIds"], ["2"])
        self.assertEqual(res["summary"]["embeddedPhotoCount"], 1)
        self.assertIn("Move-in baseline report", res["html"])
        self.assertIn("single-col", res["html"])
        self.assertNotIn("Deteriorated", res["html"])

        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                baseline,
                [],
                metadata={"kind": "move_in"},
                suggestions={"1": {"itemId": "1", "value": "damage", "reason": "No", "evidenceIds": []}},
            )
        self.assertEqual(ctx.exception.status, 422)

        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(baseline, [], metadata={"kind": "move_in"}, selected_for_repair=["1"])
        self.assertEqual(ctx.exception.status, 422)

        # B2 move-in shape (empty baseline_items, items passed in observations) renders all ratings.
        obs_only = report.generate_report(
            [],
            [
                {"itemId": "1", "room": "Entry", "name": "Lock", "state": "rated", "rating": 5, "note": "Good", "observationDate": "2026-09-02"},
                {"itemId": "2", "room": "Entry", "name": "Wall", "state": "pending", "rating": None, "note": ""},
            ],
            metadata={"propertyName": "Cedar Row", "unit": "302", "kind": "move_in", "moveInDate": "2026-09-01"},
            current_revision=2,
        )
        self.assertEqual(obs_only["summary"]["totalItems"], 2)
        self.assertEqual(obs_only["metadata"]["revision"], 2)
        self.assertIn("5/5", obs_only["html"])
        self.assertIn("Pending rating", obs_only["html"])
        self.assertIn("Recorded Sep 2, 2026", obs_only["html"])

        # Passing both baseline_items and observations for move_in or conflicting revision raises 422.
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(baseline, [{"itemId": "1", "state": "rated", "rating": 5}], metadata={"kind": "move_in"})
        self.assertEqual(ctx.exception.status, 422)
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(baseline, [], metadata={"kind": "move_in", "revision": 1}, current_revision=2)
        self.assertEqual(ctx.exception.status, 422)

        # Move-in DB export preserves historical revision mediaIds and item observationDate.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "media"
            db = sqlite3.connect(Path(tmpdir) / "movein.db")
            try:
                inspections.initialize(db)
                media.initialize(db)
                owner = {"unitId": "u-mi", "tenancyId": "t-mi", "inspectionId": "arr-mi"}
                media.store_media(
                    db, "mi-p1", TINY_PNG, content_type="image/png", owner=owner,
                    checksum=sha256(TINY_PNG).hexdigest(), item_ids=["1"], storage_root=root,
                )
                src = {"unitId": "u-mi", "tenancyId": "t-mi", "kind": "move_in", "baselineId": None,
                       "items": [{"itemId": "1", "room": "Entry", "name": "Door"}]}
                inspections.save_draft(
                    db, "arr-mi",
                    {"operationId": "op-mi-1", "inspectionId": "arr-mi", "unitId": "u-mi", "tenancyId": "t-mi",
                     "kind": "move_in", "baselineId": None, "revision": 0, "step": "review",
                     "observations": [{"itemId": "1", "state": "rated", "rating": 5, "note": "Rev1", "mediaIds": [], "observationDate": "2026-09-02"}]},
                    source=src,
                )
                inspections.save_draft(
                    db, "arr-mi",
                    {"operationId": "op-mi-2", "inspectionId": "arr-mi", "unitId": "u-mi", "tenancyId": "t-mi",
                     "kind": "move_in", "baselineId": None, "revision": 1, "step": "review",
                     "observations": [{"itemId": "1", "mediaIds": ["mi-p1"]}]},
                )
                r1 = report.generate_report_from_db(db, "arr-mi", property_name="Cedar Row", unit="302", move_in_date="2026-09-01", revision=1, storage_root=root)
                r2 = report.generate_report_from_db(db, "arr-mi", property_name="Cedar Row", unit="302", move_in_date="2026-09-01", revision=2, storage_root=root)
                self.assertEqual(r1["summary"]["embeddedPhotoCount"], 0)
                self.assertIn("Recorded Sep 2, 2026", r1["html"])
                self.assertEqual(r2["summary"]["embeddedPhotoCount"], 1)
            finally:
                db.close()

    def test_baseline_only_unsafe_same_unsafe_and_empty_report(self) -> None:
        baseline = [
            {"itemId": "1", "room": "Hall", "name": "Railing", "rating": 1, "note": "Loose"},
            {"itemId": "2", "room": "Bath", "name": "GFCI", "rating": 1, "note": "Dead"},
        ]
        observations = [
            {"itemId": "1", "state": "rated", "rating": 4, "note": "Fixed by owner"},
            {"itemId": "2", "state": "rated", "rating": 1, "note": "Still dead"},
        ]
        res = report.generate_report(baseline, observations, metadata={"propertyName": "Elm", "unit": "1"})
        self.assertEqual(res["summary"]["unsafeItemIds"], ["2"])
        self.assertEqual(res["summary"]["baselineOnlyUnsafeItemIds"], ["1"])
        self.assertIn("Prior baseline 1/5 (no longer unsafe): 1", res["html"])

        empty = report.generate_report([], [], metadata={"propertyName": "Empty", "unit": "0"})
        self.assertEqual(empty["summary"]["totalItems"], 0)
        self.assertIn("No checklist items were recorded", empty["html"])

    def test_validation_errors_and_template_quality(self) -> None:
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                [{"itemId": "1", "room": "Hall", "name": "Door", "rating": 5}],
                [{"itemId": "1", "state": "rated", "rating": True}],
            )
        self.assertEqual(ctx.exception.status, 422)
        self.assertIn("error", ctx.exception.to_dict())

        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report([], [], metadata={"kind": "other"})
        self.assertEqual(ctx.exception.status, 422)

        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report([], [], metadata={"moveOutDate": "12/15/2026"})
        self.assertEqual(ctx.exception.status, 422)

        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report([], [], metadata={"generatedAt": "2026-12-29T12:00:00"})
        self.assertEqual(ctx.exception.status, 422)

        template = (ROOT / "server" / "report.html").read_text(encoding="utf-8")
        py_src = (ROOT / "server" / "report.py").read_text(encoding="utf-8")
        self.assertIn("@media print", template)
        self.assertIn("@media (max-width: 680px)", template)
        self.assertIn("print-color-adjust: exact", template)
        self.assertIn("break-inside: avoid", template)
        self.assertIn('<html lang="en">', template)
        for forbidden in ("Maple Court", "maple-210", "2024-09-01", "2026-12-15"):
            self.assertNotIn(forbidden, template)
            self.assertNotIn(forbidden, py_src)

    def test_b3_suggestion_shape_b2_row_evidence_and_opaque_ids(self) -> None:
        # Exact 11-field B3 suggest_labels() output shape (list input, D5 notes-only).
        composite_id = "move_out:unit-demo:2026-12-15:task-3"
        baseline = [
            {"itemId": "1", "room": "Hall", "name": "Wall", "rating": 5, "mediaIds": ["m-in-1"]},
            {"itemId": "2", "room": "Bath", "name": "Fan", "rating": 4, "mediaIds": ["m-in-2"]},
        ]
        observations = [
            {"itemId": "1", "state": "rated", "rating": 4, "note": "Small scuffs", "mediaIds": [], "finalLabel": "damage"},
            {"itemId": "2", "state": "rated", "rating": 2, "note": "Barely turns", "mediaIds": [], "finalLabel": None},
        ]
        b3_suggestions = [
            {
                "itemId": "1", "revision": 3, "purpose": "label", "value": "normal_wear",
                "reason": "Small scuffs are consistent with everyday use.",
                "source": "after.note", "observation": "Small scuffs",
                "model": "demo-model<x>", "evidenceIds": [],
                "beforeRating": 5, "afterRating": 4,
            },
            {
                "itemId": "2", "revision": 3, "purpose": "label", "value": "maintenance",
                "reason": "Weak fan warrants inspection of the motor.",
                "source": "after.note", "observation": "Barely turns",
                "model": "demo-model", "evidenceIds": ["removed-old-photo"],
                "beforeRating": 4, "afterRating": 3,  # rating drift triggers stale!
            },
        ]
        res = report.generate_report(
            baseline, observations,
            metadata={"propertyName": "Alder", "unit": "5", "inspectionId": composite_id, "revision": 3},
            suggestions=b3_suggestions,
        )
        html = res["html"]
        self.assertIn("source: after.note", html)
        self.assertIn("model: demo-model&lt;x&gt;", html)
        self.assertIn("Manager override", html)
        self.assertEqual(res["summary"]["staleSuggestionItemIds"], ["2"])
        self.assertIn("Ratings changed after suggestion", html)
        self.assertIn("removed-old-photo", html)

        # B2 e0a4c7f: non-stale suggestion cannot cite another item's mediaId.
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                baseline, observations,
                metadata={"revision": 3},
                suggestions=[{
                    "itemId": "1", "revision": 3, "value": "normal_wear",
                    "reason": "Wrong evidence link", "evidenceIds": ["m-in-2"],
                }],
            )
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(ctx.exception.item_id, "1")

        # B2 e0a4c7f: non-finite metadata rejected.
        with self.assertRaises(report.ReportError) as ctx:
            report.generate_report(
                baseline, observations,
                metadata={"revision": 3},
                suggestions=[{
                    "itemId": "1", "revision": 3, "value": "normal_wear",
                    "reason": "Bad score", "evidenceIds": [], "confidence": float("nan"),
                }],
            )
        self.assertEqual(ctx.exception.status, 422)

        # B1/B2/B4 aligned opaque-ID rejections (mailto:, tel:, Cf zero-width space).
        for bad_id in ("mailto:x@example.com", "tel:5550100", "item\u200b1", "a\x00b"):
            with self.assertRaises(report.ReportError) as ctx:
                report.generate_report(
                    [{"itemId": "1", "room": "Hall", "name": "Wall", "rating": 5}],
                    [{"itemId": "1", "state": "rated", "rating": 4, "mediaIds": [bad_id]}],
                )
            self.assertEqual(ctx.exception.status, 422)
            with self.assertRaises(report.ReportError) as ctx:
                report.generate_report([], [], metadata={"inspectionId": bad_id})
            self.assertEqual(ctx.exception.status, 422)


if __name__ == "__main__":
    unittest.main()
