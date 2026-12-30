import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import sample from '../shared/move-in.json';
import snapshot from '../shared/portfolio.json';
import {
  LocalRepository,
  MemoryBinaryStore,
  MemoryStateStore,
  OutboxOperation,
  StoredMediaRecord,
  SyncChangeEvent,
  SyncChangePage,
  sha256Hex,
} from './storage';
import {
  SyncEngine,
  SyncTransport,
  SyncTransportError,
  VerifiedMediaReceipt,
  createHttpSyncTransport,
} from './sync';

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const WAV_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
  0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
]);

/**
 * Stateful in-memory server double mirroring B1 (revisions + operationId receipts),
 * B4 (media verification + deduplication), P1 (idempotent finish + single work order
 * + single D6 export), and P6 (monotonic cursor /v1/changes feed + tombstones).
 */
class FakeSyncServer {
  media = new Map<string, { receipt: VerifiedMediaReceipt; bytes: Uint8Array }>();
  inspections = new Map<string, Record<string, unknown>>();
  inspectionReceipts = new Map<string, { hash: string; response: Record<string, unknown> }>();
  finishReceipts = new Map<string, { hash: string; response: Record<string, unknown> }>();
  workOrders = new Map<string, Record<string, unknown>>();
  d6Exports = new Map<string, number>();
  contractors = new Map<string, Record<string, unknown>>();
  changes: SyncChangeEvent[] = [];
  requestLog: string[] = [];

  /** Per-route counters of simulated lost acknowledgements (commits on server, drops response!). */
  dropAckCounters: Record<string, number> = {};
  forceCursorReset = false;

  private appendChange(event: Omit<SyncChangeEvent, 'cursor'>): SyncChangeEvent {
    const existing = this.changes.find(
      c =>
        c.operationId === event.operationId &&
        c.entityType === event.entityType &&
        c.entityId === event.entityId,
    );
    if (existing) return existing;
    const saved: SyncChangeEvent = { ...event, cursor: this.changes.length + 1 };
    this.changes.push(saved);
    return saved;
  }

  private maybeDropAck(key: string): void {
    const left = this.dropAckCounters[key] ?? 0;
    if (left > 0) {
      this.dropAckCounters[key] = left - 1;
      throw new SyncTransportError(`Simulated lost acknowledgement on ${key}`, {
        retryable: true,
        networkError: false,
      });
    }
  }

  pushExternalChange(event: Omit<SyncChangeEvent, 'cursor'>): SyncChangeEvent {
    return this.appendChange(event);
  }

