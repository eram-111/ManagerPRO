import type { Item, Unit } from './data';
import { sha256Hex } from './storage';

export { sha256Hex };

// Safe user-facing error. Platform exceptions can contain local filesystem paths.
export class VoiceError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'VoiceError';
    this.status = status;
  }
}

export const MAX_VOICE_BYTES = 25 * 1024 * 1024;
export const SCORES = [1, 2, 3, 4, 5] as const;
export type Score = typeof SCORES[number];
export type Label = 'normal_wear' | 'damage' | 'maintenance';
export type Kind = 'move_in' | 'move_out';
export type RepairAction = 'repair' | 'replace';
export type EvidenceSource = 'photo' | 'voice' | 'photo+voice';
export type RetakeKind = 'photo' | 'voice' | 'photo_or_voice';
export type RoomAIPurpose = 'rating' | 'repair';

export const SCORE_LABELS: Record<Score, string> = {
  1: 'Unsafe',
  2: 'Poor',
  3: 'Fair',
  4: 'Good',
  5: 'Excellent',
};

export const SKIP_AI_PROMPT = 'Are you sure you want to skip AI and enter ratings manually?';

export type MediaOwner = {
  unitId: string;
  tenancyId: string;
  inspectionId: string;
};

export type UninspectedState = {
  state: 'not_inspected';
  rating: null;
  observedAt: string;
};

export type Observation = {
  itemId: string;
  note: string;
  mediaIds: string[];
  finalLabel: Label | null;
} & (
  | { state: 'pending'; rating: null }
  | UninspectedState
  | { state: 'rated'; rating: Score }
);

// Structurally compatible with M1 Draft and M2 PhotoDraft with zero casting.
export type PhotoRef = {
  kind: Kind;
  owner: MediaOwner;
  room: string;
  itemId: string;
  observationDate: string;
  mediaId: string;
  contentType: string;
  sizeBytes: number;
  checksum: string | null;
  capturedAt: string | null;
  upload: 'local' | 'pending' | 'verified';
};

export type VoiceTarget = {
  kind: Kind;
  owner: MediaOwner;
  room: string;
  itemIds: string[];
  observationDate: string;
};

export type VoiceClip = VoiceTarget & {
  mediaId: string;
  contentType: string;
  sizeBytes: number;
  durationMs: number | null;
  checksum: string | null;
  capturedAt: string | null;
  upload: 'local' | 'pending' | 'verified';
  scope: 'room' | 'retake';
};

export type VoiceDraft = {
  inspectionId: string;
  unitId: string;
  kind: Kind;
  step: 'capture' | 'review' | 'repairs';
  room: string | null;
  skippedAI: boolean;
  items: Item[];
  observations: Observation[];
  history: (Observation & UninspectedState)[];
  photos?: PhotoRef[];
  voices?: VoiceClip[];
};

export type VoiceUnit = Unit & {
  tenancyId?: string;
  baselineId?: string;
};

export type RoomRatingSuggestion = {
  itemId: string;
  room: string;
  revision: number;
  purpose: 'rating';
  value: Score;
  reason: string;
  observation: string;
  evidenceIds: string[];
  source: EvidenceSource;
  model: string;
  uncertainty: false;
  stale: boolean;
  beforeRating?: number | null;
};

// Structurally compatible with P1 RepairSuggestion (`mobile/repairsModel.ts`).
export type RoomRepairSuggestion = {
  itemId: string;
  room: string;
  revision: number;
  purpose: 'repair';
  value: RepairAction;
  action: RepairAction;
  reason: string;
  observation: string;
  evidenceIds: string[];
  source: EvidenceSource;
  model: string;
  uncertainty: false;
  stale: boolean;
  beforeRating?: number | null;
  afterRating?: number | null;
};

export type RetakePrompt = {
  itemId: string;
  room: string;
  name: string;
  code: string;
  retakeKind: RetakeKind;
  prompt: string;
};

export type StoredRatingSuggestion = {
  suggestion: RoomRatingSuggestion;
  basisState: Observation['state'];
  basisRating: number | null;
  basisNote: string;
  basisMediaIds: string[];
  acceptedByManager: boolean;
  receivedAt: string;
};

export type RoomAIState = {
  inspectionId: string;
  ratingSuggestions: Record<string, StoredRatingSuggestion>;
  repairSuggestions: Record<string, RoomRepairSuggestion>;
  repairBasis: Record<string, ItemSnapshot>;
  unresolved: Record<string, RetakePrompt>;
  unresolvedRepairs: Record<string, RetakePrompt>;
  noRepairItemIds: string[];
};

export type RoomAIRequestPayload = {
  purpose: RoomAIPurpose;
  revision: number;
  room?: string;
  itemIds: string[];
  evidenceIds: string[];
};

export type RoomAIResponse = {
  inspectionId: string;
  revision: number;
  purpose: RoomAIPurpose;
  room?: string;
  suggestions: (RoomRatingSuggestion | RoomRepairSuggestion)[];
  unresolvedItemIds: string[];
  resubmitItemIds?: string[];
  unresolved: RetakePrompt[];
  noRepairItemIds?: string[];
};

export type ItemSnapshot = {
  state: Observation['state'];
  rating: number | null;
  note: string;
  mediaIds: string[];
};

export type InFlightRoomAIContext = {
  unitId: string;
  inspectionId: string;
  room: string | null;
  purpose: RoomAIPurpose;
  revision: number;
  requestedItemIds: string[];
  requestedEvidenceIds: string[];
  itemSnapshots: Record<string, ItemSnapshot>;
};

export type VoiceReceipt = {
  verified: boolean;
  mediaKind: string;
  mediaId: string;
  owner: MediaOwner;
  contentType: string;
  observationDate: string;
  room: string;
  itemIds: string[];
  capturedAt: string | null;
  sizeBytes: number;
  sha256: string;
};

export type VoiceStorageAdapter = Pick<Storage, 'getItem' | 'setItem'>;

