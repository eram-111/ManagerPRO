"""Contract and fixture checks. Run with python -m unittest server.test_starter."""

from datetime import date
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile

from demo.check import EXPECTED, read_sample
from demo.excel import rows
from server.api import create_app
from server.seed import ROOT, SNAPSHOT, seed, summary


class StarterTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        database = Path(folder.name) / "test.sqlite"
        cls.data = seed(database)
        cls.api = create_app(database).test_client()
        cls.units = {u["unitId"]: u for u in cls.data["units"]}

    def test_sample_is_move_in_only(self):
        baseline, outcomes = read_sample()
        sample = self.api.get("/v1/units/maple-210").get_json()
        self.assertEqual(sample["items"], baseline["items"])
        self.assertEqual(baseline, json.loads((ROOT / "shared/move-in.json").read_text()))
        self.assertEqual({k: list(outcomes.values()).count(k) for k in EXPECTED}, EXPECTED)
        self.assertIsNone(sample["items"][21]["rating"])
        self.assertFalse(any("moveOut" in item for item in sample["items"]))

    def test_offline_index_matches_api(self):
        portfolio = self.api.get("/v1/portfolio").get_json()
        self.assertEqual(portfolio, json.loads(SNAPSHOT.read_text()))
        self.assertEqual(portfolio, summary(self.data))
        self.assertEqual(len(portfolio["units"]), 241)
        self.assertEqual(len(self.units), 241)
        self.assertEqual(len([u for u in self.units.values() if u["unit"] == "101"]), 8)
        self.assertEqual(self.api.get("/v1/health").get_json()["ok"], True)
        self.assertEqual(self.api.get("/v1/units/unknown").status_code, 404)
        self.assertEqual(self.api.get("/v1/units/portfolio").status_code, 404)

    def test_generated_sheets(self):
        for name, counts in [("portfolio", [240, 4992, 2496]), ("operations", [200, 24, 24])]:
            with ZipFile(ROOT / f"demo/{name}.xlsx") as book:
                self.assertIsNone(book.testzip())
                for sheet, count in enumerate(counts, 1):
                    table = list(rows(book, sheet))
                    self.assertEqual(len(table), count + 1)
                    self.assertTrue(all(len(row) == len(table[0]) for row in table))

    def test_history_consistency(self):
        for unit in self.units.values():
            start, end = unit["moveInDate"], unit["moveOutDate"]
            if end:
                self.assertLess(date.fromisoformat(start), date.fromisoformat(end))
            items = unit["items"]
            self.assertEqual(len(items), 0 if unit["stage"] == "Move-in due" else 26)
            self.assertEqual(len({item["itemId"] for item in items}), len(items))
            for item in items:
                self.assertEqual("moveOut" in item, unit["stage"] == "Moved out")
                for observation in [item, *([item["moveOut"]] if "moveOut" in item else [])]:
                    self.assertIn(observation["rating"], (None, 1, 2, 3, 4, 5))
                    if observation["rating"] is None:
                        self.assertTrue(observation["note"])

    def test_work_and_quotes(self):
        contacts = {c["contractorId"] for c in self.data["contractors"]}
        self.assertEqual(len(contacts), 24)
        seen = set()
        estimates = 0
        for unit in self.units.values():
            items = {i["itemId"]: i for i in unit["items"]}
            for task in unit["tasks"]:
                self.assertNotIn(task["taskId"], seen)
                seen.add(task["taskId"])
                date.fromisoformat(task["due"])
                if task["kind"] == "Repair":
                    item = items[task["itemId"]]
                    self.assertLess(item["moveOut"]["rating"], item["rating"])
                    self.assertEqual(item["moveOut"]["note"], task["description"])
                if "quote" in task:
                    estimates += 1
                    quote = task["quote"]
                    self.assertIn(quote["contractorId"], contacts)
                    self.assertEqual(quote["itemId"], task["itemId"])
                    self.assertGreater(quote["cents"], 0)
        self.assertEqual(len(seen), 201)
        self.assertEqual(estimates, 24)


if __name__ == "__main__":
    unittest.main()
