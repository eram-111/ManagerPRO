import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import snapshot from '../shared/portfolio.json';
import type { Task, Unit } from './data';
import {
  createWorkSession, expoMoveAlerts, inboxEntries, liveWork, moveReminders, reconcileReminders, toggleCategory, workQueue,
  type HistoryEvent, type Order, type Reminder, type Reply, type WorkClock, type WorkSnapshot,
} from './work';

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

const clock: WorkClock = {
  now: new Date('2026-12-30T06:00:00Z'), timeZone: () => 'America/Toronto', reminderTime: '09:15',
};
const portfolio = (...units: Unit[]) => ({ ...snapshot, units });
function reply(id: string): Reply {
  return { replyId: id, unitId: 'U1', taskId: null, contractorId: null, direction: 'inbound',
    threadId: 'thread', subject: 'Estimate', body: 'Repair', receivedAt: '2026-12-29T20:00:00Z',
    unread: true, deleted: false };
}
const order: Order = {
  workOrderId: 'order', unitId: 'U1', status: 'Pending contractor contact', priority: 'Urgent',
  dueDate: today, lines: [{ name: 'Rail' }], deleted: false, updatedAt: '2026-12-29T22:00:00Z',
};

test('same day in two zones, closed tasks, live pending repair and independent history', () => {
  const east = unit('1', task('Move-in', '2027-01-01'),
    { ...task('Move-out', today, 'Urgent'), status: 'Completed' });
  const west = { ...unit('2', task('To-do', today)), unit: '1' };
  const history: HistoryEvent[] = ['Open', 'Completed'].map((status, i) => ({
    cursor: i + 1, unitId: 'U1', revision: i + 1, source: 'upsert', occurredAt: order.updatedAt,
    task: { ...task('To-do', today), status },
  }));
  const { portfolio: { units }, reminders } = liveWork(portfolio(east, west), [order, order],
    [reply('a'), reply('b'), { ...reply('c'), deleted: true }, { ...reply('d'), direction: 'outbound' }],
    history, { ...clock, timeZone: u => u.unitId === 'U1' ? 'America/Toronto' : 'America/Vancouver' });
  assert.deepEqual(workQueue(units, today).map(row => [row.task.kind, row.more]), [['Repair', 1], ['To-do', 0]]);
  assert.deepEqual(workQueue(units, today, { types: [], urgency: ['Due today'] }).map(r => r.unit.unitId), ['U2']);
  assert.equal(workQueue(units, today, { types: ['Move-in', 'Move-out'], urgency: ['Overdue'] }).length, 0);
  assert.equal(workQueue(units, today, { types: ['Pending contact'], urgency: ['Overdue'] })[0].task.description, 'Rail');
  assert.equal(inboxEntries(units, today, 'Replies').length, 2);
  assert.equal(inboxEntries(units, today, 'Work updates').filter(e => e.id.startsWith('history:')).length, 2);
  assert.equal(reminders.length, 2);
  assert.equal(east.tasks.length, 2);
});

test('local calendar days cross year, leap day and both DST transitions', () => {
  const plan = (day: string, reminderTime = '09:15') =>
    moveReminders(unit('1', task('Move-in', day)), { ...clock, reminderTime });
  assert.deepEqual(plan('2027-01-01').map(r => r.day), ['2026-12-31', '2027-01-01']);
  assert.equal(plan('2028-03-01')[0].day, '2028-02-29');
  assert.deepEqual(plan('2027-03-14').map(r => r.fireAt), ['2027-03-13T14:15:00.000Z', '2027-03-14T13:15:00.000Z']);
  assert.equal(plan('2027-03-14', '02:15')[1].fireAt, '2027-03-14T07:15:00.000Z');
  assert.equal(plan('2027-11-07', '01:15')[1].fireAt, '2027-11-07T05:15:00.000Z');
  assert.throws(() => plan('2027-02-29'));
  assert.throws(() => plan(today, '24:00'));
  assert.throws(() => moveReminders(unit('2', task('Move-out', today)), { ...clock, timeZone: () => '' }));
});

function device() {
  const scheduled = new Map<string, Reminder>();
  const calls: string[] = [];
  return {
    calls, scheduled,
    async list() { return [...scheduled.values(), { id: 'other-app-event', fireAt: '' }]; },
    async schedule(r: Reminder) { calls.push('add'); scheduled.set(r.id, r); },
    async cancel(id: string) { calls.push('cancel'); scheduled.delete(id); },
  };
}

