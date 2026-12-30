import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import sample from '../shared/move-in.json';
import snapshot from '../shared/portfolio.json';
import { editItem, loadDraft, saveDraft, skipAI, startDraft } from './drafts';
import {
  Photo, attachPhoto, checkSize, describePhoto, imageType, maxPhotoBytes, photoFor, photoTarget,
  prepareUpload, updateUpload, uploadRequest, verifyReceipt,
} from './media';

const unit = snapshot.units.find(u => u.unitId === sample.unitId)!;
const item = sample.items[0];
const draft = startDraft(unit, sample.items);
const arrival = photoTarget(unit, draft, item, 'move_in')!;
const departure = photoTarget(unit, draft, item, 'move_out')!;
// Small synthetic byte fixtures, never bundled with the app.
const bytes = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64',
)).buffer;

function receipt(photo: Photo) {
  const { mediaId, owner, contentType, sizeBytes, room, observationDate, capturedAt, itemId } = photo;
  return {
    mediaId, owner, contentType, sizeBytes, room, observationDate, capturedAt, itemIds: [itemId],
    mediaKind: 'photo', verified: true, sha256: photo.checksum!,
  };
}

test('targets separate the two inspection owners even on the same calendar day', () => {
  assert.equal(arrival.observationDate, unit.moveInDate);
  assert.equal(departure.observationDate, unit.moveOutDate);
  assert.equal(departure.owner.inspectionId, draft.inspectionId);
  assert.notEqual(arrival.owner.inspectionId, departure.owner.inspectionId);
  const sameDay = { ...unit, moveOutDate: unit.moveInDate, tenancyId: 'stay-test', baselineId: 'in-test' };
  const before = photoTarget(sameDay, draft, item, 'move_in')!;
  const after = photoTarget(sameDay, draft, item, 'move_out')!;
  assert.equal(before.observationDate, after.observationDate);
  assert.equal(before.owner.inspectionId, sameDay.baselineId);
  assert.equal(after.owner.tenancyId, sameDay.tenancyId);
  assert.notEqual(before.owner.inspectionId, after.owner.inspectionId);
  for (const moveOutDate of [null, '', '2026-02-30', '2026-2-1']) {
    assert.equal(photoTarget({ ...unit, moveOutDate }, draft, item, 'move_out'), null);
  }
});

test('only move-out evidence goes into the current observation, and both photos survive Skip AI and reload', async () => {
  const baseline = structuredClone(draft.items);
  const before = await describePhoto(arrival, bytes, false);
  const after = await describePhoto(departure, bytes, true);
  assert.equal(before.capturedAt, null);
  assert.equal(new Date(after.capturedAt!).toISOString(), after.capturedAt);
  const noted = editItem(draft, item.itemId, { note: 'Fictional observation' });
  const one = attachPhoto(noted, unit, before);
  assert.deepEqual(one.observations, noted.observations);
  const both = attachPhoto(one, unit, after);
  assert.deepEqual(both.items, baseline);
  assert.deepEqual(both.observations[0].mediaIds, [after.mediaId]);
  assert.equal(both.observations[0].note, 'Fictional observation');
  assert.equal(both.observations[0].rating, null);
  const record = new Map<string, string>();
  const storage = { getItem: (key: string) => record.get(key) ?? null,
    setItem: (key: string, value: string) => { record.set(key, value); } };
  saveDraft(skipAI(editItem(both, item.itemId, { rating: 4 })), storage);
  const restored = loadDraft(unit, storage)!;
  assert.deepEqual(photoFor(restored, arrival), before);
  assert.deepEqual(photoFor(restored, departure), after);
  assert.equal(restored.observations[0].rating, 4);
  assert.doesNotMatch(JSON.stringify(restored), /blob:|file:|data:image|base64|iVBOR/);
});

test('retake replaces only this item and date, preserving unrelated media and ignoring stale callbacks', async () => {
  const original = await describePhoto(departure, bytes, false);
  const next = await describePhoto(departure, bytes, false);
  assert.notEqual(next.mediaId, original.mediaId);
  const earlier = await describePhoto(arrival, bytes, false);
  const withVoice = structuredClone(draft);
  withVoice.observations[0].mediaIds.push('voice-test');
  const initial = attachPhoto(attachPhoto(withVoice, unit, earlier), unit, original);
  const retaken = attachPhoto(initial, unit, next, original.mediaId);
  assert.equal(retaken.photos?.length, 2);
  assert.deepEqual(retaken.observations[0].mediaIds, ['voice-test', next.mediaId]);
  assert.deepEqual(photoFor(retaken, arrival), earlier);
  assert.deepEqual(photoFor(initial, departure), original);
  assert.throws(() => attachPhoto(retaken, unit, original, original.mediaId));
  assert.equal(updateUpload(retaken, { ...original, upload: 'verified' }), retaken);
});

test('reject foreign unit, room, item and inspection links', async () => {
  const photo = await describePhoto(departure, bytes, true);
  const other = { ...unit, unitId: 'other-210' };
  assert.throws(() => photoTarget(other, draft, item, 'move_out'));
  assert.throws(() => attachPhoto(startDraft(other, sample.items), other, photo));
  assert.throws(() => attachPhoto(draft, unit, { ...photo, room: 'Other' }));
  assert.throws(() => attachPhoto(draft, unit, { ...photo, itemId: 'missing' }));
  assert.throws(() => attachPhoto(draft, unit, { ...photo, owner: arrival.owner }));
  assert.throws(() => attachPhoto(draft, unit, { ...photo, observationDate: arrival.observationDate }));
  const before = await describePhoto(arrival, bytes, false);
  assert.throws(() => attachPhoto(draft, { ...unit, tenancyId: 'different' }, before));
  assert.throws(() => attachPhoto(draft, { ...unit, baselineId: 'different' }, before));
  const linked = attachPhoto(draft, unit, photo);
  assert.equal(photoFor(linked, { ...departure, observationDate: '2027-04-01' }), undefined);
  assert.equal(photoFor(linked, { ...departure, owner: { ...departure.owner, tenancyId: 'other' } }), undefined);
});

