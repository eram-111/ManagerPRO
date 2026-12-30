"""General XLSX import preview/validation, deduplication, and D6 export builders.

Uses openpyxl for general workbook uploads and formula-injection-safe XLSX
generation. Keeps durable import records separate from the disposable ``demo``
table and never imports Move-out answers into a move-in baseline.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from contextlib import contextmanager
from datetime import date, datetime, timezone
from hashlib import sha256
import io
import json
import os
import re
import sqlite3
from typing import Any
from unicodedata import category
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile, ZipInfo

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.utils.exceptions import InvalidFileException

MAX_WORKBOOK_BYTES = 10 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
MAX_ZIP_ENTRIES = 200
MAX_ROWS_PER_SHEET = 20_000
MAX_COLUMNS_PER_SHEET = 50
MAX_PREVIEW_ROWS = 50

WORKBOOK_CONTENT_TYPE = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
)

LABELS = ("normal_wear", "damage", "maintenance")
LABEL_DISPLAY = {
    "normal_wear": "Normal wear",
    "damage": "Damage",
    "maintenance": "Maintenance",
}
CHANGE_DISPLAY = {
    "worse": "Worse",
    "better": "Better",
    "same": "Same",
    "uncomparable": "Can't compare",
}
CHANGES = tuple(CHANGE_DISPLAY.keys())
KINDS = ("move_in", "move_out")
WORKBOOK_FORMATS = ("move_in_baseline", "portfolio")

BASELINE_ALLOWED_SHEETS = {"Read first", "Move-in", "Move-out"}
BASELINE_COLUMNS = (
    "Item",
    "Room",
    "What to check",
    "Age at move-in",
    "Rating (1 to 5)",
    "Note",
)
PORTFOLIO_ALLOWED_SHEETS = {"Units", "Move-in", "Move-out"}
PORTFOLIO_UNIT_COLUMNS = (
    "Unit ID",
    "Building",
    "Unit",
    "Move-in",
    "Move-out",
    "Stage",
)
PORTFOLIO_MOVE_IN_COLUMNS = (
    "Unit ID",
    "Item",
    "Room",
    "What to check",
    "Age at move-in",
    "Rating (1 to 5)",
    "Note",
)
PORTFOLIO_MOVE_OUT_COLUMNS = (
    "Unit ID",
    "Item",
    "Room",
    "What to check",
    "Rating (1 to 5)",
    "Note",
)

_URI_PREFIXES = (
    "file:",
    "http:",
    "https:",
    "content:",
    "data:",
    "blob:",
    "javascript:",
    "mailto:",
    "tel:",
)
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MONTH_RE = re.compile(r"^\d{4}-\d{2}$")
_ILLEGAL_XML_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
_FORMULA_LEAD_CHARS = ("=", "+", "-", "@", "\t", "\r", "\ufeff")
_FORMULA_STRIPPED_LEAD_CHARS = ("=", "+", "-", "@")
_XML_DANGEROUS_PATTERNS = (
    b"<!doctype",
    b"<!entity",
    b"<\x00!\x00d\x00o\x00c\x00t\x00y\x00p\x00e",
    b"<\x00!\x00e\x00n\x00t\x00i\x00t\x00y",
    b"\x00<\x00!\x00d\x00o\x00c\x00t\x00y\x00p\x00e",
    b"\x00<\x00!\x00e\x00n\x00t\x00i\x00t\x00y",
)

_HEADER_FILL = PatternFill("solid", fgColor="E6F2F0")
_HEADER_FONT = Font(bold=True, color="123430")
_CELL_ALIGN = Alignment(vertical="top", wrap_text=True)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS workbook_imports (
    import_id TEXT PRIMARY KEY NOT NULL,
    source_sha256 TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    tenancy_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('move_in', 'move_out')),
    workbook_format TEXT NOT NULL CHECK (workbook_format IN ('move_in_baseline', 'portfolio')),
    filename TEXT,
    row_count INTEGER NOT NULL CHECK (row_count >= 0),
    items_json TEXT NOT NULL,
    imported_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (source_sha256, tenancy_id, kind),
    UNIQUE (content_sha256, tenancy_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_workbook_imports_tenancy
    ON workbook_imports (tenancy_id, kind);
CREATE INDEX IF NOT EXISTS idx_workbook_imports_unit
    ON workbook_imports (unit_id);
"""


class WorkbookError(ValueError):
    """Structured workbook validation, conflict, or generation error."""

    def __init__(
        self,
        message: str,
        *,
        status: int = 422,
        field: str | None = None,
        errors: Sequence[Mapping[str, Any]] = (),
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.field = field
        self.errors = [dict(item) for item in errors]

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"error": self.message}
        if self.field is not None:
            payload["field"] = self.field
        if self.errors:
            payload["errors"] = list(self.errors)
        return payload


def initialize(db: sqlite3.Connection) -> None:
    """Create durable workbook import tables outside any caller transaction."""
    if db.in_transaction:
        raise WorkbookError("Commit or roll back before initializing workbooks", status=409)
    db.executescript(_SCHEMA)


@contextmanager
def _write_transaction(db: sqlite3.Connection):
    if db.in_transaction:
        raise WorkbookError("Finish the active transaction before committing imports", status=409)
    prior_fk = db.execute("PRAGMA foreign_keys").fetchone()[0]
    db.execute("PRAGMA foreign_keys = ON")
    try:
        db.execute("BEGIN IMMEDIATE")
        try:
            yield
        except Exception:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise
        else:
            db.execute("COMMIT")
    finally:
        if not db.in_transaction:
            db.execute(f"PRAGMA foreign_keys = {'ON' if prior_fk else 'OFF'}")


def valid_opaque_id(value: Any) -> bool:
    """Match B1/B2/B3/B4/P1 opaque ID validation rules exactly."""
    return (
        isinstance(value, str)
        and bool(value)
        and value not in (".", "..")
        and "/" not in value
        and "\\" not in value
        and not value.lower().startswith(_URI_PREFIXES)
        and not any(ch.isspace() or category(ch) in ("Cc", "Cf", "Cs") for ch in value)
    )


def valid_iso_date(value: Any) -> bool:
    """Accept strict YYYY-MM-DD local calendar dates."""
    if not isinstance(value, str) or not _ISO_DATE_RE.match(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def valid_month(value: Any) -> bool:
    """Accept strict YYYY-MM reporting months (01..12)."""
    if not isinstance(value, str) or not _MONTH_RE.fullmatch(value) or not value.isascii():
        return False
    month = int(value[5:7])
    return value[:4] != "0000" and 1 <= month <= 12


def sanitize_excel_text(value: Any) -> str:
    """Strip illegal XML control characters and neutralize spreadsheet formulas."""
    text = _ILLEGAL_XML_CHARS_RE.sub("", str(value))
    if not text:
        return ""
    if (
        text[0] in _FORMULA_LEAD_CHARS
        or text.lstrip("\ufeff \t\r\n")[:1] in _FORMULA_STRIPPED_LEAD_CHARS
        or text.lstrip()[:1] in _FORMULA_STRIPPED_LEAD_CHARS
    ):
        return "'" + text
    return text


def compare_ratings(before: int | None, after: int | None) -> str:
    """Compare integer 1-5 ratings directly without inventing missing values."""
    if before is None or after is None:
        return "uncomparable"
    if after == before:
        return "same"
    return "worse" if after < before else "better"


def _safe_filename(filename: Any) -> str | None:
    if filename is None:
        return None
    if not isinstance(filename, str):
        raise WorkbookError("filename must be a string or null", field="filename")
    cleaned = _ILLEGAL_XML_CHARS_RE.sub("", filename).replace("\\", "/")
    base = os.path.basename(cleaned).strip()
    if not base or base in (".", ".."):
        return None
    return base[:180]


def _canonical_hash(payload: Any) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return sha256(encoded.encode("utf-8")).hexdigest()


def _error(
    sheet: str,
    code: str,
    message: str,
    *,
    row: int | None = None,
    column: str | None = None,
) -> dict[str, Any]:
    return {
        "sheet": sheet,
        "row": row,
        "column": column,
        "code": code,
        "message": message,
    }


def _row_to_mapping(row: sqlite3.Row | tuple[Any, ...], columns: Sequence[str]) -> dict[str, Any]:
    if isinstance(row, sqlite3.Row):
        return {col: row[col] for col in columns}
    return dict(zip(columns, row))


def _table_exists(db: sqlite3.Connection, table_name: str) -> bool:
    row = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table_name,),
    ).fetchone()
    return row is not None


