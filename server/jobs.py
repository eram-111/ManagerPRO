"""Durable SQLite export job worker for D6 completion and monthly XLSX workbooks.

Matches ``origin/work/P1`` (``server/orders.py``) schema verbatim:
- ``export_jobs`` keyed by ``job_key`` (``completion:<eventId>`` / ``monthly:<YYYY-MM>``)
  with nullable ``inspection_id`` for monthly roll-ups.
- ``inspection_completions`` as the durable completion ledger.
- ``work_orders`` (including ``priority`` / ``due_date``) and ``work_order_lines``
  (keyed by ``position`` with ``media_ids_json`` and nullable ``estimate_cents``).

Draft saves never enqueue or produce exports. Retries are idempotent and return
the same artifact without duplicating files; concurrent monthly updates guard
against stale worker commits using ``source_revision``.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
from tempfile import NamedTemporaryFile
from typing import Any
from uuid import uuid4

from server.workbooks import (
    WORKBOOK_CONTENT_TYPE,
    WorkbookError,
    build_completion_workbook_bytes,
    build_monthly_rollup_bytes,
    compare_ratings,
    valid_iso_date,
    valid_month,
    valid_opaque_id,
)

JOB_KINDS = ("completion_workbook", "monthly_rollup")
JOB_STATUSES = ("pending", "running", "completed", "failed")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS export_jobs (
    job_key TEXT PRIMARY KEY NOT NULL,
    job_kind TEXT NOT NULL CHECK (job_kind IN ('completion_workbook', 'monthly_rollup')),
    inspection_id TEXT,
    completion_event_id TEXT,
    reporting_month TEXT NOT NULL CHECK (
        length(reporting_month) = 7
        AND reporting_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
    ),
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    source_revision INTEGER NOT NULL DEFAULT 1 CHECK (source_revision > 0),
    output_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS export_artifacts (
    output_key TEXT PRIMARY KEY NOT NULL,
    job_key TEXT NOT NULL,
    job_kind TEXT NOT NULL CHECK (job_kind IN ('completion_workbook', 'monthly_rollup')),
    source_revision INTEGER NOT NULL CHECK (source_revision > 0),
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    sha256 TEXT NOT NULL,
    superseded INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0, 1)),
    created_at TEXT NOT NULL,
    UNIQUE (job_key, source_revision)
);

CREATE TABLE IF NOT EXISTS export_job_runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    job_key TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt > 0),
    source_revision INTEGER NOT NULL CHECK (source_revision > 0),
    status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'reclaimed')),
    output_key TEXT,
    error_message TEXT,
    finished_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_export_jobs_month_kind
    ON export_jobs (reporting_month, job_kind, status);
CREATE INDEX IF NOT EXISTS idx_export_artifacts_job
    ON export_artifacts (job_key, superseded, source_revision);
"""

_JOB_COLS = (
    "job_key",
    "job_kind",
    "inspection_id",
    "completion_event_id",
    "reporting_month",
    "status",
    "attempts",
    "source_revision",
    "output_key",
    "created_at",
    "updated_at",
)

_ARTIFACT_COLS = (
    "output_key",
    "job_key",
    "job_kind",
    "source_revision",
    "filename",
    "content_type",
    "size_bytes",
    "sha256",
    "superseded",
    "created_at",
)


class ExportJobError(WorkbookError):
    """Structured error raised by the D6 export job queue and artifact store."""


def initialize(db: sqlite3.Connection) -> None:
    """Create durable export queue and artifact tables outside a transaction."""
    if db.in_transaction:
        raise ExportJobError("Commit or roll back before initializing export jobs", status=409)
    db.executescript(_SCHEMA)


@contextmanager
def _write_transaction(db: sqlite3.Connection):
    if db.in_transaction:
        raise ExportJobError("Finish the active transaction before running export job updates", status=409)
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


def _utc_now_iso(now: datetime | None = None) -> str:
    stamp = now if now is not None else datetime.now(timezone.utc)
    if stamp.tzinfo is None:
        raise ExportJobError("now must be timezone-aware")
    return stamp.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_iso_utc(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _row_to_mapping(row: sqlite3.Row | tuple[Any, ...], cols: Sequence[str]) -> dict[str, Any]:
    if isinstance(row, sqlite3.Row):
        return {col: row[col] for col in cols}
    return dict(zip(cols, row))


def _table_exists(db: sqlite3.Connection, name: str) -> bool:
    return (
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (name,),
        ).fetchone()
        is not None
    )


def _format_job(data: dict[str, Any]) -> dict[str, Any]:
    return {
        "jobKey": data["job_key"],
        "jobKind": data["job_kind"],
        "inspectionId": data["inspection_id"],
        "completionEventId": data["completion_event_id"],
        "reportingMonth": data["reporting_month"],
        "status": data["status"],
        "attempts": data["attempts"],
        "sourceRevision": data["source_revision"],
        "outputKey": data["output_key"],
        "createdAt": data["created_at"],
        "updatedAt": data["updated_at"],
    }


