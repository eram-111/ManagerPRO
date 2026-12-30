import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import sample from '../shared/move-in.json';
import snapshot from '../shared/portfolio.json';
import {
  KeyValueStateStore,
  LocalRepository,
  MemoryBinaryStore,
  MemoryStateStore,
  NativeFileBinaryStore,
  SqliteStateStore,
  SqlExecutor,
  StorageError,
  deriveBaselineId,
  deriveMoveOutInspectionId,
  deriveTenancyId,
  sha256Fallback,
  sha256Hex,
} from './storage';

const FIXED_TIME = new Date('2026-12-29T18:30:00.000Z');
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const WAV_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
  0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
]);

function makeRepo(opts?: { stateStore?: MemoryStateStore; binaryStore?: MemoryBinaryStore }) {
  const stateStore = opts?.stateStore ?? new MemoryStateStore();
  const binaryStore = opts?.binaryStore ?? new MemoryBinaryStore();
  let seq = 0;
  const repo = new LocalRepository({
    stateStore,
    binaryStore,
    now: () => FIXED_TIME,
    idGenerator: prefix => `${prefix}-${++seq}`,
  });
  return { repo, stateStore, binaryStore };
}

test('seeds bundled portfolio offline, distinguishes duplicate unit numbers, and preserves local pending edits on reseed', async () => {
  const { repo } = makeRepo();
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });

  const portfolio = await repo.getPortfolio();
  assert.equal(portfolio.units.length, 241);
  assert.equal(portfolio.contractors.length, 24);

  // Two distinct apartments share unit number "101".
  const unit101s = portfolio.units.filter(u => u.unit === '101');
  assert.equal(unit101s.length, 8);
  assert.equal(new Set(unit101s.map(u => u.unitId)).size, 8);

  const maple = await repo.getUnit('maple-210');
  assert.ok(maple);
  assert.equal(maple.items.length, 26);

  // Locally edit a task and delete a contractor while offline.
  await repo.saveTaskEdit('maple-210', {
    taskId: 'sample-out',
    kind: 'Move-out',
    due: '2027-01-04',
    priority: 'Normal',
    description: 'Rescheduled move-out',
    status: 'Open',
    itemId: null,
  });
  const firstContractor = portfolio.contractors[0];
  await repo.deleteContractor(firstContractor.contractorId, { reason: 'Retired' });

  // Re-seeding snapshot must not clobber the pending local task or resurrect the deleted contractor.
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const reloadedMaple = await repo.getUnit('maple-210');
  assert.equal(reloadedMaple?.tasks.find(t => t.taskId === 'sample-out')?.due, '2027-01-04');
  const activeContractors = await repo.listContractors();
  assert.equal(activeContractors.some(c => c.contractorId === firstContractor.contractorId), false);
  // Historical contractor remains queryable with includeDeleted=true.
  const allContractors = await repo.listContractors(true);
  assert.equal(allContractors.some(c => c.contractorId === firstContractor.contractorId && !c.active), true);
});

