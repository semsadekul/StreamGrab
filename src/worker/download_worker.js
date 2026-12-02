/**
 * Offscreen Download & Remuxing Web Worker.
 * Handles HLS (.m3u8), DASH (.mpd), and direct media downloads,
 * AES-128-CBC decryption, concurrent segment fetching, OPFS buffering,
 * and MP4/M4A remuxing via mux.js.
 */

import { parseM3u8 } from './m3u8_parser.js';
import { parseMpd } from './mpd_parser.js';
import { remuxToParts, memoryOutput, createBoxSplitter, boxType, concatUint8Arrays } from './remuxer.js';

const CONCURRENCY = 4;
// Coalesce small stream chunks before each OPFS write to cut per-write IPC overhead.
const OUTPUT_WRITE_BYTES = 4 * 1024 * 1024;
const MAX_RETRIES = 3;
const FORBIDDEN_HEADERS = new Set([
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
  'via'
]);

const activeJobs = new Map();

function sanitizeHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower) || lower.startsWith('sec-') || lower.startsWith('proxy-')) {
      continue;
    }
    if (v !== undefined && v !== null) {
      out[k] = String(v);
    }
  }
  return out;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true }
    );
  });
}

async function fetchWithRetry(url, { headers = {}, byteRange = null, signal } = {}) {
  const reqHeaders = sanitizeHeaders(headers);
  if (byteRange && Number.isFinite(byteRange.offset) && Number.isFinite(byteRange.length)) {
    const end = byteRange.offset + byteRange.length - 1;
    reqHeaders.Range = `bytes=${byteRange.offset}-${end}`;
  }

  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      const resp = await fetch(url, {
        method: 'GET',
        headers: reqHeaders,
        signal
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText} for ${url}`);
      }
      return resp;
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw err;
      }
      lastErr = err;
      if (attempt < MAX_RETRIES) {
        await sleep(400 * Math.pow(2, attempt), signal);
      }
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

async function fetchBytes(url, opts) {
  const resp = await fetchWithRetry(url, opts);
  const buf = await resp.arrayBuffer();
  return new Uint8Array(buf);
}

async function fetchText(url, opts) {
  const resp = await fetchWithRetry(url, opts);
  return resp.text();
}

/**
 * OPFS-backed segment store to keep peak JS heap usage low on large streams.
 * Falls back transparently to in-memory Uint8Array[] if OPFS is unavailable.
 * The final Blob references these OPFS files, so the job directory must outlive the
 * worker: the offscreen document deletes it once the download is saved or fails.
 */
class SegmentStore {
  constructor(jobId) {
    this.jobId = jobId;
    this.dirHandle = null;
    this.memoryMap = new Map();
    this.useOpfs = false;
    this.outputCount = 0;
  }

  async init() {
    try {
      if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
        const root = await navigator.storage.getDirectory();
        this.dirHandle = await root.getDirectoryHandle(`fvd_job_${this.jobId}`, { create: true });
        this.useOpfs = true;
      }
    } catch {
      this.useOpfs = false;
    }
  }

  async put(key, bytes) {
    if (this.useOpfs && this.dirHandle) {
      try {
        const fh = await this.dirHandle.getFileHandle(`${key}.seg`, { create: true });
        const writable = await fh.createWritable();
        await writable.write(bytes);
        await writable.close();
        return;
      } catch {
        // Fallback to memory for this segment
      }
    }
    this.memoryMap.set(key, bytes);
  }

  /** Disk-backed File (or in-memory bytes) usable as a Blob part without loading it. */
  async part(key) {
    if (this.memoryMap.has(key)) return this.memoryMap.get(key);
    const fh = await this.dirHandle.getFileHandle(`${key}.seg`);
    return fh.getFile();
  }

  async bytes(key) {
    const part = await this.part(key);
    return part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer());
  }

  /** Remux-track view over stored keys, read one segment at a time. */
  track(keys) {
    return { count: keys.length, read: (i) => this.bytes(keys[i]), part: (i) => this.part(keys[i]) };
  }

  /** Append-only output file; close() returns a disk-backed File. */
  async createOutput() {
    if (!this.useOpfs || !this.dirHandle) return memoryOutput();
    const fh = await this.dirHandle.getFileHandle(`out_${this.outputCount++}.bin`, { create: true });
    const writable = await fh.createWritable();
    let buffered = [];
    let bufferedBytes = 0;
    const flush = async () => {
      if (bufferedBytes === 0) return;
      await writable.write(buffered.length === 1 ? buffered[0] : new Blob(buffered));
      buffered = [];
      bufferedBytes = 0;
    };
    return {
      write: async (bytes) => {
        buffered.push(bytes);
        bufferedBytes += bytes.byteLength;
        if (bufferedBytes >= OUTPUT_WRITE_BYTES) await flush();
      },
      close: async () => {
        await flush();
        await writable.close();
        return fh.getFile();
      }
    };
  }
}

async function runPool(items, concurrency, workerFn, signal) {
  let nextIdx = 0;
  const results = new Array(items.length);

  async function worker() {
    while (nextIdx < items.length) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const idx = nextIdx++;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const workers = [];
  const count = Math.min(concurrency, items.length);
  for (let i = 0; i < count; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

function parseHexIv(ivStr) {
  if (!ivStr) return null;
  let hex = ivStr.trim();
  if (hex.startsWith('0x') || hex.startsWith('0X')) {
    hex = hex.slice(2);
  }
  hex = hex.padStart(32, '0');
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    iv[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return iv;
}

function sequenceToIv(seq) {
  const iv = new Uint8Array(16);
  let val = BigInt(seq);
  for (let i = 15; i >= 0; i--) {
    iv[i] = Number(val & 0xffn);
    val >>= 8n;
  }
  return iv;
}

async function decryptAes128(encryptedBytes, keyBytes, iv) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'AES-CBC' },
    false,
    ['decrypt']
  );
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv },
    cryptoKey,
    encryptedBytes
  );
  return new Uint8Array(decrypted);
}

function postProgress(jobId, data) {
  self.postMessage({
    type: 'PROGRESS',
    jobId,
    progress: data.progress ?? 0,
    bytesReceived: data.bytesReceived ?? 0,
    totalBytes: data.totalBytes ?? 0,
    speedBps: data.speedBps ?? 0,
    stage: data.stage || 'fetching'
  });
}

function selectVariant(variants, preferredQuality) {
  if (!variants || variants.length === 0) return null;
  if (!preferredQuality || preferredQuality === 'highest') {
    return variants[0];
  }
  const targetHeight = Number.parseInt(String(preferredQuality).replace(/\D/g, ''), 10);
  if (!Number.isFinite(targetHeight) || targetHeight <= 0) {
    return variants[0];
  }
  const exact = variants.find((v) => v.height === targetHeight);
  if (exact) return exact;
  const below = variants.find((v) => v.height > 0 && v.height <= targetHeight);
  return below || variants[variants.length - 1];
}

async function handleHlsJob(job, signal, store) {
  const { jobId, url, audioUrl, mode, headers, preferredQuality } = job;
  const startTime = Date.now();
  let bytesReceived = 0;

  postProgress(jobId, { progress: 0, bytesReceived: 0, totalBytes: 0, speedBps: 0, stage: 'fetching' });

  const playlistText = await fetchText(url, { headers, signal });
  let parsed = parseM3u8(playlistText, url);

  let selectedAudioUrl = audioUrl || '';
  if (parsed.type === 'master') {
    const variant = selectVariant(parsed.variants, preferredQuality);
    if (!variant) {
      throw new Error('No playable variants found in HLS master playlist');
    }
    if (!selectedAudioUrl && variant.audioGroup && parsed.audioTracks.length > 0) {
      const audioTrack =
        parsed.audioTracks.find((t) => t.groupId === variant.audioGroup && t.isDefault) ||
        parsed.audioTracks.find((t) => t.groupId === variant.audioGroup) ||
        parsed.audioTracks[0];
      if (audioTrack?.uri) {
        selectedAudioUrl = audioTrack.uri;
      }
    }
    if (mode === 'audio_mp3' && selectedAudioUrl) {
      const audioText = await fetchText(selectedAudioUrl, { headers, signal });
      parsed = parseM3u8(audioText, selectedAudioUrl);
      selectedAudioUrl = '';
    } else {
      const mediaText = await fetchText(variant.uri, { headers, signal });
      parsed = parseM3u8(mediaText, variant.uri);
    }
  }

  if (parsed.type !== 'media' || parsed.segments.length === 0) {
    throw new Error('HLS playlist contains no media segments');
  }

  let audioSegments = [];
  let audioInit = null;
  if (selectedAudioUrl && mode !== 'audio_mp3') {
    try {
      const audioText = await fetchText(selectedAudioUrl, { headers, signal });
      const audioParsed = parseM3u8(audioText, selectedAudioUrl);
      if (audioParsed.type === 'media' && audioParsed.segments.length > 0) {
        audioSegments = audioParsed.segments;
      }
    } catch {
      // Proceed with primary stream if separate audio playlist fails
    }
  }

  const keyCache = new Map();
  async function getKeyBytes(keyUri) {
    if (keyCache.has(keyUri)) return keyCache.get(keyUri);
    const bytes = await fetchBytes(keyUri, { headers, signal });
    keyCache.set(keyUri, bytes);
    return bytes;
  }

  let videoInit = null;
  if (parsed.segments[0]?.map?.uri) {
    videoInit = await fetchBytes(parsed.segments[0].map.uri, {
      headers,
      byteRange: parsed.segments[0].map.byteRange,
      signal
    });
    bytesReceived += videoInit.byteLength;
  }

  if (audioSegments[0]?.map?.uri) {
    audioInit = await fetchBytes(audioSegments[0].map.uri, {
      headers,
      byteRange: audioSegments[0].map.byteRange,
      signal
    });
    bytesReceived += audioInit.byteLength;
  }

  const totalCount = parsed.segments.length + audioSegments.length;
  let completedCount = 0;

  const updateProgress = (stage) => {
    const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
    const speedBps = Math.round(bytesReceived / elapsedSec);
    const progress = totalCount > 0 ? Math.min(0.95, (completedCount / totalCount) * 0.92) : 0;
    const estTotal = completedCount > 0 ? Math.round((bytesReceived / completedCount) * totalCount) : 0;
    postProgress(jobId, {
      progress,
      bytesReceived,
      totalBytes: estTotal,
      speedBps,
      stage
    });
  };

  const fetchAndStoreSegments = async (segments, prefix) => {
    const keys = [];
    await runPool(
      segments,
      CONCURRENCY,
      async (seg, idx) => {
        let data = await fetchBytes(seg.uri, { headers, byteRange: seg.byteRange, signal });
        bytesReceived += data.byteLength;

        if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
          updateProgress('decrypting');
          const keyBytes = await getKeyBytes(seg.key.uri);
          const iv = parseHexIv(seg.key.iv) || sequenceToIv(seg.index);
          data = await decryptAes128(data, keyBytes, iv);
        }

        const key = `${prefix}_${idx}`;
        keys[idx] = key;
        await store.put(key, data);
        completedCount++;
        updateProgress('fetching');
      },
      signal
    );
    return keys;
  };

  const videoKeys = await fetchAndStoreSegments(parsed.segments, 'v');
  const audioKeys = audioSegments.length > 0 ? await fetchAndStoreSegments(audioSegments, 'a') : [];

  postProgress(jobId, {
    progress: 0.94,
    bytesReceived,
    totalBytes: bytesReceived,
    speedBps: Math.round(bytesReceived / Math.max(0.1, (Date.now() - startTime) / 1000)),
    stage: 'muxing'
  });

  return remuxToParts({
    video: store.track(videoKeys),
    audio: store.track(audioKeys),
    videoInit,
    audioInit,
    mode,
    createOutput: () => store.createOutput()
  });
}

async function handleDashJob(job, signal, store) {
  const { jobId, url, mode, headers, preferredQuality } = job;
  const startTime = Date.now();
  let bytesReceived = 0;

  postProgress(jobId, { progress: 0, bytesReceived: 0, totalBytes: 0, speedBps: 0, stage: 'fetching' });

  const xmlText = await fetchText(url, { headers, signal });
  const mpd = parseMpd(xmlText, url);

  const videoTrack = mode === 'audio_mp3' ? null : selectVariant(mpd.videoTracks, preferredQuality);
  const audioTrack = mpd.audioTracks[0] || null;

  if (!videoTrack && !audioTrack) {
    throw new Error('No playable video or audio tracks found in DASH MPD');
  }

  let videoInit = null;
  let audioInit = null;
  if (videoTrack?.initUrl) {
    videoInit = await fetchBytes(videoTrack.initUrl, { headers, signal });
    bytesReceived += videoInit.byteLength;
  }
  if (audioTrack?.initUrl) {
    audioInit = await fetchBytes(audioTrack.initUrl, { headers, signal });
    bytesReceived += audioInit.byteLength;
  }

  const vSegs = videoTrack?.segments || [];
  const aSegs = audioTrack?.segments || [];
  const totalCount = vSegs.length + aSegs.length;
  let completedCount = 0;

  const fetchTrack = async (segs, prefix) => {
    const keys = [];
    await runPool(
      segs,
      CONCURRENCY,
      async (seg, idx) => {
        const data = await fetchBytes(seg.url, { headers, byteRange: seg.byteRange, signal });
        bytesReceived += data.byteLength;
        const key = `${prefix}_${idx}`;
        keys[idx] = key;
        await store.put(key, data);
        completedCount++;
        const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
        postProgress(jobId, {
          progress: totalCount > 0 ? Math.min(0.92, (completedCount / totalCount) * 0.92) : 0,
          bytesReceived,
          totalBytes: Math.round((bytesReceived / completedCount) * totalCount),
          speedBps: Math.round(bytesReceived / elapsedSec),
          stage: 'fetching'
        });
      },
      signal
    );
    return keys;
  };

  const videoKeys = vSegs.length > 0 ? await fetchTrack(vSegs, 'v') : [];
  const audioKeys = aSegs.length > 0 ? await fetchTrack(aSegs, 'a') : [];

  postProgress(jobId, {
    progress: 0.94,
    bytesReceived,
    totalBytes: bytesReceived,
    speedBps: Math.round(bytesReceived / Math.max(0.1, (Date.now() - startTime) / 1000)),
    stage: 'muxing'
  });

  return remuxToParts({
    video: store.track(videoKeys),
    audio: store.track(audioKeys),
    videoInit,
    audioInit,
    mode,
    createOutput: () => store.createOutput()
  });
}

async function handleDirectJob(job, signal, store) {
  const { jobId, url, mode, headers } = job;
  const startTime = Date.now();

  postProgress(jobId, { progress: 0, bytesReceived: 0, totalBytes: 0, speedBps: 0, stage: 'fetching' });

  const resp = await fetchWithRetry(url, { headers, signal });
  const totalBytes = Number.parseInt(resp.headers.get('content-length') || '0', 10) || 0;
  const contentType = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();

  const out = await store.createOutput();
  let bytesReceived = 0;

  if (resp.body && resp.body.getReader) {
    const reader = resp.body.getReader();
    while (true) {
      if (signal?.aborted) {
        await reader.cancel();
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await out.write(value);
        bytesReceived += value.byteLength;
        const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
        postProgress(jobId, {
          progress: totalBytes > 0 ? Math.min(0.95, bytesReceived / totalBytes) : 0.5,
          bytesReceived,
          totalBytes,
          speedBps: Math.round(bytesReceived / elapsedSec),
          stage: 'fetching'
        });
      }
    }
  } else {
    const buf = new Uint8Array(await resp.arrayBuffer());
    await out.write(buf);
    bytesReceived = buf.byteLength;
  }

  const file = await out.close();
  const urlPath = url.split('?')[0].toLowerCase();
  let ext = 'mp4';
  let mimeType = contentType || 'video/mp4';

  if (urlPath.endsWith('.vtt') || contentType === 'text/vtt') {
    ext = 'vtt';
    mimeType = 'text/vtt';
  } else if (urlPath.endsWith('.srt')) {
    ext = 'srt';
    mimeType = 'application/x-subrip';
  } else if (urlPath.endsWith('.webm') || contentType === 'video/webm') {
    ext = 'webm';
    mimeType = 'video/webm';
  } else if (urlPath.endsWith('.mp3') || contentType === 'audio/mpeg') {
    ext = 'mp3';
    mimeType = 'audio/mpeg';
  } else if (urlPath.endsWith('.m4a') || contentType === 'audio/mp4') {
    ext = 'm4a';
    mimeType = 'audio/mp4';
  } else if (mode === 'audio_mp3') {
    ext = 'm4a';
    mimeType = 'audio/mp4';
  }

  return { parts: [file], ext, mimeType };
}

/**
 * YouTube SABR: stream the chosen video + audio formats with googlevideo's SabrStream, reusing
 * the token the page's player was issued. Streams are fMP4; they are stored box by box in OPFS
 * and merged like DASH tracks.
 */
async function handleSabrJob(job, signal, store) {
  const { jobId, mode, sabr } = job;
  if (!sabr?.url || !sabr.poToken) throw new Error('Missing YouTube stream details; play the video and try again');
  const { SabrStream, buildSabrFormat, EnabledTrackTypes } = await import('../lib/googlevideo.js');

  const audioOnly = mode === 'audio_mp3' || !sabr.videoItag;
  const formats = (sabr.formats || []).map(buildSabrFormat);
  const byItag = (itag) => formats.find((f) => f.itag === itag);
  const videoFormat = audioOnly ? undefined : byItag(sabr.videoItag);
  const audioFormat = byItag(sabr.audioItag);
  if ((!audioOnly && !videoFormat) || !audioFormat) {
    throw new Error('That YouTube quality is no longer offered; reload the page and try again');
  }

  const stream = new SabrStream({
    videoId: sabr.videoId,
    serverAbrStreamingUrl: sabr.url,
    videoPlaybackUstreamerConfig: sabr.ustreamerConfig,
    poToken: sabr.poToken,
    clientInfo: sabr.clientInfo,
    formats,
    fetchFunction: (input, init) => fetch(input, { ...init, signal })
  });
  signal.addEventListener('abort', () => stream.abort().catch(() => {}), { once: true });
  const failed = new Promise((_, reject) => stream.on('error', reject));

  const { videoStream, audioStream } = stream.start({
    videoFormat,
    audioFormat,
    enabledTrackTypes: audioOnly ? EnabledTrackTypes.AUDIO_ONLY : EnabledTrackTypes.VIDEO_AND_AUDIO,
    isPostLiveDvr: false
  });

  const total = (videoFormat?.contentLength || 0) + (audioFormat.contentLength || 0);
  const startTime = Date.now();
  let received = 0;
  let lastReport = 0;
  const report = () => {
    if (Date.now() - lastReport < 300) return;
    lastReport = Date.now();
    postProgress(jobId, {
      progress: total ? Math.min(0.92, (received / total) * 0.92) : 0.5,
      bytesReceived: received,
      totalBytes: total,
      speedBps: Math.round(received / Math.max(0.1, (Date.now() - startTime) / 1000)),
      stage: 'fetching'
    });
  };

  const read = async (readable, onBytes) => {
    const reader = readable.getReader();
    for (;;) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { done, value } = await reader.read();
      if (done) return;
      await onBytes(value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }
  };

  const collect = async (readable, prefix) => {
    const splitter = createBoxSplitter();
    const init = [];
    const keys = [];
    const save = async (boxes) => {
      for (const box of boxes) {
        const type = boxType(box);
        if (type === 'ftyp' || type === 'moov') {
          init.push(box);
        } else {
          const key = `${prefix}_${keys.length}`;
          await store.put(key, box);
          keys.push(key);
        }
      }
    };
    await read(readable, async (bytes) => {
      received += bytes.byteLength;
      report();
      await save(splitter.push(bytes));
    });
    await save(splitter.end());
    return { init: init.length ? concatUint8Arrays(init) : null, keys };
  };

  const [video, audio] = await Promise.race([
    Promise.all([
      audioOnly ? read(videoStream, async () => {}).then(() => ({ init: null, keys: [] })) : collect(videoStream, 'v'),
      collect(audioStream, 'a')
    ]),
    failed
  ]);
  if (!audio.keys.length || (!audioOnly && !video.keys.length)) {
    throw new Error('YouTube sent no media (the token may have expired); replay the video and try again');
  }

  postProgress(jobId, { progress: 0.94, bytesReceived: received, totalBytes: received, speedBps: 0, stage: 'muxing' });
  return remuxToParts({
    video: store.track(video.keys),
    audio: store.track(audio.keys),
    videoInit: video.init,
    audioInit: audio.init,
    mode: audioOnly ? 'audio_mp3' : 'video',
    createOutput: () => store.createOutput()
  });
}

async function runJob(job) {
  const { jobId, type } = job;
  const controller = new AbortController();
  activeJobs.set(jobId, controller);
  const store = new SegmentStore(jobId);

  try {
    await store.init();
    let result;
    if (type === 'hls') {
      result = await handleHlsJob(job, controller.signal, store);
    } else if (type === 'dash') {
      result = await handleDashJob(job, controller.signal, store);
    } else if (type === 'sabr') {
      result = await handleSabrJob(job, controller.signal, store);
    } else {
      result = await handleDirectJob(job, controller.signal, store);
    }

    // Composed from OPFS File parts, so the Blob stays disk-backed regardless of size.
    const blob = new Blob(result.parts, { type: result.mimeType });
    postProgress(jobId, {
      progress: 1,
      bytesReceived: blob.size,
      totalBytes: blob.size,
      speedBps: 0,
      stage: 'completed'
    });

    self.postMessage({
      type: 'COMPLETE',
      jobId,
      blob,
      size: blob.size,
      ext: result.ext,
      mimeType: result.mimeType
    });
  } catch (err) {
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      self.postMessage({
        type: 'ERROR',
        jobId,
        error: 'Download cancelled'
      });
    } else {
      self.postMessage({
        type: 'ERROR',
        jobId,
        error: err?.message || String(err)
      });
    }
  } finally {
    // OPFS job dir is removed by the offscreen document (see SegmentStore).
    activeJobs.delete(jobId);
  }
}

self.onmessage = (event) => {
  const msg = event.data || {};
  const cmd = msg.action || msg.type;
  if (cmd === 'START_JOB') {
    runJob(msg);
  } else if (cmd === 'CANCEL_JOB') {
    const controller = activeJobs.get(msg.jobId);
    if (controller) {
      controller.abort();
      activeJobs.delete(msg.jobId);
    }
  }
};
