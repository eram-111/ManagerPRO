import type { Item, Unit } from './data';
import type { Draft } from './drafts';

// Only these messages are safe to show. Platform errors can include file paths.
export class PhotoError extends Error {}

export const maxPhotoBytes = 15 * 1024 * 1024;
export type Kind = 'move_in' | 'move_out';
type Owner = { unitId: string; tenancyId: string; inspectionId: string };
export type Target = {
  kind: Kind;
  owner: Owner;
  room: string;
  itemId: string;
  observationDate: string;
};
export type Photo = Target & {
  mediaId: string;
  contentType: string;
  sizeBytes: number;
  checksum: string | null;
  capturedAt: string | null;
  upload: 'local' | 'pending' | 'verified';
};

// M1 persists this local extension with the draft. Only opaque media IDs
// belong in observation payloads. The move-in checklist stays immutable.
export type PhotoDraft = Draft & { photos?: Photo[] };

type PhotoUnit = Unit & { tenancyId?: string; baselineId?: string };

export function photoTarget(unit: PhotoUnit, draft: Draft, item: Item, kind: Kind): Target | null {
  const day = kind === 'move_in' ? unit.moveInDate : unit.moveOutDate;
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day) return null;
  if (unit.unitId !== draft.unitId || !draft.items.some(i => i.itemId === item.itemId && i.room === item.room)) {
    throw new PhotoError('This item does not belong to this inspection.');
  }
  // S0 has one tenancy per unit and no server IDs. Mirror M1's local ID
  // convention until I1 supplies the tenancy and baseline IDs.
  const stay = [unit.unitId, unit.moveInDate].map(encodeURIComponent).join(':');
  const owner = {
    unitId: unit.unitId,
    tenancyId: unit.tenancyId ?? 'stay:' + stay,
    inspectionId: kind === 'move_in' ? (unit.baselineId ?? 'move_in:' + stay) : draft.inspectionId,
  };
  return { kind, owner, itemId: item.itemId, room: item.room, observationDate: day };
}

function sameOwner(a: Owner, b: Owner) {
  return a.unitId === b.unitId && a.tenancyId === b.tenancyId && a.inspectionId === b.inspectionId;
}

export function photoFor(draft: PhotoDraft, target: Target) {
  return draft.photos?.find(p => p.kind === target.kind && p.room === target.room &&
    p.itemId === target.itemId && p.observationDate === target.observationDate && sameOwner(p.owner, target.owner));
}

export function attachPhoto(draft: PhotoDraft, unit: PhotoUnit, photo: Photo, previousId?: string): PhotoDraft {
  const { owner, itemId, mediaId, kind } = photo;
  const previous = photoFor(draft, photo);
  const item = draft.items.find(i => i.itemId === itemId);
  const target = item && photoTarget(unit, draft, item, kind);
  if (!target || !sameOwner(target.owner, owner) || target.observationDate !== photo.observationDate ||
      target.room !== photo.room || (owner.inspectionId === draft.inspectionId) !== (kind === 'move_out') ||
      !draft.observations.some(row => row.itemId === itemId) || previous?.mediaId !== previousId ||
      draft.photos?.some(p => p.mediaId === mediaId)) {
    throw new PhotoError('The photo selection changed. Reopen the item and try again.');
  }
  const photos = [...(draft.photos ?? []).filter(p => p !== previous), photo];
  if (kind === 'move_in') return { ...draft, photos };
  const observations = draft.observations.map(row => row.itemId !== itemId ? row : {
    ...row, mediaIds: [...row.mediaIds.filter(id => id !== previousId), mediaId],
  });
  return { ...draft, photos, observations };
}

export function updateUpload(draft: PhotoDraft, photo: Photo): PhotoDraft {
  const current = photoFor(draft, photo);
  if (!current || current.mediaId !== photo.mediaId || current.upload === 'verified') return draft;
  return { ...draft, photos: draft.photos!.map(p => p === current ? photo : p) };
}

export function checkSize(size: number) {
  if (size === 0) throw new PhotoError('The selected file is empty.');
  if (size > maxPhotoBytes) throw new PhotoError('Choose a photo up to 15 MB.');
}