// Expo SDK 54 exposes recorder instances on the optional ExpoAudio module.
// The app can still attach a file when the native build omits that module.
export type NativeVoiceModule = {
  requestRecordingPermissionsAsync(): Promise<{ granted: boolean }>;
  setAudioModeAsync(mode: { allowsRecording: boolean; playsInSilentMode: boolean }): Promise<void>;
  AudioRecorder: new (options: Record<string, string | number>) => {
    prepareToRecordAsync(): Promise<void>;
    record(): void;
    stop(): Promise<void>;
    uri: string | null;
    release(): void;
  };
};

export async function startNativeVoice(
  audio: NativeVoiceModule | null,
  ios: boolean,
  readFile: (uri: string) => Promise<ArrayBuffer>,
) {
  if (!audio?.AudioRecorder || !audio.requestRecordingPermissionsAsync) {
    throw new VoiceError('Voice recorder unavailable. Attach an audio file or enter ratings manually.');
  }
  if (!(await audio.requestRecordingPermissionsAsync()).granted) {
    throw new VoiceError('Microphone permission denied. Attach an audio file or enter ratings manually.');
  }
  const recorder = new audio.AudioRecorder({
    extension: '.m4a', sampleRate: 44100, numberOfChannels: 1, bitRate: 64000,
    ...(ios ? { outputFormat: 'aac ', audioQuality: 127 } : { outputFormat: 'mpeg4', audioEncoder: 'aac' }),
  });
  const release = async () => {
    recorder.release();
    if (ios) {
      await audio.setAudioModeAsync({ allowsRecording: false, playsInSilentMode: false }).catch(() => {});
    }
  };
  try {
    if (ios) await audio.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    await recorder.prepareToRecordAsync();
    recorder.record();
  } catch (error) {
    await release();
    throw error;
  }
  const started = Date.now();
  return {
    async stop() {
      try {
        await recorder.stop();
        if (!recorder.uri) throw new VoiceError('Recording stopped without audio.');
        const durationMs = Date.now() - started;
        const bytes = await readFile(recorder.uri);
        return { bytes, durationMs, capturedAt: new Date(started).toISOString() };
      } finally {
        await release();
      }
    },
    async cancel() {
      try {
        await recorder.stop();
      } finally {
        await release();
      }
    },
  };
}

const URI_PREFIXES = [
  'file:', 'http:', 'https:', 'content:', 'data:', 'blob:', 'javascript:', 'mailto:', 'tel:',
];

const HEIF_BRANDS = new Set([
  'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1',
]);
const AUDIO_MP4_BRANDS = new Set([
  'M4A ', 'M4B ', 'mp41', 'mp42', 'isom', 'iso2', 'mp4a',
]);

// Exact 36-case opaque-ID parity with B1, B2, B3, B4, M3, P1, and server/room_ai.py.
export function isOpaqueId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..') return false;
  if (value.includes('/') || value.includes('\\') || value.includes('://')) return false;
  const lower = value.toLowerCase();
  if (URI_PREFIXES.some(prefix => lower.startsWith(prefix))) return false;
  return !/[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidScore(value: unknown): value is Score {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

function sameOwner(a: MediaOwner, b: MediaOwner): boolean {
  return a.unitId === b.unitId && a.tenancyId === b.tenancyId && a.inspectionId === b.inspectionId;
}

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, idx) => v === sortedB[idx]);
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) out += String.fromCharCode(bytes[start + i]);
  return out;
}

export function checkVoiceSize(size: number): void {
  if (size <= 0) throw new VoiceError('The recorded or selected audio file is empty.');
  if (size > MAX_VOICE_BYTES) throw new VoiceError('Choose or record audio up to 25 MB.');
}

// Validate audio container signatures matching server/media.py (B4) exactly.
export function audioType(bytes: ArrayBuffer): string {
  checkVoiceSize(bytes.byteLength);
  const data = new Uint8Array(bytes);
  const view = new DataView(bytes);
  const len = data.length;

  // audio/wav: RIFF....WAVE + fmt chunk within first 4096 bytes
  if (len >= 12 && readAscii(data, 0, 4) === 'RIFF' && readAscii(data, 8, 4) === 'WAVE') {
    const riffSize = view.getUint32(4, true);
    if (riffSize >= 4 && riffSize + 8 <= len) {
      const scanLimit = Math.min(len, 4096);
      for (let i = 12; i + 4 <= scanLimit; i++) {
        if (data[i] === 0x66 && data[i + 1] === 0x6d && data[i + 2] === 0x74 && data[i + 3] === 0x20) {
          return 'audio/wav';
        }
      }
    }
  }

  // audio/webm: EBML magic 1A 45 DF A3
  if (len >= 16 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return 'audio/webm';
  }

  // audio/ogg: OggS
  if (len >= 28 && readAscii(data, 0, 4) === 'OggS') {
    return 'audio/ogg';
  }

  // audio/mp4 (m4a): valid ftyp box, excluding HEIF photo brands
  if (len >= 16 && readAscii(data, 4, 4) === 'ftyp') {
    let boxSize = view.getUint32(0, false);
    if (boxSize === 0) boxSize = len;
    if (boxSize >= 16 && boxSize <= len && (boxSize - 16) % 4 === 0) {
      const major = readAscii(data, 8, 4);
      const brands = new Set<string>([major]);
      for (let off = 16; off < boxSize; off += 4) {
        brands.add(readAscii(data, off, 4));
      }
      const hasHeif = [...brands].some(b => HEIF_BRANDS.has(b));
      if (!hasHeif && [...brands].some(b => AUDIO_MP4_BRANDS.has(b))) {
        return 'audio/mp4';
      }
    }
  }

  // audio/mpeg: ID3v2 header or MPEG frame sync
  if (
    len > 10 &&
    readAscii(data, 0, 3) === 'ID3' &&
    (data[3] === 2 || data[3] === 3 || data[3] === 4) &&
    data[4] !== 0xff &&
    data[6] < 0x80 && data[7] < 0x80 && data[8] < 0x80 && data[9] < 0x80
  ) {
    return 'audio/mpeg';
  }
  if (len >= 4 && data[0] === 0xff && (data[1] & 0xe0) === 0xe0) {
    const versionBits = (data[1] >> 3) & 0x03;
    const layerBits = (data[1] >> 1) & 0x03;
    const bitrateBits = (data[2] >> 4) & 0x0f;
    const sampleBits = (data[2] >> 2) & 0x03;
    if (versionBits !== 1 && layerBits !== 0 && bitrateBits !== 0x0f && sampleBits !== 3) {
      return 'audio/mpeg';
    }
  }

  // audio/aac: ADIF or ADTS
  if (len >= 4 && readAscii(data, 0, 4) === 'ADIF') {
    return 'audio/aac';
  }
  if (len >= 7 && data[0] === 0xff && (data[1] & 0xf6) === 0xf0) {
    const sampleFreqIdx = (data[2] >> 2) & 0x0f;
    if (sampleFreqIdx <= 12) return 'audio/aac';
  }

  throw new VoiceError('Unsupported audio format. Record or attach M4A, WAV, WebM, OGG, MP3, or AAC.');
}

