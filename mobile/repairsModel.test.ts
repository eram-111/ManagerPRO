import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  FinishRequestError,
  M3ComparisonRowLike,
  M3ReviewDraftLike,
  REPLACE_SELECTION_PROMPT,
  RepairSuggestion,
  applyRepairSuggestions,
  buildFinishPayload,
  candidatesFromComparisonRows,
  candidatesFromReviewDraft,
  createRepairSelection,
  finishFingerprint,
  groupRepairsByRoom,
  isOpaqueId,
  isValidIsoDate,
  partitionSuggestions,
  pruneRepairSelection,
  readItemAction,
  requestFinishInspection,
  resolveFinishOperation,
  setRepairItemAction,
  toggleRepairItem,
  toggleRepairRoom,
} from './repairsModel';

const sampleDraft: M3ReviewDraftLike = {
  inspectionId: 'move_out:oak-210:2025-01-01:task-1',
  unitId: 'oak-210',
  kind: 'move_out',
  revision: 4,
  items: [
    { itemId: 'i1', room: 'Entry', name: 'Smoke alarm', ageAtMoveIn: '2 years', rating: 5, note: 'Working', mediaIds: ['m-in-1'] },
    { itemId: 'i2', room: 'Entry', name: 'Door lock', ageAtMoveIn: '4 years', rating: 4, note: 'Smooth', mediaIds: [] },
    { itemId: 'i3', room: 'Kitchen', name: 'Sink', ageAtMoveIn: '6 years', rating: 4, note: 'Clean', mediaIds: [] },
    { itemId: 'i4', room: 'Kitchen', name: 'Counter', ageAtMoveIn: '6 years', rating: 4, note: '', mediaIds: [] },
    { itemId: 'i5', room: 'Bedroom', name: 'Walls', ageAtMoveIn: 'Painted', rating: null, note: 'Boxes', mediaIds: [] },
  ],
  observations: [
    { itemId: 'i1', state: 'rated', rating: 1, note: 'Missing from ceiling', mediaIds: ['m-out-1'], finalLabel: 'maintenance' },
    { itemId: 'i2', state: 'rated', rating: 3, note: 'Loose handle', mediaIds: ['m-out-2'], finalLabel: 'normal_wear' },
    { itemId: 'i3', state: 'rated', rating: 4, note: 'Small chip by drain', mediaIds: ['m-out-3'], finalLabel: null },
    { itemId: 'i4', state: 'rated', rating: 2, note: 'Burn mark', mediaIds: ['m-out-4'], finalLabel: 'damage' },
    { itemId: 'i5', state: 'rated', rating: 3, note: 'Nail holes', mediaIds: [], finalLabel: null },
  ],
};

test('M3 adapters preserve dynamic rooms, merged mediaIds, equal-score notes and labels', () => {
  const fromDraft = candidatesFromReviewDraft(sampleDraft);
  assert.equal(fromDraft.length, 5);
  assert.deepEqual(fromDraft[0].mediaIds, ['m-in-1', 'm-out-1']);
  assert.equal(fromDraft[0].change, 'worse');
  assert.equal(fromDraft[0].finalLabel, 'maintenance');
  assert.equal(fromDraft[2].change, 'same');
  assert.equal(fromDraft[2].note, 'Small chip by drain');
  assert.equal(fromDraft[4].beforeRating, null);
  assert.equal(fromDraft[4].change, 'uncomparable');

  const rows: M3ComparisonRowLike[] = [
    {
      itemId: 'r1',
      room: 'Studio',
      name: 'Window',
      before: { rating: 4, note: '', mediaIds: ['b1'] },
      after: { rating: 4, note: 'Drafty seal', mediaIds: ['a1', 'b1'] },
      change: 'same',
      finalLabel: 'damage', // Should be stripped because change !== 'worse'
    },
  ];
  const fromRows = candidatesFromComparisonRows(rows);
  assert.deepEqual(fromRows[0].mediaIds, ['b1', 'a1']);
  assert.equal(fromRows[0].finalLabel, null);
});

