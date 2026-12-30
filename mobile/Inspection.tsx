import React, { useEffect, useRef, useState } from 'react';
import {
  BackHandler, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet,
  Text, TextInput, View,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import Capture from './Capture';
import type { Item, Unit } from './data';
import { Draft, Edit, Observation, backStep, editItem, progress, scores, skipAI } from './drafts';
import { ink, line, muted, teal, ui } from './theme';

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
  return <View style={ui.card}>
    <View style={ui.between}>
      <Text style={[ui.heading, { flex: 1 }]}>{item.name}</Text>
      {!moveIn && <Text style={ui.caption}>Move-in · {item.rating === null ? 'Unrated' : item.rating + '/5'}</Text>}
    </View>
    {uninspected && <View style={styles.notice}>
      <Text style={styles.warning}>Not inspected · {current.note}</Text>
      <Text style={ui.body}>Rate this item after inspecting it to continue.</Text>
    </View>}
    <Text style={ui.body}>{current.rating ? (moveIn ? 'Move-in · ' : 'Move-out · ') + conditions[current.rating - 1] : 'Rate item'}</Text>
    <View style={styles.scores} accessibilityRole="radiogroup" accessibilityLabel={item.name + (moveIn ? ' move-in rating' : ' move-out rating')}>
      {scores.map(score => {
        const selected = current.rating === score;
        return <Pressable key={score} accessibilityRole="radio" aria-checked={selected}
          accessibilityLabel={item.name + ' · ' + score + ' ' + conditions[score - 1]}
          onPress={() => { setNeedReason(false); edit({ rating: score }); }}
          style={[styles.score, selected && styles.selected]}>
          <Text style={[ui.heading, selected && styles.white]}>{score}</Text>
        </Pressable>;
      })}
    </View>
    {!uninspected && <>
      <TextInput ref={note} multiline value={current.note} placeholder="Add a note or reason"
        placeholderTextColor={muted} accessibilityLabel={item.name + (moveIn ? ' move-in note' : ' move-out note')}
        style={[ui.field, styles.note]} onChangeText={text => {
          if (text.trim()) setNeedReason(false);
          edit({ note: text });
        }} />
      {needReason && <Text accessibilityRole="alert" style={styles.warning}>Enter a reason, then tap Not inspected again.</Text>}
      <Pressable accessibilityRole="button" accessibilityLabel={item.name + ' · Not inspected'}
        style={styles.link} onPress={() => {
          if (current.note.trim()) edit({ notInspected: true });
          else { setNeedReason(true); note.current?.focus(); }
        }}>
        <Text style={styles.linkText}>Not inspected</Text>
      </Pressable>
    </>}
    {children}
  </View>;
}

function ConfirmSkip({ cancel, confirm }: { cancel: () => void; confirm: () => void }) {
  return <Modal transparent onRequestClose={cancel}>
    <View style={styles.overlay}>
      <View style={[ui.card, { maxWidth: 400, padding: 22, gap: 16 }]} accessibilityViewIsModal>
        <Text accessibilityRole="header" style={ui.heading}>Are you sure you want to skip AI and enter ratings manually?</Text>
        <Text style={ui.body}>Your entries and evidence will stay in this draft.</Text>
        <Pressable accessibilityRole="button" style={styles.primary} onPress={confirm}>
          <Text style={[ui.heading, styles.white]}>Skip AI</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={[styles.link, { alignSelf: 'center' }]} onPress={cancel}>
          <Text style={styles.linkText}>Cancel</Text>
        </Pressable>
      </View>
    </View>
  </Modal>;
}

