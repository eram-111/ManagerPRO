import type { Item } from './data';

export const SCORES = [1, 2, 3, 4, 5] as const;
export type Rating = typeof SCORES[number];

export const LABELS = ['normal_wear', 'damage', 'maintenance'] as const;
export type Label = typeof LABELS[number];

export const CHANGES = ['worse', 'better', 'same', 'uncomparable'] as const;
export type Change = typeof CHANGES[number];

export type ObservationState = 'pending' | 'not_inspected' | 'rated';

export const CONDITION_NAMES: Record<Rating, string> = {
  1: 'Unsafe',
  2: 'Poor',
  3: 'Fair',
  4: 'Good',
  5: 'Excellent',
};

export const LABEL_TITLES: Record<Label, string> = {
  normal_wear: 'Normal wear',
  damage: 'Damage',
  maintenance: 'Maintenance',
};

export const LABEL_DESCRIPTIONS: Record<Label, string> = {
  normal_wear: 'Gradual aging or ordinary use',
  damage: 'Physical harm beyond ordinary use',
  maintenance: 'Upkeep, safety or function check',
};

export const CHANGE_TITLES: Record<Change, string> = {
  worse: 'Declined',
  better: 'Improved',
  same: 'No change',
  uncomparable: "Can't compare",
};

export type ChecklistItem = {
  itemId: string;
  room: string;
  name: string;
  ageAtMoveIn?: string | null;
  rating: number | null;
  note?: string | null;
  mediaIds?: string[];
};

export type UninspectedHistoryEntry = {
  itemId: string;
  state: 'not_inspected';
  rating: null;
  note: string;
  mediaIds: string[];
  finalLabel: Label | null;
  observedAt: string;
  observationDate?: string | null;
};

export type Observation = {
  itemId: string;
  note: string;
  mediaIds: string[];
  finalLabel: Label | null;
  observationDate?: string | null;
  room?: string;
  name?: string;
  ageAtMoveIn?: string | null;
} & (
  | { state: 'pending'; rating: null }
  | { state: 'not_inspected'; rating: null; observedAt: string }
  | { state: 'rated'; rating: Rating }
);

export type LabelSuggestion = {
  itemId: string;
  revision: number | null;
  purpose?: 'label';
  value: Label | null;
  reason: string;
  source?: string;
  observation?: string;
  model?: string;
  evidenceIds: string[];
  beforeRating?: number | null;
  afterRating?: number | null;
  stale?: boolean;
  staleReasons?: string[];
};

export type NormalizedSuggestion = LabelSuggestion & {
  stale: boolean;
  staleReasons: string[];
};

export type UnresolvedSuggestionPrompt = {
  itemId: string;
  prompt: string;
};

export type LabelSuggestionRequest = {
  purpose: 'label';
  revision: number;
  itemIds: string[];
  evidenceIds: [];
};

export type LabelSuggestionResponse = {
  inspectionId: string;
  revision: number;
  suggestions: LabelSuggestion[];
  unresolvedItemIds: string[];
  unresolved: UnresolvedSuggestionPrompt[];
};

export type ReviewDraft = {
  inspectionId: string;
  unitId: string;
  kind: 'move_out' | 'move_in';
  step: 'capture' | 'review' | 'repairs';
  room: string | null;
  skippedAI: boolean;
  items: ChecklistItem[];
  observations: Observation[];
  history: UninspectedHistoryEntry[];
  revision?: number;
  observationDate?: string | null;
  suggestions?: Record<string, LabelSuggestion>;
};

export type SideObservation = {
  rating: Rating | null;
  note: string;
  mediaIds: string[];
};

export type ComparisonRow = {
  itemId: string;
  room: string;
  name: string;
  ageAtMoveIn: string;
  before: SideObservation;
  after: SideObservation;
  change: Change;
  suggestion: NormalizedSuggestion | null;
  finalLabel: Label | null;
  selectedForRepair: boolean;
};

export type DecisionState = 'none' | 'unresolved' | 'confirmed' | 'overridden' | 'manual';

export type ReviewRow = {
  row: ComparisonRow;
  afterState: ObservationState;
  isNew: boolean;
  missingBaseline: boolean;
  needsRating: boolean;
  canLabel: boolean;
  needsLabel: boolean;
  isUnsafe: boolean;
  observedAt: string | null;
  observationDate: string | null;
  history: UninspectedHistoryEntry[];
  decisionState: DecisionState;
};

export type ReviewRoomGroup = {
  room: string;
  rows: ReviewRow[];
  totalCount: number;
  unratedCount: number;
  unresolvedDeclineCount: number;
  worseCount: number;
  unsafeCount: number;
};

