import React from 'react';
import { FlatList, Pressable, Text, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Portfolio, Unit, shortDate } from './data';
import { InboxSection, inboxEntries, inboxSections } from './work';
import { ink, muted, teal, ui } from './theme';

type Props = {
  portfolio: Portfolio;
  section: InboxSection;
  selectSection: (section: InboxSection) => void;
  open: (unit: Unit) => void;
};

export default function Inbox({ portfolio, section, selectSection, open }: Props) {
  const { units, contractors, asOf } = portfolio;
  const entries = inboxEntries(units, asOf, section);
  return <>
    <View style={[ui.row, { paddingHorizontal: 18, paddingBottom: 14, flexWrap: 'wrap' }]}>
      {inboxSections.map(name =>
        <Pressable key={name} accessibilityRole="tab" accessibilityState={{ selected: section === name }}
          style={[ui.pill, section === name && { backgroundColor: teal }]}
          onPress={() => selectSection(name)}>
          <Text style={{ color: section === name ? 'white' : ink, fontWeight: '600' }}>{name}</Text>
        </Pressable>)}
    </View>
    <FlatList key={section} data={entries} contentContainerStyle={ui.list}
      keyExtractor={({ task }) => task.taskId}
      ListEmptyComponent={<Text style={ui.caption}>No updates in this section.</Text>}
      renderItem={({ item: { unit, task } }) => {
        const sender = contractors.find(c => c.contractorId === task.quote?.contractorId);
        const title = sender?.name ?? (task.status === 'Open' ? task.kind : task.status);
        const due = task.due === asOf ? 'Due today' : task.due ? 'Due ' + shortDate(task.due) : 'No due date';
        return <Pressable accessibilityRole="button" onPress={() => open(unit)} style={ui.card}>
          <View style={ui.between}>
            <Text style={[ui.kicker, { flex: 1 }]}>{title.toUpperCase()}</Text>
            <Feather name="chevron-right" size={18} color={muted} />
          </View>
          <Text style={ui.heading}>{unit.building} · {unit.unit}</Text>
          <Text style={ui.body}>{task.quote?.reply ?? task.description}</Text>
          <Text style={ui.caption}>{task.quote ? task.description : due}</Text>
        </Pressable>;
      }} />
  </>;
}