  toTransport(): SyncTransport {
    return {
      uploadMedia: async (record: StoredMediaRecord, bytes: Uint8Array) => {
        this.requestLog.push(`PUT /v1/media/${record.mediaId}`);
        const digest = await sha256Hex(bytes);
        if (digest !== record.checksum) {
          throw new SyncTransportError('Checksum mismatch', { status: 422, retryable: false });
        }
        const existing = this.media.get(record.mediaId);
        if (existing) {
          if (existing.receipt.sha256 !== digest) {
            throw new SyncTransportError('Media ID conflict', { status: 409, retryable: false, conflict: true });
          }
          this.maybeDropAck(`media:${record.mediaId}`);
          return existing.receipt;
        }
        const receipt: VerifiedMediaReceipt = {
          mediaId: record.mediaId,
          verified: true,
          mediaKind: record.mediaKind,
          contentType: record.contentType,
          sizeBytes: bytes.byteLength,
          sha256: digest,
          owner: { ...record.owner },
          room: record.room,
          itemIds: [...record.itemIds],
          observationDate: record.observationDate,
          capturedAt: record.capturedAt,
          createdAt: '2026-12-29T19:00:00.000Z',
        };
        this.media.set(record.mediaId, { receipt, bytes: new Uint8Array(bytes) });
        this.appendChange({
          operationId: `media:upsert:${record.mediaId}:${digest.slice(0, 16)}`,
          entityType: 'media',
          entityId: record.mediaId,
          unitId: record.owner.unitId,
          action: 'upsert',
          revision: 1,
          occurredAt: receipt.createdAt!,
          payload: receipt as unknown as Record<string, unknown>,
        });
        this.maybeDropAck(`media:${record.mediaId}`);
        return receipt;
      },

      downloadMedia: async (record: StoredMediaRecord) => {
        this.requestLog.push(`GET /v1/media/${record.mediaId}`);
        const stored = this.media.get(record.mediaId);
        if (!stored) {
          throw new SyncTransportError('Media not found', { status: 404, retryable: false });
        }
        return { bytes: new Uint8Array(stored.bytes), contentType: stored.receipt.contentType };
      },

      deleteMedia: async (mediaId: string, payload: Record<string, unknown>) => {
        this.requestLog.push(`DELETE /v1/media/${mediaId}`);
        this.media.delete(mediaId);
        this.appendChange({
          operationId: String(payload.operationId ?? `del-media-${mediaId}`),
          entityType: 'media',
          entityId: mediaId,
          unitId: null,
          action: 'delete',
          revision: 2,
          occurredAt: '2026-12-29T19:05:00.000Z',
          payload: { reason: payload.reason ?? null },
        });
        return { revision: 2, payload: { deleted: true } };
      },

      putInspection: async (inspectionId: string, payload: Record<string, unknown>) => {
        this.requestLog.push(`PUT /v1/inspections/${inspectionId}`);
        const opId = String(payload.operationId);
        const hash = JSON.stringify(payload);
        const priorReceipt = this.inspectionReceipts.get(opId);
        if (priorReceipt) {
          if (priorReceipt.hash !== hash) {
            throw new SyncTransportError('Operation ID conflict', { status: 409, retryable: false, conflict: true });
          }
          this.maybeDropAck(`put:${inspectionId}`);
          return priorReceipt.response;
        }

        // Verify all referenced mediaIds are already uploaded & verified on server (B4/I2 gate).
        const obsList = Array.isArray(payload.observations)
          ? (payload.observations as { mediaIds?: string[] }[])
          : [];
        for (const obs of obsList) {
          for (const mid of obs.mediaIds ?? []) {
            if (!this.media.has(mid)) {
              throw new SyncTransportError(`Unverified mediaId ${mid}`, { status: 422, retryable: false });
            }
          }
        }

        const existing = this.inspections.get(inspectionId);
        const currentRev = existing ? Number(existing.revision) : 0;
        const expectedRev = Number(payload.revision);
        if (expectedRev !== currentRev) {
          throw new SyncTransportError('Inspection revision conflict', {
            status: 409,
            retryable: false,
            conflict: true,
          });
        }

        const nextRev = currentRev + 1;
        const saved: Record<string, unknown> = {
          ...payload,
          revision: nextRev,
          savedAt: '2026-12-29T19:01:00.000Z',
        };
        this.inspections.set(inspectionId, saved);
        this.inspectionReceipts.set(opId, { hash, response: saved });
        this.appendChange({
          operationId: opId,
          entityType: 'inspection',
          entityId: inspectionId,
          unitId: String(payload.unitId),
          action: 'upsert',
          revision: nextRev,
          occurredAt: String(saved.savedAt),
          payload: saved,
        });
        this.maybeDropAck(`put:${inspectionId}`);
        return saved;
      },

      getInspection: async (inspectionId: string) => {
        this.requestLog.push(`GET /v1/inspections/${inspectionId}`);
        const existing = this.inspections.get(inspectionId);
        return existing ? JSON.parse(JSON.stringify(existing)) : null;
      },

      finishInspection: async (inspectionId: string, payload: Record<string, unknown>) => {
        assert.equal('clientWorkOrderId' in payload, false, 'P1 rejects unknown finish fields');
        assert.equal('localStage' in payload || 'localTaskId' in payload, false);
        this.requestLog.push(`POST /v1/inspections/${inspectionId}/finish`);
        const opId = String(payload.operationId);
        const hash = JSON.stringify(payload);
        const prior = this.finishReceipts.get(opId);
        if (prior) {
          if (prior.hash !== hash) {
            throw new SyncTransportError('Finish operationId conflict', { status: 409, retryable: false, conflict: true });
          }
          this.maybeDropAck(`finish:${inspectionId}`);
          return prior.response;
        }

        const current = this.inspections.get(inspectionId);
        if (!current) {
          throw new SyncTransportError('Inspection revision conflict', { status: 409, retryable: false, conflict: true });
        }
        if (Number(current.revision) !== Number(payload.revision)) {
          throw new SyncTransportError('Finish revision conflict', { status: 409, retryable: false, conflict: true });
        }
        if (current.step !== 'repairs') {
          throw new SyncTransportError('Inspection must be on repairs step', { status: 409, retryable: false, conflict: true });
        }

        const selected = Array.isArray(payload.selectedItemIds) ? (payload.selectedItemIds as string[]) : [];
        const workOrderId = selected.length > 0 ? `srv-wo-${this.workOrders.size + 1}` : null;
        if (workOrderId) {
          const wo = {
            workOrderId,
            inspectionId,
            unitId: current.unitId,
            tenancyId: current.tenancyId,
            status: 'Pending contractor contact',
            priority: 'Normal',
            revision: 1,
            lines: [],
          };
          this.workOrders.set(workOrderId, wo);
          this.appendChange({
            operationId: `${opId}:wo`,
            entityType: 'work_order',
            entityId: workOrderId,
            unitId: String(current.unitId),
            action: 'upsert',
            revision: 1,
            occurredAt: '2026-12-29T19:02:00.000Z',
            payload: wo,
          });
        }

        // Queue exactly one D6 completion export for this inspection.
        this.d6Exports.set(inspectionId, (this.d6Exports.get(inspectionId) ?? 0) + 1);

        const response = { inspectionId, workOrderId, completed: true };
        this.finishReceipts.set(opId, { hash, response });
        this.appendChange({
          operationId: opId,
          entityType: 'inspection_completion',
          entityId: inspectionId,
          unitId: String(current.unitId),
          action: 'upsert',
          revision: Number(current.revision),
          occurredAt: '2026-12-29T19:02:00.000Z',
          payload: response,
        });
        this.maybeDropAck(`finish:${inspectionId}`);
        return response;
      },

      pushResource: async (op: OutboxOperation) => {
        this.requestLog.push(`${op.kind} ${op.entityId}`);
        if (op.kind === 'contractor_upsert') {
          const rev = Number(op.baseRevision ?? 0) + 1;
          const saved = { ...op.payload, revision: rev, active: true };
          this.contractors.set(op.entityId, saved);
          this.appendChange({
            operationId: op.operationId,
            entityType: 'contractor',
            entityId: op.entityId,
            unitId: null,
            action: 'upsert',
            revision: rev,
            occurredAt: '2026-12-29T19:03:00.000Z',
            payload: saved,
          });
          return { revision: rev, payload: saved };
        }
        if (op.kind === 'contractor_delete') {
          const rev = Number(op.baseRevision ?? 0) + 1;
          this.contractors.delete(op.entityId);
          this.appendChange({
            operationId: op.operationId,
            entityType: 'contractor',
            entityId: op.entityId,
            unitId: null,
            action: 'delete',
            revision: rev,
            occurredAt: '2026-12-29T19:03:00.000Z',
            payload: { reason: op.payload.reason ?? null },
          });
          return { revision: rev, payload: { deleted: true } };
        }
        return { revision: 1, payload: op.payload };
      },

      pullChanges: async (afterCursor: number, limit: number): Promise<SyncChangePage> => {
        this.requestLog.push(`GET /v1/changes?after=${afterCursor}&limit=${limit}`);
        if (this.forceCursorReset && afterCursor > 0) {
          this.forceCursorReset = false;
          throw new SyncTransportError('Cursor ahead of server history', {
            status: 409,
            retryable: false,
            conflict: true,
            resetRequired: true,
            latestCursor: this.changes.length,
          });
        }
        const matching = this.changes.filter(c => c.cursor > afterCursor);
        const page = matching.slice(0, limit);
        const hasMore = matching.length > limit;
        const latestCursor = this.changes.length;
        return {
          cursor: afterCursor,
          nextCursor: hasMore ? page[page.length - 1].cursor : latestCursor,
          latestCursor,
          hasMore,
          changes: page,
        };
      },
    };
  }
}

