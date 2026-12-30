import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createElement } from 'react';
import {
  ChecklistItem,
  LabelSuggestion,
  LabelSuggestionResponse,
  ReviewDraft,
  ReviewStorage,
  SuggestionRequestError,
  acceptSuggestion,
  buildReviewModel,
  buildSuggestionRequest,
  captureRequestSnapshot,
  compareRatings,
  createReviewDraft,
  formatStaleReasons,
  isOpaqueId,
  loadReviewDraft,
  loadReviewSuggestions,
  markReviewNotInspected,
  nextUnresolvedItemId,
  reconcileSuggestionResponse,
  requestLabelSuggestions,
  saveReviewDraft,
  saveReviewSuggestions,
  setReviewLabel,
  setReviewNote,
  setReviewRating,
  toServerDraftPayload,
} from './review';

function memoryStorage(): ReviewStorage {
  const store = new Map<string, string>();
  return {
    getItem: key => (store.has(key) ? store.get(key)! : null),
    setItem: (key, value) => { store.set(key, value); },
  };
}

const sampleChecklist: ChecklistItem[] = [
  { itemId: 'item-1', room: 'Hallway', name: 'Door lock', ageAtMoveIn: '3 years', rating: 5, note: 'Smooth', mediaIds: ['m-before-1'] },
  { itemId: 'item-2', room: 'Hallway', name: 'Baseboard', ageAtMoveIn: '6 years', rating: 4, note: 'Minor scuffs', mediaIds: [] },
  { itemId: 'item-3', room: 'Kitchen', name: 'Faucet', ageAtMoveIn: '5 years', rating: 2, note: 'Slow drip', mediaIds: [] },
  { itemId: 'item-4', room: 'Kitchen', name: 'Tile floor', ageAtMoveIn: '4 years', rating: 4, note: 'Clean', mediaIds: [] },
  { itemId: 'item-5', room: 'Den', name: 'Window latch', ageAtMoveIn: '2 years', rating: null, note: 'Blocked by boxes at move-in', mediaIds: [] },
  { itemId: 'item-6', room: 'Patio', name: 'Deck boards', ageAtMoveIn: '7 years', rating: 4, note: 'Weathered', mediaIds: [] },
];

function makeDraft(overrides: Partial<ReviewDraft> = {}): ReviewDraft {
  return {
    ...createReviewDraft({
      inspectionId: 'move_out:unit-alpha:2025-01-01:task-9',
      unitId: 'unit-alpha',
      items: sampleChecklist,
      revision: 2,
    }),
    ...overrides,
  };
}

test('Review exposes disabled actions until ratings allow them, including after Skip AI', t => {
  // Render the real screen with the same web adapter as the Inbox tests.
  const { renderToStaticMarkup } = require('react-dom/server');
  const native = require.resolve('react-native');
  const icon = require.resolve('@expo/vector-icons/Feather');
  const previous = [require.cache[native], require.cache[icon]];
  require('react-native-web');
  require.cache[native] = require.cache[require.resolve('react-native-web')];
  require.cache[icon] = { ...module, exports: () => null };
  t.after(() => [native, icon].forEach((id, i) => {
    if (previous[i]) require.cache[id] = previous[i];
    else delete require.cache[id];
  }));
  const Review: typeof import('./ReviewScreen').default = require('./ReviewScreen').default;
  const unit = { unitId: 'unit-alpha', building: 'Test building', unit: '101',
    moveInDate: '2025-01-01', moveOutDate: '2026-12-30' };
  function action(draft: ReviewDraft, name: string, online = true) {
    const html: string = renderToStaticMarkup(createElement(Review, {
      draft, unit, online, change() {}, onBack() {}, onSaveDraft() {}, onAdvance() {},
    }));
    const control = html.match(/<[^>]*role="button"[^>]*>/g)?.find(tag => tag.includes(`aria-label="${name}"`));
    assert.ok(control, name);
    return control;
  }
  const initial = createReviewDraft({ inspectionId: 'review-1', unitId: unit.unitId,
    skippedAI: true, items: sampleChecklist.slice(0, 1) });
  const rated = setReviewRating(initial, 'item-1', 3);
  assert.match(action(initial, 'Save and next'), /aria-disabled="true"/);
  assert.doesNotMatch(action(rated, 'Save and next'), /aria-disabled="true"/);
  assert.match(action(rated, 'Suggest labels from notes', false), /aria-disabled="true"/);
  assert.doesNotMatch(action(rated, 'Suggest labels from notes'), /aria-disabled="true"/);
});

