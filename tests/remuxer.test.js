import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  concatUint8Arrays,
  detectContainer,
  mergeFmp4Tracks,
  remuxToParts
} from '../src/worker/remuxer.js';

function makeBox(type, payload = new Uint8Array(0)) {
  const size = 8 + payload.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size, false);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(payload, 8);
  return out;
}

function track(chunks, asBlob = false) {
  return {
    count: chunks.length,
    read: async (i) => chunks[i],
    part: async (i) => (asBlob ? new Blob([chunks[i]]) : chunks[i])
  };
}

async function toBytes(parts) {
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

describe('Remuxer & MP4/TS utilities', () => {
  it('concatUint8Arrays concatenates chunks accurately', () => {
    const merged = concatUint8Arrays([
      new Uint8Array([1, 2]),
      new Uint8Array([3, 4, 5])
    ]);
    assert.deepEqual(Array.from(merged), [1, 2, 3, 4, 5]);
  });

  it('detectContainer identifies TS, MP4/fMP4, WebM, and unknown bytes', () => {
    const ts = new Uint8Array(376);
    ts[0] = 0x47;
    ts[188] = 0x47;
    assert.equal(detectContainer(ts), 'ts');

    const mp4 = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d]));
    assert.equal(detectContainer(mp4), 'fmp4');

    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00]);
    assert.equal(detectContainer(webm), 'webm');

    assert.equal(detectContainer(new Uint8Array([1, 2, 3])), 'unknown');
  });

  it('remuxToParts falls back to raw .ts parts when no valid TS frames are found', async () => {
    const dummy = new Uint8Array(188);
    dummy[0] = 0x47;
    const res = await remuxToParts({ video: track([dummy]) });
    assert.equal(res.ext, 'ts');
    assert.equal(res.mimeType, 'video/mp2t');
    assert.equal((await toBytes(res.parts)).length, 188);
  });

  it('mergeFmp4Tracks merges video and audio fMP4 init+media boxes', () => {
    // Minimal synthetic fMP4 with ftyp + moov(mvhd, trak) + moof + mdat
    const vTrak = makeBox('trak', new Uint8Array([1, 2, 3, 4]));
    const vMvhd = makeBox('mvhd', new Uint8Array(20));
    const vMoov = makeBox('moov', concatUint8Arrays([vMvhd, vTrak]));
    const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d]));
    const vMoof = makeBox('moof', new Uint8Array([0xaa]));
    const vMdat = makeBox('mdat', new Uint8Array([0xbb]));
    const videoBytes = concatUint8Arrays([ftyp, vMoov, vMoof, vMdat]);

    const aTrak = makeBox('trak', new Uint8Array([5, 6, 7, 8]));
    const aMvhd = makeBox('mvhd', new Uint8Array(20));
    const aMoov = makeBox('moov', concatUint8Arrays([aMvhd, aTrak]));
    const aMoof = makeBox('moof', new Uint8Array([0xcc]));
    const aMdat = makeBox('mdat', new Uint8Array([0xdd]));
    const audioBytes = concatUint8Arrays([ftyp, aMoov, aMoof, aMdat]);

    const merged = mergeFmp4Tracks(videoBytes, audioBytes);
    assert.ok(merged.length > videoBytes.length);
    assert.equal(detectContainer(merged), 'fmp4');
  });

  it('remuxToParts concatenates fMP4 for video and audio_mp3 modes', async () => {
    const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d]));
    const init = concatUint8Arrays([ftyp, makeBox('moov', makeBox('mvhd', new Uint8Array(16)))]);
    const seg = concatUint8Arrays([makeBox('moof', new Uint8Array([1])), makeBox('mdat', new Uint8Array([2]))]);

    const videoRes = await remuxToParts({ videoInit: init, video: track([seg]), mode: 'video' });
    assert.equal(videoRes.ext, 'mp4');
    assert.equal(videoRes.mimeType, 'video/mp4');
    assert.deepEqual(await toBytes(videoRes.parts), concatUint8Arrays([init, seg]));

    const audioRes = await remuxToParts({ audioInit: init, audio: track([seg]), mode: 'audio_mp3' });
    assert.equal(audioRes.ext, 'm4a');
    assert.equal(audioRes.mimeType, 'audio/mp4');
  });

  for (const [label, asBlob] of [['in-memory', false], ['disk-backed Blob', true]]) {
    it(`remuxToParts merges split fMP4 tracks identically to mergeFmp4Tracks (${label} segments)`, async () => {
      const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d]));
      const tkhd = makeBox('tkhd', new Uint8Array(20));
      const vInit = concatUint8Arrays([ftyp, makeBox('moov', concatUint8Arrays([makeBox('mvhd', new Uint8Array(20)), makeBox('trak', tkhd)]))]);
      const aInit = concatUint8Arrays([ftyp, makeBox('moov', concatUint8Arrays([makeBox('mvhd', new Uint8Array(20)), makeBox('trak', tkhd)]))]);
      const traf = makeBox('traf', makeBox('tfhd', new Uint8Array(8)));
      const frag = (n) => concatUint8Arrays([makeBox('moof', traf), makeBox('mdat', new Uint8Array([n, n, n]))]);
      const vSegs = [frag(1), frag(2)];
      const aSegs = [frag(3), frag(4)];

      const res = await remuxToParts({
        videoInit: vInit,
        audioInit: aInit,
        video: track(vSegs, asBlob),
        audio: track(aSegs, asBlob)
      });
      if (asBlob) {
        // mdat payloads must stay as Blob slices, never copied into the heap
        assert.ok(res.parts.some((p) => p instanceof Blob));
      }
      const expected = mergeFmp4Tracks(concatUint8Arrays([vInit, ...vSegs]), concatUint8Arrays([aInit, ...aSegs]));
      assert.equal(res.ext, 'mp4');
      assert.deepEqual(await toBytes(res.parts), expected);
    });
  }
});
