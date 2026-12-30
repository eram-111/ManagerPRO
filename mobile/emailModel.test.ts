import { strict as assert } from 'node:assert';
import Module from 'node:module';
import { test } from 'node:test';
import {
  AiDraftRequestPayload,
  AiDraftResponse,
  EmailContractor,
  EmailDraftState,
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
  assessLocalPhotoReadiness,
  buildManualDraftContent,
  checkCostEstimateRequest,
  createInitialEmailDraft,
  hasLiabilityLanguage,
  isValidEmailAddress,
  isValidOpaqueId,
  replaceLinePhotoInDraft,
  requestSendEmailHttp,
  saveEmailDraftHttp,
  resolveSendRequestId,
  updateDraftField,
  validateAiDraftResponse,
  validateDraftForSend,
} from './emailModel';

type AnyNode = {
  type: unknown;
  props: Record<string, any>;
  children: unknown[];
};

let states: any[] = [];
let stateIdx = 0;
let refs: Array<{ current: any }> = [];
let refIdx = 0;
let memos: Array<{ deps: any[]; value: any }> = [];
let memoIdx = 0;
let effects: Array<{ deps?: any[]; cleanup?: (() => void) | void }> = [];
let effectIdx = 0;

function resetHooks() {
  for (const eff of effects) {
    if (typeof eff.cleanup === 'function') eff.cleanup();
  }
  states = [];
  refs = [];
  memos = [];
  effects = [];
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
}

const reactStub = {
  __esModule: true,
  default: {
    createElement(type: unknown, props: Record<string, any> | null, ...children: unknown[]): AnyNode {
      return { type, props: props ?? {}, children };
    },
    Fragment: Symbol('Fragment'),
  },
  createElement(type: unknown, props: Record<string, any> | null, ...children: unknown[]): AnyNode {
    return { type, props: props ?? {}, children };
  },
  Fragment: Symbol('Fragment'),
  useState<T>(initial: T | (() => T)) {
    const idx = stateIdx++;
    if (!(idx in states)) {
      states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx]) : next;
    };
    return [states[idx], setState] as const;
  },
  useRef<T>(initial: T) {
    const idx = refIdx++;
    if (!(idx in refs)) refs[idx] = { current: initial };
    return refs[idx];
  },
  useMemo<T>(factory: () => T, deps: any[]) {
    const idx = memoIdx++;
    const prev = memos[idx];
    const same = prev && prev.deps.length === deps.length && deps.every((d, i) => Object.is(d, prev.deps[i]));
    if (!same) memos[idx] = { deps, value: factory() };
    return memos[idx].value as T;
  },
  useEffect(effect: () => void | (() => void), deps?: any[]) {
    const idx = effectIdx++;
    const prev = effects[idx];
    const changed =
      !prev ||
      !deps ||
      !prev.deps ||
      deps.length !== prev.deps.length ||
      deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      effects[idx] = { deps, cleanup: effect() };
    }
  },
};

const rnStub = {
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  Modal: 'Modal',
  Image: 'Image',
  ActivityIndicator: 'ActivityIndicator',
  BackHandler: {
    addEventListener: () => ({ remove() {} }),
  },
  Platform: { OS: 'ios' },
  StyleSheet: {
    create: <T extends Record<string, any>>(styles: T) => styles,
    absoluteFillObject: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
  },
};

const originalLoad = (Module as any)._load;
(Module as any)._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === 'react') return reactStub;
  if (request === 'react/jsx-runtime' || request === 'react/jsx-dev-runtime') {
    return {
      jsx: (type: unknown, props: Record<string, any>) => ({
        type,
        props: props ?? {},
        children: props?.children !== undefined ? [props.children] : [],
      }),
      jsxs: (type: unknown, props: Record<string, any>) => ({
        type,
        props: props ?? {},
        children: props?.children !== undefined ? [props.children] : [],
      }),
      Fragment: reactStub.Fragment,
    };
  }
  if (request === 'react-native') return rnStub;
  if (request === '@expo/vector-icons/Feather') return { __esModule: true, default: 'Feather' };
  return originalLoad.call(this, request, parent, isMain);
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Email = require('./Email').default as (props: any) => AnyNode;

function renderEmail(props: any): AnyNode {
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  effectIdx = 0;
  return Email(props);
}

function collectNodes(node: unknown, out: AnyNode[] = []): AnyNode[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  const el = node as AnyNode;
  if ('type' in el && 'props' in el) {
    if (el.type === 'Modal' && el.props.visible === false) return out;
    out.push(el);
    collectNodes(el.children, out);
    if (el.props.children && el.children.length === 0) {
      collectNodes(el.props.children, out);
    }
  }
  return out;
}

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (node && typeof node === 'object') {
    const el = node as AnyNode;
    if (el.type === 'Modal' && el.props?.visible === false) return '';
    return textContent(el.children?.length ? el.children : el.props?.children);
  }
  return '';
}

