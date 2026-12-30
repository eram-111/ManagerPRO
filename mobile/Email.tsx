import { waitForResponse } from './requestTimeout';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { ink, line, muted, teal, ui } from './theme';
import {
  AiDraftRequestPayload,
  AiDraftResponse,
  DraftSource,
  EmailContractor,
  EmailDraftState,
  EmailLineItem,
  EmailPhotoAttachment,
  EmailRequestError,
  EmailSendReceipt,
  EmailWorkOrder,
  REPLACE_DRAFT_PROMPT,
  ReconcileSendRequestPayload,
  ReconcileSendResult,
  SendEmailRequestPayload,
  appendEstimateRequest,
  applyAiDraftToState,
  applyRetakeFeedbackToDraft,
  assessLocalPhotoReadiness,
  checkCostEstimateRequest,
  createClientId,
  createInitialEmailDraft,
  formatBytes,
  isDraftLockedForEditing,
  removeAttachmentFromDraft,
  replaceLinePhotoInDraft,
  requestSendEmailHttp,
  saveEmailDraftHttp,
  sendPayloadFingerprint,
  verifyDelivery,
  resolveSendRequestId,
  updateDraftField,
  validateAiDraftResponse,
  validateDraftForSend,
} from './emailModel';

export type EmailProps = {
  workOrder: EmailWorkOrder;
  contractor: EmailContractor;
  unitLabel?: string;
  initialAttachments?: readonly EmailPhotoAttachment[];
  initialDraft?: Parameters<typeof createInitialEmailDraft>[0]['initialDraft'];
  online: boolean;
  savedState?: string;
  apiBaseUrl?: string;
  onBack: () => void;
  onDraftChange?: (draft: EmailDraftState) => void;
  onRetakePhoto?: (
    line: EmailLineItem,
    unclearMediaId?: string,
  ) => Promise<EmailPhotoAttachment | null> | EmailPhotoAttachment | null;
  onSaveDraft?: (
    draft: EmailDraftState,
    operationId: string,
  ) => Promise<Partial<EmailDraftState> | void> | Partial<EmailDraftState> | void;
  onRequestAiDraft?: (request: AiDraftRequestPayload) => Promise<AiDraftResponse> | AiDraftResponse;
  onSend?: (request: SendEmailRequestPayload) => Promise<EmailSendReceipt> | EmailSendReceipt;
  onReconcileSend?: (
    request: ReconcileSendRequestPayload,
  ) => Promise<ReconcileSendResult> | ReconcileSendResult;
  onSent?: (receipt: EmailSendReceipt) => void;
};

function draftSourceLabel(source: DraftSource): string {
  if (source === 'ai') return 'AI draft';
  if (source === 'ai_edited') return 'AI draft · Edited';
  return 'Manual draft';
}

function ratingBadgeText(rating: number | null): string {
  if (rating === 1) return '1/5 · Unsafe';
  if (rating === null) return 'Unrated';
  return `${rating}/5`;
}