export function voiceTarget(
  unit: VoiceUnit,
  draft: VoiceDraft,
  room: string,
  itemIds?: readonly string[],
): VoiceTarget | null {
  if (unit.unitId !== draft.unitId) {
    throw new VoiceError('This room does not belong to the active apartment.');
  }
  const day = draft.kind === 'move_in' ? unit.moveInDate : unit.moveOutDate;
  if (!isValidIsoDate(day)) return null;

  const roomItems = draft.items.filter(item => item.room === room);
  if (!roomItems.length) {
    throw new VoiceError('No checklist items found for this room.');
  }
  const roomIds = new Set(roomItems.map(i => i.itemId));
  const selectedIds = itemIds && itemIds.length
    ? [...new Set(itemIds)]
    : roomItems.map(i => i.itemId);
  if (!selectedIds.length || !selectedIds.every(id => roomIds.has(id))) {
    throw new VoiceError('Voice target items must belong to the selected room.');
  }

  const stay = [unit.unitId, unit.moveInDate].map(encodeURIComponent).join(':');
  const owner: MediaOwner = {
    unitId: unit.unitId,
    tenancyId: unit.tenancyId ?? 'stay:' + stay,
    inspectionId: draft.inspectionId,
  };
  return {
    kind: draft.kind,
    owner,
    room,
    itemIds: selectedIds,
    observationDate: day,
  };
}

function belongsToDraft(media: PhotoRef | VoiceClip, draft: VoiceDraft) {
  return media.kind === draft.kind && media.owner.unitId === draft.unitId &&
    media.owner.inspectionId === draft.inspectionId && isOpaqueId(media.mediaId);
}

export function voicesForRoom(draft: VoiceDraft, room: string): VoiceClip[] {
  return (draft.voices ?? []).filter(
    clip => clip.room === room && belongsToDraft(clip, draft),
  );
}

export function photosForRoom(draft: VoiceDraft, room: string): PhotoRef[] {
  return (draft.photos ?? []).filter(
    photo => photo.room === room && belongsToDraft(photo, draft),
  );
}

export function createVoiceId(): string {
  const rand = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '')
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return 'voice-' + rand;
}

export function describeVoiceClip(
  target: VoiceTarget,
  bytes: ArrayBuffer,
  options?: {
    mediaId?: string;
    capturedAt?: string | null;
    durationMs?: number | null;
    scope?: 'room' | 'retake';
    checksum?: string | null;
  },
): VoiceClip {
  const contentType = audioType(bytes);
  const mediaId = options?.mediaId ?? createVoiceId();
  if (!isOpaqueId(mediaId)) throw new VoiceError('Invalid voice clip ID.');
  const scope = options?.scope ?? (target.itemIds.length === 1 ? 'retake' : 'room');
  return {
    ...target,
    itemIds: [...target.itemIds],
    mediaId,
    contentType,
    sizeBytes: bytes.byteLength,
    durationMs: typeof options?.durationMs === 'number' && options.durationMs >= 0
      ? Math.round(options.durationMs)
      : null,
    checksum: options?.checksum ?? null,
    capturedAt: options?.capturedAt === undefined ? new Date().toISOString() : options.capturedAt,
    upload: 'local',
    scope,
  };
}

export function attachVoiceClip(
  draft: VoiceDraft,
  unit: VoiceUnit,
  clip: VoiceClip,
  previousId?: string,
): VoiceDraft {
  const target = voiceTarget(unit, draft, clip.room, clip.itemIds);
  if (
    !target ||
    !sameOwner(target.owner, clip.owner) ||
    target.observationDate !== clip.observationDate ||
    !sameIdList(target.itemIds, clip.itemIds) ||
    !isOpaqueId(clip.mediaId)
  ) {
    throw new VoiceError('Voice clip does not match this inspection room.');
  }
  const existing = draft.voices ?? [];
  if (existing.some(v => v.mediaId === clip.mediaId)) {
    throw new VoiceError('Duplicate voice clip ID.');
  }
  if (previousId !== undefined && !existing.some(v => v.mediaId === previousId)) {
    throw new VoiceError('The previous voice clip changed. Reopen the room and try again.');
  }

  const voices = [...existing.filter(v => v.mediaId !== previousId), clip];
  const linkedSet = new Set(clip.itemIds);
  const observations = draft.observations.map(row => {
    let mediaIds = previousId ? row.mediaIds.filter(id => id !== previousId) : row.mediaIds;
    if (linkedSet.has(row.itemId) && !mediaIds.includes(clip.mediaId)) {
      mediaIds = [...mediaIds, clip.mediaId];
    }
    return mediaIds === row.mediaIds ? row : { ...row, mediaIds };
  });
  return { ...draft, voices, observations };
}

export function removeLocalVoiceClip(draft: VoiceDraft, mediaId: string): VoiceDraft {
  const target = (draft.voices ?? []).find(v => v.mediaId === mediaId);
  if (!target) return draft;
  if (target.upload === 'verified') {
    throw new VoiceError('Verified voice evidence cannot be removed locally.');
  }
  const voices = (draft.voices ?? []).filter(v => v.mediaId !== mediaId);
  const observations = draft.observations.map(row =>
    row.mediaIds.includes(mediaId)
      ? { ...row, mediaIds: row.mediaIds.filter(id => id !== mediaId) }
      : row,
  );
  return { ...draft, voices, observations };
}

