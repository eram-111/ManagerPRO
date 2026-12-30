/**
 * Pure TypeScript model for Stage 4 contractor email drafting, photo readiness,
 * attachment preview, cost-request checking, confirmed send, and retry reconciliation.
 *
 * Keeps all validation rules in exact parity with server/mail.py and mobile/Contractors.tsx
 * while avoiding case-insensitive filename collisions with mobile/Email.tsx.
 */

export type RepairAction = 'repair' | 'replace';
export type DraftSource = 'manual' | 'ai' | 'ai_edited';
export type EmailDeliveryStatus = 'draft' | 'sending' | 'uncertain' | 'sent' | 'failed';

export type EmailLineItem = {
  itemId: string;
  room: string;
  name: string;
  action: RepairAction;
  afterRating: number | null;
  note: string;
  mediaIds: string[];
};

export type EmailContractor = {
  contractorId: string;
  name: string;
  trade: string;
  phone?: string;
  email: string;
};

export type EmailWorkOrder = {
  workOrderId: string;
  inspectionId: string;
  unitId: string;
  tenancyId?: string;
  unitLabel?: string;
  status?: string;
  priority?: string;
  lines: EmailLineItem[];
};

export type EmailPhotoAttachment = {
  mediaId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256?: string;
  room: string;
  itemIds: string[];
  observationDate?: string | null;
  verified: boolean;
  clear: boolean;
  clarityReason?: string | null;
  previewUri?: string | null;
};

export type RetakeRequest = {
  itemId: string;
  room: string;
  name: string;
  reasonCode: 'missing_photo' | 'unclear_photo';
  mediaIds: string[];
  reason: string;
  prompt: string;
};

export type LinePhotoStatus = {
  itemId: string;
  room: string;
  name: string;
  status: 'ready' | 'missing_photo' | 'unclear_photo';
  clearMediaIds: string[];
  unclearMediaIds: string[];
  reason: string | null;
  prompt: string | null;
};

export type PhotoReadiness = {
  allLinesClear: boolean;
  perLine: LinePhotoStatus[];
  retakeRequests: RetakeRequest[];
  readyMediaIds: string[];
  unclearMediaIds: string[];
};

export type CostRequestCheck = {
  present: boolean;
  itemized: boolean;
  reason: string | null;
};

export type AiDraftSnapshot = {
  subject: string;
  body: string;
  usedItemIds: string[];
  usedMediaIds: string[];
  model?: string;
  sourceRevision: number;
  generatedAt?: string;
};

export type EmailSendReceipt = {
  deliveryState: 'sent';
  reconciled: boolean;
  sendRequestId: string;
  draftId?: string;
  threadId: string;
  messageId: string;
  providerMessageId: string;
  providerThreadId?: string | null;
  replyTo?: string | null;
  sentAt: string;
  workOrderStatus?: string | null;
  attachments: EmailPhotoAttachment[];
};

export type ReconcileSendResult =
  | EmailSendReceipt
  | {
      deliveryState: 'uncertain' | 'not_sent';
      reconciled: boolean;
      sendRequestId: string;
      draftId?: string;
      canRetrySend: boolean;
      error?: string;
    };

export type AiDraftResponse =
  | {
      status: 'ready';
      draftId: string;
      revision: number;
      aiDraft: AiDraftSnapshot;
    }
  | {
      status: 'retake_required';
      retakeRequests: RetakeRequest[];
      revision?: number;
    }
  | {
      status: 'ready';
      subject: string;
      body: string;
      usedItemIds: string[];
      usedMediaIds: string[];
      model?: string;
      revision?: number;
      generatedAt?: string;
    };

export type AiDraftRequestPayload = {
  draftId: string | null;
  workOrderId: string;
  inspectionId: string;
  contractorId: string;
  revision: number;
  explicitRequest: true;
  applyToDraft: false;
  unitLabel: string;
  lines: EmailLineItem[];
  mediaIds: string[];
};

export type SendEmailRequestPayload = {
  sendRequestId: string;
  draftId: string | null;
  workOrderId: string;
  contractorId: string;
  revision: number;
  confirmed: true;
  recipientEmail: string;
  subject: string;
  body: string;
  attachmentMediaIds: string[];
};

export type ReconcileSendRequestPayload = {
  sendRequestId: string;
  draftId: string | null;
  workOrderId: string;
};

