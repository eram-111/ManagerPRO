import React from 'react';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import snapshot from '../shared/portfolio.json';
import { liveWork, type Reply } from './work';

// Render via the installed web adapter. The decorative chevron needs no native font loader.
const { renderToStaticMarkup } = require('react-dom/server');
const native = require.resolve('react-native');
const icon = require.resolve('@expo/vector-icons/Feather');
const previous = [require.cache[native], require.cache[icon]];
const web = require.resolve('react-native-web');
require(web);
require.cache[native] = require.cache[web];
require.cache[icon] = { ...module, exports: () => null };
const Inbox: typeof import('./Inbox').default = require('./Inbox').default;
[native, icon].forEach((id, i) => {
  if (previous[i]) require.cache[id] = previous[i];
  else delete require.cache[id];
});

const unit = snapshot.units[0];
const reply: Reply = {
  replyId: 'one', threadId: 'thread', taskId: null, contractorId: null, unitId: unit.unitId,
  subject: 'Estimate', body: '<b>Plain text</b>', direction: 'inbound', receivedAt: '2026-12-14T12:00Z',
  unread: true, deleted: false,
};
const { portfolio } = liveWork({ ...snapshot, units: [unit] }, [],
  [reply, { ...reply, replyId: 'two', unread: false }], [],
  { now: new Date('2026-12-15T18:00Z'), timeZone: () => 'America/Toronto', reminderTime: '10:00' });

test('Inbox shows independent unread counts and renders inbound content as text', () => {
  const html = renderToStaticMarkup(<Inbox portfolio={portfolio} section="Replies"
    selectSection={() => {}} open={() => {}} />);
  assert.match(html, /Moves, 2 unread/);
  assert.match(html, /Replies, 1 unread/);
  assert.match(html, /UNREAD · ESTIMATE/);
  assert.match(html, /&lt;b&gt;Plain text&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>Plain text/);
});

test('only the pressed unread reply is acknowledged and moves open their unit', () => {
  const calls: string[] = [];
  function press(section: 'Moves' | 'Replies', index: number) {
    const screen = Inbox({ portfolio, section, selectSection: () => {},
      open: u => calls.push(u.unitId), openThread: (id, initial) => calls.push(id + '/' + initial),
      markRead: entry => calls.push('read:' + entry.id) });
    const list = screen.props.children[1].props;
    list.renderItem({ item: list.data[index] }).props.onPress();
  }
  press('Replies', 0);
  press('Replies', 1);
  assert.deepEqual(calls, ['thread/one', 'read:reply:one', 'thread/two']);
  press('Moves', 0);
  assert.equal(calls[3], unit.unitId);
  assert.match(calls[4], /^read:move:/);
});
