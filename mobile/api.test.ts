import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { emailApi, excelDownloads, phoneTransport, workApi } from './api';
import { createInitialEmailDraft, EmailDraftState, sendPayloadFingerprint } from './emailModel';
import { SyncTransportError } from './sync';

const origin = 'http://127.0.0.1:8000';
process.env.EXPO_PUBLIC_API_URL = origin;

const missing = () => Response.json({ error: 'The requested URL was not found on the server. If you entered the URL manually please check your spelling and try again.' }, { status: 404 });

test('an older API without a write route keeps the operation retryable', async () => {
  const transport = phoneTransport(origin, async () => missing());
  await assert.rejects(transport.finishInspection('insp-1', { operationId: 'op-1', revision: 1, selectedItemIds: [] }),
    (error: unknown) => error instanceof SyncTransportError && error.retryable);
  const real = phoneTransport(origin, async () => Response.json({ error: 'Inspection not found' }, { status: 404 }));
  await assert.rejects(real.finishInspection('insp-1', { operationId: 'op-1', revision: 1, selectedItemIds: [] }),
    (error: unknown) => error instanceof SyncTransportError && !error.retryable && error.status === 404);
  await assert.rejects(transport.getInspection('insp-1'), /requested URL/);
  const absent = phoneTransport(origin, async () => Response.json(
    { code: 'missing_draft', inspectionId: 'insp-1' }, { status: 404 }));
  assert.equal(await absent.getInspection('insp-1'), null);
  await assert.rejects(absent.getInspection('other'), /404/);
});

test('inspection saves and finishes need a receipt for the same request', async () => {
  const body = { operationId: 'op-2', inspectionId: 'insp-1', unitId: 'unit-1', tenancyId: 'stay-1',
    baselineId: 'arrival-1', kind: 'move_out', step: 'review', revision: 3, observations: [] };
  let receipt: Record<string, unknown> = { ...body, revision: 4 };
  const transport = phoneTransport(origin, async () => Response.json(receipt));
  assert.equal((await transport.putInspection('insp-1', body)).revision, 4);
  for (const change of [{ revision: 5 }, { unitId: 'unit-2' }, { step: 'capture' }, { inspectionId: 'insp-2' }]) {
    receipt = { ...body, revision: 4, ...change };
    await assert.rejects(transport.putInspection('insp-1', body), /Unconfirmed/);
  }
  const finish = { operationId: 'op-3', revision: 4, selectedItemIds: ['7'] };
  receipt = { inspectionId: 'insp-1', workOrderId: null };
  await assert.rejects(transport.finishInspection('insp-1', finish), /Unconfirmed/);
  receipt = { inspectionId: 'insp-1', workOrderId: 'wo-1', revision: 4 };
  assert.equal((await transport.finishInspection('insp-1', finish)).workOrderId, 'wo-1');
  receipt = { inspectionId: 'insp-1', workOrderId: null };
  assert.equal((await transport.finishInspection('insp-1', { ...finish, selectedItemIds: [] })).workOrderId, null);
});

function settings() {
  const data = new Map<string, string>();
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
}

const workOrder = { workOrderId: 'wo-1', inspectionId: 'insp-1', unitId: 'unit-1', lines: [
  { itemId: '7', room: 'Hall', name: 'Trim', action: 'repair' as const, afterRating: 2, note: 'Scuffed', mediaIds: [] },
] };
const contractor = { contractorId: 'ctr-1', name: 'Fictional Trim Co', trade: 'Carpentry', email: 'trim@example.invalid' };

function record(state: EmailDraftState, revision: number, text = state) {
  return { draftId: 'draft-1', workOrderId: 'wo-1', inspectionId: 'insp-1', unitId: 'unit-1', contractorId: 'ctr-1',
    threadId: 'thread-1', replyTo: 'reply+abc@inspections.invalid', revision, status: 'draft',
    recipientEmail: text.recipientEmail.trim(), subject: text.subject.trim(), body: text.body.trim(),
    attachmentMediaIds: [], pendingSendRequest: null };
}