def _inspect_xlsx_bytes(data: bytes) -> None:
    """Defend against non-XLSX uploads, zip bombs, macros, external links, and XXE."""
    if not isinstance(data, (bytes, bytearray)) or len(data) == 0:
        raise WorkbookError("Workbook upload must be non-empty XLSX bytes", status=422, field="file")
    if len(data) > MAX_WORKBOOK_BYTES:
        raise WorkbookError(
            f"Workbook exceeds {MAX_WORKBOOK_BYTES} byte upload limit",
            status=413,
            field="file",
        )
    raw = bytes(data)
    if not raw.startswith(b"PK\x03\x04"):
        raise WorkbookError("File is not a valid XLSX archive", status=422, field="file")
    try:
        with ZipFile(io.BytesIO(raw)) as archive:
            infos = archive.infolist()
            if not infos or len(infos) > MAX_ZIP_ENTRIES:
                raise WorkbookError(
                    "Workbook archive has an invalid number of entries",
                    status=422,
                    field="file",
                )
            seen: set[str] = set()
            total_bytes = 0
            for info in infos:
                name = info.filename
                if name in seen:
                    raise WorkbookError(
                        "Workbook archive contains duplicate entry names",
                        status=422,
                        field="file",
                    )
                seen.add(name)
                if (
                    name.startswith("/")
                    or "\\" in name
                    or ".." in name.split("/")
                    or "." in name.split("/")
                    or any(category(ch) == "Cc" for ch in name)
                ):
                    raise WorkbookError(
                        "Workbook archive contains unsafe member paths",
                        status=422,
                        field="file",
                    )
                if info.flag_bits & 0x1:
                    raise WorkbookError(
                        "Encrypted workbooks are not supported",
                        status=422,
                        field="file",
                    )
                lower = name.lower()
                if lower.endswith("vbaproject.bin") or "xl/macrosheets/" in lower:
                    raise WorkbookError(
                        "Macro-enabled workbooks are not permitted",
                        status=422,
                        field="file",
                    )
                if lower.startswith("xl/externallinks/"):
                    raise WorkbookError(
                        "Workbooks with external links are not permitted",
                        status=422,
                        field="file",
                    )
                total_read = 0
                is_xml = lower.endswith((".xml", ".rels"))
                tail = b""
                with archive.open(info, "r") as stream:
                    while True:
                        chunk = stream.read(65536)
                        if not chunk:
                            break
                        total_read += len(chunk)
                        total_bytes += len(chunk)
                        if total_bytes > MAX_UNCOMPRESSED_BYTES:
                            raise WorkbookError(
                                f"Workbook exceeds {MAX_UNCOMPRESSED_BYTES} byte expanded limit",
                                status=413,
                                field="file",
                            )
                        if is_xml:
                            window = (tail + chunk).lower()
                            if any(pat in window for pat in _XML_DANGEROUS_PATTERNS):
                                raise WorkbookError(
                                    "Workbook XML contains prohibited entity declarations",
                                    status=422,
                                    field="file",
                                )
                            tail = chunk[-64:]
            if "xl/workbook.xml" not in seen or "[Content_Types].xml" not in seen:
                raise WorkbookError(
                    "Archive is missing required XLSX workbook structure",
                    status=422,
                    field="file",
                )
    except BadZipFile as exc:
        raise WorkbookError("File is corrupted or not a valid XLSX archive", status=422, field="file") from exc


def _is_formula_cell(cell: Any) -> bool:
    if cell.data_type == "f":
        return True
    if isinstance(cell.value, str) and cell.value.lstrip().startswith("="):
        return True
    return False


def _cell_raw_value(cell: Any) -> Any:
    return cell.value


def _parse_text_cell(
    cell: Any,
    sheet: str,
    row_num: int,
    column: str,
    errors: list[dict[str, Any]],
    *,
    required: bool,
) -> str:
    if _is_formula_cell(cell):
        errors.append(_error(sheet, "formula_cell", "Formula cells are not allowed; enter plain text", row=row_num, column=column))
        return ""
    value = _cell_raw_value(cell)
    if value is None:
        if required:
            errors.append(_error(sheet, "missing_value", f"{column} is required", row=row_num, column=column))
        return ""
    if isinstance(value, bool):
        errors.append(_error(sheet, "invalid_type", f"{column} must be text", row=row_num, column=column))
        return ""
    if isinstance(value, (datetime, date)):
        text = value.date().isoformat() if isinstance(value, datetime) else value.isoformat()
    elif isinstance(value, int):
        text = str(value)
    elif isinstance(value, float):
        if value.is_integer():
            text = str(int(value))
        else:
            errors.append(_error(sheet, "invalid_type", f"{column} must be text, not a decimal number", row=row_num, column=column))
            return ""
    elif isinstance(value, str):
        text = _ILLEGAL_XML_CHARS_RE.sub("", value).strip()
    else:
        errors.append(_error(sheet, "invalid_type", f"{column} has an unsupported value type", row=row_num, column=column))
        return ""
    if required and not text:
        errors.append(_error(sheet, "missing_value", f"{column} is required", row=row_num, column=column))
    return text


def _parse_id_cell(
    cell: Any,
    sheet: str,
    row_num: int,
    column: str,
    errors: list[dict[str, Any]],
) -> str | None:
    if _is_formula_cell(cell):
        errors.append(_error(sheet, "formula_cell", "Formula cells are not allowed for IDs", row=row_num, column=column))
        return None
    value = _cell_raw_value(cell)
    if value is None:
        errors.append(_error(sheet, "missing_value", f"{column} is required", row=row_num, column=column))
        return None
    if isinstance(value, bool):
        errors.append(_error(sheet, "invalid_id", f"{column} must be an opaque ID", row=row_num, column=column))
        return None
    if isinstance(value, int):
        text = str(value)
    elif isinstance(value, float):
        errors.append(_error(sheet, "invalid_id", f"{column} must be an integer or string ID, not a decimal", row=row_num, column=column))
        return None
    elif isinstance(value, str):
        text = value.strip()
    else:
        errors.append(_error(sheet, "invalid_id", f"{column} must be an opaque ID", row=row_num, column=column))
        return None
    if not valid_opaque_id(text):
        errors.append(_error(sheet, "invalid_id", f"{column} must be an opaque ID without paths, URLs, or whitespace", row=row_num, column=column))
        return None
    return text


def _parse_rating_cell(
    cell: Any,
    sheet: str,
    row_num: int,
    column: str,
    errors: list[dict[str, Any]],
) -> tuple[bool, int | None]:
    if _is_formula_cell(cell):
        errors.append(_error(sheet, "formula_cell", "Formula cells are not allowed for ratings", row=row_num, column=column))
        return False, None
    value = _cell_raw_value(cell)
    if value is None:
        return True, None
    if isinstance(value, str):
        stripped = value.strip()
        if stripped == "":
            return True, None
        if stripped in ("1", "2", "3", "4", "5"):
            return True, int(stripped)
        errors.append(_error(sheet, "invalid_rating", "Rating must be blank or an integer from 1 to 5", row=row_num, column=column))
        return False, None
    if type(value) is int and 1 <= value <= 5:
        return True, value
    errors.append(_error(sheet, "invalid_rating", "Rating must be blank or an integer from 1 to 5", row=row_num, column=column))
    return False, None


def _parse_date_cell(
    cell: Any,
    sheet: str,
    row_num: int,
    column: str,
    errors: list[dict[str, Any]],
    *,
    required: bool,
) -> str | None:
    if _is_formula_cell(cell):
        errors.append(_error(sheet, "formula_cell", "Formula cells are not allowed for dates", row=row_num, column=column))
        return None
    value = _cell_raw_value(cell)
    if value is None:
        if required:
            errors.append(_error(sheet, "missing_value", f"{column} is required", row=row_num, column=column))
        return None
    if isinstance(value, datetime):
        text = value.date().isoformat()
    elif isinstance(value, date):
        text = value.isoformat()
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            if required:
                errors.append(_error(sheet, "missing_value", f"{column} is required", row=row_num, column=column))
            return None
    else:
        errors.append(_error(sheet, "invalid_date", f"{column} must be an ISO YYYY-MM-DD date", row=row_num, column=column))
        return None
    if not valid_iso_date(text):
        errors.append(_error(sheet, "invalid_date", f"{column} must be a valid ISO YYYY-MM-DD date", row=row_num, column=column))
        return None
    return text