export type EmailDraftState = {
  draftId: string | null;
  threadId: string | null;
  workOrderId: string;
  inspectionId: string;
  unitId: string;
  unitLabel: string;
  contractor: EmailContractor;
  recipientEmail: string;
  replyTo: string | null;
  subject: string;
  body: string;
  lines: EmailLineItem[];
  attachments: EmailPhotoAttachment[];
  draftSource: DraftSource;
  aiDraft: AiDraftSnapshot | null;
  pendingAiDraft: AiDraftSnapshot | null;
  costRequestConfirmed: boolean;
  status: EmailDeliveryStatus;
  revision: number;
  manualDirty: boolean;
  pendingSendRequestId: string | null;
  pendingSendFingerprint: string | null;
  lastError: string | null;
  sentReceipt: EmailSendReceipt | null;
};

export type EmailValidationResult = {
  ok: boolean;
  errors: {
    online?: string;
    recipientEmail?: string;
    subject?: string;
    body?: string;
    costRequest?: string;
    attachments?: string;
    deliveryState?: string;
  };
  warnings: string[];
};

export class EmailRequestError extends Error {
  status: number;
  deliveryState?: 'uncertain' | 'failed';
  sendRequestId?: string;
  pendingSendRequestId?: string;
  missingCostRequest?: boolean;
  field?: string;

  constructor(
    message: string,
    opts?: {
      status?: number;
      deliveryState?: 'uncertain' | 'failed';
      sendRequestId?: string;
      pendingSendRequestId?: string;
      missingCostRequest?: boolean;
      field?: string;
    },
  ) {
    super(message);
    this.name = 'EmailRequestError';
    this.status = opts?.status ?? 500;
    this.deliveryState = opts?.deliveryState;
    this.sendRequestId = opts?.sendRequestId;
    this.pendingSendRequestId = opts?.pendingSendRequestId;
    this.missingCostRequest = opts?.missingCostRequest;
    this.field = opts?.field;
  }
}

export const REPLACE_DRAFT_PROMPT = 'Are you sure? This will replace your edited email text.';
export const ESTIMATE_REQUEST_SNIPPET =
  'Please provide an itemized cost estimate (labour and materials) for each item listed above, along with your earliest availability.';

const MAX_ID_LEN = 128;
const MAX_EMAIL_LEN = 254;
const MAX_SUBJECT_LEN = 200;
const MAX_BODY_LEN = 20_000;

const URI_PREFIXES = [
  'file:',
  'http:',
  'https:',
  'content:',
  'data:',
  'blob:',
  'javascript:',
  'mailto:',
  'tel:',
];
const EMAIL_LOCAL_BAD_CHARS = /[\s,;<>\"'\\/@?:#%]/;
const EMAIL_DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const EMAIL_TLD = /^[A-Za-z]{2,63}$/;
const FORBIDDEN_INLINE_CTRL_FMT =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const FORBIDDEN_MULTILINE_CTRL_FMT =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;

const COST_REQUEST_RE =
  /\b(?:itemi[sz]ed\s+(?:cost\s+)?(?:estimate|quote|pricing|breakdown)|cost\s+(?:estimate|breakdown|quote)|written\s+(?:cost|estimate|quote)|estimate|quote|quotation|pricing|price\s+(?:breakdown|for\s+(?:each|the))|cost\s+for\s+(?:each|the))\b/i;
const ITEMIZED_RE = /\b(?:itemi[sz]ed|per[\s-]item|each\s+item|line[\s-]by[\s-]line|breakdown)\b/i;
const LIABILITY_RE =
  /\b(?:tenant\s+(?:is\s+)?(?:liable|at\s+fault|responsible\s+for\s+(?:paying|costs?|the\s+bill))|tenant\s+must\s+pay|charge\s+the\s+tenant|bill\s+the\s+tenant|deduct(?:ed|ion)?\s+from\s+(?:the\s+)?(?:security\s+)?deposit|security\s+deposit\s+deduction|who\s+pays)\b/i;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function hasForbiddenInlineChars(value: string): boolean {
  return FORBIDDEN_INLINE_CTRL_FMT.test(value) || hasLoneSurrogate(value);
}

export function hasForbiddenMultilineChars(value: string): boolean {
  return FORBIDDEN_MULTILINE_CTRL_FMT.test(value) || hasLoneSurrogate(value);
}

export function isValidOpaqueId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || Array.from(value).length > MAX_ID_LEN) return false;
  if (value === '.' || value === '..') return false;
  if (value.includes('/') || value.includes('\\') || value.includes('://')) return false;
  const lower = value.toLowerCase();
  if (URI_PREFIXES.some(prefix => lower.startsWith(prefix))) return false;
  if (/\s/.test(value) || hasForbiddenInlineChars(value)) return false;
  return true;
}

