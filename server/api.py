"""Local fictional-data API. Run with python -m server.api from the repo root."""

from contextlib import closing
import json
from pathlib import Path
import sqlite3
from urllib.parse import quote, unquote
from uuid import uuid4

from flask import Flask, Response, abort, request, url_for
from werkzeug.exceptions import HTTPException

from server import inspections, media, report, suggestions
from server.compare import ComparisonError, compare_inspections
from server.seed import DATABASE, ROOT, seed


WEB_ORIGINS = {"http://localhost:8081", "http://127.0.0.1:8081"}
OWNER_FIELDS = {"unitId", "tenancyId", "inspectionId"}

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


def _unit(db, unit_id):
    if not isinstance(unit_id, str) or not unit_id or unit_id == "portfolio":
        abort(422, "Invalid unitId")
    row = db.execute("SELECT body FROM demo WHERE key = ?", (unit_id,)).fetchone()
    if not row:
        abort(404, "Unit not found")
    unit = json.loads(row[0])
    # S0 has one stay per unit. Match M1/M2 even when capture starts offline.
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
    return unit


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


def _upload_metadata(db):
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

    day = unit["moveInDate" if kind == "move_in" else "moveOutDate"]
    if not day or meta.get("observationDate") != day:
        abort(422, "Expected the inspection date for this evidence")
    item_ids = meta.get("itemIds")
    allowed = {item["itemId"] for item in items if item["room"] == meta.get("room")}
    if (not isinstance(item_ids, list) or not item_ids
            or not all(isinstance(key, str) and key in allowed for key in item_ids)):
        abort(422, "Expected checklist items in the specified room")
    return meta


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


def _suggest(db, inspection_id, payload):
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


def create_app(database=DATABASE, *, storage_root=None):
    app = Flask(__name__, static_folder=None)
    database = Path(database)
    storage_root = storage_root or database.parent / "media"
    app.config["MAX_CONTENT_LENGTH"] = max(media.DEFAULT_MAX_PHOTO_BYTES, media.DEFAULT_MAX_VOICE_BYTES)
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
    def suggestion_error(error):
        return {"error": str(error)}, error.status

    @app.errorhandler(ComparisonError)
    @app.errorhandler(media.MediaError)
    @app.errorhandler(report.ReportError)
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
            if request.method == "OPTIONS" and "Allow" in response.headers:
                response.headers["Access-Control-Allow-Methods"] = response.headers["Allow"]
                response.headers["Access-Control-Allow-Headers"] = "Content-Type, X-Media-Metadata"
        return response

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

    @app.put("/v1/inspections/<inspection_id>")
    def save(inspection_id):
        payload = _body()
        with connect() as db:
            source = _source(db, inspection_id, payload)
            _verify_edits(db, inspection_id, payload)
            return inspections.save_draft(db, inspection_id, payload, source=source)

    @app.get("/v1/inspections/<inspection_id>")
    def load(inspection_id):
        revision = request.args.get("revision")
        if revision is not None:
            if len(revision) > 19 or not revision.isascii() or not revision.isdecimal():
                abort(422, "Invalid saved revision")
            revision = int(revision)
        with connect() as db:
            return inspections.get_draft(db, inspection_id, revision)

    @app.get("/v1/inspections/<inspection_id>/comparison")
    def comparison(inspection_id):
        with connect() as db:
            return _comparison(db, inspection_id)

    @app.post("/v1/inspections/<inspection_id>/suggestions")
    def suggest(inspection_id):
        with connect() as db:
            return _suggest(db, inspection_id, _body())

    @app.put("/v1/media/<media_id>")
    def upload(media_id):
        if request.mimetype.startswith("image/"):
            request.max_content_length = media.DEFAULT_MAX_PHOTO_BYTES
        with connect() as db:
            meta = _upload_metadata(db)
            return media.store_media(
                db, media_id, request.get_data(cache=False), content_type=request.content_type,
                owner=meta["owner"], checksum=meta.get("checksum"), room=meta["room"],
                observation_date=meta["observationDate"], captured_at=meta.get("capturedAt"),
                item_ids=meta["itemIds"], storage_root=storage_root,
            )

    @app.get("/v1/media/<media_id>")
    def retrieve(media_id):
        owner = {key: request.args.get(key) for key in OWNER_FIELDS}
        with connect() as db:
            receipt, data = media.retrieve_media(db, media_id, owner=owner, storage_root=storage_root)
        return Response(data, content_type=receipt["contentType"])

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

    return app


if __name__ == "__main__":
    create_app().run(host="127.0.0.1", port=8000)
