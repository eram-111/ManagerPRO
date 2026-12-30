import React, { useEffect, useRef, useState } from 'react';
import {
  AppState, BackHandler, Linking, Platform, Pressable, ScrollView, Text, TextInput, View,
} from 'react-native';
import { randomUUID } from 'expo-crypto';
import * as Picker from 'expo-image-picker';
import { apiOrigin, Task, Unit } from './data';
import { alerts, deviceStores, enableAlerts, listenAlerts, listenNetwork, readUri, settings } from './native';
import { emailApi, workApi } from './api';
import {
  initialize, loadUnit, openVisit, Phone, VisitState, workClock, reportKey,
} from './workflow';
import { createWorkSession, WorkSnapshot, WorkUnit } from './work';
import type { OutboxOperation, StoredInspection, StoredUnit, StoredWorkOrder } from './storage';
import type { SyncStatus } from './sync';
import { ink, muted, ui } from './theme';
import Contractors, { Contractor } from './Contractors';
import Thread, { ReplyThread } from './Thread';
import Email from './Email';
import { EmailDraftState, EmailPhotoAttachment } from './emailModel';
import { describePhoto, Photo, previewUri, releasePreview, storePhoto, uploadPhoto } from './media';

type Session = ReturnType<typeof createWorkSession>;
export type Runtime = Phone & {
  session: Session; snapshot: WorkSnapshot; status: SyncStatus; online: boolean;
  sync: () => Promise<void>; alertSetup: boolean;
};
export type Route =
  | { screen: 'unit'; unitId: string }
  | { screen: 'visit'; unit: StoredUnit; state: VisitState }
  | { screen: 'picker'; unitId: string; inspectionId: string }
  | { screen: 'email'; unitId: string; inspectionId: string; contractor: Contractor }
  | { screen: 'thread'; unitId: string; threadId: string; replyId?: string }
  | { screen: 'sync' };
export type Navigate = (route?: Route) => void;

export function usePhone(navigate: Navigate) {
  const [runtime, setRuntime] = useState<Runtime>();
  const [failure, setFailure] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    const cleanups: (() => void)[] = [];
    async function boot() {
      const origin = apiOrigin();
      const app = await initialize({ ...await deviceStores(), settings, readUri }, origin);
      if (!active) return;
      const { engine, repo } = app;
      let status = await engine.getStatus();
      let snapshot: WorkSnapshot | undefined;
      let error = false;
      const zones: Record<string, string> = JSON.parse(process.env.EXPO_PUBLIC_BUILDING_ZONES || '{}');
      const hour = process.env.EXPO_PUBLIC_REMINDER_TIME;
      const alertSetup = !!hour && (await repo.listUnits()).every(u => zones[u.unitId] || zones[u.building]);
      function publish() {
        if (!active || !snapshot) return;
        setRuntime({ ...app, status, session, snapshot, alertSetup, online: status.online, sync });
      }
      async function sync() {
        await engine.syncNow();
        if (engine.isOnline() && !error) await engine.prefetchActiveEvidence();
        status = await engine.getStatus();
        publish();
      }
      const session = createWorkSession({
        repo, engine, storage: settings, alerts: alertSetup ? alerts : undefined,
        clock: () => workClock(new Date(), zones, hour), ...workApi,
        publish: value => { snapshot = value; publish(); },
        onError: () => { error = true; },
      });
      await session.refresh(false);
      if (!active) return;
      cleanups.push(session.start(), engine.subscribe(next => { status = next; publish(); }));
      let sequence = 0;
      let connected = false;
      let first = true;
      async function check(trigger: 'launch' | 'foreground' | 'reconnect') {
        const token = ++sequence;
        const online = connected && !!origin && await fetchHealth();
        if (!active || token !== sequence) return;
        const changed = engine.isOnline() !== online;
        if (changed) await engine.setOnline(online);
        if (trigger === 'reconnect' && !changed) return;
        error = false;
        if (trigger === 'launch') await engine.onLaunch();
        else if (trigger === 'foreground') await engine.onForeground();
        else await engine.syncNow('reconnect');
        if (online) await engine.prefetchActiveEvidence();
        status = await engine.getStatus();
        publish();
      }
      const run = (event: 'launch' | 'foreground' | 'reconnect') =>
        void check(event).catch(() => {});
      cleanups.push(listenNetwork(value => {
        connected = value;
        run(first ? 'launch' : 'reconnect');
        first = false;
      }));
      const listener = AppState.addEventListener('change', state => { if (state === 'active') run('foreground'); });
      const timer = setInterval(() => { if (connected && !engine.isOnline()) run('reconnect'); }, 15000);
      cleanups.push(() => listener.remove(), () => clearInterval(timer));
      if (Platform.OS === 'web') {
        const focus = () => run('foreground');
        window.addEventListener('focus', focus);
        cleanups.push(() => window.removeEventListener('focus', focus));
      }
      cleanups.push(listenAlerts((unitId, taskId) => {
        if (snapshot?.portfolio.units.some(u => u.unitId === unitId && u.tasks.some(t => t.taskId === taskId))) {
          navigate({ screen: 'unit', unitId });
        }
      }));
    }
    boot().catch(() => { if (active) setFailure(true); });
    return () => { active = false; cleanups.forEach(fn => fn()); };
  }, [attempt, navigate]);
  return { runtime, failure, retry: () => { setFailure(false); retry(n => n + 1); } };
}

