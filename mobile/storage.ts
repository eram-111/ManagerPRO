import type { Item, Portfolio, Task, Unit } from './data';

/**
 * Durable offline local repository for phone (SQLite + app-owned files) and
 * web demo (IndexedDB + localStorage fallback).
 *
 * Components and sync call LocalRepository only; network transport lives in
 * mobile/sync.ts. Every local mutation and its outgoing queue entry commit in
 * one atomic local transaction.
 */

export const STORAGE_SCHEMA_VERSION = 1;
export const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
export const MAX_VOICE_BYTES = 25 * 1024 * 1024;

export const SYNC_ENTITY_TYPES = [
  'inspection',
  'media',
  'work_order',
  'contractor',
  'task',
  'apartment_status',
  'reply',
  'message',
  'thread',
  'report',
  'inspection_completion',
  'export_job',
] as const;

export type SyncEntityType = (typeof SYNC_ENTITY_TYPES)[number];
export type SyncAction = 'upsert' | 'delete';
export type InspectionKind = 'move_in' | 'move_out';
export type InspectionStep = 'capture' | 'review' | 'repairs';
export type InspectionLabel = 'normal_wear' | 'damage' | 'maintenance';
export type MediaKind = 'photo' | 'voice';
export type MediaUploadState = 'local' | 'pending' | 'verified';
export type OutboxStatus = 'pending' | 'in_flight' | 'conflict' | 'failed';
export type OutboxOperationKind =
  | 'media_upload'
  | 'media_delete'
  | 'inspection_upsert'
  | 'inspection_finish'
  | 'contractor_upsert'
  | 'contractor_delete'
  | 'task_upsert'
  | 'task_delete';

export class StorageError extends Error {
  readonly code: string;

