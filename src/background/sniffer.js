/**
 * Media response sniffer and per-tab media store.
 * Detects HLS (.m3u8), DASH (.mpd), and direct video/audio streams while ignoring raw segments
 * and tiny non-stream range probes.
 */

import { MEDIA_TYPE } from '../shared/protocol.js';
import { extractDomain } from '../shared/naming.js';

const IGNORED_SEGMENT_EXTS = /\.(ts|m4s|m2ts)(\?|#|$)/i;
const HLS_EXT_RE = /\.m3u8(\?|#|$)/i;
const DASH_EXT_RE = /\.mpd(\?|#|$)/i;
const DIRECT_VIDEO_EXT_RE = /\.(mp4|webm|mkv|mov|m4v|flv|avi|3gp)(\?|#|$)/i;
const DIRECT_AUDIO_EXT_RE = /\.(mp3|m4a|aac|ogg|opus|wav|flac)(\?|#|$)/i;

export const MIN_DIRECT_CHUNK_BYTES = 50 * 1024; // 50 KB

const YOUTUBE_ITAG_LABELS = {
  18: { label: '360p', ext: 'mp4', audio: false },
  22: { label: '720p', ext: 'mp4', audio: false },
  133: { label: '240p', ext: 'mp4', audio: false },
  134: { label: '360p', ext: 'mp4', audio: false },
  135: { label: '480p', ext: 'mp4', audio: false },
  136: { label: '720p', ext: 'mp4', audio: false },
  137: { label: '1080p', ext: 'mp4', audio: false },
  140: { label: 'Audio (m4a)', ext: 'm4a', audio: true },
  243: { label: '360p', ext: 'webm', audio: false },
  244: { label: '480p', ext: 'webm', audio: false },
  247: { label: '720p', ext: 'webm', audio: false },
  248: { label: '1080p', ext: 'webm', audio: false },
  251: { label: 'Audio (opus)', ext: 'webm', audio: true },
  271: { label: '1440p', ext: 'webm', audio: false },
  298: { label: '720p60', ext: 'mp4', audio: false },
  299: { label: '1080p60', ext: 'mp4', audio: false },
  302: { label: '720p60', ext: 'webm', audio: false },
  303: { label: '1080p60', ext: 'webm', audio: false },
  313: { label: '2160p (4K)', ext: 'webm', audio: false }
};

const GENERIC_TITLES = new Set([
  'youtube',
  'vimeo',
  'twitch',
  'dailymotion',
  'untitled',
  'untitled media',
  'video'
]);

/** @type {Map<number, Map<string, Object>>} */
const tabMediaMap = new Map();

/** @type {Map<number, Object>} */
const tabPageMeta = new Map();

let idCounter = 1;

function nextMediaId() {
  return `m_${Date.now().toString(36)}_${idCounter++}`;
}

export function isGenericTitle(title, domain = '') {
  if (!title || typeof title !== 'string') return true;
  const norm = title.trim().toLowerCase();
  if (!norm) return true;
  if (GENERIC_TITLES.has(norm)) return true;
  if (domain && norm === domain.toLowerCase()) return true;
  return false;
}

function isGooglevideoPlayback(url) {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname.endsWith('googlevideo.com') &&
      parsed.pathname.includes('/videoplayback')
    );
  } catch {
    return false;
  }
}

/**
 * Strip volatile range/sequence params from googlevideo.com/videoplayback URLs
 * so downloading fetches the full stream instead of a single 8 KB chunk.
 */
export function normalizeMediaUrl(url) {
  if (!isGooglevideoPlayback(url)) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete('range');
    parsed.searchParams.delete('rn');
    parsed.searchParams.delete('rbuf');
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Canonicalize a media URL for deduplication in the per-tab store.
 * Deduplicates googlevideo.com/videoplayback URLs by `id` + `itag`.
 * @param {string} url
 * @returns {string}
 */
export function getCanonicalMediaKey(url) {
  if (!url || typeof url !== 'string') return '';
  if (isGooglevideoPlayback(url)) {
    try {
      const parsed = new URL(url);
      const itag = parsed.searchParams.get('itag');
      const vid = parsed.searchParams.get('id') || parsed.searchParams.get('ei') || 'yt';
      if (itag) {
        return `googlevideo:${vid}:${itag}`;
      }
    } catch {
      // Fallback
    }
  }
  return url;
}

/**
 * Look up a response header case-insensitively.
 * @param {Array<{ name: string, value?: string }>} headers
 * @param {string} target
 * @returns {string}
 */
export function getHeaderValue(headers = [], target) {
  const lower = target.toLowerCase();
  for (const h of headers) {
    if (h?.name?.toLowerCase() === lower && typeof h.value === 'string') {
      return h.value;
    }
  }
  return '';
}

/**
 * Classify a webRequest.onResponseStarted event as HLS, DASH, direct media, or null.
 * @param {Object} details
 * @returns {Object|null}
 */
export function classifyMediaResponse(details) {
  const { url, type, statusCode, responseHeaders = [] } = details || {};
  if (!url || typeof url !== 'string') return null;
  if (!/^https?:\/\//i.test(url)) return null;
  if (typeof statusCode === 'number' && (statusCode < 200 || statusCode >= 400)) {
    return null;
  }

  // Ignore raw transport/media segments
  if (IGNORED_SEGMENT_EXTS.test(url)) {
    return null;
  }

  const contentType = getHeaderValue(responseHeaders, 'content-type')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const contentLengthRaw = getHeaderValue(responseHeaders, 'content-length');
  const parsedSize = contentLengthRaw ? Number.parseInt(contentLengthRaw, 10) || 0 : 0;

  // 1. HLS (do NOT store manifest Content-Length as media size)
  if (
    HLS_EXT_RE.test(url) ||
    contentType === 'application/vnd.apple.mpegurl' ||
    contentType === 'application/x-mpegurl' ||
    contentType === 'audio/mpegurl'
  ) {
    return {
      mediaType: MEDIA_TYPE.HLS,
      type: MEDIA_TYPE.HLS,
      mimeType: contentType || 'application/vnd.apple.mpegurl',
      ext: 'mp4',
      isAudioOnly: false,
      size: null
    };
  }

  // 2. DASH (do NOT store manifest Content-Length as media size)
  if (DASH_EXT_RE.test(url) || contentType === 'application/dash+xml') {
    return {
      mediaType: MEDIA_TYPE.DASH,
      type: MEDIA_TYPE.DASH,
      mimeType: contentType || 'application/dash+xml',
      ext: 'mp4',
      isAudioOnly: false,
      size: null
    };
  }

  // 3. Special handling for YouTube googlevideo.com/videoplayback streams
  if (isGooglevideoPlayback(url)) {
    try {
      const parsed = new URL(url);
      const itag = Number.parseInt(parsed.searchParams.get('itag') || '0', 10) || 0;
      const clen = Number.parseInt(parsed.searchParams.get('clen') || '0', 10) || 0;
      const mimeParam = (parsed.searchParams.get('mime') || contentType || '').toLowerCase();
      const itagInfo = YOUTUBE_ITAG_LABELS[itag] || null;
      const isAudioOnly = Boolean(itagInfo?.audio || mimeParam.startsWith('audio/'));
      const ext = itagInfo?.ext || (mimeParam.includes('webm') ? 'webm' : isAudioOnly ? 'm4a' : 'mp4');
      const quality = itagInfo?.label || (itag ? `itag-${itag}` : 'source');
      const totalSize = clen > 0 ? clen : (parsedSize >= MIN_DIRECT_CHUNK_BYTES ? parsedSize : null);

      return {
        url: normalizeMediaUrl(url),
        dedupeKey: getCanonicalMediaKey(url),
        mediaType: MEDIA_TYPE.DIRECT,
        type: MEDIA_TYPE.DIRECT,
        mimeType: mimeParam || (isAudioOnly ? 'audio/mp4' : 'video/mp4'),
        ext,
        quality,
        isAudioOnly,
        size: totalSize
      };
    } catch {
      // Fall through to generic direct handling
    }
  }

  // 4. Direct video/audio
  const isVideoMime = contentType.startsWith('video/');
  const isAudioMime = contentType.startsWith('audio/');
  const isVideoExt = DIRECT_VIDEO_EXT_RE.test(url);
  const isAudioExt = DIRECT_AUDIO_EXT_RE.test(url);

  if (isVideoMime || isAudioMime || type === 'media' || isVideoExt || isAudioExt) {
    // Filter out tiny range-chunk probes (< 50 KB on 206 or range= requests)
    const hasRangeParam = /[?&]range=/i.test(url);
    if (hasRangeParam && (parsedSize === 0 || parsedSize < MIN_DIRECT_CHUNK_BYTES)) {
      return null;
    }
    if (statusCode === 206 && parsedSize > 0 && parsedSize < MIN_DIRECT_CHUNK_BYTES) {
      return null;
    }

    let ext = 'mp4';
    const extMatch = url.match(/\.([a-z0-9]{2,5})(?:\?|#|$)/i);
    if (extMatch) {
      ext = extMatch[1].toLowerCase();
    } else if (isAudioMime) {
      ext = contentType.includes('mpeg') ? 'mp3' : contentType.split('/')[1] || 'm4a';
    } else if (isVideoMime) {
      ext = contentType.split('/')[1] || 'mp4';
    }
    if (ext === 'quicktime') ext = 'mov';
    if (ext === 'x-matroska') ext = 'mkv';

    return {
      mediaType: MEDIA_TYPE.DIRECT,
      type: MEDIA_TYPE.DIRECT,
      mimeType: contentType || (isAudioMime || isAudioExt ? 'audio/mpeg' : 'video/mp4'),
      ext,
      isAudioOnly: Boolean(isAudioMime || isAudioExt),
      size: parsedSize || null
    };
  }

  return null;
}

/**
 * Store or update a detected media item for a tab.
 * @param {number} tabId
 * @param {Object} item
 * @returns {Object|null}
 */
export function addDetectedMedia(tabId, item) {
  if (typeof tabId !== 'number' || tabId < 0 || !item?.url) return null;

  let tabStore = tabMediaMap.get(tabId);
  if (!tabStore) {
    tabStore = new Map();
    tabMediaMap.set(tabId, tabStore);
  }

  const normalizedUrl = normalizeMediaUrl(item.url);
  const key = item.dedupeKey || getCanonicalMediaKey(normalizedUrl);
  const existing = tabStore.get(key);
  const meta = tabPageMeta.get(tabId);
  const pageUrl = item.pageUrl || meta?.pageUrl || '';
  const domain = item.domain || extractDomain(pageUrl || normalizedUrl);
  const mediaType = item.mediaType || existing?.mediaType || MEDIA_TYPE.DIRECT;
  const isManifest = mediaType === MEDIA_TYPE.HLS || mediaType === MEDIA_TYPE.DASH;

  const candidateTitle =
    (!isGenericTitle(item.title, domain) && item.title) ||
    (!isGenericTitle(meta?.title, domain) && meta?.title) ||
    (!isGenericTitle(existing?.title, domain) && existing?.title) ||
    item.title ||
    meta?.title ||
    existing?.title ||
    domain ||
    'Untitled Media';

  if (existing) {
    const updated = {
      ...existing,
      ...item,
      url: normalizedUrl,
      id: existing.id,
      mediaType,
      type: mediaType,
      detectedAt: existing.detectedAt,
      title: candidateTitle,
      poster: item.poster || meta?.poster || existing.poster || '',
      duration: item.duration || existing.duration || meta?.duration || 0,
      isDrm: Boolean(item.isDrm || existing.isDrm || meta?.isDrm),
      headers: { ...(existing.headers || {}), ...(item.headers || {}) },
      size: isManifest ? null : (item.size ?? existing.size ?? null),
      variants:
        Array.isArray(item.variants) && item.variants.length > 0
          ? item.variants
          : existing.variants || [],
      subtitles:
        Array.isArray(item.subtitles) && item.subtitles.length > 0
          ? item.subtitles
          : existing.subtitles || []
    };
    tabStore.set(key, updated);
    return updated;
  }

  const created = {
    id: nextMediaId(),
    tabId,
    url: normalizedUrl,
    pageUrl,
    domain,
    title: candidateTitle,
    poster: item.poster || meta?.poster || '',
    mediaType,
    type: mediaType,
    mimeType: item.mimeType || 'video/mp4',
    ext: item.ext || 'mp4',
    size: isManifest ? null : (item.size ?? null),
    duration: item.duration || meta?.duration || 0,
    quality: item.quality || (mediaType === MEDIA_TYPE.DIRECT ? 'source' : 'auto'),
    isAudioOnly: Boolean(item.isAudioOnly),
    isDrm: Boolean(item.isDrm || meta?.isDrm),
    headers: item.headers || {},
    variants: Array.isArray(item.variants) ? item.variants : [],
    subtitles: Array.isArray(item.subtitles) ? item.subtitles : [],
    detectedAt: Date.now()
  };

  tabStore.set(key, created);
  return created;
}

/**
 * Enrich a detected media item (e.g. after fetching & parsing an HLS/DASH manifest).
 * @param {number} tabId
 * @param {string} url
 * @param {Object} enrichment
 */
export function enrichMediaItem(tabId, url, enrichment = {}) {
  const tabStore = tabMediaMap.get(tabId);
  if (!tabStore) return null;
  const key = getCanonicalMediaKey(url);
  const existing = tabStore.get(key);
  if (!existing) return null;

  const updated = {
    ...existing,
    ...enrichment,
    id: existing.id,
    variants:
      Array.isArray(enrichment.variants) && enrichment.variants.length > 0
        ? enrichment.variants
        : existing.variants,
    subtitles:
      Array.isArray(enrichment.subtitles) && enrichment.subtitles.length > 0
        ? enrichment.subtitles
        : existing.subtitles
  };
  tabStore.set(key, updated);
  return updated;
}

/**
 * Update page metadata for a tab and enrich existing detected items.
 * @param {number} tabId
 * @param {Object} meta
 */
export function updateTabPageMeta(tabId, meta) {
  if (typeof tabId !== 'number' || tabId < 0 || !meta) return;
  tabPageMeta.set(tabId, meta);

  const tabStore = tabMediaMap.get(tabId);
  if (tabStore) {
    const allTracks = [];
    for (const v of meta.videos || []) {
      for (const t of v.tracks || []) {
        allTracks.push(t);
      }
    }
    for (const [key, item] of tabStore.entries()) {
      const domain = item.domain || extractDomain(meta.pageUrl || item.url);
      const nextTitle = !isGenericTitle(meta.title, domain) ? meta.title : (item.title || meta.title);
      tabStore.set(key, {
        ...item,
        title: nextTitle,
        pageUrl: meta.pageUrl || item.pageUrl,
        poster: meta.poster || item.poster,
        duration: item.duration || meta.duration || 0,
        isDrm: Boolean(item.isDrm || meta.isDrm),
        subtitles: item.subtitles?.length ? item.subtitles : allTracks
      });
    }
  }

  for (const v of meta.videos || []) {
    for (const srcObj of v.sources || []) {
      if (!srcObj.src || !/^https?:\/\//i.test(srcObj.src)) continue;
      const classified = classifyMediaResponse({
        url: srcObj.src,
        type: 'media',
        statusCode: 200,
        responseHeaders: srcObj.type ? [{ name: 'content-type', value: srcObj.type }] : []
      });
      if (classified) {
        addDetectedMedia(tabId, {
          url: srcObj.src,
          pageUrl: meta.pageUrl,
          title: meta.title,
          poster: v.poster || meta.poster,
          duration: v.duration || meta.duration || 0,
          quality: srcObj.label || (v.height ? `${v.height}p` : 'source'),
          isDrm: Boolean(v.hasMediaKeys || meta.isDrm),
          subtitles: v.tracks || [],
          ...classified
        });
      }
    }
  }

  for (const a of meta.audios || []) {
    for (const srcObj of a.sources || []) {
      if (!srcObj.src || !/^https?:\/\//i.test(srcObj.src)) continue;
      const classified = classifyMediaResponse({
        url: srcObj.src,
        type: 'media',
        statusCode: 200,
        responseHeaders: srcObj.type ? [{ name: 'content-type', value: srcObj.type }] : []
      });
      if (classified) {
        addDetectedMedia(tabId, {
          url: srcObj.src,
          pageUrl: meta.pageUrl,
          title: meta.title,
          poster: meta.poster,
          duration: a.duration || meta.duration || 0,
          isAudioOnly: true,
          isDrm: Boolean(a.hasMediaKeys || meta.isDrm),
          ...classified
        });
      }
    }
  }
}

function smartScore(item) {
  let score = 0;
  if (Array.isArray(item.variants) && item.variants.length > 0) score += 1500;
  if (item.mediaType === MEDIA_TYPE.HLS || item.mediaType === MEDIA_TYPE.DASH) score += 1000;
  if (!item.isAudioOnly) score += 500;
  if (item.size > 0) score += Math.min(400, Math.log10(item.size + 1) * 40);
  return score;
}

/**
 * Get detected media items for a tab, sorted according to settings.
 * @param {number} tabId
 * @param {'smart'|'newest'|'oldest'} [sortOrder='smart']
 * @returns {Array<Object>}
 */
export function getTabMedia(tabId, sortOrder = 'smart') {
  const tabStore = tabMediaMap.get(tabId);
  if (!tabStore) return [];
  const list = Array.from(tabStore.values());

  if (sortOrder === 'newest') {
    list.sort((a, b) => b.detectedAt - a.detectedAt);
  } else if (sortOrder === 'oldest') {
    list.sort((a, b) => a.detectedAt - b.detectedAt);
  } else {
    list.sort((a, b) => {
      const diff = smartScore(b) - smartScore(a);
      return diff !== 0 ? diff : b.detectedAt - a.detectedAt;
    });
  }

  return list;
}

/**
 * Clear detected media and cached page meta for a tab.
 * @param {number} tabId
 */
export function clearTabMedia(tabId) {
  tabMediaMap.delete(tabId);
  tabPageMeta.delete(tabId);
}

/**
 * Find a detected media item by its unique ID across all tabs.
 * @param {string} id
 * @returns {Object|null}
 */
export function findMediaById(id) {
  if (!id) return null;
  for (const tabStore of tabMediaMap.values()) {
    for (const item of tabStore.values()) {
      if (item.id === id) return item;
    }
  }
  return null;
}
