import React, { useEffect, useRef, useState } from 'react';
import { Image, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { File as DeviceFile } from 'expo-file-system';
import Feather from '@expo/vector-icons/Feather';
import type { Item, Unit } from './data';
import {
  Photo, PhotoDraft, PhotoError, Target, attachPhoto, checkSize, describePhoto, photoFor, photoTarget,
  previewUri, releasePreview, storePhoto, updateUpload, uploadPhoto,
} from './media';
import { fonts, palette, shadowFloat, ui } from './theme';

type Props = {
  unit: Unit;
  item: Item;
  draft: PhotoDraft;
  change: (next: PhotoDraft) => void;
  saveFailed: boolean;
};

type PickerResult = { canceled: boolean; assets: { uri: string }[] | null };
type Picker = {
  requestCameraPermissionsAsync(): Promise<{ granted: boolean }>;
  launchCameraAsync(options: { mediaTypes: string[] }): Promise<PickerResult>;
  launchImageLibraryAsync(options: { mediaTypes: string[] }): Promise<PickerResult>;
};

function browserPick(camera: boolean): Promise<File | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    if (camera) input.setAttribute('capture', 'environment');
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.onerror = () => reject(new Error('Photo picker unavailable.'));
    input.click();
  });
}

async function pick(camera: boolean): Promise<File | DeviceFile | null> {
  if (Platform.OS === 'web') return browserPick(camera);
  const picker = requireOptionalNativeModule<Picker>('ExponentImagePicker');
  if (!picker) {
    if (camera) throw new PhotoError('Camera unavailable in this build. Attach a photo or continue manually.');
    const files = await DeviceFile.pickFileAsync(undefined, 'image/*');
    const first = Array.isArray(files) ? files[0] : files;
    return first ? new DeviceFile(first.uri) : null;
  }
  if (camera && !(await picker.requestCameraPermissionsAsync()).granted) {
    throw new Error('Camera permission denied. Attach a photo or continue manually.');
  }
  const options = { mediaTypes: ['images'] };
  const result = camera ? await picker.launchCameraAsync(options) : await picker.launchImageLibraryAsync(options);
  return result.canceled || !result.assets?.length ? null : new DeviceFile(result.assets[0].uri);
}

async function checkPreview(file: File | DeviceFile, bytes: ArrayBuffer, type: string) {
  const uri = 'uri' in file ? file.uri : URL.createObjectURL(new Blob([bytes], { type }));
  try {
    await new Promise<void>((resolve, reject) => Image.getSize(uri, () => resolve(),
      () => reject(new PhotoError('This photo cannot be previewed. Choose another image.'))));
  } finally {
    releasePreview(uri);
  }
}

function Preview({ photo, large = false, fill = false, onMissing }: {
  photo: Photo; large?: boolean; fill?: boolean; onMissing?: (id: string) => void;
}) {
  const [source, setSource] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    previewUri(photo).then(uri => {
      if (active) { url = uri; setSource(uri); }
      else releasePreview(uri);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; if (url) releasePreview(url); };
  }, [photo.mediaId]);
  useEffect(() => { if (failed) onMissing?.(photo.mediaId); }, [failed, onMissing, photo.mediaId]);
  const size = large ? styles.large : fill ? styles.fillImg : styles.small;
  if (failed) return large ? (
    <Text accessibilityRole="alert" style={styles.error}>
      Local photo unavailable. Retake it or attach another photo.
    </Text>
  ) : (
    <View style={styles.missingTile}>
      <Feather name="alert-circle" size={16} color={palette.brass} />
    </View>
  );
  if (!source) return <View style={[size, { backgroundColor: palette.surfaceSubtle }]} />;
  return <Image source={{ uri: source }} style={size} resizeMode={large ? 'contain' : 'cover'}
    accessibilityLabel={'Photo from ' + photo.observationDate} onError={() => setFailed(true)} />;
}

