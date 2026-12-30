"""Check the actual D1-demo delivery offline. Never seed the app from these checks."""

import base64
from html.parser import HTMLParser
from pathlib import Path
import re
import unittest
import unicodedata
from xml.etree.ElementTree import TreeBuilder
from zipfile import ZipFile

from demo.check import WORKBOOK, read_sample, read_sheet


HERE = Path(__file__).resolve().parent


class ReportParser(HTMLParser):
    """Read the report's HTML, including character references and void elements."""

    def __init__(self):
        super().__init__()
        self.tree = TreeBuilder()

    def handle_starttag(self, tag, attrs):
        self.tree.start(tag, dict(attrs))
        if tag in {"img", "meta", "br", "link", "hr", "input"}:
            self.tree.end(tag)

    def handle_endtag(self, tag):
        self.tree.end(tag)

    def handle_data(self, data):
        self.tree.data(data)


def text(element):
    return "".join(element.itertext()).strip()


class SubmissionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        parser = ReportParser()
        parser.feed((HERE / "report.html").read_text(encoding="utf-8"))
        parser.close()
        cls.report = parser.tree.close()
        cls.baseline, cls.outcomes = read_sample()
        with ZipFile(WORKBOOK) as book:
            cls.current = read_sheet(book, 3)
        cls.cards = cls.report.findall(".//article")

    def test_checklist_and_summary(self):
        self.assertEqual(self.report.findtext(".//h1"), "Maple Court · Unit 210")
        values = self.report.findall(".//*[@class='kpi-value']")
        self.assertEqual([text(v) for v in values], ["26", "19", "18", "1", "5", "2", "2"])
        self.assertEqual(len(self.cards), len(self.baseline["items"]))
        rooms = {card: room.findtext("div/h2") for room in self.report.findall(".//section")
                 for card in room.iter("article")}
        for card, item in zip(self.cards, self.baseline["items"]):
            key = item["itemId"]
            with self.subTest(item=key):
                self.assertEqual(rooms[card], item["room"])
                self.assertEqual(card.findtext(".//h3"), item["name"])
                self.assertEqual(card.findtext(".//*[@class='item-id-tag']"), "#" + key)
                change = self.outcomes[key]
                self.assertIsNotNone(card.find(f".//*[@class='pill pill-{change}']"))
                before, after = card.findall(".//*[@class='obs-col']")
                current = self.current[key]
                for column, date, rating, note in (
                    (before, "Sep 1, 2024", item["rating"], item["note"]),
                    (after, "Dec 15, 2026", current.get("D"), current.get("E")),
                ):
                    self.assertEqual(column.findtext(".//*[@class='obs-date']"), date)
                    score = text(column.find(".//*[@class='rating-row']"))
                    if rating:
                        self.assertTrue(score.startswith(f"{rating}/5 "), score)
                    else:
                        self.assertEqual(score, "Not inspected — no rating")
                    self.assertEqual(column.findtext("p[@class='obs-note']") or "", note or "")

    def test_manager_decisions_are_separate_from_model_advice(self):
        corrections = []
        for card in self.cards:
            key = card.findtext(".//*[@class='item-id-tag']").removeprefix("#")
            with self.subTest(item=key):
                final = card.findtext(".//*[@class='decision-primary']/span[2]")
                advice = card.findtext(".//*[@class='suggestion-head']/span[2]")
                reason = card.findtext(".//*[@class='suggestion-reason']")
                if self.outcomes[key] != "worse":
                    self.assertEqual((final, advice, reason), (None, None, None))
                    continue
                for label in (final, advice):
                    self.assertIn(label, {"Normal wear", "Damage", "Maintenance"})
                self.assertTrue(reason and reason.strip())
                self.assertIn("gemini-3.1-flash-lite", card.findtext(".//*[@class='suggestion-meta']"))
                if final != advice:
                    corrections.append((key, advice, final))
        self.assertEqual(corrections, [("3", "Damage", "Maintenance")])

    def test_all_seven_pairs_match_their_item_and_date(self):
        # Q1 pair numbers are independent of workbook item IDs.
        pairs = {"3": "01", "2": "02", "5": "03", "15": "04", "19": "05", "16": "06", "25": "07"}
        self.assertEqual(len(self.report.findall(".//img")), 2 * len(pairs))
        for card in self.cards:
            key = card.findtext(".//*[@class='item-id-tag']").removeprefix("#")
            if key not in pairs:
                self.assertIsNone(card.find(".//img"))
                continue
            for side, date in zip(card.findall(".//*[@class='obs-col']"), ("2024-09-01", "2026-12-15")):
                with self.subTest(item=key, date=date):
                    image, = side.findall(".//img")
                    self.assertIn(date, image.get("alt"))
                    prefix, encoded = image.get("src").split(",", 1)
                    self.assertEqual(prefix, "data:image/jpeg;base64")
                    source, = (HERE / "photos").glob(f"pair-{pairs[key]}-*-{date}.jpg")
                    self.assertTrue(base64.b64decode(encoded, validate=True) == source.read_bytes(),
                                    f"Photo differs from {source.name}")

    def test_printed_copy_matches_the_review(self):
        try:
            from pypdf import PdfReader
        except ImportError:
            self.skipTest("Optional pypdf is needed to compare the printed report")

        def normalized(value):
            # Printing changes case, wraps lines and may introduce ligatures.
            return "".join(unicodedata.normalize("NFKC", value).casefold().split())

        pdf = PdfReader(HERE / "report.pdf")
        printed = normalized(" ".join(page.extract_text() for page in pdf.pages))
        self.assertEqual(sum(len(page.images) for page in pdf.pages), 14)
        for card in self.cards:
            item = card.findtext(".//*[@class='item-id-tag']")
            self.assertTrue(normalized(text(card)) in printed, f"PDF differs at {item}")

    def test_offline_files_and_links(self):
        ids = {node.get("id") for node in self.report.iter()}
        for node in self.report.iter():
            self.assertNotIn(node.tag, {"script", "iframe", "link", "object", "embed"})
            if "href" in node.attrib:
                link = node.get("href")
                self.assertTrue(link.startswith("#") and link[1:] in ids)
            if node.tag != "img":
                self.assertNotIn("src", node.attrib)
        self.assertNotRegex(self.report.findtext("head/style"), r"(?i)@import|url\(")
        note = (HERE / "note.md").read_text(encoding="utf-8")
        links = set(re.findall(r"\]\(([^)]+)\)", note))
        self.assertTrue({"report.html", "report.pdf", "cases.md"} <= links)
        for target in links:
            if target.startswith(("http://", "https://")):
                continue
            self.assertTrue((HERE / target).is_file(), target)
        pdf = (HERE / "report.pdf").read_bytes()
        self.assertTrue(pdf.startswith(b"%PDF-") and pdf.rstrip().endswith(b"%%EOF"))


if __name__ == "__main__":
    unittest.main()
