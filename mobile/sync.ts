import type { Item, Portfolio, Unit } from './data';
import {
  LocalRepository,
  MediaOwner,
  OutboxOperation,
  StoredMediaRecord,
  SyncChangeEvent,
  SyncChangePage,
  sha256Hex,
} from './storage';

/**
 * Retry-safe bidirectional offline sync engine.
 *
 * Strictly separated from LocalRepository (mobile/storage.ts).
 * - Pushes pending changes to ordinary resource endpoints before pulling
 *   paginated deltas from GET /v1/changes?after={cursor}.
 * - Uploads and verifies media dependencies before dependent inspection edits.
 * - Freezes operationId/payload on first attempt so lost acknowledgements
 *   replay safely without duplicate files, inspections, or work orders.
 * - Preserves dirty local records and surfaces HTTP 409 conflicts for explicit
 *   reconciliation.
 * - NEVER triggers AI suggestions (D5) or automatic email sending on sync or
 *   reconnect.
 */

export type SyncTrigger = 'launch' | 'reconnect' | 'foreground' | 'manual';

export type VerifiedMediaReceipt = {
  mediaId: string;
  verified: boolean;
  mediaKind: 'photo' | 'voice';
  contentType: string;
  sizeBytes: number;
  sha256: string;
  owner: MediaOwner;
  room: string;
  itemIds: string[];
  observationDate: string | null;
  capturedAt: string | null;
  createdAt?: string;
};

export type PushResourceReceipt = {
  revision?: number;
  payload?: Record<string, unknown> | null;
};

export class SyncTransportError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly conflict: boolean;
  readonly resetRequired: boolean;
  readonly latestCursor?: number;
  readonly networkError: boolean;
  readonly body?: Record<string, unknown>;

  constructor(
    message: string,
    options: {
      status?: number;
      retryable: boolean;
      conflict?: boolean;
      resetRequired?: boolean;
      latestCursor?: number;
      networkError?: boolean;
      body?: Record<string, unknown>;
    },
  ) {
    super(message);
    this.name = 'SyncTransportError';
    this.status = options.status;
    this.retryable = options.retryable;
    this.conflict = Boolean(options.conflict);
    this.resetRequired = Boolean(options.resetRequired);
    this.latestCursor = options.latestCursor;
    this.networkError = Boolean(options.networkError);
    this.body = options.body;
  }
}