test('atomic observation edit enforces D2 history and rolls back completely on persistence failure', async () => {
  const { repo, stateStore } = makeRepo();
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });

  const draft = await repo.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  assert.equal(draft.inspectionId, deriveMoveOutInspectionId('maple-210', '2024-09-01', 'sample-out'));
  assert.equal(draft.tenancyId, deriveTenancyId('maple-210', '2024-09-01'));
  assert.equal(draft.baselineId, deriveBaselineId('maple-210', '2024-09-01'));

  // D2: Not inspected requires a non-empty reason.
  await assert.rejects(
    () =>
      repo.saveInspectionEdit({
        inspectionId: draft.inspectionId,
        observations: [{ itemId: '26', state: 'not_inspected', rating: null, note: '   ' }],
      }),
    (err: unknown) => err instanceof StorageError && err.code === 'REASON_REQUIRED',
  );

  // Record item 26 as not_inspected and item 2 as rated decline with label.
  const edit1 = await repo.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    room: 'Balcony',
    skippedAI: true,
    observations: [
      { itemId: '2', state: 'rated', rating: 3, note: 'Deep scuffs', finalLabel: 'damage' },
      { itemId: '26', state: 'not_inspected', rating: null, note: 'Covered in snow' },
    ],
  });
  assert.equal(edit1.inspection.room, 'Balcony');
  assert.equal(edit1.inspection.skippedAI, true);
  assert.equal(edit1.inspection.dirty, true);
  assert.equal((await repo.listOutbox()).length, 1);

  // D2 gate: advancing to repairs while unresolved items remain is blocked.
  await assert.rejects(
    () => repo.saveInspectionEdit({ inspectionId: draft.inspectionId, step: 'repairs' }),
    (err: unknown) => err instanceof StorageError && err.code === 'UNRESOLVED_ITEMS',
  );

  // Simulate mid-transaction persistence failure: neither inspection nor outbox changes.
  stateStore.failNextSave = true;
  await assert.rejects(
    () =>
      repo.saveInspectionEdit({
        inspectionId: draft.inspectionId,
        observations: [{ itemId: '26', state: 'rated', rating: 4, note: 'Cleared snow' }],
      }),
    (err: unknown) => err instanceof StorageError && err.code === 'PERSISTENCE_FAILED',
  );
  const afterFail = await repo.getInspection(draft.inspectionId);
  assert.equal(afterFail?.observations.find(o => o.itemId === '26')?.state, 'not_inspected');
  assert.equal(afterFail?.history.length, 0);

  // Now succeed rating item 26 and improving item 2 to 5 (which must clear stale decline label).
  const edit2 = await repo.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    observations: [
      { itemId: '26', state: 'rated', rating: 4, note: 'Cleared snow, intact' },
      { itemId: '2', state: 'rated', rating: 5, note: 'Cleaned up' },
    ],
  });
  assert.equal(edit2.inspection.history.length, 1);
  assert.equal(edit2.inspection.history[0].itemId, '26');
  assert.equal(edit2.inspection.history[0].note, 'Covered in snow');
  assert.equal(edit2.inspection.observations.find(o => o.itemId === '2')?.finalLabel, null);
  // Both unsent edits coalesced into one outbox op.
  assert.equal((await repo.listOutbox()).length, 1);
});

test('media capture copies bytes before metadata, protects unsent originals from eviction, and detects missing files', async () => {
  const { repo, stateStore, binaryStore } = makeRepo();
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const draft = await repo.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });

  const owner = {
    unitId: draft.unitId,
    tenancyId: draft.tenancyId,
    inspectionId: draft.inspectionId,
  };

  // Failure during binary copy must leave zero metadata or observation links.
  binaryStore.failNextWrite = true;
  await assert.rejects(
    () =>
      repo.captureAndLinkMedia({
        mediaId: 'photo-fail-copy',
        mediaKind: 'photo',
        owner,
        room: 'Entrance',
        itemIds: ['2'],
        observationDate: '2026-12-15',
        capturedAt: FIXED_TIME.toISOString(),
        contentType: 'image/jpeg',
        bytes: JPEG_BYTES,
      }),
    (err: unknown) => err instanceof StorageError && err.code === 'BINARY_WRITE_FAILED',
  );
  assert.equal(await repo.getMedia('photo-fail-copy'), null);

  // Failure during metadata save must clean up the copied orphan blob.
  stateStore.failNextSave = true;
  await assert.rejects(
    () =>
      repo.captureAndLinkMedia({
        mediaId: 'photo-fail-meta',
        mediaKind: 'photo',
        owner,
        room: 'Entrance',
        itemIds: ['2'],
        observationDate: '2026-12-15',
        capturedAt: FIXED_TIME.toISOString(),
        contentType: 'image/jpeg',
        bytes: JPEG_BYTES,
      }),
    (err: unknown) => err instanceof StorageError && err.code === 'PERSISTENCE_FAILED',
  );
  assert.equal(binaryStore.keys().length, 0);

  // Valid capture writes app-owned bytes, links to observation, and sets mediaDependencies.
  const captured = await repo.captureAndLinkMedia({
    mediaId: 'photo-ok-1',
    mediaKind: 'photo',
    owner,
    room: 'Entrance',
    itemIds: ['2'],
    observationDate: '2026-12-15',
    capturedAt: FIXED_TIME.toISOString(),
    contentType: 'image/jpeg',
    bytes: JPEG_BYTES,
  });
  assert.equal(captured.media.checksum, await sha256Hex(JPEG_BYTES));
  assert.equal(captured.operation.kind, 'media_upload');
  assert.equal('storageKey' in captured.operation.payload, false);
  assert.deepEqual(captured.inspectionOperation?.mediaDependencies, ['photo-ok-1']);

  // Unsent original MUST NEVER be evicted.
  await assert.rejects(
    () => repo.evictCachedMedia('photo-ok-1'),
    (err: unknown) => err instanceof StorageError && err.code === 'UNSENT_MEDIA_PROTECTED',
  );

  // Acknowledge media upload AND dependent inspection op; now eviction is permitted.
  await repo.acknowledgeOperation(captured.operation.operationId);
  await repo.acknowledgeOperation(captured.inspectionOperation!.operationId, { serverRevision: 1 });
  const evicted = await repo.evictCachedMedia('photo-ok-1');
  assert.equal(evicted, true);

  // Missing media detector reports canRedownload=true for verified evicted copy.
  const missing = await repo.listMissingMedia(draft.inspectionId);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].mediaId, 'photo-ok-1');
  assert.equal(missing[0].canRedownload, true);
  assert.equal(missing[0].unsentOriginalMissing, false);

  // Capture a voice clip and corrupt its local bytes while unsent -> flagged unsentOriginalMissing.
  const voice = await repo.captureAndLinkMedia({
    mediaId: 'voice-1',
    mediaKind: 'voice',
    owner,
    room: 'Entrance',
    itemIds: ['3'],
    observationDate: '2026-12-15',
    capturedAt: FIXED_TIME.toISOString(),
    contentType: 'audio/wav',
    bytes: WAV_BYTES,
  });
  await binaryStore.writeBytes(voice.media.storageKey, new Uint8Array([1, 2, 3]));
  const missingAfterCorrupt = await repo.listMissingMedia(draft.inspectionId);
  const voiceMissing = missingAfterCorrupt.find(m => m.mediaId === 'voice-1');
  assert.ok(voiceMissing);
  assert.equal(voiceMissing.unsentOriginalMissing, true);
  assert.equal(voiceMissing.reason, 'checksum_mismatch');
});

