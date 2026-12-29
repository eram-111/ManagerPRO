import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import sample from '../shared/move-in.json';
import snapshot from '../shared/portfolio.json';
import type { Unit } from './data';
import { Draft, backStep, editItem, loadDraft, progress, saveDraft, skipAI, startDraft } from './drafts';

const unit: Unit = snapshot.units.find(row => row.unitId === sample.unitId)!;
const items = [
  { ...sample.items[0], itemId: 'A', room: 'Hall', rating: null },
  { ...sample.items[1], itemId: 'B', room: 'Den' },
  { ...sample.items[2], itemId: 'C', room: 'Hall' },
];

function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

test('start a blank move-out for an open task without copying scores, notes or decisions', () => {
  const draft = startDraft(unit, sample.items);
  assert.equal(draft.step, 'capture');
  assert.equal(draft.room, null);
  assert.equal(draft.skippedAI, false);
  assert.equal(progress(draft).remaining, sample.items.length);
  assert.deepEqual(draft.observations, sample.items.map(({ itemId }) => ({
    itemId, state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null,
  })));
  assert.throws(() => startDraft({ ...unit, tasks: [] }, items));
  assert.throws(() => startDraft(unit, []));
  assert.throws(() => startDraft(unit, [items[0], items[0]]));
});

test('group by room in checklist order and count current ratings by item ID, even with a missing baseline', () => {
  const draft = startDraft(unit, items);
  draft.observations.reverse();
  const one = editItem(draft, 'A', { rating: 4 });
  const { rooms, remaining, next } = progress(one);
  assert.equal(remaining, 2);
  assert.deepEqual(rooms.map(r => [r.name, r.rows.length, r.remaining]), [['Hall', 2, 1], ['Den', 1, 1]]);
  assert.equal(rooms[0].rows[0].current.rating, 4);
  assert.equal(items[0].rating, null);
  assert.equal(progress(draft).remaining, 3);
  assert.equal(next?.name, 'Hall');
  assert.equal(progress({ ...one, room: 'Hall' }).next?.name, 'Den');
  assert.equal(progress({ ...one, room: 'Den' }).next?.name, 'Hall');
  const two = editItem(one, 'C', { rating: 1 });
  assert.equal(progress(two).next?.name, 'Den');
  assert.equal(progress(editItem(two, 'B', { rating: 5 })).remaining, 0);
  assert.throws(() => editItem(draft, 'unknown', { rating: 3 }));
  for (const rating of [0, -1, 1.5, 6]) {
    assert.throws(() => editItem(draft, 'A', { rating: rating as 1 }));
  }
});

test('reload a partial room with its own offline checklist, observations and local evidence references', () => {
  const disk = storage();
  assert.equal(loadDraft(unit, disk), null);
  const draft = { ...startDraft(unit, items), room: 'Hall' };
  draft.observations[0].mediaIds.push('photo-demo');
  const partial = editItem(editItem(draft, 'A', { rating: 2 }), 'C', { note: 'Marks near frame' });
  saveDraft(partial, disk);
  const restored = loadDraft(unit, disk)!;
  assert.deepEqual(restored, partial);
  assert.notEqual(restored, partial);
  assert.equal(progress(restored).room?.remaining, 1);
  assert.equal(restored.observations[2].state, 'pending');
  assert.equal(restored.items[2].note, items[2].note);
  assert.equal(loadDraft({ ...unit, moveOutDate: '2027-01-05' }, disk)?.inspectionId, partial.inspectionId);
});

test('same display number, different units, tasks and tenancies never share edits', () => {
  const disk = storage();
  const other = { ...unit, unitId: 'another-unit' };
  const first = editItem(startDraft(unit, items), 'B', { note: 'One unit only' });
  saveDraft(first, disk);
  assert.equal(loadDraft(other, disk), null);
  assert.equal(loadDraft({ ...unit, moveInDate: '2026-01-01' }, disk), null);
  assert.equal(loadDraft({ ...unit, tasks: [{ ...unit.tasks[0], taskId: 'other' }] }, disk), null);
  saveDraft(startDraft(other, items), disk);
  assert.deepEqual(loadDraft(unit, disk), first);
  assert.equal(loadDraft(other, disk)?.observations[1].note, '');
});