export interface SyncTransport {
  uploadMedia(record: StoredMediaRecord, bytes: Uint8Array): Promise<VerifiedMediaReceipt>;
  downloadMedia(record: StoredMediaRecord): Promise<{ bytes: Uint8Array; contentType: string }>;
  deleteMedia?(mediaId: string, payload: Record<string, unknown>): Promise<PushResourceReceipt>;
  putInspection(inspectionId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  // Null means the API confirmed absence. Unavailable or invalid responses must throw.
  getInspection(inspectionId: string): Promise<Record<string, unknown> | null>;
  finishInspection(inspectionId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  pushResource?(op: OutboxOperation): Promise<PushResourceReceipt>;
  pullChanges(afterCursor: number, limit: number): Promise<SyncChangePage>;
  getPortfolio?(): Promise<Portfolio>;
  getUnit?(unitId: string): Promise<(Unit & { items: Item[]; tenancyId?: string; baselineId?: string | null; inspectionId?: string | null; inspectionKind?: 'move_in' | 'move_out' | null }) | null>;
}

export type SyncPushSummary = {
  acknowledged: string[];
  retried: string[];
  conflicts: string[];
  failed: string[];
  deferred: string[];
  recoveredInterrupted: number;
};

export type SyncPullSummary = {
  pages: number;
  appliedCount: number;
  skippedDuplicateCount: number;
  deferredByPending: SyncChangeEvent[];
  cursor: number;
  cursorWasReset: boolean;
};

export type SyncRunResult = {
  trigger: SyncTrigger;
  skippedOffline: boolean;
  push: SyncPushSummary;
  pull: SyncPullSummary;
  status: SyncStatus;
};

export type PrefetchResult = {
  downloaded: string[];
  alreadyCached: string[];
  failed: { mediaId: string; error: string }[];
};

export type SyncStatus = {
  online: boolean;
  syncing: boolean;
  cursor: number;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  pendingCount: number;
  conflictCount: number;
  failedCount: number;
  missingMediaCount: number;
  missingMediaIds: string[];
};

// ---------------------------------------------------------------------------
// Receipt validation (mirrors B4 / M2 contract)
// ---------------------------------------------------------------------------

function sameOwner(a: MediaOwner | undefined, b: MediaOwner): boolean {
  return (
    Boolean(a) &&
    a!.unitId === b.unitId &&
    a!.tenancyId === b.tenancyId &&
    a!.inspectionId === b.inspectionId
  );
}

export function verifyMediaReceipt(
  record: StoredMediaRecord,
  receipt: VerifiedMediaReceipt,
): VerifiedMediaReceipt {
  if (!receipt) {
    throw new SyncTransportError('Missing media receipt.', { retryable: true });
  }
  const validCapturedAt =
    record.capturedAt === null
      ? receipt.capturedAt === null
      : typeof receipt.capturedAt === 'string' &&
        Number.isFinite(Date.parse(receipt.capturedAt)) &&
        Date.parse(receipt.capturedAt) === Date.parse(record.capturedAt);

  if (
    receipt.verified !== true ||
    receipt.mediaId !== record.mediaId ||
    receipt.mediaKind !== record.mediaKind ||
    receipt.contentType !== record.contentType ||
    receipt.sizeBytes !== record.sizeBytes ||
    receipt.sha256 !== record.checksum ||
    !sameOwner(receipt.owner, record.owner) ||
    receipt.room !== record.room ||
    receipt.observationDate !== record.observationDate ||
    !Array.isArray(receipt.itemIds) ||
    receipt.itemIds.length !== record.itemIds.length ||
    !record.itemIds.every(itemId => receipt.itemIds.includes(itemId)) ||
    !validCapturedAt
  ) {
    throw new SyncTransportError(
      'Uploaded media receipt failed verification; retaining local copy for retry.',
      { retryable: true },
    );
  }
  return receipt;
}

// ---------------------------------------------------------------------------
// Default HTTP transport using fetch (Web, React Native, and Node 20+)
// ---------------------------------------------------------------------------

export type HttpTransportOptions = {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

async function parseErrorBody(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed = await response.json();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function classifyHttpError(status: number, body: Record<string, unknown>): SyncTransportError {
  const message =
    typeof body.error === 'string' && body.error
      ? body.error
      : `Server responded with HTTP ${status}`;
  if (status === 409) {
    return new SyncTransportError(message, {
      status,
      retryable: false,
      conflict: true,
      resetRequired: body.resetRequired === true,
      latestCursor: typeof body.latestCursor === 'number' ? body.latestCursor : undefined,
      body,
    });
  }
  if (status === 408 || status === 429 || status >= 500) {
    return new SyncTransportError(message, { status, retryable: true, body });
  }
  return new SyncTransportError(message, { status, retryable: false, body });
}

export function createHttpSyncTransport(options: HttpTransportOptions): SyncTransport {
  const origin = options.baseUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15000;

  async function requestRaw(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    if (!origin) {
      throw new SyncTransportError('No API base URL configured.', {
        retryable: true,
        networkError: true,
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(`${origin}${path}`, {
        ...init,
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await parseErrorBody(response);
        throw classifyHttpError(response.status, body);
      }
      return response;
    } catch (error) {
      if (error instanceof SyncTransportError) throw error;
      const msg = error instanceof Error ? error.message : 'Network request failed';
      throw new SyncTransportError(msg, { retryable: true, networkError: true });
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await requestRaw(path, init);
    return (await response.json()) as T;
  }

  return {
    async uploadMedia(record, bytes) {
      const metadata = {
        owner: record.owner,
        room: record.room,
        itemIds: record.itemIds,
        observationDate: record.observationDate,
        capturedAt: record.capturedAt,
        checksum: record.checksum,
      };
      const bodyBytes = new Uint8Array(bytes.byteLength);
      bodyBytes.set(bytes);
      return requestJson<VerifiedMediaReceipt>(
        `/v1/media/${encodeURIComponent(record.mediaId)}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': record.contentType,
            'X-Media-Metadata': encodeURIComponent(JSON.stringify(metadata)),
          },
          body: bodyBytes,
        },
      );
    },

    async downloadMedia(record) {
      const query = new URLSearchParams({
        unitId: record.owner.unitId,
        tenancyId: record.owner.tenancyId,
        inspectionId: record.owner.inspectionId,
      });
      const response = await requestRaw(
        `/v1/media/${encodeURIComponent(record.mediaId)}?${query.toString()}`,
        { method: 'GET' },
      );
      const buf = await response.arrayBuffer();
      return {
        bytes: new Uint8Array(buf),
        contentType: response.headers.get('content-type') ?? record.contentType,
      };
    },

    async deleteMedia(mediaId, payload) {
      const body = await requestJson<Record<string, unknown>>(
        `/v1/media/${encodeURIComponent(mediaId)}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      return {
        revision: typeof body.revision === 'number' ? body.revision : undefined,
        payload: body,
      };
    },

    async putInspection(inspectionId, payload) {
      return requestJson<Record<string, unknown>>(
        `/v1/inspections/${encodeURIComponent(inspectionId)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
    },

    async getInspection(inspectionId) {
      try {
        const result = await requestJson<Record<string, unknown>>(
          `/v1/inspections/${encodeURIComponent(inspectionId)}`,
          { method: 'GET' },
        );
        if (result?.inspectionId !== inspectionId) throw new SyncTransportError('Invalid draft', { retryable: true });
        return result;
      } catch (error) {
        if (error instanceof SyncTransportError && error.status === 404 &&
            error.body?.code === 'missing_draft' && error.body.inspectionId === inspectionId) {
          return null;
        }
        throw error;
      }
    },

    async finishInspection(inspectionId, payload) {
      return requestJson<Record<string, unknown>>(
        `/v1/inspections/${encodeURIComponent(inspectionId)}/finish`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
    },

    async pushResource(op) {
      let path: string;
      let method: 'PUT' | 'POST' | 'PATCH' | 'DELETE' = 'PUT';
      let payload = op.payload;
      switch (op.kind) {
        case 'contractor_upsert': {
          const { operationId, name, trade, phone, email, revision } = op.payload;
          const fields = { operationId, name, trade, phone, email };
          if (op.baseRevision === 0) {
            path = '/v1/contractors';
            method = 'POST';
            payload = { ...fields, contractorId: op.entityId };
          } else {
            path = `/v1/contractors/${encodeURIComponent(op.entityId)}`;
            method = 'PATCH';
            payload = { ...fields, revision };
          }
          break;
        }
        case 'contractor_delete':
          path = `/v1/contractors/${encodeURIComponent(op.entityId)}`;
          method = 'DELETE';
          payload = { operationId: op.operationId, revision: op.payload.revision };
          break;
        case 'task_upsert':
          path = `/v1/tasks/${encodeURIComponent(op.entityId)}`;
          method = 'PUT';
          break;
        case 'task_delete':
          path = `/v1/tasks/${encodeURIComponent(op.entityId)}`;
          method = 'DELETE';
          break;
        default:
          throw new SyncTransportError(`Unsupported resource operation kind: ${op.kind}`, {
            retryable: false,
          });
      }
      const body = await requestJson<Record<string, unknown>>(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return {
        revision: typeof body.revision === 'number' ? body.revision : undefined,
        payload: body,
      };
    },

    async pullChanges(afterCursor, limit) {
      const query = new URLSearchParams({
        after: String(afterCursor),
        limit: String(limit),
      });
      return requestJson<SyncChangePage>(`/v1/changes?${query.toString()}`, { method: 'GET' });
    },

    async getPortfolio() {
      return requestJson<Portfolio>('/v1/portfolio', { method: 'GET' });
    },

    async getUnit(unitId) {
      try {
        return await requestJson(`/v1/units/${encodeURIComponent(unitId)}`, { method: 'GET' });
      } catch (error) {
        if (error instanceof SyncTransportError && error.status === 404) {
          return null;
        }
        throw error;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// SyncEngine: single-flight push-then-pull coordinator + evidence prefetch
// ---------------------------------------------------------------------------

export type SyncEngineOptions = {
  repo: LocalRepository;
  transport: SyncTransport;
  online?: boolean;
  autoSyncOnReconnect?: boolean;
  pageSize?: number;
  maxPagesPerSync?: number;
  now?: () => Date;
};

type StatusListener = (status: SyncStatus) => void;

function entityBlockKey(entityType: string, entityId: string): string {
  if (entityType === 'inspection_completion') return `inspection:${entityId}`;
  return `${entityType}:${entityId}`;
}

export class SyncEngine {
  private readonly repo: LocalRepository;
  private readonly transport: SyncTransport;
  private readonly autoSyncOnReconnect: boolean;
  private readonly pageSize: number;
  private readonly maxPagesPerSync: number;
  private readonly now: () => Date;

  private online: boolean;
  private syncing = false;
  private activeRun: Promise<SyncRunResult> | null = null;
  private queuedTrigger: SyncTrigger | null = null;
  private readonly listeners = new Set<StatusListener>();

  constructor(options: SyncEngineOptions) {
    this.repo = options.repo;
    this.transport = options.transport;
    this.online = options.online ?? true;
    this.autoSyncOnReconnect = options.autoSyncOnReconnect ?? true;
    this.pageSize = options.pageSize ?? 100;
    this.maxPagesPerSync = options.maxPagesPerSync ?? 50;
    this.now = options.now ?? (() => new Date());
  }

  isOnline(): boolean {
    return this.online;
  }

  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async emitStatus(): Promise<SyncStatus> {
    const status = await this.getStatus();
    for (const listener of this.listeners) {
      listener(status);
    }
    return status;
  }

  async getStatus(): Promise<SyncStatus> {
    const [meta, missing] = await Promise.all([
      this.repo.getSyncMetadata(),
      this.repo.listMissingMedia(),
    ]);
    return {
      online: this.online,
      syncing: this.syncing,
      cursor: meta.cursor,
      lastSyncAt: meta.lastSyncAt,
      lastSyncError: meta.lastSyncError,
      pendingCount: meta.pendingCount,
      conflictCount: meta.conflictCount,
      failedCount: meta.failedCount,
      missingMediaCount: missing.length,
      missingMediaIds: missing.map(m => m.mediaId),
    };
  }

  /**
   * Update connectivity state. Reconnecting triggers push+pull sync only
   * (never AI requests or automatic email sending).
   */
  async setOnline(online: boolean): Promise<SyncRunResult | null> {
    const wasOnline = this.online;
    this.online = online;
    await this.emitStatus();
    if (!wasOnline && online && this.autoSyncOnReconnect) {
      return this.syncNow('reconnect');
    }
    return null;
  }

  async onLaunch(): Promise<SyncRunResult> {
    return this.syncNow('launch');
  }

  async onForeground(): Promise<SyncRunResult> {
    return this.syncNow('foreground');
  }

  /**
   * Single-flight push-then-pull sync. Concurrent triggers share the active
   * pass and schedule at most one immediate follow-up pass.
   */
  async syncNow(trigger: SyncTrigger = 'manual'): Promise<SyncRunResult> {
    if (!this.online) {
      const status = await this.emitStatus();
      return {
        trigger,
        skippedOffline: true,
        push: { acknowledged: [], retried: [], conflicts: [], failed: [], deferred: [], recoveredInterrupted: 0 },
        pull: { pages: 0, appliedCount: 0, skippedDuplicateCount: 0, deferredByPending: [], cursor: status.cursor, cursorWasReset: false },
        status,
      };
    }

    if (this.activeRun) {
      this.queuedTrigger = trigger;
      return this.activeRun;
    }

    const execute = async (): Promise<SyncRunResult> => {
      this.syncing = true;
      await this.emitStatus();
      try {
        let lastResult: SyncRunResult;
        let currentTrigger: SyncTrigger | null = trigger;
        do {
          const runTrigger = currentTrigger;
          currentTrigger = null;
          const push = await this.pushPending();
          const pull = this.online
            ? await this.pullChanges()
            : {
                pages: 0,
                appliedCount: 0,
                skippedDuplicateCount: 0,
                deferredByPending: [],
                cursor: (await this.repo.getSyncMetadata()).cursor,
                cursorWasReset: false,
              };
          const status = await this.getStatus();
          lastResult = {
            trigger: runTrigger,
            skippedOffline: false,
            push,
            pull,
            status,
          };
          if (this.queuedTrigger && this.online) {
            currentTrigger = this.queuedTrigger;
            this.queuedTrigger = null;
          }
        } while (currentTrigger !== null);
        return lastResult;
      } finally {
        this.syncing = false;
        this.activeRun = null;
        await this.emitStatus();
      }
    };

    this.activeRun = execute();
    return this.activeRun;
  }

  /**
   * Upload pending media first, then submit dependent edits and other outbox
   * entries in strict per-entity order.
   */
  async pushPending(): Promise<SyncPushSummary> {
    const recoveredInterrupted = await this.repo.recoverInterruptedOperations();
    const summary: SyncPushSummary = {
      acknowledged: [],
      retried: [],
      conflicts: [],
      failed: [],
      deferred: [],
      recoveredInterrupted,
    };

    if (!this.online) return summary;

    const initialOutbox = await this.repo.listOutbox();
    const blockedEntities = new Set<string>();
    for (const op of initialOutbox) {
      if (op.status === 'conflict' || op.status === 'failed') {
        blockedEntities.add(entityBlockKey(op.entityType, op.entityId));
      }
    }

    // Order: media_upload operations first (by seq), then all other pending ops by seq.
    const orderedIds = initialOutbox
      .filter(op => op.status === 'pending')
      .sort((a, b) => {
        const aMedia = a.kind === 'media_upload' ? 0 : 1;
        const bMedia = b.kind === 'media_upload' ? 0 : 1;
        return aMedia - bMedia || a.seq - b.seq;
      })
      .map(op => op.operationId);

    for (const opId of orderedIds) {
      if (!this.online) break;

      // Reload fresh op so any baseRevision rebase from an earlier ack in this pass applies!
      const currentOutbox = await this.repo.listOutbox();
      const op = currentOutbox.find(item => item.operationId === opId && item.status === 'pending');
      if (!op) continue;

      const blockKey = entityBlockKey(op.entityType, op.entityId);
      if (blockedEntities.has(blockKey)) {
        summary.deferred.push(op.operationId);
        continue;
      }

      // Check media dependencies before submitting dependent edits.
      if (op.mediaDependencies.length > 0) {
        let depsVerified = true;
        for (const mediaId of op.mediaDependencies) {
          const mediaRecord = await this.repo.getMedia(mediaId);
          if (!mediaRecord || mediaRecord.uploadState !== 'verified' || !mediaRecord.serverVerified) {
            depsVerified = false;
            break;
          }
        }
        if (!depsVerified) {
          summary.deferred.push(op.operationId);
          blockedEntities.add(blockKey);
          continue;
        }
      }

      // An inspection_finish must wait for any earlier pending inspection_upsert on the same inspection.
      if (op.kind === 'inspection_finish') {
        const hasPriorDraftOp = currentOutbox.some(
          other =>
            other.kind === 'inspection_upsert' &&
            other.entityId === op.entityId &&
            other.seq < op.seq,
        );
        if (hasPriorDraftOp) {
          summary.deferred.push(op.operationId);
          blockedEntities.add(blockKey);
          continue;
        }
      }

      // Freeze operationId and payload BEFORE sending so lost acknowledgements replay identically.
      const inFlight = await this.repo.markOperationInFlight(op.operationId);
      try {
        await this.executeOperation(inFlight);
        summary.acknowledged.push(inFlight.operationId);
      } catch (error) {
        const transportErr =
          error instanceof SyncTransportError
            ? error
            : new SyncTransportError(
                error instanceof Error ? error.message : 'Sync push failed',
                { retryable: true },
              );

        if (transportErr.conflict) {
          const serverSnapshot = await this.fetchConflictSnapshot(inFlight);
          await this.repo.markOperationConflict(inFlight.operationId, {
            message: transportErr.message,
            serverRevision: serverSnapshot.revision,
            serverPayload: serverSnapshot.payload,
            detectedAt: this.now().toISOString(),
          });
          summary.conflicts.push(inFlight.operationId);
          blockedEntities.add(blockKey);
        } else if (transportErr.retryable) {
          await this.repo.markOperationRetryableFailure(inFlight.operationId, transportErr.message);
          summary.retried.push(inFlight.operationId);
          blockedEntities.add(blockKey);
          if (transportErr.networkError) {
            // Stop hammering an unreachable connection; keep remaining operations pending.
            break;
          }
        } else {
          await this.repo.markOperationPermanentFailure(inFlight.operationId, transportErr.message);
          summary.failed.push(inFlight.operationId);
          blockedEntities.add(blockKey);
        }
      }
    }

    return summary;
  }

  private async executeOperation(op: OutboxOperation): Promise<void> {
    const syncedAt = this.now().toISOString();

    if (op.kind === 'media_upload') {
      const record = await this.repo.getMedia(op.entityId);
      if (!record) {
        throw new SyncTransportError(`Local media record missing for ${op.entityId}`, {
          retryable: false,
        });
      }
      const bytes = await this.repo.readMediaBytes(op.entityId);
      if (!bytes) {
        await this.repo.markMediaUploadState(op.entityId, 'local', {
          lastError: 'Local media file is missing or corrupted.',
        });
        throw new SyncTransportError('Local media file is missing or corrupted.', {
          retryable: false,
        });
      }
      await this.repo.markMediaUploadState(op.entityId, 'pending', { lastError: null });
      try {
        const receipt = await this.transport.uploadMedia(record, bytes);
        verifyMediaReceipt(record, receipt);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Media upload failed';
        await this.repo.markMediaUploadState(op.entityId, 'pending', { lastError: msg });
        throw error;
      }
      await this.repo.acknowledgeOperation(op.operationId, { syncedAt });
      return;
    }

    if (op.kind === 'media_delete') {
      if (!this.transport.deleteMedia) {
        throw new SyncTransportError('Server media delete endpoint is not configured.', {
          retryable: false,
        });
      }
      try {
        const receipt = await this.transport.deleteMedia(op.entityId, op.payload);
        await this.repo.acknowledgeOperation(op.operationId, {
          serverRevision: receipt.revision,
          serverPayload: receipt.payload,
          syncedAt,
        });
      } catch (error) {
        // HTTP 404 on delete means the resource never landed or is already deleted on server.
        if (error instanceof SyncTransportError && error.status === 404) {
          await this.repo.acknowledgeOperation(op.operationId, { syncedAt });
          return;
        }
        throw error;
      }
      return;
    }

    if (op.kind === 'inspection_upsert') {
      const saved = await this.transport.putInspection(op.entityId, op.payload);
      const serverRevision = typeof saved.revision === 'number' ? saved.revision : undefined;
      await this.repo.acknowledgeOperation(op.operationId, {
        serverRevision,
        serverPayload: saved,
        syncedAt,
      });
      return;
    }

    if (op.kind === 'inspection_finish') {
      // Keep provisional identifiers and rollback state on this device.
      const { clientWorkOrderId, localStage, localTaskId, ...request } = op.payload;
      const finished = await this.transport.finishInspection(op.entityId, request);
      if (finished.inspectionId !== op.entityId ||
          (clientWorkOrderId && (typeof finished.workOrderId !== 'string' || !finished.workOrderId))) {
        throw new SyncTransportError('Invalid inspection finish receipt.', { retryable: true });
      }
      await this.repo.acknowledgeOperation(op.operationId, {
        serverPayload: finished,
        syncedAt,
      });
      return;
    }

    if (!this.transport.pushResource) {
      throw new SyncTransportError(`No transport handler configured for ${op.kind}`, {
        retryable: false,
      });
    }
    try {
      const receipt = await this.transport.pushResource(op);
      await this.repo.acknowledgeOperation(op.operationId, {
        serverRevision: receipt.revision,
        serverPayload: receipt.payload,
        syncedAt,
      });
    } catch (error) {
      if (
        (op.kind === 'contractor_delete' || op.kind === 'task_delete') &&
        error instanceof SyncTransportError &&
        error.status === 404
      ) {
        await this.repo.acknowledgeOperation(op.operationId, { syncedAt });
        return;
      }
      throw error;
    }
  }

  private async fetchConflictSnapshot(
    op: OutboxOperation,
  ): Promise<{ revision: number | null; payload: Record<string, unknown> | null; missing?: boolean }> {
    if (op.kind === 'inspection_upsert' || op.kind === 'inspection_finish') {
      try {
        const latest = await this.transport.getInspection(op.entityId);
        if (latest === null) return { revision: null, payload: null, missing: true };
        if (latest && typeof latest === 'object') {
          return {
            revision: typeof latest.revision === 'number' ? latest.revision : null,
            payload: latest,
          };
        }
      } catch {
        // Leave conflict snapshot null if fetching latest fails; manager can retry refresh.
      }
    }
    return { revision: null, payload: null };
  }

  /**
   * Pull paginated server deltas after the stored cursor, committing each page
   * and its ``nextCursor`` together in one local transaction.
   */
  async pullChanges(): Promise<SyncPullSummary> {
    let cursor = (await this.repo.getSyncMetadata()).cursor;
    const summary: SyncPullSummary = {
      pages: 0,
      appliedCount: 0,
      skippedDuplicateCount: 0,
      deferredByPending: [],
      cursor,
      cursorWasReset: false,
    };

    if (!this.online) return summary;

    let resetAttempted = false;
    while (summary.pages < this.maxPagesPerSync && this.online) {
      let page: SyncChangePage;
      try {
        page = await this.transport.pullChanges(cursor, this.pageSize);
      } catch (error) {
        if (
          error instanceof SyncTransportError &&
          error.resetRequired &&
          !resetAttempted
        ) {
          resetAttempted = true;
          summary.cursorWasReset = true;
          await this.repo.resetCursorForResync();
          cursor = 0;
          continue;
        }
        const msg = error instanceof Error ? error.message : 'Failed to pull server changes';
        await this.repo.setLastSyncError(msg);
        break;
      }

      if (!Number.isInteger(page.nextCursor) || page.nextCursor < cursor) {
        await this.repo.setLastSyncError('Server returned a backwards sync cursor.');
        break;
      }
      if (page.hasMore && page.nextCursor === cursor) {
        await this.repo.setLastSyncError('Server sync pagination made no cursor progress.');
        break;
      }

      const applied = await this.repo.applyChangePage(page);
      summary.pages += 1;
      summary.appliedCount += applied.appliedCount;
      summary.skippedDuplicateCount += applied.skippedDuplicateCount;
      summary.deferredByPending.push(...applied.deferredByPending);
      cursor = applied.nextCursor;
      summary.cursor = cursor;

      if (!page.hasMore) break;
    }

    return summary;
  }

  /**
   * Explicitly resolve a conflicted outbox item and optionally sync immediately.
   */
  async reconcileConflict(
    operationId: string,
    resolution: 'keep_local' | 'accept_server',
    options?: { syncAfter?: boolean },
  ): Promise<{ resolved: boolean; syncResult?: SyncRunResult }> {
    const op = (await this.repo.listOutbox(['conflict'])).find(item => item.operationId === operationId);
    const snapshot = this.online && op && !op.conflict?.serverPayload
      ? await this.fetchConflictSnapshot(op) : undefined;
    // A timeout, malformed body or missing API route cannot authorize a discard.
    const refreshedDraft = snapshot?.missing ? null : snapshot?.payload ?? undefined;
    const outcome = await this.repo.reconcileConflict(operationId, resolution, refreshedDraft);
    await this.emitStatus();
    if (options?.syncAfter && this.online) {
      const syncResult = await this.syncNow('manual');
      return { resolved: outcome.resolved, syncResult };
    }
    return { resolved: outcome.resolved };
  }

  /**
   * Download active verified evidence before on-site visits so photos and voice
   * clips are available offline. Verifies SHA-256 and byte length before caching.
   */
  async prefetchActiveEvidence(options?: {
    inspectionIds?: string[];
    unitIds?: string[];
  }): Promise<PrefetchResult> {
    const result: PrefetchResult = { downloaded: [], alreadyCached: [], failed: [] };
    const allMedia = await this.repo.listMedia();
    const inspectionSet = options?.inspectionIds ? new Set(options.inspectionIds) : null;
    const unitSet = options?.unitIds ? new Set(options.unitIds) : null;

    const candidates = allMedia.filter(record => {
      if (!record.serverVerified && !record.remoteAvailable) return false;
      if (inspectionSet && !inspectionSet.has(record.owner.inspectionId)) return false;
      if (unitSet && !unitSet.has(record.owner.unitId)) return false;
      return true;
    });

    for (const record of candidates) {
      const existingBytes = await this.repo.readMediaBytes(record.mediaId);
      if (existingBytes) {
        result.alreadyCached.push(record.mediaId);
        continue;
      }
      if (!this.online) {
        result.failed.push({ mediaId: record.mediaId, error: 'Offline; cannot download evidence.' });
        continue;
      }
      try {
        const downloaded = await this.transport.downloadMedia(record);
        const digest = await sha256Hex(downloaded.bytes);
        if (downloaded.bytes.byteLength !== record.sizeBytes || digest !== record.checksum) {
          throw new SyncTransportError('Downloaded evidence failed integrity check.', {
            retryable: true,
          });
        }
        await this.repo.cacheDownloadedMedia(
          {
            mediaId: record.mediaId,
            mediaKind: record.mediaKind,
            owner: record.owner,
            room: record.room,
            itemIds: record.itemIds,
            observationDate: record.observationDate,
            capturedAt: record.capturedAt,
            contentType: downloaded.contentType || record.contentType,
            sizeBytes: record.sizeBytes,
            sha256: record.checksum,
            createdAt: record.createdAt,
          },
          downloaded.bytes,
        );
        result.downloaded.push(record.mediaId);
      } catch (error) {
        result.failed.push({
          mediaId: record.mediaId,
          error: error instanceof Error ? error.message : 'Download failed',
        });
      }
    }

    await this.emitStatus();
    return result;
  }

  /** Refresh local portfolio and optional unit checklists from server without clobbering dirty edits. */
  async refreshBootstrap(unitIds: string[] = []): Promise<boolean> {
    if (!this.online || !this.transport.getPortfolio) return false;
    try {
      const portfolio = await this.transport.getPortfolio();
      const itemsByUnit: Record<string, Item[]> = {};
      if (this.transport.getUnit) {
        for (const unitId of unitIds) {
          const detail = await this.transport.getUnit(unitId);
          if (detail) {
            itemsByUnit[unitId] = detail.items;
          }
        }
      }
      await this.repo.seedFromPortfolio(portfolio, itemsByUnit);
      await this.emitStatus();
      return true;
    } catch (error) {
      await this.repo.setLastSyncError(
        error instanceof Error ? error.message : 'Failed to refresh portfolio',
      );
      await this.emitStatus();
      return false;
    }
  }
}