export default function Email({
  workOrder,
  contractor,
  unitLabel,
  initialAttachments,
  initialDraft,
  online,
  savedState,
  apiBaseUrl,
  onBack,
  onDraftChange,
  onRetakePhoto,
  onSaveDraft,
  onRequestAiDraft,
  onSend,
  onReconcileSend,
  onSent,
}: EmailProps) {
  // Each visit gets its own identity, even when switching A → B → A.
  const scopeKey = useMemo(() => ({}), [workOrder.unitId, workOrder.inspectionId,
    workOrder.workOrderId, contractor.contractorId]);

  const [draft, setDraft] = useState<EmailDraftState>(() =>
    createInitialEmailDraft({
      workOrder,
      contractor,
      unitLabel,
      attachments: initialAttachments,
      initialDraft,
    }),
  );
  const [previewAttachment, setPreviewAttachment] = useState<EmailPhotoAttachment | null>(null);
  const [confirmingSend, setConfirmingSend] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [retakingItemId, setRetakingItemId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [infoBanner, setInfoBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [retakeFocusAlert, setRetakeFocusAlert] = useState(false);

  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  const actionLockRef = useRef(false);
  const localEditSeqRef = useRef(0);
  const pendingSave = useRef<{ fingerprint: string; id: string } | null>(null);
  const connected = useRef(online);
  connected.current = online;
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset transient state cleanly when switching work orders or contractors.
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    activeScopeRef.current = scopeKey;
    actionLockRef.current = false;
    localEditSeqRef.current = 0;
    pendingSave.current = null;
    const fresh = createInitialEmailDraft({
      workOrder,
      contractor,
      unitLabel,
      attachments: initialAttachments,
      initialDraft,
    });
    draftRef.current = fresh;
    setDraft(fresh);
    setPreviewAttachment(null);
    setConfirmingSend(false);
    setAiLoading(false);
    setSavingDraft(false);
    setRetakingItemId(null);
    setSending(false);
    setInfoBanner(null);
    setErrorBanner(null);
    setRetakeFocusAlert(false);
  }, [scopeKey, workOrder, contractor, unitLabel, initialAttachments, initialDraft]);

  // Going offline auto-closes the send preview modal so an offline tap cannot attempt delivery.
  useEffect(() => {
    if (!online && confirmingSend) {
      setConfirmingSend(false);
    }
  }, [online, confirmingSend]);

  // Android hardware Back cancels any open modal before navigating away.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (confirmingSend && !sending) {
        setConfirmingSend(false);
        return true;
      }
      if (draftRef.current.pendingAiDraft) {
        setDraft(prev => ({ ...prev, pendingAiDraft: null }));
        return true;
      }
      if (previewAttachment) {
        setPreviewAttachment(null);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [confirmingSend, sending, previewAttachment]);

  const photoReadiness = useMemo(
    () => assessLocalPhotoReadiness(draft.lines, draft.attachments),
    [draft.lines, draft.attachments],
  );
  const costCheck = useMemo(
    () => checkCostEstimateRequest(draft.subject, draft.body),
    [draft.subject, draft.body],
  );
  const validation = useMemo(() => validateDraftForSend(draft, online), [draft, online]);
  const locked = isDraftLockedForEditing(draft) || sending || aiLoading || savingDraft || retakingItemId !== null;

  const commitDraft = (updater: (prev: EmailDraftState) => EmailDraftState) => {
    const next = updater(draftRef.current);
    draftRef.current = next;
    setDraft(next);
    onDraftChange?.(next);
  };

  const handleFieldChange = (
    patch: Partial<Pick<EmailDraftState, 'recipientEmail' | 'subject' | 'body' | 'costRequestConfirmed'>>,
  ) => {
    if (locked) return;
    localEditSeqRef.current += 1;
    setErrorBanner(null);
    commitDraft(prev => updateDraftField(prev, patch));
  };

  const handleInsertEstimateRequest = () => {
    if (locked) return;
    localEditSeqRef.current += 1;
    setErrorBanner(null);
    commitDraft(prev =>
      updateDraftField(prev, {
        body: appendEstimateRequest(prev.body),
      }),
    );
    setInfoBanner('Added an itemized cost estimate request to the message.');
  };

  const handleSaveDraft = async () => {
    if (actionLockRef.current || locked) {
      return;
    }
    actionLockRef.current = true;
    setSavingDraft(true);
    setErrorBanner(null);
    setInfoBanner(null);
    const capturedScope = activeScopeRef.current;
    const fingerprint = sendPayloadFingerprint(draftRef.current);
    if (pendingSave.current?.fingerprint !== fingerprint) {
      pendingSave.current = { fingerprint, id: createClientId('op-mail-save') };
    }
    const operationId = pendingSave.current.id;
    try {
      if (!onSaveDraft && !(apiBaseUrl && online && draftRef.current.draftId)) {
        throw new Error('Draft storage is unavailable. Keep this screen open to retain your edits.');
      }
      const result = await waitForResponse<Partial<EmailDraftState> | void>(onSaveDraft
        ? onSaveDraft(draftRef.current, operationId)
        : saveEmailDraftHttp(apiBaseUrl!, draftRef.current, operationId));
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      if (result) {
        commitDraft(prev => ({
          ...prev,
          draftId: result.draftId ?? prev.draftId,
          threadId: result.threadId ?? prev.threadId,
          replyTo: result.replyTo ?? prev.replyTo,
          revision: result.revision ?? prev.revision,
        }));
      }
      pendingSave.current = null;
      setInfoBanner(
        online
          ? 'Draft saved. Leaving this screen keeps the work order pending contractor contact.'
          : 'Draft saved locally. Reconnect when ready to send.',
      );
    } catch (err) {
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      setErrorBanner(err instanceof Error ? err.message : 'Could not save email draft.');
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        actionLockRef.current = false;
        setSavingDraft(false);
      }
    }
  };

  const handleRetakePhoto = async (lineItem: EmailLineItem, unclearMediaId?: string) => {
    if (locked || actionLockRef.current) return;
    if (!onRetakePhoto) {
      setErrorBanner('Photo capture is not connected in this preview.');
      return;
    }
    actionLockRef.current = true;
    setRetakingItemId(lineItem.itemId);
    setErrorBanner(null);
    setInfoBanner(null);
    const capturedScope = activeScopeRef.current;
    try {
      const replacement = await waitForResponse(onRetakePhoto(lineItem, unclearMediaId), 180_000);
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      if (!replacement) {
        setInfoBanner(`Kept existing photo state for ${lineItem.room} · ${lineItem.name}.`);
        return;
      }
      commitDraft(prev => replaceLinePhotoInDraft(prev, lineItem.itemId, replacement, unclearMediaId));
      setPreviewAttachment(curr => (curr && curr.mediaId === unclearMediaId ? replacement : curr));
      setRetakeFocusAlert(false);
      setInfoBanner(`Updated photo for ${lineItem.room} · ${lineItem.name}. Manual message edits were preserved.`);
    } catch (err) {
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      setErrorBanner(
        err instanceof Error
          ? err.message
          : `Could not update photo for ${lineItem.room} · ${lineItem.name}.`,
      );
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        actionLockRef.current = false;
        setRetakingItemId(null);
      }
    }
  };

  const handleRemoveAttachment = (mediaId: string) => {
    if (locked) return;
    commitDraft(prev => removeAttachmentFromDraft(prev, mediaId));
    setPreviewAttachment(curr => (curr && curr.mediaId === mediaId ? null : curr));
    setInfoBanner('Removed attachment from this email draft.');
  };

  const handleRequestAiDraft = async () => {
    if (locked || actionLockRef.current) return;
    setErrorBanner(null);
    setInfoBanner(null);

    if (!online) {
      setErrorBanner('AI drafting is unavailable offline. Edit your draft manually and send when back online.');
      return;
    }

    const current = draftRef.current;
    const readiness = assessLocalPhotoReadiness(current.lines, current.attachments);
    if (!readiness.allLinesClear) {
      setRetakeFocusAlert(true);
      setErrorBanner(
        readiness.retakeRequests.length === 1
          ? `Retake required before AI drafting: ${readiness.retakeRequests[0].room} · ${readiness.retakeRequests[0].name}.`
          : `${readiness.retakeRequests.length} items need clear verified photos before AI drafting.`,
      );
      return;
    }

    if (!onRequestAiDraft) {
      setErrorBanner('AI email drafting is not configured on this build. Continue editing manually.');
      return;
    }

    actionLockRef.current = true;
    setAiLoading(true);
    const capturedScope = activeScopeRef.current;
    const capturedEditSeq = localEditSeqRef.current;
    const requestedRevision = current.revision;
    const sentMediaIds = [...readiness.readyMediaIds];

    try {
      const response = await waitForResponse(onRequestAiDraft({
        draftId: current.draftId,
        workOrderId: current.workOrderId,
        inspectionId: current.inspectionId,
        contractorId: current.contractor.contractorId,
        revision: requestedRevision,
        explicitRequest: true,
        applyToDraft: false,
        unitLabel: current.unitLabel,
        lines: current.lines,
        mediaIds: sentMediaIds,
      }), 60_000);
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      if (localEditSeqRef.current !== capturedEditSeq) {
        setErrorBanner('Draft was edited while AI drafting was running; stale response discarded.');
        return;
      }

      const latest = draftRef.current;
      const checked = validateAiDraftResponse(response, latest, requestedRevision, sentMediaIds);
      if ('error' in checked) {
        setErrorBanner(checked.error);
        return;
      }

      if (checked.kind === 'retake') {
        commitDraft(prev => ({
          ...applyRetakeFeedbackToDraft(prev, checked.retakeRequests),
          revision: response.revision ?? prev.revision,
        }));
        setRetakeFocusAlert(true);
        setErrorBanner(
          checked.retakeRequests.length === 1
            ? `Photo unclear for ${checked.retakeRequests[0].room} · ${checked.retakeRequests[0].name}. Retake it and try again.`
            : `${checked.retakeRequests.length} attached photos need retakes before AI drafting.`,
        );
        return;
      }

      const applied = applyAiDraftToState(
        {
          ...latest,
          revision: response.revision ?? latest.revision,
        },
        checked.snapshot,
        { forceReplace: false },
      );
      commitDraft(() => applied.nextState);
      if (!applied.needsConfirmation) {
        setInfoBanner('AI draft applied. Review and edit the text and attachments before sending.');
      }
    } catch (err) {
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'AI email drafting failed. Edit the draft manually or retry.',
      );
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        actionLockRef.current = false;
        setAiLoading(false);
      }
    }
  };

  const handleConfirmReplaceWithAi = () => {
    const pending = draftRef.current.pendingAiDraft;
    if (!pending) return;
    commitDraft(prev => applyAiDraftToState(prev, pending, { forceReplace: true }).nextState);
    setInfoBanner('Replaced draft text with AI draft. Review before sending.');
  };

  const handleCancelReplaceWithAi = () => {
    commitDraft(prev => ({ ...prev, pendingAiDraft: null }));
    setInfoBanner('Kept your edited email text.');
  };

  const handleOpenSendPreview = () => {
    setErrorBanner(null);
    const check = validateDraftForSend(draftRef.current, online);
    if (!check.ok) {
      const firstError =
        check.errors.online ??
        check.errors.deliveryState ??
        check.errors.recipientEmail ??
        check.errors.subject ??
        check.errors.body ??
        check.errors.costRequest ??
        check.errors.attachments ??
        'Complete all required fields before sending.';
      setErrorBanner(firstError);
      return;
    }
    setConfirmingSend(true);
  };

  const executeSendOrReconcile = async () => {
    if (actionLockRef.current || sending) return;
    if (!online) {
      setConfirmingSend(false);
      setErrorBanner('Offline — sending requires an internet connection.');
      return;
    }

    const current = draftRef.current;
    const isReconciling = current.status === 'uncertain';
    if (isReconciling && !current.pendingSendRequestId) {
      setErrorBanner('Missing delivery reference. Refresh the draft before checking delivery.');
      return;
    }
    if (!isReconciling) {
      const check = validateDraftForSend(current, online);
      if (!check.ok) {
        setConfirmingSend(false);
        setErrorBanner(
          check.errors.recipientEmail ??
            check.errors.subject ??
            check.errors.body ??
            check.errors.costRequest ??
            check.errors.attachments ??
            'Resolve draft errors before sending.',
        );
        return;
      }
    }

    const resolved = resolveSendRequestId(current, () => createClientId('sr'));
    actionLockRef.current = true;
    setSending(true);
    setErrorBanner(null);
    setInfoBanner(null);
    const capturedScope = activeScopeRef.current;

    commitDraft(prev => ({
      ...prev,
      status: 'sending',
      pendingSendRequestId: resolved.sendRequestId,
      pendingSendFingerprint: resolved.fingerprint,
      lastError: null,
    }));

    const sendPayload: SendEmailRequestPayload = {
      sendRequestId: resolved.sendRequestId,
      draftId: current.draftId,
      workOrderId: current.workOrderId,
      contractorId: current.contractor.contractorId,
      revision: current.revision,
      confirmed: true,
      recipientEmail: current.recipientEmail.trim(),
      subject: current.subject.trim(),
      body: current.body.trim(),
      attachmentMediaIds: current.attachments.map(att => att.mediaId),
    };

    try {
      // If delivery was uncertain and caller supplied a reconcile callback, reconcile FIRST!
      if (isReconciling && onReconcileSend) {
        const recon = await waitForResponse(onReconcileSend({
          sendRequestId: resolved.sendRequestId,
          draftId: current.draftId,
          workOrderId: current.workOrderId,
        }));
        if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;

        if (recon.sendRequestId !== resolved.sendRequestId ||
            (recon.draftId && current.draftId && recon.draftId !== current.draftId)) {
          throw new Error('Delivery response belongs to a different request. Check again.');
        }
        if (recon.deliveryState === 'sent') {
          verifyDelivery(recon, sendPayload);
          commitDraft(prev => ({
            ...prev,
            status: 'sent',
            threadId: recon.threadId ?? prev.threadId,
            replyTo: recon.replyTo ?? prev.replyTo,
            sentReceipt: recon,
            lastError: null,
          }));
          setConfirmingSend(false);
          setInfoBanner('Provider confirmed earlier delivery. No duplicate email was sent.');
          onSent?.(recon);
          return;
        }
        if (recon.deliveryState !== 'not_sent' || recon.canRetrySend !== true || !recon.reconciled || !connected.current) {
          const msg =
            recon.error ??
            'Delivery is still uncertain with the mail provider. Check again before resending.';
          commitDraft(prev => ({
            ...prev,
            status: 'uncertain',
            lastError: msg,
          }));
          setErrorBanner(msg);
          return;
        }
        // recon.deliveryState === 'not_sent' && canRetrySend -> safe to proceed to send below!
      }

      let receipt: EmailSendReceipt;
      if (onSend) {
        receipt = verifyDelivery(await waitForResponse(onSend(sendPayload)), sendPayload);
      } else if (apiBaseUrl && current.draftId) {
        receipt = await requestSendEmailHttp(apiBaseUrl, current.draftId, sendPayload);
      } else {
        throw new EmailRequestError('Email delivery service is not connected.', {
          status: 503,
          deliveryState: 'failed',
          sendRequestId: resolved.sendRequestId,
        });
      }

      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;

      commitDraft(prev => ({
        ...prev,
        status: 'sent',
        threadId: receipt.threadId ?? prev.threadId,
        replyTo: receipt.replyTo ?? prev.replyTo,
        sentReceipt: receipt,
        lastError: null,
      }));
      setConfirmingSend(false);
      setInfoBanner(
        receipt.reconciled
          ? 'Delivery confirmed via provider reconciliation. Work order moved to Awaiting estimate.'
          : 'Email sent. Work order moved to Awaiting estimate.',
      );
      onSent?.(receipt);
    } catch (err) {
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      if (draftRef.current.status === 'sent') {
        setErrorBanner('Delivery confirmed. Refresh the work order to see the latest status.');
        return;
      }
      const reqErr = err instanceof EmailRequestError ? err : null;
      const uncertain =
        !reqErr || reqErr.deliveryState === 'uncertain' ||
        (reqErr.deliveryState !== 'failed' && (reqErr.status >= 500 || reqErr.status === 0 || isReconciling)) ||
        Boolean(reqErr?.pendingSendRequestId);
      const nextStatus = uncertain ? 'uncertain' : 'failed';
      const pendingId = reqErr?.pendingSendRequestId ?? reqErr?.sendRequestId ?? resolved.sendRequestId;
      const message =
        err instanceof Error
          ? err.message
          : uncertain
            ? 'Email delivery timed out and status is uncertain. Reconcile before retrying.'
            : 'Email could not be sent. Your completed inspection was not affected.';

      commitDraft(prev => ({
        ...prev,
        status: nextStatus,
        pendingSendRequestId: pendingId,
        pendingSendFingerprint: resolved.fingerprint,
        lastError: message,
      }));
      setConfirmingSend(false);
      setErrorBanner(message);
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        actionLockRef.current = false;
        setSending(false);
      }
    }
  };

  return (
    <KeyboardAvoidingView
      style={ui.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* Header */}
      <View style={styles.header}>
        <View style={ui.between}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to contractors"
            onPress={onBack}
            disabled={sending}
            style={[ui.row, styles.backButton, sending && styles.disabled]}
          >
            <Feather name="arrow-left" size={20} color={teal} />
            <Text style={styles.backText}>Back</Text>
          </Pressable>
          <View style={ui.row}>
            <View style={[styles.statusPill, !online && styles.offlinePill]}>
              <Feather
                name={online ? 'wifi' : 'wifi-off'}
                size={13}
                color={online ? teal : '#8c4a08'}
              />
              <Text style={[styles.statusPillText, !online && styles.offlinePillText]}>
                {online ? 'Online' : 'Offline'}
              </Text>
            </View>
            <View style={styles.statusPill}>
              <Text style={styles.statusPillText}>{draftSourceLabel(draft.draftSource)}</Text>
            </View>
          </View>
        </View>

        <Text style={ui.kicker}>STAGE 4 · EMAIL CONTRACTOR</Text>
        <Text accessibilityRole="header" style={styles.screenTitle}>
          {draft.unitLabel}
        </Text>
        <Text style={ui.caption}>
          {draft.contractor.name} · {draft.contractor.trade}
          {savedState ? ` · ${savedState}` : ''}
        </Text>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
        {!online && (
          <View style={styles.offlineBanner} accessibilityRole="alert">
            <Feather name="wifi-off" size={16} color="#8c4a08" />
            <Text style={styles.offlineBannerText}>
              You are offline. Edit and save this draft locally; AI drafting and Send require a connection.
            </Text>
          </View>
        )}

        {draft.status === 'uncertain' && (
          <View style={styles.uncertainBox} accessibilityRole="alert">
            <Feather name="alert-triangle" size={18} color="#8c4a08" />
            <View style={styles.bannerBody}>
              <Text style={styles.uncertainTitle}>Delivery status uncertain</Text>
              <Text style={ui.caption}>
                The earlier send timed out before confirmation. This work order remains Pending contractor
                contact. Check provider delivery status before resending so the contractor is not emailed twice.
              </Text>
              {draft.pendingSendRequestId && (
                <Text style={styles.metaCode}>Request ID: {draft.pendingSendRequestId}</Text>
              )}
            </View>
          </View>
        )}

        {draft.status === 'sent' && draft.sentReceipt && (
          <View style={styles.sentBox} accessibilityRole="summary">
            <Feather name="check-circle" size={18} color={teal} />
            <View style={styles.bannerBody}>
              <Text style={styles.sentTitle}>Email sent</Text>
              <Text style={ui.caption}>
                Sent {draft.sentReceipt.sentAt} · Status: {draft.sentReceipt.workOrderStatus ?? 'Awaiting estimate'}
              </Text>
              <Text style={styles.metaCode}>
                Provider ID: {draft.sentReceipt.providerMessageId}
              </Text>
              {draft.sentReceipt.replyTo && (
                <Text style={styles.metaCode}>Reply address: {draft.sentReceipt.replyTo}</Text>
              )}
            </View>
          </View>
        )}

        {errorBanner && (
          <View style={styles.errorBox} accessibilityRole="alert">
            <Feather name="alert-circle" size={16} color="#9e2f24" />
            <Text style={styles.errorText}>{errorBanner}</Text>
          </View>
        )}

        {infoBanner && (
          <View style={styles.noticeBox}>
            <Feather name="info" size={16} color={teal} />
            <Text style={styles.noticeText}>{infoBanner}</Text>
          </View>
        )}

        {/* Selected repair lines */}
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.heading}>
            Repair scope ({draft.lines.length} {draft.lines.length === 1 ? 'item' : 'items'})
          </Text>
          {draft.lines.map(item => (
            <View key={item.itemId} style={styles.lineRow}>
              <View style={styles.lineInfo}>
                <View style={ui.between}>
                  <Text style={styles.lineTitle}>
                    {item.room} · {item.name}
                  </Text>
                  <View style={ui.row}>
                    <Text style={styles.actionTag}>
                      {item.action === 'replace' ? 'Replace' : 'Repair'}
                    </Text>
                    <Text
                      style={[
                        styles.ratingTag,
                        item.afterRating === 1 && styles.unsafeTag,
                      ]}
                    >
                      {ratingBadgeText(item.afterRating)}
                    </Text>
                  </View>
                </View>
                {item.note ? <Text style={ui.caption}>{item.note}</Text> : null}
              </View>
            </View>
          ))}
        </View>

        {/* Photo readiness & missing/unclear photo retake loop */}
        <View style={[ui.card, retakeFocusAlert && !photoReadiness.allLinesClear && styles.alertCard]}>
          <View style={ui.between}>
            <View style={styles.flexOne}>
              <Text accessibilityRole="header" style={ui.heading}>
                Photo check & AI draft
              </Text>
              <Text style={ui.caption}>
                {photoReadiness.allLinesClear
                  ? 'Every repair item has a clear verified photo.'
                  : `${photoReadiness.retakeRequests.length} ${photoReadiness.retakeRequests.length === 1 ? 'item needs' : 'items need'} a clear photo before AI drafting.`}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Draft with AI"
              accessibilityState={{ disabled: !online || locked }}
              onPress={handleRequestAiDraft}
              disabled={!online || locked}
              style={[
                styles.aiButton,
                (!online || locked) && styles.disabled,
              ]}
            >
              {aiLoading ? (
                <ActivityIndicator size="small" color={teal} />
              ) : (
                <Feather name="zap" size={15} color={teal} />
              )}
              <Text style={styles.aiButtonText}>
                {aiLoading ? 'Drafting…' : 'Draft with AI'}
              </Text>
            </Pressable>
          </View>

          {!online && (
            <Text style={ui.caption}>
              AI drafting is unavailable offline. Edit your draft manually and send when back online.
            </Text>
          )}

          {photoReadiness.perLine.map(lineStatus => {
            const lineItem = draft.lines.find(l => l.itemId === lineStatus.itemId);
            const isReady = lineStatus.status === 'ready';
            const isRetaking = retakingItemId === lineStatus.itemId;
            return (
              <View
                key={lineStatus.itemId}
                style={[styles.readinessRow, !isReady && styles.readinessAlertRow]}
              >
                <View style={styles.flexOne}>
                  <View style={ui.row}>
                    <Feather
                      name={isReady ? 'check-circle' : 'camera-off'}
                      size={15}
                      color={isReady ? teal : '#9e2f24'}
                    />
                    <Text style={styles.lineTitle}>
                      {lineStatus.room} · {lineStatus.name}
                    </Text>
                  </View>
                  {isReady ? (
                    <Text style={ui.caption}>
                      {lineStatus.clearMediaIds.length} verified{' '}
                      {lineStatus.clearMediaIds.length === 1 ? 'photo' : 'photos'} ready
                    </Text>
                  ) : (
                    <>
                      <Text style={styles.retakeReason}>{lineStatus.reason}</Text>
                      <Text style={ui.caption}>{lineStatus.prompt}</Text>
                    </>
                  )}
                </View>
                {!isReady && lineItem && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${lineStatus.status === 'missing_photo' ? 'Add photo' : 'Retake photo'} for ${lineStatus.room} ${lineStatus.name}`}
                    onPress={() => handleRetakePhoto(lineItem, lineStatus.unclearMediaIds[0])}
                    disabled={locked || isRetaking}
                    style={[styles.retakeButton, (locked || isRetaking) && styles.disabled]}
                  >
                    <Feather name="camera" size={14} color="white" />
                    <Text style={styles.retakeButtonText}>
                      {isRetaking
                        ? 'Updating…'
                        : lineStatus.status === 'missing_photo'
                          ? 'Add photo'
                          : 'Retake photo'}
                    </Text>
                  </Pressable>
                )}
              </View>
            );
          })}
        </View>

        {/* Editable email fields */}
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.heading}>
            Email message
          </Text>

          <View style={styles.fieldGroup}>
            <Text style={styles.label}>To (recipient email)</Text>
            <TextInput
              accessibilityLabel="Recipient email"
              value={draft.recipientEmail}
              onChangeText={value => handleFieldChange({ recipientEmail: value })}
              editable={!locked}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              placeholder="contractor@company.example"
              placeholderTextColor={muted}
              style={[
                ui.field,
                styles.textInput,
                validation.errors.recipientEmail && styles.inputInvalid,
              ]}
            />
            {validation.errors.recipientEmail && (
              <Text style={styles.fieldError}>{validation.errors.recipientEmail}</Text>
            )}
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.label}>Subject</Text>
            <TextInput
              accessibilityLabel="Email subject"
              value={draft.subject}
              onChangeText={value => handleFieldChange({ subject: value })}
              editable={!locked}
              placeholder="Estimate request"
              placeholderTextColor={muted}
              style={[
                ui.field,
                styles.textInput,
                validation.errors.subject && styles.inputInvalid,
              ]}
            />
            {validation.errors.subject && (
              <Text style={styles.fieldError}>{validation.errors.subject}</Text>
            )}
          </View>

          <View style={styles.fieldGroup}>
            <Text style={styles.label}>Message</Text>
            <TextInput
              accessibilityLabel="Email message body"
              value={draft.body}
              onChangeText={value => handleFieldChange({ body: value })}
              editable={!locked}
              multiline
              textAlignVertical="top"
              placeholder="Describe the repair items and ask for an itemized cost estimate."
              placeholderTextColor={muted}
              style={[
                ui.field,
                styles.multilineInput,
                (validation.errors.body || validation.errors.costRequest) && styles.inputInvalid,
              ]}
            />
            {validation.errors.body && (
              <Text style={styles.fieldError}>{validation.errors.body}</Text>
            )}
          </View>

          {/* Cost estimate request check */}
          <View
            style={[
              styles.costCheckBox,
              costCheck.present ? styles.costCheckOk : styles.costCheckMissing,
            ]}
          >
            <View style={styles.flexOne}>
              <View style={ui.row}>
                <Feather
                  name={costCheck.present ? 'check-circle' : 'alert-circle'}
                  size={15}
                  color={costCheck.present ? teal : '#9e2f24'}
                />
                <Text style={costCheck.present ? styles.costOkTitle : styles.costMissingTitle}>
                  {costCheck.present
                    ? costCheck.itemized
                      ? 'Itemized cost estimate requested'
                      : 'Cost estimate requested'
                    : 'Missing cost estimate request'}
                </Text>
              </View>
              {!costCheck.present && (
                <Text style={ui.caption}>{costCheck.reason}</Text>
              )}
              {costCheck.present && draft.lines.length > 1 && !costCheck.itemized && (
                <Text style={ui.caption}>
                  Consider asking for itemized per-line pricing so quotes match each repair item.
                </Text>
              )}
            </View>
            {!costCheck.present && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Insert estimate request"
                onPress={handleInsertEstimateRequest}
                disabled={locked}
                style={[styles.insertCostButton, locked && styles.disabled]}
              >
                <Text style={styles.insertCostText}>Insert request</Text>
              </Pressable>
            )}
          </View>
        </View>

        {/* Attachment preview list */}
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.heading}>
            Attachments ({draft.attachments.length})
          </Text>
          {draft.attachments.length === 0 ? (
            <Text style={ui.caption}>
              No verified photos attached yet. Use Add photo above to attach item photos.
            </Text>
          ) : (
            draft.attachments.map(att => {
              const linkedLine = draft.lines.find(l => att.itemIds.includes(l.itemId));
              return (
                <View key={att.mediaId} style={styles.attachmentRow}>
                  {att.previewUri ? (
                    <Image
                      source={{ uri: att.previewUri }}
                      style={styles.thumb}
                      accessibilityLabel={`Thumbnail for ${att.filename}`}
                    />
                  ) : (
                    <View style={styles.thumbFallback}>
                      <Feather name="image" size={20} color={teal} />
                    </View>
                  )}
                  <View style={styles.flexOne}>
                    <Text style={styles.lineTitle}>{att.filename}</Text>
                    <Text style={ui.caption}>
                      {linkedLine ? `${linkedLine.room} · ${linkedLine.name}` : att.room} ·{' '}
                      {formatBytes(att.sizeBytes)}
                      {att.observationDate ? ` · ${att.observationDate}` : ''}
                    </Text>
                    <Text
                      style={[
                        styles.attStatus,
                        (!att.verified || !att.clear) && styles.attStatusWarn,
                      ]}
                    >
                      {!att.verified
                        ? 'Pending upload verification'
                        : att.clear
                          ? 'Verified clear photo'
                          : `Unclear: ${att.clarityReason ?? 'Needs retake'}`}
                    </Text>
                  </View>
                  <View style={styles.attActions}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Preview ${att.filename}`}
                      onPress={() => setPreviewAttachment(att)}
                      style={styles.smallLink}
                    >
                      <Text style={styles.smallLinkText}>Preview</Text>
                    </Pressable>
                    {!att.clear && linkedLine && (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Retake ${att.filename}`}
                        onPress={() => handleRetakePhoto(linkedLine, att.mediaId)}
                        disabled={locked}
                        style={[styles.smallLink, locked && styles.disabled]}
                      >
                        <Text style={styles.smallLinkText}>Retake</Text>
                      </Pressable>
                    )}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Remove ${att.filename}`}
                      onPress={() => handleRemoveAttachment(att.mediaId)}
                      disabled={locked}
                      style={[styles.smallLink, locked && styles.disabled]}
                    >
                      <Text style={styles.removeLinkText}>Remove</Text>
                    </Pressable>
                  </View>
                </View>
              );
            })
          )}
          {validation.errors.attachments && (
            <Text style={styles.fieldError}>{validation.errors.attachments}</Text>
          )}
        </View>
      </ScrollView>

      {/* Sticky Footer */}
      <View style={styles.footer}>
        {draft.status === 'sent' ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Done"
            onPress={onBack}
            style={styles.primaryButton}
          >
            <Text style={styles.primaryButtonText}>Done</Text>
          </Pressable>
        ) : draft.status === 'uncertain' ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Check delivery and retry"
            accessibilityState={{ disabled: !online || sending }}
            onPress={executeSendOrReconcile}
            disabled={!online || sending}
            style={[styles.primaryButton, (!online || sending) && styles.disabled]}
          >
            {sending ? (
              <ActivityIndicator size="small" color="white" />
            ) : (
              <Feather name="refresh-cw" size={16} color="white" />
            )}
            <Text style={styles.primaryButtonText}>
              {sending ? 'Checking delivery…' : 'Check delivery & retry'}
            </Text>
          </Pressable>
        ) : (
          <View style={styles.footerRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Save draft"
              accessibilityState={{ disabled: locked }}
              onPress={handleSaveDraft}
              disabled={locked}
              style={[styles.secondaryButton, locked && styles.disabled]}
            >
              <Text style={styles.secondaryButtonText}>
                {savingDraft ? 'Saving…' : 'Save draft'}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Review and send email"
              accessibilityState={{ disabled: !validation.ok || locked }}
              onPress={handleOpenSendPreview}
              disabled={!validation.ok || locked}
              style={[
                styles.primaryButton,
                (!validation.ok || locked) && styles.disabled,
              ]}
            >
              <Feather name="send" size={16} color="white" />
              <Text style={styles.primaryButtonText}>
                {online ? 'Review & Send' : 'Offline'}
              </Text>
            </Pressable>
          </View>
        )}
      </View>

      {/* Attachment Preview Modal */}
      <Modal
        visible={previewAttachment !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setPreviewAttachment(null)}
      >
        <View style={styles.overlay}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close attachment preview"
            style={styles.backdropDismiss}
            onPress={() => setPreviewAttachment(null)}
          />
          {previewAttachment && (
            <View style={[ui.card, styles.modalCard]} accessibilityViewIsModal>
              <View style={ui.between}>
                <Text accessibilityRole="header" style={ui.heading}>
                  Attachment preview
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Close preview"
                  onPress={() => setPreviewAttachment(null)}
                  style={styles.iconButton}
                >
                  <Feather name="x" size={20} color={ink} />
                </Pressable>
              </View>
              {previewAttachment.previewUri ? (
                <Image
                  source={{ uri: previewAttachment.previewUri }}
                  style={styles.previewImage}
                  resizeMode="contain"
                  accessibilityLabel={previewAttachment.filename}
                />
              ) : (
                <View style={styles.previewPlaceholder}>
                  <Feather name="image" size={40} color={teal} />
                  <Text style={ui.caption}>Verified photo ready to attach</Text>
                </View>
              )}
              <Text style={styles.lineTitle}>{previewAttachment.filename}</Text>
              <Text style={ui.caption}>
                {previewAttachment.room} · {previewAttachment.contentType} ·{' '}
                {formatBytes(previewAttachment.sizeBytes)}
                {previewAttachment.observationDate ? ` · ${previewAttachment.observationDate}` : ''}
              </Text>
              <Text
                style={[
                  styles.attStatus,
                  (!previewAttachment.verified || !previewAttachment.clear) && styles.attStatusWarn,
                ]}
              >
                {!previewAttachment.verified
                  ? 'Pending upload verification'
                  : previewAttachment.clear
                    ? 'Verified clear photo'
                    : `Unclear: ${previewAttachment.clarityReason ?? 'Needs retake'}`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close attachment preview"
                onPress={() => setPreviewAttachment(null)}
                style={styles.secondaryButton}
              >
                <Text style={styles.secondaryButtonText}>Close</Text>
              </Pressable>
            </View>
          )}
        </View>
      </Modal>

      {/* Confirm Replace Manual Edits with AI Draft Modal */}
      <Modal
        visible={draft.pendingAiDraft !== null}
        transparent
        animationType="fade"
        onRequestClose={handleCancelReplaceWithAi}
      >
        <View style={styles.overlay}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel replacing draft"
            style={styles.backdropDismiss}
            onPress={handleCancelReplaceWithAi}
          />
          {draft.pendingAiDraft && (
            <View style={[ui.card, styles.modalCard]} accessibilityViewIsModal>
              <Text accessibilityRole="header" style={ui.heading}>
                {REPLACE_DRAFT_PROMPT}
              </Text>
              <Text style={ui.body}>
                An AI draft is ready. Replacing your message will overwrite your manual edits, while
                keeping all attached photos.
              </Text>
              <View style={styles.previewBox}>
                <Text style={styles.label}>AI subject</Text>
                <Text style={ui.caption}>{draft.pendingAiDraft.subject}</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Replace with AI draft"
                onPress={handleConfirmReplaceWithAi}
                style={styles.primaryButton}
              >
                <Text style={styles.primaryButtonText}>Replace with AI draft</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Keep my edits"
                onPress={handleCancelReplaceWithAi}
                style={styles.secondaryButton}
              >
                <Text style={styles.secondaryButtonText}>Keep my edits</Text>
              </Pressable>
            </View>
          )}
        </View>
      </Modal>

      {/* Review & Confirm Send Modal */}
      <Modal
        visible={confirmingSend && online}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!sending) setConfirmingSend(false);
        }}
      >
        <View style={styles.overlay}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel send"
            style={styles.backdropDismiss}
            onPress={() => {
              if (!sending) setConfirmingSend(false);
            }}
          />
          <View style={[ui.card, styles.modalCard]} accessibilityViewIsModal>
            <Text accessibilityRole="header" style={ui.heading}>
              Review & confirm send
            </Text>
            <ScrollView style={styles.modalScroll} contentContainerStyle={styles.modalScrollContent}>
              <View style={styles.previewBox}>
                <Text style={styles.label}>To</Text>
                <Text style={ui.body}>
                  {draft.contractor.name} &lt;{draft.recipientEmail.trim()}&gt;
                </Text>
                <Text style={styles.label}>Subject</Text>
                <Text style={ui.body}>{draft.subject.trim()}</Text>
                <Text style={styles.label}>Message</Text>
                <Text style={ui.caption}>{draft.body.trim()}</Text>
              </View>

              <View style={styles.previewBox}>
                <Text style={styles.label}>
                  Verified attachments ({draft.attachments.length})
                </Text>
                {draft.attachments.length === 0 ? (
                  <Text style={ui.caption}>No photos attached.</Text>
                ) : (
                  draft.attachments.map(att => (
                    <Text key={att.mediaId} style={ui.caption}>
                      • {att.filename} ({formatBytes(att.sizeBytes)})
                    </Text>
                  ))
                )}
              </View>

              <View style={styles.noticeBox}>
                <Feather name="check-circle" size={15} color={teal} />
                <Text style={styles.noticeText}>
                  Itemized estimate request checked. Confirming send records contractor contact and
                  moves this work order to Awaiting estimate.
                </Text>
              </View>

              {validation.warnings.map(warn => (
                <Text key={warn} style={styles.warningText}>
                  Note: {warn}
                </Text>
              ))}
            </ScrollView>

            <View style={styles.footerRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel send"
                onPress={() => setConfirmingSend(false)}
                disabled={sending}
                style={[styles.secondaryButton, sending && styles.disabled]}
              >
                <Text style={styles.secondaryButtonText}>Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Confirm and send email"
                accessibilityState={{ disabled: !online || sending }}
                onPress={executeSendOrReconcile}
                disabled={!online || sending}
                style={[styles.primaryButton, (!online || sending) && styles.disabled]}
              >
                {sending ? (
                  <ActivityIndicator size="small" color="white" />
                ) : (
                  <Feather name="send" size={15} color="white" />
                )}
                <Text style={styles.primaryButtonText}>
                  {sending ? 'Sending…' : 'Confirm & Send'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: 20, paddingTop: 18, paddingBottom: 10, gap: 6 },
  screenTitle: { color: ink, fontSize: 26, fontWeight: '700', letterSpacing: -0.6 },
  backButton: { minHeight: 44, paddingRight: 10 },
  backText: { color: teal, fontWeight: '700', fontSize: 15 },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#e4ece9',
    borderRadius: 16,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  offlinePill: { backgroundColor: '#f8ead5' },
  statusPillText: { fontSize: 12, fontWeight: '600', color: ink },
  offlinePillText: { color: '#8c4a08' },
  scrollContent: { gap: 12, paddingHorizontal: 18, paddingBottom: 28 },
  flexOne: { flex: 1, gap: 3 },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#f8ead5',
    borderColor: '#e5c694',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
  },
  offlineBannerText: { flex: 1, fontSize: 13, lineHeight: 19, color: '#6b3705' },
  uncertainBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: '#fdf2df',
    borderColor: '#e5c07b',
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
  },
  uncertainTitle: { fontSize: 15, fontWeight: '700', color: '#7a3f06' },
  sentBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: '#e6f4ef',
    borderColor: '#9fd0bf',
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
  },
  sentTitle: { fontSize: 15, fontWeight: '700', color: teal },
  bannerBody: { flex: 1, gap: 4 },
  metaCode: { fontSize: 12, color: muted },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#fbeceb',
    borderColor: '#e7b9b3',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
  },
  errorText: { flex: 1, fontSize: 13, lineHeight: 19, color: '#8f251b' },
  noticeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#eaf4ef',
    borderColor: '#b7d7c8',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
  },
  noticeText: { flex: 1, fontSize: 13, lineHeight: 19, color: ink },
  lineRow: { borderTopWidth: 1, borderColor: line, paddingTop: 9 },
  lineInfo: { gap: 4 },
  lineTitle: { fontSize: 14, fontWeight: '600', color: ink },
  actionTag: {
    fontSize: 12,
    fontWeight: '600',
    color: teal,
    backgroundColor: '#e4ece9',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
  },
  ratingTag: {
    fontSize: 12,
    fontWeight: '600',
    color: muted,
    backgroundColor: '#eef2f0',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
  },
  unsafeTag: { color: '#9e2f24', backgroundColor: '#fbeceb' },
  alertCard: { borderColor: '#d98c84' },
  aiButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 20,
    backgroundColor: '#e4ece9',
  },
  aiButtonText: { color: teal, fontWeight: '700', fontSize: 13 },
  readinessRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderTopWidth: 1,
    borderColor: line,
    paddingTop: 10,
  },
  readinessAlertRow: {
    backgroundColor: '#fdf6f5',
    borderRadius: 10,
    padding: 10,
    borderTopWidth: 0,
  },
  retakeReason: { fontSize: 13, fontWeight: '600', color: '#9e2f24' },
  retakeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: teal,
  },
  retakeButtonText: { color: 'white', fontWeight: '700', fontSize: 13 },
  fieldGroup: { gap: 5 },
  label: { fontSize: 13, fontWeight: '600', color: ink },
  textInput: { minHeight: 46, color: ink, fontSize: 15, paddingVertical: 10 },
  multilineInput: { minHeight: 150, color: ink, fontSize: 15, lineHeight: 22, paddingVertical: 12 },
  inputInvalid: { borderColor: '#9e2f24' },
  fieldError: { fontSize: 13, color: '#9e2f24' },
  costCheckBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
  },
  costCheckOk: { backgroundColor: '#eaf4ef', borderColor: '#b7d7c8' },
  costCheckMissing: { backgroundColor: '#fbeceb', borderColor: '#e7b9b3' },
  costOkTitle: { fontSize: 13, fontWeight: '700', color: teal },
  costMissingTitle: { fontSize: 13, fontWeight: '700', color: '#9e2f24' },
  insertCostButton: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: teal,
    justifyContent: 'center',
  },
  insertCostText: { color: 'white', fontWeight: '700', fontSize: 13 },
  attachmentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderTopWidth: 1,
    borderColor: line,
    paddingTop: 10,
  },
  thumb: { width: 52, height: 52, borderRadius: 10, backgroundColor: '#e4ece9' },
  thumbFallback: {
    width: 52,
    height: 52,
    borderRadius: 10,
    backgroundColor: '#e4ece9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  attStatus: { fontSize: 12, fontWeight: '600', color: teal },
  attStatusWarn: { color: '#9e2f24' },
  attActions: { alignItems: 'flex-end', gap: 4 },
  smallLink: { minHeight: 30, paddingHorizontal: 6, justifyContent: 'center' },
  smallLinkText: { fontSize: 13, fontWeight: '700', color: teal },
  removeLinkText: { fontSize: 13, fontWeight: '600', color: '#9e2f24' },
  footer: {
    borderTopWidth: 1,
    borderColor: line,
    backgroundColor: 'white',
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  footerRow: { flexDirection: 'row', gap: 10 },
  primaryButton: {
    flex: 1,
    minHeight: 48,
    borderRadius: 14,
    backgroundColor: teal,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
  },
  secondaryButton: {
    flex: 1,
    minHeight: 48,
    borderRadius: 14,
    backgroundColor: '#e4ece9',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
  },
  primaryButtonText: { color: 'white', fontWeight: '700', fontSize: 15 },
  secondaryButtonText: { color: teal, fontWeight: '700', fontSize: 15 },
  disabled: { opacity: 0.45 },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(20, 47, 48, 0.45)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 18,
  },
  backdropDismiss: { ...StyleSheet.absoluteFillObject },
  modalCard: { width: '100%', maxWidth: 520, maxHeight: '85%', gap: 12 },
  modalScroll: { maxHeight: 340 },
  modalScrollContent: { gap: 10 },
  previewBox: {
    backgroundColor: '#f6f8f6',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: line,
    padding: 12,
    gap: 4,
  },
  previewImage: { width: '100%', height: 220, borderRadius: 12, backgroundColor: '#eef2f0' },
  previewPlaceholder: {
    width: '100%',
    height: 160,
    borderRadius: 12,
    backgroundColor: '#eef2f0',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  iconButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  warningText: { fontSize: 13, color: '#8c4a08' },
});
