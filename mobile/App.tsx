import React, { useEffect, useRef, useState } from 'react';
import { BackHandler, FlatList, Image, Linking, Platform, Pressable, ScrollView, StatusBar, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import Feather from '@expo/vector-icons/Feather';
import { randomUUID } from 'expo-crypto';
import {
  InspectionError, InspectionUnit, LocalDraft, Portfolio, SaveState, Task, Unit, apiOrigin, bundled,
  createReport, inspectionUnit, read, reportBlocker, saveInspection, shortDate,
} from './data';
import { CaptureStep, InspectionProps, InspectionRoute } from './Inspection';
import { Photo, previewUri, releasePreview } from './media';
import Review from './Review';
import { buildReviewModel } from './review';
import { ink, line, muted, teal, ui } from './theme';
import Apartment from './Apartment';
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

function useInspectionUnit(unit: Unit, draft: LocalDraft) {
  const [detail, setDetail] = useState<InspectionUnit>();
  const [issue, setIssue] = useState('');
  useEffect(() => {
    let sequence = 0;
    async function refresh() {
      const ticket = ++sequence;
      if (Platform.OS === 'web' && !navigator.onLine) {
        setDetail(undefined);
        return;
      }
      try {
        const data = await inspectionUnit(unit, draft);
        if (ticket === sequence) {
          setDetail(data);
          setIssue('');
        }
      } catch (error) {
        if (ticket === sequence) {
          setDetail(undefined);
          setIssue(error instanceof InspectionError && error.status === 409 ? error.message : '');
        }
      }
    }
    refresh();
    const timer = setInterval(refresh, 15000);
    if (Platform.OS === 'web') {
      window.addEventListener('online', refresh);
      window.addEventListener('offline', refresh);
    }
    return () => {
      ++sequence;
      clearInterval(timer);
      if (Platform.OS === 'web') {
        window.removeEventListener('online', refresh);
        window.removeEventListener('offline', refresh);
      }
    };
  }, [unit, draft.inspectionId]);
  return { detail, issue };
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
      setReport(await createReport(detail, draft, state));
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

function InspectionFlow({ unit, draft: initial, change: persist, saveFailed, exit }: InspectionProps) {
  // Keep M3's edit snapshot stable when only the network acknowledgement
  // changes. M1 stores both together so an interrupted PUT survives restart.
  const local: LocalDraft = initial;
  const session = useRef({ draft: local, server: local.server ?? { revision: 0 } }).current;
  const { draft, server } = session;
  const { detail, issue } = useInspectionUnit(unit, draft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState(false);
  const mounted = useRef(true);
  const inFlight = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function store() {
    const updated: LocalDraft = { ...session.draft, server: session.server };
    return persist(updated);
  }

  function change(next: LocalDraft) {
    const previous = session.draft;
    if (previous.observations !== next.observations || previous.step !== next.step || previous.photos !== next.photos) {
      session.server = { ...session.server, dirty: true };
    }
    session.draft = next;
    return store();
  }

  async function sync(next: LocalDraft) {
    if (!detail) throw new InspectionError('Connect to save Review on the server. You can still save a local draft.');
    if (inFlight.current) throw new InspectionError('A save is already in progress.');
    inFlight.current = true;
    setSaving(true);
    setError('');
    try {
      const revision = await saveInspection(detail, next, session.server, checkpoint => {
        if (!mounted.current) throw new InspectionError('Save interrupted.');
        session.server = next === session.draft ? checkpoint : { ...checkpoint, dirty: true };
        if (!store()) throw new InspectionError('Check device storage and retry the save.');
      }, randomUUID);
      if (!mounted.current || next !== session.draft) {
        throw new InspectionError('The draft changed while saving. Save again to include your latest edits.');
      }
      return { revision };
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  async function saveAndExit() {
    if (inFlight.current || !store() || saveFailed) return;
    try {
      if (detail) await sync(draft);
      if (mounted.current) exit();
    } catch (err) {
      if (mounted.current) setError(err instanceof InspectionError ? err.message : 'Save failed. Retry or keep a local copy.');
    }
  }

  if (report) return <ReportScreen unit={unit} detail={detail} draft={draft} state={server}
    back={() => setReport(false)} exit={exit} />;

  const ready = draft.step === 'review' && draft.observations.every(row => row.state === 'rated');
  const status = saving ? 'Saving to server…' : !detail ? 'Offline · Local draft'
    : ready ? 'Save & Next opens the inspection report' : 'Online · Save draft to sync';
  return <>
    {(error || issue || saving || ready || draft.step === 'capture') && <View style={ui.syncBar}>
      <Text accessibilityLiveRegion="polite" style={[ui.caption, { flex: 1 }, !!(error || issue) && ui.warning]}>
        {error || issue || status}
      </Text>
      {error && !saveFailed && <Pressable accessibilityRole="button" onPress={exit} style={{ justifyContent: 'center', minHeight: 44 }}>
        <Text style={ui.actionText}>Exit locally</Text>
      </Pressable>}
    </View>}
    {draft.step === 'capture' ? <CaptureStep unit={detail ?? unit} draft={draft} change={change}
      saveFailed={saveFailed} exit={saveAndExit} />
      : <Review unit={unit} draft={draft} change={change} online={!!detail} saveFailed={saveFailed}
        serverRevision={server.dirty || server.pending ? null : server.revision}
        suggestions={draft.suggestions} onSuggestionsChange={suggestions => change({ ...session.draft, suggestions })}
        syncDraft={sync} apiBaseUrl={apiOrigin()}
        renderItemEvidence={draft.photos?.length ? itemId => {
          const photos = draft.photos!.filter(photo => photo.itemId === itemId);
          return photos.length ? <View style={ui.row}>
            {photos.map(photo => <ReviewPhoto key={photo.mediaId} photo={photo} />)}
          </View> : null;
        } : undefined}
        onBack={() => change({ ...draft, step: 'capture' })}
        onSaveDraft={saveAndExit}
        onAdvance={async next => {
          if (next !== session.draft || inFlight.current) throw new InspectionError('Save your latest edits first.');
          if (session.server.dirty || !session.server.revision) await sync(next);
          setReport(true);
        }} />}
  </>;
}

function Workspace() {
  const [tab, setTab] = useState<Tab>('Home');
  const [selected, setSelected] = useState<Unit>();
  const [portfolio, setPortfolio] = useState(bundled);
  const [source, setSource] = useState('Sample data');
  const [filters, setFilters] = useState<Filters>(allWork);
  const [section, setSection] = useState<InboxSection>('Moves');
  const [query, setQuery] = useState('');
  const [tradeQuery, setTradeQuery] = useState('');

  useEffect(() => {
    read<Portfolio>('/portfolio').then(data => {
      if (data.version === 1) {
        setPortfolio(data);
        setSource('Demo API');
      }
    }).catch(() => setSource('Local demo'));
  }, []);

  const { units, contractors, asOf } = portfolio;
  const search = tab === 'Search';
  const directory = tab === 'Contractors';
  const needle = (directory ? tradeQuery : query).toLowerCase().trim();
  const matches = (value: string) => needle.split(/\s+/).every(word => value.toLowerCase().includes(word));
  const results = units.filter(u => matches(u.building + ' ' + u.unit));
  const queue = tab === 'Home' ? workQueue(units, asOf, filters) : [];
  const hasFilters = filters.types.length + filters.urgency.length > 0;

  if (selected) return <InspectionRoute.Provider value={InspectionFlow}>
    <Apartment key={selected.unitId} unit={selected} back={() => setSelected(undefined)} />
  </InspectionRoute.Provider>;

  return <>
    <View style={ui.header}>
      <View style={ui.between}>
        <View style={ui.row}>
          <Feather name="layers" size={19} color={teal}/>
          <Text style={ui.kicker}>INSPECTIONS</Text>
        </View>
        <Text style={ui.caption}>{source} · {shortDate(asOf)}</Text>
      </View>
      <Text style={ui.title}>{headings[tab]}</Text>
      {(search || directory) && <View style={[ui.row, ui.field]}>
        <Feather name="search" color={muted} size={19} />
        <TextInput value={directory ? tradeQuery : query} placeholderTextColor={muted}
          onChangeText={directory ? setTradeQuery : setQuery}
          accessibilityLabel={directory ? 'Search contractors' : 'Search apartments'}
          placeholder={directory ? 'Company or trade' : 'Building or unit number'}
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
      {search && <Text style={ui.caption}>{results.length} apartments</Text>}
    </View>
    {tab === 'Inbox' ? <Inbox portfolio={portfolio} section={section} selectSection={setSection} open={setSelected} />
      : directory ? <FlatList contentContainerStyle={ui.list} key="directory"
      data={contractors.filter(c => matches(c.name + ' ' + c.trade))}
      keyExtractor={item => item.contractorId} ListEmptyComponent={<Text>No contractors found</Text>}
      renderItem={({ item }) => <View style={ui.card}>
        <Text style={ui.kicker}>{item.trade.toUpperCase()}</Text>
        <Text style={ui.heading}>{item.name}</Text>
        <Text style={ui.caption}>{item.phone} · {item.email}</Text>
      </View>} />
      : <FlatList<{ unit: Unit; task?: Task; more?: number }> key={tab + JSON.stringify(filters)} contentContainerStyle={ui.list}
        keyboardShouldPersistTaps="handled" data={search ? results.map(unit => ({ unit })) : queue}
        keyExtractor={item => item.unit.unitId} ListEmptyComponent={<Text>No matching apartments</Text>}
        renderItem={({ item }) => <UnitCard {...item} asOf={asOf} open={() => setSelected(item.unit)} />} />}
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