async function fetchHealth() {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 4000);
  try {
    const result = await fetch(apiOrigin() + '/v1/health', { signal: abort.signal });
    return result.ok && (await result.json()).ok === true;
  } catch { return false; } finally { clearTimeout(timer); }
}

export function Action({ label, run, primary, disabled }: {
  label: string; run: () => void; primary?: boolean; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" disabled={disabled} accessibilityState={{ disabled }}
    style={[primary ? ui.action : ui.pill, { minHeight: 44, justifyContent: 'center', opacity: disabled ? 0.5 : 1 }]}
    onPress={run}>
    <Text style={[ui.actionText, { textAlign: 'center' }, primary && { color: 'white' }]}>{label}</Text>
  </Pressable>;
}

export function useBack(back: () => void) {
  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => { back(); return true; });
    return () => listener.remove();
  }, [back]);
}

function Panel({ title, back, children }: { title: string; back: () => void; children: React.ReactNode }) {
  return <>
    <View style={ui.header}>
      <View style={ui.row}><Action label="Back" run={back} />
        <Text accessibilityRole="header" style={[ui.heading, { flex: 1 }]}>{title}</Text></View>
    </View>
    <ScrollView contentContainerStyle={ui.list} keyboardShouldPersistTaps="handled">{children}</ScrollView>
  </>;
}