test('reject empty, oversized and unsupported input, identify bytes independently of filename', () => {
  assert.equal(imageType(bytes), 'image/png');
  const padded = Uint8Array.of(255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 255, 217, 0, 0);
  assert.equal(imageType(padded.buffer), 'image/jpeg');
  assert.throws(() => imageType(Uint8Array.of(255, 216, 255, 0, 255, 217).buffer));
  const zeroWidth = bytes.slice(0);
  new DataView(zeroWidth).setUint32(16, 0);
  assert.throws(() => imageType(zeroWidth));
  assert.doesNotThrow(() => checkSize(maxPhotoBytes));
  assert.throws(() => checkSize(maxPhotoBytes + 1));
  assert.throws(() => imageType(new ArrayBuffer(0)));
  assert.throws(() => imageType(new TextEncoder().encode('<svg/>').buffer));
  assert.throws(() => imageType(bytes.slice(0, 24)));
});

test('identify WebP and HEIF containers and reject other file types with similar headers', () => {
  const ascii = (text: string) => new TextEncoder().encode(text).buffer;
  assert.equal(imageType(ascii('RIFF\x0c\0\0\0WEBPVP8 test')), 'image/webp');
  assert.throws(() => imageType(ascii('RIFF\x40\0\0\0WEBPVP8 test')));
  assert.throws(() => imageType(ascii('RIFF\x0c\0\0\0WAVEfmt test')));
  assert.equal(imageType(ascii('\0\0\0\x10ftypheic0000')), 'image/heic');
  assert.equal(imageType(ascii('\0\0\0\x14ftypisom0000mif1')), 'image/heif');
  assert.throws(() => imageType(ascii('\0\0\0\x10ftypisom0000')));
});

test('upload retry retains checksum, capture time, owner and ID, and refuses changed bytes', async () => {
  const photo = await describePhoto(departure, bytes, true);
  assert.equal(photo.checksum, createHash('sha256').update(new Uint8Array(bytes)).digest('hex'));
  const pending = await prepareUpload(photo, bytes);
  const retry = await prepareUpload(JSON.parse(JSON.stringify(pending)), bytes);
  assert.deepEqual(uploadRequest('http://localhost/', pending), uploadRequest('http://localhost', retry));
  const changed = bytes.slice(0);
  new Uint8Array(changed)[25] ^= 1;
  await assert.rejects(prepareUpload(pending, changed), /changed/);
  await assert.rejects(prepareUpload(pending, bytes.slice(1)), /changed/);
});

test('only a verified B4 receipt bound to these bytes and this target can mark upload complete', async () => {
  const pending = await prepareUpload(await describePhoto(departure, bytes, true), bytes);
  const ok = receipt(pending);
  for (const patch of [
    { verified: false }, { mediaId: 'other' }, { owner: arrival.owner }, { itemIds: [] },
    { observationDate: '2027-01-01' }, { room: 'Wrong' }, { sha256: 'bad' }, { sizeBytes: 1 },
    { contentType: 'image/webp' }, { capturedAt: null }, { mediaKind: 'voice' },
  ]) assert.throws(() => verifyReceipt(pending, { ...ok, ...patch }));
  const verified = verifyReceipt(pending, { ...ok, itemIds: [item.itemId, 'other'] });
  const complete = updateUpload(attachPhoto(draft, unit, pending), verified);
  assert.equal(photoFor(complete, departure)?.upload, 'verified');
  assert.equal(updateUpload(complete, pending), complete);
});

test('B4 stores and retrieves both dates and deduplicates a lost acknowledgement', async () => {
  const pair = await Promise.all([describePhoto(arrival, bytes, false), describePhoto(departure, bytes, true)]);
  const requests = pair.map(photo => uploadRequest('http://localhost', photo));
  // Exercise the actual merged service without registering routes or writing a project database.
  const result = spawnSync('python3', ['-c', `
import base64, json, sqlite3, sys, tempfile
from urllib.parse import unquote
from server import media
payload = json.loads(sys.argv[1])
data = base64.b64decode(payload["data"])
db = sqlite3.connect(":memory:")
media.initialize(db)
receipts = []
with tempfile.TemporaryDirectory() as root:
    for request in payload["requests"]:
        key = request["url"].rsplit("/", 1)[1]
        headers = request["headers"]
        meta = json.loads(unquote(headers["X-Media-Metadata"]))
        for _ in range(2):
            stored = media.store_media(db, key, data, content_type=headers["Content-Type"],
                checksum=meta["checksum"], owner=meta["owner"], room=meta["room"],
                observation_date=meta["observationDate"], captured_at=meta["capturedAt"],
                item_ids=meta["itemIds"], storage_root=root)
        assert media.retrieve_media(db, key, owner=meta["owner"], storage_root=root) == (stored, data)
        receipts.append(stored)
    assert db.execute("SELECT COUNT(*) FROM media_objects").fetchone()[0] == 2
    assert db.execute("SELECT COUNT(*) FROM media_links").fetchone()[0] == 2
print(json.dumps(receipts))
`, JSON.stringify({ requests, data: Buffer.from(bytes).toString('base64') })], {
    cwd: existsSync('server/media.py') ? '.' : '..', encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const receipts = JSON.parse(result.stdout);
  pair.forEach((photo, index) => assert.equal(verifyReceipt(photo, receipts[index]).upload, 'verified'));
});
