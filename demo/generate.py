"""Regenerate the fictional portfolio from a fixed seed. Run from any directory."""

from datetime import date, timedelta
import json
from pathlib import Path
from random import Random

from excel import write_workbook

HERE = Path(__file__).resolve().parent
TODAY = date(2026, 12, 29)
BUILDINGS = ["Alder Place", "Marigold Lofts", "Cedar & Finch", "Orchard Walk",
             "Juniper House", "Harbour Mews", "Linden Park", "Willow Terrace"]
TRADES = ["Plumbing", "Flooring", "Appliances", "Carpentry", "Painting", "Electrical"]
# Condition descriptions correspond to the 26 checklist IDs in the sample.
ISSUES = [
    "Key sticks when turning", "Small scuffs beside the hooks", "Alarm missing from bracket",
    "Long scrape near the sofa", "Two holes by the shelf", "Slats bent at the bottom",
    "Heater cuts out early", "Chip beside sink", "Lower hinge detached",
    "Oven heats unevenly", "Drip from the spout", "Water remains after drain cycle",
    "Vinyl lifts at seam", "Darkened grout", "Paint blistering near vent",
    "Hairline crack in basin", "Bracket wobbles", "Fan rattles when running",
    "Carpet thinning at doorway", "Latch sticks", "Sliding door off the track",
    "Paint rubbed behind bed", "Condensation between panes", "Dryer takes two cycles",
    "Railing moves under light pressure", "Small crack at threshold",
]


def generate():
    rng = Random(210)
    checklist = json.loads((HERE.parent / "shared/move-in.json").read_text())["items"]
    units = [["Unit ID", "Building", "Unit", "Move-in", "Move-out", "Stage"]]
    before = [["Unit ID", "Item", "Room", "What to check", "Age at move-in", "Rating (1 to 5)", "Note"]]
    after = [["Unit ID", "Item", "Room", "What to check", "Rating (1 to 5)", "Note"]]
    tasks = [["Task ID", "Unit ID", "Kind", "Due date", "Priority", "Description", "Item", "Status"]]
    contacts = [["Contractor ID", "Company", "Trade", "Phone", "Email"]]
    quotes = [["Task ID", "Contractor ID", "Item", "Amount (CAD cents)", "Reply"]]
    for i in range(24):
        trade = TRADES[i % len(TRADES)]
        name = ["North", "Green", "Blue", "West"][i // len(TRADES)]
        contacts.append([f"C{i+1:02}", f"{name} {trade}", trade,
                         f"+1 416 555 01{i:02}", f"trade{i+1}@example.invalid"])

    for b, building in enumerate(BUILDINGS, 1):
        for n in range(30):
            number = str((n // 6 + 1) * 100 + n % 6 + 1)
            uid = f"b{b}-{number}"
            mode = (b * 30 + n) % 10
            start = TODAY - timedelta(days=rng.randint(600, 1800))
            end = None
            stage = "Occupied"
            if mode < 2:
                start = TODAY + timedelta(days=rng.randint(0, 24))
                stage = "Move-in due"
            elif mode < 4:
                end = TODAY + timedelta(days=rng.randint(-9, 25))
                stage = "Move-out due"
            elif mode < 8:
                end = TODAY - timedelta(days=rng.randint(1, 40))
                stage = "Moved out"
            units.append([uid, building, number, start.isoformat(), end.isoformat() if end else None, stage])

            def add_task(kind, due, description, item=None, priority="Normal", status="Open"):
                task_id = f"T{len(tasks):04}"
                tasks.append([task_id, uid, kind, due.isoformat(), priority, description, item, status])
                return task_id

            if mode < 4:
                add_task("Move-in" if mode < 2 else "Move-out", end or start, "Complete the " + ("move-in" if mode < 2 else "move-out") + " inspection")
            if mode == 8 or n == 0:
                add_task("To-do", TODAY + timedelta(days=n % 9), "Check spare keys and entry fobs")
            if mode < 2:
                continue  # Future move-ins have no recorded observations yet.

            repair = rng.choice([4, 9, 11, 12, 18, 20]) if mode in (4, 5, 6) else None
            if mode == 4:
                repair = 3 if n % 3 else 25
            for item in checklist:
                key = int(item["itemId"])
                ref = [uid, key, item["room"], item["name"]]
                score = rng.choice([3, 4, 4, 5, 5])
                if key != repair and rng.randrange(65) == 0:
                    score = None
                age = rng.randint(1, 14)
                before.append(ref + [f"{age} year" + ("s" if age > 1 else ""), score,
                                     "Access blocked by boxes" if score is None else
                                     {3: "Signs of previous use", 4: "Good condition", 5: "Excellent condition"}[score]])
                if stage != "Moved out":
                    continue
                change = rng.random()
                if key == repair:
                    result, note = (1 if mode == 4 else 2), ISSUES[key-1]
                elif change < 0.025:
                    result, note = None, "Not inspected, access blocked"
                elif change < 0.13 and key not in (3, 25):
                    result, note = 2, ISSUES[key-1]
                elif change < 0.28:
                    result, note = 5, "Recently renewed"
                else:
                    result, note = score or 4, "Checked during walkthrough"
                after.append(ref + [result, note])
            if repair:
                status = "Estimate received" if mode == 6 else "Pending contractor contact"
                task_id = add_task("Repair", TODAY + timedelta(days=rng.randint(-4, 8)),
                                   ISSUES[repair-1], repair, "Urgent" if mode == 4 else "Normal", status)
                if mode == 6:
                    trade = {4: 1, 9: 3, 11: 0, 12: 2, 18: 5, 20: 3}[repair]
                    contact = contacts[1 + trade + 6 * rng.randrange(4)][0]
                    cost = 100 * rng.randint(95, 950)
                    quotes.append([task_id, contact, repair, cost, f"Estimated CAD ${cost // 100} for item {repair}."])

    for name, sheets in [
        ("portfolio", {"Units": units, "Move-in": before, "Move-out": after}),
        ("operations", {"Tasks": tasks, "Contractors": contacts, "Quotes": quotes}),
    ]:
        write_workbook(HERE / f"{name}.xlsx", sheets)
        print(name, {key: len(table)-1 for key, table in sheets.items()})


if __name__ == "__main__":
    generate()