test('concurrent duplicate capture, colliding filenames and stale downloads cannot replace originals', async () => {
  const { repo, binaryStore } = makeRepo();
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const { unitId, tenancyId, inspectionId } = await repo.openInspectionDraft({ unitId: sample.unitId, kind: 'move_out' });
  const input = {
    mediaId: 'photo:1', mediaKind: 'photo' as const, owner: { unitId, tenancyId, inspectionId },
    room: 'Entrance', itemIds: ['2'], observationDate: sample.moveOutDate, capturedAt: null,
    contentType: 'image/jpeg', bytes: JPEG_BYTES,
  };
  const attempts = await Promise.allSettled([repo.captureAndLinkMedia(input), repo.captureAndLinkMedia(input)]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  assert.deepEqual(await repo.readMediaBytes(input.mediaId), JPEG_BYTES);
  const other = new Uint8Array([...JPEG_BYTES, 1]);
  await repo.captureAndLinkMedia({ ...input, mediaId: 'photo_3a1', bytes: other });
  await assert.rejects(repo.cacheDownloadedMedia({
    ...input, sha256: await sha256Hex(other), sizeBytes: other.byteLength,
  }, other));
  await assert.rejects(repo.captureAndLinkMedia({ ...input, mediaId: 'wrong-room', itemIds: ['4'] }));
  await assert.rejects(repo.captureAndLinkMedia({
    ...input, mediaId: 'wrong-unit', owner: { ...input.owner, unitId: 'another-unit' },
  }));
  assert.equal(binaryStore.keys().length, 2);
  assert.deepEqual(await repo.readMediaBytes(input.mediaId), JPEG_BYTES);
  assert.deepEqual(await repo.readMediaBytes('photo_3a1'), other);
});

test('survives app kill/restart across Memory, KeyValue, and SQLite adapters and preserves frozen in-flight ops', async () => {
  const kvMap = new Map<string, string>();
  const kvStore = new KeyValueStateStore({
    getItem: key => kvMap.get(key) ?? null,
    setItem: (key, value) => {
      kvMap.set(key, value);
    },
  });
  const files = new Map<string, Uint8Array>();
  const binaryStore = new NativeFileBinaryStore({
    async writeBytes(name, bytes) {
      files.set(name, new Uint8Array(bytes));
    },
    async readBytes(name) {
      const b = files.get(name);
      return b ? new Uint8Array(b) : null;
    },
    async exists(name) {
      return files.has(name);
    },
    async remove(name) {
      files.delete(name);
    },
  });

  const repo1 = new LocalRepository({ stateStore: kvStore, binaryStore, now: () => FIXED_TIME });
  await repo1.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const draft = await repo1.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  const firstEdit = await repo1.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    room: 'Entrance',
    observations: [{ itemId: '1', state: 'rated', rating: 5, note: 'Good' }],
  });
  // Transition op1 to in_flight (simulating network send before app kill).
  await repo1.markOperationInFlight(firstEdit.operation.operationId);

  // A subsequent edit while op1 is in_flight MUST queue a separate op2 without mutating frozen op1.
  const secondEdit = await repo1.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    observations: [{ itemId: '2', state: 'rated', rating: 3, note: 'Marks' }],
  });
  assert.notEqual(secondEdit.operation.operationId, firstEdit.operation.operationId);

  // Draft contractor email saved offline must NOT queue any send op.
  await repo1.saveEmailDraft({
    draftId: 'draft-1',
    workOrderId: 'wo-1',
    unitId: 'maple-210',
    contractorId: 'C01',
    recipient: 'contractor@example.test',
    subject: 'Estimate request',
    body: 'Please quote wall repainting.',
    attachmentMediaIds: [],
  });

  // Simulate app kill + cold restart with a brand new LocalRepository instance.
  const repo2 = new LocalRepository({ stateStore: kvStore, binaryStore, now: () => FIXED_TIME });
  const recovered = await repo2.recoverInterruptedOperations();
  assert.equal(recovered, 1);

  const outboxAfterRestart = await repo2.listOutbox();
  assert.equal(outboxAfterRestart.length, 2);
  assert.equal(outboxAfterRestart[0].operationId, firstEdit.operation.operationId);
  assert.equal(outboxAfterRestart[0].attempts, 1);
  assert.equal(outboxAfterRestart[0].status, 'pending');
  assert.equal(outboxAfterRestart[1].operationId, secondEdit.operation.operationId);
  assert.equal(outboxAfterRestart[1].attempts, 0);

  // Acknowledging op1 at serverRevision 1 automatically rebases unsent op2 to baseRevision 1.
  await repo2.acknowledgeOperation(firstEdit.operation.operationId, { serverRevision: 1 });
  const remainingOutbox = await repo2.listOutbox();
  assert.equal(remainingOutbox.length, 1);
  assert.equal(remainingOutbox[0].baseRevision, 1);
  assert.equal(remainingOutbox[0].payload.revision, 1);

  // Email draft survived restart with zero outgoing send operation.
  const drafts = await repo2.listEmailDrafts('maple-210');
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].status, 'draft');
});

