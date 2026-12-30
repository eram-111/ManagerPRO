import { Platform, StyleSheet } from 'react-native';

function pickPlatform<T>(options: { web?: T; ios?: T; android?: T; default: T }): T {
  if (typeof Platform?.select === 'function') {
    const selected = Platform.select(options);
    return selected !== undefined ? selected : options.default;
  }
  const os = Platform?.OS as 'web' | 'ios' | 'android' | undefined;
  return os && options[os] !== undefined ? options[os]! : options.default;
}

/**
 * Architectural typography stack (loaded via Google Fonts on web, native fallback on iOS/Android).
 * Plus Jakarta Sans gives warm geometric luxury; IBM Plex Mono adds Swiss-watch precision on plates/kickers.
 */
export const fonts = {
  sans: pickPlatform<string | undefined>({
    web: "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    default: undefined,
  }),
  display: pickPlatform<string | undefined>({
    web: "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    default: undefined,
  }),
  mono: pickPlatform<string>({
    web: "'IBM Plex Mono', ui-monospace, 'SF Mono', Menlo, monospace",
    ios: 'Menlo',
    default: 'monospace',
  }),
} as const;

/**
 * Deep Bordeaux & Platinum design system:
 * - Cool neutral platinum canvas (#f4f3f4) + crisp #ffffff cards
 * - Deep charcoal-plum ink (#171115), warm graphite body (#433840)
 * - Rich wine-crimson primary (#7a1f35) with whisper blush-platinum washes (#f6ecef)
 * - Refined charcoal-plum hero metals + calibrated semantic signals
 */
export const palette = {
  // Surfaces & neutrals
  backdrop: '#e4e1e3',
  canvas: '#f4f3f4',
  surface: '#ffffff',
  surfaceSubtle: '#f0eef0',
  surfaceMuted: '#e7e3e6',
  surfacePressed: '#f6f4f5',

  // Typography
  ink: '#171115',
  body: '#433840',
  muted: '#6e6069',
  mutedSoft: '#968992',

  // Hairlines
  line: '#e6e2e5',
  lineSoft: '#f0ecef',
  lineStrong: '#d2cbd0',

  // Primary interactive accent — Deep Bordeaux
  primary: '#7a1f35',
  primaryPressed: '#61172a',
  primaryMid: '#942943',
  primarySoft: '#f6ecef',
  primaryBorder: '#e5cfd5',
  charcoal: '#171115',

  // Compatibility alias (muted warm amber — no loud orange, no brass)
  brass: '#9a5818',
  brassSolid: '#c07128',
  brassSoft: '#fbf5ee',
  brassBorder: '#ebd8c4',

  // Semantic danger (bright ruby-crimson distinct from Bordeaux chrome)
  danger: '#b42031',
  dangerSolid: '#d12c40',
  dangerSoft: '#fcf0f2',
  dangerBorder: '#f0cfd4',

  // Semantic aliases
  warning: '#9a5818',
  warningSolid: '#c07128',
  warningSoft: '#fbf5ee',
  warningBorder: '#ebd8c4',

  info: '#36588a',
  infoSolid: '#4b73ad',
  infoSoft: '#f0f4f9',
  infoBorder: '#d1dced',

  success: '#1c6b48',
  successSolid: '#248559',
  successSoft: '#eff7f3',
  successBorder: '#c6e1d4',

  neutral: '#4b4048',
  neutralSolid: '#968992',
  neutralSoft: '#f0eef0',
  neutralBorder: '#e6e2e5',
} as const;

// Backwards-compatible named exports
export const ink = palette.ink;
export const teal = palette.primary;
export const muted = palette.muted;
export const line = palette.line;

export type Tone = {
  fg: string;
  solid: string;
  bg: string;
  border: string;
};

export function ratingTone(score: number | null | undefined): Tone {
  if (score === 1) {
    return { fg: palette.danger, solid: palette.dangerSolid, bg: palette.dangerSoft, border: palette.dangerBorder };
  }
  if (score === 2) {
    return { fg: palette.warning, solid: palette.warningSolid, bg: palette.warningSoft, border: palette.warningBorder };
  }
  if (score === 3) {
    return { fg: palette.neutral, solid: palette.neutralSolid, bg: palette.neutralSoft, border: palette.neutralBorder };
  }
  if (score === 4 || score === 5) {
    return { fg: score === 5 ? palette.success : palette.info, solid: score === 5 ? palette.successSolid : palette.infoSolid, bg: score === 5 ? palette.successSoft : palette.infoSoft, border: score === 5 ? palette.successBorder : palette.infoBorder };
  }
  return { fg: palette.muted, solid: palette.lineStrong, bg: palette.surfaceSubtle, border: palette.line };
}

