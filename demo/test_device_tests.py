"""Automated verification checks for P9 (demo/device-tests.md) and fixture invariants.

Run from the repository root:
    python3 -m unittest demo.test_device_tests -v
"""

from __future__ import annotations

import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parent.parent
DEVICE_TESTS = ROOT / "demo" / "device-tests.md"
HANDOFF = ROOT / "handoffs" / "P9.md"
PORTFOLIO_JSON = ROOT / "shared" / "portfolio.json"
MOVE_IN_JSON = ROOT / "shared" / "move-in.json"

LINK_RE = re.compile(r"\[[^\]]+\]\(([^)]+)\)")
FORBIDDEN_PRIVACY_PATTERNS = (
    re.compile(r"/home/[A-Za-z0-9._-]+/"),
    re.compile(r"/Users/[A-Za-z0-9._-]+/"),
    re.compile(r"[A-Za-z]:\\Users\\"),
    re.compile(r"users\.noreply\.github\.com", re.IGNORECASE),
    re.compile(r"@(?:gmail|outlook|hotmail|yahoo|icloud)\.", re.IGNORECASE),
)


class P9ReportAndFixtureTests(unittest.TestCase):
    def test_device_tests_report_covers_all_walkthroughs_decisions_and_platforms(self):
        text = DEVICE_TESTS.read_text(encoding="utf-8")
        for decision in ("D1", "D2", "D3", "D4", "D5", "D6"):
            self.assertIn(f"**{decision}**", text, f"Missing approved decision {decision}")
        for idx in range(1, 9):
            self.assertIn(f"### Walkthrough {idx}", text, f"Missing Walkthrough {idx} section")
            self.assertIn(f"**W{idx}**", text, f"Missing physical device checklist row for W{idx}")
        self.assertIn("iOS", text)
        self.assertIn("Android", text)
        self.assertIn("PENDING PHYSICAL DEVICE", text)
        for defect_id in (f"DEF-{n:02d}" for n in range(1, 16)):
            self.assertIn(f"**{defect_id}**", text, f"Missing defect {defect_id}")

    def test_markdown_links_resolve_and_no_personal_data_leaks(self):
        for doc in (DEVICE_TESTS, HANDOFF):
            self.assertTrue(doc.is_file(), f"Missing {doc}")
            text = doc.read_text(encoding="utf-8")
            for pattern in FORBIDDEN_PRIVACY_PATTERNS:
                self.assertIsNone(
                    pattern.search(text),
                    f"Privacy violation matched {pattern.pattern!r} in {doc.relative_to(ROOT)}",
                )
            for raw_target in LINK_RE.findall(text):
                if raw_target.startswith(("http://", "https://", "mailto:", "#")):
                    continue
                target_path = raw_target.split("#", 1)[0]
                if not target_path:
                    continue
                resolved = (doc.parent / target_path).resolve()
                self.assertTrue(
                    resolved.exists(),
                    f"Broken link {raw_target!r} in {doc.relative_to(ROOT)}",
                )

    def test_walkthrough_fixture_invariants(self):
        portfolio = json.loads(PORTFOLIO_JSON.read_text(encoding="utf-8"))
        move_in = json.loads(MOVE_IN_JSON.read_text(encoding="utf-8"))

        units = portfolio["units"]
        buildings = {unit["building"] for unit in units}
        self.assertEqual(len(units), 241)
        self.assertEqual(len(buildings), 9)
        self.assertEqual(portfolio["asOf"], "2026-12-29")

        # Walkthrough 1: Maple Court 210 has 7 rooms, 26 items, missing baseline on #22,
        # and no prefilled move-out ratings.
        self.assertEqual(move_in["unitId"], "maple-210")
        self.assertEqual(len(move_in["items"]), 26)
        rooms = list(dict.fromkeys(item["room"] for item in move_in["items"]))
        self.assertEqual(
            rooms,
            ["Entrance", "Living room", "Kitchen", "Bathroom", "Bedroom", "Laundry closet", "Balcony"],
        )
        item_22 = next(item for item in move_in["items"] if item["itemId"] == "22")
        self.assertIsNone(item_22["rating"])
        self.assertTrue(all("moveOut" not in item for item in move_in["items"]))

        # Walkthrough 3: Duplicate display unit numbers exist across distinct buildings.
        unit_103s = [unit for unit in units if unit["unit"] == "103"]
        self.assertGreaterEqual(len(unit_103s), 2)
        self.assertEqual(len({u["building"] for u in unit_103s}), len(unit_103s))

        # Walkthrough 6 & 7 reference units exist with expected tasks.
        by_id = {unit["unitId"]: unit for unit in units}
        self.assertTrue(any(t["kind"] == "Move-in" and t["status"] == "Open" for t in by_id["b1-101"]["tasks"]))
        self.assertTrue(
            any(t["kind"] == "Repair" and t["priority"] == "Urgent" for t in by_id["b1-105"]["tasks"])
        )
        self.assertTrue(any(t.get("quote") is not None for t in by_id["b1-201"]["tasks"]))

    def test_integrated_work_api_route_parity(self):
        """Check the routes exercised by mobile/api.test.ts against the registered Flask app."""
        from server.api import create_app

        with TemporaryDirectory() as directory:
            app = create_app(Path(directory) / "p9.sqlite")
            routes = app.url_map.bind("localhost")
            thread = "/v1/replies/threads/thread:1"
            message = thread + "/messages/reply:2"
            for method, path in (
                ("GET", thread),
                ("POST", message + "/read"),
                ("POST", message + "/analyze"),
                ("POST", thread + "/estimates"),
            ):
                with self.subTest(method=method, path=path):
                    self.assertTrue(routes.test(path, method=method))
            client = app.test_client()
            for path, key in (
                ("/v1/replies/read-ids", "replyIds"),
                ("/v1/tasks/history?after=0&limit=100", "events"),
            ):
                response = client.get(path)
                self.assertEqual(response.status_code, 200)
                self.assertIsInstance(response.json[key], list)

        client_text = (ROOT / "mobile" / "api.ts").read_text(encoding="utf-8")
        self.assertIn("/replies/threads/", client_text, "DEF-01..04: workApi must use /replies/threads/ prefix")
        self.assertIn("/replies/read-ids", client_text, "DEF-05: workApi.readReplyIds must call /replies/read-ids")
        self.assertNotIn("'/replies/read'", client_text, "DEF-05: stale /replies/read path still present")
        self.assertNotIn("'/threads/'", client_text, "DEF-01..04: stale /threads/ prefix still present")
        self.assertIn(".events", client_text, "DEF-06: workApi.history must unwrap {events} envelope")
        self.assertIn(".replyIds", client_text, "DEF-05: workApi.readReplyIds must unwrap {replyIds} envelope")


if __name__ == "__main__":
    unittest.main()
