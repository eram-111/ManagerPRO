"""Portable, offline-ready HTML inspection comparison report generator (R1).

Reuses B2's ``compare_inspections`` engine for rating comparisons, B4's media
validation/retrieval helpers for safe image embedding, and B1's read-only
``get_draft`` reader when exporting directly from SQLite. Never writes to the
database, never advances inspection workflow, never guesses missing ratings,
never substitutes an AI suggestion for a missing human ``finalLabel``, and
never assigns financial liability.
"""

from __future__ import annotations

import base64
from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
from html import escape
from pathlib import Path
import re
import sqlite3
from typing import Any

from server.compare import ComparisonError, compare_inspections
from server.inspections import DraftError, get_draft
from server.media import (
    DEFAULT_STORAGE_ROOT,
    MediaError,
    _bytes_match_content_type,
    _normalize_content_type,
    _validate_opaque_id,
    list_media,
    retrieve_media,
    verify_item_media,
)

TEMPLATE_PATH = Path(__file__).with_name("report.html")
DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024
DEFAULT_MAX_TOTAL_MEDIA_BYTES = 40 * 1024 * 1024

_INLINE_IMAGE_TYPES = frozenset({"image/jpeg", "image/png", "image/webp"})
_RATING_WORDS = {
    1: "Unsafe",
    2: "Poor",
    3: "Fair",
    4: "Good",
    5: "Excellent",
}
_LABEL_DISPLAY = {
    "normal_wear": "Normal wear",
    "damage": "Damage",
    "maintenance": "Maintenance",
}
_CHANGE_DISPLAY = {
    "worse": "Deteriorated",
    "better": "Improved",
    "same": "Unchanged",
    "uncomparable": "Can't compare",
}
_STALE_REASON_DISPLAY = {
    "marked_stale": "Flagged stale",
    "revision_missing": "Missing revision reference",
    "revision_mismatch": "Created for an earlier draft revision",
    "rating_changed": "Ratings changed after suggestion",
    "not_worse": "Item is no longer a decline",
}
_SLOT_PATTERN = re.compile(r"__REPORT_[A-Z0-9_]+__")
_SLUG_PATTERN = re.compile(r"[^a-z0-9]+")

# Crisp inline geometric icons (zero external fonts or network calls).
_ICONS = {
    "unsafe": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 14.2 13H1.8L8 2.2Z"/><path d="M8 6.4v3.2"/><circle cx="8" cy="11.3" r="0.6" fill="currentColor" stroke="none"/></svg>',
    "worse": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5.5l4.8 4.8 2.5-2.5L13 10.5"/><path d="M10.4 10.5H13V7.9"/></svg>',
    "better": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5l4.8-4.8 2.5 2.5L13 5.5"/><path d="M10.4 5.5H13v2.6"/></svg>',
    "same": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3.2 6.2h9.6M3.2 9.8h9.6"/></svg>',
    "uncomparable": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M6.2 6.2a2 2 0 1 1 2.8 1.8c-.6.3-1 .7-1 1.4"/><circle cx="8" cy="11.5" r="0.6" fill="currentColor" stroke="none"/></svg>',
    "check": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.5"/></svg>',
    "clock": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8v3.4l2.2 1.3"/></svg>',
    "wrench": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.8 3.2a3.3 3.3 0 0 0-3.9 4.2L2.8 10.5a1.5 1.5 0 0 0 2.1 2.1L8 9.5a3.3 3.3 0 0 0 4.2-3.9l-1.9 1.9-1.8-.4-.4-1.8 1.7-2.1Z"/></svg>',
    "photo_off": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.6"/><path d="M2 10.8l3.1-3.1 2.7 2.7 2.1-2.1L14 12"/><circle cx="5.7" cy="6.2" r="1"/></svg>',
    "audio": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2.3" width="4" height="7" rx="2"/><path d="M3.7 7.8a4.3 4.3 0 0 0 8.6 0M8 12.1v1.8M5.8 13.9h4.4"/></svg>',
}

MediaResolver = Callable[[str, str, str], Mapping[str, Any] | tuple[Mapping[str, Any], bytes] | None]


class ReportError(ValueError):
    """Structured error carrying HTTP status and validation details for I2."""

    def __init__(
        self,
        message: str,
        *,
        status: int = 422,
        field: str | None = None,
        item_id: str | None = None,
        unresolved_item_ids: Iterable[str] = (),
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.field = field
        self.item_id = item_id
        self.unresolved_item_ids = list(unresolved_item_ids)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"error": self.message}
        if self.field is not None:
            payload["field"] = self.field
        if self.item_id is not None:
            payload["itemId"] = self.item_id
        if self.unresolved_item_ids:
            payload["unresolvedItemIds"] = list(self.unresolved_item_ids)
        return payload


def _esc(value: Any) -> str:
    return escape("" if value is None else str(value), quote=True)


def _validate_optional_text(value: Any, *, field: str) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ReportError(f"{field} must be a string or null", field=field)
    return value.strip()


