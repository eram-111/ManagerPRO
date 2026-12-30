import { StyleSheet } from 'react-native';

export const ink = '#142f30';
export const teal = '#006856';
export const muted = '#597070';
export const line = '#dfe7e4';

export const ui = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f6f8f6', width: '100%', maxWidth: 600, alignSelf: 'center' },
  header: { paddingHorizontal: 20, paddingTop: 20, gap: 10, paddingBottom: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  kicker: { fontWeight: '700', fontSize: 12, color: teal, letterSpacing: 1.2 },
  title: { color: ink, fontSize: 32, fontWeight: '700', letterSpacing: -1 },
  heading: { fontSize: 17, color: ink, fontWeight: '600' },
  body: { fontSize: 15, color: ink, lineHeight: 22 },
  caption: { fontSize: 13, lineHeight: 19, color: muted },
  action: {
    flexDirection: 'row', gap: 8, backgroundColor: teal, alignItems: 'center', justifyContent: 'center',
    minHeight: 50, padding: 12, borderRadius: 14,
  },
  actionText: { color: teal, fontSize: 16, fontWeight: '600' },
  warning: { color: '#86350a', fontSize: 14, lineHeight: 20 },
  syncBar: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 20, paddingVertical: 4 },
  pill: { borderRadius: 24, backgroundColor: '#e4ece9', paddingVertical: 10, paddingHorizontal: 15 },
  card: { backgroundColor: 'white', borderRadius: 16, borderWidth: 1, borderColor: line, padding: 16, gap: 9 },
  list: { gap: 10, paddingHorizontal: 18, paddingBottom: 30 },
  tab: { alignItems: 'center', gap: 5, paddingVertical: 12, flex: 1 },
  field: { borderRadius: 14, borderColor: line, backgroundColor: 'white', borderWidth: 1, paddingHorizontal: 14 },
});