test('applyChangePage commits records and cursor atomically, ignores duplicates, protects dirty local edits, and handles tombstones', async () => {
  const { repo, stateStore } = makeRepo();
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const draft = await repo.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  await repo.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    observations: [{ itemId: '1', state: 'rated', rating: 4, note: 'Local unsynced edit' }],
  });

  const firstContractorId = (await repo.listContractors())[0].contractorId;
  const page = {
    cursor: 0,
    nextCursor: 4,
    latestCursor: 4,
    hasMore: false,
    changes: [
      // Incoming update to our dirty inspection -> MUST be deferred, never overwrite!
      {
        cursor: 1,
        operationId: 'srv-op-1',
        entityType: 'inspection' as const,
        entityId: draft.inspectionId,
        unitId: 'maple-210',
        action: 'upsert' as const,
        revision: 1,
        occurredAt: '2026-12-29T18:35:00Z',
        payload: {
          unitId: 'maple-210',
          tenancyId: draft.tenancyId,
          kind: 'move_out',
          baselineId: draft.baselineId,
          revision: 1,
          step: 'capture',
          checklist: sample.items,
          observations: [{ itemId: '1', state: 'rated', rating: 5, note: 'Server stale' }],
        },
      },
      // Contractor deletion tombstone -> soft-deletes from active directory.
      {
        cursor: 2,
        operationId: 'srv-op-2',
        entityType: 'contractor' as const,
        entityId: firstContractorId,
        unitId: null,
        action: 'delete' as const,
        revision: 2,
        occurredAt: '2026-12-29T18:36:00Z',
        payload: { reason: 'Removed' },
      },
      // Inbound contractor reply -> stored unread locally even if push alerts are disabled.
      {
        cursor: 3,
        operationId: 'srv-op-3',
        entityType: 'reply' as const,
        entityId: 'reply-900',
        unitId: 'maple-210',
        action: 'upsert' as const,
        revision: 1,
        occurredAt: '2026-12-29T18:37:00Z',
        payload: {
          threadId: 'thread-900',
          unitId: 'maple-210',
          contractorId: firstContractorId,
          direction: 'inbound',
          subject: 'Quote for Maple 210',
          body: 'Walls repainting is $420.',
          receivedAt: '2026-12-29T18:37:00Z',
        },
      },
      // Task reschedule across month boundary.
      {
        cursor: 4,
        operationId: 'srv-op-4',
        entityType: 'task' as const,
        entityId: 'sample-out',
        unitId: 'maple-210',
        action: 'upsert' as const,
        revision: 2,
        occurredAt: '2026-12-29T18:38:00Z',
        payload: {
          taskId: 'sample-out',
          due: '2027-01-03',
        },
      },
    ],
  };

  // Simulated commit failure must roll back cursor AND all changes together.
  stateStore.failNextSave = true;
  await assert.rejects(() => repo.applyChangePage(page));
  assert.equal((await repo.getSyncMetadata()).cursor, 0);
  assert.equal((await repo.listReplies('maple-210')).some(r => r.replyId === 'reply-900'), false);

  // Clean apply commits everything and advances cursor atomically.
  const applied = await repo.applyChangePage(page);
  assert.equal(applied.appliedCount, 3);
  assert.equal(applied.deferredByPending.length, 1);
  assert.equal(applied.deferredByPending[0].operationId, 'srv-op-1');
  assert.equal(applied.nextCursor, 4);

  // Dirty local inspection remained intact!
  const localIns = await repo.getInspection(draft.inspectionId);
  assert.equal(localIns?.observations.find(o => o.itemId === '1')?.note, 'Local unsynced edit');

  // Contractor soft-deleted while inbound reply referencing it is preserved unread.
  assert.equal((await repo.listContractors()).some(c => c.contractorId === firstContractorId), false);
  const reply = (await repo.listReplies('maple-210')).find(r => r.replyId === 'reply-900');
  assert.ok(reply);
  assert.equal(reply.unread, true);
  assert.equal(reply.contractorId, firstContractorId);

  // Replaying same page skips already-applied operations cleanly.
  const replay = await repo.applyChangePage(page);
  assert.equal(replay.appliedCount, 0);
  assert.equal(replay.skippedDuplicateCount, 3);
});

