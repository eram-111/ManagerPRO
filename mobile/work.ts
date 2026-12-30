import type { Portfolio, Task, Unit } from './data';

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

const closed = new Set(['Completed', 'Resolved', 'Cancelled', 'Canceled', 'Deleted']);
const isMove = (task: Task) => task.kind === 'Move-in' || task.kind === 'Move-out';

export type WorkUnit = Unit & { localDay?: string; events?: WorkEvent[] };
type Entry = { unit: WorkUnit; task: Task };

function byPriority(today: string) {
  return (a: Entry, b: Entry) =>
    urgencyOrder.indexOf(urgency(a.task, a.unit.localDay ?? today)) - urgencyOrder.indexOf(urgency(b.task, b.unit.localDay ?? today)) ||
    (a.task.due || '9999-12-31').localeCompare(b.task.due || '9999-12-31') ||
    a.unit.unit.localeCompare(b.unit.unit, 'en', { numeric: true }) ||
    a.unit.building.localeCompare(b.unit.building) ||
    a.task.taskId.localeCompare(b.task.taskId);
}

export function workQueue(units: WorkUnit[], today: string, filters: Filters = allWork) {
  const { types, urgency: priorities } = filters;
  const compare = byPriority(today);
  return units.flatMap(unit => {
    const day = unit.localDay ?? today;
    // Both filters must match the same task before choosing the apartment's top task.
    const matches = unit.tasks.filter(task => {
      if (closed.has(task.status)) return false;
      const pending = task.kind === 'Repair' && task.status === 'Pending contractor contact';
      const typeMatch = !types.length || types.includes(task.kind) || (pending && types.includes('Pending contact'));
      // An overdue unsafe repair must also be visible when filtering for overdue work.
      const priorityMatch = !priorities.length || priorities.includes(urgency(task, day)) ||
        priorities.includes(dueCategory(task, day));
      return typeMatch && priorityMatch;
    });
    if (!matches.length) return [];
    const best = matches.map(task => ({ unit, task })).sort(compare)[0];
    return [{ ...best, more: matches.length - 1 }];
  }).sort(compare);
}

export const inboxSections = ['Moves', 'Replies', 'Work updates'] as const;
export type InboxSection = typeof inboxSections[number];

export type WorkEvent = {
  id: string;
  section: InboxSection;
  task: Task;
  unread: boolean;
  at?: string;
  title?: string;
  reply?: Reply;
};
export type InboxEntry = WorkEvent & { unit: WorkUnit };

export function inboxEntries(units: WorkUnit[], today: string, section: InboxSection): InboxEntry[] {
  const entries: InboxEntry[] = [];
  for (const unit of units) {
    if (unit.events) {
      for (const event of unit.events) {
        if (event.section === section) entries.push({ unit, ...event });
      }
      continue;
    }
    // Preserve the standalone demo, including the fixed portfolio reference date.
    for (const task of unit.tasks) {
      const group = isMove(task) ? 'Moves' : task.quote ? 'Replies' : 'Work updates';
      if (section === group && !(isMove(task) && closed.has(task.status))) {
        entries.push({ unit, task, section, id: task.taskId, unread: false });
      }
    }
  }
  const compare = byPriority(today);
  return entries.sort((a, b) => Number(b.unread) - Number(a.unread) ||
    (b.at ? Date.parse(b.at) : 0) - (a.at ? Date.parse(a.at) : 0) || compare(a, b));
}

// Structural subsets of P6 records keep the demo independent of the storage implementation.
export type Reply = {
  replyId: string; threadId: string | null; unitId: string; taskId: string | null;
  workOrderId?: string | null;
  contractorId: string | null; direction: string; subject: string | null;
  body: string; receivedAt: string; unread: boolean; deleted: boolean;
};
export type Order = {
  workOrderId: string; unitId: string; status: string; priority: string;
  dueDate: string | null; lines: { name: string }[]; deleted: boolean; updatedAt: string;
};
export type HistoryEvent = {
  cursor: number; unitId: string; task: Task; occurredAt: string; revision: number; source: string;
};
export type Reminder = {
  id: string; unitId: string; taskId: string; due: string; day: string;
  timeZone: string; fireAt: string;
};
export type WorkClock = {
  now: Date;
  timeZone: (unit: Unit) => string;
  reminderTime: string; // Manager configuration, HH:mm. No assumed alert hour.
};

