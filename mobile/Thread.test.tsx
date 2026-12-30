import React from 'react';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { EstimateAnalysis, ReplyThread, ThreadProps } from './Thread';

// Use the installed web adapter for React rendering without loading native bindings in Node.
const { renderToStaticMarkup } = require('react-dom/server');
const web = require.resolve('react-native-web');
require(web);
const native = require.resolve('react-native');
const previous = require.cache[native];
require.cache[native] = require.cache[web];
const { default: Thread, parseCents, reviewedEdits, matchesReply }: typeof import('./Thread') = require('./Thread');
if (previous) require.cache[native] = previous;
else delete require.cache[native];

const message = {
  messageId: 'reply-1', subject: 'Estimate', body: 'Trim: CAD $31.01\nTotal: CAD 60\n<b>plain text</b>',
  direction: 'inbound' as const, sentAt: '2026-12-29T12:00:00Z', unread: true,
};
const thread: ReplyThread = {
  threadId: 'thread-1', unitId: 'unit', workOrderId: 'order', unitLabel: 'North 210', contractorName: 'Workshop',
  status: 'Estimate received', editable: true, revision: 3, subject: 'Request',
  messages: [{ ...message, messageId: 'sent', direction: 'outbound', body: 'Request', unread: false }, message],
  lines: [
    { itemId: '18', room: 'Hall', name: 'Trim', estimateCents: 2222 },
    { itemId: '4', room: 'Kitchen', name: 'Tap', estimateCents: null },
  ],
};
const analysis: EstimateAnalysis = {
  threadId: 'thread-1', replyId: 'reply-1', revision: 3,
  suggestions: [{ itemId: '18', amountCents: 3101, excerpt: 'Trim: CAD $31.01' }],
  separate: [{ kind: 'unallocated', amountCents: 6000, excerpt: 'Total: CAD 60' }],
};

test('CAD entry keeps blank, zero and invalid amounts distinct without float rounding', () => {
  for (const [input, expected] of [
    ['', null], ['  ', null], ['00', 0], ['0.01', 1], ['1.1', 110], ['123.45', 12345],
    ['90071992547409.91', Number.MAX_SAFE_INTEGER],
  ] as const) assert.equal(parseCents(input), expected);
  for (const bad of ['-1', '0.001', 'CAD 30', '3e2', '1,2', 'NaN', '90071992547409.92']) {
    assert.equal(parseCents(bad), undefined);
  }
});

test('review patches only changed items and separates accepted and manual values', () => {
  assert.deepEqual(reviewedEdits(thread.lines, new Map()), []);
  const drafts = new Map([['18', { text: '31.01', replyId: 'reply-1' }], ['4', { text: '0' }]]);
  assert.deepEqual(reviewedEdits(thread.lines, drafts), [
    { itemId: '18', amountCents: 3101, replyId: 'reply-1' }, { itemId: '4', amountCents: 0 },
  ]);
  drafts.set('18', { text: '' });
  drafts.set('4', { text: '' });
  assert.deepEqual(reviewedEdits(thread.lines, drafts), [{ itemId: '18', amountCents: null }]);
  drafts.set('4', { text: '1.234' });
  assert.equal(reviewedEdits(thread.lines, drafts), undefined);
});

test('rejects wrong source, revision, duplicate or unknown item and unsupported evidence', () => {
  assert.ok(matchesReply(thread, message, analysis));
  const proposal = analysis.suggestions[0];
  for (const bad of [
    { revision: 2 }, { replyId: 'sent' }, { threadId: 'another' }, { suggestions: [proposal, proposal] },
    { suggestions: [{ ...proposal, itemId: 'other' }] }, { suggestions: [{ ...proposal, amountCents: -3 }] },
    { separate: [{ ...analysis.separate[0], excerpt: 'Invented total' }] },
    { suggestions: [{ ...proposal, excerpt: 'Trim: CAD $31' }] },
  ]) assert.equal(matchesReply(thread, message, { ...analysis, ...bad }), false);
  assert.equal(matchesReply(thread, { ...message, direction: 'outbound' }, analysis), false);
  assert.equal(thread.lines[0].estimateCents, 2222);
});

test('renders the linked reply as text and gates analysis offline or on sent mail', () => {
  const unexpected = (): never => assert.fail('No actions during render');
  const props: ThreadProps = {
    thread, online: false, initialReplyId: message.messageId, newOperationId: unexpected,
    onAnalyze: unexpected, onBack: unexpected, onSave: unexpected,
  };
  const html = renderToStaticMarkup(<Thread {...props} />);
  assert.match(html, /North 210/);
  assert.match(html, /&lt;b&gt;plain text&lt;\/b&gt;/);
  assert.match(html, /Offline/);
  assert.match(html, /aria-disabled="true"/);
  assert.equal((html.match(/aria-label="Analyze estimate"/g) ?? []).length, 1);
  const online = renderToStaticMarkup(<Thread {...props} online />);
  assert.doesNotMatch(online, /aria-disabled="true"/);
  assert.match(online, /UNREAD/);
});