test('Acceptance Walkthrough #2: airplane mode, app kill halfway, reopen, finish manually, reconnect twice after lost acknowledgements', async () => {
  const stateStore = new MemoryStateStore();
  const binaryStore = new MemoryBinaryStore();
  const server = new FakeSyncServer();

  // Session 1: Offline in airplane mode, edit half the rooms + capture photo & voice.
  const repo1 = new LocalRepository({ stateStore, binaryStore });
  await repo1.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const draft = await repo1.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  const owner = { unitId: draft.unitId, tenancyId: draft.tenancyId, inspectionId: draft.inspectionId };

  await repo1.captureAndLinkMedia({
    mediaId: 'photo-smoke-alarm',
    mediaKind: 'photo',
    owner,
    room: 'Entrance',
    itemIds: ['3'],
    observationDate: '2026-12-15',
    capturedAt: '2026-12-15T14:00:00.000Z',
    contentType: 'image/jpeg',
    bytes: JPEG_BYTES,
  });
  await repo1.captureAndLinkMedia({
    mediaId: 'voice-living',
    mediaKind: 'voice',
    owner,
    room: 'Living room',
    itemIds: ['4'],
    observationDate: '2026-12-15',
    capturedAt: '2026-12-15T14:02:00.000Z',
    contentType: 'audio/wav',
    bytes: WAV_BYTES,
  });

  // Rate first 13 items + mark item 26 not_inspected, halfway through walkthrough.
  await repo1.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    room: 'Kitchen',
    skippedAI: true,
    observations: [
      ...sample.items.slice(0, 13).map(item => ({
        itemId: item.itemId,
        state: 'rated' as const,
        rating: item.itemId === '3' ? 1 : 4,
        note: item.itemId === '3' ? 'Missing smoke alarm' : 'Checked offline',
      })),
      { itemId: '26', state: 'not_inspected' as const, rating: null, note: 'Snow covered' },
    ],
  });

  // --- KILL APP (discard repo1 completely, instantiate fresh repo2 & engine2 over stores) ---
  const repo2 = new LocalRepository({ stateStore, binaryStore });
  const engine2 = new SyncEngine({ repo: repo2, transport: server.toTransport(), online: false });

  const resumed = await repo2.getInspection(draft.inspectionId);
  assert.ok(resumed);
  assert.equal(resumed.room, 'Kitchen');
  assert.equal(resumed.skippedAI, true);
  assert.ok(await repo2.readMediaBytes('photo-smoke-alarm'));
  assert.ok(await repo2.readMediaBytes('voice-living'));

  // Finish remaining rooms manually while still offline (including rating item 26 -> preserves D2 history).
  await repo2.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    step: 'review',
    room: null,
    observations: sample.items.slice(13).map(item => ({
      itemId: item.itemId,
      state: 'rated' as const,
      rating: 4,
      note: item.itemId === '26' ? 'Cleared snow, checked' : 'Checked after restart',
    })),
  });
  const afterReview = await repo2.getInspection(draft.inspectionId);
  assert.equal(afterReview?.history.length, 1);

  // Queue finish with repair item 3 (unsafe smoke alarm).
  await repo2.queueFinishInspection({
    inspectionId: draft.inspectionId,
    selectedItemIds: ['3'],
    itemActions: { '3': 'replace' },
    completionDate: '2026-12-15',
  });

  // Inject lost acknowledgements: media upload, inspection PUT, AND two lost acks on finish!
  server.dropAckCounters['media:photo-smoke-alarm'] = 1;
  server.dropAckCounters[`put:${draft.inspectionId}`] = 1;
  server.dropAckCounters[`finish:${draft.inspectionId}`] = 2;

  // Reconnect #1: photo-smoke-alarm commits on server, ack dropped -> inspection PUT MUST stay deferred!
  const run1 = await engine2.setOnline(true);
  assert.ok(run1);
  assert.equal(server.media.size, 2);
  assert.equal(server.inspections.size, 0, 'Inspection PUT must wait until all media receipts are verified');

  // Reconnect #2: photo-smoke-alarm acks on retry (deduplicated!), inspection PUT commits but ack drops!
  await engine2.setOnline(false);
  await engine2.setOnline(true);
  assert.equal(server.media.size, 2);
  assert.equal(server.inspections.size, 1);
  assert.equal(server.workOrders.size, 0, 'Finish must wait until inspection PUT is acknowledged');

  // Reconnect #3: inspection PUT acks (replayed same revision!), finish commits but 1st ack drops!
  await engine2.setOnline(false);
  await engine2.setOnline(true);
  assert.equal(server.workOrders.size, 1);
  assert.equal((await repo2.listWorkOrders('maple-210')).length, 1);
  assert.equal(server.d6Exports.get(draft.inspectionId), 1);

  // Reconnect #4: finish replays with frozen operationId, 2nd ack drops!
  await engine2.setOnline(false);
  await engine2.setOnline(true);
  assert.equal(server.workOrders.size, 1);
  assert.equal(server.d6Exports.get(draft.inspectionId), 1);

  // Reconnect #5: finish ack succeeds cleanly!
  await engine2.setOnline(false);
  const finalRun = await engine2.setOnline(true);
  assert.ok(finalRun);
  assert.equal(finalRun.status.pendingCount, 0);
  assert.equal(finalRun.status.conflictCount, 0);
  assert.equal(finalRun.status.failedCount, 0);

  // Exactly ONE copy of every file, ONE inspection revision, ONE work order, ONE D6 export!
  assert.equal(server.media.size, 2);
  assert.equal(server.inspections.size, 1);
  assert.equal(Number(server.inspections.get(draft.inspectionId)?.revision), 1);
  assert.equal(server.workOrders.size, 1);
  assert.equal(server.d6Exports.get(draft.inspectionId), 1);

  // Local work order reconciled to server-assigned ID without duplicates.
  const localOrders = await repo2.listWorkOrders('maple-210');
  assert.equal(localOrders.length, 1);
  assert.equal(localOrders[0].workOrderId, 'srv-wo-1');
});

