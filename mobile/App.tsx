import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler, FlatList, Image, Linking, Modal, Platform, Pressable, ScrollView,
  SectionList, StatusBar, StyleSheet, Text, TextInput, View, useWindowDimensions,
} from 'react-native';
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
import { fonts, initials, palette, shadowCard, shadowFrame, shadowHero, ui } from './theme';
import Apartment from './Apartment';
import Inbox from './Inbox';
import {
  Filters, InboxSection, allWork, inboxEntries, toggleCategory, urgency, urgencyOrder,
  workQueue, workTypes,
} from './work';

const tabs = { Home: 'home', Search: 'search', Contractors: 'users', Inbox: 'inbox' } as const;
type Tab = keyof typeof tabs;
const headings = { Home: 'Work queue', Search: 'Apartments', Contractors: 'Contractors', Inbox: 'Inbox' };

function FilterRow({ reset, options, selection, change }: {
  reset: string; options: readonly string[]; selection: string[]; change: (next: string[]) => void;
}) {
  return <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterScroll}>
    {[reset, ...options].map(name => {
      const active = name === reset ? !selection.length : selection.includes(name);
      return <Pressable
        key={name}
        accessibilityRole="checkbox"
        accessibilityLabel={name}
        accessibilityState={{ checked: active }}
        style={[styles.filterPill, active && styles.filterPillActive]}
        onPress={() => change(name === reset ? [] : toggleCategory(selection, name))}
      >
        <Text style={[styles.filterText, active && styles.filterTextActive]}>{name}</Text>
      </Pressable>;
    })}
  </ScrollView>;
}