// Picker MIME hints and extensions can disagree with the exported bytes.
export function imageType(bytes: ArrayBuffer): string {
  checkSize(bytes.byteLength);
  const data = new Uint8Array(bytes);
  const text = (start: number, n: number) => String.fromCharCode(...data.subarray(start, start + n));
  const view = new DataView(bytes);
  if (data.length >= 12 && text(0, 3) === '\xff\xd8\xff') {
    let end = data.length;
    while (data[end - 1] === 0) end--;
    if (text(end - 2, 2) === '\xff\xd9') return 'image/jpeg';
  }
  if (data.length >= 45 && text(0, 8) === '\x89PNG\r\n\x1a\n' &&
      view.getUint32(8) === 13 && text(12, 4) === 'IHDR' && view.getUint32(16) && view.getUint32(20) &&
      text(data.length - 12, 12) === '\x00\x00\x00\x00IEND\xaeB\x60\x82') return 'image/png';
  if (data.length >= 20 && text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP' &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(text(12, 4))) {
    const size = view.getUint32(4, true);
    if (size >= 12 && size + 8 <= data.length) return 'image/webp';
  }
  if (data.length >= 16 && text(4, 4) === 'ftyp') {
    const end = view.getUint32(0) || data.length;
    if (end >= 16 && end <= data.length && end % 4 === 0) {
      for (let offset = 8; offset < end; offset += 4) {
        if (offset === 12) continue; // minor version
        const brand = text(offset, 4);
        if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'].includes(brand)) return 'image/heic';
        if (['mif1', 'msf1'].includes(brand)) return 'image/heif';
      }
    }
  }
  throw new PhotoError('Choose a JPEG, PNG, WebP or HEIF photo.');
}

async function checksum(bytes: ArrayBuffer): Promise<string | null> {
  let hash: Uint8Array;
  if (globalThis.crypto?.subtle) {
    hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  } else {
    const { requireOptionalNativeModule } = require('expo') as typeof import('expo');
    const native = requireOptionalNativeModule<{
      digest: (algorithm: string, output: Uint8Array, data: Uint8Array) => void;
    }>('ExpoCrypto');
    if (!native) return null;
    hash = new Uint8Array(32);
    native.digest('SHA-256', hash, new Uint8Array(bytes));
  }
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function describePhoto(target: Target, bytes: ArrayBuffer, camera: boolean): Promise<Photo> {
  const contentType = imageType(bytes);
  const id = typeof globalThis.crypto?.getRandomValues === 'function'
    ? Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
    : (require('expo-modules-core') as typeof import('expo-modules-core')).uuid.v4();
  return {
    ...target, mediaId: 'photo-' + id, contentType, sizeBytes: bytes.byteLength,
    capturedAt: camera ? new Date().toISOString() : null,
    checksum: await checksum(bytes), upload: 'local',
  };
}

// Resolve after transaction commit, so a quota failure cannot leave a draft
// pointing at an unwritten photo. Store binary data outside localStorage.
function browserBytes(id: string, bytes?: ArrayBuffer): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('inspection-photos', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('photos');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('photos', bytes ? 'readwrite' : 'readonly');
      const store = tx.objectStore('photos');
      const request = bytes ? store.add(bytes, id) : store.get(id);
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        const stored = bytes ?? request.result;
        if (stored instanceof ArrayBuffer) resolve(stored);
        else reject(new PhotoError('Local photo missing.'));
      };
      db.close();
    };
  });
}

