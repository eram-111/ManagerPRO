"""Verify the supplied fictional workbook and the shared move-in fixture.

This is a test helper for the organizer's exact workbook layout (inline strings).
Do not use it as an upload handler or import its move-out values into the app.
"""

import argparse
from collections import Counter
import json
from pathlib import Path
from xml.etree import ElementTree as XML
from zipfile import ZipFile


HERE = Path(__file__).resolve().parent
WORKBOOK = HERE / "sample.xlsx"
BASELINE = HERE.parent / "shared" / "move-in.json"
EXPECTED = {"worse": 18, "better": 1, "same": 5, "uncomparable": 2}


def read_sheet(book, number):
    root = XML.fromstring(book.read(f"xl/worksheets/sheet{number}.xml"))
    rows = {}
    for row in root.findall(".//{*}row")[1:]:
        cells = {c.get("r")[0]: "".join(c.itertext()).strip() for c in row.findall("{*}c")}
        key = cells["A"]
        if not key.isdecimal() or key in rows:
            raise ValueError(f"Invalid or duplicate item {key!r} on sheet {number}")
        rows[key] = cells
    return rows


def rating(value):
    if not value:
        return None
    if value not in ("1", "2", "3", "4", "5"):
        raise ValueError(f"Invalid rating {value!r}")
    return int(value)


def compare(before, after):
    if before is None or after is None:
        return "uncomparable"
    if after == before:
        return "same"
    return "worse" if after < before else "better"


def read_sample():
    with ZipFile(WORKBOOK) as book:
        sheets = XML.fromstring(book.read("xl/workbook.xml")).findall(".//{*}sheet")
        if [s.get("name") for s in sheets] != ["Read first", "Move-in", "Move-out"]:
            raise ValueError("Expected the original workbook with three sheets in order")
        before, after = read_sheet(book, 2), read_sheet(book, 3)

    if before.keys() != after.keys():
        raise ValueError("Move-in and move-out item IDs differ")
    # Property and dates are stated in 'Read first', A2.
    baseline = {
        "version": 1, "unitId": "maple-210", "building": "Maple Court",
        "unit": "210", "moveInDate": "2024-09-01", "moveOutDate": "2026-12-15",
        "items": [],
    }
    outcomes = {}
    for key, source in before.items():
        target = after[key]
        if (source["B"], source["C"]) != (target["B"], target["C"]):
            raise ValueError(f"Room or description mismatch for item {key}")
        start = rating(source.get("E"))
        baseline["items"].append({
            "itemId": key, "room": source["B"], "name": source["C"],
            "ageAtMoveIn": source["D"], "rating": start, "note": source.get("F", ""),
        })
        outcomes[key] = compare(start, rating(target.get("D")))
    return baseline, outcomes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write-baseline", action="store_true",
                        help="Regenerate shared/move-in.json from the organizer's sample")
    args = parser.parse_args()
    baseline, outcomes = read_sample()
    rooms = {item["room"] for item in baseline["items"]}
    counts = Counter(outcomes.values())
    if len(rooms) != 7 or counts != EXPECTED:
        raise SystemExit(f"Unexpected sample totals: {len(rooms)} rooms, {counts}")
    for key, expected in {"12": "better", "16": "same", "22": "uncomparable",
                          "26": "uncomparable"}.items():
        if outcomes.get(key) != expected:
            raise SystemExit(f"Item {key} should be {expected}")
    if args.write_baseline:
        BASELINE.write_text(json.dumps(baseline, indent=2) + "\n", encoding="utf-8")
    if not BASELINE.exists() or json.loads(BASELINE.read_text(encoding="utf-8")) != baseline:
        raise SystemExit("Baseline drift. Check the workbook before using --write-baseline.")
    print(f"Verified move-in fixture, {len(rooms)} rooms, {len(outcomes)} items")
    for outcome in EXPECTED:
        ids = [key for key, result in outcomes.items() if result == outcome]
        print(f"{outcome:14} {len(ids):2}  items {', '.join(ids)}")


if __name__ == "__main__":
    main()