test('compareRatings evaluates exact integer 1-5 ratings into all four outcomes', () => {
  assert.equal(compareRatings(5, 3), 'worse');
  assert.equal(compareRatings(4, 1), 'worse');
  assert.equal(compareRatings(2, 5), 'better');
  assert.equal(compareRatings(4, 4), 'same');
  assert.equal(compareRatings(null, 4), 'uncomparable');
  assert.equal(compareRatings(4, null), 'uncomparable');
  assert.equal(compareRatings(null, null), 'uncomparable');
  // Non-integer or out-of-range ratings are never treated as valid scores.
  assert.equal(compareRatings(0, 4), 'uncomparable');
  assert.equal(compareRatings(4, 6), 'uncomparable');
  assert.equal(compareRatings(3.5, 4), 'uncomparable');
  assert.equal(compareRatings(Number.NaN, 4), 'uncomparable');
});

test('buildReviewModel supports dynamic checklists, reordered observations, new items and equal-score notes', () => {
  const draft: ReviewDraft = {
    inspectionId: 'walk-dyn-1',
    unitId: 'u-dyn',
    kind: 'move_out',
    step: 'review',
    room: null,
    skippedAI: false,
    revision: 4,
    items: [
      { itemId: 'a', room: 'Entry', name: 'Latch', ageAtMoveIn: '2 years', rating: 4, note: '' },
      { itemId: 'b', room: 'Studio', name: 'Sink', ageAtMoveIn: '5 years', rating: 4, note: 'Intact', mediaIds: ['img-b1'] },
      { itemId: 'c', room: 'Studio', name: 'Heater', ageAtMoveIn: '8 years', rating: 2, note: 'Noisy' },
    ],
    // Reordered observations + a new item not in baseline + omitted item 'a' (stays pending).
    observations: [
      { itemId: 'c', state: 'rated', rating: 5, note: 'Replaced unit', mediaIds: [], finalLabel: null },
      { itemId: 'b', state: 'rated', rating: 4, note: 'New hairline chip near drain', mediaIds: ['img-b2'], finalLabel: null },
      { itemId: 'new-99', room: 'Storage', name: 'Shelf bracket', state: 'rated', rating: 3, note: 'Added during tenancy', mediaIds: [], finalLabel: null },
    ],
    history: [],
  };

  const model = buildReviewModel(draft);
  assert.deepEqual(model.rows.map(r => r.row.itemId), ['a', 'b', 'c', 'new-99']);
  assert.deepEqual(model.rooms.map(g => g.room), ['Entry', 'Studio', 'Storage']);

  // Omitted item 'a' stays pending and blocks progression.
  assert.equal(model.rows[0].afterState, 'pending');
  assert.equal(model.rows[0].row.change, 'uncomparable');
  assert.deepEqual(model.summary.pendingItemIds, ['a']);
  assert.equal(model.summary.canAdvance, false);

  // Equal score 'b' preserves both notes and mediaIds and disallows labels.
  assert.equal(model.rows[1].row.change, 'same');
  assert.equal(model.rows[1].row.after.note, 'New hairline chip near drain');
  assert.deepEqual(model.rows[1].row.before.mediaIds, ['img-b1']);
  assert.deepEqual(model.rows[1].row.after.mediaIds, ['img-b2']);
  assert.equal(model.rows[1].canLabel, false);

  // Improvement 'c' counts as a change without a label.
  assert.equal(model.rows[2].row.change, 'better');
  assert.equal(model.rows[2].canLabel, false);
  assert.equal(model.summary.changedCount, 1);

  // New item appended at end as uncomparable, already rated.
  assert.equal(model.rows[3].isNew, true);
  assert.equal(model.rows[3].row.change, 'uncomparable');
  assert.deepEqual(model.summary.newItemIds, ['new-99']);
});

