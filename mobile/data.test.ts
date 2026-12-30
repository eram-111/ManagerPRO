import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import {
  InspectionUnit, SaveState, createReport, draftPayload, inspectionUnit, reportBlocker, saveInspection,
} from './data';
import { editItem, skipAI, startDraft } from './drafts';
import { Photo, attachPhoto, photoTarget } from './media';
import { ServerDraftPayload, buildReviewModel, setReviewLabel } from './review';

const unit: InspectionUnit = {
  unit: '103', building: 'Test Court', unitId: 'test-103', stage: 'Move-out',
  moveInDate: '2025-01-01', moveOutDate: '2026-12-15',
  tasks: [{ taskId: 'task-1', kind: 'Move-out', status: 'Open', due: null, priority: 'Normal', description: '', itemId: null }],
  inspectionKind: 'move_out', inspectionId: 'move_out:test-103:2025-01-01:task-1',
  baselineId: 'arrival-1', tenancyId: 'stay-1',
  items: [
    { itemId: 'a', room: 'Hall', name: 'Wall', ageAtMoveIn: '1 year', rating: 5, note: '' },
    { itemId: 'b', room: 'Den', name: 'Wall', ageAtMoveIn: '1 year', rating: null, note: 'Blocked' },
  ],
};
const blank = startDraft(unit, unit.items);
const first = editItem(editItem(blank, 'a', { rating: 3 }), 'a', { note: 'Small scuffs' });
const review = skipAI(editItem(first, 'b', { rating: 4 }));
const reviewed = setReviewLabel(review, 'a', 'damage');
const origin = 'http://127.0.0.1:8000';
const route = origin + '/v1/inspections/' + encodeURIComponent(unit.inspectionId);
const previous = process.env.EXPO_PUBLIC_API_URL;
process.env.EXPO_PUBLIC_API_URL = origin + '/';
after(() => {
  if (previous === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = previous;
});

function photo(kind: Photo['kind']): Photo {
  return {
    ...photoTarget(unit, reviewed, unit.items[0], kind)!, mediaId: 'photo-' + kind,
    upload: 'verified', capturedAt: null, checksum: 'a'.repeat(64), sizeBytes: 24, contentType: 'image/jpeg',
  };
}

function receipt(body: ServerDraftPayload) {
  return Response.json({ ...body, revision: body.revision + 1 });
}

test('read authoritative IDs and reject a changed move or another apartment with the same number', async t => {
  let detail = unit;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, origin + '/v1/units/test-103');
    return Response.json(detail);
  });
  assert.deepEqual(await inspectionUnit(unit, first), unit);
  for (const change of [{ unitId: 'other-103' }, { inspectionId: 'other' }, { moveOutDate: null }, { tenancyId: '' }]) {
    detail = { ...unit, ...change };
    await assert.rejects(inspectionUnit(unit, first), /no longer matches/);
  }
});

test('only verified current photos for the exact owner and item go in the server payload', () => {
  const before = attachPhoto(reviewed, unit, photo('move_in'));
  const both = attachPhoto(before, unit, photo('move_out'));
  const payload = draftPayload(unit, both, 1, 'save-2');
  assert.deepEqual(payload.observations[0], {
    itemId: 'a', state: 'rated', rating: 3, note: 'Small scuffs', finalLabel: 'damage',
    mediaIds: ['photo-move_out'], observationDate: unit.moveOutDate,
  });
  assert.equal(payload.observations[1].finalLabel, null);
  assert.equal(payload.baselineId, unit.baselineId);
  assert.equal(payload.tenancyId, unit.tenancyId);
  assert.doesNotMatch(JSON.stringify(payload), /photo-move_in|checksum|photos|history|skippedAI|suggestions/);
  const current = photo('move_out');
  for (const invalid of [
    { ...current, upload: 'pending' as const }, { ...current, checksum: null },
    { ...current, owner: { ...current.owner, tenancyId: 'other' } }, { ...current, room: 'Den' },
  ]) {
    const body = draftPayload(unit, { ...both, photos: [invalid] }, 1, 'retry');
    assert.deepEqual(body.observations[0].mediaIds, []);
    assert.deepEqual(both.observations[0].mediaIds, ['photo-move_out']);
  }
});

test('lost acknowledgement survives restart and replays the same operation before a later correction', async t => {
  const sent: ServerDraftPayload[] = [];
  let state: SaveState = { revision: 0 };
  const persist = (next: SaveState) => { state = structuredClone(next); };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, route);
    assert.equal(init.method, 'PUT');
    const payload = JSON.parse(String(init.body));
    assert.ok(state.pending);
    assert.deepEqual(payload, state.pending);
    sent.push(payload);
    if (sent.length === 1) throw new Error('lost');
    return receipt(payload);
  });
  await assert.rejects(saveInspection(unit, review, state, persist, () => 'first'), /connection/);
  const revision = await saveInspection(unit, reviewed, JSON.parse(JSON.stringify(state)), persist, () => 'second');
  assert.equal(revision, 2);
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(sent[2].operationId, 'second');
  assert.equal(sent[2].revision, 1);
  assert.equal(sent[2].observations[0].finalLabel, 'damage');
  assert.equal(await saveInspection(unit, reviewed, state, persist, () => 'unused'), 2);
  assert.equal(sent.length, 3);
});