function findByLabel(tree: AnyNode, label: string): AnyNode | undefined {
  return collectNodes(tree).find(n => n.props?.accessibilityLabel === label);
}

const SAMPLE_ORDER: EmailWorkOrder = {
  workOrderId: 'wo-210',
  inspectionId: 'insp-maple-210-out',
  unitId: 'maple-210',
  tenancyId: 'stay-maple-210',
  unitLabel: 'Maple Court · Unit 210',
  status: 'Pending contractor contact',
  priority: 'Urgent',
  lines: [
    {
      itemId: '1',
      room: 'Entrance',
      name: 'Smoke alarm',
      action: 'replace',
      afterRating: 1,
      note: 'Missing from ceiling mount',
      mediaIds: ['photo-smoke-1'],
    },
    {
      itemId: '4',
      room: 'Hallway',
      name: 'Stair railing',
      action: 'repair',
      afterRating: 1,
      note: 'Loose bracket at wall',
      mediaIds: ['photo-rail-blur'],
    },
  ],
};

const SAMPLE_CONTRACTOR: EmailContractor = {
  contractorId: 'ctr-northstar',
  name: 'Northstar Maintenance Ltd.',
  trade: 'General Repairs',
  phone: '555-0101',
  email: 'service@northstar-repairs.invalid',
};

const PHOTO_SMOKE: EmailPhotoAttachment = {
  mediaId: 'photo-smoke-1',
  filename: 'entrance-smoke-alarm-smoke1.jpg',
  contentType: 'image/jpeg',
  sizeBytes: 245_000,
  sha256: 'a'.repeat(64),
  room: 'Entrance',
  itemIds: ['1'],
  observationDate: '2026-12-15',
  verified: true,
  clear: true,
};

const PHOTO_RAIL_BLUR: EmailPhotoAttachment = {
  mediaId: 'photo-rail-blur',
  filename: 'hallway-stair-railing-blur.jpg',
  contentType: 'image/jpeg',
  sizeBytes: 180_000,
  sha256: 'b'.repeat(64),
  room: 'Hallway',
  itemIds: ['4'],
  observationDate: '2026-12-15',
  verified: true,
  clear: false,
  clarityReason: 'Photo is blurry and dark around the wall bracket.',
};

const PHOTO_RAIL_CLEAR: EmailPhotoAttachment = {
  mediaId: 'photo-rail-clear',
  filename: 'hallway-stair-railing-clear.jpg',
  contentType: 'image/jpeg',
  sizeBytes: 312_000,
  sha256: 'c'.repeat(64),
  room: 'Hallway',
  itemIds: ['4'],
  observationDate: '2026-12-15',
  verified: true,
  clear: true,
};

test('validation helpers match server email, ID, cost request, and liability rules', () => {
  assert.equal(isValidEmailAddress('service@northstar-repairs.invalid'), true);
  assert.equal(isValidEmailAddress('mailto:service@northstar.invalid'), false);
  assert.equal(isValidEmailAddress('bad..dot@northstar.invalid'), false);
  assert.equal(isValidEmailAddress('user@localhost'), false);
  assert.equal(isValidEmailAddress('user@domain.123'), false);
  assert.equal(isValidEmailAddress('user@domain.c'), false);
  assert.equal(isValidEmailAddress('user\r\n@domain.invalid'), false);

  assert.equal(isValidOpaqueId('photo-smoke-1'), true);
  assert.equal(isValidOpaqueId('move_out:maple-210:2026-12-15:task-1'), true);
  assert.equal(isValidOpaqueId('../secret'), false);
  assert.equal(isValidOpaqueId('file:///tmp/x.jpg'), false);
  assert.equal(isValidOpaqueId('mailto:a@b.invalid'), false);
  assert.equal(isValidOpaqueId('bad id'), false);

  assert.equal(checkCostEstimateRequest('Estimate request', 'Please inspect unit 210').present, true);
  assert.equal(checkCostEstimateRequest('Unit 210', 'Please send an itemized quote').itemized, true);
  assert.equal(checkCostEstimateRequest('Unit 210', 'Please visit tomorrow morning').present, false);
  assert.equal(hasLiabilityLanguage('Please send an estimate for repairing the railing.'), false);
  assert.equal(hasLiabilityLanguage('We will deduct from the security deposit.'), true);

  const appended = appendEstimateRequest('Please visit Unit 210.');
  assert.equal(checkCostEstimateRequest('', appended).present, true);
  assert.equal(checkCostEstimateRequest('', appended).itemized, true);

  const manual = buildManualDraftContent('Maple Court · Unit 210', SAMPLE_CONTRACTOR, SAMPLE_ORDER.lines);
  assert.match(manual.subject, /Urgent estimate request/);
  assert.match(manual.body, /Smoke alarm/);
  assert.match(manual.body, /1\/5 \(Unsafe\)/);
  assert.equal(hasLiabilityLanguage(manual.body), false);
});