test('reconciliation is idempotent, never replays elapsed alerts and replaces changed times', async () => {
  const alerts = device();
  const u = unit('1', task('Move-out', '2027-01-01'));
  const plan = moveReminders(u, clock);
  await reconcileReminders(alerts, plan, clock.now);
  await reconcileReminders(alerts, plan, clock.now);
  assert.deepEqual(alerts.calls, ['add', 'add']);
  const changed = moveReminders(u, { ...clock, reminderTime: '10:15' });
  await reconcileReminders(alerts, changed, new Date('2026-12-31T18:00Z'));
  assert.deepEqual(alerts.calls.slice(2), ['cancel', 'cancel', 'add']);
  assert.deepEqual([...alerts.scheduled.values()], [changed[1]]);
});

test('offline edit, restart, sync completion and denied device alerts retain only valid events', async () => {
  const u = unit('1', task('Move-out', '2027-01-01'));
  const alerts = device();
  let online = false;
  let raw: string | null = null;
  let result: WorkSnapshot;
  const marked: string[] = [];
  const acknowledgements: string[] = [];
  const errors: unknown[] = [];
  const history: HistoryEvent[] = [];
  const options = {
    repo: {
      async getPortfolio() { return portfolio(u); },
      async listReplies() { return [reply('a'), reply('b')]; },
      async listWorkOrders() { return []; },
      async markReplyRead(id: string) { marked.push(id); },
      async saveTaskEdit(_: string, t: Task) { u.tasks = [...u.tasks.filter(x => x.taskId !== t.taskId), t]; },
      async deleteTask(_: string, id: string) { u.tasks = u.tasks.filter(t => t.taskId !== id); },
    },
    alerts,
    engine: { isOnline: () => online, subscribe: () => () => {} },
    storage: { getItem: () => raw, setItem: (_: string, value: string) => { raw = value; } },
    clock: () => clock,
    history: async (after: number) => history.filter(h => h.cursor > after).slice(0, 1),
    readReplyIds: async () => ['b'],
    acknowledge: async (thread: string, id: string) => {
      acknowledgements.push(thread + '/' + id);
      if (acknowledgements.length === 1) throw new Error('Lost acknowledgment');
    },
    publish: (s: WorkSnapshot) => { result = s; },
    onError: (e: unknown) => { errors.push(e); },
  };
  const session = createWorkSession(options);
  const entries = (name: 'Moves' | 'Replies') => inboxEntries(result.portfolio.units, today, name);
  await session.refresh();
  assert.equal(alerts.scheduled.size, 2);
  assert.equal(entries('Moves').length, 0);
  await session.reschedule(u, 'Move-out', '2026-12-30');
  assert.deepEqual(alerts.calls, ['add', 'add', 'cancel', 'cancel', 'add']);
  assert.equal(entries('Moves').length, 1);
  await session.markRead(entries('Moves')[0]);
  await session.markRead(entries('Replies')[0]);
  assert.deepEqual(marked, ['a']);
  assert.deepEqual(acknowledgements, []);
  await session.saveTodo('U1', 'keys', 'Check keys', null, false);
  await session.saveTodo('U1', 'keys', 'Check keys', null, true);
  assert.equal(workQueue(result!.portfolio.units, today)[0].more, 0);
  await assert.rejects(session.deleteTodo('U1', 'Move-out'));
  await session.deleteTodo('U1', 'keys');
  const restarted = createWorkSession(options);
  await restarted.refresh();
  assert.equal(entries('Moves')[0].unread, false);
  assert.deepEqual(entries('Replies').filter(r => r.unread).map(r => r.reply?.replyId), ['b']);
  online = true;
  u.tasks[0].status = 'Completed';
  history.push({ cursor: 5, unitId: 'U1', task: u.tasks[0], source: 'task_resolution',
    occurredAt: clock.now.toISOString(), revision: 2 });
  await restarted.refresh();
  await restarted.refresh();
  assert.deepEqual(acknowledgements, ['thread/a', 'thread/a']);
  assert.deepEqual(marked, ['a', 'b']);
  assert.equal(entries('Replies').filter(r => r.unread).length, 0);
  assert.equal(alerts.scheduled.size, 0);
  assert.equal(entries('Moves').length, 0);
  assert.equal(result!.history.length, 1);
  assert.equal(workQueue(result!.portfolio.units, today).length, 0);
  await assert.rejects(restarted.reschedule(u, 'Move-out', today));
  u.tasks.push(task('Move-in', '2026-12-30'));
  alerts.schedule = async () => { throw new Error('Denied'); };
  await restarted.refresh(false);
  assert.equal(errors.length, 2);
  assert.equal(entries('Moves')[0].unread, true);
});