test('D2: Not inspected saves without numeric score, blocks advance, and retains history when rated later', () => {
  const dec15 = new Date('2026-12-15T15:30:00.000Z');
  const dec29 = new Date('2026-12-29T18:00:00.000Z');

  let draft = makeDraft();
  draft = setReviewRating(draft, 'item-1', 1, dec15); // Unsafe decline
  draft = setReviewNote(draft, 'item-1', 'Deadbolt missing');
  draft = setReviewRating(draft, 'item-2', 3, dec15); // Decline
  draft = setReviewNote(draft, 'item-2', 'Deep gouge near entry');
  draft = setReviewRating(draft, 'item-3', 5, dec15); // Improved
  draft = setReviewRating(draft, 'item-4', 4, dec15); // Same
  draft = setReviewNote(draft, 'item-4', 'Hairline mark kept on equal score');
  draft = setReviewRating(draft, 'item-5', 3, dec15); // Missing historical baseline!

  // Blank reason is rejected for Not inspected.
  assert.throws(() => markReviewNotInspected(draft, 'item-6', '   ', dec15));

  // Mark item-6 Not inspected with reason.
  draft = markReviewNotInspected(draft, 'item-6', 'Covered in snow', dec15);

  let model = buildReviewModel(draft);
  assert.equal(model.summary.counts.worse, 2);
  assert.equal(model.summary.counts.better, 1);
  assert.equal(model.summary.counts.same, 1);
  assert.equal(model.summary.counts.uncomparable, 2);
  assert.deepEqual(model.summary.unsafeItemIds, ['item-1']);
  assert.deepEqual(model.summary.missingBaselineItemIds, ['item-5']);
  assert.deepEqual(model.summary.notInspectedItemIds, ['item-6']);
  assert.deepEqual(model.summary.unratedCurrentItemIds, ['item-6']);
  assert.equal(model.summary.canAdvance, false);

  // Unresolved jump queue prioritizes blocking unrated item-6 before unlabeled declines item-1, item-2.
  assert.deepEqual(model.summary.unresolvedOrderItemIds, ['item-6', 'item-1', 'item-2']);
  assert.equal(nextUnresolvedItemId(model, null), 'item-6');
  assert.equal(nextUnresolvedItemId(model, 'item-6'), 'item-1');
  assert.equal(nextUnresolvedItemId(model, 'item-1'), 'item-2');
  assert.equal(nextUnresolvedItemId(model, 'item-2'), 'item-6');

  // Cannot blank out reason while Not inspected.
  assert.throws(() => setReviewNote(draft, 'item-6', '  '));
  // Updating reason with non-empty text works.
  draft = setReviewNote(draft, 'item-6', 'Covered in heavy snow');

  // Saving draft preserves Not inspected with null rating across reload.
  const storage = memoryStorage();
  saveReviewDraft(draft, storage);
  const reloaded = loadReviewDraft(draft.inspectionId, draft.unitId, storage)!;
  const reloadedItem6 = reloaded.observations.find(o => o.itemId === 'item-6')!;
  assert.equal(reloadedItem6.state, 'not_inspected');
  assert.equal(reloadedItem6.rating, null);
  assert.equal(reloadedItem6.note, 'Covered in heavy snow');

  // Manager later inspects and rates item-6 on Dec 29.
  draft = setReviewRating(reloaded, 'item-6', 4, dec29);
  draft = setReviewNote(draft, 'item-6', 'Boards intact after thaw');

  // Original Not inspected observation + date retained separately in history!
  assert.equal(draft.history.length, 1);
  assert.equal(draft.history[0].itemId, 'item-6');
  assert.equal(draft.history[0].state, 'not_inspected');
  assert.equal(draft.history[0].note, 'Covered in heavy snow');
  assert.equal(draft.history[0].observedAt, dec15.toISOString());

  model = buildReviewModel(draft);
  const item6Row = model.rows.find(r => r.row.itemId === 'item-6')!;
  assert.equal(item6Row.row.after.rating, 4);
  assert.equal(item6Row.row.after.note, 'Boards intact after thaw');
  assert.equal(item6Row.history.length, 1);
  // Missing historical baseline (item-5) does NOT block Save & Next once all current items are rated!
  assert.deepEqual(model.summary.unratedCurrentItemIds, []);
  assert.equal(model.summary.canAdvance, true);
});