test('a conflict or mismatched receipt never advances revision or replaces a local observation', async t => {
  let state: SaveState = { revision: 7, dirty: true };
  let response = Response.json({ error: 'conflict' }, { status: 409 });
  t.mock.method(globalThis, 'fetch', async () => response);
  const save = () => saveInspection(unit, first, state, next => { state = next; }, () => 'operation');
  await assert.rejects(save(), /revision changed/);
  assert.equal(state.revision, 7);
  response = Response.json({ ...state.pending, revision: 8, unitId: 'wrong' });
  await assert.rejects(save(), /verify/);
  assert.equal(state.revision, 7);
  assert.equal(first.observations[0].note, 'Small scuffs');
  response = Response.json({}, { status: 422 });
  await assert.rejects(save(), /ratings/);
  assert.equal(state.pending, undefined);
  assert.equal(state.dirty, true);
});

test('never send a write when checkpoint storage fails or the interrupted draft belongs to another unit', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  await assert.rejects(saveInspection(unit, first, { revision: 0 }, () => { throw new Error('storage'); }, () => 'op'), /storage/);
  const pending = { ...draftPayload(unit, first, 0, 'op'), unitId: 'other' };
  await assert.rejects(saveInspection(unit, first, { revision: 0, pending }, () => {}, () => 'new'), /another inspection/);
  assert.equal(network.mock.callCount(), 0);
});

test('D2 and report review gates apply before requests and do not require a missing baseline', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const skipped = skipAI(editItem(first, 'a', { notInspected: true }));
  const pending = attachPhoto(reviewed, unit, { ...photo('move_in'), upload: 'local' });
  assert.match(reportBlocker(skipped)!, /Rate/);
  assert.match(reportBlocker(review)!, /final label/);
  assert.equal(reportBlocker(pending), null);
  assert.equal(reportBlocker(reviewed), null);
  for (const draft of [skipped, review]) await assert.rejects(createReport(unit, draft, { revision: 1 }));
  await assert.rejects(createReport(unit, reviewed, { revision: 1, dirty: true }), /Save/);
  assert.equal(network.mock.callCount(), 0);
});

test('a documented uninspected item allows a move-out report but still blocks repairs', async t => {
  const noted = editItem(reviewed, 'a', { note: 'Covered in snow, not checked' });
  const draft = editItem(noted, 'a', { notInspected: true });
  const { rows, summary } = buildReviewModel(draft);
  assert.equal(summary.canAdvance, false);
  assert.equal(rows[0].row.after.rating, null);
  assert.equal(rows[0].row.change, 'uncomparable');
  assert.equal(reportBlocker(draft), null);
  assert.match(reportBlocker({ ...draft, kind: 'move_in' })!, /Rate/);
  assert.match(reportBlocker({ ...draft, observations: draft.observations.map(o => ({ ...o, note: ' ' })) })!, /reason/);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === route + '/comparison') return Response.json({
      inspectionId: draft.inspectionId, revision: 2, step: 'review', rows: rows.map(r => r.row),
    });
    assert.equal(url, route + '/reports');
    return Response.json({
      reportId: 'snow', downloadPath: '/v1/inspections/' + draft.inspectionId + '/reports/snow',
      metadata: { inspectionId: draft.inspectionId, revision: 2, observationDate: unit.moveOutDate },
      summary: { pairedPhotoItemCount: 0 },
    });
  });
  assert.equal((await createReport(unit, draft, { revision: 2 })).url, route + '/reports/snow');
});

test('compare the saved decisions and export only the reviewed revision on the same API origin', async t => {
  const draft = attachPhoto(attachPhoto(reviewed, unit, photo('move_in')), unit, photo('move_out'));
  const rows = buildReviewModel(draft).rows.map(entry => entry.row);
  rows[0].before.mediaIds = ['photo-move_in'];
  const comparison = { inspectionId: unit.inspectionId, revision: 4, step: 'review', rows };
  const report = {
    reportId: 'portable', downloadPath: '/v1/inspections/' + unit.inspectionId + '/reports/portable',
    metadata: { inspectionId: unit.inspectionId, revision: 4, observationDate: unit.moveOutDate },
    summary: { pairedPhotoItemCount: 1 },
  };
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'GET') {
      assert.equal(url, route + '/comparison');
      return Response.json(comparison);
    }
    assert.equal(url, route + '/reports');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), { revision: 4, observationDate: unit.moveOutDate });
    posts++;
    return Response.json(report);
  });
  const generate = () => createReport(unit, draft, { revision: 4 });
  comparison.revision++;
  await assert.rejects(generate(), /comparison/);
  comparison.revision--;
  rows[0].finalLabel = 'maintenance';
  await assert.rejects(generate(), /comparison/);
  rows[0].finalLabel = 'damage';
  rows[0].before.mediaIds = [];
  await assert.rejects(generate(), /comparison/);
  assert.equal(posts, 0);
  rows[0].before.mediaIds = ['photo-move_in'];
  assert.deepEqual(await generate(), { url: route + '/reports/portable', pairs: 1 });
  report.downloadPath = 'https://example.invalid/report';
  await assert.rejects(generate(), /download/);
  assert.equal(posts, 2);
});