test('model photo readiness, retake preservation, AI confirmation, and retry sendRequestId reuse', () => {
  let state = createInitialEmailDraft({
    workOrder: SAMPLE_ORDER,
    contractor: SAMPLE_CONTRACTOR,
    attachments: [PHOTO_SMOKE, PHOTO_RAIL_BLUR],
  });
  let readiness = assessLocalPhotoReadiness(state.lines, state.attachments);
  assert.equal(readiness.allLinesClear, false);
  assert.equal(readiness.retakeRequests.length, 1);
  assert.equal(readiness.retakeRequests[0].itemId, '4');
  assert.equal(readiness.retakeRequests[0].reasonCode, 'unclear_photo');

  // Manual edit before retake must survive photo replacement.
  state = updateDraftField(state, {
    body: 'Custom note: please provide an itemized estimate for unit 210.',
  });
  assert.equal(state.manualDirty, true);

  state = replaceLinePhotoInDraft(state, '4', PHOTO_RAIL_CLEAR, 'photo-rail-blur');
  assert.equal(state.body, 'Custom note: please provide an itemized estimate for unit 210.');
  readiness = assessLocalPhotoReadiness(state.lines, state.attachments);
  assert.equal(readiness.allLinesClear, true);

  // Stale AI revision rejected; valid AI draft asks confirmation when manualDirty is true.
  const stale = validateAiDraftResponse(
    {
      status: 'ready',
      subject: 'AI subject',
      body: 'Please provide an itemized estimate.',
      usedItemIds: ['1', '4'],
      usedMediaIds: ['photo-smoke-1', 'photo-rail-clear'],
    },
    state,
    99,
    ['photo-smoke-1', 'photo-rail-clear'],
  );
  assert.equal(stale.ok, false);

  const ok = validateAiDraftResponse(
    {
      status: 'ready',
      subject: 'AI subject',
      body: 'AI body requesting an itemized estimate for unit 210.',
      usedItemIds: ['1', '4'],
      usedMediaIds: ['photo-smoke-1', 'photo-rail-clear'],
    },
    state,
    1,
    ['photo-smoke-1', 'photo-rail-clear'],
  );
  assert.equal(ok.ok, true);
  if (ok.ok && ok.kind === 'draft') {
    const guarded = applyAiDraftToState(state, ok.snapshot, { forceReplace: false });
    assert.equal(guarded.needsConfirmation, true);
    assert.equal(guarded.nextState.body, state.body);
    assert.equal(guarded.nextState.pendingAiDraft?.subject, 'AI subject');

    const replaced = applyAiDraftToState(guarded.nextState, ok.snapshot, { forceReplace: true });
    assert.equal(replaced.nextState.draftSource, 'ai');
    assert.equal(replaced.nextState.body, ok.snapshot.body);

    const editedAfterAi = updateDraftField(replaced.nextState, {
      body: `${replaced.nextState.body}\nPlease reply by Friday.`,
    });
    assert.equal(editedAfterAi.draftSource, 'ai_edited');
    assert.equal(editedAfterAi.aiDraft?.body, ok.snapshot.body);
  }

  // Send request ID stays identical on uncertain/same-payload retry, changes after edit.
  const firstId = resolveSendRequestId(state, () => 'sr-first');
  const uncertainState: EmailDraftState = {
    ...state,
    status: 'uncertain',
    pendingSendRequestId: firstId.sendRequestId,
    pendingSendFingerprint: firstId.fingerprint,
  };
  const retryId = resolveSendRequestId(uncertainState, () => 'sr-second');
  assert.equal(retryId.sendRequestId, 'sr-first');
  assert.equal(retryId.reused, true);

  const failedEdited = updateDraftField(
    {
      ...state,
      status: 'failed',
      pendingSendRequestId: firstId.sendRequestId,
      pendingSendFingerprint: firstId.fingerprint,
    },
    { subject: 'Updated estimate request — Maple Court 210' },
  );
  const freshId = resolveSendRequestId(failedEdited, () => 'sr-third');
  assert.equal(freshId.sendRequestId, 'sr-third');
  assert.equal(freshId.reused, false);
});