test('deferred changes survive restart, shared operation IDs and a bootstrap refresh', async () => {
  const { repo, stateStore, binaryStore } = makeRepo();
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const draft = await repo.openInspectionDraft({ unitId: sample.unitId, kind: 'move_out' });
  const { operation } = await repo.saveInspectionEdit({ inspectionId: draft.inspectionId, step: 'review' });
  const common = { operationId: 'shared', unitId: sample.unitId, occurredAt: FIXED_TIME.toISOString(),
    action: 'upsert' as const, revision: 2 };
  const page = { cursor: 0, nextCursor: 3, latestCursor: 3, hasMore: false, changes: [
    { ...common, cursor: 1, entityType: 'inspection' as const, entityId: draft.inspectionId,
      payload: { ...draft, revision: 2, step: 'review' } },
    { ...common, cursor: 2, entityType: 'reply' as const, entityId: 'read-elsewhere',
      payload: { unread: false, body: 'Already read' } },
    { ...common, cursor: 3, entityType: 'task' as const, entityId: 'sample-out',
      payload: { resolved: true } },
  ] };
  assert.equal((await repo.applyChangePage(page)).deferredByPending.length, 1);
  const restarted = makeRepo({ stateStore, binaryStore }).repo;
  await restarted.acknowledgeOperation(operation.operationId, { serverRevision: 1 });
  await restarted.applyChangePage({ ...page, cursor: 3, changes: [] });
  assert.equal((await restarted.getInspection(draft.inspectionId))?.revision, 2);
  await restarted.seedFromPortfolio(snapshot);
  assert.equal((await restarted.getUnit(sample.unitId))?.tasks[0].status, 'Completed');
  assert.equal((await restarted.listReplies()).find(r => r.replyId === 'read-elsewhere')?.unread, false);
});

