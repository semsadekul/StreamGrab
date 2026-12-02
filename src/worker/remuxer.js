/**
 * Pure-JS Remuxer & Container Packager using bundled mux.js.
 * Supports MPEG-TS -> MP4/M4A transmuxing, fMP4 concatenation,
 * and dual-track fMP4 (video + audio) merging for DASH, emitting Blob parts
 * so large outputs can stay disk-backed.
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
 * Splits a byte stream into whole top-level ISO-BMFF boxes (handles 64-bit sizes).
 * push() returns the boxes completed so far, so a streamed fMP4 can be stored box by box.
 */
export function createBoxSplitter() {
  let pending = new Uint8Array(0);
  return {
    push(chunk) {
      pending = pending.length ? concatUint8Arrays([pending, chunk]) : new Uint8Array(chunk);
      const boxes = [];
      let offset = 0;
      while (pending.length - offset >= 8) {
        let size = readUint32BE(pending, offset);
        if (size === 1) {
          if (pending.length - offset < 16) break;
          size = readUint32BE(pending, offset + 8) * 2 ** 32 + readUint32BE(pending, offset + 12);
        } else if (size === 0) {
          break; // box runs to end of stream: emitted by end()
        }
        if (size < 8) throw new Error(`Invalid MP4 box size ${size}`);
        if (pending.length - offset < size) break;
        boxes.push(pending.slice(offset, offset + size));
        offset += size;
      }
      pending = pending.slice(offset);
      return boxes;
    },
    /** Anything left over (a to-end-of-stream box, or a truncated tail). */
    end() {
      const rest = pending;
      pending = new Uint8Array(0);
      return rest.length ? [rest] : [];
    }
  };
}

export function boxType(box) {
  return box.length >= 8 ? String.fromCharCode(box[4], box[5], box[6], box[7]) : '';
}

const EMPTY_TRACK = { count: 0, read: async () => new Uint8Array(0), part: async () => new Uint8Array(0) };

// TS is fed to mux.js in batches this big; each flush ends a fragment, so bigger
// batches mean fewer seams but more heap. ~32 MB keeps peak heap well under 200 MB.
const TS_FLUSH_BYTES = 32 * 1024 * 1024;

/**
 * In-memory output sink. The worker swaps in an OPFS-backed one so large outputs stay on disk.
 * @returns {{ write(bytes: Uint8Array): Promise<void>, close(): Promise<Blob> }}
 */
export function memoryOutput() {
  const chunks = [];
  return {
    write: async (bytes) => {
      chunks.push(bytes);
    },
    close: async () => new Blob(chunks)
  };
}

function sliceOf(source, start, end) {
  return source instanceof Uint8Array ? source.subarray(start, end) : source.slice(start, end);
}

function audioType(kind) {
  if (kind === 'mp3') return { ext: 'mp3', mimeType: 'audio/mpeg' };
  if (kind === 'aac') return { ext: 'aac', mimeType: 'audio/aac' };
  if (kind === 'webm') return { ext: 'weba', mimeType: 'audio/webm' };
  return { ext: 'm4a', mimeType: 'audio/mp4' };
}

async function allParts(track, init = null) {
  const parts = init ? [init] : [];
  for (let i = 0; i < track.count; i++) {
    parts.push(await track.part(i));
  }
  return parts;
}

/**
 * Builds [ftyp?, moov] for a two-track (video=1, audio=2) fMP4 from each track's init boxes.
 * @returns {Uint8Array[] | null} null when either side lacks a usable moov/trak.
 */
function buildMergedHead(videoBytes, audioBytes) {
  const vBoxes = parseBoxes(videoBytes);
  const aBoxes = parseBoxes(audioBytes);

  const vFtyp = vBoxes.find((b) => b.type === 'ftyp');
  const vMoov = vBoxes.find((b) => b.type === 'moov');
  const aMoov = aBoxes.find((b) => b.type === 'moov');
  if (!vMoov || !aMoov) return null;

  const vMoovChildren = parseBoxes(videoBytes, vMoov.offset + 8, vMoov.offset + vMoov.size);
  const aMoovChildren = parseBoxes(audioBytes, aMoov.offset + 8, aMoov.offset + aMoov.size);

  const vMvhd = vMoovChildren.find((b) => b.type === 'mvhd');
  const vTrak = vMoovChildren.find((b) => b.type === 'trak');
  const aTrak = aMoovChildren.find((b) => b.type === 'trak');
  if (!vMvhd || !vTrak || !aTrak) return null;

  // Update next_track_ID in mvhd to 3
  const mvhdCopy = new Uint8Array(vMvhd.data);
  if (mvhdCopy.byteLength >= 4) {
    writeUint32BE(mvhdCopy, mvhdCopy.byteLength - 4, 3);
  }

  // Combine mvex (trex for track 1 and track 2)
  const vMvex = vMoovChildren.find((b) => b.type === 'mvex');
  const aMvex = aMoovChildren.find((b) => b.type === 'mvex');
  const mvexPayloads = [];
  if (vMvex) {
    for (const c of parseBoxes(videoBytes, vMvex.offset + 8, vMvex.offset + vMvex.size)) {
      mvexPayloads.push(c.type === 'trex' ? rewriteTrackIdInTrex(c.data, 1) : c.data);
    }
  }
  if (aMvex) {
    for (const c of parseBoxes(audioBytes, aMvex.offset + 8, aMvex.offset + aMvex.size)) {
      if (c.type === 'trex') mvexPayloads.push(rewriteTrackIdInTrex(c.data, 2));
    }
  }

  const moovPayloads = [mvhdCopy, rewriteTrackIdInTrak(vTrak.data, 1), rewriteTrackIdInTrak(aTrak.data, 2)];
  if (mvexPayloads.length > 0) {
    moovPayloads.push(makeBox('mvex', mvexPayloads));
  }
  const head = vFtyp ? [vFtyp.data] : [];
  head.push(makeBox('moov', moovPayloads));
  return head;
}

