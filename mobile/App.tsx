import React, { useEffect, useRef, useState } from 'react';
import { BackHandler, FlatList, Image, Linking, Pressable, ScrollView, StatusBar, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import Feather from '@expo/vector-icons/Feather';
import {
  Action, ContactPanel, Directory, ReplyPanel, Route, Runtime, SyncPanel, UnitPanel, pickPhoto, useBack, usePhone,
} from './Workspace';
import { Visit, VisitState, finishVisit, persistVisit, rememberVisit, reportKey, selectionKey, stageKey, syncEvidenceStatus } from './workflow';
import type { StoredUnit } from './storage';
import { settings } from './native';
import Voice from './Voice';
import Repairs from './Repairs';
import { loadRoomAIState, repairSuggestionsForP1 } from './voiceModel';
import {
  InspectionError, InspectionUnit, LocalDraft, SaveState, Task, Unit, apiOrigin,
  createReport, reportBlocker, shortDate,
} from './data';
import { CaptureStep, ManualItem } from './Inspection';
import { Photo, previewUri, releasePreview } from './media';
import Review from './Review';
import { buildReviewModel, setReviewRating, setReviewNote, markReviewNotInspected } from './review';
import { ink, line, muted, teal, ui } from './theme';
import Inbox from './Inbox';
import { Filters, InboxSection, allWork, toggleCategory, urgency, urgencyOrder, workQueue, workTypes } from './work';

const tabs = { Home: 'home', Search: 'search', Contractors: 'users', Inbox: 'inbox' } as const;
type Tab = keyof typeof tabs;
const headings = { Home: 'Work queue', Search: 'Apartments', Contractors: 'Contractors', Inbox: 'Inbox' };

function FilterRow({ reset, options, selection, change }: {
  reset: string; options: readonly string[]; selection: string[]; change: (next: string[]) => void;
}) {
  return <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 7 }}>
    {[reset, ...options].map(name => {
      const active = name === reset ? !selection.length : selection.includes(name);
      return <Pressable key={name} accessibilityRole="checkbox" accessibilityLabel={name}
        accessibilityState={{ checked: active }}
        style={[ui.pill, ui.row, { gap: 5 }, active && { backgroundColor: teal }]}
        onPress={() => change(name === reset ? [] : toggleCategory(selection, name))}>
        {active && <Feather name="check" size={14} color="white" />}
        <Text style={{ color: active ? 'white' : ink, fontWeight: '600' }}>{name}</Text>
      </Pressable>;
    })}
  </ScrollView>;
}

function UnitCard({ unit, task, more, open, asOf }: {
  unit: Unit; task?: Task; more?: number; open: () => void; asOf: string;
}) {
  const urgent = task && urgency(task, asOf) === 'Unsafe';
  const tone = urgent ? '#af3426' : teal;
  return <Pressable accessibilityRole="button" onPress={open}
    style={({ pressed }) => [ui.card, pressed && { backgroundColor: '#eaf4ef' }]}>
    {task && <View style={ui.between}>
      <Text style={[ui.kicker, { color: tone }]}>
        {urgent ? 'UNSAFE · ' : ''}{task.kind.toUpperCase()}
      </Text>
      <Text style={ui.caption}>{!task.due ? 'No due date' : task.due === asOf ? 'Due today'
        : (task.due < asOf ? 'Overdue · ' : '') + shortDate(task.due)}</Text>
    </View>}
    <View style={ui.between}>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={ui.heading}>{unit.building} · {unit.unit}</Text>
        <Text style={ui.caption}>{task?.description ?? unit.stage}</Text>
        {!!more && <Text style={[ui.caption, { color: teal }]}>+{more} more matching</Text>}
      </View>
      <Feather name="chevron-right" size={19} color={muted} />
    </View>
  </Pressable>;
}

