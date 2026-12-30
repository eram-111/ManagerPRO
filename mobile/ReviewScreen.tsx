import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler, Image, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet,
  Text, TextInput, View,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import type { Unit } from './data';
import { fonts, palette, ratingTone, shadowBar, shadowCard, ui } from './theme';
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

const shortConditions: Record<number, string> = { 1: 'Unsafe', 2: 'Poor', 3: 'Fair', 4: 'Good', 5: 'Great' };
const stepLabels = ['Capture', 'Review', 'Repairs', 'Contact'] as const;

function ProgressTrack() {
  return <View style={styles.trackRow}>
    {stepLabels.map((label, idx) => {
      const n = idx + 1;
      const done = n < 2;
      const active = n === 2;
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

function ScorePips({ score }: { score: number | null }) {
  const tone = ratingTone(score);
  return <View style={{ flexDirection: 'row', gap: 3, alignItems: 'center' }}>
    {[1, 2, 3, 4, 5].map(n => (
      <View
        key={n}
        style={[
          styles.pip,
          score !== null && n <= score
            ? { backgroundColor: tone.solid }
            : { backgroundColor: palette.line },
        ]}
      />
    ))}
  </View>;
}

function outcomeColors(entry: ReviewRow) {
  if (entry.isUnsafe) return { bg: palette.dangerSoft, fg: palette.danger };
  if (entry.row.change === 'worse') return { bg: palette.brassSoft, fg: palette.brass };
  if (entry.row.change === 'better') return { bg: palette.successSoft, fg: palette.success };
  return { bg: palette.surfaceSubtle, fg: palette.muted };
}

function EvidenceStrip({
  label, mediaIds, mediaPreview,
}: {
  label: string;
  mediaIds: string[];
  mediaPreview?: (mediaId: string) => MediaPreview | null;
}) {
  if (!mediaIds.length) return null;
  return <View style={{ gap: 6 }}>
    <Text style={ui.caption}>{label} ({mediaIds.length})</Text>
    <View style={styles.evidenceRow}>
      {mediaIds.map((mediaId, index) => {
        const preview = mediaPreview?.(mediaId) ?? null;
        const caption = preview?.label ?? (preview?.kind === 'voice' ? `Voice ${index + 1}` : `Photo ${index + 1}`);
        return <View key={mediaId} style={styles.evidenceChip} accessibilityLabel={`${label} ${caption}`}>
          {preview?.uri && preview.kind !== 'voice' ? (
            <Image source={{ uri: preview.uri }} style={styles.thumb} accessibilityIgnoresInvertColors />
          ) : (
            <Feather name={preview?.kind === 'voice' ? 'mic' : 'image'} size={13} color={palette.primary} />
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
      isUnsafe && styles.cardUnsafe,
      focused && styles.cardFocused,
    ]}
  >
    <View style={ui.between}>
      <View style={{ flex: 1, gap: 2 }}>
        <View style={[ui.row, { flexWrap: 'wrap', gap: 6 }]}>
          <Text style={ui.heading}>{row.name}</Text>
          {isNew && (
            <View style={[ui.badge, { backgroundColor: palette.primarySoft }]}>
              <Text style={[ui.badgeText, { color: palette.primary }]}>New</Text>
            </View>
          )}
        </View>
        {!!row.ageAtMoveIn && <Text style={ui.caption}>Age at move-in: {row.ageAtMoveIn}</Text>}
      </View>
      <View style={[ui.badge, { backgroundColor: badge.bg }]}>
        <Text style={[ui.badgeText, ui.num, { color: badge.fg }]}>
          {isUnsafe ? 'Unsafe · 1/5' : CHANGE_TITLES[row.change]}
          {deltaText && !isUnsafe ? ` · ${deltaText}` : ''}
        </Text>
      </View>
    </View>

    {uninspected && (
      <View style={styles.uninspectedBox}>
        <Text style={styles.warningTitle}>Not inspected · Rate before repairs</Text>
        <Text style={ui.body}>
          {row.after.note}
          {observedAt || observationDate ? ` · ${formatObservedDate(observedAt ?? observationDate)}` : ''}
        </Text>
        <View style={styles.inlineActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Rate item · ${row.name}`}
            onPress={onStartRating}
            style={styles.smallPrimary}
          >
            <Text style={styles.smallPrimaryText}>Rate item</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Save draft · ${row.name}`}
            onPress={onSaveDraft}
            style={styles.smallSecondary}
          >
            <Text style={styles.smallSecondaryText}>Save draft</Text>
          </Pressable>
        </View>
      </View>
    )}

    {pending && (
      <Text style={styles.warningText}>Not rated yet. Choose a score 1–5 to continue.</Text>
    )}

    {history.length > 0 && (
      <View style={styles.historyStrip}>
        {history.map((prev, idx) => (
          <Text key={`${prev.observedAt}-${idx}`} style={ui.caption}>
            Earlier ({formatObservedDate(prev.observationDate ?? prev.observedAt)}): Not inspected — {prev.note}
          </Text>
        ))}
      </View>
    )}

    <View style={styles.compareStrip}>
      <View style={styles.compareCol}>
        <Text style={styles.compareLabel}>MOVE-IN</Text>
        <View style={[ui.row, { gap: 7 }]}>
          <ScorePips score={row.before.rating} />
          <Text style={[styles.compareScore, ui.num]}>{formatScore(row.before.rating)}</Text>
        </View>
        {!!row.before.note && <Text style={ui.caption}>{row.before.note}</Text>}
      </View>
      <View style={styles.compareDivider} />
      <View style={styles.compareCol}>
        <Text style={styles.compareLabel}>
          MOVE-OUT{observationDate ? ` · ${formatObservedDate(observationDate)}` : ''}
        </Text>
        <View style={[ui.row, { gap: 7 }]}>
          <ScorePips score={row.after.rating} />
          <Text style={[styles.compareScore, ui.num, isUnsafe && { color: palette.danger }]}>
            {row.after.rating !== null ? formatScore(row.after.rating) : (uninspected ? 'Not inspected' : 'Unrated')}
          </Text>
        </View>
      </View>
    </View>

    {missingBaseline && afterState === 'rated' && (
      <Text style={ui.caption}>No move-in score on file — current rating is saved and does not block continuing.</Text>
    )}

    {showScorePicker && (
      <View
        style={styles.scores}
        accessibilityRole="radiogroup"
        accessibilityLabel={`${row.name} move-out rating`}
      >
        {SCORES.map(score => {
          const selected = row.after.rating === score;
          const selectedBg = ratingTone(score).solid;
          return <Pressable
            key={score}
            accessibilityRole="radio"
            aria-checked={selected}
            accessibilityLabel={`${row.name} · ${score} ${CONDITION_NAMES[score]}`}
            onPress={() => {
              setReasonAlert(null);
              onRate(score);
            }}
            style={[
              styles.score,
              selected && { backgroundColor: selectedBg, borderColor: selectedBg },
            ]}
          >
            <Text style={[styles.scoreNum, ui.num, selected && { color: '#ffffff' }]}>{score}</Text>
            <Text style={[styles.scoreSub, selected && { color: 'rgba(255,255,255,0.88)' }]} numberOfLines={1}>
              {shortConditions[score]}
            </Text>
          </Pressable>;
        })}
      </View>
    )}

    <View style={{ gap: 6 }}>
      <TextInput
        ref={noteInputRef}
        multiline
        value={uninspected && reasonDraft !== null ? reasonDraft : row.after.note}
        placeholder={uninspected ? 'Reason item was not inspected' : 'Move-out observation note'}
        placeholderTextColor={palette.mutedSoft}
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

      {!uninspected && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${row.name} · Mark not inspected`}
          style={styles.mutedLinkBtn}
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
          <Feather name="slash" size={12} color={palette.muted} />
          <Text style={styles.mutedLink}>Mark not inspected</Text>
        </Pressable>
      )}
    </View>

    {(renderItemEvidence || hasEvidence) && (
      <View style={{ paddingTop: 4 }}>
        {renderItemEvidence ? (
          renderItemEvidence(row.itemId, row.before.mediaIds, row.after.mediaIds)
        ) : (
          <View style={{ gap: 6 }}>
            <EvidenceStrip label="Move-in evidence" mediaIds={row.before.mediaIds} mediaPreview={mediaPreview} />
            <EvidenceStrip label="Move-out evidence" mediaIds={row.after.mediaIds} mediaPreview={mediaPreview} />
          </View>
        )}
      </View>
    )}

    {row.suggestion && (
      <View style={[styles.suggestionStrip, row.suggestion.stale && styles.suggestionStale]}>
        <View style={ui.between}>
          <Text style={styles.suggestionKicker}>AI SUGGESTION</Text>
          <Text style={[ui.caption, { fontWeight: '700', color: row.suggestion.stale ? palette.warning : palette.brass }]}>
            {row.suggestion.stale ? 'Stale'
              : row.suggestion.value === null ? 'Withheld'
                : decisionState === 'confirmed' ? 'Confirmed'
                  : decisionState === 'overridden' ? 'Overridden' : ''}
          </Text>
        </View>

        {row.suggestion.stale && (
          <Text accessibilityRole="alert" style={styles.warningText}>
            {formatStaleReasons(row.suggestion.staleReasons)}. Review manually or request updated suggestions.
          </Text>
        )}

        {row.suggestion.value !== null && (
          <Text style={ui.body}>
            Suggested: <Text style={{ fontWeight: '700', color: palette.ink }}>{LABEL_TITLES[row.suggestion.value]}</Text>
          </Text>
        )}
        {!!row.suggestion.reason && <Text style={ui.body}>{row.suggestion.reason}</Text>}
        <Text style={ui.caption}>
          {[
            row.suggestion.source === 'after.note' ? 'From move-out note' : row.suggestion.source,
            row.suggestion.revision !== null ? `Rev ${row.suggestion.revision}` : null,
            row.suggestion.model ?? null,
          ].filter(Boolean).join(' · ') || 'Advisory only'}
        </Text>

        {!row.suggestion.stale && row.suggestion.value !== null && canLabel && row.finalLabel !== row.suggestion.value && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Use suggested label ${LABEL_TITLES[row.suggestion.value]} for ${row.name}`}
            onPress={onAcceptSuggestion}
            style={styles.acceptButton}
          >
            <Text style={styles.smallSecondaryText}>Use {LABEL_TITLES[row.suggestion.value]}</Text>
          </Pressable>
        )}
      </View>
    )}

    {!!unresolvedPrompt && (
      <View style={styles.uninspectedBox}>
        <Text style={styles.warningTitle}>More detail needed</Text>
        <Text style={ui.body}>{unresolvedPrompt}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Edit note for ${row.name}`}
          style={styles.mutedLinkBtn}
          onPress={() => noteInputRef.current?.focus()}
        >
          <Text style={[styles.mutedLink, { color: palette.primary }]}>Edit note</Text>
        </Pressable>
      </View>
    )}

    {canLabel && (
      <View style={{ gap: 8, paddingTop: 6, borderTopWidth: 1, borderTopColor: palette.lineSoft }}>
        <View style={ui.between}>
          <View style={[ui.row, { gap: 8 }]}>
            <Text style={styles.sectionLabel}>Final label</Text>
            <Text style={[ui.caption, { fontWeight: '600', color: row.finalLabel === null ? palette.brass : palette.primary }]}>
              {row.finalLabel === null ? 'Required'
                : decisionState === 'overridden' ? 'Manager override'
                  : decisionState === 'confirmed' ? 'Confirmed' : 'Selected'}
            </Text>
          </View>
          {row.finalLabel !== null && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Clear label for ${row.name}`}
              hitSlop={8}
              onPress={() => onSelectLabel(null)}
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
            const activeBg = label === 'damage' ? palette.dangerSolid : palette.primary;
            return <Pressable
              key={label}
              accessibilityRole="radio"
              aria-checked={active}
              accessibilityLabel={`${row.name} label · ${LABEL_TITLES[label]}`}
              onPress={() => onSelectLabel(label)}
              style={[
                styles.labelPill,
                active && { backgroundColor: activeBg, borderColor: activeBg },
              ]}
            >
              <Text style={[styles.labelText, active && { color: '#ffffff', fontWeight: '600' }]}>
                {LABEL_TITLES[label]}
              </Text>
            </Pressable>;
          })}
        </View>
        <Text style={ui.caption}>
          {row.finalLabel ? LABEL_DESCRIPTIONS[row.finalLabel] : 'You decide the final label.'}
        </Text>
      </View>
    )}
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
  const pct = summary.totalItems ? Math.round((100 * ratedCount) / summary.totalItems) : 100;
  const totalOutcome = Math.max(1, summary.counts.worse + summary.counts.better + summary.counts.same + summary.counts.uncomparable);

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

  return <KeyboardAvoidingView style={{ flex: 1, backgroundColor: palette.canvas }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    {!hideHeader && (
      <View style={styles.header}>
        <View style={ui.between}>
          <Pressable accessibilityRole="button" style={styles.headerLink} onPress={onBack}>
            <Feather name="arrow-left" size={18} color={palette.ink} />
            <Text style={styles.backText}>Back</Text>
          </Pressable>
          <View style={ui.row}>
            <View accessibilityLabel={online ? 'Online' : 'Offline'} style={styles.onlinePill}>
              <View style={[styles.tinyDot, { backgroundColor: online ? palette.primaryMid : palette.brassSolid }]} />
              <Text style={styles.onlineText}>{online ? 'Online' : 'Offline'}</Text>
            </View>
            <Pressable accessibilityRole="button" style={styles.headerLink} onPress={handleSaveDraft}>
              <Text style={ui.linkText}>Save draft</Text>
            </Pressable>
          </View>
        </View>

        <ProgressTrack />

        <View style={{ gap: 2 }}>
          <Text style={[ui.kicker, ui.num]}>
            {unit.building.toUpperCase()} · UNIT {unit.unit} · {unit.moveOutDate ?? 'MOVE-OUT'}
          </Text>
          <Text accessibilityRole="header" style={ui.title}>Review inspection</Text>
        </View>

        <View style={{ gap: 6 }}>
          <View style={ui.between}>
            <Text accessibilityLiveRegion="polite" style={[styles.progressLabel, ui.num]}>
              {ratedCount} of {summary.totalItems} rated
              {draft.kind !== 'move_in' && summary.counts.worse > 0 ? ` · ${unresolvedDeclineCount} to label` : ''}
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
          <View style={[styles.uninspectedBox, ui.between]}>
            <Text accessibilityRole="alert" style={[styles.warningText, { flex: 1 }]}>
              Unsaved edits. Check storage before leaving.
            </Text>
            <Pressable accessibilityRole="button" onPress={() => change(draft)}>
              <Text style={ui.linkText}>Retry save</Text>
            </Pressable>
          </View>
        )}
      </View>
    )}

    <ScrollView
      ref={scrollRef}
      contentContainerStyle={ui.list}
      keyboardShouldPersistTaps="handled"
    >
      {hideHeader && saveFailed && (
        <View style={[styles.uninspectedBox, ui.between]}>
          <Text accessibilityRole="alert" style={[styles.warningText, { flex: 1 }]}>
            Unsaved edits. Check storage before leaving.
          </Text>
          <Pressable accessibilityRole="button" onPress={() => change(draft)}>
            <Text style={ui.linkText}>Retry save</Text>
          </Pressable>
        </View>
      )}

      <View style={ui.card}>
        <View style={ui.between}>
          <Text style={styles.summaryKicker}>COMPARISON SUMMARY</Text>
          <Text style={[ui.caption, ui.num]}>{summary.changedCount} changes</Text>
        </View>

        <View style={styles.stackBar}>
          {summary.counts.worse > 0 && <View style={[styles.stackSeg, { flex: summary.counts.worse / totalOutcome, backgroundColor: palette.brassSolid }]} />}
          {summary.counts.better > 0 && <View style={[styles.stackSeg, { flex: summary.counts.better / totalOutcome, backgroundColor: palette.successSolid }]} />}
          {summary.counts.same > 0 && <View style={[styles.stackSeg, { flex: summary.counts.same / totalOutcome, backgroundColor: palette.lineStrong }]} />}
          {summary.counts.uncomparable > 0 && <View style={[styles.stackSeg, { flex: summary.counts.uncomparable / totalOutcome, backgroundColor: palette.surfaceMuted }]} />}
        </View>

        <View style={styles.summaryGrid}>
          <View style={styles.summaryCell}>
            <Text style={[styles.summaryCount, ui.num, summary.counts.worse > 0 && { color: palette.brass }]}>
              {summary.counts.worse}
            </Text>
            <Text style={styles.summaryLabel}>Declined</Text>
          </View>
          <View style={styles.summarySep} />
          <View style={styles.summaryCell}>
            <Text style={[styles.summaryCount, ui.num, summary.counts.better > 0 && { color: palette.success }]}>
              {summary.counts.better}
            </Text>
            <Text style={styles.summaryLabel}>Improved</Text>
          </View>
          <View style={styles.summarySep} />
          <View style={styles.summaryCell}>
            <Text style={[styles.summaryCount, ui.num]}>{summary.counts.same}</Text>
            <Text style={styles.summaryLabel}>Same</Text>
          </View>
          <View style={styles.summarySep} />
          <View style={styles.summaryCell}>
            <Text style={[styles.summaryCount, ui.num, { color: palette.muted }]}>{summary.counts.uncomparable}</Text>
            <Text style={styles.summaryLabel}>N/A</Text>
          </View>
        </View>

        {summary.unsafeItemIds.length > 0 && (
          <View style={styles.unsafeStrip}>
            <Feather name="alert-triangle" size={13} color={palette.danger} />
            <Text style={[styles.unsafeText, ui.num]}>
              {summary.unsafeItemIds.length} unsafe {summary.unsafeItemIds.length === 1 ? 'item' : 'items'} rated 1/5
            </Text>
          </View>
        )}

        {totalUnresolved > 0 ? (
          <View style={styles.unresolvedRow}>
            <Text style={[ui.body, ui.num, { flex: 1 }]}>
              {totalUnresolved} unresolved
              {unratedCount > 0 ? ` (${unratedCount} unrated)` : ''}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Jump to next unresolved item"
              onPress={jumpToNextUnresolved}
              style={styles.jumpBtn}
            >
              <Text style={ui.linkText}>Next</Text>
              <Feather name="arrow-down" size={13} color={palette.primary} />
            </Pressable>
          </View>
        ) : (
          <View style={[ui.row, { gap: 7 }]}>
            <Feather name="check-circle" size={16} color={palette.primary} />
            <Text style={[ui.body, { color: palette.primary, fontWeight: '600' }]}>
              All items rated{draft.kind !== 'move_in' && summary.counts.worse > 0 ? ' and labeled' : ''}.
            </Text>
          </View>
        )}
      </View>

      {draft.kind !== 'move_in' && (
        <View style={[ui.card, styles.aiCard]}>
          <View style={ui.between}>
            <Text style={ui.heading}>Suggest labels from notes</Text>
            <View style={styles.d5Badge}>
              <Text style={styles.d5Text}>OPTIONAL · D5</Text>
            </View>
          </View>
          <Text style={ui.caption}>
            {!online
              ? 'Offline — connect to request note-based label suggestions.'
              : unresolvedDeclineCount > 0
                ? `${unresolvedDeclineCount} declined ${unresolvedDeclineCount === 1 ? 'item needs' : 'items need'} a label. Request suggestions from written notes.`
                : 'All declined items already have a final label.'}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Suggest labels from notes"
            aria-busy={requesting}
            disabled={!canRequestD5}
            onPress={handleRequestSuggestions}
            style={[styles.secondaryAction, !canRequestD5 && { opacity: 0.45 }]}
          >
            <Feather name="tag" size={14} color={palette.primary} />
            <Text style={ui.linkText}>
              {requesting ? 'Requesting suggestions…' : 'Suggest labels from notes'}
            </Text>
          </Pressable>
          {banner && (
            <Text
              accessibilityRole={banner.tone === 'error' ? 'alert' : 'text'}
              style={banner.tone === 'error' ? styles.warningText : ui.caption}
            >
              {banner.text}
            </Text>
          )}
        </View>
      )}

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
            aria-expanded={!collapsed}
            accessibilityLabel={`${group.room} section`}
            onPress={() => setCollapsedRooms(prev => ({ ...prev, [group.room]: !prev[group.room] }))}
            style={styles.roomHeader}
          >
            <View style={{ flex: 1, gap: 1 }}>
              <Text accessibilityRole="header" style={styles.roomTitle}>{group.room}</Text>
              <Text style={[ui.caption, ui.num]}>
                {[
                  `${group.totalCount} ${group.totalCount === 1 ? 'item' : 'items'}`,
                  group.unratedCount > 0 ? `${group.unratedCount} unrated` : null,
                  group.unresolvedDeclineCount > 0 ? `${group.unresolvedDeclineCount} to label` : null,
                  group.unsafeCount > 0 ? `${group.unsafeCount} unsafe` : null,
                ].filter(Boolean).join(' · ')}
              </Text>
            </View>
            <View style={ui.row}>
              {roomDone && <Feather name="check-circle" size={16} color={palette.primary} />}
              <Feather name={collapsed ? 'chevron-down' : 'chevron-up'} size={17} color={palette.mutedSoft} />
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
        <Text accessibilityRole="alert" style={styles.warningText}>{advanceError}</Text>
      )}
      {!summary.canAdvance && (
        <View style={styles.footerHint}>
          <Text style={[ui.caption, { color: palette.brass, fontWeight: '600', flex: 1 }]}>
            {draft.kind === 'move_out' && summary.notInspectedItemIds.length === unratedCount && !unresolvedDeclineCount
              ? 'You can export a report. Rate remaining items before repairs.'
              : unratedCount === 1 ? 'Rate 1 remaining item to continue.' : `Rate ${unratedCount} remaining items to continue.`}
          </Text>
          <Pressable accessibilityRole="button" hitSlop={8} onPress={jumpToNextUnresolved}>
            <Text style={ui.linkText}>Jump</Text>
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
          <Text style={[ui.linkText, { color: palette.body }]}>Save draft</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Save and next"
          aria-busy={advancing}
          disabled={!summary.canAdvance || advancing}
          onPress={handleAdvance}
          style={[ui.action, { flex: 1 }, (!summary.canAdvance || advancing) && { opacity: 0.4 }]}
        >
          <Text style={ui.actionText}>{advancing ? 'Saving…' : 'Save & Next'}</Text>
          {!advancing && <Feather name="arrow-right" size={16} color="#ffffff" />}
        </Pressable>
      </View>
    </View>
  </KeyboardAvoidingView>;
}

const styles = StyleSheet.create({
  header: {
    paddingHorizontal: 18,
    paddingTop: 8,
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
  onlinePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.line,
  },
  onlineText: {
    fontSize: 11,
    fontWeight: '600',
    color: palette.muted,
  },
  tinyDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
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
  summaryKicker: {
    fontFamily: fonts.mono,
    fontSize: 10,
    fontWeight: '600',
    color: palette.muted,
    letterSpacing: 1.0,
  },
  stackBar: {
    flexDirection: 'row',
    height: 7,
    borderRadius: 4,
    overflow: 'hidden',
    backgroundColor: palette.surfaceMuted,
    gap: 2,
  },
  stackSeg: {
    height: 7,
    borderRadius: 2,
  },
  summaryGrid: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  summarySep: {
    width: 1,
    height: 28,
    backgroundColor: palette.lineSoft,
  },
  summaryCell: {
    flex: 1,
    alignItems: 'center',
    gap: 1,
  },
  summaryCount: {
    fontFamily: fonts.mono,
    fontSize: 18,
    fontWeight: '600',
    color: palette.ink,
  },
  summaryLabel: {
    fontSize: 11,
    color: palette.muted,
    fontWeight: '500',
  },
  unsafeStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    backgroundColor: palette.dangerSoft,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: palette.dangerBorder,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  unsafeText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: palette.danger,
  },
  unresolvedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: palette.lineSoft,
  },
  jumpBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 999,
    backgroundColor: palette.primarySoft,
    borderWidth: 1,
    borderColor: palette.primaryBorder,
  },
  aiCard: {
    borderLeftWidth: 3,
    borderLeftColor: palette.brassSolid,
  },
  d5Badge: {
    backgroundColor: palette.brassSoft,
    borderWidth: 1,
    borderColor: palette.brassBorder,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  d5Text: {
    fontFamily: fonts.mono,
    fontSize: 9.5,
    fontWeight: '600',
    color: palette.brass,
    letterSpacing: 0.7,
  },
  secondaryAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    minHeight: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: palette.primaryBorder,
    backgroundColor: palette.primarySoft,
    paddingHorizontal: 14,
  },
  roomHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    paddingTop: 10,
    minHeight: 42,
  },
  roomTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -0.25,
  },
  cardUninspected: {
    borderLeftWidth: 3,
    borderLeftColor: palette.brassSolid,
  },
  cardUnsafe: {
    borderLeftWidth: 3,
    borderLeftColor: palette.dangerSolid,
  },
  cardFocused: {
    borderColor: palette.primary,
    borderWidth: 1.5,
  },
  uninspectedBox: {
    borderLeftWidth: 2,
    borderLeftColor: palette.brassSolid,
    backgroundColor: palette.brassSoft,
    borderRadius: 8,
    padding: 11,
    gap: 6,
  },
  historyStrip: {
    borderLeftWidth: 2,
    borderLeftColor: palette.lineStrong,
    paddingLeft: 10,
    gap: 2,
  },
  compareStrip: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: palette.lineSoft,
    paddingVertical: 10,
    gap: 12,
  },
  compareCol: {
    flex: 1,
    gap: 4,
  },
  compareDivider: {
    width: 1,
    backgroundColor: palette.line,
  },
  compareLabel: {
    fontFamily: fonts.mono,
    fontSize: 9.5,
    fontWeight: '600',
    color: palette.mutedSoft,
    letterSpacing: 0.8,
  },
  compareScore: {
    fontFamily: fonts.mono,
    fontSize: 12.5,
    fontWeight: '600',
    color: palette.ink,
  },
  pip: {
    width: 6.5,
    height: 6.5,
    borderRadius: 3.25,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: palette.ink,
  },
  warningTitle: {
    color: palette.warning,
    fontSize: 13,
    fontWeight: '700',
  },
  warningText: {
    color: palette.warning,
    fontSize: 12.5,
    fontWeight: '600',
    lineHeight: 18,
  },
  inlineActions: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 2,
  },
  smallPrimary: {
    backgroundColor: palette.primary,
    borderRadius: 9,
    paddingHorizontal: 14,
    minHeight: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  smallPrimaryText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600',
  },
  smallSecondary: {
    borderRadius: 9,
    borderWidth: 1,
    borderColor: palette.line,
    backgroundColor: palette.surface,
    paddingHorizontal: 12,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  smallSecondaryText: {
    color: palette.ink,
    fontSize: 13,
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
    minHeight: 50,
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
  noteInput: {
    paddingVertical: 10,
    fontSize: 14,
    color: palette.ink,
    minHeight: 44,
    textAlignVertical: 'top',
  },
  mutedLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 30,
    alignSelf: 'flex-start',
  },
  mutedLink: {
    color: palette.muted,
    fontSize: 12.5,
    fontWeight: '600',
  },
  evidenceRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  evidenceChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: palette.canvas,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: palette.line,
    paddingHorizontal: 10,
    paddingVertical: 6,
    maxWidth: '100%',
  },
  thumb: {
    width: 26,
    height: 26,
    borderRadius: 4,
    backgroundColor: palette.line,
  },
  evidenceText: {
    fontSize: 12.5,
    color: palette.ink,
    flexShrink: 1,
  },
  suggestionStrip: {
    borderLeftWidth: 2.5,
    borderLeftColor: palette.brassSolid,
    backgroundColor: palette.brassSoft,
    padding: 12,
    gap: 5,
    borderTopRightRadius: 10,
    borderBottomRightRadius: 10,
  },
  suggestionStale: {
    backgroundColor: palette.canvas,
    borderLeftColor: palette.mutedSoft,
  },
  suggestionKicker: {
    fontFamily: fonts.mono,
    fontSize: 9.5,
    fontWeight: '600',
    color: palette.brass,
    letterSpacing: 0.9,
  },
  acceptButton: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: palette.brassBorder,
    backgroundColor: palette.surface,
    borderRadius: 8,
    paddingHorizontal: 12,
    minHeight: 34,
    justifyContent: 'center',
    marginTop: 2,
    ...shadowCard,
  },
  labelRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  labelPill: {
    borderRadius: 999,
    backgroundColor: palette.canvas,
    borderWidth: 1,
    borderColor: palette.line,
    paddingHorizontal: 13,
    minHeight: 37,
    justifyContent: 'center',
  },
  labelText: {
    fontSize: 12.5,
    fontWeight: '500',
    color: palette.body,
  },
  footer: {
    backgroundColor: palette.surface,
    borderTopWidth: 1,
    borderColor: palette.line,
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 14,
    gap: 8,
    ...shadowBar,
  },
  footerHint: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: palette.brassSoft,
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  footerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  draftButton: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: palette.line,
    backgroundColor: palette.surface,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
