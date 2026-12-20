/**
 * Offscreen Download & Remuxing Web Worker.
 * Handles HLS (.m3u8), DASH (.mpd), and direct media downloads,
 * AES-128-CBC decryption, concurrent segment fetching, OPFS buffering,
 * and MP4/M4A remuxing via mux.js.
 */

import { parseM3u8 } from './m3u8_parser.js';
import { parseMpd } from './mpd_parser.js';
import { remuxToParts, memoryOutput, createBoxSplitter, boxType, concatUint8Arrays } from './remuxer.js';

const DEFAULT_CONCURRENCY = 4;
// Coalesce small stream chunks before each OPFS write to cut per-write IPC overhead.
const OUTPUT_WRITE_BYTES = 4 * 1024 * 1024;
const DEFAULT_RETRIES = 4;
const DEFAULT_TIMEOUT_MS = 45_000;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 15_000;
// Network and server-side hiccups are worth retrying; auth/not-found errors are not.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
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

class HttpError extends Error {
  constructor(status, statusText, url, retryAfterMs = 0) {
    super(`HTTP ${status} ${statusText} for ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** A stream we recognise but must not (or cannot) decrypt. */
class UnsupportedStreamError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedStreamError';
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Per-job connection settings, clamped to sane values. */
function jobNetworkOptions(job) {
  return {
    concurrency: clampInt(job?.concurrency, 1, 8, DEFAULT_CONCURRENCY),
    retries: clampInt(job?.retries, 0, 10, DEFAULT_RETRIES),
    timeoutMs: clampInt(job?.timeoutMs, 5_000, 180_000, DEFAULT_TIMEOUT_MS)
  };
}

function parseRetryAfter(resp) {
  const raw = resp.headers.get('retry-after');
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.min(RETRY_MAX_MS, Math.max(0, seconds * 1000));
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(RETRY_MAX_MS, Math.max(0, date - Date.now()));
  return 0;
}

/**
 * fetch + optional body consumption with a per-attempt timeout.
 * `consume` runs while the timeout is still armed, so a stalled body read is retried too.
 * `retries` counts attempts *after* the first one; pass 0 for a single attempt.
 */
async function fetchWithRetry(url, {
  headers = {},
  byteRange = null,
  rangeStart = null,
  signal,
  retries = DEFAULT_RETRIES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  consume = null
} = {}) {
  const reqHeaders = sanitizeHeaders(headers);
  if (byteRange && Number.isFinite(byteRange.offset) && Number.isFinite(byteRange.length)) {
    const end = byteRange.offset + byteRange.length - 1;
    reqHeaders.Range = `bytes=${byteRange.offset}-${end}`;
  } else if (Number.isFinite(rangeStart) && rangeStart > 0) {
    reqHeaders.Range = `bytes=${rangeStart}-`;
  }

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    let attemptError = null;
    try {
      const resp = await fetch(url, {
        method: 'GET',
        headers: reqHeaders,
        signal: controller.signal
      });
      if (!resp.ok) {
        throw new HttpError(resp.status, resp.statusText, url, parseRetryAfter(resp));
      }
      return consume ? await consume(resp) : resp;
    } catch (err) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      attemptError = timedOut
        ? new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s for ${url}`)
        : err;
      lastErr = attemptError;
      const retryable =
        !(attemptError instanceof HttpError) || RETRYABLE_STATUS.has(attemptError.status);
      if (!retryable) throw attemptError;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (attemptError && attempt < retries) {
      const retryAfter = attemptError instanceof HttpError ? attemptError.retryAfterMs : 0;
      const wait = Math.min(
        RETRY_MAX_MS,
        Math.max(retryAfter, RETRY_BASE_MS * Math.pow(2, attempt))
      );
      await sleep(wait + Math.round(Math.random() * 250), signal);
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

async function fetchBytes(url, opts = {}) {
  return fetchWithRetry(url, {
    ...opts,
    consume: async (resp) => new Uint8Array(await resp.arrayBuffer())
  });
}

async function fetchText(url, opts = {}) {
  return fetchWithRetry(url, {
    ...opts,
    consume: (resp) => resp.text()
  });
}

/** reader.read() with a stall timer; a silent connection is cancelled and retried. */
function readWithTimeout(reader, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reader.cancel().catch(() => {});
      reject(new Error(`Connection stalled for ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/** Refuse streams whose keys we cannot obtain: DRM needs a license server. */
function assertHlsDownloadable(parsed) {
  if (parsed?.isDrm) {
    const systems = parsed.drmSystems?.length ? ` (${parsed.drmSystems.join(', ')})` : '';
    throw new UnsupportedStreamError(
      `This stream is DRM-protected${systems} and cannot be downloaded.`
    );
  }
  const unsupported = (parsed?.segments || []).find(
    (seg) => seg.key && seg.key.method && seg.key.method !== 'AES-128'
  );
  if (unsupported) {
    throw new UnsupportedStreamError(
      `This stream uses ${unsupported.key.method} encryption, which StreamGrab cannot decrypt.`
    );
  }
}

function assertDashDownloadable(mpd) {
  if (mpd?.isDrm) {
    const systems = mpd.drmSystems?.length ? ` (${mpd.drmSystems.join(', ')})` : '';
    throw new UnsupportedStreamError(
      `This stream is DRM-protected${systems} and cannot be downloaded.`
    );
  }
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
  const { concurrency, retries, timeoutMs } = jobNetworkOptions(job);
  const net = { headers, signal, retries, timeoutMs };
  const startTime = Date.now();
  let bytesReceived = 0;

  postProgress(jobId, { progress: 0, bytesReceived: 0, totalBytes: 0, speedBps: 0, stage: 'fetching' });

  const playlistText = await fetchText(url, net);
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
      const audioText = await fetchText(selectedAudioUrl, net);
      parsed = parseM3u8(audioText, selectedAudioUrl);
      selectedAudioUrl = '';
    } else {
      const mediaText = await fetchText(variant.uri, net);
      parsed = parseM3u8(mediaText, variant.uri);
    }
  }

  if (parsed.type !== 'media' || parsed.segments.length === 0) {
    throw new Error('HLS playlist contains no media segments');
  }
  assertHlsDownloadable(parsed);

  let audioSegments = [];
  let audioInit = null;
  if (selectedAudioUrl && mode !== 'audio_mp3') {
    try {
      const audioText = await fetchText(selectedAudioUrl, net);
      const audioParsed = parseM3u8(audioText, selectedAudioUrl);
      if (audioParsed.type === 'media' && audioParsed.segments.length > 0) {
        assertHlsDownloadable(audioParsed);
        audioSegments = audioParsed.segments;
      }
    } catch (err) {
      if (err instanceof UnsupportedStreamError) throw err;
      // Proceed with primary stream if separate audio playlist fails
    }
  }

  const keyCache = new Map();
  async function getKeyBytes(keyUri) {
    if (keyCache.has(keyUri)) return keyCache.get(keyUri);
    const bytes = await fetchBytes(keyUri, net);
    keyCache.set(keyUri, bytes);
    return bytes;
  }

  let videoInit = null;
  if (parsed.segments[0]?.map?.uri) {
    videoInit = await fetchBytes(parsed.segments[0].map.uri, {
      ...net,
      byteRange: parsed.segments[0].map.byteRange
    });
    bytesReceived += videoInit.byteLength;
  }

  if (audioSegments[0]?.map?.uri) {
    audioInit = await fetchBytes(audioSegments[0].map.uri, {
      ...net,
      byteRange: audioSegments[0].map.byteRange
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
      concurrency,
      async (seg, idx) => {
        let data = await fetchBytes(seg.uri, { ...net, byteRange: seg.byteRange });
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
  const { concurrency, retries, timeoutMs } = jobNetworkOptions(job);
  const net = { headers, signal, retries, timeoutMs };
  const startTime = Date.now();
  let bytesReceived = 0;

  postProgress(jobId, { progress: 0, bytesReceived: 0, totalBytes: 0, speedBps: 0, stage: 'fetching' });

  const xmlText = await fetchText(url, net);
  const mpd = parseMpd(xmlText, url);
  assertDashDownloadable(mpd);

  const videoTrack = mode === 'audio_mp3' ? null : selectVariant(mpd.videoTracks, preferredQuality);
  const audioTrack = mpd.audioTracks[0] || null;

  if (!videoTrack && !audioTrack) {
    throw new Error('No playable video or audio tracks found in DASH MPD');
  }

  let videoInit = null;
  let audioInit = null;
  if (videoTrack?.initUrl) {
    videoInit = await fetchBytes(videoTrack.initUrl, net);
    bytesReceived += videoInit.byteLength;
  }
  if (audioTrack?.initUrl) {
    audioInit = await fetchBytes(audioTrack.initUrl, net);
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
      concurrency,
      async (seg, idx) => {
        const data = await fetchBytes(seg.url, { ...net, byteRange: seg.byteRange });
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
  const { retries, timeoutMs } = jobNetworkOptions(job);
  const startTime = Date.now();

  postProgress(jobId, { progress: 0, bytesReceived: 0, totalBytes: 0, speedBps: 0, stage: 'fetching' });

  let out = await store.createOutput();
  let bytesReceived = 0;
  let totalBytes = 0;
  let contentType = '';
  let lastErr = null;

  const report = () => {
    const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
    postProgress(jobId, {
      progress: totalBytes > 0 ? Math.min(0.95, bytesReceived / totalBytes) : 0.5,
      bytesReceived,
      totalBytes,
      speedBps: Math.round(bytesReceived / elapsedSec),
      stage: 'fetching'
    });
  };

  // A dropped connection resumes from the last flushed byte via a Range request.
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    let reader = null;
    try {
      const resp = await fetchWithRetry(url, {
        headers,
        signal,
        retries: 0,
        timeoutMs,
        rangeStart: bytesReceived
      });

      // The server ignored the resume range: start over in a fresh output file.
      if (bytesReceived > 0 && resp.status !== 206) {
        try {
          await out.close();
        } catch {
          // The partial file is discarded with the job directory.
        }
        out = await store.createOutput();
        bytesReceived = 0;
        totalBytes = 0;
      }

      const contentLength = Number.parseInt(resp.headers.get('content-length') || '0', 10) || 0;
      if (resp.status === 206) {
        totalBytes = contentLength ? bytesReceived + contentLength : 0;
      } else if (contentLength) {
        totalBytes = contentLength;
      }
      contentType =
        (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || contentType;

      if (resp.body && resp.body.getReader) {
        reader = resp.body.getReader();
        for (;;) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw new DOMException('Aborted', 'AbortError');
          }
          const { done, value } = await readWithTimeout(reader, timeoutMs);
          if (done) break;
          if (value && value.byteLength > 0) {
            await out.write(value);
            bytesReceived += value.byteLength;
            report();
          }
        }
      } else {
        const buf = new Uint8Array(await resp.arrayBuffer());
        await out.write(buf);
        bytesReceived += buf.byteLength;
        report();
      }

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

      const file = await out.close();
      return { parts: [file], ext, mimeType };
    } catch (err) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      lastErr = err;

      // 403/404 and friends will not fix themselves; surface them immediately.
      if (err instanceof HttpError && !RETRYABLE_STATUS.has(err.status) && err.status !== 416) {
        throw err;
      }

      if (reader) {
        await reader.cancel().catch(() => {});
      }

      // A stale resume offset (file changed or server disagrees): start over cleanly.
      if (err instanceof HttpError && err.status === 416) {
        try {
          await out.close();
        } catch {
          // Ignore
        }
        out = await store.createOutput();
        bytesReceived = 0;
        totalBytes = 0;
      }

      if (attempt < retries) {
        const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, attempt));
        await sleep(wait + Math.round(Math.random() * 250), signal);
      }
    }
  }

  throw lastErr || new Error(`Failed to download ${url}`);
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
    fetchFunction: (input, init) => {
      const combinedSignal =
        init?.signal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, init.signal])
          : signal;
      return fetch(input, { ...init, signal: combinedSignal });
    }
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