def _read_sheet_rows(
    ws: Any,
    sheet_name: str,
    expected_columns: Sequence[str],
    errors: list[dict[str, Any]],
) -> tuple[dict[str, int] | None, list[tuple[int, list[Any]]]]:
    """Read header and non-empty data rows safely with bounded row/column limits."""
    # Excel's cached dimension can be stale and truncate valid rows, including
    # duplicates. Stream the actual cells and enforce the limits below.
    ws.reset_dimensions()
    col_map: dict[str, int] | None = None
    data_rows: list[tuple[int, list[Any]]] = []
    for row_num, row_cells in enumerate(ws.iter_rows(values_only=False), start=1):
        if row_num > MAX_ROWS_PER_SHEET:
            errors.append(_error(sheet_name, "row_limit_exceeded", f"Sheet exceeds {MAX_ROWS_PER_SHEET} row limit", row=row_num))
            break
        if len(row_cells) > MAX_COLUMNS_PER_SHEET:
            errors.append(_error(sheet_name, "column_limit_exceeded", f"Sheet exceeds {MAX_COLUMNS_PER_SHEET} column limit", row=row_num))
            break
        if row_num == 1:
            headers: list[str] = []
            seen_headers: dict[str, int] = {}
            header_ok = True
            for idx, cell in enumerate(row_cells):
                col_letter = get_column_letter(idx + 1)
                if _is_formula_cell(cell):
                    errors.append(_error(sheet_name, "formula_cell", "Header cell cannot be a formula", row=1, column=col_letter))
                    header_ok = False
                    headers.append("")
                    continue
                val = cell.value
                text = val.strip() if isinstance(val, str) else ("" if val is None else str(val).strip())
                headers.append(text)
                if not text:
                    continue
                if text in seen_headers:
                    errors.append(_error(sheet_name, "duplicate_column", f"Duplicate column header {text!r}", row=1, column=text))
                    header_ok = False
                else:
                    seen_headers[text] = idx
            while headers and headers[-1] == "":
                headers.pop()
            for idx, header in enumerate(headers):
                if not header:
                    col_letter = get_column_letter(idx + 1)
                    errors.append(_error(sheet_name, "missing_column_header", f"Column {col_letter} is missing a header", row=1, column=col_letter))
                    header_ok = False
                elif header not in expected_columns:
                    errors.append(_error(sheet_name, "unexpected_column", f"Unexpected column {header!r}", row=1, column=header))
                    header_ok = False
            for col in expected_columns:
                if col not in seen_headers:
                    errors.append(_error(sheet_name, "missing_column", f"Missing required column {col!r}", row=1, column=col))
                    header_ok = False
            if not header_ok:
                return None, []
            col_map = {col: seen_headers[col] for col in expected_columns}
            continue
        if all(cell.value is None or (isinstance(cell.value, str) and not cell.value.strip()) for cell in row_cells):
            continue
        data_rows.append((row_num, list(row_cells)))
    if col_map is None:
        errors.append(_error(sheet_name, "empty_sheet", "Sheet is missing its header row", row=1))
    return col_map, data_rows


def _lookup_existing_import(
    db: sqlite3.Connection,
    *,
    content_sha256: str,
    tenancy_id: str,
    kind: str,
) -> tuple[str, str | None]:
    """Return ('duplicate', import_id), ('conflict', existing_id), or ('new', None)."""
    if _table_exists(db, "workbook_imports"):
        exact = db.execute(
            """
            SELECT import_id FROM workbook_imports
            WHERE tenancy_id = ? AND kind = ? AND content_sha256 = ?
            LIMIT 1
            """,
            (tenancy_id, kind, content_sha256),
        ).fetchone()
        if exact is not None:
            return "duplicate", str(exact[0])
        other = db.execute(
            "SELECT import_id FROM workbook_imports WHERE tenancy_id = ? AND kind = ? LIMIT 1",
            (tenancy_id, kind),
        ).fetchone()
        if other is not None:
            return "conflict", str(other[0])
    if _table_exists(db, "inspections"):
        existing_inspection = db.execute(
            "SELECT inspection_id FROM inspections WHERE tenancy_id = ? AND kind = ? LIMIT 1",
            (tenancy_id, kind),
        ).fetchone()
        if existing_inspection is not None:
            return "conflict", str(existing_inspection[0])
    return "new", None


def _cell_at(cells: list[Any], index: int) -> Any:
    if index < len(cells):
        return cells[index]
    return _EmptyCell


class _EmptyCell:
    value = None
    data_type = "n"