test('email writes persist before dispatch, replay after a lost reply and gate send on the saved preview', async t => {
  const store = settings();
  const key = 'mail:test';
  let ids = 0;
  const mail = emailApi(store, key, () => 'op-mail-' + ++ids);
  const state = { ...createInitialEmailDraft({ workOrder, contractor, unitLabel: 'Maple Court · 210' }), body: 'Please send an itemized cost estimate for the trim.' };
  const calls: { url: string; method: string; body: unknown }[] = [];
  let drop = true;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method: String(init.method), body });
    if (url.endsWith('/v1/mail/drafts') && init.method === 'POST') {
      assert.deepEqual(JSON.parse(store.getItem(key + ':writes')!).pending.body, body, 'journal precedes the request');
      if (drop) { drop = false; throw new Error('connection reset'); }
      return Response.json({ ...record(state, 1), body: 'Server template' });
    }
    if (url.endsWith('/v1/mail/drafts/draft-1') && init.method === 'PUT') return Response.json(record(state, 2));
    if (url.endsWith('/v1/mail/drafts/draft-1/send')) {
      return Response.json({ deliveryState: 'sent', sendRequestId: body.sendRequestId, draftId: 'draft-1',
        messageId: 'msg-1', threadId: 'thread-1', providerMessageId: 'provider-1', sentAt: '2026-12-30T04:00:00Z' });
    }
    throw new Error('unexpected ' + url);
  });

  await assert.rejects(mail.save(state, 'op-edit-1'));
  const ack = await mail.save(state, 'op-edit-1');
  assert.deepEqual(ack, { draftId: 'draft-1', threadId: 'thread-1', replyTo: 'reply+abc@inspections.invalid', revision: 2 });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].body, calls[0].body, 'the lost start request is replayed exactly');
  assert.deepEqual(calls[2].body, { operationId: 'op-edit-1', revision: 1, recipientEmail: state.recipientEmail.trim(),
    subject: state.subject.trim(), body: state.body.trim(), attachmentMediaIds: [] });

  const saved = { ...state, ...ack };
  const input = { sendRequestId: 'sr-1', draftId: 'draft-1', workOrderId: 'wo-1', contractorId: 'ctr-1',
    revision: 2, confirmed: true as const, recipientEmail: saved.recipientEmail.trim(), subject: saved.subject.trim(),
    body: saved.body.trim(), attachmentMediaIds: [] };
  store.setItem(key, JSON.stringify({ ...saved, status: 'draft' }));
  await assert.rejects(mail.send(input), /Save the email/, 'a send needs the persisted sending state');
  store.setItem(key, JSON.stringify({ ...saved, body: saved.body + ' Edited.', status: 'sending', pendingSendRequestId: 'sr-1' }));
  await assert.rejects(mail.send(input), /Save the email/, 'unsaved edits never go out');
  store.setItem(key, JSON.stringify({ ...saved, status: 'sending', pendingSendRequestId: 'sr-1' }));
  assert.equal(sendPayloadFingerprint({ ...saved, status: 'sending' }), sendPayloadFingerprint(saved));
  assert.equal((await mail.send(input)).messageId, 'msg-1');
  const sent = calls.at(-1)!;
  assert.equal(sent.url, origin + '/v1/mail/drafts/draft-1/send');
  assert.deepEqual((sent.body as { preview: unknown }).preview, { workOrderId: 'wo-1', contractorId: 'ctr-1',
    recipientEmail: input.recipientEmail, subject: input.subject, body: input.body, attachmentMediaIds: [] });
});

