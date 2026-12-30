import React, { useEffect, useState } from 'react';
import { BackHandler, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Item, Unit, read, sampleItems, shortDate } from './data';
import Inspection from './Inspection';
import { Draft, loadDraft, progress, saveDraft, startDraft } from './drafts';
import { fonts, palette, ratingTone, roomIcon, shadowCard, ui } from './theme';

function readLocal(unit: Unit) {
  try {
    return loadDraft(unit);
  } catch {
    return 'unavailable' as const;
  }
}

/** Architectural 5-dot condition indicator (●●●○○). */
function RatingPips({ score }: { score: number | null }) {
  const tone = ratingTone(score);
  return <View style={[ui.row, { gap: 4 }]}>
    <View style={{ flexDirection: 'row', gap: 3 }}>
      {[1, 2, 3, 4, 5].map(n => (
        <View
          key={n}
          style={[
            styles.pip,
            score !== null && n <= score
              ? { backgroundColor: tone.solid }
              : { backgroundColor: palette.line },
          ]}
        />
      ))}
    </View>
    <Text style={[styles.pipText, ui.num, { color: score === null ? palette.muted : tone.fg }]}>
      {score === null ? '—' : `${score}/5`}
    </Text>
  </View>;
}

export default function Apartment({ unit, back }: { unit: Unit; back: () => void }) {
  const [items, setItems] = useState<Item[] | undefined>(() => sampleItems(unit.unitId));
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState('');
  const [draft, setDraft] = useState(() => readLocal(unit));
  const [inspecting, setInspecting] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [startFailed, setStartFailed] = useState(false);

  useEffect(() => {
    if (inspecting) return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => { back(); return true; });
    return () => listener.remove();
  }, [back, inspecting]);

  useEffect(() => {
    let active = true;
    read<{ items: Item[] }>('/units/' + encodeURIComponent(unit.unitId))
      .then(data => { if (active) setItems(data.items); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [unit.unitId]);

  function update(next: Draft) {
    setDraft(next);
    try {
      saveDraft(next);
      setSaveFailed(false);
      return true;
    } catch {
      setSaveFailed(true);
      return false;
    }
  }

  const active = draft === 'unavailable' ? null : draft;
  function openInspection() {
    if (!active && items) {
      try {
        const initial = startDraft(unit, items);
        saveDraft(initial);
        setDraft(initial);
        setStartFailed(false);
      } catch {
        setStartFailed(true);
        return;
      }
    }
    setInspecting(true);
  }

  if (inspecting && active) {
    return <Inspection unit={unit} draft={active} change={update} saveFailed={saveFailed}
      exit={() => { if (!saveFailed || update(active)) setInspecting(false); }} />;
  }

  const checklist = items ?? active?.items;
  const rooms = [...new Set(checklist?.map(item => item.room))];
  const stats = active && progress(active);
  const pending = stats?.remaining ?? 0;
  const total = stats?.total ?? 0;
  const donePct = total > 0 ? Math.round((100 * (total - pending)) / total) : 0;

  return <>
    <View style={styles.topBar}>
      <Pressable accessibilityRole="button" onPress={back} style={styles.backBtn}>
        <Feather name="arrow-left" size={18} color={palette.ink} />
        <Text style={styles.backText}>Back</Text>
      </Pressable>
      <Text style={styles.navUnit}>{unit.building}</Text>
    </View>

    <ScrollView contentContainerStyle={styles.scroll}>
      {/* Signature Charcoal-Plum hero card matching Search / Portfolio language */}
      <View style={styles.heroCard}>
        <View style={styles.heroGlow} pointerEvents="none" />
        <View style={ui.between}>
          <Text style={styles.heroKicker}>{unit.building.toUpperCase()}</Text>
          <View style={styles.heroStagePill}>
            <Text style={styles.heroStageText}>{unit.stage}</Text>
          </View>
        </View>

        <View style={styles.heroTitleBlock}>
          <Text accessibilityRole="header" style={styles.heroTitle}>Unit {unit.unit}</Text>
          <Text style={styles.heroSub}>
            {checklist?.length ? `${rooms.length} rooms · ${checklist.length} checklist items` : 'Loading apartment checklist'}
          </Text>
        </View>

        <View style={styles.timeline}>
          <View style={styles.timelineEnd}>
            <Text style={styles.tlLabel}>MOVE-IN</Text>
            <Text style={[styles.tlDate, ui.num]}>{shortDate(unit.moveInDate)}</Text>
            <Text style={[styles.tlYear, ui.num]}>{unit.moveInDate.slice(0, 4)}</Text>
          </View>
          <View style={styles.tlBridge}>
            <View style={styles.tlDotFilled} />
            <View style={styles.tlLine} />
            <View style={unit.moveOutDate ? styles.tlDotBrass : styles.tlDotEmpty} />
          </View>
          <View style={[styles.timelineEnd, { alignItems: 'flex-end' }]}>
            <Text style={styles.tlLabel}>MOVE-OUT</Text>
            <Text style={[styles.tlDate, ui.num]}>
              {unit.moveOutDate ? shortDate(unit.moveOutDate) : 'TBD'}
            </Text>
            <Text style={[styles.tlYear, ui.num]}>
              {unit.moveOutDate ? unit.moveOutDate.slice(0, 4) : 'Unscheduled'}
            </Text>
          </View>
        </View>
      </View>

      {unit.tasks.length > 0 && (
        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>Open work</Text>
          {unit.tasks.map(task => {
            const isMoveOut = task.kind === 'Move-out' && task.status === 'Open';
            const isUrgent = task.priority === 'Urgent' || task.priority === 'Unsafe';
            return <View key={task.taskId} style={[ui.card, isUrgent && styles.urgentBorder]}>
              <View style={ui.between}>
                <View style={[ui.badge, {
                  backgroundColor: isUrgent ? palette.dangerSoft : isMoveOut ? palette.primarySoft : palette.surfaceSubtle,
                }]}>
                  {isUrgent && <View style={[styles.smallDot, { backgroundColor: palette.danger }]} />}
                  <Text style={[ui.badgeText, {
                    color: isUrgent ? palette.danger : isMoveOut ? palette.primary : palette.body,
                  }]}>
                    {isUrgent ? 'UNSAFE · ' : ''}{task.kind.toUpperCase()}
                  </Text>
                </View>
                <Text style={[ui.caption, ui.num]}>
                  {task.due ? `Due ${shortDate(task.due)}` : 'Undated'}
                </Text>
              </View>

              <View style={{ gap: 2 }}>
                <Text style={ui.heading}>{task.description}</Text>
                <Text style={ui.caption}>{task.status}</Text>
              </View>

              {isMoveOut && (
                <View style={{ gap: 10, marginTop: 2 }}>
                  {active && (
                    <View style={styles.draftStrip}>
                      <View style={ui.between}>
                        <Text style={styles.draftStep}>
                          {active.step === 'capture' ? 'Step 1 · Capture' : 'Step 2 · Review'}
                          {active.room ? ` · ${active.room}` : ''}
                        </Text>
                        <Text style={[styles.draftPct, ui.num]}>
                          {total - pending}/{total} rated
                        </Text>
                      </View>
                      <View style={styles.progressTrack}>
                        <View style={[styles.progressFill, { width: `${donePct}%` }]} />
                      </View>
                    </View>
                  )}

                  {startFailed && (
                    <Text accessibilityRole="alert" style={styles.errorText}>
                      Couldn’t start a draft. Check storage and the checklist, then try again.
                    </Text>
                  )}

                  {draft === 'unavailable' ? (
                    <View style={{ gap: 8 }}>
                      <Text accessibilityRole="alert" style={styles.errorText}>
                        Couldn’t read the local draft. Check device storage and retry.
                      </Text>
                      <Pressable accessibilityRole="button" style={styles.secondaryBtn}
                        onPress={() => setDraft(readLocal(unit))}>
                        <Text style={ui.linkText}>Retry loading draft</Text>
                      </Pressable>
                    </View>
                  ) : active || items?.length ? (
                    <Pressable
                      accessibilityRole="button"
                      style={({ pressed }) => [ui.action, pressed && { backgroundColor: palette.primaryPressed }]}
                      onPress={openInspection}
                    >
                      <Text style={ui.actionText}>{active ? 'Resume move-out' : 'Start move-out'}</Text>
                      <Feather name="arrow-right" size={16} color="#ffffff" />
                    </Pressable>
                  ) : (
                    <Text style={ui.caption}>
                      {failed ? 'Connect to load this checklist before starting.'
                        : items ? 'No checklist available.' : 'Loading checklist…'}
                    </Text>
                  )}
                </View>
              )}

              {task.quote && (
                <View style={styles.quoteBlock}>
                  <View style={ui.between}>
                    <Text style={styles.quoteKicker}>CONTRACTOR QUOTE</Text>
                    <Text style={[styles.quoteAmt, ui.num]}>
                      ${(task.quote.cents / 100).toLocaleString('en-CA', { maximumFractionDigits: 0 })} CAD
                    </Text>
                  </View>
                  <Text style={ui.body}>{task.quote.reply}</Text>
                </View>
              )}
            </View>;
          })}
        </View>
      )}

      <View style={styles.section}>
        <View style={ui.between}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>Inspection history</Text>
          {!!checklist?.length && (
            <Text style={[ui.caption, ui.num]}>{rooms.length} rooms · {checklist.length} items</Text>
          )}
        </View>

        {!checklist && (
          <View style={[ui.card, { alignItems: 'center', paddingVertical: 26 }]}>
            <Feather name={failed ? 'wifi-off' : 'loader'} size={18} color={palette.mutedSoft} />
            <Text style={[ui.caption, { textAlign: 'center' }]}>
              {failed
                ? 'Connect to the demo API for this unit’s room history. Maple Court 210 is included offline.'
                : 'Loading rooms…'}
            </Text>
          </View>
        )}

        {checklist?.length === 0 && (
          <View style={[ui.card, { alignItems: 'center', paddingVertical: 24 }]}>
            <Text style={ui.caption}>No inspection recorded yet.</Text>
          </View>
        )}

        {rooms.length > 0 && (
          <View style={styles.roomGroup}>
            {rooms.map((room, rIndex) => {
              const open = room === expanded;
              const group = checklist!.filter(item => item.room === room);
              const flagged = group.some(item => item.rating === 1 || item.moveOut?.rating === 1);
              return <View key={room}>
                {rIndex > 0 && <View style={styles.roomDivider} />}
                <Pressable
                  style={({ pressed }) => [styles.roomRow, pressed && { backgroundColor: palette.surfacePressed }]}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: open }}
                  onPress={() => setExpanded(open ? '' : room)}
                >
                  <View style={[styles.roomIconWrap, flagged && styles.roomIconFlagged]}>
                    <Feather name={roomIcon(room)} size={15} color={flagged ? palette.danger : palette.primary} />
                  </View>
                  <View style={{ flex: 1, gap: 1 }}>
                    <Text style={ui.heading}>{room}</Text>
                    <Text style={[ui.caption, ui.num]}>
                      {group.length} {group.length === 1 ? 'item' : 'items'}
                      {flagged ? ' · unsafe noted' : ''}
                    </Text>
                  </View>
                  <Feather name={open ? 'chevron-up' : 'chevron-down'} size={16} color={palette.mutedSoft} />
                </Pressable>

                {open && (
                  <View style={styles.itemsWrap}>
                    {group.map((item, iIndex) => (
                      <View key={item.itemId} style={[styles.itemRow, iIndex > 0 && styles.itemDivider]}>
                        <View style={ui.between}>
                          <Text style={[styles.itemName, { flex: 1 }]}>{item.name}</Text>
                          {!!item.ageAtMoveIn && (
                            <Text style={[ui.caption, { fontSize: 11.5 }]}>{item.ageAtMoveIn}</Text>
                          )}
                        </View>
                        <View style={styles.itemRatings}>
                          <View style={styles.ratingCol}>
                            <Text style={styles.metaLabel}>Move-in</Text>
                            <RatingPips score={item.rating} />
                            {item.rating === null && <Text style={ui.caption}>Not inspected</Text>}
                            {!!item.note && <Text style={ui.caption}>{item.note}</Text>}
                          </View>
                          {item.moveOut && (
                            <View style={styles.ratingCol}>
                              <Text style={styles.metaLabel}>Move-out</Text>
                              <RatingPips score={item.moveOut.rating} />
                              {item.moveOut.rating === null && <Text style={ui.caption}>Not inspected</Text>}
                              {!!item.moveOut.note && <Text style={ui.caption}>{item.moveOut.note}</Text>}
                            </View>
                          )}
                        </View>
                      </View>
                    ))}
                  </View>
                )}
              </View>;
            })}
          </View>
        )}
      </View>
    </ScrollView>
  </>;
}