const formatters = new Map<string, Intl.DateTimeFormat>();
function wallTime(at: Date, zone: string) {
  let format = formatters.get(zone);
  if (!format) {
    if (!zone) throw new Error('A building time zone is required');
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    formatters.set(zone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(at).map(p => [p.type, p.value]));
  return parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' + parts.minute;
}

const dayMs = 86400000;
function calendarDate(day: string) {
  const date = new Date(day + 'T00:00:00Z');
  if (Number.isNaN(date.valueOf()) || day <= '0001-01-01' || date.toISOString().slice(0, 10) !== day) {
    throw new Error('Expected a local YYYY-MM-DD date');
  }
  return date;
}

// Interpret the wall clock with the offsets on either side of a DST change.
// Use the earlier repeated time or advance by the gap for a missing time.
function instant(day: string, time: string, zone: string) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Expected HH:mm');
  const target = day + 'T' + time;
  const nominal = Date.parse(target + 'Z');
  const candidates = [-dayMs, dayMs].map(delta => {
    const sample = new Date(nominal + delta);
    const offset = Date.parse(wallTime(sample, zone) + 'Z') - sample.valueOf();
    return new Date(nominal - offset);
  }).sort((a, b) => a.valueOf() - b.valueOf());
  const match = candidates.find(at => wallTime(at, zone) >= target);
  if (!match || !wallTime(match, zone).startsWith(day)) throw new Error('Invalid local reminder day');
  return match.toISOString();
}

export function moveReminders(unit: Unit, clock: WorkClock): Reminder[] {
  const timeZone = clock.timeZone(unit);
  return unit.tasks.flatMap(task => {
    if (!isMove(task) || !task.due || closed.has(task.status)) return [];
    const due = task.due;
    const previous = calendarDate(due);
    previous.setUTCDate(previous.getUTCDate() - 1);
    return [previous.toISOString().slice(0, 10), due].map(day => ({
      id: 'move:' + JSON.stringify([unit.unitId, task.taskId, due, day]),
      unitId: unit.unitId, taskId: task.taskId, due, day, timeZone,
      fireAt: instant(day, clock.reminderTime, timeZone),
    }));
  });
}

// Read back OS schedules on each reconciliation, including after a restart or lost ACK.
export type Alerts = {
  list(): Promise<{ id: string; fireAt: string }[]>;
  schedule(reminder: Reminder): Promise<void>;
  cancel(id: string): Promise<void>;
};

// Inject the Expo module from I1 so this file also runs on web without native bindings.
export function expoMoveAlerts<T extends string>(notifications: {
  SchedulableTriggerInputTypes: { DATE: T };
  getPermissionsAsync(): Promise<{ granted: boolean }>;
  getAllScheduledNotificationsAsync(): Promise<{
    identifier: string; content: { data?: Record<string, unknown> | null };
  }[]>;
  cancelScheduledNotificationAsync(id: string): Promise<void>;
  scheduleNotificationAsync(request: {
    identifier: string;
    content: { title: string; body: string; data: Record<string, string> };
    trigger: { type: T; date: Date };
  }): Promise<string>;
}): Alerts {
  let granted = false;
  return {
    async list() {
      granted = (await notifications.getPermissionsAsync()).granted;
      return (await notifications.getAllScheduledNotificationsAsync()).map(request => ({
        id: request.identifier, fireAt: String(request.content.data?.fireAt ?? ''),
      }));
    },
    cancel: id => notifications.cancelScheduledNotificationAsync(id),
    async schedule({ id, unitId, taskId, day, due, fireAt }) {
      if (!granted) return;
      await notifications.scheduleNotificationAsync({
        identifier: id,
        content: {
          title: 'Move inspection',
          body: day === due ? 'The move is today.' : 'The move is tomorrow.',
          data: { unitId, taskId, fireAt },
        },
        trigger: { type: notifications.SchedulableTriggerInputTypes.DATE, date: new Date(fireAt) },
      });
    },
  };
}

