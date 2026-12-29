import { Platform } from 'react-native';
import sample from '../shared/move-in.json';
import snapshot from '../shared/portfolio.json';

export type Task = {
  taskId: string;
  kind: string;
  due: string;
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
  moveOut?: { rating: number | null; note: string };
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

const base = process.env.EXPO_PUBLIC_API_URL ??
  (Platform.OS === 'web' ? 'http://127.0.0.1:8000' : '');

export async function read<T>(path: string): Promise<T> {
  if (!base) throw new Error('No API configured');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 4000);
  try {
    const response = await fetch(base + '/v1' + path, { signal: abort.signal });
    if (!response.ok) throw new Error('API unavailable');
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

// Sort the most urgent task first within each apartment and show the apartment once.
export function workQueue(units: Unit[], filter: string) {
  const compare = (a: Task, b: Task) =>
    Number(b.priority === 'Urgent') - Number(a.priority === 'Urgent') ||
    a.due.localeCompare(b.due);
  return units.flatMap(unit => {
    const tasks = unit.tasks.filter(task =>
      filter === 'All' || task.kind === filter || task.priority === filter ||
      (filter === 'Moves' && ['Move-in', 'Move-out'].includes(task.kind)));
    return tasks.length ? [{ unit, task: tasks.sort(compare)[0] }] : [];
  }).sort((a, b) => compare(a.task, b.task) || a.unit.building.localeCompare(b.unit.building));
}

export function shortDate(iso: string) {
  return new Date(iso + 'T12:00:00').toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
}