test('D5 & offline boundary: Skip AI + reconnect/launch/foreground NEVER invoke AI or auto-send draft emails', async () => {
  const repo = new LocalRepository({
    stateStore: new MemoryStateStore(),
    binaryStore: new MemoryBinaryStore(),
  });
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const server = new FakeSyncServer();
  const engine = new SyncEngine({ repo, transport: server.toTransport(), online: false });

  const draft = await repo.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  await repo.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    step: 'review',
    skippedAI: true,
    observations: [{ itemId: '2', state: 'rated', rating: 3, note: 'Manual scuffs note' }],
  });
  await repo.saveEmailDraft({
    draftId: 'mail-draft-1',
    workOrderId: 'wo-99',
    unitId: 'maple-210',
    contractorId: 'C01',
    recipient: 'paint@example.test',
    subject: 'Estimate request',
    body: 'Please send quote.',
    attachmentMediaIds: [],
  });

  await engine.setOnline(true);
  await engine.onLaunch();
  await engine.onForeground();
  await engine.syncNow('manual');

  assert.equal(
    server.requestLog.some(req => /suggest|ai|send|mail/i.test(req)),
    false,
    `Unexpected AI or mail request during sync: ${server.requestLog.join(', ')}`,
  );
  const reloaded = await repo.getInspection(draft.inspectionId);
  assert.equal(reloaded?.skippedAI, true);
  assert.equal((await repo.listEmailDrafts('maple-210'))[0].status, 'draft');
});

test('HTTP 409 conflict pauses push without losing local draft and supports both keep_local and accept_server reconciliation', async () => {
  const repo = new LocalRepository({
    stateStore: new MemoryStateStore(),
    binaryStore: new MemoryBinaryStore(),
  });
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const server = new FakeSyncServer();
  const engine = new SyncEngine({ repo, transport: server.toTransport(), online: true });

  const draft = await repo.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  await repo.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    observations: [{ itemId: '1', state: 'rated', rating: 5, note: 'Initial sync' }],
  });
  await engine.syncNow('manual');
  assert.equal((await repo.getInspection(draft.inspectionId))?.revision, 1);

  // Go offline on phone, edit item 2 locally; meanwhile desk commits revision 2 on server!
  await engine.setOnline(false);
  await repo.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    observations: [{ itemId: '2', state: 'rated', rating: 3, note: 'Phone offline edit' }],
  });
  server.inspections.set(draft.inspectionId, {
    inspectionId: draft.inspectionId,
    unitId: draft.unitId,
    tenancyId: draft.tenancyId,
    kind: 'move_out',
    baselineId: draft.baselineId,
    revision: 2,
    step: 'review',
    checklist: sample.items,
    observations: [{ itemId: '2', state: 'rated', rating: 4, note: 'Desk edit rev 2', mediaIds: [], finalLabel: null }],
  });

  // Reconnect -> hits HTTP 409 -> op marked conflict with server snapshot, local draft preserved!
  const runConflict = await engine.setOnline(true);
  assert.equal(runConflict?.push.conflicts.length, 1);
  assert.equal(runConflict?.status.conflictCount, 1);
  const localDuringConflict = await repo.getInspection(draft.inspectionId);
  assert.equal(localDuringConflict?.observations.find(o => o.itemId === '2')?.note, 'Phone offline edit');

  // Reconcile with keep_local -> rebases onto revision 2 and pushes revision 3 cleanly!
  const conflictOp = (await repo.listOutbox(['conflict']))[0];
  assert.equal(conflictOp.conflict?.serverRevision, 2);
  const resolvedKeep = await engine.reconcileConflict(conflictOp.operationId, 'keep_local', { syncAfter: true });
  assert.equal(resolvedKeep.resolved, true);
  assert.equal(resolvedKeep.syncResult?.status.conflictCount, 0);
  assert.equal(resolvedKeep.syncResult?.status.pendingCount, 0);
  assert.equal((await repo.getInspection(draft.inspectionId))?.revision, 3);
  assert.equal(Number(server.inspections.get(draft.inspectionId)?.revision), 3);

  // Trigger a second conflict and resolve via accept_server!
  await engine.setOnline(false);
  await repo.saveInspectionEdit({
    inspectionId: draft.inspectionId,
    observations: [{ itemId: '2', state: 'rated', rating: 2, note: 'Discard me' }],
  });
  server.inspections.set(draft.inspectionId, {
    ...server.inspections.get(draft.inspectionId),
    revision: 4,
    observations: [{ itemId: '2', state: 'rated', rating: 4, note: 'Desk authoritative rev 4', mediaIds: [], finalLabel: null }],
  });
  await engine.setOnline(true);
  const conflictOp2 = (await repo.listOutbox(['conflict']))[0];
  assert.equal(conflictOp2.conflict?.serverRevision, 4);

  await engine.reconcileConflict(conflictOp2.operationId, 'accept_server');
  const accepted = await repo.getInspection(draft.inspectionId);
  assert.equal(accepted?.revision, 4);
  assert.equal(accepted?.dirty, false);
  assert.equal(accepted?.observations.find(o => o.itemId === '2')?.note, 'Desk authoritative rev 4');
});

