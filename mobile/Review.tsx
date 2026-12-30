import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler, Image, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet,
  Text, TextInput, View,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import type { Unit } from './data';
import { ink, line, muted, teal, ui } from './theme';
import {
  CHANGE_TITLES, CONDITION_NAMES, LABELS, LABEL_DESCRIPTIONS, LABEL_TITLES,
  Label, LabelSuggestion, LabelSuggestionRequest, LabelSuggestionResponse,
  Rating, ReviewDraft, ReviewRow, SCORES, SuggestionRequestError,
  acceptSuggestion, buildReviewModel, buildSuggestionRequest, captureRequestSnapshot,
  formatObservedDate, formatScore, formatStaleReasons, markReviewNotInspected,
  nextUnresolvedItemId, reconcileSuggestionResponse, requestLabelSuggestions,
  setReviewLabel, setReviewNote, setReviewRating,
} from './review';

export type MediaPreview = {
  uri?: string;
  label?: string;
  kind?: 'photo' | 'voice';
};

export type ReviewProps<D extends ReviewDraft = ReviewDraft> = {
  unit: Pick<Unit, 'unitId' | 'unit' | 'building' | 'moveInDate' | 'moveOutDate'>;
  draft: D;
  change: (next: D) => void | boolean;
  online?: boolean;
  saveFailed?: boolean;
  serverRevision?: number | null;
  suggestions?: Record<string, LabelSuggestion>;
  onSuggestionsChange?: (next: Record<string, LabelSuggestion>) => void;
  syncDraft?: (draft: D) => Promise<{ revision: number }>;
  requestSuggestions?: (
    inspectionId: string,
    payload: LabelSuggestionRequest,
  ) => Promise<LabelSuggestionResponse>;
  apiBaseUrl?: string;
  onBack: () => void;
  onSaveDraft: (draft: D) => void | boolean | Promise<void | boolean>;
  onAdvance?: (draft: D) => void | Promise<void>;
  mediaPreview?: (mediaId: string) => MediaPreview | null;
  renderItemEvidence?: (
    itemId: string,
    beforeMediaIds: string[],
    afterMediaIds: string[],
  ) => React.ReactNode;
  now?: () => Date;
  hideHeader?: boolean;
};

type ItemCardProps = {
  entry: ReviewRow;
  focused: boolean;
  ratingExpanded: boolean;
  unresolvedPrompt?: string;
  onStartRating: () => void;
  onRate: (rating: Rating) => void;
  onNoteChange: (note: string) => void;
  onMarkNotInspected: () => void;
  onSelectLabel: (label: Label | null) => void;
  onAcceptSuggestion: () => void;
  onSaveDraft: () => void;
  mediaPreview?: (mediaId: string) => MediaPreview | null;
  renderItemEvidence?: (
    itemId: string,
    beforeMediaIds: string[],
    afterMediaIds: string[],
  ) => React.ReactNode;
  onLayoutItem: (y: number) => void;
};

function outcomeColors(entry: ReviewRow) {
  if (entry.isUnsafe) return { bg: '#fdeceb', fg: '#af3426', icon: 'alert-triangle' as const };
  switch (entry.row.change) {
    case 'worse':
      return { bg: '#fff0df', fg: '#86350a', icon: 'trending-down' as const };
    case 'better':
      return { bg: '#eaf4ef', fg: teal, icon: 'trending-up' as const };
    case 'same':
      return { bg: '#e4ece9', fg: ink, icon: 'minus' as const };
    case 'uncomparable':
      return { bg: '#eef1f0', fg: muted, icon: 'help-circle' as const };
  }
}

function EvidenceStrip({
  label, mediaIds, mediaPreview,
}: {
  label: string;
  mediaIds: string[];
  mediaPreview?: (mediaId: string) => MediaPreview | null;
}) {
  if (!mediaIds.length) return null;
  return <View style={styles.evidenceGroup}>
    <Text style={ui.caption}>{label} ({mediaIds.length})</Text>
    <View style={styles.evidenceRow}>
      {mediaIds.map((mediaId, index) => {
        const preview = mediaPreview?.(mediaId) ?? null;
        const caption = preview?.label ?? (preview?.kind === 'voice' ? `Voice ${index + 1}` : `Photo ${index + 1}`);
        return <View key={mediaId} style={styles.evidenceChip} accessibilityLabel={`${label} ${caption}`}>
          {preview?.uri && preview.kind !== 'voice' ? (
            <Image source={{ uri: preview.uri }} style={styles.thumb} accessibilityIgnoresInvertColors />
          ) : (
            <Feather name={preview?.kind === 'voice' ? 'mic' : 'image'} size={15} color={teal} />
          )}
          <Text style={styles.evidenceText} numberOfLines={1}>{caption}</Text>
        </View>;
      })}
    </View>
  </View>;
}