test('a failed reply acknowledgement or read refresh does not block other threads or history', async () => {
  const u = unit('1', task('Move-out', '2027-01-01'));
  let raw: string | null = null;
  let online = false;
  let result!: WorkSnapshot;
  const received: string[] = [];
  const errors: unknown[] = [];
  const session = createWorkSession({
    repo: {
      getPortfolio: async () => portfolio(u), listWorkOrders: async () => [],
      listReplies: async () => [reply('a'), { ...reply('b'), threadId: 'second' }],
      markReplyRead: async () => {}, saveTaskEdit: async () => {}, deleteTask: async () => {},
    },
    engine: { isOnline: () => online, subscribe: () => () => {} },
    storage: { getItem: () => raw, setItem: (_, value) => { raw = value; } },
    clock: () => clock,
    history: async after => after ? [] : [{ cursor: 1, unitId: 'U1', task: task('To-do', today),
      source: 'upsert', occurredAt: clock.now.toISOString(), revision: 1 }],
    readReplyIds: async () => { throw new Error('Read service unavailable'); },
    acknowledge: async (_, id) => {
      if (id === 'a') throw new Error('Thread unavailable');
      received.push(id);
    },
    publish: s => { result = s; }, onError: error => errors.push(error),
  });
  await session.refresh();
  for (const entry of inboxEntries(result.portfolio.units, today, 'Replies')) await session.markRead(entry);
  online = true;
  await session.refresh();
  await session.refresh();
  assert.deepEqual(received, ['b']);
  assert.equal(result.history.length, 1);
  assert.equal(errors.length, 4);
});

test('Expo adapter schedules private links once and cancels even if permission is later denied', async () => {
  const pending = new Map<string, Record<string, string>>();
  let granted = false;
  const alerts = expoMoveAlerts({
    SchedulableTriggerInputTypes: { DATE: 'date' },
    async getPermissionsAsync() { return { granted }; },
    async getAllScheduledNotificationsAsync() {
      return [...pending].map(([identifier, data]) => ({ identifier, content: { data } }));
    },
    async scheduleNotificationAsync({ identifier, trigger, content }) {
      assert.equal(trigger.date.toISOString(), content.data.fireAt);
      assert.equal(trigger.type, 'date');
      assert.deepEqual(Object.keys(content.data).sort(), ['fireAt', 'taskId', 'unitId']);
      assert.equal(pending.has(identifier), false);
      pending.set(identifier, content.data);
      return identifier;
    },
    async cancelScheduledNotificationAsync(id) { pending.delete(id); },
  });
  const plan = moveReminders(unit('1', task('Move-in', '2027-01-01')), clock);
  await reconcileReminders(alerts, plan, clock.now);
  assert.equal(pending.size, 0);
  granted = true;
  await reconcileReminders(alerts, plan, clock.now);
  await reconcileReminders(alerts, plan, clock.now);
  assert.equal(pending.size, 2);
  granted = false;
  await reconcileReminders(alerts, [], clock.now);
  assert.equal(pending.size, 0);
});

test('reconnect and evidence prefetch do not restart the history and read receipt requests', async () => {
  let listener!: (status: { syncing: boolean }) => void;
  let online = false;
  let history = 0;
  let receipts = 0;
  const session = createWorkSession({
    repo: {
      getPortfolio: async () => portfolio(unit('1', task('Move-in', today))),
      listReplies: async () => [], listWorkOrders: async () => [],
      async markReplyRead() {}, async saveTaskEdit() {}, async deleteTask() {},
    },
    engine: { isOnline: () => online, subscribe: callback => { listener = callback; return () => {}; } },
    clock: () => clock, storage: { getItem: () => null, setItem() {} },
    history: async () => { history++; return []; },
    readReplyIds: async () => { receipts++; return []; },
    async acknowledge() {}, publish() {}, onError: error => { throw error; },
  });
  const stop = session.start();
  try {
    online = true;
    for (const syncing of [false, true, true, false, false, false]) listener({ syncing });
    await session.refresh(false);
    assert.equal(history, 1);
    assert.equal(receipts, 1);
  } finally {
    stop();
  }
});
