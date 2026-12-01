/**
 * Pure-JS Remuxer & Container Packager using bundled mux.js.
 * Supports MPEG-TS -> MP4/M4A transmuxing, fMP4 concatenation,
 * and dual-track fMP4 (video + audio) merging for DASH.
 */

import muxjs from '../lib/mux.js';

export function concatUint8Arrays(chunks) {
  let total = 0;
  for (const c of chunks) {
    if (c && c.byteLength) total += c.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    if (!c || !c.byteLength) continue;
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function detectContainer(bytes) {
  if (!bytes || bytes.byteLength < 4) return 'unknown';
  // MPEG-TS sync byte 0x47
  if (bytes[0] === 0x47 && (bytes.byteLength < 189 || bytes[188] === 0x47)) {
    return 'ts';
  }
  // ISO-BMFF (fMP4 / MP4): 'ftyp' or 'styp' or 'moof' at offset 4
  const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  if (boxType === 'ftyp' || boxType === 'styp' || boxType === 'moof' || boxType === 'moov') {
    return 'fmp4';
  }
  // ID3 or MP3 frame sync
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0x00)
  ) {
    return 'mp3';
  }
  // ADTS AAC
  if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) {
    return 'aac';
  }
  // WebM / Matroska EBML
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'webm';
  }
  return 'unknown';
}

/**
 * Transmuxes MPEG-TS chunks into fragmented MP4 (or audio-only M4A) using mux.js.
 * @param {Uint8Array[]} tsChunks
 * @param {{ audioOnly?: boolean }} [options]
 * @returns {{ bytes: Uint8Array, ext: string, mimeType: string }}
 */
export function transmuxTsToMp4(tsChunks, options = {}) {
  const audioOnly = Boolean(options.audioOnly);
  const transmuxer = new muxjs.mp4.Transmuxer({
    keepOriginalTimestamps: false,
    remux: !audioOnly
  });

  const initSegments = {};
  const mediaSegments = [];

  transmuxer.on('data', (segment) => {
    const trackType = segment.type || 'combined';
    if (audioOnly && trackType !== 'audio') {
      return;
    }
    if (segment.initSegment && !initSegments[trackType]) {
      initSegments[trackType] = segment.initSegment;
    }
    if (segment.data && segment.data.byteLength > 0) {
      mediaSegments.push(segment.data);
    }
  });

  for (const chunk of tsChunks) {
    if (chunk && chunk.byteLength > 0) {
      transmuxer.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
    }
  }
  transmuxer.flush();

  const init = audioOnly
    ? initSegments.audio
    : initSegments.combined || initSegments.video || initSegments.audio;

  if (!init || mediaSegments.length === 0) {
    // Fallback: if audioOnly produced nothing (e.g. combined-only stream), retry with remux: true
    if (audioOnly) {
      return transmuxTsToMp4(tsChunks, { audioOnly: false });
    }
    const raw = concatUint8Arrays(tsChunks);
    return { bytes: raw, ext: 'ts', mimeType: 'video/mp2t' };
  }

  const out = concatUint8Arrays([init, ...mediaSegments]);
  if (audioOnly) {
    return { bytes: out, ext: 'm4a', mimeType: 'audio/mp4' };
  }
  return { bytes: out, ext: 'mp4', mimeType: 'video/mp4' };
}

// --- ISO-BMFF Box helpers for merging DASH video + audio fMP4 tracks ---

function readUint32BE(buf, offset) {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeUint32BE(buf, offset, val) {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function parseBoxes(bytes, start = 0, end = bytes.byteLength) {
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size = readUint32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );
    if (size < 8 || offset + size > end) break;
    boxes.push({
      type,
      offset,
      size,
      data: bytes.subarray(offset, offset + size),
      payload: bytes.subarray(offset + 8, offset + size)
    });
    offset += size;
  }
  return boxes;
}

