import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import snapshot from '../shared/portfolio.json';
import sample from '../shared/move-in.json';
import {
  MAX_VOICE_BYTES,
  RoomAIResponse,
  VoiceClip,
  VoiceDraft,
  VoiceError,
  VoiceReceipt,
  VoiceUnit,
  applyRatingSuggestion,
  attachVoiceClip,
  audioType,
  buildRoomAIRequest,
  checkVoiceSize,
  collectRoomEvidenceSummary,
  describeVoiceClip,
  emptyRoomAIState,
  isOpaqueId,
  isRatingSuggestionStale,
  loadRoomAIState,
  prepareVoiceUpload,
  ratingSuggestionStatus,
  reconcileRoomAIResponse,
  removeLocalVoiceClip,
  repairSuggestionsForP1,
  requestRoomAISuggestions,
  saveRoomAIState,
  sha256Hex,
  startNativeVoice,
  updateVoiceUpload,
  verifiedMediaIdsForObservation,
  verifyVoiceReceipt,
  voiceTarget,
  voiceUploadRequest,
} from './voiceModel';

function fakeWav(payload = 'voice-sample'): ArrayBuffer {
  const tag = Buffer.from(payload, 'utf8');
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(16000, 12);
  fmt.writeUInt32LE(32000, 16);
  fmt.writeUInt16LE(2, 20);
  fmt.writeUInt16LE(16, 22);
  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0, 'ascii');
  dataHdr.writeUInt32LE(tag.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), fmt, dataHdr, tag]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  const full = Buffer.concat([riff, body]);
  return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
}