test('Rating and note edits recalculate comparison, clear inapplicable labels and flag stale suggestions', () => {
  let draft = makeDraft({ revision: 3 });
  draft = setReviewRating(draft, 'item-2', 3); // 4 -> 3 (worse)
  draft = setReviewNote(draft, 'item-2', 'Scraped paint along hall');

  const suggestions: Record<string, LabelSuggestion> = {
    'item-2': {
      itemId: 'item-2',
      revision: 3,
      purpose: 'label',
      value: 'damage',
      reason: 'Scraped paint exceeds ordinary surface wear.',
      source: 'after.note',
      observation: 'Scraped paint along hall',
      model: 'test-model',
      evidenceIds: [],
      beforeRating: 4,
      afterRating: 3,
    },
  };

  // Label cannot be set on a non-decline item.
  draft = setReviewRating(draft, 'item-3', 5); // 2 -> 5 (better)
  assert.throws(() => setReviewLabel(draft, 'item-3', 'maintenance'));

  // Fresh suggestion is not applied automatically; finalLabel stays null.
  let model = buildReviewModel(draft, { suggestions, currentRevision: 3 });
  let row2 = model.rows.find(r => r.row.itemId === 'item-2')!;
  assert.equal(row2.row.finalLabel, null);
  assert.equal(row2.row.suggestion?.stale, false);
  assert.equal(row2.decisionState, 'unresolved');

  // Manager explicitly accepts, then overrides to normal_wear.
  draft = acceptSuggestion(draft, 'item-2', row2.row.suggestion!);
  model = buildReviewModel(draft, { suggestions, currentRevision: 3 });
  assert.equal(model.rows.find(r => r.row.itemId === 'item-2')!.decisionState, 'confirmed');

  draft = setReviewLabel(draft, 'item-2', 'normal_wear');
  model = buildReviewModel(draft, { suggestions, currentRevision: 3 });
  row2 = model.rows.find(r => r.row.itemId === 'item-2')!;
  assert.equal(row2.row.finalLabel, 'normal_wear');
  assert.equal(row2.row.suggestion?.value, 'damage');
  assert.equal(row2.decisionState, 'overridden');

  // Changing rating from 3 -> 2 (still worse) keeps human label and flags suggestion stale.
  draft = setReviewRating(draft, 'item-2', 2);
  model = buildReviewModel(draft, { suggestions, currentRevision: 3 });
  row2 = model.rows.find(r => r.row.itemId === 'item-2')!;
  assert.equal(row2.row.finalLabel, 'normal_wear');
  assert.equal(row2.row.suggestion?.stale, true);
  assert.ok(row2.row.suggestion?.staleReasons.includes('rating_changed'));
  assert.deepEqual(model.summary.staleSuggestionItemIds, ['item-2']);
  assert.ok(formatStaleReasons(row2.row.suggestion!.staleReasons).includes('rating changed'));
  // Accepting a stale suggestion must throw.
  assert.throws(() => acceptSuggestion(draft, 'item-2', row2.row.suggestion!));

  // Changing rating back to 4 (same) clears finalLabel and flags not_worse.
  draft = setReviewRating(draft, 'item-2', 4);
  model = buildReviewModel(draft, { suggestions, currentRevision: 3 });
  row2 = model.rows.find(r => r.row.itemId === 'item-2')!;
  assert.equal(row2.row.change, 'same');
  assert.equal(row2.row.finalLabel, null);
  assert.equal(row2.canLabel, false);
  assert.ok(row2.row.suggestion?.staleReasons.includes('not_worse'));

  // Editing note on a decline flags note_changed stale reason.
  draft = setReviewRating(draft, 'item-2', 3);
  draft = setReviewNote(draft, 'item-2', 'Light dusting near corner');
  model = buildReviewModel(draft, { suggestions, currentRevision: 3 });
  row2 = model.rows.find(r => r.row.itemId === 'item-2')!;
  assert.equal(row2.row.suggestion?.stale, true);
  assert.ok(row2.row.suggestion?.staleReasons.includes('note_changed'));
});

test('Manager label correction survives reload while keeping original AI suggestion separate', () => {
  const storage = memoryStorage();
  let draft = makeDraft({ revision: 5 });
  draft = setReviewRating(draft, 'item-1', 3);
  draft = setReviewNote(draft, 'item-1', 'Key sticks in cylinder');

  const suggestions: Record<string, LabelSuggestion> = {
    'item-1': {
      itemId: 'item-1',
      revision: 5,
      purpose: 'label',
      value: 'damage',
      reason: 'Sticking lock cylinder exceeds ordinary wear.',
      source: 'after.note',
      observation: 'Key sticks in cylinder',
      model: 'test-model',
      evidenceIds: [],
      beforeRating: 5,
      afterRating: 3,
    },
  };

  // Manager overrides suggestion to maintenance and persists.
  draft = setReviewLabel(draft, 'item-1', 'maintenance');
  saveReviewDraft(draft, storage);
  saveReviewSuggestions(draft.inspectionId, suggestions, storage);

  // Reload into fresh variables.
  const reloadedDraft = loadReviewDraft(draft.inspectionId, draft.unitId, storage)!;
  const reloadedSuggestions = loadReviewSuggestions(draft.inspectionId, storage);
  const model = buildReviewModel(reloadedDraft, { suggestions: reloadedSuggestions, currentRevision: 5 });
  const row = model.rows.find(r => r.row.itemId === 'item-1')!;

  assert.equal(row.row.finalLabel, 'maintenance');
  assert.equal(row.row.suggestion?.value, 'damage');
  assert.equal(row.decisionState, 'overridden');
  assert.deepEqual(model.summary.unresolvedDeclineItemIds, []);
});