function ReviewItemCard({
  entry,
  focused,
  ratingExpanded,
  unresolvedPrompt,
  onStartRating,
  onRate,
  onNoteChange,
  onMarkNotInspected,
  onSelectLabel,
  onAcceptSuggestion,
  onSaveDraft,
  mediaPreview,
  renderItemEvidence,
  onLayoutItem,
}: ItemCardProps) {
  const noteInputRef = useRef<TextInput>(null);
  const [reasonAlert, setReasonAlert] = useState<string | null>(null);
  const { row, afterState, isNew, missingBaseline, canLabel, isUnsafe, observedAt, observationDate, history, decisionState } = entry;
  const uninspected = afterState === 'not_inspected';
  const [reasonDraft, setReasonDraft] = useState<string | null>(null);
  const pending = afterState === 'pending';

  useEffect(() => {
    setReasonDraft(null);
    setReasonAlert(null);
  }, [row.itemId, uninspected]);
  const showScorePicker = !uninspected || ratingExpanded;
  const badge = outcomeColors(entry);
  const deltaText = row.before.rating !== null && row.after.rating !== null
    ? `${row.before.rating} → ${row.after.rating}`
    : null;
  const hasEvidence = row.before.mediaIds.length > 0 || row.after.mediaIds.length > 0;

  return <View
    onLayout={event => onLayoutItem(event.nativeEvent.layout.y)}
    style={[
      ui.card,
      uninspected && styles.cardUninspected,
      pending && !uninspected && styles.cardPending,
      focused && styles.cardFocused,
    ]}
  >
    <View style={ui.between}>
      <View style={{ flex: 1, gap: 2 }}>
        <View style={[ui.row, { flexWrap: 'wrap', gap: 6 }]}>
          <Text style={ui.heading}>{row.name}</Text>
          {isNew && <View style={[styles.badge, { backgroundColor: '#e4ece9' }]}>
            <Text style={[styles.badgeText, { color: ink }]}>New item</Text>
          </View>}
        </View>
        {!!row.ageAtMoveIn && <Text style={ui.caption}>Age at move-in: {row.ageAtMoveIn}</Text>}
      </View>
      <View style={[styles.badge, { backgroundColor: badge.bg }]}>
        <Feather name={badge.icon} size={13} color={badge.fg} />
        <Text style={[styles.badgeText, { color: badge.fg }]}>
          {isUnsafe ? 'Unsafe · 1/5' : CHANGE_TITLES[row.change]}
          {deltaText && !isUnsafe ? ` · ${deltaText}` : ''}
        </Text>
      </View>
    </View>

    {uninspected && <View style={styles.uninspectedBox}>
      <View style={[ui.row, { gap: 6 }]}>
        <Feather name="alert-circle" size={16} color="#86350a" />
        <Text style={styles.warningTitle}>Not inspected — rating required</Text>
      </View>
      <Text style={ui.body}>
        Reason: {row.after.note}
        {observedAt || observationDate ? ` · ${formatObservedDate(observedAt ?? observationDate)}` : ''}
      </Text>
      <Text style={ui.caption}>
        Inspect and rate this item to continue, or save this draft and finish later.
      </Text>
      <View style={styles.inlineActions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Rate item · ${row.name}`}
          onPress={onStartRating}
          style={[styles.smallPrimary, ratingExpanded && styles.smallPrimaryActive]}
        >
          <Text style={styles.smallPrimaryText}>Rate item</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Save draft · ${row.name}`}
          onPress={onSaveDraft}
          style={styles.smallSecondary}
        >
          <Text style={styles.linkText}>Save draft</Text>
        </Pressable>
      </View>
    </View>}

    {pending && <View style={styles.pendingBox}>
      <Feather name="clock" size={15} color="#86350a" />
      <Text style={[styles.warningText, { flex: 1 }]}>
        Not rated yet. Choose a score 1–5 to continue.
      </Text>
    </View>}

    {history.length > 0 && <View style={styles.historyBox}>
      {history.map((prev, idx) => <Text key={`${prev.observedAt}-${idx}`} style={ui.caption}>
        Earlier observation ({formatObservedDate(prev.observationDate ?? prev.observedAt)}): Not inspected — {prev.note}
      </Text>)}
    </View>}

    <View style={styles.baselineBox}>
      <View style={ui.between}>
        <Text style={styles.sectionLabel}>Move-in baseline</Text>
        <Text style={ui.body}>{formatScore(row.before.rating)}</Text>
      </View>
      {!!row.before.note && <Text style={ui.caption}>{row.before.note}</Text>}
      {missingBaseline && afterState === 'rated' && (
        <Text style={ui.caption}>No move-in score on file — current rating is saved and does not block continuing.</Text>
      )}
    </View>

    <View style={{ gap: 8 }}>
      <View style={ui.between}>
        <Text style={styles.sectionLabel}>
          Move-out{observationDate ? ` · ${formatObservedDate(observationDate)}` : ''}
        </Text>
        <Text style={[ui.body, isUnsafe && { color: '#af3426', fontWeight: '700' }]}>
          {row.after.rating !== null ? formatScore(row.after.rating) : (uninspected ? 'Not inspected' : 'Unrated')}
        </Text>
      </View>

      {showScorePicker && <>
        <Text style={ui.caption}>
          {uninspected ? 'Select a new rating after inspecting (earlier note stays in history):' : '1 Unsafe · 2 Poor · 3 Fair · 4 Good · 5 Excellent'}
        </Text>
        <View
          style={styles.scores}
          accessibilityRole="radiogroup"
          accessibilityLabel={`${row.name} move-out rating`}
        >
          {SCORES.map(score => {
            const selected = row.after.rating === score;
            return <Pressable
              key={score}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              accessibilityLabel={`${row.name} · ${score} ${CONDITION_NAMES[score]}`}
              onPress={() => {
                setReasonAlert(null);
                onRate(score);
              }}
              style={[
                styles.score,
                selected && (score === 1 ? styles.scoreUnsafeSelected : styles.scoreSelected),
              ]}
            >
              <Text style={[ui.heading, selected && styles.white]}>{score}</Text>
            </Pressable>;
          })}
        </View>
      </>}

      <TextInput
        ref={noteInputRef}
        multiline
        value={uninspected && reasonDraft !== null ? reasonDraft : row.after.note}
        placeholder={uninspected ? 'Reason item was not inspected' : 'Move-out observation note'}
        placeholderTextColor={muted}
        accessibilityLabel={`${row.name} ${uninspected ? 'not inspected reason' : 'move-out note'}`}
        style={[ui.field, styles.noteInput]}
        onChangeText={text => {
          if (uninspected && !text.trim()) {
            setReasonDraft(text);
            setReasonAlert('A reason is required while this item is marked Not inspected.');
            return;
          }
          setReasonDraft(null);
          setReasonAlert(null);
          onNoteChange(text);
        }}
      />
      {reasonAlert && <Text accessibilityRole="alert" style={styles.warningText}>{reasonAlert}</Text>}

      {!uninspected && <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${row.name} · Mark not inspected`}
        style={styles.textButton}
        onPress={() => {
          if (!row.after.note.trim()) {
            setReasonAlert('Enter a reason in the note field, then tap Mark not inspected again.');
            noteInputRef.current?.focus();
            return;
          }
          setReasonAlert(null);
          onMarkNotInspected();
        }}
      >
        <Text style={styles.mutedLink}>Mark not inspected</Text>
      </Pressable>}
    </View>

    {(renderItemEvidence || hasEvidence) && <View style={styles.dividerSection}>
      {renderItemEvidence ? (
        renderItemEvidence(row.itemId, row.before.mediaIds, row.after.mediaIds)
      ) : (
        <View style={{ gap: 6 }}>
          <EvidenceStrip label="Move-in evidence" mediaIds={row.before.mediaIds} mediaPreview={mediaPreview} />
          <EvidenceStrip label="Move-out evidence" mediaIds={row.after.mediaIds} mediaPreview={mediaPreview} />
        </View>
      )}
    </View>}

    {row.suggestion && <View style={[styles.suggestionBox, row.suggestion.stale && styles.suggestionStale]}>
      <View style={ui.between}>
        <View style={[ui.row, { gap: 6 }]}>
          <Feather name={row.suggestion.stale ? 'alert-triangle' : 'tag'} size={15} color={row.suggestion.stale ? '#86350a' : teal} />
          <Text style={[styles.sectionLabel, row.suggestion.stale && { color: '#86350a' }]}>AI suggestion</Text>
        </View>
        {row.suggestion.stale ? (
          <View style={[styles.badge, { backgroundColor: '#fff0df' }]}>
            <Text style={[styles.badgeText, { color: '#86350a' }]}>Stale</Text>
          </View>
        ) : row.suggestion.value === null ? (
          <View style={[styles.badge, { backgroundColor: '#eef1f0' }]}>
            <Text style={[styles.badgeText, { color: muted }]}>Withheld</Text>
          </View>
        ) : decisionState === 'confirmed' ? (
          <View style={[styles.badge, { backgroundColor: '#eaf4ef' }]}>
            <Feather name="check" size={12} color={teal} />
            <Text style={[styles.badgeText, { color: teal }]}>Confirmed</Text>
          </View>
        ) : decisionState === 'overridden' ? (
          <View style={[styles.badge, { backgroundColor: '#e4ece9' }]}>
            <Text style={[styles.badgeText, { color: ink }]}>Manager override</Text>
          </View>
        ) : null}
      </View>

      {row.suggestion.stale && (
        <Text accessibilityRole="alert" style={styles.warningText}>
          {formatStaleReasons(row.suggestion.staleReasons)}. Review manually or request updated suggestions.
        </Text>
      )}

      {row.suggestion.value !== null && (
        <Text style={ui.body}>
          Suggested label: <Text style={{ fontWeight: '700' }}>{LABEL_TITLES[row.suggestion.value]}</Text>
        </Text>
      )}
      {!!row.suggestion.reason && <Text style={ui.body}>{row.suggestion.reason}</Text>}
      <Text style={ui.caption}>
        {[
          row.suggestion.source === 'after.note' ? 'From move-out note' : row.suggestion.source,
          row.suggestion.revision !== null ? `Rev ${row.suggestion.revision}` : null,
          row.suggestion.model ?? null,
        ].filter(Boolean).join(' · ') || 'Advisory only — manager decides final label'}
      </Text>

      {!row.suggestion.stale && row.suggestion.value !== null && canLabel && row.finalLabel !== row.suggestion.value && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Use suggested label ${LABEL_TITLES[row.suggestion.value]} for ${row.name}`}
          onPress={onAcceptSuggestion}
          style={styles.acceptButton}
        >
          <Feather name="check" size={15} color={teal} />
          <Text style={styles.linkText}>Use suggestion ({LABEL_TITLES[row.suggestion.value]})</Text>
        </Pressable>
      )}
    </View>}

    {!!unresolvedPrompt && <View style={styles.promptBox}>
      <View style={[ui.row, { gap: 6 }]}>
        <Feather name="edit-3" size={15} color="#86350a" />
        <Text style={styles.warningTitle}>More detail needed for suggestion</Text>
      </View>
      <Text style={ui.body}>{unresolvedPrompt}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Edit note for ${row.name}`}
        style={styles.textButton}
        onPress={() => noteInputRef.current?.focus()}
      >
        <Text style={styles.linkText}>Edit note</Text>
      </Pressable>
    </View>}

    {canLabel && <View style={styles.dividerSection}>
      <View style={ui.between}>
        <View style={[ui.row, { gap: 8, flexWrap: 'wrap', flex: 1 }]}>
          <Text style={styles.sectionLabel}>Final label</Text>
          {row.finalLabel === null ? (
            <View style={[styles.badge, { backgroundColor: '#fff0df' }]}>
              <Text style={[styles.badgeText, { color: '#86350a' }]}>Needs label</Text>
            </View>
          ) : decisionState === 'overridden' ? (
            <View style={[styles.badge, { backgroundColor: '#eaf4ef' }]}>
              <Text style={[styles.badgeText, { color: teal }]}>Manager override</Text>
            </View>
          ) : decisionState === 'confirmed' ? (
            <View style={[styles.badge, { backgroundColor: '#eaf4ef' }]}>
              <Text style={[styles.badgeText, { color: teal }]}>Confirmed</Text>
            </View>
          ) : (
            <View style={[styles.badge, { backgroundColor: '#eaf4ef' }]}>
              <Text style={[styles.badgeText, { color: teal }]}>Selected</Text>
            </View>
          )}
        </View>
        {row.finalLabel !== null && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Clear label for ${row.name}`}
            hitSlop={8}
            onPress={() => onSelectLabel(null)}
            style={styles.clearLink}
          >
            <Text style={styles.mutedLink}>Clear</Text>
          </Pressable>
        )}
      </View>

      <View
        style={styles.labelRow}
        accessibilityRole="radiogroup"
        accessibilityLabel={`${row.name} final label`}
      >
        {LABELS.map(label => {
          const active = row.finalLabel === label;
          return <Pressable
            key={label}
            accessibilityRole="radio"
            accessibilityState={{ checked: active }}
            accessibilityLabel={`${row.name} label · ${LABEL_TITLES[label]}`}
            onPress={() => onSelectLabel(label)}
            style={[styles.labelPill, active && styles.labelPillActive]}
          >
            {active && <Feather name="check" size={14} color="white" />}
            <Text style={[styles.labelText, active && styles.white]}>{LABEL_TITLES[label]}</Text>
          </Pressable>;
        })}
      </View>
      <Text style={ui.caption}>
        {row.finalLabel ? LABEL_DESCRIPTIONS[row.finalLabel] : 'Choose Normal wear, Damage or Maintenance. You decide the final label.'}
      </Text>
    </View>}
  </View>;
}