export function SyncPanel({ app, back }: { app: Runtime; back: () => void }) {
  const [outbox, setOutbox] = useState<OutboxOperation[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const { status, repo, engine } = app;
  useBack(back);
  useEffect(() => { void repo.listOutbox().then(setOutbox).catch(() => setMessage('Queue unavailable.')); }, [repo, status]);
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setMessage('');
    try { await action(); setOutbox(await repo.listOutbox()); }
    catch { setMessage('Could not sync. Your local copy is still available.'); }
    finally { setBusy(false); }
  }
  return <Panel title="Sync and reminders" back={back}>
    <View style={ui.card}>
      <Text style={ui.heading}>{app.online ? 'Online' : 'Offline'} · {outbox.length} queued</Text>
      <Text style={ui.caption}>{status.lastSyncAt ? 'Last sync ' + new Date(status.lastSyncAt).toLocaleString() : 'No completed sync yet'}</Text>
      {!!status.lastSyncError && <Text style={ui.warning}>Could not retrieve all updates. Check that the API supports sync.</Text>}
      {!!status.missingMediaCount && <Text style={ui.warning}>{status.missingMediaCount} evidence files missing locally.</Text>}
      <Action primary label="Sync now" disabled={busy || status.syncing} run={() => run(async () => {
        if (!engine.isOnline()) await engine.setOnline(!!apiOrigin() && await fetchHealth());
        if (!engine.isOnline()) throw new Error();
        await app.sync();
      })} />
    </View>
    {!!message && <Text accessibilityRole="alert" style={ui.warning}>{message}</Text>}
    {outbox.map(op => <View style={ui.card} key={op.operationId}>
      <Text style={ui.heading}>{op.kind.replaceAll('_', ' ')} · {op.status}</Text>
      <Text style={ui.caption}>{op.unitId ?? op.entityId}</Text>
      {op.status === 'conflict' && <>
        <Text style={ui.warning}>Keeping the server copy discards your local edits and any provisional finish. Keeping your copy retries your edits against the server revision.</Text>
        {(['keep_local', 'accept_server'] as const).map(choice => <Action key={choice} disabled={busy || !app.online}
          label={choice === 'keep_local' ? 'Keep my edits' : 'Discard edits and use server copy'}
          run={() => run(() => engine.reconcileConflict(op.operationId, choice, { syncAfter: true }))} />)}
      </>}
    </View>)}
    <View style={ui.card}>
      <Text style={ui.heading}>Move reminders</Text>
      <Text style={ui.body}>The Inbox keeps move reminders even when device alerts are off.</Text>
      {!app.alertSetup && <Text style={ui.caption}>Device alerts need building time zones and a reminder time. Unconfigured buildings use local dates in the app.</Text>}
      {!!alerts && app.alertSetup && <Action label="Enable device alerts" run={() => run(async () => {
        const granted = await enableAlerts();
        await app.session.refresh(false);
        setMessage(granted ? 'Move reminders enabled.' : 'Alerts disabled. Check the Inbox for updates.');
      })} />}
    </View>
  </Panel>;
}

function Field({ label, value, change }: { label: string; value: string; change: (value: string) => void }) {
  return <TextInput accessibilityLabel={label} placeholder={label} value={value} onChangeText={change}
    placeholderTextColor={muted} style={[ui.field, { minHeight: 48, color: ink }]} />;
}

