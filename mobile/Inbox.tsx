import React from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Portfolio, Task, Unit, shortDate } from './data';
import {
  InboxEntry, InboxSection, inboxEntries, inboxSections, isSample, urgency, urgencyOrder,
} from './work';
import { fonts, initials, palette, shadowCard, ui } from './theme';

export type ReplyMode = 'property' | 'all';
export type ReplySort = 'urgency' | 'price_asc' | 'price_desc';
export type ReplyControls = {
  mode: ReplyMode;
  setMode: (mode: ReplyMode) => void;
  sort: ReplySort;
  setSort: (sort: ReplySort) => void;
  collapsed: Record<string, boolean>;
  toggleUnit: (unitId: string) => void;
};

type Props = {
  portfolio: Portfolio;
  section: InboxSection;
  selectSection: (section: InboxSection) => void;
  open: (unit: Unit) => void;
  openThread?: (threadId: string, initialReplyId: string, unit: Unit) => void;
  markRead?: (entry: InboxEntry) => void;
  replyControls?: ReplyControls;
};

type JobGroup = {
  jobKey: string;
  task: Task;
  messages: InboxEntry[];
  bestUrgency: number;
  bestPrice: number;
  minPrice: number | null;
  maxPrice: number | null;
};

type PropertyGroup = {
  unitId: string;
  unit: Unit;
  jobs: JobGroup[];
  replyCount: number;
  unreadCount: number;
  bestUrgency: number;
  bestPrice: number;
  hasUnsafe: boolean;
  hasOverdue: boolean;
};

const monthNames = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const sortOptions: Array<{ key: ReplySort; label: string }> = [
  { key: 'urgency', label: 'Urgency' },
  { key: 'price_asc', label: 'Price: Low' },
  { key: 'price_desc', label: 'Price: High' },
];

function dateParts(iso: string | null) {
  if (!iso || iso.length < 10) return null;
  const monthIdx = Number(iso.slice(5, 7)) - 1;
  const day = String(Number(iso.slice(8, 10)));
  if (monthIdx < 0 || monthIdx > 11 || Number.isNaN(Number(day))) return null;
  return { month: monthNames[monthIdx], day };
}

