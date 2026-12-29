import type { Task, Unit } from './data';

export const workTypes = ['Move-in', 'Move-out', 'Repair', 'Pending contact', 'To-do'] as const;
export const urgencyOrder = ['Unsafe', 'Overdue', 'Due today', 'Upcoming', 'Undated'] as const;
export type Filters = { types: string[]; urgency: string[] };
export const allWork: Filters = { types: [], urgency: [] };

export function toggleCategory(selected: string[], name: string) {
  return selected.includes(name) ? selected.filter(value => value !== name) : [...selected, name];
}

// Dates are building-local calendar days. The demo portfolio shares one reference day.
function dueCategory(task: Task, today: string): typeof urgencyOrder[number] {
  if (!task.due) return 'Undated';
  if (task.due < today) return 'Overdue';
  if (task.due === today) return 'Due today';
  return 'Upcoming';
}

export function urgency(task: Task, today: string) {
  // All Urgent tasks in the bundled data are linked to a rating of 1 (unsafe).
  if (task.priority === 'Urgent' || task.priority === 'Unsafe') return 'Unsafe';
  return dueCategory(task, today);
}

type Entry = { unit: Unit; task: Task };

function byPriority(today: string) {
  return (a: Entry, b: Entry) =>
    urgencyOrder.indexOf(urgency(a.task, today)) - urgencyOrder.indexOf(urgency(b.task, today)) ||
    (a.task.due || '9999-12-31').localeCompare(b.task.due || '9999-12-31') ||
    a.unit.unit.localeCompare(b.unit.unit, 'en', { numeric: true }) ||
    a.unit.building.localeCompare(b.unit.building) ||
    a.task.taskId.localeCompare(b.task.taskId);
}

export function workQueue(units: Unit[], today: string, filters: Filters = allWork) {
  const { types, urgency: priorities } = filters;
  const compare = byPriority(today);
  return units.flatMap(unit => {
    // Both filters must match the same task before choosing the apartment's top task.
    const matches = unit.tasks.filter(task => {
      const pending = task.status === 'Pending contractor contact';
      const typeMatch = !types.length || types.includes(task.kind) || (pending && types.includes('Pending contact'));
      // An overdue unsafe repair must also be visible when filtering for overdue work.
      const priorityMatch = !priorities.length || priorities.includes(urgency(task, today)) ||
        priorities.includes(dueCategory(task, today));
      return typeMatch && priorityMatch;
    });
    if (!matches.length) return [];
    const best = matches.map(task => ({ unit, task })).sort(compare)[0];
    return [{ ...best, more: matches.length - 1 }];
  }).sort(compare);
}

export const inboxSections = ['Moves', 'Replies', 'Work updates'] as const;
export type InboxSection = typeof inboxSections[number];

export function inboxEntries(units: Unit[], today: string, section: InboxSection) {
  // Keep every matching event, including two events at the same apartment.
  return units.flatMap(unit => unit.tasks.filter(task => {
    const move = task.kind === 'Move-in' || task.kind === 'Move-out';
    if (section === 'Moves') return move;
    if (section === 'Replies') return Boolean(task.quote);
    return !move && !task.quote;
  }).map(task => ({ unit, task }))).sort(byPriority(today));
}
