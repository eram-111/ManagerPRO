import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { InspectionUnit, LocalDraft, bundled, draftPayload, sampleItems } from './data';
import { editItem, skipAI, startDraft } from './drafts';
import {
  MemoryBinaryStore, MemoryStateStore, createLocalRepository, deriveBaselineId, deriveTenancyId,
} from './storage';
import { Device, Phone, finishVisit, initialize, loadUnit, migrateDrafts, openVisit, persistVisit, reminderSettings, syncEvidenceStatus, workClock } from './workflow';

process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:8000';
const unit = bundled.units.find(u => u.unitId === 'maple-210')!;
const items = sampleItems('maple-210')!;
const tenancyId = deriveTenancyId(unit.unitId, unit.moveInDate);
const baselineId = deriveBaselineId(unit.unitId, unit.moveInDate);

function memory() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
}

function device(): Device {
  return {
    settings: memory(), stateStore: new MemoryStateStore(), binaryStore: new MemoryBinaryStore(),
    readUri: async () => { throw new Error('No local files in this test'); },
  };
}

// An I1 draft whose PUT may have reached the server before the reply was lost.
function interrupted(revision = 2): LocalDraft {
  const draft = skipAI(editItem(editItem(startDraft(unit, items), items[1].itemId, { rating: 2 }),
    items[1].itemId, { note: 'Deep gouge' }));
  const detail: InspectionUnit = { ...unit, tenancyId, baselineId, inspectionId: draft.inspectionId,
    inspectionKind: 'move_out', items };
  const pending = draftPayload(detail, draft, revision, 'op-lost-ack');
  return { ...draft, server: { revision, pending } };
}

test('building time zones apply per unit, then per building, then the device zone', () => {
  const now = new Date('2026-12-30T03:00:00Z');
  const clock = workClock(now, { 'maple-210': 'America/Vancouver', 'Maple Court': 'America/Toronto' }, '08:30');
  assert.equal(clock.timeZone(unit), 'America/Vancouver');
  assert.equal(clock.timeZone({ ...unit, unitId: 'other' }), 'America/Toronto');
  assert.equal(clock.reminderTime, '08:30');
  assert.equal(workClock(now, {}).reminderTime, '00:00');
});

test('the first upgrade keeps an interrupted PUT first, frozen and only once', async () => {
  const phone = device();
  const old = interrupted();
  const imported = await migrateDrafts(phone, [unit], () => old);
  assert.deepEqual(imported.map(d => d.inspectionId), [old.inspectionId]);
  const state = (await phone.stateStore.load())!;
  assert.equal(state.outbox.length, 1);
  const [op] = state.outbox;
  assert.equal(op.operationId, 'op-lost-ack');
  assert.equal(op.attempts, 1);
  assert.deepEqual(op.payload, old.server!.pending);
  const saved = state.inspections[old.inspectionId];
  assert.equal(saved.revision, 2);
  assert.equal(saved.tenancyId, tenancyId);
  assert.equal(saved.baselineId, baselineId);
  assert.ok(saved.observations.filter(row => row.state === 'pending').every(row => row.observationDate === null));
  assert.equal(saved.observations[1].observationDate, unit.moveOutDate);
  assert.ok(phone.settings.getItem('visit:' + old.inspectionId));
  assert.deepEqual(await migrateDrafts(phone, [unit], () => old), []);
  assert.equal((await phone.stateStore.load())!.outbox.length, 1);
});

test('a pending request for another revision or owner is never imported', async () => {
  const phone = device();
  const old = interrupted();
  for (const bad of [{ ...old.server!.pending!, revision: 3 }, { ...old.server!.pending!, tenancyId: 'stay:other' }]) {
    await assert.rejects(migrateDrafts(phone, [unit], () => ({ ...old, server: { revision: 2, pending: bad } })),
      /owner changed/);
  }
  assert.equal(await phone.stateStore.load(), null);
});

test('resume, save locally and finish through the repository queue without the network', async () => {
  const phone = device();
  const old = interrupted();
  await migrateDrafts(phone, [unit], () => old);
  const repo = createLocalRepository(phone);
  await repo.seedFromPortfolio(bundled, { 'maple-210': items });
  const app = { repo, device: phone } as unknown as Phone;
  const stored = (await repo.getUnit(unit.unitId))!;
  const { draft, saved, repairs } = await openVisit(app, stored, 'move_out');
  assert.equal(draft.inspectionId, old.inspectionId);
  assert.equal(saved.revision, 2);
  assert.equal(draft.observations[1].note, 'Deep gouge');
  assert.equal(repairs, false);

  const edited = { ...draft, observations: draft.observations.map((row, i) => i === 0
    ? { ...row, state: 'rated' as const, rating: 4 as const } : row) };
  const updated = await persistVisit(app, unit, edited);
  assert.equal(updated.observations[0].rating, 4);
  assert.equal(updated.observations[2].observationDate, null);
  const queue = await repo.listOutbox();
  assert.equal(queue[0].operationId, 'op-lost-ack');
  assert.deepEqual(queue[0].payload, old.server!.pending, 'an attempted request stays frozen');
  assert.equal(queue.length, 2);

  await assert.rejects(persistVisit(app, unit, { ...edited, observations: edited.observations.map((row, i) =>
    i === 0 ? { ...row, mediaIds: ['photo-unknown'] } : row) }), /evidence/);
  await assert.rejects(finishVisit(repo, edited, {
    operationId: 'op-finish-1', revision: 2, selectedItemIds: [], itemActions: {}, suggestionItemIds: [],
  }), /Rate every/);

  const rated = { ...edited, observations: edited.observations.map(row => row.state === 'rated' ? row
    : { ...row, state: 'rated' as const, rating: 3 as const }) };
  await persistVisit(app, unit, rated);
  const receipt = await finishVisit(repo, rated, {
    operationId: 'op-finish-1', revision: 99, selectedItemIds: [items[1].itemId],
    itemActions: { [items[1].itemId]: 'replace' }, suggestionItemIds: [], completionDate: '2026-12-29',
  });
  const history = await loadUnit(repo, unit, false);
  assert.equal(history.items[1].moveOut?.note, 'Deep gouge');
  assert.equal(history.items[1].moveOut?.rating, 2);
  assert.equal(history.items[1].rating, items[1].rating);
  assert.equal((await repo.getUnit(unit.unitId))!.items[1].moveOut, undefined);
  assert.equal(receipt.inspectionId, old.inspectionId);
  assert.ok(receipt.workOrderId);
  const finish = (await repo.listOutbox()).find(op => op.kind === 'inspection_finish')!;
  assert.equal(finish.operationId, 'op-finish-1');
  assert.notEqual(finish.payload.revision, 99, 'the wire revision comes from the repository, not the screen');
  const [order] = await repo.listWorkOrders(unit.unitId);
  assert.equal(order.workOrderId, receipt.workOrderId);
  assert.deepEqual(order.lines.map(line => [line.itemId, line.action]), [[items[1].itemId, 'replace']]);
  await assert.rejects(openVisit(app, (await repo.getUnit(unit.unitId))!, 'move_out'), /No open inspection|finished/);
});