export function updateVoiceUpload(draft: VoiceDraft, updated: VoiceClip): VoiceDraft {
  const existing = (draft.voices ?? []).find(v => v.mediaId === updated.mediaId);
  if (!existing || existing.upload === 'verified') return draft;
  if (!sameOwner(existing.owner, updated.owner)) return draft;
  const voices = (draft.voices ?? []).map(v => (v.mediaId === updated.mediaId ? updated : v));
  return { ...draft, voices };
}

function isWebPlatform(): boolean {
  try {
    const { Platform } = require('react-native') as typeof import('react-native');
    return Platform.OS === 'web';
  } catch {
    return true;
  }
}

const IDB_NAME = 'inspection-voice-v1';
const IDB_STORE = 'clips';

function openVoiceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new VoiceError('Local voice storage is unavailable in this browser.'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new VoiceError('Could not open local voice storage.'));
  });
}

async function browserWriteVoice(mediaId: string, bytes: ArrayBuffer): Promise<void> {
  const db = await openVoiceDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(bytes.slice(0), mediaId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new VoiceError('Could not save voice recording locally.'));
    });
  } finally {
    db.close();
  }
}

async function browserReadVoice(mediaId: string): Promise<ArrayBuffer> {
  const db = await openVoiceDb();
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(mediaId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(new VoiceError('Local voice clip could not be read.'));
    });
    if (!(result instanceof ArrayBuffer)) {
      throw new VoiceError('Local voice clip is missing. Record or attach it again.');
    }
    return result;
  } finally {
    db.close();
  }
}

function nativeVoiceFile(mediaId: string) {
  const { Directory, File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
  const dir = new Directory(Paths.document, 'inspection-voice');
  if (!dir.exists) dir.create({ intermediates: true });
  const safeName = mediaId.replace(/[^a-zA-Z0-9_-]/g, c => '_' + c.charCodeAt(0).toString(16));
  return new File(dir, safeName + '.bin');
}

export async function storeVoiceBytes(clip: VoiceClip, bytes: ArrayBuffer): Promise<void> {
  checkVoiceSize(bytes.byteLength);
  if (bytes.byteLength !== clip.sizeBytes || audioType(bytes) !== clip.contentType) {
    throw new VoiceError('Voice recording changed before saving locally.');
  }
  if (isWebPlatform()) {
    await browserWriteVoice(clip.mediaId, bytes);
    return;
  }
  const file = nativeVoiceFile(clip.mediaId);
  file.create({ overwrite: true });
  file.write(new Uint8Array(bytes));
  if (file.size !== bytes.byteLength) {
    throw new VoiceError('Incomplete local voice file.');
  }
}

export async function readVoiceBytes(clip: VoiceClip): Promise<ArrayBuffer> {
  if (isWebPlatform()) return browserReadVoice(clip.mediaId);
  const file = nativeVoiceFile(clip.mediaId);
  if (!file.exists) {
    throw new VoiceError('Local voice clip is missing. Record or attach it again.');
  }
  return file.arrayBuffer();
}

export async function voicePlaybackUri(clip: VoiceClip): Promise<string> {
  if (!isWebPlatform()) return nativeVoiceFile(clip.mediaId).uri;
  const bytes = await browserReadVoice(clip.mediaId);
  return URL.createObjectURL(new Blob([bytes], { type: clip.contentType }));
}

export function releaseVoicePlaybackUri(uri: string): void {
  if (uri.startsWith('blob:')) URL.revokeObjectURL(uri);
}

export async function prepareVoiceUpload(clip: VoiceClip, bytes: ArrayBuffer): Promise<VoiceClip> {
  if (clip.sizeBytes !== bytes.byteLength || clip.contentType !== audioType(bytes)) {
    throw new VoiceError('Local voice clip changed. Record or attach it again before uploading.');
  }
  const digest = await sha256Hex(bytes);
  if (clip.checksum && clip.checksum !== digest) {
    throw new VoiceError('Local voice clip checksum changed. Record or attach it again.');
  }
  return { ...clip, checksum: digest, upload: 'pending' };
}

// Exact B4 / I2 wire format for PUT /v1/media/{mediaId}.
export function voiceUploadRequest(origin: string, clip: VoiceClip) {
  if (!clip.checksum) throw new VoiceError('A SHA-256 checksum is required before uploading.');
  const { owner, room, observationDate, capturedAt, checksum, itemIds } = clip;
  return {
    url: origin.replace(/\/$/, '') + '/v1/media/' + encodeURIComponent(clip.mediaId),
    headers: {
      'Content-Type': clip.contentType,
      'X-Media-Metadata': encodeURIComponent(JSON.stringify({
        owner,
        room,
        observationDate,
        capturedAt,
        checksum,
        itemIds,
      })),
    },
  };
}

export function verifyVoiceReceipt(clip: VoiceClip, receipt: VoiceReceipt): VoiceClip {
  if (
    receipt?.verified !== true ||
    receipt.mediaKind !== 'voice' ||
    receipt.mediaId !== clip.mediaId ||
    !receipt.owner ||
    !sameOwner(receipt.owner, clip.owner) ||
    receipt.room !== clip.room ||
    receipt.observationDate !== clip.observationDate ||
    !Array.isArray(receipt.itemIds) ||
    !sameIdList(clip.itemIds, receipt.itemIds) ||
    receipt.contentType !== clip.contentType ||
    receipt.sizeBytes !== clip.sizeBytes ||
    !clip.checksum ||
    receipt.sha256 !== clip.checksum ||
    (clip.capturedAt === null
      ? receipt.capturedAt !== null
      : !receipt.capturedAt || Date.parse(receipt.capturedAt) !== Date.parse(clip.capturedAt))
  ) {
    throw new VoiceError('Voice upload could not be verified. Retry with the saved clip.');
  }
  return { ...clip, upload: 'verified' };
}

export type VoiceUploadFn = (
  clip: VoiceClip,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
  onPending: (next: VoiceClip) => void,
  apiBaseUrl?: string,
) => Promise<VoiceClip>;

export async function uploadVoiceClip(
  clip: VoiceClip,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
  onPending: (next: VoiceClip) => void,
  apiBaseUrl?: string,
  readBytesImpl: (c: VoiceClip) => Promise<ArrayBuffer> = readVoiceBytes,
): Promise<VoiceClip> {
  const origin = apiBaseUrl ?? process.env.EXPO_PUBLIC_API_URL ?? (isWebPlatform() ? 'http://127.0.0.1:8000' : '');
  if (!origin) {
    throw new VoiceError('No upload server configured. Your voice clip is saved on this device.');
  }
  const bytes = await readBytesImpl(clip);
  const next = await prepareVoiceUpload(clip, bytes);
  const { url, headers } = voiceUploadRequest(origin, next);
  if (signal.aborted) throw new VoiceError('Upload cancelled.');
  onPending(next);

  const receipt = await new Promise<VoiceReceipt>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const cancel = () => xhr.abort();
    xhr.open('PUT', url);
    xhr.timeout = 90000;
    xhr.responseType = 'json';
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response);
      } else if (xhr.status === 409) {
        reject(new VoiceError('Voice clip ID conflict. Record or attach a new clip.', 409));
      } else if (xhr.status === 413) {
        reject(new VoiceError('Voice clip exceeds the 25 MB upload limit.', 413));
      } else if (xhr.status === 404 || xhr.status === 405) {
        reject(new VoiceError('Uploads are unavailable on this server. Your voice clip stays saved locally.', xhr.status));
      } else {
        reject(new VoiceError('Voice upload failed. Check your connection and retry.', xhr.status));
      }
    };
    xhr.onerror = xhr.ontimeout = () =>
      reject(new VoiceError('Upload unavailable. Check your connection and retry.'));
    xhr.onabort = () => reject(new VoiceError('Upload cancelled.'));
    xhr.onloadend = () => signal.removeEventListener('abort', cancel);
    signal.addEventListener('abort', cancel);
    xhr.send(bytes);
  });

  return verifyVoiceReceipt(next, receipt);
}