export function isValidEmailAddress(value: string): boolean {
  if (typeof value !== 'string' || hasForbiddenInlineChars(value)) return false;
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > MAX_EMAIL_LEN) return false;
  if (cleaned.toLowerCase().startsWith('mailto:')) return false;
  const parts = cleaned.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || !domain || local.length > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (EMAIL_LOCAL_BAD_CHARS.test(local)) return false;
  if (!/^[\x00-\x7f]+$/.test(domain)) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  if (!labels.every(label => EMAIL_DOMAIN_LABEL.test(label))) return false;
  return EMAIL_TLD.test(labels[labels.length - 1]);
}

export function checkCostEstimateRequest(subject: string, body: string): CostRequestCheck {
  const combined = `${subject ?? ''}\n${body ?? ''}`;
  const present = COST_REQUEST_RE.test(combined);
  const itemized = ITEMIZED_RE.test(combined);
  return {
    present,
    itemized,
    reason: present ? null : 'Include a request for an itemized cost estimate before sending.',
  };
}

export function hasLiabilityLanguage(text: string): boolean {
  return LIABILITY_RE.test(text ?? '');
}

export function appendEstimateRequest(body: string): string {
  const trimmed = body.trimEnd();
  if (!trimmed) return ESTIMATE_REQUEST_SNIPPET;
  if (checkCostEstimateRequest('', trimmed).present) return body;
  return `${trimmed}\n\n${ESTIMATE_REQUEST_SNIPPET}`;
}

function ratingLabel(rating: number | null): string {
  switch (rating) {
    case 5:
      return '5/5 (Excellent)';
    case 4:
      return '4/5 (Good)';
    case 3:
      return '3/5 (Fair)';
    case 2:
      return '2/5 (Poor)';
    case 1:
      return '1/5 (Unsafe)';
    default:
      return 'Unrated';
  }
}