test('Room and item checkboxes synchronize across empty, mixed and checked states', () => {
  const candidates = candidatesFromReviewDraft(sampleDraft);
  let state = createRepairSelection(candidates);
  assert.equal(state.manualDirty, false);

  let rooms = groupRepairsByRoom(candidates, state.selectedItemIds);
  assert.deepEqual(rooms.map(r => [r.room, r.state]), [
    ['Entry', 'empty'],
    ['Kitchen', 'empty'],
    ['Bedroom', 'empty'],
  ]);

  // Select one item in Entry -> Entry becomes mixed.
  state = toggleRepairItem(state, 'i1', candidates);
  assert.equal(state.manualDirty, true);
  rooms = groupRepairsByRoom(candidates, state.selectedItemIds);
  assert.equal(rooms[0].state, 'mixed');
  assert.equal(rooms[0].selectedCount, 1);

  // Tapping a mixed room selects ALL items in that room.
  state = toggleRepairRoom(state, 'Entry', candidates);
  rooms = groupRepairsByRoom(candidates, state.selectedItemIds);
  assert.equal(rooms[0].state, 'checked');
  assert.deepEqual(state.selectedItemIds, ['i1', 'i2']);

  // Tapping a checked room clears ALL items in that room.
  state = toggleRepairRoom(state, 'Entry', candidates);
  rooms = groupRepairsByRoom(candidates, state.selectedItemIds);
  assert.equal(rooms[0].state, 'empty');
  assert.deepEqual(state.selectedItemIds, []);

  // Tapping an empty room selects all items in that room.
  state = toggleRepairRoom(state, 'Kitchen', candidates);
  assert.deepEqual(state.selectedItemIds, ['i3', 'i4']);
  assert.equal(groupRepairsByRoom(candidates, state.selectedItemIds)[1].state, 'checked');

  // Unchecking one item in Kitchen returns Kitchen to mixed.
  state = toggleRepairItem(state, 'i3', candidates);
  assert.equal(groupRepairsByRoom(candidates, state.selectedItemIds)[1].state, 'mixed');

  // Action changes default to 'repair' and allow 'replace' safely even against prototype keys.
  assert.equal(readItemAction(state.itemActions, 'toString'), 'repair');
  state = setRepairItemAction(state, 'i4', 'replace');
  assert.equal(readItemAction(state.itemActions, 'i4'), 'replace');

  // Pruning removes items no longer in checklist.
  const pruned = pruneRepairSelection(state, candidates.filter(c => c.itemId !== 'i4'));
  assert.deepEqual(pruned.selectedItemIds, []);
});

test('partitionSuggestions fails closed on stale, uncertain, mismatched-room, and unattached evidence', () => {
  const candidates = candidatesFromReviewDraft(sampleDraft);
  const suggestions: RepairSuggestion[] = [
    // Valid: attached evidence, matching revision, clear reason and observation.
    {
      itemId: 'i1',
      room: 'Entry',
      action: 'replace',
      reason: 'Smoke alarm is missing and must be replaced.',
      observation: 'Empty mounting bracket on entry ceiling.',
      evidenceIds: ['m-out-1'],
      revision: 4,
      uncertainty: null,
    },
    // Duplicate itemId -> withheld.
    {
      itemId: 'i1',
      action: 'repair',
      reason: 'Duplicate entry.',
      evidenceIds: ['m-out-1'],
      revision: 4,
    },
    // Mismatched room -> withheld.
    {
      itemId: 'i2',
      room: 'Kitchen',
      action: 'repair',
      reason: 'Loose handle.',
      evidenceIds: ['m-out-2'],
      revision: 4,
    },
    // Evidence belongs to another item (m-out-1 instead of m-out-3) -> withheld.
    {
      itemId: 'i3',
      action: 'repair',
      reason: 'Chip by drain.',
      evidenceIds: ['m-out-1'],
      revision: 4,
    },
    // Uncertain evidence -> withheld.
    {
      itemId: 'i4',
      action: 'replace',
      reason: 'Possible burn mark.',
      evidenceIds: ['m-out-4'],
      revision: 4,
      uncertainty: 'Photo lighting is poor.',
    },
    // Stale revision -> withheld.
    {
      itemId: 'i5',
      action: 'repair',
      reason: 'Patch walls.',
      evidenceIds: ['m-out-4'],
      revision: 3,
    },
  ];

  const { valid, withheld } = partitionSuggestions(suggestions, candidates, 4);
  assert.deepEqual(valid.map(v => v.itemId), ['i1']);
  assert.equal(withheld.length, 5);

  // Invalid currentRevision withholds everything.
  assert.equal(partitionSuggestions(suggestions, candidates, 0).valid.length, 0);
});