function Editor({ unit, item, draft, change, saveFailed, target, close }: Props & {
  target: Target; close: () => void;
}) {
  const photo = photoFor(draft, target);
  const [picking, setPicking] = useState(false);
  const [percent, setPercent] = useState<number>();
  const [message, setMessage] = useState('');
  const [missingId, setMissingId] = useState<string>();
  const missing = photo && photo.mediaId === missingId;
  const [attempted, setAttempted] = useState(false);
  const request = useRef<AbortController | null>(null);
  const active = useRef(true);
  const latest = useRef(draft);
  latest.current = draft;
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; request.current?.abort(); };
  }, []);

  async function choose(camera: boolean) {
    setMessage('');
    setPicking(true);
    try {
      const file = await pick(camera);
      if (!file || !active.current) return;
      if (file.size) checkSize(file.size);
      const bytes = await file.arrayBuffer();
      const next = await describePhoto(target, bytes, camera);
      await checkPreview(file, bytes, next.contentType);
      if (!active.current) return;
      await storePhoto(next, bytes);
      if (active.current) {
        change(attachPhoto(latest.current, unit, next, photo?.mediaId));
        setAttempted(false);
      }
    } catch (error) {
      if (!active.current) return;
      const detail = error instanceof Error ? error.message : '';
      if (/cancell?ed/i.test(detail)) return;
      if (/denied|notallowed|permission/i.test(String(error))) {
        setMessage('Photo access denied. You can still enter ratings and notes manually.');
      } else if (error instanceof PhotoError) setMessage(error.message);
      else setMessage('Couldn’t save the photo. Check file access and device storage, then try again.');
    } finally {
      if (active.current) setPicking(false);
    }
  }

  async function upload() {
    if (!photo || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setAttempted(true);
    setPercent(0);
    setMessage('');
    const commit = (next: Photo) => {
      if (active.current && !controller.signal.aborted) change(updateUpload(latest.current, next));
    };
    try {
      const verified = await uploadPhoto(photo, controller.signal, setPercent, commit);
      commit(verified);
    } catch (error) {
      if (!active.current) return;
      setMessage(controller.signal.aborted ? 'Upload cancelled. The local photo is saved.'
        : error instanceof PhotoError ? error.message
          : 'Couldn’t upload this photo. Check the local copy and retry.');
    } finally {
      request.current = null;
      if (active.current) setPercent(undefined);
    }
  }

  const title = target.kind === 'move_in' ? 'Move-in' : 'Move-out';
  return <Modal transparent onRequestClose={close}>
    <View style={styles.overlay}>
      <View accessibilityViewIsModal style={styles.sheet}>
        <View style={styles.handleWrap}><View style={styles.handle} /></View>
        <ScrollView contentContainerStyle={styles.content}>
          <View style={ui.between}>
            <Text style={ui.kicker}>{title.toUpperCase()} · {target.observationDate}</Text>
            <Pressable accessibilityRole="button" onPress={close} style={styles.close}>
              <Text style={ui.linkText}>Done</Text>
            </Pressable>
          </View>
          <View style={{ gap: 2 }}>
            <Text accessibilityRole="header" style={[ui.heading, { fontSize: 18 }]}>{item.name}</Text>
            <Text style={ui.caption}>{unit.building} · {unit.unit} · {item.room}</Text>
          </View>
          {photo ? <>
            <Preview key={photo.mediaId} photo={photo} large onMissing={setMissingId} />
            {!missing && (
              <Text style={[ui.caption, photo.upload === 'verified' && { color: palette.primary, fontWeight: '600' }]}>
                {photo.upload === 'verified' ? 'Upload verified'
                  : saveFailed ? 'Photo link unsaved' : 'Saved on this device'}
              </Text>
            )}
          </> : (
            <View style={styles.emptyPreview}>
              <View style={styles.emptyCam}>
                <Feather name="camera" size={20} color={palette.primary} />
              </View>
              <Text style={[ui.body, { textAlign: 'center', maxWidth: 260 }]}>
                Take or attach a photo for this date. Use only permitted photos without identifying details.
              </Text>
            </View>
          )}
          {saveFailed && <Text accessibilityRole="alert" style={styles.error}>Return to the item and retry saving the draft.</Text>}
          {!!message && <Text accessibilityRole="alert" style={styles.error}>{message}</Text>}
          {percent !== undefined ? <>
            <Text accessibilityLiveRegion="polite" style={[ui.body, ui.num]}>
              {percent === 100 ? 'Verifying upload…' : 'Uploading · ' + percent + '%'}
            </Text>
            <View style={styles.track}><View style={[styles.bar, { width: `${percent}%` }]} /></View>
            <Pressable accessibilityRole="button" onPress={() => request.current?.abort()} style={styles.button}>
              <Text style={styles.buttonText}>Cancel upload</Text>
            </Pressable>
          </> : picking ? <Text style={ui.body}>Opening photo…</Text> : <>
            <View style={ui.row}>
              <Pressable accessibilityRole="button" onPress={() => choose(true)} style={[styles.button, styles.half]}>
                <Feather name="camera" size={16} color={palette.ink} />
                <Text style={styles.buttonText}>{photo ? 'Retake' : 'Take photo'}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => choose(false)} style={[styles.button, styles.half]}>
                <Feather name="image" size={16} color={palette.ink} />
                <Text style={styles.buttonText}>{photo ? 'Replace' : 'Attach photo'}</Text>
              </Pressable>
            </View>
            {photo && !missing && !saveFailed && photo.upload !== 'verified' && (
              <Pressable accessibilityRole="button" style={ui.action} onPress={upload}>
                <Feather name="upload-cloud" size={16} color="#ffffff" />
                <Text style={ui.actionText}>
                  {photo.upload === 'pending' || attempted ? 'Retry upload' : 'Upload photo'}
                </Text>
              </Pressable>
            )}
          </>}
        </ScrollView>
      </View>
    </View>
  </Modal>;
}