function ReviewPhoto({ photo }: { photo: Photo }) {
  const [uri, setUri] = useState<string>();
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let active = true;
    let source: string | undefined;
    previewUri(photo).then(value => {
      if (!active) return releasePreview(value);
      source = value;
      setUri(value);
    }).catch(() => { if (active) setMissing(true); });
    return () => { active = false; if (source) releasePreview(source); };
  }, [photo]);
  const side = photo.kind === 'move_in' ? 'Move-in' : 'Move-out';
  return <View style={{ flex: 1, gap: 4 }}>
    <Text style={ui.caption}>{side} · {photo.observationDate}</Text>
    {uri && !missing && <Image source={{ uri }} accessibilityLabel={side + ' photo from ' + photo.observationDate}
      style={{ width: '100%', aspectRatio: 1.25, borderRadius: 8 }} resizeMode="contain"
      onError={() => setMissing(true)} />}
    <Text style={ui.caption}>{missing ? 'Local photo unavailable'
      : photo.upload === 'verified' ? 'Uploaded' : 'On device · Upload in Capture'}</Text>
  </View>;
}

function ReportScreen({ unit, detail, draft, state, back, exit }: {
  unit: Unit; detail?: InspectionUnit; draft: LocalDraft; state: SaveState; back: () => void; exit: () => void;
}) {
  const [report, setReport] = useState<Awaited<ReturnType<typeof createReport>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { summary } = buildReviewModel(draft);
  const { worse, better, same, uncomparable } = summary.counts;
  const localPhotos = draft.photos?.some(photo => photo.upload !== 'verified');
  const blocker = reportBlocker(draft) ?? (!detail ? 'Connect to the server to generate a report.' : null);

  useEffect(() => {
    const handler = BackHandler.addEventListener('hardwareBackPress', () => { back(); return true; });
    return () => handler.remove();
  }, [back]);

  async function generate() {
    if (!detail || busy || blocker) return;
    setBusy(true);
    setError('');
    try {
      const result = await createReport(detail, draft, state);
      setReport(result);
      settings.setItem(reportKey(draft.inspectionId), result.url);
    } catch (err) {
      setError(err instanceof InspectionError ? err.message : 'Could not generate the report. Retry from Review.');
    } finally {
      setBusy(false);
    }
  }

  return <>
    <View style={ui.header}>
      <Pressable accessibilityRole="button" onPress={back} style={[ui.row, { minHeight: 44 }]}>
        <Feather name="arrow-left" color={teal} size={18} />
        <Text style={ui.actionText}>Back to Review</Text>
      </Pressable>
      <Text style={ui.kicker}>MOVE-OUT · {unit.moveOutDate}</Text>
      <Text accessibilityRole="header" style={ui.title}>Inspection report</Text>
      <Text style={ui.body}>{unit.building} · Unit {unit.unit} · Saved revision {state.revision}</Text>
    </View>
    <ScrollView contentContainerStyle={ui.list}>
      <View style={ui.card}>
        <Text style={ui.heading}>{summary.totalItems} rated · {summary.changedCount} changes</Text>
        <Text style={ui.body}>{worse} declined · {better} improved</Text>
        <Text style={ui.body}>{same} unchanged · {uncomparable} can’t compare</Text>
      </View>
      <View style={ui.card}>
        <Text style={ui.heading}>Portable HTML report</Text>
        <Text style={ui.body}>Save the comparison, final labels and uploaded photos in one file. This leaves the inspection open.</Text>
        {localPhotos && !report && <Text style={ui.warning}>
          Some photos are only on this device. Return to Capture to upload them, or generate the report without them.
        </Text>}
        {blocker && <Text style={ui.warning}>{blocker}</Text>}
        {error && <Text accessibilityRole="alert" style={ui.warning}>{error}</Text>}
        {report && <Text accessibilityLiveRegion="polite" style={ui.body}>Report ready · {report.pairs} items with paired photos</Text>}
        <Pressable accessibilityRole="button" disabled={busy || !!blocker}
          accessibilityState={{ disabled: busy || !!blocker, busy }}
          style={[ui.action, (busy || !!blocker) && { opacity: 0.5 }]}
          onPress={report ? () => Linking.openURL(report.url).catch(() => setError('Download unavailable. Try again.')) : generate}>
          <Feather name={report ? 'download' : 'file-text'} size={18} color="white" />
          <Text style={[ui.actionText, { color: 'white' }]}>{report ? 'Download report' : busy ? 'Generating…' : 'Generate report'}</Text>
        </Pressable>
      </View>
      <Pressable accessibilityRole="button" onPress={exit} style={[ui.action, { backgroundColor: 'transparent' }]}>
        <Text style={ui.actionText}>Return to apartment</Text>
      </Pressable>
    </ScrollView>
  </>;
}

