import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { File as DeviceFile } from 'expo-file-system';
import Feather from '@expo/vector-icons/Feather';
import { ink, line, muted, palette, teal, ui } from './theme';
import {
  InFlightRoomAIContext,
  NativeVoiceModule,
  RetakePrompt,
  RoomAIPurpose,
  RoomAIState,
  RoomRepairSuggestion,
  SCORE_LABELS,
  SKIP_AI_PROMPT,
  VoiceClip,
  VoiceDraft,
  VoiceError,
  VoiceStorageAdapter,
  VoiceUnit,
  VoiceUploadFn,
  applyRatingSuggestion,
  attachVoiceClip,
  buildRoomAIRequest,
  checkVoiceSize,
  collectRoomEvidenceSummary,
  describeVoiceClip,
  formatDuration,
  formatSourceLabel,
  loadRoomAIState,
  ratingSuggestionStatus,
  reconcileRoomAIResponse,
  releaseVoicePlaybackUri,
  removeLocalVoiceClip,
  repairSuggestionsForP1,
  requestRoomAISuggestions,
  saveRoomAIState,
  startNativeVoice,
  storeVoiceBytes,
  updateVoiceUpload,
  uploadVoiceClip,
  voicePlaybackUri,
  voiceTarget,
  voicesForRoom,
} from './voiceModel';

export type RecordedAudio = {
  bytes: ArrayBuffer;
  durationMs: number | null;
  capturedAt: string | null;
};

export type ActiveRecordingHandle = {
  stop: () => Promise<RecordedAudio>;
  cancel: () => Promise<void>;
};

export type VoiceRecorderAdapter = {
  start: () => Promise<ActiveRecordingHandle>;
};

export type VoiceProps = {
  unit: VoiceUnit;
  room: string;
  draft: VoiceDraft;
  change: (next: VoiceDraft) => void;
  online: boolean;
  saveFailed?: boolean;
  serverRevision?: number;
  syncDraft?: (draft: VoiceDraft) => Promise<{ revision: number }>;
  apiBaseUrl?: string;
  onSkipAI?: () => void;
  onRequestPhotoRetake?: (itemId: string) => void;
  onRepairSuggestions?: (suggestions: RoomRepairSuggestion[]) => void;
  fetchImpl?: typeof fetch;
  uploadImpl?: VoiceUploadFn;
  storeBytesImpl?: (clip: VoiceClip, bytes: ArrayBuffer) => Promise<void>;
  recorderImpl?: VoiceRecorderAdapter;
  pickAudioImpl?: () => Promise<RecordedAudio | null>;
  storage?: VoiceStorageAdapter;
};

type NativePlayback = {
  AudioPlayer: new (source: { uri: string }, interval: number, keepSession: boolean) => {
    play(): void;
    remove(): void;
    addListener(name: 'playbackStatusUpdate', handler: (status: { didJustFinish: boolean }) => void): {
      remove(): void;
    };
  };
};

const CODE_BADGES: Record<string, string> = {
  missing_evidence: 'Missing evidence',
  poor_visibility: 'Unclear photo',
  room_mismatch: 'Wrong room',
  ambiguous_speech: 'Unclear audio',
  contradiction: 'Conflicting evidence',
  functional_unverified: 'Check operation',
  insufficient_evidence: 'Need evidence',
  uncertain: 'Needs retake',
  unsupported: 'Needs retake',
};

function defaultApiOrigin(explicit?: string): string {
  if (explicit !== undefined) return explicit;
  return process.env.EXPO_PUBLIC_API_URL ?? (Platform.OS === 'web' ? 'http://127.0.0.1:8000' : '');
}

function browserPickAudio(): Promise<RecordedAudio | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      try {
        checkVoiceSize(file.size);
        const bytes = await file.arrayBuffer();
        resolve({ bytes, durationMs: null, capturedAt: null });
      } catch (err) {
        reject(err);
      }
    };
    input.oncancel = () => resolve(null);
    input.onerror = () => reject(new VoiceError('Audio file picker is unavailable.'));
    input.click();
  });
}

async function pickAudioFile(): Promise<RecordedAudio | null> {
  if (Platform.OS === 'web') return browserPickAudio();
  const picked = await DeviceFile.pickFileAsync(undefined, 'audio/*');
  const first = Array.isArray(picked) ? picked[0] : picked;
  if (!first) return null;
  const file = new DeviceFile(first.uri);
  if (typeof file.size === 'number') checkVoiceSize(file.size);
  const bytes = await file.arrayBuffer();
  return { bytes, durationMs: null, capturedAt: null };
}