export type ReviewSummary = {
  totalItems: number;
  changedCount: number;
  counts: Record<Change, number>;
  missingBaselineItemIds: string[];
  newItemIds: string[];
  pendingItemIds: string[];
  notInspectedItemIds: string[];
  unratedCurrentItemIds: string[];
  unresolvedDeclineItemIds: string[];
  staleSuggestionItemIds: string[];
  unsafeItemIds: string[];
  unresolvedOrderItemIds: string[];
  canAdvance: boolean;
};

export type ReviewModel = {
  rows: ReviewRow[];
  rooms: ReviewRoomGroup[];
  summary: ReviewSummary;
};

const URI_PREFIXES = [
  'file:', 'http:', 'https:', 'content:', 'data:', 'blob:', 'javascript:', 'mailto:', 'tel:',
];

// Matches B1/B2/B3/B4 opaque ID validation (rejects paths, dot segments, URI schemes, whitespace and Cc/Cf/Cs).
export function isOpaqueId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..') return false;
  if (value.includes('/') || value.includes('\\')) return false;
  const lower = value.toLowerCase();
  if (URI_PREFIXES.some(prefix => lower.startsWith(prefix))) return false;
  return !/[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}

export function isValidRating(value: unknown): value is Rating {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

export function isValidLabel(value: unknown): value is Label {
  return typeof value === 'string' && (LABELS as readonly string[]).includes(value);
}

export function compareRatings(before: number | null | undefined, after: number | null | undefined): Change {
  const start = isValidRating(before) ? before : null;
  const end = isValidRating(after) ? after : null;
  if (start === null || end === null) return 'uncomparable';
  if (end === start) return 'same';
  return end < start ? 'worse' : 'better';
}

export function localIsoDate(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatScore(rating: number | null): string {
  if (!isValidRating(rating)) return 'Not inspected';
  return `${rating}/5 · ${CONDITION_NAMES[rating]}`;
}

export function formatObservedDate(value: string | null | undefined): string {
  if (!value) return '';
  const datePart = /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0];
  if (!datePart) return value;
  const parsed = new Date(datePart + 'T12:00:00');
  if (Number.isNaN(parsed.getTime())) return datePart;
  return parsed.toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function formatStaleReasons(reasons: readonly string[]): string {
  const hasSpecific = reasons.some(r => r !== 'marked_stale' && r.trim().length > 0);
  const messages: string[] = [];
  for (const reason of reasons) {
    if (reason === 'rating_changed') messages.push('rating changed');
    else if (reason === 'note_changed') messages.push('note changed');
    else if (reason === 'not_worse') messages.push('item is no longer a decline');
    else if (reason === 'revision_mismatch' || reason === 'revision_missing') {
      messages.push('saved draft revision changed');
    } else if (reason === 'marked_stale') {
      if (!hasSpecific) messages.push('evidence changed');
    } else if (reason.trim()) {
      messages.push(reason.trim().replace(/_/g, ' '));
    }
  }
  const unique = [...new Set(messages)];
  if (!unique.length) return 'Outdated suggestion';
  return 'Stale: ' + unique.join(', ');
}

function dedupeOpaqueIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id === 'string' && id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function normalizeSuggestion(
  raw: LabelSuggestion | null | undefined,
  context: {
    itemId: string;
    beforeRating: Rating | null;
    afterRating: Rating | null;
    afterNote: string;
    change: Change;
    kind: 'move_out' | 'move_in';
    currentRevision: number | null;
  },
): NormalizedSuggestion | null {
  if (!raw) return null;
  if (raw.itemId && raw.itemId !== context.itemId) return null;

  const value = raw.value === null ? null : isValidLabel(raw.value) ? raw.value : null;
  if (raw.value !== null && value === null) return null;

  const reason = typeof raw.reason === 'string' ? raw.reason : '';
  const revision = typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 0
    ? raw.revision
    : null;
  const staleReasons: string[] = [];

  if (raw.stale) {
    if (Array.isArray(raw.staleReasons) && raw.staleReasons.some(r => typeof r === 'string' && r.trim())) {
      for (const r of raw.staleReasons) {
        if (typeof r === 'string' && r.trim()) staleReasons.push(r.trim());
      }
    } else {
      staleReasons.push('marked_stale');
    }
  }

  if (context.currentRevision !== null) {
    if (revision === null) staleReasons.push('revision_missing');
    else if (revision !== context.currentRevision) staleReasons.push('revision_mismatch');
  }

  if (raw.beforeRating !== undefined) {
    const expectedBefore = isValidRating(raw.beforeRating) ? raw.beforeRating : null;
    if (expectedBefore !== context.beforeRating) staleReasons.push('rating_changed');
  }

  if (raw.afterRating !== undefined) {
    const expectedAfter = isValidRating(raw.afterRating) ? raw.afterRating : null;
    if (expectedAfter !== context.afterRating) staleReasons.push('rating_changed');
  }

  if (typeof raw.observation === 'string' && raw.observation.trim() !== context.afterNote.trim()) {
    staleReasons.push('note_changed');
  }

  if (context.kind === 'move_in' || context.change !== 'worse') {
    staleReasons.push('not_worse');
  }

  const uniqueReasons = [...new Set(staleReasons)];
  if (value !== null && uniqueReasons.length === 0 && !reason.trim()) {
    return null;
  }
  return {
    ...raw,
    itemId: context.itemId,
    revision,
    value,
    reason,
    evidenceIds: dedupeOpaqueIds(raw.evidenceIds),
    stale: uniqueReasons.length > 0,
    staleReasons: uniqueReasons,
  };
}

export function buildReviewModel(
  draft: ReviewDraft,
  options?: {
    suggestions?: Record<string, LabelSuggestion | undefined>;
    currentRevision?: number | null;
  },
): ReviewModel {
  const baselineById = new Map<string, ChecklistItem>();
  for (const item of draft.items) {
    if (!baselineById.has(item.itemId)) baselineById.set(item.itemId, item);
  }

  const obsById = new Map<string, Observation>();
  for (const obs of draft.observations) {
    if (!obsById.has(obs.itemId)) obsById.set(obs.itemId, obs);
  }

  const historyById = new Map<string, UninspectedHistoryEntry[]>();
  for (const entry of draft.history ?? []) {
    const list = historyById.get(entry.itemId) ?? [];
    list.push(entry);
    historyById.set(entry.itemId, list);
  }

  const orderedIds: string[] = [...baselineById.keys()];
  for (const itemId of obsById.keys()) {
    if (!baselineById.has(itemId)) orderedIds.push(itemId);
  }

  const suggestionSource = options?.suggestions ?? draft.suggestions ?? {};
  const currentRevision = options?.currentRevision !== undefined
    ? options.currentRevision
    : (typeof draft.revision === 'number' && Number.isInteger(draft.revision) && draft.revision >= 0
      ? draft.revision
      : null);

  const rows: ReviewRow[] = [];
  const roomMap = new Map<string, ReviewRoomGroup>();
  const counts: Record<Change, number> = { worse: 0, better: 0, same: 0, uncomparable: 0 };
  const missingBaselineItemIds: string[] = [];
  const newItemIds: string[] = [];
  const pendingItemIds: string[] = [];
  const notInspectedItemIds: string[] = [];
  const unratedCurrentItemIds: string[] = [];
  const unresolvedDeclineItemIds: string[] = [];
  const staleSuggestionItemIds: string[] = [];
  const unsafeItemIds: string[] = [];

  for (const itemId of orderedIds) {
    const baseline = baselineById.get(itemId);
    const obs = obsById.get(itemId);
    const isNew = !baseline;

    const room = (baseline?.room ?? obs?.room ?? 'Other').trim() || 'Other';
    const name = (baseline?.name ?? obs?.name ?? `Item ${itemId}`).trim() || `Item ${itemId}`;
    const ageAtMoveIn = baseline?.ageAtMoveIn ?? obs?.ageAtMoveIn ?? '';

    const beforeRating: Rating | null = isValidRating(baseline?.rating) ? baseline.rating : null;
    const before: SideObservation = {
      rating: beforeRating,
      note: baseline?.note ?? '',
      mediaIds: dedupeOpaqueIds(baseline?.mediaIds),
    };

    const afterState: ObservationState = obs ? obs.state : 'pending';
    const afterRating: Rating | null = obs && obs.state === 'rated' && isValidRating(obs.rating)
      ? obs.rating
      : null;
    const after: SideObservation = {
      rating: afterRating,
      note: obs?.note ?? '',
      mediaIds: dedupeOpaqueIds(obs?.mediaIds),
    };

    const change = draft.kind === 'move_in' ? 'uncomparable' : compareRatings(before.rating, after.rating);
    const canLabel = draft.kind !== 'move_in' && change === 'worse';
    const finalLabel: Label | null = canLabel && isValidLabel(obs?.finalLabel) ? obs.finalLabel : null;

    const suggestion = normalizeSuggestion(suggestionSource[itemId], {
      itemId,
      beforeRating: before.rating,
      afterRating: after.rating,
      afterNote: after.note,
      change,
      kind: draft.kind,
      currentRevision,
    });

    const comparisonRow: ComparisonRow = {
      itemId,
      room,
      name,
      ageAtMoveIn: ageAtMoveIn ?? '',
      before,
      after,
      change,
      suggestion,
      finalLabel,
      selectedForRepair: false,
    };

    const missingBaseline = before.rating === null;
    const needsRating = afterState !== 'rated' || after.rating === null;
    const needsLabel = canLabel && finalLabel === null;
    const isUnsafe = after.rating === 1;
    const observedAt = obs && obs.state === 'not_inspected' ? obs.observedAt : null;
    const observationDate = obs?.observationDate ?? null;
    const history = historyById.get(itemId) ?? [];

    let decisionState: DecisionState = 'none';
    if (canLabel) {
      if (finalLabel === null) {
        decisionState = 'unresolved';
      } else if (suggestion && !suggestion.stale && suggestion.value !== null) {
        decisionState = finalLabel === suggestion.value ? 'confirmed' : 'overridden';
      } else if (suggestion && suggestion.value !== null && suggestion.value !== finalLabel) {
        decisionState = 'overridden';
      } else {
        decisionState = 'manual';
      }
    }

    const reviewRow: ReviewRow = {
      row: comparisonRow,
      afterState,
      isNew,
      missingBaseline,
      needsRating,
      canLabel,
      needsLabel,
      isUnsafe,
      observedAt,
      observationDate,
      history,
      decisionState,
    };

    rows.push(reviewRow);
    counts[change]++;

    if (isNew) newItemIds.push(itemId);
    if (missingBaseline) missingBaselineItemIds.push(itemId);
    if (afterState === 'pending') {
      pendingItemIds.push(itemId);
      unratedCurrentItemIds.push(itemId);
    } else if (afterState === 'not_inspected') {
      notInspectedItemIds.push(itemId);
      unratedCurrentItemIds.push(itemId);
    } else if (after.rating === null) {
      unratedCurrentItemIds.push(itemId);
    }
    if (needsLabel) unresolvedDeclineItemIds.push(itemId);
    if (suggestion?.stale) staleSuggestionItemIds.push(itemId);
    if (isUnsafe) unsafeItemIds.push(itemId);

    let group = roomMap.get(room);
    if (!group) {
      group = {
        room,
        rows: [],
        totalCount: 0,
        unratedCount: 0,
        unresolvedDeclineCount: 0,
        worseCount: 0,
        unsafeCount: 0,
      };
      roomMap.set(room, group);
    }
    group.rows.push(reviewRow);
    group.totalCount++;
    if (needsRating) group.unratedCount++;
    if (needsLabel) group.unresolvedDeclineCount++;
    if (change === 'worse') group.worseCount++;
    if (isUnsafe) group.unsafeCount++;
  }

  // Prioritize unrated current items (blocking D2 gate) before unlabeled declines.
  const unresolvedOrderItemIds = [
    ...unratedCurrentItemIds,
    ...unresolvedDeclineItemIds.filter(id => !unratedCurrentItemIds.includes(id)),
  ];

  return {
    rows,
    rooms: [...roomMap.values()],
    summary: {
      totalItems: rows.length,
      changedCount: counts.worse + counts.better,
      counts,
      missingBaselineItemIds,
      newItemIds,
      pendingItemIds,
      notInspectedItemIds,
      unratedCurrentItemIds,
      unresolvedDeclineItemIds,
      staleSuggestionItemIds,
      unsafeItemIds,
      unresolvedOrderItemIds,
      canAdvance: unratedCurrentItemIds.length === 0,
    },
  };
}

export function nextUnresolvedItemId(model: ReviewModel, currentItemId: string | null): string | null {
  const queue = model.summary.unresolvedOrderItemIds;
  if (!queue.length) return null;
  if (!currentItemId) return queue[0];
  const index = queue.indexOf(currentItemId);
  if (index < 0 || index + 1 >= queue.length) return queue[0];
  return queue[index + 1];
}

function findOrCreateObservationIndex(draft: ReviewDraft, itemId: string): {
  observations: Observation[];
  index: number;
  current: Observation;
} {
  const observations = [...draft.observations];
  let index = observations.findIndex(row => row.itemId === itemId);
  if (index >= 0) return { observations, index, current: observations[index] };

  const baseline = draft.items.find(item => item.itemId === itemId);
  if (!baseline) throw new Error('Unknown checklist item.');

  const created: Observation = {
    itemId,
    state: 'pending',
    rating: null,
    note: '',
    mediaIds: [],
    finalLabel: null,
  };
  observations.push(created);
  index = observations.length - 1;
  return { observations, index, current: created };
}

export function setReviewRating<D extends ReviewDraft>(
  draft: D,
  itemId: string,
  rating: Rating,
  now = new Date(),
): D {
  if (!isValidRating(rating)) throw new Error('Rating must be an integer from 1 to 5.');
  const { observations, index, current } = findOrCreateObservationIndex(draft, itemId);
  if (current.state === 'rated' && current.rating === rating) return draft;

  let history = draft.history;
  if (current.state === 'not_inspected') {
    history = [
      ...history,
      {
        itemId: current.itemId,
        state: 'not_inspected',
        rating: null,
        note: current.note,
        mediaIds: [...current.mediaIds],
        finalLabel: null,
        observedAt: current.observedAt,
        ...(current.observationDate ? { observationDate: current.observationDate } : {}),
      },
    ];
  }

  const baseline = draft.items.find(item => item.itemId === itemId);
  const nextChange = draft.kind === 'move_in' ? 'uncomparable' : compareRatings(baseline?.rating ?? null, rating);
  const keptLabel = nextChange === 'worse' && isValidLabel(current.finalLabel) ? current.finalLabel : null;

  observations[index] = {
    itemId: current.itemId,
    state: 'rated',
    rating,
    mediaIds: [...current.mediaIds],
    finalLabel: keptLabel,
    // When rating a previously uninspected item later, clear the old non-inspection reason
    // (which is preserved in history) so it does not appear as the new condition note.
    note: current.state === 'not_inspected' ? '' : current.note,
    observationDate: localIsoDate(now),
    ...(current.room ? { room: current.room } : {}),
    ...(current.name ? { name: current.name } : {}),
    ...(current.ageAtMoveIn !== undefined ? { ageAtMoveIn: current.ageAtMoveIn } : {}),
  };

  return { ...draft, observations, history };
}

export function setReviewNote<D extends ReviewDraft>(draft: D, itemId: string, note: string): D {
  const { observations, index, current } = findOrCreateObservationIndex(draft, itemId);
  if (current.state === 'not_inspected' && !note.trim()) {
    throw new Error('A reason is required for Not inspected items.');
  }
  if (current.note === note) return draft;
  observations[index] = { ...current, note };
  return { ...draft, observations };
}

export function markReviewNotInspected<D extends ReviewDraft>(
  draft: D,
  itemId: string,
  reason?: string,
  now = new Date(),
): D {
  const { observations, index, current } = findOrCreateObservationIndex(draft, itemId);
  const text = reason !== undefined ? reason : current.note;
  if (!text.trim()) throw new Error('Enter a reason before marking Not inspected.');

  observations[index] = {
    itemId: current.itemId,
    state: 'not_inspected',
    rating: null,
    note: text,
    mediaIds: [...current.mediaIds],
    finalLabel: null,
    observedAt: now.toISOString(),
    observationDate: localIsoDate(now),
    ...(current.room ? { room: current.room } : {}),
    ...(current.name ? { name: current.name } : {}),
    ...(current.ageAtMoveIn !== undefined ? { ageAtMoveIn: current.ageAtMoveIn } : {}),
  };
  return { ...draft, observations };
}

export function setReviewLabel<D extends ReviewDraft>(
  draft: D,
  itemId: string,
  label: Label | null,
): D {
  if (label !== null && !isValidLabel(label)) {
    throw new Error('Invalid change label.');
  }
  const { observations, index, current } = findOrCreateObservationIndex(draft, itemId);
  if (label !== null) {
    if (draft.kind === 'move_in') {
      throw new Error('Move-in inspections do not have change labels.');
    }
    const baseline = draft.items.find(item => item.itemId === itemId);
    const change = compareRatings(baseline?.rating ?? null, current.state === 'rated' ? current.rating : null);
    if (change !== 'worse') {
      throw new Error('Only declined items can receive a change label.');
    }
  }
  if (current.finalLabel === label) return draft;
  observations[index] = { ...current, finalLabel: label };
  return { ...draft, observations };
}

export function acceptSuggestion<D extends ReviewDraft>(
  draft: D,
  itemId: string,
  suggestion: NormalizedSuggestion,
): D {
  if (suggestion.itemId !== itemId) {
    throw new Error('Suggestion does not match this item.');
  }
  if (suggestion.stale) {
    throw new Error('Cannot apply a stale suggestion. Review manually or request updated labels.');
  }
  if (suggestion.value === null) {
    throw new Error('Withheld suggestion has no label to apply.');
  }
  return setReviewLabel(draft, itemId, suggestion.value);
}

// D5 request building and stale-response protection.

export type ItemEvidenceSnapshot = {
  beforeRating: Rating | null;
  afterRating: Rating | null;
  afterNote: string;
  afterState: ObservationState;
  finalLabel: Label | null;
};

export type SuggestionRequestSnapshot = {
  requestId: number;
  inspectionId: string;
  unitId: string;
  revision: number;
  itemIds: string[];
  evidence: Record<string, ItemEvidenceSnapshot>;
};

export function buildSuggestionRequest(
  draft: ReviewDraft,
  model: ReviewModel,
  revision: number,
): LabelSuggestionRequest | null {
  if (draft.kind === 'move_in') return null;
  const itemIds = model.summary.unresolvedDeclineItemIds.filter(isOpaqueId);
  if (!itemIds.length) return null;
  if (!isOpaqueId(draft.inspectionId)) {
    throw new Error('Invalid inspection ID.');
  }
  if (!Number.isInteger(revision) || revision < 1) {
    throw new Error('Save the inspection draft on the server before requesting suggestions.');
  }
  return {
    purpose: 'label',
    revision,
    itemIds,
    evidenceIds: [],
  };
}

export function captureRequestSnapshot(
  draft: ReviewDraft,
  model: ReviewModel,
  revision: number,
  requestId: number,
  itemIds: readonly string[],
): SuggestionRequestSnapshot {
  const rowById = new Map(model.rows.map(entry => [entry.row.itemId, entry]));
  const evidence: Record<string, ItemEvidenceSnapshot> = {};
  for (const itemId of itemIds) {
    const entry = rowById.get(itemId);
    if (!entry) continue;
    evidence[itemId] = {
      beforeRating: entry.row.before.rating,
      afterRating: entry.row.after.rating,
      afterNote: entry.row.after.note,
      afterState: entry.afterState,
      finalLabel: entry.row.finalLabel,
    };
  }
  return {
    requestId,
    inspectionId: draft.inspectionId,
    unitId: draft.unitId,
    revision,
    itemIds: [...itemIds],
    evidence,
  };
}

export type ReconcileResult = {
  status: 'applied' | 'ignored_wrong_inspection' | 'ignored_stale_revision';
  suggestions: Record<string, LabelSuggestion>;
  unresolved: Record<string, string>;
  appliedCount: number;
  unresolvedCount: number;
  discardedCount: number;
};

export function reconcileSuggestionResponse(
  response: LabelSuggestionResponse,
  snapshot: SuggestionRequestSnapshot,
  currentDraft: ReviewDraft,
  currentSuggestions: Record<string, LabelSuggestion>,
  currentUnresolved: Record<string, string>,
  currentRevision: number | null,
): ReconcileResult {
  if (
    currentDraft.inspectionId !== snapshot.inspectionId ||
    currentDraft.unitId !== snapshot.unitId ||
    response.inspectionId !== snapshot.inspectionId
  ) {
    return {
      status: 'ignored_wrong_inspection',
      suggestions: currentSuggestions,
      unresolved: currentUnresolved,
      appliedCount: 0,
      unresolvedCount: 0,
      discardedCount: response.suggestions.length + response.unresolved.length,
    };
  }

  if (
    !Number.isInteger(response.revision) ||
    response.revision !== snapshot.revision ||
    (currentRevision !== null && response.revision !== currentRevision)
  ) {
    return {
      status: 'ignored_stale_revision',
      suggestions: currentSuggestions,
      unresolved: currentUnresolved,
      appliedCount: 0,
      unresolvedCount: 0,
      discardedCount: response.suggestions.length + response.unresolved.length,
    };
  }

  const currentModel = buildReviewModel(currentDraft, { currentRevision: snapshot.revision });
  const currentRowById = new Map(currentModel.rows.map(entry => [entry.row.itemId, entry]));
  const requestedSet = new Set(snapshot.itemIds);

  const nextSuggestions: Record<string, LabelSuggestion> = { ...currentSuggestions };
  const nextUnresolved: Record<string, string> = { ...currentUnresolved };
  let appliedCount = 0;
  let unresolvedCount = 0;
  let discardedCount = 0;

  const itemUnchanged = (itemId: string): boolean => {
    const sent = snapshot.evidence[itemId];
    const current = currentRowById.get(itemId);
    if (!sent || !current) return false;
    return (
      current.afterState === sent.afterState &&
      current.row.before.rating === sent.beforeRating &&
      current.row.after.rating === sent.afterRating &&
      current.row.after.note.trim() === sent.afterNote.trim() &&
      current.row.finalLabel === null &&
      current.canLabel
    );
  };

  const seenSuggestions = new Set<string>();
  for (const item of response.suggestions) {
    if (!item || !isOpaqueId(item.itemId) || !requestedSet.has(item.itemId) || seenSuggestions.has(item.itemId)) {
      discardedCount++;
      continue;
    }
    seenSuggestions.add(item.itemId);
    if (!itemUnchanged(item.itemId)) {
      discardedCount++;
      continue;
    }
    if (item.value !== null && !isValidLabel(item.value)) {
      discardedCount++;
      continue;
    }
    if (item.value !== null && (typeof item.reason !== 'string' || !item.reason.trim())) {
      discardedCount++;
      continue;
    }
    const current = currentRowById.get(item.itemId)!;
    const normalized = normalizeSuggestion({
      ...item,
      beforeRating: item.beforeRating !== undefined ? item.beforeRating : current.row.before.rating,
      afterRating: item.afterRating !== undefined ? item.afterRating : current.row.after.rating,
      observation: item.observation !== undefined ? item.observation : current.row.after.note,
    }, {
      itemId: item.itemId,
      beforeRating: current.row.before.rating,
      afterRating: current.row.after.rating,
      afterNote: current.row.after.note,
      change: current.row.change,
      kind: currentDraft.kind,
      currentRevision: snapshot.revision,
    });
    if (!normalized || normalized.stale) {
      discardedCount++;
      continue;
    }
    nextSuggestions[item.itemId] = normalized;
    delete nextUnresolved[item.itemId];
    appliedCount++;
  }

  const seenUnresolved = new Set<string>();
  for (const entry of response.unresolved) {
    if (!entry || !isOpaqueId(entry.itemId) || !requestedSet.has(entry.itemId) || seenUnresolved.has(entry.itemId)) {
      discardedCount++;
      continue;
    }
    seenUnresolved.add(entry.itemId);
    if (!itemUnchanged(entry.itemId) || typeof entry.prompt !== 'string' || !entry.prompt.trim()) {
      discardedCount++;
      continue;
    }
    nextUnresolved[entry.itemId] = entry.prompt.trim();
    unresolvedCount++;
  }

  return {
    status: 'applied',
    suggestions: nextSuggestions,
    unresolved: nextUnresolved,
    appliedCount,
    unresolvedCount,
    discardedCount,
  };
}

export class SuggestionRequestError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'SuggestionRequestError';
    this.status = status;
  }
}