test('Email component: offline safety, no auto-AI on reconnect, missing-photo retake loop, and attachment preview', async () => {
  resetHooks();
  let aiCalls = 0;
  let saveCalls = 0;
  let retakeCalls = 0;

  const baseProps = {
    workOrder: SAMPLE_ORDER,
    contractor: SAMPLE_CONTRACTOR,
    initialAttachments: [PHOTO_SMOKE, PHOTO_RAIL_BLUR],
    online: false,
    onBack: () => {},
    onSaveDraft: async (_draft: EmailDraftState, _opId: string) => {
      saveCalls += 1;
      return { draftId: 'drf-1', revision: 1 };
    },
    onRetakePhoto: async () => {
      retakeCalls += 1;
      return PHOTO_RAIL_CLEAR;
    },
    onRequestAiDraft: async (_req: AiDraftRequestPayload): Promise<AiDraftResponse> => {
      aiCalls += 1;
      return {
        status: 'ready',
        subject: 'AI itemized estimate request — Maple Court 210',
        body: 'Hello Northstar, please send an itemized cost estimate for the smoke alarm and stair railing.',
        usedItemIds: ['1', '4'],
        usedMediaIds: ['photo-smoke-1', 'photo-rail-clear'],
      };
    },
  };

  // Offline: AI button and Send button disabled; Save draft works locally.
  let tree = renderEmail(baseProps);
  assert.equal(findByLabel(tree, 'Draft with AI')?.props.disabled, true);
  assert.equal(findByLabel(tree, 'Review and send email')?.props.disabled, true);
  await findByLabel(tree, 'Save draft')!.props.onPress();
  assert.equal(saveCalls, 1);

  // Coming online NEVER auto-triggers AI or auto-sends.
  tree = renderEmail({ ...baseProps, online: true });
  assert.equal(aiCalls, 0);

  // Tapping Draft with AI while railing photo is unclear stops BEFORE calling AI.
  await findByLabel(tree, 'Draft with AI')!.props.onPress();
  assert.equal(aiCalls, 0);
  tree = renderEmail({ ...baseProps, online: true });
  assert.match(textContent(tree), /Retake required before AI drafting/);

  // Retake photo replaces unclear photo while preserving edits.
  findByLabel(tree, 'Email message body')!.props.onChangeText(
    'Manager custom note: please send an itemized quote for unit 210.',
  );
  tree = renderEmail({ ...baseProps, online: true });
  await findByLabel(tree, 'Retake photo for Hallway Stair railing')!.props.onPress();
  assert.equal(retakeCalls, 1);
  tree = renderEmail({ ...baseProps, online: true });
  assert.equal(
    findByLabel(tree, 'Email message body')!.props.value,
    'Manager custom note: please send an itemized quote for unit 210.',
  );

  // Open & close Attachment Preview modal for the newly retaken clear photo.
  findByLabel(tree, 'Preview hallway-stair-railing-clear.jpg')!.props.onPress();
  tree = renderEmail({ ...baseProps, online: true });
  assert.match(textContent(tree), /Attachment preview/);
  findByLabel(tree, 'Close preview')!.props.onPress();
  tree = renderEmail({ ...baseProps, online: true });
  assert.doesNotMatch(textContent(tree), /Attachment preview/);

  // Now AI draft runs, and since manager edited manually, asks confirmation before replacing!
  await findByLabel(tree, 'Draft with AI')!.props.onPress();
  assert.equal(aiCalls, 1);
  tree = renderEmail({ ...baseProps, online: true });
  assert.match(textContent(tree), new RegExp(REPLACE_DRAFT_PROMPT.replace('?', '\\?')));

  // Keep my edits preserves manual text.
  findByLabel(tree, 'Keep my edits')!.props.onPress();
  tree = renderEmail({ ...baseProps, online: true });
  assert.equal(
    findByLabel(tree, 'Email message body')!.props.value,
    'Manager custom note: please send an itemized quote for unit 210.',
  );
});

