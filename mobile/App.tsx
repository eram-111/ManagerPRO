import React, { useEffect, useState } from 'react';
import { FlatList, Pressable, ScrollView, StatusBar, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import Feather from '@expo/vector-icons/Feather';
import { Portfolio, Task, Unit, bundled, read, shortDate, workQueue } from './data';
import { ink, line, muted, teal, ui } from './theme';
import Apartment from './Apartment';

const tabs = { Home: 'home', Search: 'search', Contractors: 'users', Alerts: 'bell' } as const;
type Tab = keyof typeof tabs;
const headings = { Home: 'Work queue', Search: 'Apartments', Contractors: 'Contractors', Alerts: 'Move dates' };

function UnitCard({ unit, task, open, asOf }: {
  unit: Unit; task?: Task; open: () => void; asOf: string;
}) {
  const urgent = task?.priority === 'Urgent';
  const tone = urgent ? '#af3426' : teal;
  return <Pressable accessibilityRole="button" onPress={open}
    style={({ pressed }) => [ui.card, pressed && { backgroundColor: '#eaf4ef' }]}>
    {task && <View style={ui.between}>
      <Text style={[ui.kicker, { color: tone }]}>
        {urgent ? 'URGENT · ' : ''}{task.kind.toUpperCase()}
      </Text>
      <Text style={ui.caption}>{task.due < asOf ? 'Overdue · ' : ''}{shortDate(task.due)}</Text>
    </View>}
    <View style={ui.between}>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={ui.heading}>{unit.building} · {unit.unit}</Text>
        <Text style={ui.caption}>{task?.description ?? unit.stage}</Text>
      </View>
      <Feather name="chevron-right" size={19} color={muted} />
    </View>
  </Pressable>;
}

function Workspace() {
  const [tab, setTab] = useState<Tab>('Home');
  const [selected, setSelected] = useState<Unit>();
  const [portfolio, setPortfolio] = useState(bundled);
  const [source, setSource] = useState('Sample data');
  const [filter, setFilter] = useState('All');
  const [query, setQuery] = useState('');
  const [tradeQuery, setTradeQuery] = useState('');

  useEffect(() => {
    read<Portfolio>('/portfolio').then(data => {
      if (data.version === 1) {
        setPortfolio(data);
        setSource('Demo API');
      }
    }).catch(() => setSource('Local demo'));
  }, []);

  const { units, contractors, asOf } = portfolio;
  const search = tab === 'Search';
  const directory = tab === 'Contractors';
  const needle = (directory ? tradeQuery : query).toLowerCase().trim();
  const matches = (value: string) => needle.split(/\s+/).every(word => value.toLowerCase().includes(word));
  const results = units.filter(u => matches(u.building + ' ' + u.unit));
  const queue = tab === 'Alerts'
    ? workQueue(units, 'Moves')
    : workQueue(units, filter);

  if (selected) return <Apartment key={selected.unitId} unit={selected} back={() => setSelected(undefined)} />;

  return <>
    <View style={ui.header}>
      <View style={ui.between}>
        <View style={ui.row}>
          <Feather name="layers" size={19} color={teal}/>
          <Text style={ui.kicker}>INSPECTIONS</Text>
        </View>
        <Text style={ui.caption}>{source} · {shortDate(asOf)}</Text>
      </View>
      <Text style={ui.title}>{headings[tab]}</Text>
      {(search || directory) && <View style={[ui.row, ui.field]}>
        <Feather name="search" color={muted} size={19} />
        <TextInput value={directory ? tradeQuery : query} placeholderTextColor={muted}
          onChangeText={directory ? setTradeQuery : setQuery}
          accessibilityLabel={directory ? 'Search contractors' : 'Search apartments'}
          placeholder={directory ? 'Company or trade' : 'Building or unit number'}
          style={{ flex: 1, minHeight: 48, color: ink, fontSize: 16 }} />
      </View>}
      {tab === 'Home' && <ScrollView horizontal showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 7 }}>
        {['All', 'Urgent', 'Repair', 'Move-in', 'Move-out', 'To-do'].map(name =>
          <Pressable key={name} accessibilityRole="button" accessibilityState={{ selected: name === filter }}
            style={[ui.pill, name === filter && { backgroundColor: teal }]} onPress={() => setFilter(name)}>
            <Text style={{ color: name === filter ? 'white' : ink, fontWeight: '600' }}>{name}</Text>
          </Pressable>)}
      </ScrollView>}
      {!directory && <Text style={ui.caption}>
        {search ? results.length + ' apartments' : tab === 'Alerts'
          ? 'Scheduled move-ins and move-outs' : queue.length + ' apartments with pending work'}
      </Text>}
    </View>
    {directory ? <FlatList contentContainerStyle={ui.list} key="directory"
      data={contractors.filter(c => matches(c.name + ' ' + c.trade))}
      keyExtractor={item => item.contractorId} ListEmptyComponent={<Text>No contractors found</Text>}
      renderItem={({ item }) => <View style={ui.card}>
        <Text style={ui.kicker}>{item.trade.toUpperCase()}</Text>
        <Text style={ui.heading}>{item.name}</Text>
        <Text style={ui.caption}>{item.phone} · {item.email}</Text>
      </View>} />
      : <FlatList<{ unit: Unit; task?: Task }> key={tab + filter} contentContainerStyle={ui.list}
        keyboardShouldPersistTaps="handled" data={search ? results.map(unit => ({ unit })) : queue}
        keyExtractor={item => item.unit.unitId} ListEmptyComponent={<Text>No matching apartments</Text>}
        renderItem={({ item }) => <UnitCard {...item} asOf={asOf} open={() => setSelected(item.unit)} />} />}
    <View style={{ flexDirection: 'row', backgroundColor: 'white', borderTopWidth: 1, borderColor: line }}>
      {(Object.keys(tabs) as Tab[]).map(name => {
        const color = name === tab ? teal : muted;
        return <Pressable accessibilityRole="tab" accessibilityState={{ selected: tab === name }} key={name}
          style={ui.tab} onPress={() => setTab(name)}>
          <Feather name={tabs[name]} size={21} color={color} />
          <Text style={{ color, fontWeight: name === tab ? '700' : '500', fontSize: 12 }}>{name}</Text>
        </Pressable>;
      })}
    </View>
  </>;
}

export default function App() {
  return <SafeAreaProvider style={{ backgroundColor: '#e6eeeb' }}>
    <StatusBar barStyle="dark-content" />
    <SafeAreaView style={ui.screen}><Workspace /></SafeAreaView>
  </SafeAreaProvider>;
}