export async function requestLabelSuggestions(
  inspectionId: string,
  payload: LabelSuggestionRequest,
  options: {
    apiBaseUrl: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<LabelSuggestionResponse> {
  if (!isOpaqueId(inspectionId)) {
    throw new SuggestionRequestError('Invalid inspection ID.', 422);
  }
  if (payload.purpose !== 'label' || payload.evidenceIds.length !== 0) {
    throw new SuggestionRequestError('Invalid label suggestion request.', 422);
  }
  if (!Number.isInteger(payload.revision) || payload.revision < 1) {
    throw new SuggestionRequestError('Expected a saved inspection revision.', 422);
  }
  if (!payload.itemIds.length || !payload.itemIds.every(isOpaqueId)) {
    throw new SuggestionRequestError('Select at least one valid item.', 422);
  }
  if (!options.apiBaseUrl) {
    throw new SuggestionRequestError('No API configured.', 503);
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new SuggestionRequestError('Network client unavailable.', 503);
  }

  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), options.timeoutMs ?? 30_000);
  try {
    const base = options.apiBaseUrl.replace(/\/+$/, '');
    const url = `${base}/v1/inspections/${encodeURIComponent(inspectionId)}/suggestions`;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: abort.signal,
    });

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (!response.ok) {
      const serverMessage = body && typeof body === 'object' && 'error' in body &&
        typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : 'Label suggestions unavailable. Retry or review manually.';
      throw new SuggestionRequestError(serverMessage, response.status);
    }

    if (
      !body || typeof body !== 'object' ||
      (body as Record<string, unknown>).inspectionId !== inspectionId ||
      typeof (body as Record<string, unknown>).revision !== 'number' ||
      !Number.isInteger((body as Record<string, unknown>).revision) ||
      !Array.isArray((body as Record<string, unknown>).suggestions) ||
      !Array.isArray((body as Record<string, unknown>).unresolved)
    ) {
      throw new SuggestionRequestError('Invalid suggestion response. Review manually.', 502);
    }

    const parsed = body as LabelSuggestionResponse;
    return {
      inspectionId: parsed.inspectionId,
      revision: parsed.revision,
      suggestions: parsed.suggestions,
      unresolvedItemIds: Array.isArray(parsed.unresolvedItemIds) ? parsed.unresolvedItemIds : [],
      unresolved: parsed.unresolved,
    };
  } catch (err) {
    if (err instanceof SuggestionRequestError) throw err;
    throw new SuggestionRequestError('Label suggestions unavailable. Retry or review manually.', 0);
  } finally {
    clearTimeout(timeout);
  }
}