test('Email component: cost request guard, send cancel, timeout uncertain reconciliation, and no duplicate send', async () => {
  resetHooks();
  const sendCalls: SendEmailRequestPayload[] = [];
  const reconcileCalls: ReconcileSendRequestPayload[] = [];
  const sentReceipts: EmailSendReceipt[] = [];

  let sendCount = 0;
  const props = {
    workOrder: SAMPLE_ORDER,
    contractor: SAMPLE_CONTRACTOR,
    initialAttachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
    online: true,
    onBack: () => {},
    onSend: async (req: SendEmailRequestPayload): Promise<EmailSendReceipt> => {
      sendCalls.push(req);
      sendCount += 1;
      if (sendCount === 1) {
        throw new EmailRequestError('Timed out after provider accepted.', {
          status: 504,
          deliveryState: 'uncertain',
          sendRequestId: req.sendRequestId,
        });
      }
      throw new Error('onSend must not be called a second time when reconcile confirms sent');
    },
    onReconcileSend: async (req: ReconcileSendRequestPayload): Promise<ReconcileSendResult> => {
      reconcileCalls.push(req);
      return {
        deliveryState: 'sent',
        reconciled: true,
        sendRequestId: req.sendRequestId,
        threadId: 'thr-210',
        messageId: 'msg-210',
        providerMessageId: 'prov-msg-210',
        providerThreadId: 'prov-thr-210',
        replyTo: 'reply+abc@inspections.invalid',
        sentAt: '2026-12-29T18:00:00Z',
        workOrderStatus: 'Awaiting estimate',
        attachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
      };
    },
    onSent: (receipt: EmailSendReceipt) => {
      sentReceipts.push(receipt);
    },
  };

  // Remove cost estimate wording -> Review & Send disabled -> Insert estimate request restores it.
  let tree = renderEmail(props);
  findByLabel(tree, 'Email subject')!.props.onChangeText('Maple Court 210 repairs');
  findByLabel(tree, 'Email message body')!.props.onChangeText('Please visit tomorrow morning.');
  tree = renderEmail(props);
  assert.equal(findByLabel(tree, 'Review and send email')?.props.disabled, true);
  assert.match(textContent(tree), /Missing cost estimate request/);

  findByLabel(tree, 'Insert estimate request')!.props.onPress();
  tree = renderEmail(props);
  assert.equal(findByLabel(tree, 'Review and send email')?.props.disabled, false);

  // Open Review & Send modal, then Cancel -> zero sends.
  findByLabel(tree, 'Review and send email')!.props.onPress();
  tree = renderEmail(props);
  assert.match(textContent(tree), /Review & confirm send/);
  findByLabel(tree, 'Cancel send')!.props.onPress();
  tree = renderEmail(props);
  assert.equal(sendCalls.length, 0);

  // Open modal and Confirm & Send -> times out -> delivery status uncertain (never marked sent!).
  findByLabel(tree, 'Review and send email')!.props.onPress();
  tree = renderEmail(props);
  await findByLabel(tree, 'Confirm and send email')!.props.onPress();
  assert.equal(sendCalls.length, 1);
  assert.equal(sentReceipts.length, 0);

  tree = renderEmail(props);
  assert.match(textContent(tree), /Delivery status uncertain/);
  assert.equal(findByLabel(tree, 'Email message body')?.props.editable, false);

  // Tapping Check delivery & retry reconciles with exact same sendRequestId and confirms without re-sending!
  await findByLabel(tree, 'Check delivery and retry')!.props.onPress();
  assert.equal(reconcileCalls.length, 1);
  assert.equal(reconcileCalls[0].sendRequestId, sendCalls[0].sendRequestId);
  assert.equal(sendCalls.length, 1);
  assert.equal(sentReceipts.length, 1);
  assert.equal(sentReceipts[0].reconciled, true);

  tree = renderEmail(props);
  assert.match(textContent(tree), /Email sent/);
  assert.match(textContent(tree), /Awaiting estimate/);
});