def _analyze_import(
    data: bytes,
    *,
    db: sqlite3.Connection | None = None,
    workbook_format: str = "auto",
    filename: str | None = None,
    unit_id: str | None = None,
    tenancy_id: str | None = None,
    tenancy_map: Mapping[str, str] | None = None,
    include_move_out: bool = False,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    if workbook_format not in ("auto", *WORKBOOK_FORMATS):
        raise WorkbookError(
            "workbook_format must be 'auto', 'move_in_baseline', or 'portfolio'",
            field="workbook_format",
        )
    if type(include_move_out) is not bool:
        raise WorkbookError("include_move_out must be a boolean", field="include_move_out")
    safe_name = _safe_filename(filename)
    _inspect_xlsx_bytes(data)
    source_sha = sha256(data).hexdigest()

    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    ignored_sheets: list[str] = []
    preview_rows: list[dict[str, Any]] = []
    parsed_units: dict[str, dict[str, Any]] = {}
    blank_rating_count = 0
    move_out_row_count = 0

    try:
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=False)
    except (BadZipFile, ET.ParseError, KeyError, IndexError, ValueError, OSError, InvalidFileException) as exc:
        raise WorkbookError("Workbook XML is malformed or unreadable", status=422, field="file") from exc
    try:
        sheet_names = list(wb.sheetnames)
        if workbook_format == "auto":
            if "Units" in sheet_names:
                resolved_format = "portfolio"
            elif "Move-in" in sheet_names:
                resolved_format = "move_in_baseline"
            else:
                errors.append(
                    _error(
                        sheet_names[0] if sheet_names else "",
                        "missing_sheet",
                        "Expected either a 'Move-in' sheet or 'Units' + 'Move-in' sheets",
                    )
                )
                return _build_preview_payload(
                    workbook_format="move_in_baseline",
                    source_sha256=source_sha,
                    filename=safe_name,
                    sheet_names=sheet_names,
                    tenancy_mappings=[],
                    unit_count=0,
                    move_in_row_count=0,
                    move_out_row_count=0,
                    blank_rating_count=0,
                    ignored_sheets=[],
                    errors=errors,
                    warnings=warnings,
                    preview_rows=[],
                ), {}
        else:
            resolved_format = workbook_format

        if resolved_format == "move_in_baseline":
            if include_move_out:
                raise WorkbookError(
                    "include_move_out is only supported for portfolio workbooks",
                    field="include_move_out",
                )
            if not valid_opaque_id(unit_id):
                raise WorkbookError("unit_id must be a valid opaque ID", field="unit_id")
            if not valid_opaque_id(tenancy_id):
                raise WorkbookError("tenancy_id must be a valid opaque ID", field="tenancy_id")
            for name in sheet_names:
                if name not in BASELINE_ALLOWED_SHEETS:
                    errors.append(
                        _error(name, "unexpected_sheet", f"Unexpected sheet {name!r} for move-in baseline workbook")
                    )
            if "Move-in" not in sheet_names:
                errors.append(_error("Move-in", "missing_sheet", "Required sheet 'Move-in' is missing"))
            else:
                if "Move-out" in sheet_names:
                    ignored_sheets.append("Move-out")
                    warnings.append(
                        _error(
                            "Move-out",
                            "sheet_ignored",
                            "Move-out sheet ignored so baseline import never prefills move-out answers",
                        )
                    )
                if "Read first" in sheet_names:
                    ignored_sheets.append("Read first")
                col_map, data_rows = _read_sheet_rows(wb["Move-in"], "Move-in", BASELINE_COLUMNS, errors)
                items: list[dict[str, Any]] = []
                seen_items: set[str] = set()
                if col_map is not None:
                    for row_num, cells in data_rows:
                        item_id = _parse_id_cell(_cell_at(cells, col_map["Item"]), "Move-in", row_num, "Item", errors)
                        room = _parse_text_cell(_cell_at(cells, col_map["Room"]), "Move-in", row_num, "Room", errors, required=True)
                        name = _parse_text_cell(_cell_at(cells, col_map["What to check"]), "Move-in", row_num, "What to check", errors, required=True)
                        age = _parse_text_cell(_cell_at(cells, col_map["Age at move-in"]), "Move-in", row_num, "Age at move-in", errors, required=False)
                        rating_ok, rating = _parse_rating_cell(_cell_at(cells, col_map["Rating (1 to 5)"]), "Move-in", row_num, "Rating (1 to 5)", errors)
                        note = _parse_text_cell(_cell_at(cells, col_map["Note"]), "Move-in", row_num, "Note", errors, required=False)
                        if item_id is not None:
                            if item_id in seen_items:
                                errors.append(_error("Move-in", "duplicate_item_id", f"Duplicate item ID {item_id!r}", row=row_num, column="Item"))
                            else:
                                seen_items.add(item_id)
                        if rating_ok and rating is None:
                            blank_rating_count += 1
                            if not note:
                                warnings.append(
                                    _error(
                                        "Move-in",
                                        "blank_rating_without_note",
                                        "Blank rating has no explanatory note",
                                        row=row_num,
                                        column="Note",
                                    )
                                )
                        record = {
                            "itemId": item_id,
                            "room": room,
                            "name": name,
                            "ageAtMoveIn": age or None,
                            "rating": rating,
                            "note": note,
                        }
                        items.append(record)
                        if len(preview_rows) < MAX_PREVIEW_ROWS:
                            preview_rows.append({"unitId": unit_id, **record})
                    if not data_rows:
                        errors.append(_error("Move-in", "empty_sheet", "Move-in sheet must contain at least one checklist item"))
                parsed_units[unit_id] = {
                    "unitId": unit_id,
                    "tenancyId": tenancy_id,
                    "building": None,
                    "unit": None,
                    "moveInDate": None,
                    "moveOutDate": None,
                    "stage": None,
                    "items": items,
                }
        else:
            if tenancy_map is not None:
                if not isinstance(tenancy_map, Mapping):
                    raise WorkbookError("tenancy_map must be a mapping of unitId to tenancyId", field="tenancy_map")
                for key, value in tenancy_map.items():
                    if not valid_opaque_id(key) or not valid_opaque_id(value):
                        raise WorkbookError("tenancy_map entries must use opaque unit and tenancy IDs", field="tenancy_map")
            for name in sheet_names:
                if name not in PORTFOLIO_ALLOWED_SHEETS:
                    errors.append(
                        _error(name, "unexpected_sheet", f"Unexpected sheet {name!r} for portfolio workbook")
                    )
            for req_sheet in ("Units", "Move-in"):
                if req_sheet not in sheet_names:
                    errors.append(_error(req_sheet, "missing_sheet", f"Required sheet {req_sheet!r} is missing"))
            units_meta: dict[str, dict[str, Any]] = {}
            seen_tenancies: dict[str, str] = {}
            if "Units" in sheet_names:
                u_cols, u_rows = _read_sheet_rows(wb["Units"], "Units", PORTFOLIO_UNIT_COLUMNS, errors)
                if u_cols is not None:
                    if not u_rows:
                        errors.append(_error("Units", "empty_sheet", "Units sheet must contain at least one unit"))
                    for row_num, cells in u_rows:
                        uid = _parse_id_cell(_cell_at(cells, u_cols["Unit ID"]), "Units", row_num, "Unit ID", errors)
                        building = _parse_text_cell(_cell_at(cells, u_cols["Building"]), "Units", row_num, "Building", errors, required=True)
                        unit_num = _parse_text_cell(_cell_at(cells, u_cols["Unit"]), "Units", row_num, "Unit", errors, required=True)
                        move_in = _parse_date_cell(_cell_at(cells, u_cols["Move-in"]), "Units", row_num, "Move-in", errors, required=True)
                        move_out = _parse_date_cell(_cell_at(cells, u_cols["Move-out"]), "Units", row_num, "Move-out", errors, required=False)
                        stage = _parse_text_cell(_cell_at(cells, u_cols["Stage"]), "Units", row_num, "Stage", errors, required=True)
                        if move_in and move_out and move_out <= move_in:
                            errors.append(
                                _error("Units", "invalid_date_order", "Move-out date must be after Move-in date", row=row_num, column="Move-out")
                            )
                        if uid is None:
                            continue
                        if uid in units_meta:
                            errors.append(_error("Units", "duplicate_unit_id", f"Duplicate Unit ID {uid!r}", row=row_num, column="Unit ID"))
                            continue
                        mapped_tenancy = tenancy_map.get(uid) if tenancy_map is not None else None
                        if tenancy_map is not None and mapped_tenancy is None:
                            errors.append(
                                _error("Units", "unmapped_tenancy", f"No tenancy mapping supplied for Unit ID {uid!r}", row=row_num, column="Unit ID")
                            )
                        elif mapped_tenancy is not None:
                            prev_uid = seen_tenancies.get(mapped_tenancy)
                            if prev_uid is not None:
                                errors.append(
                                    _error(
                                        "Units",
                                        "duplicate_tenancy_mapping",
                                        f"Tenancy {mapped_tenancy!r} is mapped to both {prev_uid!r} and {uid!r}",
                                        row=row_num,
                                        column="Unit ID",
                                    )
                                )
                            else:
                                seen_tenancies[mapped_tenancy] = uid
                        units_meta[uid] = {
                            "unitId": uid,
                            "tenancyId": mapped_tenancy,
                            "building": building,
                            "unit": unit_num,
                            "moveInDate": move_in,
                            "moveOutDate": move_out,
                            "stage": stage,
                            "items": [],
                        }
            move_in_index: dict[tuple[str, str], dict[str, Any]] = {}
            if "Move-in" in sheet_names:
                mi_cols, mi_rows = _read_sheet_rows(wb["Move-in"], "Move-in", PORTFOLIO_MOVE_IN_COLUMNS, errors)
                if mi_cols is not None:
                    for row_num, cells in mi_rows:
                        uid = _parse_id_cell(_cell_at(cells, mi_cols["Unit ID"]), "Move-in", row_num, "Unit ID", errors)
                        item_id = _parse_id_cell(_cell_at(cells, mi_cols["Item"]), "Move-in", row_num, "Item", errors)
                        room = _parse_text_cell(_cell_at(cells, mi_cols["Room"]), "Move-in", row_num, "Room", errors, required=True)
                        name = _parse_text_cell(_cell_at(cells, mi_cols["What to check"]), "Move-in", row_num, "What to check", errors, required=True)
                        age = _parse_text_cell(_cell_at(cells, mi_cols["Age at move-in"]), "Move-in", row_num, "Age at move-in", errors, required=False)
                        rating_ok, rating = _parse_rating_cell(_cell_at(cells, mi_cols["Rating (1 to 5)"]), "Move-in", row_num, "Rating (1 to 5)", errors)
                        note = _parse_text_cell(_cell_at(cells, mi_cols["Note"]), "Move-in", row_num, "Note", errors, required=False)
                        if uid is not None and uid not in units_meta:
                            errors.append(_error("Move-in", "unknown_unit_id", f"Unit ID {uid!r} is missing from Units sheet", row=row_num, column="Unit ID"))
                        if uid is not None and item_id is not None:
                            pair = (uid, item_id)
                            if pair in move_in_index:
                                errors.append(_error("Move-in", "duplicate_item_id", f"Duplicate item ID {item_id!r} for unit {uid!r}", row=row_num, column="Item"))
                                continue
                        if rating_ok and rating is None:
                            blank_rating_count += 1
                            if not note:
                                warnings.append(
                                    _error(
                                        "Move-in",
                                        "blank_rating_without_note",
                                        "Blank rating has no explanatory note",
                                        row=row_num,
                                        column="Note",
                                    )
                                )
                        record = {
                            "itemId": item_id,
                            "room": room,
                            "name": name,
                            "ageAtMoveIn": age or None,
                            "rating": rating,
                            "note": note,
                        }
                        if uid is not None and item_id is not None:
                            move_in_index[(uid, item_id)] = record
                        if uid is not None and uid in units_meta:
                            units_meta[uid]["items"].append(record)
                        if len(preview_rows) < MAX_PREVIEW_ROWS:
                            preview_rows.append({"unitId": uid, **record})
            if "Move-out" in sheet_names:
                if not include_move_out:
                    ignored_sheets.append("Move-out")
                    warnings.append(
                        _error(
                            "Move-out",
                            "sheet_ignored",
                            "Move-out sheet ignored unless include_move_out is explicitly enabled",
                        )
                    )
                else:
                    mo_cols, mo_rows = _read_sheet_rows(wb["Move-out"], "Move-out", PORTFOLIO_MOVE_OUT_COLUMNS, errors)
                    seen_mo: set[tuple[str, str]] = set()
                    if mo_cols is not None:
                        for row_num, cells in mo_rows:
                            uid = _parse_id_cell(_cell_at(cells, mo_cols["Unit ID"]), "Move-out", row_num, "Unit ID", errors)
                            item_id = _parse_id_cell(_cell_at(cells, mo_cols["Item"]), "Move-out", row_num, "Item", errors)
                            room = _parse_text_cell(_cell_at(cells, mo_cols["Room"]), "Move-out", row_num, "Room", errors, required=True)
                            name = _parse_text_cell(_cell_at(cells, mo_cols["What to check"]), "Move-out", row_num, "What to check", errors, required=True)
                            rating_ok, rating = _parse_rating_cell(_cell_at(cells, mo_cols["Rating (1 to 5)"]), "Move-out", row_num, "Rating (1 to 5)", errors)
                            note = _parse_text_cell(_cell_at(cells, mo_cols["Note"]), "Move-out", row_num, "Note", errors, required=False)
                            if uid is not None and uid not in units_meta:
                                errors.append(_error("Move-out", "unknown_unit_id", f"Unit ID {uid!r} is missing from Units sheet", row=row_num, column="Unit ID"))
                            if uid is not None and item_id is not None:
                                pair = (uid, item_id)
                                if pair in seen_mo:
                                    errors.append(_error("Move-out", "duplicate_item_id", f"Duplicate Move-out item ID {item_id!r} for unit {uid!r}", row=row_num, column="Item"))
                                    continue
                                seen_mo.add(pair)
                                baseline_item = move_in_index.get(pair)
                                if baseline_item is None:
                                    errors.append(_error("Move-out", "missing_baseline_item", f"No matching Move-in item {item_id!r} for unit {uid!r}", row=row_num, column="Item"))
                                else:
                                    if baseline_item["room"] != room:
                                        errors.append(_error("Move-out", "room_mismatch", f"Room {room!r} does not match Move-in room {baseline_item['room']!r}", row=row_num, column="Room"))
                                    if baseline_item["name"] != name:
                                        errors.append(_error("Move-out", "name_mismatch", f"What to check {name!r} does not match Move-in {baseline_item['name']!r}", row=row_num, column="What to check"))
                                    baseline_item["moveOut"] = {"rating": rating, "note": note}
                            if rating_ok and rating is None:
                                blank_rating_count += 1
                            move_out_row_count += 1
            parsed_units = units_meta
    except WorkbookError:
        raise
    except (BadZipFile, ET.ParseError, KeyError, IndexError, ValueError, OSError, InvalidFileException) as exc:
        raise WorkbookError("Workbook XML is malformed or unreadable", status=422, field="file") from exc
    finally:
        wb.close()

    tenancy_mappings: list[dict[str, Any]] = []
    move_in_row_count = sum(len(entry["items"]) for entry in parsed_units.values())
    has_parse_errors = bool(errors)
    for uid, entry in parsed_units.items():
        content_sha = _canonical_hash(
            {
                "unitId": uid,
                "tenancyId": entry["tenancyId"],
                "building": entry["building"],
                "unit": entry["unit"],
                "stage": entry["stage"],
                "moveInDate": entry["moveInDate"],
                "moveOutDate": entry["moveOutDate"],
                "items": entry["items"],
            }
        )
        entry["contentSha256"] = content_sha
        mapping_status = "new"
        existing_id: str | None = None
        if not has_parse_errors and db is not None and entry["tenancyId"] is not None:
            mapping_status, existing_id = _lookup_existing_import(
                db,
                content_sha256=content_sha,
                tenancy_id=entry["tenancyId"],
                kind="move_in",
            )
            if mapping_status == "conflict":
                errors.append(
                    _error(
                        "Move-in",
                        "existing_baseline",
                        f"Tenancy {entry['tenancyId']!r} already has an existing baseline ({existing_id}); refusing to overwrite",
                        column="Unit ID" if resolved_format == "portfolio" else None,
                    )
                )
        tenancy_mappings.append(
            {
                "unitId": uid,
                "tenancyId": entry["tenancyId"],
                "status": mapping_status,
                "existingImportId": existing_id,
                "itemCount": len(entry["items"]),
                "contentSha256": content_sha,
            }
        )

    payload = _build_preview_payload(
        workbook_format=resolved_format,
        source_sha256=source_sha,
        filename=safe_name,
        sheet_names=sheet_names,
        tenancy_mappings=tenancy_mappings,
        unit_count=len(parsed_units),
        move_in_row_count=move_in_row_count,
        move_out_row_count=move_out_row_count,
        blank_rating_count=blank_rating_count,
        ignored_sheets=ignored_sheets,
        errors=errors,
        warnings=warnings,
        preview_rows=preview_rows,
    )
    return payload, parsed_units