// Allowlisted B1 PUT /v1/inspections/{id} payload (excludes client-only keys like skippedAI or suggestions).
export type ServerDraftPayload = {
  operationId: string;
  inspectionId: string;
  unitId: string;
  tenancyId: string;
  kind: 'move_out' | 'move_in';
  baselineId: string | null;
  revision: number;
  step: 'capture' | 'review' | 'repairs';
  observations: {
    itemId: string;
    state: ObservationState;
    rating: Rating | null;
    note: string;
    mediaIds: string[];
    finalLabel: Label | null;
    observationDate?: string | null;
  }[];
};

export function toServerDraftPayload(
  draft: ReviewDraft,
  meta: {
    operationId: string;
    tenancyId: string;
    baselineId: string | null;
    revision: number;
    step?: 'capture' | 'review' | 'repairs';
  },
): ServerDraftPayload {
  const baselineById = new Map(draft.items.map(item => [item.itemId, item]));
  return {
    operationId: meta.operationId,
    inspectionId: draft.inspectionId,
    unitId: draft.unitId,
    tenancyId: meta.tenancyId,
    kind: draft.kind,
    baselineId: draft.kind === 'move_in' ? null : meta.baselineId,
    revision: meta.revision,
    step: meta.step ?? draft.step,
    observations: draft.observations.map(obs => {
      const before = baselineById.get(obs.itemId)?.rating ?? null;
      const change = draft.kind === 'move_in'
        ? 'uncomparable'
        : compareRatings(before, obs.state === 'rated' ? obs.rating : null);
      return {
        itemId: obs.itemId,
        state: obs.state,
        rating: obs.state === 'rated' ? obs.rating : null,
        note: obs.note,
        mediaIds: dedupeOpaqueIds(obs.mediaIds),
        finalLabel: change === 'worse' && isValidLabel(obs.finalLabel) ? obs.finalLabel : null,
        ...(obs.observationDate ? { observationDate: obs.observationDate } : {}),
      };
    }),
  };
}

