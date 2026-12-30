import React, { useEffect, useRef, useState } from 'react';
import {
  BackHandler, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet,
  Text, TextInput, View,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import Capture from './Capture';
import type { Item, Unit } from './data';
import { Draft, Edit, Observation, backStep, editItem, progress, scores, skipAI } from './drafts';
import { fonts, palette, ratingTone, roomIcon, shadowBar, shadowCard, shadowFloat, ui } from './theme';

export type InspectionProps = {
  unit: Unit;
  draft: Draft;
  change: (next: Draft) => boolean;
  saveFailed: boolean;
  exit: () => void;
  roomTools?: React.ReactNode;
  focusItem?: string;
};

const conditions = ['Unsafe', 'Poor', 'Fair', 'Good', 'Excellent'];
const shortConditions = ['Unsafe', 'Poor', 'Fair', 'Good', 'Great'];
const stepLabels = ['Capture', 'Review', 'Repairs', 'Contact'] as const;

function ProgressTrack({ current }: { current: 1 | 2 }) {
  return <View style={styles.trackRow}>
    {stepLabels.map((label, idx) => {
      const n = idx + 1;
      const done = n < current;
      const active = n === current;
      return <React.Fragment key={label}>
        {idx > 0 && <View style={[styles.trackLine, done && { backgroundColor: palette.primary }]} />}
        <View style={styles.trackNode}>
          <View style={[
            styles.trackDot,
            done && { backgroundColor: palette.primary, borderColor: palette.primary },
            active && { backgroundColor: palette.primary, borderColor: palette.primaryBorder, borderWidth: 3 },
          ]}>
            {done && <Feather name="check" size={8} color="#ffffff" />}
          </View>
          <Text style={[
            styles.trackLabel,
            active && { color: palette.primary, fontWeight: '700' },
            done && { color: palette.ink },
          ]}>
            {label}
          </Text>
        </View>
      </React.Fragment>;
    })}
  </View>;
}

export function ManualItem({ item, current, edit, children, moveIn }: {
  moveIn?: boolean;
  item: Item;
  current: Observation;
  edit: (value: Edit) => void;
  children: React.ReactNode;
}) {
  const note = useRef<TextInput>(null);
  const [needReason, setNeedReason] = useState(false);
  const uninspected = current.state === 'not_inspected';
  const curTone = ratingTone(current.rating);

  return <View style={[ui.card, uninspected && styles.cardUninspected]}>
    <View style={ui.between}>
      <Text style={[ui.heading, { flex: 1 }]}>{item.name}</Text>
      {!moveIn && <View style={styles.baselineBadge}>
        <Text style={[styles.baselineText, ui.num]}>
          In {item.rating === null ? '—' : `${item.rating}/5`}
        </Text>
      </View>}
    </View>

    {!moveIn && !!item.note && (
      <Text style={[ui.caption, { fontStyle: 'italic' }]}>Baseline: {item.note}</Text>
    )}

    {uninspected && (
      <View style={styles.notice}>
        <Text style={styles.warning}>Not inspected · {current.note}</Text>
        <Text style={ui.caption}>Rate this item after inspecting it to continue.</Text>
      </View>
    )}

    <View style={{ gap: 7 }}>
      <View style={ui.between}>
        <Text style={styles.label}>{moveIn ? 'Move-in condition' : 'Move-out condition'}</Text>
        <Text style={[
          styles.conditionText,
          ui.num,
          { color: current.rating ? curTone.fg : palette.mutedSoft },
        ]}>
          {current.rating ? `${current.rating}/5 · ${conditions[current.rating - 1]}` : 'Tap 1–5'}
        </Text>
      </View>
      <View style={styles.scores} accessibilityRole="radiogroup" accessibilityLabel={item.name + (moveIn ? ' move-in rating' : ' move-out rating')}>
        {scores.map(score => {
          const selected = current.rating === score;
          const tone = ratingTone(score);
          const selectedBg = tone.solid;
          return <Pressable
            key={score}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            accessibilityLabel={item.name + ' · ' + score + ' ' + conditions[score - 1]}
            onPress={() => { setNeedReason(false); edit({ rating: score }); }}
            style={({ pressed }) => [
              styles.score,
              selected && { backgroundColor: selectedBg, borderColor: selectedBg },
              pressed && !selected && { backgroundColor: tone.bg, borderColor: tone.border },
            ]}
          >
            <Text style={[styles.scoreNum, ui.num, selected && { color: '#ffffff' }]}>{score}</Text>
            <Text style={[styles.scoreSub, selected && { color: 'rgba(255,255,255,0.88)' }]} numberOfLines={1}>
              {shortConditions[score - 1]}
            </Text>
          </Pressable>;
        })}
      </View>
    </View>

    {!uninspected && <>
      <TextInput
        ref={note}
        multiline
        value={current.note}
        placeholder="Observation note or reason"
        placeholderTextColor={palette.mutedSoft}
        accessibilityLabel={item.name + (moveIn ? ' move-in note' : ' move-out note')}
        style={[ui.field, styles.note]}
        onChangeText={text => {
          if (text.trim()) setNeedReason(false);
          edit({ note: text });
        }}
      />
      {needReason && (
        <Text accessibilityRole="alert" style={styles.warning}>Enter a reason, then tap Not inspected again.</Text>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={item.name + ' · Not inspected'}
        style={styles.mutedBtn}
        onPress={() => {
          if (current.note.trim()) edit({ notInspected: true });
          else { setNeedReason(true); note.current?.focus(); }
        }}
      >
        <Feather name="slash" size={12} color={palette.muted} />
        <Text style={styles.mutedBtnText}>Not inspected</Text>
      </Pressable>
    </>}
    {children}
  </View>;
}

function ConfirmSkip({ cancel, confirm }: { cancel: () => void; confirm: () => void }) {
  return <Modal transparent onRequestClose={cancel}>
    <View style={styles.overlay}>
      <View style={styles.modalCard} accessibilityViewIsModal>
        <View style={styles.modalIcon}>
          <Feather name="edit-3" size={18} color={palette.primary} />
        </View>
        <Text accessibilityRole="header" style={[ui.heading, { fontSize: 17, lineHeight: 23 }]}>
          Are you sure you want to skip AI and enter ratings manually?
        </Text>
        <Text style={ui.body}>Your entries and evidence will stay in this draft.</Text>
        <View style={{ gap: 8, marginTop: 6 }}>
          <Pressable accessibilityRole="button" style={ui.action} onPress={confirm}>
            <Text style={ui.actionText}>Skip AI</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.modalCancel} onPress={cancel}>
            <Text style={[ui.linkText, { color: palette.body }]}>Cancel</Text>
          </Pressable>
        </View>
      </View>
    </View>
  </Modal>;
}

export const InspectionRoute = React.createContext(CaptureStep);

export default function Inspection(props: InspectionProps) {
  const Screen = React.useContext(InspectionRoute);
  return <Screen {...props} />;
}

export function CaptureStep({ unit, draft, change, saveFailed, exit, roomTools, focusItem }: InspectionProps) {
  const [confirming, setConfirming] = useState(false);
  const { rooms, room, next, remaining, total } = progress(draft);
  const review = draft.step === 'review';
  const canSkip = !review && !draft.skippedAI;
  const pct = total > 0 ? Math.round((100 * (total - remaining)) / total) : 100;

  function back() {
    const previous = backStep(draft);
    if (previous) change(previous);
    else exit();
  }

  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => { back(); return true; });
    return () => listener.remove();
  });

  const primary = next ? (room ? 'Next room' : 'Open ' + next.name)
    : !review ? 'Review ratings' : room ? 'All rooms' : 'Save draft and exit';
  function advance() {
    if (next) change({ ...draft, room: next.name });
    else if (!review) change({ ...draft, step: 'review', room: null });
    else if (room) change({ ...draft, room: null });
    else exit();
  }

  return <KeyboardAvoidingView style={{ flex: 1, backgroundColor: palette.canvas }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <View style={styles.header}>
      <View style={ui.between}>
        <Pressable accessibilityRole="button" style={styles.headerLink} onPress={back}>
          <Feather name="arrow-left" size={18} color={palette.ink} />
          <Text style={styles.backText}>Back</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.headerLink} onPress={exit}>
          <Text style={ui.linkText}>Save draft</Text>
        </Pressable>
      </View>

      <ProgressTrack current={review ? 2 : 1} />

      <View style={{ gap: 2 }}>
        <Text style={[ui.kicker, ui.num]}>
          {unit.building.toUpperCase()} · UNIT {unit.unit} · {unit.moveOutDate ?? 'MOVE-OUT'}
        </Text>
        <Text accessibilityRole="header" style={ui.title}>{room?.name ?? (review ? 'Review ratings' : 'Rooms')}</Text>
      </View>

      <View style={{ gap: 6 }}>
        <View style={ui.between}>
          <Text accessibilityLiveRegion="polite" style={[styles.progressLabel, ui.num]}>
            {total - remaining} of {total} rated · {remaining} remaining
          </Text>
          {!saveFailed && (
            <View style={[ui.row, { gap: 4 }]}>
              <Feather name="check" size={12} color={palette.primaryMid} />
              <Text style={[ui.caption, { color: palette.primaryMid, fontWeight: '600' }]}>Saved</Text>
            </View>
          )}
        </View>
        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${pct}%` }]} />
        </View>
      </View>

      {saveFailed && (
        <View style={[styles.notice, ui.between]}>
          <Text accessibilityRole="alert" style={[styles.warning, { flex: 1 }]}>
            Unsaved edits. Check storage before leaving.
          </Text>
          <Pressable accessibilityRole="button" style={styles.retryBtn} onPress={() => change(draft)}>
            <Text style={ui.linkText}>Retry save</Text>
          </Pressable>
        </View>
      )}
    </View>

    <ScrollView key={JSON.stringify([draft.step, draft.room, focusItem])} contentContainerStyle={ui.list}
      keyboardShouldPersistTaps="handled">
      {draft.skippedAI && (
        <View style={styles.infoStrip}>
          <Feather name="edit-3" size={13} color={palette.brass} />
          <Text style={[ui.caption, { color: palette.body }]}>AI skipped · Enter ratings manually.</Text>
        </View>
      )}

      {room ? <>
        {roomTools}
        {focusItem && (
          <View style={styles.notice}>
            <Text style={styles.warning}>
              Retake the photo for {room.rows.find(row => row.item.itemId === focusItem)?.item.name} below.
            </Text>
          </View>
        )}
        {[...room.rows]
          .sort((a, b) => Number(b.item.itemId === focusItem) - Number(a.item.itemId === focusItem))
          .map(({ item, current }) => (
            <ManualItem key={item.itemId} item={item} current={current}
              edit={value => change(editItem(draft, item.itemId, value))}>
              <Capture unit={unit} draft={draft} item={item} change={change} saveFailed={saveFailed} />
            </ManualItem>
          ))}
      </> : <>
        <Text style={[ui.body, { paddingHorizontal: 2 }]}>
          {remaining
            ? (review ? 'Rate each remaining item to continue.' : 'Choose a room to enter ratings and capture photos.')
            : 'All items rated. You can still edit any room.'}
        </Text>
        <View style={styles.roomGroup}>
          {rooms.map((group, idx) => {
            const done = group.remaining === 0;
            const ratedInRoom = group.rows.length - group.remaining;
            const roomPct = group.rows.length ? Math.round((100 * ratedInRoom) / group.rows.length) : 100;
            return <View key={group.name}>
              {idx > 0 && <View style={styles.roomDivider} />}
              <Pressable
                accessibilityRole="button"
                onPress={() => change({ ...draft, room: group.name })}
                style={({ pressed }) => [
                  styles.roomRow,
                  pressed && { backgroundColor: palette.surfacePressed },
                ]}
              >
                <View style={[styles.roomIcon, done && { backgroundColor: palette.primarySoft }]}>
                  <Feather
                    name={done ? 'check' : roomIcon(group.name)}
                    size={15}
                    color={palette.primary}
                  />
                </View>
                <View style={{ flex: 1, gap: 6 }}>
                  <View style={ui.between}>
                    <Text style={ui.heading}>{group.name}</Text>
                    <Text style={[ui.caption, ui.num, { fontFamily: fonts.mono, fontSize: 11.5 }, done && { color: palette.primary, fontWeight: '600' }]}>
                      {ratedInRoom}/{group.rows.length}
                    </Text>
                  </View>
                  <View style={styles.miniTrack}>
                    <View style={[styles.miniFill, { width: `${roomPct}%` }]} />
                  </View>
                </View>
                <Feather name="chevron-right" size={16} color={palette.lineStrong} />
              </Pressable>
            </View>;
          })}
        </View>
      </>}
    </ScrollView>

    <View style={styles.actions}>
      {canSkip && (
        <Pressable accessibilityRole="button" style={styles.ghostBtn} onPress={() => setConfirming(true)}>
          <Text style={[ui.linkText, { color: palette.body }]}>Skip AI</Text>
        </Pressable>
      )}
      {!review && draft.skippedAI && next && (
        <Pressable accessibilityRole="button" style={styles.ghostBtn}
          onPress={() => change({ ...draft, step: 'review' })}>
          <Text style={ui.linkText}>Review</Text>
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        onPress={advance}
        style={({ pressed }) => [ui.action, { flex: 1 }, pressed && { backgroundColor: palette.primaryPressed }]}
      >
        <Text style={ui.actionText}>{primary}</Text>
        <Feather name="arrow-right" size={16} color="#ffffff" />
      </Pressable>
    </View>
    {confirming && <ConfirmSkip cancel={() => setConfirming(false)}
      confirm={() => { setConfirming(false); change(skipAI(draft)); }} />}
  </KeyboardAvoidingView>;
}

const styles = StyleSheet.create({
  header: {
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 12,
    gap: 10,
    backgroundColor: palette.canvas,
  },
  headerLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 38,
  },
  backText: {
    fontSize: 14.5,
    fontWeight: '600',
    color: palette.ink,
  },
  trackRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 4,
    paddingVertical: 4,
  },
  trackNode: {
    alignItems: 'center',
    gap: 5,
    width: 52,
  },
  trackDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: palette.surface,
    borderWidth: 1.5,
    borderColor: palette.lineStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  trackLine: {
    flex: 1,
    height: 1.5,
    backgroundColor: palette.lineStrong,
    marginTop: 6.25,
  },
  trackLabel: {
    fontSize: 10,
    fontWeight: '600',
    color: palette.mutedSoft,
    letterSpacing: 0.2,
  },
  progressLabel: {
    fontSize: 12.5,
    fontWeight: '600',
    color: palette.body,
  },
  progressTrack: {
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.line,
    overflow: 'hidden',
  },
  progressFill: {
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.primary,
  },
  infoStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: palette.brassSoft,
    borderWidth: 1,
    borderColor: palette.brassBorder,
  },
  roomGroup: {
    backgroundColor: palette.surface,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: palette.line,
    overflow: 'hidden',
    ...shadowCard,
  },
  roomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 14,
    minHeight: 62,
  },
  roomDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: palette.lineSoft,
    marginLeft: 62,
    marginRight: 14,
  },
  roomIcon: {
    width: 36,
    height: 36,
    borderRadius: 11,
    backgroundColor: palette.surfaceSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniTrack: {
    height: 3.5,
    borderRadius: 2,
    backgroundColor: palette.lineSoft,
    overflow: 'hidden',
  },
  miniFill: {
    height: 3.5,
    borderRadius: 2,
    backgroundColor: palette.primary,
  },
  cardUninspected: {
    borderColor: palette.brassBorder,
    borderLeftWidth: 3,
    borderLeftColor: palette.brassSolid,
  },
  baselineBadge: {
    backgroundColor: palette.surfaceSubtle,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
  },
  baselineText: {
    fontFamily: fonts.mono,
    fontSize: 11,
    fontWeight: '600',
    color: palette.body,
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
    color: palette.body,
  },
  conditionText: {
    fontFamily: fonts.mono,
    fontSize: 11.5,
    fontWeight: '600',
  },
  scores: {
    flexDirection: 'row',
    gap: 6,
  },
  score: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 52,
    borderRadius: 12,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.line,
    gap: 1,
  },
  scoreNum: {
    fontFamily: fonts.mono,
    fontSize: 15,
    fontWeight: '600',
    color: palette.ink,
  },
  scoreSub: {
    fontSize: 9.5,
    fontWeight: '600',
    color: palette.muted,
  },
  note: {
    paddingVertical: 10,
    fontSize: 14,
    color: palette.ink,
    minHeight: 44,
    textAlignVertical: 'top',
  },
  mutedBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    alignSelf: 'flex-start',
  },
  mutedBtnText: {
    color: palette.muted,
    fontSize: 12.5,
    fontWeight: '600',
  },
  retryBtn: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  actions: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    backgroundColor: palette.surface,
    borderTopColor: palette.line,
    borderTopWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    ...shadowBar,
  },
  ghostBtn: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: palette.line,
    backgroundColor: palette.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  notice: {
    padding: 11,
    borderRadius: 10,
    borderLeftWidth: 2,
    borderLeftColor: palette.brassSolid,
    backgroundColor: palette.brassSoft,
    gap: 3,
  },
  warning: {
    color: palette.warning,
    fontSize: 13,
    fontWeight: '600',
  },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(23, 17, 21, 0.44)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    maxWidth: 380,
    width: '100%',
    backgroundColor: palette.surface,
    borderRadius: 18,
    padding: 22,
    gap: 12,
    ...shadowFloat,
  },
  modalIcon: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
    ...shadowCard,
  },
  modalCancel: {
    minHeight: 42,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
