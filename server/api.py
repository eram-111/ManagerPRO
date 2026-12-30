"""Local fictional-data API. Run with python -m server.api from the repo root."""

from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
from urllib.parse import quote, unquote
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from dotenv import load_dotenv
from flask import Flask, Response, abort, request, url_for
from werkzeug.exceptions import HTTPException

from server import (
    contractors,
    inspections,
    jobs,
    mail,
    media,
    orders,
    replies,
    report,
    room_ai,
    suggestions,
    sync,
    tasks,
    workbooks,
)
from server.compare import ComparisonError, compare_inspections
from server.seed import DATABASE, ROOT, seed


WEB_ORIGINS = {"http://localhost:8081", "http://127.0.0.1:8081"}
OWNER_FIELDS = {"unitId", "tenancyId", "inspectionId"}
WORKBOOK_META_FIELDS = {
    "workbookFormat",
    "filename",
    "unitId",
    "tenancyId",
    "tenancyMap",
    "includeMoveOut",
}
MEDIA_DELETE_FIELDS = {"operationId", "mediaId", "owner", "reason"}
XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

# Keep the model's responses and immutable downloads separate from both the
# disposable demo index and the manager's B1 observations.
API_SCHEMA = """
CREATE TABLE IF NOT EXISTS label_results (
    id INTEGER PRIMARY KEY,
    inspection_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    suggestion_json TEXT,
    FOREIGN KEY (inspection_id, revision) REFERENCES inspection_revisions
);
CREATE INDEX IF NOT EXISTS label_history ON label_results(inspection_id, revision);
CREATE TABLE IF NOT EXISTS inspection_reports (
    report_id TEXT PRIMARY KEY NOT NULL,
    inspection_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    filename TEXT NOT NULL,
    html BLOB NOT NULL,
    FOREIGN KEY (inspection_id, revision) REFERENCES inspection_revisions
);
"""


def _unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate field")
    return fields


def _object(raw):
    try:
        data = json.loads(raw, object_pairs_hook=_unique_fields)
        # Reject nonfinite numbers and isolated surrogates before SQLite or a model call.
        json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
    except (ValueError, RecursionError):
        abort(422, "Expected valid JSON with unique fields")
    if not isinstance(data, dict):
        abort(422, "Expected a JSON object")
    return data


def _body():
    if not request.is_json:
        abort(415, "Expected application/json")
    return _object(request.get_data(cache=False))


def _optional_body():
    raw = request.get_data(cache=False)
    if not raw or not raw.strip():
        return {}
    if not request.is_json:
        abort(415, "Expected application/json")
    return _object(raw)


def _query_bool(name, *, default=False):
    raw = request.args.get(name)
    if raw is None or raw == "":
        return default
    lowered = raw.strip().lower()
    if lowered in ("1", "true", "yes"):
        return True
    if lowered in ("0", "false", "no"):
        return False
    abort(422, f"Invalid boolean query parameter: {name}")


def _query_nonneg_int(name, *, default=0, aliases=()):
    raw = request.args.get(name)
    if raw is None:
        for alias in aliases:
            raw = request.args.get(alias)
            if raw is not None:
                break
    if raw is None or raw == "":
        return default
    if len(raw) > 19 or not raw.isascii() or not raw.isdecimal():
        abort(422, f"Invalid integer query parameter: {name}")
    return int(raw)


def _query_optional_str(name):
    raw = request.args.get(name)
    if raw is None or raw == "":
        return None
    return raw


def _overlay_move_dates(db, unit):
    """Overlay rescheduled move dates from durable P7 task_events without changing IDs."""
    rows = db.execute("""
        SELECT body FROM task_events WHERE cursor IN (
            SELECT MAX(cursor) FROM task_events WHERE unit_id = ? GROUP BY task_id
        ) ORDER BY cursor
    """, (unit["unitId"],)).fetchall()
    for (raw_body,) in rows:
        task = json.loads(raw_body)
        if task.get("kind") == "Move-in" and task.get("due"):
            unit["moveInDate"] = task["due"]
        elif task.get("kind") == "Move-out" and task.get("due"):
            unit["moveOutDate"] = task["due"]


def _unit(db, unit_id):
    if not isinstance(unit_id, str) or not unit_id or unit_id == "portfolio":
        abort(422, "Invalid unitId")
    row = db.execute("SELECT body FROM demo WHERE key = ?", (unit_id,)).fetchone()
    if not row:
        abort(404, "Unit not found")
    unit = json.loads(row[0])
    # S0 has one stay per unit. Match M1/M2 even when capture starts offline.
    # Derive stable tenancy/baseline/inspection IDs from the original move-in date
    # before overlaying rescheduled move dates from P7 task_events.
    stay = f"{quote(unit_id, safe='')}:{unit['moveInDate']}"
    arrival = f"move_in:{stay}"
    unit.update(tenancyId=f"stay:{stay}", baselineId=arrival if unit["items"] else None,
                inspectionId=None, inspectionKind=None)
    for task in unit["tasks"]:
        if task["status"] != "Open":
            continue
        if task["kind"] == "Move-out":
            unit.update(inspectionKind="move_out",
                        inspectionId=f"move_out:{stay}:{quote(task['taskId'], safe='')}")
            break
        if task["kind"] == "Move-in":
            unit.update(inspectionKind="move_in", inspectionId=arrival)
            # The portfolio generator uses this same checklist. Never copy
            # sample ages, ratings or notes into a future tenancy.
            template = json.loads((ROOT / "shared/move-in.json").read_text(encoding="utf-8"))
            unit["checklist"] = [{key: item[key] for key in ("itemId", "room", "name")}
                                 for item in template["items"]]
            break
    _overlay_move_dates(db, unit)
    return unit


