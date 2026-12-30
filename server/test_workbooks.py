"""Tests for general XLSX import preview/validation, deduplication, and D6 builders."""

from contextlib import closing
from datetime import datetime
import io
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from openpyxl import Workbook, load_workbook

from server import workbooks
from server.workbooks import WorkbookError

ROOT = Path(__file__).resolve().parents[1]
SAMPLE_XLSX = ROOT / "demo/sample.xlsx"
PORTFOLIO_XLSX = ROOT / "demo/portfolio.xlsx"


def _xlsx_bytes(sheets: dict[str, list[list[object]]]) -> bytes:
    wb = Workbook()
    first = True
    for name, rows in sheets.items():
        ws = wb.active if first else wb.create_sheet()
        first = False
        ws.title = name
        for row in rows:
            ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _sample_snapshot(
    *,
    inspection_id: str = "move_out:u-1:2026-12-20",
    event_id: str = "evt-1",
    unit_id: str = "u-1",
    tenancy_id: str = "stay:u-1:2024-09-01",
    completion_date: str = "2026-12-20",
    kind: str = "move_out",
    work_order_id: str | None = "wo-1",
    items: list[dict[str, object]] | None = None,
) -> dict[str, object]:
    if items is None:
        items = [
            {
                "itemId": "1",
                "room": "Entrance",
                "name": "Door and lock",
                "ageAtMoveIn": "2 years",
                "beforeRating": 5,
                "beforeNote": "Fresh",
                "afterRating": 5,
                "afterNote": "Same condition",
                "finalLabel": None,
                "observationDate": completion_date,
                "mediaCount": 1,
                "selectedForRepair": False,
            },
            {
                "itemId": "2",
                "room": "Entrance",
                "name": "Walls",
                "ageAtMoveIn": "1 year",
                "beforeRating": 5,
                "beforeNote": "New paint",
                "afterRating": 3,
                "afterNote": "=SUM(1,2) scuff",
                "finalLabel": "normal_wear",
                "observationDate": completion_date,
                "mediaCount": 2,
                "selectedForRepair": True,
                "lineId": "line-1",
                "repairAction": "repair",
                "repairSource": "manual",
                "estimateCents": 0,
            },
            {
                "itemId": "3",
                "room": "Balcony",
                "name": "Railing",
                "ageAtMoveIn": "5 years",
                "beforeRating": 4,
                "beforeNote": "Firm",
                "afterRating": 1,
                "afterNote": "+cmd|' /C calc'!A0 loose",
                "finalLabel": "maintenance",
                "observationDate": completion_date,
                "mediaCount": 1,
                "selectedForRepair": True,
                "lineId": "line-2",
                "repairAction": "replace",
                "repairSource": "suggestion",
                "estimateCents": None,
            },
            {
                "itemId": "4",
                "room": "Bedroom",
                "name": "Floor",
                "ageAtMoveIn": "10 years",
                "beforeRating": None,
                "beforeNote": "Blocked by boxes",
                "afterRating": 4,
                "afterNote": "Good now",
                "finalLabel": None,
                "observationDate": completion_date,
                "mediaCount": 0,
                "selectedForRepair": False,
            },
            {
                "itemId": "5",
                "room": "Kitchen",
                "name": "Dishwasher",
                "ageAtMoveIn": "4 years",
                "beforeRating": 2,
                "beforeNote": "Old",
                "afterRating": 5,
                "afterNote": "Replaced",
                "finalLabel": None,
                "observationDate": completion_date,
                "mediaCount": 0,
                "selectedForRepair": False,
            },
        ]
    return {
        "completionEventId": event_id,
        "inspectionId": inspection_id,
        "unitId": unit_id,
        "building": "Maple Court",
        "unit": "210",
        "tenancyId": tenancy_id,
        "kind": kind,
        "baselineId": None if kind == "move_in" else "move_in:u-1:2024-09-01",
        "confirmedRevision": 2,
        "completionDate": completion_date,
        "reportingMonth": completion_date[:7],
        "completedAt": f"{completion_date}T15:30:00Z",
        "workOrderId": work_order_id,
        "workOrderStatus": "Pending contractor contact" if work_order_id else None,
        "items": items,
    }


def _sheet_values(xlsx_bytes: bytes, sheet_name: str) -> list[tuple[object, ...]]:
    wb = load_workbook(io.BytesIO(xlsx_bytes), read_only=True, data_only=False)
    try:
        return list(wb[sheet_name].iter_rows(values_only=True))
    finally:
        wb.close()


class WorkbookTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        workbooks.initialize(self.db)

    def tearDown(self):
        self.db.close()

    def test_preview_and_commit_sample_ignores_move_out(self):
        raw = SAMPLE_XLSX.read_bytes()
        preview = workbooks.preview_import(
            raw,
            db=self.db,
            filename="/Users/secret/path/sample.xlsx",
            unit_id="maple-210",
            tenancy_id="stay:maple-210:2024-09-01",
        )
        self.assertTrue(preview["valid"])
        self.assertEqual(preview["status"], "ready")
        self.assertEqual(preview["workbookFormat"], "move_in_baseline")
        self.assertEqual(preview["filename"], "sample.xlsx")
        self.assertEqual(preview["summary"]["moveInRowCount"], 26)
        self.assertEqual(preview["summary"]["moveOutRowCount"], 0)
        self.assertIn("Move-out", preview["summary"]["ignoredSheets"])
        self.assertEqual(preview["summary"]["blankRatingCount"], 1)
        self.assertIsNone(preview["previewRows"][21]["rating"])
        self.assertTrue(preview["previewRows"][21]["note"])

        committed = workbooks.commit_import(
            self.db,
            raw,
            filename="sample.xlsx",
            unit_id="maple-210",
            tenancy_id="stay:maple-210:2024-09-01",
        )
        self.assertEqual(committed["status"], "imported")
        self.assertEqual(committed["createdCount"], 1)
        self.assertEqual(committed["duplicateCount"], 0)
        import_id = committed["imports"][0]["importId"]
        stored = workbooks.get_import(self.db, import_id)
        self.assertEqual(stored["rowCount"], 26)
        self.assertFalse(any("moveOut" in item for item in stored["items"]))
        self.assertIsNone(stored["items"][21]["rating"])
        self.assertEqual(stored["items"][0]["note"], "")

    def test_duplicate_import_by_source_and_content_and_conflict_on_change(self):
        headers = list(workbooks.BASELINE_COLUMNS)
        rows_v1 = [
            headers,
            [1, "Entrance", "Door", "2 years", 5, "Good"],
            [2, "Bedroom", "Walls", "3 years", None, "Blocked by boxes"],
        ]
        wb_v1 = _xlsx_bytes({"Move-in": rows_v1})
        first = workbooks.commit_import(
            self.db, wb_v1, filename="v1.xlsx", unit_id="u-1", tenancy_id="t-1"
        )
        self.assertFalse(first["duplicate"])
        imp_id = first["imports"][0]["importId"]

        # Exact same bytes retry.
        dup_preview = workbooks.preview_import(
            wb_v1, db=self.db, unit_id="u-1", tenancy_id="t-1"
        )
        self.assertTrue(dup_preview["valid"])
        self.assertEqual(dup_preview["status"], "duplicate")
        dup_commit = workbooks.commit_import(
            self.db, wb_v1, filename="v1-copy.xlsx", unit_id="u-1", tenancy_id="t-1"
        )
        self.assertTrue(dup_commit["duplicate"])
        self.assertEqual(dup_commit["createdCount"], 0)
        self.assertEqual(dup_commit["duplicateCount"], 1)
        self.assertEqual(dup_commit["imports"][0]["importId"], imp_id)

        # Re-saved workbook with different zip metadata (different sourceSha256, same contentSha256).
        wb = load_workbook(io.BytesIO(wb_v1))
        wb.properties.title = "Resaved copy"
        buf = io.BytesIO()
        wb.save(buf)
        wb_resaved = buf.getvalue()
        self.assertNotEqual(wb_v1, wb_resaved)
        resaved_commit = workbooks.commit_import(
            self.db, wb_resaved, filename="v1-resaved.xlsx", unit_id="u-1", tenancy_id="t-1"
        )
        self.assertTrue(resaved_commit["duplicate"])
        self.assertEqual(resaved_commit["imports"][0]["importId"], imp_id)

        # Different content for same tenancy conflicts (409) and preserves original baseline.
        rows_v2 = [
            headers,
            [1, "Entrance", "Door", "2 years", 2, "Changed rating"],
            [2, "Bedroom", "Walls", "3 years", None, "Blocked by boxes"],
        ]
        wb_v2 = _xlsx_bytes({"Move-in": rows_v2})
        conflict_preview = workbooks.preview_import(
            wb_v2, db=self.db, unit_id="u-1", tenancy_id="t-1"
        )
        self.assertFalse(conflict_preview["valid"])
        self.assertEqual(conflict_preview["status"], "conflict")
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.commit_import(self.db, wb_v2, unit_id="u-1", tenancy_id="t-1")
        self.assertEqual(ctx.exception.status, 409)
        preserved = workbooks.get_import(self.db, imp_id)
        self.assertEqual(preserved["items"][0]["rating"], 5)
        self.assertEqual(len(workbooks.list_imports(self.db, tenancy_id="t-1")), 1)

    def test_existing_b1_inspection_blocks_baseline_overwrite(self):
        self.db.execute(
            """
            CREATE TABLE inspections (
                inspection_id TEXT PRIMARY KEY NOT NULL,
                unit_id TEXT NOT NULL,
                tenancy_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                baseline_id TEXT,
                checklist_json TEXT NOT NULL
            )
            """
        )
        self.db.execute(
            "INSERT INTO inspections VALUES ('insp-1', 'u-1', 't-1', 'move_in', NULL, '[]')"
        )
        self.db.commit()
        wb_bytes = _xlsx_bytes(
            {"Move-in": [list(workbooks.BASELINE_COLUMNS), [1, "Hall", "Floor", "1 year", 4, ""]]}
        )
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.commit_import(self.db, wb_bytes, unit_id="u-1", tenancy_id="t-1")
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.errors[0]["code"], "existing_baseline")

    def test_preview_reports_row_and_column_validation_errors(self):
        wb_bytes = _xlsx_bytes(
            {
                "Move-in": [
                    list(workbooks.BASELINE_COLUMNS),
                    [1, "Hall", "Floor", "2 years", 6, "Too high"],
                    [1, "Hall", "Walls", "2 years", 4.5, "Duplicate ID and decimal"],
                    ["../bad", "", "Trim", "1 year", "good", "=SUM(1,2)"],
                    ["ok-4", "Kitchen", "Sink", "3 years", None, ""],
                ],
                "Extra": [["Note"]],
            }
        )
        preview = workbooks.preview_import(
            wb_bytes, db=self.db, unit_id="u-1", tenancy_id="t-1"
        )
        self.assertFalse(preview["valid"])
        self.assertEqual(preview["status"], "invalid")
        codes_by_loc = {(e["sheet"], e["row"], e["column"], e["code"]) for e in preview["errors"]}
        self.assertIn(("Extra", None, None, "unexpected_sheet"), codes_by_loc)
        self.assertIn(("Move-in", 2, "Rating (1 to 5)", "invalid_rating"), codes_by_loc)
        self.assertIn(("Move-in", 3, "Item", "duplicate_item_id"), codes_by_loc)
        self.assertIn(("Move-in", 3, "Rating (1 to 5)", "invalid_rating"), codes_by_loc)
        self.assertIn(("Move-in", 4, "Item", "invalid_id"), codes_by_loc)
        self.assertIn(("Move-in", 4, "Room", "missing_value"), codes_by_loc)
        self.assertIn(("Move-in", 4, "Rating (1 to 5)", "invalid_rating"), codes_by_loc)
        self.assertIn(("Move-in", 4, "Note", "formula_cell"), codes_by_loc)
        warning_codes = {(w["row"], w["column"], w["code"]) for w in preview["warnings"]}
        self.assertIn((5, "Note", "blank_rating_without_note"), warning_codes)
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.commit_import(self.db, wb_bytes, unit_id="u-1", tenancy_id="t-1")
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(workbooks.list_imports(self.db), [])

    def test_portfolio_workbook_real_fixture_and_tenancy_mapping(self):
        raw = PORTFOLIO_XLSX.read_bytes()
        preview = workbooks.preview_import(raw, filename="portfolio.xlsx")
        self.assertTrue(preview["valid"])
        self.assertEqual(preview["workbookFormat"], "portfolio")
        self.assertEqual(preview["summary"]["unitCount"], 240)
        self.assertEqual(preview["summary"]["moveInRowCount"], 4992)
        self.assertEqual(preview["summary"]["moveOutRowCount"], 0)
        self.assertIn("Move-out", preview["summary"]["ignoredSheets"])
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.commit_import(self.db, raw, filename="portfolio.xlsx")
        self.assertEqual(ctx.exception.status, 422)
        self.assertEqual(ctx.exception.field, "tenancy_map")

        # Partial tenancy_map flags unmapped Unit ID rows clearly.
        bad_map = workbooks.preview_import(raw, tenancy_map={"b1-101": "stay-b1-101"})
        self.assertFalse(bad_map["valid"])
        self.assertTrue(any(e["code"] == "unmapped_tenancy" and e["sheet"] == "Units" for e in bad_map["errors"]))

        # Full synthetic portfolio commit with Move-out consistency validation.
        small = _xlsx_bytes(
            {
                "Units": [
                    list(workbooks.PORTFOLIO_UNIT_COLUMNS),
                    ["u-1", "Oak", "101", "2026-01-01", "2026-12-01", "Moved out"],
                    ["u-2", "Oak", "102", "2027-01-10", None, "Move-in due"],
                ],
                "Move-in": [
                    list(workbooks.PORTFOLIO_MOVE_IN_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", "2 years", 4, "Light wear"],
                ],
                "Move-out": [
                    list(workbooks.PORTFOLIO_MOVE_OUT_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", 3, "Scuffed"],
                ],
            }
        )
        ok = workbooks.commit_import(
            self.db,
            small,
            tenancy_map={"u-1": "stay-1", "u-2": "stay-2"},
            include_move_out=True,
        )
        self.assertEqual(ok["createdCount"], 2)
        u1 = workbooks.get_import(self.db, ok["imports"][0]["importId"])
        self.assertEqual(u1["items"][0]["moveOut"], {"rating": 3, "note": "Scuffed"})
        u2 = workbooks.get_import(self.db, ok["imports"][1]["importId"])
        self.assertEqual(u2["rowCount"], 0)

        mismatched = _xlsx_bytes(
            {
                "Units": [
                    list(workbooks.PORTFOLIO_UNIT_COLUMNS),
                    ["u-1", "Oak", "101", "2026-06-01", "2026-05-01", "Moved out"],
                ],
                "Move-in": [
                    list(workbooks.PORTFOLIO_MOVE_IN_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", "2 years", 4, ""],
                    ["missing-u", 1, "Hall", "Floor", "2 years", 4, ""],
                ],
                "Move-out": [
                    list(workbooks.PORTFOLIO_MOVE_OUT_COLUMNS),
                    ["u-1", 1, "Kitchen", "Sink", 2, "Mismatch"],
                ],
            }
        )
        mp = workbooks.preview_import(
            mismatched, tenancy_map={"u-1": "stay-1"}, include_move_out=True
        )
        self.assertFalse(mp["valid"])
        codes = {e["code"] for e in mp["errors"]}
        self.assertTrue(
            {"invalid_date_order", "unknown_unit_id", "room_mismatch", "name_mismatch"}.issubset(codes)
        )

    def test_duplicate_tenancy_mapping_multi_conflict_and_snapshot_type_guards(self):
        # Two units mapped to the same tenancy must fail cleanly with 422 (not IntegrityError).
        dup_tenancy = _xlsx_bytes(
            {
                "Units": [
                    list(workbooks.PORTFOLIO_UNIT_COLUMNS),
                    ["u-1", "Oak", "101", "2026-01-01", None, "Move-in due"],
                    ["u-2", "Oak", "102", "2026-01-01", None, "Move-in due"],
                ],
                "Move-in": [
                    list(workbooks.PORTFOLIO_MOVE_IN_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", "2 years", 4, ""],
                    ["u-2", 1, "Hall", "Floor", "2 years", 4, ""],
                ],
            }
        )
        prev = workbooks.preview_import(
            dup_tenancy, tenancy_map={"u-1": "stay-shared", "u-2": "stay-shared"}
        )
        self.assertFalse(prev["valid"])
        self.assertTrue(any(e["code"] == "duplicate_tenancy_mapping" for e in prev["errors"]))
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.commit_import(
                self.db, dup_tenancy, tenancy_map={"u-1": "stay-shared", "u-2": "stay-shared"}
            )
        self.assertEqual(ctx.exception.status, 422)

        # Multiple conflicting tenancies in one portfolio upload are ALL reported together.
        base_v1 = _xlsx_bytes(
            {
                "Units": [
                    list(workbooks.PORTFOLIO_UNIT_COLUMNS),
                    ["u-1", "Oak", "101", "2026-01-01", None, "Move-in due"],
                    ["u-2", "Oak", "102", "2026-01-01", None, "Move-in due"],
                ],
                "Move-in": [
                    list(workbooks.PORTFOLIO_MOVE_IN_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", "2 years", 4, "v1"],
                    ["u-2", 1, "Hall", "Floor", "2 years", 5, "v1"],
                ],
            }
        )
        workbooks.commit_import(self.db, base_v1, tenancy_map={"u-1": "t-1", "u-2": "t-2"})
        base_v2 = _xlsx_bytes(
            {
                "Units": [
                    list(workbooks.PORTFOLIO_UNIT_COLUMNS),
                    ["u-1", "Oak", "101", "2026-01-01", None, "Move-in due"],
                    ["u-2", "Oak", "102", "2026-01-01", None, "Move-in due"],
                ],
                "Move-in": [
                    list(workbooks.PORTFOLIO_MOVE_IN_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", "2 years", 2, "changed"],
                    ["u-2", 1, "Hall", "Floor", "2 years", 1, "changed"],
                ],
            }
        )
        conf = workbooks.preview_import(
            base_v2, db=self.db, tenancy_map={"u-1": "t-1", "u-2": "t-2"}
        )
        self.assertEqual(conf["status"], "conflict")
        self.assertEqual(sum(1 for e in conf["errors"] if e["code"] == "existing_baseline"), 2)

        # Snapshot field guards catch bad baselineId, observationDate, and non-bool selectedForRepair.
        bad_snap = _sample_snapshot()
        bad_snap["baselineId"] = bad_snap["inspectionId"]
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_snap)

        bad_snap2 = _sample_snapshot()
        bad_snap2["items"][0]["selectedForRepair"] = "false"
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_snap2)

        bad_snap3 = _sample_snapshot()
        bad_snap3["items"][0]["observationDate"] = "2026-02-30"
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_snap3)

        bad_snap4 = _sample_snapshot()
        bad_snap4["items"][0]["room"] = 123
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_snap4)

    def test_upload_security_rejects_bad_archives_macros_xxe_and_oversize(self):
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.preview_import(b"not-a-zip", unit_id="u-1", tenancy_id="t-1")
        self.assertEqual(ctx.exception.status, 422)

        with self.assertRaises(WorkbookError) as ctx:
            workbooks.preview_import(
                b"PK\x03\x04" + b"0" * (workbooks.MAX_WORKBOOK_BYTES + 1),
                unit_id="u-1",
                tenancy_id="t-1",
            )
        self.assertEqual(ctx.exception.status, 413)

        # Macro archive rejected.
        macro_buf = io.BytesIO()
        with ZipFile(macro_buf, "w") as z:
            z.writestr("[Content_Types].xml", "<Types/>")
            z.writestr("xl/workbook.xml", "<workbook/>")
            z.writestr("xl/vbaProject.bin", b"macro")
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.preview_import(macro_buf.getvalue(), unit_id="u-1", tenancy_id="t-1")
        self.assertIn("Macro", ctx.exception.message)

        # XXE / DOCTYPE rejected.
        xxe_buf = io.BytesIO()
        with ZipFile(xxe_buf, "w") as z:
            z.writestr("[Content_Types].xml", "<Types/>")
            z.writestr("xl/workbook.xml", '<!DOCTYPE x [<!ENTITY a "b">]><workbook/>')
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.preview_import(xxe_buf.getvalue(), unit_id="u-1", tenancy_id="t-1")
        self.assertIn("entity", ctx.exception.message)

        # Path traversal member rejected.
        trav_buf = io.BytesIO()
        with ZipFile(trav_buf, "w") as z:
            z.writestr("[Content_Types].xml", "<Types/>")
            z.writestr("xl/workbook.xml", "<workbook/>")
            z.writestr("../escape.xml", "<x/>")
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.preview_import(trav_buf.getvalue(), unit_id="u-1", tenancy_id="t-1")
        self.assertIn("unsafe", ctx.exception.message)

        # Expanded zip bomb limit enforced.
        orig_limit = workbooks.MAX_UNCOMPRESSED_BYTES
        try:
            workbooks.MAX_UNCOMPRESSED_BYTES = 1024
            bomb_buf = io.BytesIO()
            with ZipFile(bomb_buf, "w", compression=ZIP_DEFLATED) as z:
                z.writestr("[Content_Types].xml", "<Types/>")
                z.writestr("xl/workbook.xml", "<workbook>" + ("a" * 5000) + "</workbook>")
            with self.assertRaises(WorkbookError) as ctx:
                workbooks.preview_import(bomb_buf.getvalue(), unit_id="u-1", tenancy_id="t-1")
            self.assertEqual(ctx.exception.status, 413)
        finally:
            workbooks.MAX_UNCOMPRESSED_BYTES = orig_limit

    def test_completion_workbook_formula_safety_and_missing_vs_zero_estimates(self):
        data = workbooks.build_completion_workbook_bytes(_sample_snapshot())
        # Verify zero OOXML formula elements anywhere in the workbook XML.
        with ZipFile(io.BytesIO(data)) as z:
            self.assertIsNone(z.testzip())
            for name in z.namelist():
                if name.startswith("xl/worksheets/") and name.endswith(".xml"):
                    xml = z.read(name).decode("utf-8")
                    self.assertNotIn("<f>", xml)
                    self.assertNotIn("<f ", xml)
            core = z.read("docProps/core.xml").decode("utf-8")
            self.assertIn("Inspection app", core)

        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=False)
        try:
            self.assertEqual(wb.sheetnames, ["Summary", "Items", "Repairs"])
            summary = dict(list(wb["Summary"].iter_rows(values_only=True))[1:])
            self.assertEqual(summary["Worse"], 2)
            self.assertEqual(summary["Better"], 1)
            self.assertEqual(summary["Same"], 1)
            self.assertEqual(summary["Can't compare"], 1)
            self.assertEqual(summary["Selected Repairs"], 2)
            self.assertEqual(summary["Priced Repair Lines"], 1)
            self.assertEqual(summary["Unpriced Repair Lines"], 1)
            self.assertEqual(summary["Total Priced Estimates (CAD cents)"], 0)

            items_ws = wb["Items"]
            item_rows = list(items_ws.iter_rows(values_only=False))[1:]
            # Formula text is neutralized as literal string cells starting with apostrophe.
            self.assertEqual(item_rows[1][7].data_type, "s")
            self.assertEqual(item_rows[1][7].value, "'=SUM(1,2) scuff")
            self.assertEqual(item_rows[2][7].data_type, "s")
            self.assertEqual(item_rows[2][7].value, "'+cmd|' /C calc'!A0 loose")
            # Missing rating stays blank, never 0.
            self.assertIsNone(item_rows[3][4].value)
            # Explicit 0 estimate vs missing estimate stay distinct.
            self.assertEqual(item_rows[1][14].value, 0)
            self.assertIsNone(item_rows[2][14].value)
        finally:
            wb.close()

        # Leading whitespace/tab/BOM/control chars are neutralized too.
        self.assertEqual(workbooks.sanitize_excel_text("  =1+1"), "'  =1+1")
        self.assertEqual(workbooks.sanitize_excel_text("\t@SUM(A1)"), "'\t@SUM(A1)")
        self.assertEqual(workbooks.sanitize_excel_text("\x00-1+1"), "'-1+1")
        self.assertEqual(workbooks.sanitize_excel_text("\ufeff=1+1"), "'\ufeff=1+1")
        self.assertEqual(workbooks.sanitize_excel_text("Plain note"), "Plain note")

    def test_import_flags_and_validation_errors_are_not_treated_as_malformed_xml(self):
        raw = SAMPLE_XLSX.read_bytes()
        with self.assertRaises(WorkbookError) as caught:
            workbooks.preview_import(raw, unit_id="unit", tenancy_id="bad/id")
        self.assertEqual(caught.exception.field, "tenancy_id")
        with self.assertRaises(WorkbookError) as caught:
            workbooks.preview_import(PORTFOLIO_XLSX.read_bytes(), include_move_out="false")
        self.assertEqual(caught.exception.field, "include_move_out")

    def test_underreported_dimensions_cannot_hide_duplicate_items(self):
        raw = _xlsx_bytes({"Move-in": [
            ["Item", "Room", "What to check", "Age at move-in", "Rating (1 to 5)", "Note"],
            [1, "Hall", "Door", "1 year", 4, ""],
            [1, "Hall", "Floor", "1 year", 5, ""],
        ]})
        buf = io.BytesIO()
        with ZipFile(io.BytesIO(raw)) as source, ZipFile(buf, "w") as target:
            for name in source.namelist():
                content = source.read(name)
                if name == "xl/worksheets/sheet1.xml":
                    content = content.replace(b'A1:F3', b'A1:F2')
                target.writestr(name, content)
        preview = workbooks.preview_import(buf.getvalue(), unit_id="u", tenancy_id="t")
        self.assertTrue(any(e["code"] == "duplicate_item_id" and e["row"] == 3 for e in preview["errors"]))

    def test_malformed_xml_interior_blank_header_move_out_toggle_and_snapshot_invariants(self):
        # Malformed xl/workbook.xml returns clean 422 WorkbookError (not ParseError 500).
        bad_xml = io.BytesIO()
        with ZipFile(bad_xml, "w") as z:
            z.writestr("[Content_Types].xml", "<Types/>")
            z.writestr("xl/workbook.xml", "<workbook><unclosed>")
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.preview_import(bad_xml.getvalue(), unit_id="u-1", tenancy_id="t-1")
        self.assertEqual(ctx.exception.status, 422)

        # Dot segment in zip member name rejected.
        dot_zip = io.BytesIO()
        with ZipFile(dot_zip, "w") as z:
            z.writestr("[Content_Types].xml", "<Types/>")
            z.writestr("./xl/workbook.xml", "<workbook/>")
            z.writestr("xl/workbook.xml", "<workbook/>")
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.preview_import(dot_zip.getvalue(), unit_id="u-1", tenancy_id="t-1")
        self.assertEqual(ctx.exception.status, 422)

        # Sparse wide column (XFD1) triggers clean column_limit_exceeded instead of OOM.
        wide_wb = Workbook()
        wide_ws = wide_wb.active
        wide_ws.title = "Move-in"
        wide_ws.cell(row=1, column=1, value="Item")
        wide_ws.cell(row=1, column=100, value="TooWide")
        wide_buf = io.BytesIO()
        wide_wb.save(wide_buf)
        wide_prev = workbooks.preview_import(wide_buf.getvalue(), unit_id="u-1", tenancy_id="t-1")
        self.assertFalse(wide_prev["valid"])
        self.assertTrue(any(e["code"] == "column_limit_exceeded" for e in wide_prev["errors"]))

        # Interior blank header column is explicitly flagged.
        blank_hdr = _xlsx_bytes(
            {
                "Move-in": [
                    ["Item", None, "Room", "What to check", "Age at move-in", "Rating (1 to 5)", "Note"],
                    [1, "hidden", "Hall", "Door", "1 year", 4, ""],
                ]
            }
        )
        bh_prev = workbooks.preview_import(blank_hdr, unit_id="u-1", tenancy_id="t-1")
        self.assertFalse(bh_prev["valid"])
        self.assertTrue(any(e["code"] == "missing_column_header" and e["column"] == "B" for e in bh_prev["errors"]))

        # Same portfolio bytes first imported without Move-out, then retried with include_move_out=True conflicts (409).
        pf = _xlsx_bytes(
            {
                "Units": [
                    list(workbooks.PORTFOLIO_UNIT_COLUMNS),
                    ["u-1", "Oak", "101", "2026-01-01", "2026-12-01", "Moved out"],
                ],
                "Move-in": [
                    list(workbooks.PORTFOLIO_MOVE_IN_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", "2 years", 4, ""],
                ],
                "Move-out": [
                    list(workbooks.PORTFOLIO_MOVE_OUT_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", 3, "Scuffed"],
                ],
            }
        )
        workbooks.commit_import(self.db, pf, tenancy_map={"u-1": "t-pf"}, include_move_out=False)
        with self.assertRaises(WorkbookError) as ctx:
            workbooks.commit_import(self.db, pf, tenancy_map={"u-1": "t-pf"}, include_move_out=True)
        self.assertEqual(ctx.exception.status, 409)

        # Changing building/unit/stage in portfolio workbook is NOT treated as a duplicate.
        pf_meta_changed = _xlsx_bytes(
            {
                "Units": [
                    list(workbooks.PORTFOLIO_UNIT_COLUMNS),
                    ["u-1", "Oak Annex", "101", "2026-01-01", "2026-12-01", "Moved out"],
                ],
                "Move-in": [
                    list(workbooks.PORTFOLIO_MOVE_IN_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", "2 years", 4, ""],
                ],
                "Move-out": [
                    list(workbooks.PORTFOLIO_MOVE_OUT_COLUMNS),
                    ["u-1", 1, "Hall", "Floor", 3, "Scuffed"],
                ],
            }
        )
        meta_prev = workbooks.preview_import(pf_meta_changed, db=self.db, tenancy_map={"u-1": "t-pf"})
        self.assertEqual(meta_prev["status"], "conflict")

        # Snapshot invariants: move_in beforeRating, selected without workOrderId, unselected with line fields, bad timestamps.
        bad_mi = _sample_snapshot(kind="move_in", work_order_id=None)
        bad_mi["items"] = [{"itemId": "1", "room": "Hall", "name": "Door", "beforeRating": 4, "afterRating": 5}]
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_mi)

        bad_wo = _sample_snapshot(work_order_id=None)
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_wo)

        bad_unsel = _sample_snapshot()
        bad_unsel["items"][0]["estimateCents"] = 500
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_unsel)

        bad_ts = _sample_snapshot()
        bad_ts["completedAt"] = "not-a-timestamp"
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_ts)

        with self.assertRaises(WorkbookError):
            workbooks.build_monthly_rollup_bytes("2026-12", [], generated_at="2026-12-01")

    def test_completion_and_monthly_guards_boundaries_and_ordering(self):
        for invalid in ("2026-12\n", "0000-12", "2026-１２"):
            self.assertFalse(workbooks.valid_month(invalid))
        # Reject finalLabel on non-decline row.
        bad = _sample_snapshot()
        bad["items"][0]["finalLabel"] = "normal_wear"
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad)

        # Reject finalLabel on move_in.
        bad_mi = _sample_snapshot(kind="move_in", work_order_id=None)
        bad_mi["items"] = [
            {
                "itemId": "1",
                "room": "Hall",
                "name": "Door",
                "beforeRating": None,
                "afterRating": 4,
                "finalLabel": "damage",
            }
        ]
        with self.assertRaises(WorkbookError):
            workbooks.build_completion_workbook_bytes(bad_mi)

        # Zero repairs keeps Repairs sheet header-only and totals unpriced/None.
        zero_snap = _sample_snapshot(work_order_id=None)
        for item in zero_snap["items"]:
            item["selectedForRepair"] = False
            item["lineId"] = None
            item["repairAction"] = None
            item["repairSource"] = None
            item["estimateCents"] = None
        zero_bytes = workbooks.build_completion_workbook_bytes(zero_snap)
        self.assertEqual(len(_sheet_values(zero_bytes, "Repairs")), 1)
        zero_summary = dict(_sheet_values(zero_bytes, "Summary")[1:])
        self.assertEqual(zero_summary["Selected Repairs"], 0)
        self.assertIsNone(zero_summary["Total Priced Estimates (CAD cents)"])

        # Monthly roll-up rejects wrong month and duplicate inspections.
        dec_31 = _sample_snapshot(inspection_id="i-dec", event_id="e-dec", completion_date="2026-12-31")
        jan_01 = _sample_snapshot(inspection_id="i-jan", event_id="e-jan", completion_date="2027-01-01")
        with self.assertRaises(WorkbookError):
            workbooks.build_monthly_rollup_bytes("2026-12", [dec_31, jan_01])
        with self.assertRaises(WorkbookError):
            workbooks.build_monthly_rollup_bytes("2026-12", [dec_31, dec_31])

        dec_20 = _sample_snapshot(inspection_id="i-dec-early", event_id="e-dec-early", completion_date="2026-12-20")
        dec_bytes = workbooks.build_monthly_rollup_bytes("2026-12", [dec_31, dec_20], source_revision=2)
        m_summary = dict(_sheet_values(dec_bytes, "Monthly Summary")[1:])
        self.assertEqual(m_summary["Reporting Month"], "2026-12")
        self.assertEqual(m_summary["Source Revision"], 2)
        self.assertEqual(m_summary["Completed Inspections"], 2)
        m_rows = _sheet_values(dec_bytes, "Inspections")[1:]
        self.assertEqual([r[1] for r in m_rows], ["i-dec-early", "i-dec"])

    def test_workbook_bytes_are_deterministic_across_clock_ticks(self):
        snap = _sample_snapshot()
        snap["completedAt"] = "2026-12-20T09:30:01-05:00"
        for name, build, stamp in (
            ("completion", lambda: workbooks.build_completion_workbook_bytes(snap),
             datetime(2026, 12, 20, 14, 30, 1)),
            ("monthly", lambda: workbooks.build_monthly_rollup_bytes(
                "2026-12", [snap], generated_at="2026-12-20T15:00:00Z"
            ), datetime(2026, 12, 20, 15)),
        ):
            with self.subTest(name=name):
                with patch("zipfile.time.localtime", return_value=datetime(2026, 12, 30).timetuple()):
                    first = build()
                with patch("zipfile.time.localtime", return_value=datetime(2027, 1, 1).timetuple()):
                    self.assertEqual(first, build())
                # ZIP timestamps and the workbook's own modification clock are independent.
                with closing(load_workbook(io.BytesIO(first), read_only=True)) as wb:
                    self.assertEqual(wb.properties.created, stamp)
                    self.assertEqual(wb.properties.modified, stamp)


if __name__ == "__main__":
    unittest.main()