test('applyRepairSuggestions respects offline gate, confirmation after manual edits, and replacement', () => {
  const candidates = candidatesFromReviewDraft(sampleDraft);
  const { valid } = partitionSuggestions([
    {
      itemId: 'i4',
      action: 'replace',
      reason: 'Counter burn exceeds spot repair.',
      observation: 'Dark burn near stove.',
      evidenceIds: ['m-out-4'],
      revision: 4,
    },
    {
      itemId: 'i1',
      action: 'replace',
      reason: 'Missing smoke alarm.',
      observation: 'Empty ceiling mount.',
      evidenceIds: ['m-out-1'],
      revision: 4,
    },
  ], candidates, 4);

  assert.equal(REPLACE_SELECTION_PROMPT, 'Are you sure? This will remove your selection.');

  const clean = createRepairSelection(candidates);
  // Offline -> disabled.
  const offlineRes = applyRepairSuggestions(clean, valid, candidates, { online: false });
  assert.equal(offlineRes.applied, false);
  assert.equal(offlineRes.reason, 'offline');

  // No valid suggestions -> disabled.
  const emptyRes = applyRepairSuggestions(clean, [], candidates, { online: true });
  assert.equal(emptyRes.applied, false);
  assert.equal(emptyRes.reason, 'no_valid_suggestions');

  // Online + no manual edits -> applies immediately in checklist order.
  const appliedClean = applyRepairSuggestions(clean, valid, candidates, { online: true });
  assert.equal(appliedClean.applied, true);
  assert.deepEqual(appliedClean.selection.selectedItemIds, ['i1', 'i4']);
  assert.equal(appliedClean.selection.itemActions['i1'], 'replace');
  assert.equal(appliedClean.selection.itemActions['i4'], 'replace');
  assert.equal(appliedClean.selection.manualDirty, false);

  // Any manual change (even toggling off back to empty) requires confirmation first!
  let manual = toggleRepairItem(clean, 'i3', candidates);
  const needsConfirm = applyRepairSuggestions(manual, valid, candidates, { online: true, confirmed: false });
  assert.equal(needsConfirm.applied, false);
  assert.equal(needsConfirm.needsConfirmation, true);
  assert.equal(needsConfirm.reason, 'confirmation_required');
  assert.deepEqual(needsConfirm.selection.selectedItemIds, ['i3']); // Cancel preserves manual choice!

  // Confirming replaces selection set cleanly.
  const confirmed = applyRepairSuggestions(manual, valid, candidates, { online: true, confirmed: true });
  assert.equal(confirmed.applied, true);
  assert.deepEqual(confirmed.selection.selectedItemIds, ['i1', 'i4']);
  assert.equal(confirmed.selection.manualDirty, false);

  // Manually unchecking back to 0 still keeps manualDirty = true -> asks before replacing.
  manual = toggleRepairItem(manual, 'i3', candidates);
  assert.deepEqual(manual.selectedItemIds, []);
  const clearedConfirm = applyRepairSuggestions(manual, valid, candidates, { online: true, confirmed: false });
  assert.equal(clearedConfirm.needsConfirmation, true);
});