export function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function roomIcon(room: string): 'log-in' | 'sun' | 'droplet' | 'coffee' | 'moon' | 'grid' | 'box' | 'home' {
  const key = room.toLowerCase();
  if (key.includes('entrance') || key.includes('entry') || key.includes('hall')) return 'log-in';
  if (key.includes('living') || key.includes('family')) return 'home';
  if (key.includes('kitchen') || key.includes('dining')) return 'coffee';
  if (key.includes('bed')) return 'moon';
  if (key.includes('bath') || key.includes('wash')) return 'droplet';
  if (key.includes('balcony') || key.includes('patio') || key.includes('deck')) return 'sun';
  if (key.includes('closet') || key.includes('storage') || key.includes('laundry')) return 'box';
  return 'grid';
}

export const shadowCard = pickPlatform<object>({
  web: { boxShadow: '0 1px 2px rgba(23, 17, 21, 0.035), 0 8px 22px rgba(23, 17, 21, 0.025)' },
  default: { shadowColor: '#171115', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.04, shadowRadius: 6, elevation: 1 },
});

export const shadowHero = pickPlatform<object>({
  web: { boxShadow: '0 16px 34px rgba(18, 12, 16, 0.24), 0 4px 10px rgba(122, 31, 53, 0.12)' },
  default: { shadowColor: '#120c10', shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.24, shadowRadius: 16, elevation: 5 },
});

export const shadowFloat = pickPlatform<object>({
  web: { boxShadow: '0 18px 42px rgba(23, 17, 21, 0.18)' },
  default: { shadowColor: '#171115', shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.18, shadowRadius: 18, elevation: 6 },
});

export const shadowBar = pickPlatform<object>({
  web: { boxShadow: '0 -1px 0 rgba(23, 17, 21, 0.05)' },
  default: { shadowColor: '#171115', shadowOffset: { width: 0, height: -1 }, shadowOpacity: 0.03, shadowRadius: 4, elevation: 2 },
});

export const shadowFrame = pickPlatform<object>({
  web: { boxShadow: '0 16px 48px rgba(23, 17, 21, 0.10)' },
  default: {},
});

export const ui = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: palette.canvas,
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
  },
  header: {
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 10,
    gap: 10,
    backgroundColor: palette.canvas,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  kicker: {
    fontFamily: fonts.mono,
    fontWeight: '600',
    fontSize: 10.5,
    color: palette.muted,
    letterSpacing: 0.9,
  },
  title: {
    fontFamily: fonts.display,
    color: palette.ink,
    fontSize: 32,
    fontWeight: '700',
    letterSpacing: -1.0,
    lineHeight: 36,
  },
  heading: {
    fontFamily: fonts.sans,
    fontSize: 15,
    color: palette.ink,
    fontWeight: '600',
    letterSpacing: -0.25,
  },
  body: {
    fontFamily: fonts.sans,
    fontSize: 14,
    color: palette.body,
    lineHeight: 20,
  },
  caption: {
    fontFamily: fonts.sans,
    fontSize: 12.5,
    lineHeight: 17,
    color: palette.muted,
  },
  num: {
    fontVariant: ['tabular-nums'],
  },
  action: {
    flexDirection: 'row',
    gap: 8,
    backgroundColor: palette.primary,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: 12,
  },
  actionText: {
    color: '#ffffff',
    fontSize: 15.5,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  linkText: {
    color: palette.primary,
    fontSize: 14,
    fontWeight: '600',
  },
  warning: {
    color: palette.warning,
    fontSize: 13.5,
    lineHeight: 19,
  },
  syncBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 7,
    backgroundColor: palette.surface,
    borderBottomWidth: 1,
    borderColor: palette.lineSoft,
  },
  pill: {
    borderRadius: 999,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.line,
    paddingVertical: 7,
    paddingHorizontal: 13,
    minHeight: 34,
    justifyContent: 'center',
  },
  card: {
    backgroundColor: palette.surface,
    borderRadius: 14,
    padding: 15,
    gap: 10,
    ...shadowCard,
  },
  group: {
    backgroundColor: palette.surface,
    borderRadius: 14,
    overflow: 'hidden',
    ...shadowCard,
  },
  list: {
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 30,
  },
  tab: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingTop: 8,
    paddingBottom: 8,
    flex: 1,
    minHeight: 54,
  },
  field: {
    borderRadius: 10,
    borderColor: palette.line,
    backgroundColor: palette.surface,
    borderWidth: 1,
    paddingHorizontal: 13,
  },
  searchPill: {
    borderRadius: 12,
    backgroundColor: palette.surface,
    borderWidth: 1,
    borderColor: palette.line,
    paddingHorizontal: 12,
    minHeight: 42,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
});