/** Signature Midnight Titanium hero card (Chase Sapphire / Apple Card / Revolut Metal feel) on a bright canvas. */
function PortfolioHero({ units, asOf, selected, buildingCount, onToggle }: {
  units: Unit[];
  asOf: string;
  selected: string[];
  buildingCount: number;
  onToggle: (bucket: 'Unsafe' | 'Overdue' | 'Due today' | null) => void;
}) {
  const unsafe = workQueue(units, asOf, { types: [], urgency: ['Unsafe'] }).length;
  const overdue = workQueue(units, asOf, { types: [], urgency: ['Overdue'] }).length;
  const today = workQueue(units, asOf, { types: [], urgency: ['Due today'] }).length;
  const open = workQueue(units, asOf, allWork).length;
  const later = Math.max(0, open - unsafe - overdue - today);
  const urgentTotal = unsafe + overdue;
  const total = Math.max(open, 1);

  const stats: Array<{
    key: 'Unsafe' | 'Overdue' | 'Due today';
    label: string;
    count: number;
    dot: string;
  }> = [
    { key: 'Unsafe', label: 'Unsafe', count: unsafe, dot: '#e87a8c' },
    { key: 'Overdue', label: 'Overdue', count: overdue, dot: '#e0a569' },
    { key: 'Due today', label: 'Today', count: today, dot: '#8ba8d4' },
  ];

  return <View style={styles.heroCard}>
    <View style={styles.heroGlow} pointerEvents="none" />
    <View style={ui.between}>
      <Text style={[styles.heroKicker, ui.num]}>
        {buildingCount} {buildingCount === 1 ? 'BUILDING' : 'BUILDINGS'} · {units.length} UNITS
      </Text>
      {selected.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`All open: ${open}`}
          onPress={() => onToggle(null)}
          style={styles.heroResetPill}
        >
          <Feather name="x" size={11} color="#ffffff" />
          <Text style={styles.heroResetText}>All open</Text>
        </Pressable>
      ) : (
        <View style={styles.heroMetaPill}>
          <Text style={[styles.heroMetaPillText, ui.num]}>{urgentTotal} urgent</Text>
        </View>
      )}
    </View>

    <View style={styles.heroFigureRow}>
      <Text style={[styles.heroFigure, ui.num]}>{open}</Text>
      <Text style={styles.heroFigureLabel}>open apartments</Text>
    </View>

    <View style={styles.heroBarTrack}>
      {unsafe > 0 && <View style={[styles.heroBarSeg, { flex: unsafe / total, backgroundColor: '#e87a8c' }]} />}
      {overdue > 0 && <View style={[styles.heroBarSeg, { flex: overdue / total, backgroundColor: '#e0a569' }]} />}
      {today > 0 && <View style={[styles.heroBarSeg, { flex: today / total, backgroundColor: '#8ba8d4' }]} />}
      {later > 0 && <View style={[styles.heroBarSeg, { flex: later / total, backgroundColor: 'rgba(255,255,255,0.2)' }]} />}
    </View>

    <View style={styles.heroStatRow}>
      {stats.map((stat, idx) => {
        const active = selected.includes(stat.key);
        return <React.Fragment key={stat.key}>
          {idx > 0 && <View style={styles.heroStatDivider} />}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${stat.label}: ${stat.count}`}
            accessibilityState={{ selected: active }}
            onPress={() => onToggle(stat.key)}
            style={({ pressed }) => [
              styles.heroStatBtn,
              active && styles.heroStatBtnActive,
              pressed && { opacity: 0.85 },
            ]}
          >
            <View style={styles.heroStatLabelRow}>
              <View style={[styles.heroStatDot, { backgroundColor: stat.dot }]} />
              <Text style={[styles.heroStatLabel, active && { color: '#ffffff' }]}>{stat.label}</Text>
            </View>
            <Text style={[styles.heroStatValue, ui.num]}>{stat.count}</Text>
          </Pressable>
        </React.Fragment>;
      })}
    </View>
  </View>;
}

/** Horizontal Airbnb / App Store-inspired spotlight cards for the highest-priority apartments. */
function PrioritySpotlight({ items, asOf, onOpen }: {
  items: Array<{ unit: Unit; task?: Task; more?: number }>;
  asOf: string;
  onOpen: (unit: Unit) => void;
}) {
  if (items.length < 2) return null;
  return <View style={styles.spotlightSection}>
    <View style={styles.spotlightHeader}>
      <Text style={styles.spotlightTitle}>Priority now</Text>
      <Text style={[styles.spotlightCount, ui.num]}>{items.length}</Text>
    </View>
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.spotlightBleed}
      contentContainerStyle={styles.spotlightScroll}
      decelerationRate="fast"
      snapToInterval={252}
    >
      {items.map(({ unit, task, more }) => {
        const level = task ? urgency(task, asOf) : null;
        const isUnsafe = level === 'Unsafe';
        const isOverdue = level === 'Overdue';
        const isToday = level === 'Due today';
        const topBg = isUnsafe ? palette.dangerSoft
          : isOverdue ? palette.warningSoft
            : isToday ? palette.infoSoft
              : palette.surfaceSubtle;
        const badgeFg = isUnsafe ? palette.danger
          : isOverdue ? palette.warning
            : isToday ? palette.info
              : palette.body;
        const dotColor = isUnsafe ? palette.dangerSolid
          : isOverdue ? palette.warningSolid
            : isToday ? palette.infoSolid
              : palette.mutedSoft;
        const badgeLabel = isUnsafe ? 'Unsafe'
          : isOverdue ? 'Overdue'
            : isToday ? 'Due today'
              : (task?.kind ?? unit.stage);
        const dueText = task
          ? (!task.due ? 'No date' : task.due === asOf ? 'Today' : shortDate(task.due))
          : '';
        return <Pressable
          key={unit.unitId}
          accessibilityRole="button"
          accessibilityLabel={`${unit.building} ${unit.unit}, ${badgeLabel}`}
          onPress={() => onOpen(unit)}
          style={({ pressed }) => [
            styles.spotCard,
            pressed && { transform: [{ scale: 0.985 }], opacity: 0.94 },
          ]}
        >
          <View style={[styles.spotTop, { backgroundColor: topBg }]}>
            <View style={styles.spotBadge}>
              <View style={[styles.spotDot, { backgroundColor: dotColor }]} />
              <Text style={[styles.spotBadgeText, { color: badgeFg }]}>{badgeLabel}</Text>
            </View>
            <Text style={[styles.spotDate, ui.num, { color: isUnsafe ? palette.danger : isOverdue ? palette.warning : palette.muted }]}>
              {dueText}
            </Text>
          </View>
          <View style={styles.spotBody}>
            <View style={styles.spotUnitBlock}>
              <Text style={styles.spotBuilding} numberOfLines={1}>{unit.building}</Text>
              <Text style={[styles.spotUnit, ui.num]}>Unit {unit.unit}</Text>
            </View>
            <Text style={styles.spotDesc} numberOfLines={2}>
              {task?.description ?? unit.stage}
            </Text>
          </View>
          <View style={styles.spotFooter}>
            <Text style={styles.spotMeta} numberOfLines={1}>
              {task ? task.kind : unit.stage}{more ? ` · +${more} more` : ''}
            </Text>
            <View style={styles.spotArrow}>
              <Feather name="arrow-up-right" size={14} color="#ffffff" />
            </View>
          </View>
        </Pressable>;
      })}
    </ScrollView>
  </View>;
}

/** Revolut / Apple Wallet / Inbox-style apartment alert row — crisp unit badge with corner dot, zero icon clutter. */
function UnitRow({ unit, task, more, open, asOf }: {
  unit: Unit; task?: Task; more?: number; open: () => void; asOf: string;
}) {
  const level = task ? urgency(task, asOf) : null;
  const isUnsafe = level === 'Unsafe';
  const isOverdue = level === 'Overdue';
  const isToday = level === 'Due today';
  const isPendingContact = task?.status === 'Pending contractor contact';
  const dueText = task
    ? (!task.due ? 'No date' : task.due === asOf ? 'Today' : shortDate(task.due))
    : '';
  const badgeBg = isUnsafe ? palette.dangerSoft
    : isOverdue ? palette.warningSoft
      : isToday ? palette.infoSoft
        : palette.surfaceSubtle;
  const badgeFg = isUnsafe ? palette.danger
    : isOverdue ? palette.warning
      : isToday ? palette.info
        : palette.ink;
  const dotColor = isUnsafe ? palette.dangerSolid
    : isOverdue ? palette.warningSolid
      : isToday ? palette.infoSolid
        : null;

  return <Pressable
    accessibilityRole="button"
    onPress={open}
    style={({ pressed }) => [
      styles.unitRow,
      pressed && { backgroundColor: palette.surfacePressed },
    ]}
  >
    <View style={styles.unitBadgeWrap}>
      <View style={[styles.unitBadge, { backgroundColor: badgeBg }]}>
        <Text
          style={[styles.unitBadgeText, ui.num, { color: badgeFg }]}
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.72}
        >
          {unit.unit}
        </Text>
      </View>
      {dotColor && <View style={[styles.unitCornerDot, { backgroundColor: dotColor }]} />}
    </View>

    <View style={styles.unitRowBody}>
      <View style={ui.between}>
        <Text style={styles.unitRowTitle} numberOfLines={1}>{unit.building}</Text>
        {isUnsafe ? (
          <View style={styles.unsafePill}>
            <Text style={styles.unsafePillText}>Unsafe</Text>
          </View>
        ) : (
          <Text style={[
            styles.unitRowDate,
            ui.num,
            isOverdue && { color: palette.warning, fontWeight: '600' },
            isToday && { color: palette.info, fontWeight: '600' },
          ]}>
            {dueText}
          </Text>
        )}
      </View>
      <Text style={styles.unitRowDesc} numberOfLines={1}>
        {task?.description ?? unit.stage}
      </Text>
      <View style={styles.unitMetaRow}>
        <View style={styles.kindChip}>
          <Text style={styles.kindChipText}>{task ? task.kind : unit.stage}</Text>
        </View>
        {isPendingContact && (
          <Text style={styles.pendingContactText} numberOfLines={1}>Pending contact</Text>
        )}
        {!!more && (
          <Text style={[styles.moreTasksText, ui.num]}>+{more} more</Text>
        )}
      </View>
    </View>

    <Feather name="chevron-right" size={15} color={palette.lineStrong} />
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
  }, [photo.mediaId]);
  const side = photo.kind === 'move_in' ? 'Move-in' : 'Move-out';
  return <View style={styles.photoCard}>
    <View style={styles.photoFrame}>
      {uri && !missing ? (
        <Image
          source={{ uri }}
          accessibilityLabel={side + ' photo from ' + photo.observationDate}
          style={styles.photoImg}
          resizeMode="cover"
          onError={() => setMissing(true)}
        />
      ) : (
        <View style={styles.photoPlaceholder}>
          <Feather name="image" size={16} color={palette.mutedSoft} />
        </View>
      )}
    </View>
    <Text style={[ui.caption, ui.num]} numberOfLines={1}>
      {side} · {missing ? 'Unavailable' : photo.upload === 'verified' ? 'Uploaded' : 'On device'}
    </Text>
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
  const total = Math.max(1, worse + better + same + uncomparable);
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
      <Pressable accessibilityRole="button" onPress={back} style={[ui.row, { minHeight: 40, gap: 6 }]}>
        <Feather name="arrow-left" color={palette.ink} size={18} />
        <Text style={{ fontSize: 14.5, fontWeight: '600', color: palette.ink }}>Back to Review</Text>
      </Pressable>
    </View>
    <ScrollView contentContainerStyle={ui.list}>
      <View style={styles.reportHero}>
        <View style={styles.reportHeroGlow} pointerEvents="none" />
        <Text style={styles.reportHeroKicker}>MOVE-OUT REPORT · {unit.moveOutDate}</Text>
        <Text accessibilityRole="header" style={styles.reportHeroTitle}>
          {unit.building} · {unit.unit}
        </Text>
        <Text style={styles.reportHeroSub}>Saved revision {state.revision} · {summary.totalItems} items rated</Text>
      </View>

      <View style={ui.card}>
        <View style={ui.between}>
          <Text style={ui.heading}>Condition breakdown</Text>
          <Text style={[ui.caption, ui.num]}>{summary.changedCount} changed</Text>
        </View>
        <View style={styles.stackBar}>
          {worse > 0 && <View style={[styles.stackSeg, { flex: worse / total, backgroundColor: palette.brassSolid }]} />}
          {better > 0 && <View style={[styles.stackSeg, { flex: better / total, backgroundColor: palette.successSolid }]} />}
          {same > 0 && <View style={[styles.stackSeg, { flex: same / total, backgroundColor: palette.lineStrong }]} />}
          {uncomparable > 0 && <View style={[styles.stackSeg, { flex: uncomparable / total, backgroundColor: palette.surfaceMuted }]} />}
        </View>
        <View style={styles.reportGrid}>
          <View style={styles.reportCell}>
            <Text style={[styles.reportVal, ui.num, worse > 0 && { color: palette.brass }]}>{worse}</Text>
            <Text style={ui.caption}>Declined</Text>
          </View>
          <View style={styles.reportCell}>
            <Text style={[styles.reportVal, ui.num, better > 0 && { color: palette.success }]}>{better}</Text>
            <Text style={ui.caption}>Improved</Text>
          </View>
          <View style={styles.reportCell}>
            <Text style={[styles.reportVal, ui.num]}>{same}</Text>
            <Text style={ui.caption}>Unchanged</Text>
          </View>
          <View style={styles.reportCell}>
            <Text style={[styles.reportVal, ui.num, { color: palette.muted }]}>{uncomparable}</Text>
            <Text style={ui.caption}>Can’t compare</Text>
          </View>
        </View>
      </View>

      <View style={ui.card}>
        <Text style={ui.heading}>Portable HTML report</Text>
        <Text style={ui.body}>Save the comparison, final labels and uploaded photos in one file. This leaves the inspection open.</Text>
        {localPhotos && !report && (
          <Text style={ui.warning}>
            Some photos are only on this device. Return to Capture to upload them, or generate the report without them.
          </Text>
        )}
        {blocker && <Text style={ui.warning}>{blocker}</Text>}
        {error && <Text accessibilityRole="alert" style={[ui.warning, { color: palette.danger }]}>{error}</Text>}
        {report && (
          <Text accessibilityLiveRegion="polite" style={[ui.body, { color: palette.primary, fontWeight: '600' }]}>
            Report ready · {report.pairs} items with paired photos
          </Text>
        )}
        <Pressable
          accessibilityRole="button"
          disabled={busy || !!blocker}
          accessibilityState={{ disabled: busy || !!blocker, busy }}
          style={[ui.action, (busy || !!blocker) && { opacity: 0.4 }]}
          onPress={report ? () => Linking.openURL(report.url).catch(() => setError('Download unavailable. Try again.')) : generate}
        >
          <Feather name={report ? 'download' : 'file-text'} size={16} color="#ffffff" />
          <Text style={ui.actionText}>{report ? 'Download report' : busy ? 'Generating…' : 'Generate report'}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={exit}
          style={[ui.action, { backgroundColor: palette.surfaceSubtle, borderWidth: 1, borderColor: palette.line }]}
        >
          <Text style={[ui.linkText, { color: palette.ink }]}>Return to apartment</Text>
        </Pressable>
      </View>
    </ScrollView>
  </>;
}

function InspectionFlow({ unit, draft: initial, change: persist, saveFailed, exit }: InspectionProps) {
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
  const dotColor = (error || issue) ? palette.brassSolid : !detail ? palette.mutedSoft : palette.primaryMid;
  return <>
    {(error || issue || saving || ready || draft.step === 'capture') && <View style={ui.syncBar}>
      <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
      <Text accessibilityLiveRegion="polite" style={[ui.caption, { flex: 1 }, !!(error || issue) && { color: palette.warning }]}>
        {error || issue || status}
      </Text>
      {error && !saveFailed && <Pressable accessibilityRole="button" onPress={exit} style={{ justifyContent: 'center', minHeight: 36 }}>
        <Text style={[ui.linkText, { fontSize: 13 }]}>Exit locally</Text>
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
          return photos.length ? <View style={[ui.row, { gap: 10 }]}>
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
  const [activeTrade, setActiveTrade] = useState('All');
  const [urgencyOpen, setUrgencyOpen] = useState(false);
  const [selectedContractor, setSelectedContractor] = useState<Portfolio['contractors'][number]>();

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
  const results = useMemo(() => units.filter(u => matches(u.building + ' ' + u.unit)), [units, query]);
  const featured = useMemo(() => (!needle ? units.find(u => u.unitId === 'maple-210') : undefined), [units, needle]);
  const buildingSections = useMemo(() => {
    const map = new Map<string, Unit[]>();
    for (const unit of results) {
      const group = map.get(unit.building);
      if (group) group.push(unit);
      else map.set(unit.building, [unit]);
    }
    return [...map.entries()].map(([title, data]) => ({ title, data }));
  }, [results]);

  const trades = useMemo(() => ['All', ...new Set(contractors.map(c => c.trade))].sort((a, b) =>
    a === 'All' ? -1 : b === 'All' ? 1 : a.localeCompare(b)), [contractors]);
  const filteredContractors = useMemo(() => contractors.filter(c =>
    (activeTrade === 'All' || c.trade === activeTrade) && matches(c.name + ' ' + c.trade)),
  [contractors, activeTrade, tradeQuery]);
  const quoteCountByContractor = useMemo(() => {
    const counts = new Map<string, number>();
    for (const unit of units) {
      for (const task of unit.tasks) {
        const cid = task.quote?.contractorId;
        if (cid) counts.set(cid, (counts.get(cid) ?? 0) + 1);
      }
    }
    return counts;
  }, [units]);

  const queue = tab === 'Home' ? workQueue(units, asOf, filters) : [];
  const buildingCount = useMemo(() => new Set(units.map(u => u.building)).size, [units]);
  const hasFilters = filters.types.length + filters.urgency.length > 0;
  const showSpotlight = !hasFilters && tab === 'Home' && queue.length > 6;
  const spotlight = showSpotlight ? queue.slice(0, 6) : [];
  const listQueue = showSpotlight ? queue.slice(6) : queue;
  const homeSections = useMemo(() => {
    const groups: Array<{
      key: string;
      title: string;
      dot: string;
      data: Array<{ unit: Unit; task?: Task; more?: number }>;
    }> = [
      { key: 'Unsafe', title: 'Unsafe', dot: palette.dangerSolid, data: [] },
      { key: 'Overdue', title: 'Overdue', dot: palette.warningSolid, data: [] },
      { key: 'Due today', title: 'Due today', dot: palette.infoSolid, data: [] },
      { key: 'Upcoming', title: 'Upcoming', dot: palette.mutedSoft, data: [] },
    ];
    for (const entry of listQueue) {
      const level = entry.task ? urgency(entry.task, asOf) : null;
      const target = level === 'Unsafe' ? groups[0]
        : level === 'Overdue' ? groups[1]
          : level === 'Due today' ? groups[2]
            : groups[3];
      target.data.push(entry);
    }
    return groups.filter(group => group.data.length > 0);
  }, [listQueue, asOf]);
  const replyCount = useMemo(() => inboxEntries(units, asOf, 'Replies').length, [units, asOf]);
  const isLive = source === 'Demo API';

  function togglePulse(bucket: 'Unsafe' | 'Overdue' | 'Due today' | null) {
    if (bucket === null) {
      setFilters(allWork);
      return;
    }
    setFilters(current => ({ ...current, urgency: toggleCategory(current.urgency, bucket) }));
  }

  if (selected) return <InspectionRoute.Provider value={InspectionFlow}>
    <Apartment key={selected.unitId} unit={selected} back={() => setSelected(undefined)} />
  </InspectionRoute.Provider>;

  return <>
    <View style={[
      ui.header,
      tab === 'Home' && { paddingTop: 14, paddingBottom: 8, gap: 0 },
      tab === 'Inbox' && { paddingBottom: 8, backgroundColor: palette.surface },
    ]}>
      <View style={ui.between}>
        <Text style={styles.headerMeta}>ManagerPRO</Text>
        <View style={styles.sourcePill}>
          <View style={[styles.statusDot, { backgroundColor: isLive ? palette.successSolid : palette.warningSolid }]} />
          <Text style={[styles.sourceText, ui.num]}>{isLive ? 'Live' : 'Local'} · {shortDate(asOf)}</Text>
        </View>
      </View>

      {tab !== 'Home' && <Text accessibilityRole="header" style={ui.title}>{headings[tab]}</Text>}

      {(search || directory) && <View style={[ui.row, ui.searchPill]}>
        <Feather name="search" color={palette.mutedSoft} size={17} />
        <TextInput
          value={directory ? tradeQuery : query}
          placeholderTextColor={palette.mutedSoft}
          onChangeText={directory ? setTradeQuery : setQuery}
          accessibilityLabel={directory ? 'Search contractors' : 'Search apartments'}
          placeholder={directory ? 'Search company or trade' : 'Search building or unit number'}
          style={styles.searchInput}
        />
        {!!(directory ? tradeQuery : query) && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            hitSlop={8}
            onPress={() => (directory ? setTradeQuery('') : setQuery(''))}
            style={styles.clearBtn}
          >
            <Feather name="x" size={13} color={palette.muted} />
          </Pressable>
        )}
      </View>}

      {directory && <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -20 }} contentContainerStyle={styles.filterScroll}>
        {trades.map(trade => {
          const active = activeTrade === trade;
          return <Pressable
            key={trade}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => setActiveTrade(trade)}
            style={[styles.filterPill, active && styles.filterPillActive]}
          >
            <Text style={[styles.filterText, active && styles.filterTextActive]}>{trade}</Text>
          </Pressable>;
        })}
      </ScrollView>}

      {(search || directory) && (
        <Text style={[ui.caption, ui.num, { paddingHorizontal: 2 }]}>
          {search
            ? `${results.length} ${results.length === 1 ? 'apartment' : 'apartments'} · ${buildingSections.length} ${buildingSections.length === 1 ? 'building' : 'buildings'}`
            : `${filteredContractors.length} ${filteredContractors.length === 1 ? 'contractor' : 'contractors'}`}
        </Text>
      )}
    </View>

    {tab === 'Inbox' ? (
      <Inbox portfolio={portfolio} section={section} selectSection={setSection} open={setSelected} />
    ) : directory ? (
      <FlatList
        key="directory"
        contentContainerStyle={styles.listPad}
        keyboardShouldPersistTaps="handled"
        data={filteredContractors}
        keyExtractor={item => item.contractorId}
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <Text style={ui.heading}>No contractors found</Text>
            <Text style={ui.caption}>Try a different name or trade.</Text>
          </View>
        }
        renderItem={({ item, index }) => {
          const isFirst = index === 0;
          const isLast = index === filteredContractors.length - 1;
          const quotes = quoteCountByContractor.get(item.contractorId) ?? 0;
          return <View style={[
            styles.iosGroupItem,
            isFirst && styles.iosGroupFirst,
            isLast && styles.iosGroupLast,
          ]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${item.name}, ${item.trade}`}
              onPress={() => setSelectedContractor(item)}
              style={({ pressed }) => [
                styles.contactRow,
                pressed && { backgroundColor: palette.surfacePressed },
              ]}
            >
              <View style={styles.avatar}>
                <Text style={styles.avatarText}>{initials(item.name)}</Text>
              </View>
              <View style={{ flex: 1, gap: 2.5 }}>
                <View style={ui.between}>
                  <Text style={styles.unitRowTitle} numberOfLines={1}>{item.name}</Text>
                  {quotes > 0 && (
                    <Text style={[styles.quoteCountText, ui.num]}>
                      {quotes} {quotes === 1 ? 'quote' : 'quotes'}
                    </Text>
                  )}
                </View>
                <Text style={styles.tradeText} numberOfLines={1}>{item.trade}</Text>
                <Text style={[styles.contactMeta, ui.num]} numberOfLines={1}>{item.phone}</Text>
              </View>
              <Feather name="chevron-right" size={15} color={palette.lineStrong} />
            </Pressable>
            {!isLast && <View style={styles.iosInsetDivider} />}
          </View>;
        }}
      />
    ) : search ? (
      <SectionList
        key="search"
        sections={buildingSections}
        keyExtractor={item => item.unitId}
        contentContainerStyle={styles.listPad}
        keyboardShouldPersistTaps="handled"
        stickySectionHeadersEnabled={false}
        ListHeaderComponent={featured ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setSelected(featured)}
            style={({ pressed }) => [styles.featuredCard, pressed && { opacity: 0.94 }]}
          >
            <View style={styles.featuredGlow} pointerEvents="none" />
            <View style={ui.between}>
              <Text style={styles.featuredKicker}>FEATURED WALKTHROUGH</Text>
              <View style={styles.featuredBadge}>
                <Text style={styles.featuredBadgeText}>{featured.stage}</Text>
              </View>
            </View>
            <View style={[ui.between, { gap: 12 }]}>
              <View style={{ gap: 3, flex: 1 }}>
                <Text style={styles.featuredTitle}>{featured.building} · {featured.unit}</Text>
                <Text style={[styles.featuredSub, ui.num]}>
                  Move-in {shortDate(featured.moveInDate)} · Move-out {featured.moveOutDate ? shortDate(featured.moveOutDate) : 'TBD'} · Baseline ready
                </Text>
              </View>
              <View style={styles.featuredArrow}>
                <Feather name="arrow-up-right" size={16} color={palette.ink} />
              </View>
            </View>
          </Pressable>
        ) : null}
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <Text style={ui.heading}>No matching apartments</Text>
            <Text style={ui.caption}>Try a building name or unit number.</Text>
          </View>
        }
        renderSectionHeader={({ section: group }) => (
          <View style={styles.buildingHeader}>
            <Text style={styles.buildingTitle}>{group.title}</Text>
            <Text style={[styles.urgencyGroupCount, ui.num]}>{group.data.length} {group.data.length === 1 ? 'unit' : 'units'}</Text>
          </View>
        )}
        renderItem={({ item, index, section: group }) => {
          const isFirst = index === 0;
          const isLast = index === group.data.length - 1;
          const isOutDue = item.stage.toLowerCase().includes('move-out due');
          const taskCount = item.tasks.length;
          return <View style={[
            styles.iosGroupItem,
            isFirst && styles.iosGroupFirst,
            isLast && styles.iosGroupLast,
          ]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${item.building} unit ${item.unit}, ${item.stage}`}
              onPress={() => setSelected(item)}
              style={({ pressed }) => [
                styles.searchRow,
                pressed && { backgroundColor: palette.surfacePressed },
              ]}
            >
              <View style={styles.unitBadgeWrap}>
                <View style={[
                  styles.unitBadge,
                  { backgroundColor: isOutDue ? palette.warningSoft : palette.surfaceSubtle },
                ]}>
                  <Text
                    style={[styles.unitBadgeText, ui.num, { color: isOutDue ? palette.warning : palette.ink }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.72}
                  >
                    {item.unit}
                  </Text>
                </View>
                {isOutDue && <View style={[styles.unitCornerDot, { backgroundColor: palette.warningSolid }]} />}
              </View>
              <View style={{ flex: 1, gap: 2.5 }}>
                <View style={ui.between}>
                  <Text style={[styles.unitRowTitle, isOutDue && { color: palette.ink }]} numberOfLines={1}>
                    {item.stage}
                  </Text>
                  {taskCount > 0 && (
                    <Text style={[styles.taskCountLabel, ui.num]}>
                      {taskCount} {taskCount === 1 ? 'task' : 'tasks'}
                    </Text>
                  )}
                </View>
                <Text style={[styles.searchDateMeta, ui.num]} numberOfLines={1}>
                  In {shortDate(item.moveInDate)}{item.moveOutDate ? ` · Out ${shortDate(item.moveOutDate)}` : ''}
                </Text>
              </View>
              <Feather name="chevron-right" size={15} color={palette.lineStrong} />
            </Pressable>
            {!isLast && <View style={styles.iosInsetDivider} />}
          </View>;
        }}
      />
    ) : (
      <SectionList<{ unit: Unit; task?: Task; more?: number }, {
        key: string;
        title: string;
        dot: string;
        data: Array<{ unit: Unit; task?: Task; more?: number }>;
      }>
        key={'home-' + JSON.stringify(filters)}
        sections={homeSections}
        contentContainerStyle={styles.iosListPad}
        keyboardShouldPersistTaps="handled"
        stickySectionHeadersEnabled={false}
        keyExtractor={item => item.unit.unitId}
        ListHeaderComponent={
          <View style={styles.homeHeader}>
            <View style={styles.homeTitleBlock}>
              <Text accessibilityRole="header" style={styles.homeTitle}>{headings.Home}</Text>
            </View>

            <PortfolioHero
              units={units}
              asOf={asOf}
              selected={filters.urgency}
              buildingCount={buildingCount}
              onToggle={togglePulse}
            />

            <PrioritySpotlight items={spotlight} asOf={asOf} onOpen={setSelected} />

            <View style={styles.filterGroup}>
              <FilterRow reset="All types" options={workTypes} selection={filters.types}
                change={types => setFilters(current => ({ ...current, types }))} />
              {(urgencyOpen || filters.urgency.length > 0) && (
                <FilterRow reset="Any urgency" options={urgencyOrder} selection={filters.urgency}
                  change={priorities => setFilters(current => ({ ...current, urgency: priorities }))} />
              )}
            </View>

            <View style={styles.queueSectionHeader}>
              <Text style={[styles.queueSectionLabel, ui.num]}>
                <Text style={styles.queueSectionCount}>
                  {hasFilters ? 'Filtered' : 'Up next'}
                </Text>
                {` · ${listQueue.length} ${showSpotlight ? 'more' : listQueue.length === 1 ? 'apartment' : 'apartments'}`}
              </Text>
              <View style={[ui.row, { gap: 12 }]}>
                {hasFilters && (
                  <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setFilters(allWork)}>
                    <Text style={styles.clearLink}>Clear</Text>
                  </Pressable>
                )}
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: urgencyOpen || filters.urgency.length > 0 }}
                  hitSlop={6}
                  onPress={() => setUrgencyOpen(v => !v)}
                  style={styles.urgencyLink}
                >
                  <Text style={styles.urgencyLinkText}>
                    Urgency{filters.urgency.length > 0 ? ` (${filters.urgency.length})` : ''}
                  </Text>
                  <Feather
                    name={urgencyOpen || filters.urgency.length > 0 ? 'chevron-up' : 'chevron-down'}
                    size={14}
                    color={palette.primary}
                  />
                </Pressable>
              </View>
            </View>
          </View>
        }
        renderSectionHeader={({ section: group }) => (
          <View style={styles.urgencyGroupHeader}>
            <View style={styles.urgencyGroupTitleRow}>
              <View style={[styles.urgencyGroupDot, { backgroundColor: group.dot }]} />
              <Text style={styles.urgencyGroupTitle}>{group.title}</Text>
            </View>
            <Text style={[styles.urgencyGroupCount, ui.num]}>{group.data.length}</Text>
          </View>
        )}
        ListEmptyComponent={
          <View style={styles.emptyState}>
            <Text style={ui.heading}>No matching apartments</Text>
            <Text style={ui.caption}>Clear or adjust your filters.</Text>
          </View>
        }
        renderItem={({ item, index, section: group }) => {
          const isFirst = index === 0;
          const isLast = index === group.data.length - 1;
          return <View style={[
            styles.iosGroupItem,
            isFirst && styles.iosGroupFirst,
            isLast && styles.iosGroupLast,
          ]}>
            <UnitRow {...item} asOf={asOf} open={() => setSelected(item.unit)} />
            {!isLast && <View style={styles.iosInsetDivider} />}
          </View>;
        }}
      />
    )}

    <Modal
      visible={!!selectedContractor}
      transparent
      animationType="slide"
      onRequestClose={() => setSelectedContractor(undefined)}
    >
      <Pressable style={styles.sheetBackdrop} onPress={() => setSelectedContractor(undefined)}>
        <Pressable style={styles.contactSheet} onPress={() => {}}>
          <View style={styles.sheetHandleWrap}>
            <View style={styles.sheetHandle} />
          </View>
          {selectedContractor && (() => {
            const quotes = quoteCountByContractor.get(selectedContractor.contractorId) ?? 0;
            const telUrl = `tel:${selectedContractor.phone.replace(/[^+\d]/g, '')}`;
            const mailUrl = `mailto:${selectedContractor.email}`;
            return <>
              <View style={styles.sheetHeader}>
                <View style={styles.sheetAvatar}>
                  <Text style={styles.sheetAvatarText}>{initials(selectedContractor.name)}</Text>
                </View>
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={styles.sheetName}>{selectedContractor.name}</Text>
                  <View style={styles.sheetTradePill}>
                    <Text style={styles.sheetTradeText}>{selectedContractor.trade}</Text>
                  </View>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Close contractor details"
                  onPress={() => setSelectedContractor(undefined)}
                  style={styles.sheetClose}
                >
                  <Feather name="x" size={16} color={palette.muted} />
                </Pressable>
              </View>

              <View style={styles.sheetDetailsCard}>
                <View style={styles.sheetDetailRow}>
                  <Text style={styles.sheetDetailLabel}>Phone</Text>
                  <Text style={[styles.sheetDetailVal, ui.num]}>{selectedContractor.phone}</Text>
                </View>
                <View style={styles.sheetDivider} />
                <View style={styles.sheetDetailRow}>
                  <Text style={styles.sheetDetailLabel}>Email</Text>
                  <Text style={styles.sheetDetailVal} numberOfLines={1}>{selectedContractor.email}</Text>
                </View>
                <View style={styles.sheetDivider} />
                <View style={styles.sheetDetailRow}>
                  <Text style={styles.sheetDetailLabel}>Open quotes</Text>
                  <Text style={[styles.sheetDetailVal, ui.num]}>{quotes}</Text>
                </View>
              </View>

              <View style={styles.sheetActionRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => Linking.openURL(telUrl).catch(() => {})}
                  style={({ pressed }) => [styles.sheetSecondaryBtn, pressed && { opacity: 0.85 }]}
                >
                  <Feather name="phone" size={15} color={palette.ink} />
                  <Text style={styles.sheetSecondaryText}>Call</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => Linking.openURL(mailUrl).catch(() => {})}
                  style={({ pressed }) => [styles.sheetPrimaryBtn, pressed && { opacity: 0.9 }]}
                >
                  <Feather name="mail" size={15} color="#ffffff" />
                  <Text style={styles.sheetPrimaryText}>Email</Text>
                </Pressable>
              </View>
            </>;
          })()}
        </Pressable>
      </Pressable>
    </Modal>

    <View style={[styles.tabDockWrap, { backgroundColor: tab === 'Inbox' ? palette.surface : palette.canvas }]}>
      <View style={styles.tabDock} accessibilityRole="tablist">
        {(Object.keys(tabs) as Tab[]).map(name => {
          const active = name === tab;
          const color = active ? '#ffffff' : palette.mutedSoft;
          return <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            key={name}
            style={[styles.dockTab, active && styles.dockTabActive]}
            onPress={() => setTab(name)}
          >
            <View style={{ position: 'relative' }}>
              <Feather name={tabs[name]} size={18} color={color} />
              {name === 'Inbox' && replyCount > 0 && (
                <View style={[styles.iosBadge, active && { borderColor: palette.primary }]}>
                  <Text style={[styles.iosBadgeText, ui.num]}>
                    {replyCount > 99 ? '99+' : replyCount}
                  </Text>
                </View>
              )}
            </View>
            <Text style={[styles.tabLabel, { color, fontWeight: active ? '600' : '500' }]}>{name}</Text>
          </Pressable>;
        })}
      </View>
    </View>
  </>;
}

export default function App() {
  const { width } = useWindowDimensions();
  const wide = Platform.OS === 'web' && width > 500;
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    if (!document.getElementById('mpro-fonts')) {
      const link = document.createElement('link');
      link.id = 'mpro-fonts';
      link.rel = 'stylesheet';
      link.href = 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@500;600&display=swap';
      document.head.appendChild(link);
    }
    if (!document.getElementById('mpro-base-style')) {
      const style = document.createElement('style');
      style.id = 'mpro-base-style';
      style.textContent = `
        html, body, #root, input, textarea, button {
          font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif !important;
          -webkit-font-smoothing: antialiased;
          -moz-osx-font-smoothing: grayscale;
        }
        *::-webkit-scrollbar { width: 4px; height: 0px; }
        *::-webkit-scrollbar-track { background: transparent; }
        *::-webkit-scrollbar-thumb { background: rgba(11, 12, 15, 0.14); border-radius: 999px; }
      `;
      document.head.appendChild(style);
    }
  }, []);
  return <SafeAreaProvider style={{ backgroundColor: wide ? palette.backdrop : palette.canvas }}>
    <StatusBar barStyle="dark-content" />
    <SafeAreaView style={[ui.screen, wide && styles.webFrame]}>
      <Workspace />
    </SafeAreaView>
  </SafeAreaProvider>;
}

const styles = StyleSheet.create({
  webFrame: {
    width: '100%',
    maxWidth: 440,
    flex: 1,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: palette.line,
    ...shadowFrame,
  },
  headerMeta: {
    fontSize: 13.5,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -0.3,
  },
  sourcePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.line,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  sourceText: {
    fontFamily: fonts.mono,
    fontSize: 10.5,
    fontWeight: '500',
    color: palette.muted,
    letterSpacing: 0.2,
  },
  homeHeader: {
    paddingTop: 4,
    paddingBottom: 2,
  },
  homeTitleBlock: {
    paddingBottom: 14,
  },
  homeTitle: {
    fontFamily: fonts.display,
    fontSize: 32,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -1.1,
    lineHeight: 36,
  },
  heroCard: {
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: '#120c10',
    borderRadius: 22,
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 14,
    gap: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    ...Platform.select({
      web: {
        backgroundImage: 'linear-gradient(148deg, #2d1822 0%, #120c10 52%, #3a1724 100%)',
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.15), 0 18px 36px rgba(18, 12, 16, 0.25), 0 4px 10px rgba(122, 31, 53, 0.12)',
      } as object,
      default: {
        shadowColor: '#120c10',
        shadowOffset: { width: 0, height: 10 },
        shadowOpacity: 0.25,
        shadowRadius: 18,
        elevation: 6,
      },
    }),
  },
  heroGlow: {
    position: 'absolute',
    top: -68,
    right: -46,
    width: 185,
    height: 185,
    borderRadius: 92.5,
    backgroundColor: 'rgba(186, 85, 110, 0.22)',
  },
  heroKicker: {
    fontFamily: fonts.mono,
    fontSize: 10,
    fontWeight: '600',
    color: 'rgba(255, 255, 255, 0.52)',
    letterSpacing: 1.0,
  },
  heroMetaPill: {
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3.5,
    backgroundColor: 'rgba(255, 255, 255, 0.09)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  heroMetaPillText: {
    fontSize: 11,
    fontWeight: '600',
    color: 'rgba(255, 255, 255, 0.88)',
  },
  heroResetPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3.5,
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
  },
  heroResetText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#ffffff',
  },
  heroFigureRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
    marginTop: -2,
  },
  heroFigure: {
    fontFamily: fonts.display,
    fontSize: 44,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: -1.8,
    lineHeight: 48,
  },
  heroFigureLabel: {
    fontSize: 14.5,
    fontWeight: '500',
    color: 'rgba(255, 255, 255, 0.6)',
  },
  heroBarTrack: {
    flexDirection: 'row',
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    gap: 2.5,
  },
  heroBarSeg: {
    height: '100%',
    minWidth: 6,
    borderRadius: 3,
  },
  heroStatRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: 4,
    gap: 4,
  },
  heroStatDivider: {
    width: 1,
    height: 28,
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
  },
  heroStatBtn: {
    flex: 1,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  heroStatBtnActive: {
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    borderColor: 'rgba(255, 255, 255, 0.22)',
  },
  heroStatLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  heroStatDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  heroStatLabel: {
    fontSize: 11.5,
    fontWeight: '500',
    color: 'rgba(255, 255, 255, 0.62)',
  },
  heroStatValue: {
    fontSize: 19,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: -0.4,
  },
  spotlightSection: {
    marginTop: 22,
    gap: 11,
  },
  spotlightHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 2,
  },
  spotlightTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -0.3,
  },
  spotlightCount: {
    fontSize: 12,
    fontWeight: '600',
    color: palette.muted,
    backgroundColor: palette.surfaceMuted,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    borderRadius: 999,
    overflow: 'hidden',
  },
  spotlightBleed: {
    marginHorizontal: -20,
  },
  spotlightScroll: {
    paddingHorizontal: 20,
    gap: 12,
    paddingBottom: 4,
  },
  spotCard: {
    width: 240,
    backgroundColor: palette.surface,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: palette.line,
    overflow: 'hidden',
    ...Platform.select({
      web: { boxShadow: '0 6px 18px rgba(17, 19, 24, 0.045), 0 1px 2px rgba(17, 19, 24, 0.03)' } as object,
      default: { shadowColor: '#111318', shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.05, shadowRadius: 8, elevation: 2 },
    }),
  },
  spotTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  spotBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(255, 255, 255, 0.78)',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
  },
  spotDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  spotBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  spotDate: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  spotBody: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 12,
    gap: 6,
    minHeight: 96,
  },
  spotUnitBlock: {
    gap: 1,
  },
  spotBuilding: {
    fontSize: 16,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -0.3,
  },
  spotUnit: {
    fontSize: 12.5,
    fontWeight: '500',
    color: palette.muted,
  },
  spotDesc: {
    fontSize: 13.5,
    color: palette.body,
    lineHeight: 18.5,
  },
  spotFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: palette.lineSoft,
  },
  spotMeta: {
    fontSize: 12,
    fontWeight: '500',
    color: palette.mutedSoft,
    flex: 1,
    marginRight: 8,
  },
  spotArrow: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: palette.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterGroup: {
    marginTop: 18,
    marginHorizontal: -20,
    gap: 8,
  },
  queueSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
    marginTop: 20,
  },
  queueSectionLabel: {
    fontSize: 13,
    color: palette.muted,
    fontWeight: '400',
  },
  queueSectionCount: {
    fontSize: 15,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -0.25,
  },
  urgencyLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  urgencyLinkText: {
    fontSize: 13,
    fontWeight: '600',
    color: palette.primary,
  },
  filterScroll: {
    gap: 7,
    paddingHorizontal: 20,
  },
  filterPill: {
    borderRadius: 999,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.line,
    paddingHorizontal: 13,
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterPillActive: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  filterText: {
    fontSize: 13,
    fontWeight: '500',
    color: palette.body,
  },
  filterTextActive: {
    color: '#ffffff',
    fontWeight: '600',
  },
  clearLink: {
    fontSize: 13,
    fontWeight: '500',
    color: palette.muted,
  },
  searchInput: {
    flex: 1,
    minHeight: 40,
    color: palette.ink,
    fontSize: 15,
  },
  clearBtn: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: palette.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iosListPad: {
    paddingHorizontal: 20,
    paddingBottom: 28,
  },
  urgencyGroupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    paddingTop: 14,
    paddingBottom: 8,
  },
  urgencyGroupTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  urgencyGroupDot: {
    width: 6.5,
    height: 6.5,
    borderRadius: 3.25,
  },
  urgencyGroupTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: palette.body,
    letterSpacing: -0.1,
  },
  urgencyGroupCount: {
    fontSize: 12,
    fontWeight: '500',
    color: palette.mutedSoft,
  },
  iosGroupItem: {
    backgroundColor: palette.surface,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: palette.line,
    overflow: 'hidden',
  },
  iosGroupFirst: {
    borderTopWidth: 1,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
  },
  iosGroupLast: {
    borderBottomWidth: 1,
    borderBottomLeftRadius: 18,
    borderBottomRightRadius: 18,
    marginBottom: 4,
    ...shadowCard,
  },
  iosInsetDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: palette.lineSoft,
    marginLeft: 72,
    marginRight: 14,
  },
  unitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    backgroundColor: palette.surface,
  },
  unitBadgeWrap: {
    position: 'relative',
    width: 46,
    height: 44,
  },
  unitBadge: {
    width: 46,
    height: 44,
    borderRadius: 13,
    paddingHorizontal: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unitBadgeText: {
    fontFamily: fonts.mono,
    fontSize: 12.5,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  unitCornerDot: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 11,
    height: 11,
    borderRadius: 5.5,
    borderWidth: 2,
    borderColor: palette.surface,
  },
  unitRowBody: {
    flex: 1,
    gap: 3,
  },
  unitRowTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: palette.ink,
    letterSpacing: -0.25,
  },
  unitRowDate: {
    fontFamily: fonts.mono,
    fontSize: 11,
    fontWeight: '500',
    color: palette.mutedSoft,
    marginLeft: 8,
  },
  unsafePill: {
    backgroundColor: palette.dangerSoft,
    borderRadius: 999,
    paddingHorizontal: 7.5,
    paddingVertical: 2,
    marginLeft: 8,
  },
  unsafePillText: {
    fontSize: 11,
    fontWeight: '600',
    color: palette.danger,
  },
  unitRowDesc: {
    fontSize: 13.5,
    color: palette.body,
    lineHeight: 18,
  },
  unitMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 1,
  },
  kindChip: {
    backgroundColor: palette.surfaceSubtle,
    borderRadius: 5,
    paddingHorizontal: 6.5,
    paddingVertical: 1.5,
  },
  kindChipText: {
    fontSize: 11,
    fontWeight: '500',
    color: palette.muted,
  },
  pendingContactText: {
    fontSize: 11.5,
    fontWeight: '500',
    color: palette.warning,
  },
  moreTasksText: {
    fontSize: 11.5,
    fontWeight: '500',
    color: palette.mutedSoft,
  },
  featuredCard: {
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: '#120c10',
    borderRadius: 20,
    padding: 18,
    gap: 12,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    ...Platform.select({
      web: {
        backgroundImage: 'linear-gradient(148deg, #2d1822 0%, #120c10 52%, #3a1724 100%)',
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.15), 0 14px 30px rgba(18, 12, 16, 0.22), 0 3px 8px rgba(122, 31, 53, 0.10)',
      } as object,
      default: {
        shadowColor: '#120c10',
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.22,
        shadowRadius: 14,
        elevation: 5,
      },
    }),
  },
  featuredGlow: {
    position: 'absolute',
    top: -64,
    right: -40,
    width: 165,
    height: 165,
    borderRadius: 82.5,
    backgroundColor: 'rgba(186, 85, 110, 0.22)',
  },
  featuredKicker: {
    fontFamily: fonts.mono,
    fontSize: 10,
    fontWeight: '600',
    color: 'rgba(255, 255, 255, 0.54)',
    letterSpacing: 1.0,
  },
  featuredBadge: {
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  featuredBadgeText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#ffffff',
  },
  featuredTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: -0.4,
  },
  featuredSub: {
    fontSize: 12.5,
    color: 'rgba(255, 255, 255, 0.64)',
  },
  featuredArrow: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  listPad: {
    paddingHorizontal: 20,
    paddingTop: 4,
    paddingBottom: 28,
  },
  buildingHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 16,
    paddingBottom: 8,
    paddingHorizontal: 4,
  },
  buildingTitle: {
    fontSize: 13.5,
    fontWeight: '600',
    color: palette.body,
    letterSpacing: -0.1,
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    backgroundColor: palette.surface,
  },
  searchDateMeta: {
    fontSize: 12.5,
    color: palette.muted,
  },
  taskCountLabel: {
    fontSize: 12,
    fontWeight: '500',
    color: palette.mutedSoft,
    marginLeft: 8,
  },
  contactRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    backgroundColor: palette.surface,
  },
  avatar: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    fontSize: 14.5,
    fontWeight: '600',
    color: palette.primary,
    letterSpacing: 0.2,
  },
  quoteCountText: {
    fontSize: 12,
    fontWeight: '500',
    color: palette.primary,
    marginLeft: 8,
  },
  tradeText: {
    fontSize: 12.5,
    fontWeight: '500',
    color: palette.body,
  },
  contactMeta: {
    fontSize: 12,
    color: palette.mutedSoft,
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(23, 17, 21, 0.38)',
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  contactSheet: {
    width: '100%',
    maxWidth: 440,
    backgroundColor: palette.surface,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingBottom: 26,
    gap: 18,
  },
  sheetHandleWrap: {
    alignItems: 'center',
    paddingTop: 10,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.lineStrong,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  sheetAvatar: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetAvatarText: {
    fontSize: 18,
    fontWeight: '700',
    color: palette.primary,
  },
  sheetName: {
    fontSize: 19,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -0.35,
  },
  sheetTradePill: {
    alignSelf: 'flex-start',
    backgroundColor: palette.primarySoft,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 2.5,
  },
  sheetTradeText: {
    fontSize: 12,
    fontWeight: '600',
    color: palette.primary,
  },
  sheetClose: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: palette.surfaceSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetDetailsCard: {
    backgroundColor: palette.canvas,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: palette.line,
    overflow: 'hidden',
  },
  sheetDetailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  sheetDetailLabel: {
    fontSize: 13,
    color: palette.muted,
    fontWeight: '500',
  },
  sheetDetailVal: {
    fontSize: 14,
    color: palette.ink,
    fontWeight: '600',
    flexShrink: 1,
    textAlign: 'right',
  },
  sheetDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: palette.line,
    marginLeft: 14,
  },
  sheetActionRow: {
    flexDirection: 'row',
    gap: 10,
  },
  sheetSecondaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    borderRadius: 14,
    backgroundColor: palette.surfaceSubtle,
    borderWidth: 1,
    borderColor: palette.line,
  },
  sheetSecondaryText: {
    fontSize: 15,
    fontWeight: '600',
    color: palette.ink,
  },
  sheetPrimaryBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    borderRadius: 14,
    backgroundColor: palette.primary,
  },
  sheetPrimaryText: {
    fontSize: 15,
    fontWeight: '600',
    color: '#ffffff',
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: 52,
    gap: 6,
  },
  tabDockWrap: {
    paddingHorizontal: 14,
    paddingTop: 6,
    paddingBottom: 12,
  },
  tabDock: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: palette.surface,
    borderRadius: 28,
    borderWidth: 1,
    borderColor: palette.line,
    padding: 5,
    gap: 3,
    ...Platform.select({
      web: { boxShadow: '0 12px 32px rgba(23, 17, 21, 0.11), 0 2px 6px rgba(23, 17, 21, 0.04)' } as object,
      default: { shadowColor: '#171115', shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.11, shadowRadius: 14, elevation: 6 },
    }),
  },
  dockTab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2.5,
    minHeight: 50,
    borderRadius: 23,
  },
  dockTabActive: {
    backgroundColor: palette.primary,
  },
  iosBadge: {
    position: 'absolute',
    top: -5,
    right: -13,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4.5,
    backgroundColor: palette.dangerSolid,
    borderWidth: 2,
    borderColor: palette.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iosBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#ffffff',
  },
  tabLabel: {
    fontSize: 10.5,
    letterSpacing: 0.05,
  },
  reportHero: {
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: '#120c10',
    borderRadius: 20,
    padding: 20,
    gap: 5,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    ...Platform.select({
      web: {
        backgroundImage: 'linear-gradient(148deg, #2d1822 0%, #120c10 52%, #3a1724 100%)',
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.15), 0 14px 30px rgba(18, 12, 16, 0.22), 0 3px 8px rgba(122, 31, 53, 0.10)',
      } as object,
      default: {
        shadowColor: '#120c10',
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.22,
        shadowRadius: 14,
        elevation: 5,
      },
    }),
  },
  reportHeroGlow: {
    position: 'absolute',
    top: -60,
    right: -36,
    width: 155,
    height: 155,
    borderRadius: 77.5,
    backgroundColor: 'rgba(186, 85, 110, 0.22)',
  },
  reportHeroKicker: {
    fontFamily: fonts.mono,
    fontSize: 10,
    fontWeight: '600',
    color: 'rgba(255, 255, 255, 0.56)',
    letterSpacing: 1.0,
  },
  reportHeroTitle: {
    fontFamily: fonts.display,
    fontSize: 24,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: -0.6,
  },
  reportHeroSub: {
    fontSize: 12.5,
    color: 'rgba(255, 255, 255, 0.64)',
  },
  reportGrid: {
    flexDirection: 'row',
    gap: 8,
    paddingTop: 4,
  },
  stackBar: {
    flexDirection: 'row',
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
    backgroundColor: palette.surfaceSubtle,
    gap: 2,
  },
  stackSeg: {
    height: '100%',
  },
  reportCell: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: palette.canvas,
    gap: 2,
  },
  reportVal: {
    fontFamily: fonts.mono,
    fontSize: 18,
    fontWeight: '600',
    color: palette.ink,
  },
  photoCard: {
    flex: 1,
    gap: 5,
  },
  photoFrame: {
    width: '100%',
    aspectRatio: 1.25,
    borderRadius: 10,
    overflow: 'hidden',
    backgroundColor: palette.surfaceSubtle,
    borderWidth: 1,
    borderColor: palette.line,
  },
  photoImg: {
    width: '100%',
    height: '100%',
  },
  photoPlaceholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