def _format_artifact(data: dict[str, Any]) -> dict[str, Any]:
    return {
        "outputKey": data["output_key"],
        "jobKey": data["job_key"],
        "jobKind": data["job_kind"],
        "sourceRevision": data["source_revision"],
        "filename": data["filename"],
        "contentType": data["content_type"],
        "sizeBytes": data["size_bytes"],
        "sha256": data["sha256"],
        "superseded": bool(data["superseded"]),
        "createdAt": data["created_at"],
    }


def _fetch_job(db: sqlite3.Connection, job_key: str) -> dict[str, Any]:
    row = db.execute(
        f"SELECT {', '.join(_JOB_COLS)} FROM export_jobs WHERE job_key = ?",
        (job_key,),
    ).fetchone()
    if row is None:
        raise ExportJobError("Export job not found", status=404, field="job_key")
    return _row_to_mapping(row, _JOB_COLS)


def _resolve_artifact_path(storage_dir: Path, output_key: str) -> Path:
    if not valid_opaque_id(output_key):
        raise ExportJobError("Invalid opaque output_key", status=422, field="output_key")
    root = Path(storage_dir).resolve()
    raw_target = root / output_key
    if raw_target.is_symlink():
        raise ExportJobError("Symlink export artifacts are not permitted", status=422, field="output_key")
    target = raw_target.resolve()
    if target.parent != root:
        raise ExportJobError(
            "Refusing to access path outside export storage directory",
            status=422,
            field="output_key",
        )
    return target


def _output_key_for_job(job: dict[str, Any]) -> tuple[str, str]:
    if job["job_kind"] == "completion_workbook":
        event_id = job["completion_event_id"]
        if not valid_opaque_id(event_id):
            raise ExportJobError("Completion export job is missing completion_event_id", status=422)
        digest = sha256(event_id.encode("utf-8")).hexdigest()[:16]
        key = f"completion-{digest}.xlsx"
        filename = f"inspection-{job['reporting_month']}-{digest[:8]}.xlsx"
        return key, filename
    month = job["reporting_month"]
    rev = job["source_revision"]
    key = f"monthly-{month}-r{rev}.xlsx"
    filename = f"monthly-rollup-{month}-r{rev}.xlsx"
    return key, filename


def _verify_file_digest(storage_dir: Path, output_key: str, expected_sha256: str) -> bool:
    target = _resolve_artifact_path(storage_dir, output_key)
    if not target.is_file():
        return False
    digest = sha256(target.read_bytes()).hexdigest()
    return digest == expected_sha256


