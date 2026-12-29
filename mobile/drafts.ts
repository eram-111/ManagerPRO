import type { Item, Unit } from './data';

export const scores = [1, 2, 3, 4, 5] as const;
type Rating = typeof scores[number];
type Uninspected = { state: 'not_inspected'; rating: null; observedAt: string };
export type Observation = {
  itemId: string;
  note: string;
  mediaIds: string[];
  finalLabel: 'normal_wear' | 'damage' | 'maintenance' | null;
} & ({ state: 'pending'; rating: null } | Uninspected | { state: 'rated'; rating: Rating });

export type Draft = {
  inspectionId: string;
  unitId: string;
  kind: 'move_out';
  step: 'capture' | 'review';
  room: string | null;
  skippedAI: boolean;
  items: Item[];
  observations: Observation[];
  history: (Observation & Uninspected)[];
};

// S0 has one tenancy per unit. Keep the same draft if the due date changes.
export function moveOutId(unit: Unit) {
  const task = unit.tasks.find(t => t.kind === 'Move-out' && t.status === 'Open');
  if (!task) return null;
  return ['move_out', unit.unitId, unit.moveInDate, task.taskId].map(encodeURIComponent).join(':');
}

function validChecklist(items: Item[]) {
  return Array.isArray(items) && items.length > 0 &&
    items.every(item => [item.itemId, item.room, item.name].every(text => typeof text === 'string' && text.trim())) &&
    new Set(items.map(item => item.itemId)).size === items.length;
}

export function startDraft(unit: Unit, items: Item[]): Draft {
  const inspectionId = moveOutId(unit);
  if (!inspectionId || !validChecklist(items)) {
    throw new Error('A move-out needs an open task and a checklist with distinct item IDs.');
  }
  return {
    inspectionId, unitId: unit.unitId, kind: 'move_out', step: 'capture', room: null,
    skippedAI: false, items, history: [],
    observations: items.map(({ itemId }) => ({
      itemId, state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null,
    })),
  };
}

type Room = { name: string; rows: { item: Item; current: Observation }[]; remaining: number };

export function progress(draft: Draft) {
  const observations = new Map(draft.observations.map(row => [row.itemId, row]));
  const groups = new Map<string, Room>();
  let remaining = 0;
  for (const item of draft.items) {
    const current = observations.get(item.itemId);
    if (!current) throw new Error('Missing draft observation.');
    let room = groups.get(item.room);
    if (!room) {
      room = { name: item.room, rows: [], remaining: 0 };
      groups.set(item.room, room);
    }
    room.rows.push({ item, current });
    if (current.state !== 'rated') {
      room.remaining++;
      remaining++;
    }
  }
  const rooms = [...groups.values()];
  const index = rooms.findIndex(group => group.name === draft.room);
  const room = index < 0 ? undefined : rooms[index];
  const next = rooms.slice(index + 1).find(group => group.remaining)
    ?? rooms.find(group => group !== room && group.remaining);
  return { rooms, room, next, remaining, total: draft.items.length };
}

export function skipAI(draft: Draft): Draft {
  return { ...draft, skippedAI: true, step: 'review' };
}

export function backStep(draft: Draft): Draft | null {
  if (draft.room !== null) return { ...draft, room: null };
  if (draft.step === 'review') return { ...draft, step: 'capture' };
  return null;
}

export type Edit = { note: string } | { rating: Rating } | { notInspected: true };

export function editItem(draft: Draft, itemId: string, edit: Edit): Draft {
  const index = draft.observations.findIndex(row => row.itemId === itemId);
  const row = draft.observations[index];
  if (!row) throw new Error('Unknown checklist item.');
  const observations = [...draft.observations];
  let history = draft.history;
  if ('note' in edit) {
    if (row.state === 'not_inspected' && !edit.note.trim()) throw new Error('A reason is required.');
    observations[index] = { ...row, note: edit.note };
  } else if ('notInspected' in edit) {
    if (!row.note.trim()) throw new Error('A reason is required.');
    observations[index] = {
      ...row, state: 'not_inspected', rating: null, observedAt: new Date().toISOString(), finalLabel: null,
    };
  } else {
    if (!scores.includes(edit.rating)) throw new Error('Invalid rating.');
    if (edit.rating === row.rating) return draft;
    if (row.state === 'not_inspected') history = [...history, row];
    const before = draft.items.find(item => item.itemId === itemId)?.rating;
    observations[index] = {
      itemId, state: 'rated', rating: edit.rating, mediaIds: row.mediaIds,
      finalLabel: before != null && edit.rating < before ? row.finalLabel : null,
      note: row.state === 'not_inspected' ? '' : row.note,
    };
  }
  return { ...draft, observations, history };
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem'>;

// Keep the last good native file through an interrupted write. The web store
// already replaces a key atomically. No upload or model request on either path.
function deviceStorage(): DraftStorage {
  const { Platform } = require('react-native') as typeof import('react-native');
  if (Platform.OS === 'web') return globalThis.localStorage;
  const { File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
  const file = (key: string, suffix = '') => {
    const name = key.replace(/[^a-zA-Z0-9-]/g, c => '_' + c.charCodeAt(0).toString(16));
    return new File(Paths.document, name + suffix + '.json');
  };
  return {
    getItem(key) {
      const current = file(key);
      const backup = file(key, '.bak');
      return current.exists ? current.textSync() : backup.exists ? backup.textSync() : null;
    },
    setItem(key, value) {
      const pending = file(key, '.tmp');
      pending.write(value);
      const current = file(key);
      if (current.exists) {
        const backup = file(key, '.bak');
        if (backup.exists) backup.delete();
        current.move(backup);
      }
      pending.move(file(key));
    },
  };
}

const storageKey = (id: string) => 'inspection.v1:' + id;

export function saveDraft(draft: Draft, storage = deviceStorage()) {
  storage.setItem(storageKey(draft.inspectionId), JSON.stringify(draft));
}

function validObservation(row: Observation) {
  if (typeof row.note !== 'string' || !Array.isArray(row.mediaIds) ||
      !row.mediaIds.every(id => typeof id === 'string')) return false;
  if (row.state === 'rated') return scores.includes(row.rating);
  if (row.rating !== null) return false;
  return row.state === 'pending' || (row.state === 'not_inspected' && !!row.note.trim() && !!row.observedAt);
}

export function loadDraft(unit: Unit, storage?: DraftStorage): Draft | null {
  const id = moveOutId(unit);
  if (!id) return null;
  const raw = (storage ?? deviceStorage()).getItem(storageKey(id));
  if (raw === null) return null;
  const draft: Draft = JSON.parse(raw);
  if (draft.inspectionId !== id || draft.unitId !== unit.unitId || draft.kind !== 'move_out' ||
      !['capture', 'review'].includes(draft.step) || typeof draft.skippedAI !== 'boolean' ||
      !validChecklist(draft.items) || !Array.isArray(draft.history) ||
      !Array.isArray(draft.observations) || draft.items.length !== draft.observations.length ||
      !draft.observations.every(validObservation)) {
    throw new Error('Invalid move-out draft.');
  }
  const { room } = progress(draft);
  if (draft.room !== null && !room) throw new Error('Unknown room.');
  return draft;
}
