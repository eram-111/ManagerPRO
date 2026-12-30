import React, { useLayoutEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { ink, line, teal, ui } from './theme';
import { waitForResponse } from './requestTimeout';
export { waitForResponse } from './requestTimeout';

type Message = {
  messageId: string;
  direction: 'inbound' | 'outbound';
  subject: string;
  body: string;
  sentAt: string;
  unread: boolean;
};
type Line = { itemId: string; room: string; name: string; estimateCents: number | null };
export type EstimateReceipt = {
  threadId: string;
  unitId: string;
  workOrderId: string;
  status: string;
  revision: number;
  lines: Line[];
};
export type ReplyThread = EstimateReceipt & {
  contractorName: string;
  unitLabel: string;
  subject: string;
  editable: boolean;
  messages: Message[];
};
type Evidence = { amountCents: number; excerpt: string };
export type EstimateAnalysis = {
  threadId: string;
  replyId: string;
  revision: number;
  suggestions: (Evidence & { itemId: string })[];
  separate: (Evidence & { kind: 'tax' | 'unallocated' })[];
};
export type EstimateRequest = {
  operationId: string;
  revision: number;
  edits: { itemId: string; amountCents: number | null; replyId?: string }[];
};
export type ThreadProps = {
  thread: ReplyThread;
  initialReplyId?: string;
  online: boolean;
  onBack: () => void;
  onAnalyze: (threadId: string, replyId: string) => Promise<EstimateAnalysis>;
  onSave: (threadId: string, request: EstimateRequest) => Promise<EstimateReceipt>;
  newOperationId: () => string;
};
type Draft = { text: string; replyId?: string };
type Drafts = Map<string, Draft>;

export function parseCents(text: string): number | null | undefined {
  const value = text.trim();
  if (!value) return null;
  if (!/^\d{1,14}(?:\.\d{1,2})?$/.test(value)) return undefined;
  const [dollars, fraction = ''] = value.split('.');
  const cents = Number(dollars + fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : undefined;
}

function decimal(cents: number | null) {
  if (cents === null) return '';
  return Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');
}

export function reviewedEdits(lines: Line[], drafts: Drafts): EstimateRequest['edits'] | undefined {
  const edits: EstimateRequest['edits'] = [];
  for (const { itemId, estimateCents } of lines) {
    const draft = drafts.get(itemId);
    if (!draft) continue;
    const amountCents = parseCents(draft.text);
    if (amountCents === undefined) return undefined;
    if (amountCents !== estimateCents) {
      edits.push(draft.replyId ? { itemId, amountCents, replyId: draft.replyId } : { itemId, amountCents });
    }
  }
  return edits;
}

export function matchesReceipt(order: EstimateReceipt, edits: EstimateRequest['edits'], result: EstimateReceipt) {
  if (result.threadId !== order.threadId || result.workOrderId !== order.workOrderId ||
      result.unitId !== order.unitId || result.revision !== order.revision + 1 ||
      !Array.isArray(result.lines) || result.lines.length !== order.lines.length) return false;
  const expected = new Map(order.lines.map(line => [line.itemId, line.estimateCents]));
  for (const edit of edits) {
    if (!expected.has(edit.itemId)) return false;
    expected.set(edit.itemId, edit.amountCents);
  }
  const received = new Map(result.lines.map(line => [line.itemId, line]));
  const quoted = [...expected.values()].some(amount => amount !== null);
  const status = order.status === 'Awaiting estimate' && quoted ? 'Estimate received' : order.status;
  return result.status === status && order.lines.every(({ itemId, room, name }) => {
    const line = received.get(itemId);
    return line?.room === room && line.name === name && line.estimateCents === expected.get(itemId);
  });
}

// Independently check the amount shown on the action against the exact price
// in the excerpt. The server also rechecks the item and source on acceptance.
const numeric = String.raw`(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,14})(?:\.[0-9]{1,2})?`;
const price = String.raw`(?:(?:CAD(?:\s*\$)?|CA?\$)\s*(${numeric})|\$?(${numeric})\s*CAD)`;
const leadingPrice = new RegExp(String.raw`^(?:estimated?\s+)?${price}\s+for\s+`, 'i');
const trailingPrice = new RegExp(String.raw`(?:^|[:–—\s])${price}\.?$`, 'i');

function quotedItem(order: EstimateReceipt, excerpt: string, itemId: string) {
  const text = excerpt.trim();
  const leading = leadingPrice.exec(text);
  const trailing = trailingPrice.exec(text);
  const label = (leading ? text.slice(leading[0].length).replace(/\.$/, '')
    : text.slice(0, trailing?.index)).trim().replace(/(?:[:–—]| -)$/, '').trim();
  if (!label || /^(?:total|subtotal|grand total|tax|[hgpq]st|lump[ -]sum|both|all work)$/i.test(label)) return false;
  const names = order.lines.filter(line =>
    [line.name, ...[' — ', ' - ', ' '].map(sep => line.room + sep + line.name)]
      .some(name => name.toLowerCase() === label.toLowerCase()));
  const explicit = /^item\s+#?(.+)$/i.exec(label);
  if (explicit) {
    const ordinal = order.lines.findIndex((_, i) => String(i + 1) === explicit[1]);
    return itemId === explicit[1] && (ordinal < 0 || order.lines[ordinal].itemId === itemId) &&
      names.every(line => line.itemId === itemId);
  }
  return names.length === 1 && names[0].itemId === itemId;
}

function quotedCents(excerpt: string) {
  const text = excerpt.trim();
  const match = leadingPrice.exec(text) ?? trailingPrice.exec(text);
  if (!match) return undefined;
  return parseCents((match[1] ?? match[2]).replace(/,/g, ''));
}

export function matchesReply(order: EstimateReceipt, message: Message, result: EstimateAnalysis) {
  if (result.threadId !== order.threadId || result.revision !== order.revision ||
      message.direction !== 'inbound' || result.replyId !== message.messageId ||
      !Array.isArray(result.suggestions) || !Array.isArray(result.separate)) return false;
  const items = new Set(order.lines.map(l => l.itemId));
  const excerpts = new Set(message.body.split(/[\r\n\u0085\u2028\u2029]/));
  return result.suggestions.every(s => items.delete(s.itemId) && quotedItem(order, s.excerpt, s.itemId)) &&
    result.separate.every(s => s.kind === 'tax' || s.kind === 'unallocated') &&
    [...result.suggestions, ...result.separate].every(s =>
      Number.isSafeInteger(s.amountCents) && s.amountCents >= 0 && excerpts.has(s.excerpt) &&
      quotedCents(s.excerpt) === s.amountCents);
}

function Button({ title, label, onPress, disabled, primary }: {
  title: string; label?: string; onPress: () => void; disabled?: boolean; primary?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label ?? title}
    accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [styles.button, primary && { backgroundColor: teal },
      (pressed || disabled) && { opacity: 0.55 }]}>
    <Text style={{ color: primary ? 'white' : teal, fontWeight: '600' }}>{title}</Text>
  </Pressable>;
}

// A different conversation remounts all editor state, including in-flight requests.
export default function Thread(props: ThreadProps) {
  const { unitId, workOrderId, threadId } = props.thread;
  return <Conversation key={JSON.stringify([unitId, workOrderId, threadId])} {...props} />;
}

function Conversation({ thread, initialReplyId, online, onAnalyze, onSave, newOperationId, onBack }: ThreadProps) {
  const [saved, setSaved] = useState<EstimateReceipt>();
  const order = saved && saved.revision > thread.revision ? saved : thread;
  const current = useRef(order);
  useLayoutEffect(() => { current.current = order; }, [order]);
  const [reviewing, setReviewing] = useState(false);
  const [editor, setEditor] = useState<{ drafts: Drafts; revision: number }>({ drafts: new Map(), revision: order.revision });
  const { drafts } = editor;
  const [analysis, setAnalysis] = useState<EstimateAnalysis>();
  const [pending, setPending] = useState<'analyze' | 'save'>();
  const [error, setError] = useState('');
  const [discarding, setDiscarding] = useState(false);
  const lock = useRef(false);
  const retry = useRef<EstimateRequest | null>(null);
  const edits = reviewedEdits(order.lines, drafts);
  const dirty = edits === undefined || edits.length > 0;
  const conflict = drafts.size > 0 && editor.revision !== order.revision;
  const editable = thread.editable && !conflict && !pending;
  const proposals = analysis?.revision === order.revision ? analysis : undefined;
  const messages = [...thread.messages].reverse();
  const target = messages.findIndex(m => m.messageId === initialReplyId);
  if (target > 0) messages.unshift(...messages.splice(target, 1));

  function change(itemId: string, draft: Draft) {
    if (lock.current || !editable) return;
    retry.current = null;
    const savedAmount = order.lines.find(line => line.itemId === itemId)?.estimateCents;
    setEditor(previous => {
      const next = new Map(previous.drafts);
      if (decimal(savedAmount ?? null) === draft.text) next.delete(itemId);
      else next.set(itemId, draft);
      return { drafts: next, revision: order.revision };
    });
    setDiscarding(false);
    setError('');
  }

  async function analyze(message: Message) {
    if (lock.current || !online || message.direction !== 'inbound') return;
    lock.current = true;
    setPending('analyze');
    setError('');
    setAnalysis(undefined);
    try {
      const result = await waitForResponse(onAnalyze(order.threadId, message.messageId));
      if (!matchesReply(current.current, message, result)) throw new Error();
      setAnalysis(result);
      setReviewing(true);
    } catch {
      setError('Could not verify this estimate. Try again or enter costs manually.');
    } finally {
      lock.current = false;
      setPending(undefined);
    }
  }

  async function save() {
    if (lock.current || !online || !editable || !edits?.length) return;
    lock.current = true;
    setPending('save');
    setError('');
    try {
      retry.current ??= { operationId: newOperationId(), revision: order.revision, edits };
      const result = await waitForResponse(onSave(order.threadId, retry.current));
      if (!matchesReceipt(order, edits, result)) throw new Error();
      if (current.current.revision > result.revision ||
          (current.current.revision === result.revision && !matchesReceipt(order, edits, current.current))) {
        setError('A newer order arrived during the save. Review the latest prices before discarding edits.');
        return;
      }
      setSaved(result);
      setAnalysis(undefined);
      clearDrafts();
    } catch {
      setError('Save unconfirmed. Your edits are here. Retry or refresh the order to check its revision.');
    } finally {
      lock.current = false;
      setPending(undefined);
    }
  }

  function clearDrafts() {
    retry.current = null;
    setEditor({ drafts: new Map(), revision: order.revision });
    setDiscarding(false);
    setError('');
  }

  return <View style={ui.screen}>
    <View style={ui.header}>
      <View style={ui.between}>
        <Button title="Back" disabled={!!pending} onPress={() => dirty ? setDiscarding(true) : onBack()} />
        <Text style={ui.caption}>{online ? 'Online' : 'Offline'} · {dirty ? 'Unsaved edits' : 'Saved'}</Text>
      </View>
      <Text style={ui.kicker}>{thread.unitLabel}</Text>
      <Text style={ui.heading}>{thread.contractorName}</Text>
      <Text style={ui.caption}>{order.status}</Text>
      <View style={ui.row}>
        <Button title="Messages" primary={!reviewing} onPress={() => setReviewing(false)} disabled={!!pending} />
        <Button title="Estimates" primary={reviewing} onPress={() => setReviewing(true)} disabled={!!pending} />
      </View>
    </View>
    {discarding && <View style={ui.card}>
      <Text style={ui.body}>Discard unsaved estimates?</Text>
      <View style={ui.row}>
        <Button title="Keep editing" onPress={() => setDiscarding(false)} />
        <Button title="Discard" onPress={() => { clearDrafts(); onBack(); }} />
      </View>
    </View>}
    {!!error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
    {!online && <Text style={styles.notice}>{thread.editable ? 'You can edit here. Reconnect to analyze or save.' : 'Reconnect to analyze replies.'}</Text>}
    {reviewing ? <>
      <ScrollView key="estimates" contentContainerStyle={ui.list} keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets>
        <Text style={ui.heading}>Item estimates · CAD</Text>
        {!thread.editable ? <Text style={ui.body}>This order is read only.</Text> :
          <Text style={ui.caption}>Review each cost before saving. Leave blank for no quote. Enter 0 for work at no charge.</Text>}
        {conflict && <View style={ui.card}>
          <Text style={ui.body}>The order changed. Compare your edits with the latest saved costs below.</Text>
          <Button title="Discard edits and reload" onPress={clearDrafts} />
        </View>}
        {proposals && <View style={ui.card}>
          <Text style={ui.kicker}>FROM REPLY</Text>
          <Text style={ui.body}>{proposals.suggestions.length
            ? 'Check each suggestion against the quoted text. Your prices stay unchanged until you choose a value.'
            : 'No unique item prices found in CAD. Enter costs manually.'}</Text>
          {proposals.separate.map((entry, index) => <View key={index}>
            <Text style={ui.heading}>{entry.kind === 'tax' ? 'Tax' : 'Unallocated'} · ${decimal(entry.amountCents)}</Text>
            <Text selectable style={ui.caption}>{entry.excerpt}</Text>
          </View>)}
          {!!proposals.separate.length && <Text style={ui.caption}>Taxes and totals stay separate from item prices.</Text>}
        </View>}
        {order.lines.map(item => {
          const { itemId, room, name, estimateCents } = item;
          const offer = proposals?.suggestions.find(s => s.itemId === itemId);
          const value = drafts.get(itemId)?.text ?? decimal(estimateCents);
          const label = room + ' · ' + name;
          return <View key={itemId} style={ui.card}>
            <Text style={ui.heading}>{label}</Text>
            <Text style={ui.caption}>Saved · {estimateCents === null ? 'No quote' : '$' + decimal(estimateCents)}</Text>
            {offer && proposals && <>
              <Text selectable style={ui.body}>{offer.excerpt}</Text>
              <Button title={'Use $' + decimal(offer.amountCents)} label={'Use $' + decimal(offer.amountCents) + ' for ' + label}
                disabled={!editable} onPress={() => change(itemId, { text: decimal(offer.amountCents), replyId: proposals.replyId })} />
            </>}
            <TextInput style={[ui.field, styles.input]} accessibilityLabel={label + ' cost in CAD'}
              editable={!!editable} keyboardType="decimal-pad" placeholder="No quote" value={value}
              onChangeText={text => change(itemId, { text })} />
            {parseCents(value) === undefined && <Text style={styles.error}>Use a CAD amount such as 45.50.</Text>}
          </View>;
        })}
      </ScrollView>
      <View style={styles.footer}>
        <Button title={pending === 'save' ? 'Saving…' : 'Save estimates'} primary
          disabled={!online || !editable || !edits?.length || discarding} onPress={save} />
      </View>
    </> : <ScrollView key="messages" contentContainerStyle={ui.list}>
      {!messages.length && <Text style={ui.caption}>No messages yet.</Text>}
      {messages.map(message => <View key={message.messageId}
        style={[ui.card, message.messageId === initialReplyId && { borderColor: teal }]}>
        <Text style={ui.kicker}>{message.direction === 'inbound' ? 'CONTRACTOR' : 'YOU'}{message.unread ? ' · UNREAD' : ''}</Text>
        <Text style={ui.caption}>{new Date(message.sentAt).toLocaleString()}</Text>
        <Text style={ui.heading}>{message.subject || thread.subject}</Text>
        <Text selectable style={ui.body}>{message.body}</Text>
        {message.direction === 'inbound' && <Button title={pending === 'analyze' ? 'Analyzing…' : 'Analyze estimate'}
          onPress={() => analyze(message)} disabled={!online || !!pending || discarding} primary />}
      </View>)}
    </ScrollView>}
  </View>;
}

const styles = StyleSheet.create({
  button: { ...ui.pill, minHeight: 44, justifyContent: 'center', alignItems: 'center', flexShrink: 1 },
  input: { minHeight: 48, fontSize: 18, color: ink },
  notice: { ...ui.caption, paddingHorizontal: 20, paddingBottom: 10 },
  error: { ...ui.caption, paddingHorizontal: 20, paddingBottom: 10, color: '#99301f' },
  footer: { padding: 16, borderTopWidth: 1, borderColor: line, backgroundColor: 'white' },
});