def _move_task_id(db, unit_id, kind):
    target_kind = "Move-in" if kind == "move_in" else "Move-out"
    row = db.execute("SELECT body FROM demo WHERE key = ?", (unit_id,)).fetchone()
    if not row:
        return None
    unit = json.loads(row[0])
    for task in unit.get("tasks", []):
        if task.get("status") == "Open" and task.get("kind") == target_kind:
            return task.get("taskId")
    return None


def _is_task_closed(db, task_id):
    if not task_id:
        return False
    row = db.execute(
        "SELECT body FROM task_events WHERE task_id = ? ORDER BY revision DESC LIMIT 1",
        (task_id,),
    ).fetchone()
    if not row:
        return False
    return json.loads(row[0]).get("status") in tasks.CLOSED


def _existing(db, inspection_id):
    try:
        return inspections.get_draft(db, inspection_id)
    except inspections.DraftError as exc:
        if exc.status != 404:
            raise
        return None


def _source(db, inspection_id, payload):
    # Leave replays, edits and revision conflicts to B1's frozen snapshot.
    if payload.get("revision") != 0 or _existing(db, inspection_id):
        return None
    unit = _unit(db, payload.get("unitId"))
    if not unit["inspectionKind"]:
        abort(422, "No open inspection for this unit")
    task_id = _move_task_id(db, unit["unitId"], unit["inspectionKind"])
    if _is_task_closed(db, task_id):
        abort(409, "Open inspection task is already completed")
    if inspection_id.startswith(("move_in:", "move_out:")) and inspection_id != unit["inspectionId"]:
        abort(422, "Inspection ID does not match the open task")
    return {"unitId": unit["unitId"], "tenancyId": unit["tenancyId"],
            "baselineId": unit["baselineId"], "kind": unit["inspectionKind"],
            "items": unit.get("checklist", unit["items"])}


def _verify_edits(db, inspection_id, payload):
    edits = payload.get("observations")
    if not isinstance(edits, list):
        return  # B1 validates the draft shape.
    owner = {key: payload.get(key) for key in OWNER_FIELDS}
    for edit in edits:
        if not isinstance(edit, dict):
            continue
        # SQLite length() stops at NUL, including in the D2 reason constraint.
        if isinstance(edit.get("note"), str) and "\x00" in edit["note"]:
            abort(422, "Notes cannot contain NUL characters")
        if edit.get("mediaIds"):
            receipts = media.verify_item_media(
                db, inspection_id=inspection_id, item_id=edit.get("itemId"), media_ids=edit["mediaIds"],
            )
            if any(receipt["owner"] != owner for receipt in receipts):
                abort(403, "Media owner does not match the draft")


def _upload_metadata(db, media_id):
    try:
        meta = _object(unquote(request.headers.get("X-Media-Metadata", ""), errors="strict"))
    except UnicodeError:
        abort(422, "Invalid X-Media-Metadata encoding")
    if meta.keys() - {"owner", "room", "itemIds", "observationDate", "capturedAt", "checksum"}:
        abort(422, "Unknown media metadata field")
    owner = meta.get("owner")
    if (not isinstance(owner, dict) or owner.keys() != OWNER_FIELDS
            or not all(isinstance(value, str) and value for value in owner.values())):
        abort(422, "Expected unitId, tenancyId and inspectionId in owner")
    unit = _unit(db, owner["unitId"])
    if unit["tenancyId"] != owner["tenancyId"]:
        abort(403, "Wrong media tenancy")

    inspection_id = owner["inspectionId"]
    draft = _existing(db, inspection_id)
    if draft:
        if any(owner[key] != draft[key] for key in OWNER_FIELDS):
            abort(403, "Wrong media inspection")
        items, kind = draft["checklist"], draft["kind"]
    elif inspection_id == unit["baselineId"]:
        items, kind = unit["items"], "move_in"
    elif inspection_id == unit["inspectionId"]:
        # M2 can upload evidence before the first B1 save.
        items, kind = unit.get("checklist", unit["items"]), unit["inspectionKind"]
    else:
        abort(403, "Unknown media inspection for this unit")

    # Overlay rescheduled move dates while keeping exact post-reschedule retries idempotent.
    day = unit["moveInDate" if kind == "move_in" else "moveOutDate"]
    existing_date = None
    existing_row = db.execute(
        """
        SELECT owner_unit_id, owner_tenancy_id, owner_inspection_id, observation_date
        FROM media_objects WHERE media_id = ?
        """,
        (media_id,),
    ).fetchone()
    if (existing_row is not None
            and existing_row[:3] == (owner["unitId"], owner["tenancyId"], owner["inspectionId"])):
        existing_date = existing_row[3]
    obs_date = meta.get("observationDate")
    if not day or (obs_date != day and not (existing_date is not None and obs_date == existing_date)):
        abort(422, "Expected the inspection date for this evidence")
    item_ids = meta.get("itemIds")
    allowed = {item["itemId"] for item in items if item["room"] == meta.get("room")}
    if (not isinstance(item_ids, list) or not item_ids
            or not all(isinstance(key, str) and key in allowed for key in item_ids)):
        abort(422, "Expected checklist items in the specified room")
    return meta


def _safe_unlink_media(storage_root, object_key):
    if not object_key:
        return
    try:
        root = Path(storage_root).resolve()
        candidate = root / object_key
        if candidate.is_symlink():
            return
        resolved = candidate.resolve()
        resolved.relative_to(root)
        if resolved.is_file():
            resolved.unlink()
    except (OSError, ValueError):
        pass


def _labels(db, draft):
    # An abstention supersedes earlier advice for that item. B2 flags any
    # advice from an older revision as stale, even after a manual correction.
    rows = db.execute("""
        SELECT item_id, suggestion_json FROM label_results WHERE id IN (
            SELECT MAX(id) FROM label_results
            WHERE inspection_id = ? AND revision <= ? GROUP BY item_id
        )
    """, (draft["inspectionId"], draft["revision"]))
    return {key: json.loads(value) for key, value in rows if value is not None}


