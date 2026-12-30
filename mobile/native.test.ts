import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { describePhoto, storePhoto, type Target } from './media';
import { describeVoiceClip, storeVoiceBytes } from './voiceModel';

// Run the device adapters in Node. Only the Expo / OS bindings are doubles.
function stub(name: string, exports: object) {
  const id = require.resolve(name);
  const previous = require.cache[id];
  require.cache[id] = { ...module, exports };
  after(() => {
    if (previous) require.cache[id] = previous;
    else delete require.cache[id];
  });
}

const files = new Map<string, Uint8Array>();
class File {
  constructor(_dir: unknown, readonly name: string) {}
  get exists() { return files.has(this.name); }
  get size() { return files.get(this.name)?.byteLength; }
  create(options?: { overwrite: boolean }) {
    if (this.exists && !options?.overwrite) throw new Error('File already exists');
    files.set(this.name, new Uint8Array());
  }
  write(bytes: Uint8Array) { files.set(this.name, bytes); }
  bytes() { return files.get(this.name); }
}

const target: Target = {
  owner: { unitId: 'unit-1', tenancyId: 'stay-1', inspectionId: 'visit-1' },
  room: 'Entrance', itemId: '1', kind: 'move_in', observationDate: '2026-12-30',
};
let settings = new Map<string, string>();
let atLaunch: Map<string, string>;
let foreground: { handleNotification(): Promise<{ shouldShowBanner: boolean; shouldShowList: boolean }> };
const picker = {
  requestCameraPermissionsAsync: async () => ({ granted: true }),
  launchCameraAsync: async () => {
    atLaunch = new Map(settings);
    return { assets: [{ uri: 'new.jpg' }] };
  },
  launchImageLibraryAsync: async () => ({ assets: [{ uri: 'library.jpg' }] }),
  getPendingResultAsync: async () => ({ assets: [{ uri: 'recovered.jpg' }] }),
};
stub('react-native', { Platform: { OS: 'android' } });
stub('expo', { requireOptionalNativeModule: () => picker });
stub('expo-image-picker', picker);
stub('expo-file-system', { File, Directory: class { create() {} }, Paths: { document: 'local' } });
stub('expo-notifications', { setNotificationHandler(handler: typeof foreground) { foreground = handler; } });
stub('@react-native-community/netinfo', {});
stub('expo-sqlite', { openDatabaseAsync: async () => ({}) });
stub('expo-sqlite/kv-store', {
  getItemSync: (key: string) => settings.get(key) ?? null,
  setItemSync: (key: string, value: string) => settings.set(key, value),
});
const { deviceStores }: typeof import('./native') = require('./native');
const { pickImage }: typeof import('./picker') = require('./picker');

test('native evidence, photo and voice files can be written again after interruption', async () => {
  const { binaryStore } = await deviceStores();
  const fixture = 'demo/photos/pair-01-smoke-alarm-2024-09-01.jpg';
  const image = Uint8Array.from(readFileSync(existsSync(fixture) ? fixture : '../' + fixture));
  const audio = new Uint8Array(24);
  audio.set([0x1a, 0x45, 0xdf, 0xa3]);
  const photo = await describePhoto(target, image.buffer, true);
  const voice = describeVoiceClip({ ...target, itemIds: [target.itemId] }, audio.buffer);
  for (let attempt = 0; attempt < 2; attempt++) {
    await binaryStore.writeBytes('queued', image);
    await storePhoto(photo, image.buffer);
    await storeVoiceBytes(voice, audio.buffer);
  }
  assert.deepEqual(await binaryStore.readBytes('queued'), image);
  assert.equal(files.size, 3);
});

test('foreground notifications request banner and list presentation', async () => {
  const behavior = await foreground.handleNotification();
  assert.equal(behavior.shouldShowBanner, true);
  assert.equal(behavior.shouldShowList, true);
});

test('an interrupted Android camera result belongs to the original item and action only once', async () => {
  assert.equal(await pickImage(target, true, 'visit'), 'new.jpg');
  settings = atLaunch; // Restore the persisted state as it was when the activity stopped.
  assert.equal(await pickImage({ ...target, itemId: '2' }, true, 'visit'), 'new.jpg');
  assert.equal(await pickImage(target, false, 'visit'), 'library.jpg');
  assert.equal(await pickImage(target, true, 'mail'), 'new.jpg');
  assert.equal(await pickImage(target, true, 'visit'), 'recovered.jpg');
  assert.equal(await pickImage(target, true, 'visit'), 'new.jpg');
});

test('camera denial still allows an image from the library', async t => {
  t.mock.method(picker, 'requestCameraPermissionsAsync', async () => ({ granted: false }));
  await assert.rejects(pickImage(target, true, 'visit'), /Camera permission denied/);
  assert.equal(await pickImage(target, false, 'visit'), 'library.jpg');
});