  constructor(message: string, code = 'STORAGE_ERROR') {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

export type MediaOwner = {
  unitId: string;
  tenancyId: string;
  inspectionId: string;
};

export type StoredObservation = {
  itemId: string;
  state: 'pending' | 'rated' | 'not_inspected';
  rating: number | null;
  note: string;
  mediaIds: string[];
  finalLabel: InspectionLabel | null;
  observationDate: string | null;
  observedAt?: string | null;
};

export type UninspectedHistoryEntry = {
  itemId: string;
  state: 'not_inspected';
  rating: null;
  note: string;
  mediaIds: string[];
  finalLabel: null;
  observationDate: string | null;
  observedAt: string;
};

export type StoredInspection = {
  inspectionId: string;
  unitId: string;
  tenancyId: string;
  kind: InspectionKind;
  baselineId: string | null;
  step: InspectionStep;
  room: string | null;
  skippedAI: boolean;
  /** Last server-acknowledged revision (0 before first server commit). */
  revision: number;
  /** Monotonic local edit counter for UI/stale-advice checks. */
  localRevision: number;
  status: 'draft' | 'completed';
  checklist: Item[];
  observations: StoredObservation[];
  history: UninspectedHistoryEntry[];
  dirty: boolean;
  deleted: boolean;
  updatedAt: string;
};

export type StoredMediaRecord = {
  mediaId: string;
  mediaKind: MediaKind;
  owner: MediaOwner;
  room: string;
  itemIds: string[];
  observationDate: string | null;
  capturedAt: string | null;
  contentType: string;
  sizeBytes: number;
  checksum: string;
  /** Internal app-owned storage key; never serialized into server payloads. */
  storageKey: string;
  uploadState: MediaUploadState;
  serverVerified: boolean;
  remoteAvailable: boolean;
  cachedLocally: boolean;
  lastError: string | null;
  deleted: boolean;
  createdAt: string;
  updatedAt: string;
};

export type StoredWorkOrderLine = {
  itemId: string;
  room: string;
  name: string;
  action: 'repair' | 'replace';
  beforeRating: number | null;
  afterRating: number;
  note: string;
  mediaIds: string[];
  finalLabel: InspectionLabel | null;
  source: 'manual' | 'suggestion';
  estimateCents: number | null;
};

export type StoredWorkOrder = {
  workOrderId: string;
  inspectionId: string;
  unitId: string;
  tenancyId: string;
  status: string;
  priority: string;
  dueDate: string | null;
  contractorId: string | null;
  revision: number;
  lines: StoredWorkOrderLine[];
  deleted: boolean;
  updatedAt: string;
};

export type StoredContractor = {
  contractorId: string;
  name: string;
  trade: string;
  phone: string;
  email: string;
  revision: number;
  active: boolean;
  deletedAt: string | null;
  updatedAt: string;
};

export type StoredReply = {
  replyId: string;
  threadId: string | null;
  unitId: string;
  workOrderId: string | null;
  taskId: string | null;
  contractorId: string | null;
  direction: 'inbound' | 'outbound';
  subject: string | null;
  body: string;
  unread: boolean;
  receivedAt: string;
  deleted: boolean;
};

export type StoredEmailDraft = {
  draftId: string;
  workOrderId: string;
  unitId: string;
  contractorId: string | null;
  recipient: string;
  subject: string;
  body: string;
  attachmentMediaIds: string[];
  /** Explicit send is online-only; local storage never queues auto-send. */
  status: 'draft';
  updatedAt: string;
};

export type StoredUnit = Unit & {
  tenancyId?: string;
  baselineId?: string | null;
  inspectionId?: string | null;
  inspectionKind?: InspectionKind | null;
  items: Item[];
  deleted?: boolean;
  updatedAt: string;
};

export type ConflictDetail = {
  message: string;
  serverRevision: number | null;
  serverPayload: Record<string, unknown> | null;
  detectedAt: string;
};

export type OutboxOperation = {
  seq: number;
  operationId: string;
  kind: OutboxOperationKind;
  entityType: SyncEntityType;
  entityId: string;
  unitId: string | null;
  baseRevision: number | null;
  payload: Record<string, unknown>;
  mediaDependencies: string[];
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
  conflict: ConflictDetail | null;
  createdAt: string;
  updatedAt: string;
};

export type StoredTombstone = {
  entityType: SyncEntityType;
  entityId: string;
  unitId: string | null;
  cursor: number | null;
  deletedAt: string;
  reason: string | null;
};

export type SyncChangeEvent = {
  cursor: number;
  operationId: string;
  entityType: SyncEntityType;
  entityId: string;
  unitId: string | null;
  action: SyncAction;
  revision: number | null;
  occurredAt: string;
  payload: Record<string, unknown> | null;
};

export type SyncChangePage = {
  cursor: number;
  nextCursor: number;
  latestCursor: number;
  hasMore: boolean;
  changes: SyncChangeEvent[];
};

export type MissingMediaReport = {
  mediaId: string;
  inspectionId: string;
  unitId: string;
  mediaKind: MediaKind;
  room: string;
  itemIds: string[];
  serverVerified: boolean;
  canRedownload: boolean;
  unsentOriginalMissing: boolean;
  reason: 'missing_bytes' | 'checksum_mismatch';
};

export type SyncMetadata = {
  cursor: number;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  pendingCount: number;
  conflictCount: number;
  failedCount: number;
};

export type LocalDatabaseState = {
  schemaVersion: number;
  portfolioVersion: number;
  asOf: string;
  syncCursor: number;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  nextOutboxSeq: number;
  units: Record<string, StoredUnit>;
  contractors: Record<string, StoredContractor>;
  inspections: Record<string, StoredInspection>;
  media: Record<string, StoredMediaRecord>;
  workOrders: Record<string, StoredWorkOrder>;
  replies: Record<string, StoredReply>;
  emailDrafts: Record<string, StoredEmailDraft>;
  outbox: OutboxOperation[];
  deferredChanges: SyncChangeEvent[];
  appliedOperations: Record<string, { cursor: number | null; appliedAt: string }>;
  tombstones: Record<string, StoredTombstone>;
};

export type OpenDraftInput = {
  unitId: string;
  tenancyId?: string;
  inspectionId?: string;
  kind: InspectionKind;
  baselineId?: string | null;
  checklist?: Item[];
  taskId?: string;
  moveInDate?: string;
};

export type ObservationPatch = {
  itemId: string;
  state: 'pending' | 'rated' | 'not_inspected';
  rating: number | null;
  note: string;
  mediaIds?: string[];
  finalLabel?: InspectionLabel | null;
  observationDate?: string | null;
};

export type SaveInspectionEditInput = {
  inspectionId: string;
  observations?: ObservationPatch[];
  step?: InspectionStep;
  room?: string | null;
  skippedAI?: boolean;
  operationId?: string;
};

export type CaptureMediaInput = {
  mediaId?: string;
  mediaKind: MediaKind;
  owner: MediaOwner;
  room: string;
  itemIds: string[];
  observationDate: string | null;
  capturedAt: string | null;
  contentType: string;
  bytes: Uint8Array | ArrayBuffer;
  linkToObservation?: boolean;
  operationId?: string;
};

export type FinishInspectionInput = {
  inspectionId: string;
  selectedItemIds: string[];
  itemActions?: Record<string, 'repair' | 'replace'>;
  suggestionItemIds?: string[];
  completionDate?: string;
  dueDate?: string | null;
  taskId?: string | null;
  workOrderId?: string;
  operationId?: string;
};

export type SaveContractorInput = {
  contractorId?: string;
  name: string;
  trade: string;
  phone?: string;
  email?: string;
  operationId?: string;
};

export type ApplyPageResult = {
  appliedCount: number;
  skippedDuplicateCount: number;
  deferredByPending: SyncChangeEvent[];
  nextCursor: number;
};

export type AcknowledgeResult = {
  serverRevision?: number;
  serverPayload?: Record<string, unknown> | null;
  syncedAt?: string;
};

// ---------------------------------------------------------------------------
// Storage driver interfaces (SQLite on native, IndexedDB / localStorage on web)
// ---------------------------------------------------------------------------

export interface StateStore {
  load(): Promise<LocalDatabaseState | null>;
  save(state: LocalDatabaseState): Promise<void>;
}

export interface BinaryFileStore {
  writeBytes(storageKey: string, bytes: Uint8Array): Promise<void>;
  readBytes(storageKey: string): Promise<Uint8Array | null>;
  hasBytes(storageKey: string): Promise<boolean>;
  deleteBytes(storageKey: string): Promise<void>;
}

/**
 * Structural subset of Expo SDK 54's ``SQLiteDatabase`` (``expo-sqlite``).
 * Allows I1 to plug in native SQLite with zero compile-time dependency here.
 */
export interface SqlExecutor {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, ...params: unknown[]): Promise<unknown>;
  getFirstAsync<T = Record<string, unknown>>(source: string, ...params: unknown[]): Promise<T | null>;
  getAllAsync<T = Record<string, unknown>>(source: string, ...params: unknown[]): Promise<T[]>;
  withExclusiveTransactionAsync(task: (txn: SqlExecutor) => Promise<void>): Promise<void>;
}

export interface KeyValueDriver {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
}

export interface NativeFileDriver {
  writeBytes(relativeName: string, bytes: Uint8Array): Promise<void>;
  readBytes(relativeName: string): Promise<Uint8Array | null>;
  exists(relativeName: string): Promise<boolean>;
  remove(relativeName: string): Promise<void>;
}

/** Normalized native SQLite schema matching mobile/README.md offline design. */
export const LOCAL_SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS units (
  unit_id TEXT PRIMARY KEY NOT NULL,
  unit TEXT NOT NULL,
  building TEXT NOT NULL,
  move_in_date TEXT NOT NULL,
  move_out_date TEXT,
  stage TEXT NOT NULL,
  tenancy_id TEXT,
  baseline_id TEXT,
  inspection_id TEXT,
  inspection_kind TEXT,
  items_json TEXT NOT NULL,
  tasks_json TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contractors (
  contractor_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  trade TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inspections (
  inspection_id TEXT PRIMARY KEY NOT NULL,
  unit_id TEXT NOT NULL,
  tenancy_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  baseline_id TEXT,
  step TEXT NOT NULL,
  room TEXT,
  skipped_ai INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  local_revision INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  checklist_json TEXT NOT NULL,
  observations_json TEXT NOT NULL,
  history_json TEXT NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS media_records (
  media_id TEXT PRIMARY KEY NOT NULL,
  media_kind TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  tenancy_id TEXT NOT NULL,
  inspection_id TEXT NOT NULL,
  room TEXT NOT NULL,
  item_ids_json TEXT NOT NULL,
  observation_date TEXT,
  captured_at TEXT,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  upload_state TEXT NOT NULL,
  server_verified INTEGER NOT NULL DEFAULT 0,
  remote_available INTEGER NOT NULL DEFAULT 0,
  cached_locally INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_orders (
  work_order_id TEXT PRIMARY KEY NOT NULL,
  inspection_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  tenancy_id TEXT NOT NULL,
  status TEXT NOT NULL,
  priority TEXT NOT NULL,
  due_date TEXT,
  contractor_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  lines_json TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS replies (
  reply_id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT,
  unit_id TEXT NOT NULL,
  work_order_id TEXT,
  task_id TEXT,
  contractor_id TEXT,
  direction TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL,
  unread INTEGER NOT NULL DEFAULT 1,
  received_at TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS email_drafts (
  draft_id TEXT PRIMARY KEY NOT NULL,
  work_order_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  contractor_id TEXT,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  attachment_media_ids_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY NOT NULL,
  operation_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  unit_id TEXT,
  base_revision INTEGER,
  payload_json TEXT NOT NULL,
  media_dependencies_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  conflict_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS applied_operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  cursor INTEGER,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tombstones (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  unit_id TEXT,
  cursor INTEGER,
  deleted_at TEXT NOT NULL,
  reason TEXT,
  PRIMARY KEY (entity_type, entity_id)
);
`;

// ---------------------------------------------------------------------------
// Portable crypto & validation helpers (no Node-only imports)
// ---------------------------------------------------------------------------

const URI_PREFIXES = [
  'file:', 'http:', 'https:', 'content:', 'data:', 'blob:', 'javascript:', 'mailto:', 'tel:',
];

const LABELS_SET = new Set<string>(['normal_wear', 'damage', 'maintenance']);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Fallback(data: Uint8Array): string {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(n => n.toString(16).padStart(8, '0'))
    .join('');
}

export async function sha256Hex(input: Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (globalThis.crypto?.subtle) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', copy.buffer));
    return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Fallback(bytes);
}

let idCounter = 0;

export function generateOpaqueId(prefix: string): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '') || 'id';
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const buf = new Uint8Array(12);
    globalThis.crypto.getRandomValues(buf);
    const hex = Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
    return `${safePrefix}-${hex}`;
  }
  idCounter += 1;
  const rand = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  return `${safePrefix}-${Date.now().toString(36)}-${idCounter}-${rand}`;
}

export function isValidOpaqueId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 256) return false;
  if (value === '.' || value === '..' || value.includes('/') || value.includes('\\')) return false;
  const lower = value.toLowerCase();
  if (URI_PREFIXES.some(prefix => lower.startsWith(prefix))) return false;
  if (/\s/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function assertOpaqueId(value: unknown, field: string): string {
  if (!isValidOpaqueId(value)) {
    throw new StorageError(`Invalid ${field}.`, 'INVALID_ID');
  }
  return value;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function toUint8Array(input: Uint8Array | ArrayBuffer): Uint8Array {
  if (input instanceof Uint8Array) {
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    return copy;
  }
  return new Uint8Array(input.slice(0));
}

function tombstoneKey(entityType: SyncEntityType, entityId: string): string {
  return `${entityType}:${entityId}`;
}

// The server permits one operation to change several resources.
function changeKey(change: Pick<SyncChangeEvent, 'operationId' | 'entityType' | 'entityId'>): string {
  return JSON.stringify([change.operationId, change.entityType, change.entityId]);
}

function deriveStayKey(unitId: string, moveInDate: string): string {
  return `${encodeURIComponent(unitId)}:${moveInDate}`;
}

export function deriveTenancyId(unitId: string, moveInDate: string): string {
  return `stay:${deriveStayKey(unitId, moveInDate)}`;
}

export function deriveBaselineId(unitId: string, moveInDate: string): string {
  return `move_in:${deriveStayKey(unitId, moveInDate)}`;
}

export function deriveMoveOutInspectionId(unitId: string, moveInDate: string, taskId: string): string {
  return `move_out:${deriveStayKey(unitId, moveInDate)}:${encodeURIComponent(taskId)}`;
}

export function mediaStorageKey(mediaId: string): string {
  // Bound native filename lengths and keep distinct IDs distinct on case-insensitive filesystems.
  const bytes = new DataView(new ArrayBuffer(mediaId.length * 2));
  for (let i = 0; i < mediaId.length; i++) bytes.setUint16(i * 2, mediaId.charCodeAt(i));
  return 'media-v2/' + sha256Fallback(new Uint8Array(bytes.buffer));
}

export function createEmptyState(asOf = '2026-12-29'): LocalDatabaseState {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    portfolioVersion: 1,
    asOf,
    syncCursor: 0,
    lastSyncAt: null,
    lastSyncError: null,
    nextOutboxSeq: 1,
    units: {},
    contractors: {},
    inspections: {},
    media: {},
    workOrders: {},
    replies: {},
    emailDrafts: {},
    outbox: [],
    deferredChanges: [],
    appliedOperations: {},
    tombstones: {},
  };
}

// ---------------------------------------------------------------------------
// Built-in StateStore implementations
// ---------------------------------------------------------------------------

export class MemoryStateStore implements StateStore {
  private serialized: string | null = null;
  failNextSave = false;

  async load(): Promise<LocalDatabaseState | null> {
    if (this.serialized === null) return null;
    return JSON.parse(this.serialized) as LocalDatabaseState;
  }

  async save(state: LocalDatabaseState): Promise<void> {
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new StorageError('Simulated state persistence failure.', 'PERSISTENCE_FAILED');
    }
    this.serialized = JSON.stringify(state);
  }

  snapshotJson(): string | null {
    return this.serialized;
  }
}

export class KeyValueStateStore implements StateStore {
  private readonly driver: KeyValueDriver;
  private readonly key: string;

  constructor(driver: KeyValueDriver, key = 'managerpro.offline.state.v1') {
    this.driver = driver;
    this.key = key;
  }

  async load(): Promise<LocalDatabaseState | null> {
    const raw = await this.driver.getItem(this.key);
    if (!raw) return null;
    return JSON.parse(raw) as LocalDatabaseState;
  }

  async save(state: LocalDatabaseState): Promise<void> {
    await this.driver.setItem(this.key, JSON.stringify(state));
  }
}

export class IndexedDbStateStore implements StateStore {
  private readonly dbName: string;
  private readonly storeName = 'state';
  private readonly recordKey = 'snapshot';

  constructor(dbName = 'managerpro-offline-v1') {
    this.dbName = dbName;
  }

  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(this.storeName)) {
          request.result.createObjectStore(this.storeName);
        }
      };
      request.onerror = () => reject(request.error ?? new StorageError('Failed to open IndexedDB.'));
      request.onsuccess = () => resolve(request.result);
    });
  }

  async load(): Promise<LocalDatabaseState | null> {
    const db = await this.open();
    try {
      return await new Promise<LocalDatabaseState | null>((resolve, reject) => {
        const tx = db.transaction(this.storeName, 'readonly');
        const req = tx.objectStore(this.storeName).get(this.recordKey);
        req.onerror = () => reject(req.error ?? new StorageError('Failed to read IndexedDB state.'));
        req.onsuccess = () => {
          const raw = req.result;
          if (typeof raw === 'string') {
            resolve(JSON.parse(raw) as LocalDatabaseState);
          } else if (raw && typeof raw === 'object') {
            resolve(clone(raw as LocalDatabaseState));
          } else {
            resolve(null);
          }
        };
      });
    } finally {
      db.close();
    }
  }

  async save(state: LocalDatabaseState): Promise<void> {
    const db = await this.open();
    try {
      const encoded = JSON.stringify(state);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        tx.objectStore(this.storeName).put(encoded, this.recordKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new StorageError('Failed to commit IndexedDB state.'));
        tx.onabort = () => reject(tx.error ?? new StorageError('IndexedDB transaction aborted.'));
      });
    } finally {
      db.close();
    }
  }
}

export class SqliteStateStore implements StateStore {
  private readonly db: SqlExecutor;
  private initialized = false;

  constructor(db: SqlExecutor) {
    this.db = db;
  }

  async ensureSchema(): Promise<void> {
    if (this.initialized) return;
    await this.db.execAsync(LOCAL_SQLITE_SCHEMA);
    this.initialized = true;
  }

  async load(): Promise<LocalDatabaseState | null> {
    await this.ensureSchema();
    const metaRows = await this.db.getAllAsync<{ key: string; value: string }>(
      'SELECT key, value FROM meta',
    );
    if (metaRows.length === 0) return null;
    const meta = new Map(metaRows.map(row => [row.key, row.value]));
    const state = createEmptyState(meta.get('asOf') ?? '2026-12-29');
    state.schemaVersion = Number(meta.get('schemaVersion') ?? STORAGE_SCHEMA_VERSION);
    state.portfolioVersion = Number(meta.get('portfolioVersion') ?? 1);
    state.syncCursor = Number(meta.get('syncCursor') ?? 0);
    state.deferredChanges = JSON.parse(meta.get('deferredChanges') ?? '[]');
    state.lastSyncAt = meta.get('lastSyncAt') || null;
    state.lastSyncError = meta.get('lastSyncError') || null;
    state.nextOutboxSeq = Number(meta.get('nextOutboxSeq') ?? 1);

    const units = await this.db.getAllAsync<Record<string, unknown>>('SELECT * FROM units');
    for (const row of units) {
      const unitId = String(row.unit_id);
      state.units[unitId] = {
        unitId,
        unit: String(row.unit),
        building: String(row.building),
        moveInDate: String(row.move_in_date),
        moveOutDate: row.move_out_date == null ? null : String(row.move_out_date),
        stage: String(row.stage),
        tenancyId: row.tenancy_id == null ? undefined : String(row.tenancy_id),
        baselineId: row.baseline_id == null ? null : String(row.baseline_id),
        inspectionId: row.inspection_id == null ? null : String(row.inspection_id),
        inspectionKind: (row.inspection_kind as InspectionKind | null) ?? null,
        items: JSON.parse(String(row.items_json)),
        tasks: JSON.parse(String(row.tasks_json)),
        deleted: Boolean(row.deleted),
        updatedAt: String(row.updated_at),
      };
    }

    const contractors = await this.db.getAllAsync<Record<string, unknown>>('SELECT * FROM contractors');
    for (const row of contractors) {
      const contractorId = String(row.contractor_id);
      state.contractors[contractorId] = {
        contractorId,
        name: String(row.name),
        trade: String(row.trade),
        phone: String(row.phone),
        email: String(row.email),
        revision: Number(row.revision),
        active: Boolean(row.active),
        deletedAt: row.deleted_at == null ? null : String(row.deleted_at),
        updatedAt: String(row.updated_at),
      };
    }

    const inspections = await this.db.getAllAsync<Record<string, unknown>>('SELECT * FROM inspections');
    for (const row of inspections) {
      const inspectionId = String(row.inspection_id);
      state.inspections[inspectionId] = {
        inspectionId,
        unitId: String(row.unit_id),
        tenancyId: String(row.tenancy_id),
        kind: row.kind as InspectionKind,
        baselineId: row.baseline_id == null ? null : String(row.baseline_id),
        step: row.step as InspectionStep,
        room: row.room == null ? null : String(row.room),
        skippedAI: Boolean(row.skipped_ai),
        revision: Number(row.revision),
        localRevision: Number(row.local_revision),
        status: row.status as 'draft' | 'completed',
        checklist: JSON.parse(String(row.checklist_json)),
        observations: JSON.parse(String(row.observations_json)),
        history: JSON.parse(String(row.history_json)),
        dirty: Boolean(row.dirty),
        deleted: Boolean(row.deleted),
        updatedAt: String(row.updated_at),
      };
    }

    const mediaRows = await this.db.getAllAsync<Record<string, unknown>>('SELECT * FROM media_records');
    for (const row of mediaRows) {
      const mediaId = String(row.media_id);
      state.media[mediaId] = {
        mediaId,
        mediaKind: row.media_kind as MediaKind,
        owner: {
          unitId: String(row.unit_id),
          tenancyId: String(row.tenancy_id),
          inspectionId: String(row.inspection_id),
        },
        room: String(row.room),
        itemIds: JSON.parse(String(row.item_ids_json)),
        observationDate: row.observation_date == null ? null : String(row.observation_date),
        capturedAt: row.captured_at == null ? null : String(row.captured_at),
        contentType: String(row.content_type),
        sizeBytes: Number(row.size_bytes),
        checksum: String(row.checksum),
        storageKey: String(row.storage_key),
        uploadState: row.upload_state as MediaUploadState,
        serverVerified: Boolean(row.server_verified),
        remoteAvailable: Boolean(row.remote_available),
        cachedLocally: Boolean(row.cached_locally),
        lastError: row.last_error == null ? null : String(row.last_error),
        deleted: Boolean(row.deleted),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      };
    }

    const orderRows = await this.db.getAllAsync<Record<string, unknown>>('SELECT * FROM work_orders');
    for (const row of orderRows) {
      const workOrderId = String(row.work_order_id);
      state.workOrders[workOrderId] = {
        workOrderId,
        inspectionId: String(row.inspection_id),
        unitId: String(row.unit_id),
        tenancyId: String(row.tenancy_id),
        status: String(row.status),
        priority: String(row.priority),
        dueDate: row.due_date == null ? null : String(row.due_date),
        contractorId: row.contractor_id == null ? null : String(row.contractor_id),
        revision: Number(row.revision),
        lines: JSON.parse(String(row.lines_json)),
        deleted: Boolean(row.deleted),
        updatedAt: String(row.updated_at),
      };
    }

    const replyRows = await this.db.getAllAsync<Record<string, unknown>>('SELECT * FROM replies');
    for (const row of replyRows) {
      const replyId = String(row.reply_id);
      state.replies[replyId] = {
        replyId,
        threadId: row.thread_id == null ? null : String(row.thread_id),
        unitId: String(row.unit_id),
        workOrderId: row.work_order_id == null ? null : String(row.work_order_id),
        taskId: row.task_id == null ? null : String(row.task_id),
        contractorId: row.contractor_id == null ? null : String(row.contractor_id),
        direction: row.direction as 'inbound' | 'outbound',
        subject: row.subject == null ? null : String(row.subject),
        body: String(row.body),
        unread: Boolean(row.unread),
        receivedAt: String(row.received_at),
        deleted: Boolean(row.deleted),
      };
    }

    const draftRows = await this.db.getAllAsync<Record<string, unknown>>('SELECT * FROM email_drafts');
    for (const row of draftRows) {
      const draftId = String(row.draft_id);
      state.emailDrafts[draftId] = {
        draftId,
        workOrderId: String(row.work_order_id),
        unitId: String(row.unit_id),
        contractorId: row.contractor_id == null ? null : String(row.contractor_id),
        recipient: String(row.recipient),
        subject: String(row.subject),
        body: String(row.body),
        attachmentMediaIds: JSON.parse(String(row.attachment_media_ids_json)),
        status: 'draft',
        updatedAt: String(row.updated_at),
      };
    }

    const outboxRows = await this.db.getAllAsync<Record<string, unknown>>(
      'SELECT * FROM outbox ORDER BY seq ASC',
    );
    for (const row of outboxRows) {
      state.outbox.push({
        seq: Number(row.seq),
        operationId: String(row.operation_id),
        kind: row.kind as OutboxOperationKind,
        entityType: row.entity_type as SyncEntityType,
        entityId: String(row.entity_id),
        unitId: row.unit_id == null ? null : String(row.unit_id),
        baseRevision: row.base_revision == null ? null : Number(row.base_revision),
        payload: JSON.parse(String(row.payload_json)),
        mediaDependencies: JSON.parse(String(row.media_dependencies_json)),
        status: row.status as OutboxStatus,
        attempts: Number(row.attempts),
        lastError: row.last_error == null ? null : String(row.last_error),
        conflict: row.conflict_json == null ? null : JSON.parse(String(row.conflict_json)),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      });
    }

    const appliedRows = await this.db.getAllAsync<Record<string, unknown>>(
      'SELECT operation_id, cursor, applied_at FROM applied_operations',
    );
    for (const row of appliedRows) {
      state.appliedOperations[String(row.operation_id)] = {
        cursor: row.cursor == null ? null : Number(row.cursor),
        appliedAt: String(row.applied_at),
      };
    }

    const tombRows = await this.db.getAllAsync<Record<string, unknown>>('SELECT * FROM tombstones');
    for (const row of tombRows) {
      const entityType = row.entity_type as SyncEntityType;
      const entityId = String(row.entity_id);
      state.tombstones[tombstoneKey(entityType, entityId)] = {
        entityType,
        entityId,
        unitId: row.unit_id == null ? null : String(row.unit_id),
        cursor: row.cursor == null ? null : Number(row.cursor),
        deletedAt: String(row.deleted_at),
        reason: row.reason == null ? null : String(row.reason),
      };
    }

    return state;
  }

  async save(state: LocalDatabaseState): Promise<void> {
    await this.ensureSchema();
    await this.db.withExclusiveTransactionAsync(async txn => {
      for (const table of [
        'meta',
        'units',
        'contractors',
        'inspections',
        'media_records',
        'work_orders',
        'replies',
        'email_drafts',
        'outbox',
        'applied_operations',
        'tombstones',
      ]) {
        await txn.runAsync(`DELETE FROM ${table}`);
      }

      const metaEntries: [string, string][] = [
        ['schemaVersion', String(state.schemaVersion)],
        ['portfolioVersion', String(state.portfolioVersion)],
        ['asOf', state.asOf],
        ['syncCursor', String(state.syncCursor)],
        ['deferredChanges', JSON.stringify(state.deferredChanges ?? [])],
        ['lastSyncAt', state.lastSyncAt ?? ''],
        ['lastSyncError', state.lastSyncError ?? ''],
        ['nextOutboxSeq', String(state.nextOutboxSeq)],
      ];
      for (const [k, v] of metaEntries) {
        await txn.runAsync('INSERT INTO meta (key, value) VALUES (?, ?)', k, v);
      }

      for (const u of Object.values(state.units)) {
        await txn.runAsync(
          `INSERT INTO units (
            unit_id, unit, building, move_in_date, move_out_date, stage,
            tenancy_id, baseline_id, inspection_id, inspection_kind,
            items_json, tasks_json, deleted, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          u.unitId,
          u.unit,
          u.building,
          u.moveInDate,
          u.moveOutDate,
          u.stage,
          u.tenancyId ?? null,
          u.baselineId ?? null,
          u.inspectionId ?? null,
          u.inspectionKind ?? null,
          JSON.stringify(u.items),
          JSON.stringify(u.tasks),
          u.deleted ? 1 : 0,
          u.updatedAt,
        );
      }

      for (const c of Object.values(state.contractors)) {
        await txn.runAsync(
          `INSERT INTO contractors (
            contractor_id, name, trade, phone, email, revision, active, deleted_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          c.contractorId,
          c.name,
          c.trade,
          c.phone,
          c.email,
          c.revision,
          c.active ? 1 : 0,
          c.deletedAt,
          c.updatedAt,
        );
      }

      for (const ins of Object.values(state.inspections)) {
        await txn.runAsync(
          `INSERT INTO inspections (
            inspection_id, unit_id, tenancy_id, kind, baseline_id, step, room,
            skipped_ai, revision, local_revision, status, checklist_json,
            observations_json, history_json, dirty, deleted, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ins.inspectionId,
          ins.unitId,
          ins.tenancyId,
          ins.kind,
          ins.baselineId,
          ins.step,
          ins.room,
          ins.skippedAI ? 1 : 0,
          ins.revision,
          ins.localRevision,
          ins.status,
          JSON.stringify(ins.checklist),
          JSON.stringify(ins.observations),
          JSON.stringify(ins.history),
          ins.dirty ? 1 : 0,
          ins.deleted ? 1 : 0,
          ins.updatedAt,
        );
      }

      for (const m of Object.values(state.media)) {
        await txn.runAsync(
          `INSERT INTO media_records (
            media_id, media_kind, unit_id, tenancy_id, inspection_id, room,
            item_ids_json, observation_date, captured_at, content_type, size_bytes,
            checksum, storage_key, upload_state, server_verified, remote_available,
            cached_locally, last_error, deleted, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          m.mediaId,
          m.mediaKind,
          m.owner.unitId,
          m.owner.tenancyId,
          m.owner.inspectionId,
          m.room,
          JSON.stringify(m.itemIds),
          m.observationDate,
          m.capturedAt,
          m.contentType,
          m.sizeBytes,
          m.checksum,
          m.storageKey,
          m.uploadState,
          m.serverVerified ? 1 : 0,
          m.remoteAvailable ? 1 : 0,
          m.cachedLocally ? 1 : 0,
          m.lastError,
          m.deleted ? 1 : 0,
          m.createdAt,
          m.updatedAt,
        );
      }

      for (const wo of Object.values(state.workOrders)) {
        await txn.runAsync(
          `INSERT INTO work_orders (
            work_order_id, inspection_id, unit_id, tenancy_id, status, priority,
            due_date, contractor_id, revision, lines_json, deleted, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          wo.workOrderId,
          wo.inspectionId,
          wo.unitId,
          wo.tenancyId,
          wo.status,
          wo.priority,
          wo.dueDate,
          wo.contractorId,
          wo.revision,
          JSON.stringify(wo.lines),
          wo.deleted ? 1 : 0,
          wo.updatedAt,
        );
      }

      for (const r of Object.values(state.replies)) {
        await txn.runAsync(
          `INSERT INTO replies (
            reply_id, thread_id, unit_id, work_order_id, task_id, contractor_id,
            direction, subject, body, unread, received_at, deleted
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.replyId,
          r.threadId,
          r.unitId,
          r.workOrderId,
          r.taskId,
          r.contractorId,
          r.direction,
          r.subject,
          r.body,
          r.unread ? 1 : 0,
          r.receivedAt,
          r.deleted ? 1 : 0,
        );
      }

      for (const d of Object.values(state.emailDrafts)) {
        await txn.runAsync(
          `INSERT INTO email_drafts (
            draft_id, work_order_id, unit_id, contractor_id, recipient,
            subject, body, attachment_media_ids_json, status, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          d.draftId,
          d.workOrderId,
          d.unitId,
          d.contractorId,
          d.recipient,
          d.subject,
          d.body,
          JSON.stringify(d.attachmentMediaIds),
          d.status,
          d.updatedAt,
        );
      }

      for (const op of state.outbox) {
        await txn.runAsync(
          `INSERT INTO outbox (
            seq, operation_id, kind, entity_type, entity_id, unit_id, base_revision,
            payload_json, media_dependencies_json, status, attempts, last_error,
            conflict_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          op.seq,
          op.operationId,
          op.kind,
          op.entityType,
          op.entityId,
          op.unitId,
          op.baseRevision,
          JSON.stringify(op.payload),
          JSON.stringify(op.mediaDependencies),
          op.status,
          op.attempts,
          op.lastError,
          op.conflict ? JSON.stringify(op.conflict) : null,
          op.createdAt,
          op.updatedAt,
        );
      }

      for (const [opId, info] of Object.entries(state.appliedOperations)) {
        await txn.runAsync(
          'INSERT INTO applied_operations (operation_id, cursor, applied_at) VALUES (?, ?, ?)',
          opId,
          info.cursor,
          info.appliedAt,
        );
      }

      for (const tomb of Object.values(state.tombstones)) {
        await txn.runAsync(
          `INSERT INTO tombstones (entity_type, entity_id, unit_id, cursor, deleted_at, reason)
           VALUES (?, ?, ?, ?, ?, ?)`,
          tomb.entityType,
          tomb.entityId,
          tomb.unitId,
          tomb.cursor,
          tomb.deletedAt,
          tomb.reason,
        );
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Built-in BinaryFileStore implementations
// ---------------------------------------------------------------------------

export class MemoryBinaryStore implements BinaryFileStore {
  private readonly blobs = new Map<string, Uint8Array>();
  failNextWrite = false;

  async writeBytes(storageKey: string, bytes: Uint8Array): Promise<void> {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new StorageError('Simulated media file write failure.', 'BINARY_WRITE_FAILED');
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    this.blobs.set(storageKey, copy);
  }

  async readBytes(storageKey: string): Promise<Uint8Array | null> {
    const stored = this.blobs.get(storageKey);
    if (!stored) return null;
    const copy = new Uint8Array(stored.byteLength);
    copy.set(stored);
    return copy;
  }

  async hasBytes(storageKey: string): Promise<boolean> {
    return this.blobs.has(storageKey);
  }

  async deleteBytes(storageKey: string): Promise<void> {
    this.blobs.delete(storageKey);
  }

  keys(): string[] {
    return [...this.blobs.keys()];
  }
}

export class IndexedDbBinaryStore implements BinaryFileStore {
  private readonly dbName: string;
  private readonly storeName = 'blobs';

  constructor(dbName = 'managerpro-media-v1') {
    this.dbName = dbName;
  }

  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(this.storeName)) {
          req.result.createObjectStore(this.storeName);
        }
      };
      req.onerror = () => reject(req.error ?? new StorageError('Failed to open media IndexedDB.'));
      req.onsuccess = () => resolve(req.result);
    });
  }

  async writeBytes(storageKey: string, bytes: Uint8Array): Promise<void> {
    const db = await this.open();
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        tx.objectStore(this.storeName).put(copy.buffer, storageKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new StorageError('Failed to write media blob.'));
        tx.onabort = () => reject(tx.error ?? new StorageError('Media blob transaction aborted.'));
      });
    } finally {
      db.close();
    }
  }

  async readBytes(storageKey: string): Promise<Uint8Array | null> {
    const db = await this.open();
    try {
      return await new Promise<Uint8Array | null>((resolve, reject) => {
        const tx = db.transaction(this.storeName, 'readonly');
        const req = tx.objectStore(this.storeName).get(storageKey);
        req.onerror = () => reject(req.error ?? new StorageError('Failed to read media blob.'));
        req.onsuccess = () => {
          const val = req.result;
          if (val instanceof ArrayBuffer) resolve(new Uint8Array(val));
          else if (val instanceof Uint8Array) resolve(new Uint8Array(val));
          else resolve(null);
        };
      });
    } finally {
      db.close();
    }
  }

  async hasBytes(storageKey: string): Promise<boolean> {
    const data = await this.readBytes(storageKey);
    return data !== null;
  }

  async deleteBytes(storageKey: string): Promise<void> {
    const db = await this.open();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        tx.objectStore(this.storeName).delete(storageKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new StorageError('Failed to delete media blob.'));
      });
    } finally {
      db.close();
    }
  }
}

export class NativeFileBinaryStore implements BinaryFileStore {
  private readonly driver: NativeFileDriver;

  constructor(driver: NativeFileDriver) {
    this.driver = driver;
  }

  private safeRelativeName(storageKey: string): string {
    return storageKey.replace(/[^a-zA-Z0-9._-]/g, '_');
  }

  async writeBytes(storageKey: string, bytes: Uint8Array): Promise<void> {
    await this.driver.writeBytes(this.safeRelativeName(storageKey), bytes);
  }

  async readBytes(storageKey: string): Promise<Uint8Array | null> {
    return this.driver.readBytes(this.safeRelativeName(storageKey));
  }

  async hasBytes(storageKey: string): Promise<boolean> {
    return this.driver.exists(this.safeRelativeName(storageKey));
  }

  async deleteBytes(storageKey: string): Promise<void> {
    await this.driver.remove(this.safeRelativeName(storageKey));
  }
}

// ---------------------------------------------------------------------------
// LocalRepository: single source of truth for offline UI and sync engine
// ---------------------------------------------------------------------------

export type LocalRepositoryOptions = {
  stateStore: StateStore;
  binaryStore: BinaryFileStore;
  now?: () => Date;
  idGenerator?: (prefix: string) => string;
};

export class LocalRepository {
  private readonly stateStore: StateStore;
  private readonly binaryStore: BinaryFileStore;
  private readonly now: () => Date;
  private readonly genId: (prefix: string) => string;
  private cache: LocalDatabaseState | null = null;
  private lock: Promise<void> = Promise.resolve();

  constructor(options: LocalRepositoryOptions) {
    this.stateStore = options.stateStore;
    this.binaryStore = options.binaryStore;
    this.now = options.now ?? (() => new Date());
    this.genId = options.idGenerator ?? generateOpaqueId;
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private async loadState(): Promise<LocalDatabaseState> {
    if (this.cache !== null) return this.cache;
    const loaded = await this.stateStore.load();
    this.cache = loaded ? clone(loaded) : createEmptyState();
    return this.cache;
  }

  private async serialize<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async mutate<T>(
    fn: (state: LocalDatabaseState) => T | Promise<T>,
    copy?: { storageKey: string; bytes: Uint8Array; checksum: string },
  ): Promise<T> {
    return this.serialize(async () => {
      const current = await this.loadState();
      const draft = clone(current);
      const result = await fn(draft);
      // Validate ownership and uniqueness before touching any bytes. Keep rollback
      // inside the same lock so it cannot delete the next capture's file.
      try {
        if (copy) {
          await this.binaryStore.writeBytes(copy.storageKey, copy.bytes);
          const stored = await this.binaryStore.readBytes(copy.storageKey);
          if (!stored || stored.length !== copy.bytes.length || await sha256Hex(stored) !== copy.checksum) {
            throw new StorageError('Incomplete local media copy.', 'INCOMPLETE_COPY');
          }
        }
        await this.stateStore.save(draft);
      } catch (error) {
        if (copy) await this.binaryStore.deleteBytes(copy.storageKey);
        throw error;
      }
      this.cache = draft;
      return result;
    });
  }

  private async readOnly<T>(fn: (state: LocalDatabaseState) => T | Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const current = await this.loadState();
      return fn(current);
    });
  }

  private hasPendingOp(
    state: LocalDatabaseState,
    entityType: SyncEntityType,
    entityId: string,
    unitId: string | null = null,
  ): boolean {
    return state.outbox.some(op => {
      if (
        entityType === 'apartment_status' &&
        op.kind === 'inspection_finish' &&
        op.unitId !== null &&
        (op.unitId === unitId || op.unitId === entityId)
      ) {
        return true;
      }
      if (op.entityId !== entityId) return false;
      if (op.entityType === entityType) return true;
      if (
        (entityType === 'inspection' && op.entityType === 'inspection_completion') ||
        (entityType === 'inspection_completion' && op.entityType === 'inspection')
      ) {
        return true;
      }
      return false;
    });
  }

  private enqueue(
    state: LocalDatabaseState,
    entry: Omit<OutboxOperation, 'seq' | 'status' | 'attempts' | 'lastError' | 'conflict' | 'createdAt' | 'updatedAt'>,
  ): OutboxOperation {
    const ts = this.timestamp();
    const op: OutboxOperation = {
      ...entry,
      seq: state.nextOutboxSeq++,
      status: 'pending',
      attempts: 0,
      lastError: null,
      conflict: null,
      createdAt: ts,
      updatedAt: ts,
    };
    state.outbox.push(op);
    return op;
  }

  private enqueueMediaUpload(state: LocalDatabaseState, file: StoredMediaRecord, operationId: string) {
    const { mediaId, mediaKind, contentType, sizeBytes, owner, room, itemIds, observationDate,
      capturedAt, checksum } = file;
    return this.enqueue(state, {
      operationId, kind: 'media_upload', entityType: 'media', entityId: mediaId, unitId: owner.unitId,
      baseRevision: 0, mediaDependencies: [],
      payload: { mediaId, mediaKind, contentType, sizeBytes, owner: clone(owner), room, itemIds: [...itemIds],
        observationDate, capturedAt, checksum },
    });
  }

  private buildInspectionPutPayload(
    inspection: StoredInspection,
    operationId: string,
    baseRevision: number,
    changedItemIds?: Iterable<string>,
  ): Record<string, unknown> {
    const filter = changedItemIds ? new Set(changedItemIds) : null;
    const observations = inspection.observations
      .filter(obs => !filter || filter.has(obs.itemId))
      .map(obs => {
        const entry: Record<string, unknown> = {
          itemId: obs.itemId,
          state: obs.state,
          rating: obs.rating,
          note: obs.note,
          mediaIds: [...obs.mediaIds],
          finalLabel: obs.finalLabel,
        };
        if (obs.observationDate !== null) {
          entry.observationDate = obs.observationDate;
        }
        return entry;
      });
    return {
      operationId,
      inspectionId: inspection.inspectionId,
      unitId: inspection.unitId,
      tenancyId: inspection.tenancyId,
      kind: inspection.kind,
      baselineId: inspection.baselineId,
      revision: baseRevision,
      step: inspection.step,
      observations,
    };
  }

  private unverifiedMediaDeps(state: LocalDatabaseState, mediaIds: Iterable<string>): string[] {
    const deps: string[] = [];
    const seen = new Set<string>();
    for (const mediaId of mediaIds) {
      if (seen.has(mediaId)) continue;
      seen.add(mediaId);
      const record = state.media[mediaId];
      if (!record || record.uploadState !== 'verified' || !record.serverVerified) {
        deps.push(mediaId);
      }
    }
    return deps;
  }

  // -------------------------------------------------------------------------
  // Portfolio, unit, contractor, task, and reply reads/seeding
  // -------------------------------------------------------------------------

  async seedFromPortfolio(
    portfolio: Portfolio,
    unitItems: Record<string, Item[]> = {},
  ): Promise<void> {
    await this.mutate(state => {
      const ts = this.timestamp();
      state.portfolioVersion = portfolio.version;
      state.asOf = portfolio.asOf;

      for (const unit of portfolio.units) {
        const existing = state.units[unit.unitId];
        const items = unitItems[unit.unitId] ?? existing?.items ?? [];
        // The starter index is a seed. Replaying it after a pull must not reopen
        // completed moves or undo synced dates and to-dos.
        const keepWork = existing && (state.syncCursor > 0 || state.outbox.some(
          op => (op.entityType === 'task' || op.kind === 'inspection_finish' ||
            op.entityType === 'apartment_status') && op.unitId === unit.unitId,
        ));
        const movingIn = unit.tasks.some(task => task.kind === 'Move-in' && task.status === 'Open');
        const tenancyId = existing?.tenancyId ?? deriveTenancyId(unit.unitId, unit.moveInDate);
        const baselineId = existing?.baselineId ?? (items.length > 0 ? deriveBaselineId(unit.unitId, unit.moveInDate) : null);

        state.units[unit.unitId] = {
          ...unit,
          tasks: keepWork ? existing.tasks : clone(unit.tasks),
          stage: keepWork ? existing.stage : unit.stage,
          moveInDate: keepWork ? existing.moveInDate : unit.moveInDate,
          moveOutDate: keepWork ? existing.moveOutDate : unit.moveOutDate,
          tenancyId,
          baselineId,
          inspectionId: existing?.inspectionId ?? (movingIn ? deriveBaselineId(unit.unitId, unit.moveInDate) : null),
          inspectionKind: existing?.inspectionKind ?? (movingIn ? 'move_in' : null),
          items: clone(items),
          deleted: false,
          updatedAt: ts,
        };

        // Import sample/demo quote replies into local inbox replies if not already stored.
        for (const task of unit.tasks) {
          if (task.quote?.reply) {
            const replyId = `quote-reply:${task.taskId}`;
            if (!state.replies[replyId] && !state.tombstones[tombstoneKey('reply', replyId)]) {
              state.replies[replyId] = {
                replyId,
                threadId: `thread:${task.taskId}`,
                unitId: unit.unitId,
                workOrderId: null,
                taskId: task.taskId,
                contractorId: task.quote.contractorId,
                direction: 'inbound',
                subject: `Estimate reply · ${unit.building} ${unit.unit}`,
                body: task.quote.reply,
                unread: true,
                receivedAt: ts,
                deleted: false,
              };
            }
          }
        }
      }

      for (const contractor of portfolio.contractors) {
        if (this.hasPendingOp(state, 'contractor', contractor.contractorId)) continue;
        if (state.tombstones[tombstoneKey('contractor', contractor.contractorId)]) continue;
        if (state.contractors[contractor.contractorId]) continue;
        state.contractors[contractor.contractorId] = {
          contractorId: contractor.contractorId,
          name: contractor.name,
          trade: contractor.trade,
          phone: contractor.phone,
          email: contractor.email,
          revision: 1,
          active: true,
          deletedAt: null,
          updatedAt: ts,
        };
      }
    });
  }

  async saveUnitItems(
    unitId: string,
    items: Item[],
    metadata?: {
      tenancyId?: string;
      baselineId?: string | null;
      inspectionId?: string | null;
      inspectionKind?: InspectionKind | null;
    },
  ): Promise<StoredUnit> {
    assertOpaqueId(unitId, 'unitId');
    return this.mutate(state => {
      const unit = state.units[unitId];
      if (!unit || unit.deleted) {
        throw new StorageError(`Unknown unit: ${unitId}`, 'NOT_FOUND');
      }
      unit.items = clone(items);
      if (metadata?.tenancyId !== undefined) unit.tenancyId = metadata.tenancyId;
      if (metadata?.baselineId !== undefined) unit.baselineId = metadata.baselineId;
      if (metadata?.inspectionId !== undefined) unit.inspectionId = metadata.inspectionId;
      if (metadata?.inspectionKind !== undefined) unit.inspectionKind = metadata.inspectionKind;
      unit.updatedAt = this.timestamp();
      return clone(unit);
    });
  }

  async getPortfolio(): Promise<Portfolio> {
    return this.readOnly(state => {
      const units: Unit[] = Object.values(state.units)
        .filter(u => !u.deleted)
        .map(u => ({
          unitId: u.unitId,
          unit: u.unit,
          building: u.building,
          moveInDate: u.moveInDate,
          moveOutDate: u.moveOutDate,
          stage: u.stage,
          tasks: clone(u.tasks),
        }));
      const contractors = Object.values(state.contractors)
        .filter(c => c.active && !c.deletedAt)
        .map(c => ({
          contractorId: c.contractorId,
          name: c.name,
          trade: c.trade,
          phone: c.phone,
          email: c.email,
        }));
      return {
        version: state.portfolioVersion,
        asOf: state.asOf,
        units,
        contractors,
      };
    });
  }

  async getUnit(unitId: string): Promise<StoredUnit | null> {
    return this.readOnly(state => {
      const unit = state.units[unitId];
      return unit && !unit.deleted ? clone(unit) : null;
    });
  }

  async listUnits(): Promise<StoredUnit[]> {
    return this.readOnly(state =>
      Object.values(state.units)
        .filter(u => !u.deleted)
        .map(u => clone(u)),
    );
  }

  async listPendingWork(): Promise<{ unit: Unit; tasks: Task[]; workOrders: StoredWorkOrder[] }[]> {
    return this.readOnly(state => {
      const result: { unit: Unit; tasks: Task[]; workOrders: StoredWorkOrder[] }[] = [];
      for (const unit of Object.values(state.units)) {
        if (unit.deleted) continue;
        const openTasks = unit.tasks.filter(t => t.status !== 'Completed' && t.status !== 'Resolved');
        const openOrders = Object.values(state.workOrders).filter(
          wo => !wo.deleted && wo.unitId === unit.unitId && wo.status !== 'Completed',
        );
        if (openTasks.length > 0 || openOrders.length > 0) {
          result.push({
            unit: {
              unitId: unit.unitId,
              unit: unit.unit,
              building: unit.building,
              moveInDate: unit.moveInDate,
              moveOutDate: unit.moveOutDate,
              stage: unit.stage,
              tasks: clone(unit.tasks),
            },
            tasks: clone(openTasks),
            workOrders: clone(openOrders),
          });
        }
      }
      return result;
    });
  }

  // -------------------------------------------------------------------------
  // Inspection drafts & atomic observation edits (D2 + D5 compliant)
  // -------------------------------------------------------------------------

  async openInspectionDraft(input: OpenDraftInput): Promise<StoredInspection> {
    assertOpaqueId(input.unitId, 'unitId');
    return this.mutate(state => {
      const unit = state.units[input.unitId];
      const moveInDate = input.moveInDate ?? unit?.moveInDate;
      if (!moveInDate && !input.tenancyId) {
        throw new StorageError('Unit move-in date or tenancyId is required to open an inspection.', 'INVALID_INPUT');
      }

      const tenancyId = input.tenancyId ?? unit?.tenancyId ?? deriveTenancyId(input.unitId, moveInDate!);
      assertOpaqueId(tenancyId, 'tenancyId');

      let inspectionId = input.inspectionId ??
        (unit?.inspectionKind === input.kind && tenancyId === unit.tenancyId ? unit.inspectionId : null);
      if (!inspectionId) {
        if (input.kind === 'move_in') {
          inspectionId = deriveBaselineId(input.unitId, moveInDate!);
        } else {
          const taskId =
            input.taskId ??
            unit?.tasks.find(t => t.kind === 'Move-out' && t.status === 'Open')?.taskId;
          if (!taskId) {
            throw new StorageError('A move-out inspection requires an open Move-out task or inspectionId.', 'INVALID_INPUT');
          }
          inspectionId = deriveMoveOutInspectionId(input.unitId, moveInDate!, taskId);
        }
      }
      assertOpaqueId(inspectionId, 'inspectionId');

      const existing = state.inspections[inspectionId];
      if (existing && !existing.deleted) {
        if (existing.unitId !== input.unitId || existing.tenancyId !== tenancyId || existing.kind !== input.kind) {
          throw new StorageError('Inspection belongs to another stay.', 'INVALID_OWNER');
        }
        return clone(existing);
      }

      const baselineId =
        input.kind === 'move_in'
          ? null
          : input.baselineId ?? unit?.baselineId ?? deriveBaselineId(input.unitId, moveInDate!);
      if (input.kind === 'move_out') {
        assertOpaqueId(baselineId, 'baselineId');
        if (baselineId === inspectionId) {
          throw new StorageError('Move-out baselineId cannot equal inspectionId.', 'INVALID_INPUT');
        }
      }

      const checklist = input.checklist ?? unit?.items ?? [];
      if (!Array.isArray(checklist) || checklist.length === 0) {
        throw new StorageError('A non-empty checklist is required to start an inspection.', 'INVALID_CHECKLIST');
      }
      const seenItems = new Set<string>();
      for (const item of checklist) {
        assertOpaqueId(item.itemId, 'checklist.itemId');
        if (seenItems.has(item.itemId)) {
          throw new StorageError(`Duplicate checklist itemId: ${item.itemId}`, 'INVALID_CHECKLIST');
        }
        seenItems.add(item.itemId);
      }

      const ts = this.timestamp();
      const draft: StoredInspection = {
        inspectionId,
        unitId: input.unitId,
        tenancyId,
        kind: input.kind,
        baselineId,
        step: 'capture',
        room: null,
        skippedAI: false,
        revision: 0,
        localRevision: 0,
        status: 'draft',
        checklist: clone(checklist),
        observations: checklist.map(item => ({
          itemId: item.itemId,
          state: 'pending',
          rating: null,
          note: '',
          mediaIds: [],
          finalLabel: null,
          observationDate: null,
        })),
        history: [],
        dirty: false,
        deleted: false,
        updatedAt: ts,
      };
      state.inspections[inspectionId] = draft;
      return clone(draft);
    });
  }

  async getInspection(inspectionId: string): Promise<StoredInspection | null> {
    return this.readOnly(state => {
      const ins = state.inspections[inspectionId];
      return ins && !ins.deleted ? clone(ins) : null;
    });
  }

  async getCompletedInspection(unitId: string, tenancyId: string): Promise<StoredInspection | null> {
    return this.readOnly(state => {
      const completed = Object.values(state.inspections)
        .filter(ins => !ins.deleted && ins.unitId === unitId && ins.tenancyId === tenancyId && ins.status === 'completed')
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return completed.length ? clone(completed[0]) : null;
    });
  }

  async getUnitActiveInspection(unitId: string): Promise<StoredInspection | null> {
    return this.readOnly(state => {
      const active = Object.values(state.inspections)
        .filter(ins => !ins.deleted && ins.unitId === unitId && ins.status === 'draft')
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return active[0] ? clone(active[0]) : null;
    });
  }

  /**
   * Atomically update local draft observations/step/room/skippedAI AND enqueue
   * (or coalesce into an unsent) outgoing inspection_upsert operation in ONE
   * local transaction. Never triggers AI or completion exports (D5/D6).
   */
  async saveInspectionEdit(
    input: SaveInspectionEditInput,
  ): Promise<{ inspection: StoredInspection; operation: OutboxOperation }> {
    assertOpaqueId(input.inspectionId, 'inspectionId');
    if (input.operationId !== undefined) {
      assertOpaqueId(input.operationId, 'operationId');
    }

    return this.mutate(state => {
      const ins = state.inspections[input.inspectionId];
      if (!ins || ins.deleted) {
        throw new StorageError(`Inspection not found: ${input.inspectionId}`, 'NOT_FOUND');
      }
      if (ins.status === 'completed') {
        throw new StorageError('Cannot edit a completed inspection.', 'INSPECTION_COMPLETED');
      }

      const ts = this.timestamp();
      const checklistById = new Map(ins.checklist.map(item => [item.itemId, item]));
      const obsById = new Map(ins.observations.map(obs => [obs.itemId, obs]));
      const touchedItemIds: string[] = [];

      for (const patch of input.observations ?? []) {
        assertOpaqueId(patch.itemId, 'itemId');
        const current = obsById.get(patch.itemId);
        const baselineItem = checklistById.get(patch.itemId);
        if (!current || !baselineItem) {
          throw new StorageError(`Unknown checklist item: ${patch.itemId}`, 'UNKNOWN_ITEM');
        }

        const nextMediaIds = patch.mediaIds !== undefined ? [...patch.mediaIds] : [...current.mediaIds];
        for (const mid of nextMediaIds) {
          assertOpaqueId(mid, 'mediaId');
        }

        const note = typeof patch.note === 'string' ? patch.note : '';
        const obsDate = patch.observationDate !== undefined ? patch.observationDate : current.observationDate;

        if (patch.state === 'rated') {
          if (!Number.isInteger(patch.rating) || patch.rating! < 1 || patch.rating! > 5) {
            throw new StorageError('Rated observation requires an integer score from 1 to 5.', 'INVALID_RATING');
          }
          // D2: retain original uninspected observation & timestamp separately when later rated.
          if (current.state === 'not_inspected') {
            ins.history.push({
              itemId: current.itemId,
              state: 'not_inspected',
              rating: null,
              note: current.note,
              mediaIds: [...current.mediaIds],
              finalLabel: null,
              observationDate: current.observationDate,
              observedAt: current.observedAt ?? ts,
            });
          }
          const beforeRating = ins.kind === 'move_out' ? baselineItem.rating : null;
          const isWorse = beforeRating !== null && patch.rating! < beforeRating;
          let finalLabel = patch.finalLabel !== undefined ? patch.finalLabel : current.finalLabel;
          if (finalLabel !== null) {
            if (!LABELS_SET.has(finalLabel)) {
              throw new StorageError(`Invalid label: ${String(finalLabel)}`, 'INVALID_LABEL');
            }
            if (!isWorse) {
              // Rating changed so item is no longer a decline; clear stale label.
              finalLabel = null;
            }
          }
          obsById.set(patch.itemId, {
            itemId: patch.itemId,
            state: 'rated',
            rating: patch.rating,
            note,
            mediaIds: nextMediaIds,
            finalLabel,
            observationDate: obsDate,
            observedAt: null,
          });
        } else if (patch.state === 'not_inspected') {
          if (patch.rating !== null) {
            throw new StorageError('Not inspected item cannot have a numeric score.', 'INVALID_RATING');
          }
          if (!note.trim()) {
            throw new StorageError('A reason is required for Not inspected items.', 'REASON_REQUIRED');
          }
          obsById.set(patch.itemId, {
            itemId: patch.itemId,
            state: 'not_inspected',
            rating: null,
            note,
            mediaIds: nextMediaIds,
            finalLabel: null,
            observationDate: obsDate,
            observedAt: current.state === 'not_inspected' && current.observedAt ? current.observedAt : ts,
          });
        } else if (patch.state === 'pending') {
          if (patch.rating !== null) {
            throw new StorageError('Pending item cannot have a numeric score.', 'INVALID_RATING');
          }
          obsById.set(patch.itemId, {
            itemId: patch.itemId,
            state: 'pending',
            rating: null,
            note,
            mediaIds: nextMediaIds,
            finalLabel: null,
            observationDate: obsDate,
            observedAt: null,
          });
        } else {
          throw new StorageError('Invalid observation state.', 'INVALID_STATE');
        }
        touchedItemIds.push(patch.itemId);
      }

      ins.observations = ins.checklist.map(item => obsById.get(item.itemId)!);
      if (input.room !== undefined) {
        if (input.room !== null && !ins.checklist.some(item => item.room === input.room)) {
          throw new StorageError(`Unknown room: ${input.room}`, 'UNKNOWN_ROOM');
        }
        ins.room = input.room;
      }
      if (input.skippedAI !== undefined) {
        ins.skippedAI = input.skippedAI;
      }
      if (input.step !== undefined) {
        if (input.step === 'repairs') {
          const unresolved = ins.observations.filter(o => o.state !== 'rated').map(o => o.itemId);
          if (unresolved.length > 0) {
            throw new StorageError(
              'Rate every current item before advancing to repairs.',
              'UNRESOLVED_ITEMS',
            );
          }
        }
        ins.step = input.step;
      }

      ins.localRevision += 1;
      ins.dirty = true;
      ins.updatedAt = ts;

      // Coalesce ONLY into an unsent (attempts === 0, pending) inspection_upsert
      // when no explicit operationId was supplied. Once an operation has been
      // attempted (attempts > 0 or in_flight), its operationId and payload stay
      // frozen forever for safe lost-acknowledgement retries.
      const existingUnsent =
        input.operationId === undefined
          ? [...state.outbox]
              .reverse()
              .find(
                op =>
                  op.kind === 'inspection_upsert' &&
                  op.entityId === ins.inspectionId &&
                  op.status === 'pending' &&
                  op.attempts === 0,
              )
          : undefined;

      const allReferencedMedia = ins.observations.flatMap(obs => obs.mediaIds);
      const mediaDeps = this.unverifiedMediaDeps(state, allReferencedMedia);

      if (existingUnsent) {
        const prevObs = Array.isArray(existingUnsent.payload.observations)
          ? (existingUnsent.payload.observations as { itemId: string }[]).map(o => o.itemId)
          : [];
        const mergedIds = new Set([...prevObs, ...touchedItemIds]);
        existingUnsent.payload = this.buildInspectionPutPayload(
          ins,
          existingUnsent.operationId,
          existingUnsent.baseRevision ?? ins.revision,
          mergedIds.size > 0 ? mergedIds : undefined,
        );
        existingUnsent.mediaDependencies = mediaDeps;
        existingUnsent.updatedAt = ts;
        return { inspection: clone(ins), operation: clone(existingUnsent) };
      }

      const operationId = input.operationId ?? this.genId('op-ins');
      const payload = this.buildInspectionPutPayload(
        ins,
        operationId,
        ins.revision,
        touchedItemIds.length > 0 ? touchedItemIds : undefined,
      );
      const op = this.enqueue(state, {
        operationId,
        kind: 'inspection_upsert',
        entityType: 'inspection',
        entityId: ins.inspectionId,
        unitId: ins.unitId,
        baseRevision: ins.revision,
        payload,
        mediaDependencies: mediaDeps,
      });
      return { inspection: clone(ins), operation: clone(op) };
    });
  }

  // -------------------------------------------------------------------------
  // Durable app-owned media capture, linking, caching, missing checks, eviction
  // -------------------------------------------------------------------------

  /**
   * Copy camera/microphone bytes into durable app-owned storage BEFORE saving
   * the media record, linking it to observations, and queuing media_upload.
   */
  async captureAndLinkMedia(
    input: CaptureMediaInput,
  ): Promise<{ media: StoredMediaRecord; operation: OutboxOperation; inspectionOperation?: OutboxOperation }> {
    assertOpaqueId(input.owner.unitId, 'owner.unitId');
    assertOpaqueId(input.owner.tenancyId, 'owner.tenancyId');
    assertOpaqueId(input.owner.inspectionId, 'owner.inspectionId');
    if (!Array.isArray(input.itemIds) || input.itemIds.length === 0) {
      throw new StorageError('At least one itemId is required for evidence.', 'INVALID_INPUT');
    }
    const uniqueItems = [...new Set(input.itemIds)];
    for (const itemId of uniqueItems) {
      assertOpaqueId(itemId, 'itemId');
    }
    const mediaId = input.mediaId ? assertOpaqueId(input.mediaId, 'mediaId') : this.genId(input.mediaKind);
    const bytes = toUint8Array(input.bytes);
    if (bytes.byteLength === 0) {
      throw new StorageError('Media file cannot be empty.', 'EMPTY_MEDIA');
    }
    const maxBytes = input.mediaKind === 'photo' ? MAX_PHOTO_BYTES : MAX_VOICE_BYTES;
    if (bytes.byteLength > maxBytes) {
      throw new StorageError('Media file exceeds maximum allowed size.', 'MEDIA_TOO_LARGE');
    }
    if (!input.contentType || typeof input.contentType !== 'string') {
      throw new StorageError('Content type is required.', 'INVALID_CONTENT_TYPE');
    }

    const checksum = await sha256Hex(bytes);
    const storageKey = mediaStorageKey(mediaId);

    return this.mutate(
      state => {
        if (state.media[mediaId] || state.tombstones[tombstoneKey('media', mediaId)]) {
          throw new StorageError(`Media ID already exists: ${mediaId}`, 'DUPLICATE_MEDIA');
        }
        const ins = state.inspections[input.owner.inspectionId];
        if (ins && (ins.deleted || ins.unitId !== input.owner.unitId || ins.tenancyId !== input.owner.tenancyId ||
            uniqueItems.some(id => !ins.checklist.some(item => item.itemId === id && item.room === input.room)))) {
          throw new StorageError('Evidence does not match the inspection or room.', 'INVALID_OWNER');
        }
        const ts = this.timestamp();
        const record: StoredMediaRecord = {
          mediaId,
          mediaKind: input.mediaKind,
          owner: clone(input.owner),
          room: input.room,
          itemIds: uniqueItems,
          observationDate: input.observationDate,
          capturedAt: input.capturedAt,
          contentType: input.contentType,
          sizeBytes: bytes.byteLength,
          checksum,
          storageKey,
          uploadState: 'local',
          serverVerified: false,
          remoteAvailable: false,
          cachedLocally: true,
          lastError: null,
          deleted: false,
          createdAt: ts,
          updatedAt: ts,
        };
        state.media[mediaId] = record;

        const uploadOpId = input.operationId
          ? assertOpaqueId(input.operationId, 'operationId')
          : `media-up:${mediaId}`;
        const uploadOp = this.enqueueMediaUpload(state, record, uploadOpId);

        let inspectionOp: OutboxOperation | undefined;
        if (input.linkToObservation !== false) {
          if (ins && !ins.deleted && ins.status === 'draft') {
            let linkedAny = false;
            for (const obs of ins.observations) {
              if (uniqueItems.includes(obs.itemId) && !obs.mediaIds.includes(mediaId)) {
                obs.mediaIds = [...obs.mediaIds, mediaId];
                linkedAny = true;
              }
            }
            if (linkedAny) {
              ins.localRevision += 1;
              ins.dirty = true;
              ins.updatedAt = ts;
              const existingUnsent = [...state.outbox]
                .reverse()
                .find(
                  op =>
                    op.kind === 'inspection_upsert' &&
                    op.entityId === ins.inspectionId &&
                    op.status === 'pending' &&
                    op.attempts === 0,
                );
              const deps = this.unverifiedMediaDeps(
                state,
                ins.observations.flatMap(obs => obs.mediaIds),
              );
              if (existingUnsent) {
                const prevObs = Array.isArray(existingUnsent.payload.observations)
                  ? (existingUnsent.payload.observations as { itemId: string }[]).map(o => o.itemId)
                  : [];
                const mergedIds = new Set([...prevObs, ...uniqueItems]);
                existingUnsent.payload = this.buildInspectionPutPayload(
                  ins,
                  existingUnsent.operationId,
                  existingUnsent.baseRevision ?? ins.revision,
                  mergedIds,
                );
                existingUnsent.mediaDependencies = deps;
                existingUnsent.updatedAt = ts;
                inspectionOp = clone(existingUnsent);
              } else {
                const insOpId = this.genId('op-ins');
                const queued = this.enqueue(state, {
                  operationId: insOpId,
                  kind: 'inspection_upsert',
                  entityType: 'inspection',
                  entityId: ins.inspectionId,
                  unitId: ins.unitId,
                  baseRevision: ins.revision,
                  payload: this.buildInspectionPutPayload(ins, insOpId, ins.revision, uniqueItems),
                  mediaDependencies: deps,
                });
                inspectionOp = clone(queued);
              }
            }
          }
        }

        return {
          media: clone(record),
          operation: clone(uploadOp),
          inspectionOperation: inspectionOp,
        };
      },
      { storageKey, bytes, checksum },
    );
  }

  async getMedia(mediaId: string): Promise<StoredMediaRecord | null> {
    return this.readOnly(state => {
      const m = state.media[mediaId];
      return m && !m.deleted ? clone(m) : null;
    });
  }

  async listMedia(inspectionId?: string): Promise<StoredMediaRecord[]> {
    return this.readOnly(state =>
      Object.values(state.media)
        .filter(m => !m.deleted && (!inspectionId || m.owner.inspectionId === inspectionId))
        .map(m => clone(m)),
    );
  }

  async readMediaBytes(mediaId: string): Promise<Uint8Array | null> {
    const record = await this.getMedia(mediaId);
    if (!record) return null;
    const bytes = await this.binaryStore.readBytes(record.storageKey);
    if (!bytes) return null;
    if (bytes.byteLength !== record.sizeBytes) return null;
    const digest = await sha256Hex(bytes);
    if (digest !== record.checksum) return null;
    return bytes;
  }

  async markMediaUploadState(
    mediaId: string,
    uploadState: MediaUploadState,
    options?: { serverVerified?: boolean; lastError?: string | null },
  ): Promise<StoredMediaRecord> {
    return this.mutate(state => {
      const record = state.media[mediaId];
      if (!record) throw new StorageError(`Media not found: ${mediaId}`, 'NOT_FOUND');
      record.uploadState = uploadState;
      if (options?.serverVerified !== undefined) {
        record.serverVerified = options.serverVerified;
        if (options.serverVerified) record.remoteAvailable = true;
      }
      if (options?.lastError !== undefined) {
        record.lastError = options.lastError;
      }
      record.updatedAt = this.timestamp();
      return clone(record);
    });
  }

  /** Cache verified bytes downloaded from the server before an on-site visit. */
  async cacheDownloadedMedia(
    receipt: {
      mediaId: string;
      mediaKind: MediaKind;
      owner: MediaOwner;
      room: string;
      itemIds: string[];
      observationDate: string | null;
      capturedAt: string | null;
      contentType: string;
      sizeBytes: number;
      sha256: string;
      createdAt?: string;
    },
    rawBytes: Uint8Array | ArrayBuffer,
  ): Promise<StoredMediaRecord> {
    assertOpaqueId(receipt.mediaId, 'mediaId');
    const bytes = toUint8Array(rawBytes);
    if (bytes.byteLength !== receipt.sizeBytes) {
      throw new StorageError('Downloaded media size does not match receipt.', 'CHECKSUM_MISMATCH');
    }
    const digest = await sha256Hex(bytes);
    if (digest !== receipt.sha256) {
      throw new StorageError('Downloaded media checksum does not match receipt.', 'CHECKSUM_MISMATCH');
    }
    const storageKey = mediaStorageKey(receipt.mediaId);

    return this.mutate(state => {
      const ts = this.timestamp();
      const existing = state.media[receipt.mediaId];
      if (state.tombstones[tombstoneKey('media', receipt.mediaId)] ||
          (existing && (existing.deleted || !existing.serverVerified || existing.checksum !== digest ||
            existing.owner.inspectionId !== receipt.owner.inspectionId ||
            existing.owner.unitId !== receipt.owner.unitId || existing.owner.tenancyId !== receipt.owner.tenancyId))) {
        throw new StorageError('Download no longer matches the local record.', 'STALE_DOWNLOAD');
      }
      const record: StoredMediaRecord = {
        mediaId: receipt.mediaId,
        mediaKind: receipt.mediaKind,
        owner: clone(receipt.owner),
        room: receipt.room,
        itemIds: [...receipt.itemIds],
        observationDate: receipt.observationDate,
        capturedAt: receipt.capturedAt,
        contentType: receipt.contentType,
        sizeBytes: receipt.sizeBytes,
        checksum: receipt.sha256,
        storageKey,
        uploadState: 'verified',
        serverVerified: true,
        remoteAvailable: true,
        cachedLocally: true,
        lastError: null,
        deleted: false,
        createdAt: existing?.createdAt ?? receipt.createdAt ?? ts,
        updatedAt: ts,
      };
      state.media[receipt.mediaId] = record;
      return clone(record);
    }, { storageKey, bytes, checksum: digest });
  }

  /** Delete or unlink local/remote media safely with tombstone queuing. */
  async deleteMedia(
    mediaId: string,
    options?: { reason?: string; operationId?: string },
  ): Promise<{ queuedDelete: OutboxOperation | null }> {
    assertOpaqueId(mediaId, 'mediaId');
    const result = await this.mutate(state => {
      const record = state.media[mediaId];
      if (!record || record.deleted) {
        throw new StorageError(`Media not found: ${mediaId}`, 'NOT_FOUND');
      }
      const ts = this.timestamp();
      const wasUploaded = record.serverVerified || record.uploadState === 'verified';
      const hadUploadAttempt = state.outbox.some(
        op => op.kind === 'media_upload' && op.entityId === mediaId && op.attempts > 0,
      );

      // Unlink from any active inspection draft observations and keep outbox consistent.
      const ins = state.inspections[record.owner.inspectionId];
      if (ins && !ins.deleted && ins.status === 'draft') {
        const unlinkedItems: string[] = [];
        for (const obs of ins.observations) {
          if (obs.mediaIds.includes(mediaId)) {
            obs.mediaIds = obs.mediaIds.filter(id => id !== mediaId);
            unlinkedItems.push(obs.itemId);
          }
        }
        if (unlinkedItems.length > 0) {
          ins.localRevision += 1;
          ins.dirty = true;
          ins.updatedAt = ts;
          const existingUnsent = [...state.outbox]
            .reverse()
            .find(
              op =>
                op.kind === 'inspection_upsert' &&
                op.entityId === ins.inspectionId &&
                op.status === 'pending' &&
                op.attempts === 0,
            );
          const deps = this.unverifiedMediaDeps(
            state,
            ins.observations.flatMap(obs => obs.mediaIds),
          );
          if (existingUnsent) {
            const prevObs = Array.isArray(existingUnsent.payload.observations)
              ? (existingUnsent.payload.observations as { itemId: string }[]).map(o => o.itemId)
              : [];
            const mergedIds = new Set([...prevObs, ...unlinkedItems]);
            existingUnsent.payload = this.buildInspectionPutPayload(
              ins,
              existingUnsent.operationId,
              existingUnsent.baseRevision ?? ins.revision,
              mergedIds,
            );
            existingUnsent.mediaDependencies = deps;
            existingUnsent.updatedAt = ts;
          } else if (ins.revision > 0) {
            const insOpId = this.genId('op-ins');
            this.enqueue(state, {
              operationId: insOpId,
              kind: 'inspection_upsert',
              entityType: 'inspection',
              entityId: ins.inspectionId,
              unitId: ins.unitId,
              baseRevision: ins.revision,
              payload: this.buildInspectionPutPayload(ins, insOpId, ins.revision, unlinkedItems),
              mediaDependencies: deps,
            });
          }
        }
      }

      // Cancel any pending/in-flight upload ops for the deleted media (do not re-upload deleted bytes)
      // and strip mediaId from unsent inspection dependencies.
      state.outbox = state.outbox.filter(
        op => !(op.kind === 'media_upload' && op.entityId === mediaId),
      );
      for (const op of state.outbox) {
        if (op.attempts === 0 && op.mediaDependencies.includes(mediaId)) {
          op.mediaDependencies = op.mediaDependencies.filter(id => id !== mediaId);
        }
      }

      record.deleted = true;
      record.cachedLocally = false;
      record.updatedAt = ts;
      state.tombstones[tombstoneKey('media', mediaId)] = {
        entityType: 'media',
        entityId: mediaId,
        unitId: record.owner.unitId,
        cursor: null,
        deletedAt: ts,
        reason: options?.reason ?? null,
      };

      let queuedDelete: OutboxOperation | null = null;
      if (wasUploaded || hadUploadAttempt) {
        const opId = options?.operationId
          ? assertOpaqueId(options.operationId, 'operationId')
          : this.genId('op-media-del');
        queuedDelete = clone(
          this.enqueue(state, {
            operationId: opId,
            kind: 'media_delete',
            entityType: 'media',
            entityId: mediaId,
            unitId: record.owner.unitId,
            baseRevision: 1,
            payload: {
              operationId: opId,
              mediaId,
              owner: clone(record.owner),
              reason: options?.reason ?? null,
            },
            mediaDependencies: [],
          }),
        );
      }
      return { storageKey: record.storageKey, queuedDelete };
    });

    await this.binaryStore.deleteBytes(result.storageKey);
    return { queuedDelete: result.queuedDelete };
  }

  /**
   * Evict local cached bytes ONLY when the file is verified on the server and
   * no active outbox operation depends on it. Never evicts an unsent original.
   */
  async evictCachedMedia(mediaId: string): Promise<boolean> {
    assertOpaqueId(mediaId, 'mediaId');
    const storageKey = await this.mutate(state => {
      const record = state.media[mediaId];
      if (!record || record.deleted) return null;
      const referencedByOutbox = state.outbox.some(
        op => op.entityId === mediaId || op.mediaDependencies.includes(mediaId),
      );
      if (!record.serverVerified || record.uploadState !== 'verified' || referencedByOutbox) {
        throw new StorageError(
          'Cannot evict unsent or pending local media original.',
          'UNSENT_MEDIA_PROTECTED',
        );
      }
      record.cachedLocally = false;
      record.updatedAt = this.timestamp();
      return record.storageKey;
    });
    if (!storageKey) return false;
    await this.binaryStore.deleteBytes(storageKey);
    return true;
  }

  /** Detect missing or corrupted local media files so the UI can surface them. */
  async listMissingMedia(inspectionId?: string): Promise<MissingMediaReport[]> {
    const records = await this.listMedia(inspectionId);
    const missing: MissingMediaReport[] = [];
    for (const record of records) {
      const bytes = await this.binaryStore.readBytes(record.storageKey);
      if (!bytes) {
        missing.push({
          mediaId: record.mediaId,
          inspectionId: record.owner.inspectionId,
          unitId: record.owner.unitId,
          mediaKind: record.mediaKind,
          room: record.room,
          itemIds: [...record.itemIds],
          serverVerified: record.serverVerified,
          canRedownload: record.serverVerified || record.remoteAvailable,
          unsentOriginalMissing: !record.serverVerified,
          reason: 'missing_bytes',
        });
        continue;
      }
      if (bytes.byteLength !== record.sizeBytes || (await sha256Hex(bytes)) !== record.checksum) {
        missing.push({
          mediaId: record.mediaId,
          inspectionId: record.owner.inspectionId,
          unitId: record.owner.unitId,
          mediaKind: record.mediaKind,
          room: record.room,
          itemIds: [...record.itemIds],
          serverVerified: record.serverVerified,
          canRedownload: record.serverVerified || record.remoteAvailable,
          unsentOriginalMissing: !record.serverVerified,
          reason: 'checksum_mismatch',
        });
      }
    }
    return missing;
  }

  // -------------------------------------------------------------------------
  // Inspection completion, work orders, contractors, tasks, replies, email drafts
  // -------------------------------------------------------------------------

  async queueFinishInspection(
    input: FinishInspectionInput,
  ): Promise<{ workOrder: StoredWorkOrder | null; operation: OutboxOperation }> {
    assertOpaqueId(input.inspectionId, 'inspectionId');
    return this.mutate(state => {
      const ins = state.inspections[input.inspectionId];
      if (!ins || ins.deleted) {
        throw new StorageError(`Inspection not found: ${input.inspectionId}`, 'NOT_FOUND');
      }
      if (ins.status === 'completed') {
        throw new StorageError('Inspection is already completed.', 'ALREADY_COMPLETED');
      }
      const unresolved = ins.observations.filter(o => o.state !== 'rated').map(o => o.itemId);
      if (unresolved.length > 0) {
        throw new StorageError('Rate every current item before finishing.', 'UNRESOLVED_ITEMS');
      }

      const selectedSet = new Set(input.selectedItemIds);
      const obsById = new Map(ins.observations.map(o => [o.itemId, o]));
      for (const itemId of selectedSet) {
        if (!obsById.has(itemId)) {
          throw new StorageError(`Unknown repair item: ${itemId}`, 'UNKNOWN_ITEM');
        }
      }

      const ts = this.timestamp();
      const opId = input.operationId
        ? assertOpaqueId(input.operationId, 'operationId')
        : this.genId('op-finish');
      const suggestionSet = new Set(input.suggestionItemIds ?? []);

      // Ensure server draft reaches step='repairs' before finish executes (P1/B1 contract).
      const mediaDeps = this.unverifiedMediaDeps(
        state,
        ins.observations.flatMap(obs => obs.mediaIds),
      );
      const needsRepairsStepSync = ins.step !== 'repairs' || ins.revision === 0;
      ins.step = 'repairs';
      ins.status = 'completed';
      ins.dirty = true;
      ins.localRevision += 1;
      ins.updatedAt = ts;

      if (needsRepairsStepSync) {
        const existingUnsent = [...state.outbox]
          .reverse()
          .find(
            op =>
              op.kind === 'inspection_upsert' &&
              op.entityId === ins.inspectionId &&
              op.status === 'pending' &&
              op.attempts === 0,
          );
        if (existingUnsent) {
          existingUnsent.payload = this.buildInspectionPutPayload(
            ins,
            existingUnsent.operationId,
            existingUnsent.baseRevision ?? ins.revision,
          );
          existingUnsent.mediaDependencies = mediaDeps;
          existingUnsent.updatedAt = ts;
        } else {
          const stepOpId = this.genId('op-ins-repairs');
          this.enqueue(state, {
            operationId: stepOpId,
            kind: 'inspection_upsert',
            entityType: 'inspection',
            entityId: ins.inspectionId,
            unitId: ins.unitId,
            baseRevision: ins.revision,
            payload: this.buildInspectionPutPayload(ins, stepOpId, ins.revision),
            mediaDependencies: mediaDeps,
          });
        }
      }

      let workOrder: StoredWorkOrder | null = null;
      if (selectedSet.size > 0) {
        const lines: StoredWorkOrderLine[] = [];
        let hasUnsafe = false;
        for (const item of ins.checklist) {
          if (!selectedSet.has(item.itemId)) continue;
          const obs = obsById.get(item.itemId)!;
          if (obs.rating === 1) hasUnsafe = true;
          lines.push({
            itemId: item.itemId,
            room: item.room,
            name: item.name,
            action: input.itemActions?.[item.itemId] ?? 'repair',
            beforeRating: ins.kind === 'move_out' ? item.rating : null,
            afterRating: obs.rating!,
            note: obs.note,
            mediaIds: [...obs.mediaIds],
            finalLabel: obs.finalLabel,
            source: suggestionSet.has(item.itemId) ? 'suggestion' : 'manual',
            estimateCents: null,
          });
        }
        const workOrderId = input.workOrderId
          ? assertOpaqueId(input.workOrderId, 'workOrderId')
          : this.genId('wo');
        workOrder = {
          workOrderId,
          inspectionId: ins.inspectionId,
          unitId: ins.unitId,
          tenancyId: ins.tenancyId,
          status: 'Pending contractor contact',
          priority: hasUnsafe ? 'Urgent' : 'Normal',
          dueDate: input.dueDate ?? null,
          contractorId: null,
          revision: 1,
          lines,
          deleted: false,
          updatedAt: ts,
        };
        state.workOrders[workOrderId] = workOrder;
      }

      // Resolve the open inspection task locally so Home & reminders stay consistent offline.
      const unit = state.units[ins.unitId];
      const localStage = unit?.stage;
      let localTaskId: string | undefined;
      if (unit && !unit.deleted) {
        const targetKind = ins.kind === 'move_out' ? 'Move-out' : 'Move-in';
        for (const task of unit.tasks) {
          if (task.kind === targetKind && task.status === 'Open' && (!input.taskId || task.taskId === input.taskId)) {
            localTaskId = task.taskId;
            task.status = 'Completed';
            break;
          }
        }
        unit.stage = workOrder ? 'Pending contractor contact' : ins.kind === 'move_out' ? 'Moved out' : 'Occupied';
        unit.updatedAt = ts;
      }

      const payload: Record<string, unknown> = {
        operationId: opId,
        revision: ins.revision,
        selectedItemIds: ins.checklist
          .map(i => i.itemId)
          .filter(id => selectedSet.has(id)),
      };
      if (input.itemActions) payload.itemActions = clone(input.itemActions);
      if (input.suggestionItemIds) payload.suggestionItemIds = [...input.suggestionItemIds];
      if (input.completionDate) payload.completionDate = input.completionDate;
      if (input.dueDate !== undefined) payload.dueDate = input.dueDate;
      if (workOrder) payload.clientWorkOrderId = workOrder.workOrderId;
      // Persist just enough to undo an optimistic finish after a conflict.
      if (localStage !== undefined) payload.localStage = localStage;
      if (localTaskId) payload.localTaskId = localTaskId;

      const operation = this.enqueue(state, {
        operationId: opId,
        kind: 'inspection_finish',
        entityType: 'inspection_completion',
        entityId: ins.inspectionId,
        unitId: ins.unitId,
        baseRevision: ins.revision,
        payload,
        mediaDependencies: mediaDeps,
      });

      return { workOrder: workOrder ? clone(workOrder) : null, operation: clone(operation) };
    });
  }

  async listWorkOrders(unitId?: string): Promise<StoredWorkOrder[]> {
    return this.readOnly(state =>
      Object.values(state.workOrders)
        .filter(wo => !wo.deleted && (!unitId || wo.unitId === unitId))
        .map(wo => clone(wo)),
    );
  }

  async saveContractor(
    input: SaveContractorInput,
  ): Promise<{ contractor: StoredContractor; operation: OutboxOperation }> {
    const name = input.name.trim();
    const trade = input.trade.trim();
    const phone = (input.phone ?? '').trim();
    const email = (input.email ?? '').trim();
    if (!name || !trade) {
      throw new StorageError('Contractor name and trade are required.', 'INVALID_CONTRACTOR');
    }
    if (!phone && !email) {
      throw new StorageError('Contractor requires at least a phone number or email.', 'INVALID_CONTRACTOR');
    }

    return this.mutate(state => {
      const ts = this.timestamp();
      const contractorId = input.contractorId
        ? assertOpaqueId(input.contractorId, 'contractorId')
        : this.genId('contractor');
      const existing = state.contractors[contractorId];
      const baseRevision = existing ? existing.revision : 0;
      const nextRevision = baseRevision + 1;
      const contractor: StoredContractor = {
        contractorId,
        name,
        trade,
        phone,
        email,
        revision: nextRevision,
        active: true,
        deletedAt: null,
        updatedAt: ts,
      };
      state.contractors[contractorId] = contractor;
      delete state.tombstones[tombstoneKey('contractor', contractorId)];

      const opId = input.operationId
        ? assertOpaqueId(input.operationId, 'operationId')
        : this.genId('op-contractor');
      const op = this.enqueue(state, {
        operationId: opId,
        kind: 'contractor_upsert',
        entityType: 'contractor',
        entityId: contractorId,
        unitId: null,
        baseRevision,
        payload: {
          operationId: opId,
          contractorId,
          name,
          trade,
          phone,
          email,
          revision: baseRevision,
        },
        mediaDependencies: [],
      });
      return { contractor: clone(contractor), operation: clone(op) };
    });
  }

  async deleteContractor(
    contractorId: string,
    options?: { operationId?: string; reason?: string },
  ): Promise<{ contractor: StoredContractor; operation: OutboxOperation }> {
    assertOpaqueId(contractorId, 'contractorId');
    return this.mutate(state => {
      const existing = state.contractors[contractorId];
      if (!existing || !existing.active) {
        throw new StorageError(`Active contractor not found: ${contractorId}`, 'NOT_FOUND');
      }
      const ts = this.timestamp();
      const baseRevision = existing.revision;
      existing.active = false;
      existing.deletedAt = ts;
      existing.revision = baseRevision + 1;
      existing.updatedAt = ts;

      state.tombstones[tombstoneKey('contractor', contractorId)] = {
        entityType: 'contractor',
        entityId: contractorId,
        unitId: null,
        cursor: null,
        deletedAt: ts,
        reason: options?.reason ?? 'Removed from directory',
      };

      const opId = options?.operationId
        ? assertOpaqueId(options.operationId, 'operationId')
        : this.genId('op-contractor-del');
      const op = this.enqueue(state, {
        operationId: opId,
        kind: 'contractor_delete',
        entityType: 'contractor',
        entityId: contractorId,
        unitId: null,
        baseRevision,
        payload: {
          operationId: opId,
          contractorId,
          revision: baseRevision,
          reason: options?.reason ?? 'Removed from directory',
        },
        mediaDependencies: [],
      });
      return { contractor: clone(existing), operation: clone(op) };
    });
  }

  async listContractors(includeDeleted = false): Promise<StoredContractor[]> {
    return this.readOnly(state =>
      Object.values(state.contractors)
        .filter(c => includeDeleted || (c.active && !c.deletedAt))
        .map(c => clone(c)),
    );
  }

  async saveTaskEdit(
    unitId: string,
    task: Task,
    options?: { operationId?: string },
  ): Promise<{ task: Task; operation: OutboxOperation }> {
    assertOpaqueId(unitId, 'unitId');
    assertOpaqueId(task.taskId, 'taskId');
    return this.mutate(state => {
      const unit = state.units[unitId];
      if (!unit || unit.deleted) {
        throw new StorageError(`Unit not found: ${unitId}`, 'NOT_FOUND');
      }
      const ts = this.timestamp();
      const idx = unit.tasks.findIndex(t => t.taskId === task.taskId);
      if (idx >= 0) unit.tasks[idx] = clone(task);
      else unit.tasks.push(clone(task));
      if (task.due && task.kind === 'Move-in') unit.moveInDate = task.due;
      if (task.due && task.kind === 'Move-out') unit.moveOutDate = task.due;
      unit.updatedAt = ts;
      delete state.tombstones[tombstoneKey('task', task.taskId)];

      const opId = options?.operationId
        ? assertOpaqueId(options.operationId, 'operationId')
        : this.genId('op-task');
      const op = this.enqueue(state, {
        operationId: opId,
        kind: 'task_upsert',
        entityType: 'task',
        entityId: task.taskId,
        unitId,
        baseRevision: null,
        payload: {
          operationId: opId,
          unitId,
          task: clone(task),
        },
        mediaDependencies: [],
      });
      return { task: clone(task), operation: clone(op) };
    });
  }

  async deleteTask(
    unitId: string,
    taskId: string,
    options?: { operationId?: string; reason?: string },
  ): Promise<{ operation: OutboxOperation }> {
    assertOpaqueId(unitId, 'unitId');
    assertOpaqueId(taskId, 'taskId');
    return this.mutate(state => {
      const unit = state.units[unitId];
      if (!unit || unit.deleted) {
        throw new StorageError(`Unit not found: ${unitId}`, 'NOT_FOUND');
      }
      const ts = this.timestamp();
      unit.tasks = unit.tasks.filter(t => t.taskId !== taskId);
      unit.updatedAt = ts;
      state.tombstones[tombstoneKey('task', taskId)] = {
        entityType: 'task',
        entityId: taskId,
        unitId,
        cursor: null,
        deletedAt: ts,
        reason: options?.reason ?? null,
      };
      const opId = options?.operationId
        ? assertOpaqueId(options.operationId, 'operationId')
        : this.genId('op-task-del');
      const op = this.enqueue(state, {
        operationId: opId,
        kind: 'task_delete',
        entityType: 'task',
        entityId: taskId,
        unitId,
        baseRevision: null,
        payload: {
          operationId: opId,
          unitId,
          taskId,
          reason: options?.reason ?? null,
        },
        mediaDependencies: [],
      });
      return { operation: clone(op) };
    });
  }

  /**
   * Persist draft contractor correspondence locally while offline.
   * Deliberately NEVER enqueues an automatic send operation (send is explicit & online-only).
   */
  async saveEmailDraft(
    draft: Omit<StoredEmailDraft, 'status' | 'updatedAt'>,
  ): Promise<StoredEmailDraft> {
    assertOpaqueId(draft.draftId, 'draftId');
    assertOpaqueId(draft.workOrderId, 'workOrderId');
    assertOpaqueId(draft.unitId, 'unitId');
    return this.mutate(state => {
      const saved: StoredEmailDraft = {
        ...clone(draft),
        status: 'draft',
        updatedAt: this.timestamp(),
      };
      state.emailDrafts[draft.draftId] = saved;
      return clone(saved);
    });
  }

  async listEmailDrafts(unitId?: string): Promise<StoredEmailDraft[]> {
    return this.readOnly(state =>
      Object.values(state.emailDrafts)
        .filter(d => !unitId || d.unitId === unitId)
        .map(d => clone(d)),
    );
  }

  async listReplies(unitId?: string): Promise<StoredReply[]> {
    return this.readOnly(state =>
      Object.values(state.replies)
        .filter(r => !r.deleted && (!unitId || r.unitId === unitId))
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
        .map(r => clone(r)),
    );
  }

  async markReplyRead(replyId: string): Promise<StoredReply | null> {
    return this.mutate(state => {
      const reply = state.replies[replyId];
      if (!reply || reply.deleted) return null;
      reply.unread = false;
      return clone(reply);
    });
  }

  // -------------------------------------------------------------------------
  // Outbox lifecycle & conflict reconciliation (used by mobile/sync.ts)
  // -------------------------------------------------------------------------

  async listOutbox(statuses?: OutboxStatus[]): Promise<OutboxOperation[]> {
    return this.readOnly(state =>
      state.outbox
        .filter(op => !statuses || statuses.includes(op.status))
        .sort((a, b) => a.seq - b.seq)
        .map(op => clone(op)),
    );
  }

  async getSyncMetadata(): Promise<SyncMetadata> {
    return this.readOnly(state => ({
      cursor: state.syncCursor,
      lastSyncAt: state.lastSyncAt,
      lastSyncError: state.lastSyncError,
      pendingCount: state.outbox.filter(op => op.status === 'pending' || op.status === 'in_flight').length,
      conflictCount: state.outbox.filter(op => op.status === 'conflict').length,
      failedCount: state.outbox.filter(op => op.status === 'failed').length,
    }));
  }

  async setLastSyncError(error: string | null): Promise<void> {
    await this.mutate(state => {
      state.lastSyncError = error;
    });
  }

  /**
   * Recover operations left ``in_flight`` after an app kill or crash.
   * Keeps ``attempts >= 1`` and the frozen ``operationId`` / ``payload`` intact
   * so retries safely hit server idempotency receipts.
   */
  async recoverInterruptedOperations(): Promise<number> {
    return this.mutate(state => {
      let recovered = 0;
      const ts = this.timestamp();
      for (const op of state.outbox) {
        if (op.status === 'in_flight') {
          op.status = 'pending';
          if (op.attempts < 1) op.attempts = 1;
          op.updatedAt = ts;
          recovered += 1;
        }
      }
      return recovered;
    });
  }

  /** Freeze operationId/payload by marking ``in_flight`` and incrementing ``attempts`` BEFORE network send. */
  async markOperationInFlight(operationId: string): Promise<OutboxOperation> {
    return this.mutate(state => {
      const op = state.outbox.find(item => item.operationId === operationId);
      if (!op) throw new StorageError(`Outbox operation not found: ${operationId}`, 'NOT_FOUND');
      op.status = 'in_flight';
      op.attempts += 1;
      op.lastError = null;
      op.updatedAt = this.timestamp();
      return clone(op);
    });
  }

  /** Return an operation to pending after a transient network failure or lost acknowledgement. */
  async markOperationRetryableFailure(operationId: string, error: string): Promise<OutboxOperation> {
    return this.mutate(state => {
      const op = state.outbox.find(item => item.operationId === operationId);
      if (!op) throw new StorageError(`Outbox operation not found: ${operationId}`, 'NOT_FOUND');
      op.status = 'pending';
      op.lastError = error;
      op.updatedAt = this.timestamp();
      state.lastSyncError = error;
      return clone(op);
    });
  }

  async markOperationPermanentFailure(operationId: string, error: string): Promise<OutboxOperation> {
    return this.mutate(state => {
      const op = state.outbox.find(item => item.operationId === operationId);
      if (!op) throw new StorageError(`Outbox operation not found: ${operationId}`, 'NOT_FOUND');
      op.status = 'failed';
      op.lastError = error;
      op.updatedAt = this.timestamp();
      state.lastSyncError = error;
      return clone(op);
    });
  }

  async markOperationConflict(operationId: string, detail: ConflictDetail): Promise<OutboxOperation> {
    return this.mutate(state => {
      const op = state.outbox.find(item => item.operationId === operationId);
      if (!op) throw new StorageError(`Outbox operation not found: ${operationId}`, 'NOT_FOUND');
      op.status = 'conflict';
      op.lastError = detail.message;
      op.conflict = clone(detail);
      op.updatedAt = this.timestamp();
      state.lastSyncError = detail.message;
      return clone(op);
    });
  }

  /**
   * Remove an acknowledged outbox entry, record its operationId to ignore
   * echoed pull duplicates, update local server revision, and rebase any
   * subsequent unsent (attempts === 0) operations for the same entity.
   */
  async acknowledgeOperation(operationId: string, ack: AcknowledgeResult = {}): Promise<void> {
    await this.mutate(state => {
      const idx = state.outbox.findIndex(item => item.operationId === operationId);
      if (idx < 0) return;
      const op = state.outbox[idx];
      const ts = ack.syncedAt ?? this.timestamp();
      state.outbox.splice(idx, 1);
      state.appliedOperations[changeKey(op)] = { cursor: null, appliedAt: ts };
      state.lastSyncError = null;

      if (op.kind === 'media_upload') {
        const record = state.media[op.entityId];
        if (record) {
          record.uploadState = 'verified';
          record.serverVerified = true;
          record.remoteAvailable = true;
          record.lastError = null;
          record.updatedAt = ts;
        }
        // Clear verified mediaId from remaining unsent outbox dependencies.
        for (const pending of state.outbox) {
          if (pending.mediaDependencies.includes(op.entityId)) {
            pending.mediaDependencies = pending.mediaDependencies.filter(id => id !== op.entityId);
          }
        }
      } else if (op.kind === 'inspection_upsert') {
        const ins = state.inspections[op.entityId];
        const newRevision =
          typeof ack.serverRevision === 'number'
            ? ack.serverRevision
            : (op.baseRevision ?? ins?.revision ?? 0) + 1;
        if (ins) {
          ins.revision = Math.max(ins.revision, newRevision);
          const stillPending = state.outbox.some(
            other =>
              (other.kind === 'inspection_upsert' || other.kind === 'inspection_finish') &&
              other.entityId === op.entityId,
          );
          ins.dirty = stillPending;
          ins.updatedAt = ts;
        }
        // Rebase any queued unsent (attempts === 0) ops for this inspection.
        for (const nextOp of state.outbox) {
          if (
            (nextOp.kind === 'inspection_upsert' || nextOp.kind === 'inspection_finish') &&
            nextOp.entityId === op.entityId &&
            nextOp.status === 'pending' &&
            nextOp.attempts === 0
          ) {
            nextOp.baseRevision = newRevision;
            nextOp.payload = { ...nextOp.payload, revision: newRevision };
            nextOp.updatedAt = ts;
          }
        }
      } else if (op.kind === 'inspection_finish') {
        const ins = state.inspections[op.entityId];
        if (ins) {
          ins.status = 'completed';
          ins.dirty = false;
          ins.updatedAt = ts;
        }
        // Reconcile server-assigned workOrderId if provided in finish receipt.
        const serverOrderId =
          ack.serverPayload && typeof ack.serverPayload.workOrderId === 'string'
            ? ack.serverPayload.workOrderId
            : null;
        const clientOrderId =
          typeof op.payload.clientWorkOrderId === 'string' ? op.payload.clientWorkOrderId : null;
        if (serverOrderId && clientOrderId && serverOrderId !== clientOrderId && state.workOrders[clientOrderId]) {
          const moved = { ...state.workOrders[clientOrderId], workOrderId: serverOrderId, updatedAt: ts };
          delete state.workOrders[clientOrderId];
          // The order may already have arrived via pull after a lost finish ACK.
          state.workOrders[serverOrderId] ??= moved;
          for (const draft of Object.values(state.emailDrafts)) {
            if (draft.workOrderId === clientOrderId) draft.workOrderId = serverOrderId;
          }
        }
      } else if (op.kind === 'contractor_upsert') {
        const c = state.contractors[op.entityId];
        if (c && typeof ack.serverRevision === 'number') {
          c.revision = ack.serverRevision;
          c.updatedAt = ts;
        }
      }
    });
  }

  /**
   * Explicitly reconcile a conflicted operation (single-manager flow).
   * - ``keep_local``: mints a fresh operationId rebased onto ``serverRevision``
   *   so local edits are preserved and retried cleanly.
   * - ``accept_server``: replaces the local inspection and its dependent writes
   *   with the authoritative draft, including when the finish itself conflicted.
   */
  async reconcileConflict(
    operationId: string,
    resolution: 'keep_local' | 'accept_server',
    refreshedDraft?: Record<string, unknown> | null,
  ): Promise<{ resolved: boolean; nextOperation?: OutboxOperation }> {
    return this.mutate(state => {
      const idx = state.outbox.findIndex(item => item.operationId === operationId);
      if (idx < 0) {
        throw new StorageError(`Outbox operation not found: ${operationId}`, 'NOT_FOUND');
      }
      const op = state.outbox[idx];
      if (op.status !== 'conflict' || !op.conflict) {
        throw new StorageError('Operation is not in conflict state.', 'NOT_IN_CONFLICT');
      }
      const ts = this.timestamp();
      const isInspection = op.kind === 'inspection_upsert' || op.kind === 'inspection_finish';
      // Only a fresh, authoritative absence is represented by null. A failed
      // refresh is undefined and must still pass the snapshot checks below.
      const missing = isInspection && refreshedDraft === null;
      const serverPayload = missing ? null : refreshedDraft ?? op.conflict.serverPayload;
      const serverRev = missing ? 0 : typeof refreshedDraft?.revision === 'number'
        ? refreshedDraft.revision : op.conflict.serverRevision;
      if (isInspection && !missing && (!serverPayload || serverPayload.inspectionId !== op.entityId ||
          serverPayload.unitId !== op.unitId || !Array.isArray(serverPayload.observations) ||
          serverRev === null || serverPayload.revision !== serverRev ||
          serverRev < (state.inspections[op.entityId]?.revision ?? 0))) {
        throw new StorageError('Refresh the server draft before resolving this conflict.', 'MISSING_SNAPSHOT');
      }

      if (missing) {
        state.deferredChanges = state.deferredChanges.filter(change =>
          !(change.entityType === 'inspection' && change.entityId === op.entityId));
      }
      if (resolution === 'keep_local') {
        if (missing) {
          const ins = state.inspections[op.entityId];
          const linked = new Set(ins.observations.flatMap(row => row.mediaIds));
          for (const file of Object.values(state.media)) {
            if (file.deleted || file.owner.unitId !== ins.unitId || file.owner.tenancyId !== ins.tenancyId ||
                !(linked.has(file.mediaId) || file.owner.inspectionId === ins.baselineId)) continue;
            if (!file.cachedLocally) throw new StorageError('Missing local evidence.', 'MISSING_EVIDENCE');
            if (state.outbox.some(other => other.kind === 'media_upload' && other.entityId === file.mediaId)) continue;
            file.serverVerified = false;
            file.remoteAvailable = false;
            file.uploadState = 'pending';
            this.enqueueMediaUpload(state, file, this.genId('restore-media'));
          }
          op.mediaDependencies = this.unverifiedMediaDeps(state, linked);
        }
        const freshOpId = this.genId('op-rebased');
        const nextBase = serverRev !== null ? serverRev : (op.baseRevision ?? 0);
        if (op.kind === 'inspection_finish') {
          // A finish contains selections only. Reusing them against the desk's
          // revision would silently confirm someone else's observations.
          const ins = state.inspections[op.entityId];
          ins.revision = nextBase;
          state.outbox.splice(idx, 1);
          const put = this.enqueue(state, {
            kind: 'inspection_upsert', entityType: 'inspection', entityId: op.entityId,
            unitId: op.unitId, operationId: freshOpId, baseRevision: nextBase,
            payload: this.buildInspectionPutPayload(ins, freshOpId, nextBase),
            mediaDependencies: this.unverifiedMediaDeps(state, ins.observations.flatMap(obs => obs.mediaIds)),
          });
          const finishId = this.genId('op-finish');
          this.enqueue(state, {
            kind: op.kind, entityType: op.entityType, entityId: op.entityId,
            unitId: op.unitId, operationId: finishId, baseRevision: nextBase,
            payload: { ...op.payload, operationId: finishId, revision: nextBase },
            mediaDependencies: op.mediaDependencies,
          });
          state.lastSyncError = null;
          return { resolved: true, nextOperation: clone(put) };
        }
        let nextPayload: Record<string, unknown> = {
          ...op.payload,
          operationId: freshOpId,
        };
        if (op.kind === 'inspection_upsert') {
          const ins = state.inspections[op.entityId];
          if (ins) {
            ins.revision = nextBase;
            nextPayload = this.buildInspectionPutPayload(ins, freshOpId, nextBase);
          } else {
            nextPayload.revision = nextBase;
          }
        } else if (serverRev !== null) {
          nextPayload.revision = nextBase;
        }

        const rebased: OutboxOperation = {
          ...op,
          operationId: freshOpId,
          baseRevision: nextBase,
          payload: nextPayload,
          status: 'pending',
          attempts: 0,
          lastError: null,
          conflict: null,
          updatedAt: ts,
        };
        state.outbox[idx] = rebased;
        state.lastSyncError = null;
        return { resolved: true, nextOperation: clone(rebased) };
      }

      // accept_server
      if (isInspection) {
        const finish = state.outbox.find(other =>
          other.kind === 'inspection_finish' && other.entityId === op.entityId);
        if (finish) {
          const { clientWorkOrderId, localStage, localTaskId } = finish.payload;
          if (typeof clientWorkOrderId === 'string' &&
              state.workOrders[clientWorkOrderId]?.inspectionId === op.entityId) {
            delete state.workOrders[clientWorkOrderId];
          }
          const unit = op.unitId && state.units[op.unitId];
          if (unit && !unit.deleted) {
            if (typeof localStage === 'string') unit.stage = localStage;
            const task = unit.tasks.find(item => item.taskId === localTaskId);
            if (task?.status === 'Completed') task.status = 'Open';
            unit.updatedAt = ts;
          }
        }
        state.outbox = state.outbox.filter(other => other.entityId !== op.entityId ||
          (other.kind !== 'inspection_upsert' && other.kind !== 'inspection_finish'));
      } else {
        state.outbox.splice(idx, 1);
      }
      if (serverPayload) {
        this.applyUpsertToState(state, {
          cursor: state.syncCursor,
          operationId: `reconcile:${operationId}`,
          entityType: isInspection ? 'inspection' : op.entityType,
          entityId: op.entityId,
          unitId: op.unitId,
          action: 'upsert',
          revision: serverRev,
          occurredAt: ts,
          payload: serverPayload,
        });
      }
      if (isInspection) {
        if (missing) {
          // Keep a tombstone so migration cannot resurrect an old discarded draft.
          state.inspections[op.entityId].deleted = true;
          state.inspections[op.entityId].dirty = false;
        }
        state.inspections[op.entityId].status = 'draft';
        state.inspections[op.entityId].localRevision += 1;
      }
      state.lastSyncError = null;
      return { resolved: true };
    });
  }

  // -------------------------------------------------------------------------
  // Atomic pull page commit (commit changes + cursor together; protect dirty)
  // -------------------------------------------------------------------------

  async resetCursorForResync(): Promise<void> {
    await this.mutate(state => {
      state.syncCursor = 0;
      state.lastSyncError = null;
    });
  }

  /**
   * Commit a pulled ``/v1/changes`` page AND its ``nextCursor`` in ONE local
   * transaction. Ignores duplicate operation IDs and NEVER overwrites an entity
   * that has unsynced local outbox operations.
   */
  async applyChangePage(page: SyncChangePage): Promise<ApplyPageResult> {
    const blobsToEvict: string[] = [];

    const result = await this.mutate(state => {
      if (!Number.isInteger(page.nextCursor) || page.nextCursor < state.syncCursor) {
        throw new StorageError('Server sync cursor moved backwards.', 'INVALID_CURSOR');
      }
      const ts = this.timestamp();
      let appliedCount = 0;
      let skippedDuplicateCount = 0;
      const deferredByPending: SyncChangeEvent[] = [];
      const waitingOrders = new Set<string>();

      // Retry withheld changes even on an empty page after a restart. The cursor
      // may have advanced while a write was awaiting its acknowledgement.
      const changes = new Map<string, SyncChangeEvent>();
      for (const change of [...(state.deferredChanges ?? []), ...page.changes]) {
        changes.set(changeKey(change), change);
      }
      for (const [key, change] of changes) {
        // Ignore already-applied operations (duplicate delivery or echo of own push).
        const applied = state.appliedOperations[key];
        // Replay the authoritative task echo in cursor order after any older
        // deferred edit. A later local edit still blocks both until acknowledged.
        if (applied && !(change.entityType === 'task' && applied.cursor === null)) {
          skippedDuplicateCount += 1;
          continue;
        }

        // Preserve local pending changes if a stale or concurrent server version arrives.
        const target = change.entityType === 'inspection_completion' && typeof change.payload?.inspectionId === 'string'
          ? change.payload.inspectionId : change.entityId;
        if (change.entityType === 'work_order' && state.outbox.some(op =>
          op.kind === 'inspection_finish' && op.entityId === change.payload?.inspectionId)) {
          waitingOrders.add(change.entityId);
        }
        if (this.hasPendingOp(state, change.entityType, target, change.unitId) ||
            (change.entityType === 'work_order' && waitingOrders.has(change.entityId))) {
          deferredByPending.push(clone(change));
          continue;
        }

        if (change.action === 'delete') {
          const evictedKey = this.applyDeleteToState(state, change);
          if (evictedKey) blobsToEvict.push(evictedKey);
        } else {
          this.applyUpsertToState(state, change);
        }

        state.appliedOperations[key] = {
          cursor: change.cursor,
          appliedAt: ts,
        };
        appliedCount += 1;
      }

      state.deferredChanges = clone(deferredByPending);
      state.syncCursor = page.nextCursor;
      state.lastSyncAt = ts;
      state.lastSyncError = null;

      return {
        appliedCount,
        skippedDuplicateCount,
        deferredByPending,
        nextCursor: state.syncCursor,
      };
    });

    // Clean up cached server media bytes for tombstoned media AFTER commit.
    for (const key of blobsToEvict) {
      await this.binaryStore.deleteBytes(key);
    }
    return result;
  }

  private applyUpsertToState(state: LocalDatabaseState, change: SyncChangeEvent): void {
    const payload = change.payload;
    if (!payload) return;
    // A delayed PUT receipt cannot undo a later local deletion. Retakes get a new ID.
    if (change.entityType === 'media' && state.media[change.entityId]?.deleted) return;
    const ts = change.occurredAt || this.timestamp();
    delete state.tombstones[tombstoneKey(change.entityType, change.entityId)];

    switch (change.entityType) {
      case 'inspection': {
        const existing = state.inspections[change.entityId];
        const incomingRev =
          typeof change.revision === 'number'
            ? change.revision
            : typeof payload.revision === 'number'
              ? payload.revision
              : existing?.revision ?? 1;
        // Ignore stale versions that are older than already-applied server revision.
        if (existing && incomingRev < existing.revision) return;

        const checklist = Array.isArray(payload.checklist)
          ? (payload.checklist as Item[])
          : existing?.checklist ?? [];
        const rawObs = Array.isArray(payload.observations)
          ? (payload.observations as Partial<StoredObservation>[])
          : [];
        const observations: StoredObservation[] = rawObs.map(obs => ({
          itemId: String(obs.itemId ?? ''),
          state: (obs.state as StoredObservation['state']) ?? 'pending',
          rating: typeof obs.rating === 'number' ? obs.rating : null,
          note: typeof obs.note === 'string' ? obs.note : '',
          mediaIds: Array.isArray(obs.mediaIds) ? obs.mediaIds.map(String) : [],
          finalLabel: (obs.finalLabel as InspectionLabel | null) ?? null,
          observationDate: typeof obs.observationDate === 'string' ? obs.observationDate : null,
          observedAt: typeof obs.observedAt === 'string' ? obs.observedAt : null,
        }));

        state.inspections[change.entityId] = {
          inspectionId: change.entityId,
          unitId: String(payload.unitId ?? change.unitId ?? existing?.unitId ?? ''),
          tenancyId: String(payload.tenancyId ?? existing?.tenancyId ?? ''),
          kind: (payload.kind as InspectionKind) ?? existing?.kind ?? 'move_out',
          baselineId:
            payload.baselineId !== undefined
              ? (payload.baselineId as string | null)
              : existing?.baselineId ?? null,
          step: (payload.step as InspectionStep) ?? existing?.step ?? 'capture',
          room: existing?.room ?? null,
          skippedAI: existing?.skippedAI ?? false,
          revision: incomingRev,
          localRevision: existing?.localRevision ?? incomingRev,
          status: existing?.status ?? 'draft',
          checklist: clone(checklist),
          observations,
          history: existing?.history ?? [],
          dirty: false,
          deleted: false,
          updatedAt: ts,
        };
        break;
      }

      case 'media': {
        if (payload.verified !== true) return;
        const existing = state.media[change.entityId];
        const owner = (payload.owner ?? existing?.owner) as MediaOwner | undefined;
        if (!owner) return;
        const checksum = String(payload.sha256 ?? payload.checksum ?? existing?.checksum ?? '');
        const keepLocalCache = Boolean(existing?.cachedLocally && existing.checksum === checksum);
        state.media[change.entityId] = {
          mediaId: change.entityId,
          mediaKind: (payload.mediaKind as MediaKind) ?? existing?.mediaKind ?? 'photo',
          owner: clone(owner),
          room: String(payload.room ?? existing?.room ?? ''),
          itemIds: Array.isArray(payload.itemIds) ? payload.itemIds.map(String) : existing?.itemIds ?? [],
          observationDate:
            payload.observationDate !== undefined
              ? (payload.observationDate as string | null)
              : existing?.observationDate ?? null,
          capturedAt:
            payload.capturedAt !== undefined
              ? (payload.capturedAt as string | null)
              : existing?.capturedAt ?? null,
          contentType: String(payload.contentType ?? existing?.contentType ?? 'application/octet-stream'),
          sizeBytes: typeof payload.sizeBytes === 'number' ? payload.sizeBytes : existing?.sizeBytes ?? 0,
          checksum,
          storageKey: existing?.storageKey ?? mediaStorageKey(change.entityId),
          uploadState: 'verified',
          serverVerified: true,
          remoteAvailable: true,
          cachedLocally: keepLocalCache,
          lastError: null,
          deleted: false,
          createdAt: String(payload.createdAt ?? existing?.createdAt ?? ts),
          updatedAt: ts,
        };
        break;
      }

      case 'contractor': {
        const existing = state.contractors[change.entityId];
        const incomingRev =
          typeof change.revision === 'number'
            ? change.revision
            : typeof payload.revision === 'number'
              ? payload.revision
              : existing?.revision ?? 1;
        if (existing && incomingRev < existing.revision) return;
        const isDeleted = payload.active === false || payload.deletedAt != null;
        state.contractors[change.entityId] = {
          contractorId: change.entityId,
          name: String(payload.name ?? existing?.name ?? ''),
          trade: String(payload.trade ?? existing?.trade ?? ''),
          phone: String(payload.phone ?? existing?.phone ?? ''),
          email: String(payload.email ?? existing?.email ?? ''),
          revision: incomingRev,
          active: !isDeleted,
          deletedAt: isDeleted ? String(payload.deletedAt ?? ts) : null,
          updatedAt: ts,
        };
        break;
      }

      case 'work_order': {
        const existing = state.workOrders[change.entityId];
        const incomingRev =
          typeof change.revision === 'number'
            ? change.revision
            : typeof payload.revision === 'number'
              ? payload.revision
              : existing?.revision ?? 1;
        if (existing && incomingRev < existing.revision) return;
        state.workOrders[change.entityId] = {
          workOrderId: change.entityId,
          inspectionId: String(payload.inspectionId ?? existing?.inspectionId ?? ''),
          unitId: String(payload.unitId ?? change.unitId ?? existing?.unitId ?? ''),
          tenancyId: String(payload.tenancyId ?? existing?.tenancyId ?? ''),
          status: String(payload.status ?? existing?.status ?? 'Pending contractor contact'),
          priority: String(payload.priority ?? existing?.priority ?? 'Normal'),
          dueDate:
            payload.dueDate !== undefined
              ? (payload.dueDate as string | null)
              : existing?.dueDate ?? null,
          contractorId:
            payload.contractorId !== undefined
              ? (payload.contractorId as string | null)
              : existing?.contractorId ?? null,
          revision: incomingRev,
          lines: Array.isArray(payload.lines)
            ? clone(payload.lines as StoredWorkOrderLine[])
            : existing?.lines ?? [],
          deleted: false,
          updatedAt: ts,
        };
        break;
      }

      case 'task': {
        const unitId = String(payload.unitId ?? change.unitId ?? '');
        const unit = state.units[unitId];
        if (!unit || unit.deleted) return;
        const incomingTask = (payload.task && typeof payload.task === 'object'
          ? payload.task
          : payload) as Partial<Task> & { resolved?: boolean };
        const taskId = String(incomingTask.taskId ?? change.entityId);
        const idx = unit.tasks.findIndex(t => t.taskId === taskId);
        if (incomingTask.resolved === true) {
          if (idx >= 0) {
            unit.tasks[idx] = { ...unit.tasks[idx], status: 'Completed' };
          }
          unit.updatedAt = ts;
          return;
        }
        const merged: Task = {
          taskId,
          kind: String(incomingTask.kind ?? unit.tasks[idx]?.kind ?? 'To-do'),
          due: incomingTask.due !== undefined ? incomingTask.due : unit.tasks[idx]?.due ?? null,
          priority: String(incomingTask.priority ?? unit.tasks[idx]?.priority ?? 'Normal'),
          description: String(incomingTask.description ?? unit.tasks[idx]?.description ?? ''),
          status: String(incomingTask.status ?? unit.tasks[idx]?.status ?? 'Open'),
          itemId: incomingTask.itemId !== undefined ? incomingTask.itemId : unit.tasks[idx]?.itemId ?? null,
          ...(incomingTask.quote ?? unit.tasks[idx]?.quote
            ? { quote: incomingTask.quote ?? unit.tasks[idx]?.quote }
            : {}),
        };
        if (idx >= 0) unit.tasks[idx] = merged;
        else unit.tasks.push(merged);
        unit.updatedAt = ts;
        break;
      }

      case 'apartment_status': {
        const unitId = String(payload.unitId ?? change.unitId ?? change.entityId);
        const unit = state.units[unitId];
        if (!unit || unit.deleted) return;
        if (typeof payload.stage === 'string') unit.stage = payload.stage;
        if (payload.moveOutDate !== undefined) {
          unit.moveOutDate = payload.moveOutDate as string | null;
        }
        if (typeof payload.moveInDate === 'string') {
          unit.moveInDate = payload.moveInDate;
        }
        unit.updatedAt = ts;
        break;
      }

      case 'inspection_completion': {
        const inspectionId = String(payload.inspectionId ?? change.entityId);
        const ins = state.inspections[inspectionId];
        if (ins) {
          ins.status = 'completed';
          ins.dirty = false;
          ins.updatedAt = ts;
        }
        break;
      }

      case 'reply':
      case 'message': {
        const existing = state.replies[change.entityId];
        const direction = payload.direction === 'outbound' ? 'outbound' : 'inbound';
        state.replies[change.entityId] = {
          replyId: change.entityId,
          threadId: typeof payload.threadId === 'string' ? payload.threadId : existing?.threadId ?? null,
          unitId: String(payload.unitId ?? change.unitId ?? existing?.unitId ?? ''),
          workOrderId:
            typeof payload.workOrderId === 'string' ? payload.workOrderId : existing?.workOrderId ?? null,
          taskId: typeof payload.taskId === 'string' ? payload.taskId : existing?.taskId ?? null,
          contractorId:
            typeof payload.contractorId === 'string' ? payload.contractorId : existing?.contractorId ?? null,
          direction,
          subject: typeof payload.subject === 'string' ? payload.subject : existing?.subject ?? null,
          body: String(payload.body ?? existing?.body ?? ''),
          // Reads are monotonic across devices and replays.
          unread: direction === 'inbound' && payload.unread !== false && existing?.unread !== false,
          receivedAt: String(payload.receivedAt ?? ts),
          deleted: false,
        };
        break;
      }

      default:
        break;
    }
  }

  private applyDeleteToState(state: LocalDatabaseState, change: SyncChangeEvent): string | null {
    const ts = change.occurredAt || this.timestamp();
    const reason =
      change.payload && typeof change.payload.reason === 'string' ? change.payload.reason : null;
    state.tombstones[tombstoneKey(change.entityType, change.entityId)] = {
      entityType: change.entityType,
      entityId: change.entityId,
      unitId: change.unitId,
      cursor: change.cursor,
      deletedAt: ts,
      reason,
    };

    switch (change.entityType) {
      case 'contractor': {
        const existing = state.contractors[change.entityId];
        if (existing) {
          // Soft-delete preserves historical quotes, orders, and correspondence.
          existing.active = false;
          existing.deletedAt = ts;
          if (typeof change.revision === 'number') {
            existing.revision = Math.max(existing.revision, change.revision);
          }
          existing.updatedAt = ts;
        }
        return null;
      }
      case 'media': {
        const existing = state.media[change.entityId];
        if (!existing) return null;
        const canEvict = existing.serverVerified && !state.outbox.some(
          op => op.entityId === change.entityId || op.mediaDependencies.includes(change.entityId),
        );
        existing.deleted = true;
        existing.remoteAvailable = false;
        if (canEvict) existing.cachedLocally = false;
        existing.updatedAt = ts;
        return canEvict ? existing.storageKey : null;
      }
      case 'task': {
        for (const unit of Object.values(state.units)) {
          if (change.unitId && unit.unitId !== change.unitId) continue;
          const beforeLen = unit.tasks.length;
          unit.tasks = unit.tasks.filter(t => t.taskId !== change.entityId);
          if (unit.tasks.length !== beforeLen) unit.updatedAt = ts;
        }
        return null;
      }
      case 'work_order': {
        const wo = state.workOrders[change.entityId];
        if (wo) {
          wo.deleted = true;
          wo.updatedAt = ts;
        }
        return null;
      }
      case 'inspection': {
        const ins = state.inspections[change.entityId];
        if (ins) {
          ins.deleted = true;
          ins.updatedAt = ts;
        }
        return null;
      }
      case 'reply':
      case 'message': {
        const reply = state.replies[change.entityId];
        if (reply) {
          reply.deleted = true;
        }
        return null;
      }
      default:
        return null;
    }
  }
}

/**
 * Create a LocalRepository choosing SQLite (when provided), IndexedDB (web),
 * localStorage fallback, or in-memory storage.
 */
export function createLocalRepository(options?: {
  sql?: SqlExecutor;
  nativeFiles?: NativeFileDriver;
  stateStore?: StateStore;
  binaryStore?: BinaryFileStore;
  now?: () => Date;
  idGenerator?: (prefix: string) => string;
}): LocalRepository {
  let stateStore = options?.stateStore;
  if (!stateStore) {
    if (options?.sql) {
      stateStore = new SqliteStateStore(options.sql);
    } else if (typeof globalThis.indexedDB !== 'undefined') {
      stateStore = new IndexedDbStateStore();
    } else if (typeof globalThis.localStorage !== 'undefined') {
      stateStore = new KeyValueStateStore(globalThis.localStorage);
    } else {
      stateStore = new MemoryStateStore();
    }
  }

  let binaryStore = options?.binaryStore;
  if (!binaryStore) {
    if (options?.nativeFiles) {
      binaryStore = new NativeFileBinaryStore(options.nativeFiles);
    } else if (typeof globalThis.indexedDB !== 'undefined') {
      binaryStore = new IndexedDbBinaryStore();
    } else {
      binaryStore = new MemoryBinaryStore();
    }
  }

  return new LocalRepository({
    stateStore,
    binaryStore,
    now: options?.now,
    idGenerator: options?.idGenerator,
  });
}