const styles = StyleSheet.create({
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 6,
    backgroundColor: palette.canvas,
  },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 40,
    paddingHorizontal: 4,
  },
  backText: {
    fontSize: 14.5,
    fontWeight: '600',
    color: palette.ink,
  },
  navUnit: {
    fontSize: 12.5,
    fontWeight: '500',
    color: palette.muted,
    paddingHorizontal: 4,
  },
  scroll: {
    paddingHorizontal: 20,
    paddingTop: 6,
    paddingBottom: 38,
    gap: 20,
  },
  heroCard: {
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: '#120c10',
    borderRadius: 22,
    padding: 20,
    gap: 16,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    ...Platform.select({
      web: {
        backgroundImage: 'linear-gradient(148deg, #2d1822 0%, #120c10 52%, #3a1724 100%)',
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.15), 0 16px 32px rgba(18, 12, 16, 0.24), 0 4px 10px rgba(122, 31, 53, 0.12)',
      } as object,
      default: {
        shadowColor: '#120c10',
        shadowOffset: { width: 0, height: 10 },
        shadowOpacity: 0.24,
        shadowRadius: 18,
        elevation: 6,
      },
    }),
  },
  heroGlow: {
    position: 'absolute',
    top: -66,
    right: -42,
    width: 180,
    height: 180,
    borderRadius: 90,
    backgroundColor: 'rgba(186, 85, 110, 0.22)',
  },
  heroKicker: {
    fontFamily: fonts.mono,
    fontSize: 10,
    fontWeight: '600',
    color: 'rgba(255, 255, 255, 0.56)',
    letterSpacing: 1.0,
  },
  heroStagePill: {
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  heroStageText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#ffffff',
  },
  heroTitleBlock: {
    gap: 3,
  },
  heroTitle: {
    fontFamily: fonts.display,
    fontSize: 34,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: -1.1,
    lineHeight: 38,
  },
  heroSub: {
    fontSize: 13,
    color: 'rgba(255, 255, 255, 0.64)',
  },
  timeline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.12)',
  },
  timelineEnd: {
    gap: 1,
    minWidth: 72,
  },
  tlLabel: {
    fontFamily: fonts.mono,
    fontSize: 9.5,
    fontWeight: '600',
    color: 'rgba(255, 255, 255, 0.54)',
    letterSpacing: 0.9,
  },
  tlDate: {
    fontFamily: fonts.mono,
    fontSize: 14,
    fontWeight: '600',
    color: '#ffffff',
  },
  tlYear: {
    fontFamily: fonts.mono,
    fontSize: 10.5,
    color: 'rgba(255, 255, 255, 0.56)',
  },
  tlBridge: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  tlDotFilled: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: '#ffffff',
  },
  tlLine: {
    flex: 1,
    height: 1.5,
    backgroundColor: 'rgba(255, 255, 255, 0.28)',
  },
  tlDotBrass: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#e87a8c',
  },
  tlDotEmpty: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.45)',
  },
  section: {
    gap: 10,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: palette.ink,
    letterSpacing: -0.25,
    paddingHorizontal: 2,
  },
  urgentBorder: {
    borderLeftWidth: 3,
    borderLeftColor: palette.dangerSolid,
  },
  smallDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  draftStrip: {
    backgroundColor: palette.canvas,
    borderRadius: 10,
    padding: 11,
    gap: 7,
    borderWidth: 1,
    borderColor: palette.lineSoft,
  },
  draftStep: {
    fontSize: 12.5,
    fontWeight: '600',
    color: palette.ink,
  },
  draftPct: {
    fontSize: 12,
    fontWeight: '700',
    color: palette.primary,
  },
  progressTrack: {
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.line,
    overflow: 'hidden',
  },
  progressFill: {
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.primary,
  },
  errorText: {
    color: palette.danger,
    fontSize: 13,
    lineHeight: 18,
  },
  secondaryBtn: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: palette.primaryBorder,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quoteBlock: {
    backgroundColor: palette.primarySoft,
    borderLeftWidth: 2.5,
    borderLeftColor: palette.primary,
    borderTopRightRadius: 10,
    borderBottomRightRadius: 10,
    padding: 12,
    gap: 4,
  },
  quoteKicker: {
    fontFamily: fonts.mono,
    fontSize: 9.5,
    fontWeight: '600',
    color: palette.primary,
    letterSpacing: 0.9,
  },
  quoteAmt: {
    fontFamily: fonts.mono,
    fontSize: 12,
    fontWeight: '600',
    color: palette.primary,
  },
  roomGroup: {
    backgroundColor: palette.surface,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: palette.line,
    overflow: 'hidden',
    ...shadowCard,
  },
  roomDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: palette.lineSoft,
    marginLeft: 62,
    marginRight: 14,
  },
  roomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    minHeight: 56,
  },
  roomIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 11,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  roomIconFlagged: {
    backgroundColor: palette.dangerSoft,
  },
  itemsWrap: {
    backgroundColor: palette.canvas,
    borderTopWidth: 1,
    borderTopColor: palette.lineSoft,
    paddingHorizontal: 14,
  },
  itemRow: {
    paddingVertical: 12,
    gap: 8,
  },
  itemDivider: {
    borderTopWidth: 1,
    borderTopColor: palette.line,
  },
  itemName: {
    fontSize: 14,
    fontWeight: '600',
    color: palette.ink,
  },
  itemRatings: {
    flexDirection: 'row',
    gap: 12,
  },
  ratingCol: {
    flex: 1,
    gap: 4,
  },
  metaLabel: {
    fontSize: 10,
    fontWeight: '700',
    color: palette.mutedSoft,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  pip: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  pipText: {
    fontSize: 12,
    fontWeight: '700',
  },
});