type UnitProps = { app: Runtime; unit: WorkUnit; navigate: Navigate };
export function UnitPanel({ app, unit, navigate }: UnitProps) {
  const [detail, setDetail] = useState<StoredUnit>();
  const [activeKind, setActiveKind] = useState<StoredInspection['kind'] | null>(null);
  const [expanded, expand] = useState('');
  const [editing, edit] = useState<Task | 'new'>();
  const [description, setDescription] = useState('');
  const [due, setDue] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const { unitId } = unit;
  const { repo, session, online } = app;
  const back = () => editing ? edit(undefined) : navigate();
  useBack(back);
  useEffect(() => {
    let mounted = true;
    Promise.all([loadUnit(repo, unit, online), repo.getUnitActiveInspection(unitId)])
      .then(([data, visit]) => { if (mounted) { setDetail(data); setActiveKind(visit?.kind ?? null); } })
      .catch(() => { if (mounted) setMessage('Check the apartment and reconnect to load this checklist.'); });
    return () => { mounted = false; };
  }, [repo, online, unitId, unit.moveInDate, unit.moveOutDate]);
  const start = (t: Task | 'new') => {
    setDue(t === 'new' ? '' : t.due ?? '');
    setDescription(t === 'new' ? '' : t.description);
    setMessage('');
    edit(t);
  };
  async function run(job: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try { await job(); }
    catch { setMessage('Could not save. Check the date, connection and local storage.'); }
    finally { setBusy(false); }
  }
  const commit = (job: () => Promise<void>) => run(async () => {
    await job(); edit(undefined); void app.sync().catch(() => setMessage('Saved locally. Retry sync.'));
  });
  const isTodo = editing === 'new' || editing?.kind === 'To-do';
  const items = detail?.items ?? [];
  const replies = unit.events?.filter(e => e.reply?.threadId && !e.reply.replyId.startsWith('quote-reply:'));
  const history = app.snapshot.history.filter(event => event.unitId === unitId);
  const link = detail?.inspectionId && settings.getItem(reportKey(detail.inspectionId));
  return <Panel title={unit.building + ' · ' + unit.unit} back={back}>
    {!!message && <Text accessibilityRole="alert" style={ui.warning}>{message}</Text>}
    {editing ? <View style={ui.card}>
      <Text style={ui.heading}>{isTodo ? 'To-do' : 'Reschedule ' + editing.kind}</Text>
      {isTodo && <Field label="Description" value={description} change={setDescription} />}
      <Field label="Date (YYYY-MM-DD)" value={due} change={setDue} />
      <Action primary disabled={busy} label="Save changes" run={() => commit(() => {
        if (editing !== 'new' && editing.kind !== 'To-do') return session.reschedule(unit, editing.taskId, due);
        return session.saveTodo(unitId, editing === 'new' ? randomUUID() : editing.taskId,
          description, due || null, editing !== 'new' && editing.status === 'Completed');
      })} />
      {editing !== 'new' && isTodo && <Action label="Delete to-do" disabled={busy}
        run={() => commit(() => session.deleteTodo(unitId, editing.taskId))} />}
      <Action label="Cancel" run={() => edit(undefined)} />
    </View> : <>
      <View style={ui.card}>
        <Text style={ui.heading}>Unit {unit.unit}</Text>
        <Text style={ui.body}>{unit.stage}</Text>
        <Text style={ui.caption}>Move-in {unit.moveInDate} · Move-out {unit.moveOutDate ?? 'Unscheduled'}</Text>
        {!!link && link.startsWith(apiOrigin() + '/v1/inspections/') && <Action label="Download saved report"
          run={() => Linking.openURL(link).catch(() => setMessage('Report unavailable.'))} />}
      </View>
      {unit.tasks.map(t => {
        const move = t.kind === 'Move-in' || t.kind === 'Move-out';
        return <View key={t.taskId} style={ui.card}>
          <Text style={ui.kicker}>{t.kind.toUpperCase()} · {t.due ?? 'No due date'}</Text>
          <Text style={ui.heading}>{t.description}</Text>
          <Text style={ui.caption}>{t.status}</Text>
          {move && t.status === 'Open' && (() => {
            const kind = t.kind === 'Move-in' ? 'move_in' : 'move_out';
            const resuming = activeKind === kind;
            return <>
              {detail && (resuming || items.length > 0) ? <Action primary disabled={busy}
                label={(resuming ? 'Resume ' : 'Start ') + t.kind.toLowerCase()} run={() => run(async () => {
                  const current = await repo.getUnit(unitId);
                  if (!current) throw new Error();
                  const state = await openVisit(app, current, kind);
                  navigate({ screen: 'visit', unit: current, state });
                })} /> : <Text style={ui.caption}>{detail ? 'Connect to load this checklist.' : 'Loading checklist…'}</Text>}
              <Action label="Reschedule" run={() => start(t)} />
            </>;
          })()}
          {t.kind === 'To-do' && <>
            <Action label="Edit to-do" run={() => start(t)} />
            <Action label={t.status === 'Completed' ? 'Reopen to-do' : 'Complete to-do'} disabled={busy}
              run={() => commit(() => session.saveTodo(unitId, t.taskId, t.description, t.due, t.status !== 'Completed'))} />
          </>}
          {t.status === 'Pending contractor contact' && <Action label="Choose contractor" run={() => run(async () => {
            const order = (await repo.listWorkOrders(unitId)).find(o => o.workOrderId === t.taskId);
            if (!order) { setMessage('This sample task has no editable order.'); return; }
            navigate({ screen: 'picker', unitId, inspectionId: order.inspectionId });
          })} />}
          {t.quote && <Text style={ui.body}>{t.quote.reply}</Text>}
        </View>;
      })}
      <Action label="Add to-do" run={() => start('new')} />
      {replies?.map(({ reply }) => <Action key={reply!.replyId} label={reply!.subject || 'Open reply'}
        run={() => navigate({ screen: 'thread', unitId, threadId: reply!.threadId!, replyId: reply!.replyId })} />)}
      <Text style={ui.heading}>Inspection history</Text>
      {Array.from(new Set(items.map(item => item.room))).map(room => <View style={ui.card} key={room}>
        <Pressable style={[ui.between, { minHeight: 48 }]} accessibilityRole="button"
          accessibilityState={{ expanded: expanded === room }} onPress={() => expand(room === expanded ? '' : room)}>
          <Text style={ui.heading}>{room}</Text><Text style={ui.actionText}>{room === expanded ? '−' : '+'}</Text>
        </Pressable>
        {room === expanded && items.filter(item => item.room === room).map(item => <View key={item.itemId}>
          <Text style={ui.heading}>{item.name}</Text>
          <Text style={ui.body}>Move-in · {item.rating ? item.rating + '/5' : 'Not inspected'}</Text>
          <Text style={ui.caption}>{[item.ageAtMoveIn, item.note].filter(Boolean).join(' · ')}</Text>
          {item.moveOut && <Text style={ui.body}>Move-out · {item.moveOut.rating ?? 'Not inspected'} {item.moveOut.note}</Text>}
        </View>)}
      </View>)}
      {!!history.length && <Text style={ui.heading}>Work history</Text>}
      {history.slice().reverse().map(event => <View key={event.cursor} style={ui.card}>
        <Text style={ui.heading}>{event.task.description}</Text>
        <Text style={ui.body}>{event.task.status} · {new Date(event.occurredAt).toLocaleDateString()}</Text>
      </View>)}
    </>}
  </Panel>;
}

