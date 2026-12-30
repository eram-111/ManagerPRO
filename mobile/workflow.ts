import { Settings, phoneTransport } from './api';
import { Item, LocalDraft, Unit, bundled, read, sampleItems } from './data';
import { loadDraft } from './drafts';
import { Photo, previewUri, releasePreview, storePhoto } from './media';
import { LabelSuggestion, isOpaqueId } from './review';
import {
  BinaryFileStore, LocalRepository, StateStore, StoredInspection, StoredMediaRecord, StoredUnit,
  createEmptyState, createLocalRepository, deriveBaselineId, deriveTenancyId,
} from './storage';
import { SyncEngine } from './sync';
import { VoiceClip, VoiceDraft, readVoiceBytes, storeVoiceBytes } from './voiceModel';
import type { RepairSelectionState, FinishInspectionRequest } from './repairsModel';
import type { WorkClock } from './work';

export type Visit = VoiceDraft & { suggestions?: Record<string, LabelSuggestion> };
export type VisitState = { draft: Visit; saved: StoredInspection; selection?: RepairSelectionState; repairs: boolean };
export type Device = {
  settings: Settings;
  readUri(uri: string): Promise<ArrayBuffer>;
  stateStore: StateStore;
  binaryStore: BinaryFileStore;
};

export function reminderSettings(rawZones?: string, time?: string) {
  const zones: Record<string, string> = {};
  try {
    const value: unknown = JSON.parse(rawZones || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, zone] of Object.entries(value)) {
        if (!key || typeof zone !== 'string' || !zone) continue;
        try {
          new Intl.DateTimeFormat('en', { timeZone: zone });
          zones[key] = zone;
        } catch { /* Leave this building on the device clock. */ }
      }
    }
  } catch { /* A malformed optional setting must not block local drafts. */ }
  const hour = time && /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : undefined;
  return { zones, hour };
}

export function workClock(now: Date, zones: Record<string, string>, time?: string): WorkClock {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return {
    now, timeZone: unit => zones[unit.unitId] ?? zones[unit.building] ?? local,
    // In-app date entries start at midnight. Device alerts require explicit configuration.
    reminderTime: time || '00:00',
  };
}

const visitKey = (id: string) => 'visit:' + id;
export const selectionKey = (id: string) => 'selection:' + id;
export const stageKey = (id: string) => 'repairs:' + id;
export const reportKey = (id: string) => 'report:' + id;

export function rememberVisit(store: Settings, visit: Visit) {
  store.setItem(visitKey(visit.inspectionId), JSON.stringify({
    suggestions: visit.suggestions, voices: visit.voices, photos: visit.photos,
  }));
}

function restoreObservation(row: StoredInspection['observations'][number], when: string): Visit['observations'][number] {
  if (row.state === 'rated') {
    const rating = row.rating;
    if (rating !== 1 && rating !== 2 && rating !== 3 && rating !== 4 && rating !== 5) throw new Error('Invalid score');
    return { ...row, state: 'rated', rating };
  }
  return row.state === 'not_inspected'
    ? { ...row, state: row.state, rating: null, observedAt: row.observedAt ?? when }
    : { ...row, state: 'pending', rating: null };
}

function blankChecklist(items: Item[]) {
  return items.map(({ itemId, room, name }) => ({ itemId, room, name, note: '', ageAtMoveIn: '', rating: null }));
}