test('D5: buildSuggestionRequest works after Skip AI, excludes labeled/non-worse items and sends empty evidenceIds', () => {
  let draft = makeDraft({ skippedAI: true, revision: 3 });
  draft = setReviewRating(draft, 'item-1', 2); // Decline, unlabeled
  draft = setReviewNote(draft, 'item-1', 'Loose latch');
  draft = setReviewRating(draft, 'item-2', 3); // Decline, already labeled by manager
  draft = setReviewNote(draft, 'item-2', 'Scuffed corner');
  draft = setReviewLabel(draft, 'item-2', 'normal_wear');
  draft = setReviewRating(draft, 'item-3', 5); // Better
  draft = setReviewRating(draft, 'item-4', 4); // Same
  draft = setReviewRating(draft, 'item-5', 3); // Missing baseline
  draft = setReviewRating(draft, 'item-6', 3); // Decline, blank note (still eligible; B3 returns prompt)

  const model = buildReviewModel(draft);
  const payload = buildSuggestionRequest(draft, model, 3);
  assert.deepEqual(payload, {
    purpose: 'label',
    revision: 3,
    itemIds: ['item-1', 'item-6'],
    evidenceIds: [],
  });

  // Requires saved server revision >= 1.
  assert.throws(() => buildSuggestionRequest(draft, model, 0));

  // Move-in drafts never request change labels.
  const moveInDraft: ReviewDraft = { ...draft, kind: 'move_in' };
  assert.equal(buildSuggestionRequest(moveInDraft, buildReviewModel(moveInDraft), 3), null);
});