export function Directory({ app, query, search, picker }: {
  app: Runtime; query?: string; search?: (value: string) => void;
  picker?: { label: string; exit: () => void; email: (contractor: Contractor) => void };
}) {
  const { repo, session } = app;
  const [rows, setRows] = useState<Contractor[]>(app.snapshot.portfolio.contractors);
  useEffect(() => {
    let active = true;
    repo.listContractors().then(items => { if (active) setRows(items); });
    return () => { active = false; };
  }, [repo, app.snapshot]);
  async function changed() {
    await session.refresh(false);
    void app.sync().catch(() => {});
  }
  return <Contractors contractors={rows} mode={picker ? 'picker' : 'directory'}
    query={query} onQueryChange={search} offline={!app.online}
    onSkip={picker?.exit} onBack={picker?.exit} orderSummary={picker?.label} onEmail={picker?.email}
    onCreate={async (input, operationId) => {
      const { contractor } = await repo.saveContractor({ ...input, operationId });
      await changed();
      return contractor;
    }}
    onUpdate={async (existing, input, operationId) => {
      const { contractor } = await repo.saveContractor({ ...input, contractorId: existing.contractorId, operationId });
      await changed();
      return contractor;
    }}
    onDelete={async (existing, operationId) => {
      await repo.deleteContractor(existing.contractorId, { operationId });
      await changed();
    }} />;
}