def _comparison(db, inspection_id):
    draft = inspections.get_draft(db, inspection_id)
    if draft["baselineId"]:
        owner = {"unitId": draft["unitId"], "tenancyId": draft["tenancyId"],
                 "inspectionId": draft["baselineId"]}
        items = {item["itemId"]: item for item in draft["checklist"]}
        for receipt in media.list_media(db, inspection_id=draft["baselineId"]):
            if receipt["owner"] == owner:
                for key in receipt["itemIds"]:
                    if key in items and receipt["mediaId"] not in items[key]["mediaIds"]:
                        items[key]["mediaIds"].append(receipt["mediaId"])
    result = compare_inspections(draft["checklist"], draft["observations"],
                                 suggestions=_labels(db, draft), current_revision=draft["revision"])
    return {"inspectionId": inspection_id, "revision": draft["revision"],
            "step": draft["step"], **result}


def _suggest_labels(db, inspection_id, payload):
    # No read or write transaction may span inference. B3 reloads after the
    # provider returns. Close the last race with a revision check under lock.
    result = suggestions.suggest_labels(inspection_id, payload,
                                        load_comparison=lambda key: _comparison(db, key))
    by_item = {entry["itemId"]: json.dumps(entry) for entry in result["suggestions"]}
    with db:
        db.execute("BEGIN IMMEDIATE")
        if inspections.get_draft(db, inspection_id)["revision"] != result["revision"]:
            abort(409, "Inspection changed. Reload before requesting suggestions.")
        db.executemany("""
            INSERT INTO label_results (inspection_id, revision, item_id, suggestion_json)
            VALUES (?, ?, ?, ?)
        """, [(inspection_id, result["revision"], key, by_item.get(key)) for key in payload["itemIds"]])
    return result


def _create_report(db, inspection_id, payload, storage_root):
    if (payload.keys() != {"revision", "observationDate"}
            or type(payload["revision"]) is not int or payload["revision"] < 1
            or not isinstance(payload["observationDate"], str)):
        abort(422, "Expected a saved revision and observationDate")
    with db:
        db.execute("BEGIN IMMEDIATE")
        draft = inspections.require_ready(db, inspection_id, payload["revision"])
        if draft["step"] == "capture":
            abort(409, "Save Review before requesting a report")
        unit = _unit(db, draft["unitId"])
        if unit["tenancyId"] != draft["tenancyId"]:
            abort(409, "The unit record no longer matches this tenancy")
        result = report.generate_report_from_db(
            db, inspection_id, revision=draft["revision"], report_id=uuid4().hex,
            property_name=unit["building"], unit=unit["unit"], move_in_date=unit["moveInDate"],
            move_out_date=unit["moveOutDate"], observation_date=payload["observationDate"],
            suggestions=_labels(db, draft), storage_root=storage_root,
            require_reviewed=True, require_all_rated=True,
        )
        db.execute("""
            INSERT INTO inspection_reports (report_id, inspection_id, revision, filename, html)
            VALUES (?, ?, ?, ?, ?)
        """, (result["reportId"], inspection_id, draft["revision"],
              result["filename"], result.pop("html").encode()))
    result["downloadPath"] = url_for("download", inspection_id=inspection_id,
                                     report_id=result["reportId"])
    return result


def _workbook_upload_options():
    raw_header = request.headers.get("X-Workbook-Metadata")
    if raw_header is not None and raw_header != "":
        try:
            meta = _object(unquote(raw_header, errors="strict"))
        except UnicodeError:
            abort(422, "Invalid X-Workbook-Metadata encoding")
        if meta.keys() - WORKBOOK_META_FIELDS:
            abort(422, "Unknown workbook metadata field")
        workbook_format = meta.get("workbookFormat", "auto")
        filename = meta.get("filename")
        unit_id = meta.get("unitId")
        tenancy_id = meta.get("tenancyId")
        tenancy_map = meta.get("tenancyMap")
        include_move_out = meta.get("includeMoveOut", False)
    else:
        workbook_format = _query_optional_str("workbookFormat") or "auto"
        filename = _query_optional_str("filename")
        unit_id = _query_optional_str("unitId")
        tenancy_id = _query_optional_str("tenancyId")
        tenancy_map = None
        include_move_out = _query_bool("includeMoveOut", default=False)

    if not isinstance(workbook_format, str) or not workbook_format:
        abort(422, "Invalid workbookFormat")
    if filename is not None and not isinstance(filename, str):
        abort(422, "Invalid filename")
    if unit_id is not None and not isinstance(unit_id, str):
        abort(422, "Invalid unitId")
    if tenancy_id is not None and not isinstance(tenancy_id, str):
        abort(422, "Invalid tenancyId")
    if tenancy_map is not None:
        if (not isinstance(tenancy_map, dict)
                or not all(isinstance(k, str) and isinstance(v, str) for k, v in tenancy_map.items())):
            abort(422, "tenancyMap must map unit IDs to tenancy IDs")
    if type(include_move_out) is not bool:
        abort(422, "includeMoveOut must be a boolean")
    return {
        "workbook_format": workbook_format,
        "filename": filename,
        "unit_id": unit_id,
        "tenancy_id": tenancy_id,
        "tenancy_map": tenancy_map,
        "include_move_out": include_move_out,
    }


def _building_zone_for_unit(db, unit_id, building_zones, default_zone=None):
    if building_zones:
        if unit_id in building_zones:
            return building_zones[unit_id]
        row = db.execute("SELECT body FROM demo WHERE key = ?", (unit_id,)).fetchone()
        if row:
            building = json.loads(row[0]).get("building")
            if building in building_zones:
                return building_zones[building]
    return default_zone