test('move-in rescheduling preserves the active inspection and tenancy', async () => {
  const { repo } = makeRepo();
  const unit = snapshot.units.find(u => u.tasks.some(t => t.kind === 'Move-in'))!;
  await repo.seedFromPortfolio(snapshot, { [unit.unitId]: sample.items });
  const initial = await repo.openInspectionDraft({ unitId: unit.unitId, kind: 'move_in' });
  await repo.saveTaskEdit(unit.unitId, { ...unit.tasks.find(t => t.kind === 'Move-in')!, due: '2027-01-05' });
  assert.equal((await repo.getUnit(unit.unitId))?.moveInDate, '2027-01-05');
  assert.deepEqual(await repo.openInspectionDraft({ unitId: unit.unitId, kind: 'move_in' }), initial);
  await assert.rejects(repo.openInspectionDraft({ unitId: 'another', kind: 'move_in',
    inspectionId: initial.inspectionId, tenancyId: initial.tenancyId }));
});

test('SqliteStateStore persists and reloads all normalized tables inside an exclusive transaction', async () => {
  // Lightweight in-memory SqlExecutor harness validating SqliteStateStore's SQL contract.
  const tables = new Map<string, Record<string, unknown>[]>();
  const tableColumns: Record<string, string[]> = {
    meta: ['key', 'value'],
    units: ['unit_id', 'unit', 'building', 'move_in_date', 'move_out_date', 'stage', 'tenancy_id', 'baseline_id', 'inspection_id', 'inspection_kind', 'items_json', 'tasks_json', 'deleted', 'updated_at'],
    contractors: ['contractor_id', 'name', 'trade', 'phone', 'email', 'revision', 'active', 'deleted_at', 'updated_at'],
    inspections: ['inspection_id', 'unit_id', 'tenancy_id', 'kind', 'baseline_id', 'step', 'room', 'skipped_ai', 'revision', 'local_revision', 'status', 'checklist_json', 'observations_json', 'history_json', 'dirty', 'deleted', 'updated_at'],
    media_records: ['media_id', 'media_kind', 'unit_id', 'tenancy_id', 'inspection_id', 'room', 'item_ids_json', 'observation_date', 'captured_at', 'content_type', 'size_bytes', 'checksum', 'storage_key', 'upload_state', 'server_verified', 'remote_available', 'cached_locally', 'last_error', 'deleted', 'created_at', 'updated_at'],
    work_orders: ['work_order_id', 'inspection_id', 'unit_id', 'tenancy_id', 'status', 'priority', 'due_date', 'contractor_id', 'revision', 'lines_json', 'deleted', 'updated_at'],
    replies: ['reply_id', 'thread_id', 'unit_id', 'work_order_id', 'task_id', 'contractor_id', 'direction', 'subject', 'body', 'unread', 'received_at', 'deleted'],
    email_drafts: ['draft_id', 'work_order_id', 'unit_id', 'contractor_id', 'recipient', 'subject', 'body', 'attachment_media_ids_json', 'status', 'updated_at'],
    outbox: ['seq', 'operation_id', 'kind', 'entity_type', 'entity_id', 'unit_id', 'base_revision', 'payload_json', 'media_dependencies_json', 'status', 'attempts', 'last_error', 'conflict_json', 'created_at', 'updated_at'],
    applied_operations: ['operation_id', 'cursor', 'applied_at'],
    tombstones: ['entity_type', 'entity_id', 'unit_id', 'cursor', 'deleted_at', 'reason'],
  };
  let txCount = 0;

  const sql: SqlExecutor = {
    async execAsync() {
      for (const name of Object.keys(tableColumns)) {
        if (!tables.has(name)) tables.set(name, []);
      }
    },
    async runAsync(source: string, ...params: unknown[]) {
      const del = source.match(/^DELETE FROM (\w+)$/);
      if (del) {
        tables.set(del[1], []);
        return;
      }
      const ins = source.match(/INSERT INTO (\w+)\s*\(([\s\S]*?)\)\s*VALUES/);
      if (ins) {
        const table = ins[1];
        const cols = ins[2].split(',').map(c => c.trim());
        const row: Record<string, unknown> = {};
        cols.forEach((col, i) => {
          row[col] = params[i];
        });
        tables.get(table)!.push(row);
        return;
      }
      throw new Error(`Unexpected SQL: ${source}`);
    },
    async getFirstAsync<T>(source: string) {
      const rows = await sql.getAllAsync<T>(source);
      return rows[0] ?? null;
    },
    async getAllAsync<T>(source: string) {
      const sel = source.match(/FROM (\w+)/);
      if (!sel) throw new Error(`Unexpected SELECT: ${source}`);
      return (tables.get(sel[1]) ?? []).map(r => ({ ...r })) as T[];
    },
    async withExclusiveTransactionAsync(task) {
      txCount += 1;
      await task(sql);
    },
  };

  const binaryStore = new MemoryBinaryStore();
  const repoA = new LocalRepository({ stateStore: new SqliteStateStore(sql), binaryStore, now: () => FIXED_TIME });
  await repoA.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const draft = await repoA.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  await repoA.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    room: 'Kitchen',
    observations: [{ itemId: '8', state: 'rated', rating: 3, note: 'Same scratches' }],
  });
  assert.ok(txCount >= 3);

  // Reopen fresh LocalRepository against the same SQLite tables.
  const repoB = new LocalRepository({ stateStore: new SqliteStateStore(sql), binaryStore, now: () => FIXED_TIME });
  const reloaded = await repoB.getInspection(draft.inspectionId);
  assert.ok(reloaded);
  assert.equal(reloaded.room, 'Kitchen');
  assert.equal(reloaded.observations.find(o => o.itemId === '8')?.rating, 3);
  assert.equal((await repoB.listOutbox()).length, 1);
});