// ---------- Room AI state, scoping, HTTP client, and reconciliation ----------

export function emptyRoomAIState(inspectionId: string): RoomAIState {
  return {
    inspectionId,
    ratingSuggestions: {},
    repairSuggestions: {},
    repairBasis: {},
    unresolved: {},
    unresolvedRepairs: {},
    noRepairItemIds: [],
  };
}

const ROOM_AI_KEY = (inspectionId: string) => 'inspection.room_ai.v1:' + inspectionId;

export function saveRoomAIState(state: RoomAIState, storage?: VoiceStorageAdapter): void {
  const store = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined);
  if (!store) return;
  try {
    store.setItem(ROOM_AI_KEY(state.inspectionId), JSON.stringify(state));
  } catch {
    // Non-fatal: manual draft remains authoritative and unaffected.
  }
}

export function loadRoomAIState(inspectionId: string, storage?: VoiceStorageAdapter): RoomAIState {
  const store = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined);
  if (!store) return emptyRoomAIState(inspectionId);
  try {
    const raw = store.getItem(ROOM_AI_KEY(inspectionId));
    if (!raw) return emptyRoomAIState(inspectionId);
    const parsed = JSON.parse(raw) as Partial<RoomAIState>;
    if (!parsed || parsed.inspectionId !== inspectionId) return emptyRoomAIState(inspectionId);
    return {
      inspectionId,
      ratingSuggestions: parsed.ratingSuggestions && typeof parsed.ratingSuggestions === 'object'
        ? parsed.ratingSuggestions
        : {},
      repairSuggestions: parsed.repairSuggestions && typeof parsed.repairSuggestions === 'object'
        ? parsed.repairSuggestions
        : {},
      repairBasis: parsed.repairBasis ?? {},
      unresolvedRepairs: parsed.unresolvedRepairs ?? {},
      unresolved: parsed.unresolved && typeof parsed.unresolved === 'object'
        ? parsed.unresolved
        : {},
      noRepairItemIds: Array.isArray(parsed.noRepairItemIds) ? parsed.noRepairItemIds : [],
    };
  } catch {
    return emptyRoomAIState(inspectionId);
  }
}

export function collectRoomEvidenceSummary(draft: VoiceDraft, room: string, scopeItemIds?: readonly string[]) {
  const roomItems = draft.items.filter(i => i.room === room);
  const allowedIds = new Set(scopeItemIds?.length ? scopeItemIds : roomItems.map(i => i.itemId));

  const roomPhotos = photosForRoom(draft, room).filter(p => allowedIds.has(p.itemId));
  const roomVoices = voicesForRoom(draft, room).filter(v => v.itemIds.some(id => allowedIds.has(id)));

  const verifiedPhotos = roomPhotos.filter(p => p.upload === 'verified');
  const verifiedVoices = roomVoices.filter(v => v.upload === 'verified');
  const unverifiedPhotos = roomPhotos.filter(p => p.upload !== 'verified');
  const unverifiedVoices = roomVoices.filter(v => v.upload !== 'verified');

  const verifiedEvidenceIds: string[] = [];
  const seen = new Set<string>();
  for (const p of verifiedPhotos) {
    if (!seen.has(p.mediaId)) {
      seen.add(p.mediaId);
      verifiedEvidenceIds.push(p.mediaId);
    }
  }
  for (const v of verifiedVoices) {
    if (!seen.has(v.mediaId)) {
      seen.add(v.mediaId);
      verifiedEvidenceIds.push(v.mediaId);
    }
  }

  return {
    roomItems,
    verifiedPhotos,
    verifiedVoices,
    unverifiedPhotos,
    unverifiedVoices,
    verifiedEvidenceIds,
    hasVerifiedPhoto: verifiedPhotos.length > 0,
    hasVerifiedVoice: verifiedVoices.length > 0,
  };
}