test('AI drafting requires the saved revision and never applies text on the server', async t => {
  const store = settings();
  const mail = emailApi(store, 'mail:ai', () => 'op-x');
  const request = { draftId: 'draft-1', workOrderId: 'wo-1', inspectionId: 'insp-1', contractorId: 'ctr-1',
    revision: 2, explicitRequest: true as const, applyToDraft: false as const, unitLabel: 'Unit', lines: [], mediaIds: [] };
  const network = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.deepEqual(JSON.parse(String(init.body)), { revision: 2, explicitRequest: true, applyToDraft: false, unitLabel: 'Unit' });
    return Response.json({ status: 'ready', draftId: 'draft-1', revision: 3, applied: false });
  });
  await assert.rejects(mail.suggest(request), /Save the email/);
  const state = createInitialEmailDraft({ workOrder, contractor });
  store.setItem('mail:ai:writes', JSON.stringify({ saved: record(state, 2), fingerprint: 'stale' }));
  await assert.rejects(mail.suggest({ ...request, revision: 1 }), /Save the email/);
  assert.equal(network.mock.callCount(), 0);
  assert.equal((await mail.suggest(request)).revision, 3);
  const journal = JSON.parse(store.getItem('mail:ai:writes')!);
  assert.equal(journal.saved.revision, 3);
  assert.equal(journal.fingerprint, undefined, 'any later send needs a fresh save');
});

test('rejected email edits clear pending journal so corrected drafts can save, and CRLF sends cleanly', async t => {
  const store = settings();
  const key = 'mail:fix';
  let ids = 0;
  const mail = emailApi(store, key, () => 'op-fix-' + ++ids);
  const base = createInitialEmailDraft({ workOrder, contractor, unitLabel: 'Maple Court · 210' });
  const bad = { ...base, recipientEmail: 'bad-address', body: 'Line 1\r\nPlease send an itemized cost estimate.' };
  const good = { ...bad, recipientEmail: 'trim@example.invalid' };
  let puts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (url.endsWith('/v1/mail/drafts') && init.method === 'POST') {
      return Response.json({ ...record(base, 1), body: 'Server template' });
    }
    if (url.endsWith('/v1/mail/drafts/draft-1') && init.method === 'PUT') {
      puts++;
      if (body.recipientEmail === 'bad-address') {
        return Response.json({ error: 'Invalid recipient' }, { status: 422 });
      }
      return Response.json({ ...record(good, 2), body: body.body });
    }
    if (url.endsWith('/v1/mail/drafts/draft-1/send')) {
      assert.equal(body.preview.body, 'Line 1\nPlease send an itemized cost estimate.');
      return Response.json({ deliveryState: 'sent', sendRequestId: body.sendRequestId, draftId: 'draft-1',
        messageId: 'msg-2', threadId: 'thread-1', providerMessageId: 'provider-2', sentAt: '2026-12-30T04:05:00Z' });
    }
    throw new Error('unexpected ' + url);
  });

  await assert.rejects(mail.save(bad, 'op-bad'), /ratings|evidence|process|Check/);
  assert.equal(JSON.parse(store.getItem(key + ':writes')!).pending, undefined, '422 clears pending op');
  const ack = await mail.save(good, 'op-good');
  assert.equal(ack.revision, 2);
  assert.equal(puts, 2);

  const saved = { ...good, ...ack, status: 'sending' as const, pendingSendRequestId: 'sr-crlf' };
  store.setItem(key, JSON.stringify(saved));
  const receipt = await mail.send({
    sendRequestId: 'sr-crlf', draftId: 'draft-1', workOrderId: 'wo-1', contractorId: 'ctr-1',
    revision: 2, confirmed: true, recipientEmail: saved.recipientEmail.trim(), subject: saved.subject.trim(),
    body: saved.body.trim(), attachmentMediaIds: [],
  });
  assert.equal(receipt.deliveryState, 'sent');
  assert.equal(JSON.parse(store.getItem(key + ':writes')!).saved.status, 'sent');
  await assert.rejects(mail.save(good, 'op-after-send'), /previous delivery/);
});

