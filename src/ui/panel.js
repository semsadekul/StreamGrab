import {
  ACTIONS,
  DEFAULT_UI_SETTINGS,
  applyTheme,
  formatBytes,
  formatDuration,
  formatSpeed,
  getDomain,
  openExtensionPage,
  sendBgMessage,
  showToast
} from './ui_utils.js';

const state = {
  tabId: null,
  media: [],
  downloads: [],
  settings: { ...DEFAULT_UI_SETTINGS },
  searchQuery: '',
  activeTab: 'media',
  /** mediaId -> chosen quality, so a re-render keeps the user's pick */
  selectedVariant: {}
};

// Poll results only rebuild lists when their data changed: rebuilding on every tick
// reset quality picks and swallowed clicks that landed mid-rebuild.
let lastMediaKey = '';
let lastDownloadsKey = '';
// Bumped on local settings writes so an in-flight poll can't revert them (e.g. theme).
let settingsVersion = 0;

const els = {
  headerMediaCount: document.getElementById('header-media-count'),
  tabMediaCount: document.getElementById('tab-media-count'),
  tabDownloadsCount: document.getElementById('tab-downloads-count'),
  btnToggleMode: document.getElementById('btn-toggle-mode'),
  btnTheme: document.getElementById('btn-theme'),
  btnSmartNaming: document.getElementById('btn-smartnaming'),
  btnHistory: document.getElementById('btn-history'),
  btnOptions: document.getElementById('btn-options'),
  tabBtns: document.querySelectorAll('.tab-btn'),
  panelMedia: document.getElementById('panel-media'),
  panelDownloads: document.getElementById('panel-downloads'),
  mediaSearch: document.getElementById('media-search'),
  mediaSort: document.getElementById('media-sort'),
  btnClearTab: document.getElementById('btn-clear-tab'),
  mediaList: document.getElementById('media-list'),
  downloadsSummary: document.getElementById('downloads-summary'),
  btnClearCompleted: document.getElementById('btn-clear-completed'),
  downloadsList: document.getElementById('downloads-list'),
  // Popup-only (null in the side panel)
  heroSite: document.getElementById('hero-site'),
  heroTitle: document.getElementById('hero-title'),
  heroSub: document.getElementById('hero-sub'),
  engineDot: document.getElementById('engine-dot'),
  engineText: document.getElementById('engine-text')
};

let totalDownloaded = 0;

let refreshTimer = null;