function defaultRecorder(): VoiceRecorderAdapter {
  return {
    async start(): Promise<ActiveRecordingHandle> {
      if (Platform.OS === 'web') {
        const mediaDevices = globalThis.navigator?.mediaDevices;
        const RecorderCtor = (globalThis as unknown as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
        if (!mediaDevices?.getUserMedia || !RecorderCtor) {
          throw new VoiceError(
            'Voice recording is unavailable in this browser. Attach an audio file or enter ratings manually.',
          );
        }
        let stream: MediaStream;
        try {
          stream = await mediaDevices.getUserMedia({ audio: true });
        } catch {
          throw new VoiceError(
            'Microphone permission denied. Attach an audio file or enter ratings manually.',
          );
        }
        const stopTracks = () => stream.getTracks().forEach(t => t.stop());
        const chunks: Blob[] = [];
        const startedAt = Date.now();
        const preferred = ['audio/webm', 'audio/ogg', 'audio/mp4'].find(t =>
          typeof RecorderCtor.isTypeSupported === 'function' ? RecorderCtor.isTypeSupported(t) : false,
        );
        let recorder: MediaRecorder;
        try {
          recorder = preferred ? new RecorderCtor(stream, { mimeType: preferred }) : new RecorderCtor(stream);
          recorder.ondataavailable = event => {
            if (event.data && event.data.size > 0) chunks.push(event.data);
          };
          recorder.start();
        } catch (error) {
          stopTracks();
          throw error;
        }

        return {
          stop: () => new Promise<RecordedAudio>((resolve, reject) => {
            recorder.onstop = async () => {
              stopTracks();
              try {
                const blob = new Blob(chunks, { type: recorder.mimeType || preferred || 'audio/webm' });
                const bytes = await blob.arrayBuffer();
                resolve({
                  bytes,
                  durationMs: Math.max(1000, Date.now() - startedAt),
                  capturedAt: new Date().toISOString(),
                });
              } catch {
                reject(new VoiceError('Could not read recorded audio. Try again or continue manually.'));
              }
            };
            recorder.onerror = () => {
              stopTracks();
              reject(new VoiceError('Voice recording failed. Try again or continue manually.'));
            };
            recorder.stop();
          }),
          cancel: async () => {
            try {
              if (recorder.state !== 'inactive') recorder.stop();
            } finally {
              stopTracks();
            }
          },
        };
      }

      return startNativeVoice(
        requireOptionalNativeModule<NativeVoiceModule>('ExpoAudio'),
        Platform.OS === 'ios',
        uri => new DeviceFile(uri).arrayBuffer(),
      );
    },
  };
}

function safeMessage(err: unknown, fallback: string): string {
  return err instanceof VoiceError && err.message ? err.message : fallback;
}

function ConfirmSkipModal({ cancel, confirm }: { cancel: () => void; confirm: () => void }) {
  return (
    <Modal transparent onRequestClose={cancel}>
      <View style={styles.overlay}>
        <View style={[ui.card, styles.dialog]} accessibilityViewIsModal>
          <Text accessibilityRole="header" style={ui.heading}>{SKIP_AI_PROMPT}</Text>
          <Text style={ui.body}>Your photos, voice clips, and notes stay saved in this draft.</Text>
          <Pressable accessibilityRole="button" style={styles.primaryBtn} onPress={confirm}>
            <Text style={[ui.heading, styles.white]}>Skip AI</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.ghostBtn} onPress={cancel}>
            <Text style={styles.linkText}>Cancel</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

export default function Voice(props: VoiceProps) {
  // Isolate async recorder, upload and analysis callbacks when navigating rooms.
  const key = JSON.stringify([props.unit.unitId, props.draft.inspectionId, props.room]);
  return <RoomVoice key={key} {...props} />;
}

function RoomVoice({
  unit,
  room,
  draft,
  change,
  online,
  saveFailed = false,
  serverRevision = 0,
  syncDraft,
  apiBaseUrl,
  onSkipAI,
  onRequestPhotoRetake,
  onRepairSuggestions,
  fetchImpl,
  uploadImpl,
  storeBytesImpl,
  recorderImpl,
  pickAudioImpl,
  storage,
}: VoiceProps) {
  const [aiState, setAiState] = useState<RoomAIState>(() => loadRoomAIState(draft.inspectionId, storage));
  const [syncedRevision, setSyncedRevision] = useState<number>(0);
  const [targetItemId, setTargetItemId] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [busyAction, setBusyAction] = useState<null | 'recording' | 'picking' | 'rating' | 'repair'>(null);
  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number>(0);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState('');
  const [statusText, setStatusText] = useState('');
  const [confirmingSkip, setConfirmingSkip] = useState(false);

  const effectiveRevision = Math.max(serverRevision, syncedRevision);
  const draftRef = useRef(draft);
  const unitRef = useRef(unit);
  const revisionRef = useRef(effectiveRevision);
  const aiStateRef = useRef(aiState);
  draftRef.current = draft;
  unitRef.current = unit;
  revisionRef.current = effectiveRevision;
  aiStateRef.current = aiState;

  const activeRecorder = useRef<ActiveRecordingHandle | null>(null);
  const uploadController = useRef<AbortController | null>(null);
  const aiController = useRef<AbortController | null>(null);
  const audioPlayer = useRef<{ pause: () => void; uri: string } | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      uploadController.current?.abort();
      aiController.current?.abort();
      if (activeRecorder.current) {
        activeRecorder.current.cancel().catch(() => undefined);
        activeRecorder.current = null;
      }
      if (audioPlayer.current) {
        audioPlayer.current.pause();
        releaseVoicePlaybackUri(audioPlayer.current.uri);
        audioPlayer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!recording) {
      setElapsedSec(0);
      return;
    }
    const timer = setInterval(() => setElapsedSec(sec => sec + 1), 1000);
    return () => clearInterval(timer);
  }, [recording]);

  useEffect(() => {
    if (!online || draft.skippedAI) aiController.current?.abort();
    if (draft.skippedAI && confirmingSkip) setConfirmingSkip(false);
  }, [online, draft.skippedAI, confirmingSkip]);

  const roomItems = useMemo(() => draft.items.filter(item => item.room === room), [draft.items, room]);
  const itemNameById = useMemo(
    () => new Map(roomItems.map(item => [item.itemId, item.name])),
    [roomItems],
  );
  const obsById = useMemo(
    () => new Map(draft.observations.map(obs => [obs.itemId, obs])),
    [draft.observations],
  );
  const clips = useMemo(() => voicesForRoom(draft, room), [draft, room]);
  const evidenceSummary = useMemo(() => collectRoomEvidenceSummary(draft, room), [draft, room]);

  const retakeGroups = (['rating', 'repair'] as const).map(purpose => {
    const prompts = purpose === 'rating' ? aiState.unresolved : aiState.unresolvedRepairs;
    const entries = roomItems.map(item => prompts[item.itemId])
      .filter((entry): entry is RetakePrompt => Boolean(entry && entry.room === room));
    return { purpose, entries };
  }).filter(group => group.entries.length);
  const roomUnresolved = retakeGroups.flatMap(({ purpose, entries }) =>
    entries.map(entry => ({ ...entry, purpose })));

  const roomRatings = useMemo(
    () =>
      roomItems
        .map(item => ({ item, stored: aiState.ratingSuggestions[item.itemId] }))
        .filter((pair): pair is { item: typeof roomItems[number]; stored: NonNullable<typeof pair.stored> } =>
          Boolean(pair.stored && pair.stored.suggestion.room === room),
        ),
    [aiState.ratingSuggestions, room, roomItems],
  );

  const availableRepairs = useMemo(
    () => repairSuggestionsForP1(aiState, draft, effectiveRevision),
    [aiState, draft, effectiveRevision],
  );
  const roomRepairs = roomItems.flatMap(item => {
    const suggestion = availableRepairs.find(s => s.itemId === item.itemId);
    return suggestion ? [{ item, suggestion }] : [];
  });
  const lastRepairs = useRef<string | null>(null);
  useEffect(() => {
    if (!onRepairSuggestions) return;
    const signature = JSON.stringify(availableRepairs);
    if (lastRepairs.current === signature) return;
    lastRepairs.current = signature;
    onRepairSuggestions(availableRepairs);
  }, [availableRepairs, onRepairSuggestions]);

  const target = useMemo(() => {
    try {
      return voiceTarget(unit, draft, room, targetItemId ? [targetItemId] : undefined);
    } catch {
      return null;
    }
  }, [draft, room, targetItemId, unit]);

  function commitAiState(next: RoomAIState) {
    aiStateRef.current = next;
    setAiState(next);
    saveRoomAIState(next, storage);
  }

  async function saveCapturedClip(recorded: RecordedAudio, replaceClip?: VoiceClip) {
    if (!mounted.current) return;
    const activeTarget = replaceClip
      ? voiceTarget(unitRef.current, draftRef.current, replaceClip.room, replaceClip.itemIds)
      : target;
    if (!activeTarget) {
      throw new VoiceError('An inspection date is required before saving voice evidence.');
    }
    const clip = describeVoiceClip(activeTarget, recorded.bytes, {
      capturedAt: recorded.capturedAt,
      durationMs: recorded.durationMs,
      scope: replaceClip ? replaceClip.scope : targetItemId ? 'retake' : 'room',
    });
    await (storeBytesImpl ? storeBytesImpl(clip, recorded.bytes) : storeVoiceBytes(clip, recorded.bytes));
    if (!mounted.current) return;
    const nextDraft = attachVoiceClip(draftRef.current, unitRef.current, clip, replaceClip?.mediaId);
    change(nextDraft);
    setStatusText(
      replaceClip
        ? 'Voice clip replaced on this device.'
        : targetItemId
          ? `Voice retake saved for ${itemNameById.get(targetItemId) ?? 'item'}.`
          : `Room voice clip saved for ${room}.`,
    );
  }

  async function startRecording() {
    setErrorText('');
    setStatusText('');
    if (!target) {
      setErrorText('An inspection date is required before recording voice evidence.');
      return;
    }
    if (busyAction || activeRecorder.current) return;
    setBusyAction('recording');
    try {
      const adapter = recorderImpl ?? defaultRecorder();
      const handle = await adapter.start();
      if (!mounted.current) {
        await handle.cancel();
        return;
      }
      activeRecorder.current = handle;
      setRecording(true);
    } catch (err) {
      setErrorText(safeMessage(err, 'Microphone unavailable. Attach an audio file or enter ratings manually.'));
    } finally {
      if (mounted.current) setBusyAction(null);
    }
  }

  async function stopRecording(replaceClip?: VoiceClip) {
    const handle = activeRecorder.current;
    if (!handle) return;
    activeRecorder.current = null;
    setRecording(false);
    setBusyAction('recording');
    setErrorText('');
    try {
      const recorded = await handle.stop();
      await saveCapturedClip(recorded, replaceClip);
    } catch (err) {
      setErrorText(safeMessage(err, 'Could not save voice recording. Previous evidence stays intact.'));
    } finally {
      if (mounted.current) setBusyAction(null);
    }
  }

  async function cancelRecording() {
    const handle = activeRecorder.current;
    activeRecorder.current = null;
    setRecording(false);
    if (handle) await handle.cancel().catch(() => undefined);
    setStatusText('Recording cancelled.');
  }

  async function attachAudio(replaceClip?: VoiceClip) {
    setErrorText('');
    setStatusText('');
    setBusyAction('picking');
    try {
      const picked = await (pickAudioImpl ? pickAudioImpl() : pickAudioFile());
      if (!picked) return; // Cancelled — previous clip stays intact.
      await saveCapturedClip(picked, replaceClip);
    } catch (err) {
      setErrorText(safeMessage(err, 'Could not attach audio file. Choose M4A, WAV, WebM, OGG, MP3, or AAC.'));
    } finally {
      if (mounted.current) setBusyAction(null);
    }
  }

  async function togglePlayback(clip: VoiceClip) {
    setErrorText('');
    if (playingId === clip.mediaId && audioPlayer.current) {
      audioPlayer.current.pause();
      releaseVoicePlaybackUri(audioPlayer.current.uri);
      audioPlayer.current = null;
      setPlayingId(null);
      return;
    }
    if (audioPlayer.current) {
      audioPlayer.current.pause();
      releaseVoicePlaybackUri(audioPlayer.current.uri);
      audioPlayer.current = null;
    }
    const native = Platform.OS === 'web' ? null : requireOptionalNativeModule<NativePlayback>('ExpoAudio');
    if (Platform.OS === 'web' ? typeof globalThis.Audio === 'undefined' : !native?.AudioPlayer) {
      setStatusText(`Saved locally (${formatDuration(clip.durationMs)} · ${Math.max(1, Math.round(clip.sizeBytes / 1024))} KB).`);
      return;
    }
    try {
      const uri = await voicePlaybackUri(clip);
      if (!mounted.current) {
        releaseVoicePlaybackUri(uri);
        return;
      }
      if (native?.AudioPlayer) {
        const player = new native.AudioPlayer({ uri }, 250, false);
        const subscription = player.addListener('playbackStatusUpdate', status => {
          if (status.didJustFinish && audioPlayer.current?.uri === uri) {
            audioPlayer.current.pause();
            audioPlayer.current = null;
            if (mounted.current) setPlayingId(null);
          }
        });
        audioPlayer.current = { uri, pause: () => { subscription.remove(); player.remove(); } };
        setPlayingId(clip.mediaId);
        player.play();
        return;
      }
      const audio = new Audio(uri);
      audio.onended = () => {
        releaseVoicePlaybackUri(uri);
        if (audioPlayer.current?.uri === uri) audioPlayer.current = null;
        if (mounted.current) setPlayingId(null);
      };
      audio.onerror = () => {
        releaseVoicePlaybackUri(uri);
        if (audioPlayer.current?.uri === uri) audioPlayer.current = null;
        if (mounted.current) {
          setPlayingId(null);
          setErrorText('Could not play local voice clip. Replace it or continue manually.');
        }
      };
      audioPlayer.current = { pause: () => audio.pause(), uri };
      setPlayingId(clip.mediaId);
      await audio.play();
    } catch (err) {
      audioPlayer.current?.pause();
      if (audioPlayer.current) releaseVoicePlaybackUri(audioPlayer.current.uri);
      audioPlayer.current = null;
      setPlayingId(null);
      setErrorText(safeMessage(err, 'Local voice clip is unavailable. Record or attach it again.'));
    }
  }

  async function startUpload(clip: VoiceClip) {
    if (uploadingId) return;
    setErrorText('');
    setStatusText('');
    const controller = new AbortController();
    uploadController.current = controller;
    setUploadingId(clip.mediaId);
    setUploadPercent(0);
    const origin = defaultApiOrigin(apiBaseUrl);
    const uploader: VoiceUploadFn = uploadImpl ?? ((c, sig, prog, pend, base) => uploadVoiceClip(c, sig, prog, pend, base));
    try {
      const verified = await uploader(
        clip,
        controller.signal,
        pct => { if (mounted.current) setUploadPercent(pct); },
        pendingClip => {
          if (mounted.current) change(updateVoiceUpload(draftRef.current, pendingClip));
        },
        origin,
      );
      if (!mounted.current) return;
      change(updateVoiceUpload(draftRef.current, verified));
      setStatusText('Voice upload verified.');
    } catch (err) {
      if (mounted.current) {
        setErrorText(safeMessage(err, 'Voice upload failed. Your clip stays saved locally; retry when ready.'));
      }
    } finally {
      if (uploadController.current === controller) uploadController.current = null;
      if (mounted.current) {
        setUploadingId(null);
        setUploadPercent(0);
      }
    }
  }

  function removeClip(clip: VoiceClip) {
    setErrorText('');
    try {
      change(removeLocalVoiceClip(draftRef.current, clip.mediaId));
      setStatusText('Local voice clip removed.');
    } catch (err) {
      setErrorText(safeMessage(err, 'Could not remove voice clip.'));
    }
  }

  // Explicit online-only Room AI request (never triggered on mount, upload, save, Skip AI, or reconnect).
  async function runRoomAI(purpose: RoomAIPurpose, onlyItemIds?: string[]) {
    if (!online) {
      setErrorText('Room AI is unavailable offline. Continue entering ratings manually.');
      return;
    }
    if (draftRef.current.skippedAI) {
      setErrorText('Room AI was skipped for this inspection. Enter ratings manually.');
      return;
    }
    if (busyAction) return;

    setErrorText('');
    setStatusText('');
    setBusyAction(purpose);
    aiController.current?.abort();
    const controller = new AbortController();
    aiController.current = controller;

    const submittedDraft = draftRef.current;
    let activeRevision = revisionRef.current;
    try {
      if (syncDraft) {
        const synced = await syncDraft(submittedDraft);
        if (!mounted.current || controller.signal.aborted || draftRef.current.skippedAI) return;
        if (revisionRef.current > synced.revision) {
          setStatusText('The inspection changed while saving. Review the latest edits and retry.');
          return;
        }
        activeRevision = synced.revision;
        revisionRef.current = synced.revision;
        if (mounted.current) setSyncedRevision(synced.revision);
      }
      if (!mounted.current || controller.signal.aborted) return;

      const { payload, context }: { payload: ReturnType<typeof buildRoomAIRequest>['payload']; context: InFlightRoomAIContext } =
        buildRoomAIRequest(submittedDraft, room, purpose, activeRevision, {
          online: true,
          onlyItemIds,
        });

      const response = await requestRoomAISuggestions(
        defaultApiOrigin(apiBaseUrl),
        submittedDraft.inspectionId,
        payload,
        { fetchImpl, signal: controller.signal },
      );

      if (!mounted.current || controller.signal.aborted) return;

      const outcome = reconcileRoomAIResponse(
        aiStateRef.current,
        context,
        draftRef.current,
        revisionRef.current,
        response,
      );
      if (!outcome.accepted) {
        setStatusText(outcome.reason ?? 'Ignored stale Room AI response.');
        return;
      }
      commitAiState(outcome.state);

      if (purpose === 'rating') {
        const parts: string[] = [];
        if (outcome.acceptedCount) parts.push(`${outcome.acceptedCount} rating suggestion${outcome.acceptedCount === 1 ? '' : 's'} ready`);
        if (outcome.unresolvedCount) parts.push(`${outcome.unresolvedCount} item${outcome.unresolvedCount === 1 ? '' : 's'} need targeted evidence`);
        if (outcome.droppedCount) parts.push(`${outcome.droppedCount} skipped due to local edits`);
        setStatusText(parts.join(' · ') || 'No new rating suggestions.');
      } else {
        const parts: string[] = [];
        if (outcome.acceptedCount) parts.push(`${outcome.acceptedCount} repair suggestion${outcome.acceptedCount === 1 ? '' : 's'} ready for Stage 3`);
        if (outcome.unresolvedCount) parts.push(`${outcome.unresolvedCount} item${outcome.unresolvedCount === 1 ? '' : 's'} need clearer evidence`);
        setStatusText(parts.join(' · ') || 'No repairs suggested from verified evidence.');
      }
    } catch (err) {
      if (mounted.current && !controller.signal.aborted) {
        setErrorText(safeMessage(err, 'Room AI unavailable. Your local evidence is safe; continue manually.'));
      }
    } finally {
      if (aiController.current === controller) {
        aiController.current = null;
        if (mounted.current) setBusyAction(null);
      }
    }
  }

  function acceptSuggestion(itemId: string) {
    setErrorText('');
    try {
      const applied = applyRatingSuggestion(draftRef.current, aiStateRef.current, itemId, revisionRef.current);
      change(applied.draft);
      commitAiState(applied.state);
      setStatusText(`Applied suggested rating to ${itemNameById.get(itemId) ?? 'item'}.`);
    } catch (err) {
      setErrorText(safeMessage(err, 'Could not apply rating suggestion. Enter the rating manually.'));
    }
  }

  const aiDisabled = !online || draft.skippedAI || busyAction !== null || saveFailed;
  const repairAiDisabled = !online || draft.skippedAI || busyAction !== null || saveFailed;
  const unverifiedTotal = evidenceSummary.unverifiedPhotos.length + evidenceSummary.unverifiedVoices.length;

  return (
    <View style={styles.section} accessibilityLabel={`${room} voice capture and Room AI`}>
      {/* Connection and evidence status */}
      <View style={ui.card}>
        <View style={ui.between}>
          <Text style={ui.kicker}>VOICE & ROOM AI · {room.toUpperCase()}</Text>
          <View style={[styles.badge, !online ? styles.badgeOffline : draft.skippedAI ? styles.badgeMuted : styles.badgeOnline]}>
            <Text style={[styles.badgeText, !online ? styles.badgeOfflineText : draft.skippedAI ? styles.badgeMutedText : styles.badgeOnlineText]}>
              {!online ? 'Offline · Manual' : draft.skippedAI ? 'AI skipped' : 'Online'}
            </Text>
          </View>
        </View>
        <Text style={ui.caption}>
          {evidenceSummary.verifiedPhotos.length} verified photo{evidenceSummary.verifiedPhotos.length === 1 ? '' : 's'} ·{' '}
          {evidenceSummary.verifiedVoices.length} verified voice clip{evidenceSummary.verifiedVoices.length === 1 ? '' : 's'}
          {unverifiedTotal > 0 ? ` · ${unverifiedTotal} saved locally (upload to include in AI)` : ''}
        </Text>
        {!online && (
          <Text style={ui.body}>
            Offline — capture photos and voice notes locally and enter ratings manually. Reconnecting will not trigger AI automatically.
          </Text>
        )}
        {online && draft.skippedAI && (
          <Text style={ui.body}>
            Room AI skipped — your photos and voice clips stay saved in this draft. Enter ratings manually.
          </Text>
        )}
        {!!errorText && (
          <Text accessibilityRole="alert" style={styles.error}>{errorText}</Text>
        )}
        {!!statusText && (
          <Text accessibilityLiveRegion="polite" style={styles.status}>{statusText}</Text>
        )}
      </View>

      {/* Voice capture and upload card — always available offline and online */}
      <View style={ui.card}>
        <View style={ui.between}>
          <Text style={ui.heading}>Voice observations</Text>
          {targetItemId && (
            <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setTargetItemId(null)}>
              <Text style={[ui.caption, { color: teal, fontWeight: '700' }]}>Switch to whole room</Text>
            </Pressable>
          )}
        </View>
        <Text style={ui.caption}>
          {targetItemId
            ? `Targeted voice retake for: ${itemNameById.get(targetItemId) ?? targetItemId}`
            : `Covers all ${roomItems.length} items in ${room}. Saved locally on this device first.`}
        </Text>

        {recording ? (
          <View style={styles.recordingBox}>
            <View style={ui.between}>
              <Text accessibilityLiveRegion="polite" style={[ui.heading, { color: palette.warning }]}>
                Recording · {formatDuration(elapsedSec * 1000)}
              </Text>
              <Feather name="mic" size={18} color={palette.warning} />
            </View>
            <View style={ui.row}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Stop and save voice recording"
                style={[styles.primaryBtn, styles.half]}
                onPress={() => stopRecording()}
              >
                <Text style={[ui.heading, styles.white]}>Stop & save</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel voice recording"
                style={[styles.secondaryBtn, styles.half]}
                onPress={cancelRecording}
              >
                <Text style={styles.linkText}>Cancel</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={ui.row}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={targetItemId ? `Record voice for ${itemNameById.get(targetItemId) ?? 'item'}` : `Record voice for ${room}`}
              disabled={!target || busyAction !== null}
              accessibilityState={{ disabled: !target || busyAction !== null }}
              style={[styles.secondaryBtn, styles.half, (!target || busyAction !== null) && styles.disabled]}
              onPress={startRecording}
            >
              <Feather name="mic" size={18} color={teal} />
              <Text style={styles.linkText}>Record voice</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Attach audio file"
              disabled={!target || busyAction !== null}
              accessibilityState={{ disabled: !target || busyAction !== null }}
              style={[styles.secondaryBtn, styles.half, (!target || busyAction !== null) && styles.disabled]}
              onPress={() => attachAudio()}
            >
              <Feather name="paperclip" size={18} color={teal} />
              <Text style={styles.linkText}>Attach audio</Text>
            </Pressable>
          </View>
        )}

        {clips.length === 0 ? (
          <Text style={ui.caption}>No voice clips saved for {room} yet.</Text>
        ) : (
          clips.map(clip => {
            const isUploading = uploadingId === clip.mediaId;
            const isPlaying = playingId === clip.mediaId;
            const scopeLabel = clip.scope === 'retake' && clip.itemIds.length === 1
              ? `Retake · ${itemNameById.get(clip.itemIds[0]) ?? clip.itemIds[0]}`
              : `Room walkthrough (${clip.itemIds.length} items)`;
            const uploadLabel = clip.upload === 'verified'
              ? 'Verified'
              : isUploading
                ? (uploadPercent === 100 ? 'Verifying upload…' : `Uploading · ${uploadPercent}%`)
                : clip.upload === 'pending'
                  ? 'Pending retry'
                  : 'Saved on this device';
            return (
              <View key={clip.mediaId} style={styles.clipRow}>
                <View style={ui.between}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={ui.body}>{scopeLabel}</Text>
                    <Text style={ui.caption}>
                      {formatDuration(clip.durationMs)} · {clip.observationDate} · {uploadLabel}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={isPlaying ? 'Stop voice playback' : 'Play voice clip'}
                    style={styles.iconBtn}
                    onPress={() => togglePlayback(clip)}
                  >
                    <Feather name={isPlaying ? 'square' : 'play'} size={17} color={teal} />
                  </Pressable>
                </View>

                {isUploading && (
                  <>
                    <View style={styles.track}>
                      <View style={[styles.bar, { width: `${uploadPercent}%` }]} />
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      style={styles.secondaryBtn}
                      onPress={() => uploadController.current?.abort()}
                    >
                      <Text style={styles.linkText}>Cancel upload</Text>
                    </Pressable>
                  </>
                )}

                {!isUploading && (
                  <View style={styles.clipActions}>
                    {clip.upload !== 'verified' && !saveFailed && (
                      <Pressable
                        accessibilityRole="button"
                        disabled={!online || uploadingId !== null}
                        accessibilityState={{ disabled: !online || uploadingId !== null }}
                        style={[styles.smallPrimary, (!online || uploadingId !== null) && styles.disabled]}
                        onPress={() => startUpload(clip)}
                      >
                        <Text style={styles.smallPrimaryText}>
                          {clip.upload === 'pending' ? 'Retry upload' : 'Upload'}
                        </Text>
                      </Pressable>
                    )}
                    <Pressable
                      accessibilityRole="button"
                      disabled={busyAction !== null || uploadingId !== null}
                      style={styles.smallBtn}
                      onPress={() => attachAudio(clip)}
                    >
                      <Text style={styles.smallBtnText}>Replace</Text>
                    </Pressable>
                    {clip.upload !== 'verified' && (
                      <Pressable
                        accessibilityRole="button"
                        disabled={busyAction !== null || uploadingId !== null}
                        style={styles.smallBtn}
                        onPress={() => removeClip(clip)}
                      >
                        <Text style={[styles.smallBtnText, { color: palette.danger }]}>Remove</Text>
                      </Pressable>
                    )}
                  </View>
                )}
              </View>
            );
          })
        )}
      </View>

      {/* Explicit Room AI Actions — never fires automatically */}
      <View style={ui.card}>
        <Text style={ui.heading}>Room AI assistance</Text>
        <Text style={ui.caption}>
          Uses verified photos and voice clips for {room}. Suggestions never overwrite manual ratings or choices.
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Analyze ${room} evidence`}
          disabled={aiDisabled}
          accessibilityState={{ disabled: aiDisabled }}
          style={[styles.primaryBtn, aiDisabled && styles.disabled]}
          onPress={() => runRoomAI('rating')}
        >
          <Text style={[ui.heading, styles.white]}>
            {busyAction === 'rating' ? 'Analyzing evidence…' : 'Analyze room evidence'}
          </Text>
        </Pressable>

        {retakeGroups.map(({ purpose, entries }) => (
          <Pressable
            key={purpose}
            accessibilityRole="button"
            disabled={aiDisabled}
            accessibilityState={{ disabled: aiDisabled }}
            style={[styles.secondaryBtn, aiDisabled && styles.disabled]}
            onPress={() => runRoomAI(purpose, entries.map(entry => entry.itemId))}
          >
            <Text style={styles.linkText}>
              Resubmit {entries.length} unresolved {purpose === 'rating' ? 'rating' : 'repair'} {entries.length === 1 ? 'item' : 'items'}
            </Text>
          </Pressable>
        ))}

        <View style={ui.row}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Suggest repairs for ${room}`}
            disabled={repairAiDisabled}
            accessibilityState={{ disabled: repairAiDisabled }}
            style={[styles.secondaryBtn, styles.half, repairAiDisabled && styles.disabled]}
            onPress={() => runRoomAI('repair')}
          >
            <Text style={styles.linkText}>
              {busyAction === 'repair' ? 'Checking repairs…' : 'Suggest repairs'}
            </Text>
          </Pressable>
          {onSkipAI && !draft.skippedAI && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Skip AI"
              style={[styles.ghostBtn, styles.half]}
              onPress={() => setConfirmingSkip(true)}
            >
              <Text style={styles.linkText}>Skip AI</Text>
            </Pressable>
          )}
        </View>
        {!online && !errorText && (
          <Text style={ui.caption}>Offline — reconnect to run Room AI, or continue entering ratings manually.</Text>
        )}
        {online && draft.skippedAI && !errorText && (
          <Text style={ui.caption}>Room AI was skipped for this draft. Enter ratings manually.</Text>
        )}
        {saveFailed && (
          <Text accessibilityRole="alert" style={styles.error}>
            Unsaved local edits block Room AI. Resolve saving above first.
          </Text>
        )}
        {!!errorText && (
          <Text accessibilityRole="alert" style={styles.error}>{errorText}</Text>
        )}
        {!!statusText && (
          <Text accessibilityLiveRegion="polite" style={styles.status}>{statusText}</Text>
        )}
      </View>

      {/* Targeted retakes for missing or uncertain items */}
      {roomUnresolved.length > 0 && (
        <View style={ui.card}>
          <Text style={ui.kicker}>TARGETED RETAKES · {roomUnresolved.length}</Text>
          <Text style={ui.caption}>
            Add specific evidence for these items, upload it, then tap Resubmit above—or enter ratings manually.
          </Text>
          {roomUnresolved.map(retake => (
            <View key={retake.purpose + ':' + retake.itemId} style={styles.retakeRow}>
              <View style={ui.between}>
                <Text style={[ui.heading, { flex: 1 }]}>{retake.name} · {retake.purpose === 'rating' ? 'Rating' : 'Repair'}</Text>
                <Text style={styles.warnBadge}>{CODE_BADGES[retake.code] ?? 'Needs retake'}</Text>
              </View>
              <Text style={ui.body}>{retake.prompt}</Text>
              <View style={ui.row}>
                {(retake.retakeKind === 'voice' || retake.retakeKind === 'photo_or_voice') && (
                  <Pressable
                    accessibilityRole="button"
                    style={styles.smallBtn}
                    onPress={() => {
                      setTargetItemId(retake.itemId);
                      setStatusText(`Voice capture scoped to ${retake.name}.`);
                    }}
                  >
                    <Text style={styles.smallBtnText}>Record voice for item</Text>
                  </Pressable>
                )}
                {(retake.retakeKind === 'photo' || retake.retakeKind === 'photo_or_voice') && onRequestPhotoRetake && (
                  <Pressable
                    accessibilityRole="button"
                    style={styles.smallBtn}
                    onPress={() => onRequestPhotoRetake(retake.itemId)}
                  >
                    <Text style={styles.smallBtnText}>Take photo</Text>
                  </Pressable>
                )}
              </View>
            </View>
          ))}
        </View>
      )}

      {/* Grounded rating suggestions — strictly separate from manual ratings */}
      {!draft.skippedAI && roomRatings.length > 0 && (
        <View style={ui.card}>
          <Text style={ui.kicker}>RATING SUGGESTIONS · {roomRatings.length}</Text>
          {roomRatings.map(({ item, stored }) => {
            const currentObs = obsById.get(item.itemId);
            const status = ratingSuggestionStatus(stored, currentObs, effectiveRevision);
            const sug = stored.suggestion;
            const statusLabel =
              status === 'accepted'
                ? 'Used'
                : status === 'overridden'
                  ? 'Manual override'
                  : status === 'stale'
                    ? 'Stale — re-analyze'
                    : 'Pending review';
            return (
              <View key={item.itemId} style={styles.suggestionRow}>
                <View style={ui.between}>
                  <Text style={[ui.heading, { flex: 1 }]}>{item.name}</Text>
                  <Text style={ui.caption}>{formatSourceLabel(sug.source)}</Text>
                </View>
                <View style={ui.between}>
                  <Text style={[ui.body, { fontWeight: '700', color: sug.value === 1 ? '#af3426' : teal }]}>
                    Suggested: {sug.value}/5 · {SCORE_LABELS[sug.value]}
                  </Text>
                  <Text style={status === 'stale' ? styles.warnBadge : ui.caption}>{statusLabel}</Text>
                </View>
                <Text style={ui.caption}>Observed: {sug.observation}</Text>
                <Text style={ui.body}>{sug.reason}</Text>
                <Text style={ui.caption}>
                  Your choice: {currentObs?.state === 'rated'
                    ? `${currentObs.rating}/5 (${SCORE_LABELS[currentObs.rating]})`
                    : currentObs?.state === 'not_inspected'
                      ? 'Not inspected'
                      : 'Not rated yet'}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Use suggested rating ${sug.value} for ${item.name}`}
                  disabled={status === 'stale'}
                  accessibilityState={{ disabled: status === 'stale' }}
                  style={[styles.secondaryBtn, status === 'stale' && styles.disabled]}
                  onPress={() => acceptSuggestion(item.itemId)}
                >
                  <Text style={styles.linkText}>
                    {status === 'accepted' ? `Using ${sug.value}/5` : `Use rating ${sug.value}/5`}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </View>
      )}

      {/* Grounded repair/replace suggestions — forwarded to P1 Stage 3 */}
      {roomRepairs.length > 0 && (
        <View style={ui.card}>
          <Text style={ui.kicker}>REPAIR SUGGESTIONS · {roomRepairs.length}</Text>
          <Text style={ui.caption}>
            Evidence-backed suggestions kept separate from your selection. Review and apply in Stage 3 · Choose repairs.
          </Text>
          {roomRepairs.map(({ item, suggestion }) => (
            <View key={item.itemId} style={styles.suggestionRow}>
              <View style={ui.between}>
                <Text style={[ui.heading, { flex: 1 }]}>{item.name}</Text>
                <Text style={[ui.kicker, { color: suggestion.action === 'replace' ? palette.danger : teal }]}>
                  {suggestion.action.toUpperCase()} · {formatSourceLabel(suggestion.source).toUpperCase()}
                </Text>
              </View>
              <Text style={ui.caption}>Observed: {suggestion.observation}</Text>
              <Text style={ui.body}>{suggestion.reason}</Text>
            </View>
          ))}
        </View>
      )}

      {confirmingSkip && onSkipAI && (
        <ConfirmSkipModal
          cancel={() => setConfirmingSkip(false)}
          confirm={() => {
            aiController.current?.abort();
            setConfirmingSkip(false);
            onSkipAI();
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 10 },
  badge: { borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4 },
  badgeOnline: { backgroundColor: palette.primarySoft },
  badgeOnlineText: { color: teal, fontSize: 12, fontWeight: '700' },
  badgeOffline: { backgroundColor: palette.warningSoft },
  badgeOfflineText: { color: palette.warning, fontSize: 12, fontWeight: '700' },
  badgeMuted: { backgroundColor: palette.surfaceSubtle },
  badgeMutedText: { color: muted, fontSize: 12, fontWeight: '700' },
  badgeText: { fontSize: 12, fontWeight: '700' },
  error: { color: palette.warning, fontSize: 13.5, lineHeight: 19, fontWeight: '600' },
  status: { color: teal, fontSize: 13.5, lineHeight: 19, fontWeight: '600' },
  recordingBox: { padding: 12, borderRadius: 12, backgroundColor: palette.warningSoft, borderWidth: 1, borderColor: palette.warningBorder, gap: 10 },
  primaryBtn: {
    backgroundColor: teal,
    borderRadius: 14,
    padding: 12,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtn: {
    backgroundColor: palette.primarySoft,
    borderWidth: 1,
    borderColor: palette.primaryBorder,
    borderRadius: 14,
    padding: 12,
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  ghostBtn: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: palette.line,
    backgroundColor: palette.surface,
    padding: 12,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  half: { flex: 1 },
  white: { color: 'white', textAlign: 'center' },
  linkText: { color: teal, fontSize: 15, fontWeight: '600', textAlign: 'center' },
  disabled: { opacity: 0.45 },
  clipRow: { borderTopWidth: 1, borderColor: line, paddingTop: 10, gap: 8 },
  iconBtn: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: palette.surfaceSubtle,
    borderWidth: 1,
    borderColor: palette.line,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clipActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  smallPrimary: {
    backgroundColor: teal,
    borderRadius: 10,
    paddingHorizontal: 14,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  smallPrimaryText: { color: 'white', fontSize: 14, fontWeight: '600' },
  smallBtn: {
    backgroundColor: palette.surfaceSubtle,
    borderWidth: 1,
    borderColor: palette.line,
    borderRadius: 10,
    paddingHorizontal: 12,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  smallBtnText: { color: teal, fontSize: 14, fontWeight: '600' },
  track: { height: 5, borderRadius: 3, backgroundColor: line },
  bar: { height: 5, borderRadius: 3, backgroundColor: teal },
  retakeRow: {
    borderTopWidth: 1,
    borderColor: line,
    paddingTop: 10,
    gap: 6,
  },
  suggestionRow: {
    borderTopWidth: 1,
    borderColor: line,
    paddingTop: 10,
    gap: 6,
  },
  warnBadge: {
    color: palette.warning,
    backgroundColor: palette.warningSoft,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
    fontSize: 12,
    fontWeight: '700',
    overflow: 'hidden',
  },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(23, 17, 21, 0.44)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  dialog: { maxWidth: 400, width: '100%', padding: 22, gap: 14 },
});