// Local reload helpers matching M1's inspection.v1:<id> key while keeping suggestions separate.
export type ReviewStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const draftStorageKey = (inspectionId: string) => 'inspection.v1:' + inspectionId;
export const suggestionsStorageKey = (inspectionId: string) => 'inspection.suggestions.v1:' + inspectionId;

export function saveReviewDraft(draft: ReviewDraft, storage: ReviewStorage): void {
  storage.setItem(draftStorageKey(draft.inspectionId), JSON.stringify(draft));
}

export function loadReviewDraft(
  inspectionId: string,
  unitId: string,
  storage: ReviewStorage,
): ReviewDraft | null {
  const raw = storage.getItem(draftStorageKey(inspectionId));
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as ReviewDraft;
  if (
    !parsed ||
    parsed.inspectionId !== inspectionId ||
    parsed.unitId !== unitId ||
    !['move_out', 'move_in'].includes(parsed.kind) ||
    !['capture', 'review', 'repairs'].includes(parsed.step) ||
    !Array.isArray(parsed.items) ||
    !Array.isArray(parsed.observations) ||
    !Array.isArray(parsed.history)
  ) {
    throw new Error('Invalid inspection draft.');
  }
  return parsed;
}

export function saveReviewSuggestions(
  inspectionId: string,
  suggestions: Record<string, LabelSuggestion>,
  storage: ReviewStorage,
): void {
  storage.setItem(suggestionsStorageKey(inspectionId), JSON.stringify(suggestions));
}

