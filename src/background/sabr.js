/**
 * YouTube SABR support: turning the player's own streaming request into a reusable session,
 * listing the qualities that are only available through SABR, and building download jobs.
 */

import { VideoPlaybackAbrRequest } from '../lib/googlevideo.js';
import { MEDIA_TYPE } from '../shared/protocol.js';

const SABR_URL_RE = /^https:\/\/[\w.-]+\.googlevideo\.com\/videoplayback\?/;
const MAX_SESSIONS_PER_TAB = 5;

/** tabId -> Map(abrId -> session). Several ids per tab: ads stream under their own id. */
const sessionsByTab = new Map();

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The `id` query param ties a SABR request to the player response it came from. */
export function abrIdOf(url) {
  try {
    return new URL(url).searchParams.get('id') || '';
  } catch {
    return '';
  }
}

/**
 * Decode a copied player request into a session, or null if it isn't a usable SABR request.
 * @param {string} url
 * @param {string} bodyBase64 VideoPlaybackAbrRequest protobuf
 */
export function parseSabrCapture(url, bodyBase64, now = Date.now()) {
  if (typeof url !== 'string' || !SABR_URL_RE.test(url) || typeof bodyBase64 !== 'string') return null;
  let request;
  try {
    request = VideoPlaybackAbrRequest.decode(base64ToBytes(bodyBase64));
  } catch {
    return null;
  }
  const ctx = request.streamerContext;
  if (!ctx?.poToken?.length || !ctx.clientInfo) return null;
  return {
    url,
    abrId: abrIdOf(url),
    poToken: bytesToBase64(ctx.poToken),
    clientInfo: Object.fromEntries(Object.entries(ctx.clientInfo).filter(([, v]) => v !== undefined)),
    ustreamerConfig: request.videoPlaybackUstreamerConfig?.length
      ? bytesToBase64(request.videoPlaybackUstreamerConfig)
      : '',
    capturedAt: now
  };
}

export function rememberSabrSession(tabId, session) {
  if (!session) return;
  let sessions = sessionsByTab.get(tabId);
  if (!sessions) {
    sessions = new Map();
    sessionsByTab.set(tabId, sessions);
  }
  sessions.delete(session.abrId);
  sessions.set(session.abrId, session);
  while (sessions.size > MAX_SESSIONS_PER_TAB) sessions.delete(sessions.keys().next().value);
}

export function forgetSabrSessions(tabId) {
  sessionsByTab.delete(tabId);
}

/** Latest session for this video (matched by abrId), else the tab's latest one. */
export function findSabrSession(tabId, abrId) {
  const sessions = sessionsByTab.get(tabId);
  if (!sessions?.size) return null;
  return (abrId && sessions.get(abrId)) || [...sessions.values()].at(-1);
}

function codecOf(mimeType = '') {
  return (/codecs="([^".]+)/.exec(mimeType) || [])[1] || '';
}

/**
 * Qualities only reachable through SABR, as card variants. MP4 containers only (H.264, then
 * AV1), so video and audio can be merged in the browser.
 * @param {Array<Object>} adaptiveFormats raw player-response formats (no URLs)
 * @param {Set<string>} [skipLabels] qualities already offered as direct files
 */
export function buildSabrVariants(adaptiveFormats = [], skipLabels = new Set()) {
  const audio = adaptiveFormats
    .filter((f) => (f.mimeType || '').startsWith('audio/mp4'))
    .sort(
      (a, b) =>
        Boolean(a.isDrc) - Boolean(b.isDrc) ||
        Boolean(b.audioTrack?.audioIsDefault ?? true) - Boolean(a.audioTrack?.audioIsDefault ?? true) ||
        (b.bitrate || 0) - (a.bitrate || 0)
    )[0];
  if (!audio) return [];
  const audioSize = Number(audio.contentLength) || 0;

  const byLabel = new Map();
  for (const f of adaptiveFormats) {
    const codec = codecOf(f.mimeType);
    if (!(f.mimeType || '').startsWith('video/mp4') || !['avc1', 'av01'].includes(codec) || !f.qualityLabel) continue;
    const prev = byLabel.get(f.qualityLabel);
    // H.264 plays everywhere; AV1 only when it is the sole MP4 option (often 1440p and up).
    if (!prev || (codecOf(prev.mimeType) === 'av01' && codec === 'avc1')) byLabel.set(f.qualityLabel, f);
  }

  const variants = [...byLabel.values()]
    .filter((f) => !skipLabels.has(f.qualityLabel))
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.fps || 0) - (a.fps || 0))
    .map((f) => ({
      id: `sabr_${f.itag}`,
      label: f.qualityLabel,
      quality: f.qualityLabel,
      resolution: f.width && f.height ? `${f.width}x${f.height}` : '',
      size: (Number(f.contentLength) || 0) + audioSize,
      mediaType: MEDIA_TYPE.SABR,
      ext: 'mp4',
      itag: f.itag,
      audioItag: audio.itag
    }));

  variants.push({
    id: `sabr_${audio.itag}`,
    label: 'Audio (m4a)',
    quality: 'audio',
    size: audioSize,
    mediaType: MEDIA_TYPE.SABR,
    ext: 'm4a',
    itag: audio.itag,
    audioItag: audio.itag,
    isAudioOnly: true,
    mode: 'audio_mp3'
  });
  return variants;
}

/**
 * Everything the worker needs to stream one SABR download.
 * @throws when the player has not streamed yet, so there is no token to reuse.
 */
export function buildSabrJobSpec(tabId, item, variant) {
  const config = item?.sabrConfig;
  const session = config && findSabrSession(tabId, config.abrId);
  if (!session) {
    throw new Error('Play the video for a few seconds so StreamGrab can pick up YouTube\'s stream, then try again.');
  }
  return {
    videoId: config.videoId,
    url: session.url,
    poToken: session.poToken,
    clientInfo: session.clientInfo,
    ustreamerConfig: session.ustreamerConfig || config.ustreamerConfig,
    formats: config.formats,
    videoItag: variant.isAudioOnly ? null : variant.itag,
    audioItag: variant.audioItag
  };
}