export function buildManualDraftContent(
  unitLabel: string,
  contractor: EmailContractor,
  lines: readonly EmailLineItem[],
): { subject: string; body: string } {
  const count = lines.length;
  const noun = count === 1 ? 'item' : 'items';
  const hasUnsafe = lines.some(line => line.afterRating === 1);
  const prefix = hasUnsafe ? 'Urgent estimate request' : 'Estimate request';
  const cleanUnit = unitLabel.trim() || 'Apartment';
  const subject = `${prefix} — ${cleanUnit} (${count} repair ${noun})`.slice(0, MAX_SUBJECT_LEN);

  const greetingName = contractor.name.trim() || 'Contractor';
  const rows: string[] = [
    `Hello ${greetingName},`,
    '',
    `Could you please provide an itemized cost estimate (labour and materials) for the following work at ${cleanUnit}?`,
    '',
  ];
  lines.forEach((line, index) => {
    const actionLabel = line.action === 'replace' ? 'Replace' : 'Repair';
    const room = line.room.trim() || 'General';
    const name = line.name.trim() || `Item ${line.itemId}`;
    const cond = ratingLabel(line.afterRating);
    const note = (line.note ?? '').trim();
    const suffix = note ? `: ${note}` : '';
    rows.push(`${index + 1}. ${room} — ${name} (${actionLabel}, condition: ${cond})${suffix}`);
  });
  rows.push(
    '',
    'Please reply with an itemized quote per line item and your earliest availability.',
    'Verified inspection photos for the listed items are attached where available.',
    '',
    'Thank you,',
    'Property Management',
  );
  return { subject, body: rows.join('\n') };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function assessLocalPhotoReadiness(
  lines: readonly EmailLineItem[],
  attachments: readonly EmailPhotoAttachment[],
): PhotoReadiness {
  const verifiedPhotos = attachments.filter(
    att => att.verified && att.contentType.toLowerCase().startsWith('image/'),
  );
  const perLine: LinePhotoStatus[] = [];
  const retakeRequests: RetakeRequest[] = [];
  const readyMediaIds: string[] = [];
  const unclearMediaIds: string[] = [];
  const seenReady = new Set<string>();
  const seenUnclear = new Set<string>();

  for (const line of lines) {
    const linePhotos = verifiedPhotos.filter(att => att.itemIds.includes(line.itemId));
    const clearIds: string[] = [];
    const unclearIds: string[] = [];
    const reasons: string[] = [];

    for (const photo of linePhotos) {
      if (photo.clear) {
        clearIds.push(photo.mediaId);
        if (!seenReady.has(photo.mediaId)) {
          seenReady.add(photo.mediaId);
          readyMediaIds.push(photo.mediaId);
        }
      } else {
        unclearIds.push(photo.mediaId);
        if (photo.clarityReason) reasons.push(photo.clarityReason);
        if (!seenUnclear.has(photo.mediaId)) {
          seenUnclear.add(photo.mediaId);
          unclearMediaIds.push(photo.mediaId);
        }
      }
    }

    if (clearIds.length > 0) {
      perLine.push({
        itemId: line.itemId,
        room: line.room,
        name: line.name,
        status: 'ready',
        clearMediaIds: clearIds,
        unclearMediaIds: unclearIds,
        reason: null,
        prompt: null,
      });
    } else if (unclearIds.length > 0) {
      const reason = reasons[0] ?? `Photo for ${line.room} · ${line.name} is unclear.`;
      const prompt = `Retake a clear, well-lit photo of ${line.name} in ${line.room} showing the needed repair.`;
      perLine.push({
        itemId: line.itemId,
        room: line.room,
        name: line.name,
        status: 'unclear_photo',
        clearMediaIds: [],
        unclearMediaIds: unclearIds,
        reason,
        prompt,
      });
      retakeRequests.push({
        itemId: line.itemId,
        room: line.room,
        name: line.name,
        reasonCode: 'unclear_photo',
        mediaIds: unclearIds,
        reason,
        prompt,
      });
    } else {
      const reason = `No verified photo attached for ${line.room} · ${line.name}.`;
      const prompt = `Take and attach a clear photo of ${line.name} in ${line.room} before requesting an AI draft.`;
      perLine.push({
        itemId: line.itemId,
        room: line.room,
        name: line.name,
        status: 'missing_photo',
        clearMediaIds: [],
        unclearMediaIds: [],
        reason,
        prompt,
      });
      retakeRequests.push({
        itemId: line.itemId,
        room: line.room,
        name: line.name,
        reasonCode: 'missing_photo',
        mediaIds: [],
        reason,
        prompt,
      });
    }
  }

  return {
    allLinesClear: retakeRequests.length === 0,
    perLine,
    retakeRequests,
    readyMediaIds,
    unclearMediaIds,
  };
}

export function createInitialEmailDraft(params: {
  workOrder: EmailWorkOrder;
  contractor: EmailContractor;
  unitLabel?: string;
  attachments?: readonly EmailPhotoAttachment[];
  initialDraft?: Partial<EmailDraftState> & {
    pendingSendRequest?: { sendRequestId: string } | null;
    contractorId?: string;
  };
}): EmailDraftState {
  const { workOrder, contractor } = params;
  const saved = params.initialDraft;
  const savedContractor = saved?.contractorId ?? saved?.contractor?.contractorId;
  const initialDraft = saved && (saved.workOrderId === undefined || saved.workOrderId === workOrder.workOrderId) &&
    (saved.inspectionId === undefined || saved.inspectionId === workOrder.inspectionId) &&
    (saved.unitId === undefined || saved.unitId === workOrder.unitId) &&
    (savedContractor === undefined || savedContractor === contractor.contractorId) ? saved : undefined;
  const unitLabel = (params.unitLabel ?? workOrder.unitLabel ?? `Unit ${workOrder.unitId}`).trim();
  const lines = workOrder.lines.map(line => ({ ...line, mediaIds: [...line.mediaIds] }));
  const lineIdSet = new Set(lines.map(line => line.itemId));
  const rawAttachments = params.attachments ?? initialDraft?.attachments ?? [];
  const attachments = rawAttachments
    .filter(
      att =>
        att.contentType.toLowerCase().startsWith('image/') &&
        att.itemIds.some(id => lineIdSet.has(id)),
    )
    .map(att => ({ ...att, itemIds: [...att.itemIds] }));

  const generated = buildManualDraftContent(unitLabel, contractor, lines);

  return {
    draftId: initialDraft?.draftId ?? null,
    threadId: initialDraft?.threadId ?? null,
    workOrderId: workOrder.workOrderId,
    inspectionId: workOrder.inspectionId,
    unitId: workOrder.unitId,
    unitLabel,
    contractor: { ...contractor },
    recipientEmail: initialDraft?.recipientEmail ?? contractor.email ?? '',
    replyTo: initialDraft?.replyTo ?? null,
    subject: initialDraft?.subject ?? generated.subject,
    body: initialDraft?.body ?? generated.body,
    lines,
    attachments,
    draftSource: initialDraft?.draftSource ?? 'manual',
    aiDraft: initialDraft?.aiDraft ? { ...initialDraft.aiDraft } : null,
    pendingAiDraft: null,
    costRequestConfirmed: initialDraft?.costRequestConfirmed ?? false,
    // A previous process can no longer be waiting for the provider.
    status: initialDraft?.status === 'sending' ? 'uncertain' : initialDraft?.status ?? 'draft',
    revision: initialDraft?.revision ?? 1,
    manualDirty: initialDraft?.manualDirty ?? Boolean(initialDraft && initialDraft.draftSource !== 'ai' &&
      (initialDraft.subject !== undefined || initialDraft.body !== undefined)),
    pendingSendRequestId: initialDraft?.pendingSendRequestId ?? initialDraft?.pendingSendRequest?.sendRequestId ?? null,
    pendingSendFingerprint: initialDraft?.pendingSendFingerprint ?? null,
    lastError: initialDraft?.lastError ?? null,
    sentReceipt: initialDraft?.sentReceipt ?? null,
  };
}

export function isDraftLockedForEditing(state: EmailDraftState): boolean {
  return state.status === 'sent' || state.status === 'sending' || state.status === 'uncertain';
}

export function updateDraftField(
  state: EmailDraftState,
  patch: Partial<Pick<EmailDraftState, 'recipientEmail' | 'subject' | 'body' | 'costRequestConfirmed'>>,
): EmailDraftState {
  if (isDraftLockedForEditing(state)) return state;
  const nextSubject = patch.subject !== undefined ? patch.subject : state.subject;
  const nextBody = patch.body !== undefined ? patch.body : state.body;
  const nextRecipient = patch.recipientEmail !== undefined ? patch.recipientEmail : state.recipientEmail;
  const nextConfirmed =
    patch.costRequestConfirmed !== undefined ? patch.costRequestConfirmed : state.costRequestConfirmed;

  const textChanged = nextSubject !== state.subject || nextBody !== state.body;
  const fieldChanged = textChanged || nextRecipient !== state.recipientEmail;
  const nextSource: DraftSource =
    state.draftSource === 'ai' && textChanged ? 'ai_edited' : state.draftSource;

  return {
    ...state,
    recipientEmail: nextRecipient,
    subject: nextSubject,
    body: nextBody,
    costRequestConfirmed: nextConfirmed,
    draftSource: nextSource,
    manualDirty: state.manualDirty || textChanged,
    status: state.status === 'failed' && fieldChanged ? 'draft' : state.status,
    lastError: fieldChanged ? null : state.lastError,
  };
}

export function replaceLinePhotoInDraft(
  state: EmailDraftState,
  itemId: string,
  newPhoto: EmailPhotoAttachment,
  replaceMediaId?: string,
): EmailDraftState {
  if (isDraftLockedForEditing(state)) return state;
  if (!state.lines.some(line => line.itemId === itemId)) return state;
  if (!newPhoto.contentType.toLowerCase().startsWith('image/') || !newPhoto.itemIds.includes(itemId) ||
      (replaceMediaId && !state.attachments.some(a => a.mediaId === replaceMediaId && a.itemIds.includes(itemId)))) {
    throw new Error('Check that the replacement photo belongs to this repair item.');
  }

  const normalizedPhoto: EmailPhotoAttachment = {
    ...newPhoto,
    itemIds: [...newPhoto.itemIds],
  };

  const nextAttachments: EmailPhotoAttachment[] = [];
  let inserted = false;
  for (const att of state.attachments) {
    if (replaceMediaId && att.mediaId === replaceMediaId) {
      if (!inserted) {
        nextAttachments.push(normalizedPhoto);
        inserted = true;
      }
    } else if (att.mediaId === normalizedPhoto.mediaId) {
      if (!inserted) {
        nextAttachments.push(normalizedPhoto);
        inserted = true;
      }
    } else {
      nextAttachments.push(att);
    }
  }
  if (!inserted) {
    nextAttachments.push(normalizedPhoto);
  }

  return {
    ...state,
    attachments: nextAttachments,
    status: state.status === 'failed' ? 'draft' : state.status,
    lastError: null,
  };
}

export function removeAttachmentFromDraft(state: EmailDraftState, mediaId: string): EmailDraftState {
  if (isDraftLockedForEditing(state)) return state;
  const nextAttachments = state.attachments.filter(att => att.mediaId !== mediaId);
  if (nextAttachments.length === state.attachments.length) return state;
  return {
    ...state,
    attachments: nextAttachments,
    status: state.status === 'failed' ? 'draft' : state.status,
    lastError: null,
  };
}

export function applyRetakeFeedbackToDraft(
  state: EmailDraftState,
  retakes: readonly RetakeRequest[],
): EmailDraftState {
  const unclearByMedia = new Map<string, string>();
  for (const req of retakes) {
    if (req.reasonCode === 'unclear_photo') {
      for (const mid of req.mediaIds) {
        unclearByMedia.set(mid, req.reason);
      }
    }
  }
  if (unclearByMedia.size === 0) return state;
  return {
    ...state,
    attachments: state.attachments.map(att => {
      const reason = unclearByMedia.get(att.mediaId);
      if (!reason) return att;
      return { ...att, clear: false, clarityReason: reason };
    }),
  };
}

export function validateAiDraftResponse(
  response: AiDraftResponse,
  state: EmailDraftState,
  requestedRevision: number,
  sentMediaIds: readonly string[],
): { ok: true; kind: 'retake'; retakeRequests: RetakeRequest[] }
  | { ok: true; kind: 'draft'; snapshot: AiDraftSnapshot }
  | { ok: false; error: string } {
  if (state.revision !== requestedRevision || (response.revision !== undefined &&
      response.revision !== requestedRevision && response.revision !== requestedRevision + 1)) {
    return { ok: false, error: 'Draft changed while AI drafting was running; stale response discarded.' };
  }
  const lineIdSet = new Set(state.lines.map(line => line.itemId));
  const sentMediaSet = new Set(sentMediaIds);

  if (response.status === 'retake_required') {
    if (!Array.isArray(response.retakeRequests) || response.retakeRequests.length === 0) {
      return { ok: false, error: 'AI retake response listed no items.' };
    }
    const validRetakes: RetakeRequest[] = [];
    const seen = new Set<string>();
    for (const req of response.retakeRequests) {
      if (!lineIdSet.has(req.itemId)) {
        return { ok: false, error: 'AI retake response referenced an unknown item.' };
      }
      if (seen.has(req.itemId) || !Array.isArray(req.mediaIds) ||
          req.mediaIds.some(mid => !sentMediaSet.has(mid) ||
            !state.attachments.some(a => a.mediaId === mid && a.itemIds.includes(req.itemId)))) {
        return { ok: false, error: 'AI retake response referenced an unattached photo.' };
      }
      seen.add(req.itemId);
      validRetakes.push(req);
    }
    return { ok: true, kind: 'retake', retakeRequests: validRetakes };
  }

  if ('aiDraft' in response) {
    if (response.draftId !== state.draftId || response.aiDraft?.sourceRevision !== requestedRevision) {
      return { ok: false, error: 'AI draft references another saved draft or revision.' };
    }
    response = { ...response.aiDraft, status: 'ready', revision: response.revision };
  }
  if (response.status !== 'ready' || !Array.isArray(response.usedItemIds) || !Array.isArray(response.usedMediaIds)) {
    return { ok: false, error: 'Invalid AI draft response.' };
  }
  const subject = (response.subject ?? '').trim();
  const body = (response.body ?? '').trim();
  if (!subject || subject.length > MAX_SUBJECT_LEN || /[\r\n]/.test(subject) || hasForbiddenInlineChars(subject)) {
    return { ok: false, error: 'AI draft returned an invalid subject.' };
  }
  if (!body || body.length > MAX_BODY_LEN || hasForbiddenMultilineChars(body)) {
    return { ok: false, error: 'AI draft returned an invalid message body.' };
  }
  if (hasLiabilityLanguage(`${subject}\n${body}`)) {
    return { ok: false, error: 'AI draft included liability or payment-fault language and was rejected.' };
  }
  if (!checkCostEstimateRequest(subject, body).present) {
    return { ok: false, error: 'AI draft omitted an itemized cost estimate request and was rejected.' };
  }
  const usedItems = new Set(response.usedItemIds ?? []);
  if (usedItems.size !== lineIdSet.size || [...usedItems].some(id => !lineIdSet.has(id))) {
    return { ok: false, error: 'AI draft did not match all selected repair items.' };
  }
  const usedMedia = response.usedMediaIds ?? [];
  if (usedMedia.length === 0 || usedMedia.some(mid => !sentMediaSet.has(mid)) ||
      state.lines.some(line => !state.attachments.some(a => a.itemIds.includes(line.itemId) &&
        usedMedia.includes(a.mediaId) && a.clear && a.verified))) {
    return { ok: false, error: 'AI draft referenced an invalid photo.' };
  }

  return {
    ok: true,
    kind: 'draft',
    snapshot: {
      subject,
      body,
      usedItemIds: [...usedItems],
      usedMediaIds: [...new Set(usedMedia)],
      model: response.model,
      sourceRevision: requestedRevision,
      generatedAt: response.generatedAt,
    },
  };
}

export function applyAiDraftToState(
  state: EmailDraftState,
  snapshot: AiDraftSnapshot,
  options: { forceReplace: boolean },
): { nextState: EmailDraftState; needsConfirmation: boolean } {
  if (isDraftLockedForEditing(state)) {
    return { nextState: state, needsConfirmation: false };
  }
  if (state.manualDirty && !options.forceReplace) {
    return {
      nextState: {
        ...state,
        aiDraft: snapshot,
        pendingAiDraft: snapshot,
      },
      needsConfirmation: true,
    };
  }
  return {
    nextState: {
      ...state,
      subject: snapshot.subject,
      body: snapshot.body,
      draftSource: 'ai',
      aiDraft: snapshot,
      pendingAiDraft: null,
      manualDirty: false,
      status: state.status === 'failed' ? 'draft' : state.status,
      lastError: null,
    },
    needsConfirmation: false,
  };
}

export function validateDraftForSend(state: EmailDraftState, online: boolean): EmailValidationResult {
  const errors: EmailValidationResult['errors'] = {};
  const warnings: string[] = [];

  if (!online) {
    errors.online = 'Offline — sending requires an internet connection.';
  }
  if (state.status === 'sent') {
    errors.deliveryState = 'This email has already been sent.';
  } else if (state.status === 'sending') {
    errors.deliveryState = 'Email is currently sending.';
  } else if (state.status === 'uncertain') {
    errors.deliveryState = 'Delivery status is uncertain. Reconcile status before resending.';
  }

  const email = state.recipientEmail.trim();
  if (!email) {
    errors.recipientEmail = 'Enter a recipient email address.';
  } else if (!isValidEmailAddress(email)) {
    errors.recipientEmail = 'Enter a valid recipient email address.';
  }

  const subject = state.subject.trim();
  if (!subject) {
    errors.subject = 'Enter an email subject.';
  } else if (/[\r\n]/.test(state.subject) || hasForbiddenInlineChars(state.subject)) {
    errors.subject = 'Subject must be a single line without unsupported characters.';
  } else if (subject.length > MAX_SUBJECT_LEN) {
    errors.subject = `Subject must be ${MAX_SUBJECT_LEN} characters or fewer.`;
  }

  const body = state.body.trim();
  if (!body) {
    errors.body = 'Enter a message for the contractor.';
  } else if (hasForbiddenMultilineChars(state.body)) {
    errors.body = 'Message contains unsupported control characters.';
  } else if (body.length > MAX_BODY_LEN) {
    errors.body = `Message must be ${MAX_BODY_LEN} characters or fewer.`;
  }

  const cost = checkCostEstimateRequest(state.subject, state.body);
  if (!cost.present) {
    errors.costRequest = cost.reason ?? 'Include a request for an itemized cost estimate before sending.';
  } else if (state.lines.length > 1 && !cost.itemized) {
    warnings.push('Consider asking for an itemized quote per repair line.');
  }

  const unverified = state.attachments.filter(att => !att.verified);
  const unclear = state.attachments.filter(att => att.verified && !att.clear);
  if (unverified.length > 0) {
    errors.attachments = 'Wait for all attached photos to finish verifying before sending.';
  } else if (unclear.length > 0) {
    errors.attachments = 'Retake or remove unclear photos before sending.';
  }

  const readiness = assessLocalPhotoReadiness(state.lines, state.attachments);
  const missingLines = readiness.perLine.filter(line => line.status === 'missing_photo');
  if (missingLines.length > 0) {
    warnings.push(
      missingLines.length === 1
        ? `${missingLines[0].room} · ${missingLines[0].name} has no photo attached.`
        : `${missingLines.length} repair items have no photo attached.`,
    );
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    warnings,
  };
}

export function sendPayloadFingerprint(state: EmailDraftState): string {
  return JSON.stringify({
    workOrderId: state.workOrderId,
    contractorId: state.contractor.contractorId,
    draftId: state.draftId,
    revision: state.revision,
    recipientEmail: state.recipientEmail.trim(),
    subject: state.subject.trim(),
    body: state.body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim(),
    attachments: state.attachments.map(att => `${att.mediaId}:${att.sha256 ?? att.sizeBytes}`),
  });
}

export function resolveSendRequestId(
  state: EmailDraftState,
  createId: () => string,
): { sendRequestId: string; fingerprint: string; reused: boolean } {
  const fingerprint = sendPayloadFingerprint(state);
  if (state.status === 'uncertain' && state.pendingSendRequestId) {
    return {
      sendRequestId: state.pendingSendRequestId,
      fingerprint: state.pendingSendFingerprint ?? fingerprint,
      reused: true,
    };
  }
  if (state.pendingSendRequestId && state.pendingSendFingerprint === fingerprint) {
    return {
      sendRequestId: state.pendingSendRequestId,
      fingerprint,
      reused: true,
    };
  }
  return {
    sendRequestId: createId(),
    fingerprint,
    reused: false,
  };
}

let idCounter = 0;

export function createClientId(prefix: string): string {
  idCounter += 1;
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return `${prefix}-${cryptoApi.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function parseErrorResponse(response: Response, fallbackMessage: string): Promise<EmailRequestError> {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await response.json();
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
  } catch {
    // Non-JSON error body; keep fallback message.
  }
  const message = typeof body.error === 'string' && body.error.trim() ? body.error : fallbackMessage;
  const deliveryState =
    body.deliveryState === 'uncertain' || body.deliveryState === 'failed'
      ? body.deliveryState
      : response.status === 504
        ? 'uncertain'
        : undefined;
  return new EmailRequestError(message, {
    status: response.status,
    deliveryState,
    sendRequestId: typeof body.sendRequestId === 'string' ? body.sendRequestId : undefined,
    pendingSendRequestId:
      typeof body.pendingSendRequestId === 'string' ? body.pendingSendRequestId : undefined,
    missingCostRequest: body.missingCostRequest === true,
    field: typeof body.field === 'string' ? body.field : undefined,
  });
}

export function verifyDelivery(receipt: EmailSendReceipt, request: SendEmailRequestPayload) {
  if (receipt?.deliveryState !== 'sent' || receipt.sendRequestId !== request.sendRequestId ||
      (receipt.draftId !== undefined && request.draftId !== null && receipt.draftId !== request.draftId) ||
      !isValidOpaqueId(receipt.messageId) || !isValidOpaqueId(receipt.threadId) ||
      typeof receipt.providerMessageId !== 'string' || !receipt.providerMessageId.trim() ||
      !Number.isFinite(Date.parse(receipt.sentAt))) {
    throw new EmailRequestError('Delivery receipt could not be verified. Check delivery before retrying.', {
      status: 504, deliveryState: 'uncertain', sendRequestId: request.sendRequestId,
    });
  }
  return receipt;
}

export async function saveEmailDraftHttp(apiBaseUrl: string, draft: EmailDraftState, operationId: string) {
  if (!draft.draftId) throw new Error('Open a saved contractor draft before saving changes.');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15_000);
  try {
    const response = await fetch(
      `${apiBaseUrl.replace(/\/$/, '')}/v1/mail/drafts/${encodeURIComponent(draft.draftId)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, signal: abort.signal,
        body: JSON.stringify({
          operationId, revision: draft.revision, recipientEmail: draft.recipientEmail,
          subject: draft.subject, body: draft.body, attachmentMediaIds: draft.attachments.map(a => a.mediaId),
        }),
      });
    if (!response.ok) throw await parseErrorResponse(response, 'Could not save contractor email.');
    const saved = await response.json();
    if (saved?.draftId !== draft.draftId || saved.revision !== draft.revision + 1) {
      throw new Error('Save unconfirmed. Retry to verify the saved email.');
    }
    return { draftId: draft.draftId, revision: saved.revision as number };
  } finally {
    clearTimeout(timer);
  }
}

