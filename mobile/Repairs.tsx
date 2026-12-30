import { waitForResponse } from './requestTimeout';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, BackHandler, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import type { Unit } from './data';
import { ink, line, muted, teal, ui } from './theme';
import {
  ACTION_TITLES, FinishInspectionRequest, FinishInspectionResult, FinishRequestError,
  INITIAL_ORDER_STATUS, LABEL_TITLES, M3ComparisonRowLike, M3ReviewDraftLike, PendingFinishOp,
  REPAIR_ACTIONS, REPLACE_SELECTION_PROMPT, RepairAction, RepairCandidate, RepairRoomGroup,
  RepairSelectionState, RepairSuggestion, applyRepairSuggestions, buildFinishPayload,
  candidatesFromComparisonRows, candidatesFromReviewDraft, createRepairSelection,
  finishFingerprint, groupRepairsByRoom, partitionSuggestions, pruneRepairSelection,
  isOpaqueId, isValidRating, readItemAction, requestFinishInspection, resolveFinishOperation, setRepairItemAction,
  toggleRepairItem, toggleRepairRoom,
} from './repairsModel';

export type RepairsProps = {
  unit: Pick<Unit, 'unitId' | 'unit' | 'building' | 'moveInDate' | 'moveOutDate'>;
  /** Optional reviewed draft directly from M3 Review (provides inspectionId, revision, and items). */
  draft?: M3ReviewDraftLike;
  /** Optional comparison rows directly from M3 buildReviewModel or B2 comparison endpoint. */
  comparisonRows?: readonly M3ComparisonRowLike[];
  /** Explicit inspection ID (falls back to draft.inspectionId). */
  inspectionId?: string;
  /** Confirmed saved revision (falls back to draft.revision). */
  revision?: number;
  /** Optional normalized repair candidates (overrides draft/comparisonRows when supplied). */
  items?: readonly RepairCandidate[];
  suggestions?: readonly RepairSuggestion[];
  online: boolean;
  savedState?: string;
  completionDate?: string;
  dueDate?: string;
  initialSelectedItemIds?: readonly string[];
  initialItemActions?: Record<string, RepairAction>;
  initialSuggestionItemIds?: readonly string[];
  initialManualDirty?: boolean;
  onBack: () => void;
  onSaveDraft?: () => void;
  onSelectionChange?: (selection: RepairSelectionState) => void;
  onFinish?: (request: FinishInspectionRequest) => Promise<FinishInspectionResult>;
  apiBaseUrl?: string;
  onComplete: (result: FinishInspectionResult) => void;
};

function createOperationId(inspectionId: string, revision: number): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return `op-finish-${cryptoApi.randomUUID()}`;
  }
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let hash = 2166136261;
  const seed = `${inspectionId}:${revision}:${suffix}`;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `op-finish-${(hash >>> 0).toString(16)}-${suffix}`;
}

function formatScorePair(before: number | null, after: number | null): string {
  const start = before === null ? 'Unrated' : `${before}/5`;
  const end = after === null ? 'Unrated' : after === 1 ? '1/5 · Unsafe' : `${after}/5`;
  return `${start} → ${end}`;
}

function CheckBoxVisual({ state, disabled }: { state: 'empty' | 'mixed' | 'checked'; disabled: boolean }) {
  const filled = state !== 'empty';
  return <View style={[styles.checkbox, filled && styles.checkboxFilled, disabled && styles.checkboxDisabled]}>
    {state === 'checked' && <Feather name="check" size={14} color="white" />}
    {state === 'mixed' && <Feather name="minus" size={14} color="white" />}
  </View>;
}

function ConfirmReplaceModal({
  visible,
  onCancel,
  onConfirm,
}: {
  visible: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!visible) return null;
  return <Modal transparent animationType="fade" onRequestClose={onCancel}>
    <View style={styles.overlay}>
      <View style={[ui.card, styles.modalCard]} accessibilityViewIsModal>
        <Text accessibilityRole="header" style={ui.heading}>{REPLACE_SELECTION_PROMPT}</Text>
        <Text style={ui.body}>
          Applying suggestions replaces your current repair selection and action choices.
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Replace selection"
          style={styles.primary}
          onPress={onConfirm}
        >
          <Text style={[ui.heading, styles.white]}>Replace selection</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel"
          style={styles.modalCancel}
          onPress={onCancel}
        >
          <Text style={styles.linkText}>Cancel</Text>
        </Pressable>
      </View>
    </View>
  </Modal>;
}