def _build_preview_payload(
    *,
    workbook_format: str,
    source_sha256: str,
    filename: str | None,
    sheet_names: list[str],
    tenancy_mappings: list[dict[str, Any]],
    unit_count: int,
    move_in_row_count: int,
    move_out_row_count: int,
    blank_rating_count: int,
    ignored_sheets: list[str],
    errors: list[dict[str, Any]],
    warnings: list[dict[str, Any]],
    preview_rows: list[dict[str, Any]],
) -> dict[str, Any]:
    if errors:
        status = "conflict" if any(err["code"] == "existing_baseline" for err in errors) else "invalid"
    elif tenancy_mappings and all(item["status"] == "duplicate" for item in tenancy_mappings):
        status = "duplicate"
    else:
        status = "ready"
    content_sha = (
        _canonical_hash(
            [(m["unitId"], m["tenancyId"], m["contentSha256"]) for m in tenancy_mappings]
        )
        if not errors and tenancy_mappings
        else None
    )
    return {
        "valid": not errors,
        "status": status,
        "workbookFormat": workbook_format,
        "sourceSha256": source_sha256,
        "contentSha256": content_sha,
        "filename": filename,
        "sheetNames": sheet_names,
        "tenancyMappings": tenancy_mappings,
        "summary": {
            "unitCount": unit_count,
            "moveInRowCount": move_in_row_count,
            "moveOutRowCount": move_out_row_count,
            "blankRatingCount": blank_rating_count,
            "ignoredSheets": ignored_sheets,
            "errorCount": len(errors),
            "warningCount": len(warnings),
        },
        "errors": errors,
        "warnings": warnings,
        "previewRows": preview_rows,
    }


def preview_import(
    data: bytes,
    *,
    db: sqlite3.Connection | None = None,
    workbook_format: str = "auto",
    filename: str | None = None,
    unit_id: str | None = None,
    tenancy_id: str | None = None,
    tenancy_map: Mapping[str, str] | None = None,
    include_move_out: bool = False,
) -> dict[str, Any]:
    """Validate an uploaded XLSX workbook and return row-level preview feedback."""
    payload, _ = _analyze_import(
        data,
        db=db,
        workbook_format=workbook_format,
        filename=filename,
        unit_id=unit_id,
        tenancy_id=tenancy_id,
        tenancy_map=tenancy_map,
        include_move_out=include_move_out,
    )
    return payload


def commit_import(
    db: sqlite3.Connection,
    data: bytes,
    *,
    workbook_format: str = "auto",
    filename: str | None = None,
    unit_id: str | None = None,
    tenancy_id: str | None = None,
    tenancy_map: Mapping[str, str] | None = None,
    include_move_out: bool = False,
) -> dict[str, Any]:
    """Atomically commit a validated workbook import while deduplicating repeats."""
    if not _table_exists(db, "workbook_imports"):
        raise WorkbookError("workbook_imports table is not initialized", status=500)
    with _write_transaction(db):
        preview, parsed_units = _analyze_import(
            data,
            db=db,
            workbook_format=workbook_format,
            filename=filename,
            unit_id=unit_id,
            tenancy_id=tenancy_id,
            tenancy_map=tenancy_map,
            include_move_out=include_move_out,
        )
        if preview["workbookFormat"] == "portfolio" and tenancy_map is None:
            raise WorkbookError(
                "tenancy_map is required before committing a portfolio workbook",
                status=422,
                field="tenancy_map",
            )
        if not preview["valid"]:
            status = 409 if preview["status"] == "conflict" else 422
            raise WorkbookError(
                "Workbook validation failed; nothing was imported",
                status=status,
                errors=preview["errors"],
            )
        if not parsed_units:
            raise WorkbookError("Workbook contains no units to import", status=422)

        source_sha = preview["sourceSha256"]
        safe_name = preview["filename"]
        resolved_format = preview["workbookFormat"]
        created_count = 0
        duplicate_count = 0
        imports: list[dict[str, Any]] = []

        for mapping in preview["tenancyMappings"]:
            uid = mapping["unitId"]
            tid = mapping["tenancyId"]
            entry = parsed_units[uid]
            content_sha = entry["contentSha256"]
            if mapping["status"] == "duplicate":
                duplicate_count += 1
                imports.append(
                    {
                        "importId": mapping["existingImportId"],
                        "unitId": uid,
                        "tenancyId": tid,
                        "duplicate": True,
                        "created": False,
                        "rowCount": len(entry["items"]),
                    }
                )
                continue
            import_id = f"imp-{sha256(f'{source_sha}:{tid}:move_in'.encode('utf-8')).hexdigest()[:16]}"
            db.execute(
                """
                INSERT INTO workbook_imports (
                    import_id, source_sha256, content_sha256, unit_id, tenancy_id,
                    kind, workbook_format, filename, row_count, items_json
                ) VALUES (?, ?, ?, ?, ?, 'move_in', ?, ?, ?, ?)
                """,
                (
                    import_id,
                    source_sha,
                    content_sha,
                    uid,
                    tid,
                    resolved_format,
                    safe_name,
                    len(entry["items"]),
                    json.dumps(entry["items"], ensure_ascii=False),
                ),
            )
            created_count += 1
            imports.append(
                {
                    "importId": import_id,
                    "unitId": uid,
                    "tenancyId": tid,
                    "duplicate": False,
                    "created": True,
                    "rowCount": len(entry["items"]),
                }
            )

        return {
            "status": "duplicate" if created_count == 0 else "imported",
            "duplicate": created_count == 0,
            "workbookFormat": resolved_format,
            "sourceSha256": source_sha,
            "filename": safe_name,
            "createdCount": created_count,
            "duplicateCount": duplicate_count,
            "ignoredSheets": preview["summary"]["ignoredSheets"],
            "warnings": preview["warnings"],
            "imports": imports,
        }