function InspectionFlow({ app, unit, initial, exit, contact }: {
  app: Runtime; unit: StoredUnit; initial: VisitState; exit: () => void; contact: () => void;
}) {
  const [draft, setDraft] = useState(initial.draft);
  const [saved, setSaved] = useState(initial.saved);
  const [selection, setSelection] = useState(initial.selection);
  const [page, setPage] = useState<'inspection' | 'report' | 'repairs' | 'room'>(
    initial.repairs ? 'repairs' : 'inspection');
  const [focus, setFocus] = useState<string>();
  const [room, setRoom] = useState('');
  const [issue, setIssue] = useState('');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(initial.saved.dirty);
  const [saveFailed, setFailed] = useState(false);
  const current = useRef(draft);
  const writes = useRef(Promise.resolve());
  const failed = useRef(false);
  const mounted = useRef(true);
  const busy = useRef(false);
  const id = draft.inspectionId;
  const moveOut = draft.kind === 'move_out';
  const online = app.online;
  const detail = { ...unit, tenancyId: saved.tenancyId, baselineId: saved.baselineId ?? undefined };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (app.status.syncing || (page === 'inspection' && draft.step === 'review')) return;
    let active = true;
    const base = current.current;
    syncEvidenceStatus(app.repo, base).then(refreshed => {
      if (!active || !mounted.current || current.current !== base || refreshed === base) return;
      current.current = refreshed;
      setDraft(refreshed);
      rememberVisit(settings, refreshed);
    }).catch(() => {});
    return () => { active = false; };
  }, [app.repo, app.status.syncing, app.status.pendingCount, page, draft.step]);

  function change(next: Visit) {
    const last = current.current;
    if (last.inspectionId !== next.inspectionId || next.unitId !== unit.unitId || !mounted.current) return false;
    if (next === last && !failed.current) return true;
    current.current = next;
    setDraft(next);
    setIssue('');
    try { rememberVisit(settings, next); }
    catch {
      setFailed(true);
      failed.current = true;
      return false;
    }
    if (!failed.current && last.step === next.step && last.room === next.room &&
        last.skippedAI === next.skippedAI && last.observations === next.observations &&
        last.photos === next.photos && last.voices === next.voices) return true;
    setDirty(true);
    writes.current = writes.current.then(async () => {
      try {
        const updated = await persistVisit(app, unit, next);
        failed.current = false;
        if (mounted.current) { setFailed(false); setSaved(updated); }
      } catch {
        failed.current = true;
        if (mounted.current) setFailed(true);
      }
    });
    return true;
  }

  async function flush(next: Visit, remote: boolean) {
    await writes.current;
    if (failed.current || current.current !== next) throw new Error('Check the latest edits and retry saving.');
    if (remote) await app.sync();
    const record = await app.repo.getInspection(id);
    if (!mounted.current || !record || next !== current.current ||
        record.observations.some(row => {
          const local = next.observations.find(o => o.itemId === row.itemId);
          return !local || local.state !== row.state || local.note !== row.note || local.rating !== row.rating ||
            local.finalLabel !== row.finalLabel || JSON.stringify(local.mediaIds) !== JSON.stringify(row.mediaIds);
        })) throw new Error('The draft changed. Reopen the inspection before continuing.');
    setSaved(record);
    setDirty(record.dirty);
    if (remote && (record.dirty || !record.revision)) {
      throw new Error('Saved locally. Check sync before using the server.');
    }
    return record;
  }

  async function syncDraft(next: Visit) {
    const record = await flush(next, true);
    return { revision: record.revision };
  }

  function run(job: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setIssue('');
    job().catch(err => {
      if (mounted.current) setIssue(err instanceof Error && err.message.startsWith('Saved locally')
        ? err.message : 'Check the latest edits and retry. Your draft stays on this device.');
    }).finally(() => { busy.current = false; if (mounted.current) setSaving(false); });
  }

  async function refreshEvidence() {
    const base = current.current;
    const refreshed = await syncEvidenceStatus(app.repo, base);
    if (mounted.current && current.current === base && refreshed !== base) {
      current.current = refreshed;
      setDraft(refreshed);
      rememberVisit(settings, refreshed);
    }
    return refreshed;
  }

  function save(next: Visit = current.current) {
    run(async () => { await flush(next, false); if (online) await app.sync(); exit(); });
  }

  async function advance(next: Visit) {
    if (!next.observations.every(o => o.state === 'rated')) throw new Error('Rate every item first.');
    await flush(next, false);
    await refreshEvidence();
    settings.setItem(stageKey(id), 'yes');
    setPage('repairs');
  }

  function backToReview() {
    settings.setItem(stageKey(id), 'no');
    setPage('inspection');
  }

  function retake(itemId: string) {
    const item = draft.items.find(i => i.itemId === itemId);
    if (!item) return;
    setFocus(itemId);
    change({ ...draft, step: 'capture', room: item.room });
    setPage('inspection');
  }

  const voice = (name: string) => <Voice key={name} unit={detail} room={name} draft={draft} change={change}
    online={online} saveFailed={saveFailed} serverRevision={dirty ? 0 : saved.revision}
    storage={settings} syncDraft={syncDraft} apiBaseUrl={apiOrigin()} onRequestPhotoRetake={retake}
    onSkipAI={!moveOut ? () => change({ ...current.current, skippedAI: true, step: 'review' }) : undefined} />;
  const rooms = [...new Set(draft.items.map(item => item.room))];

  useBack(() => {
    if (page !== 'inspection') backToReview();
    else if (draft.step === 'review') change({ ...draft, step: 'capture' });
    else save();
  });
  if (page === 'report' && moveOut && saved.baselineId) {
    return <ReportScreen unit={unit} draft={draft as LocalDraft} state={saved}
      detail={online ? { ...detail, items: draft.items, inspectionId: id,
        baselineId: saved.baselineId, inspectionKind: 'move_out' } : undefined} back={backToReview} exit={exit} />;
  }
  if (page === 'repairs') {
    const suggestions = dirty ? [] : repairSuggestionsForP1(loadRoomAIState(id, settings), draft, saved.revision);
    return <Repairs draft={draft} unit={unit} online={online} revision={saved.revision || saved.localRevision}
      savedState={dirty ? 'Saved locally' : 'Saved'} suggestions={suggestions}
      completionDate={app.snapshot.portfolio.units.find(u => u.unitId === unit.unitId)?.localDay}
      initialSelectedItemIds={selection?.selectedItemIds} initialItemActions={selection?.itemActions}
      initialManualDirty={selection?.manualDirty} initialSuggestionItemIds={selection?.suggestionItemIds}
      onSelectionChange={value => { setSelection(value); settings.setItem(selectionKey(id), JSON.stringify(value)); }}
      onBack={backToReview} onSaveDraft={() => save()}
      onFinish={async request => {
        await flush(current.current, false);
        const receipt = await finishVisit(app.repo, current.current, request);
        settings.setItem(stageKey(id), 'no');
        return receipt;
      }}
      onComplete={result => {
        void app.session.refresh(false).then(() => app.sync()).catch(() => {});
        if (result.workOrderId) contact();
        else exit();
      }} />;
  }
  if (page === 'room') return <>
    <View style={ui.header}><Action label="Back to Review" run={backToReview} />
      <Text style={ui.heading}>Room evidence</Text></View>
    <ScrollView contentContainerStyle={ui.list}>
      <View style={[ui.row, { flexWrap: 'wrap' }]}>{rooms.map(name =>
        <Action key={name} label={name} run={() => setRoom(name)} />)}</View>
      {!!room && voice(room)}
    </ScrollView>
  </>;

  const status = saving ? 'Saving…' : !online ? 'Offline · Local draft'
    : dirty ? 'Online · Save draft to sync' : 'Online';
  const bar = <View style={[ui.syncBar, { flexWrap: 'wrap' }]}>
    <Text accessibilityLiveRegion="polite" style={[ui.caption, issue && ui.warning]}>{issue || status}</Text>
    {saveFailed && <Action label="Retry local save" run={() => change(draft)} />}
    {draft.step === 'review' && <>
      {moveOut && <Action label="Report" disabled={!online || saving || !draft.observations.every(o => o.state === 'rated')}
        run={() => run(async () => { await flush(current.current, true); await refreshEvidence(); setPage('report'); })} />}
      {!draft.skippedAI && <Action label="Room AI" run={() => { void refreshEvidence(); setRoom(draft.room ?? rooms[0]); setPage('room'); }} />}
    </>}
  </View>;

  if (!moveOut) {
    const review = draft.step === 'review';
    const ready = draft.observations.every(row => row.state === 'rated');
    const back = () => review ? change({ ...draft, step: 'capture' }) :
      draft.room ? change({ ...draft, room: null }) : save();
    return <>{bar}
      <View style={ui.header}>
        <View style={ui.between}><Action label="Back" run={back} /><Action label="Save draft" run={() => save()} /></View>
        <Text style={ui.kicker}>MOVE-IN · {unit.building} · {unit.unit}</Text>
        <Text style={ui.heading}>{review ? 'Review move-in' : draft.room ?? 'Rooms'} · {draft.observations.filter(o => o.state === 'rated').length}/{draft.items.length} rated</Text>
      </View>
      <ScrollView contentContainerStyle={ui.list}>
        {rooms.filter(name => review || !draft.room || draft.room === name).map(name =>
          !review && !draft.room ? <Action key={name} label={name} run={() => change({ ...draft, room: name })} />
            : <View key={name} style={{ gap: 8 }}>
              <Text style={ui.heading}>{name}</Text>
              {!review && voice(name)}
              {draft.items.filter(i => i.room === name).map(item => {
                const itemId = item.itemId;
                const photo = draft.photos?.find(p => p.itemId === itemId);
                return <ManualItem key={itemId} moveIn item={item} current={draft.observations.find(o => o.itemId === itemId)!}
                  edit={value => change('rating' in value ? setReviewRating(draft, itemId, value.rating)
                    : 'note' in value ? setReviewNote(draft, itemId, value.note)
                    : markReviewNotInspected(draft, itemId))}>
                  {photo && <ReviewPhoto photo={photo} />}
                  {!review && <Action label={photo ? 'Retake photo' : 'Attach photo'} run={() => run(async () => {
                    const next = await pickPhoto({ kind: 'move_in', owner: { unitId: unit.unitId,
                      inspectionId: id, tenancyId: saved.tenancyId }, itemId, room: name, observationDate: unit.moveInDate });
                    if (!next || current.current !== draft) return;
                    change({ ...draft, photos: [...draft.photos?.filter(p => p !== photo) ?? [], next],
                      observations: draft.observations.map(row => row.itemId === itemId ? { ...row,
                        mediaIds: [...row.mediaIds.filter(k => k !== photo?.mediaId), next.mediaId] } : row) });
                  })} />}
                </ManualItem>;
              })}
            </View>)}
      </ScrollView>
      <Action primary label={review ? 'Save & Next' : 'Review move-in'} disabled={review && !ready}
        run={() => review ? run(() => advance(draft)) : change({ ...draft, step: 'review' })} />
    </>;
  }
  return <>{bar}
    {draft.step === 'capture' ? <CaptureStep unit={detail} draft={draft as LocalDraft} change={change}
      saveFailed={saveFailed} exit={() => save()} focusItem={focus} roomTools={draft.room && voice(draft.room)} />
      : <Review draft={draft} unit={unit} change={change} online={online} saveFailed={saveFailed}
        serverRevision={dirty ? null : saved.revision} suggestions={draft.suggestions}
        onSuggestionsChange={suggestions => change({ ...current.current, suggestions })}
        syncDraft={online ? syncDraft : undefined} apiBaseUrl={apiOrigin()}
        renderItemEvidence={itemId => {
          const photos = draft.photos?.filter(photo => photo.itemId === itemId);
          return photos?.length ? <View style={ui.row}>
            {photos.map(photo => <ReviewPhoto key={photo.mediaId} photo={photo} />)}
          </View> : null;
        }}
        onBack={() => change({ ...draft, step: 'capture' })} onSaveDraft={save} onAdvance={advance} />}
  </>;
}

