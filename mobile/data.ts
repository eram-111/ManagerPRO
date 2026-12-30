import { PhotoDraft, photoFor, photoTarget } from './media';
import { buildReviewModel, isOpaqueId, toServerDraftPayload } from './review';
import type { ComparisonRow, Label, LabelSuggestion, ReviewDraft, ServerDraftPayload } from './review';
import sample from '../shared/move-in.json';
import snapshot from '../shared/portfolio.json';

export type Task = {
  taskId: string;
  kind: string;
  due: string | null;
  priority: string;
  description: string;
  status: string;
  itemId: string | null;
  quote?: { contractorId: string; itemId: string; cents: number; reply: string };
};
export type Unit = {
  unitId: string;
  unit: string;
  building: string;
  moveInDate: string;
  moveOutDate: string | null;
  stage: string;
  tasks: Task[];
};
export type Item = (typeof sample.items)[number] & {
  moveOut?: { rating: number | null; note: string; finalLabel?: Label | null };
};
export type Portfolio = {
  version: number;
  asOf: string;
  units: Unit[];
  contractors: typeof snapshot.contractors;
};

export const bundled: Portfolio = snapshot;
export const sampleItems = (id: string): Item[] | undefined =>
  id === sample.unitId ? sample.items : undefined;

export function shortDate(iso: string) {
  return new Date(iso + 'T12:00:00').toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
}

export function apiOrigin() {
  return (process.env.EXPO_PUBLIC_API_URL ??
    (require('react-native').Platform.OS === 'web' ? 'http://127.0.0.1:8000' : '')).replace(/\/+$/, '');
}

export class InspectionError extends Error {
  constructor(message: string, readonly status = 0) { super(message); }
}

export async function request<T>(path: string, method: 'GET' | 'PUT' | 'POST', body?: unknown): Promise<T> {
  const base = apiOrigin();
  if (!base) throw new InspectionError('No inspection server configured.');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), method === 'GET' ? 4000 : 30000);
  try {
    const response = await fetch(base + '/v1' + path, {
      method, signal: abort.signal,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      const message = response.status === 409 ? 'The server revision changed. Your local edits are kept. Check the other copy before retrying.'
        : response.status === 422 ? 'Check the ratings, labels and uploaded evidence before retrying.'
        : 'The server could not process this inspection. Retry or work locally.';
      throw new InspectionError(message, response.status);
    }
    return response.status === 204 ? undefined as T : await response.json();
  } catch (error) {
    if (error instanceof InspectionError) throw error;
    throw new InspectionError('Could not reach the inspection server. Check the connection and retry.');
  } finally {
    clearTimeout(timer);
  }
}

export function read<T>(path: string) {
  return request<T>(path, 'GET');
}

export type InspectionUnit = Unit & {
  tenancyId: string;
  baselineId: string;
  inspectionId: string;
  inspectionKind: 'move_out';
  items: Item[];
};

// Kept with the local draft. Replaying a pending PUT must use the exact body,
// even if the user has edited another item since the acknowledgement was lost.
export type SaveState = { revision: number; dirty?: boolean; pending?: ServerDraftPayload };
export type LocalDraft = PhotoDraft & {
  server?: SaveState;
  suggestions?: Record<string, LabelSuggestion>;
};

export async function inspectionUnit(unit: Unit, draft: PhotoDraft) {
  const detail = await read<InspectionUnit>('/units/' + encodeURIComponent(unit.unitId));
  if (detail.unitId !== unit.unitId || detail.unitId !== draft.unitId ||
      detail.inspectionId !== draft.inspectionId || detail.inspectionKind !== draft.kind ||
      !isOpaqueId(detail.tenancyId) || !isOpaqueId(detail.baselineId) ||
      detail.moveInDate !== unit.moveInDate || detail.moveOutDate !== unit.moveOutDate) {
    throw new InspectionError('This move no longer matches the open inspection. Check the apartment before saving.', 409);
  }
  return detail;
}

function inspectionPath(id: string) {
  return '/inspections/' + encodeURIComponent(id);
}

export function draftPayload(unit: InspectionUnit, draft: PhotoDraft, revision: number, operationId: string) {
  if (unit.inspectionId !== draft.inspectionId || unit.unitId !== draft.unitId) {
    throw new InspectionError('The draft belongs to another inspection.');
  }
  const payload = toServerDraftPayload(draft, {
    operationId, revision, tenancyId: unit.tenancyId, baselineId: unit.baselineId,
  });
  const verified = new Map<string, string>();
  for (const item of draft.items) {
    const target = photoTarget(unit, draft, item, 'move_out');
    const photo = target && photoFor(draft, target);
    if (photo?.upload === 'verified' && photo.checksum) verified.set(item.itemId, photo.mediaId);
  }
  for (const row of payload.observations) {
    row.mediaIds = row.mediaIds.filter(id => verified.get(row.itemId) === id);
    if (row.state !== 'pending') row.observationDate ??= unit.moveOutDate;
  }
  return payload;
}