export function ReplyPanel({ app, route, back }: {
  app: Runtime; route: Extract<Route, { screen: 'thread' }>; back: () => void;
}) {
  const { unitId, threadId, replyId } = route;
  const [thread, setThread] = useState<ReplyThread>();
  const [issue, setIssue] = useState('');
  const [retry, setRetry] = useState(0);
  useBack(back);
  useEffect(() => {
    let active = true;
    setIssue('');
    async function load() {
      const key = 'thread:' + JSON.stringify([unitId, threadId]);
      const cached: ReplyThread | null = JSON.parse(settings.getItem(key) ?? 'null');
      if (cached?.unitId === unitId && cached.threadId === threadId) setThread(cached);
      if (app.online) {
        const data = await workApi.thread(threadId, unitId);
        if (!active) return;
        settings.setItem(key, JSON.stringify(data));
        setThread(data);
        return;
      }
      if (cached) return;
      const rows = (await app.repo.listReplies(unitId)).filter(row => row.threadId === threadId);
      if (!active || !rows.length) return;
      setThread({
        unitId, threadId, subject: rows[0].subject ?? 'Reply', messages: rows.map(row => ({
          body: row.body, messageId: row.replyId, direction: row.direction, sentAt: row.receivedAt,
          subject: row.subject ?? '', unread: row.unread,
        })), editable: false, unitLabel: unitId, workOrderId: rows[0].workOrderId ?? '',
        status: 'Offline', contractorName: 'Contractor', revision: 0, lines: [],
      });
    }
    load().catch(() => { if (active) setIssue('Thread refresh unavailable. Reconnect to update estimates.'); });
    return () => { active = false; };
  }, [unitId, threadId, app.repo, app.online, retry]);
  if (!thread) return <Panel title="Contractor reply" back={back}>
    <Text style={ui.body}>{issue || (app.online ? 'Loading conversation…' : 'Connect to load this conversation.')}</Text>
    <Action label="Retry" run={() => setRetry(n => n + 1)} />
  </Panel>;
  return <>
    {!!issue && <Text style={ui.warning}>{issue}</Text>}
    <Thread key={threadId + ':' + thread.revision} thread={thread} initialReplyId={replyId}
      online={app.online && !issue} onBack={back} newOperationId={randomUUID} onAnalyze={workApi.analyze}
      onSave={async (key, request) => {
        const receipt = await workApi.save(key, request);
        if (receipt.threadId !== key || receipt.unitId !== unitId) throw new Error('Check the saved estimate.');
        settings.setItem('thread:' + JSON.stringify([unitId, key]), JSON.stringify({ ...thread, ...receipt }));
        void app.sync().catch(() => setIssue('Estimate saved. Retry sync to update Home.'));
        return receipt;
      }} />
  </>;
}

export async function pickPhoto(target: Parameters<typeof describePhoto>[0]) {
  const result = await Picker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 1 });
  if (result.canceled) return null;
  const bytes = await readUri(result.assets[0].uri);
  const photo = await describePhoto(target, bytes, false);
  await storePhoto(photo, bytes);
  return photo;
}

async function attachment(photo: Photo, urls: Set<string>, itemIds?: string[]): Promise<EmailPhotoAttachment> {
  const uri = await previewUri(photo).catch(() => null);
  if (uri) urls.add(uri);
  return {
    mediaId: photo.mediaId, contentType: photo.contentType, sizeBytes: photo.sizeBytes,
    filename: photo.room + '-' + photo.itemId + '.' + photo.contentType.split('/')[1],
    room: photo.room, itemIds: itemIds?.length ? itemIds : [photo.itemId], observationDate: photo.observationDate,
    sha256: photo.checksum ?? undefined, verified: photo.upload === 'verified', clear: true, previewUri: uri,
  };
}