function Workspace() {
  const [tab, setTab] = useState<Tab>('Home');
  const [route, navigate] = useState<Route>();
  const { runtime: app, failure, retry } = usePhone(navigate);
  const [filters, setFilters] = useState<Filters>(allWork);
  const [section, setSection] = useState<InboxSection>('Moves');
  const [query, setQuery] = useState('');
  const [tradeQuery, setTradeQuery] = useState('');
  if (failure || !app) return <View style={ui.header}>
    <Text style={ui.title}>Inspections</Text>
    <Text style={ui.body}>{failure ? 'Could not open local records. Check storage and settings.' : 'Opening local records…'}</Text>
    {failure && <Action label="Retry" run={retry} />}
  </View>;

  const { portfolio } = app.snapshot;
  const { units, asOf } = portfolio;
  const { status } = app;
  const search = tab === 'Search';
  const directory = tab === 'Contractors';
  const results = units.filter(u => query.toLowerCase().trim().split(/\s+/).every(word =>
    (u.building + ' ' + u.unit).toLowerCase().includes(word)));
  const queue = tab === 'Home' ? workQueue(units, asOf, filters) : [];
  const hasFilters = filters.types.length + filters.urgency.length > 0;
  const open = (unit: Unit) => navigate({ screen: 'unit', unitId: unit.unitId });
  if (route?.screen === 'sync') return <SyncPanel app={app} back={() => navigate(undefined)} />;
  if (route?.screen === 'visit') {
    const { unit, state } = route;
    return <InspectionFlow app={app} key={state.draft.inspectionId} unit={unit} initial={state}
      exit={() => open(unit)} contact={() => navigate({ screen: 'picker',
        unitId: unit.unitId, inspectionId: state.draft.inspectionId })} />;
  }
  if (route?.screen === 'thread') return <ReplyPanel app={app} route={route} back={() => navigate(undefined)} />;
  if (route) {
    const unit = units.find(u => u.unitId === route.unitId);
    if (!unit) return <Action label="Return to Home" run={() => navigate(undefined)} />;
    if (route.screen === 'unit') return <UnitPanel key={unit.unitId} app={app} unit={unit} navigate={navigate} />;
    return <ContactPanel app={app} route={route} unit={unit} navigate={navigate} />;
  }
  const source = !app.online ? 'Offline' : status.syncing ? 'Syncing…' :
    status.conflictCount ? 'Resolve conflict' : status.failedCount ? 'Sync failed' :
    status.lastSyncError ? 'Sync incomplete' : 'Online';
  return <>
    <View style={ui.header}>
      <View style={ui.between}>
        <View style={ui.row}><Feather name="layers" size={19} color={teal} />
          <Text style={ui.kicker}>INSPECTIONS</Text></View>
        <Pressable accessibilityRole="button" accessibilityLabel="Sync and reminders"
          onPress={() => navigate({ screen: 'sync' })} style={[ui.row, { minHeight: 44, flexShrink: 1 }]}>
          <Feather name={app.online ? 'refresh-cw' : 'wifi-off'} size={16} color={teal} />
          <Text style={[ui.caption, { flexShrink: 1 }]}>{source}{status.pendingCount ? ' · ' + status.pendingCount + ' pending' : ''}</Text>
        </Pressable>
      </View>
      {!directory && <Text style={ui.title}>{headings[tab]}</Text>}
      {search && <View style={[ui.row, ui.field]}>
        <Feather name="search" size={19} color={muted} />
        <TextInput value={query} placeholderTextColor={muted} onChangeText={setQuery}
          accessibilityLabel="Search apartments" placeholder="Building or unit number"
          style={{ flex: 1, minHeight: 48, color: ink, fontSize: 16 }} />
      </View>}
      {tab === 'Home' && <>
        <FilterRow reset="All types" options={workTypes} selection={filters.types}
          change={types => setFilters(current => ({ ...current, types }))} />
        <FilterRow reset="Any urgency" options={urgencyOrder} selection={filters.urgency}
          change={priorities => setFilters(current => ({ ...current, urgency: priorities }))} />
        <View style={ui.between}>
          <Text style={ui.caption}>{queue.length} {queue.length === 1 ? 'apartment' : 'apartments'} with pending work</Text>
          {hasFilters && <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setFilters(allWork)}>
            <Text style={[ui.caption, { color: teal, fontWeight: '700' }]}>Clear filters</Text>
          </Pressable>}
        </View>
      </>}
      {search && <Text style={ui.caption}>{results.length} {results.length === 1 ? 'apartment' : 'apartments'}</Text>}
    </View>
    {tab === 'Inbox' ? <Inbox portfolio={portfolio} section={section} selectSection={setSection} open={open}
      markRead={entry => { void app.session.markRead(entry).catch(() => {}); }}
      openThread={(threadId, replyId, unit) => navigate({ screen: 'thread', unitId: unit.unitId, threadId, replyId })} />
      : directory ? <Directory app={app} query={tradeQuery} search={setTradeQuery} />
      : <FlatList<{ unit: Unit & { localDay?: string }; task?: Task; more?: number }> key={tab + JSON.stringify(filters)} contentContainerStyle={ui.list}
        keyboardShouldPersistTaps="handled" data={search ? results.map(unit => ({ unit })) : queue}
        keyExtractor={item => item.unit.unitId} ListEmptyComponent={<Text>No matching apartments</Text>}
        renderItem={({ item }) => <UnitCard {...item} asOf={item.unit.localDay ?? asOf} open={() => open(item.unit)} />} />}
    <View style={{ flexDirection: 'row', backgroundColor: 'white', borderTopWidth: 1, borderColor: line }}>
      {(Object.keys(tabs) as Tab[]).map(name => {
        const color = name === tab ? teal : muted;
        return <Pressable accessibilityRole="tab" accessibilityState={{ selected: tab === name }} key={name}
          style={ui.tab} onPress={() => setTab(name)}>
          <Feather name={tabs[name]} size={21} color={color} />
          <Text style={{ color, fontWeight: name === tab ? '700' : '500', fontSize: 12 }}>{name}</Text>
        </Pressable>;
      })}
    </View>
  </>;
}

export default function App() {
  return <SafeAreaProvider style={{ backgroundColor: '#e6eeeb' }}>
    <StatusBar barStyle="dark-content" />
    <SafeAreaView style={ui.screen}><Workspace /></SafeAreaView>
  </SafeAreaProvider>;
}