// First upgrade from I1. Keep the exact, possibly already delivered, PUT ahead
// of any newer unsent edits. Do not touch the old device copy on failure.
export async function migrateDrafts(device: Device, units: Unit[], lookup: (unit: Unit) => LocalDraft | null = loadDraft) {
  const state = await device.stateStore.load() ?? createEmptyState();
  const imported: LocalDraft[] = [];
  for (const unit of units) {
    if (!unit.tasks.some(t => t.kind === 'Move-out' && t.status === 'Open')) continue;
    const old = lookup(unit);
    if (!old || state.inspections[old.inspectionId]) continue;
    const now = new Date().toISOString();
    const { inspectionId, unitId, kind, step, room, skippedAI } = old;
    const tenancyId = deriveTenancyId(unitId, unit.moveInDate);
    const baselineId = deriveBaselineId(unitId, unit.moveInDate);
    const revision = old.server?.revision ?? 0;
    const pending = old.server?.pending;
    if (pending) {
      if (pending.inspectionId !== inspectionId || pending.unitId !== unitId || pending.revision !== revision ||
          pending.tenancyId !== tenancyId || pending.baselineId !== baselineId) throw new Error('Draft owner changed');
      state.outbox.push({
        seq: state.nextOutboxSeq++, operationId: pending.operationId, kind: 'inspection_upsert',
        entityType: 'inspection', entityId: inspectionId, unitId, baseRevision: revision, payload: pending,
        mediaDependencies: [], status: 'pending', attempts: 1, lastError: null, conflict: null,
        createdAt: now, updatedAt: now,
      });
    }
    state.inspections[inspectionId] = {
      inspectionId, unitId, kind, step, room, skippedAI, tenancyId, baselineId,
      revision, localRevision: 1, dirty: true, status: 'draft', deleted: false, updatedAt: now,
      checklist: old.items, observations: old.observations.map(row => ({ ...row,
        observationDate: row.state === 'pending' ? null : unit.moveOutDate })),
      history: old.history.map(row => ({ ...row, finalLabel: null, observationDate: unit.moveOutDate })),
    };
    rememberVisit(device.settings, old);
    imported.push(old);
  }
  if (imported.length) await device.stateStore.save(state);
  return imported;
}

export async function initialize(
  device: Device, origin: string, lookup: (unit: Unit) => LocalDraft | null = loadDraft,
) {
  const imported = await migrateDrafts(device, bundled.units, lookup);
  const repo = createLocalRepository(device);
  if (!(await repo.listUnits()).length) {
    await repo.seedFromPortfolio(bundled, { 'maple-210': sampleItems('maple-210')! });
  }
  const transport = phoneTransport(origin);
  const engine = new SyncEngine({ repo, transport, online: false, autoSyncOnReconnect: false });
  const app = { repo, engine, device, transport };
  for (const visit of imported) {
    const unit = await repo.getUnit(visit.unitId);
    if (unit) await persistVisit(app, unit, visit);
  }
  return app;
}
export type Phone = Awaited<ReturnType<typeof initialize>>;

export async function loadUnit(repo: LocalRepository, unit: Unit, online: boolean) {
  let local = await repo.getUnit(unit.unitId);
  if (!local) throw new Error('Unit unavailable');
  if (online) {
    const remote = await read<StoredUnit & { checklist?: Item[] }>('/units/' + encodeURIComponent(unit.unitId))
      .catch(() => null);
    if (remote) {
      const { tenancyId, baselineId, inspectionId, inspectionKind } = remote;
      if (remote.unitId !== unit.unitId || !isOpaqueId(tenancyId) || tenancyId !== local.tenancyId ||
          (inspectionKind && !isOpaqueId(inspectionId)) || (inspectionKind === 'move_out' && !isOpaqueId(baselineId))) {
        throw new Error('Unit identity changed');
      }
      const items = inspectionKind === 'move_in' ? blankChecklist(remote.checklist ?? []) : remote.items;
      local = await repo.saveUnitItems(unit.unitId, items, { tenancyId, baselineId, inspectionId, inspectionKind });
    }
  }
  // Unit details are a seed checklist. Project the completed snapshot for
  // display only, preserving the original baseline and any active draft.
  if (!local.tenancyId) return local;
  const completed = await repo.getCompletedInspection(local.unitId, local.tenancyId);
  if (!completed) return local;
  const rows = new Map(completed.observations.map(row => [row.itemId, row]));
  const items = completed.checklist.map(item => {
    const row = rows.get(item.itemId);
    if (!row) return item;
    const { rating, note, finalLabel } = row;
    return completed.kind === 'move_in'
      ? { ...item, rating, note }
      : { ...item, moveOut: { rating, note, finalLabel } };
  });
  return { ...local, items, inspectionId: completed.inspectionId };
}

async function photoBytes(device: Device, photo: Photo) {
  const uri = await previewUri(photo);
  try { return await device.readUri(uri); } finally { releasePreview(uri); }
}

