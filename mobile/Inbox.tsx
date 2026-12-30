import React, { useMemo, useState } from 'react';
import {
  FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, View,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Portfolio, Task, Unit, shortDate } from './data';
import { InboxSection, inboxEntries, inboxSections, urgency, urgencyOrder } from './work';
import { fonts, initials, palette, shadowCard, shadowFloat, ui } from './theme';

type Props = {
  portfolio: Portfolio;
  section: InboxSection;
  selectSection: (section: InboxSection) => void;
  open: (unit: Unit) => void;
};

type ReplyMode = 'property' | 'all';
type ReplySort = 'urgency' | 'price_asc' | 'price_desc';

type InboxEntry = { unit: Unit; task: Task };

type SelectedReply = {
  unit: Unit;
  task: Task;
  senderName: string;
  senderTrade: string;
  senderEmail: string;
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

function urgencyRank(task: Task, asOf: string) {
  return urgencyOrder.indexOf(urgency(task, asOf));
}

function compareByUrgency(asOf: string) {
  return (a: InboxEntry, b: InboxEntry) =>
    urgencyRank(a.task, asOf) - urgencyRank(b.task, asOf) ||
    (a.task.due || '9999-12-31').localeCompare(b.task.due || '9999-12-31') ||
    a.unit.unit.localeCompare(b.unit.unit, 'en', { numeric: true }) ||
    a.unit.building.localeCompare(b.unit.building) ||
    a.task.taskId.localeCompare(b.task.taskId);
}

function compareBySort(sort: ReplySort, asOf: string) {
  const byUrgency = compareByUrgency(asOf);
  return (a: InboxEntry, b: InboxEntry) => {
    if (sort === 'price_asc') {
      const pa = a.task.quote?.cents ?? Number.MAX_SAFE_INTEGER;
      const pb = b.task.quote?.cents ?? Number.MAX_SAFE_INTEGER;
      return pa - pb || byUrgency(a, b);
    }
    if (sort === 'price_desc') {
      const pa = a.task.quote?.cents ?? -1;
      const pb = b.task.quote?.cents ?? -1;
      return pb - pa || byUrgency(a, b);
    }
    return byUrgency(a, b);
  };
}

function entryJobKey(entry: InboxEntry) {
  const withOrder = entry.task as Task & { workOrderId?: string | null };
  return withOrder.workOrderId ? `wo:${withOrder.workOrderId}` : `task:${entry.task.taskId}`;
}

function entryMessageKey(entry: InboxEntry, index: number) {
  const withReply = entry.task as Task & { replyId?: string | null };
  if (withReply.replyId) return withReply.replyId;
  return `${entry.unit.unitId}:${entry.task.taskId}:${entry.task.quote?.contractorId ?? 'none'}:${index}`;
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
    let hasUnsafe = false;
    let hasOverdue = false;

    for (const [jobKey, rawMsgs] of jobMap.entries()) {
      const messages = [...rawMsgs].sort(msgComparator);
      const bestUrgency = Math.min(...messages.map(m => urgencyRank(m.task, asOf)));
      const level = urgencyOrder[bestUrgency];
      if (level === 'Unsafe') hasUnsafe = true;
      if (level === 'Overdue') hasOverdue = true;
      const task = messages.find(m => urgencyRank(m.task, asOf) === bestUrgency)?.task ?? messages[0].task;
      const prices = messages
        .map(m => m.task.quote?.cents)
        .filter((v): v is number => v !== undefined && v !== null);
      const minPrice = prices.length ? Math.min(...prices) : null;
      const maxPrice = prices.length ? Math.max(...prices) : null;
      const bestPrice = sort === 'price_desc'
        ? (maxPrice ?? -1)
        : (minPrice ?? Number.MAX_SAFE_INTEGER);
      replyCount += messages.length;
      jobs.push({ jobKey, task, messages, bestUrgency, bestPrice, minPrice, maxPrice });
    }

    // Jobs inside each house sort by urgency first (or by price when a price sort is chosen).
    jobs.sort((a, b) => {
      if (sort === 'price_asc') {
        return a.bestPrice - b.bestPrice || a.bestUrgency - b.bestUrgency || a.jobKey.localeCompare(b.jobKey);
      }
      if (sort === 'price_desc') {
        return b.bestPrice - a.bestPrice || a.bestUrgency - b.bestUrgency || a.jobKey.localeCompare(b.jobKey);
      }
      return a.bestUrgency - b.bestUrgency ||
        (a.task.due || '9999-12-31').localeCompare(b.task.due || '9999-12-31') ||
        a.jobKey.localeCompare(b.jobKey);
    });

    const bestUrgency = Math.min(...jobs.map(j => j.bestUrgency));
    const bestPrice = sort === 'price_desc'
      ? Math.max(...jobs.map(j => j.bestPrice))
      : Math.min(...jobs.map(j => j.bestPrice));

    groups.push({ unitId, unit, jobs, replyCount, bestUrgency, bestPrice, hasUnsafe, hasOverdue });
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
    return a.bestUrgency - b.bestUrgency ||
      a.unit.building.localeCompare(b.unit.building) ||
      a.unit.unit.localeCompare(b.unit.unit, 'en', { numeric: true });
  });

  return groups;
}

