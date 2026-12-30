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
import { ink, line, muted, teal, ui } from './theme';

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
  // Use SDK 54's image picker where installed. A build without the camera
  // module can still attach an image via the existing system file picker.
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

function Preview({ photo, large = false, onMissing }: {
  photo: Photo; large?: boolean; onMissing?: (id: string) => void;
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
  const size = large ? styles.large : styles.small;
  if (failed) return large ? <Text accessibilityRole="alert" style={styles.error}>
    Local photo unavailable. Retake it or attach another photo.
  </Text> : <Feather name="alert-circle" size={18} color={muted} />;
  if (!source) return <View style={size} />;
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
      // A document provider can omit the size. Always check the actual bytes too.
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
        <ScrollView contentContainerStyle={styles.content}>
          <View style={ui.between}>
            <Text style={ui.kicker}>{title.toUpperCase()} · {target.observationDate}</Text>
            <Pressable accessibilityRole="button" onPress={close} style={styles.close}>
              <Text style={styles.link}>Done</Text>
            </Pressable>
          </View>
          <View style={{ gap: 4 }}>
            <Text accessibilityRole="header" style={ui.heading}>{item.name}</Text>
            <Text style={ui.caption}>{unit.building} · {unit.unit} · {item.room}</Text>
          </View>
          {photo ? <>
            <Preview key={photo.mediaId} photo={photo} large onMissing={setMissingId} />
            {!missing && <Text style={ui.body}>{photo.upload === 'verified' ? 'Upload verified'
              : saveFailed ? 'Photo link unsaved' : 'Saved on this device'}</Text>}
          </> : <Text style={ui.body}>Take or attach a photo for this date. Use only permitted photos without identifying details.</Text>}
          {saveFailed && <Text accessibilityRole="alert" style={styles.error}>Return to the item and retry saving the draft.</Text>}
          {!!message && <Text accessibilityRole="alert" style={styles.error}>{message}</Text>}
          {percent !== undefined ? <>
            <Text accessibilityLiveRegion="polite" style={ui.body}>
              {percent === 100 ? 'Verifying upload…' : 'Uploading · ' + percent + '%'}
            </Text>
            <View style={styles.track}><View style={[styles.bar, { width: `${percent}%` }]} /></View>
            <Pressable accessibilityRole="button" onPress={() => request.current?.abort()} style={styles.button}>
              <Text style={styles.link}>Cancel upload</Text>
            </Pressable>
          </> : picking ? <Text style={ui.body}>Opening photo…</Text> : <>
            <View style={ui.row}>
              <Pressable accessibilityRole="button" onPress={() => choose(true)} style={[styles.button, styles.half]}>
                <Feather name="camera" size={19} color={teal} />
                <Text style={styles.link}>{photo ? 'Retake' : 'Take photo'}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => choose(false)} style={[styles.button, styles.half]}>
                <Feather name="image" size={19} color={teal} />
                <Text style={styles.link}>{photo ? 'Replace' : 'Attach photo'}</Text>
              </Pressable>
            </View>
            {photo && !missing && !saveFailed && photo.upload !== 'verified' &&
              <Pressable accessibilityRole="button" style={[styles.button, { backgroundColor: teal }]} onPress={upload}>
                <Text style={[styles.link, { color: 'white' }]}>
                  {photo.upload === 'pending' || attempted ? 'Retry upload' : 'Upload photo'}
                </Text>
              </Pressable>}
          </>}
        </ScrollView>
      </View>
    </View>
  </Modal>;
}

export default function Capture(props: Props) {
  const { draft, unit, item } = props;
  const [selected, setSelected] = useState<Target>();
  return <View style={ui.row}>
    {(['move_in', 'move_out'] as const).map(kind => {
      const label = kind === 'move_in' ? 'Move-in' : 'Move-out';
      const target = photoTarget(unit, draft, item, kind);
      const photo = target && photoFor(draft, target);
      const status = !photo ? 'Add photo' : photo.upload === 'verified' ? 'Verified' : 'Local photo';
      return <Pressable key={kind} accessibilityRole="button" disabled={!target}
        accessibilityLabel={item.name + ' · ' + label + ' · ' + (target ? target.observationDate + ' · ' + status : 'No date')}
        style={styles.tile} onPress={() => target && setSelected(target)}>
        <View>
          <Text style={[ui.caption, { fontWeight: '600' }]}>{label}</Text>
          <Text style={ui.caption}>{target?.observationDate ?? 'No date'}</Text>
        </View>
        <View style={[ui.row, { gap: 6 }]}>
          {photo ? <Preview key={photo.mediaId} photo={photo} /> : <Feather name="camera" size={17} color={muted} />}
          <Text style={[styles.link, { fontSize: 13, flexShrink: 1 }]}>{target ? status : 'Unavailable'}</Text>
        </View>
      </Pressable>;
    })}
    {selected && <Editor {...props} target={selected} close={() => setSelected(undefined)} />}
  </View>;
}

const styles = StyleSheet.create({
  tile: { flex: 1, alignSelf: 'stretch', gap: 6, padding: 9, borderRadius: 12, borderWidth: 1, borderColor: line, justifyContent: 'space-between' },
  link: { color: teal, fontSize: 16, fontWeight: '600', textAlign: 'center' },
  overlay: { flex: 1, backgroundColor: 'rgba(20,47,48,0.5)', padding: 16, alignItems: 'center', justifyContent: 'center' },
  sheet: { maxWidth: 500, width: '100%', maxHeight: '96%', borderRadius: 18, backgroundColor: 'white', overflow: 'hidden' },
  content: { padding: 18, paddingTop: 8, gap: 12 },
  small: { width: 32, height: 32, borderRadius: 6 },
  large: { width: '100%', aspectRatio: 4 / 3, backgroundColor: ink, borderRadius: 12 },
  error: { color: '#963f19', lineHeight: 21, fontSize: 15 },
  close: { minHeight: 44, justifyContent: 'center' },
  button: { backgroundColor: '#e4ece9', borderRadius: 12, padding: 12, minHeight: 48, alignItems: 'center', justifyContent: 'center', gap: 6 },
  half: { flex: 1, alignSelf: 'stretch' },
  track: { height: 5, borderRadius: 3, backgroundColor: line },
  bar: { height: 5, borderRadius: 3, backgroundColor: teal },
});