async function conflictingFinish(conflictOn: 'draft' | 'finish') {
  const repo = new LocalRepository({
    stateStore: new MemoryStateStore(),
    binaryStore: new MemoryBinaryStore(),
  });
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const server = new FakeSyncServer();
  const transport = server.toTransport();
  const engine = new SyncEngine({ repo, transport, online: true });
  const { inspectionId } = await repo.openInspectionDraft({ unitId: sample.unitId, kind: 'move_out' });
  const { inspection } = await repo.saveInspectionEdit({
    inspectionId, step: 'repairs',
    observations: sample.items.map(({ itemId }) => ({
      itemId, state: 'rated', rating: 4, note: 'Phone',
    })),
  });
  if (conflictOn === 'finish') await engine.syncNow('manual');
  server.inspections.set(inspectionId, {
    ...inspection, revision: 2,
    observations: inspection.observations.map(obs => ({ ...obs, note: 'Desk' })),
  });
  await repo.queueFinishInspection({ inspectionId, selectedItemIds: ['3'] });
  return { repo, server, transport, engine, inspectionId };
}

test('accepting the desk draft cancels the dependent finish and its provisional order and restores Home', async () => {
  for (const step of ['draft', 'finish'] as const) {
    const { repo, engine, server, inspectionId } = await conflictingFinish(step);
    const result = await engine.syncNow('manual');
    assert.equal(result.push.conflicts.length, 1);
    await engine.reconcileConflict(result.push.conflicts[0], 'accept_server', { syncAfter: true });
    const draft = await repo.getInspection(inspectionId);
    assert.equal(draft?.status, 'draft');
    assert.equal(draft?.dirty, false);
    assert.equal(draft?.observations[0].note, 'Desk');
    assert.equal((await repo.listOutbox()).length, 0);
    assert.equal((await repo.listWorkOrders()).length, 0);
    const unit = await repo.getUnit(sample.unitId);
    assert.equal(unit?.stage, 'Move-out due');
    assert.equal(unit?.tasks[0].status, 'Open');
    assert.equal(server.d6Exports.size, 0);
  }
});

test('a failed conflict refresh leaves the finish recoverable until a matching snapshot arrives', async () => {
  const { repo, engine, transport, inspectionId } = await conflictingFinish('finish');
  const getInspection = transport.getInspection;
  transport.getInspection = async () => { throw new Error('Offline'); };
  const result = await engine.syncNow('manual');
  const opId = result.push.conflicts[0];
  await assert.rejects(engine.reconcileConflict(opId, 'accept_server'), /server draft/);
  assert.equal((await repo.listOutbox(['conflict'])).length, 1);
  assert.equal((await repo.listWorkOrders()).length, 1);
  transport.getInspection = getInspection;
  await engine.reconcileConflict(opId, 'accept_server');
  assert.equal((await repo.getInspection(inspectionId))?.observations[0].note, 'Desk');
});

test('keeping the phone copy after a finish conflict saves its ratings before retrying completion', async () => {
  const { repo, server, engine, inspectionId } = await conflictingFinish('finish');
  const result = await engine.syncNow('manual');
  await engine.reconcileConflict(result.push.conflicts[0], 'keep_local', { syncAfter: true });
  const saved = server.inspections.get(inspectionId)!;
  assert.equal((saved.observations as { note: string }[])[0].note, 'Phone');
  assert.equal(saved.revision, 3);
  assert.equal(server.d6Exports.get(inspectionId), 1);
  assert.equal((await repo.listOutbox()).length, 0);
});

