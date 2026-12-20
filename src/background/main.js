/**
 * Background service worker entrypoint for StreamGrab (MV3).
 * Coordinates media sniffing, manifest parsing, YouTube metadata extraction,
 * header caching/replay, download queue, local history, notifications, badges, and commands.
 */

import { DEFAULT_SETTINGS, MEDIA_TYPE, MSG, STORAGE_KEYS } from '../shared/protocol.js';
import { cacheRequestHeaders, getCachedHeaders, pruneExpiredHeaders } from './header_replay.js';
import {
  addDetectedMedia,
  classifyMediaResponse,
  clearTabMedia,
  enrichMediaItem,
  findMediaById,
  getTabMedia,
  updateTabPageMeta
} from './sniffer.js';
import { addHistoryEntry, clearHistory, deleteHistoryItem, getHistory } from './history.js';
import { DownloadQueue } from './queue.js';
import { NativeHost } from './native_host.js';
import {
  abrIdOf,
  buildSabrJobSpec,
  buildSabrVariants,
  forgetSabrSessions,
  parseSabrCapture,
  rememberSabrSession
} from './sabr.js';
import { parseM3u8 } from '../worker/m3u8_parser.js';
import { parseMpd } from '../worker/mpd_parser.js';

let currentSettings = { ...DEFAULT_SETTINGS };
const probedTabs = new Set();
// Tabs the user cleared: skip auto-probing until they navigate, or the media comes right back.
const clearedTabs = new Set();
const parsedManifests = new Set();
const tabUrls = new Map();

async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
    currentSettings = {
      ...DEFAULT_SETTINGS,
      ...(stored?.[STORAGE_KEYS.SETTINGS] || {})
    };
  } catch {
    currentSettings = { ...DEFAULT_SETTINGS };
  }
  return currentSettings;
}

const settingsReady = loadSettings();

const host = new NativeHost({
  onMessage: (msg) => queue.handleHostMessage(msg),
  onDisconnect: () => queue.handleHostDisconnect()
});