def _validate_optional_date(value: Any, *, field: str, item_id: str | None = None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ReportError(f"{field} must be YYYY-MM-DD or null", field=field, item_id=item_id)
    try:
        if date.fromisoformat(value).isoformat() != value:
            raise ValueError
    except ValueError:
        raise ReportError(f"{field} must be YYYY-MM-DD or null", field=field, item_id=item_id) from None
    return value


def _validate_optional_utc(value: Any, *, field: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value or any(ch.isspace() for ch in value):
        raise ReportError(f"{field} must be a UTC ISO-8601 timestamp or null", field=field)
    raw = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        raise ReportError(f"{field} must be a UTC ISO-8601 timestamp or null", field=field) from None
    if parsed.tzinfo is None or parsed.utcoffset() != timedelta(0):
        raise ReportError(f"{field} must be a UTC ISO-8601 timestamp", field=field)
    return parsed.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _validate_optional_id(value: Any, *, field: str) -> str | None:
    if value is None:
        return None
    try:
        return _validate_opaque_id(value, field=field)
    except MediaError as exc:
        raise ReportError(str(exc), status=422, field=field) from None


def _format_date(iso_day: str | None) -> str:
    if not iso_day:
        return "Not recorded"
    parsed = date.fromisoformat(iso_day)
    return f"{parsed.strftime('%b')} {parsed.day}, {parsed.year}"


def _format_utc(instant: str | None) -> str:
    if not instant:
        return "Not recorded"
    parsed = datetime.fromisoformat(instant[:-1] + "+00:00" if instant.endswith("Z") else instant)
    return f"{parsed.strftime('%b')} {parsed.day}, {parsed.year} · {parsed.strftime('%H:%M')} UTC"


def _slugify(value: str, *, fallback: str = "report") -> str:
    slug = _SLUG_PATTERN.sub("-", value.lower()).strip("-")
    return slug[:48] or fallback


def _safe_filename(metadata: Mapping[str, Any]) -> str:
    parts = ["inspection-report"]
    if metadata.get("propertyName"):
        parts.append(_slugify(metadata["propertyName"], fallback="property"))
    if metadata.get("unit"):
        parts.append(_slugify(metadata["unit"], fallback="unit"))
    day = metadata.get("observationDate") or metadata.get("moveOutDate") or metadata.get("moveInDate")
    if day:
        parts.append(day)
    elif metadata.get("reportId"):
        parts.append(_slugify(metadata["reportId"], fallback="export"))
    return "-".join(parts) + ".html"


def _normalize_metadata(raw: Mapping[str, Any] | None, *, default_generated_at: str | None = None) -> dict[str, Any]:
    if raw is None:
        raw = {}
    if not isinstance(raw, Mapping):
        raise ReportError("metadata must be a mapping", field="metadata")

    kind = raw.get("kind", "move_out")
    if kind not in ("move_in", "move_out"):
        raise ReportError("metadata.kind must be 'move_in' or 'move_out'", field="metadata.kind")

    revision = raw.get("revision")
    if revision is not None and (type(revision) is not int or revision < 0):
        raise ReportError("metadata.revision must be a non-negative integer or null", field="metadata.revision")

    property_name = _validate_optional_text(
        raw.get("propertyName") if "propertyName" in raw else raw.get("building"),
        field="metadata.propertyName",
    )
    unit = _validate_optional_text(
        raw.get("unit") if "unit" in raw else raw.get("unitNumber"),
        field="metadata.unit",
    )
    move_in_date = _validate_optional_date(raw.get("moveInDate"), field="metadata.moveInDate")
    move_out_date = _validate_optional_date(raw.get("moveOutDate"), field="metadata.moveOutDate")
    observation_date = _validate_optional_date(raw.get("observationDate"), field="metadata.observationDate")
    if observation_date is None:
        observation_date = move_out_date if kind == "move_out" else move_in_date

    generated_at = _validate_optional_utc(
        raw.get("generatedAt") if "generatedAt" in raw else default_generated_at,
        field="metadata.generatedAt",
    )
    if generated_at is None:
        generated_at = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")

    return {
        "reportId": _validate_optional_id(raw.get("reportId"), field="metadata.reportId"),
        "propertyName": property_name,
        "unit": unit,
        "unitId": _validate_optional_id(raw.get("unitId"), field="metadata.unitId"),
        "tenancyId": _validate_optional_id(raw.get("tenancyId"), field="metadata.tenancyId"),
        "inspectionId": _validate_optional_id(raw.get("inspectionId"), field="metadata.inspectionId"),
        "baselineId": _validate_optional_id(raw.get("baselineId"), field="metadata.baselineId"),
        "kind": kind,
        "revision": revision,
        "moveInDate": move_in_date,
        "moveOutDate": move_out_date,
        "observationDate": observation_date,
        "generatedAt": generated_at,
    }


def _extract_observation_dates(observations: Sequence[Mapping[str, Any]]) -> dict[str, str]:
    dates: dict[str, str] = {}
    for entry in observations:
        if not isinstance(entry, Mapping):
            continue
        item_id = entry.get("itemId")
        raw_date = entry.get("observationDate")
        if isinstance(item_id, str) and raw_date is not None:
            valid = _validate_optional_date(raw_date, field="observationDate", item_id=item_id)
            if valid is not None:
                dates[item_id] = valid
    return dates


def _sniff_image_type(data: bytes) -> str | None:
    if _bytes_match_content_type(data, "image/jpeg"):
        return "image/jpeg"
    if _bytes_match_content_type(data, "image/png"):
        return "image/png"
    if _bytes_match_content_type(data, "image/webp"):
        return "image/webp"
    return None


def _resolve_media_entry(
    media_id: str,
    *,
    side: str,
    item_id: str,
    media_resolver: MediaResolver | None,
    media_assets: Mapping[str, Any] | None,
    max_image_bytes: int,
    budget_used: int,
    max_total_media_bytes: int,
) -> tuple[dict[str, Any], int]:
    """Validate and convert one opaque mediaId into a safe embedded media descriptor."""
    raw: Any = None
    if media_resolver is not None:
        raw = media_resolver(media_id, side, item_id)
    elif media_assets is not None and media_id in media_assets:
        raw = media_assets[media_id]

    if raw is None:
        return {"mediaId": media_id, "status": "unavailable"}, budget_used

    receipt: Mapping[str, Any] = {}
    if isinstance(raw, tuple) and len(raw) == 2:
        receipt, data = raw
        if not isinstance(receipt, Mapping):
            raise ReportError("media resolver receipt must be a mapping", status=422, item_id=item_id, field="mediaIds")
    elif isinstance(raw, Mapping):
        receipt = raw
        data = raw.get("bytes")
    elif isinstance(raw, (bytes, bytearray, memoryview)):
        data = raw
    else:
        raise ReportError("Unsupported media asset value", status=422, item_id=item_id, field="mediaIds")

    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise ReportError("Media asset payload must be bytes", status=422, item_id=item_id, field="mediaIds")
    payload = bytes(data)
    if not payload:
        raise ReportError("Media asset payload cannot be empty", status=422, item_id=item_id, field="mediaIds")

    declared_type = receipt.get("contentType")
    canonical_type: str | None = None
    media_kind: str | None = receipt.get("mediaKind")
    if declared_type is not None:
        try:
            canonical_type, inferred_kind, _ = _normalize_content_type(declared_type, media_id=media_id)
        except MediaError as exc:
            raise ReportError(str(exc), status=422, item_id=item_id, field="contentType") from None
        if not _bytes_match_content_type(payload, canonical_type):
            raise ReportError(
                f"Media bytes do not match declared contentType {canonical_type!r}",
                status=422,
                item_id=item_id,
                field="mediaIds",
            )
        media_kind = media_kind or inferred_kind
    else:
        canonical_type = _sniff_image_type(payload)
        if canonical_type is None:
            raise ReportError(
                "Unsupported or unrecognized media bytes (provide contentType for non-JPEG/PNG/WebP assets)",
                status=422,
                item_id=item_id,
                field="mediaIds",
            )
        media_kind = "photo"

    if media_kind not in ("photo", "voice"):
        raise ReportError("mediaKind must be 'photo' or 'voice'", status=422, item_id=item_id, field="mediaIds")

    obs_date = _validate_optional_date(receipt.get("observationDate"), field="media.observationDate", item_id=item_id)
    alt_hint = _validate_optional_text(receipt.get("alt"), field="media.alt")

    if media_kind == "voice":
        return {
            "mediaId": media_id,
            "status": "voice",
            "contentType": canonical_type,
            "sizeBytes": len(payload),
            "observationDate": obs_date,
        }, budget_used

    if canonical_type not in _INLINE_IMAGE_TYPES:
        return {
            "mediaId": media_id,
            "status": "unsupported_inline",
            "contentType": canonical_type,
            "sizeBytes": len(payload),
            "observationDate": obs_date,
        }, budget_used

    if len(payload) > max_image_bytes:
        raise ReportError(
            f"Image exceeds maximum embedded size of {max_image_bytes} bytes",
            status=413,
            item_id=item_id,
            field="mediaIds",
        )
    if budget_used + len(payload) > max_total_media_bytes:
        raise ReportError(
            f"Embedded media exceeds report limit of {max_total_media_bytes} bytes",
            status=413,
            item_id=item_id,
            field="mediaIds",
        )

    encoded = base64.b64encode(payload).decode("ascii")
    return {
        "mediaId": media_id,
        "status": "embedded",
        "contentType": canonical_type,
        "sizeBytes": len(payload),
        "observationDate": obs_date,
        "alt": alt_hint,
        "dataUri": f"data:{canonical_type};base64,{encoded}",
    }, budget_used + len(payload)


def _derive_row_states(row: Mapping[str, Any], *, is_move_in: bool) -> tuple[str, str]:
    before = row["before"]
    after = row["after"]
    if before["rating"] is not None:
        before_state = "rated"
    elif before["note"].strip():
        before_state = "not_inspected"
    else:
        before_state = "pending" if is_move_in else "missing_baseline"
    if is_move_in:
        return before_state, "not_applicable"
    if after["rating"] is not None:
        after_state = "rated"
    elif after["note"].strip():
        after_state = "not_inspected"
    else:
        after_state = "pending"
    return before_state, after_state


def build_report_data(
    baseline_items: Sequence[Mapping[str, Any]],
    observations: Sequence[Mapping[str, Any]],
    *,
    metadata: Mapping[str, Any] | None = None,
    suggestions: Mapping[str, Mapping[str, Any] | None] | Sequence[Mapping[str, Any]] | None = None,
    selected_for_repair: Iterable[str] | None = None,
    current_revision: int | None = None,
    media_assets: Mapping[str, Any] | None = None,
    media_resolver: MediaResolver | None = None,
    require_reviewed: bool = False,
    require_all_rated: bool = False,
    max_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
    max_total_media_bytes: int = DEFAULT_MAX_TOTAL_MEDIA_BYTES,
) -> dict[str, Any]:
    """Validate inspection inputs via B2 and build a portable report model."""
    if type(max_image_bytes) is not int or max_image_bytes <= 0:
        raise ValueError("max_image_bytes must be a positive integer")
    if type(max_total_media_bytes) is not int or max_total_media_bytes <= 0:
        raise ValueError("max_total_media_bytes must be a positive integer")

    meta = _normalize_metadata(metadata)
    is_move_in = meta["kind"] == "move_in"
    if current_revision is not None:
        if type(current_revision) is not int or current_revision < 0:
            raise ReportError("current_revision must be a non-negative integer or null", status=422, field="revision")
        if meta["revision"] is not None and meta["revision"] != current_revision:
            raise ReportError("current_revision does not match metadata.revision", status=422, field="revision")
        meta["revision"] = current_revision
    effective_revision = meta["revision"]

    if is_move_in:
        if suggestions:
            raise ReportError("Move-in baseline reports cannot include change-label suggestions", status=422, field="suggestions")
        if selected_for_repair is not None and list(selected_for_repair):
            raise ReportError("Move-in baseline reports cannot select items for repair", status=422, field="selectedForRepair")
        if baseline_items and observations:
            raise ReportError(
                "Move-in baseline reports accept items in either baseline_items or observations, not both",
                status=422,
                field="observations",
            )
        move_in_items = baseline_items if baseline_items else observations
        if isinstance(move_in_items, Sequence) and not isinstance(move_in_items, (str, bytes)):
            for entry in move_in_items:
                if isinstance(entry, Mapping) and entry.get("finalLabel") is not None:
                    raise ReportError(
                        "Move-in baseline reports cannot include final labels",
                        status=422,
                        item_id=entry.get("itemId") if isinstance(entry.get("itemId"), str) else None,
                        field="finalLabel",
                    )
        # Validate move-in items cleanly via B2.
        try:
            compared = compare_inspections(
                move_in_items,
                [],
                suggestions=None,
                selected_for_repair=None,
                current_revision=effective_revision,
            )
        except ComparisonError as exc:
            raise ReportError(str(exc), status=422, field=exc.field, item_id=exc.item_id) from None
        obs_dates = _extract_observation_dates(move_in_items)
    else:
        try:
            compared = compare_inspections(
                baseline_items,
                observations,
                suggestions=suggestions,
                selected_for_repair=selected_for_repair,
                current_revision=effective_revision,
            )
        except ComparisonError as exc:
            raise ReportError(str(exc), status=422, field=exc.field, item_id=exc.item_id) from None
        obs_dates = _extract_observation_dates(observations)

    rows = compared["rows"]
    summary = compared["summary"]

    if not is_move_in and require_all_rated and summary["unratedCurrentItemIds"]:
        raise ReportError(
            "Every current item must be rated before finalizing this report",
            status=422,
            field="observations",
            unresolved_item_ids=summary["unratedCurrentItemIds"],
        )
    if not is_move_in and require_reviewed:
        blockers = list(dict.fromkeys([*summary["pendingItemIds"], *summary["unresolvedDeclineItemIds"]]))
        if blockers:
            raise ReportError(
                "All pending items and declined-item labels must be reviewed before finalizing this report",
                status=422,
                field="observations",
                unresolved_item_ids=blockers,
            )

    budget_used = 0
    paired_photo_items = 0
    embedded_photo_count = 0
    unavailable_photo_count = 0
    unsafe_items: list[dict[str, Any]] = []
    baseline_only_unsafe_ids: list[str] = []
    rooms_by_key: dict[str, dict[str, Any]] = {}
    enriched_rows: list[dict[str, Any]] = []

    for row_index, row in enumerate(rows):
        item_id = row["itemId"]
        before_state, after_state = _derive_row_states(row, is_move_in=is_move_in)

        before_media = []
        for mid in row["before"]["mediaIds"]:
            resolved, budget_used = _resolve_media_entry(
                mid,
                side="before",
                item_id=item_id,
                media_resolver=media_resolver,
                media_assets=media_assets,
                max_image_bytes=max_image_bytes,
                budget_used=budget_used,
                max_total_media_bytes=max_total_media_bytes,
            )
            before_media.append(resolved)
            if resolved["status"] == "embedded":
                embedded_photo_count += 1
            elif resolved["status"] == "unavailable":
                unavailable_photo_count += 1

        after_media = []
        if not is_move_in:
            for mid in row["after"]["mediaIds"]:
                resolved, budget_used = _resolve_media_entry(
                    mid,
                    side="after",
                    item_id=item_id,
                    media_resolver=media_resolver,
                    media_assets=media_assets,
                    max_image_bytes=max_image_bytes,
                    budget_used=budget_used,
                    max_total_media_bytes=max_total_media_bytes,
                )
                after_media.append(resolved)
                if resolved["status"] == "embedded":
                    embedded_photo_count += 1
                elif resolved["status"] == "unavailable":
                    unavailable_photo_count += 1

        has_before_photo = any(m["status"] == "embedded" for m in before_media)
        has_after_photo = any(m["status"] == "embedded" for m in after_media)
        if has_before_photo and has_after_photo:
            paired_photo_items += 1

        is_unsafe = (
            row["before"]["rating"] == 1 if is_move_in else row["after"]["rating"] == 1
        )
        if is_unsafe:
            unsafe_items.append({
                "anchor": f"item-{row_index}",
                "itemId": item_id,
                "room": row["room"] or "Unassigned",
                "name": row["name"] or f"Item {item_id}",
                "note": row["before"]["note"] if is_move_in else row["after"]["note"],
            })
        elif not is_move_in and row["before"]["rating"] == 1:
            baseline_only_unsafe_ids.append(item_id)

        suggestion = row["suggestion"]
        disposition = "not_applicable"
        if not is_move_in and row["change"] == "worse":
            if row["finalLabel"] is None:
                disposition = "awaiting_review"
            elif suggestion and suggestion.get("value") is not None and not suggestion.get("stale"):
                disposition = "accepted" if row["finalLabel"] == suggestion["value"] else "overridden"
            elif suggestion and suggestion.get("value") is not None and suggestion.get("stale"):
                disposition = "human_label_stale_suggestion"
            else:
                disposition = "human_label"

        room_name = row["room"].strip() or "Unassigned"
        if room_name not in rooms_by_key:
            rooms_by_key[room_name] = {
                "anchor": f"room-{len(rooms_by_key)}",
                "name": room_name,
                "counts": {"worse": 0, "better": 0, "same": 0, "uncomparable": 0},
                "unsafeCount": 0,
                "pendingReviewCount": 0,
                "items": [],
            }

        enriched = {
            **row,
            "anchor": f"item-{row_index}",
            "roomDisplay": room_name,
            "beforeState": before_state,
            "afterState": after_state,
            "beforeMedia": before_media,
            "afterMedia": after_media,
            "observationDate": obs_dates.get(item_id),
            "isUnsafe": is_unsafe,
            "decisionDisposition": disposition,
        }
        enriched_rows.append(enriched)

        room_bucket = rooms_by_key[room_name]
        room_bucket["items"].append(enriched)
        room_bucket["counts"][row["change"]] += 1
        if is_unsafe:
            room_bucket["unsafeCount"] += 1
        if not is_move_in and (after_state == "pending" or disposition == "awaiting_review"):
            room_bucket["pendingReviewCount"] += 1

    decline_total = summary["counts"]["worse"]
    declines_reviewed = decline_total - len(summary["unresolvedDeclineItemIds"])
    if is_move_in:
        readiness = "baseline"
    elif summary["pendingItemIds"] or summary["unresolvedDeclineItemIds"]:
        readiness = "draft"
    elif summary["notInspectedItemIds"]:
        readiness = "reviewed_with_uninspected"
    else:
        readiness = "reviewed"

    report_summary = {
        **summary,
        "roomCount": len(rooms_by_key),
        "unsafeCount": len(unsafe_items),
        "unsafeItemIds": [item["itemId"] for item in unsafe_items],
        "baselineOnlyUnsafeItemIds": baseline_only_unsafe_ids,
        "pairedPhotoItemCount": paired_photo_items,
        "embeddedPhotoCount": embedded_photo_count,
        "unavailablePhotoCount": unavailable_photo_count,
        "declinesReviewedCount": declines_reviewed,
        "readiness": readiness,
    }

    return {
        "metadata": meta,
        "summary": report_summary,
        "unsafeItems": unsafe_items,
        "rooms": list(rooms_by_key.values()),
        "rows": enriched_rows,
    }


def _rating_html(rating: int | None, *, state: str, side_label: str) -> str:
    if rating is None:
        if state == "not_inspected":
            return '<div class="rating-row"><span class="missing-rating">Not inspected — no rating</span></div>'
        if state == "pending":
            return '<div class="rating-row"><span class="missing-rating is-pending">Pending rating</span></div>'
        return '<div class="rating-row"><span class="missing-rating">No baseline rating</span></div>'

    word = _RATING_WORDS.get(rating, "")
    tone = " tone-unsafe" if rating == 1 else (" tone-low" if rating == 2 else "")
    pips = "".join(
        f'<span class="pip{" filled" + tone if idx <= rating else ""}" aria-hidden="true"></span>'
        for idx in range(1, 6)
    )
    aria = _esc(f"{side_label} rating {rating} out of 5, {word}")
    return (
        f'<div class="rating-row" aria-label="{aria}">'
        f'<span class="rating-pips" aria-hidden="true">{pips}</span>'
        f'<span class="rating-text">{rating}/5 <span class="rating-word">&middot; {_esc(word)}</span></span>'
        f'</div>'
    )


def _media_html(
    entries: Sequence[Mapping[str, Any]],
    *,
    side_label: str,
    item_label: str,
    fallback_date: str | None,
) -> str:
    if not entries:
        return (
            f'<div class="photo-placeholder">'
            f'{_ICONS["photo_off"]}'
            f'<span>No {_esc(side_label.lower())} photo</span>'
            f'</div>'
        )

    parts: list[str] = []
    gallery_class = "photo-gallery multi" if len(entries) > 1 else "photo-gallery"
    for entry in entries:
        status = entry["status"]
        media_id = entry["mediaId"]
        day = entry.get("observationDate") or fallback_date
        if status == "embedded":
            caption_date = _format_date(day) if day else "Date not recorded"
            alt = entry.get("alt") or f"{side_label} photo of {item_label}" + (f" ({day})" if day else "")
            parts.append(
                f'<figure class="photo-frame">'
                f'<div class="photo-stage">'
                f'<img src="{entry["dataUri"]}" alt="{_esc(alt)}">'
                f'</div>'
                f'<figcaption class="photo-caption">'
                f'<span>{_esc(side_label)} &middot; {_esc(caption_date)}</span>'
                f'<span>{_esc(media_id)}</span>'
                f'</figcaption>'
                f'</figure>'
            )
        elif status == "voice":
            parts.append(
                f'<div class="photo-placeholder">'
                f'{_ICONS["audio"]}'
                f'<span>Voice note attached (ID: {_esc(media_id)})</span>'
                f'</div>'
            )
        elif status == "unsupported_inline":
            parts.append(
                f'<div class="photo-placeholder">'
                f'{_ICONS["photo_off"]}'
                f'<span>{_esc(entry["contentType"])} attached (ID: {_esc(media_id)} — inline preview unavailable)</span>'
                f'</div>'
            )
        else:
            parts.append(
                f'<div class="photo-placeholder is-missing">'
                f'{_ICONS["photo_off"]}'
                f'<span>{_esc(side_label)} photo unavailable (ID: {_esc(media_id)})</span>'
                f'</div>'
            )
    return f'<div class="{gallery_class}">{"".join(parts)}</div>'


def _decision_html(item: Mapping[str, Any], *, is_move_in: bool) -> str:
    if is_move_in:
        return ""

    change = item["change"]
    final_label = item["finalLabel"]
    suggestion = item["suggestion"]
    disposition = item["decisionDisposition"]
    blocks: list[str] = []

    if change == "worse":
        if final_label is not None:
            label_text = _LABEL_DISPLAY.get(final_label, final_label)
            extra = ""
            if disposition == "overridden":
                extra = f'<span class="pill pill-accent">{_ICONS["check"]} Manager override</span>'
            elif disposition == "accepted":
                extra = '<span class="pill pill-neutral">Confirmed suggestion</span>'
            elif disposition == "human_label_stale_suggestion":
                extra = '<span class="pill pill-neutral">Manager decision (suggestion was stale)</span>'
            blocks.append(
                '<div class="decision-primary">'
                '<span class="decision-label-key">Final label</span>'
                f'<span class="pill pill-worse">{_esc(label_text)}</span>'
                f'{extra}'
                '</div>'
            )
        else:
            blocks.append(
                '<div class="decision-primary">'
                '<span class="decision-label-key">Final label</span>'
                f'<span class="pill pill-warn">{_ICONS["clock"]} Awaiting manager review</span>'
                '</div>'
            )
    elif change == "better":
        blocks.append(
            f'<p class="decision-note">Improved from {item["before"]["rating"]}/5 to {item["after"]["rating"]}/5. '
            'Counted as a rating change; no decline label applies.</p>'
        )
    elif change == "same":
        if item["after"]["note"].strip():
            blocks.append(
                f'<p class="decision-note">Rating unchanged at {item["after"]["rating"]}/5. '
                'Move-out notes and photos are retained above; no decline label applies.</p>'
            )
        else:
            blocks.append(
                f'<p class="decision-note">Rating unchanged at {item["after"]["rating"]}/5. '
                'No decline label applies.</p>'
            )
    else:
        if item["before"]["rating"] is None and item["after"]["rating"] is None:
            reason_msg = "Missing both move-in and move-out ratings. No score has been estimated."
        elif item["before"]["rating"] is None:
            reason_msg = "No move-in baseline rating was recorded. Missing historical ratings are never guessed."
        elif item["afterState"] == "not_inspected":
            reason_msg = f'Not inspected at move-out: "{_esc(item["after"]["note"])}". No score has been estimated.'
        else:
            reason_msg = "Move-out observation is pending. Rating required before advancing to repairs."
        blocks.append(f'<p class="decision-note"><strong>Can\'t compare.</strong> {reason_msg}</p>')

    if suggestion is not None:
        is_stale = bool(suggestion.get("stale"))
        suggested_value = suggestion.get("value")
        reason = suggestion.get("reason") or ""
        stale_reasons = suggestion.get("staleReasons") or []
        evidence_ids = suggestion.get("evidenceIds") or []
        rev = suggestion.get("revision")

        box_class = "suggestion-box is-stale" if is_stale else "suggestion-box"
        heading_parts: list[str] = ["<span>AI suggestion (reference only)</span>"]
        if suggested_value is not None:
            heading_parts.append(f'<span class="pill pill-neutral">{_esc(_LABEL_DISPLAY.get(suggested_value, suggested_value))}</span>')
        else:
            heading_parts.append('<span class="pill pill-neutral">Withheld / abstained</span>')
        if is_stale:
            heading_parts.append(f'<span class="pill pill-warn">{_ICONS["unsafe"]} Stale &mdash; not applied</span>')
        elif change == "worse" and final_label is None:
            heading_parts.append('<span class="pill pill-neutral">Not applied</span>')

        meta_bits: list[str] = []
        raw_source = suggestion.get("source")
        if isinstance(raw_source, str) and raw_source.strip():
            meta_bits.append(f"source: {raw_source.strip()}")
        raw_model = suggestion.get("model")
        if isinstance(raw_model, str) and raw_model.strip():
            meta_bits.append(f"model: {raw_model.strip()}")
        if rev is not None:
            meta_bits.append(f"rev {rev}")
        if evidence_ids:
            meta_bits.append(f"evidence: {', '.join(evidence_ids)}")
        if stale_reasons:
            labels = [_STALE_REASON_DISPLAY.get(r, r) for r in stale_reasons if isinstance(r, str) and r.strip()]
            if labels:
                meta_bits.append(f"stale reason: {', '.join(labels)}")

        reason_html = f'<p class="suggestion-reason">{_esc(reason)}</p>' if reason else ""
        meta_html = f'<p class="suggestion-meta">{_esc(" · ".join(meta_bits))}</p>' if meta_bits else ""
        blocks.append(
            f'<div class="{box_class}">'
            f'<div class="suggestion-head">{"".join(heading_parts)}</div>'
            f'{reason_html}'
            f'{meta_html}'
            f'</div>'
        )

    return f'<div class="decision-strip">{"".join(blocks)}</div>'


def _readiness_pill(readiness: str) -> str:
    if readiness == "baseline":
        return f'<span class="pill pill-accent">{_ICONS["check"]} Baseline record</span>'
    if readiness == "reviewed":
        return f'<span class="pill pill-better">{_ICONS["check"]} Review complete</span>'
    if readiness == "reviewed_with_uninspected":
        return f'<span class="pill pill-uncomparable">{_ICONS["clock"]} Reviewed &middot; uninspected items</span>'
    return f'<span class="pill pill-warn">{_ICONS["clock"]} Draft &mdash; review incomplete</span>'


def _render_header(meta: Mapping[str, Any], summary: Mapping[str, Any]) -> str:
    is_move_in = meta["kind"] == "move_in"
    eyebrow = "Move-in baseline report" if is_move_in else "Move-out comparison report"
    prop = meta["propertyName"] or "Apartment"
    unit = meta["unit"]
    title = f"{prop} · Unit {unit}" if unit else prop
    unit_id_chip = f'<span class="unit-id-chip">{_esc(meta["unitId"])}</span>' if meta.get("unitId") else ""

    dt_items: list[tuple[str, str, bool]] = []
    dt_items.append(("Move-in date", _format_date(meta["moveInDate"]), False))
    if not is_move_in:
        dt_items.append(("Move-out date", _format_date(meta["moveOutDate"]), False))
        if meta["observationDate"] and meta["observationDate"] != meta["moveOutDate"]:
            dt_items.append(("Observation date", _format_date(meta["observationDate"]), False))
    dt_items.append(("Generated", _format_utc(meta["generatedAt"]), False))
    if meta.get("revision") is not None:
        dt_items.append(("Draft revision", f"r{meta['revision']}", True))
    if meta.get("reportId"):
        dt_items.append(("Report ID", meta["reportId"], True))

    meta_html = "".join(
        f'<div class="meta-item"><dt>{_esc(label)}</dt><dd{" class=\"mono\"" if is_mono else ""}>{_esc(val)}</dd></div>'
        for label, val, is_mono in dt_items
    )

    subtitle = (
        f'{summary["roomCount"]} {"room" if summary["roomCount"] == 1 else "rooms"} &middot; '
        f'{summary["totalItems"]} {"checklist item" if summary["totalItems"] == 1 else "checklist items"}'
    )
    if not is_move_in:
        subtitle += (
            f' &middot; {summary["pairedPhotoItemCount"]} paired photo '
            f'{"item" if summary["pairedPhotoItemCount"] == 1 else "items"}'
        )

    return (
        '<header class="card report-header">'
        '<div class="header-top">'
        f'<div class="eyebrow-group"><span class="eyebrow">{_esc(eyebrow)}</span>{unit_id_chip}</div>'
        f'{_readiness_pill(summary["readiness"])}'
        '</div>'
        f'<h1 class="property-title">{_esc(title)}</h1>'
        f'<p class="property-subtitle">{subtitle}</p>'
        f'<dl class="meta-grid">{meta_html}</dl>'
        '<p class="disclaimer">'
        'Manager-owned condition record. Comparisons reflect recorded ratings, notes, and evidence. '
        'This report does not assign fault, decide liability, or determine who pays for repairs.'
        '</p>'
        '</header>'
    )


def _render_summary(meta: Mapping[str, Any], summary: Mapping[str, Any]) -> str:
    is_move_in = meta["kind"] == "move_in"
    counts = summary["counts"]
    total = summary["totalItems"]

    if is_move_in:
        rated_baseline = total - len(summary["missingBaselineItemIds"])
        kpis = [
            ("", total, "Total items"),
            ("", summary["roomCount"], "Rooms"),
            ("", rated_baseline, "Rated baseline"),
            ("kpi-uncomp", len(summary["missingBaselineItemIds"]), "Not rated"),
            ("kpi-unsafe" if summary["unsafeCount"] else "", summary["unsafeCount"], "Unsafe (1/5)"),
        ]
        bar_html = ""
    else:
        kpis = [
            ("", total, "Total items"),
            ("", summary["changedCount"], "Rating changes"),
            ("kpi-worse", counts["worse"], "Deteriorated"),
            ("kpi-better", counts["better"], "Improved"),
            ("", counts["same"], "Unchanged"),
            ("kpi-uncomp", counts["uncomparable"], "Can't compare"),
            ("kpi-unsafe" if summary["unsafeCount"] else "", summary["unsafeCount"], "Unsafe (1/5)"),
        ]
        if total > 0:
            segs = []
            for key, css in (
                ("worse", "seg-worse"),
                ("better", "seg-better"),
                ("same", "seg-same"),
                ("uncomparable", "seg-uncomparable"),
            ):
                if counts[key] > 0:
                    segs.append(f'<div class="outcome-bar-seg {css}" style="flex-grow:{counts[key]}"></div>')
            aria = _esc(
                f"Comparison breakdown: {counts['worse']} deteriorated, {counts['better']} improved, "
                f"{counts['same']} unchanged, {counts['uncomparable']} uncomparable."
            )
            bar_html = (
                '<div class="outcome-bar-wrap">'
                f'<div class="outcome-bar" role="img" aria-label="{aria}">{"".join(segs)}</div>'
                '<div class="bar-legend">'
                f'<span><i class="legend-dot seg-worse"></i>Deteriorated ({counts["worse"]})</span>'
                f'<span><i class="legend-dot seg-better"></i>Improved ({counts["better"]})</span>'
                f'<span><i class="legend-dot seg-same"></i>Unchanged ({counts["same"]})</span>'
                f'<span><i class="legend-dot seg-uncomparable"></i>Can\'t compare ({counts["uncomparable"]})</span>'
                '</div>'
                '</div>'
            )
        else:
            bar_html = ""

    kpi_html = "".join(
        f'<div class="kpi{" " + cls if cls else ""}"><div class="kpi-value">{val}</div><div class="kpi-label">{_esc(lbl)}</div></div>'
        for cls, val, lbl in kpis
    )

    chips: list[str] = []
    if not is_move_in:
        chips.append(
            f'<span class="status-chip">Rooms: {summary["roomCount"]}</span>'
        )
        if counts["worse"] > 0:
            review_cls = "status-chip chip-warn" if summary["unresolvedDeclineItemIds"] else "status-chip"
            chips.append(
                f'<span class="{review_cls}">Declines reviewed: {summary["declinesReviewedCount"]}/{counts["worse"]}</span>'
            )
        if summary["pendingItemIds"]:
            chips.append(
                f'<span class="status-chip chip-warn">Pending observations: {len(summary["pendingItemIds"])}</span>'
            )
        if summary["notInspectedItemIds"]:
            chips.append(
                f'<span class="status-chip chip-warn">Not inspected (D2): {len(summary["notInspectedItemIds"])}</span>'
            )
        if summary["missingBaselineItemIds"]:
            chips.append(
                f'<span class="status-chip">Missing baseline: {len(summary["missingBaselineItemIds"])}</span>'
            )
        if summary["newItemIds"]:
            chips.append(
                f'<span class="status-chip">New checklist items: {len(summary["newItemIds"])}</span>'
            )
        if summary["staleSuggestionItemIds"]:
            chips.append(
                f'<span class="status-chip chip-warn">Stale AI suggestions: {len(summary["staleSuggestionItemIds"])}</span>'
            )
        if summary["selectedForRepairItemIds"]:
            chips.append(
                f'<span class="status-chip">Selected for repair: {len(summary["selectedForRepairItemIds"])}</span>'
            )
        if summary["unavailablePhotoCount"]:
            chips.append(
                f'<span class="status-chip chip-warn">Unavailable photos: {summary["unavailablePhotoCount"]}</span>'
            )
        if summary["baselineOnlyUnsafeItemIds"]:
            chips.append(
                f'<span class="status-chip">Prior baseline 1/5 (no longer unsafe): {len(summary["baselineOnlyUnsafeItemIds"])}</span>'
            )
    else:
        chips.append(
            f'<span class="status-chip">Embedded photos: {summary["embeddedPhotoCount"]}</span>'
        )
        if summary["unavailablePhotoCount"]:
            chips.append(
                f'<span class="status-chip chip-warn">Unavailable photos: {summary["unavailablePhotoCount"]}</span>'
            )

    strip_html = f'<div class="status-strip">{"".join(chips)}</div>' if chips else ""
    return (
        '<section class="card summary-card" aria-labelledby="summary-heading">'
        '<h2 class="section-kicker" id="summary-heading">Overall summary</h2>'
        f'<div class="kpi-grid">{kpi_html}</div>'
        f'{bar_html}'
        f'{strip_html}'
        '</section>'
    )


def _render_safety(unsafe_items: Sequence[Mapping[str, Any]], *, is_move_in: bool) -> str:
    if not unsafe_items:
        return ""
    heading = (
        f'{len(unsafe_items)} unsafe baseline {"item" if len(unsafe_items) == 1 else "items"} (rated 1/5)'
        if is_move_in
        else f'{len(unsafe_items)} unsafe {"item" if len(unsafe_items) == 1 else "items"} requiring prompt attention (rated 1/5)'
    )
    entries = []
    for item in unsafe_items:
        note = item["note"].strip()
        snippet = f' &mdash; {_esc(note)}' if note else ""
        entries.append(
            f'<li><a href="#{item["anchor"]}">#{_esc(item["itemId"])} {_esc(item["room"])} &middot; {_esc(item["name"])}</a>{snippet}</li>'
        )
    return (
        '<section class="safety-callout" aria-labelledby="safety-heading">'
        f'<h2 class="safety-title" id="safety-heading">{_ICONS["unsafe"]}<span>{_esc(heading)}</span></h2>'
        f'<ul class="safety-list">{"".join(entries)}</ul>'
        '</section>'
    )


def _render_room_nav(rooms: Sequence[Mapping[str, Any]]) -> str:
    if len(rooms) <= 1:
        return ""
    links = []
    for room in rooms:
        flag = '<span class="room-link-flag" title="Contains unsafe item"></span>' if room["unsafeCount"] else ""
        links.append(
            f'<a class="room-link" href="#{room["anchor"]}">'
            f'{flag}'
            f'<span>{_esc(room["name"])}</span>'
            f'<span class="room-link-count">{len(room["items"])}</span>'
            f'</a>'
        )
    return (
        '<nav class="card room-nav" aria-label="Jump to room">'
        '<span class="room-nav-label">Rooms</span>'
        f'{"".join(links)}'
        '</nav>'
    )


def _render_item(item: Mapping[str, Any], *, meta: Mapping[str, Any]) -> str:
    is_move_in = meta["kind"] == "move_in"
    item_id = item["itemId"]
    name = item["name"] or f"Item {item_id}"
    item_label = f"{item['roomDisplay']} {name}"

    meta_parts: list[str] = []
    if item["ageAtMoveIn"]:
        meta_parts.append(f"Age at move-in: {item['ageAtMoveIn']}")
    expected_obs_date = meta.get("moveInDate") if is_move_in else meta.get("moveOutDate")
    if item.get("observationDate") and item["observationDate"] != expected_obs_date:
        meta_parts.append(f"Recorded {_format_date(item['observationDate'])}")
    meta_line = f'<div class="item-meta">{_esc(" · ".join(meta_parts))}</div>' if meta_parts else ""

    badges: list[str] = []
    if item["isUnsafe"]:
        badges.append(f'<span class="pill pill-unsafe">{_ICONS["unsafe"]} Unsafe</span>')
    if not is_move_in:
        change = item["change"]
        badges.append(f'<span class="pill pill-{change}">{_ICONS[change]} {_esc(_CHANGE_DISPLAY[change])}</span>')
        if item["decisionDisposition"] == "awaiting_review":
            badges.append(f'<span class="pill pill-warn">{_ICONS["clock"]} Needs label</span>')
        if item["selectedForRepair"]:
            badges.append(f'<span class="pill pill-accent">{_ICONS["wrench"]} Selected for repair</span>')
    elif item["before"]["rating"] is None:
        badges.append(f'<span class="pill pill-uncomparable">{_ICONS["uncomparable"]} Not rated</span>')

    before_day = (item.get("observationDate") if is_move_in else None) or meta["moveInDate"]
    before_note = item["before"]["note"].strip()
    before_note_html = (
        f'<p class="obs-note">{_esc(before_note)}</p>'
        if before_note
        else '<p class="obs-note is-empty">No move-in note recorded.</p>'
    )
    before_media_html = _media_html(
        item["beforeMedia"],
        side_label="Move-in",
        item_label=item_label,
        fallback_date=before_day,
    )
    before_col = (
        '<div class="obs-col">'
        '<div class="obs-header">'
        '<span class="obs-stage">Move-in</span>'
        f'<span class="obs-date">{_esc(_format_date(before_day))}</span>'
        '</div>'
        f'{_rating_html(item["before"]["rating"], state=item["beforeState"], side_label="Move-in")}'
        f'{before_note_html}'
        f'{before_media_html}'
        '</div>'
    )

    if is_move_in:
        columns_html = f'<div class="compare-grid single-col">{before_col}</div>'
    else:
        after_day = item.get("observationDate") or meta["moveOutDate"] or meta["observationDate"]
        after_note = item["after"]["note"].strip()
        if after_note:
            after_note_html = f'<p class="obs-note">{_esc(after_note)}</p>'
        elif item["afterState"] == "pending":
            after_note_html = '<p class="obs-note is-empty">Observation not yet entered.</p>'
        else:
            after_note_html = '<p class="obs-note is-empty">No move-out note recorded.</p>'
        after_media_html = _media_html(
            item["afterMedia"],
            side_label="Move-out",
            item_label=item_label,
            fallback_date=after_day,
        )
        after_col = (
            '<div class="obs-col">'
            '<div class="obs-header">'
            '<span class="obs-stage">Move-out</span>'
            f'<span class="obs-date">{_esc(_format_date(after_day))}</span>'
            '</div>'
            f'{_rating_html(item["after"]["rating"], state=item["afterState"], side_label="Move-out")}'
            f'{after_note_html}'
            f'{after_media_html}'
            '</div>'
        )
        columns_html = f'<div class="compare-grid">{before_col}{after_col}</div>'

    card_cls = "card item-card is-unsafe" if item["isUnsafe"] else "card item-card"
    return (
        f'<article class="{card_cls}" id="{item["anchor"]}">'
        '<div class="item-head">'
        '<div class="item-identity">'
        '<div class="item-title-row">'
        f'<span class="item-id-tag">#{_esc(item_id)}</span>'
        f'<h3 class="item-name">{_esc(name)}</h3>'
        '</div>'
        f'{meta_line}'
        '</div>'
        f'<div class="item-status-group">{"".join(badges)}</div>'
        '</div>'
        f'{columns_html}'
        f'{_decision_html(item, is_move_in=is_move_in)}'
        '</article>'
    )


def _render_rooms(rooms: Sequence[Mapping[str, Any]], *, meta: Mapping[str, Any]) -> str:
    if not rooms:
        return '<section class="card empty-state"><p>No checklist items were recorded for this inspection.</p></section>'

    is_move_in = meta["kind"] == "move_in"
    sections: list[str] = []
    for room in rooms:
        count = len(room["items"])
        badges = [f'<span class="pill pill-neutral">{count} {"item" if count == 1 else "items"}</span>']
        if room["unsafeCount"]:
            badges.append(f'<span class="pill pill-unsafe">{room["unsafeCount"]} unsafe</span>')
        if not is_move_in:
            if room["counts"]["worse"]:
                badges.append(f'<span class="pill pill-worse">{room["counts"]["worse"]} deteriorated</span>')
            if room["counts"]["better"]:
                badges.append(f'<span class="pill pill-better">{room["counts"]["better"]} improved</span>')
            if room["counts"]["uncomparable"]:
                badges.append(f'<span class="pill pill-uncomparable">{room["counts"]["uncomparable"]} can\'t compare</span>')
        items_html = "".join(_render_item(item, meta=meta) for item in room["items"])
        sections.append(
            f'<section class="room-section" id="{room["anchor"]}" aria-labelledby="{room["anchor"]}-title">'
            '<div class="room-header">'
            f'<h2 class="room-title" id="{room["anchor"]}-title">{_esc(room["name"])}</h2>'
            f'<div class="room-badges">{"".join(badges)}</div>'
            '</div>'
            f'<div class="item-list">{items_html}</div>'
            '</section>'
        )
    return "".join(sections)


def _render_footer(meta: Mapping[str, Any]) -> str:
    ref_parts = []
    if meta.get("inspectionId"):
        ref_parts.append(f"inspection: {meta['inspectionId']}")
    if meta.get("tenancyId"):
        ref_parts.append(f"tenancy: {meta['tenancyId']}")
    if meta.get("baselineId"):
        ref_parts.append(f"baseline: {meta['baselineId']}")
    if meta.get("revision") is not None:
        ref_parts.append(f"rev: {meta['revision']}")
    ref_text = " · ".join(ref_parts)
    ref_html = f'<span class="footer-mono">{_esc(ref_text)}</span>' if ref_text else ""
    return (
        '<footer class="report-footer">'
        '<span>Standalone offline inspection report &middot; Embedded evidence requires no server or network &middot; Does not assign fault or payment responsibility.</span>'
        f'{ref_html}'
        '</footer>'
    )


def render_report(report_data: Mapping[str, Any], *, template_path: Path = TEMPLATE_PATH) -> str:
    """Render a validated ``build_report_data`` payload to standalone HTML."""
    meta = report_data["metadata"]
    summary = report_data["summary"]
    rooms = report_data["rooms"]
    unsafe_items = report_data["unsafeItems"]

    prop = meta["propertyName"] or "Apartment"
    unit = meta["unit"]
    label = "Move-in Baseline" if meta["kind"] == "move_in" else "Inspection Report"
    title = f"{prop} · Unit {unit} — {label}" if unit else f"{prop} — {label}"

    slots = {
        "__REPORT_TITLE__": _esc(title),
        "__REPORT_HEADER__": _render_header(meta, summary),
        "__REPORT_SUMMARY__": _render_summary(meta, summary),
        "__REPORT_SAFETY__": _render_safety(unsafe_items, is_move_in=(meta["kind"] == "move_in")),
        "__REPORT_ROOM_NAV__": _render_room_nav(rooms),
        "__REPORT_ROOMS__": _render_rooms(rooms, meta=meta),
        "__REPORT_FOOTER__": _render_footer(meta),
    }
    template = Path(template_path).read_text(encoding="utf-8")
    # Single-pass substitution prevents user text containing token names from being re-expanded.
    return _SLOT_PATTERN.sub(lambda match: slots.get(match.group(0), match.group(0)), template)


def generate_report(
    baseline_items: Sequence[Mapping[str, Any]],
    observations: Sequence[Mapping[str, Any]],
    *,
    metadata: Mapping[str, Any] | None = None,
    suggestions: Mapping[str, Mapping[str, Any] | None] | Sequence[Mapping[str, Any]] | None = None,
    selected_for_repair: Iterable[str] | None = None,
    current_revision: int | None = None,
    media_assets: Mapping[str, Any] | None = None,
    media_resolver: MediaResolver | None = None,
    require_reviewed: bool = False,
    require_all_rated: bool = False,
    max_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
    max_total_media_bytes: int = DEFAULT_MAX_TOTAL_MEDIA_BYTES,
    template_path: Path = TEMPLATE_PATH,
) -> dict[str, Any]:
    """Validate data, render portable HTML, and return export metadata + content."""
    data = build_report_data(
        baseline_items,
        observations,
        metadata=metadata,
        suggestions=suggestions,
        selected_for_repair=selected_for_repair,
        current_revision=current_revision,
        media_assets=media_assets,
        media_resolver=media_resolver,
        require_reviewed=require_reviewed,
        require_all_rated=require_all_rated,
        max_image_bytes=max_image_bytes,
        max_total_media_bytes=max_total_media_bytes,
    )
    html_text = render_report(data, template_path=template_path)
    encoded = html_text.encode("utf-8")
    return {
        "reportId": data["metadata"].get("reportId"),
        "filename": _safe_filename(data["metadata"]),
        "contentType": "text/html; charset=utf-8",
        "sizeBytes": len(encoded),
        "sha256": sha256(encoded).hexdigest(),
        "html": html_text,
        "metadata": data["metadata"],
        "summary": data["summary"],
    }


def _has_b4_tables(db: sqlite3.Connection) -> bool:
    rows = db.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('media_objects', 'media_links')"
    ).fetchall()
    return len(rows) == 2


def _baseline_items_with_media(
    db: sqlite3.Connection,
    checklist: Sequence[Mapping[str, Any]],
    *,
    baseline_id: str | None,
    expected_owner: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Augment frozen checklist entries with verified baseline photo IDs when present in B4."""
    items = [dict(entry) for entry in checklist]
    if baseline_id is None or not _has_b4_tables(db):
        return items
    for entry in items:
        existing_ids = list(entry.get("mediaIds") or [])
        linked = list_media(db, inspection_id=baseline_id, item_id=entry["itemId"])
        for receipt in linked:
            if expected_owner is not None and receipt.get("owner") != expected_owner:
                continue
            if receipt["mediaId"] not in existing_ids:
                existing_ids.append(receipt["mediaId"])
        if existing_ids:
            entry["mediaIds"] = existing_ids
    return items


def generate_report_from_db(
    db: sqlite3.Connection,
    inspection_id: str,
    *,
    property_name: str = "",
    unit: str = "",
    move_in_date: str | None = None,
    move_out_date: str | None = None,
    observation_date: str | None = None,
    report_id: str | None = None,
    generated_at: str | None = None,
    revision: int | None = None,
    suggestions: Mapping[str, Mapping[str, Any] | None] | Sequence[Mapping[str, Any]] | None = None,
    selected_for_repair: Iterable[str] | None = None,
    storage_root: Path | str = DEFAULT_STORAGE_ROOT,
    require_reviewed: bool = False,
    require_all_rated: bool = False,
    strict_media: bool = True,
    max_image_bytes: int = DEFAULT_MAX_IMAGE_BYTES,
    max_total_media_bytes: int = DEFAULT_MAX_TOTAL_MEDIA_BYTES,
    template_path: Path = TEMPLATE_PATH,
) -> dict[str, Any]:
    """Read-only export from B1 drafts and B4 verified private media storage."""
    try:
        draft = get_draft(db, inspection_id, revision=revision)
    except DraftError as exc:
        raise ReportError(
            str(exc),
            status=exc.status,
            field="inspectionId",
            unresolved_item_ids=exc.unresolved_item_ids,
        ) from None

    is_move_in = draft["kind"] == "move_in"
    baseline_id = draft["baselineId"]
    has_media_table = _has_b4_tables(db)

    if is_move_in:
        # Preserve exact saved-revision ratings, notes, mediaIds, and observationDate.
        obs_by_id = {entry["itemId"]: entry for entry in draft["observations"]}
        baseline_items = []
        for item in draft["checklist"]:
            obs = obs_by_id.get(item["itemId"], {})
            baseline_items.append({
                **item,
                "rating": obs.get("rating"),
                "note": obs.get("note", ""),
                "state": obs.get("state", "pending"),
                "mediaIds": list(obs.get("mediaIds") or []),
                "observationDate": obs.get("observationDate"),
            })
        observations: list[dict[str, Any]] = []
    else:
        baseline_owner = (
            {"unitId": draft["unitId"], "tenancyId": draft["tenancyId"], "inspectionId": baseline_id}
            if baseline_id
            else None
        )
        baseline_items = _baseline_items_with_media(
            db,
            draft["checklist"],
            baseline_id=baseline_id,
            expected_owner=baseline_owner,
        )
        observations = draft["observations"]

    def _resolve_from_b4(media_id: str, side: str, item_id: str) -> tuple[Mapping[str, Any], bytes] | None:
        if not has_media_table:
            if strict_media:
                raise ReportError(
                    f"Media storage is unavailable for mediaId {media_id!r}",
                    status=500,
                    item_id=item_id,
                    field="mediaIds",
                )
            return None
        expected_inspection = inspection_id if (is_move_in or side == "after") else baseline_id
        if not expected_inspection:
            return None
        owner = {
            "unitId": draft["unitId"],
            "tenancyId": draft["tenancyId"],
            "inspectionId": expected_inspection,
        }
        try:
            verify_item_media(db, inspection_id=expected_inspection, item_id=item_id, media_ids=[media_id])
            receipt, data = retrieve_media(db, media_id, owner=owner, storage_root=storage_root, verify=True)
            return receipt, data
        except MediaError as exc:
            # Always block cross-inspection access and tampered/corrupted blobs.
            if exc.status in (403, 500):
                raise ReportError(str(exc), status=exc.status, item_id=item_id, field="mediaIds") from None
            if strict_media:
                raise ReportError(str(exc), status=exc.status, item_id=item_id, field="mediaIds") from None
            return None

    metadata = {
        "reportId": report_id,
        "propertyName": property_name,
        "unit": unit,
        "unitId": draft["unitId"],
        "tenancyId": draft["tenancyId"],
        "inspectionId": draft["inspectionId"],
        "baselineId": baseline_id,
        "kind": draft["kind"],
        "revision": draft["revision"],
        "moveInDate": move_in_date,
        "moveOutDate": move_out_date,
        "observationDate": observation_date,
        "generatedAt": generated_at,
    }
    return generate_report(
        baseline_items,
        observations,
        metadata=metadata,
        suggestions=suggestions,
        selected_for_repair=selected_for_repair,
        current_revision=draft["revision"],
        media_resolver=_resolve_from_b4,
        require_reviewed=require_reviewed,
        require_all_rated=require_all_rated,
        max_image_bytes=max_image_bytes,
        max_total_media_bytes=max_total_media_bytes,
        template_path=template_path,
    )


def write_report(report_or_html: Mapping[str, Any] | str, output_path: Path | str) -> Path:
    """Write a generated report string or dict to disk as UTF-8 HTML."""
    content = report_or_html["html"] if isinstance(report_or_html, Mapping) else report_or_html
    if not isinstance(content, str):
        raise ReportError("Expected HTML string or report dict containing 'html'", field="html")
    target = Path(output_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return target