def get_import(db: sqlite3.Connection, import_id: str) -> dict[str, Any]:
    """Return one committed workbook import receipt with parsed baseline items."""
    if not valid_opaque_id(import_id):
        raise WorkbookError("import_id must be a valid opaque ID", field="import_id")
    cols = (
        "import_id",
        "source_sha256",
        "content_sha256",
        "unit_id",
        "tenancy_id",
        "kind",
        "workbook_format",
        "filename",
        "row_count",
        "items_json",
        "imported_at",
    )
    row = db.execute(
        f"SELECT {', '.join(cols)} FROM workbook_imports WHERE import_id = ?",
        (import_id,),
    ).fetchone()
    if row is None:
        raise WorkbookError("Workbook import not found", status=404, field="import_id")
    data = _row_to_mapping(row, cols)
    return {
        "importId": data["import_id"],
        "sourceSha256": data["source_sha256"],
        "contentSha256": data["content_sha256"],
        "unitId": data["unit_id"],
        "tenancyId": data["tenancy_id"],
        "kind": data["kind"],
        "workbookFormat": data["workbook_format"],
        "filename": data["filename"],
        "rowCount": data["row_count"],
        "items": json.loads(data["items_json"]),
        "importedAt": data["imported_at"],
    }


def list_imports(
    db: sqlite3.Connection,
    *,
    unit_id: str | None = None,
    tenancy_id: str | None = None,
) -> list[dict[str, Any]]:
    """List durable workbook imports with optional unit or tenancy filters."""
    clauses: list[str] = []
    params: list[Any] = []
    if unit_id is not None:
        if not valid_opaque_id(unit_id):
            raise WorkbookError("unit_id must be a valid opaque ID", field="unit_id")
        clauses.append("unit_id = ?")
        params.append(unit_id)
    if tenancy_id is not None:
        if not valid_opaque_id(tenancy_id):
            raise WorkbookError("tenancy_id must be a valid opaque ID", field="tenancy_id")
        clauses.append("tenancy_id = ?")
        params.append(tenancy_id)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    cols = (
        "import_id",
        "source_sha256",
        "content_sha256",
        "unit_id",
        "tenancy_id",
        "kind",
        "workbook_format",
        "filename",
        "row_count",
        "imported_at",
    )
    rows = db.execute(
        f"SELECT {', '.join(cols)} FROM workbook_imports {where} ORDER BY imported_at, import_id",
        params,
    ).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        data = _row_to_mapping(row, cols)
        result.append(
            {
                "importId": data["import_id"],
                "sourceSha256": data["source_sha256"],
                "contentSha256": data["content_sha256"],
                "unitId": data["unit_id"],
                "tenancyId": data["tenancy_id"],
                "kind": data["kind"],
                "workbookFormat": data["workbook_format"],
                "filename": data["filename"],
                "rowCount": data["row_count"],
                "importedAt": data["imported_at"],
            }
        )
    return result


def _parse_utc_timestamp(value: Any, *, field: str = "completedAt") -> datetime:
    if not isinstance(value, str) or not value:
        raise WorkbookError(f"{field} must be an ISO UTC timestamp string", field=field)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise WorkbookError(f"{field} must be a valid ISO UTC timestamp", field=field) from exc
    if parsed.tzinfo is None:
        raise WorkbookError(f"{field} must include a timezone offset or Z", field=field)
    return parsed.astimezone(timezone.utc).replace(tzinfo=None)


def _write_cell(ws: Any, row_idx: int, col_idx: int, value: Any, *, is_header: bool = False) -> None:
    cell = ws.cell(row=row_idx, column=col_idx)
    if value is None:
        cell.value = None
    elif type(value) is int:
        cell.value = value
    elif isinstance(value, bool):
        cell.value = "Yes" if value else "No"
    else:
        cell.value = sanitize_excel_text(value)
    if is_header:
        cell.font = _HEADER_FONT
        cell.fill = _HEADER_FILL
    cell.alignment = _CELL_ALIGN


def _populate_sheet(ws: Any, headers: Sequence[str], rows: Iterable[Sequence[Any]]) -> None:
    widths = [len(str(h)) for h in headers]
    for col_idx, header in enumerate(headers, start=1):
        _write_cell(ws, 1, col_idx, header, is_header=True)
    row_count = 1
    for row_idx, values in enumerate(rows, start=2):
        row_count = row_idx
        for col_idx, value in enumerate(values, start=1):
            _write_cell(ws, row_idx, col_idx, value)
            if value is not None:
                length = len(str(value))
                if length > widths[col_idx - 1]:
                    widths[col_idx - 1] = length
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{row_count}"
    for col_idx, width in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(col_idx)].width = min(54, max(12, width + 3))


def _save_workbook_bytes(wb: Workbook, *, title: str, timestamp: str, timestamp_field: str = "completedAt") -> bytes:
    stamp = _parse_utc_timestamp(timestamp, field=timestamp_field)
    wb.properties.title = sanitize_excel_text(title)
    wb.properties.creator = "Inspection app"
    wb.properties.lastModifiedBy = "Inspection app"
    wb.properties.created = stamp
    wb.properties.modified = stamp
    raw_buffer = io.BytesIO()
    wb.save(raw_buffer)
    raw_buffer.seek(0)
    # Normalize ZIP member timestamps from wall-clock localtime to the
    # workbook's UTC stamp so retries and self-heal produce identical bytes.
    zip_year = min(max(stamp.year, 1980), 2107)
    zip_time = (zip_year, stamp.month, stamp.day, stamp.hour, stamp.minute, stamp.second - (stamp.second % 2))
    out_buffer = io.BytesIO()
    with ZipFile(raw_buffer, "r") as src, ZipFile(out_buffer, "w") as dst:
        for member in src.infolist():
            fixed = ZipInfo(filename=member.filename, date_time=zip_time)
            fixed.compress_type = member.compress_type
            fixed.external_attr = member.external_attr
            dst.writestr(fixed, src.read(member.filename))
    return out_buffer.getvalue()