test('D5: delayed response after unit switch (same unit number) or local edits never leaks or overwrites', () => {
  // Unit A (Oak Place · 210) and Unit B (Maple Court · 210) share display unit number "210".
  let draftA = makeDraft({ inspectionId: 'move_out:oak-210:2025-01-01:t1', unitId: 'oak-210', revision: 4 });
  draftA = setReviewRating(draftA, 'item-1', 2);
  draftA = setReviewNote(draftA, 'item-1', 'Bolt loose');
  draftA = setReviewRating(draftA, 'item-2', 3);
  draftA = setReviewNote(draftA, 'item-2', 'Scratched');
  draftA = setReviewRating(draftA, 'item-4', 2);
  draftA = setReviewNote(draftA, 'item-4', 'Cracked tile');
  draftA = setReviewRating(draftA, 'item-6', 3); // Blank note -> prompt

  const draftB = makeDraft({ inspectionId: 'move_out:maple-210:2025-01-01:t2', unitId: 'maple-210', revision: 4 });

  const modelA = buildReviewModel(draftA);
  const reqA = buildSuggestionRequest(draftA, modelA, 4)!;
  const snapshotA = captureRequestSnapshot(draftA, modelA, 4, 1, reqA.itemIds);

  const responseA: LabelSuggestionResponse = {
    inspectionId: draftA.inspectionId,
    revision: 4,
    suggestions: [
      {
        itemId: 'item-1',
        revision: 4,
        purpose: 'label',
        value: 'maintenance',
        reason: 'Loose bolt warrants inspection of the lock assembly.',
        source: 'after.note',
        observation: 'Bolt loose',
        model: 'test-model',
        evidenceIds: [],
        beforeRating: 5,
        afterRating: 2,
      },
      {
        itemId: 'item-2',
        revision: 4,
        purpose: 'label',
        value: 'normal_wear',
        reason: 'Light scuffing is consistent with everyday use.',
        source: 'after.note',
        observation: 'Scratched',
        model: 'test-model',
        evidenceIds: [],
        beforeRating: 4,
        afterRating: 3,
      },
      {
        itemId: 'item-4',
        revision: 4,
        purpose: 'label',
        value: 'damage',
        reason: 'Cracked tile exceeds ordinary surface wear.',
        source: 'after.note',
        observation: 'Cracked tile',
        model: 'test-model',
        evidenceIds: [],
        beforeRating: 4,
        afterRating: 2,
      },
      // Unknown item ID should be discarded safely.
      {
        itemId: 'unknown-item',
        revision: 4,
        purpose: 'label',
        value: 'damage',
        reason: 'Invalid item.',
        evidenceIds: [],
      },
    ],
    unresolvedItemIds: ['item-6'],
    unresolved: [{ itemId: 'item-6', prompt: 'Describe the current condition of Deck boards in Patio.' }],
  };

  // 1. Cross-unit rejection: user switched to draftB while draftA's response was delayed.
  const wrongUnit = reconcileSuggestionResponse(responseA, snapshotA, draftB, {}, {}, 4);
  assert.equal(wrongUnit.status, 'ignored_wrong_inspection');
  assert.deepEqual(wrongUnit.suggestions, {});
  assert.deepEqual(wrongUnit.unresolved, {});

  // 2. Stale revision rejection: draftA moved to revision 5.
  const wrongRev = reconcileSuggestionResponse(responseA, snapshotA, draftA, {}, {}, 5);
  assert.equal(wrongRev.status, 'ignored_stale_revision');
  assert.deepEqual(wrongRev.suggestions, {});

  // 3. Partial local edits while in flight:
  //    - Manager manually labeled item-1 as 'damage'
  //    - Manager changed item-2's note before response arrived
  //    - item-4 and item-6 remained untouched.
  let editedA = setReviewLabel(draftA, 'item-1', 'damage');
  editedA = setReviewNote(editedA, 'item-2', 'Deep dent from moving furniture');

  const partial = reconcileSuggestionResponse(responseA, snapshotA, editedA, {}, {}, 4);
  assert.equal(partial.status, 'applied');
  // Untouched item-4 gets its suggestion; edited item-1, item-2 and unknown-item are discarded.
  assert.equal(partial.appliedCount, 1);
  assert.equal(partial.unresolvedCount, 1);
  assert.equal(partial.discardedCount, 3);
  assert.equal(partial.suggestions['item-1'], undefined);
  assert.equal(partial.suggestions['item-2'], undefined);
  assert.equal(partial.suggestions['item-4']?.value, 'damage');
  assert.equal(partial.unresolved['item-6'], 'Describe the current condition of Deck boards in Patio.');
  // Manager's manual decision on item-1 and note on item-2 remain completely untouched!
  assert.equal(editedA.observations.find(o => o.itemId === 'item-1')!.finalLabel, 'damage');
  assert.equal(editedA.observations.find(o => o.itemId === 'item-2')!.note, 'Deep dent from moving furniture');
  // Suggestions never fill finalLabel on untouched item-4 either!
  assert.equal(editedA.observations.find(o => o.itemId === 'item-4')!.finalLabel, null);
});

test('requestLabelSuggestions posts exact B3 contract and maps server/network errors safely', async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          inspectionId: 'walk-demo',
          revision: 3,
          suggestions: [{
            itemId: 'item-1',
            revision: 3,
            purpose: 'label',
            value: 'normal_wear',
            reason: 'Light marks are consistent with everyday use.',
            source: 'after.note',
            observation: 'Light marks',
            model: 'local-model',
            evidenceIds: [],
            beforeRating: 5,
            afterRating: 4,
          }],
          unresolvedItemIds: [],
          unresolved: [],
        };
      },
    } as Response;
  }) as typeof fetch;

  const res = await requestLabelSuggestions(
    'walk-demo',
    { purpose: 'label', revision: 3, itemIds: ['item-1'], evidenceIds: [] },
    { apiBaseUrl: 'http://127.0.0.1:8000/', fetchImpl: okFetch },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:8000/v1/inspections/walk-demo/suggestions');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { purpose: 'label', revision: 3, itemIds: ['item-1'], evidenceIds: [] });
  assert.equal(res.suggestions[0].value, 'normal_wear');

  // HTTP 503 error returns safe message without leaking provider internals.
  const errFetch = (async () => ({
    ok: false,
    status: 503,
    async json() { return { error: 'Check the server label model configuration.' }; },
  }) as Response) as typeof fetch;

  await assert.rejects(
    () => requestLabelSuggestions(
      'walk-demo',
      { purpose: 'label', revision: 3, itemIds: ['item-1'], evidenceIds: [] },
      { apiBaseUrl: 'http://127.0.0.1:8000', fetchImpl: errFetch },
    ),
    (err: unknown) => err instanceof SuggestionRequestError && err.status === 503 && /model configuration/i.test(err.message),
  );

  // Rejects non-opaque inspection IDs before issuing any network call.
  let called = false;
  await assert.rejects(
    () => requestLabelSuggestions(
      '../escape',
      { purpose: 'label', revision: 3, itemIds: ['item-1'], evidenceIds: [] },
      { apiBaseUrl: 'http://127.0.0.1:8000', fetchImpl: (async () => { called = true; throw new Error('nope'); }) as typeof fetch },
    ),
    (err: unknown) => err instanceof SuggestionRequestError && err.status === 422,
  );
  assert.equal(called, false);
});