test('confirmed Skip AI retains evidence and progress through Review, Back and restart', () => {
  const disk = storage();
  const draft = { ...startDraft(unit, items), room: 'Hall' };
  draft.observations[0].mediaIds.push('photo-demo', 'voice-demo');
  const capture = editItem(draft, 'A', { rating: 3 });
  const review = skipAI(capture);
  assert.deepEqual(review, { ...capture, skippedAI: true, step: 'review' });
  assert.equal(capture.skippedAI, false);
  saveDraft(review, disk);
  assert.deepEqual(loadDraft(unit, disk), review);
  const rooms = backStep(review)!;
  assert.equal(rooms.room, null);
  assert.equal(rooms.step, 'review');
  const previous = backStep(rooms)!;
  assert.equal(previous.step, 'capture');
  assert.equal(previous.skippedAI, true);
  assert.deepEqual(previous.observations, capture.observations);
  assert.equal(backStep(previous), null);
});

test('Not inspected needs a reason, counts as pending and retains the dated original after rating', () => {
  const disk = storage();
  const draft = startDraft(unit, [items[0]]);
  assert.throws(() => editItem(editItem(draft, 'A', { note: '   ' }), 'A', { notInspected: true }));
  const blocked = editItem(editItem(draft, 'A', { note: 'Access blocked' }), 'A', { notInspected: true });
  const row = blocked.observations[0];
  assert.equal(row.state, 'not_inspected');
  assert.equal(row.rating, null);
  assert.equal(new Date(row.observedAt).toISOString(), row.observedAt);
  saveDraft(blocked, disk);
  const restored = loadDraft(unit, disk)!;
  assert.equal(progress(restored).remaining, 1);
  const rated = editItem(restored, 'A', { rating: 5 });
  assert.equal(progress(rated).remaining, 0);
  assert.equal(rated.observations[0].note, '');
  saveDraft(rated, disk);
  assert.deepEqual(loadDraft(unit, disk)?.history, [row]);
});

test('failed writes surface to the caller and leave the saved draft available for retry', () => {
  const disk = storage();
  const draft = startDraft(unit, items);
  saveDraft(draft, disk);
  const edited = editItem(draft, 'A', { rating: 3 });
  assert.throws(() => saveDraft(edited, { ...disk, setItem() { throw new Error('Full'); } }), /Full/);
  assert.deepEqual(loadDraft(unit, disk), draft);
  saveDraft(edited, disk);
  assert.deepEqual(loadDraft(unit, disk), edited);
});

test('editing a draft keeps human decisions only while the current rating is still lower', () => {
  const draft = editItem(startDraft(unit, items), 'B', { rating: 2 });
  draft.observations[1].finalLabel = 'maintenance';
  const edited = editItem(draft, 'B', { rating: 3 });
  assert.equal(edited.observations[1].finalLabel, 'maintenance');
  assert.equal(editItem(edited, 'B', { rating: 5 }).observations[1].finalLabel, null);
});

test('refuse unreadable, mismatched and incomplete drafts without overwriting them', () => {
  const draft = startDraft(unit, items);
  const invalid: Partial<Draft>[] = [
    { room: 'Unknown' }, { unitId: 'wrong-unit' }, { observations: [] },
    { observations: [draft.observations[0], draft.observations[0], draft.observations[2]] },
  ];
  for (const raw of ['{', ...invalid.map(fields => JSON.stringify({ ...draft, ...fields }))]) {
    const disk = { getItem: () => raw, setItem: () => assert.fail('Unexpected write') };
    assert.throws(() => loadDraft(unit, disk));
  }
});