function formatCad(cents: number) {
  const whole = cents % 100 === 0;
  return '$' + (cents / 100).toLocaleString('en-CA', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function urgencyRank(entry: InboxEntry, asOf: string) {
  return urgencyOrder.indexOf(urgency(entryTask(entry), entry.unit.localDay ?? asOf));
}

function entryTask(entry: InboxEntry): Task {
  const id = entry.reply?.taskId ?? entry.task.taskId;
  return entry.unit.tasks.find(t => t.taskId === id) ?? entry.task;
}

function compareByUrgency(asOf: string) {
  return (a: InboxEntry, b: InboxEntry) =>
    Number(!!b.unread) - Number(!!a.unread) ||
    urgencyRank(a, asOf) - urgencyRank(b, asOf) ||
    (entryTask(a).due || '9999-12-31').localeCompare(entryTask(b).due || '9999-12-31') ||
    a.unit.unit.localeCompare(b.unit.unit, 'en', { numeric: true }) ||
    a.unit.building.localeCompare(b.unit.building) ||
    a.id.localeCompare(b.id);
}

function compareBySort(sort: ReplySort, asOf: string) {
  const byUrgency = compareByUrgency(asOf);
  return (a: InboxEntry, b: InboxEntry) => {
    if (sort === 'price_asc') {
      const pa = entryTask(a).quote?.cents ?? Number.MAX_SAFE_INTEGER;
      const pb = entryTask(b).quote?.cents ?? Number.MAX_SAFE_INTEGER;
      return pa - pb || byUrgency(a, b);
    }
    if (sort === 'price_desc') {
      const pa = entryTask(a).quote?.cents ?? -1;
      const pb = entryTask(b).quote?.cents ?? -1;
      return pb - pa || byUrgency(a, b);
    }
    return byUrgency(a, b);
  };
}

function entryJobKey(entry: InboxEntry) {
  if (entry.reply?.taskId) return `task:${entry.reply.taskId}`;
  if (entry.reply?.workOrderId) return `order:${entry.reply.workOrderId}`;
  if (entry.reply?.threadId) return `th:${entry.reply.threadId}`;
  return `task:${entry.task.taskId}`;
}

function groupRepliesByProperty(entries: InboxEntry[], sort: ReplySort, asOf: string): PropertyGroup[] {
  const unitMap = new Map<string, { unit: Unit; jobMap: Map<string, InboxEntry[]> }>();
  for (const entry of entries) {
    let bucket = unitMap.get(entry.unit.unitId);
    if (!bucket) {
      bucket = { unit: entry.unit, jobMap: new Map() };
      unitMap.set(entry.unit.unitId, bucket);
    }
    const jobKey = entryJobKey(entry);
    const existing = bucket.jobMap.get(jobKey);
    if (existing) existing.push(entry);
    else bucket.jobMap.set(jobKey, [entry]);
  }

  const msgComparator = compareBySort(sort, asOf);
  const groups: PropertyGroup[] = [];
  for (const [unitId, { unit, jobMap }] of unitMap.entries()) {
    const jobs: JobGroup[] = [];
    let replyCount = 0;
    let unreadCount = 0;
    let hasUnsafe = false;
    let hasOverdue = false;

    for (const [jobKey, rawMsgs] of jobMap.entries()) {
      const messages = [...rawMsgs].sort(msgComparator);
      const bestUrgency = Math.min(...messages.map(m => urgencyRank(m, asOf)));
      const level = urgencyOrder[bestUrgency];
      if (level === 'Unsafe') hasUnsafe = true;
      if (level === 'Overdue') hasOverdue = true;
      const task = entryTask(messages.find(m => urgencyRank(m, asOf) === bestUrgency) ?? messages[0]);
      const prices = messages
        .map(m => entryTask(m).quote?.cents)
        .filter((v): v is number => v !== undefined && v !== null);
      const minPrice = prices.length ? Math.min(...prices) : null;
      const maxPrice = prices.length ? Math.max(...prices) : null;
      const bestPrice = sort === 'price_desc' ? (maxPrice ?? -1) : (minPrice ?? Number.MAX_SAFE_INTEGER);
      replyCount += messages.length;
      unreadCount += messages.filter(m => m.unread).length;
      jobs.push({ jobKey, task, messages, bestUrgency, bestPrice, minPrice, maxPrice });
    }

    jobs.sort((a, b) => {
      if (sort === 'price_asc') return a.bestPrice - b.bestPrice || a.bestUrgency - b.bestUrgency || a.jobKey.localeCompare(b.jobKey);
      if (sort === 'price_desc') return b.bestPrice - a.bestPrice || a.bestUrgency - b.bestUrgency || a.jobKey.localeCompare(b.jobKey);
      return a.bestUrgency - b.bestUrgency || (a.task.due || '9999-12-31').localeCompare(b.task.due || '9999-12-31') || a.jobKey.localeCompare(b.jobKey);
    });

    const bestUrgency = Math.min(...jobs.map(j => j.bestUrgency));
    const bestPrice = sort === 'price_desc'
      ? Math.max(...jobs.map(j => j.bestPrice))
      : Math.min(...jobs.map(j => j.bestPrice));
    groups.push({ unitId, unit, jobs, replyCount, unreadCount, bestUrgency, bestPrice, hasUnsafe, hasOverdue });
  }

  groups.sort((a, b) => {
    if (sort === 'price_asc') {
      return a.bestPrice - b.bestPrice || a.bestUrgency - b.bestUrgency ||
        a.unit.building.localeCompare(b.unit.building) ||
        a.unit.unit.localeCompare(b.unit.unit, 'en', { numeric: true });
    }
    if (sort === 'price_desc') {
      return b.bestPrice - a.bestPrice || a.bestUrgency - b.bestUrgency ||
        a.unit.building.localeCompare(b.unit.building) ||
        a.unit.unit.localeCompare(b.unit.unit, 'en', { numeric: true });
    }
    return Number(b.unreadCount > 0) - Number(a.unreadCount > 0) ||
      a.bestUrgency - b.bestUrgency ||
      a.unit.building.localeCompare(b.unit.building) ||
      a.unit.unit.localeCompare(b.unit.unit, 'en', { numeric: true });
  });
  return groups;
}

export default function Inbox({
  portfolio, section, selectSection, open, openThread, markRead, replyControls,
}: Props) {
  const { units, contractors, asOf } = portfolio;
  const groups = inboxSections.map(name => {
    const entries = inboxEntries(units, asOf, name);
    return { name, entries, unread: entries.filter(entry => entry.unread).length };
  });
  const entries = groups.find(group => group.name === section)!.entries;

  function activate(entry: InboxEntry) {
    const { reply, unit } = entry;
    if (reply?.threadId && !isSample(reply) && openThread) {
      openThread(reply.threadId, reply.replyId, unit);
    } else {
      open(unit);
    }
    if (entry.unread) markRead?.(entry);
  }

  function renderReplyRow(entry: InboxEntry, nested: boolean) {
    const { unit, reply, at, unread } = entry;
    const task = entryTask(entry);
    const sender = contractors.find(c => c.contractorId === (reply?.contractorId ?? task.quote?.contractorId));
    const title = sender?.name ?? entry.title ?? (task.status === 'Open' ? task.kind : task.status);
    const senderTrade = sender?.trade ?? (reply && !isSample(reply) ? 'Live thread' : 'Quote reply');
    const day = unit.localDay ?? asOf;
    const date = at
      ? new Date(at).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })
      : task.due === day ? 'Today' : task.due ? shortDate(task.due) : 'Sample';
    const level = urgency(task, day);
    const isUnsafe = level === 'Unsafe';
    const isOverdue = level === 'Overdue';
    const live = !!(reply?.threadId && !isSample(reply));

    return <Pressable
      accessibilityRole="button"
      onPress={() => activate(entry)}
      style={({ pressed }) => [
        styles.msgRow,
        nested && styles.msgRowNested,
        unread && styles.msgRowUnread,
        pressed && styles.rowPressed,
      ]}
    >
      <View style={nested ? styles.msgAvatarWrapSm : styles.msgAvatarWrap}>
        <View style={[nested ? styles.msgAvatarSm : styles.msgAvatar, unread && styles.msgAvatarUnread]}>
          <Text style={[nested ? styles.msgAvatarTextSm : styles.msgAvatarText, unread && { color: '#ffffff' }]}>
            {initials(title)}
          </Text>
        </View>
        {!nested && (
          <View style={styles.msgBadgeDot}>
            <Feather name={live ? 'mail' : 'message-circle'} size={9} color={palette.primary} />
          </View>
        )}
      </View>

      <View style={styles.msgBody}>
        <View style={styles.msgTopLine}>
          <Text style={[styles.msgSender, unread && { fontWeight: '700' }]} numberOfLines={2}>
            {unread ? 'UNREAD · ' + title.toUpperCase() : title}
          </Text>
          <Text style={[
            styles.msgDate,
            ui.num,
            !nested && isUnsafe && { color: palette.danger, fontWeight: '600' },
          ]} numberOfLines={1}>
            {date}
          </Text>
        </View>
        <Text style={styles.msgPreview} numberOfLines={reply ? 4 : 2}>
          {reply?.body ?? task.quote?.reply ?? task.description}
        </Text>
        <View style={styles.msgFoot}>
          <View style={[ui.row, { gap: 5, flex: 1 }]}>
            {!nested && (isUnsafe || isOverdue) && (
              <View style={[styles.urgencyDot, { backgroundColor: isUnsafe ? palette.danger : palette.brassSolid }]} />
            )}
            <Text style={styles.msgContext} numberOfLines={1}>
              {nested
                ? [reply?.subject && reply.subject !== title ? reply.subject : senderTrade].filter(Boolean).join(' · ')
                : `${unit.building} · ${unit.unit}  ·  ${reply?.subject && reply.subject !== title ? reply.subject : senderTrade}`}
            </Text>
          </View>
          {task.quote && (
            <Text style={[styles.msgAmount, ui.num]}>
              {formatCad(task.quote.cents)}
            </Text>
          )}
        </View>
      </View>
    </Pressable>;
  }

  const controlsBar = section === 'Replies' && replyControls ? (
    <View style={styles.controlsBar}>
      <View style={styles.modeTrack} accessibilityRole="tablist" accessibilityLabel="Reply view mode">
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel="By property"
          aria-selected={replyControls.mode === 'property'}
          onPress={() => replyControls.setMode('property')}
          style={[styles.modeBtn, replyControls.mode === 'property' && styles.modeBtnActive]}
        >
          <Feather name="home" size={13} color={replyControls.mode === 'property' ? palette.ink : palette.muted} />
          <Text style={[styles.modeText, replyControls.mode === 'property' && styles.modeTextActive]}>
            By property
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel="All messages"
          aria-selected={replyControls.mode === 'all'}
          onPress={() => replyControls.setMode('all')}
          style={[styles.modeBtn, replyControls.mode === 'all' && styles.modeBtnActive]}
        >
          <Feather name="message-square" size={13} color={replyControls.mode === 'all' ? palette.ink : palette.muted} />
          <Text style={[styles.modeText, replyControls.mode === 'all' && styles.modeTextActive]}>
            All messages
          </Text>
        </Pressable>
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.sortRow}>
        <Text style={styles.sortLabel}>Sort</Text>
        {sortOptions.map(opt => {
          const active = replyControls.sort === opt.key;
          return <Pressable
            key={opt.key}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => replyControls.setSort(opt.key)}
            style={[styles.sortChip, active && styles.sortChipActive]}
          >
            <Text style={[styles.sortChipText, active && styles.sortChipTextActive]}>{opt.label}</Text>
          </Pressable>;
        })}
      </ScrollView>
    </View>
  ) : null;

  const empty = (
    <View style={styles.empty}>
      <View style={styles.emptyIcon}>
        <Feather name="inbox" size={20} color={palette.mutedSoft} />
      </View>
      <Text style={styles.emptyTitle}>All caught up</Text>
      <Text style={styles.emptySub}>No updates in this section.</Text>
    </View>
  );

  const groupedMode = section === 'Replies' && replyControls?.mode === 'property';
  const sortedReplies = section === 'Replies' && replyControls
    ? [...entries].sort(compareBySort(replyControls.sort, asOf))
    : entries;

  return <>
    <View style={styles.tabRow} accessibilityRole="tablist" accessibilityLabel="Inbox sections">
      {groups.map(({ name, unread, entries: groupEntries }) => {
        const active = section === name;
        const label = name === 'Work updates' ? 'Updates' : name;
        return <Pressable
          key={name}
          accessibilityRole="tab"
          aria-selected={active}
          accessibilityLabel={unread ? name + ', ' + unread + ' unread' : name}
          style={[styles.tabItem, active && styles.tabItemActive]}
          onPress={() => selectSection(name)}
        >
          <Text style={[styles.tabText, active && styles.tabTextActive]}>{label}</Text>
          <Text style={[styles.tabCount, ui.num, active && styles.tabCountActive]}>
            {unread ? `${groupEntries.length} · ${unread}` : groupEntries.length}
          </Text>
        </Pressable>;
      })}
    </View>

    {groupedMode && replyControls ? (
      <FlatList
        key={'replies-property-' + replyControls.sort}
        data={groupRepliesByProperty(entries, replyControls.sort, asOf)}
        style={styles.propertyList}
        contentContainerStyle={styles.propertyListContent}
        keyExtractor={g => g.unitId}
        ListHeaderComponent={controlsBar ? <View style={{ marginHorizontal: -16, marginTop: -14, marginBottom: 4 }}>{controlsBar}</View> : null}
        ListEmptyComponent={empty}
        renderItem={({ item: group }) => {
          const collapsed = !!replyControls.collapsed[group.unitId];
          const dotColor = group.hasUnsafe ? palette.danger : group.unreadCount > 0 ? palette.primary : group.hasOverdue ? palette.brassSolid : null;
          const metaText = group.jobs.length > 1
            ? `${group.jobs.length} jobs · ${group.replyCount} ${group.replyCount === 1 ? 'reply' : 'replies'}`
            : `${group.replyCount} ${group.replyCount === 1 ? 'reply' : 'replies'}`;
          return <View style={styles.propertyCard}>
            <Pressable
              accessibilityRole="button"
              aria-expanded={!collapsed}
              onPress={() => replyControls.toggleUnit(group.unitId)}
              style={({ pressed }) => [styles.propertyHeader, pressed && { backgroundColor: palette.canvas }]}
            >
              <View style={[ui.row, { gap: 8, flex: 1 }]}>
                {dotColor && <View style={[styles.propertyDot, { backgroundColor: dotColor }]} />}
                <Text style={styles.propertyTitle} numberOfLines={1}>
                  {group.unit.building} · {group.unit.unit}
                </Text>
              </View>
              <View style={[ui.row, { gap: 6 }]}>
                <Text style={[styles.propertySub, ui.num]}>{metaText}</Text>
                <Feather name={collapsed ? 'chevron-down' : 'chevron-up'} size={16} color={palette.mutedSoft} />
              </View>
            </Pressable>

            {!collapsed && group.jobs.map((job, jIndex) => {
              const level = urgencyOrder[job.bestUrgency];
              const isUnsafe = level === 'Unsafe';
              const isOverdue = level === 'Overdue';
              const isToday = level === 'Due today';
              const jobTone = isUnsafe ? palette.danger : isOverdue ? palette.brass : isToday ? palette.primary : palette.muted;
              const jobWhen = isUnsafe ? 'Unsafe' : isOverdue ? 'Overdue' : isToday ? 'Today' : job.task.due ? shortDate(job.task.due) : 'Undated';
              const priceRange = job.messages.length > 1 && job.minPrice !== null && job.maxPrice !== null
                ? (job.minPrice === job.maxPrice ? formatCad(job.minPrice) : `${formatCad(job.minPrice)}–${formatCad(job.maxPrice)}`)
                : null;
              return <View key={job.jobKey} style={[styles.jobBlock, jIndex > 0 && styles.jobDivider]}>
                <View style={styles.jobHeader}>
                  <Text style={styles.jobTitle} numberOfLines={1}>
                    {job.task.description}
                    {job.messages.length > 1 ? ` · ${job.messages.length} replies` : ''}
                  </Text>
                  <Text style={[styles.jobUrgency, ui.num, { color: jobTone }]}>
                    {priceRange ? `${priceRange} · ${jobWhen}` : jobWhen}
                  </Text>
                </View>
                {job.messages.map((msg, mIndex) => (
                  <View key={msg.id}>
                    {mIndex > 0 && <View style={styles.dividerNested} />}
                    {renderReplyRow(msg, true)}
                  </View>
                ))}
              </View>;
            })}
          </View>;
        }}
      />
    ) : (
      <FlatList
        key={section + (replyControls ? '-' + replyControls.sort : '')}
        data={section === 'Replies' ? sortedReplies : entries}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        keyExtractor={entry => entry.id}
        ListHeaderComponent={controlsBar}
        ItemSeparatorComponent={() => (
          <View style={[
            styles.divider,
            section === 'Replies' ? styles.dividerReply
              : section === 'Moves' ? styles.dividerMove
                : styles.dividerUpdate,
          ]} />
        )}
        ListEmptyComponent={empty}
        renderItem={({ item }) => {
          if (section === 'Replies') return renderReplyRow(item, false);

          const { unit, task, at, unread } = item;
          const day = unit.localDay ?? asOf;
          const level = urgency(task, day);
          const isUnsafe = level === 'Unsafe';
          const isOverdue = task.due !== null && task.due < day;
          const isToday = task.due === day;

          if (section === 'Moves') {
            const dp = dateParts(task.due);
            const headerTint = isOverdue ? palette.brassSolid : isToday ? palette.primary : palette.ink;
            const dateMeta = isToday ? 'Due today'
              : isOverdue ? 'Overdue'
                : task.due ? 'Due ' + shortDate(task.due) : 'No due date';
            return <Pressable
              accessibilityRole="button"
              onPress={() => activate(item)}
              style={({ pressed }) => [styles.moveRow, unread && styles.msgRowUnread, pressed && styles.rowPressed]}
            >
              <View style={[styles.calTile, isOverdue && { borderColor: palette.brassBorder }]}>
                <View style={[styles.calHead, { backgroundColor: dp ? headerTint : palette.mutedSoft }]}>
                  <Text style={styles.calMonth}>{dp ? dp.month : 'TBD'}</Text>
                </View>
                <View style={styles.calBody}>
                  <Text style={[styles.calDay, ui.num, isOverdue && { color: palette.brass }]}>
                    {dp ? dp.day : '—'}
                  </Text>
                </View>
              </View>

              <View style={styles.moveContent}>
                <View style={ui.between}>
                  <Text style={styles.moveTitle} numberOfLines={1}>
                    {unit.building} · {unit.unit}
                  </Text>
                  <Text style={[
                    styles.moveStatus,
                    isOverdue && { color: palette.brass, fontWeight: '600' },
                    isToday && { color: palette.primary, fontWeight: '600' },
                  ]}>
                    {dateMeta}
                  </Text>
                </View>
                <Text style={styles.moveSub} numberOfLines={1}>{task.description}</Text>
                <Text style={[styles.moveKind, unread && { color: palette.primary, fontWeight: '600' }]}>
                  {unread ? 'UNREAD · ' : ''}{item.title ?? task.kind + ' inspection'}
                </Text>
              </View>

              <Feather name="chevron-right" size={16} color={palette.mutedSoft} />
            </Pressable>;
          }

          const dateLabel = at
            ? new Date(at).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })
            : isToday ? 'Due today' : task.due ? shortDate(task.due) : 'No date';
          return <Pressable
            accessibilityRole="button"
            onPress={() => activate(item)}
            style={({ pressed }) => [styles.updRow, unread && styles.msgRowUnread, pressed && styles.rowPressed]}
          >
            <View style={[styles.updIcon, isUnsafe && styles.updIconUnsafe]}>
              <Feather
                name={isUnsafe ? 'alert-triangle' : task.kind === 'Repair' ? 'tool' : 'check-square'}
                size={15}
                color={isUnsafe ? palette.danger : palette.body}
              />
            </View>

            <View style={styles.updContent}>
              <View style={ui.between}>
                <Text style={styles.updTitle} numberOfLines={1}>
                  {unit.building} · {unit.unit}
                </Text>
                <Text style={[
                  styles.updDate,
                  ui.num,
                  isUnsafe && { color: palette.danger, fontWeight: '600' },
                  !isUnsafe && isOverdue && { color: palette.brass, fontWeight: '500' },
                ]}>
                  {isUnsafe ? 'Unsafe' : dateLabel}
                </Text>
              </View>
              <Text style={styles.updDesc} numberOfLines={1}>{task.description}</Text>
              <View style={[ui.row, { gap: 6, marginTop: 1 }]}>
                {unread && <Text style={[styles.updMeta, { color: palette.primary, fontWeight: '700' }]}>UNREAD</Text>}
                <Text style={styles.updMeta}>{task.status}</Text>
                <Text style={styles.updMetaDot}>·</Text>
                <Text style={styles.updMeta}>{task.kind}</Text>
              </View>
            </View>

            <Feather name="chevron-right" size={15} color={palette.mutedSoft} />
          </Pressable>;
        }}
      />
    )}
  </>;
}