function nativeFile(photo: Photo) {
  const { File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
  if (!/^photo-[0-9a-f-]+$/i.test(photo.mediaId) || !/^image\/(jpeg|png|webp|heic|heif)$/.test(photo.contentType)) {
    throw new PhotoError('Invalid photo reference.');
  }
  return new File(Paths.document, photo.mediaId + '.' + photo.contentType.slice(6));
}

function web() {
  return (require('react-native') as typeof import('react-native')).Platform.OS === 'web';
}

export async function storePhoto(photo: Photo, bytes: ArrayBuffer) {
  if (web()) await browserBytes(photo.mediaId, bytes);
  else {
    const file = nativeFile(photo);
    file.create({ overwrite: true });
    file.write(new Uint8Array(bytes));
    if (file.size !== bytes.byteLength) throw new PhotoError('Incomplete photo.');
  }
}

export async function previewUri(photo: Photo) {
  if (!web()) {
    const file = nativeFile(photo);
    if (!file.exists || file.size !== photo.sizeBytes) throw new PhotoError('Local photo missing.');
    return file.uri;
  }
  const bytes = await browserBytes(photo.mediaId);
  return URL.createObjectURL(new Blob([bytes], { type: photo.contentType }));
}

export function releasePreview(uri: string) {
  if (uri.startsWith('blob:')) URL.revokeObjectURL(uri);
}

export async function prepareUpload(photo: Photo, bytes: ArrayBuffer): Promise<Photo> {
  if (photo.sizeBytes !== bytes.byteLength || photo.contentType !== imageType(bytes)) {
    throw new PhotoError('Local photo changed. Replace it before uploading.');
  }
  const digest = await checksum(bytes);
  if (!digest) throw new PhotoError('Photo verification is unavailable. Keep the local copy and retry in a supported build.');
  if (photo.checksum && photo.checksum !== digest) throw new PhotoError('Local photo changed. Replace it before uploading.');
  return { ...photo, checksum: digest, upload: 'pending' };
}

// Proposed I2 wire mapping for B4 store_media. Never send device paths,
// filenames, draft state or an inferred capture time for an imported file.
export function uploadRequest(origin: string, photo: Photo) {
  if (!photo.checksum) throw new PhotoError('A checksum is required.');
  const { owner, room, observationDate, capturedAt, checksum } = photo;
  return {
    url: origin.replace(/\/$/, '') + '/v1/media/' + encodeURIComponent(photo.mediaId),
    headers: {
      'Content-Type': photo.contentType,
      'X-Media-Metadata': encodeURIComponent(JSON.stringify({
        owner, room, observationDate, capturedAt, checksum, itemIds: [photo.itemId],
      })),
    },
  };
}

type Receipt = {
  verified: boolean; mediaKind: string; mediaId: string; owner: Owner; contentType: string;
  observationDate: string; room: string; itemIds: string[]; capturedAt: string | null;
  sizeBytes: number; sha256: string;
};

export function verifyReceipt(photo: Photo, receipt: Receipt): Photo {
  if (receipt?.verified !== true || receipt.mediaKind !== 'photo' || receipt.mediaId !== photo.mediaId ||
      !receipt.owner || !sameOwner(receipt.owner, photo.owner) || receipt.room !== photo.room ||
      receipt.observationDate !== photo.observationDate || !Array.isArray(receipt.itemIds) ||
      !receipt.itemIds.includes(photo.itemId) || receipt.contentType !== photo.contentType ||
      receipt.sizeBytes !== photo.sizeBytes || !photo.checksum || receipt.sha256 !== photo.checksum ||
      (photo.capturedAt === null ? receipt.capturedAt !== null :
        !receipt.capturedAt || Date.parse(receipt.capturedAt) !== Date.parse(photo.capturedAt))) {
    throw new PhotoError('Upload could not be verified. Retry with the saved photo.');
  }
  return { ...photo, upload: 'verified' };
}

export async function uploadPhoto(photo: Photo, signal: AbortSignal, progress: (percent: number) => void,
  pending: (next: Photo) => void): Promise<Photo> {
  const origin = process.env.EXPO_PUBLIC_API_URL ?? (web() ? 'http://127.0.0.1:8000' : '');
  if (!origin) throw new PhotoError('No upload server configured. Your photo is saved on this device.');
  const bytes = await (web() ? browserBytes(photo.mediaId) : nativeFile(photo).arrayBuffer());
  const next = await prepareUpload(photo, bytes);
  const { url, headers } = uploadRequest(origin, next);
  if (signal.aborted) throw new PhotoError('Upload cancelled.');
  pending(next);
  const receipt = await new Promise<Receipt>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const cancel = () => xhr.abort();
    xhr.open('PUT', url);
    xhr.timeout = 60000;
    xhr.responseType = 'json';
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total) progress(Math.round(event.loaded / event.total * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
      else if (xhr.status === 409) reject(new PhotoError('Photo ID conflict. Retake or replace this photo.'));
      else if (xhr.status === 404 || xhr.status === 405) {
        reject(new PhotoError('Uploads are unavailable on this server. Your photo is saved locally.'));
      } else reject(new PhotoError('Upload failed. Check the connection and retry.'));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new PhotoError('Upload unavailable. Check the connection and retry.'));
    xhr.onabort = () => reject(new PhotoError('Upload cancelled.'));
    xhr.onloadend = () => signal.removeEventListener('abort', cancel);
    signal.addEventListener('abort', cancel);
    xhr.send(bytes);
  });
  return verifyReceipt(next, receipt);
}
