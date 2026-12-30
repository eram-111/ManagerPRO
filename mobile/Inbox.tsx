import React from 'react';
import { FlatList, Pressable, Text, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Portfolio, Unit, shortDate } from './data';
import { InboxEntry, InboxSection, inboxEntries, inboxSections, isSample } from './work';
import { ink, muted, teal, ui } from './theme';

type Props = {
  portfolio: Portfolio;
  section: InboxSection;
  selectSection: (section: InboxSection) => void;
  open: (unit: Unit) => void;
  openThread?: (threadId: string, initialReplyId: string, unit: Unit) => void;
  markRead?: (entry: InboxEntry) => void;
};

export default function Inbox({ portfolio, section, selectSection, open, openThread, markRead }: Props) {
  const { units, contractors, asOf } = portfolio;
  const groups = inboxSections.map(name => {
    const entries = inboxEntries(units, asOf, name);
    return { name, entries, unread: entries.filter(entry => entry.unread).length };
  });
  const entries = groups.find(group => group.name === section)!.entries;

  function activate(entry: InboxEntry) {
    const { reply, unit } = entry;
    if (reply?.threadId && !isSample(reply) && openThread) {
      openThread(reply.threadId, reply.replyId, unit);
    } else {
      open(unit);
    }
    if (entry.unread) markRead?.(entry);
  }

  return <>
    <View style={[ui.row, { paddingHorizontal: 18, paddingBottom: 14, flexWrap: 'wrap' }]}>
      {groups.map(({ name, unread }) =>
        <Pressable key={name} accessibilityRole="tab" accessibilityState={{ selected: section === name }}
          accessibilityLabel={unread ? name + ', ' + unread + ' unread' : name}
          style={[ui.pill, { minHeight: 44, justifyContent: 'center' }, section === name && { backgroundColor: teal }]}
          onPress={() => selectSection(name)}>
          <Text style={{ color: section === name ? 'white' : ink, fontWeight: '600' }}>
            {name}{unread ? ' (' + unread + ')' : ''}
          </Text>
        </Pressable>)}
    </View>
    <FlatList key={section} data={entries} contentContainerStyle={ui.list}
      keyExtractor={entry => entry.id}
      ListEmptyComponent={<Text style={ui.caption}>No updates in this section.</Text>}
      renderItem={({ item }) => {
        const { unit, task, reply, at, unread } = item;
        const sender = contractors.find(c => c.contractorId === (reply?.contractorId ?? task.quote?.contractorId));
        const title = sender?.name ?? item.title ?? (task.status === 'Open' ? task.kind : task.status);
        const due = task.due === (unit.localDay ?? asOf) ? 'Due today'
          : task.due ? 'Due ' + shortDate(task.due) : 'No due date';
        const date = at && new Date(at).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' });
        const caption = reply ? [reply.subject !== title && reply.subject, date].filter(Boolean).join(' · ')
          : task.quote ? task.description : section === 'Work updates' && date ? date : due;
        return <Pressable accessibilityRole="button" onPress={() => activate(item)}
          style={[ui.card, unread && { borderColor: teal }]}>
          <View style={ui.between}>
            <Text style={[ui.kicker, { flex: 1 }]}>{unread ? 'UNREAD · ' : ''}{title.toUpperCase()}</Text>
            <Feather name="chevron-right" size={18} color={muted} />
          </View>
          <Text style={ui.heading}>{unit.building} · {unit.unit}</Text>
          <Text style={ui.body} numberOfLines={reply ? 4 : undefined}>{reply?.body ?? task.quote?.reply ?? task.description}</Text>
          <Text style={ui.caption}>{caption}</Text>
        </Pressable>;
      }} />
  </>;
}