test('paginated pull applies deletions, reschedules, replies, cursor reset, and prefetches active evidence', async () => {
  const repo = new LocalRepository({
    stateStore: new MemoryStateStore(),
    binaryStore: new MemoryBinaryStore(),
  });
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const server = new FakeSyncServer();
  const engine = new SyncEngine({ repo, transport: server.toTransport(), online: true, pageSize: 2 });

  const mediaDigest = await sha256Hex(JPEG_BYTES);
  const remoteMediaReceipt: VerifiedMediaReceipt = {
    mediaId: 'remote-photo-1',
    verified: true,
    mediaKind: 'photo',
    contentType: 'image/jpeg',
    sizeBytes: JPEG_BYTES.byteLength,
    sha256: mediaDigest,
    owner: {
      unitId: 'maple-210',
      tenancyId: 'stay:maple-210:2024-09-01',
      inspectionId: 'move_in:maple-210:2024-09-01',
    },
    room: 'Entrance',
    itemIds: ['2'],
    observationDate: '2024-09-01',
    capturedAt: null,
    createdAt: '2026-12-29T18:00:00.000Z',
  };
  server.media.set('remote-photo-1', { receipt: remoteMediaReceipt, bytes: JPEG_BYTES });

  const cId = snapshot.contractors[0].contractorId;
  server.pushExternalChange({
    operationId: 'ext-1',
    entityType: 'media',
    entityId: 'remote-photo-1',
    unitId: 'maple-210',
    action: 'upsert',
    revision: 1,
    occurredAt: '2026-12-29T18:00:00Z',
    payload: remoteMediaReceipt as unknown as Record<string, unknown>,
  });
  server.pushExternalChange({
    operationId: 'ext-2',
    entityType: 'contractor',
    entityId: cId,
    unitId: null,
    action: 'delete',
    revision: 2,
    occurredAt: '2026-12-29T18:01:00Z',
    payload: { reason: 'Removed' },
  });
  server.pushExternalChange({
    operationId: 'ext-3',
    entityType: 'task',
    entityId: 'sample-out',
    unitId: 'maple-210',
    action: 'upsert',
    revision: 2,
    occurredAt: '2026-12-29T18:02:00Z',
    payload: { taskId: 'sample-out', due: '2027-01-05' },
  });
  server.pushExternalChange({
    operationId: 'ext-4',
    entityType: 'reply',
    entityId: 'reply-ext-1',
    unitId: 'maple-210',
    action: 'upsert',
    revision: 1,
    occurredAt: '2026-12-29T18:03:00Z',
    payload: {
      unitId: 'maple-210',
      direction: 'inbound',
      body: 'Can start Jan 6.',
      receivedAt: '2026-12-29T18:03:00Z',
    },
  });
  server.pushExternalChange({
    operationId: 'ext-5',
    entityType: 'task',
    entityId: 'obsolete-task',
    unitId: 'maple-210',
    action: 'delete',
    revision: 1,
    occurredAt: '2026-12-29T18:04:00Z',
    payload: { reason: 'Cancelled' },
  });

  // 5 changes at pageSize=2 -> 3 pages pulled atomically.
  const run = await engine.syncNow('launch');
  assert.equal(run.pull.pages, 3);
  assert.equal(run.pull.appliedCount, 5);
  assert.equal(run.pull.cursor, 5);

  // Remote photo is known locally but not yet downloaded -> visible in status.missingMediaIds!
  assert.deepEqual(run.status.missingMediaIds, ['remote-photo-1']);

  // Prefetch evidence before site visit -> downloads, verifies SHA-256, caches locally.
  const prefetch = await engine.prefetchActiveEvidence({ unitIds: ['maple-210'] });
  assert.deepEqual(prefetch.downloaded, ['remote-photo-1']);
  assert.equal(prefetch.failed.length, 0);
  assert.equal((await engine.getStatus()).missingMediaCount, 0);
  assert.deepEqual(await repo.readMediaBytes('remote-photo-1'), JPEG_BYTES);

  // Second prefetch reports alreadyCached without re-downloading.
  const prefetch2 = await engine.prefetchActiveEvidence({ unitIds: ['maple-210'] });
  assert.deepEqual(prefetch2.alreadyCached, ['remote-photo-1']);

  // Server cursor reset (409 resetRequired) resets cursor to 0 and resyncs cleanly while skipping duplicates.
  server.forceCursorReset = true;
  const resetRun = await engine.syncNow('manual');
  assert.equal(resetRun.pull.cursorWasReset, true);
  assert.equal(resetRun.pull.skippedDuplicateCount, 5);
  assert.equal(resetRun.pull.appliedCount, 0);
  assert.equal(resetRun.pull.cursor, 5);
});