test('Email component: late AI response ignored after switching apartments and double-tap lock prevents double send', async () => {
  resetHooks();
  let resolveSlowAi!: (value: AiDraftResponse) => void;
  const slowAiPromise = new Promise<AiDraftResponse>(resolve => {
    resolveSlowAi = resolve;
  });

  const orderA: EmailWorkOrder = SAMPLE_ORDER;
  const orderB: EmailWorkOrder = {
    ...SAMPLE_ORDER,
    workOrderId: 'wo-other-210',
    inspectionId: 'insp-oak-210-out',
    unitId: 'oak-210',
    unitLabel: 'Oak Ridge · Unit 210',
  };

  let tree = renderEmail({
    workOrder: orderA,
    contractor: SAMPLE_CONTRACTOR,
    initialAttachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
    online: true,
    onBack: () => {},
    onRequestAiDraft: () => slowAiPromise,
  });

  // Kick off AI draft on Maple Court 210, then switch to Oak Ridge 210 before AI finishes.
  const aiPending = findByLabel(tree, 'Draft with AI')!.props.onPress();
  tree = renderEmail({
    workOrder: orderB,
    contractor: SAMPLE_CONTRACTOR,
    initialAttachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
    online: true,
    onBack: () => {},
    onRequestAiDraft: () => slowAiPromise,
  });
  resolveSlowAi({
    status: 'ready',
    subject: 'WRONG UNIT Maple Court 210 estimate',
    body: 'Please send an itemized estimate for Maple Court 210.',
    usedItemIds: ['1', '4'],
    usedMediaIds: ['photo-smoke-1', 'photo-rail-clear'],
  });
  await aiPending;
  tree = renderEmail({
    workOrder: orderB,
    contractor: SAMPLE_CONTRACTOR,
    initialAttachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
    online: true,
    onBack: () => {},
    onRequestAiDraft: () => slowAiPromise,
  });
  assert.doesNotMatch(findByLabel(tree, 'Email subject')!.props.value, /WRONG UNIT/);
  assert.match(findByLabel(tree, 'Email subject')!.props.value, /Oak Ridge · Unit 210/);

  // Same-tick double-tap on Confirm & Send invokes onSend only once.
  let resolveSend!: (receipt: EmailSendReceipt) => void;
  let sendAttempts = 0;
  const sendProps = {
    workOrder: orderB,
    contractor: SAMPLE_CONTRACTOR,
    initialAttachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
    online: true,
    onBack: () => {},
    onSend: (req: SendEmailRequestPayload) => {
      sendAttempts += 1;
      return new Promise<EmailSendReceipt>(resolve => {
        resolveSend = resolve;
      });
    },
  };
  tree = renderEmail(sendProps);
  findByLabel(tree, 'Review and send email')!.props.onPress();
  tree = renderEmail(sendProps);
  const confirmBtn = findByLabel(tree, 'Confirm and send email')!;
  const p1 = confirmBtn.props.onPress();
  const p2 = confirmBtn.props.onPress();
  assert.equal(sendAttempts, 1);
  resolveSend({
    deliveryState: 'sent',
    reconciled: false,
    sendRequestId: 'sr-once',
    threadId: 'thr-oak',
    messageId: 'msg-oak',
    providerMessageId: 'prov-oak',
    sentAt: '2026-12-29T18:10:00Z',
    workOrderStatus: 'Awaiting estimate',
    attachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
  });
  await Promise.all([p1, p2]);
  assert.equal(sendAttempts, 1);
});

test('validateDraftForSend catches offline, bad email, unverified/unclear photos, and missing cost request', () => {
  const base = createInitialEmailDraft({
    workOrder: SAMPLE_ORDER,
    contractor: SAMPLE_CONTRACTOR,
    attachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
  });
  assert.equal(validateDraftForSend(base, true).ok, true);
  assert.equal(validateDraftForSend(base, false).ok, false);
  assert.ok(validateDraftForSend(base, false).errors.online);

  const badEmail = updateDraftField(base, { recipientEmail: 'not-an-email' });
  assert.ok(validateDraftForSend(badEmail, true).errors.recipientEmail);

  const unverified = {
    ...base,
    attachments: [{ ...PHOTO_SMOKE, verified: false }],
  };
  assert.ok(validateDraftForSend(unverified, true).errors.attachments);

  const unclear = {
    ...base,
    attachments: [PHOTO_SMOKE, PHOTO_RAIL_BLUR],
  };
  assert.ok(validateDraftForSend(unclear, true).errors.attachments);
});