export default function Review<D extends ReviewDraft = ReviewDraft>({
  unit,
  draft,
  change,
  online = true,
  saveFailed = false,
  serverRevision,
  suggestions: controlledSuggestions,
  onSuggestionsChange,
  syncDraft,
  requestSuggestions,
  apiBaseUrl,
  onBack,
  onSaveDraft,
  onAdvance,
  mediaPreview,
  renderItemEvidence,
  now = () => new Date(),
  hideHeader = false,
}: ReviewProps<D>) {
  const scrollRef = useRef<ScrollView>(null);
  const roomOffsetsRef = useRef<Record<string, number>>({});
  const itemOffsetsRef = useRef<Record<string, number>>({});

  const [localSuggestions, setLocalSuggestions] = useState<Record<string, LabelSuggestion>>(
    () => controlledSuggestions ?? draft.suggestions ?? {},
  );
  const [unresolvedPrompts, setUnresolvedPrompts] = useState<Record<string, string>>({});
  const [collapsedRooms, setCollapsedRooms] = useState<Record<string, boolean>>({});
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [expandedRatingIds, setExpandedRatingIds] = useState<Record<string, boolean>>({});
  const [requesting, setRequesting] = useState(false);
  const [advancing, setAdvancing] = useState(false);
  const [syncedRevision, setSyncedRevision] = useState<number | null>(
    serverRevision ?? draft.revision ?? null,
  );
  const [localEditedSinceSync, setLocalEditedSinceSync] = useState(false);
  const [staleEvidenceReasons, setStaleEvidenceReasons] = useState<Record<string, string[]>>({});
  const [banner, setBanner] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [advanceError, setAdvanceError] = useState<string | null>(null);

  const effectiveSuggestions = controlledSuggestions ?? localSuggestions;
  const suggestionsWithLocalStale = useMemo(() => {
    const staleKeys = Object.keys(staleEvidenceReasons);
    if (!staleKeys.length) return effectiveSuggestions;
    const next: Record<string, LabelSuggestion> = { ...effectiveSuggestions };
    for (const itemId of staleKeys) {
      const existing = next[itemId];
      if (existing) {
        next[itemId] = {
          ...existing,
          stale: true,
          staleReasons: [...new Set([...(existing.staleReasons ?? []), ...staleEvidenceReasons[itemId]])],
        };
      }
    }
    return next;
  }, [effectiveSuggestions, staleEvidenceReasons]);
  const effectiveRevision = syncedRevision ?? serverRevision ?? draft.revision ?? null;

  // Track active inspection context and monotonic request ID to reject delayed or cross-unit responses.
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const latestContextRef = useRef({
    draft,
    suggestions: effectiveSuggestions,
    unresolved: unresolvedPrompts,
    revision: effectiveRevision,
  });
  latestContextRef.current = {
    draft,
    suggestions: effectiveSuggestions,
    unresolved: unresolvedPrompts,
    revision: effectiveRevision,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Reset per-inspection transient UI state whenever the active inspection or unit changes.
  useEffect(() => {
    requestSeqRef.current++;
    setRequesting(false);
    setAdvancing(false);
    setFocusedItemId(null);
    setExpandedRatingIds({});
    setCollapsedRooms({});
    setUnresolvedPrompts({});
    setBanner(null);
    setAdvanceError(null);
    setLocalEditedSinceSync(false);
    setStaleEvidenceReasons({});
    setSyncedRevision(serverRevision ?? draft.revision ?? null);
    if (!controlledSuggestions) {
      setLocalSuggestions(draft.suggestions ?? {});
    }
    roomOffsetsRef.current = {};
    itemOffsetsRef.current = {};
  }, [draft.inspectionId, draft.unitId]);

  useEffect(() => {
    if (serverRevision !== undefined) {
      setSyncedRevision(serverRevision);
    } else if (draft.revision !== undefined) {
      setSyncedRevision(draft.revision);
    }
  }, [serverRevision, draft.revision]);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      onBack();
      return true;
    });
    return () => listener.remove();
  }, [onBack]);

  const model = useMemo(
    () => buildReviewModel(draft, {
      suggestions: suggestionsWithLocalStale,
      currentRevision: effectiveRevision,
    }),
    [draft, suggestionsWithLocalStale, effectiveRevision],
  );

  const { summary } = model;
  const ratedCount = summary.totalItems - summary.unratedCurrentItemIds.length;
  const unratedCount = summary.unratedCurrentItemIds.length;
  const unresolvedDeclineCount = summary.unresolvedDeclineItemIds.length;
  const totalUnresolved = summary.unresolvedOrderItemIds.length;
  const canRequestD5 = draft.kind !== 'move_in' && online && !requesting && unresolvedDeclineCount > 0;

  function updateSuggestions(next: Record<string, LabelSuggestion>) {
    if (!controlledSuggestions) setLocalSuggestions(next);
    onSuggestionsChange?.(next);
  }

  function applyDraftChange(
    next: D,
    clearedPromptItemId?: string,
    evidenceChange?: { itemId: string; reason: 'rating_changed' | 'note_changed' },
  ) {
    setLocalEditedSinceSync(true);
    setAdvanceError(null);
    if (evidenceChange) {
      setStaleEvidenceReasons(prev => {
        const current = prev[evidenceChange.itemId] ?? [];
        if (current.includes(evidenceChange.reason)) return prev;
        return { ...prev, [evidenceChange.itemId]: [...current, evidenceChange.reason] };
      });
    }
    if (clearedPromptItemId && unresolvedPrompts[clearedPromptItemId]) {
      setUnresolvedPrompts(prev => {
        const copy = { ...prev };
        delete copy[clearedPromptItemId];
        return copy;
      });
    }
    change(next);
  }

  function scrollToItem(itemId: string) {
    const targetRow = model.rows.find(entry => entry.row.itemId === itemId);
    if (!targetRow) return;
    const roomName = targetRow.row.room;
    if (collapsedRooms[roomName]) {
      setCollapsedRooms(prev => ({ ...prev, [roomName]: false }));
    }
    setFocusedItemId(itemId);
    if (targetRow.afterState === 'not_inspected') {
      setExpandedRatingIds(prev => ({ ...prev, [itemId]: true }));
    }
    const roomY = roomOffsetsRef.current[roomName] ?? 0;
    const itemY = itemOffsetsRef.current[itemId] ?? 0;
    scrollRef.current?.scrollTo({ y: Math.max(0, roomY + itemY - 12), animated: true });
  }

  function jumpToNextUnresolved() {
    const target = nextUnresolvedItemId(model, focusedItemId);
    if (target) scrollToItem(target);
  }

  async function handleSaveDraft() {
    setBanner(null);
    setAdvanceError(null);
    await onSaveDraft(draft);
  }

  async function handleAdvance() {
    if (!summary.canAdvance || advancing) return;
    setAdvancing(true);
    setBanner(null);
    setAdvanceError(null);
    try {
      const saved = change(draft);
      if (saved === false) {
        setAdvanceError('Save failed. Check storage and retry before continuing.');
        return;
      }
      if (syncDraft && (localEditedSinceSync || effectiveRevision === null || effectiveRevision < 1)) {
        const synced = await syncDraft(draft);
        if (!mountedRef.current || latestContextRef.current.draft.inspectionId !== draft.inspectionId) return;
        latestContextRef.current.revision = synced.revision;
        setSyncedRevision(synced.revision);
        setLocalEditedSinceSync(false);
        setStaleEvidenceReasons({});
      }
      await onAdvance?.(draft);
    } catch (err) {
      if (!mountedRef.current) return;
      const message = err instanceof Error && err.message
        ? err.message
        : 'Could not save inspection before continuing. Retry or save draft.';
      setAdvanceError(message);
    } finally {
      if (mountedRef.current) setAdvancing(false);
    }
  }

  // D5 explicit online action ONLY. Never triggered by mount, Skip AI, draft save or reconnect.
  async function handleRequestSuggestions() {
    if (!online || requesting || draft.kind === 'move_in') return;
    const requestId = ++requestSeqRef.current;
    setRequesting(true);
    setBanner(null);
    setAdvanceError(null);

    try {
      let revisionToUse = effectiveRevision;
      if (syncDraft && (localEditedSinceSync || revisionToUse === null || revisionToUse < 1)) {
        const synced = await syncDraft(draft);
        if (!mountedRef.current || requestSeqRef.current !== requestId) return;
        if (latestContextRef.current.draft.inspectionId !== draft.inspectionId) return;
        if (latestContextRef.current.draft !== draft) {
          setBanner({
            tone: 'info',
            text: 'Edits changed while saving. Tap Suggest labels from notes again when ready.',
          });
          return;
        }
        revisionToUse = synced.revision;
        latestContextRef.current.revision = synced.revision;
        setSyncedRevision(synced.revision);
        setLocalEditedSinceSync(false);
      }

      if (revisionToUse === null || !Number.isInteger(revisionToUse) || revisionToUse < 1) {
        setBanner({
          tone: 'error',
          text: 'Save this inspection to the server before requesting note-based label suggestions.',
        });
        return;
      }

      const payload = buildSuggestionRequest(draft, model, revisionToUse);
      if (!payload) {
        setBanner({ tone: 'info', text: 'No unlabeled declined items need suggestions.' });
        return;
      }

      const snapshot = captureRequestSnapshot(draft, model, revisionToUse, requestId, payload.itemIds);
      const requester = requestSuggestions ?? (
        apiBaseUrl
          ? (id: string, body: LabelSuggestionRequest) => requestLabelSuggestions(id, body, { apiBaseUrl })
          : null
      );

      if (!requester) {
        setBanner({
          tone: 'error',
          text: 'Label suggestions are not connected to an API yet. Review labels manually.',
        });
        return;
      }

      const response = await requester(draft.inspectionId, payload);

      // Re-check mount, request sequence, active inspection and local edits after async return.
      if (!mountedRef.current || requestSeqRef.current !== requestId) return;

      const latest = latestContextRef.current;
      const result = reconcileSuggestionResponse(
        response,
        snapshot,
        latest.draft,
        latest.suggestions,
        latest.unresolved,
        latest.revision,
      );

      if (result.status === 'ignored_wrong_inspection') return;
      if (result.status === 'ignored_stale_revision') {
        setBanner({
          tone: 'error',
          text: 'Inspection changed while loading suggestions. Request again if needed.',
        });
        return;
      }

      updateSuggestions(result.suggestions);
      setUnresolvedPrompts(result.unresolved);
      setStaleEvidenceReasons(prev => {
        const next = { ...prev };
        for (const item of response.suggestions) {
          if (item?.itemId && result.suggestions[item.itemId] && !result.suggestions[item.itemId].stale) {
            delete next[item.itemId];
          }
        }
        return next;
      });

      const parts: string[] = [];
      if (result.appliedCount > 0) {
        parts.push(`Received ${result.appliedCount} label ${result.appliedCount === 1 ? 'suggestion' : 'suggestions'}`);
      }
      if (result.unresolvedCount > 0) {
        parts.push(`${result.unresolvedCount} ${result.unresolvedCount === 1 ? 'item needs' : 'items need'} a clearer note`);
      }
      if (result.discardedCount > 0) {
        parts.push(`${result.discardedCount} skipped after local edits`);
      }
      setBanner({
        tone: 'info',
        text: parts.length ? parts.join(' · ') + '. Review and confirm or override below.' : 'No new suggestions returned.',
      });
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== requestId) return;
      const message = err instanceof SuggestionRequestError || err instanceof Error
        ? err.message
        : 'Label suggestions unavailable. Retry or review manually.';
      setBanner({ tone: 'error', text: message });
    } finally {
      if (mountedRef.current && requestSeqRef.current === requestId) {
        setRequesting(false);
      }
    }
  }

  return <KeyboardAvoidingView style={{ flex: 1, backgroundColor: '#f6f8f6' }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    {!hideHeader && <View style={[ui.header, { paddingTop: 6, gap: 6 }]}>
      <View style={ui.between}>
        <Pressable accessibilityRole="button" style={[ui.row, styles.headerLink]} onPress={onBack}>
          <Feather name="arrow-left" size={18} color={teal} />
          <Text style={styles.linkText}>Back</Text>
        </Pressable>
        <View style={ui.row}>
          <View
            accessibilityLabel={online ? 'Online' : 'Offline'}
            style={[styles.statusPill, !online && styles.statusPillOffline]}
          >
            <Feather name={online ? 'wifi' : 'wifi-off'} size={13} color={online ? teal : '#86350a'} />
            <Text style={[styles.statusText, !online && { color: '#86350a' }]}>
              {online ? 'Online' : 'Offline'}
            </Text>
          </View>
          <Pressable accessibilityRole="button" style={styles.headerLink} onPress={handleSaveDraft}>
            <Text style={styles.linkText}>Save draft</Text>
          </Pressable>
        </View>
      </View>

      <Text style={ui.caption}>
        {unit.building} · Unit {unit.unit} · Move-out {unit.moveOutDate ?? 'Unscheduled'}
      </Text>
      <Text style={ui.kicker}>STEP 2 OF 4 · REVIEW</Text>
      <Text accessibilityRole="header" style={ui.title}>Review inspection</Text>

      <View style={ui.between}>
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {ratedCount}/{summary.totalItems} rated
          {draft.kind !== 'move_in' && summary.counts.worse > 0
            ? ` · ${unresolvedDeclineCount} ${unresolvedDeclineCount === 1 ? 'decline' : 'declines'} to label`
            : ''}
        </Text>
        {!saveFailed && <Text style={ui.caption}>Saved locally</Text>}
      </View>

      <View style={styles.track}>
        <View style={[styles.fill, { width: `${summary.totalItems ? (100 * ratedCount) / summary.totalItems : 100}%` }]} />
      </View>

      {saveFailed && <View style={[styles.alertBanner, ui.between]}>
        <Text accessibilityRole="alert" style={[styles.warningText, { flex: 1 }]}>
          Unsaved edits. Check storage before leaving.
        </Text>
        <Pressable accessibilityRole="button" style={styles.headerLink} onPress={() => change(draft)}>
          <Text style={styles.linkText}>Retry save</Text>
        </Pressable>
      </View>}
    </View>}

    <ScrollView
      ref={scrollRef}
      contentContainerStyle={ui.list}
      keyboardShouldPersistTaps="handled"
    >
      {hideHeader && saveFailed && <View style={[styles.alertBanner, ui.between]}>
        <Text accessibilityRole="alert" style={[styles.warningText, { flex: 1 }]}>
          Unsaved edits. Check storage before leaving.
        </Text>
        <Pressable accessibilityRole="button" style={styles.headerLink} onPress={() => change(draft)}>
          <Text style={styles.linkText}>Retry save</Text>
        </Pressable>
      </View>}
      <View style={ui.card}>
        <View style={styles.summaryRow}>
          <View style={[styles.metricChip, { backgroundColor: '#fff0df' }]}>
            <Text style={[styles.metricText, { color: '#86350a' }]}>Declined · {summary.counts.worse}</Text>
          </View>
          <View style={[styles.metricChip, { backgroundColor: '#eaf4ef' }]}>
            <Text style={[styles.metricText, { color: teal }]}>Improved · {summary.counts.better}</Text>
          </View>
          <View style={[styles.metricChip, { backgroundColor: '#e4ece9' }]}>
            <Text style={[styles.metricText, { color: ink }]}>Same · {summary.counts.same}</Text>
          </View>
          <View style={[styles.metricChip, { backgroundColor: '#eef1f0' }]}>
            <Text style={[styles.metricText, { color: muted }]}>Can't compare · {summary.counts.uncomparable}</Text>
          </View>
          {summary.unsafeItemIds.length > 0 && (
            <View style={[styles.metricChip, { backgroundColor: '#fdeceb' }]}>
              <Feather name="alert-triangle" size={13} color="#af3426" />
              <Text style={[styles.metricText, { color: '#af3426' }]}>Unsafe · {summary.unsafeItemIds.length}</Text>
            </View>
          )}
        </View>

        {draft.skippedAI && (
          <Text style={ui.caption}>
            Room AI skipped · Manual ratings kept. Note-based label suggestions remain available online.
          </Text>
        )}

        {totalUnresolved > 0 ? (
          <View style={styles.unresolvedRow}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={ui.heading}>
                {totalUnresolved} unresolved {totalUnresolved === 1 ? 'item' : 'items'}
              </Text>
              <Text style={ui.caption}>
                {[
                  unratedCount > 0 ? `${unratedCount} unrated (required to continue)` : null,
                  unresolvedDeclineCount > 0 ? `${unresolvedDeclineCount} declined without a final label` : null,
                ].filter(Boolean).join(' · ')}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Jump to next unresolved item"
              onPress={jumpToNextUnresolved}
              style={styles.jumpButton}
            >
              <Text style={styles.linkText}>Next</Text>
              <Feather name="arrow-down" size={15} color={teal} />
            </Pressable>
          </View>
        ) : (
          <View style={[ui.row, { gap: 8 }]}>
            <Feather name="check-circle" size={18} color={teal} />
            <Text style={[ui.body, { color: teal, fontWeight: '600' }]}>
              All items rated{draft.kind !== 'move_in' && summary.counts.worse > 0 ? ' and all declines labeled' : ''}.
            </Text>
          </View>
        )}
      </View>

      {draft.kind !== 'move_in' && <View style={ui.card}>
        <View style={ui.between}>
          <Text style={ui.heading}>Suggest labels from notes</Text>
          <Text style={ui.caption}>Optional · D5</Text>
        </View>
        <Text style={ui.caption}>
          {!online
            ? 'Offline — connect to request suggestions from written notes. Manual labels work offline.'
            : unresolvedDeclineCount > 0
              ? `Request label suggestions and reasons for ${unresolvedDeclineCount} unlabeled ${unresolvedDeclineCount === 1 ? 'decline' : 'declines'} using confirmed ratings and notes. No photos required.`
              : summary.counts.worse > 0
                ? 'All declined items already have a final label.'
                : 'No declined items to label yet.'}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Suggest labels from notes"
          accessibilityState={{ disabled: !canRequestD5, busy: requesting }}
          disabled={!canRequestD5}
          onPress={handleRequestSuggestions}
          style={[styles.secondaryAction, !canRequestD5 && styles.buttonDisabled]}
        >
          <Feather name="tag" size={16} color={canRequestD5 ? teal : muted} />
          <Text style={[styles.linkText, !canRequestD5 && { color: muted }]}>
            {requesting ? 'Requesting suggestions…' : 'Suggest labels from notes'}
          </Text>
        </Pressable>
        {banner && (
          <View style={banner.tone === 'error' ? styles.alertBanner : styles.infoBanner}>
            <Text
              accessibilityRole={banner.tone === 'error' ? 'alert' : 'text'}
              style={banner.tone === 'error' ? styles.warningText : ui.body}
            >
              {banner.text}
            </Text>
          </View>
        )}
      </View>}

      {model.rooms.length === 0 && (
        <View style={ui.card}>
          <Text style={ui.body}>No inspection items to review.</Text>
        </View>
      )}

      {model.rooms.map(group => {
        const collapsed = !!collapsedRooms[group.room];
        const roomDone = group.unratedCount === 0 && group.unresolvedDeclineCount === 0;
        return <View
          key={group.room}
          style={{ gap: 10 }}
          onLayout={event => { roomOffsetsRef.current[group.room] = event.nativeEvent.layout.y; }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: !collapsed }}
            accessibilityLabel={`${group.room} section`}
            onPress={() => setCollapsedRooms(prev => ({ ...prev, [group.room]: !prev[group.room] }))}
            style={styles.roomHeader}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text accessibilityRole="header" style={styles.roomTitle}>{group.room}</Text>
              <Text style={ui.caption}>
                {[
                  `${group.totalCount} ${group.totalCount === 1 ? 'item' : 'items'}`,
                  group.unratedCount > 0 ? `${group.unratedCount} unrated` : null,
                  group.unresolvedDeclineCount > 0 ? `${group.unresolvedDeclineCount} to label` : null,
                  group.unsafeCount > 0 ? `${group.unsafeCount} unsafe` : null,
                ].filter(Boolean).join(' · ')}
              </Text>
            </View>
            <View style={ui.row}>
              {roomDone && <Feather name="check-circle" size={18} color={teal} />}
              <Feather name={collapsed ? 'chevron-down' : 'chevron-up'} size={18} color={muted} />
            </View>
          </Pressable>

          {!collapsed && group.rows.map(entry => {
            const itemId = entry.row.itemId;
            return <ReviewItemCard
              key={itemId}
              entry={entry}
              focused={focusedItemId === itemId}
              ratingExpanded={!!expandedRatingIds[itemId]}
              unresolvedPrompt={unresolvedPrompts[itemId]}
              onStartRating={() => {
                setFocusedItemId(itemId);
                setExpandedRatingIds(prev => ({ ...prev, [itemId]: true }));
              }}
              onRate={rating => {
                setExpandedRatingIds(prev => {
                  const copy = { ...prev };
                  delete copy[itemId];
                  return copy;
                });
                applyDraftChange(setReviewRating(draft, itemId, rating, now()), itemId, { itemId, reason: 'rating_changed' });
              }}
              onNoteChange={note => {
                applyDraftChange(setReviewNote(draft, itemId, note), itemId, { itemId, reason: 'note_changed' });
              }}
              onMarkNotInspected={() => {
                applyDraftChange(markReviewNotInspected(draft, itemId, undefined, now()), itemId, { itemId, reason: 'rating_changed' });
              }}
              onSelectLabel={label => {
                applyDraftChange(setReviewLabel(draft, itemId, label), itemId);
              }}
              onAcceptSuggestion={() => {
                if (!entry.row.suggestion) return;
                applyDraftChange(acceptSuggestion(draft, itemId, entry.row.suggestion), itemId);
              }}
              onSaveDraft={handleSaveDraft}
              mediaPreview={mediaPreview}
              renderItemEvidence={renderItemEvidence}
              onLayoutItem={y => { itemOffsetsRef.current[itemId] = y; }}
            />;
          })}
        </View>;
      })}
    </ScrollView>

    <View style={styles.footer}>
      {advanceError && (
        <View style={styles.alertBanner}>
          <Text accessibilityRole="alert" style={styles.warningText}>{advanceError}</Text>
        </View>
      )}
      {!summary.canAdvance && (
        <View style={styles.footerHint}>
          <Text style={[styles.warningText, { flex: 1 }]}>
            {unratedCount === 1
              ? 'Rate the remaining uninspected or pending item to continue.'
              : `Rate ${unratedCount} remaining items to continue.`}
          </Text>
          <Pressable accessibilityRole="button" hitSlop={8} onPress={jumpToNextUnresolved}>
            <Text style={styles.linkText}>Jump</Text>
          </Pressable>
        </View>
      )}
      <View style={styles.footerActions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Save draft"
          onPress={handleSaveDraft}
          style={styles.draftButton}
        >
          <Text style={styles.linkText}>Save draft</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Save and next"
          accessibilityState={{ disabled: !summary.canAdvance || advancing }}
          disabled={!summary.canAdvance || advancing}
          onPress={handleAdvance}
          style={[styles.primary, (!summary.canAdvance || advancing) && styles.primaryDisabled]}
        >
          <Text style={[ui.heading, styles.white]}>
            {advancing ? 'Saving…' : 'Save & Next'}
          </Text>
        </Pressable>
      </View>
    </View>
  </KeyboardAvoidingView>;
}

