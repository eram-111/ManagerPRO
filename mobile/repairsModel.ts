export const REPAIR_ACTIONS = ['repair', 'replace'] as const;
export type RepairAction = typeof REPAIR_ACTIONS[number];

export const LABELS = ['normal_wear', 'damage', 'maintenance'] as const;
export type Label = typeof LABELS[number];

export type Change = 'worse' | 'better' | 'same' | 'uncomparable';
export type RoomCheckState = 'empty' | 'mixed' | 'checked';

export const REPLACE_SELECTION_PROMPT = 'Are you sure? This will remove your selection.';
export const INITIAL_ORDER_STATUS = 'Pending contractor contact';

export const LABEL_TITLES: Record<Label, string> = {
  normal_wear: 'Normal wear',
  damage: 'Damage',
  maintenance: 'Maintenance',
};

export const ACTION_TITLES: Record<RepairAction, string> = {
  repair: 'Repair',
  replace: 'Replace',
};

export type RepairCandidate = {
  itemId: string;
  room: string;
  name: string;
  ageAtMoveIn: string;
  beforeRating: number | null;
  afterRating: number | null;
  change: Change;
  note: string;
  mediaIds: string[];
  finalLabel: Label | null;
};

// Structural contracts matching M3 (mobile/review.ts) and B2 (GET /v1/inspections/{id}/comparison).
export type M3ComparisonRowLike = {
  itemId: string;
  room: string;
  name: string;
  ageAtMoveIn?: string | null;
  before: { rating: number | null; note?: string | null; mediaIds?: string[] };
  after: { rating: number | null; note?: string | null; mediaIds?: string[] };
  change?: Change;
  finalLabel?: Label | null;
};

export type M3ReviewDraftLike = {
  inspectionId: string;
  unitId: string;
  kind: 'move_out' | 'move_in';
  revision?: number;
  items: {
    itemId: string;
    room: string;
    name: string;
    ageAtMoveIn?: string | null;
    rating: number | null;
    note?: string | null;
    mediaIds?: string[];
  }[];
  observations: {
    itemId: string;
    state: 'pending' | 'not_inspected' | 'rated';
    rating: number | null;
    note: string;
    mediaIds: string[];
    finalLabel: Label | null;
    room?: string;
    name?: string;
    ageAtMoveIn?: string | null;
  }[];
};

export type RepairSuggestion = {
  itemId: string;
  action: RepairAction;
  reason: string;
  evidenceIds: string[];
  revision: number;
  observation?: string;
  uncertainty?: string | boolean | null;
  room?: string;
  source?: string;
  model?: string;
  stale?: boolean;
};

export type WithheldRepairSuggestion = {
  suggestion: RepairSuggestion;
  reason: string;
};

export type RepairRoomGroup = {
  room: string;
  items: RepairCandidate[];
  state: RoomCheckState;
  selectedCount: number;
  unsafeCount: number;
};

export type RepairSelectionState = {
  selectedItemIds: string[];
  itemActions: Record<string, RepairAction>;
  suggestionItemIds: string[];
  manualDirty: boolean;
};

export type ApplySuggestionsResult =
  | {
      applied: true;
      selection: RepairSelectionState;
      needsConfirmation: false;
    }
  | {
      applied: false;
      selection: RepairSelectionState;
      needsConfirmation: boolean;
      reason: 'offline' | 'no_valid_suggestions' | 'confirmation_required';
    };

export type FinishInspectionRequest = {
  operationId: string;
  revision: number;
  selectedItemIds: string[];
  itemActions: Record<string, RepairAction>;
  suggestionItemIds: string[];
  completionDate?: string;
  dueDate?: string;
};

export type WorkOrderLineSummary = {
  position?: number;
  itemId: string;
  room: string;
  name: string;
  action: RepairAction;
  beforeRating?: number | null;
  afterRating?: number;
  note?: string;
  mediaIds?: string[];
  finalLabel?: Label | null;
  source?: 'manual' | 'suggestion';
  estimateCents?: number | null;
};

export type WorkOrderSummary = {
  workOrderId: string;
  inspectionId?: string;
  unitId?: string;
  status: string;
  priority?: 'Normal' | 'Urgent';
  dueDate?: string | null;
  contractorId?: string | null;
  lines: WorkOrderLineSummary[];
};