def enqueue_completion_exports(
    db: sqlite3.Connection,
    *,
    inspection_id: str,
    completion_event_id: str,
    completion_date: str,
) -> dict[str, Any]:
    """Queue D6 completion + monthly jobs for a completed inspection (never drafts).

    Require a matching P1 completion event. When B1 tables are installed, check
    the checklist and ratings at the confirmed revision, even on later retries.
    Calling again with the same ``completion_event_id`` is idempotent.
    """
    if not valid_opaque_id(inspection_id):
        raise ExportJobError("inspection_id must be a valid opaque ID", field="inspection_id")
    if not valid_opaque_id(completion_event_id):
        raise ExportJobError("completion_event_id must be a valid opaque ID", field="completion_event_id")
    if not valid_iso_date(completion_date):
        raise ExportJobError("completion_date must be a valid ISO YYYY-MM-DD date", field="completion_date")
    reporting_month = completion_date[:7]

    completion_key = f"completion:{completion_event_id}"
    monthly_key = f"monthly:{reporting_month}"
    now_iso = _utc_now_iso()

    with _write_transaction(db):
        if not _table_exists(db, "inspection_completions"):
            raise ExportJobError("Completion ledger is not initialized", status=409)
        comp_row = db.execute(
            """SELECT inspection_id, reporting_month, completion_date, confirmed_revision
               FROM inspection_completions WHERE completion_event_id = ?""",
            (completion_event_id,),
        ).fetchone()
        if comp_row is None:
            raise ExportJobError("Completion record not found", status=404, field="completion_event_id")
        if tuple(comp_row[:3]) != (inspection_id, reporting_month, completion_date):
            raise ExportJobError(
                "Completion event does not match this inspection and date",
                status=409, field="completion_event_id",
            )

        if (
            _table_exists(db, "inspections")
            and _table_exists(db, "inspection_revisions")
            and _table_exists(db, "inspection_observations")
        ):
            confirmed = db.execute(
                """
                SELECT checklist_json, revision
                FROM inspections JOIN inspection_revisions USING (inspection_id)
                WHERE inspection_id = ? AND revision = ?
                """,
                (inspection_id, comp_row[3]),
            ).fetchone()
            if confirmed is None:
                raise ExportJobError(
                    "Inspection not found; cannot enqueue export",
                    status=404,
                    field="inspection_id",
                )
            checklist = json.loads(confirmed[0])
            if not checklist:
                raise ExportJobError(
                    "Empty checklist cannot trigger D6 exports",
                    status=422,
                    field="inspection_id",
                )
            revision = confirmed[1]
            rated_ids = {
                row[0]
                for row in db.execute(
                    """
                    SELECT item_id
                    FROM inspection_observations JOIN (
                        SELECT inspection_id, item_id, MAX(revision) AS revision
                        FROM inspection_observations
                        WHERE inspection_id = ? AND revision <= ?
                        GROUP BY inspection_id, item_id
                    ) USING (inspection_id, item_id, revision)
                    WHERE state = 'rated'
                    """,
                    (inspection_id, revision),
                ).fetchall()
            }
            unresolved = [item["itemId"] for item in checklist if item["itemId"] not in rated_ids]
            if unresolved:
                raise ExportJobError(
                    "Draft saves with unrated items cannot trigger D6 exports",
                    status=422,
                    field="inspection_id",
                )

        existing_completion = db.execute(
            f"SELECT {', '.join(_JOB_COLS)} FROM export_jobs WHERE job_key = ?",
            (completion_key,),
        ).fetchone()
        if existing_completion is not None:
            comp_job = _row_to_mapping(existing_completion, _JOB_COLS)
            if (
                comp_job["inspection_id"] != inspection_id
                or comp_job["reporting_month"] != reporting_month
            ):
                raise ExportJobError(
                    "completion_event_id is already bound to a different inspection or reporting month",
                    status=409,
                    field="completion_event_id",
                )
            month_row = db.execute(
                f"SELECT {', '.join(_JOB_COLS)} FROM export_jobs WHERE job_key = ?",
                (monthly_key,),
            ).fetchone()
            month_job = _row_to_mapping(month_row, _JOB_COLS) if month_row is not None else None
            return {
                "reused": True,
                "completionJob": _format_job(comp_job),
                "monthlyJob": _format_job(month_job) if month_job else None,
            }

        db.execute(
            """
            INSERT INTO export_jobs (
                job_key, job_kind, inspection_id, completion_event_id,
                reporting_month, status, attempts, source_revision,
                output_key, created_at, updated_at
            ) VALUES (?, 'completion_workbook', ?, ?, ?, 'pending', 0, 1, NULL, ?, ?)
            """,
            (completion_key, inspection_id, completion_event_id, reporting_month, now_iso, now_iso),
        )
        db.execute(
            """
            INSERT INTO export_jobs (
                job_key, job_kind, inspection_id, completion_event_id,
                reporting_month, status, attempts, source_revision,
                output_key, created_at, updated_at
            ) VALUES (?, 'monthly_rollup', NULL, ?, ?, 'pending', 0, 1, NULL, ?, ?)
            ON CONFLICT (job_key) DO UPDATE SET
                completion_event_id = excluded.completion_event_id,
                status = 'pending',
                attempts = 0,
                source_revision = export_jobs.source_revision + 1,
                output_key = NULL,
                updated_at = excluded.updated_at
            """,
            (monthly_key, completion_event_id, reporting_month, now_iso, now_iso),
        )
        return {
            "reused": False,
            "completionJob": _format_job(_fetch_job(db, completion_key)),
            "monthlyJob": _format_job(_fetch_job(db, monthly_key)),
        }


def _load_demo_unit_meta(db: sqlite3.Connection, unit_id: str) -> dict[str, Any]:
    if not _table_exists(db, "demo"):
        return {}
    row = db.execute("SELECT body FROM demo WHERE key = ?", (unit_id,)).fetchone()
    if row is None:
        return {}
    body = json.loads(row[0])
    # Never copy demo moveOut values into live export snapshots.
    return {
        "building": body.get("building") or "",
        "unit": body.get("unit") or "",
        "baselineItems": {
            str(item["itemId"]): {
                "rating": item.get("rating"),
                "note": item.get("note") or "",
                "ageAtMoveIn": item.get("ageAtMoveIn"),
            }
            for item in body.get("items", [])
        },
    }


def _load_b1_observations(
    db: sqlite3.Connection,
    inspection_id: str,
    up_to_revision: int | None,
) -> dict[str, dict[str, Any]]:
    if not (
        _table_exists(db, "inspections")
        and _table_exists(db, "inspection_revisions")
        and _table_exists(db, "inspection_observations")
    ):
        return {}
    if up_to_revision is None:
        rev_row = db.execute(
            "SELECT MAX(revision) FROM inspection_revisions WHERE inspection_id = ?",
            (inspection_id,),
        ).fetchone()
        if rev_row is None or rev_row[0] is None:
            return {}
        up_to_revision = rev_row[0]
    rows = db.execute(
        """
        SELECT item_id, state, rating, note, media_ids_json, final_label, observation_date
        FROM inspection_observations JOIN (
            SELECT inspection_id, item_id, MAX(revision) AS revision
            FROM inspection_observations
            WHERE inspection_id = ? AND revision <= ?
            GROUP BY inspection_id, item_id
        ) USING (inspection_id, item_id, revision)
        """,
        (inspection_id, up_to_revision),
    ).fetchall()
    result: dict[str, dict[str, Any]] = {}
    for row in rows:
        item_id, state, rating, note, media_json, final_label, obs_date = row
        media_ids = json.loads(media_json) if media_json else []
        result[str(item_id)] = {
            "state": state,
            "rating": rating,
            "note": note or "",
            "mediaIds": media_ids,
            "finalLabel": final_label,
            "observationDate": obs_date,
        }
    return result