function makeBox(type, payloads) {
  let payloadLen = 0;
  for (const p of payloads) payloadLen += p.byteLength;
  const out = new Uint8Array(8 + payloadLen);
  writeUint32BE(out, 0, out.byteLength);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let pos = 8;
  for (const p of payloads) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function rewriteTrackIdInTrak(trakBytes, newTrackId) {
  const copy = new Uint8Array(trakBytes);
  const children = parseBoxes(copy, 8, copy.byteLength);
  for (const child of children) {
    if (child.type === 'tkhd') {
      const version = copy[child.offset + 8];
      const trackIdOffset = version === 1 ? child.offset + 28 : child.offset + 20;
      if (trackIdOffset + 4 <= child.offset + child.size) {
        writeUint32BE(copy, trackIdOffset, newTrackId);
      }
    }
  }
  return copy;
}

function rewriteTrackIdInTrex(trexBytes, newTrackId) {
  const copy = new Uint8Array(trexBytes);
  if (copy.byteLength >= 16) {
    writeUint32BE(copy, 12, newTrackId);
  }
  return copy;
}

function rewriteTrackIdInMoof(moofBytes, newTrackId) {
  const copy = new Uint8Array(moofBytes);
  const children = parseBoxes(copy, 8, copy.byteLength);
  for (const child of children) {
    if (child.type === 'traf') {
      const trafChildren = parseBoxes(copy, child.offset + 8, child.offset + child.size);
      for (const tc of trafChildren) {
        if (tc.type === 'tfhd' && tc.size >= 16) {
          writeUint32BE(copy, tc.offset + 12, newTrackId);
        }
      }
    }
  }
  return copy;
}

/**
 * Merges a fragmented MP4 video stream and fragmented MP4 audio stream into a single playable MP4.
 * Falls back to videoBytes if structure is not standard fMP4.
 * @param {Uint8Array} videoBytes
 * @param {Uint8Array} audioBytes
 * @returns {Uint8Array}
 */
export function mergeFmp4Tracks(videoBytes, audioBytes) {
  const vBoxes = parseBoxes(videoBytes);
  const aBoxes = parseBoxes(audioBytes);

  const vFtyp = vBoxes.find((b) => b.type === 'ftyp');
  const vMoov = vBoxes.find((b) => b.type === 'moov');
  const aMoov = aBoxes.find((b) => b.type === 'moov');

  if (!vMoov || !aMoov) {
    return videoBytes;
  }

  const vMoovChildren = parseBoxes(videoBytes, vMoov.offset + 8, vMoov.offset + vMoov.size);
  const aMoovChildren = parseBoxes(audioBytes, aMoov.offset + 8, aMoov.offset + aMoov.size);

  const vMvhd = vMoovChildren.find((b) => b.type === 'mvhd');
  const vTrak = vMoovChildren.find((b) => b.type === 'trak');
  const aTrak = aMoovChildren.find((b) => b.type === 'trak');

  if (!vMvhd || !vTrak || !aTrak) {
    return videoBytes;
  }

  // Update next_track_ID in mvhd to 3
  const mvhdCopy = new Uint8Array(vMvhd.data);
  if (mvhdCopy.byteLength >= 4) {
    writeUint32BE(mvhdCopy, mvhdCopy.byteLength - 4, 3);
  }

  const vTrakFixed = rewriteTrackIdInTrak(vTrak.data, 1);
  const aTrakFixed = rewriteTrackIdInTrak(aTrak.data, 2);

  // Combine mvex (trex for track 1 and track 2)
  const vMvex = vMoovChildren.find((b) => b.type === 'mvex');
  const aMvex = aMoovChildren.find((b) => b.type === 'mvex');
  const mvexPayloads = [];
  if (vMvex) {
    const vMvexChildren = parseBoxes(videoBytes, vMvex.offset + 8, vMvex.offset + vMvex.size);
    for (const c of vMvexChildren) {
      mvexPayloads.push(c.type === 'trex' ? rewriteTrackIdInTrex(c.data, 1) : c.data);
    }
  }
  if (aMvex) {
    const aMvexChildren = parseBoxes(audioBytes, aMvex.offset + 8, aMvex.offset + aMvex.size);
    for (const c of aMvexChildren) {
      if (c.type === 'trex') {
        mvexPayloads.push(rewriteTrackIdInTrex(c.data, 2));
      }
    }
  }

  const moovPayloads = [mvhdCopy, vTrakFixed, aTrakFixed];
  if (mvexPayloads.length > 0) {
    moovPayloads.push(makeBox('mvex', mvexPayloads));
  }
  const mergedMoov = makeBox('moov', moovPayloads);

  const outputParts = [];
  if (vFtyp) outputParts.push(vFtyp.data);
  outputParts.push(mergedMoov);

  const vFragments = vBoxes.filter((b) => b.type === 'moof' || b.type === 'mdat');
  const aFragments = aBoxes.filter((b) => b.type === 'moof' || b.type === 'mdat');

  for (const frag of vFragments) {
    outputParts.push(frag.type === 'moof' ? rewriteTrackIdInMoof(frag.data, 1) : frag.data);
  }
  for (const frag of aFragments) {
    outputParts.push(frag.type === 'moof' ? rewriteTrackIdInMoof(frag.data, 2) : frag.data);
  }

  return concatUint8Arrays(outputParts);
}

/**
 * Unified remuxing entry point for HLS/DASH/Direct segments.
 */
export function remuxStream({ videoChunks = [], audioChunks = [], videoInit = null, audioInit = null, mode = 'video' }) {
  const audioOnly = mode === 'audio_mp3';

  if (audioOnly && audioChunks.length > 0) {
    const first = audioInit || audioChunks[0];
    const kind = detectContainer(first);
    if (kind === 'ts') {
      return transmuxTsToMp4(audioChunks, { audioOnly: true });
    }
    const combined = concatUint8Arrays(audioInit ? [audioInit, ...audioChunks] : audioChunks);
    if (kind === 'mp3') return { bytes: combined, ext: 'mp3', mimeType: 'audio/mpeg' };
    if (kind === 'aac') return { bytes: combined, ext: 'aac', mimeType: 'audio/aac' };
    if (kind === 'webm') return { bytes: combined, ext: 'weba', mimeType: 'audio/webm' };
    return { bytes: combined, ext: 'm4a', mimeType: 'audio/mp4' };
  }

  const primaryChunks = videoChunks.length > 0 ? videoChunks : audioChunks;
  const primaryInit = videoChunks.length > 0 ? videoInit : audioInit;
  const firstPrimary = primaryInit || primaryChunks[0];
  const primaryKind = detectContainer(firstPrimary);

  if (primaryKind === 'ts') {
    return transmuxTsToMp4(primaryChunks, { audioOnly });
  }

  const videoBytes = concatUint8Arrays(primaryInit ? [primaryInit, ...primaryChunks] : primaryChunks);

  if (audioOnly) {
    if (primaryKind === 'mp3') return { bytes: videoBytes, ext: 'mp3', mimeType: 'audio/mpeg' };
    if (primaryKind === 'aac') return { bytes: videoBytes, ext: 'aac', mimeType: 'audio/aac' };
    return { bytes: videoBytes, ext: 'm4a', mimeType: 'audio/mp4' };
  }

  if (videoChunks.length > 0 && audioChunks.length > 0 && primaryKind === 'fmp4') {
    const audioBytes = concatUint8Arrays(audioInit ? [audioInit, ...audioChunks] : audioChunks);
    const merged = mergeFmp4Tracks(videoBytes, audioBytes);
    return { bytes: merged, ext: 'mp4', mimeType: 'video/mp4' };
  }

  if (primaryKind === 'webm') {
    return { bytes: videoBytes, ext: 'webm', mimeType: 'video/webm' };
  }
  return { bytes: videoBytes, ext: 'mp4', mimeType: 'video/mp4' };
}