async function transferEvidence(app: Phone, saved: StoredInspection, visit: Visit) {
  const { repo, device } = app;
  for (const file of [...visit.photos ?? [], ...visit.voices ?? []]) {
    const photo = 'itemId' in file;
    const itemIds = photo ? [file.itemId] : file.itemIds;
    const expected = file.kind === saved.kind ? saved.inspectionId : saved.baselineId;
    if (file.owner.unitId !== saved.unitId || file.owner.tenancyId !== saved.tenancyId ||
        file.owner.inspectionId !== expected || !itemIds.every(itemId =>
          saved.checklist.some(item => item.itemId === itemId && item.room === file.room))) {
      throw new Error('Evidence does not match the inspection');
    }
    let record = await repo.getMedia(file.mediaId);
    if (!record) {
      const bytes = photo ? await photoBytes(device, file) : await readVoiceBytes(file);
      const { owner, mediaId, observationDate, capturedAt, contentType, room } = file;
      record = (await repo.captureAndLinkMedia({
        mediaId, owner, observationDate, capturedAt, contentType, room, bytes, itemIds,
        mediaKind: photo ? 'photo' : 'voice', linkToObservation: false,
      })).media;
    }
    if (record.owner.inspectionId !== expected || record.owner.unitId !== saved.unitId ||
        record.owner.tenancyId !== saved.tenancyId || record.room !== file.room ||
        record.sizeBytes !== file.sizeBytes || (file.checksum && record.checksum !== file.checksum)) {
      throw new Error('Evidence changed');
    }
    // M2/P5 may have already verified an explicit upload. Acknowledge only
    // that same queued binary, with a matching digest and complete item scope.
    if (file.upload === 'verified' && !record.serverVerified && file.checksum === record.checksum &&
        record.itemIds.length === itemIds.length && itemIds.every(id => record.itemIds.includes(id))) {
      const upload = (await repo.listOutbox(['pending'])).find(op =>
        op.kind === 'media_upload' && op.entityId === file.mediaId);
      if (upload) await repo.acknowledgeOperation(upload.operationId);
    }
  }
}

export async function persistVisit(app: Phone, unit: Unit, visit: Visit) {
  const { repo } = app;
  const saved = await repo.getInspection(visit.inspectionId);
  if (!saved || saved.unitId !== visit.unitId || unit.unitId !== saved.unitId || saved.kind !== visit.kind ||
      saved.status !== 'draft') throw new Error('Invalid inspection');
  await transferEvidence(app, saved, visit);
  const day = visit.kind === 'move_out' ? unit.moveOutDate : unit.moveInDate;
  const observations = visit.observations.map(row => ({
    itemId: row.itemId, rating: row.rating, state: row.state, finalLabel: row.finalLabel, note: row.note,
    mediaIds: row.mediaIds, observationDate: row.state === 'pending' ? null : day,
  }));
  for (const row of observations) {
    for (const id of row.mediaIds) {
      const media = await repo.getMedia(id);
      if (!media || media.owner.inspectionId !== visit.inspectionId || media.owner.unitId !== visit.unitId ||
          media.owner.tenancyId !== saved.tenancyId || !media.itemIds.includes(row.itemId)) {
        throw new Error('Unknown evidence link');
      }
    }
  }
  return (await repo.saveInspectionEdit({
    inspectionId: visit.inspectionId, observations, step: visit.step, room: visit.room, skippedAI: visit.skippedAI,
  })).inspection;
}

function metadata(file: StoredMediaRecord, kind: Visit['kind']) {
  return {
    mediaId: file.mediaId, owner: file.owner, kind, observationDate: file.observationDate!, room: file.room,
    capturedAt: file.capturedAt, sizeBytes: file.sizeBytes, contentType: file.contentType,
    checksum: file.checksum, upload: file.uploadState,
  };
}