test('loadUnit validates server identity and builds blank checklists for move-in units', async t => {
  const phone = device();
  const app = await initialize(phone, 'http://127.0.0.1:8000', () => null);
  const moveInUnit = bundled.units.find(u => u.unitId === 'b1-101')!;
  const moveInTenancy = deriveTenancyId(moveInUnit.unitId, moveInUnit.moveInDate);
  let remote: Record<string, unknown> = {
    ...moveInUnit, tenancyId: moveInTenancy, baselineId: null,
    inspectionId: deriveBaselineId(moveInUnit.unitId, moveInUnit.moveInDate), inspectionKind: 'move_in',
    items: [], checklist: [{ itemId: '1', room: 'Entrance', name: 'Door' }],
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(remote));
  const loaded = await loadUnit(app.repo, moveInUnit, true);
  assert.equal(loaded.inspectionKind, 'move_in');
  assert.deepEqual(loaded.items, [{ itemId: '1', room: 'Entrance', name: 'Door', note: '', ageAtMoveIn: '', rating: null }]);
  const { draft } = await openVisit(app, loaded, 'move_in');
  const rated = { ...draft, step: 'review' as const, observations: draft.observations.map(row =>
    ({ ...row, state: 'rated' as const, rating: 4 as const, note: 'Light marks' })) };
  await persistVisit(app, loaded, rated);
  assert.equal((await loadUnit(app.repo, moveInUnit, true)).items[0].rating, null);
  await finishVisit(app.repo, rated, {
    operationId: 'finish-move-in', revision: 1, selectedItemIds: [], itemActions: {}, suggestionItemIds: [],
  });
  for (const online of [true, false]) {
    const history = await loadUnit(app.repo, moveInUnit, online);
    assert.equal(history.items[0].rating, 4);
    assert.equal(history.items[0].note, 'Light marks');
    assert.equal(history.items[0].moveOut, undefined);
  }
  remote = { ...remote, tenancyId: 'stay:wrong:2027-01-01' };
  await assert.rejects(loadUnit(app.repo, moveInUnit, true), /identity changed/);
});

test('syncEvidenceStatus reflects background-verified media without replacing unchanged visits', async () => {
  const phone = device();
  const app = await initialize(phone, 'http://127.0.0.1:8000', () => null);
  const stored = (await app.repo.getUnit(unit.unitId))!;
  const { draft, saved } = await openVisit(app, stored, 'move_out');
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const { media, operation } = await app.repo.captureAndLinkMedia({
    mediaId: 'photo-bg-1', mediaKind: 'photo',
    owner: { unitId: unit.unitId, tenancyId: saved.tenancyId, inspectionId: draft.inspectionId },
    room: items[0].room, itemIds: [items[0].itemId], observationDate: unit.moveOutDate,
    capturedAt: null, contentType: 'image/jpeg', bytes,
  });
  const withLocal = {
    ...draft,
    photos: [{
      kind: 'move_out' as const, owner: media.owner, room: media.room, itemId: items[0].itemId,
      observationDate: unit.moveOutDate!, mediaId: media.mediaId, contentType: media.contentType,
      sizeBytes: media.sizeBytes, checksum: media.checksum, capturedAt: null, upload: 'local' as const,
    }],
  };
  assert.equal(await syncEvidenceStatus(app.repo, withLocal), withLocal, 'unchanged draft keeps identity');
  await app.repo.acknowledgeOperation(operation.operationId);
  const refreshed = await syncEvidenceStatus(app.repo, withLocal);
  assert.notEqual(refreshed, withLocal);
  assert.equal(refreshed.photos![0].upload, 'verified');
  assert.equal(await syncEvidenceStatus(app.repo, refreshed), refreshed);
});

test('invalid optional alert configuration leaves the manual workflow available', () => {
  assert.deepEqual(reminderSettings('malformed', '25:30'), { zones: {}, hour: undefined });
  assert.deepEqual(reminderSettings('{"A":"UTC","B":"not-a-zone"}', '08:30'), {
    zones: { A: 'UTC' }, hour: '08:30',
  });
});