test('reconcile checks draft identity and marks confirmed delivery sent', async t => {
  const store = settings();
  const key = 'mail:rec';
  const mail = emailApi(store, key, () => 'op-rec');
  const state = createInitialEmailDraft({ workOrder, contractor });
  store.setItem(key + ':writes', JSON.stringify({ saved: record(state, 2) }));
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, origin + '/v1/mail/drafts/draft-1/reconcile');
    assert.deepEqual(JSON.parse(String(init.body)), { sendRequestId: 'sr-9' });
    return Response.json({ deliveryState: 'sent', sendRequestId: 'sr-9', draftId: 'draft-1',
      messageId: 'msg-9', threadId: 'thread-1', providerMessageId: 'prov-9', sentAt: '2026-12-30T04:10:00Z', reconciled: true });
  });
  await assert.rejects(mail.reconcile({ draftId: 'other', workOrderId: 'wo-1', sendRequestId: 'sr-9' }), /saved draft/);
  const result = await mail.reconcile({ draftId: 'draft-1', workOrderId: 'wo-1', sendRequestId: 'sr-9' });
  assert.equal(result.deliveryState, 'sent');
  assert.equal(JSON.parse(store.getItem(key + ':writes')!).saved.status, 'sent');
});

test('workApi thread validates thread identity and structure', async t => {
  let payload: Record<string, unknown> = {
    threadId: 'thread-1', unitId: 'maple-210', workOrderId: 'wo-1', status: 'Awaiting estimate',
    revision: 1, contractorName: 'Fix Co', unitLabel: 'Maple Court · 210', subject: 'Quote',
    editable: true, messages: [], lines: [],
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload));
  assert.equal((await workApi.thread('thread-1', 'maple-210')).threadId, 'thread-1');
  payload = { ...payload, unitId: 'other-unit' };
  await assert.rejects(workApi.thread('thread-1', 'maple-210'), /Unexpected thread/);
});

test('work session unwraps history and read IDs and uses the server message and estimate routes', async t => {
  const root = '/v1/replies/threads/thread%3A1';
  const message = root + '/messages/reply%3A2';
  const estimate = { operationId: 'save-1', revision: 3, edits: [{ itemId: '5', amountCents: 0 }] };
  const requests: [string, string, unknown, unknown][] = [
    ['GET', '/v1/tasks/history?after=8&limit=100', null, { events: [{ cursor: 9 }] }],
    ['GET', '/v1/replies/read-ids', null, { replyIds: ['reply:2'] }],
    ['GET', root, null, { threadId: 'thread:1', unitId: 'unit', messages: [], lines: [] }],
    ['POST', message + '/read', {}, { threadId: 'thread:1', replyId: 'reply:2', unread: false }],
    ['POST', message + '/analyze', {}, { replyId: 'reply:2', suggestions: [], separate: [] }],
    ['POST', root + '/estimates', estimate, { revision: 4 }],
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const [method, path, body, response] = requests.shift()!;
    assert.equal(url, origin + path);
    assert.equal(init.method, method);
    assert.deepEqual(init.body ? JSON.parse(String(init.body)) : null, body);
    return Response.json(response);
  });
  assert.deepEqual(await workApi.history(8), [{ cursor: 9 }]);
  assert.deepEqual(await workApi.readReplyIds(), ['reply:2']);
  await workApi.thread('thread:1', 'unit');
  await workApi.acknowledge('thread:1', 'reply:2');
  assert.equal((await workApi.analyze('thread:1', 'reply:2')).replyId, 'reply:2');
  assert.equal((await workApi.save('thread:1', estimate)).revision, 4);
  assert.equal(requests.length, 0);
});

test('bad envelopes or unrelated receipts never silently advance work state', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ replyId: 'other', unread: false }));
  await assert.rejects(workApi.history(0), /history/);
  await assert.rejects(workApi.readReplyIds(), /read receipts/);
  await assert.rejects(workApi.acknowledge('thread', 'reply'), /Unconfirmed/);
});

test('Excel links stay on the configured API and omit superseded monthly exports', async t => {
  const file = { outputKey: 'monthly-2026-12-r2.xlsx', filename: 'monthly-rollup-2026-12-r2.xlsx',
    downloadPath: '/v1/exports/artifacts/monthly-2026-12-r2.xlsx', superseded: false };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, origin + '/v1/exports/artifacts');
    return Response.json({ artifacts: [{ ...file, superseded: true }, file] });
  });
  assert.deepEqual(await excelDownloads(), [{ filename: file.filename, url: origin + file.downloadPath }]);
  file.downloadPath = 'https://other.invalid/download.xlsx';
  await assert.rejects(excelDownloads(), /Invalid workbook/);
});