type EmailRoute = Extract<Route, { screen: 'email' }>;
export function ContactPanel({ app, unit, navigate, route }: UnitProps & {
  route: EmailRoute | Extract<Route, { screen: 'picker' }>;
}) {
  const { inspectionId, unitId } = route;
  const [order, setOrder] = useState<StoredWorkOrder>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  const exit = () => navigate({ screen: 'unit', unitId });
  const picker = () => navigate({ screen: 'picker', unitId, inspectionId });
  useBack(route.screen === 'email' ? picker : exit);
  useEffect(() => {
    let active = true;
    Promise.all([app.repo.listWorkOrders(unitId), app.repo.listOutbox()]).then(([orders, queue]) => {
      if (!active) return;
      const current = orders.find(o => o.inspectionId === inspectionId);
      if (!current) { setError('Order unavailable. Check sync and reopen this unit.'); return; }
      setOrder(current);
      setPending(queue.some(op => op.kind === 'inspection_finish' && op.entityId === inspectionId ||
        route.screen === 'email' && op.entityId === route.contractor.contractorId));
    }).catch(() => { if (active) setError('Order unavailable.'); });
    return () => { active = false; };
  }, [app.snapshot, app.repo, unitId, inspectionId, route]);
  if (!order || error) return <Panel title="Work order" back={exit}>
    <Text style={ui.body}>{error || 'Loading order…'}</Text>
  </Panel>;
  if (route.screen === 'picker') return <Directory app={app} picker={{
    label: unit.building + ' · ' + unit.unit + ' · ' + order.lines.length + ' repairs' + (pending ? ' · Pending sync' : ''),
    exit, email: contractor => navigate({ screen: 'email', contractor, unitId, inspectionId }),
  }} />;
  return <Composer app={app} order={order} unit={unit} contractor={route.contractor}
    ready={!pending} back={picker} exit={exit} />;
}