// Keep local media metadata (`photos`, `voices`) out of B1 payloads and only include verified opaque mediaIds.
export function verifiedMediaIdsForObservation(draft: VoiceDraft, itemId: string): string[] {
  const room = draft.items.find(item => item.itemId === itemId)?.room;
  if (!room) return [];
  const verified = new Set<string>();
  for (const p of photosForRoom(draft, room)) {
    if (p.upload === 'verified' && p.itemId === itemId) {
      verified.add(p.mediaId);
    }
  }
  for (const v of voicesForRoom(draft, room)) {
    if (v.upload === 'verified' && v.itemIds.includes(itemId)) {
      verified.add(v.mediaId);
    }
  }
  const obs = draft.observations.find(row => row.itemId === itemId);
  if (!obs) return [...verified];
  const out: string[] = [];
  for (const id of obs.mediaIds) {
    if (isOpaqueId(id) && verified.has(id) && !out.includes(id)) out.push(id);
  }
  for (const id of verified) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function buildRoomAIRequest(
  draft: VoiceDraft,
  room: string,
  purpose: RoomAIPurpose,
  revision: number,
  options?: {
    online: boolean;
    onlyItemIds?: readonly string[];
  },
): { payload: RoomAIRequestPayload; context: InFlightRoomAIContext } {
  if (options && !options.online) {
    throw new VoiceError('Room AI is unavailable offline. Continue entering ratings manually.');
  }
  if (draft.skippedAI) {
    throw new VoiceError('Room AI was skipped for this inspection. Enter ratings manually.');
  }
  if (!Number.isInteger(revision) || revision < 1) {
    throw new VoiceError('Save the inspection draft to the server before running Room AI.');
  }
  const roomItems = draft.items.filter(i => i.room === room);
  if (!roomItems.length) {
    throw new VoiceError('No checklist items found for this room.');
  }
  const roomIdSet = new Set(roomItems.map(i => i.itemId));
  const targetItemIds = options?.onlyItemIds
    ? [...new Set(options.onlyItemIds)].filter(id => roomIdSet.has(id))
    : roomItems.map(i => i.itemId);
  if (!targetItemIds.length) {
    throw new VoiceError('Select at least one room item to analyze.');
  }

  const evidence = collectRoomEvidenceSummary(draft, room, targetItemIds);
  const obsById = new Map(draft.observations.map(row => [row.itemId, row]));
  const itemSnapshots: Record<string, ItemSnapshot> = {};
  for (const id of targetItemIds) {
    const obs = obsById.get(id);
    itemSnapshots[id] = {
      state: obs?.state ?? 'pending',
      rating: obs?.rating ?? null,
      note: obs?.note ?? '',
      mediaIds: obs ? [...obs.mediaIds] : [],
    };
  }

  const payload: RoomAIRequestPayload = {
    purpose,
    revision,
    room,
    itemIds: targetItemIds,
    evidenceIds: evidence.verifiedEvidenceIds,
  };
  const context: InFlightRoomAIContext = {
    unitId: draft.unitId,
    inspectionId: draft.inspectionId,
    room,
    purpose,
    revision,
    requestedItemIds: targetItemIds,
    requestedEvidenceIds: [...evidence.verifiedEvidenceIds],
    itemSnapshots,
  };
  return { payload, context };
}

export async function requestRoomAISuggestions(
  apiBaseUrl: string,
  inspectionId: string,
  payload: RoomAIRequestPayload,
  options?: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<RoomAIResponse> {
  if (!apiBaseUrl) {
    throw new VoiceError('No API server configured. Continue entering ratings manually.');
  }
  if (!isOpaqueId(inspectionId)) {
    throw new VoiceError('Invalid inspection ID.');
  }
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new VoiceError('Network client unavailable. Continue manually.');
  }

  const url = apiBaseUrl.replace(/\/$/, '') + '/v1/inspections/' + encodeURIComponent(inspectionId) + '/suggestions';
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: options?.signal,
    });
  } catch (err) {
    if (options?.signal?.aborted) throw new VoiceError('Room AI request cancelled.');
    throw new VoiceError('Room AI is unreachable. Your draft is safe; continue manually.');
  }

  let body: Record<string, unknown> | null = null;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }

  if (!response.ok) {
    const serverMsg = typeof body?.error === 'string' && body.error.trim() ? body.error.trim() : null;
    if (response.status === 409) {
      throw new VoiceError(serverMsg ?? 'Inspection changed. Reload before retrying Room AI.', 409);
    }
    if (response.status === 503) {
      throw new VoiceError(serverMsg ?? 'Room AI is not configured on the server. Continue manually.', 503);
    }
    if (response.status === 502) {
      throw new VoiceError(serverMsg ?? 'Room AI provider failed. Retry or continue manually.', 502);
    }
    if (response.status === 413) {
      throw new VoiceError(serverMsg ?? 'Evidence payload is too large. Analyze fewer items.', 413);
    }
    throw new VoiceError(serverMsg ?? 'Room AI request failed. Continue manually.', response.status);
  }

  if (!body || typeof body !== 'object' || !Array.isArray(body.suggestions) || !Array.isArray(body.unresolved)) {
    throw new VoiceError('Room AI returned an invalid response. Continue manually.', 502);
  }
  return body as unknown as RoomAIResponse;
}

export function isRatingSuggestionStale(
  stored: StoredRatingSuggestion,
  currentObs: Observation | undefined,
  currentRevision: number,
): boolean {
  if (!currentObs) return true;
  if (stored.suggestion.stale) return true;
  if (!Number.isInteger(currentRevision) || stored.suggestion.revision !== currentRevision) return true;
  if (currentObs.state === 'not_inspected' && stored.basisState !== 'not_inspected') return true;
  if (currentObs.note !== stored.basisNote) return true;
  if (!sameIdList(currentObs.mediaIds, stored.basisMediaIds)) return true;
  // If manager manually changed rating away from the basis/suggested score, mark overridden (not stale unless accepted changed)
  if (!stored.acceptedByManager && currentObs.rating !== stored.basisRating) {
    return false;
  }
  return false;
}