export async function openVisit(app: Phone, unit: StoredUnit, kind: Visit['kind']): Promise<VisitState> {
  const { repo, device } = app;
  const task = unit.tasks.find(t => t.status === 'Open' && t.kind === (kind === 'move_out' ? 'Move-out' : 'Move-in'));
  if (!task) throw new Error('No open inspection');
  const saved = await repo.openInspectionDraft({ unitId: unit.unitId, kind, taskId: task.taskId,
    checklist: kind === 'move_in' ? blankChecklist(unit.items) : unit.items });
  if (saved.status !== 'draft') throw new Error('Inspection finished');
  const { inspectionId, unitId, room, skippedAI } = saved;
  const extra: Partial<Visit> = JSON.parse(device.settings.getItem(visitKey(inspectionId)) ?? '{}');
  const photos: Photo[] = [];
  const voices: VoiceClip[] = [];
  const files = await repo.listMedia();
  for (const file of files) {
    const baseline = file.owner.inspectionId === saved.baselineId;
    if (file.deleted || file.owner.unitId !== unitId || file.owner.tenancyId !== saved.tenancyId ||
        (!baseline && file.owner.inspectionId !== inspectionId) || !file.observationDate) continue;
    const linked = file.itemIds.filter(id => baseline || saved.observations.some(row =>
      row.itemId === id && row.mediaIds.includes(file.mediaId)));
    if (!linked.length) continue;
    if (file.mediaKind === 'photo') {
      for (const itemId of linked) {
        const photo = { ...metadata(file, baseline ? 'move_in' : kind), itemId };
        const index = photos.findIndex(p => p.itemId === itemId && p.kind === photo.kind);
        if (index !== -1 && extra.photos?.some(p => p.mediaId === photos[index].mediaId)) continue;
        if (index !== -1) photos.splice(index, 1);
        photos.push(photo);
        if (file.cachedLocally) {
          try {
            const uri = await previewUri(photo);
            releasePreview(uri);
          } catch {
            const bytes = await repo.readMediaBytes(file.mediaId);
            if (bytes) await storePhoto(photo, Uint8Array.from(bytes).buffer);
          }
        }
      }
    } else if (!baseline) {
      const previous = extra.voices?.find(v => v.mediaId === file.mediaId);
      const clip: VoiceClip = { ...metadata(file, kind), itemIds: linked,
        durationMs: previous?.durationMs ?? null, scope: previous?.scope ?? 'room' };
      voices.push(clip);
      if (file.cachedLocally) {
        try { await readVoiceBytes(clip); } catch {
          const bytes = await repo.readMediaBytes(file.mediaId);
          if (bytes) await storeVoiceBytes(clip, Uint8Array.from(bytes).buffer);
        }
      }
    }
  }
  const draft: Visit = {
    unitId, inspectionId, room, skippedAI, kind, step: saved.step === 'repairs' ? 'review' : saved.step,
    items: saved.checklist, observations: saved.observations.map(row => restoreObservation(row, saved.updatedAt)),
    history: saved.history, photos, voices, suggestions: extra.suggestions,
  };
  const repairs = saved.step === 'repairs' || device.settings.getItem(stageKey(inspectionId)) === 'yes';
  return { saved, draft, repairs: repairs && draft.observations.every(row => row.state === 'rated'),
    selection: JSON.parse(device.settings.getItem(selectionKey(inspectionId)) ?? 'null') ?? undefined };
}

// Reflect server-verified uploads completed by background sync on the active visit.
export async function syncEvidenceStatus(repo: LocalRepository, visit: Visit): Promise<Visit> {
  let changed = false;
  const photos = visit.photos ? await Promise.all(visit.photos.map(async photo => {
    if (photo.upload === 'verified') return photo;
    const record = await repo.getMedia(photo.mediaId);
    if (record?.serverVerified && record.uploadState === 'verified') {
      changed = true;
      return { ...photo, upload: 'verified' as const };
    }
    return photo;
  })) : visit.photos;
  const voices = visit.voices ? await Promise.all(visit.voices.map(async clip => {
    if (clip.upload === 'verified') return clip;
    const record = await repo.getMedia(clip.mediaId);
    if (record?.serverVerified && record.uploadState === 'verified') {
      changed = true;
      return { ...clip, upload: 'verified' as const };
    }
    return clip;
  })) : visit.voices;
  return changed ? { ...visit, photos, voices } : visit;
}

// Only the repository's acknowledged revision and its queue can drive finish
// on the wire. A local selection may be made before the first upload.
export async function finishVisit(repo: LocalRepository, visit: Visit, input: FinishInspectionRequest) {
  const { revision: _displayRevision, ...selection } = input;
  const { workOrder } = await repo.queueFinishInspection({ ...selection, inspectionId: visit.inspectionId });
  return { inspectionId: visit.inspectionId, unitId: visit.unitId, workOrderId: workOrder?.workOrderId ?? null };
}