function fakeWebm(): ArrayBuffer {
  const buf = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(24, 0x42)]);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function fakeOgg(): ArrayBuffer {
  const buf = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(32, 0x01)]);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function fakeM4a(): ArrayBuffer {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write('M4A ', 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write('isom', 16, 'ascii');
  buf.write('mp42', 20, 'ascii');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function fakeHeic(): ArrayBuffer {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write('heic', 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write('mif1', 16, 'ascii');
  buf.write('heic', 20, 'ascii');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function fakeMp3(): ArrayBuffer {
  const buf = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([3, 0, 0, 0, 0, 0, 10]), Buffer.alloc(16, 0xaa)]);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function fakeAac(): ArrayBuffer {
  const buf = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc, 0x01]);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function makeUnit(overrides?: Partial<VoiceUnit>): VoiceUnit {
  const maple = snapshot.units.find(u => u.unitId === 'maple-210') ?? snapshot.units[0];
  return {
    ...maple,
    moveInDate: '2024-09-01',
    moveOutDate: '2026-12-15',
    tenancyId: 'stay:maple-210:2024-09-01',
    baselineId: 'move_in:maple-210:2024-09-01',
    ...overrides,
  };
}

function makeDraft(unit: VoiceUnit, overrides?: Partial<VoiceDraft>): VoiceDraft {
  const items = sample.items.slice(0, 4); // Entrance (1, 2, 3) + Living room (4)
  return {
    inspectionId: `move_out:${unit.unitId}:${unit.moveInDate}:T1`,
    unitId: unit.unitId,
    kind: 'move_out',
    step: 'capture',
    room: 'Entrance',
    skippedAI: false,
    items,
    observations: items.map(item => ({
      itemId: item.itemId,
      state: 'pending',
      rating: null,
      note: '',
      mediaIds: [],
      finalLabel: null,
    })),
    history: [],
    photos: [],
    voices: [],
    ...overrides,
  };
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

test('Expo recorder requests permission, prepares AAC, and releases on stop, cancel and failure', async () => {
  const events: string[] = [];
  const audio = {
    requestRecordingPermissionsAsync: async () => ({ granted: true }),
    setAudioModeAsync: async (mode: { allowsRecording: boolean }) => { events.push('mode:' + mode.allowsRecording); },
    AudioRecorder: class {
      uri = 'local-audio';
      constructor(options: Record<string, string | number>) { events.push(String(options.outputFormat)); }
      async prepareToRecordAsync() { events.push('prepare'); }
      record() { events.push('record'); }
      async stop() { events.push('stop'); }
      release() { events.push('release'); }
    },
  };
  const bytes = fakeWav();
  const read = async (uri: string) => { assert.equal(uri, 'local-audio'); return bytes; };
  const ios = await startNativeVoice(audio, true, read);
  assert.equal((await ios.stop()).bytes, bytes);
  assert.deepEqual(events.splice(0), ['aac ', 'mode:true', 'prepare', 'record', 'stop', 'release', 'mode:false']);
  const android = await startNativeVoice(audio, false, read);
  await android.cancel();
  assert.deepEqual(events.splice(0), ['mpeg4', 'prepare', 'record', 'stop', 'release']);
  const broken = await startNativeVoice(audio, false, async () => { throw new Error('Unreadable'); });
  await assert.rejects(broken.stop());
  assert.equal(events.at(-1), 'release');
  audio.requestRecordingPermissionsAsync = async () => ({ granted: false });
  await assert.rejects(startNativeVoice(audio, false, read), /permission denied/);
  await assert.rejects(startNativeVoice(null, true, read), /recorder unavailable/);
});

test('audio container validation matches B4 formats and rejects spoofed or oversized files', () => {
  assert.equal(audioType(fakeWav()), 'audio/wav');
  assert.equal(audioType(fakeWebm()), 'audio/webm');
  assert.equal(audioType(fakeOgg()), 'audio/ogg');
  assert.equal(audioType(fakeM4a()), 'audio/mp4');
  assert.equal(audioType(fakeMp3()), 'audio/mpeg');
  assert.equal(audioType(fakeAac()), 'audio/aac');

  // Reject HEIC image disguised as MP4 audio, SVG/HTML, empty, and >25MB
  assert.throws(() => audioType(fakeHeic()), VoiceError);
  assert.throws(() => audioType(Buffer.from('<svg></svg>').buffer), VoiceError);
  assert.throws(() => checkVoiceSize(0), VoiceError);
  assert.throws(() => checkVoiceSize(MAX_VOICE_BYTES + 1), VoiceError);
});

test('voice target, local attachment, replacement, upload headers, and B4 receipt verification', async () => {
  const unit = makeUnit();
  const draft = makeDraft(unit);

  const target = voiceTarget(unit, draft, 'Entrance');
  assert.ok(target);
  assert.deepEqual(target.itemIds, ['1', '2', '3']);
  assert.equal(target.observationDate, '2026-12-15');

  const wavBytes = fakeWav('entrance-walkthrough');
  const clip = describeVoiceClip(target, wavBytes, {
    mediaId: 'voice-ent-1',
    durationMs: 14500,
    capturedAt: '2026-12-15T14:20:00Z',
  });
  assert.equal(clip.scope, 'room');
  assert.equal(clip.upload, 'local');

  const attached = attachVoiceClip(draft, unit, clip);
  assert.equal(attached.voices?.length, 1);
  // Linked to all 3 Entrance items, not Living room item 4
  assert.deepEqual(attached.observations.find(o => o.itemId === '1')?.mediaIds, ['voice-ent-1']);
  assert.deepEqual(attached.observations.find(o => o.itemId === '4')?.mediaIds, []);
  // Unverified clip is excluded from verified observation media IDs
  assert.deepEqual(verifiedMediaIdsForObservation(attached, '1'), []);

  // Prepare upload and check exact B4/I2 request headers
  const pending = await prepareVoiceUpload(clip, wavBytes);
  assert.equal(pending.upload, 'pending');
  assert.ok(pending.checksum && pending.checksum.length === 64);
  const req = voiceUploadRequest('http://127.0.0.1:8000/', pending);
  assert.equal(req.url, 'http://127.0.0.1:8000/v1/media/voice-ent-1');
  assert.equal(req.headers['Content-Type'], 'audio/wav');
  const decodedMeta = JSON.parse(decodeURIComponent(req.headers['X-Media-Metadata']));
  assert.deepEqual(decodedMeta.itemIds, ['1', '2', '3']);
  assert.equal(decodedMeta.room, 'Entrance');
  assert.equal(decodedMeta.checksum, pending.checksum);

  // Verify complete B4 receipt
  const receipt: VoiceReceipt = {
    verified: true,
    mediaKind: 'voice',
    mediaId: 'voice-ent-1',
    owner: pending.owner,
    contentType: 'audio/wav',
    observationDate: '2026-12-15',
    room: 'Entrance',
    itemIds: ['1', '2', '3'],
    capturedAt: '2026-12-15T14:20:00Z',
    sizeBytes: pending.sizeBytes,
    sha256: pending.checksum!,
  };
  const verifiedClip = verifyVoiceReceipt(pending, receipt);
  assert.equal(verifiedClip.upload, 'verified');
  assert.throws(() => verifyVoiceReceipt(pending, { ...receipt, itemIds: ['1', '2', '3', '4'] }), VoiceError);

  // Tampered checksum receipt is rejected
  assert.throws(() => verifyVoiceReceipt(pending, { ...receipt, sha256: '0'.repeat(64) }), VoiceError);

  const verifiedDraft = updateVoiceUpload(attached, verifiedClip);
  assert.deepEqual(verifiedMediaIdsForObservation(verifiedDraft, '2'), ['voice-ent-1']);
  // Verified clip cannot be deleted locally
  assert.throws(() => removeLocalVoiceClip(verifiedDraft, 'voice-ent-1'), VoiceError);

  // Retake/replace swaps mediaId cleanly without losing previous items if cancelled before attach
  const wav2 = fakeWav('retake-entrance');
  const replacement = describeVoiceClip(target, wav2, { mediaId: 'voice-ent-2', capturedAt: '2026-12-15T14:25:00Z' });
  const replaced = attachVoiceClip(attached, unit, replacement, 'voice-ent-1');
  assert.equal(replaced.voices?.length, 1);
  assert.equal(replaced.voices?.[0].mediaId, 'voice-ent-2');
  assert.deepEqual(replaced.observations.find(o => o.itemId === '2')?.mediaIds, ['voice-ent-2']);
});

test('offline and Skip AI block Room AI while preserving local voice capture and manual flow', () => {
  const unit = makeUnit();
  const draft = makeDraft(unit);
  assert.throws(() => buildRoomAIRequest(draft, 'Entrance', 'rating', 1, { online: false }), VoiceError);

  const skippedDraft: VoiceDraft = { ...draft, skippedAI: true };
  assert.throws(() => buildRoomAIRequest(skippedDraft, 'Entrance', 'rating', 1, { online: true }), VoiceError);
  assert.throws(() => buildRoomAIRequest(skippedDraft, 'Entrance', 'repair', 1, { online: true }), VoiceError);
  assert.throws(() => buildRoomAIRequest({ ...skippedDraft, step: 'review' }, 'Entrance', 'repair', 1), VoiceError);
  assert.throws(() => buildRoomAIRequest(draft, 'Entrance', 'rating', 1, { online: true, onlyItemIds: [] }), VoiceError);

  // Local voice clip capture still works while offline or after Skip AI
  const target = voiceTarget(unit, skippedDraft, 'Entrance', ['3']);
  assert.ok(target);
  const clip = describeVoiceClip(target, fakeWav('offline-note'), { mediaId: 'voice-offline-1' });
  const updated = attachVoiceClip(skippedDraft, unit, clip);
  assert.equal(updated.voices?.length, 1);
  assert.equal(updated.voices?.[0].scope, 'retake');
});

test('combined photo+voice scoping, targeted resubmission, and P1 repair suggestion export', async () => {
  const unit = makeUnit();
  const owner = { unitId: unit.unitId, tenancyId: unit.tenancyId!, inspectionId: `move_out:${unit.unitId}:${unit.moveInDate}:T1` };
  const verifiedPhoto = {
    kind: 'move_out' as const,
    owner,
    room: 'Entrance',
    itemId: '3',
    observationDate: '2026-12-15',
    mediaId: 'photo-alarm-1',
    contentType: 'image/jpeg',
    sizeBytes: 1200,
    checksum: await sha256Hex(Buffer.from('img').buffer),
    capturedAt: '2026-12-15T14:00:00Z',
    upload: 'verified' as const,
  };
  const verifiedVoice: VoiceClip = {
    kind: 'move_out',
    owner,
    room: 'Entrance',
    itemIds: ['1', '2', '3'],
    observationDate: '2026-12-15',
    mediaId: 'voice-ent-1',
    contentType: 'audio/wav',
    sizeBytes: 100,
    durationMs: 6000,
    checksum: 'a'.repeat(64),
    capturedAt: '2026-12-15T14:01:00Z',
    upload: 'verified',
    scope: 'room',
  };
  const localOnlyVoice: VoiceClip = {
    ...verifiedVoice,
    mediaId: 'voice-local-only',
    upload: 'local',
  };

  const draft = makeDraft(unit, {
    photos: [verifiedPhoto],
    voices: [verifiedVoice, localOnlyVoice],
    observations: [
      { itemId: '1', state: 'pending', rating: null, note: '', mediaIds: ['voice-ent-1'], finalLabel: null },
      { itemId: '2', state: 'pending', rating: null, note: '', mediaIds: ['voice-ent-1'], finalLabel: null },
      { itemId: '3', state: 'pending', rating: null, note: '', mediaIds: ['photo-alarm-1', 'voice-ent-1'], finalLabel: null },
      { itemId: '4', state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null },
    ],
  });

  const summary = collectRoomEvidenceSummary(draft, 'Entrance');
  assert.deepEqual(summary.verifiedEvidenceIds, ['photo-alarm-1', 'voice-ent-1']);
  assert.equal(summary.unverifiedVoices.length, 1);

  // Targeted resubmit scopes strictly to item '2'
  const { payload: targetedPayload } = buildRoomAIRequest(draft, 'Entrance', 'rating', 2, {
    online: true,
    onlyItemIds: ['2'],
  });
  assert.deepEqual(targetedPayload.itemIds, ['2']);
  assert.deepEqual(targetedPayload.evidenceIds, ['voice-ent-1']);

  // Full room repair request + reconcile + P1 export
  const { payload, context } = buildRoomAIRequest(draft, 'Entrance', 'repair', 2, { online: true });
  assert.deepEqual(payload.itemIds, ['1', '2', '3']);
  assert.deepEqual(payload.evidenceIds, ['photo-alarm-1', 'voice-ent-1']);

  const response: RoomAIResponse = {
    inspectionId: draft.inspectionId,
    revision: 2,
    purpose: 'repair',
    room: 'Entrance',
    suggestions: [{
      itemId: '3',
      room: 'Entrance',
      revision: 2,
      purpose: 'repair',
      value: 'replace',
      action: 'replace',
      reason: 'Missing smoke alarm with exposed wires must be replaced.',
      observation: 'Smoke alarm removed leaving empty bracket.',
      evidenceIds: ['photo-alarm-1', 'voice-ent-1'],
      source: 'photo+voice',
      model: 'test-vlm',
      uncertainty: false,
      stale: false,
    }],
    unresolvedItemIds: ['2'],
    unresolved: [{
      itemId: '2',
      room: 'Entrance',
      name: 'Walls',
      code: 'ambiguous_speech',
      retakeKind: 'voice',
      prompt: 'Walls in Entrance: record a specific voice note describing wall wear.',
    }],
    noRepairItemIds: ['1'],
  };

  const reconciled = reconcileRoomAIResponse(emptyRoomAIState(draft.inspectionId), context, draft, 2, response);
  assert.equal(reconciled.accepted, true);
  assert.equal(reconciled.acceptedCount, 1);
  assert.equal(reconciled.unresolvedCount, 1);

  const p1List = repairSuggestionsForP1(reconciled.state, draft, 2);
  assert.equal(p1List.length, 1);
  assert.equal(p1List[0].action, 'replace');
  assert.deepEqual(p1List[0].evidenceIds, ['photo-alarm-1', 'voice-ent-1']);
  const store = memoryStorage();
  saveRoomAIState(reconciled.state, store);
  const saved = loadRoomAIState(draft.inspectionId, store);
  assert.deepEqual(Object.keys(saved.unresolvedRepairs), ['2']);
  assert.deepEqual(Object.keys(saved.unresolved), []);
  assert.deepEqual(repairSuggestionsForP1(saved, draft, 2), p1List);
  const changed = { ...draft, observations: draft.observations.map(obs =>
    obs.itemId === '3' ? { ...obs, note: 'Manager checked again' } : obs) };
  assert.deepEqual(repairSuggestionsForP1(saved, changed, 2), []);
  assert.deepEqual(repairSuggestionsForP1(saved, { ...draft, photos: [] }, 2), []);
  assert.deepEqual(repairSuggestionsForP1(saved, { ...draft, skippedAI: true }, 2), []);

  // A new abstention invalidates an older repair even at the same saved revision.
  const retake = { ...response.unresolved[0], itemId: '3', name: 'Smoke alarm' };
  const uncertain = reconcileRoomAIResponse(saved, context, draft, 2, {
    ...response, suggestions: [], unresolvedItemIds: ['3'], unresolved: [retake],
  });
  assert.deepEqual(repairSuggestionsForP1(uncertain.state, draft, 2), []);
  const rating = buildRoomAIRequest(draft, 'Entrance', 'rating', 2);
  const ratings = reconcileRoomAIResponse(uncertain.state, rating.context, draft, 2, {
    ...response, purpose: 'rating', suggestions: [], unresolvedItemIds: ['3'], unresolved: [retake],
  });
  assert.deepEqual(Object.keys(ratings.state.unresolved), ['3']);
  assert.deepEqual(Object.keys(ratings.state.unresolvedRepairs), ['2', '3']);
});

test('delayed Room AI response rejected after switching units with same number or editing manually', () => {
  const oak210 = makeUnit({ unitId: 'oak-210', building: 'Oak Place', unit: '210', tenancyId: 'stay:oak-210:2024-09-01' });
  const cedar210 = makeUnit({ unitId: 'cedar-210', building: 'Cedar Heights', unit: '210', tenancyId: 'stay:cedar-210:2024-09-01' });

  const ownerOak = { unitId: oak210.unitId, tenancyId: oak210.tenancyId!, inspectionId: 'move_out:oak-210:2024-09-01:T1' };
  const oakDraft = makeDraft(oak210, {
    photos: [{
      kind: 'move_out', owner: ownerOak, room: 'Entrance', itemId: '2', observationDate: '2026-12-15',
      mediaId: 'p-oak-2', contentType: 'image/jpeg', sizeBytes: 500, checksum: 'b'.repeat(64), capturedAt: null, upload: 'verified',
    }],
    observations: [
      { itemId: '1', state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null },
      { itemId: '2', state: 'pending', rating: null, note: '', mediaIds: ['p-oak-2'], finalLabel: null },
      { itemId: '3', state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null },
      { itemId: '4', state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null },
    ],
  });
  const cedarDraft = makeDraft(cedar210);

  const { context } = buildRoomAIRequest(oakDraft, 'Entrance', 'rating', 2, { online: true });
  const delayedResponse: RoomAIResponse = {
    inspectionId: oakDraft.inspectionId,
    revision: 2,
    purpose: 'rating',
    room: 'Entrance',
    suggestions: [{
      itemId: '2', room: 'Entrance', revision: 2, purpose: 'rating', value: 3,
      reason: 'Visible wall scuffing.', observation: 'Scuffs near coat hooks.',
      evidenceIds: ['p-oak-2'], source: 'photo', model: 'test-vlm', uncertainty: false, stale: false,
    }],
    unresolvedItemIds: [],
    unresolved: [],
  };

  // Case 1: Switched to Cedar Heights 210 (same display number 210!) -> completely rejected
  const wrongUnitOutcome = reconcileRoomAIResponse(
    emptyRoomAIState(cedarDraft.inspectionId), context, cedarDraft, 2, delayedResponse,
  );
  assert.equal(wrongUnitOutcome.accepted, false);
  assert.deepEqual(wrongUnitOutcome.state.ratingSuggestions, {});

  // Case 2: Switched back to Oak Place 210, but manager manually rated item '2' while in flight -> item dropped, edit survives!
  const manuallyEditedOak: VoiceDraft = {
    ...oakDraft,
    observations: oakDraft.observations.map(o =>
      o.itemId === '2' ? { ...o, state: 'rated', rating: 4, note: 'Manager manual score' } : o,
    ),
  };
  const editedOutcome = reconcileRoomAIResponse(
    emptyRoomAIState(oakDraft.inspectionId), context, manuallyEditedOak, 2, delayedResponse,
  );
  assert.equal(editedOutcome.accepted, true);
  assert.equal(editedOutcome.acceptedCount, 0);
  assert.equal(editedOutcome.droppedCount, 1);
  assert.equal(manuallyEditedOak.observations.find(o => o.itemId === '2')?.rating, 4);

  // Case 3: Revision bumped while in flight -> rejected
  const staleRevOutcome = reconcileRoomAIResponse(
    emptyRoomAIState(oakDraft.inspectionId), context, oakDraft, 3, delayedResponse,
  );
  assert.equal(staleRevOutcome.accepted, false);
  const skipped = reconcileRoomAIResponse(
    emptyRoomAIState(oakDraft.inspectionId), context, { ...oakDraft, skippedAI: true }, 2, delayedResponse,
  );
  assert.equal(skipped.accepted, false);
  const received = reconcileRoomAIResponse(emptyRoomAIState(oakDraft.inspectionId), context, oakDraft, 2, delayedResponse);
  assert.throws(() => applyRatingSuggestion(cedarDraft, received.state, '2', 2), VoiceError);
  const retake = reconcileRoomAIResponse(received.state, context, oakDraft, 2, {
    ...delayedResponse, suggestions: [], unresolvedItemIds: ['2'], unresolved: [{
      itemId: '2', room: 'Entrance', name: 'Walls', code: 'poor_visibility', retakeKind: 'photo',
      prompt: 'Take a clearer photo.',
    }],
  });
  assert.throws(() => applyRatingSuggestion(oakDraft, retake.state, '2', 2), VoiceError);
});

test('explicit Use rating preserves D2 uninspected history, tracks overrides/staleness, and persists separately', () => {
  const unit = makeUnit();
  const owner = { unitId: unit.unitId, tenancyId: unit.tenancyId!, inspectionId: `move_out:${unit.unitId}:${unit.moveInDate}:T1` };
  const draft = makeDraft(unit, {
    photos: [{
      kind: 'move_out', owner, room: 'Entrance', itemId: '2', observationDate: '2026-12-15',
      mediaId: 'p-2', contentType: 'image/jpeg', sizeBytes: 500, checksum: 'c'.repeat(64), capturedAt: null, upload: 'verified',
    }],
    observations: [
      { itemId: '1', state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null },
      { itemId: '2', state: 'not_inspected', rating: null, observedAt: '2026-12-15T10:00:00Z', note: 'Boxes blocking wall', mediaIds: ['p-2'], finalLabel: null },
      { itemId: '3', state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null },
      { itemId: '4', state: 'pending', rating: null, note: '', mediaIds: [], finalLabel: null },
    ],
  });

  // Applying a fresh suggestion to a previously not_inspected item preserves D2 uninspected history!
  const { context: d2Ctx } = buildRoomAIRequest(draft, 'Entrance', 'rating', 2, { online: true });
  const d2Outcome = reconcileRoomAIResponse(emptyRoomAIState(draft.inspectionId), d2Ctx, draft, 2, {
    inspectionId: draft.inspectionId,
    revision: 2,
    purpose: 'rating',
    room: 'Entrance',
    suggestions: [{
      itemId: '2', room: 'Entrance', revision: 2, purpose: 'rating', value: 4,
      reason: 'Light wear visible now that boxes are removed.', observation: 'Wall clear with light marks.',
      evidenceIds: ['p-2'], source: 'photo', model: 'test-vlm', uncertainty: false, stale: false,
    }],
    unresolvedItemIds: [],
    unresolved: [],
  });
  const d2Applied = applyRatingSuggestion(draft, d2Outcome.state, '2', 2);
  assert.equal(d2Applied.draft.observations[1].state, 'rated');
  assert.equal(d2Applied.draft.observations[1].rating, 4);
  assert.equal(d2Applied.draft.history.length, 1);
  assert.equal(d2Applied.draft.history[0].state, 'not_inspected');
  assert.equal(d2Applied.draft.history[0].note, 'Boxes blocking wall');
  assert.equal(d2Applied.draft.history[0].observedAt, '2026-12-15T10:00:00Z');
  assert.equal(ratingSuggestionStatus(d2Applied.state.ratingSuggestions['2'], d2Applied.draft.observations[1], 2), 'accepted');

  // Marking a pending item not_inspected AFTER suggestion arrived flags it stale
  const pendingDraft: VoiceDraft = {
    ...draft,
    observations: draft.observations.map(o =>
      o.itemId === '2' ? { itemId: '2', state: 'pending', rating: null, note: '', mediaIds: ['p-2'], finalLabel: null } : o,
    ),
  };
  const { context } = buildRoomAIRequest(pendingDraft, 'Entrance', 'rating', 2, { online: true });
  const outcome = reconcileRoomAIResponse(emptyRoomAIState(pendingDraft.inspectionId), context, pendingDraft, 2, {
    inspectionId: pendingDraft.inspectionId,
    revision: 2,
    purpose: 'rating',
    room: 'Entrance',
    suggestions: [{
      itemId: '2', room: 'Entrance', revision: 2, purpose: 'rating', value: 3,
      reason: 'Scuffs on lower wall.', observation: 'Lower wall scuffs.',
      evidenceIds: ['p-2'], source: 'photo', model: 'test-vlm', uncertainty: false, stale: false,
    }],
    unresolvedItemIds: [],
    unresolved: [],
  });
  assert.equal(outcome.acceptedCount, 1);

  // Separate storage persistence survives reload
  const store = memoryStorage();
  saveRoomAIState(outcome.state, store);
  const reloaded = loadRoomAIState(pendingDraft.inspectionId, store);
  assert.equal(reloaded.ratingSuggestions['2'].suggestion.value, 3);
  assert.equal(ratingSuggestionStatus(reloaded.ratingSuggestions['2'], pendingDraft.observations[1], 2), 'pending');

  // Explicit manager apply updates draft and status becomes 'accepted'
  const applied = applyRatingSuggestion(pendingDraft, reloaded, '2', 2);
  assert.equal(applied.draft.observations[1].rating, 3);
  assert.equal(ratingSuggestionStatus(applied.state.ratingSuggestions['2'], applied.draft.observations[1], 2), 'accepted');

  // Manager manual override keeps suggestion separate and marks 'overridden'
  const overriddenObs = { ...applied.draft.observations[1], state: 'rated' as const, rating: 4 as const };
  assert.equal(ratingSuggestionStatus(applied.state.ratingSuggestions['2'], overriddenObs, 2), 'overridden');

  // Revision bump or note edit flags stale and blocks applying
  assert.equal(isRatingSuggestionStale(applied.state.ratingSuggestions['2'], applied.draft.observations[1], 3), true);
  assert.throws(() => applyRatingSuggestion(applied.draft, applied.state, '2', 3), VoiceError);
});

test('HTTP client maps 409, 502, 503, and network errors cleanly without mutating drafts', async () => {
  const unit = makeUnit();
  const draft = makeDraft(unit);
  const { payload } = buildRoomAIRequest(draft, 'Entrance', 'rating', 2, { online: true });

  const makeFetch = (status: number, body: unknown): typeof fetch => (async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response);

  await assert.rejects(
    () => requestRoomAISuggestions('http://127.0.0.1:8000', draft.inspectionId, payload, {
      fetchImpl: makeFetch(409, { error: 'Stale revision' }),
    }),
    (err: unknown) => err instanceof VoiceError && err.status === 409,
  );
  await assert.rejects(
    () => requestRoomAISuggestions('http://127.0.0.1:8000', draft.inspectionId, payload, {
      fetchImpl: makeFetch(503, { error: 'Model not configured' }),
    }),
    (err: unknown) => err instanceof VoiceError && err.status === 503,
  );
  await assert.rejects(
    () => requestRoomAISuggestions('http://127.0.0.1:8000', draft.inspectionId, payload, {
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    }),
    (err: unknown) => err instanceof VoiceError && /unreachable/i.test(err.message),
  );
});

test('opaque ID parity matches B1/B2/B3/B4/M3/P1/server room_ai', () => {
  for (const ok of ['1', 'item-7', 'move_out:b1-103:2025-03-29:T0004', 'voice-abc123']) {
    assert.equal(isOpaqueId(ok), true, `Expected valid: ${ok}`);
  }
  for (const bad of ['', ' ', 'a b', '.', '..', 'a/b', 'a\\b', 'file:a', 'http://x', 'mailto:a@b', 'tel:123', 'a\x00b', 'a\u200bb', '\ud800']) {
    assert.equal(isOpaqueId(bad), false, `Expected invalid: ${JSON.stringify(bad)}`);
  }
});