def _validate_snapshot(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(snapshot, Mapping):
        raise WorkbookError("Inspection snapshot must be a mapping")
    completion_date = snapshot.get("completionDate")
    reporting_month = snapshot.get("reportingMonth")
    if not valid_iso_date(completion_date):
        raise WorkbookError("completionDate must be a valid ISO YYYY-MM-DD date", field="completionDate")
    if not valid_month(reporting_month) or completion_date[:7] != reporting_month:
        raise WorkbookError(
            "reportingMonth must match completionDate YYYY-MM",
            field="reportingMonth",
        )
    inspection_id = snapshot.get("inspectionId")
    event_id = snapshot.get("completionEventId")
    unit_id = snapshot.get("unitId")
    tenancy_id = snapshot.get("tenancyId")
    for field_name, val in (
        ("inspectionId", inspection_id),
        ("completionEventId", event_id),
        ("unitId", unit_id),
        ("tenancyId", tenancy_id),
    ):
        if not valid_opaque_id(val):
            raise WorkbookError(f"{field_name} must be a valid opaque ID", field=field_name)
    kind = snapshot.get("kind")
    if kind not in KINDS:
        raise WorkbookError("kind must be 'move_in' or 'move_out'", field="kind")
    baseline_id = snapshot.get("baselineId")
    if kind == "move_in":
        if baseline_id is not None:
            raise WorkbookError("move_in snapshot cannot have a baselineId", field="baselineId")
    else:
        if not valid_opaque_id(baseline_id) or baseline_id == inspection_id:
            raise WorkbookError("move_out snapshot requires a distinct opaque baselineId", field="baselineId")
    work_order_id = snapshot.get("workOrderId")
    if work_order_id is not None and not valid_opaque_id(work_order_id):
        raise WorkbookError("workOrderId must be null or a valid opaque ID", field="workOrderId")
    work_order_status = snapshot.get("workOrderStatus")
    if work_order_status is not None and not isinstance(work_order_status, str):
        raise WorkbookError("workOrderStatus must be null or a string", field="workOrderStatus")
    work_order_priority = snapshot.get("workOrderPriority")
    if work_order_priority is not None and work_order_priority not in ("Normal", "Urgent"):
        raise WorkbookError("workOrderPriority must be 'Normal', 'Urgent', or null", field="workOrderPriority")
    for meta_field in ("building", "unit"):
        val = snapshot.get(meta_field)
        if val is not None and not isinstance(val, str):
            raise WorkbookError(f"{meta_field} must be null or a string", field=meta_field)
    completed_at = snapshot.get("completedAt")
    if completed_at is None:
        completed_at = f"{completion_date}T00:00:00Z"
    else:
        _parse_utc_timestamp(completed_at, field="completedAt")
    revision = snapshot.get("confirmedRevision")
    if type(revision) is not int or revision <= 0:
        raise WorkbookError("confirmedRevision must be a positive integer", field="confirmedRevision")

    raw_items = snapshot.get("items")
    if not isinstance(raw_items, Sequence) or isinstance(raw_items, (str, bytes)):
        raise WorkbookError("items must be a sequence", field="items")

    normalized_items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    counts = {"worse": 0, "better": 0, "same": 0, "uncomparable": 0}
    for item in raw_items:
        if not isinstance(item, Mapping):
            raise WorkbookError("Each item must be a mapping", field="items")
        item_id = item.get("itemId")
        if not valid_opaque_id(item_id) or item_id in seen_ids:
            raise WorkbookError(f"Invalid or duplicate itemId {item_id!r}", field="items")
        seen_ids.add(item_id)
        for text_field in ("room", "name", "ageAtMoveIn", "beforeNote", "afterNote", "lineId", "repairAction", "repairSource"):
            t_val = item.get(text_field)
            if t_val is not None and not isinstance(t_val, str):
                raise WorkbookError(f"{text_field} must be null or a string", field=text_field)
        obs_date = item.get("observationDate")
        if obs_date is not None and not valid_iso_date(obs_date):
            raise WorkbookError("observationDate must be null or an ISO YYYY-MM-DD date", field="observationDate")
        selected = item.get("selectedForRepair", False)
        if not isinstance(selected, bool):
            raise WorkbookError("selectedForRepair must be a boolean", field="selectedForRepair")
        repair_action = item.get("repairAction")
        if repair_action is not None and repair_action not in ("repair", "replace"):
            raise WorkbookError("repairAction must be 'repair', 'replace', or null", field="repairAction")
        repair_source = item.get("repairSource")
        if repair_source is not None and repair_source not in ("manual", "suggestion"):
            raise WorkbookError("repairSource must be 'manual', 'suggestion', or null", field="repairSource")
        before_rating = item.get("beforeRating")
        after_rating = item.get("afterRating")
        for r_name, r_val in (("beforeRating", before_rating), ("afterRating", after_rating)):
            if r_val is not None and (type(r_val) is not int or not 1 <= r_val <= 5):
                raise WorkbookError(f"{r_name} must be null or integer 1-5", field=r_name)
        if kind == "move_in" and before_rating is not None:
            raise WorkbookError("move_in item cannot have a beforeRating", field="beforeRating")
        estimate_cents = item.get("estimateCents")
        if estimate_cents is not None and (type(estimate_cents) is not int or estimate_cents < 0):
            raise WorkbookError("estimateCents must be null or a non-negative integer", field="estimateCents")
        if not selected and any(
            val is not None for val in (item.get("lineId"), repair_action, repair_source, estimate_cents)
        ):
            raise WorkbookError(
                f"Unselected item {item_id!r} cannot carry work order line fields",
                field="selectedForRepair",
            )
        computed_change = compare_ratings(before_rating, after_rating) if kind == "move_out" else None
        supplied_change = item.get("change")
        if supplied_change is not None and supplied_change != computed_change:
            raise WorkbookError(
                f"change {supplied_change!r} disagrees with ratings for item {item_id!r}",
                field="change",
            )
        final_label = item.get("finalLabel")
        if final_label is not None:
            if final_label not in LABELS:
                raise WorkbookError(f"Invalid finalLabel {final_label!r}", field="finalLabel")
            if kind != "move_out" or computed_change != "worse":
                raise WorkbookError(
                    f"Only a move-out decline may have a finalLabel (item {item_id!r})",
                    field="finalLabel",
                )
        media_count = item.get("mediaCount", 0)
        if type(media_count) is not int or media_count < 0:
            raise WorkbookError("mediaCount must be a non-negative integer", field="mediaCount")
        if computed_change is not None:
            counts[computed_change] += 1
        normalized_items.append(
            {
                "itemId": item_id,
                "room": item.get("room") or "",
                "name": item.get("name") or "",
                "ageAtMoveIn": item.get("ageAtMoveIn"),
                "beforeRating": before_rating,
                "beforeNote": item.get("beforeNote") or "",
                "afterRating": after_rating,
                "afterNote": item.get("afterNote") or "",
                "change": computed_change,
                "finalLabel": final_label,
                "observationDate": obs_date,
                "mediaCount": media_count,
                "selectedForRepair": selected,
                "lineId": item.get("lineId"),
                "repairAction": repair_action,
                "repairSource": repair_source,
                "estimateCents": estimate_cents,
            }
        )

    repairs = [row for row in normalized_items if row["selectedForRepair"]]
    if repairs and work_order_id is None:
        raise WorkbookError(
            "Selected repair lines require a workOrderId",
            field="workOrderId",
        )
    priced_repairs = [row for row in repairs if row["estimateCents"] is not None]
    unpriced_count = len(repairs) - len(priced_repairs)
    total_estimate_cents = (
        sum(row["estimateCents"] for row in priced_repairs) if priced_repairs else None
    )

    return {
        "completionEventId": event_id,
        "inspectionId": inspection_id,
        "unitId": unit_id,
        "building": snapshot.get("building") or "",
        "unit": snapshot.get("unit") or "",
        "tenancyId": tenancy_id,
        "kind": kind,
        "baselineId": snapshot.get("baselineId"),
        "confirmedRevision": revision,
        "completionDate": completion_date,
        "reportingMonth": reporting_month,
        "completedAt": completed_at,
        "workOrderId": work_order_id,
        "workOrderStatus": work_order_status,
        "workOrderPriority": work_order_priority,
        "counts": counts,
        "items": normalized_items,
        "repairs": repairs,
        "pricedRepairCount": len(priced_repairs),
        "unpricedRepairCount": unpriced_count,
        "totalEstimateCents": total_estimate_cents,
    }


def build_completion_workbook_bytes(snapshot: Mapping[str, Any]) -> bytes:
    """Build a formula-safe XLSX workbook for one completed inspection."""
    data = _validate_snapshot(snapshot)
    wb = Workbook()

    summary_ws = wb.active
    summary_ws.title = "Summary"
    summary_rows = [
        ("Completion Event ID", data["completionEventId"]),
        ("Inspection ID", data["inspectionId"]),
        ("Unit ID", data["unitId"]),
        ("Building", data["building"] or None),
        ("Unit", data["unit"] or None),
        ("Tenancy ID", data["tenancyId"]),
        ("Inspection Kind", data["kind"]),
        ("Baseline ID", data["baselineId"]),
        ("Confirmed Revision", data["confirmedRevision"]),
        ("Completion Date", data["completionDate"]),
        ("Reporting Month", data["reportingMonth"]),
        ("Completed At (UTC)", data["completedAt"]),
        ("Total Items", len(data["items"])),
        ("Worse", data["counts"]["worse"]),
        ("Better", data["counts"]["better"]),
        ("Same", data["counts"]["same"]),
        ("Can't compare", data["counts"]["uncomparable"]),
        ("Selected Repairs", len(data["repairs"])),
        ("Work Order ID", data["workOrderId"]),
        ("Work Order Status", data["workOrderStatus"]),
        ("Work Order Priority", data["workOrderPriority"]),
        ("Priced Repair Lines", data["pricedRepairCount"]),
        ("Unpriced Repair Lines", data["unpricedRepairCount"]),
        ("Total Priced Estimates (CAD cents)", data["totalEstimateCents"]),
    ]
    _populate_sheet(summary_ws, ("Field", "Value"), summary_rows)

    items_ws = wb.create_sheet("Items")
    item_headers = (
        "Item ID",
        "Room",
        "What to check",
        "Age at move-in",
        "Move-in rating",
        "Move-in note",
        "Current rating",
        "Current note",
        "Change",
        "Final label",
        "Observation date",
        "Media count",
        "Selected for repair",
        "Repair action",
        "Estimate (CAD cents)",
    )
    item_rows = [
        (
            row["itemId"],
            row["room"],
            row["name"],
            row["ageAtMoveIn"],
            row["beforeRating"],
            row["beforeNote"],
            row["afterRating"],
            row["afterNote"],
            CHANGE_DISPLAY[row["change"]] if row["change"] is not None else None,
            LABEL_DISPLAY[row["finalLabel"]] if row["finalLabel"] is not None else None,
            row["observationDate"],
            row["mediaCount"],
            "Yes" if row["selectedForRepair"] else "No",
            row["repairAction"],
            row["estimateCents"],
        )
        for row in data["items"]
    ]
    _populate_sheet(items_ws, item_headers, item_rows)

    repairs_ws = wb.create_sheet("Repairs")
    repair_headers = (
        "Line ID",
        "Item ID",
        "Room",
        "What to check",
        "Action",
        "Source",
        "Move-in rating",
        "Current rating",
        "Final label",
        "Note",
        "Estimate (CAD cents)",
        "Work order status",
    )
    repair_rows = [
        (
            row["lineId"],
            row["itemId"],
            row["room"],
            row["name"],
            row["repairAction"],
            row["repairSource"],
            row["beforeRating"],
            row["afterRating"],
            LABEL_DISPLAY[row["finalLabel"]] if row["finalLabel"] is not None else None,
            row["afterNote"],
            row["estimateCents"],
            data["workOrderStatus"],
        )
        for row in data["repairs"]
    ]
    _populate_sheet(repairs_ws, repair_headers, repair_rows)

    return _save_workbook_bytes(
        wb,
        title=f"Inspection completion {data['inspectionId']}",
        timestamp=data["completedAt"],
    )


def build_monthly_rollup_bytes(
    reporting_month: str,
    snapshots: Sequence[Mapping[str, Any]],
    *,
    source_revision: int = 1,
    generated_at: str | None = None,
) -> bytes:
    """Build a formula-safe monthly roll-up XLSX strictly scoped to reporting_month."""
    if not valid_month(reporting_month):
        raise WorkbookError("reporting_month must be YYYY-MM", field="reporting_month")
    if type(source_revision) is not int or source_revision <= 0:
        raise WorkbookError("source_revision must be a positive integer", field="source_revision")

    validated: list[dict[str, Any]] = []
    seen_inspections: set[str] = set()
    seen_events: set[str] = set()
    for raw in snapshots:
        entry = _validate_snapshot(raw)
        if entry["reportingMonth"] != reporting_month:
            raise WorkbookError(
                f"Inspection {entry['inspectionId']!r} belongs to {entry['reportingMonth']}, not {reporting_month}",
                field="reporting_month",
            )
        if entry["inspectionId"] in seen_inspections:
            raise WorkbookError(
                f"Duplicate inspection {entry['inspectionId']!r} in monthly roll-up",
                field="snapshots",
            )
        if entry["completionEventId"] in seen_events:
            raise WorkbookError(
                f"Duplicate completion event {entry['completionEventId']!r} in monthly roll-up",
                field="snapshots",
            )
        seen_inspections.add(entry["inspectionId"])
        seen_events.add(entry["completionEventId"])
        validated.append(entry)

    validated.sort(
        key=lambda row: (row["completionDate"], row["building"], row["unit"], row["inspectionId"])
    )
    stamp = generated_at if generated_at is not None else (
        max(row["completedAt"] for row in validated)
        if validated
        else f"{reporting_month}-01T00:00:00Z"
    )
    _parse_utc_timestamp(stamp, field="generated_at")

    total_worse = sum(r["counts"]["worse"] for r in validated)
    total_better = sum(r["counts"]["better"] for r in validated)
    total_same = sum(r["counts"]["same"] for r in validated)
    total_uncomparable = sum(r["counts"]["uncomparable"] for r in validated)
    total_priced = sum(r["pricedRepairCount"] for r in validated)
    total_unpriced = sum(r["unpricedRepairCount"] for r in validated)
    total_estimate_cents = (
        sum(r["totalEstimateCents"] for r in validated if r["totalEstimateCents"] is not None)
        if total_priced > 0
        else None
    )

    wb = Workbook()
    summary_ws = wb.active
    summary_ws.title = "Monthly Summary"
    summary_rows = [
        ("Reporting Month", reporting_month),
        ("Source Revision", source_revision),
        ("Generated At (UTC)", stamp),
        ("Completed Inspections", len(validated)),
        ("Move-in Inspections", sum(1 for r in validated if r["kind"] == "move_in")),
        ("Move-out Inspections", sum(1 for r in validated if r["kind"] == "move_out")),
        ("Total Items Reviewed", sum(len(r["items"]) for r in validated)),
        ("Total Worse", total_worse),
        ("Total Better", total_better),
        ("Total Same", total_same),
        ("Total Can't compare", total_uncomparable),
        ("Inspections With Work Order", sum(1 for r in validated if r["workOrderId"] is not None)),
        ("Total Repair Lines", sum(len(r["repairs"]) for r in validated)),
        ("Priced Repair Lines", total_priced),
        ("Unpriced Repair Lines", total_unpriced),
        ("Total Priced Estimates (CAD cents)", total_estimate_cents),
    ]
    _populate_sheet(summary_ws, ("Metric", "Value"), summary_rows)

    inspections_ws = wb.create_sheet("Inspections")
    inspection_headers = (
        "Completion Event ID",
        "Inspection ID",
        "Completion Date",
        "Building",
        "Unit",
        "Unit ID",
        "Tenancy ID",
        "Kind",
        "Confirmed Revision",
        "Total Items",
        "Worse",
        "Better",
        "Same",
        "Can't compare",
        "Work Order ID",
        "Work Order Status",
        "Repair Lines",
        "Priced Estimates (CAD cents)",
    )
    inspection_rows = [
        (
            r["completionEventId"],
            r["inspectionId"],
            r["completionDate"],
            r["building"] or None,
            r["unit"] or None,
            r["unitId"],
            r["tenancyId"],
            r["kind"],
            r["confirmedRevision"],
            len(r["items"]),
            r["counts"]["worse"],
            r["counts"]["better"],
            r["counts"]["same"],
            r["counts"]["uncomparable"],
            r["workOrderId"],
            r["workOrderStatus"],
            len(r["repairs"]),
            r["totalEstimateCents"],
        )
        for r in validated
    ]
    _populate_sheet(inspections_ws, inspection_headers, inspection_rows)

    repairs_ws = wb.create_sheet("Repairs")
    repair_headers = (
        "Completion Date",
        "Building",
        "Unit",
        "Unit ID",
        "Inspection ID",
        "Work Order ID",
        "Line ID",
        "Item ID",
        "Room",
        "What to check",
        "Action",
        "Source",
        "Move-in rating",
        "Current rating",
        "Final label",
        "Note",
        "Estimate (CAD cents)",
        "Work order status",
    )
    repair_rows = [
        (
            r["completionDate"],
            r["building"] or None,
            r["unit"] or None,
            r["unitId"],
            r["inspectionId"],
            r["workOrderId"],
            line["lineId"],
            line["itemId"],
            line["room"],
            line["name"],
            line["repairAction"],
            line["repairSource"],
            line["beforeRating"],
            line["afterRating"],
            LABEL_DISPLAY[line["finalLabel"]] if line["finalLabel"] is not None else None,
            line["afterNote"],
            line["estimateCents"],
            r["workOrderStatus"],
        )
        for r in validated
        for line in r["repairs"]
    ]
    _populate_sheet(repairs_ws, repair_headers, repair_rows)

    return _save_workbook_bytes(
        wb,
        title=f"Monthly inspection roll-up {reporting_month}",
        timestamp=stamp,
        timestamp_field="generated_at",
    )