export default function Capture(props: Props) {
  const { draft, unit, item } = props;
  const [selected, setSelected] = useState<Target>();
  return <View style={[ui.row, { gap: 10 }]}>
    {(['move_in', 'move_out'] as const).map(kind => {
      const label = kind === 'move_in' ? 'Move-in' : 'Move-out';
      const target = photoTarget(unit, draft, item, kind);
      const photo = target && photoFor(draft, target);
      const verified = photo?.upload === 'verified';
      const status = !photo ? 'Add photo' : verified ? 'Verified' : 'On device';
      return <Pressable
        key={kind}
        accessibilityRole="button"
        disabled={!target}
        accessibilityLabel={item.name + ' · ' + label + ' · ' + (target ? target.observationDate + ' · ' + status : 'No date')}
        style={({ pressed }) => [
          styles.tile,
          photo ? styles.tileFilled : styles.tileEmpty,
          !target && { opacity: 0.45 },
          pressed && { opacity: 0.85 },
        ]}
        onPress={() => target && setSelected(target)}
      >
        {photo ? (
          <View style={styles.photoSlot}>
            <Preview key={photo.mediaId} photo={photo} fill />
            <View style={styles.photoTag}>
              <Text style={styles.photoTagText}>{label} · {status}</Text>
            </View>
          </View>
        ) : (
          <View style={styles.emptySlot}>
            <View style={styles.camCircle}>
              <Feather name="camera" size={14} color={palette.primary} />
            </View>
            <Text style={styles.slotLabel}>{label}</Text>
            <Text style={[ui.caption, ui.num, { fontFamily: fonts.mono, fontSize: 10.5 }]} numberOfLines={1}>
              {target?.observationDate ?? 'No date'}
            </Text>
          </View>
        )}
      </Pressable>;
    })}
    {selected && <Editor {...props} target={selected} close={() => setSelected(undefined)} />}
  </View>;
}

const styles = StyleSheet.create({
  tile: {
    flex: 1,
    borderRadius: 14,
    overflow: 'hidden',
    minHeight: 96,
  },
  tileEmpty: {
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: palette.lineStrong,
    backgroundColor: palette.canvas,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 10,
  },
  tileFilled: {
    borderWidth: 1,
    borderColor: palette.line,
    backgroundColor: palette.surfaceSubtle,
    padding: 3,
  },
  emptySlot: {
    alignItems: 'center',
    gap: 3,
  },
  camCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 1,
  },
  slotLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: palette.ink,
  },
  photoSlot: {
    width: '100%',
    height: 90,
    borderRadius: 11,
    overflow: 'hidden',
    position: 'relative',
  },
  fillImg: {
    width: '100%',
    height: '100%',
  },
  missingTile: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: palette.brassSoft,
  },
  photoTag: {
    position: 'absolute',
    left: 6,
    bottom: 6,
    backgroundColor: 'rgba(23, 17, 21, 0.74)',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  photoTagText: {
    fontSize: 10,
    fontWeight: '600',
    color: '#ffffff',
  },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(23, 17, 21, 0.44)',
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  sheet: {
    maxWidth: 440,
    width: '100%',
    maxHeight: '92%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    backgroundColor: palette.surface,
    overflow: 'hidden',
    ...shadowFloat,
  },
  handleWrap: {
    alignItems: 'center',
    paddingTop: 10,
    paddingBottom: 2,
  },
  handle: {
    width: 34,
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.lineStrong,
  },
  content: {
    padding: 20,
    paddingTop: 6,
    gap: 12,
  },
  small: {
    width: 34,
    height: 34,
    borderRadius: 6,
  },
  large: {
    width: '100%',
    aspectRatio: 4 / 3,
    backgroundColor: palette.ink,
    borderRadius: 12,
  },
  emptyPreview: {
    alignItems: 'center',
    paddingVertical: 28,
    paddingHorizontal: 16,
    borderRadius: 12,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: palette.lineStrong,
    backgroundColor: palette.canvas,
    gap: 10,
  },
  emptyCam: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: palette.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  error: {
    color: palette.danger,
    lineHeight: 19,
    fontSize: 13.5,
  },
  close: {
    minHeight: 38,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  button: {
    flexDirection: 'row',
    backgroundColor: palette.surfaceSubtle,
    borderWidth: 1,
    borderColor: palette.line,
    borderRadius: 14,
    padding: 12,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  buttonText: {
    fontSize: 14,
    fontWeight: '600',
    color: palette.ink,
  },
  half: {
    flex: 1,
    alignSelf: 'stretch',
  },
  track: {
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.line,
    overflow: 'hidden',
  },
  bar: {
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.primary,
  },
});