// Apartment owns local persistence. App supplies the integrated screen stack.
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

  return <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <View style={[ui.header, { paddingTop: 4, gap: 6 }]}>
      <View style={ui.between}>
        <Pressable accessibilityRole="button" style={[ui.row, styles.link]} onPress={back}>
          <Feather name="arrow-left" size={18} color={teal} />
          <Text style={styles.linkText}>Back</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.link} onPress={exit}>
          <Text style={styles.linkText}>Save draft</Text>
        </Pressable>
      </View>
      <Text style={ui.caption}>{unit.building} · {unit.unit} · Move-out {unit.moveOutDate}</Text>
      <Text style={ui.kicker}>{review ? 'STEP 2 OF 4 · REVIEW' : 'STEP 1 OF 4 · CAPTURE'}</Text>
      <Text accessibilityRole="header" style={ui.title}>{room?.name ?? (review ? 'Review ratings' : 'Rooms')}</Text>
      <View style={ui.between}>
        <Text accessibilityLiveRegion="polite" style={ui.body}>{total - remaining}/{total} rated · {remaining} left</Text>
        {!saveFailed && <Text style={ui.caption}>Saved locally</Text>}
      </View>
      <View style={styles.track}>
        <View style={[styles.fill, { width: `${100 * (total - remaining) / total}%` }]} />
      </View>
      {saveFailed && <View style={[styles.notice, ui.between]}>
        <Text accessibilityRole="alert" style={[styles.warning, { flex: 1 }]}>Unsaved edits. Check storage before leaving.</Text>
        <Pressable accessibilityRole="button" style={styles.link} onPress={() => change(draft)}>
          <Text style={styles.linkText}>Retry save</Text>
        </Pressable>
      </View>}
    </View>

    <ScrollView key={JSON.stringify([draft.step, draft.room, focusItem])} contentContainerStyle={ui.list}
      keyboardShouldPersistTaps="handled">
      {draft.skippedAI && <Text style={ui.caption}>AI skipped · Enter ratings manually.</Text>}
      {room ? <>
        <Text style={ui.body}>{room.remaining} of {room.rows.length} left in this room</Text>
        <Text style={ui.caption}>1 Unsafe · 2 Poor · 3 Fair · 4 Good · 5 Excellent</Text>
        {roomTools}
        {focusItem && <Text style={ui.warning}>Retake the photo for {room.rows.find(row => row.item.itemId === focusItem)?.item.name} below.</Text>}
        {[...room.rows].sort((a, b) => Number(b.item.itemId === focusItem) - Number(a.item.itemId === focusItem)).map(({ item, current }) => <ManualItem key={item.itemId} item={item} current={current}
          edit={value => change(editItem(draft, item.itemId, value))}>
          <Capture unit={unit} draft={draft} item={item} change={change} saveFailed={saveFailed} />
        </ManualItem>)}
      </> : <>
        <Text style={ui.body}>{remaining ? (review ? 'Rate each remaining item to continue.'
          : 'Choose a room to enter ratings and notes.') : 'All items rated. You can still edit each room.'}</Text>
        {rooms.map(group => <Pressable key={group.name} accessibilityRole="button"
          onPress={() => change({ ...draft, room: group.name })} style={[ui.card, ui.between]}>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={ui.heading}>{group.name}</Text>
            <Text style={ui.caption}>{group.rows.length - group.remaining}/{group.rows.length} rated · {group.remaining} left</Text>
          </View>
          {!group.remaining && <Feather name="check-circle" size={19} color={teal} />}
          <Feather name="chevron-right" size={19} color={muted} />
        </Pressable>)}
      </>}
    </ScrollView>

    <View style={styles.actions}>
      {canSkip && <Pressable accessibilityRole="button" style={styles.link} onPress={() => setConfirming(true)}>
        <Text style={styles.linkText}>Skip AI</Text>
      </Pressable>}
      {!review && draft.skippedAI && next && <Pressable accessibilityRole="button" style={styles.link}
        onPress={() => change({ ...draft, step: 'review' })}>
        <Text style={styles.linkText}>Review</Text>
      </Pressable>}
      <Pressable accessibilityRole="button" onPress={advance} style={[styles.primary, { flex: 1 }]}>
        <Text style={[ui.heading, styles.white]}>{primary}</Text>
      </Pressable>
    </View>
    {confirming && <ConfirmSkip cancel={() => setConfirming(false)}
      confirm={() => { setConfirming(false); change(skipAI(draft)); }} />}
  </KeyboardAvoidingView>;
}

const styles = StyleSheet.create({
  link: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  linkText: { color: teal, fontSize: 16, fontWeight: '600' },
  primary: { backgroundColor: teal, borderRadius: 14, padding: 12, minHeight: 50, alignItems: 'center', justifyContent: 'center' },
  white: { color: 'white', textAlign: 'center' },
  actions: { paddingHorizontal: 18, paddingVertical: 12, backgroundColor: 'white', borderTopColor: line, borderTopWidth: 1,
    flexDirection: 'row', alignItems: 'center', gap: 18 },
  scores: { flexDirection: 'row', gap: 6 },
  score: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 46, borderRadius: 12, backgroundColor: '#e4ece9' },
  selected: { backgroundColor: teal },
  note: { paddingVertical: 10, fontSize: 16, color: ink, minHeight: 48, textAlignVertical: 'top' },
  track: { height: 5, borderRadius: 3, backgroundColor: line, marginVertical: 4 },
  fill: { height: 5, borderRadius: 3, backgroundColor: teal },
  notice: { padding: 10, borderRadius: 10, backgroundColor: '#fff0df', gap: 4 },
  warning: { color: '#86350a', fontSize: 15, fontWeight: '600' },
  overlay: { flex: 1, backgroundColor: 'rgba(20,47,48,0.45)', alignItems: 'center', justifyContent: 'center', padding: 22 },
});