def load_completion_snapshot(db: sqlite3.Connection, inspection_id: str) -> dict[str, Any]:
    """Build a completion snapshot from P1 ``inspection_completions`` + B1 tables."""
    if not _table_exists(db, "inspection_completions"):
        raise ExportJobError("inspection_completions table is not initialized", status=500)
    cols = (
        "completion_event_id",
        "inspection_id",
        "unit_id",
        "tenancy_id",
        "kind",
        "confirmed_revision",
        "completion_date",
        "reporting_month",
        "work_order_id",
        "selected_count",
        "completed_at",
        "receipt_json",
    )
    row = db.execute(
        f"SELECT {', '.join(cols)} FROM inspection_completions WHERE inspection_id = ?",
        (inspection_id,),
    ).fetchone()
    if row is None:
        raise ExportJobError(f"Completed inspection {inspection_id!r} not found", status=404)
    comp = _row_to_mapping(row, cols)
    receipt = json.loads(comp["receipt_json"]) if comp["receipt_json"] else {}
    demo_meta = _load_demo_unit_meta(db, comp["unit_id"])

    checklist: list[dict[str, Any]] = []
    baseline_id: str | None = receipt.get("baselineId")
    if _table_exists(db, "inspections"):
        insp_row = db.execute(
            "SELECT checklist_json, baseline_id FROM inspections WHERE inspection_id = ?",
            (inspection_id,),
        ).fetchone()
        if insp_row is not None:
            checklist = json.loads(insp_row[0])
            baseline_id = insp_row[1]

    current_obs = _load_b1_observations(db, inspection_id, comp["confirmed_revision"])
    has_b1_baseline = False
    if baseline_id is not None and _table_exists(db, "inspections"):
        has_b1_baseline = (
            db.execute(
                "SELECT 1 FROM inspections WHERE inspection_id = ?",
                (baseline_id,),
            ).fetchone()
            is not None
        )
    baseline_obs = _load_b1_observations(db, baseline_id, None) if has_b1_baseline else {}
    demo_baseline_items = demo_meta.get("baselineItems", {})

    work_order_status: str | None = None
    work_order_priority: str | None = None
    order_lines: dict[str, dict[str, Any]] = {}
    if comp["work_order_id"] is not None and _table_exists(db, "work_orders"):
        wo_row = db.execute(
            "SELECT status, priority FROM work_orders WHERE work_order_id = ?",
            (comp["work_order_id"],),
        ).fetchone()
        if wo_row is not None:
            work_order_status = wo_row[0]
            work_order_priority = wo_row[1]
        if _table_exists(db, "work_order_lines"):
            line_cols = (
                "position",
                "item_id",
                "room",
                "name",
                "action",
                "before_rating",
                "after_rating",
                "note",
                "media_ids_json",
                "final_label",
                "source",
                "estimate_cents",
            )
            for lrow in db.execute(
                f"SELECT {', '.join(line_cols)} FROM work_order_lines WHERE work_order_id = ? ORDER BY position",
                (comp["work_order_id"],),
            ).fetchall():
                ldata = _row_to_mapping(lrow, line_cols)
                order_lines[str(ldata["item_id"])] = ldata

    if len(order_lines) != comp["selected_count"]:
        raise ExportJobError("Completion and repair line counts disagree", status=409)

    items: list[dict[str, Any]] = []
    for entry in checklist:
        item_id = str(entry["itemId"])
        after = current_obs.get(item_id, {})
        # B1 freezes the reviewed move-in fields on each move-out checklist.
        # A frozen null rating is meaningful even if another record has a score.
        if comp["kind"] == "move_out" and "rating" in entry:
            before = entry
        elif has_b1_baseline:
            before = baseline_obs.get(item_id, {})
        elif comp["kind"] == "move_out":
            before = demo_baseline_items.get(item_id, {})
        else:
            before = {}
        before_rating = before.get("rating") if (before and comp["kind"] == "move_out") else None
        before_note = (before.get("note") or "") if (before and comp["kind"] == "move_out") else ""
        after_rating = after.get("rating")
        change = compare_ratings(before_rating, after_rating) if comp["kind"] == "move_out" else None
        line = order_lines.get(item_id)
        items.append(
            {
                "itemId": item_id,
                "room": entry.get("room") or "",
                "name": entry.get("name") or "",
                "ageAtMoveIn": entry.get("ageAtMoveIn") or (before.get("ageAtMoveIn") if before else None),
                "beforeRating": before_rating,
                "beforeNote": before_note,
                "afterRating": after_rating,
                "afterNote": after.get("note") or "",
                "change": change,
                "finalLabel": after.get("finalLabel"),
                "observationDate": after.get("observationDate"),
                "mediaCount": len(after.get("mediaIds", [])),
                "selectedForRepair": line is not None,
                "lineId": f"{comp['work_order_id']}:{line['position']}" if line else None,
                "repairAction": line["action"] if line else None,
                "repairSource": line["source"] if line else None,
                "estimateCents": line["estimate_cents"] if line else None,
            }
        )

    if not checklist and order_lines:
        for item_id, line in order_lines.items():
            before_r = line["before_rating"] if comp["kind"] == "move_out" else None
            after_r = line["after_rating"]
            media_ids = json.loads(line["media_ids_json"]) if line["media_ids_json"] else []
            items.append(
                {
                    "itemId": item_id,
                    "room": line["room"],
                    "name": line["name"],
                    "ageAtMoveIn": None,
                    "beforeRating": before_r,
                    "beforeNote": "",
                    "afterRating": after_r,
                    "afterNote": line["note"] or "",
                    "change": compare_ratings(before_r, after_r) if comp["kind"] == "move_out" else None,
                    "finalLabel": line["final_label"],
                    "observationDate": None,
                    "mediaCount": len(media_ids),
                    "selectedForRepair": True,
                    "lineId": f"{comp['work_order_id']}:{line['position']}",
                    "repairAction": line["action"],
                    "repairSource": line["source"],
                    "estimateCents": line["estimate_cents"],
                }
            )

    return {
        "completionEventId": comp["completion_event_id"],
        "inspectionId": comp["inspection_id"],
        "unitId": comp["unit_id"],
        "building": demo_meta.get("building") or "",
        "unit": demo_meta.get("unit") or "",
        "tenancyId": comp["tenancy_id"],
        "kind": comp["kind"],
        "baselineId": baseline_id,
        "confirmedRevision": comp["confirmed_revision"],
        "completionDate": comp["completion_date"],
        "reportingMonth": comp["reporting_month"],
        "completedAt": comp["completed_at"],
        "workOrderId": comp["work_order_id"],
        "workOrderStatus": work_order_status,
        "workOrderPriority": work_order_priority,
        "items": items,
    }