export function loadReviewSuggestions(
  inspectionId: string,
  storage: ReviewStorage,
): Record<string, LabelSuggestion> {
  const raw = storage.getItem(suggestionsStorageKey(inspectionId));
  if (raw === null) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, LabelSuggestion> = {};
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isOpaqueId(key) || !entry || typeof entry !== 'object') continue;
    const item = entry as LabelSuggestion;
    if (item.itemId && item.itemId !== key) continue;
    if (item.value !== null && !isValidLabel(item.value)) continue;
    out[key] = item;
  }
  return out;
}

// Convenience helper for creating a clean move-out ReviewDraft from starter Item[] in tests or callers.
export function createReviewDraft(params: {
  inspectionId: string;
  unitId: string;
  items: (Item | ChecklistItem)[];
  skippedAI?: boolean;
  revision?: number;
}): ReviewDraft {
  return {
    inspectionId: params.inspectionId,
    unitId: params.unitId,
    kind: 'move_out',
    step: 'review',
    room: null,
    skippedAI: params.skippedAI ?? false,
    items: params.items.map(item => ({
      itemId: item.itemId,
      room: item.room,
      name: item.name,
      ageAtMoveIn: item.ageAtMoveIn ?? '',
      rating: item.rating,
      note: item.note ?? '',
      ...('mediaIds' in item && Array.isArray(item.mediaIds) ? { mediaIds: item.mediaIds } : {}),
    })),
    observations: params.items.map(item => ({
      itemId: item.itemId,
      state: 'pending',
      rating: null,
      note: '',
      mediaIds: [],
      finalLabel: null,
    })),
    history: [],
    ...(params.revision !== undefined ? { revision: params.revision } : {}),
  };
}
