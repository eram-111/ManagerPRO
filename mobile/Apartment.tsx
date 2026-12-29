import React, { useEffect, useState } from 'react';
import { BackHandler, Pressable, ScrollView, Text, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Item, Unit, read, sampleItems } from './data';
import { line, teal, ui } from './theme';

export default function Apartment({ unit, back }: { unit: Unit; back: () => void }) {
  const [items, setItems] = useState<Item[] | undefined>(() => sampleItems(unit.unitId));
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState('');

  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => { back(); return true; });
    return () => listener.remove();
  }, [back]);

  useEffect(() => {
    let active = true;
    read<{ items: Item[] }>('/units/' + encodeURIComponent(unit.unitId))
      .then(data => { if (active) setItems(data.items); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [unit.unitId]);

  const rooms = [...new Set(items?.map(item => item.room))];
  return <>
    <View style={ui.header}>
      <Pressable accessibilityRole="button" onPress={back} style={[ui.row, { minHeight: 42 }]}>
        <Feather name="arrow-left" size={19} color={teal} />
        <Text style={[ui.heading, { color: teal }]}>Back</Text>
      </Pressable>
      <Text style={ui.kicker}>{unit.building.toUpperCase()}</Text>
      <Text style={ui.title}>Unit {unit.unit}</Text>
    </View>
    <ScrollView contentContainerStyle={ui.list}>
      <View style={ui.card}>
        <Text style={ui.heading}>{unit.stage}</Text>
        <Text style={ui.body}>Move-in   {unit.moveInDate}</Text>
        <Text style={ui.body}>Move-out   {unit.moveOutDate ?? 'Unscheduled'}</Text>
      </View>
      {unit.tasks.map(task => <View key={task.taskId} style={ui.card}>
        <Text style={ui.kicker}>{task.kind.toUpperCase()} · {task.due ?? 'No due date'}</Text>
        <Text style={ui.heading}>{task.description}</Text>
        <Text style={ui.caption}>{task.status}</Text>
        {task.quote && <Text style={ui.body}>{task.quote.reply}</Text>}
      </View>)}
      <Text style={[ui.heading, { marginTop: 12 }]}>Inspection history</Text>
      {!items && <Text style={ui.caption}>{failed
        ? 'Connect to the demo API for this unit’s room history. Maple Court 210 is included offline.'
        : 'Loading rooms…'}</Text>}
      {items?.length === 0 && <Text style={ui.caption}>No inspection recorded yet.</Text>}
      {rooms.map(room => {
        const open = room === expanded;
        const group = items!.filter(item => item.room === room);
        return <View key={room} style={[ui.card, { paddingVertical: 4 }]}>
          <Pressable style={[ui.between, { minHeight: 50 }]} accessibilityRole="button"
            accessibilityState={{ expanded: open }} onPress={() => setExpanded(open ? '' : room)}>
            <Text style={ui.heading}>{room}</Text>
            <View style={ui.row}>
              <Text style={ui.caption}>{group.length} items</Text>
              <Feather name={open ? 'chevron-up' : 'chevron-down'} size={18} color={teal} />
            </View>
          </Pressable>
          {open && group.map(item => <View key={item.itemId}
            style={{ paddingVertical: 12, gap: 4, borderTopWidth: 1, borderColor: line }}>
            <Text style={ui.heading}>{item.name}</Text>
            <Text style={ui.body}>Move-in · {item.rating ?? 'Not inspected'}{item.rating ? '/5' : ''}</Text>
            <Text style={ui.caption}>{[item.ageAtMoveIn, item.note].filter(Boolean).join(' · ')}</Text>
            {item.moveOut && <>
              <Text style={ui.body}>Move-out · {item.moveOut.rating ?? 'Not inspected'}{item.moveOut.rating ? '/5' : ''}</Text>
              <Text style={ui.caption}>{item.moveOut.note}</Text>
            </>}
          </View>)}
        </View>;
      })}
    </ScrollView>
  </>;
}