export function ratingSuggestionStatus(
  stored: StoredRatingSuggestion,
  currentObs: Observation | undefined,
  currentRevision: number,
): 'pending' | 'accepted' | 'overridden' | 'stale' {
  if (isRatingSuggestionStale(stored, currentObs, currentRevision)) return 'stale';
  if (!currentObs || currentObs.state !== 'rated') return 'pending';
  if (currentObs.rating === stored.suggestion.value) return 'accepted';
  return 'overridden';
}

export type ReconcileOutcome = {
  accepted: boolean;
  reason?: string;
  state: RoomAIState;
  acceptedCount: number;
  droppedCount: number;
  unresolvedCount: number;
};

// Fail-closed reconciliation: protects against wrong unit, stale revision, and mid-flight manual edits.
export function reconcileRoomAIResponse(
  state: RoomAIState,
  context: InFlightRoomAIContext,
  currentDraft: VoiceDraft,
  currentRevision: number,
  raw: RoomAIResponse,
): ReconcileOutcome {
  if (
    currentDraft.skippedAI ||
    currentDraft.unitId !== context.unitId ||
    currentDraft.inspectionId !== context.inspectionId ||
    state.inspectionId !== currentDraft.inspectionId
  ) {
    return {
      accepted: false,
      reason: 'Ignored a Room AI response after skipping or switching inspections.',
      state,
      acceptedCount: 0,
      droppedCount: raw.suggestions?.length ?? 0,
      unresolvedCount: 0,
    };
  }

  if (
    raw.inspectionId !== context.inspectionId ||
    raw.purpose !== context.purpose ||
    raw.revision !== context.revision ||
    currentRevision !== context.revision ||
    (context.room !== null && raw.room !== undefined && raw.room !== context.room)
  ) {
    return {
      accepted: false,
      reason: 'Ignored stale Room AI response after an inspection update.',
      state,
      acceptedCount: 0,
      droppedCount: raw.suggestions?.length ?? 0,
      unresolvedCount: 0,
    };
  }

  const itemById = new Map(currentDraft.items.map(i => [i.itemId, i]));
  const obsById = new Map(currentDraft.observations.map(o => [o.itemId, o]));
  const requestedSet = new Set(context.requestedItemIds);
  const allowedEvidenceSet = new Set(context.requestedEvidenceIds);

  const nextRatings = { ...state.ratingSuggestions };
  const nextRepairs = { ...state.repairSuggestions };
  const nextBasis = { ...state.repairBasis };
  const nextUnresolved = { ...(context.purpose === 'repair' ? state.unresolvedRepairs : state.unresolved) };
  const noRepairSet = new Set(state.noRepairItemIds);

  let acceptedCount = 0;
  let droppedCount = 0;

  const isEditedMidFlight = (itemId: string): boolean => {
    const snap = context.itemSnapshots[itemId];
    const obs = obsById.get(itemId);
    if (!snap || !obs) return true;
    return (
      obs.state !== snap.state ||
      obs.rating !== snap.rating ||
      obs.note !== snap.note ||
      !sameIdList(obs.mediaIds, snap.mediaIds)
    );
  };

  for (const rawSug of raw.suggestions ?? []) {
    if (!rawSug || typeof rawSug !== 'object') {
      droppedCount++;
      continue;
    }
    const itemId = rawSug.itemId;
    const item = itemById.get(itemId);
    const obs = obsById.get(itemId);
    const itemEvidenceSet = new Set(verifiedMediaIdsForObservation(currentDraft, itemId));
    if (
      !isOpaqueId(itemId) ||
      !requestedSet.has(itemId) ||
      !item ||
      !obs ||
      rawSug.room !== item.room ||
      rawSug.purpose !== context.purpose ||
      rawSug.revision !== currentRevision ||
      rawSug.stale === true ||
      rawSug.uncertainty !== false ||
      typeof rawSug.reason !== 'string' ||
      !rawSug.reason.trim() ||
      typeof rawSug.observation !== 'string' ||
      !rawSug.observation.trim() ||
      !Array.isArray(rawSug.evidenceIds) ||
      !rawSug.evidenceIds.length ||
      new Set(rawSug.evidenceIds).size !== rawSug.evidenceIds.length ||
      !rawSug.evidenceIds.every(eid => isOpaqueId(eid) && allowedEvidenceSet.has(eid) && itemEvidenceSet.has(eid))
    ) {
      droppedCount++;
      continue;
    }

    // Never overwrite or attach suggestions for an item edited manually while in flight.
    if (isEditedMidFlight(itemId)) {
      droppedCount++;
      continue;
    }

    if (context.purpose === 'rating') {
      if (!isValidScore(rawSug.value)) {
        droppedCount++;
        continue;
      }
      const verifiedSug: RoomRatingSuggestion = {
        ...(rawSug as RoomRatingSuggestion),
        purpose: 'rating',
        value: rawSug.value,
        reason: rawSug.reason.trim(),
        observation: rawSug.observation.trim(),
        evidenceIds: [...rawSug.evidenceIds],
        uncertainty: false,
        stale: false,
      };
      nextRatings[itemId] = {
        suggestion: verifiedSug,
        basisState: obs.state,
        basisRating: obs.rating,
        basisNote: obs.note,
        basisMediaIds: [...obs.mediaIds],
        acceptedByManager: false,
        receivedAt: new Date().toISOString(),
      };
      delete nextUnresolved[itemId];
      acceptedCount++;
    } else {
      const action = (rawSug as RoomRepairSuggestion).action ?? rawSug.value;
      if (action !== 'repair' && action !== 'replace') {
        droppedCount++;
        continue;
      }
      const verifiedRepair: RoomRepairSuggestion = {
        ...(rawSug as RoomRepairSuggestion),
        purpose: 'repair',
        value: action,
        action,
        reason: rawSug.reason.trim(),
        observation: rawSug.observation.trim(),
        evidenceIds: [...rawSug.evidenceIds],
        uncertainty: false,
        stale: false,
      };
      nextRepairs[itemId] = verifiedRepair;
      nextBasis[itemId] = context.itemSnapshots[itemId];
      noRepairSet.delete(itemId);
      delete nextUnresolved[itemId];
      acceptedCount++;
    }
  }

  if (context.purpose === 'repair' && Array.isArray(raw.noRepairItemIds)) {
    for (const id of raw.noRepairItemIds) {
      if (requestedSet.has(id) && !isEditedMidFlight(id)) {
        noRepairSet.add(id);
        delete nextRepairs[id];
        delete nextBasis[id];
        delete nextUnresolved[id];
      }
    }
  }

  let unresolvedCount = 0;
  for (const entry of raw.unresolved ?? []) {
    if (!entry || !requestedSet.has(entry.itemId)) continue;
    const item = itemById.get(entry.itemId);
    if (!item || isEditedMidFlight(entry.itemId)) continue;
    const retakeKind: RetakeKind =
      entry.retakeKind === 'photo' || entry.retakeKind === 'voice' || entry.retakeKind === 'photo_or_voice'
        ? entry.retakeKind
        : 'photo_or_voice';
    // A retake supersedes any previous decision for this purpose only.
    if (context.purpose === 'repair') {
      delete nextRepairs[entry.itemId];
      delete nextBasis[entry.itemId];
      noRepairSet.delete(entry.itemId);
    } else if (nextRatings[entry.itemId]) {
      const old = nextRatings[entry.itemId];
      nextRatings[entry.itemId] = { ...old, suggestion: { ...old.suggestion, stale: true } };
    }
    nextUnresolved[entry.itemId] = {
      itemId: entry.itemId,
      room: item.room,
      name: item.name,
      code: typeof entry.code === 'string' && entry.code ? entry.code : 'uncertain',
      retakeKind,
      prompt: typeof entry.prompt === 'string' && entry.prompt.trim()
        ? entry.prompt.trim()
        : `${item.name} in ${item.room}: add a clearer photo or spoken observation.`,
    };
    unresolvedCount++;
  }

  return {
    accepted: true,
    state: {
      inspectionId: currentDraft.inspectionId,
      ratingSuggestions: nextRatings,
      repairSuggestions: nextRepairs,
      repairBasis: nextBasis,
      unresolved: context.purpose === 'rating' ? nextUnresolved : state.unresolved,
      unresolvedRepairs: context.purpose === 'repair' ? nextUnresolved : state.unresolvedRepairs,
      noRepairItemIds: [...noRepairSet],
    },
    acceptedCount,
    droppedCount,
    unresolvedCount,
  };
}