export default function Repairs({
  unit,
  draft,
  comparisonRows,
  inspectionId,
  revision,
  items,
  suggestions,
  online,
  savedState,
  completionDate,
  dueDate,
  initialSelectedItemIds,
  initialItemActions,
  initialSuggestionItemIds,
  initialManualDirty,
  onBack,
  onSaveDraft,
  onSelectionChange,
  onFinish,
  apiBaseUrl,
  onComplete,
}: RepairsProps) {
  const effectiveInspectionId = inspectionId ?? draft?.inspectionId ?? '';
  const effectiveRevision = revision ?? draft?.revision ?? 0;

  const candidates = useMemo<RepairCandidate[]>(() => {
    if (items) return [...items];
    if (comparisonRows) return candidatesFromComparisonRows(comparisonRows);
    if (draft) return candidatesFromReviewDraft(draft);
    return [];
  }, [items, comparisonRows, draft]);

  const [selection, setSelection] = useState<RepairSelectionState>(() =>
    createRepairSelection(candidates, {
      selectedItemIds: initialSelectedItemIds,
      itemActions: initialItemActions,
      suggestionItemIds: initialSuggestionItemIds,
      manualDirty: initialManualDirty,
    }),
  );
  const [confirmingReplace, setConfirmingReplace] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [infoBanner, setInfoBanner] = useState<string | null>(null);

  const submittingLockRef = useRef(false);
  const mountedRef = useRef(true);
  const pendingOpRef = useRef<PendingFinishOp | null>(null);
  const visit = useMemo(() => ({}), [effectiveInspectionId, unit.unitId]);
  const activeInspectionRef = useRef(visit);
  activeInspectionRef.current = visit;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Reset transient state when switching to a different inspection.
  const prevInspectionRef = useRef(visit);
  useEffect(() => {
    if (prevInspectionRef.current === visit) return;
    prevInspectionRef.current = visit;
    pendingOpRef.current = null;
    submittingLockRef.current = false;
    setSubmitting(false);
    setConfirmingReplace(false);
    setErrorBanner(null);
    setInfoBanner(null);
    setSelection(createRepairSelection(candidates, {
      selectedItemIds: initialSelectedItemIds,
      itemActions: initialItemActions,
      suggestionItemIds: initialSuggestionItemIds,
      manualDirty: initialManualDirty,
    }));
  }, [visit]);

  // Reconcile selection if checklist items shrink or update.
  useEffect(() => {
    setSelection(prev => pruneRepairSelection(prev, candidates));
  }, [candidates]);

  const { valid: validSuggestions, withheld: withheldSuggestions } = useMemo(
    () => partitionSuggestions(suggestions, candidates, effectiveRevision),
    [suggestions, candidates, effectiveRevision],
  );

  const canApplySuggestions = online && validSuggestions.length > 0 && !submitting;

  // Auto-close confirmation dialog if applying suggestions becomes unavailable (e.g., going offline).
  useEffect(() => {
    if (confirmingReplace && !canApplySuggestions) {
      setConfirmingReplace(false);
    }
  }, [confirmingReplace, canApplySuggestions]);

  // Android hardware Back: dismiss confirmation modal first, block while submitting, else navigate Back.
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (confirmingReplace) {
        setConfirmingReplace(false);
        return true;
      }
      if (submittingLockRef.current) return true;
      onBack();
      return true;
    });
    return () => listener.remove();
  }, [confirmingReplace, onBack]);

  const rooms = useMemo<RepairRoomGroup[]>(
    () => groupRepairsByRoom(candidates, selection.selectedItemIds),
    [candidates, selection.selectedItemIds],
  );

  const candidateById = useMemo(
    () => new Map(candidates.map(c => [c.itemId, c])),
    [candidates],
  );
  const selectedSet = useMemo(() => new Set(selection.selectedItemIds), [selection.selectedItemIds]);
  const selectedCount = selection.selectedItemIds.length;
  const selectedUnsafeCount = useMemo(
    () => selection.selectedItemIds.filter(id => candidateById.get(id)?.afterRating === 1).length,
    [selection.selectedItemIds, candidateById],
  );

  const complete = candidates.length > 0 && candidateById.size === candidates.length &&
    candidates.every(item => isOpaqueId(item.itemId) && isValidRating(item.afterRating));
  const canFinish = !submitting && complete && isOpaqueId(effectiveInspectionId) &&
    Number.isSafeInteger(effectiveRevision) && effectiveRevision >= 1;

  function commitSelection(next: RepairSelectionState) {
    setSelection(next);
    setErrorBanner(null);
    onSelectionChange?.(next);
  }

  function handleToggleRoom(roomName: string) {
    if (submitting) return;
    setInfoBanner(null);
    commitSelection(toggleRepairRoom(selection, roomName, candidates));
  }

  function handleToggleItem(itemId: string) {
    if (submitting) return;
    setInfoBanner(null);
    commitSelection(toggleRepairItem(selection, itemId, candidates));
  }

  function handleSetAction(itemId: string, action: RepairAction) {
    if (submitting) return;
    commitSelection(setRepairItemAction(selection, itemId, action));
  }

  function handleApplySuggestions(confirmed: boolean) {
    if (submitting) return;
    const outcome = applyRepairSuggestions(selection, validSuggestions, candidates, {
      online,
      confirmed,
    });
    if (outcome.applied) {
      setConfirmingReplace(false);
      commitSelection(outcome.selection);
      setInfoBanner(
        `Applied ${outcome.selection.selectedItemIds.length} suggested ${outcome.selection.selectedItemIds.length === 1 ? 'item' : 'items'}.`,
      );
      return;
    }
    if (outcome.needsConfirmation) {
      setConfirmingReplace(true);
    }
  }

  async function handleFinish() {
    if (!canFinish || submittingLockRef.current) return;
    submittingLockRef.current = true;
    setSubmitting(true);
    setErrorBanner(null);
    setInfoBanner(null);

    const targetInspection = effectiveInspectionId;
    try {
      const fp = finishFingerprint(targetInspection, effectiveRevision, selection, completionDate, dueDate);
      const pending = resolveFinishOperation(
        pendingOpRef.current,
        fp,
        () => createOperationId(targetInspection, effectiveRevision),
      );
      pendingOpRef.current = pending;

      const request = buildFinishPayload(effectiveRevision, selection, pending.operationId, {
        completionDate,
        dueDate,
      });

      const finisher = onFinish ?? (
        apiBaseUrl
          ? (body: FinishInspectionRequest) => requestFinishInspection(targetInspection, body, { apiBaseUrl })
          : null
      );
      if (!finisher) {
        throw new Error('Inspection finish endpoint is not connected yet.');
      }

      const result = await waitForResponse(finisher(request));
      if (!mountedRef.current || activeInspectionRef.current !== visit) return;
      if (result.inspectionId !== targetInspection ||
          (result.unitId !== undefined && result.unitId !== unit.unitId) ||
          (result.revision !== undefined && result.revision !== request.revision) ||
          (request.selectedItemIds.length ? !isOpaqueId(result.workOrderId) : result.workOrderId !== null)) {
        throw new Error('Unexpected completion receipt. Retry to verify the saved inspection.');
      }
      onComplete(result);
      pendingOpRef.current = null;
    } catch (err) {
      if (!mountedRef.current || activeInspectionRef.current !== visit) return;
      const message = err instanceof FinishRequestError || err instanceof Error
        ? err.message
        : 'Could not complete inspection. Check your connection and retry.';
      setErrorBanner(message);
    } finally {
      if (mountedRef.current && activeInspectionRef.current === visit) {
        submittingLockRef.current = false;
        setSubmitting(false);
      }
    }
  }

  const { width, fontScale } = useWindowDimensions();
  const separateStatus = onSaveDraft && width < 390 * fontScale;
  const statusLabel = [
    online ? 'Online' : 'Offline',
    savedState ?? null,
    effectiveRevision > 0 ? `Rev ${effectiveRevision}` : null,
  ].filter(Boolean).join(' · ');
  const status = (
    <View accessible accessibilityLabel={statusLabel} style={[styles.statusPill, !online && styles.statusPillOffline]}>
      <Feather name={online ? 'wifi' : 'wifi-off'} size={13} color={online ? teal : '#86350a'} />
      <Text style={[styles.statusText, !online && { color: '#86350a' }]}>{statusLabel}</Text>
    </View>
  );

  return <View style={styles.container}>
    <View style={[ui.header, { paddingTop: 6, gap: 6 }]}>
      <View style={ui.between}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          accessibilityState={{ disabled: submitting }}
          disabled={submitting}
          style={[ui.row, styles.headerLink]}
          onPress={onBack}
        >
          <Feather name="arrow-left" size={18} color={submitting ? muted : teal} />
          <Text style={[styles.linkText, submitting && { color: muted }]} numberOfLines={1}>Back</Text>
        </Pressable>
        {!separateStatus && status}
        {onSaveDraft && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save draft"
            accessibilityState={{ disabled: submitting }}
            disabled={submitting}
            style={styles.headerLink}
            onPress={onSaveDraft}
          >
            <Text style={[styles.linkText, submitting && { color: muted }]} numberOfLines={1}>Save draft</Text>
          </Pressable>
        )}
      </View>
      {separateStatus && <View style={ui.row}>{status}</View>}

      <Text style={ui.caption}>
        {unit.building} · Unit {unit.unit} · {draft?.kind === 'move_in'
          ? `Move-in ${unit.moveInDate ?? 'Unscheduled'}`
          : `Move-out ${unit.moveOutDate ?? 'Unscheduled'}`}
      </Text>
      {!!candidates.length && !complete && <Text accessibilityRole="alert">Return to Review and check all items and ratings before finishing.</Text>}
      <Text style={ui.kicker}>STEP 3 OF 4 · CHOOSE REPAIRS</Text>
      <Text accessibilityRole="header" style={ui.title}>Choose repairs</Text>
      <View style={ui.between}>
        <Text accessibilityLiveRegion="polite" style={ui.body}>
          {selectedCount} of {candidates.length} {candidates.length === 1 ? 'item' : 'items'} selected
        </Text>
        {selectedUnsafeCount > 0 && (
          <View style={styles.unsafeChip}>
            <Feather name="alert-triangle" size={13} color="#af3426" />
            <Text style={styles.unsafeText}>{selectedUnsafeCount} unsafe</Text>
          </View>
        )}
      </View>
    </View>

    <ScrollView contentContainerStyle={ui.list} keyboardShouldPersistTaps="handled">
      <View style={ui.card}>
        <View style={[ui.between, { flexWrap: 'wrap' }]}>
          <View style={[ui.row, { gap: 6, flexShrink: 1 }]}>
            <Feather name="tool" size={16} color={teal} />
            <Text style={[ui.heading, { flexShrink: 1 }]}>Evidence-backed suggestions</Text>
          </View>
          <Text style={ui.caption}>{validSuggestions.length} ready</Text>
        </View>

        {validSuggestions.length > 0 ? (
          <View style={{ gap: 8 }}>
            {validSuggestions.map(s => {
              const item = candidateById.get(s.itemId);
              return <View key={s.itemId} style={styles.suggestionRow}>
                <View style={ui.between}>
                  <Text style={[ui.body, { fontWeight: '700', flex: 1 }]}>
                    {item ? `${item.room} · ${item.name}` : s.itemId}
                  </Text>
                  <View style={styles.actionBadge}>
                    <Text style={styles.actionBadgeText}>{ACTION_TITLES[s.action]}</Text>
                  </View>
                </View>
                {!!s.observation && <Text style={ui.caption}>Observed: {s.observation}</Text>}
                <Text style={ui.body}>{s.reason}</Text>
                <Text style={ui.caption}>
                  {[
                    `${s.evidenceIds.length} ${s.evidenceIds.length === 1 ? 'evidence file' : 'evidence files'}`,
                    s.source ?? null,
                    s.model ?? null,
                  ].filter(Boolean).join(' · ')}
                </Text>
              </View>;
            })}
          </View>
        ) : (
          <Text style={ui.caption}>
            No valid evidence-backed repair suggestions for this revision. Select items manually below.
          </Text>
        )}

        {withheldSuggestions.length > 0 && (
          <Text style={ui.caption}>
            {withheldSuggestions.length} {withheldSuggestions.length === 1 ? 'suggestion was' : 'suggestions were'} withheld due to missing, stale, or uncertain evidence.
          </Text>
        )}

        {!online && (
          <Text style={styles.warningText}>
            Offline — connect to apply suggestions. Manual selection remains available.
          </Text>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Apply suggestions"
          accessibilityState={{ disabled: !canApplySuggestions }}
          disabled={!canApplySuggestions}
          onPress={() => handleApplySuggestions(false)}
          style={[styles.secondaryAction, !canApplySuggestions && styles.buttonDisabled]}
        >
          <Feather name="check-square" size={16} color={canApplySuggestions ? teal : muted} />
          <Text style={[styles.linkText, !canApplySuggestions && { color: muted }]}>
            Apply suggestions
          </Text>
        </Pressable>

        {infoBanner && (
          <View style={styles.infoBanner}>
            <Text style={ui.body}>{infoBanner}</Text>
          </View>
        )}
      </View>

      {candidates.length === 0 && (
        <View style={ui.card}>
          <Text style={ui.body}>No checklist items available for repair selection.</Text>
        </View>
      )}

      {rooms.map(group => {
        const checkedValue: boolean | 'mixed' = group.state === 'checked'
          ? true
          : group.state === 'mixed'
            ? 'mixed'
            : false;
        return <View key={group.room} style={[ui.card, { paddingVertical: 6 }]}>
          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel={`${group.room} room selection`}
            accessibilityState={{ checked: checkedValue, disabled: submitting }}
            aria-checked={checkedValue}
            disabled={submitting}
            onPress={() => handleToggleRoom(group.room)}
            style={styles.roomRow}
          >
            <CheckBoxVisual state={group.state} disabled={submitting} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={ui.heading}>{group.room}</Text>
              <Text style={ui.caption}>
                {group.selectedCount}/{group.items.length} selected
                {group.state === 'checked' ? ' · Tap to clear room' : ' · Tap to select all'}
              </Text>
            </View>
          </Pressable>

          {group.items.map(item => {
            const checked = selectedSet.has(item.itemId);
            const isUnsafe = item.afterRating === 1;
            const currentAction = readItemAction(selection.itemActions, item.itemId);
            return <View key={item.itemId} style={styles.itemContainer}>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel={`${item.room} · ${item.name}`}
                accessibilityState={{ checked, disabled: submitting }}
                aria-checked={checked}
                disabled={submitting}
                onPress={() => handleToggleItem(item.itemId)}
                style={styles.itemRow}
              >
                <CheckBoxVisual state={checked ? 'checked' : 'empty'} disabled={submitting} />
                <View style={{ flex: 1, gap: 3 }}>
                  <View style={ui.between}>
                    <Text style={[ui.body, { fontWeight: '600', flex: 1 }]}>{item.name}</Text>
                    <Text style={[ui.caption, isUnsafe && styles.unsafeScore]}>
                      {formatScorePair(item.beforeRating, item.afterRating)}
                    </Text>
                  </View>
                  {!!item.note && <Text style={ui.caption}>{item.note}</Text>}
                  <View style={[ui.row, { flexWrap: 'wrap', gap: 6 }]}>
                    {item.finalLabel && (
                      <View style={styles.labelChip}>
                        <Text style={styles.labelChipText}>{LABEL_TITLES[item.finalLabel]}</Text>
                      </View>
                    )}
                    {item.mediaIds.length > 0 && (
                      <Text style={ui.caption}>
                        {item.mediaIds.length} {item.mediaIds.length === 1 ? 'photo' : 'photos'}
                      </Text>
                    )}
                  </View>
                </View>
              </Pressable>

              {checked && (
                <View
                  style={styles.actionRow}
                  accessibilityRole="radiogroup"
                  accessibilityLabel={`${item.name} work action`}
                >
                  {REPAIR_ACTIONS.map(action => {
                    const active = currentAction === action;
                    return <Pressable
                      key={action}
                      accessibilityRole="radio"
                      accessibilityLabel={`${item.name} · ${ACTION_TITLES[action]}`}
                      accessibilityState={{ checked: active, disabled: submitting }}
                      aria-checked={active}
                      disabled={submitting}
                      onPress={() => handleSetAction(item.itemId, action)}
                      style={[styles.actionPill, active && styles.actionPillActive]}
                    >
                      <Text style={[styles.actionPillText, active && styles.white]}>
                        {ACTION_TITLES[action]}
                      </Text>
                    </Pressable>;
                  })}
                </View>
              )}
            </View>;
          })}
        </View>;
      })}
    </ScrollView>

    <View style={styles.footer}>
      {errorBanner && (
        <View style={styles.alertBanner}>
          <Text accessibilityRole="alert" style={styles.warningText}>{errorBanner}</Text>
        </View>
      )}
      <Text style={ui.caption}>
        {selectedCount === 0
          ? 'No repairs selected — finishes the inspection without creating a work order.'
          : `Creates 1 work order (${INITIAL_ORDER_STATUS}) with ${selectedCount} ${selectedCount === 1 ? 'line' : 'lines'}.`}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Save and next"
        accessibilityState={{ disabled: !canFinish, busy: submitting }}
        disabled={!canFinish}
        onPress={handleFinish}
        style={[styles.primary, !canFinish && styles.primaryDisabled]}
      >
        {submitting ? (
          <View style={ui.row}>
            <ActivityIndicator size="small" color="white" />
            <Text style={[ui.heading, styles.white]}>Saving…</Text>
          </View>
        ) : (
          <Text style={[ui.heading, styles.white]}>Save & Next</Text>
        )}
      </Pressable>
    </View>

    <ConfirmReplaceModal
      visible={confirmingReplace}
      onCancel={() => setConfirmingReplace(false)}
      onConfirm={() => handleApplySuggestions(true)}
    />
  </View>;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f6f8f6' },
  headerLink: { minHeight: 48, minWidth: 48, flexShrink: 0, justifyContent: 'center', paddingHorizontal: 4 },
  linkText: { color: teal, fontSize: 15, fontWeight: '600' },
  white: { color: 'white', textAlign: 'center' },
  statusPill: {
    flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 1, minWidth: 0,
    backgroundColor: '#eaf4ef', borderRadius: 20, paddingHorizontal: 10, paddingVertical: 5,
    maxWidth: 220,
  },
  statusPillOffline: { backgroundColor: '#fff0df' },
  statusText: { color: teal, fontSize: 12, fontWeight: '700', flexShrink: 1 },
  unsafeChip: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: '#fdeceb', borderRadius: 10, paddingHorizontal: 9, paddingVertical: 4,
  },
  unsafeText: { color: '#af3426', fontSize: 12, fontWeight: '700' },
  unsafeScore: { color: '#af3426', fontWeight: '700' },
  suggestionRow: {
    backgroundColor: '#f3f9f6', borderRadius: 12, borderWidth: 1, borderColor: '#c7dfd5',
    padding: 10, gap: 4,
  },
  actionBadge: {
    backgroundColor: '#eaf4ef', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3,
  },
  actionBadgeText: { color: teal, fontSize: 12, fontWeight: '700' },
  secondaryAction: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    minHeight: 48, borderRadius: 14, borderWidth: 1, borderColor: teal, backgroundColor: '#eaf4ef',
    paddingHorizontal: 16,
  },
  buttonDisabled: { borderColor: line, backgroundColor: '#eef1f0' },
  infoBanner: { backgroundColor: '#eaf4ef', borderRadius: 10, padding: 10 },
  alertBanner: { backgroundColor: '#fff0df', borderRadius: 10, padding: 10 },
  warningText: { color: '#86350a', fontSize: 14, fontWeight: '600', lineHeight: 20 },
  checkbox: {
    width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: muted,
    alignItems: 'center', justifyContent: 'center', backgroundColor: 'white',
  },
  checkboxFilled: { backgroundColor: teal, borderColor: teal },
  checkboxDisabled: { opacity: 0.5 },
  roomRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    minHeight: 50, paddingVertical: 8,
  },
  itemContainer: {
    borderTopWidth: 1, borderColor: line, paddingVertical: 8, gap: 8,
  },
  itemRow: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 12, minHeight: 46, paddingTop: 2,
  },
  labelChip: {
    backgroundColor: '#e4ece9', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 2,
  },
  labelChipText: { color: ink, fontSize: 12, fontWeight: '600' },
  actionRow: {
    flexDirection: 'row', gap: 8, paddingLeft: 36,
  },
  actionPill: {
    minHeight: 44, paddingHorizontal: 16, borderRadius: 20,
    backgroundColor: '#e4ece9', alignItems: 'center', justifyContent: 'center',
  },
  actionPillActive: { backgroundColor: teal },
  actionPillText: { color: ink, fontSize: 14, fontWeight: '600' },
  footer: {
    backgroundColor: 'white', borderTopWidth: 1, borderColor: line,
    paddingHorizontal: 18, paddingTop: 10, paddingBottom: 14, gap: 8,
  },
  primary: {
    backgroundColor: teal, borderRadius: 14, padding: 12, minHeight: 50,
    alignItems: 'center', justifyContent: 'center',
  },
  primaryDisabled: { backgroundColor: '#9eb2ae' },
  overlay: {
    flex: 1, backgroundColor: 'rgba(20,47,48,0.45)',
    alignItems: 'center', justifyContent: 'center', padding: 22,
  },
  modalCard: { maxWidth: 400, width: '100%', padding: 22, gap: 14 },
  modalCancel: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
