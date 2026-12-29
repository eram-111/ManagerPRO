import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import snapshot from '../shared/portfolio.json';
import type { Task, Unit } from './data';
import { inboxEntries, toggleCategory, workQueue } from './work';

const today = '2026-12-29';
function task(kind: string, due: string | null, priority = 'Normal'): Task {
  return { taskId: kind, kind, due, priority, status: 'Open', itemId: null, description: kind };
}
function unit(number: string, ...tasks: Task[]): Unit {
  return { ...snapshot.units[0], unitId: 'U' + number, unit: number, tasks };
}

test('single and multiple picks toggle off without mutating the earlier selection', () => {
  const first = toggleCategory([], 'Move-in');
  const both = toggleCategory(first, 'Move-out');
  assert.deepEqual(first, ['Move-in']);
  assert.deepEqual(both, ['Move-in', 'Move-out']);
  assert.deepEqual(toggleCategory(both, 'Move-out'), first);
  assert.deepEqual(toggleCategory(first, 'Move-in'), []);
});

test('sort by urgency, earliest date and numeric unit, with missing dates last', () => {
  const units = [
    unit('3', task('To-do', null)),
    unit('10', task('Move-in', today)),
    unit('2', task('Move-out', today)),
    unit('4', task('Repair', '2027-01-01', 'Urgent')),
    unit('6', task('To-do', '2026-12-24')),
    unit('7', task('Repair', '2026-12-23')),
    unit('8', task('Move-out', '2026-12-30')),
  ];
  assert.deepEqual(workQueue(units, today).map(row => row.unit.unit), ['4', '7', '6', '2', '10', '8', '3']);
  assert.equal(workQueue(units, today, { types: [], urgency: ['Undated'] })[0].unit.unit, '3');
});

test('match the same task across groups, then rank and count once per apartment', () => {
  const units = [
    unit('2', task('Repair', '2026-12-01', 'Urgent'), task('Move-in', today)),
    unit('7', task('Move-in', '2026-12-30'), task('Move-out', '2026-12-05')),
  ];
  const types = ['Move-in', 'Move-out'];
  const results = workQueue(units, today, { types, urgency: ['Overdue', 'Upcoming'] });
  assert.equal(results.length, 1);
  assert.equal(results[0].unit.unit, '7');
  assert.equal(results[0].task.kind, 'Move-out');
  assert.equal(results[0].more, 1);
  assert.equal(workQueue(units, today, { types, urgency: ['Unsafe'] }).length, 0);
  assert.equal(workQueue(units, today, { types: [], urgency: ['Overdue'] })[0].unit.unit, '2');
  assert.equal(workQueue(units, today, { types: [], urgency: ['Unsafe', 'Overdue'] })[0].more, 0);
});

test('real demo data supports type combinations, pending contact and clearing', () => {
  const filter = (types: string[]) => workQueue(snapshot.units, today, { types, urgency: [] });
  assert.equal(filter(['Move-in']).length, 48);
  assert.equal(filter(['Move-in', 'Move-out']).length, 97);
  assert.equal(filter(['Pending contact']).length, 48);
  assert.equal(filter(['Repair', 'Pending contact']).length, 72);
  assert.equal(filter([]).length, 193);
});

test('Inbox lists individual items independently of Home grouping', () => {
  const entries = (section: 'Moves' | 'Replies' | 'Work updates') => inboxEntries(snapshot.units, today, section);
  assert.equal(entries('Moves').length, 97);
  assert.equal(entries('Replies').length, 24);
  assert.ok(entries('Replies').every(({ task }) => task.quote?.reply));
  assert.equal(entries('Work updates').length, 80);
  assert.equal(inboxEntries([unit('9', task('Move-out', today), task('Move-in', today))], today, 'Moves').length, 2);
});