test('createHttpSyncTransport matches shared v1 wire contract and single-flight serializes concurrent triggers', async () => {
  const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
  const digest = await sha256Hex(JPEG_BYTES);

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k] = v;
      }
    }
    seen.push({ url, method, headers });

    if (url.includes('/v1/media/') && method === 'PUT') {
      const meta = JSON.parse(decodeURIComponent(headers['X-Media-Metadata']));
      return new Response(
        JSON.stringify({
          mediaId: 'photo-http-1',
          verified: true,
          mediaKind: 'photo',
          contentType: headers['Content-Type'],
          sizeBytes: JPEG_BYTES.byteLength,
          sha256: digest,
          owner: meta.owner,
          room: meta.room,
          itemIds: meta.itemIds,
          observationDate: meta.observationDate,
          capturedAt: meta.capturedAt,
          createdAt: '2026-12-29T19:30:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/v1/changes')) {
      return new Response(
        JSON.stringify({ cursor: 0, nextCursor: 0, latestCursor: 0, hasMore: false, changes: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const transport = createHttpSyncTransport({ baseUrl: 'http://127.0.0.1:8000', fetchImpl: mockFetch });
  const repo = new LocalRepository({
    stateStore: new MemoryStateStore(),
    binaryStore: new MemoryBinaryStore(),
  });
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  await repo.captureAndLinkMedia({
    mediaId: 'photo-http-1',
    mediaKind: 'photo',
    owner: {
      unitId: 'maple-210',
      tenancyId: 'stay:maple-210:2024-09-01',
      inspectionId: 'move_in:maple-210:2024-09-01',
    },
    room: 'Entrance',
    itemIds: ['2'],
    observationDate: '2024-09-01',
    capturedAt: null,
    contentType: 'image/jpeg',
    bytes: JPEG_BYTES,
    linkToObservation: false,
  });

  const engine = new SyncEngine({ repo, transport, online: true });
  // Trigger launch, foreground, and manual concurrently -> single-flight prevents duplicate uploads!
  await Promise.all([engine.onLaunch(), engine.onForeground(), engine.syncNow('manual')]);

  const mediaUploads = seen.filter(s => s.method === 'PUT' && s.url.includes('/v1/media/photo-http-1'));
  assert.equal(mediaUploads.length, 1);
  assert.equal(mediaUploads[0].headers['Content-Type'], 'image/jpeg');
  assert.ok(mediaUploads[0].headers['X-Media-Metadata']);
  const decodedMeta = JSON.parse(decodeURIComponent(mediaUploads[0].headers['X-Media-Metadata']));
  assert.equal(decodedMeta.checksum, digest);
  assert.equal('storageKey' in decodedMeta, false);
  assert.ok(seen.some(s => s.url === 'http://127.0.0.1:8000/v1/changes?after=0&limit=100'));
});

test('HTTP contractor requests match the P2 create, update and delete contracts', async () => {
  const repo = new LocalRepository({ stateStore: new MemoryStateStore(), binaryStore: new MemoryBinaryStore() });
  const contact = { name: 'Test Company', trade: 'Carpentry', phone: '613-555-0199', email: '' };
  await repo.saveContractor({ ...contact, contractorId: 'company', operationId: 'create' });
  await repo.saveContractor({ ...contact, name: 'New name', contractorId: 'company', operationId: 'edit' });
  await repo.deleteContractor('company', { operationId: 'remove' });
  const seen: unknown[] = [];
  const transport = createHttpSyncTransport({
    baseUrl: 'https://test.invalid',
    fetchImpl: async (url, init) => {
      seen.push([init?.method, new URL(String(url)).pathname, JSON.parse(String(init?.body))]);
      return new Response(JSON.stringify({ revision: seen.length }));
    },
  });
  for (const op of await repo.listOutbox()) await transport.pushResource!(op);
  assert.deepEqual(seen, [
    ['POST', '/v1/contractors', { operationId: 'create', contractorId: 'company', ...contact }],
    ['PATCH', '/v1/contractors/company', { operationId: 'edit', revision: 1, ...contact, name: 'New name' }],
    ['DELETE', '/v1/contractors/company', { operationId: 'remove', revision: 2 }],
  ]);
});

test('integrity guards reject tampered receipts/downloads, preserve draft on 422, and handle 404 deletes and contractor tombstones', async () => {
  const repo = new LocalRepository({
    stateStore: new MemoryStateStore(),
    binaryStore: new MemoryBinaryStore(),
  });
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const server = new FakeSyncServer();
  const baseTransport = server.toTransport();

  let tamperUploadReceipt = true;
  let tamperDownload = true;
  let rejectNextInspectionWith422 = false;
  let return404OnMediaDelete = true;

  const guardedTransport: SyncTransport = {
    ...baseTransport,
    async uploadMedia(record, bytes) {
      const receipt = await baseTransport.uploadMedia(record, bytes);
      if (tamperUploadReceipt) {
        tamperUploadReceipt = false;
        return { ...receipt, sha256: '0'.repeat(64) };
      }
      return receipt;
    },
    async downloadMedia(record) {
      const res = await baseTransport.downloadMedia(record);
      if (tamperDownload) {
        tamperDownload = false;
        return { bytes: new Uint8Array([9, 9, 9]), contentType: res.contentType };
      }
      return res;
    },
    async deleteMedia(mediaId, payload) {
      if (return404OnMediaDelete) {
        return404OnMediaDelete = false;
        throw new SyncTransportError('Media not found', { status: 404, retryable: false });
      }
      return baseTransport.deleteMedia!(mediaId, payload);
    },
    async putInspection(inspectionId, payload) {
      if (rejectNextInspectionWith422) {
        rejectNextInspectionWith422 = false;
        throw new SyncTransportError('Invalid observation payload', { status: 422, retryable: false });
      }
      return baseTransport.putInspection(inspectionId, payload);
    },
  };

  const engine = new SyncEngine({ repo, transport: guardedTransport, online: true });
  const draft = await repo.openInspectionDraft({ unitId: 'maple-210', kind: 'move_out' });
  const owner = { unitId: draft.unitId, tenancyId: draft.tenancyId, inspectionId: draft.inspectionId };

  // 1. Tampered upload receipt must NOT verify media and must defer inspection PUT.
  await repo.captureAndLinkMedia({
    mediaId: 'photo-tamper-1',
    mediaKind: 'photo',
    owner,
    room: 'Entrance',
    itemIds: ['2'],
    observationDate: '2026-12-15',
    capturedAt: null,
    contentType: 'image/jpeg',
    bytes: JPEG_BYTES,
  });
  const firstRun = await engine.syncNow('manual');
  assert.equal(firstRun.push.retried.length, 1);
  assert.equal(firstRun.push.deferred.length, 1);
  assert.equal((await repo.getMedia('photo-tamper-1'))?.serverVerified, false);

  // 2. Delete interrupted media -> server 404 on DELETE is treated as idempotent success!
  await repo.deleteMedia('photo-tamper-1', { reason: 'Retake' });
  rejectNextInspectionWith422 = true;
  const secondRun = await engine.syncNow('manual');
  assert.equal(await repo.getMedia('photo-tamper-1'), null);
  assert.equal(secondRun.push.acknowledged.length, 1);
  assert.equal(secondRun.push.failed.length, 1);
  // HTTP 422 leaves local draft completely untouched.
  assert.ok(await repo.getInspection(draft.inspectionId));

  // 3. Offline contractor add + delete syncs cleanly with tombstones.
  const added = await repo.saveContractor({
    contractorId: 'C-OFFLINE-1',
    name: 'Cedar Carpentry',
    trade: 'Carpentry',
    phone: '613-555-0199',
    email: 'cedar@example.test',
  });
  assert.equal(added.contractor.active, true);
  await engine.syncNow('manual');
  assert.ok(server.contractors.has('C-OFFLINE-1'));

  await repo.deleteContractor('C-OFFLINE-1', { reason: 'No longer used' });
  await engine.syncNow('manual');
  assert.equal(server.contractors.has('C-OFFLINE-1'), false);
  assert.equal(server.changes.some(c => c.entityType === 'contractor' && c.entityId === 'C-OFFLINE-1' && c.action === 'delete'), true);

  // 4. Tampered download bytes during prefetchActiveEvidence fail cleanly without caching bad bytes.
  const validDigest = await sha256Hex(JPEG_BYTES);
  const remoteReceipt: VerifiedMediaReceipt = {
    mediaId: 'photo-remote-tamper',
    verified: true,
    mediaKind: 'photo',
    contentType: 'image/jpeg',
    sizeBytes: JPEG_BYTES.byteLength,
    sha256: validDigest,
    owner: { unitId: 'maple-210', tenancyId: 'stay:maple-210:2024-09-01', inspectionId: 'move_in:maple-210:2024-09-01' },
    room: 'Entrance',
    itemIds: ['2'],
    observationDate: '2024-09-01',
    capturedAt: null,
    createdAt: '2026-12-29T19:40:00Z',
  };
  server.media.set('photo-remote-tamper', { receipt: remoteReceipt, bytes: JPEG_BYTES });
  server.pushExternalChange({
    operationId: 'ext-tamper-media',
    entityType: 'media',
    entityId: 'photo-remote-tamper',
    unitId: 'maple-210',
    action: 'upsert',
    revision: 1,
    occurredAt: '2026-12-29T19:40:00Z',
    payload: remoteReceipt as unknown as Record<string, unknown>,
  });
  await engine.syncNow('manual');

  const badPrefetch = await engine.prefetchActiveEvidence({ unitIds: ['maple-210'] });
  assert.equal(badPrefetch.failed.length, 1);
  assert.equal(await repo.readMediaBytes('photo-remote-tamper'), null);

  // Next prefetch with untampered bytes succeeds cleanly.
  const goodPrefetch = await engine.prefetchActiveEvidence({ unitIds: ['maple-210'] });
  assert.deepEqual(goodPrefetch.downloaded, ['photo-remote-tamper']);
  assert.deepEqual(await repo.readMediaBytes('photo-remote-tamper'), JPEG_BYTES);
});

test('confirmed missing draft can be discarded or restored after a server reset', async () => {
  for (const choice of ['keep_local', 'accept_server'] as const) {
    const { repo, engine, server, inspectionId } = await conflictingFinish('finish');
    server.inspections.clear();
    const result = await engine.syncNow('manual');
    const [op] = result.push.conflicts;
    assert.ok(op);
    await engine.reconcileConflict(op, choice, { syncAfter: true });
    assert.equal((await repo.listOutbox()).length, 0);
    if (choice === 'keep_local') {
      assert.equal(server.inspections.get(inspectionId)?.revision, 1);
      assert.equal((await repo.getInspection(inspectionId))?.status, 'completed');
      assert.equal(server.d6Exports.size, 1);
    } else {
      assert.equal(await repo.getInspection(inspectionId), null);
      assert.equal((await repo.listWorkOrders()).length, 0);
      assert.equal((await repo.getUnit(sample.unitId))?.tasks[0].status, 'Open');
      assert.equal((await repo.openInspectionDraft({ unitId: sample.unitId, kind: 'move_out' })).revision, 0);
    }
  }
});

test('restoring a draft after reset uploads cached evidence before its full revision zero save', async () => {
  const repo = new LocalRepository({ stateStore: new MemoryStateStore(), binaryStore: new MemoryBinaryStore() });
  await repo.seedFromPortfolio(snapshot, { [sample.unitId]: sample.items });
  const server = new FakeSyncServer();
  const engine = new SyncEngine({ repo, transport: server.toTransport(), online: true });
  const { inspectionId, unitId, tenancyId } = await repo.openInspectionDraft({ unitId: sample.unitId, kind: 'move_out' });
  await repo.captureAndLinkMedia({ mediaId: 'photo-reset', mediaKind: 'photo', owner: { inspectionId, unitId, tenancyId },
    room: 'Entrance', itemIds: ['3'], observationDate: '2026-12-15', capturedAt: null,
    contentType: 'image/jpeg', bytes: JPEG_BYTES });
  await engine.syncNow('manual');
  server.inspections.clear();
  server.media.clear();
  server.changes = [];
  await repo.saveInspectionEdit({ inspectionId, observations: [{ itemId: '2', state: 'rated', rating: 3, note: 'Edit' }] });
  const [op] = (await engine.syncNow('manual')).push.conflicts;
  assert.ok(op);
  await engine.reconcileConflict(op, 'keep_local', { syncAfter: true });
  assert.equal((await repo.listOutbox()).length, 0);
  assert.equal(server.inspections.get(inspectionId)?.revision, 1);
  assert.ok(server.media.has('photo-reset'));
  assert.deepEqual((await repo.getInspection(inspectionId))?.observations[2].mediaIds, ['photo-reset']);
});