export async function requestSendEmailHttp(
  apiBaseUrl: string,
  draftId: string,
  payload: SendEmailRequestPayload,
): Promise<EmailSendReceipt> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15_000);
  try {
    const response = await fetch(
      `${apiBaseUrl.replace(/\/$/, '')}/v1/mail/drafts/${encodeURIComponent(draftId)}/send`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sendRequestId: payload.sendRequestId,
          revision: payload.revision,
          confirmed: payload.confirmed,
          preview: {
            workOrderId: payload.workOrderId, contractorId: payload.contractorId,
            recipientEmail: payload.recipientEmail, subject: payload.subject,
            body: payload.body, attachmentMediaIds: payload.attachmentMediaIds,
          },
        }),
        signal: abort.signal,
      },
    );
    if (!response.ok) {
      throw await parseErrorResponse(response, 'Could not send contractor email.');
    }
    return verifyDelivery(await response.json(), payload);
  } catch (err) {
    if (err instanceof EmailRequestError) throw err;
    throw new EmailRequestError(
      'Delivery timed out and status is uncertain. Check delivery status before resending.',
      {
        status: 504,
        deliveryState: 'uncertain',
        sendRequestId: payload.sendRequestId,
      },
    );
  } finally {
    clearTimeout(timer);
  }
}