function ReplySheet({
  item, asOf, onClose, onOpenUnit,
}: {
  item: SelectedReply;
  asOf: string;
  onClose: () => void;
  onOpenUnit: () => void;
}) {
  const { unit, task, senderName, senderTrade, senderEmail } = item;
  const dateText = task.due === asOf ? 'Today' : task.due ? shortDate(task.due) : 'Sample reply';
  return <Modal transparent animationType="slide" onRequestClose={onClose}>
    <View style={styles.modalBackdrop}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close message" />
      <View style={styles.threadSheet} accessibilityViewIsModal>
        <View style={styles.threadHandleWrap}>
          <View style={styles.threadHandle} />
        </View>

        <View style={styles.threadHeader}>
          <Pressable accessibilityRole="button" onPress={onClose} style={styles.threadBackBtn} hitSlop={8}>
            <Feather name="chevron-left" size={22} color={palette.ink} />
          </Pressable>
          <View style={styles.threadAvatar}>
            <Text style={styles.threadAvatarText}>{initials(senderName)}</Text>
          </View>
          <View style={{ flex: 1, gap: 1 }}>
            <Text style={styles.threadName} numberOfLines={1}>{senderName}</Text>
            <Text style={styles.threadMeta} numberOfLines={1}>
              {senderTrade} · {unit.building} {unit.unit}
            </Text>
          </View>
          <Pressable accessibilityRole="button" onPress={onOpenUnit} style={styles.threadUnitBtn}>
            <Text style={styles.threadUnitBtnText}>Unit</Text>
          </Pressable>
        </View>

        <ScrollView style={styles.threadCanvas} contentContainerStyle={styles.threadBody}>
          <View style={styles.dayPill}>
            <Text style={[styles.dayPillText, ui.num]}>{dateText}</Text>
          </View>

          <View style={styles.incomingGroup}>
            <View style={styles.bubbleMiniAvatar}>
              <Text style={styles.bubbleMiniAvatarText}>{initials(senderName)}</Text>
            </View>
            <View style={{ flex: 1, gap: 4, maxWidth: '86%' }}>
              <Text style={styles.bubbleSender}>{senderName}</Text>
              <View style={styles.bubble}>
                <Text style={styles.bubbleText}>{task.quote?.reply}</Text>
                <Text style={[styles.bubbleTime, ui.num]}>{dateText}</Text>
              </View>
            </View>
          </View>

          {task.quote && (
            <View style={styles.estimateCard}>
              <View style={ui.between}>
                <Text style={styles.estimateLabel}>Itemized quote</Text>
                <Text style={[styles.estimateAmount, ui.num]}>
                  {formatCad(task.quote.cents)} <Text style={styles.estimateCur}>CAD</Text>
                </Text>
              </View>
              <Text style={styles.estimateDesc}>{task.description}</Text>
              <View style={styles.estimateFoot}>
                <Text style={styles.estimateFootText} numberOfLines={1}>
                  {unit.building} · Unit {unit.unit}
                </Text>
                <Text style={styles.estimateStatus}>{task.status}</Text>
              </View>
            </View>
          )}

          <Text style={styles.threadNote}>
            Sample preview from {senderEmail}. Live reply threads and manual estimate edits connect in P4.
          </Text>
        </ScrollView>

        <View style={styles.threadFooter}>
          <View style={styles.composerFake}>
            <Text style={styles.composerPlaceholder}>Read-only preview · Replies connect in P4</Text>
          </View>
          <Pressable accessibilityRole="button" onPress={onOpenUnit} style={styles.openAptBtn}>
            <Text style={styles.openAptText}>Open apartment</Text>
            <Feather name="arrow-right" size={15} color="#ffffff" />
          </Pressable>
        </View>
      </View>
    </View>
  </Modal>;
}