test('isOpaqueId matches B1/B2/B3/B4 rules and toServerDraftPayload allowlists B1 fields', () => {
  assert.equal(isOpaqueId('move_out:unit-demo:2026-01-02:task-3'), true);
  assert.equal(isOpaqueId('photo-demo-1'), true);
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'has space', 'file:///etc/passwd', 'https://x.test', 'content://1', 'data:text/plain,x', 'a\u0000b', 'a\u200bb']) {
    assert.equal(isOpaqueId(bad), false, `Expected ${JSON.stringify(bad)} to be rejected`);
  }

  let draft = makeDraft({ skippedAI: true, revision: 2 });
  draft = setReviewRating(draft, 'item-1', 3);
  draft = setReviewLabel(draft, 'item-1', 'damage');
  draft = setReviewRating(draft, 'item-3', 5); // Better

  const payload = toServerDraftPayload(draft, {
    operationId: 'op-demo-1',
    tenancyId: 'stay-demo',
    baselineId: 'arrival-demo',
    revision: 2,
    step: 'review',
  });
  assert.deepEqual(
    Object.keys(payload).sort(),
    ['baselineId', 'inspectionId', 'kind', 'observations', 'operationId', 'revision', 'step', 'tenancyId', 'unitId'],
  );
  assert.equal(payload.observations.find(o => o.itemId === 'item-1')!.finalLabel, 'damage');
  assert.equal(payload.observations.find(o => o.itemId === 'item-3')!.finalLabel, null);
});

test('Withheld suggestions, blank observations and formatStaleReasons edge cases', () => {
  let draft = makeDraft({ skippedAI: true, revision: 2 });
  draft = setReviewRating(draft, 'item-1', 3);
  draft = setReviewNote(draft, 'item-1', 'Minor mark');
  // Leave item-2 pending (missing current observation) and item-6 not_inspected.
  draft = markReviewNotInspected(draft, 'item-6', 'Access blocked');

  const withheld: Record<string, LabelSuggestion> = {
    'item-1': {
      itemId: 'item-1',
      revision: 2,
      purpose: 'label',
      value: null,
      reason: 'Could you clarify whether the mark is a scuff or a dent?',
      source: 'after.note',
      observation: 'Minor mark',
      evidenceIds: [],
      beforeRating: 5,
      afterRating: 3,
    },
  };

  const model = buildReviewModel(draft, { suggestions: withheld, currentRevision: 2 });
  const row1 = model.rows.find(r => r.row.itemId === 'item-1')!;
  assert.equal(row1.row.suggestion?.value, null);
  assert.equal(row1.row.suggestion?.stale, false);
  assert.throws(() => acceptSuggestion(draft, 'item-1', row1.row.suggestion!));

  // Missing observations stay blank and are never requested for D5 label suggestions.
  const req = buildSuggestionRequest(draft, model, 2);
  assert.deepEqual(req?.itemIds, ['item-1']);
  assert.equal(draft.observations.find(o => o.itemId === 'item-2')!.rating, null);
  assert.equal(draft.observations.find(o => o.itemId === 'item-2')!.state, 'pending');

  // Specific stale reasons suppress generic 'marked_stale'.
  assert.equal(formatStaleReasons(['marked_stale', 'rating_changed']), 'Stale: rating changed');
  assert.equal(formatStaleReasons(['marked_stale']), 'Stale: evidence changed');
});
