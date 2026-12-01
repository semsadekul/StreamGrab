import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  concatUint8Arrays,
  detectContainer,
  transmuxTsToMp4,
  mergeFmp4Tracks,
  remuxStream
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

  it('transmuxTsToMp4 falls back to raw .ts when no valid TS frames are found', () => {
    const dummy = new Uint8Array(188);
    const res = transmuxTsToMp4([dummy]);
    assert.equal(res.ext, 'ts');
    assert.equal(res.mimeType, 'video/mp2t');
    assert.equal(res.bytes.length, 188);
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

  it('remuxStream handles fMP4 video+audio_mp3 mode', () => {
    const ftyp = makeBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d]));
    const init = concatUint8Arrays([ftyp, makeBox('moov', makeBox('mvhd', new Uint8Array(16)))]);
    const seg = concatUint8Arrays([makeBox('moof', new Uint8Array([1])), makeBox('mdat', new Uint8Array([2]))]);

    const videoRes = remuxStream({
      videoInit: init,
      videoChunks: [seg],
      mode: 'video'
    });
    assert.equal(videoRes.ext, 'mp4');
    assert.equal(videoRes.mimeType, 'video/mp4');
    assert.ok(videoRes.bytes.length === init.length + seg.length);

    const audioRes = remuxStream({
      audioInit: init,
      audioChunks: [seg],
      mode: 'audio_mp3'
    });
    assert.equal(audioRes.ext, 'm4a');
    assert.equal(audioRes.mimeType, 'audio/mp4');
  });
});