def _local_today_for_unit(db, unit_id, building_zones):
    zone_name = _building_zone_for_unit(db, unit_id, building_zones)
    if not zone_name:
        return None
    try:
        zone = ZoneInfo(zone_name)
    except (TypeError, ValueError, ZoneInfoNotFoundError):
        return None
    return datetime.now(timezone.utc).astimezone(zone).date().isoformat()


def _safe_process_pending_exports(db, export_root):
    try:
        jobs.process_pending_jobs(db, export_root)
    except Exception:
        # Export job failure never rolls back or fails a committed inspection finish.
        pass


def _drain_reply_notifications(db, notifier, *, limit=50):
    if notifier is None:
        return 0
    delivered = 0
    try:
        while delivered < limit and replies.notify_next(db, notify=notifier):
            delivered += 1
    except Exception:
        # Committed reply and unread Inbox event remain durable and retryable after lease expiry.
        pass
    return delivered


def _project(db):
    tasks.project_changes(db, sync=sync, replies=replies)


def _load_settings():
    load_dotenv(ROOT / ".env", override=False, interpolate=False)
    zones = json.loads(os.environ.get("INSPECTION_BUILDING_ZONES") or "{}")
    if not isinstance(zones, dict) or not all(isinstance(zone, str) for zone in zones.values()):
        raise ValueError("INSPECTION_BUILDING_ZONES must map buildings or units to IANA zones")
    for zone in set(zones.values()):
        ZoneInfo(zone)
    return zones