function Composer({ app, order, unit, contractor, ready, back, exit }: {
  app: Runtime; order: StoredWorkOrder; unit: Unit; contractor: Contractor; ready: boolean;
  back: () => void; exit: () => void;
}) {
  const key = 'mail:' + JSON.stringify([order.inspectionId, contractor.contractorId]);
  const mail = emailApi(settings, key, randomUUID);
  const retakeUrls = useRef(new Set<string>()).current;
  const [initial, setInitial] = useState<{ orderId: string; draft?: EmailDraftState; photos: EmailPhotoAttachment[] }>();
  const [issue, setIssue] = useState('');
  const online = app.online && ready;
  useEffect(() => () => { retakeUrls.forEach(releasePreview); retakeUrls.clear(); }, [retakeUrls]);
  useEffect(() => {
    let active = true;
    const urls = new Set<string>();
    setInitial(undefined);
    setIssue('');
    async function load() {
      const draft: EmailDraftState | undefined = JSON.parse(settings.getItem(key) ?? 'null') ?? undefined;
      if (draft && (draft.inspectionId !== order.inspectionId || draft.unitId !== unit.unitId ||
          draft.contractor.contractorId !== contractor.contractorId)) throw new Error();
      if (draft) draft.workOrderId = order.workOrderId;
      const visit = await app.repo.getInspection(order.inspectionId);
      const kind = visit?.kind ?? (unit.moveOutDate ? 'move_out' : 'move_in');
      const photos: EmailPhotoAttachment[] = [];
      for (const file of await app.repo.listMedia(order.inspectionId)) {
        if (file.deleted || file.mediaKind !== 'photo' || !file.observationDate || file.owner.unitId !== unit.unitId ||
            file.owner.tenancyId !== order.tenancyId) continue;
        const matched = order.lines
          .filter(l => l.mediaIds.includes(file.mediaId) && file.itemIds.includes(l.itemId))
          .map(l => l.itemId);
        if (!matched.length || (draft && !draft.attachments.some(a => a.mediaId === file.mediaId))) continue;
        const photo: Photo = {
          kind, owner: file.owner, itemId: matched[0], mediaId: file.mediaId, room: file.room,
          contentType: file.contentType, observationDate: file.observationDate, checksum: file.checksum,
          sizeBytes: file.sizeBytes, capturedAt: file.capturedAt, upload: file.uploadState,
        };
        if (file.cachedLocally) {
          try {
            const uri = await previewUri(photo);
            releasePreview(uri);
          } catch {
            const bytes = await app.repo.readMediaBytes(file.mediaId);
            if (bytes) await storePhoto(photo, Uint8Array.from(bytes).buffer);
          }
        }
        const item = await attachment(photo, urls, matched);
        const previous = draft?.attachments.find(a => a.mediaId === file.mediaId);
        photos.push({ ...item, clear: previous?.clear ?? item.clear });
      }
      for (const file of draft?.attachments ?? []) {
        if (photos.some(p => p.mediaId === file.mediaId)) continue;
        const source = JSON.parse(settings.getItem('retake:' + file.mediaId) ?? 'null') as Photo | null;
        if (!source || source.owner.inspectionId !== order.inspectionId) throw new Error();
        photos.push({ ...file, previewUri: (await attachment(source, urls, file.itemIds)).previewUri });
      }
      if (active) setInitial({ orderId: order.workOrderId, draft, photos });
      else urls.forEach(releasePreview);
    }
    load().catch(() => { if (active) setIssue('Could not recover the saved draft or its photos.'); });
    return () => { active = false; urls.forEach(releasePreview); };
  }, [key, order.workOrderId, order.inspectionId, order.tenancyId, order.lines, unit.unitId, unit.moveOutDate, contractor.contractorId, app.repo]);
  function remember(draft: EmailDraftState) {
    try {
      settings.setItem(key, JSON.stringify({ ...draft,
        attachments: draft.attachments.map(({ previewUri, ...file }) => file) }));
    } catch { setIssue('Check device storage before leaving this draft.'); }
  }
  if (!initial || initial.orderId !== order.workOrderId) return <Panel title="Email" back={back}><Text>{issue || 'Preparing email…'}</Text></Panel>;
  return <>
    {!!issue && <Text style={ui.warning}>{issue}</Text>}
    <Email key={order.workOrderId} workOrder={order} contractor={contractor}
      unitLabel={unit.building + ' · ' + unit.unit} initialDraft={initial.draft} initialAttachments={initial.photos}
      online={online} savedState={!ready ? 'Order or contact pending sync' : 'Save before AI or Send'}
      onDraftChange={remember} onBack={back}
      onSaveDraft={async (draft, operationId) => {
        remember(draft);
        await app.repo.saveEmailDraft({
          draftId: draft.draftId ?? 'draft-' + operationId, unitId: unit.unitId, workOrderId: order.workOrderId,
          contractorId: contractor.contractorId, subject: draft.subject, body: draft.body,
          recipient: draft.recipientEmail, attachmentMediaIds: draft.attachments.map(a => a.mediaId),
        });
        if (online) return mail.save(draft, operationId);
      }}
      onRetakePhoto={async line => {
        if (!online) throw new Error('Reconnect and sync before uploading a replacement.');
        const visit = await app.repo.getInspection(order.inspectionId);
        if (!visit || !order.lines.some(l => l.itemId === line.itemId && l.room === line.room)) throw new Error('Check order.');
        const day = visit.kind === 'move_out' ? unit.moveOutDate : unit.moveInDate;
        if (!day) throw new Error('Check the inspection date.');
        const photo = await pickPhoto({
          owner: { unitId: unit.unitId, tenancyId: order.tenancyId, inspectionId: order.inspectionId },
          itemId: line.itemId, room: line.room, kind: visit.kind, observationDate: day,
        });
        if (!photo) return null;
        const verified = await uploadPhoto(photo, new AbortController().signal, () => {}, () => {});
        settings.setItem('retake:' + verified.mediaId, JSON.stringify(verified));
        return attachment(verified, retakeUrls);
      }}
      onRequestAiDraft={mail.suggest} onSend={mail.send} onReconcileSend={mail.reconcile}
      onSent={() => { void app.sync().catch(() => {}); exit(); }} />
  </>;
}