test('Email component: offline auto-closes send modal, AI retake response, failed send edit+retry, reconcile not_sent resend, and phone-only contractor', async () => {
  resetHooks();
  const sendRequests: SendEmailRequestPayload[] = [];
  let mode: 'fail' | 'timeout' | 'deliver' = 'fail';

  const phoneOnlyContractor: EmailContractor = {
    ...SAMPLE_CONTRACTOR,
    email: '',
  };

  const baseProps = {
    workOrder: SAMPLE_ORDER,
    contractor: phoneOnlyContractor,
    initialAttachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR],
    online: true,
    onBack: () => {},
    onRetakePhoto: async () => ({
      ...PHOTO_RAIL_CLEAR,
      mediaId: 'photo-rail-retake-2',
      filename: 'hallway-railing-retake2.jpg',
    }),
    onRequestAiDraft: async (): Promise<AiDraftResponse> => ({
      status: 'retake_required',
      retakeRequests: [
        {
          itemId: '4',
          room: 'Hallway',
          name: 'Stair railing',
          reasonCode: 'unclear_photo',
          mediaIds: ['photo-rail-clear'],
          reason: 'Glare obscures the railing bracket screws.',
          prompt: 'Retake without flash glare on the bracket.',
        },
      ],
    }),
    onSend: async (req: SendEmailRequestPayload): Promise<EmailSendReceipt> => {
      sendRequests.push(req);
      if (mode === 'fail') {
        throw new EmailRequestError('Mailbox rejected recipient.', {
          status: 502,
          deliveryState: 'failed',
          sendRequestId: req.sendRequestId,
        });
      }
      if (mode === 'timeout') {
        throw new EmailRequestError('Network timeout.', {
          status: 504,
          deliveryState: 'uncertain',
          sendRequestId: req.sendRequestId,
        });
      }
      return {
        deliveryState: 'sent',
        reconciled: false,
        sendRequestId: req.sendRequestId,
        threadId: 'thr-210',
        messageId: 'msg-210-final',
        providerMessageId: 'prov-final',
        sentAt: '2026-12-29T18:30:00Z',
        workOrderStatus: 'Awaiting estimate',
        attachments: [PHOTO_SMOKE],
      };
    },
    onReconcileSend: async (req: ReconcileSendRequestPayload): Promise<ReconcileSendResult> => ({
      deliveryState: 'not_sent',
      reconciled: true,
      sendRequestId: req.sendRequestId,
      canRetrySend: true,
    }),
  };

  // Phone-only contractor starts with Review & Send disabled until a valid email is entered.
  let tree = renderEmail(baseProps);
  assert.equal(findByLabel(tree, 'Review and send email')?.props.disabled, true);
  findByLabel(tree, 'Recipient email')!.props.onChangeText('quotes@northstar-repairs.invalid');
  tree = renderEmail(baseProps);
  assert.equal(findByLabel(tree, 'Review and send email')?.props.disabled, false);

  // Going offline while Review & Send modal is open auto-closes it.
  findByLabel(tree, 'Review and send email')!.props.onPress();
  tree = renderEmail(baseProps);
  assert.match(textContent(tree), /Review & confirm send/);
  tree = renderEmail({ ...baseProps, online: false });
  assert.doesNotMatch(textContent(tree), /Review & confirm send/);
  tree = renderEmail({ ...baseProps, online: true });

  // Server AI returning retake_required marks photo unclear without altering text; removing it unblocks manual send.
  await findByLabel(tree, 'Draft with AI')!.props.onPress();
  tree = renderEmail(baseProps);
  assert.match(textContent(tree), /Glare obscures the railing bracket screws/);
  assert.equal(findByLabel(tree, 'Review and send email')?.props.disabled, true);

  findByLabel(tree, 'Remove hallway-stair-railing-clear.jpg')!.props.onPress();
  tree = renderEmail(baseProps);
  assert.equal(findByLabel(tree, 'Review and send email')?.props.disabled, false);

  // Definitive send failure keeps draft editable; editing recipient issues a fresh sendRequestId.
  findByLabel(tree, 'Review and send email')!.props.onPress();
  tree = renderEmail(baseProps);
  await findByLabel(tree, 'Confirm and send email')!.props.onPress();
  assert.equal(sendRequests.length, 1);
  tree = renderEmail(baseProps);
  assert.match(textContent(tree), /Mailbox rejected recipient/);

  findByLabel(tree, 'Recipient email')!.props.onChangeText('dispatch@northstar-repairs.invalid');
  tree = renderEmail(baseProps);
  mode = 'timeout';
  findByLabel(tree, 'Review and send email')!.props.onPress();
  tree = renderEmail(baseProps);
  await findByLabel(tree, 'Confirm and send email')!.props.onPress();
  assert.equal(sendRequests.length, 2);
  assert.notEqual(sendRequests[1].sendRequestId, sendRequests[0].sendRequestId);

  // Reconcile returns not_sent + canRetrySend -> reuses exact sendRequests[1].sendRequestId and delivers once!
  mode = 'deliver';
  tree = renderEmail(baseProps);
  await findByLabel(tree, 'Check delivery and retry')!.props.onPress();
  assert.equal(sendRequests.length, 3);
  assert.equal(sendRequests[2].sendRequestId, sendRequests[1].sendRequestId);
  tree = renderEmail(baseProps);
  assert.match(textContent(tree), /Email sent/);
});

test('restoring in-flight mail keeps its request ID and never imports another contractor’s draft', () => {
  const initialDraft = { status: 'sending' as const, subject: 'Edited title',
    contractorId: SAMPLE_CONTRACTOR.contractorId, pendingSendRequest: { sendRequestId: 'original' } };
  const params = { workOrder: SAMPLE_ORDER, contractor: SAMPLE_CONTRACTOR, initialDraft };
  const restored = createInitialEmailDraft(params);
  assert.equal(restored.status, 'uncertain');
  assert.equal(restored.manualDirty, true);
  assert.equal(resolveSendRequestId(restored, () => 'new').sendRequestId, 'original');
  const other = createInitialEmailDraft({ ...params, contractor: { ...SAMPLE_CONTRACTOR, contractorId: 'other' } });
  assert.notEqual(other.subject, initialDraft.subject);
  assert.equal(other.pendingSendRequestId, null);
});