export default function Inbox({ portfolio, section, selectSection, open }: Props) {
  const { units, contractors, asOf } = portfolio;
  const [activeReply, setActiveReply] = useState<SelectedReply | null>(null);
  const [replyMode, setReplyMode] = useState<ReplyMode>('property');
  const [replySort, setReplySort] = useState<ReplySort>('urgency');
  const [collapsedUnits, setCollapsedUnits] = useState<Record<string, boolean>>({});

  const rawEntries = useMemo(() => inboxEntries(units, asOf, section), [units, asOf, section]);
  const counts: Record<InboxSection, number> = useMemo(() => ({
    Moves: inboxEntries(units, asOf, 'Moves').length,
    Replies: inboxEntries(units, asOf, 'Replies').length,
    'Work updates': inboxEntries(units, asOf, 'Work updates').length,
  }), [units, asOf]);

  const sortedReplies = useMemo(() => {
    if (section !== 'Replies') return rawEntries;
    return [...rawEntries].sort(compareBySort(replySort, asOf));
  }, [section, rawEntries, replySort, asOf]);

  const propertyGroups = useMemo(() => {
    if (section !== 'Replies') return [];
    return groupRepliesByProperty(rawEntries, replySort, asOf);
  }, [section, rawEntries, replySort, asOf]);

  function openMessage(unit: Unit, task: Task) {
    const sender = contractors.find(c => c.contractorId === task.quote?.contractorId);
    setActiveReply({
      unit,
      task,
      senderName: sender?.name ?? 'Contractor',
      senderTrade: sender?.trade ?? 'Quote reply',
      senderEmail: sender?.email ?? 'contractor@example.invalid',
    });
  }

  function renderReplyRow(unit: Unit, task: Task, nested: boolean) {
    const sender = contractors.find(c => c.contractorId === task.quote?.contractorId);
    const senderName = sender?.name ?? 'Contractor';
    const senderTrade = sender?.trade ?? 'Quote reply';
    const isToday = task.due === asOf;
    const dateLabel = isToday ? 'Today' : task.due ? shortDate(task.due) : 'Sample';
    const level = urgency(task, asOf);
    const isUnsafe = level === 'Unsafe';
    const isOverdue = level === 'Overdue';

    return <Pressable
      accessibilityRole="button"
      onPress={() => openMessage(unit, task)}
      style={({ pressed }) => [
        styles.msgRow,
        nested && styles.msgRowNested,
        pressed && styles.rowPressed,
      ]}
    >
      <View style={nested ? styles.msgAvatarWrapSm : styles.msgAvatarWrap}>
        <View style={nested ? styles.msgAvatarSm : styles.msgAvatar}>
          <Text style={nested ? styles.msgAvatarTextSm : styles.msgAvatarText}>
            {initials(senderName)}
          </Text>
        </View>
        {!nested && (
          <View style={styles.msgBadgeDot}>
            <Feather name="message-circle" size={9} color={palette.primary} />
          </View>
        )}
      </View>

      <View style={styles.msgBody}>
        <View style={styles.msgTopLine}>
          <Text style={styles.msgSender} numberOfLines={1}>{senderName}</Text>
          <Text style={[
            styles.msgDate,
            ui.num,
            !nested && isUnsafe && { color: palette.danger, fontWeight: '600' },
          ]}>
            {dateLabel}
          </Text>
        </View>
        <Text style={styles.msgPreview} numberOfLines={2}>
          {task.quote?.reply ?? task.description}
        </Text>
        <View style={styles.msgFoot}>
          <View style={[ui.row, { gap: 5, flex: 1 }]}>
            {!nested && (isUnsafe || isOverdue) && (
              <View style={[styles.urgencyDot, { backgroundColor: isUnsafe ? palette.danger : palette.brassSolid }]} />
            )}
            <Text style={styles.msgContext} numberOfLines={1}>
              {nested ? senderTrade : `${unit.building} · ${unit.unit}  ·  ${senderTrade}`}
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

  return <View style={styles.root}>
    {/* Clean editorial underline tabs matching Airbnb / iOS Mail */}
    <View style={styles.tabRow} accessibilityRole="tablist">
      {inboxSections.map(name => {
        const active = section === name;
        const label = name === 'Work updates' ? 'Updates' : name;
        return <Pressable
          key={name}
          accessibilityRole="tab"
          accessibilityState={{ selected: active }}
          style={[styles.tabItem, active && styles.tabItemActive]}
          onPress={() => selectSection(name)}
        >
          <Text style={[styles.tabText, active && styles.tabTextActive]}>{label}</Text>
          <Text style={[styles.tabCount, ui.num, active && styles.tabCountActive]}>
            {counts[name]}
          </Text>
        </Pressable>;
      })}
    </View>

    {/* Replies controls: By property vs All messages + Urgency / Price sorting */}
    {section === 'Replies' && (
      <View style={styles.controlsBar}>
        <View style={styles.modeTrack} accessibilityRole="tablist" accessibilityLabel="Reply view mode">
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: replyMode === 'property' }}
            onPress={() => setReplyMode('property')}
            style={[styles.modeBtn, replyMode === 'property' && styles.modeBtnActive]}
          >
            <Feather
              name="home"
              size={13}
              color={replyMode === 'property' ? palette.ink : palette.muted}
            />
            <Text style={[styles.modeText, replyMode === 'property' && styles.modeTextActive]}>
              By property
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: replyMode === 'all' }}
            onPress={() => setReplyMode('all')}
            style={[styles.modeBtn, replyMode === 'all' && styles.modeBtnActive]}
          >
            <Feather
              name="message-square"
              size={13}
              color={replyMode === 'all' ? palette.ink : palette.muted}
            />
            <Text style={[styles.modeText, replyMode === 'all' && styles.modeTextActive]}>
              All messages
            </Text>
          </Pressable>
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.sortRow}
        >
          <Text style={styles.sortLabel}>Sort</Text>
          {sortOptions.map(opt => {
            const active = replySort === opt.key;
            return <Pressable
              key={opt.key}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setReplySort(opt.key)}
              style={[styles.sortChip, active && styles.sortChipActive]}
            >
              <Text style={[styles.sortChipText, active && styles.sortChipTextActive]}>
                {opt.label}
              </Text>
            </Pressable>;
          })}
        </ScrollView>
      </View>
    )}

    {section === 'Replies' && replyMode === 'property' ? (
      <FlatList
        key={'replies-property-' + replySort}
        data={propertyGroups}
        style={styles.propertyList}
        contentContainerStyle={styles.propertyListContent}
        keyExtractor={g => g.unitId}
        ListEmptyComponent={
          <View style={styles.empty}>
            <View style={styles.emptyIcon}>
              <Feather name="inbox" size={20} color={palette.mutedSoft} />
            </View>
            <Text style={styles.emptyTitle}>All caught up</Text>
            <Text style={styles.emptySub}>No contractor replies yet.</Text>
          </View>
        }
        renderItem={({ item: group }) => {
          const collapsed = !!collapsedUnits[group.unitId];
          const dotColor = group.hasUnsafe ? palette.danger : group.hasOverdue ? palette.brassSolid : null;
          const metaText = group.jobs.length > 1
            ? `${group.jobs.length} jobs · ${group.replyCount} ${group.replyCount === 1 ? 'reply' : 'replies'}`
            : `${group.replyCount} ${group.replyCount === 1 ? 'reply' : 'replies'}`;
          return <View style={styles.propertyCard}>
            {/* Level 1: Calm, airy property card header */}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: !collapsed }}
              onPress={() => setCollapsedUnits(prev => ({ ...prev, [group.unitId]: !prev[group.unitId] }))}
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
                <Feather
                  name={collapsed ? 'chevron-down' : 'chevron-up'}
                  size={16}
                  color={palette.mutedSoft}
                />
              </View>
            </Pressable>

            {/* Level 2: Clean single-line job header -> Level 3: Full-airiness message row */}
            {!collapsed && group.jobs.map((job, jIndex) => {
              const level = urgency(job.task, asOf);
              const isUnsafe = level === 'Unsafe';
              const isOverdue = level === 'Overdue';
              const isToday = level === 'Due today';
              const jobTone = isUnsafe ? palette.danger : isOverdue ? palette.brass : isToday ? palette.primary : palette.muted;
              const jobWhen = isUnsafe ? 'Unsafe' : isOverdue ? 'Overdue' : isToday ? 'Today' : job.task.due ? shortDate(job.task.due) : 'Undated';
              const priceRange = job.messages.length > 1 && job.minPrice !== null && job.maxPrice !== null
                ? (job.minPrice === job.maxPrice
                  ? formatCad(job.minPrice)
                  : `${formatCad(job.minPrice)}–${formatCad(job.maxPrice)}`)
                : null;
              return <View
                key={job.jobKey}
                style={[styles.jobBlock, jIndex > 0 && styles.jobDivider]}
              >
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
                  <View key={entryMessageKey(msg, mIndex)}>
                    {mIndex > 0 && <View style={styles.dividerNested} />}
                    {renderReplyRow(msg.unit, msg.task, true)}
                  </View>
                ))}
              </View>;
            })}
          </View>;
        }}
      />
    ) : (
      <FlatList
        key={section === 'Replies' ? 'replies-all-' + replySort : section}
        data={section === 'Replies' ? sortedReplies : rawEntries}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        keyExtractor={(entry, index) => entryMessageKey(entry, index)}
        ItemSeparatorComponent={() => (
          <View style={[
            styles.divider,
            section === 'Replies' ? styles.dividerReply
              : section === 'Moves' ? styles.dividerMove
                : styles.dividerUpdate,
          ]} />
        )}
        ListEmptyComponent={
          <View style={styles.empty}>
            <View style={styles.emptyIcon}>
              <Feather name="inbox" size={20} color={palette.mutedSoft} />
            </View>
            <Text style={styles.emptyTitle}>All caught up</Text>
            <Text style={styles.emptySub}>Nothing new in this section.</Text>
          </View>
        }
        renderItem={({ item: { unit, task } }) => {
          if (section === 'Replies') {
            return renderReplyRow(unit, task, false);
          }

          const level = urgency(task, asOf);
          const isUnsafe = level === 'Unsafe';
          const isOverdue = task.due !== null && task.due < asOf;
          const isToday = task.due === asOf;

          if (section === 'Moves') {
            const dp = dateParts(task.due);
            const headerTint = isOverdue ? palette.brassSolid : isToday ? palette.primary : palette.ink;
            const dateMeta = isToday ? 'Today'
              : isOverdue ? 'Overdue'
                : task.due ? 'Upcoming' : 'No date';
            return <Pressable
              accessibilityRole="button"
              onPress={() => open(unit)}
              style={({ pressed }) => [styles.moveRow, pressed && styles.rowPressed]}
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
                <Text style={styles.moveKind}>{task.kind} inspection</Text>
              </View>

              <Feather name="chevron-right" size={16} color={palette.mutedSoft} />
            </Pressable>;
          }

          const dateLabel = isToday ? 'Today' : task.due ? shortDate(task.due) : 'No date';
          return <Pressable
            accessibilityRole="button"
            onPress={() => open(unit)}
            style={({ pressed }) => [styles.updRow, pressed && styles.rowPressed]}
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

    {activeReply && (
      <ReplySheet
        item={activeReply}
        asOf={asOf}
        onClose={() => setActiveReply(null)}
        onOpenUnit={() => {
          const target = activeReply.unit;
          setActiveReply(null);
          open(target);
        }}
      />
    )}
  </View>;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: palette.surface,
  },
  tabRow: {
    flexDirection: 'row',
    paddingHorizontal: 20,
    borderBottomWidth: 1,
    borderBottomColor: palette.lineSoft,
    backgroundColor: palette.surface,
    gap: 24,
  },
  tabItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: 4,
    paddingBottom: 12,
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
    fontSize: 12.5,
    fontWeight: '500',
    color: palette.mutedSoft,
  },
  tabCountActive: {
    color: palette.primary,
    fontWeight: '600',
  },

  /* Replies mode & sort controls */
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
    minHeight: 34,
    borderRadius: 8,
  },
  modeBtnActive: {
    backgroundColor: palette.surface,
    ...shadowCard,
  },
  modeText: {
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

  /* Property -> Job -> Messages hierarchy (airy distinct cards) */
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

  /* Replies / Messages rows */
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
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 10,
  },
  msgSender: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: palette.ink,
    letterSpacing: -0.2,
  },
  msgDate: {
    fontSize: 12,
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

  /* Moves / Calendar rows */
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

  /* Work updates rows */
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

  /* Empty state */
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

  /* Message Thread Sheet */
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(23, 17, 21, 0.38)',
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  threadSheet: {
    width: '100%',
    maxWidth: 444,
    maxHeight: '86%',
    backgroundColor: palette.surface,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    overflow: 'hidden',
    ...shadowFloat,
  },
  threadHandleWrap: {
    alignItems: 'center',
    paddingTop: 9,
    paddingBottom: 2,
  },
  threadHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.lineStrong,
  },
  threadHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: palette.lineSoft,
  },
  threadBackBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  threadAvatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  threadAvatarText: {
    fontSize: 12.5,
    fontWeight: '600',
    color: palette.primary,
  },
  threadName: {
    fontSize: 15,
    fontWeight: '600',
    color: palette.ink,
    letterSpacing: -0.2,
  },
  threadMeta: {
    fontSize: 12,
    color: palette.muted,
  },
  threadUnitBtn: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: palette.surfaceSubtle,
    marginRight: 4,
  },
  threadUnitBtnText: {
    fontSize: 12.5,
    fontWeight: '600',
    color: palette.ink,
  },
  threadCanvas: {
    backgroundColor: palette.canvas,
  },
  threadBody: {
    padding: 16,
    gap: 14,
  },
  dayPill: {
    alignSelf: 'center',
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: palette.surfaceMuted,
  },
  dayPillText: {
    fontSize: 11,
    fontWeight: '600',
    color: palette.muted,
  },
  incomingGroup: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
  },
  bubbleMiniAvatar: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  bubbleMiniAvatarText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: palette.primary,
  },
  bubbleSender: {
    fontSize: 11.5,
    color: palette.muted,
    marginLeft: 4,
  },
  bubble: {
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.line,
    borderRadius: 18,
    borderBottomLeftRadius: 5,
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 5,
  },
  bubbleText: {
    fontSize: 14.5,
    lineHeight: 21,
    color: palette.ink,
  },
  bubbleTime: {
    fontSize: 10.5,
    color: palette.mutedSoft,
    alignSelf: 'flex-end',
  },
  estimateCard: {
    marginLeft: 34,
    backgroundColor: palette.surface,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: palette.line,
    padding: 14,
    gap: 6,
  },
  estimateLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: palette.muted,
  },
  estimateAmount: {
    fontSize: 17,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -0.3,
  },
  estimateCur: {
    fontSize: 11,
    fontWeight: '600',
    color: palette.muted,
  },
  estimateDesc: {
    fontSize: 14,
    fontWeight: '500',
    color: palette.ink,
  },
  estimateFoot: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: palette.lineSoft,
  },
  estimateFootText: {
    fontSize: 12,
    color: palette.muted,
  },
  estimateStatus: {
    fontSize: 12,
    fontWeight: '600',
    color: palette.primary,
  },
  threadNote: {
    fontSize: 11.5,
    lineHeight: 16.5,
    color: palette.mutedSoft,
    textAlign: 'center',
    paddingHorizontal: 12,
    paddingTop: 4,
  },
  threadFooter: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 16,
    backgroundColor: palette.surface,
    borderTopWidth: 1,
    borderTopColor: palette.lineSoft,
    gap: 10,
  },
  composerFake: {
    borderRadius: 999,
    backgroundColor: palette.canvas,
    borderWidth: 1,
    borderColor: palette.line,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  composerPlaceholder: {
    fontSize: 13,
    color: palette.mutedSoft,
  },
  openAptBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: palette.primary,
    borderRadius: 12,
    minHeight: 46,
  },
  openAptText: {
    fontSize: 14.5,
    fontWeight: '600',
    color: '#ffffff',
  },
});
