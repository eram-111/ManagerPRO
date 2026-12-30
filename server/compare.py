"""Item comparison engine joining baseline and current inspection records.

Pure Python module with no framework or fixture dependency. Joins rows strictly
on stable string ``itemId`` values, supports reordered rows and newly added
items, preserves notes and media IDs for equal scores, and keeps suggestions
separate from manager-confirmed ``finalLabel`` decisions.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
import copy
import json
from typing import Any
from unicodedata import category

VALID_RATINGS = (1, 2, 3, 4, 5)
CHANGES = ("worse", "better", "same", "uncomparable")
LABELS = ("normal_wear", "damage", "maintenance")
STATES = ("pending", "rated", "not_inspected")

_URI_PREFIXES = ("file:", "http:", "https:", "content:", "data:", "blob:", "javascript:", "mailto:", "tel:")


class ComparisonError(ValueError):
    """Raised when comparison input violates the v1 data contract (HTTP 422)."""

    def __init__(
        self,
        message: str,
        *,
        item_id: str | None = None,
        field: str | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.item_id = item_id
        self.field = field

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"error": self.message}
        if self.item_id is not None:
            payload["itemId"] = self.item_id
        if self.field is not None:
            payload["field"] = self.field
        return payload


def _valid_id(value: Any) -> bool:
    return (isinstance(value, str) and bool(value) and value not in (".", "..")
            and "/" not in value and "\\" not in value and not value.lower().startswith(_URI_PREFIXES)
            and not any(ch.isspace() or category(ch) in ("Cc", "Cf", "Cs") for ch in value))


def _normalize_item_id(value: Any, *, field: str = "itemId") -> str:
    if not _valid_id(value):
        raise ComparisonError("Expected an opaque item ID without paths, URLs or whitespace", field=field)
    return value


def _normalize_text(value: Any, *, item_id: str | None = None, field: str) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ComparisonError(f"{field} must be a string or null", item_id=item_id, field=field)
    return value


def _normalize_media_ids(value: Any, *, item_id: str | None = None, field: str = "mediaIds") -> list[str]:
    if value is None:
        return []
    if not isinstance(value, (list, tuple)):
        raise ComparisonError(f"{field} must be a list of media ID strings", item_id=item_id, field=field)
    seen: set[str] = set()
    result: list[str] = []
    for entry in value:
        if not _valid_id(entry):
            raise ComparisonError(
                f"{field} must contain opaque IDs without paths, URLs or whitespace",
                item_id=item_id,
                field=field,
            )
        if entry in seen:
            raise ComparisonError(
                f"Duplicate ID {entry!r} in {field}",
                item_id=item_id,
                field=field,
            )
        seen.add(entry)
        result.append(entry)
    return result


def _normalize_revision(value: Any, *, item_id: str | None = None, field: str = "revision") -> int | None:
    if value is None:
        return None
    if type(value) is not int or value < 0:
        raise ComparisonError(f"{field} must be a non-negative integer", item_id=item_id, field=field)
    return value


def validate_rating(value: Any, *, item_id: str | None = None, field: str = "rating") -> int | None:
    """Validate an integer 1-5 rating or None. Rejects booleans, strings, floats, and 0."""
    if value is None:
        return None
    if type(value) is not int or value not in VALID_RATINGS:
        raise ComparisonError(
            "rating must be an integer from 1 to 5 or null",
            item_id=item_id,
            field=field,
        )
    return value


def validate_label(
    value: Any,
    *,
    change: str | None = None,
    item_id: str | None = None,
    field: str = "finalLabel",
) -> str | None:
    """Validate a change label and ensure labels are only applied to worse items."""
    if value is None:
        return None
    if not isinstance(value, str) or value not in LABELS:
        raise ComparisonError(
            f"{field} must be one of {', '.join(LABELS)} or null",
            item_id=item_id,
            field=field,
        )
    if change is not None and change != "worse":
        raise ComparisonError(
            f"{field} is only allowed when change is 'worse'",
            item_id=item_id,
            field=field,
        )
    return value


def compare_ratings(before: int | None, after: int | None) -> str:
    """Compare baseline and current ratings directly into one of four outcomes."""
    start = validate_rating(before, field="before.rating")
    end = validate_rating(after, field="after.rating")
    if start is None or end is None:
        return "uncomparable"
    if end == start:
        return "same"
    return "worse" if end < start else "better"


def _normalize_observation(
    raw: Mapping[str, Any] | None,
    *,
    item_id: str,
    side: str,
) -> tuple[dict[str, Any], str]:
    if raw is None:
        return {"rating": None, "note": "", "mediaIds": []}, "pending"
    if not isinstance(raw, Mapping):
        raise ComparisonError(f"{side} observation must be a mapping or null", item_id=item_id, field=side)

    rating = validate_rating(raw.get("rating"), item_id=item_id, field=f"{side}.rating")
    note = _normalize_text(raw.get("note"), item_id=item_id, field=f"{side}.note")
    media_ids = _normalize_media_ids(raw.get("mediaIds"), item_id=item_id, field=f"{side}.mediaIds")
    state = raw.get("state")

    if state is not None:
        if not isinstance(state, str) or state not in STATES:
            raise ComparisonError(
                f"{side}.state must be one of {', '.join(STATES)}",
                item_id=item_id,
                field=f"{side}.state",
            )
        if state == "rated" and rating is None:
            raise ComparisonError(
                "rated observation requires an integer rating from 1 to 5",
                item_id=item_id,
                field=f"{side}.rating",
            )
        if state == "pending" and rating is not None:
            raise ComparisonError(
                "pending observation cannot have a rating",
                item_id=item_id,
                field=f"{side}.rating",
            )
        if state == "not_inspected":
            if rating is not None:
                raise ComparisonError(
                    "not_inspected observation cannot have a rating",
                    item_id=item_id,
                    field=f"{side}.rating",
                )
            if not note.strip():
                raise ComparisonError(
                    "not_inspected observation requires a reason note",
                    item_id=item_id,
                    field=f"{side}.note",
                )
        resolved_state = state
    elif rating is not None:
        resolved_state = "rated"
    elif note.strip():
        resolved_state = "not_inspected"
    else:
        resolved_state = "pending"

    return {"rating": rating, "note": note, "mediaIds": media_ids}, resolved_state


def _normalize_suggestion(
    raw: Mapping[str, Any] | None,
    *,
    item_id: str,
    before_rating: int | None,
    after_rating: int | None,
    change: str,
    current_revision: int | None,
) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, Mapping):
        raise ComparisonError("suggestion must be a mapping or null", item_id=item_id, field="suggestion")

    if "itemId" in raw:
        suggestion_item_id = _normalize_item_id(raw.get("itemId"), field="suggestion.itemId")
        if suggestion_item_id != item_id:
            raise ComparisonError(
                "suggestion itemId does not match row itemId",
                item_id=item_id,
                field="suggestion.itemId",
            )

    value = validate_label(raw.get("value"), item_id=item_id, field="suggestion.value")
    reason = _normalize_text(raw.get("reason"), item_id=item_id, field="suggestion.reason")
    evidence_ids = _normalize_media_ids(
        raw.get("evidenceIds"),
        item_id=item_id,
        field="suggestion.evidenceIds",
    )
    revision = _normalize_revision(raw.get("revision"), item_id=item_id, field="suggestion.revision")

    stale_reasons: list[str] = []
    if "stale" in raw:
        if not isinstance(raw.get("stale"), bool):
            raise ComparisonError("suggestion.stale must be a boolean", item_id=item_id, field="suggestion.stale")
        if raw["stale"]:
            raw_reasons = raw.get("staleReasons")
            if isinstance(raw_reasons, list) and raw_reasons and all(
                isinstance(r, str) and r.strip() for r in raw_reasons
            ):
                stale_reasons.extend(reason.strip() for reason in raw_reasons)
            else:
                stale_reasons.append("marked_stale")
    if current_revision is not None:
        if revision is None:
            stale_reasons.append("revision_missing")
        elif revision != current_revision:
            stale_reasons.append("revision_mismatch")
    if "beforeRating" in raw:
        expected_before = validate_rating(
            raw.get("beforeRating"),
            item_id=item_id,
            field="suggestion.beforeRating",
        )
        if expected_before != before_rating:
            stale_reasons.append("rating_changed")
    if "afterRating" in raw:
        expected_after = validate_rating(
            raw.get("afterRating"),
            item_id=item_id,
            field="suggestion.afterRating",
        )
        if expected_after != after_rating:
            stale_reasons.append("rating_changed")

    if change != "worse":
        if not stale_reasons:
            if value is not None:
                raise ComparisonError(
                    "label suggestion is only allowed when change is 'worse'",
                    item_id=item_id,
                    field="suggestion.value",
                )
        else:
            stale_reasons.append("not_worse")

    stale_reasons = list(dict.fromkeys(stale_reasons))

    if value is not None and not stale_reasons and not reason.strip():
        raise ComparisonError(
            "label suggestion requires a non-empty reason",
            item_id=item_id,
            field="suggestion.reason",
        )

    normalized = copy.deepcopy(dict(raw))
    normalized["itemId"] = item_id
    normalized["value"] = value
    normalized["reason"] = reason
    normalized["evidenceIds"] = evidence_ids
    if revision is not None or "revision" in raw:
        normalized["revision"] = revision
    normalized["stale"] = bool(stale_reasons)
    if stale_reasons:
        normalized["staleReasons"] = stale_reasons
    else:
        normalized.pop("staleReasons", None)
    # Extra provider metadata also crosses the JSON response boundary.
    try:
        json.dumps(normalized, allow_nan=False)
    except (TypeError, ValueError, RecursionError):
        raise ComparisonError("Invalid JSON in suggestion", item_id=item_id, field="suggestion") from None
    return normalized


def _index_records(records: Sequence[Mapping[str, Any]], *, label: str) -> dict[str, Mapping[str, Any]]:
    if isinstance(records, (str, bytes, Mapping)) or not isinstance(records, Iterable):
        raise ComparisonError(f"{label} must be a sequence of item mappings", field=label)
    indexed: dict[str, Mapping[str, Any]] = {}
    for entry in records:
        if not isinstance(entry, Mapping):
            raise ComparisonError(f"{label} entries must be mappings", field=label)
        item_id = _normalize_item_id(entry.get("itemId"), field=f"{label}.itemId")
        if item_id in indexed:
            raise ComparisonError(f"Duplicate {label} itemId {item_id!r}", item_id=item_id, field=label)
        indexed[item_id] = entry
    return indexed


def _index_suggestions(
    suggestions: Mapping[str, Mapping[str, Any] | None] | Sequence[Mapping[str, Any]] | None,
) -> dict[str, Mapping[str, Any] | None]:
    if suggestions is None:
        return {}
    if isinstance(suggestions, Mapping):
        indexed: dict[str, Mapping[str, Any] | None] = {}
        for key, entry in suggestions.items():
            item_id = _normalize_item_id(key, field="suggestions")
            if entry is None:
                indexed[item_id] = None
                continue
            if not isinstance(entry, Mapping):
                raise ComparisonError("suggestion must be a mapping or null", item_id=item_id, field="suggestions")
            if "itemId" in entry and _normalize_item_id(entry.get("itemId"), field="suggestions.itemId") != item_id:
                raise ComparisonError(
                    "suggestion key does not match suggestion itemId",
                    item_id=item_id,
                    field="suggestions.itemId",
                )
            indexed[item_id] = entry
        return indexed
    return _index_records(suggestions, label="suggestions")


def _normalize_selected(
    selected_for_repair: Iterable[str] | None,
    *,
    known_ids: set[str],
) -> set[str] | None:
    if selected_for_repair is None:
        return None
    if isinstance(selected_for_repair, (str, bytes, Mapping)):
        raise ComparisonError(
            "selectedForRepair must be a collection of item ID strings",
            field="selectedForRepair",
        )
    selected: set[str] = set()
    for entry in selected_for_repair:
        item_id = _normalize_item_id(entry, field="selectedForRepair")
        if item_id not in known_ids:
            raise ComparisonError(
                f"Unknown itemId {item_id!r} in selectedForRepair",
                item_id=item_id,
                field="selectedForRepair",
            )
        selected.add(item_id)
    return selected


def compare_row(
    baseline_item: Mapping[str, Any] | None,
    observation: Mapping[str, Any] | None,
    *,
    suggestion: Mapping[str, Any] | None = None,
    selected_for_repair: bool | None = None,
    current_revision: int | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Compare a single baseline item and observation, returning ``(row, meta)``."""
    if baseline_item is None and observation is None:
        raise ComparisonError("At least one of baseline_item or observation is required")

    if baseline_item is not None and not isinstance(baseline_item, Mapping):
        raise ComparisonError("baseline item must be a mapping", field="baseline")
    if observation is not None and not isinstance(observation, Mapping):
        raise ComparisonError("observation must be a mapping", field="observations")

    base_id = _normalize_item_id(baseline_item.get("itemId"), field="baseline.itemId") if baseline_item else None
    obs_id = _normalize_item_id(observation.get("itemId"), field="observations.itemId") if observation else None
    if base_id is not None and obs_id is not None and base_id != obs_id:
        raise ComparisonError("Baseline and observation itemId do not match", item_id=obs_id, field="itemId")
    item_id = base_id if base_id is not None else obs_id
    assert item_id is not None

    revision = _normalize_revision(current_revision, item_id=item_id, field="revision")

    meta_source = baseline_item if baseline_item is not None else observation
    assert meta_source is not None
    room = _normalize_text(meta_source.get("room"), item_id=item_id, field="room")
    name = _normalize_text(meta_source.get("name"), item_id=item_id, field="name")
    age_at_move_in = _normalize_text(meta_source.get("ageAtMoveIn"), item_id=item_id, field="ageAtMoveIn")

    if baseline_item is not None and observation is not None and observation.get("room") is not None:
        obs_room = _normalize_text(observation.get("room"), item_id=item_id, field="observations.room")
        if obs_room.strip() and room.strip() and obs_room.strip() != room.strip():
            raise ComparisonError(
                f"Observation room {obs_room!r} does not match baseline room {room!r}",
                item_id=item_id,
                field="room",
            )

    before, _ = _normalize_observation(baseline_item, item_id=item_id, side="before")
    after, after_state = _normalize_observation(observation, item_id=item_id, side="after")
    change = compare_ratings(before["rating"], after["rating"])

    final_label = validate_label(
        observation.get("finalLabel") if observation is not None else None,
        change=change,
        item_id=item_id,
        field="finalLabel",
    )

    normalized_suggestion = _normalize_suggestion(
        suggestion,
        item_id=item_id,
        before_rating=before["rating"],
        after_rating=after["rating"],
        change=change,
        current_revision=revision,
    )

    # Prior revisions may refer to media that has since been removed.
    if normalized_suggestion and not normalized_suggestion["stale"]:
        linked = set(before["mediaIds"]) | set(after["mediaIds"])
        if not linked.issuperset(normalized_suggestion["evidenceIds"]):
            raise ComparisonError(
                "Suggested evidence must be linked to this item",
                item_id=item_id,
                field="suggestion.evidenceIds",
            )

    if selected_for_repair is None:
        raw_selected = observation.get("selectedForRepair", False) if observation is not None else False
        if not isinstance(raw_selected, bool):
            raise ComparisonError(
                "selectedForRepair must be a boolean",
                item_id=item_id,
                field="selectedForRepair",
            )
        selected = raw_selected
    else:
        if not isinstance(selected_for_repair, bool):
            raise ComparisonError(
                "selectedForRepair must be a boolean",
                item_id=item_id,
                field="selectedForRepair",
            )
        selected = selected_for_repair

    row: dict[str, Any] = {
        "itemId": item_id,
        "room": room,
        "name": name,
        "ageAtMoveIn": age_at_move_in,
        "before": before,
        "after": after,
        "change": change,
        "suggestion": normalized_suggestion,
        "finalLabel": final_label,
        "selectedForRepair": selected,
    }
    meta: dict[str, Any] = {
        "isNew": baseline_item is None,
        "afterState": after_state,
        "staleSuggestion": bool(normalized_suggestion and normalized_suggestion["stale"]),
    }
    return row, meta