export async function reconcileReminders(alerts: Alerts, desired: Reminder[], now: Date) {
  const future = new Map(desired.filter(r => Date.parse(r.fireAt) > now.valueOf()).map(r => [r.id, r]));
  for (const old of await alerts.list()) {
    if (!old.id.startsWith('move:[')) continue;
    if (future.get(old.id)?.fireAt === old.fireAt) future.delete(old.id);
    else await alerts.cancel(old.id);
  }
  for (const reminder of [...future.values()].sort((a, b) => a.fireAt.localeCompare(b.fireAt))) {
    await alerts.schedule(reminder);
  }
}

function repair(order: Order): Task {
  return {
    taskId: order.workOrderId, kind: 'Repair', status: order.status, due: order.dueDate,
    description: order.lines.map(line => line.name).filter(Boolean).join(', ') || 'Repair',
    priority: order.priority, itemId: null,
  };
}

function replyEvent(reply: Reply, tasks: Map<string, Task>): WorkEvent {
  // Seed quotes point to a task. Live replies point to its work order instead.
  const id = reply.taskId ?? reply.workOrderId;
  const task = (id ? tasks.get(id) : undefined) ?? {
    kind: 'Reply', taskId: id ?? reply.replyId, description: reply.body,
    due: null, priority: 'Normal', itemId: null, status: 'Open',
  };
  return { id: 'reply:' + reply.replyId, section: 'Replies', task, reply,
    at: reply.receivedAt, title: reply.subject || 'Contractor reply', unread: reply.unread };
}

export type WorkSnapshot = {
  portfolio: Omit<Portfolio, 'units'> & { units: WorkUnit[] };
  reminders: Reminder[];
  history: HistoryEvent[];
};