const styles = StyleSheet.create({
  tabRow: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    borderBottomColor: palette.lineSoft,
    backgroundColor: palette.surface,
    gap: 8,
  },
  tabItem: {
    flexDirection: 'row',
    flexShrink: 1,
    flexWrap: 'wrap',
    alignItems: 'center',
    alignContent: 'center',
    justifyContent: 'center',
    minHeight: 48,
    gap: 4,
    paddingVertical: 6,
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  tabItemActive: {
    borderBottomColor: palette.primary,
  },
  tabText: {
    fontSize: 14,
    fontWeight: '500',
    color: palette.muted,
    letterSpacing: -0.1,
  },
  tabTextActive: {
    color: palette.ink,
    fontWeight: '600',
  },
  tabCount: {
    fontSize: 12,
    fontWeight: '500',
    color: palette.mutedSoft,
  },
  tabCountActive: {
    color: palette.primary,
    fontWeight: '600',
  },
  controlsBar: {
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 10,
    gap: 10,
    backgroundColor: palette.surface,
    borderBottomWidth: 1,
    borderBottomColor: palette.lineSoft,
  },
  modeTrack: {
    flexDirection: 'row',
    backgroundColor: palette.surfaceSubtle,
    borderRadius: 10,
    padding: 3,
    gap: 2,
  },
  modeBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
    borderRadius: 8,
  },
  modeBtnActive: {
    backgroundColor: palette.surface,
    ...shadowCard,
  },
  modeText: {
    flexShrink: 1,
    textAlign: 'center',
    fontSize: 13,
    fontWeight: '500',
    color: palette.muted,
  },
  modeTextActive: {
    color: palette.ink,
    fontWeight: '600',
  },
  sortRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sortLabel: {
    fontSize: 12,
    fontWeight: '500',
    color: palette.mutedSoft,
    marginRight: 2,
  },
  sortChip: {
    borderRadius: 999,
    borderWidth: 1,
    borderColor: palette.line,
    backgroundColor: palette.surface,
    paddingHorizontal: 11,
    minHeight: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sortChipActive: {
    backgroundColor: palette.ink,
    borderColor: palette.ink,
  },
  sortChipText: {
    fontSize: 12,
    fontWeight: '500',
    color: palette.body,
  },
  sortChipTextActive: {
    color: '#ffffff',
    fontWeight: '600',
  },
  propertyList: {
    flex: 1,
    backgroundColor: palette.canvas,
  },
  propertyListContent: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 32,
    gap: 14,
  },
  propertyCard: {
    backgroundColor: palette.surface,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: palette.line,
    overflow: 'hidden',
    ...shadowCard,
  },
  propertyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: palette.surface,
    borderBottomWidth: 1,
    borderBottomColor: palette.lineSoft,
  },
  propertyDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  propertyTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: palette.ink,
    letterSpacing: -0.25,
    flexShrink: 1,
  },
  propertySub: {
    fontSize: 12.5,
    fontWeight: '500',
    color: palette.muted,
  },
  jobBlock: {
    backgroundColor: palette.surface,
    paddingTop: 12,
  },
  jobDivider: {
    borderTopWidth: 1,
    borderTopColor: palette.line,
  },
  jobHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingBottom: 4,
  },
  jobTitle: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '600',
    color: palette.muted,
    letterSpacing: 0.1,
  },
  jobUrgency: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  list: {
    flex: 1,
    backgroundColor: palette.surface,
  },
  listContent: {
    paddingBottom: 24,
  },
  rowPressed: {
    backgroundColor: palette.canvas,
  },
  divider: {
    height: 1,
    backgroundColor: palette.lineSoft,
  },
  dividerReply: {
    marginLeft: 80,
  },
  dividerNested: {
    height: 1,
    backgroundColor: palette.lineSoft,
    marginLeft: 72,
    marginRight: 16,
  },
  dividerMove: {
    marginLeft: 76,
  },
  dividerUpdate: {
    marginLeft: 68,
  },
  msgRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: palette.surface,
  },
  msgRowNested: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 16,
    gap: 12,
  },
  msgRowUnread: {
    backgroundColor: palette.primarySoft,
  },
  msgAvatarWrap: {
    position: 'relative',
    width: 48,
    height: 48,
    marginTop: 1,
  },
  msgAvatarWrapSm: {
    width: 44,
    height: 44,
    marginTop: 1,
  },
  msgAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  msgAvatarSm: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  msgAvatarUnread: {
    backgroundColor: palette.primary,
  },
  msgAvatarText: {
    fontSize: 15,
    fontWeight: '600',
    color: palette.primary,
    letterSpacing: 0.2,
  },
  msgAvatarTextSm: {
    fontSize: 14,
    fontWeight: '600',
    color: palette.primary,
    letterSpacing: 0.2,
  },
  msgBadgeDot: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: palette.surface,
    borderWidth: 1.5,
    borderColor: palette.lineSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  msgBody: {
    flex: 1,
    gap: 3,
  },
  msgTopLine: {
    gap: 2,
  },
  msgSender: {
    fontSize: 14.5,
    fontWeight: '600',
    color: palette.ink,
    letterSpacing: -0.2,
  },
  msgDate: {
    fontSize: 11.5,
    color: palette.muted,
    fontWeight: '400',
  },
  msgPreview: {
    fontSize: 13.5,
    color: palette.body,
    lineHeight: 19,
  },
  msgFoot: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 2,
  },
  urgencyDot: {
    width: 5.5,
    height: 5.5,
    borderRadius: 2.75,
  },
  msgContext: {
    flex: 1,
    fontSize: 12,
    color: palette.muted,
  },
  msgAmount: {
    fontFamily: fonts.mono,
    fontSize: 12,
    fontWeight: '600',
    color: palette.ink,
    backgroundColor: palette.surfaceSubtle,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    borderRadius: 6,
    overflow: 'hidden',
  },
  moveRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: palette.surface,
  },
  calTile: {
    width: 42,
    height: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: palette.line,
    overflow: 'hidden',
    backgroundColor: palette.surface,
  },
  calHead: {
    height: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calMonth: {
    fontSize: 8.5,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: 0.7,
  },
  calBody: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calDay: {
    fontSize: 16.5,
    fontWeight: '600',
    color: palette.ink,
    letterSpacing: -0.3,
  },
  moveContent: {
    flex: 1,
    gap: 2,
  },
  moveTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: palette.ink,
    letterSpacing: -0.2,
  },
  moveStatus: {
    fontSize: 12,
    color: palette.muted,
    fontWeight: '500',
  },
  moveSub: {
    fontSize: 13.5,
    color: palette.body,
  },
  moveKind: {
    fontSize: 12,
    color: palette.muted,
  },
  updRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 14,
    backgroundColor: palette.surface,
  },
  updIcon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: palette.surfaceSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  updIconUnsafe: {
    backgroundColor: palette.dangerSoft,
  },
  updContent: {
    flex: 1,
    gap: 2,
  },
  updTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: palette.ink,
    letterSpacing: -0.2,
  },
  updDate: {
    fontSize: 12,
    color: palette.muted,
  },
  updDesc: {
    fontSize: 13.5,
    color: palette.body,
  },
  updMeta: {
    fontSize: 12,
    color: palette.muted,
  },
  updMetaDot: {
    fontSize: 12,
    color: palette.mutedSoft,
  },
  empty: {
    alignItems: 'center',
    paddingVertical: 64,
    gap: 8,
  },
  emptyIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: palette.surfaceSubtle,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: palette.ink,
  },
  emptySub: {
    fontSize: 13.5,
    color: palette.muted,
  },
});