test('pure-TS sha256Fallback matches Node crypto across FIPS 180-4 boundary lengths', async () => {
  const cases = [
    new Uint8Array(0),
    new TextEncoder().encode('abc'),
    new Uint8Array(55).fill(0x61),
    new Uint8Array(56).fill(0x62),
    new Uint8Array(64).fill(0x63),
    new Uint8Array(1000).map((_, i) => i % 251),
    JPEG_BYTES,
  ];
  for (const data of cases) {
    const expected = createHash('sha256').update(data).digest('hex');
    assert.equal(sha256Fallback(data), expected);
    assert.equal(await sha256Hex(data), expected);
  }
});

test('deleting interrupted media upload cancels stale upload op, unlinks draft, and queues media_delete', async () => {
  const { repo, binaryStore } = makeRepo();
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const draft = await repo.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  const captured = await repo.captureAndLinkMedia({
    mediaId: 'photo-interrupted-1',
    mediaKind: 'photo',
    owner: { unitId: draft.unitId, tenancyId: draft.tenancyId, inspectionId: draft.inspectionId },
    room: 'Entrance',
    itemIds: ['2'],
    observationDate: '2026-12-15',
    capturedAt: FIXED_TIME.toISOString(),
    contentType: 'image/jpeg',
    bytes: JPEG_BYTES,
  });

  // Simulate one attempted upload before user deletes the photo locally.
  await repo.markOperationInFlight(captured.operation.operationId);
  await repo.markOperationRetryableFailure(captured.operation.operationId, 'Lost ack');

  const deleted = await repo.deleteMedia('photo-interrupted-1', { reason: 'Retaken' });
  assert.ok(deleted.queuedDelete);
  assert.equal(deleted.queuedDelete.kind, 'media_delete');
  assert.equal(binaryStore.keys().length, 0);

  const outbox = await repo.listOutbox();
  assert.equal(outbox.some(op => op.kind === 'media_upload'), false);
  assert.equal(outbox.some(op => op.kind === 'media_delete' && op.entityId === 'photo-interrupted-1'), true);
  const updatedDraft = await repo.getInspection(draft.inspectionId);
  assert.deepEqual(updatedDraft?.observations.find(o => o.itemId === '2')?.mediaIds, []);
});