export function liveWork(portfolio: Portfolio, orders: Order[], replies: Reply[],
                         history: HistoryEvent[], clock: WorkClock, read = new Set<string>()): WorkSnapshot {
  const reminders: Reminder[] = [];
  const units = portfolio.units.map(unit => {
    const localDay = wallTime(clock.now, clock.timeZone(unit)).slice(0, 10);
    const tasks = new Map(unit.tasks.map(task => [task.taskId, task]));
    const events: WorkEvent[] = [];
    const updated = new Map<string, string>();
    for (const order of orders) {
      if (order.unitId !== unit.unitId || order.deleted) continue;
      tasks.set(order.workOrderId, repair(order));
      updated.set(order.workOrderId, order.updatedAt);
    }
    const work = { ...unit, tasks: [...tasks.values()], localDay, events };
    for (const reminder of moveReminders(work, clock)) {
      reminders.push(reminder);
      const task = tasks.get(reminder.taskId)!;
      if (task.kind === 'Move-in') work.moveInDate = reminder.due;
      else work.moveOutDate = reminder.due;
      if (Date.parse(reminder.fireAt) <= clock.now.valueOf()) {
        events.push({ id: reminder.id, section: 'Moves', task, at: reminder.fireAt, unread: true,
          title: task.kind + (reminder.day === reminder.due ? ' · Move day' : ' · Day before') });
      }
    }
    for (const reply of replies) {
      if (reply.unitId === unit.unitId && !reply.deleted && reply.direction === 'inbound') {
        events.push(replyEvent(reply, tasks));
      }
    }
    const latest = new Map<string, Task>();
    for (const row of history) {
      if (row.unitId !== unit.unitId) continue;
      const { task } = row;
      if (isMove(task) && !closed.has(task.status)) continue;
      latest.set(task.taskId, task);
      events.push({ id: 'history:' + row.cursor, section: 'Work updates', task,
        at: row.occurredAt, unread: true });
    }
    for (const task of tasks.values()) {
      // Pending offline edits are visible immediately. History replaces their preview on sync.
      if ((isMove(task) && !closed.has(task.status)) || task.quote) continue;
      const last = latest.get(task.taskId);
      if (last && last.status === task.status && last.description === task.description &&
          last.due === task.due) continue;
      const at = updated.get(task.taskId);
      events.push({ id: 'current:' + JSON.stringify([unit.unitId, task.taskId, task.status, at]),
        task, section: 'Work updates', unread: !!at, at });
    }
    for (const event of events) if (read.has(event.id)) event.unread = false;
    return work;
  });
  // Use the live device date in the header. Each task still uses its building's day.
  const asOf = wallTime(clock.now, Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC').slice(0, 10);
  return { portfolio: { ...portfolio, units, asOf }, history, reminders };
}

// P6 persists the tasks, order summaries and replies. Only timeline pages, viewed
// event IDs and offline P4 acknowledgements need additional local storage.
type Cache = {
  history: HistoryEvent[];
  read: string[];
  pending: { threadId: string; replyId: string }[];
};
type WorkOptions = {
  repo: {
    getPortfolio(): Promise<Portfolio>;
    listWorkOrders(): Promise<Order[]>;
    listReplies(): Promise<Reply[]>;
    markReplyRead(id: string): Promise<unknown>;
    saveTaskEdit(unitId: string, task: Task): Promise<unknown>;
    deleteTask(unitId: string, taskId: string): Promise<unknown>;
  };
  engine: {
    subscribe(listener: (status: { syncing: boolean }) => void): () => void;
    isOnline(): boolean;
  };
  storage: {
    getItem(key: string): Promise<string | null> | string | null;
    setItem(key: string, value: string): Promise<void> | void;
  };
  clock: () => WorkClock;
  alerts?: Alerts;
  history(afterCursor: number): Promise<HistoryEvent[]>;
  acknowledge(threadId: string, replyId: string): Promise<void>;
  readReplyIds?(): Promise<string[]>;
  publish(snapshot: WorkSnapshot): void;
  onError(error: unknown): void;
};

const cacheKey = 'managerpro.work.v1';
export function createWorkSession(options: WorkOptions) {
  const { repo, engine, storage, alerts, onError } = options;
  // Serialize device changes so a slow reschedule cannot re-add a cancelled alert.
  let tail = Promise.resolve();
  function run(job: (cache: Cache) => Promise<void>) {
    const result = tail.then(async () => {
      const raw = await storage.getItem(cacheKey);
      await job(raw ? JSON.parse(raw) : { history: [], read: [], pending: [] });
    });
    tail = result.catch(onError);
    return result;
  }
  const persist = (cache: Cache) => storage.setItem(cacheKey, JSON.stringify(cache));

  async function display(cache: Cache) {
    const [portfolio, orders, replies] = await Promise.all([
      repo.getPortfolio(), repo.listWorkOrders(), repo.listReplies(),
    ]);
    const clock = options.clock();
    const snapshot = liveWork(portfolio, orders, replies, cache.history, clock, new Set(cache.read));
    options.publish(snapshot);
    if (alerts) await reconcileReminders(alerts, snapshot.reminders, clock.now).catch(onError);
  }

  async function flushReads(cache: Cache) {
    // Retry each pending receipt once. A missing thread must not hold up later reads.
    for (const pending of [...cache.pending]) {
      if (!engine.isOnline()) break;
      try {
        await options.acknowledge(pending.threadId, pending.replyId);
      } catch (error) {
        onError(error);
        continue;
      }
      cache.pending = cache.pending.filter(entry => entry !== pending);
      await persist(cache);
    }
  }

  function refresh(online = true) {
    return run(async cache => {
      await display(cache);
      if (!online || !engine.isOnline()) return;
      await flushReads(cache);
      // P6 keeps the local unread flag on pull. Merge reads on another device
      // separately. A stale server response must never undo a local read.
      if (options.readReplyIds) {
        const viewed = new Set(cache.read);
        const readIds = await options.readReplyIds().catch(error => {
          onError(error);
          return [];
        });
        for (const id of readIds) {
          if (viewed.has('reply:' + id)) continue;
          viewed.add('reply:' + id);
          await repo.markReplyRead(id);
        }
        if (viewed.size !== cache.read.length) {
          cache.read = [...viewed];
          await persist(cache);
          await display(cache);
        }
      }
      const history = [...cache.history];
      while (engine.isOnline()) {
        const cursor = history.at(-1)?.cursor ?? 0;
        const page = await options.history(cursor);
        if (!page.length) break;
        for (const row of page) {
          if (!Number.isSafeInteger(row.cursor) || row.cursor <= (history.at(-1)?.cursor ?? 0)) {
            throw new Error('Invalid history cursor');
          }
          history.push(row);
        }
      }
      if (history.length !== cache.history.length) {
        cache.history = history;
        await persist(cache);
        await display(cache);
      }
    });
  }

  return {
    refresh,
    start() {
      // Network transitions and evidence prefetch also publish idle status.
      // Pull receipts and history once, after the sync changes have landed.
      let syncing = false;
      const unsubscribe = engine.subscribe(status => {
        if (syncing && !status.syncing) void refresh();
        syncing = status.syncing;
      });
      void refresh(engine.isOnline());
      // Advance local dates and show newly due in-app events while the app stays open.
      const timer = setInterval(() => { void refresh(false); }, 60_000);
      return () => { clearInterval(timer); unsubscribe(); };
    },
    markRead(entry: InboxEntry) {
      return run(async cache => {
        if (!entry.unread || cache.read.includes(entry.id)) return;
        cache.read.push(entry.id);
        const reply = entry.reply;
        if (reply?.threadId && !isSample(reply)) {
          cache.pending.push({ threadId: reply.threadId, replyId: reply.replyId });
        }
        await persist(cache);
        if (reply) await repo.markReplyRead(reply.replyId);
        await display(cache);
        await flushReads(cache);
      });
    },
    async reschedule(unit: Unit, taskId: string, day: string) {
      calendarDate(day);
      const current = (await repo.getPortfolio()).units.find(u => u.unitId === unit.unitId);
      const task = current?.tasks.find(t => t.taskId === taskId);
      if (!task || !isMove(task) || task.status !== 'Open') throw new Error('Move is no longer open');
      await repo.saveTaskEdit(unit.unitId, { ...task, due: day });
      await refresh(false);
    },
    async saveTodo(unitId: string, taskId: string, description: string, due: string | null, done: boolean) {
      if (!description.trim() || description.length > 1000) throw new Error('Invalid to-do description');
      if (due !== null) calendarDate(due);
      await checkTodo(unitId, taskId, true);
      await repo.saveTaskEdit(unitId, { taskId, kind: 'To-do', description: description.trim(), due,
        priority: 'Normal', itemId: null, status: done ? 'Completed' : 'Open' });
      await refresh(false);
    },
    async deleteTodo(unitId: string, taskId: string) {
      await checkTodo(unitId, taskId, false);
      await repo.deleteTask(unitId, taskId);
      await refresh(false);
    },
  };

  async function checkTodo(unitId: string, taskId: string, allowNew: boolean) {
    const { units } = await repo.getPortfolio();
    const owner = units.find(unit => unit.tasks.some(t => t.taskId === taskId));
    if (owner ? owner.unitId !== unitId || !owner.tasks.some(t => t.taskId === taskId && t.kind === 'To-do')
      : !allowNew) throw new Error('Invalid to-do target');
  }
}

export function isSample(reply: Reply) {
  return reply.replyId === 'quote-reply:' + reply.taskId;
}