def create_app(
    database=DATABASE,
    *,
    storage_root=None,
    export_root=None,
    mail_transport=None,
    mail_model=None,
    reply_verifier=None,
    reply_notifier=None,
    room_provider=None,
    room_transcriber=None,
    building_zones=None,
    auto_process_exports=True,
):
    # Isolated databases (including tests) never inherit provider settings from a checkout file.
    if database == DATABASE:
        configured_zones = _load_settings()
        if building_zones is None:
            building_zones = configured_zones
    app = Flask(__name__, static_folder=None)
    database = Path(database)
    storage_root = Path(storage_root) if storage_root is not None else database.parent / "media"
    export_root = Path(export_root) if export_root is not None else database.parent / "exports"
    app.config["MAX_CONTENT_LENGTH"] = max(
        media.DEFAULT_MAX_PHOTO_BYTES,
        media.DEFAULT_MAX_VOICE_BYTES,
        workbooks.MAX_WORKBOOK_BYTES,
    )
    if not database.exists():
        seed(database)

    def connect():
        db = sqlite3.connect(database)
        db.execute("PRAGMA foreign_keys = ON")
        return closing(db)

    with connect() as db:
        inspections.initialize(db)
        media.initialize(db)
        db.executescript(API_SCHEMA)
        orders.initialize(db)
        contractors.initialize(db)
        contractors.seed_from_demo(db)
        mail.initialize(db)
        replies.initialize(db)
        sync.initialize(db)
        portfolio_row = db.execute("SELECT body FROM demo WHERE key = 'portfolio'").fetchone()
        portfolio_units = json.loads(portfolio_row[0])["units"] if portfolio_row else []
        tasks.initialize(db, portfolio_units)
        workbooks.initialize(db)
        jobs.initialize(db)
        _project(db)
        jobs.reclaim_stale_running_jobs(db)

    @app.errorhandler(HTTPException)
    def http_error(error):
        response = error.get_response()
        response.set_data(app.json.dumps({"error": error.description}))
        response.mimetype = "application/json"
        return response

    @app.errorhandler(inspections.DraftError)
    def draft_error(error):
        return {"error": str(error), "unresolvedItemIds": error.unresolved_item_ids}, error.status

    @app.errorhandler(suggestions.SuggestionError)
    @app.errorhandler(contractors.ContractorError)
    def message_error(error):
        return {"error": str(error)}, error.status

    @app.errorhandler(ComparisonError)
    @app.errorhandler(media.MediaError)
    @app.errorhandler(report.ReportError)
    @app.errorhandler(orders.OrderError)
    @app.errorhandler(mail.MailError)
    @app.errorhandler(replies.ReplyError)
    @app.errorhandler(room_ai.RoomAIError)
    @app.errorhandler(sync.SyncError)
    @app.errorhandler(tasks.TaskError)
    @app.errorhandler(workbooks.WorkbookError)
    def validation_error(error):
        return error.to_dict(), getattr(error, "status", 422)

    @app.after_request
    def web_demo(response):
        origin = request.headers.get("Origin")
        response.vary.add("Origin")
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "private, no-store"
        if origin in WEB_ORIGINS:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Expose-Headers"] = "Content-Disposition"
            if request.method == "OPTIONS" and "Allow" in response.headers:
                response.headers["Access-Control-Allow-Methods"] = response.headers["Allow"]
                response.headers["Access-Control-Allow-Headers"] = (
                    "Content-Type, X-Media-Metadata, X-Workbook-Metadata"
                )
        return response

    # ------------------------------------------------------------------
    # Starter portfolio & unit inspection metadata
    # ------------------------------------------------------------------

    @app.get("/v1/health")
    def health():
        return {"ok": True, "version": 1}

    @app.get("/v1/portfolio")
    def portfolio():
        with connect() as db:
            body = db.execute("SELECT body FROM demo WHERE key = 'portfolio'").fetchone()[0]
        return Response(body, mimetype="application/json")

    @app.get("/v1/units/<unit_id>")
    def unit(unit_id):
        if unit_id == "portfolio":
            abort(404, "Unit not found")
        with connect() as db:
            return _unit(db, unit_id)

    @app.get("/v1/units/<unit_id>/state")
    def unit_state(unit_id):
        if unit_id == "portfolio":
            abort(404, "Unit not found")
        with connect() as db:
            _unit(db, unit_id)
            _project(db)
            state = orders.get_apartment_state(db, unit_id)
        if state is None:
            return {
                "unitId": unit_id,
                "openWorkOrderId": None,
                "stage": None,
                "lastCompletedInspectionId": None,
                "updatedAt": None,
            }
        return state

    # ------------------------------------------------------------------
    # B1–B4, R1, P1, P5: Inspections, media, suggestions, reports, finish
    # ------------------------------------------------------------------

    @app.put("/v1/inspections/<inspection_id>")
    def save(inspection_id):
        payload = _body()
        with connect() as db:
            source = _source(db, inspection_id, payload)
            # A reset also removes evidence. Detect the missing draft first so
            # the phone can restore its local files before retrying revision 0.
            revision = payload.get("revision")
            if type(revision) is int and revision > 0 and not _existing(db, inspection_id):
                abort(409, "Inspection revision conflict")
            _verify_edits(db, inspection_id, payload)
            saved = inspections.save_draft(db, inspection_id, payload, source=source)
            sync.record_inspection_change(db, saved, operation_id=payload["operationId"])
            return saved

    @app.get("/v1/inspections/<inspection_id>")
    def load(inspection_id):
        revision = request.args.get("revision")
        if revision is not None:
            if len(revision) > 19 or not revision.isascii() or not revision.isdecimal():
                abort(422, "Invalid saved revision")
            revision = int(revision)
        with connect() as db:
            if revision is None:
                draft = _existing(db, inspection_id)
                if draft is None:
                    return {"error": "Inspection revision not found", "code": "missing_draft",
                            "inspectionId": inspection_id, "unresolvedItemIds": []}, 404
                return draft
            return inspections.get_draft(db, inspection_id, revision)

    @app.get("/v1/inspections/<inspection_id>/comparison")
    def comparison(inspection_id):
        with connect() as db:
            return _comparison(db, inspection_id)

    @app.post("/v1/inspections/<inspection_id>/suggestions")
    def suggest(inspection_id):
        payload = _body()
        purpose = payload.get("purpose")
        with connect() as db:
            if purpose == "label":
                return _suggest_labels(db, inspection_id, payload)
            if purpose in ("rating", "repair"):
                return room_ai.suggest_from_room_media(
                    inspection_id,
                    payload,
                    load_snapshot=lambda iid: inspections.get_draft(db, iid),
                    load_media=lambda mid, owner: media.retrieve_media(
                        db, mid, owner=owner, storage_root=storage_root, verify=True
                    ),
                    provider=room_provider,
                    transcriber=room_transcriber,
                )
            abort(422, "Purpose must be 'label', 'rating', or 'repair'")

    @app.post("/v1/inspections/<inspection_id>/finish")
    def finish(inspection_id):
        payload = _body()
        with connect() as db:
            draft = _existing(db, inspection_id)
            if draft is None and payload.get("revision"):
                abort(409, "Inspection revision conflict")
            task_id = _move_task_id(db, draft["unitId"], draft["kind"]) if draft else None
            op_id = payload.get("operationId")
            replaying_op = (
                isinstance(op_id, str)
                and db.execute(
                    "SELECT 1 FROM inspection_completions WHERE operation_id = ?",
                    (op_id,),
                ).fetchone()
                is not None
            )
            default_day = (
                _local_today_for_unit(db, draft["unitId"], building_zones)
                if draft and "completionDate" not in payload and not replaying_op
                else None
            )
            result = orders.finish_inspection(
                db,
                inspection_id,
                payload,
                task_id=task_id,
                completion_date=default_day,
                require_ready_fn=inspections.require_ready,
            )
            _project(db)
            if auto_process_exports:
                _safe_process_pending_exports(db, export_root)
            return result

    @app.get("/v1/inspections/<inspection_id>/completion")
    def completion(inspection_id):
        with connect() as db:
            receipt = orders.get_completion(db, inspection_id)
        if receipt is None:
            abort(404, "Inspection completion not found")
        return receipt

    @app.put("/v1/media/<media_id>")
    def upload(media_id):
        if request.mimetype.startswith("image/"):
            request.max_content_length = media.DEFAULT_MAX_PHOTO_BYTES
        with connect() as db:
            meta = _upload_metadata(db, media_id)
            if sync.get_tombstone(db, "media", media_id) is not None:
                abort(409, "Media ID was deleted; upload replacements under a new mediaId")
            receipt = media.store_media(
                db, media_id, request.get_data(cache=False), content_type=request.content_type,
                owner=meta["owner"], checksum=meta.get("checksum"), room=meta["room"],
                observation_date=meta["observationDate"], captured_at=meta.get("capturedAt"),
                item_ids=meta["itemIds"], storage_root=storage_root,
            )
            sync.record_media_change(db, receipt)
            return receipt

    @app.get("/v1/media/<media_id>")
    def retrieve(media_id):
        owner = {key: request.args.get(key) for key in OWNER_FIELDS}
        with connect() as db:
            receipt, data = media.retrieve_media(db, media_id, owner=owner, storage_root=storage_root)
        return Response(data, content_type=receipt["contentType"])

    @app.delete("/v1/media/<media_id>")
    def delete_media(media_id):
        if not room_ai.is_opaque_id(media_id):
            abort(422, "Invalid mediaId")
        payload = _body()
        if payload.keys() - MEDIA_DELETE_FIELDS:
            abort(422, "Unknown media deletion field")
        op_id = payload.get("operationId")
        if not room_ai.is_opaque_id(op_id):
            abort(422, "Invalid operationId")
        if "mediaId" in payload and payload["mediaId"] != media_id:
            abort(422, "mediaId does not match the path")
        owner = payload.get("owner")
        if (not isinstance(owner, dict) or owner.keys() != OWNER_FIELDS
                or not all(isinstance(v, str) and v for v in owner.values())):
            abort(422, "Expected unitId, tenancyId and inspectionId in owner")
        reason = payload.get("reason")
        if reason is not None and (not isinstance(reason, str) or len(reason) > 512 or "\x00" in reason):
            abort(422, "Invalid reason")

        canonical = {"mediaId": media_id, "owner": owner, "reason": reason}
        deleted_object_key = None

        def _delete(conn):
            nonlocal deleted_object_key
            row = conn.execute(
                """
                SELECT object_key, owner_unit_id, owner_tenancy_id, owner_inspection_id
                FROM media_objects WHERE media_id = ?
                """,
                (media_id,),
            ).fetchone()
            if row is None:
                raise media.MediaError("Media not found", status=404, media_id=media_id)
            if row[1:] != (owner["unitId"], owner["tenancyId"], owner["inspectionId"]):
                raise media.MediaError("Media owner does not match", status=403, media_id=media_id)
            deleted_object_key = row[0]
            conn.execute("DELETE FROM media_links WHERE media_id = ?", (media_id,))
            conn.execute("DELETE FROM media_objects WHERE media_id = ?", (media_id,))
            change = sync.record_media_deletion(
                conn,
                media_id,
                operation_id=op_id,
                unit_id=owner["unitId"],
                inspection_id=owner["inspectionId"],
                revision=1,
                reason=reason,
            )
            body = {"mediaId": media_id, "deleted": True, "revision": 1, "cursor": change["cursor"]}
            return body, 200, change["cursor"]

        with connect() as db:
            body, status, _replayed = sync.execute_idempotent(
                db,
                operation_id=op_id,
                resource_type="media",
                resource_id=media_id,
                request_payload=canonical,
                handler=_delete,
            )
        _safe_unlink_media(storage_root, deleted_object_key)
        return body, status

    @app.post("/v1/inspections/<inspection_id>/reports")
    def export(inspection_id):
        with connect() as db:
            return _create_report(db, inspection_id, _body(), storage_root), 201

    @app.get("/v1/inspections/<inspection_id>/reports/<report_id>")
    def download(inspection_id, report_id):
        with connect() as db:
            row = db.execute("""
                SELECT filename, html FROM inspection_reports WHERE inspection_id = ? AND report_id = ?
            """, (inspection_id, report_id)).fetchone()
        if not row:
            abort(404, "Report not found")
        response = Response(row[1], mimetype="text/html")
        response.headers.set("Content-Disposition", "attachment", filename=row[0])
        return response

    # ------------------------------------------------------------------
    # P1: Work orders
    # ------------------------------------------------------------------

    @app.get("/v1/work-orders")
    def list_work_orders():
        unit_id = _query_optional_str("unitId")
        status_filter = _query_optional_str("status")
        with connect() as db:
            _project(db)
            items = orders.list_work_orders(db, unit_id=unit_id, status=status_filter)
        return {"workOrders": items}

    @app.get("/v1/work-orders/<work_order_id>")
    def get_work_order(work_order_id):
        with connect() as db:
            _project(db)
            order = orders.get_work_order(db, work_order_id)
        if order is None:
            abort(404, "Work order not found")
        return order

    # ------------------------------------------------------------------
    # P2: Contractor directory
    # ------------------------------------------------------------------

    @app.get("/v1/contractors")
    def list_contractors():
        query = request.args.get("q", "")
        trade = _query_optional_str("trade")
        include_deleted = _query_bool("includeDeleted", default=False)
        with connect() as db:
            items = contractors.list_contractors(
                db, query=query, include_deleted=include_deleted, trade=trade
            )
        return {"contractors": items}

    @app.get("/v1/contractors/<contractor_id>")
    def get_contractor(contractor_id):
        include_deleted = _query_bool("includeDeleted", default=False)
        with connect() as db:
            return contractors.get_contractor(db, contractor_id, include_deleted=include_deleted)

    @app.post("/v1/contractors")
    def create_contractor():
        payload = _body()
        with connect() as db:
            created = contractors.create_contractor(db, payload)
            sync.record_contractor_change(db, created, operation_id=payload["operationId"])
            return created, 201

    @app.route("/v1/contractors/<contractor_id>", methods=["PATCH", "PUT"])
    def update_contractor(contractor_id):
        payload = _body()
        with connect() as db:
            updated = contractors.update_contractor(db, contractor_id, payload)
            sync.record_contractor_change(db, updated, operation_id=payload["operationId"])
            return updated

    @app.delete("/v1/contractors/<contractor_id>")
    def delete_contractor(contractor_id):
        payload = _body()
        with connect() as db:
            deleted = contractors.delete_contractor(db, contractor_id, payload)
            sync.record_contractor_change(db, deleted, operation_id=payload["operationId"])
            return deleted

    # ------------------------------------------------------------------
    # P3: Contractor email drafting, sending & reconciliation
    # ------------------------------------------------------------------

    @app.post("/v1/mail/drafts")
    def start_mail_draft():
        payload = _body()
        if "order" in payload or "contractor" in payload:
            abort(422, "Order and contractor details are loaded from trusted server records")
        with connect() as db:
            return mail.start_draft(db, payload, storage_root=storage_root)

    @app.get("/v1/mail/drafts/<draft_id>")
    def get_mail_draft(draft_id):
        with connect() as db:
            return mail.get_draft(db, draft_id, storage_root=storage_root)

    @app.put("/v1/mail/drafts/<draft_id>")
    def save_mail_draft(draft_id):
        payload = _body()
        with connect() as db:
            return mail.save_draft(db, draft_id, payload, storage_root=storage_root)

    @app.post("/v1/mail/drafts/<draft_id>/photos")
    def replace_mail_draft_photo(draft_id):
        payload = _body()
        with connect() as db:
            return mail.replace_draft_photo(db, draft_id, payload, storage_root=storage_root)

    @app.post("/v1/mail/drafts/<draft_id>/ai-draft")
    def ai_mail_draft(draft_id):
        payload = _body()
        with connect() as db:
            return mail.request_ai_draft(
                db, draft_id, payload, model=mail_model, storage_root=storage_root
            )

    @app.post("/v1/mail/drafts/<draft_id>/send")
    def send_mail_draft(draft_id):
        payload = _body()
        # Enforce preview verification at the public HTTP send boundary.
        if "preview" not in payload or not isinstance(payload["preview"], dict):
            return {"error": "Expected preview of the draft being sent", "field": "preview"}, 422
        with connect() as db:
            receipt = mail.send_draft(
                db,
                draft_id,
                payload,
                transport=mail_transport,
                storage_root=storage_root,
            )
            _project(db)
            return receipt

    @app.post("/v1/mail/drafts/<draft_id>/reconcile")
    def reconcile_mail_draft(draft_id):
        payload = _body()
        if set(payload.keys()) != {"sendRequestId"} or not isinstance(payload["sendRequestId"], str):
            abort(422, "Expected sendRequestId")
        with connect() as db:
            receipt = mail.reconcile_send(
                db,
                draft_id,
                payload["sendRequestId"],
                transport=mail_transport,
                storage_root=storage_root,
            )
            _project(db)
            return receipt

    @app.get("/v1/mail/threads")
    def list_mail_threads():
        with connect() as db:
            threads = mail.list_threads(
                db,
                work_order_id=_query_optional_str("workOrderId"),
                unit_id=_query_optional_str("unitId"),
                contractor_id=_query_optional_str("contractorId"),
            )
        return {"threads": threads}

    @app.get("/v1/mail/threads/<thread_id>")
    def get_mail_thread(thread_id):
        with connect() as db:
            return mail.get_thread(db, thread_id)

    # ------------------------------------------------------------------
    # P4: Verified contractor replies, unmatched queue, Inbox & estimates
    # ------------------------------------------------------------------

    @app.post("/v1/replies/webhook")
    def receive_reply_webhook():
        if reply_verifier is None:
            abort(503, "Reply webhook verifier is not configured")
        request.max_content_length = 1_000_000
        raw = request.get_data(cache=False)
        with connect() as db:
            receipt = replies.receive_reply(db, raw, request.headers, verify=reply_verifier)
            _project(db)
            _drain_reply_notifications(db, reply_notifier)
            return receipt

    @app.get("/v1/replies/unmatched")
    def list_unmatched_replies():
        with connect() as db:
            return {"unmatched": replies.list_unmatched(db)}

    @app.post("/v1/replies/unmatched/<provider_id>/retry")
    def retry_unmatched_reply(provider_id):
        with connect() as db:
            receipt = replies.retry_match(db, provider_id)
            _project(db)
            _drain_reply_notifications(db, reply_notifier)
            return receipt

    @app.get("/v1/replies/inbox")
    def list_reply_inbox():
        after_cursor = _query_nonneg_int("after", default=0, aliases=("afterCursor",))
        limit = _query_nonneg_int("limit", default=100)
        with connect() as db:
            items = replies.list_inbox(db, after_cursor=after_cursor, limit=limit)
            read_ids = tasks.read_reply_ids(db)
        return {"items": items, "readReplyIds": read_ids}

    @app.get("/v1/replies/read-ids")
    def list_read_reply_ids():
        with connect() as db:
            return {"replyIds": tasks.read_reply_ids(db)}

    @app.post("/v1/replies/notifications/drain")
    def drain_reply_notifications():
        if reply_notifier is None:
            abort(503, "Reply notification transport is not configured")
        payload = _optional_body()
        if payload.keys() - {"limit"}:
            abort(422, "Unknown notification drain field")
        limit = payload.get("limit", 50)
        if type(limit) is not int or not 1 <= limit <= 500:
            abort(422, "limit must be an integer between 1 and 500")
        delivered = 0
        with connect() as db:
            while delivered < limit and replies.notify_next(db, notify=reply_notifier):
                delivered += 1
        return {"delivered": delivered}

    @app.get("/v1/replies/threads/<thread_id>")
    def get_reply_thread(thread_id):
        with connect() as db:
            return replies.get_thread(db, thread_id)

    @app.post("/v1/replies/threads/<thread_id>/messages/<reply_id>/read")
    def mark_reply_read(thread_id, reply_id):
        with connect() as db:
            replies.mark_read(db, thread_id, reply_id)
        return {"threadId": thread_id, "replyId": reply_id, "unread": False}

    @app.post("/v1/replies/threads/<thread_id>/messages/<reply_id>/analyze")
    def analyze_reply_estimate(thread_id, reply_id):
        with connect() as db:
            return replies.analyze_estimate(db, thread_id, reply_id)

    @app.route("/v1/replies/threads/<thread_id>/estimates", methods=["POST", "PUT"])
    def save_reply_estimates(thread_id):
        payload = _body()
        with connect() as db:
            saved = replies.save_estimates(db, thread_id, payload)
            _project(db)
            return saved

    # ------------------------------------------------------------------
    # P6: Delta sync changes feed
    # ------------------------------------------------------------------

    @app.get("/v1/changes")
    def list_changes():
        params = sync.parse_changes_query(request.args)
        with connect() as db:
            _project(db)
            return sync.list_changes(db, **params)

    # ------------------------------------------------------------------
    # P7: Tasks, history & building-local move reminders
    # ------------------------------------------------------------------

    @app.get("/v1/tasks")
    def list_tasks():
        unit_id = _query_optional_str("unitId")
        if unit_id is not None and not room_ai.is_opaque_id(unit_id):
            abort(422, "Invalid unitId")
        with connect() as db:
            _project(db)
            events = tasks.list_open(db)
        if unit_id is not None:
            events = [event for event in events if event["unitId"] == unit_id]
        return {"tasks": events}

    @app.get("/v1/tasks/history")
    def list_task_history():
        after_cursor = _query_nonneg_int("after", default=0, aliases=("afterCursor",))
        limit = _query_nonneg_int("limit", default=100)
        unit_id = _query_optional_str("unitId")
        with connect() as db:
            _project(db)
            events = tasks.list_history(db, after_cursor=after_cursor, unit_id=unit_id, limit=limit)
        return {"events": events}

    @app.get("/v1/tasks/reminders")
    def get_task_reminders():
        default_zone = _query_optional_str("timeZone")
        with connect() as db:
            _project(db)
            open_events = tasks.list_open(db)
            zones = {}
            for event in open_events:
                if event["task"]["kind"] in tasks.MOVES and event["task"].get("due"):
                    uid = event["unitId"]
                    zone = _building_zone_for_unit(db, uid, building_zones, default_zone)
                    if zone is not None:
                        zones[uid] = zone
            reminders = tasks.reminder_days(db, zones)
        return {"reminders": reminders}

    @app.post("/v1/tasks/reminders")
    def compute_task_reminders():
        payload = _body()
        if set(payload.keys()) != {"zones"} or not isinstance(payload["zones"], dict):
            abort(422, "Expected zones mapping unitId to IANA time zone")
        with connect() as db:
            _project(db)
            reminders = tasks.reminder_days(db, payload["zones"])
        return {"reminders": reminders}

    @app.put("/v1/tasks/<task_id>")
    def save_task(task_id):
        payload = _body()
        with connect() as db:
            return tasks.save_task(db, task_id, payload, sync=sync)

    @app.delete("/v1/tasks/<task_id>")
    def delete_task(task_id):
        payload = _body()
        with connect() as db:
            return tasks.delete_task(db, task_id, payload, sync=sync)

    # ------------------------------------------------------------------
    # P8: Workbook imports & D6 completion / monthly Excel export jobs
    # ------------------------------------------------------------------

    @app.post("/v1/workbooks/imports/preview")
    def preview_workbook_import():
        request.max_content_length = workbooks.MAX_WORKBOOK_BYTES
        options = _workbook_upload_options()
        data = request.get_data(cache=False)
        with connect() as db:
            return workbooks.preview_import(data, db=db, **options)

    @app.post("/v1/workbooks/imports")
    def commit_workbook_import():
        request.max_content_length = workbooks.MAX_WORKBOOK_BYTES
        options = _workbook_upload_options()
        data = request.get_data(cache=False)
        with connect() as db:
            result = workbooks.commit_import(db, data, **options)
        return result, (200 if result.get("duplicate") else 201)

    @app.get("/v1/workbooks/imports")
    def list_workbook_imports():
        with connect() as db:
            items = workbooks.list_imports(
                db,
                unit_id=_query_optional_str("unitId"),
                tenancy_id=_query_optional_str("tenancyId"),
            )
        return {"imports": items}

    @app.get("/v1/workbooks/imports/<import_id>")
    def get_workbook_import(import_id):
        with connect() as db:
            return workbooks.get_import(db, import_id)

    @app.get("/v1/exports/jobs")
    def list_export_jobs():
        with connect() as db:
            items = jobs.list_jobs(
                db,
                reporting_month=_query_optional_str("reportingMonth"),
                job_kind=_query_optional_str("jobKind"),
                status=_query_optional_str("status"),
            )
        return {"jobs": items}

    @app.get("/v1/exports/jobs/<job_key>")
    def get_export_job(job_key):
        with connect() as db:
            return jobs.get_job(db, job_key)

    @app.post("/v1/exports/jobs/run")
    def run_pending_export_jobs():
        payload = _optional_body()
        if payload.keys() - {"limit"}:
            abort(422, "Unknown export runner field")
        limit = payload.get("limit", 50)
        if type(limit) is not int or not 1 <= limit <= 500:
            abort(422, "limit must be an integer between 1 and 500")
        with connect() as db:
            results = jobs.process_pending_jobs(db, export_root, limit=limit)
        return {"results": results}

    @app.post("/v1/exports/jobs/<job_key>/run")
    def run_single_export_job(job_key):
        with connect() as db:
            return jobs.process_job(db, job_key, export_root)

    @app.post("/v1/exports/jobs/<job_key>/retry")
    def retry_export_job(job_key):
        with connect() as db:
            return jobs.retry_failed_job(db, job_key)

    @app.post("/v1/exports/jobs/reclaim")
    def reclaim_export_jobs():
        payload = _optional_body()
        if payload.keys() - {"olderThanSeconds"}:
            abort(422, "Unknown reclaim field")
        older_than = payload.get("olderThanSeconds", 300)
        if type(older_than) is not int or older_than < 0:
            abort(422, "olderThanSeconds must be a non-negative integer")
        with connect() as db:
            reclaimed = jobs.reclaim_stale_running_jobs(db, older_than_seconds=older_than)
        return {"reclaimed": reclaimed}

    @app.get("/v1/exports/artifacts")
    def list_export_artifacts():
        job_key = _query_optional_str("jobKey")
        include_superseded = _query_bool("includeSuperseded", default=False)
        with connect() as db:
            artifacts = jobs.list_artifacts(
                db, job_key=job_key, include_superseded=include_superseded
            )
        for artifact in artifacts:
            artifact["downloadPath"] = url_for(
                "download_export_artifact", output_key=artifact["outputKey"]
            )
        return {"artifacts": artifacts}

    @app.get("/v1/exports/artifacts/<output_key>")
    def download_export_artifact(output_key):
        with connect() as db:
            meta, content = jobs.read_artifact_bytes(db, output_key, export_root)
        response = Response(content, mimetype=XLSX_MIME)
        response.headers.set("Content-Disposition", "attachment", filename=meta["filename"])
        return response

    return app


if __name__ == "__main__":
    app = create_app()
    app.run(host=os.environ.get("INSPECTION_HOST") or "127.0.0.1",
            port=int(os.environ.get("INSPECTION_PORT") or "8000"), load_dotenv=False)