test('rejects retakes for another item and AI evidence covering only one of two lines', () => {
  const state = createInitialEmailDraft({ workOrder: SAMPLE_ORDER, contractor: SAMPLE_CONTRACTOR,
    attachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR] });
  assert.throws(() => replaceLinePhotoInDraft(state, '4', PHOTO_SMOKE, PHOTO_RAIL_CLEAR.mediaId));
  const media = state.attachments.map(a => a.mediaId);
  assert.equal(validateAiDraftResponse({ status: 'ready', subject: state.subject, body: state.body,
    usedItemIds: ['1', '4'], usedMediaIds: [PHOTO_SMOKE.mediaId] }, state, 1, media).ok, false);
  assert.equal(validateAiDraftResponse({ status: 'retake_required', retakeRequests: [{
    itemId: '4', room: 'Hallway', name: 'Stair railing', mediaIds: [PHOTO_SMOKE.mediaId],
    reasonCode: 'unclear_photo', reason: 'Blur', prompt: 'Retake' }] }, state, 1, media).ok, false);
});

test('save retries keep their operation ID, and an unverified send cannot trigger success', async () => {
  resetHooks();
  const ids: string[] = [];
  let sent = false;
  const props = {
    workOrder: SAMPLE_ORDER, contractor: SAMPLE_CONTRACTOR, online: true, onBack: () => {},
    onSaveDraft: (_draft: EmailDraftState, id: string) => {
      ids.push(id);
      if (ids.length === 1) throw new Error('Lost response');
      return { draftId: 'saved', revision: 2 };
    },
    onSend: () => ({ deliveryState: 'sent', sendRequestId: 'wrong' }),
    onSent: () => { sent = true; },
  };
  for (let i = 0; i < 2; i++) await findByLabel(renderEmail(props), 'Save draft')!.props.onPress();
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  findByLabel(renderEmail(props), 'Review and send email')!.props.onPress();
  await findByLabel(renderEmail(props), 'Confirm and send email')!.props.onPress();
  assert.equal(sent, false);
  assert.ok(findByLabel(renderEmail(props), 'Check delivery and retry'));
});

test('the server AI preview must match the saved draft and revision', () => {
  const state = createInitialEmailDraft({ workOrder: SAMPLE_ORDER, contractor: SAMPLE_CONTRACTOR,
    attachments: [PHOTO_SMOKE, PHOTO_RAIL_CLEAR], initialDraft: { draftId: 'draft' } });
  const media = state.attachments.map(a => a.mediaId);
  const response = { status: 'ready' as const, draftId: 'draft', revision: 2,
    aiDraft: { subject: state.subject, body: state.body, sourceRevision: 1,
      usedItemIds: ['1', '4'], usedMediaIds: media } };
  assert.ok(validateAiDraftResponse(response, state, 1, media).ok);
  assert.equal(validateAiDraftResponse({ ...response, draftId: 'other' }, state, 1, media).ok, false);
  assert.equal(validateAiDraftResponse({ ...response, revision: 7 }, state, 1, media).ok, false);
});

test('HTTP save and confirm carry the same edited recipient, message and attachment IDs', async () => {
  const state = createInitialEmailDraft({ workOrder: SAMPLE_ORDER, contractor: SAMPLE_CONTRACTOR,
    attachments: [PHOTO_SMOKE], initialDraft: { draftId: 'draft', recipientEmail: 'changed@shop.invalid' } });
  const calls: any[] = [];
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_, options) => {
      calls.push({ method: options?.method, body: JSON.parse(String(options?.body)) });
      return Response.json(options?.method === 'PUT' ? { draftId: 'draft', revision: 2 } : {
        deliveryState: 'sent', draftId: 'draft', sendRequestId: 'send', threadId: 'thread',
        messageId: 'message', providerMessageId: 'provider', sentAt: '2026-12-29T18:00:00Z' });
    };
    const saved = await saveEmailDraftHttp('https://demo.invalid', state, 'save');
    const preview = { workOrderId: state.workOrderId, contractorId: state.contractor.contractorId,
      recipientEmail: state.recipientEmail, subject: state.subject, body: state.body,
      attachmentMediaIds: [PHOTO_SMOKE.mediaId] };
    await requestSendEmailHttp('https://demo.invalid', 'draft', {
      ...preview, draftId: 'draft', confirmed: true, sendRequestId: 'send', revision: saved.revision });
    assert.deepEqual(calls.map(c => c.method), ['PUT', 'POST']);
    assert.deepEqual(calls[1].body.preview, preview);
    for (const key of ['recipientEmail', 'subject', 'body', 'attachmentMediaIds']) {
      assert.deepEqual(calls[1].body.preview[key], calls[0].body[key]);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