const queue = new DownloadQueue({
  host,
  getSettings: () => currentSettings,
  onUpdate: (downloads) => {
    broadcastStateUpdate({ downloads });
  },
  onComplete: async (job) => {
    await addHistoryEntry(
      {
        id: job.id,
        title: job.title,
        url: job.url,
        pageUrl: job.pageUrl,
        domain: job.domain,
        quality: job.quality,
        ext: job.ext,
        size: job.totalBytes || job.bytesReceived,
        status: 'completed',
        filename: job.fullPath,
        timestamp: Date.now()
      },
      currentSettings
    );

    if (currentSettings.notificationsEnabled !== false && chrome.notifications?.create) {
      chrome.notifications.create(`fvd_done_${job.id}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('assets/icon-128.png'),
        title: 'StreamGrab — Download Complete',
        message: job.filename || job.title || 'Media saved'
      });
    }
  }
});

function broadcastStateUpdate(extra = {}) {
  chrome.runtime
    .sendMessage({
      type: MSG.STATE_UPDATED,
      payload: extra
    })
    .catch(() => {
      // No UI listeners open
    });
}

async function updateBadge(tabId) {
  if (typeof tabId !== 'number' || tabId < 0 || !chrome.action) return;
  const items = getTabMedia(tabId, currentSettings.sortOrder);
  const text = items.length > 0 ? String(items.length) : '';
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' });
    }
  } catch {
    // Tab may have closed
  }
}

async function fetchAndParseManifest(tabId, url, mediaType) {
  const cacheKey = `${tabId}:${url}`;
  if (parsedManifests.has(cacheKey)) return;
  parsedManifests.add(cacheKey);

  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) return;
    const text = await res.text();
    if (!text) return;

    if (mediaType === MEDIA_TYPE.HLS) {
      const parsed = parseM3u8(text, url);
      if (parsed.type === 'master' && Array.isArray(parsed.variants) && parsed.variants.length > 0) {
        const variants = parsed.variants.map((v) => ({
          id: v.label || v.resolution || String(v.bandwidth),
          label: v.label || v.resolution || `${Math.round((v.bandwidth || 0) / 1000)}kbps`,
          quality: v.label || v.resolution || 'auto',
          resolution: v.resolution || '',
          bandwidth: v.bandwidth || 0,
          url: v.uri,
          mediaType: MEDIA_TYPE.HLS,
          ext: 'mp4'
        }));
        variants.push({
          id: 'audio_mp3',
          label: 'Audio Only (MP3)',
          quality: 'audio',
          url,
          mediaType: MEDIA_TYPE.HLS,
          mode: 'audio_mp3',
          ext: 'mp3'
        });

        const subtitles = (parsed.subtitleTracks || [])
          .filter((s) => s.uri)
          .map((s) => ({
            label: s.name || s.language || 'Subtitles',
            lang: s.language || '',
            url: s.uri
          }));

        enrichMediaItem(tabId, url, {
          variants,
          subtitles,
          ...(parsed.isDrm ? { isDrm: true, drmSystems: parsed.drmSystems || [] } : {})
        });
        broadcastStateUpdate({ tabId });
      }
      return;
    }

    if (mediaType === MEDIA_TYPE.DASH) {
      const parsed = parseMpd(text, url);
      const bestAudio = parsed.audioTracks?.[0];
      const variants = (parsed.videoTracks || []).map((v) => ({
        id: v.id || v.label,
        label: v.label || `${Math.round((v.bandwidth || 0) / 1000)}kbps`,
        quality: v.label || 'auto',
        resolution: v.width && v.height ? `${v.width}x${v.height}` : '',
        bandwidth: v.bandwidth || 0,
        url,
        audioUrl: bestAudio?.initUrl || '',
        mediaType: MEDIA_TYPE.DASH,
        ext: 'mp4'
      }));
      if (variants.length > 0) {
        variants.push({
          id: 'audio_mp3',
          label: 'Audio Only (MP3)',
          quality: 'audio',
          url,
          mediaType: MEDIA_TYPE.DASH,
          mode: 'audio_mp3',
          ext: 'mp3'
        });
      }

      const subtitles = (parsed.subtitleTracks || [])
        .filter((s) => s.initUrl)
        .map((s) => ({
          label: s.lang || s.id || 'Subtitles',
          lang: s.lang || '',
          url: s.initUrl
        }));

      enrichMediaItem(tabId, url, {
        variants,
        subtitles,
        duration: parsed.duration || 0,
        ...(parsed.isDrm ? { isDrm: true, drmSystems: parsed.drmSystems || [] } : {})
      });
      broadcastStateUpdate({ tabId });
    }
  } catch {
    // Ignore manifest fetch/parse failures (e.g., CORS or expired signed URL)
  }
}

async function extractYouTubePlayerData(tabId, tabUrl) {
  try {
    const parsedUrl = new URL(tabUrl);
    const host = parsedUrl.hostname.toLowerCase();
    if (host !== 'youtube.com' && !host.endsWith('.youtube.com')) return;

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        try {
          const player = document.getElementById('movie_player');
          const pr =
            (player && typeof player.getPlayerResponse === 'function'
              ? player.getPlayerResponse()
              : null) || window.ytInitialPlayerResponse;
          if (!pr || !pr.videoDetails) return null;

          const urlParams = new URLSearchParams(window.location.search);
          const currentVid =
            urlParams.get('v') ||
            (window.location.pathname.match(/\/(?:shorts|live|embed)\/([^/?]+)/) || [])[1] ||
            '';
          if (currentVid && pr.videoDetails.videoId && pr.videoDetails.videoId !== currentVid) {
            return null;
          }

          const thumbs = pr.videoDetails.thumbnail?.thumbnails || [];
          const bestThumb = thumbs.length ? thumbs[thumbs.length - 1].url : '';
          const streaming = pr.streamingData || {};
          const mapFmt = (f) => ({
            itag: f.itag,
            url: f.url || '',
            mimeType: f.mimeType || '',
            qualityLabel: f.qualityLabel || '',
            width: f.width || 0,
            height: f.height || 0,
            bitrate: f.bitrate || 0,
            contentLength: f.contentLength ? Number(f.contentLength) : 0,
            hasAudio: Boolean(f.audioQuality || f.audioChannels || (f.mimeType || '').includes('audio/'))
          });

          return {
            videoId: pr.videoDetails.videoId || currentVid,
            title: pr.videoDetails.title || '',
            duration: Number(pr.videoDetails.lengthSeconds) || 0,
            poster: bestThumb,
            hlsManifestUrl: streaming.hlsManifestUrl || '',
            dashManifestUrl: streaming.dashManifestUrl || '',
            formats: (streaming.formats || []).map(mapFmt).filter((f) => f.url),
            adaptiveFormats: (streaming.adaptiveFormats || []).map(mapFmt).filter((f) => f.url),
            // SABR: formats without URLs are streamed by the player; keep their metadata.
            sabrUrl: streaming.serverAbrStreamingUrl || '',
            ustreamerConfig:
              pr.playerConfig?.mediaCommonConfig?.mediaUstreamerRequestConfig?.videoPlaybackUstreamerConfig || '',
            rawAdaptive: (streaming.adaptiveFormats || []).map(({ url, signatureCipher, cipher, ...f }) => f)
          };
        } catch {
          return null;
        }
      }
    });

    const yt = results?.[0]?.result;
    if (!yt || !yt.title) return;

    updateTabPageMeta(tabId, {
      title: yt.title,
      pageUrl: tabUrl,
      poster: yt.poster,
      duration: yt.duration,
      isDrm: false
    });

    const progressive = yt.formats || [];
    const adaptiveVideo = (yt.adaptiveFormats || []).filter(
      (f) => f.mimeType.startsWith('video/') && f.height > 0
    );
    const adaptiveAudio = (yt.adaptiveFormats || [])
      .filter((f) => f.mimeType.startsWith('audio/'))
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    const bestAudio = adaptiveAudio[0] || null;

    // Prefer SABR when available: raw playerResponse URLs carry untransformed `n=` tokens
    // and return 403 when fetched directly, whereas SABR reuses the player's own session.
    const sabrVariants = yt.sabrUrl ? buildSabrVariants(yt.rawAdaptive) : [];
    const variants = [...sabrVariants];
    const seenLabels = new Set(sabrVariants.map((v) => v.label));

    if (sabrVariants.length === 0) {
      // Progressive formats (video + audio in a single MP4)
      for (const f of progressive.sort((a, b) => (b.height || 0) - (a.height || 0))) {
        const label = f.qualityLabel || (f.height ? `${f.height}p` : `itag-${f.itag}`);
        if (seenLabels.has(label)) continue;
        seenLabels.add(label);
        variants.push({
          id: `yt_${f.itag}`,
          label,
          quality: label,
          resolution: f.width && f.height ? `${f.width}x${f.height}` : '',
          size: f.contentLength || 0,
          url: f.url,
          mediaType: MEDIA_TYPE.DIRECT,
          ext: f.mimeType.includes('webm') ? 'webm' : 'mp4'
        });
      }

      // Adaptive video formats (when progressive isn't available at higher resolutions like 1080p+)
      for (const f of adaptiveVideo.sort((a, b) => (b.height || 0) - (a.height || 0))) {
        const label = f.qualityLabel || `${f.height}p`;
        if (seenLabels.has(label)) continue;
        seenLabels.add(label);
        const totalSize = (f.contentLength || 0) + (bestAudio?.contentLength || 0);
        variants.push({
          id: `yt_${f.itag}`,
          label,
          quality: label,
          resolution: f.width && f.height ? `${f.width}x${f.height}` : '',
          size: totalSize || 0,
          url: f.url,
          audioUrl: bestAudio?.url || '',
          mediaType: MEDIA_TYPE.DIRECT,
          ext: f.mimeType.includes('webm') ? 'webm' : 'mp4'
        });
      }

      if (bestAudio) {
        variants.push({
          id: 'audio_mp3',
          label: 'Audio Only (MP3)',
          quality: 'audio',
          size: bestAudio.contentLength || 0,
          url: bestAudio.url,
          mediaType: MEDIA_TYPE.DIRECT,
          mode: 'audio_mp3',
          ext: 'mp3'
        });
      }
    }

    const sabrConfig = sabrVariants.length
      ? {
          videoId: yt.videoId,
          abrId: abrIdOf(yt.sabrUrl),
          ustreamerConfig: yt.ustreamerConfig,
          formats: yt.rawAdaptive
        }
      : null;

    const primaryUrl = yt.hlsManifestUrl || (sabrVariants.length ? yt.sabrUrl : progressive[0]?.url || adaptiveVideo[0]?.url || yt.sabrUrl);
    if (primaryUrl) {
      const primaryType = yt.hlsManifestUrl
        ? MEDIA_TYPE.HLS
        : primaryUrl === yt.sabrUrl
          ? MEDIA_TYPE.SABR
          : MEDIA_TYPE.DIRECT;
      addDetectedMedia(tabId, {
        dedupeKey: `youtube:${yt.videoId || tabUrl}`,
        url: primaryUrl,
        pageUrl: tabUrl,
        domain: 'youtube.com',
        title: yt.title,
        poster: yt.poster,
        duration: yt.duration,
        mediaType: primaryType,
        ext: 'mp4',
        size: primaryType === MEDIA_TYPE.DIRECT ? (progressive[0]?.contentLength || null) : null,
        variants,
        sabrConfig
      });
    }

    await updateBadge(tabId);
    broadcastStateUpdate({ tabId });
  } catch {
    // Ignore if page blocks MAIN-world execution or tab closed
  }
}

const probeInFlight = new Map();
const lastProbeAt = new Map();
// Re-probing a tab scripts into the page; allow a fresh look after navigation or
// once in a while for players (YouTube) whose formats appear after the first probe.
const PROBE_COOLDOWN_MS = 5_000;

async function probeTabMeta(tabId, { force = false } = {}) {
  if (typeof tabId !== 'number' || tabId < 0) return null;
  // Several triggers (popup state, first media response, SPA navigation) can fire at once.
  // Share one probe per tab so the page is not scripted repeatedly in parallel.
  if (probeInFlight.has(tabId)) return probeInFlight.get(tabId);
  if (!force && Date.now() - (lastProbeAt.get(tabId) || 0) < PROBE_COOLDOWN_MS) return null;
  lastProbeAt.set(tabId, Date.now());

  const task = (async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab?.url || !/^https?:\/\//i.test(tab.url)) return null;
      tabUrls.set(tabId, tab.url);

      const results = await chrome.scripting.executeScript({
        target: { tabId },
        files: ['src/content/page_meta.js']
      });
      const meta = results?.[0]?.result;
      if (meta) {
        updateTabPageMeta(tabId, meta);
        await updateBadge(tabId);
        broadcastStateUpdate({ tabId });
      }

      await extractYouTubePlayerData(tabId, tab.url);
      return meta || null;
    } catch {
      return null;
    }
  })();

  probeInFlight.set(tabId, task);
  try {
    return await task;
  } finally {
    probeInFlight.delete(tabId);
  }
}

// The toolbar icon always opens the popup; the side panel opens only from its ◫ button.
// Runs on every service-worker start, which also undoes the "open on icon click"
// behavior that older versions saved in Chrome.
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false })?.catch(() => {});

// --- Network Sniffing & Header Caching ---

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    cacheRequestHeaders(details.url, details.requestHeaders);
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const classified = classifyMediaResponse(details);
    if (!classified) return;

    const headers = getCachedHeaders(details.url);
    const item = addDetectedMedia(details.tabId, {
      url: details.url,
      headers,
      ...classified
    });

    updateBadge(details.tabId);
    broadcastStateUpdate({ tabId: details.tabId });

    if (
      item &&
      (classified.mediaType === MEDIA_TYPE.HLS || classified.mediaType === MEDIA_TYPE.DASH)
    ) {
      fetchAndParseManifest(details.tabId, details.url, classified.mediaType);
    }

    if (!probedTabs.has(details.tabId)) {
      probedTabs.add(details.tabId);
      probeTabMeta(details.tabId);
    }
  },
  {
    urls: ['<all_urls>'],
    types: ['xmlhttprequest', 'media', 'main_frame', 'sub_frame', 'other']
  },
  ['responseHeaders']
);

// --- Tab & Navigation Lifecycle ---

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0 || details.tabId < 0) return;
  tabUrls.set(details.tabId, details.url);
  clearTabMedia(details.tabId);
  probedTabs.delete(details.tabId);
  lastProbeAt.delete(details.tabId);
  clearedTabs.delete(details.tabId);
  updateBadge(details.tabId);
  pruneExpiredHeaders();
});

if (chrome.webNavigation.onHistoryStateUpdated) {
  chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
    if (details.frameId !== 0 || details.tabId < 0) return;
    const prevUrl = tabUrls.get(details.tabId);
    if (prevUrl && prevUrl !== details.url) {
      tabUrls.set(details.tabId, details.url);
      clearTabMedia(details.tabId);
      probedTabs.delete(details.tabId);
      lastProbeAt.delete(details.tabId);
      clearedTabs.delete(details.tabId);
      updateBadge(details.tabId);
      setTimeout(() => probeTabMeta(details.tabId), 600);
    }
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabMedia(tabId);
  forgetSabrSessions(tabId);
  probedTabs.delete(tabId);
  lastProbeAt.delete(tabId);
  clearedTabs.delete(tabId);
  tabUrls.delete(tabId);
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  updateBadge(tabId);
});

// --- Downloads Lifecycle ---

chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
  return queue.handleDeterminingFilename(downloadItem, suggest);
});

chrome.downloads.onChanged.addListener((delta) => {
  queue.handleDownloadChanged(delta);
});

// --- Install, Context Menu, and Commands ---

chrome.runtime.onInstalled.addListener(async () => {
  if (chrome.contextMenus) {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: 'open-download-helper',
        title: 'Open StreamGrab',
        contexts: ['page', 'video', 'audio', 'link']
      });
    });
  }
});

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== 'open-download-helper') return;
    if (tab?.id && chrome.sidePanel?.open) {
      try {
        await chrome.sidePanel.open({ tabId: tab.id });
        return;
      } catch {
        // Fallback to popup window
      }
    }
    chrome.windows?.create?.({
      url: chrome.runtime.getURL('src/ui/popup.html'),
      type: 'popup',
      width: 440,
      height: 600
    });
  });
}

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command !== 'prev-media' && command !== 'next-media') return;
    chrome.action?.openPopup?.().catch(() => {});
  });
}

// --- Message Router ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;

  const { type, payload = {} } = message;

  // YouTube page -> Background: a copy of the player's SABR request (content/yt_sabr_relay.js)
  if (type === MSG.SABR_CAPTURE) {
    const tabId = sender.tab?.id;
    const session = typeof tabId === 'number' ? parseSabrCapture(payload.url, payload.body) : null;
    rememberSabrSession(tabId, session);
    sendResponse({ ok: Boolean(session) });
    return false;
  }

  // Offscreen -> Background events
  if (type === MSG.OFFSCREEN_JOB_PROGRESS) {
    queue.handleOffscreenProgress(payload);
    return false;
  }
  if (type === MSG.OFFSCREEN_JOB_COMPLETE) {
    queue.handleOffscreenComplete(payload);
    return false;
  }
  if (type === MSG.OFFSCREEN_JOB_ERROR) {
    queue.handleOffscreenError(payload);
    return false;
  }

  // UI -> Background requests (async)
  (async () => {
    await settingsReady;

    switch (type) {
      case MSG.GET_STATE: {
        let tabId = payload.tabId;
        if (typeof tabId !== 'number') {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = active?.id ?? -1;
        }
        if (tabId >= 0 && !clearedTabs.has(tabId)) {
          const existingMedia = getTabMedia(tabId, currentSettings.sortOrder);
          // GET_STATE is a state read. Probe only on first access, when nothing has
          // been detected yet, or for YouTube (formats appear after initial load) —
          // and never await the probe, so the popup always gets an immediate answer.
          let shouldProbe = !probedTabs.has(tabId) || existingMedia.length === 0;
          if (!shouldProbe && /youtube\.com/i.test(tabUrls.get(tabId) || '')) {
            shouldProbe = true;
          }
          if (shouldProbe) {
            probedTabs.add(tabId);
            probeTabMeta(tabId).catch(() => {});
          }
        }
        return {
          ok: true,
          tabId,
          media: tabId >= 0 ? getTabMedia(tabId, currentSettings.sortOrder) : [],
          downloads: queue.getDownloads(),
          settings: currentSettings
        };
      }

      case MSG.PROBE_TAB: {
        let tabId = payload.tabId;
        if (typeof tabId !== 'number') {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = active?.id ?? -1;
        }
        const meta = await probeTabMeta(tabId, { force: true });
        return {
          ok: true,
          tabId,
          meta,
          media: tabId >= 0 ? getTabMedia(tabId, currentSettings.sortOrder) : []
        };
      }

      case MSG.START_DOWNLOAD: {
        const mediaItem = payload.mediaId ? findMediaById(payload.mediaId) : null;
        const selectedKey = payload.variantId || payload.quality;
        const matchedVariant =
          selectedKey && Array.isArray(mediaItem?.variants)
            ? mediaItem.variants.find((v) => v.id === selectedKey || v.label === selectedKey)
            : null;

        let sabr = null;
        if ((matchedVariant?.mediaType || mediaItem?.mediaType) === MEDIA_TYPE.SABR) {
          if (!matchedVariant) return { ok: false, error: 'Pick a quality first' };
          try {
            sabr = buildSabrJobSpec(mediaItem.tabId, mediaItem, matchedVariant);
          } catch (err) {
            return { ok: false, error: err.message };
          }
        }

        const targetUrl = matchedVariant?.url || payload.url || mediaItem?.url;
        const job = queue.enqueue({
          ...(mediaItem || {}),
          ...(matchedVariant
            ? {
                url: matchedVariant.url || mediaItem?.url,
                audioUrl: matchedVariant.audioUrl || '',
                mediaType: matchedVariant.mediaType || mediaItem?.mediaType,
                ext: matchedVariant.ext || mediaItem?.ext,
                size: matchedVariant.size || mediaItem?.size,
                quality: matchedVariant.quality || matchedVariant.label || payload.quality,
                mode: matchedVariant.mode || payload.mode
              }
            : {}),
          ...payload,
          sabr,
          url: targetUrl,
          headers: {
            ...(mediaItem?.headers || {}),
            ...(payload.headers || {}),
            ...getCachedHeaders(targetUrl)
          }
        });
        return { ok: true, job };
      }

      case MSG.CANCEL_DOWNLOAD: {
        const ok = await queue.cancelDownload(payload.jobId);
        return { ok };
      }

      case MSG.RETRY_DOWNLOAD: {
        const ok = queue.retryDownload(payload.jobId);
        return { ok };
      }

      case MSG.DELETE_DOWNLOAD_FILE: {
        const ok = await queue.deleteDownloadFile(payload.jobId);
        return { ok };
      }

      case MSG.OPEN_DOWNLOAD_FOLDER: {
        const ok = await queue.openDownloadFolder(payload.jobId);
        return { ok };
      }

      case MSG.CLEAR_COMPLETED: {
        const downloads = queue.clearCompleted();
        return { ok: true, downloads };
      }

      case MSG.CLEAR_TAB_MEDIA: {
        let tabId = payload.tabId;
        if (typeof tabId !== 'number') {
          const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = active?.id ?? -1;
        }
        if (tabId >= 0) {
          clearTabMedia(tabId);
          probedTabs.delete(tabId);
          clearedTabs.add(tabId);
          await updateBadge(tabId);
        }
        return { ok: true, media: [] };
      }

      case MSG.GET_MEDIA_DETAILS: {
        const item = findMediaById(payload.id);
        return { ok: Boolean(item), item: item || null };
      }

      case MSG.GET_HISTORY: {
        const history = await getHistory(currentSettings.historyRetentionDays);
        return { ok: true, history };
      }

      case MSG.DELETE_HISTORY_ITEM: {
        const history = await deleteHistoryItem(payload.id);
        return { ok: true, history };
      }

      case MSG.CLEAR_HISTORY: {
        const history = await clearHistory();
        return { ok: true, history };
      }

      case MSG.GET_SETTINGS: {
        return { ok: true, settings: currentSettings };
      }

      case MSG.GET_HOST_STATUS: {
        return { ok: true, host: await host.connect() };
      }

      case MSG.UPDATE_SETTINGS: {
        currentSettings = {
          ...DEFAULT_SETTINGS,
          ...currentSettings,
          ...(payload.settings || payload)
        };
        await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: currentSettings });
        broadcastStateUpdate({ settings: currentSettings });
        return { ok: true, settings: currentSettings };
      }

      default:
        return { ok: false, error: `Unknown message type: ${type}` };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || 'Internal error' }));

  return true;
});