test('Retry-safe operationId reuses exact ID on retry and rotates on selection changes', async () => {
  const candidates = candidatesFromReviewDraft(sampleDraft);
  const selA = toggleRepairItem(createRepairSelection(candidates), 'i1', candidates);
  const fpA = finishFingerprint(sampleDraft.inspectionId, 4, selA, '2026-12-29');

  let seq = 0;
  const first = resolveFinishOperation(null, fpA, () => `op-finish-${++seq}`);
  const retry = resolveFinishOperation(first, fpA, () => `op-finish-${++seq}`);
  assert.equal(retry.operationId, 'op-finish-1');

  const selB = setRepairItemAction(selA, 'i1', 'replace');
  const fpB = finishFingerprint(sampleDraft.inspectionId, 4, selB, '2026-12-29');
  const changed = resolveFinishOperation(first, fpB, () => `op-finish-${++seq}`);
  assert.equal(changed.operationId, 'op-finish-2');

  const payload = buildFinishPayload(4, selB, changed.operationId, { completionDate: '2026-12-29' });
  assert.deepEqual(payload, {
    operationId: 'op-finish-2',
    revision: 4,
    selectedItemIds: ['i1'],
    itemActions: { i1: 'replace' },
    suggestionItemIds: [],
    completionDate: '2026-12-29',
  });

  // HTTP finish client posts to exact endpoint and maps error codes cleanly.
  const calls: { url: string; method: string; body: unknown }[] = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: JSON.parse(String(init?.body)) });
    return {
      ok: true,
      status: 200,
      async json() {
        return { inspectionId: sampleDraft.inspectionId, workOrderId: 'wo:1' };
      },
    } as Response;
  }) as typeof fetch;

  const res = await requestFinishInspection(sampleDraft.inspectionId, payload, {
    apiBaseUrl: 'http://127.0.0.1:8000',
    fetchImpl: okFetch,
  });
  assert.equal(res.workOrderId, 'wo:1');
  assert.equal(calls[0].method, 'POST');
  assert.ok(calls[0].url.endsWith(`/v1/inspections/${encodeURIComponent(sampleDraft.inspectionId)}/finish`));

  const errFetch = (async () => ({
    ok: false,
    status: 422,
    async json() { return { error: 'Rate every current item', unresolvedItemIds: ['i5'] }; },
  }) as Response) as typeof fetch;
  await assert.rejects(
    () => requestFinishInspection(sampleDraft.inspectionId, payload, { apiBaseUrl: 'http://127.0.0.1:8000', fetchImpl: errFetch }),
    (err: unknown) => err instanceof FinishRequestError && err.status === 422 && err.unresolvedItemIds[0] === 'i5',
  );
});

test('Opaque IDs and ISO dates validate edge cases accurately', () => {
  assert.equal(isOpaqueId('move_out:unit-1:2026-01-01:t1'), true);
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'file:///x', 'https://a.test', 'a b', 'a\u200bb']) {
    assert.equal(isOpaqueId(bad), false);
  }
  assert.equal(isValidIsoDate('2024-02-29'), true);
  assert.equal(isValidIsoDate('2026-02-29'), false);
  assert.equal(isValidIsoDate('2026-12-31'), true);
  assert.equal(isValidIsoDate('2026-13-01'), false);
});

test('restored manual repairs require confirmation and opaque IDs keep their chosen action', () => {
  const item = { ...candidatesFromReviewDraft(sampleDraft)[0], itemId: '__proto__' };
  const restored = createRepairSelection([item], { selectedItemIds: [item.itemId] });
  assert.equal(restored.manualDirty, true);
  const edited = setRepairItemAction(restored, item.itemId, 'replace');
  const payload = buildFinishPayload(4, edited, 'save');
  assert.equal(JSON.parse(JSON.stringify(payload)).itemActions[item.itemId], 'replace');
  assert.equal(isOpaqueId('a'.repeat(129)), false);
});