// Explicit manager action ("Use rating") — preserves D2 uninspected history and never runs automatically.
export function applyRatingSuggestion(
  draft: VoiceDraft,
  state: RoomAIState,
  itemId: string,
  currentRevision: number,
): { draft: VoiceDraft; state: RoomAIState } {
  const stored = state.ratingSuggestions[itemId];
  const index = draft.observations.findIndex(o => o.itemId === itemId);
  if (draft.skippedAI || state.inspectionId !== draft.inspectionId || !stored || index < 0 ||
      stored.suggestion.itemId !== itemId ||
      !stored.suggestion.evidenceIds.every(id => verifiedMediaIdsForObservation(draft, itemId).includes(id))) {
    throw new VoiceError('No rating suggestion is available for this item.');
  }
  const current = draft.observations[index];
  if (isRatingSuggestionStale(stored, current, currentRevision)) {
    throw new VoiceError('This suggestion is stale. Re-analyze or enter the rating manually.');
  }
  const score = stored.suggestion.value;
  if (!isValidScore(score)) {
    throw new VoiceError('Invalid suggested rating.');
  }

  let history = draft.history;
  if (current.state === 'not_inspected') {
    history = [...history, current];
  }
  const beforeRating = draft.items.find(i => i.itemId === itemId)?.rating ?? null;
  const keepLabel = draft.kind === 'move_out' && beforeRating !== null && score < beforeRating;
  const nextObs: Observation = {
    itemId,
    state: 'rated',
    rating: score,
    note: current.state === 'not_inspected' ? '' : current.note,
    mediaIds: current.mediaIds,
    finalLabel: keepLabel ? current.finalLabel : null,
  };
  const observations = [...draft.observations];
  observations[index] = nextObs;

  const nextState: RoomAIState = {
    ...state,
    ratingSuggestions: {
      ...state.ratingSuggestions,
      [itemId]: {
        ...stored,
        basisState: nextObs.state,
        basisRating: nextObs.rating,
        basisNote: nextObs.note,
        acceptedByManager: true,
      },
    },
  };
  return {
    draft: { ...draft, observations, history },
    state: nextState,
  };
}

// Produce P1-compatible repair suggestions in checklist order.
export function repairSuggestionsForP1(
  state: RoomAIState,
  draft: VoiceDraft,
  currentRevision: number,
): RoomRepairSuggestion[] {
  if (draft.skippedAI || state.inspectionId !== draft.inspectionId) return [];
  const out: RoomRepairSuggestion[] = [];
  const observations = new Map(draft.observations.map(row => [row.itemId, row]));
  for (const item of draft.items) {
    const sug = state.repairSuggestions[item.itemId];
    if (!sug) continue;
    if (sug.revision !== currentRevision || sug.stale || sug.room !== item.room) continue;
    const basis = state.repairBasis[item.itemId];
    const obs = observations.get(item.itemId);
    if (!basis || !obs || obs.state !== basis.state || obs.rating !== basis.rating ||
        obs.note !== basis.note || !sameIdList(obs.mediaIds, basis.mediaIds)) continue;
    const verified = verifiedMediaIdsForObservation(draft, item.itemId);
    if (!sug.evidenceIds.every(id => verified.includes(id))) continue;
    out.push(sug);
  }
  return out;
}

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'Audio clip';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function formatSourceLabel(source: EvidenceSource): string {
  if (source === 'photo+voice') return 'Photo + Voice';
  if (source === 'photo') return 'Photo';
  return 'Voice';
}