async function getActiveTabId() {
  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab?.id ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

let fetchInFlight = false;
let fetchQueued = false;

async function fetchState() {
  // Progress broadcasts and the poll can overlap while the worker is busy;
  // queue one follow-up instead of stacking slow GET_STATE requests.
  if (fetchInFlight) {
    fetchQueued = true;
    return;
  }
  fetchInFlight = true;
  try {
    if (state.tabId == null) {
      state.tabId = await getActiveTabId();
    }
    const versionAtRequest = settingsVersion;
    const res = await sendBgMessage(ACTIONS.GET_STATE, { tabId: state.tabId });
    if (res && res.ok !== false) {
      if (res.tabId != null) state.tabId = res.tabId;
      if (Array.isArray(res.media)) state.media = res.media;
      if (Array.isArray(res.downloads)) state.downloads = res.downloads;
      if (res.settings && versionAtRequest === settingsVersion) {
        state.settings = { ...DEFAULT_UI_SETTINGS, ...res.settings };
        applyTheme(state.settings.theme);
        if (els.mediaSort) els.mediaSort.value = state.settings.sortOrder || 'smart';
      }
    }
    renderAll();
  } finally {
    fetchInFlight = false;
    if (fetchQueued) {
      fetchQueued = false;
      fetchState();
    }
  }
}

function renderAll() {
  const mediaCount = state.media.length;
  if (els.headerMediaCount) els.headerMediaCount.textContent = String(mediaCount);
  if (els.heroTitle) {
    els.heroTitle.textContent =
      mediaCount === 0 ? 'No videos yet' : `${mediaCount} ${mediaCount === 1 ? 'video' : 'videos'} found`;
    els.heroSub.textContent =
      mediaCount === 0 ? 'Play a video on this page to detect it' : `Total downloaded: ${totalDownloaded}`;
  }
  els.tabMediaCount.textContent = String(mediaCount);

  const activeDownloads = state.downloads.filter((d) =>
    ['queued', 'fetching', 'decrypting', 'muxing', 'downloading'].includes(d.stage || d.status)
  ).length;
  els.tabDownloadsCount.textContent = String(state.downloads.length);
  els.downloadsSummary.textContent =
    activeDownloads === 1 ? '1 active download' : `${activeDownloads} active downloads`;

  const mediaKey = JSON.stringify(
    [state.media, state.searchQuery, state.settings.sortOrder, state.settings.previewMode],
    (key, value) => (key === 'headers' ? undefined : value) // cookies churn without visible change
  );
  const pickingQuality = document.activeElement?.tagName === 'SELECT' && els.mediaList.contains(document.activeElement);
  if (mediaKey !== lastMediaKey && !pickingQuality) {
    lastMediaKey = mediaKey;
    renderMediaList();
  }
  const downloadsKey = JSON.stringify(state.downloads);
  if (downloadsKey !== lastDownloadsKey) {
    lastDownloadsKey = downloadsKey;
    renderDownloadsList();
  }
}

function sortMediaItems(items, sortOrder) {
  const copy = [...items];
  if (sortOrder === 'newest') {
    return copy.sort((a, b) => (b.detectedAt || 0) - (a.detectedAt || 0));
  }
  if (sortOrder === 'oldest') {
    return copy.sort((a, b) => (a.detectedAt || 0) - (b.detectedAt || 0));
  }
  // 'smart': prioritize HLS/DASH & larger/higher-res non-DRM items, then newest
  return copy.sort((a, b) => {
    const score = (m) => {
      let s = 0;
      if (m.type === 'hls' || m.type === 'dash') s += 30;
      if (m.variants?.length) s += 15;
      if (m.duration) s += 10;
      if (m.size) s += Math.min(20, Math.log10(Math.max(1, m.size)));
      if (m.isDrm) s -= 25;
      return s;
    };
    const diff = score(b) - score(a);
    return diff !== 0 ? diff : (b.detectedAt || 0) - (a.detectedAt || 0);
  });
}

function createEmptyState(title, subtitle) {
  const wrap = document.createElement('div');
  wrap.className = 'empty-state';
  const t = document.createElement('div');
  t.className = 'empty-state-title';
  t.textContent = title;
  const s = document.createElement('div');
  s.textContent = subtitle;
  wrap.append(t, s);
  return wrap;
}

function buildPreviewElement(item, previewMode) {
  if (previewMode === 'none') return null;

  const box = document.createElement('div');
  box.className = 'media-preview';
  const placeholder = () => {
    box.replaceChildren();
    box.textContent = item.isAudioOnly ? '♪' : '▶';
  };

  // Poster first: stream URLs (e.g. googlevideo) often can't play in a <video> tag.
  if (item.thumbnail || item.poster) {
    const img = document.createElement('img');
    img.src = item.thumbnail || item.poster;
    img.alt = '';
    img.addEventListener('error', placeholder);
    box.appendChild(img);
    return box;
  }

  if (previewMode === 'video' && item.type === 'direct' && item.url && !item.isDrm && !item.isAudioOnly) {
    const video = document.createElement('video');
    video.src = item.url;
    video.muted = true;
    video.preload = 'metadata';
    video.playsInline = true;
    video.addEventListener('error', placeholder);
    box.appendChild(video);
    return box;
  }

  placeholder();
  return box;
}

function resolveDisplayTitle(item) {
  const candidates = [item.videoTitle, item.title, item.pageTitle, item.filename]
    .map((t) => (typeof t === 'string' ? t.replace(/\s*[-|–]\s*YouTube\s*$/i, '').trim() : ''))
    .filter(Boolean);

  const generic = new Set(['youtube', 'vimeo', 'twitch', 'dailymotion', 'untitled', 'video']);
  const specific = candidates.find((t) => !generic.has(t.toLowerCase()));
  return specific || candidates[0] || 'Untitled Media';
}

function resolveStreamBadge(item) {
  const t = (item.type || '').toLowerCase();
  if (t === 'hls') return 'HLS';
  if (t === 'dash') return 'DASH';
  if (item.ext) return String(item.ext).replace(/^\./, '').toUpperCase();
  if (item.mimeType) {
    const sub = item.mimeType.split('/')[1]?.split(';')[0]?.trim();
    if (sub) return sub.toUpperCase();
  }
  return t ? t.toUpperCase() : 'MP4';
}

function buildQualitySelect(item) {
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Select quality');

  const variants = Array.isArray(item.variants) && item.variants.length > 0
    ? item.variants
    : [
        { id: 'highest', label: 'Best Available' },
        { id: '1080p', label: '1080p' },
        { id: '720p', label: '720p' },
        { id: '480p', label: '480p' },
        { id: 'audio_mp3', label: 'Audio Only (MP3)' }
      ];

  for (const v of variants) {
    const opt = document.createElement('option');
    opt.value = v.id || v.label || v.quality || 'highest';
    const parts = [v.label || v.quality || v.resolution || opt.value];
    if (v.size && v.size >= 50 * 1024) {
      parts.push(formatBytes(v.size));
    } else if (v.bandwidth) {
      parts.push(`${Math.round(v.bandwidth / 1000)} kbps`);
    }
    opt.textContent = parts.join(' · ');
    select.appendChild(opt);
  }
  const picked = state.selectedVariant[item.id];
  if (picked && [...select.options].some((o) => o.value === picked)) select.value = picked;
  select.addEventListener('change', () => {
    state.selectedVariant[item.id] = select.value;
  });
  return select;
}

function buildSubtitleSelect(item) {
  if (!Array.isArray(item.subtitles) || item.subtitles.length === 0) return null;
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Select subtitle');

  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = 'No subtitles';
  select.appendChild(noneOpt);

  item.subtitles.forEach((sub, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = `Sub: ${sub.label || sub.lang || `Track ${idx + 1}`}`;
    select.appendChild(opt);
  });
  return select;
}

function renderMediaList() {
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.media.filter((item) => {
    if (!q) return true;
    const hay = `${item.title || ''} ${item.domain || getDomain(item.url)} ${item.type || ''} ${item.url || ''}`.toLowerCase();
    return hay.includes(q);
  });

  const sorted = sortMediaItems(filtered, state.settings.sortOrder || 'smart');
  els.mediaList.replaceChildren();

  if (sorted.length === 0) {
    els.mediaList.appendChild(
      createEmptyState(
        state.media.length === 0 ? 'No media detected yet' : 'No matching media',
        state.media.length === 0
          ? 'Play or load a video on this tab to capture streams.'
          : 'Try clearing your search filter.'
      )
    );
    return;
  }

  for (const item of sorted) {
    const card = document.createElement('article');
    card.className = 'card media-list-card';

    const top = document.createElement('div');
    top.className = 'media-top';

    const preview = buildPreviewElement(item, state.settings.previewMode || 'video');
    if (preview) top.appendChild(preview);

    const info = document.createElement('div');
    info.className = 'media-info';

    const title = document.createElement('div');
    title.className = 'media-title';
    title.textContent = resolveDisplayTitle(item);
    title.title = title.textContent;

    // One quiet line: site · format · length · size
    const isManifest = item.type === 'hls' || item.type === 'dash';
    const metaParts = [
      item.domain || getDomain(item.pageUrl || item.url) || 'unknown',
      resolveStreamBadge(item),
      item.duration ? formatDuration(item.duration) : '',
      !isManifest && item.size >= 50 * 1024 ? formatBytes(item.size) : ''
    ].filter(Boolean);
    const meta = document.createElement('div');
    meta.className = 'media-meta';
    meta.textContent = metaParts.join(' · ');
    if (item.isDrm) {
      const drm = document.createElement('span');
      drm.className = 'badge badge-warning';
      drm.textContent = 'DRM';
      drm.title = 'DRM-protected: this stream cannot be saved. Use the service\u2019s own app for offline downloads.';
      meta.appendChild(drm);
    }

    info.append(title, meta);
    top.appendChild(info);
    card.appendChild(top);

    const variants = Array.isArray(item.variants) ? item.variants : [];
    // A quality list only means something with real variants or a manifest to pick from.
    const qualitySelect = variants.length > 0 || isManifest ? buildQualitySelect(item) : null;
    const subtitleSelect = buildSubtitleSelect(item);

    const actions = document.createElement('div');
    actions.className = 'media-actions';
    if (qualitySelect) actions.appendChild(qualitySelect);

    const btnDownload = document.createElement('button');
    btnDownload.className = 'btn-primary btn-sm';
    btnDownload.textContent = '↓ Download';
    btnDownload.addEventListener('click', () =>
      startDownload(item, qualitySelect?.value || '', subtitleSelect?.value, 'video')
    );

    const btnAudio = document.createElement('button');
    btnAudio.className = 'btn-icon btn-outline';
    btnAudio.textContent = '♪';
    btnAudio.title = 'Audio only (MP3)';
    btnAudio.setAttribute('aria-label', 'Download audio only (MP3)');
    btnAudio.addEventListener('click', () => {
      // Prefer a real audio track: video-only YouTube streams have no sound to extract.
      const audioVariant = variants.find((v) => v.isAudioOnly || v.mode === 'audio_mp3');
      startDownload(item, audioVariant?.id || qualitySelect?.value || '', '', 'audio_mp3');
    });

    const btnDetails = document.createElement('button');
    btnDetails.className = 'btn-icon btn-outline';
    btnDetails.textContent = 'ⓘ';
    btnDetails.title = 'Details';
    btnDetails.setAttribute('aria-label', 'Details');
    btnDetails.addEventListener('click', () => {
      const idParam = encodeURIComponent(item.id || item.url || '');
      const tabParam = state.tabId != null ? `&tabId=${encodeURIComponent(state.tabId)}` : '';
      openExtensionPage(`src/ui/details.html?id=${idParam}${tabParam}`);
    });

    actions.append(btnDownload, btnAudio, btnDetails);
    card.appendChild(actions);
    if (subtitleSelect) card.appendChild(subtitleSelect);

    els.mediaList.appendChild(card);
  }
}

async function startDownload(item, variantValue, subtitleIndex, mode) {
  const effectiveMode = variantValue === 'audio_mp3' ? 'audio_mp3' : mode;
  const res = await sendBgMessage(ACTIONS.START_DOWNLOAD, {
    mediaId: item.id,
    tabId: state.tabId,
    url: item.url,
    title: item.title,
    variantId: variantValue,
    subtitleIndex: subtitleIndex !== '' && subtitleIndex != null ? Number(subtitleIndex) : null,
    mode: effectiveMode
  });
  if (res?.ok === false) {
    showToast(res.error || 'Failed to start download');
  } else {
    showToast(effectiveMode === 'audio_mp3' ? 'Audio extraction started' : 'Download started');
    switchTab('downloads');
    await fetchState();
  }
}

function renderDownloadsList() {
  els.downloadsList.replaceChildren();

  if (state.downloads.length === 0) {
    els.downloadsList.appendChild(
      createEmptyState('No downloads yet', 'Start a download from the Detected Media tab.')
    );
    return;
  }

  for (const job of state.downloads) {
    const card = document.createElement('article');
    card.className = 'card';

    const header = document.createElement('div');
    header.className = 'download-header';

    const title = document.createElement('div');
    title.className = 'download-title';
    title.textContent = job.filename || job.title || 'Download';

    const stage = job.stage || job.status || 'downloading';
    const stageBadge = document.createElement('span');
    stageBadge.className = 'badge';
    if (stage === 'completed') stageBadge.classList.add('badge-free');
    else if (stage === 'error' || stage === 'cancelled') stageBadge.classList.add('badge-danger');
    stageBadge.textContent = stage;

    header.append(title, stageBadge);
    card.appendChild(header);

    const pct = Math.max(0, Math.min(100, Math.round((job.progress || 0) * 100)));
    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    if (stage === 'completed') fill.classList.add('is-done');
    if (stage === 'error' || stage === 'cancelled') fill.classList.add('is-error');
    fill.style.width = `${stage === 'completed' ? 100 : pct}%`;
    track.appendChild(fill);
    card.appendChild(track);

    const stats = document.createElement('div');
    stats.className = 'download-stats';
    const left = document.createElement('span');
    const received = formatBytes(job.bytesReceived || 0);
    const total = job.totalBytes ? ` / ${formatBytes(job.totalBytes)}` : '';
    left.textContent = job.error ? job.error : `${received}${total} (${pct}%)`;
    const right = document.createElement('span');
    right.textContent = formatSpeed(job.speedBps || 0);
    stats.append(left, right);
    card.appendChild(stats);

    const actions = document.createElement('div');
    actions.className = 'download-actions';

    const isActive = ['queued', 'fetching', 'decrypting', 'muxing', 'downloading'].includes(stage);
    if (isActive) {
      const btnCancel = document.createElement('button');
      btnCancel.className = 'btn-sm btn-danger';
      btnCancel.textContent = 'Cancel';
      btnCancel.addEventListener('click', async () => {
        await sendBgMessage(ACTIONS.CANCEL_DOWNLOAD, { jobId: job.id || job.jobId });
        await fetchState();
      });
      actions.appendChild(btnCancel);
    }

    if (stage === 'error' || stage === 'cancelled') {
      const btnRetry = document.createElement('button');
      btnRetry.className = 'btn-sm btn-primary';
      btnRetry.textContent = 'Retry';
      btnRetry.addEventListener('click', async () => {
        await sendBgMessage(ACTIONS.RETRY_DOWNLOAD, { jobId: job.id || job.jobId });
        await fetchState();
      });
      actions.appendChild(btnRetry);
    }

    if (stage === 'completed') {
      const btnFolder = document.createElement('button');
      btnFolder.className = 'btn-sm';
      btnFolder.textContent = 'Open Folder';
      btnFolder.addEventListener('click', async () => {
        await sendBgMessage(ACTIONS.OPEN_DOWNLOAD_FOLDER, {
          jobId: job.id || job.jobId,
          downloadId: job.downloadId
        });
      });

      const btnDelete = document.createElement('button');
      btnDelete.className = 'btn-sm btn-danger';
      btnDelete.textContent = 'Delete File';
      btnDelete.addEventListener('click', async () => {
        await sendBgMessage(ACTIONS.DELETE_DOWNLOAD_FILE, {
          jobId: job.id || job.jobId,
          downloadId: job.downloadId
        });
        await fetchState();
      });

      actions.append(btnFolder, btnDelete);
    }

    if (actions.childElementCount > 0) {
      card.appendChild(actions);
    }
    els.downloadsList.appendChild(card);
  }
}

function switchTab(tabName) {
  state.activeTab = tabName;
  els.tabBtns.forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  els.panelMedia.classList.toggle('active', tabName === 'media');
  els.panelDownloads.classList.toggle('active', tabName === 'downloads');
}

function bindEvents() {
  els.tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  els.mediaSearch?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value || '';
    renderMediaList();
  });

  els.mediaSort?.addEventListener('change', async (e) => {
    const sortOrder = e.target.value;
    state.settings.sortOrder = sortOrder;
    settingsVersion++;
    renderMediaList();
    await sendBgMessage(ACTIONS.UPDATE_SETTINGS, { settings: { sortOrder } });
  });

  els.btnClearTab.addEventListener('click', async () => {
    await sendBgMessage(ACTIONS.CLEAR_TAB_MEDIA, { tabId: state.tabId });
    state.media = [];
    renderAll();
    showToast('Cleared detected media');
  });

  els.btnClearCompleted.addEventListener('click', async () => {
    await sendBgMessage(ACTIONS.CLEAR_COMPLETED);
    await fetchState();
    showToast('Cleared completed downloads');
  });

  els.btnTheme?.addEventListener('click', async () => {
    const order = ['system', 'light', 'dark'];
    const next = order[(order.indexOf(state.settings.theme) + 1) % order.length];
    state.settings.theme = next;
    settingsVersion++;
    applyTheme(next);
    await sendBgMessage(ACTIONS.UPDATE_SETTINGS, { settings: { theme: next } });
    showToast(`Theme: ${next}`);
  });

  els.btnToggleMode.addEventListener('click', async () => {
    // Popup: open the side panel for this tab. Side panel: close it (the icon always opens the popup).
    if (!document.body.classList.contains('is-popup')) {
      window.close();
      return;
    }
    if (!chrome?.sidePanel?.open || state.tabId == null) {
      showToast('Side panel not available');
      return;
    }
    try {
      // Must run inside the click gesture, before any await.
      await chrome.sidePanel.open({ tabId: state.tabId });
      window.close();
    } catch {
      showToast('Side panel not available');
    }
  });

  els.btnSmartNaming?.addEventListener('click', () => openExtensionPage('src/ui/smartnaming.html'));
  els.btnHistory.addEventListener('click', () => openExtensionPage('src/ui/history.html'));
  els.btnOptions.addEventListener('click', () => openExtensionPage('src/ui/options.html'));

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'STATE_UPDATED' || msg?.type === 'DOWNLOAD_PROGRESS') {
        fetchState();
      }
    });
  }
}

/** Popup header/footer facts that don't change while it is open. */
async function loadPopupSummary() {
  if (!els.heroSite) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    els.heroSite.textContent = new URL(tab.url).hostname.replace(/^www\./, '') || 'This page';
  } catch {
    // Keep "This page" for chrome:// and other unreadable URLs
  }
  const [hostRes, historyRes] = await Promise.all([
    sendBgMessage(ACTIONS.GET_HOST_STATUS),
    sendBgMessage(ACTIONS.GET_HISTORY)
  ]);
  const engine = hostRes?.host;
  els.engineDot.classList.toggle('on', Boolean(engine));
  els.engineText.textContent = engine ? `Local engine v${engine.version}` : 'Browser engine';
  totalDownloaded = Array.isArray(historyRes?.history) ? historyRes.history.length : 0;
  renderAll();
}

async function init() {
  bindEvents();
  loadPopupSummary();
  await fetchState();
  refreshTimer = setInterval(fetchState, 1200);
  window.addEventListener('unload', () => clearInterval(refreshTimer));
}

init();