/**
 * moof/mdat parts of one segment: moof copied with the new track ID, mdat sliced from
 * `source` so a disk-backed segment never gets copied into the heap.
 */
function fragmentParts(bytes, trackId, source = bytes) {
  return parseBoxes(bytes)
    .filter((b) => b.type === 'moof' || b.type === 'mdat')
    .map((b) => (b.type === 'moof' ? rewriteTrackIdInMoof(b.data, trackId) : sliceOf(source, b.offset, b.offset + b.size)));
}

/**
 * Merges a fragmented MP4 video stream and fragmented MP4 audio stream into a single playable MP4.
 * Falls back to videoBytes if structure is not standard fMP4.
 * @param {Uint8Array} videoBytes
 * @param {Uint8Array} audioBytes
 * @returns {Uint8Array}
 */
export function mergeFmp4Tracks(videoBytes, audioBytes) {
  const head = buildMergedHead(videoBytes, audioBytes);
  if (!head) return videoBytes;
  return concatUint8Arrays([...head, ...fragmentParts(videoBytes, 1), ...fragmentParts(audioBytes, 2)]);
}

async function mergeFmp4Parts(video, audio, videoInit, audioInit) {
  const head = buildMergedHead(videoInit || (await video.read(0)), audioInit || (await audio.read(0)));
  if (!head) return null;
  const parts = [...head];
  for (const [track, trackId] of [[video, 1], [audio, 2]]) {
    for (let i = 0; i < track.count; i++) {
      parts.push(...fragmentParts(await track.read(i), trackId, await track.part(i)));
    }
  }
  return parts;
}

/**
 * Transmuxes MPEG-TS segments into fragmented MP4 (or audio-only M4A) with mux.js,
 * writing media fragments to `createOutput()` as it goes so the heap stays bounded.
 */
async function transmuxTsToParts(track, { audioOnly = false, createOutput = memoryOutput } = {}) {
  const transmuxer = new muxjs.mp4.Transmuxer({
    keepOriginalTimestamps: false,
    remux: !audioOnly
  });

  const initSegments = {};
  let pending = [];
  transmuxer.on('data', (segment) => {
    const trackType = segment.type || 'combined';
    if (audioOnly && trackType !== 'audio') return;
    if (segment.initSegment && !initSegments[trackType]) {
      initSegments[trackType] = segment.initSegment;
    }
    if (segment.data && segment.data.byteLength > 0) {
      pending.push(segment.data);
    }
  });

  const out = await createOutput();
  let written = 0;
  let batchBytes = 0;
  const drain = async () => {
    transmuxer.flush();
    for (const data of pending) {
      await out.write(data);
      written += data.byteLength;
    }
    pending = [];
    batchBytes = 0;
  };

  for (let i = 0; i < track.count; i++) {
    const chunk = await track.read(i);
    if (chunk.byteLength === 0) continue;
    transmuxer.push(chunk);
    batchBytes += chunk.byteLength;
    if (batchBytes >= TS_FLUSH_BYTES) await drain();
  }
  await drain();
  const media = await out.close();

  const init = audioOnly ? initSegments.audio : initSegments.combined || initSegments.video || initSegments.audio;
  if (!init || written === 0) {
    // Fallback: if audioOnly produced nothing (e.g. combined-only stream), retry with remux: true
    if (audioOnly) return transmuxTsToParts(track, { audioOnly: false, createOutput });
    return { parts: await allParts(track), ext: 'ts', mimeType: 'video/mp2t' };
  }
  return audioOnly
    ? { parts: [init, media], ext: 'm4a', mimeType: 'audio/mp4' }
    : { parts: [init, media], ext: 'mp4', mimeType: 'video/mp4' };
}

/**
 * Unified remuxing entry point for HLS/DASH segments. Returns Blob parts instead of one
 * buffer so outputs larger than the JS heap can be assembled from disk-backed segments.
 * A track is `{ count, read(i) -> Promise<Uint8Array>, part(i) -> Promise<Blob|Uint8Array> }`.
 * @returns {Promise<{ parts: Array<Blob|Uint8Array>, ext: string, mimeType: string }>}
 */
export async function remuxToParts({
  video = EMPTY_TRACK,
  audio = EMPTY_TRACK,
  videoInit = null,
  audioInit = null,
  mode = 'video',
  createOutput = memoryOutput
}) {
  const audioOnly = mode === 'audio_mp3';

  if (audioOnly && audio.count > 0) {
    const kind = detectContainer(audioInit || (await audio.read(0)));
    if (kind === 'ts') return transmuxTsToParts(audio, { audioOnly: true, createOutput });
    return { parts: await allParts(audio, audioInit), ...audioType(kind) };
  }

  const primary = video.count > 0 ? video : audio;
  const primaryInit = video.count > 0 ? videoInit : audioInit;
  const kind = detectContainer(primaryInit || (primary.count > 0 ? await primary.read(0) : null));

  if (kind === 'ts') return transmuxTsToParts(primary, { audioOnly, createOutput });
  if (audioOnly) return { parts: await allParts(primary, primaryInit), ...audioType(kind) };

  if (video.count > 0 && audio.count > 0 && kind === 'fmp4') {
    const merged = await mergeFmp4Parts(video, audio, videoInit, audioInit);
    if (merged) return { parts: merged, ext: 'mp4', mimeType: 'video/mp4' };
  }

  const parts = await allParts(primary, primaryInit);
  if (kind === 'webm') return { parts, ext: 'webm', mimeType: 'video/webm' };
  return { parts, ext: 'mp4', mimeType: 'video/mp4' };
}

