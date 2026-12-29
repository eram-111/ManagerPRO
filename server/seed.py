"""Import trusted demo workbooks into a rebuildable SQLite read model."""

import json
from pathlib import Path
import sqlite3
from zipfile import ZipFile

from demo.excel import rows, SAMPLE

ROOT = Path(__file__).resolve().parents[1]
DATABASE = ROOT / "server/runtime/demo.sqlite"
SNAPSHOT = ROOT / "shared/portfolio.json"


def records(book, sheet):
    table = rows(book, sheet)
    next(table)
    return table


def load():
    """Read the organizer's baseline only. No sample move-out values enter the app."""
    units = {}
    contacts = []
    with ZipFile(SAMPLE) as book:
        sample = {
            "unitId": "maple-210", "unit": "210", "building": "Maple Court",
            "moveInDate": "2024-09-01", "moveOutDate": "2026-12-15", "stage": "Move-out due",
            "tasks": [{"taskId": "sample-out", "kind": "Move-out", "due": "2026-12-15",
                       "priority": "Normal", "description": "Move-out inspection", "status": "Open",
                       "itemId": None}],
            "items": [],
        }
        for key, room, name, age, score, note in records(book, 2):
            sample["items"].append({"itemId": str(key), "room": room, "name": name,
                                    "ageAtMoveIn": age, "rating": score, "note": note or ""})
        units[sample["unitId"]] = sample

    index = {}
    with ZipFile(ROOT / "demo/portfolio.xlsx") as book:
        for uid, building, number, start, end, stage in records(book, 1):
            units[uid] = {"unitId": uid, "building": building, "unit": number, "moveInDate": start,
                          "moveOutDate": end, "stage": stage, "tasks": [], "items": []}
        for uid, key, room, name, age, score, note in records(book, 2):
            item = {"itemId": str(key), "room": room, "name": name, "ageAtMoveIn": age,
                    "rating": score, "note": note or ""}
            index[uid, key] = item
            units[uid]["items"].append(item)
        for uid, key, room, name, score, note in records(book, 3):
            index[uid, key]["moveOut"] = {"rating": score, "note": note or ""}

    tasks = {}
    with ZipFile(ROOT / "demo/operations.xlsx") as book:
        for tid, uid, kind, due, priority, description, key, status in records(book, 1):
            task = {"taskId": tid, "kind": kind, "due": due, "priority": priority,
                    "description": description, "status": status, "itemId": str(key) if key else None}
            tasks[tid] = task
            units[uid]["tasks"].append(task)
        for cid, name, trade, phone, email in records(book, 2):
            contacts.append({"contractorId": cid, "name": name, "trade": trade, "phone": phone, "email": email})
        for tid, cid, key, cents, reply in records(book, 3):
            tasks[tid]["quote"] = {"contractorId": cid, "itemId": str(key), "cents": cents, "reply": reply}
    return {"version": 1, "asOf": "2026-12-29", "units": list(units.values()), "contractors": contacts}


def summary(data):
    return {**data, "units": [{k: v for k, v in unit.items() if k != "items"} for unit in data["units"]]}


def seed(path=DATABASE):
    data = load()
    path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE IF NOT EXISTS demo (key TEXT PRIMARY KEY, body TEXT NOT NULL)")
        db.execute("DELETE FROM demo")
        db.execute("INSERT INTO demo VALUES ('portfolio', ?)", (json.dumps(summary(data)),))
        db.executemany("INSERT INTO demo VALUES (?, ?)",
                       [(unit["unitId"], json.dumps(unit)) for unit in data["units"]])
    db.close()
    return data


if __name__ == "__main__":
    portfolio = seed()
    SNAPSHOT.write_text(json.dumps(summary(portfolio), indent=2) + "\n", encoding="utf-8")
    print(f"Imported {len(portfolio['units'])} apartments and {len(portfolio['contractors'])} contractors")