const styles = StyleSheet.create({
  headerLink: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
  linkText: { color: teal, fontSize: 15, fontWeight: '600' },
  mutedLink: { color: muted, fontSize: 14, fontWeight: '600' },
  white: { color: 'white', textAlign: 'center' },
  statusPill: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    backgroundColor: '#eaf4ef', borderRadius: 20, paddingHorizontal: 10, paddingVertical: 5,
  },
  statusPillOffline: { backgroundColor: '#fff0df' },
  statusText: { color: teal, fontSize: 12, fontWeight: '700' },
  track: { height: 5, borderRadius: 3, backgroundColor: line, marginVertical: 2 },
  fill: { height: 5, borderRadius: 3, backgroundColor: teal },
  summaryRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  metricChip: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    borderRadius: 12, paddingHorizontal: 10, paddingVertical: 6,
  },
  metricText: { fontSize: 13, fontWeight: '600' },
  unresolvedRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingTop: 6, borderTopWidth: 1, borderColor: line,
  },
  jumpButton: {
    flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 44,
    paddingHorizontal: 14, borderRadius: 12, backgroundColor: '#eaf4ef',
  },
  secondaryAction: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    minHeight: 48, borderRadius: 14, borderWidth: 1, borderColor: teal, backgroundColor: '#eaf4ef',
    paddingHorizontal: 16,
  },
  buttonDisabled: { borderColor: line, backgroundColor: '#eef1f0' },
  alertBanner: { backgroundColor: '#fff0df', borderRadius: 10, padding: 10, gap: 6 },
  infoBanner: { backgroundColor: '#eaf4ef', borderRadius: 10, padding: 10, gap: 4 },
  roomHeader: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 4, paddingTop: 10, paddingBottom: 4, minHeight: 48,
  },
  roomTitle: { fontSize: 19, fontWeight: '700', color: ink },
  cardUninspected: { borderColor: '#d9984a', borderWidth: 1.5, backgroundColor: '#fffdf9' },
  cardPending: { borderColor: '#e2c59f' },
  cardFocused: { borderColor: teal, borderWidth: 2 },
  badge: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    borderRadius: 10, paddingHorizontal: 9, paddingVertical: 4,
  },
  badgeText: { fontSize: 12, fontWeight: '700' },
  uninspectedBox: {
    backgroundColor: '#fff0df', borderRadius: 12, padding: 12, gap: 8,
  },
  pendingBox: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#fff7ec', borderRadius: 10, padding: 10,
  },
  historyBox: {
    backgroundColor: '#f3f6f5', borderRadius: 10, padding: 10, gap: 4,
  },
  baselineBox: {
    backgroundColor: '#f6f8f6', borderRadius: 10, padding: 10, gap: 4,
  },
  sectionLabel: { fontSize: 13, fontWeight: '700', color: ink, letterSpacing: 0.2 },
  warningTitle: { color: '#86350a', fontSize: 14, fontWeight: '700' },
  warningText: { color: '#86350a', fontSize: 14, fontWeight: '600', lineHeight: 20 },
  inlineActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 2 },
  smallPrimary: {
    backgroundColor: teal, borderRadius: 10, paddingHorizontal: 14, minHeight: 44,
    alignItems: 'center', justifyContent: 'center',
  },
  smallPrimaryActive: { backgroundColor: '#004e40' },
  smallPrimaryText: { color: 'white', fontSize: 14, fontWeight: '700' },
  smallSecondary: {
    borderRadius: 10, borderWidth: 1, borderColor: teal, backgroundColor: 'white',
    paddingHorizontal: 14, minHeight: 44, alignItems: 'center', justifyContent: 'center',
  },
  scores: { flexDirection: 'row', gap: 6 },
  score: {
    flex: 1, alignItems: 'center', justifyContent: 'center',
    minHeight: 46, borderRadius: 12, backgroundColor: '#e4ece9',
  },
  scoreSelected: { backgroundColor: teal },
  scoreUnsafeSelected: { backgroundColor: '#af3426' },
  noteInput: { paddingVertical: 10, fontSize: 15, color: ink, minHeight: 48, textAlignVertical: 'top' },
  textButton: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  clearLink: { minHeight: 36, justifyContent: 'center', paddingHorizontal: 4 },
  dividerSection: { borderTopWidth: 1, borderColor: line, paddingTop: 10, gap: 8 },
  evidenceGroup: { gap: 6 },
  evidenceRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  evidenceChip: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: '#f3f6f5', borderRadius: 10, borderWidth: 1, borderColor: line,
    paddingHorizontal: 10, paddingVertical: 6, maxWidth: '100%',
  },
  thumb: { width: 28, height: 28, borderRadius: 6, backgroundColor: line },
  evidenceText: { fontSize: 13, color: ink, flexShrink: 1 },
  suggestionBox: {
    backgroundColor: '#f3f9f6', borderRadius: 12, borderWidth: 1, borderColor: '#c7dfd5',
    padding: 12, gap: 6,
  },
  suggestionStale: { backgroundColor: '#fff7ec', borderColor: '#e0b072' },
  acceptButton: {
    flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start',
    backgroundColor: 'white', borderWidth: 1, borderColor: teal,
    borderRadius: 10, paddingHorizontal: 12, minHeight: 44, marginTop: 2,
  },
  promptBox: {
    backgroundColor: '#fff7ec', borderRadius: 12, borderWidth: 1, borderColor: '#e0b072',
    padding: 12, gap: 6,
  },
  labelRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  labelPill: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    borderRadius: 24, backgroundColor: '#e4ece9', paddingHorizontal: 14, minHeight: 44,
  },
  labelPillActive: { backgroundColor: teal },
  labelText: { fontSize: 14, fontWeight: '600', color: ink },
  footer: {
    backgroundColor: 'white', borderTopWidth: 1, borderColor: line,
    paddingHorizontal: 18, paddingTop: 10, paddingBottom: 14, gap: 8,
  },
  footerHint: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: '#fff0df', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8,
  },
  footerActions: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  draftButton: {
    minHeight: 50, paddingHorizontal: 16, borderRadius: 14,
    borderWidth: 1, borderColor: line, justifyContent: 'center', alignItems: 'center',
  },
  primary: {
    flex: 1, backgroundColor: teal, borderRadius: 14, padding: 12, minHeight: 50,
    alignItems: 'center', justifyContent: 'center',
  },
  primaryDisabled: { backgroundColor: '#9eb2ae' },
});