export async function saveInspection(
  unit: InspectionUnit, draft: PhotoDraft, state: SaveState,
  remember: (next: SaveState) => void, operationId: () => string,
): Promise<number> {
  if (state.revision > 0 && !state.dirty && !state.pending) return state.revision;
  const path = inspectionPath(draft.inspectionId);
  const pending = state.pending;
  const payload = draftPayload(unit, draft, state.revision, pending?.operationId ?? operationId());

  type Receipt = Omit<ServerDraftPayload, 'operationId'>;
  async function submit(body: ServerDraftPayload) {
    let saved: Receipt;
    try {
      saved = await request<Receipt>(path, 'PUT', body);
    } catch (error) {
      // A rejected edit can be corrected. A timeout has an unknown outcome.
      if (error instanceof InspectionError && [403, 413, 422].includes(error.status)) {
        remember({ revision: body.revision, dirty: true });
      }
      throw error;
    }
    if (saved.inspectionId !== body.inspectionId || saved.unitId !== body.unitId ||
        saved.tenancyId !== body.tenancyId || saved.baselineId !== body.baselineId ||
        saved.kind !== body.kind || saved.step !== body.step || saved.revision !== body.revision + 1) {
      throw new InspectionError('Could not verify the saved inspection. Retry the save.');
    }
    return saved.revision;
  }

  if (pending) {
    if (pending.inspectionId !== payload.inspectionId || pending.unitId !== unit.unitId ||
        pending.tenancyId !== unit.tenancyId || pending.baselineId !== unit.baselineId ||
        pending.revision !== state.revision) {
      throw new InspectionError('The interrupted save belongs to another inspection or revision.');
    }
    const revision = await submit(pending);
    const dirty = JSON.stringify(pending) !== JSON.stringify(payload);
    remember({ revision, dirty });
    if (!dirty) return revision;
    payload.revision = revision;
    payload.operationId = operationId();
  }
  remember({ revision: payload.revision, pending: payload });
  const revision = await submit(payload);
  remember({ revision });
  return revision;
}

export function reportBlocker(draft: ReviewDraft) {
  const { rows, summary } = buildReviewModel(draft);
  if (draft.step !== 'review' || !summary.totalItems) return 'Save Review before exporting.';
  if (rows.some(entry => entry.needsRating && !(draft.kind === 'move_out' &&
      entry.afterState === 'not_inspected' && entry.row.after.note.trim()))) {
    return 'Rate each item or mark it Not inspected with a reason.';
  }
  if (summary.unresolvedDeclineItemIds.length) return 'Choose a final label for each decline in Review.';
  return null;
}

type Comparison = { inspectionId: string; revision: number; step: string; rows: ComparisonRow[] };
type Report = {
  reportId: string;
  downloadPath: string;
  metadata: { inspectionId: string; revision: number; observationDate: string };
  summary: { pairedPhotoItemCount: number };
};

export async function createReport(unit: InspectionUnit, draft: PhotoDraft, state: SaveState) {
  const blocked = reportBlocker(draft);
  if (blocked) throw new InspectionError(blocked);
  const { revision } = state;
  const observationDate = unit.moveOutDate;
  if (!observationDate || !revision || state.dirty || state.pending ||
      unit.inspectionId !== draft.inspectionId || unit.unitId !== draft.unitId) {
    throw new InspectionError('Save this Review on the server before exporting.');
  }
  const path = inspectionPath(draft.inspectionId);
  const comparison = await read<Comparison>(path + '/comparison');
  const rows = new Map(comparison.rows.map(row => [row.itemId, row]));
  const matches = buildReviewModel(draft).rows.every(({ row }) => {
    const remote = rows.get(row.itemId);
    return remote && remote.room === row.room && remote.change === row.change &&
      remote.before.rating === row.before.rating && remote.after.rating === row.after.rating &&
      remote.after.note === row.after.note && remote.finalLabel === row.finalLabel;
  });
  const missingPhoto = draft.photos?.some(photo => {
    const side = photo.kind === 'move_in' ? 'before' : 'after';
    return photo.upload === 'verified' && !rows.get(photo.itemId)?.[side].mediaIds.includes(photo.mediaId);
  });
  if (comparison.inspectionId !== draft.inspectionId || comparison.revision !== revision ||
      comparison.step !== 'review' || rows.size !== draft.items.length || !matches || missingPhoto) {
    throw new InspectionError('The saved comparison differs from this Review. Check your edits and photos.');
  }
  const result = await request<Report>(path + '/reports', 'POST', { revision, observationDate });
  // Flask may leave colons in path segments unescaped. Accept only this
  // inspection's download on the configured API, never an arbitrary URL.
  const prefix = '/v1/inspections/' + draft.inspectionId + '/reports/';
  if (!isOpaqueId(result.reportId) || result.metadata?.inspectionId !== draft.inspectionId ||
      result.metadata.revision !== revision || result.metadata.observationDate !== observationDate ||
      decodeURIComponent(result.downloadPath) !== prefix + result.reportId) {
    throw new InspectionError('Could not verify the report download.');
  }
  return {
    url: apiOrigin() + '/v1' + path + '/reports/' + encodeURIComponent(result.reportId),
    pairs: result.summary.pairedPhotoItemCount,
  };
}