def compare_inspections(
    baseline_items: Sequence[Mapping[str, Any]],
    observations: Sequence[Mapping[str, Any]],
    *,
    suggestions: Mapping[str, Mapping[str, Any] | None] | Sequence[Mapping[str, Any]] | None = None,
    selected_for_repair: Iterable[str] | None = None,
    current_revision: int | None = None,
) -> dict[str, Any]:
    """Join baseline items and current observations by stable ``itemId``.

    Rows are returned in baseline order, followed by any new items present only
    in ``observations``. Missing observations remain ``pending`` and evaluate to
    ``uncomparable``. Suggested labels are never substituted into ``finalLabel``.
    When ``selected_for_repair`` is passed (including an empty collection), it
    overrides per-observation ``selectedForRepair`` flags.
    """
    revision = _normalize_revision(current_revision, field="revision")
    baseline_by_id = _index_records(baseline_items, label="baseline")
    observations_by_id = _index_records(observations, label="observations")
    suggestions_by_id = _index_suggestions(suggestions)

    ordered_ids = list(baseline_by_id)
    for item_id in observations_by_id:
        if item_id not in baseline_by_id:
            ordered_ids.append(item_id)
    known_ids = set(ordered_ids)

    unknown_suggestions = [item_id for item_id in suggestions_by_id if item_id not in known_ids]
    if unknown_suggestions:
        bad_id = unknown_suggestions[0]
        raise ComparisonError(
            f"Unknown itemId {bad_id!r} in suggestions",
            item_id=bad_id,
            field="suggestions",
        )

    selected_set = _normalize_selected(selected_for_repair, known_ids=known_ids)

    rows: list[dict[str, Any]] = []
    counts = {key: 0 for key in CHANGES}
    missing_baseline_ids: list[str] = []
    new_item_ids: list[str] = []
    pending_ids: list[str] = []
    not_inspected_ids: list[str] = []
    unrated_current_ids: list[str] = []
    unresolved_decline_ids: list[str] = []
    stale_suggestion_ids: list[str] = []
    selected_ids: list[str] = []

    for item_id in ordered_ids:
        row, meta = compare_row(
            baseline_by_id.get(item_id),
            observations_by_id.get(item_id),
            suggestion=suggestions_by_id.get(item_id),
            selected_for_repair=(item_id in selected_set) if selected_set is not None else None,
            current_revision=revision,
        )
        rows.append(row)
        counts[row["change"]] += 1

        if meta["isNew"]:
            new_item_ids.append(item_id)
        if row["before"]["rating"] is None:
            missing_baseline_ids.append(item_id)
        if meta["afterState"] == "pending":
            pending_ids.append(item_id)
            unrated_current_ids.append(item_id)
        elif meta["afterState"] == "not_inspected":
            not_inspected_ids.append(item_id)
            unrated_current_ids.append(item_id)
        if row["change"] == "worse" and row["finalLabel"] is None:
            unresolved_decline_ids.append(item_id)
        if meta["staleSuggestion"]:
            stale_suggestion_ids.append(item_id)
        if row["selectedForRepair"]:
            selected_ids.append(item_id)

    return {
        "rows": rows,
        "summary": {
            "totalItems": len(rows),
            "changedCount": counts["worse"] + counts["better"],
            "counts": counts,
            "missingBaselineItemIds": missing_baseline_ids,
            "newItemIds": new_item_ids,
            "pendingItemIds": pending_ids,
            "notInspectedItemIds": not_inspected_ids,
            "unratedCurrentItemIds": unrated_current_ids,
            "unresolvedDeclineItemIds": unresolved_decline_ids,
            "staleSuggestionItemIds": stale_suggestion_ids,
            "selectedForRepairItemIds": selected_ids,
        },
    }