def load_month_snapshots(
    db: sqlite3.Connection,
    reporting_month: str,
    *,
    snapshot_loader: Callable[[sqlite3.Connection, str], dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Load every completed inspection strictly belonging to reporting_month."""
    if not valid_month(reporting_month):
        raise ExportJobError("reporting_month must be YYYY-MM", field="reporting_month")
    if not _table_exists(db, "inspection_completions"):
        raise ExportJobError("inspection_completions table is not initialized", status=500)
    rows = db.execute(
        """
        SELECT inspection_id FROM inspection_completions
        WHERE reporting_month = ?
        ORDER BY completion_date, inspection_id
        """,
        (reporting_month,),
    ).fetchall()
    loader = snapshot_loader or load_completion_snapshot
    return [loader(db, str(row[0])) for row in rows]


def _cleanup_superseded_files(storage_dir: Path, stale_keys: Sequence[str]) -> None:
    for key in stale_keys:
        try:
            path = _resolve_artifact_path(storage_dir, key)
            if path.is_file():
                path.unlink()
        except (ExportJobError, OSError):
            pass


def process_job(
    db: sqlite3.Connection,
    job_key: str,
    storage_dir: Path,
    *,
    snapshot_loader: Callable[[sqlite3.Connection, str], dict[str, Any]] | None = None,
    month_loader: Callable[[sqlite3.Connection, str], list[dict[str, Any]]] | None = None,
    generated_at: str | None = None,
) -> dict[str, Any]:
    """Execute one export job idempotently with stale-revision commit protection."""
    if not valid_opaque_id(job_key):
        raise ExportJobError("job_key must be a valid opaque ID", field="job_key")
    storage_path = Path(storage_dir).resolve()

    reused_artifact: dict[str, Any] | None = None
    claimed_job: dict[str, Any] | None = None
    with _write_transaction(db):
        job = _fetch_job(db, job_key)
        if job["status"] == "completed" and job["output_key"] is not None:
            art_row = db.execute(
                f"SELECT {', '.join(_ARTIFACT_COLS)} FROM export_artifacts WHERE output_key = ? AND superseded = 0",
                (job["output_key"],),
            ).fetchone()
            if art_row is not None:
                art = _row_to_mapping(art_row, _ARTIFACT_COLS)
                if art["source_revision"] == job["source_revision"] and _verify_file_digest(
                    storage_path, art["output_key"], art["sha256"]
                ):
                    reused_artifact = art
        if reused_artifact is None:
            if job["status"] == "running":
                raise ExportJobError("Export job is currently running", status=409, field="job_key")
            if job["status"] == "failed":
                return {
                    "reused": False,
                    "stale": False,
                    "job": _format_job(job),
                    "artifact": None,
                }
            prior_row = db.execute(
                f"""
                SELECT {', '.join(_ARTIFACT_COLS)} FROM export_artifacts
                WHERE job_key = ? AND source_revision = ? AND superseded = 0
                """,
                (job["job_key"], job["source_revision"]),
            ).fetchone()
            if prior_row is not None:
                prior = _row_to_mapping(prior_row, _ARTIFACT_COLS)
                if _verify_file_digest(storage_path, prior["output_key"], prior["sha256"]):
                    now_iso = _utc_now_iso()
                    db.execute(
                        """
                        UPDATE export_jobs
                        SET status = 'completed', output_key = ?, updated_at = ?
                        WHERE job_key = ? AND source_revision = ?
                        """,
                        (prior["output_key"], now_iso, job_key, job["source_revision"]),
                    )
                    reused_artifact = prior
            if reused_artifact is None:
                new_attempts = job["attempts"] + 1
                now_iso = _utc_now_iso()
                db.execute(
                    """
                    UPDATE export_jobs
                    SET status = 'running', attempts = ?, updated_at = ?
                    WHERE job_key = ?
                    """,
                    (new_attempts, now_iso, job_key),
                )
                claimed_job = {**job, "status": "running", "attempts": new_attempts}

    if reused_artifact is not None:
        return {
            "reused": True,
            "stale": False,
            "job": _format_job(_fetch_job(db, job_key)),
            "artifact": _format_artifact(reused_artifact),
        }

    assert claimed_job is not None
    claimed_rev = claimed_job["source_revision"]
    claimed_attempt = claimed_job["attempts"]
    pending = None
    try:
        output_key, filename = _output_key_for_job(claimed_job)
        if claimed_job["job_kind"] == "completion_workbook":
            if not valid_opaque_id(claimed_job["inspection_id"]):
                raise ExportJobError("Completion export job is missing inspection_id", status=422)
            loader = snapshot_loader or load_completion_snapshot
            snapshot = loader(db, claimed_job["inspection_id"])
            if (
                snapshot.get("completionEventId") != claimed_job["completion_event_id"]
                or snapshot.get("inspectionId") != claimed_job["inspection_id"]
                or snapshot.get("reportingMonth") != claimed_job["reporting_month"]
            ):
                raise ExportJobError(
                    "Snapshot metadata does not match queued export job",
                    status=409,
                )
            content = build_completion_workbook_bytes(snapshot)
        else:
            if month_loader is not None:
                snapshots = month_loader(db, claimed_job["reporting_month"])
            else:
                snapshots = load_month_snapshots(
                    db, claimed_job["reporting_month"], snapshot_loader=snapshot_loader
                )
            content = build_monthly_rollup_bytes(
                claimed_job["reporting_month"],
                snapshots,
                source_revision=claimed_rev,
                generated_at=generated_at,
            )
        # Build and fsync a private file outside the SQLite write lock. A
        # reclaimed worker may only remove its own unpublished temporary file.
        storage_path.mkdir(parents=True, exist_ok=True)
        target = _resolve_artifact_path(storage_path, output_key)
        digest = sha256(content).hexdigest()
        with NamedTemporaryFile(dir=storage_path, prefix=".tmp-", delete=False) as handle:
            pending = Path(handle.name)
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        return _publish_artifact(db, claimed_job, pending, target, filename, digest, len(content))
    except Exception as exc:
        err_text = str(exc)[:500]
        fail_iso = _utc_now_iso()
        with _write_transaction(db):
            current = _fetch_job(db, job_key)
            if (
                current["source_revision"] == claimed_rev
                and current["attempts"] == claimed_attempt
                and current["status"] == "running"
            ):
                db.execute(
                    """
                    UPDATE export_jobs
                    SET status = 'failed', updated_at = ?
                    WHERE job_key = ? AND source_revision = ? AND attempts = ?
                    """,
                    (fail_iso, job_key, claimed_rev, claimed_attempt),
                )
            db.execute(
                """
                INSERT INTO export_job_runs (
                    run_id, job_key, attempt, source_revision, status, output_key, error_message, finished_at
                ) VALUES (?, ?, ?, ?, 'failed', NULL, ?, ?)
                """,
                (f"run-{uuid4().hex[:16]}", job_key, claimed_attempt, claimed_rev, err_text, fail_iso),
            )
        raise
    finally:
        if pending is not None:
            pending.unlink(missing_ok=True)


def _publish_artifact(
    db: sqlite3.Connection,
    claimed_job: dict[str, Any],
    pending: Path,
    target: Path,
    filename: str,
    digest: str,
    size_bytes: int,
) -> dict[str, Any]:
    job_key = claimed_job["job_key"]
    claimed_rev = claimed_job["source_revision"]
    claimed_attempt = claimed_job["attempts"]
    output_key = target.name
    stale = False
    stale_keys: list[str] = []
    committed_artifact: dict[str, Any] | None = None
    done_iso = _utc_now_iso()
    with _write_transaction(db):
        current = _fetch_job(db, job_key)
        if (
            current["source_revision"] != claimed_rev
            or current["attempts"] != claimed_attempt
            or current["status"] != "running"
        ):
            stale = True
        else:
            # Check ownership and replace the shared path under the same lock.
            os.replace(pending, target)
            stale_rows = db.execute(
                """
                SELECT output_key FROM export_artifacts
                WHERE job_key = ? AND source_revision < ? AND superseded = 0
                """,
                (job_key, claimed_rev),
            ).fetchall()
            stale_keys = [str(r[0]) for r in stale_rows]
            if stale_keys:
                db.execute(
                    """
                    UPDATE export_artifacts
                    SET superseded = 1
                    WHERE job_key = ? AND source_revision < ?
                    """,
                    (job_key, claimed_rev),
                )
            db.execute(
                """
                INSERT INTO export_artifacts (
                    output_key, job_key, job_kind, source_revision,
                    filename, content_type, size_bytes, sha256, superseded, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                ON CONFLICT (output_key) DO UPDATE SET
                    job_key = excluded.job_key,
                    source_revision = excluded.source_revision,
                    filename = excluded.filename,
                    size_bytes = excluded.size_bytes,
                    sha256 = excluded.sha256,
                    superseded = 0,
                    created_at = excluded.created_at
                """,
                (
                    output_key,
                    job_key,
                    claimed_job["job_kind"],
                    claimed_rev,
                    filename,
                    WORKBOOK_CONTENT_TYPE,
                    size_bytes,
                    digest,
                    done_iso,
                ),
            )
            db.execute(
                """
                UPDATE export_jobs
                SET status = 'completed', output_key = ?, updated_at = ?
                WHERE job_key = ? AND source_revision = ?
                """,
                (output_key, done_iso, job_key, claimed_rev),
            )
            db.execute(
                """
                INSERT INTO export_job_runs (
                    run_id, job_key, attempt, source_revision, status, output_key, error_message, finished_at
                ) VALUES (?, ?, ?, ?, 'completed', ?, NULL, ?)
                """,
                (f"run-{uuid4().hex[:16]}", job_key, claimed_attempt, claimed_rev, output_key, done_iso),
            )
            art_row = db.execute(
                f"SELECT {', '.join(_ARTIFACT_COLS)} FROM export_artifacts WHERE output_key = ?",
                (output_key,),
            ).fetchone()
            committed_artifact = _row_to_mapping(art_row, _ARTIFACT_COLS)

    if stale_keys:
        _cleanup_superseded_files(target.parent, stale_keys)

    return {
        "reused": False,
        "stale": stale,
        "job": _format_job(_fetch_job(db, job_key)),
        "artifact": _format_artifact(committed_artifact) if committed_artifact else None,
    }


def retry_failed_job(db: sqlite3.Connection, job_key: str) -> dict[str, Any]:
    """Reset a failed job back to pending while keeping its job_key and revision."""
    if not valid_opaque_id(job_key):
        raise ExportJobError("job_key must be a valid opaque ID", field="job_key")
    with _write_transaction(db):
        job = _fetch_job(db, job_key)
        if job["status"] == "completed":
            return _format_job(job)
        if job["status"] == "running":
            raise ExportJobError(
                "Cannot retry a job that is currently running",
                status=409,
                field="job_key",
            )
        db.execute(
            "UPDATE export_jobs SET status = 'pending', updated_at = ? WHERE job_key = ?",
            (_utc_now_iso(), job_key),
        )
        return _format_job(_fetch_job(db, job_key))


def reclaim_stale_running_jobs(
    db: sqlite3.Connection,
    *,
    older_than_seconds: int = 300,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Recover jobs stranded in 'running' after a worker crash without losing revision."""
    if type(older_than_seconds) is not int or older_than_seconds < 0:
        raise ExportJobError("older_than_seconds must be a non-negative integer", field="older_than_seconds")
    now_dt = now.astimezone(timezone.utc) if now is not None else datetime.now(timezone.utc)
    if now is not None and now.tzinfo is None:
        raise ExportJobError("now must be timezone-aware")
    cutoff = now_dt - timedelta(seconds=older_than_seconds)
    now_iso = _utc_now_iso(now_dt)

    reclaimed: list[dict[str, Any]] = []
    with _write_transaction(db):
        rows = db.execute(
            f"SELECT {', '.join(_JOB_COLS)} FROM export_jobs WHERE status = 'running'"
        ).fetchall()
        for row in rows:
            job = _row_to_mapping(row, _JOB_COLS)
            if _parse_iso_utc(job["updated_at"]) <= cutoff:
                db.execute(
                    "UPDATE export_jobs SET status = 'pending', updated_at = ? WHERE job_key = ?",
                    (now_iso, job["job_key"]),
                )
                db.execute(
                    """
                    INSERT INTO export_job_runs (
                        run_id, job_key, attempt, source_revision, status, output_key, error_message, finished_at
                    ) VALUES (?, ?, ?, ?, 'reclaimed', NULL, 'Recovered stale running job', ?)
                    """,
                    (
                        f"run-{uuid4().hex[:16]}",
                        job["job_key"],
                        max(1, job["attempts"]),
                        job["source_revision"],
                        now_iso,
                    ),
                )
                reclaimed.append(_format_job(_fetch_job(db, job["job_key"])))
    return reclaimed


def process_pending_jobs(
    db: sqlite3.Connection,
    storage_dir: Path,
    *,
    limit: int = 50,
    snapshot_loader: Callable[[sqlite3.Connection, str], dict[str, Any]] | None = None,
    month_loader: Callable[[sqlite3.Connection, str], list[dict[str, Any]]] | None = None,
    generated_at: str | None = None,
) -> dict[str, Any]:
    """Process pending export jobs in creation order without aborting remaining jobs."""
    if type(limit) is not int or limit <= 0:
        raise ExportJobError("limit must be a positive integer", field="limit")
    rows = db.execute(
        """
        SELECT job_key FROM export_jobs
        WHERE status = 'pending'
        ORDER BY created_at, job_key
        LIMIT ?
        """,
        (limit,),
    ).fetchall()
    results: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    for row in rows:
        key = str(row[0])
        try:
            results.append(
                process_job(
                    db,
                    key,
                    storage_dir,
                    snapshot_loader=snapshot_loader,
                    month_loader=month_loader,
                    generated_at=generated_at,
                )
            )
        except Exception as exc:
            errors.append({"jobKey": key, "error": str(exc)})
    return {"processed": results, "errors": errors}


def get_job(db: sqlite3.Connection, job_key: str) -> dict[str, Any]:
    """Return one export job record or raise 404."""
    if not valid_opaque_id(job_key):
        raise ExportJobError("job_key must be a valid opaque ID", field="job_key")
    return _format_job(_fetch_job(db, job_key))


def list_jobs(
    db: sqlite3.Connection,
    *,
    reporting_month: str | None = None,
    job_kind: str | None = None,
    status: str | None = None,
) -> list[dict[str, Any]]:
    """List export jobs with optional month, kind, and status filters."""
    clauses: list[str] = []
    params: list[Any] = []
    if reporting_month is not None:
        if not valid_month(reporting_month):
            raise ExportJobError("reporting_month must be YYYY-MM", field="reporting_month")
        clauses.append("reporting_month = ?")
        params.append(reporting_month)
    if job_kind is not None:
        if job_kind not in JOB_KINDS:
            raise ExportJobError("Invalid job_kind", field="job_kind")
        clauses.append("job_kind = ?")
        params.append(job_kind)
    if status is not None:
        if status not in JOB_STATUSES:
            raise ExportJobError("Invalid job status", field="status")
        clauses.append("status = ?")
        params.append(status)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = db.execute(
        f"SELECT {', '.join(_JOB_COLS)} FROM export_jobs {where} ORDER BY created_at, job_key",
        params,
    ).fetchall()
    return [_format_job(_row_to_mapping(r, _JOB_COLS)) for r in rows]


def get_artifact(db: sqlite3.Connection, output_key: str) -> dict[str, Any]:
    """Return artifact metadata for an opaque output key (never exposing local paths)."""
    if not valid_opaque_id(output_key):
        raise ExportJobError("output_key must be a valid opaque ID", field="output_key")
    row = db.execute(
        f"SELECT {', '.join(_ARTIFACT_COLS)} FROM export_artifacts WHERE output_key = ?",
        (output_key,),
    ).fetchone()
    if row is None:
        raise ExportJobError("Export artifact not found", status=404, field="output_key")
    return _format_artifact(_row_to_mapping(row, _ARTIFACT_COLS))


def list_artifacts(
    db: sqlite3.Connection,
    *,
    job_key: str | None = None,
    include_superseded: bool = False,
) -> list[dict[str, Any]]:
    """List export artifact metadata records."""
    clauses: list[str] = []
    params: list[Any] = []
    if job_key is not None:
        if not valid_opaque_id(job_key):
            raise ExportJobError("job_key must be a valid opaque ID", field="job_key")
        clauses.append("job_key = ?")
        params.append(job_key)
    if not include_superseded:
        clauses.append("superseded = 0")
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = db.execute(
        f"SELECT {', '.join(_ARTIFACT_COLS)} FROM export_artifacts {where} ORDER BY created_at, output_key",
        params,
    ).fetchall()
    return [_format_artifact(_row_to_mapping(r, _ARTIFACT_COLS)) for r in rows]


def read_artifact_bytes(
    db: sqlite3.Connection,
    output_key: str,
    storage_dir: Path,
) -> tuple[dict[str, Any], bytes]:
    """Read and SHA-256 verify one stored XLSX artifact safely."""
    meta = get_artifact(db, output_key)
    path = _resolve_artifact_path(Path(storage_dir), output_key)
    if not path.is_file():
        raise ExportJobError("Export artifact file is missing from storage", status=404, field="output_key")
    content = path.read_bytes()
    if sha256(content).hexdigest() != meta["sha256"]:
        raise ExportJobError("Export artifact checksum mismatch", status=500, field="output_key")
    return meta, content