export type FinishInspectionResult = {
  inspectionId: string;
  unitId?: string;
  revision?: number;
  completionEventId?: string;
  completionDate?: string;
  reportingMonth?: string;
  apartmentStage?: string;
  workOrderId: string | null;
  workOrder?: WorkOrderSummary | null;
};

export type PendingFinishOp = {
  fingerprint: string;
  operationId: string;
};

const URI_PREFIXES = [
  'file:', 'http:', 'https:', 'content:', 'data:', 'blob:', 'javascript:', 'mailto:', 'tel:',
];

// Follow the mail and directory limit so a completed order can be contacted.
export function isOpaqueId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || Array.from(value).length > 128 || value === '.' || value === '..') return false;
  if (value.includes('/') || value.includes('\\')) return false;
  const lower = value.toLowerCase();
  if (URI_PREFIXES.some(prefix => lower.startsWith(prefix))) return false;
  return !/[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}

export function isValidRating(value: unknown): value is 1 | 2 | 3 | 4 | 5 {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function compareRatings(before: number | null, after: number | null): Change {
  if (!isValidRating(before) || !isValidRating(after)) return 'uncomparable';
  if (after === before) return 'same';
  return after < before ? 'worse' : 'better';
}

function dedupeIds(lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (typeof id === 'string' && id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

function hasOwn<T extends object>(obj: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function readItemAction(
  actions: Record<string, RepairAction>,
  itemId: string,
): RepairAction {
  if (hasOwn(actions, itemId)) {
    const value = actions[itemId];
    if (value === 'repair' || value === 'replace') return value;
  }
  return 'repair';
}

export function candidatesFromComparisonRows(
  rows: readonly M3ComparisonRowLike[],
): RepairCandidate[] {
  const seen = new Set<string>();
  const out: RepairCandidate[] = [];
  for (const row of rows) {
    if (!row || !row.itemId || seen.has(row.itemId)) continue;
    seen.add(row.itemId);
    const beforeRating = isValidRating(row.before?.rating) ? row.before.rating : null;
    const afterRating = isValidRating(row.after?.rating) ? row.after.rating : null;
    const change = row.change ?? compareRatings(beforeRating, afterRating);
    const finalLabel = change === 'worse' && row.finalLabel && (LABELS as readonly string[]).includes(row.finalLabel)
      ? row.finalLabel
      : null;
    out.push({
      itemId: row.itemId,
      room: (row.room || '').trim() || 'Other',
      name: (row.name || '').trim() || `Item ${row.itemId}`,
      ageAtMoveIn: row.ageAtMoveIn ?? '',
      beforeRating,
      afterRating,
      change,
      note: row.after?.note ?? '',
      mediaIds: dedupeIds([row.before?.mediaIds, row.after?.mediaIds]),
      finalLabel,
    });
  }
  return out;
}

export function candidatesFromReviewDraft(draft: M3ReviewDraftLike): RepairCandidate[] {
  const baselineById = new Map(draft.items.map(item => [item.itemId, item]));
  const obsById = new Map(draft.observations.map(obs => [obs.itemId, obs]));
  const orderedIds: string[] = [...baselineById.keys()];
  for (const obs of draft.observations) {
    if (!baselineById.has(obs.itemId)) orderedIds.push(obs.itemId);
  }

  return orderedIds.map(itemId => {
    const base = baselineById.get(itemId);
    const obs = obsById.get(itemId);
    const beforeRating = draft.kind === 'move_out' && isValidRating(base?.rating) ? base.rating : null;
    const afterRating = obs && obs.state === 'rated' && isValidRating(obs.rating) ? obs.rating : null;
    const change = draft.kind === 'move_in' ? 'uncomparable' : compareRatings(beforeRating, afterRating);
    const finalLabel = change === 'worse' && obs?.finalLabel && (LABELS as readonly string[]).includes(obs.finalLabel)
      ? obs.finalLabel
      : null;
    return {
      itemId,
      room: ((base?.room ?? obs?.room) || '').trim() || 'Other',
      name: ((base?.name ?? obs?.name) || '').trim() || `Item ${itemId}`,
      ageAtMoveIn: (base?.ageAtMoveIn ?? obs?.ageAtMoveIn) ?? '',
      beforeRating,
      afterRating,
      change,
      note: obs?.note ?? '',
      mediaIds: dedupeIds([base?.mediaIds, obs?.mediaIds]),
      finalLabel,
    };
  });
}

export function createRepairSelection(
  candidates: readonly RepairCandidate[],
  initial?: {
    selectedItemIds?: readonly string[];
    itemActions?: Record<string, RepairAction>;
    suggestionItemIds?: readonly string[];
    manualDirty?: boolean;
  },
): RepairSelectionState {
  const known = new Set(candidates.map(c => c.itemId));
  const selectedSet = new Set<string>();
  for (const id of initial?.selectedItemIds ?? []) {
    if (known.has(id)) selectedSet.add(id);
  }
  const selectedItemIds = candidates.map(c => c.itemId).filter(id => selectedSet.has(id));
  const itemActions: Record<string, RepairAction> = Object.create(null);
  for (const id of selectedItemIds) {
    itemActions[id] = initial?.itemActions ? readItemAction(initial.itemActions, id) : 'repair';
  }
  const suggestionItemIds = (initial?.suggestionItemIds ?? []).filter(id => selectedSet.has(id));
  return {
    selectedItemIds,
    itemActions,
    suggestionItemIds: [...new Set(suggestionItemIds)],
    manualDirty: initial?.manualDirty ?? selectedItemIds.some(id => !suggestionItemIds.includes(id)),
  };
}

export function pruneRepairSelection(
  state: RepairSelectionState,
  candidates: readonly RepairCandidate[],
): RepairSelectionState {
  const known = new Set(candidates.map(c => c.itemId));
  const selectedSet = new Set(state.selectedItemIds.filter(id => known.has(id)));
  const selectedItemIds = candidates.map(c => c.itemId).filter(id => selectedSet.has(id));
  const itemActions: Record<string, RepairAction> = Object.create(null);
  for (const id of selectedItemIds) {
    itemActions[id] = readItemAction(state.itemActions, id);
  }
  const suggestionItemIds = state.suggestionItemIds.filter(id => selectedSet.has(id));
  const sameSelected = selectedItemIds.length === state.selectedItemIds.length &&
    selectedItemIds.every((id, i) => id === state.selectedItemIds[i]);
  const sameSuggested = suggestionItemIds.length === state.suggestionItemIds.length &&
    suggestionItemIds.every((id, i) => id === state.suggestionItemIds[i]);
  if (sameSelected && sameSuggested && Object.keys(itemActions).length === Object.keys(state.itemActions).length) {
    return state;
  }
  return {
    selectedItemIds,
    itemActions,
    suggestionItemIds,
    manualDirty: state.manualDirty,
  };
}

export function groupRepairsByRoom(
  candidates: readonly RepairCandidate[],
  selectedItemIds: readonly string[],
): RepairRoomGroup[] {
  const selected = new Set(selectedItemIds);
  const groups = new Map<string, RepairCandidate[]>();
  for (const item of candidates) {
    const list = groups.get(item.room) ?? [];
    list.push(item);
    groups.set(item.room, list);
  }
  const result: RepairRoomGroup[] = [];
  for (const [room, items] of groups.entries()) {
    let selectedCount = 0;
    let unsafeCount = 0;
    for (const item of items) {
      if (selected.has(item.itemId)) selectedCount++;
      if (item.afterRating === 1) unsafeCount++;
    }
    const state: RoomCheckState = selectedCount === 0
      ? 'empty'
      : selectedCount === items.length
        ? 'checked'
        : 'mixed';
    result.push({ room, items, state, selectedCount, unsafeCount });
  }
  return result;
}

export function toggleRepairItem(
  state: RepairSelectionState,
  itemId: string,
  candidates: readonly RepairCandidate[],
): RepairSelectionState {
  if (!candidates.some(c => c.itemId === itemId)) return state;
  const selected = new Set(state.selectedItemIds);
  const itemActions: Record<string, RepairAction> = Object.assign(Object.create(null), state.itemActions);
  let suggestionItemIds = state.suggestionItemIds;

  if (selected.has(itemId)) {
    selected.delete(itemId);
    delete itemActions[itemId];
    suggestionItemIds = suggestionItemIds.filter(id => id !== itemId);
  } else {
    selected.add(itemId);
    itemActions[itemId] = readItemAction(state.itemActions, itemId);
  }

  return {
    selectedItemIds: candidates.map(c => c.itemId).filter(id => selected.has(id)),
    itemActions,
    suggestionItemIds,
    manualDirty: true,
  };
}

// Stage 3 rule: tapping a mixed or empty room selects all; tapping a checked room clears all.
export function toggleRepairRoom(
  state: RepairSelectionState,
  roomName: string,
  candidates: readonly RepairCandidate[],
): RepairSelectionState {
  const roomItems = candidates.filter(c => c.room === roomName);
  if (!roomItems.length) return state;

  const selected = new Set(state.selectedItemIds);
  const allChecked = roomItems.every(item => selected.has(item.itemId));
  const itemActions: Record<string, RepairAction> = Object.assign(Object.create(null), state.itemActions);
  let suggestionSet = new Set(state.suggestionItemIds);

  if (allChecked) {
    for (const item of roomItems) {
      selected.delete(item.itemId);
      delete itemActions[item.itemId];
      suggestionSet.delete(item.itemId);
    }
  } else {
    for (const item of roomItems) {
      selected.add(item.itemId);
      itemActions[item.itemId] = readItemAction(state.itemActions, item.itemId);
    }
  }

  return {
    selectedItemIds: candidates.map(c => c.itemId).filter(id => selected.has(id)),
    itemActions,
    suggestionItemIds: [...suggestionSet].filter(id => selected.has(id)),
    manualDirty: true,
  };
}

export function setRepairItemAction(
  state: RepairSelectionState,
  itemId: string,
  action: RepairAction,
): RepairSelectionState {
  if (action !== 'repair' && action !== 'replace') return state;
  if (!state.selectedItemIds.includes(itemId)) return state;
  if (readItemAction(state.itemActions, itemId) === action && state.manualDirty) return state;
  return {
    ...state,
    itemActions: { ...state.itemActions, [itemId]: action },
    // Manually changing a suggested item's action marks it manual and dirty.
    suggestionItemIds: state.suggestionItemIds.filter(id => id !== itemId),
    manualDirty: true,
  };
}

// Fail-closed validation of evidence-backed repair/replace suggestions per PLAN.md AI boundaries.
export function partitionSuggestions(
  suggestions: readonly RepairSuggestion[] | undefined,
  candidates: readonly RepairCandidate[],
  currentRevision: number,
): { valid: RepairSuggestion[]; withheld: WithheldRepairSuggestion[] } {
  const valid: RepairSuggestion[] = [];
  const withheld: WithheldRepairSuggestion[] = [];
  if (!Array.isArray(suggestions) || !suggestions.length) {
    return { valid, withheld };
  }

  const validCurrentRev = Number.isInteger(currentRevision) && currentRevision >= 1;
  const candidateById = new Map(candidates.map(c => [c.itemId, c]));
  const seenItemIds = new Set<string>();

  for (const raw of suggestions) {
    if (!raw || typeof raw !== 'object') continue;

    if (!validCurrentRev) {
      withheld.push({ suggestion: raw, reason: 'Inspection draft has no valid saved revision.' });
      continue;
    }
    if (!isOpaqueId(raw.itemId)) {
      withheld.push({ suggestion: raw, reason: 'Invalid item ID.' });
      continue;
    }
    if (seenItemIds.has(raw.itemId)) {
      withheld.push({ suggestion: raw, reason: 'Duplicate suggestion for this item.' });
      continue;
    }
    seenItemIds.add(raw.itemId);

    const candidate = candidateById.get(raw.itemId);
    if (!candidate) {
      withheld.push({ suggestion: raw, reason: 'Item is not part of this inspection checklist.' });
      continue;
    }
    if (raw.room !== undefined && (typeof raw.room !== 'string' || raw.room.trim() !== candidate.room)) {
      withheld.push({ suggestion: raw, reason: 'Suggested room does not match this item.' });
      continue;
    }
    if (raw.stale !== undefined && typeof raw.stale !== 'boolean') {
      withheld.push({ suggestion: raw, reason: 'Invalid stale flag.' });
      continue;
    }
    if (raw.stale === true) {
      withheld.push({ suggestion: raw, reason: 'Suggestion is marked stale.' });
      continue;
    }
    if (!Number.isInteger(raw.revision) || raw.revision !== currentRevision) {
      withheld.push({ suggestion: raw, reason: 'Suggestion is from an older revision.' });
      continue;
    }
    if (raw.action !== 'repair' && raw.action !== 'replace') {
      withheld.push({ suggestion: raw, reason: 'Unsupported repair action.' });
      continue;
    }
    if (typeof raw.reason !== 'string' || !raw.reason.trim()) {
      withheld.push({ suggestion: raw, reason: 'Missing supporting reason.' });
      continue;
    }
    if (raw.observation !== undefined && (typeof raw.observation !== 'string' || !raw.observation.trim())) {
      withheld.push({ suggestion: raw, reason: 'Missing supporting observation.' });
      continue;
    }
    if (raw.uncertainty === true || (typeof raw.uncertainty === 'string' && raw.uncertainty.trim().length > 0)) {
      withheld.push({
        suggestion: raw,
        reason: typeof raw.uncertainty === 'string' ? raw.uncertainty.trim() : 'Uncertain evidence.',
      });
      continue;
    }
    if (raw.uncertainty !== undefined && raw.uncertainty !== null && raw.uncertainty !== false && raw.uncertainty !== '') {
      withheld.push({ suggestion: raw, reason: 'Unsupported uncertainty value.' });
      continue;
    }

    if (!Array.isArray(raw.evidenceIds) || raw.evidenceIds.length === 0) {
      withheld.push({ suggestion: raw, reason: 'Missing supporting evidence reference.' });
      continue;
    }
    const itemEvidence = new Set(candidate.mediaIds);
    const seenEvidence = new Set<string>();
    let badEvidence: string | null = null;
    for (const eid of raw.evidenceIds) {
      if (!isOpaqueId(eid)) {
        badEvidence = 'Invalid evidence ID.';
        break;
      }
      if (seenEvidence.has(eid)) {
        badEvidence = 'Duplicate evidence ID.';
        break;
      }
      seenEvidence.add(eid);
      if (!itemEvidence.has(eid)) {
        badEvidence = 'Referenced evidence is not attached to this item.';
        break;
      }
    }
    if (badEvidence) {
      withheld.push({ suggestion: raw, reason: badEvidence });
      continue;
    }

    valid.push({
      ...raw,
      reason: raw.reason.trim(),
      evidenceIds: [...raw.evidenceIds],
      ...(typeof raw.observation === 'string' ? { observation: raw.observation.trim() } : {}),
    });
  }

  // Order valid suggestions in checklist order for predictable rendering and application.
  const orderIndex = new Map(candidates.map((c, idx) => [c.itemId, idx]));
  valid.sort((a, b) => (orderIndex.get(a.itemId) ?? 0) - (orderIndex.get(b.itemId) ?? 0));
  return { valid, withheld };
}

export function applyRepairSuggestions(
  state: RepairSelectionState,
  validSuggestions: readonly RepairSuggestion[],
  candidates: readonly RepairCandidate[],
  options: { online: boolean; confirmed?: boolean },
): ApplySuggestionsResult {
  if (!options.online) {
    return { applied: false, selection: state, needsConfirmation: false, reason: 'offline' };
  }
  if (!validSuggestions.length) {
    return { applied: false, selection: state, needsConfirmation: false, reason: 'no_valid_suggestions' };
  }
  if (state.manualDirty && !options.confirmed) {
    return { applied: false, selection: state, needsConfirmation: true, reason: 'confirmation_required' };
  }

  const byId = new Map(validSuggestions.map(s => [s.itemId, s]));
  const selectedItemIds = candidates.map(c => c.itemId).filter(id => byId.has(id));
  const itemActions: Record<string, RepairAction> = Object.create(null);
  for (const id of selectedItemIds) {
    itemActions[id] = byId.get(id)!.action;
  }

  return {
    applied: true,
    needsConfirmation: false,
    selection: {
      selectedItemIds,
      itemActions,
      suggestionItemIds: [...selectedItemIds],
      manualDirty: false,
    },
  };
}

export function finishFingerprint(
  inspectionId: string,
  revision: number,
  selection: RepairSelectionState,
  completionDate?: string,
  dueDate?: string,
): string {
  const sortedIds = [...selection.selectedItemIds].sort();
  const sortedActions = sortedIds.map(id => [id, readItemAction(selection.itemActions, id)]);
  const sortedSuggestions = [...selection.suggestionItemIds].filter(id => selection.selectedItemIds.includes(id)).sort();
  return JSON.stringify({
    inspectionId,
    revision,
    selectedItemIds: sortedIds,
    itemActions: sortedActions,
    suggestionItemIds: sortedSuggestions,
    completionDate: completionDate ?? null,
    dueDate: dueDate ?? null,
  });
}

export function resolveFinishOperation(
  pending: PendingFinishOp | null,
  fingerprint: string,
  createOperationId: () => string,
): PendingFinishOp {
  if (pending && pending.fingerprint === fingerprint && isOpaqueId(pending.operationId)) {
    return pending;
  }
  return { fingerprint, operationId: createOperationId() };
}

export function buildFinishPayload(
  revision: number,
  selection: RepairSelectionState,
  operationId: string,
  options?: { completionDate?: string; dueDate?: string },
): FinishInspectionRequest {
  if (!isOpaqueId(operationId)) {
    throw new Error('Invalid finish operationId.');
  }
  if (!Number.isInteger(revision) || revision < 1) {
    throw new Error('Expected a positive integer inspection revision.');
  }
  const selectedSet = new Set(selection.selectedItemIds);
  const itemActions: Record<string, RepairAction> = Object.create(null);
  for (const id of selection.selectedItemIds) {
    if (!isOpaqueId(id)) throw new Error('Invalid selected item ID.');
    itemActions[id] = readItemAction(selection.itemActions, id);
  }
  const suggestionItemIds = selection.suggestionItemIds.filter(id => selectedSet.has(id));
  const payload: FinishInspectionRequest = {
    operationId,
    revision,
    selectedItemIds: [...selection.selectedItemIds],
    itemActions: { ...itemActions },
    suggestionItemIds: [...new Set(suggestionItemIds)],
  };
  if (options?.completionDate) {
    if (!isValidIsoDate(options.completionDate)) throw new Error('Invalid completionDate.');
    payload.completionDate = options.completionDate;
  }
  if (options?.dueDate) {
    if (!isValidIsoDate(options.dueDate)) throw new Error('Invalid dueDate.');
    payload.dueDate = options.dueDate;
  }
  return payload;
}

export class FinishRequestError extends Error {
  status: number;
  unresolvedItemIds: string[];

  constructor(message: string, status: number, unresolvedItemIds: string[] = []) {
    super(message);
    this.name = 'FinishRequestError';
    this.status = status;
    this.unresolvedItemIds = unresolvedItemIds;
  }
}

export async function requestFinishInspection(
  inspectionId: string,
  payload: FinishInspectionRequest,
  options: {
    apiBaseUrl: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<FinishInspectionResult> {
  if (!isOpaqueId(inspectionId)) {
    throw new FinishRequestError('Invalid inspection ID.', 422);
  }
  if (!options.apiBaseUrl) {
    throw new FinishRequestError('No API configured.', 503);
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new FinishRequestError('Network client unavailable.', 503);
  }

  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), options.timeoutMs ?? 15_000);
  try {
    const base = options.apiBaseUrl.replace(/\/+$/, '');
    const url = `${base}/v1/inspections/${encodeURIComponent(inspectionId)}/finish`;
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
      const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
      const msg = typeof obj?.error === 'string'
        ? obj.error
        : 'Could not finish inspection. Check your connection and retry.';
      const unresolved = Array.isArray(obj?.unresolvedItemIds)
        ? obj.unresolvedItemIds.filter((v): v is string => typeof v === 'string')
        : [];
      throw new FinishRequestError(msg, response.status, unresolved);
    }

    if (
      !body || typeof body !== 'object' ||
      (body as Record<string, unknown>).inspectionId !== inspectionId ||
      !('workOrderId' in (body as Record<string, unknown>))
    ) {
      throw new FinishRequestError('Invalid finish response from server.', 502);
    }
    return body as FinishInspectionResult;
  } catch (err) {
    if (err instanceof FinishRequestError) throw err;
    throw new FinishRequestError('Could not reach the server. Retry when connected.', 0);
  } finally {
    clearTimeout(timeout);
  }
}
