/**
 * Concurrent download queue manager for direct downloads and offscreen HLS/DASH/audio jobs.
 */

import { DOWNLOAD_STATUS, MEDIA_TYPE, MSG } from '../shared/protocol.js';
import { applySmartNaming, extractDomain } from '../shared/naming.js';
import { applyHeaderReplayRule, removeHeaderReplayRule } from './header_replay.js';

const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';

const REPLAYABLE_KEYS = new Set([
  'referer',
  'origin',
  'cookie',
  'authorization',
  'user-agent',
  'accept-language'
]);

function hasReplayableHeaders(headers) {
  return Object.keys(headers || {}).some((name) => {
    const lower = name.toLowerCase();
    return REPLAYABLE_KEYS.has(lower) || lower.startsWith('x-');
  });
}

const DOWNLOAD_ERROR_MESSAGES = {
  SERVER_FORBIDDEN:
    'The server refused the download (HTTP 403). The link may have expired or require the page session — reload the page and try again.',
  SERVER_UNAUTHORIZED:
    'The server requires authorization (HTTP 401). Reload the page, sign in again, and retry.',
  SERVER_BAD_CONTENT: 'The server returned an invalid or incomplete file.',
  SERVER_FAILED: 'The server returned an error. Try again in a moment.',
  SERVER_UNREACHABLE: 'The server could not be reached.',
  SERVER_CERT_PROBLEM: 'The server has a certificate problem.',
  NETWORK_FAILED: 'The network request failed. Check your connection and retry.',
  NETWORK_TIMEOUT: 'The network timed out. Check your connection and retry.',
  NETWORK_DISCONNECTED: 'The connection dropped. Retry when you are back online.',
  NETWORK_CHANGED: 'The network changed during the download. Retry to resume.',
  NETWORK_SERVER_DOWN: 'The server is down. Try again later.',
  NETWORK_INVALID_REQUEST: 'The download request was rejected by the browser.',
  FILE_NO_SPACE: 'Not enough disk space to save this file.',
  FILE_ACCESS_DENIED: 'The file could not be written (access denied).',
  FILE_NAME_TOO_LONG: 'The filename is too long for this folder.',
  FILE_TOO_LARGE: 'The file is too large for the destination file system.',
  FILE_VIRUS_INFECTED: 'Chrome blocked the file because it was flagged as unsafe.',
  USER_CANCELED: 'Download cancelled.',
  ABORTED: 'Download aborted.'
};

function describeDownloadError(raw) {
  if (!raw) return 'Download interrupted';
  return DOWNLOAD_ERROR_MESSAGES[String(raw).toUpperCase()] || `Download failed: ${raw}`;
}

export class DownloadQueue {
  /**
   * @param {Object} options
   * @param {Function} options.getSettings
   * @param {Function} [options.onUpdate]
   * @param {Function} [options.onComplete]
   * @param {import('./native_host.js').NativeHost} [options.host] local download engine
   */
  constructor({ getSettings, onUpdate, onComplete, host }) {
    this.getSettings = getSettings;
    this.onUpdate = onUpdate || (() => {});
    this.onComplete = onComplete || (() => {});
    this.host = host || null;

    /** @type {Map<string, Object>} */
    this.jobs = new Map();
    /** @type {Map<number, { jobId: string, fullPath: string, blobUrl?: string }>} */
    this.chromeDownloadMap = new Map();
    /** @type {Map<string, { fullPath: string }>} */
    this.pendingFilenames = new Map();

    this.jobSeq = 1;
    this.creatingOffscreen = null;
  }

  getDownloads() {
    return Array.from(this.jobs.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  _activeCount() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (
        job.status === DOWNLOAD_STATUS.FETCHING ||
        job.status === DOWNLOAD_STATUS.DECRYPTING ||
        job.status === DOWNLOAD_STATUS.MUXING ||
        job.status === DOWNLOAD_STATUS.DOWNLOADING
      ) {
        count += 1;
      }
    }
    return count;
  }

  _emitUpdate() {
    this.onUpdate(this.getDownloads());
  }

  /**
   * Enqueue a new download job.
   * @param {Object} payload
   * @returns {Object} Created job
   */
  enqueue(payload) {
    const settings = this.getSettings();
    const jobId = `job_${Date.now().toString(36)}_${this.jobSeq++}`;
    const mode = payload.mode === 'audio_mp3' ? 'audio_mp3' : 'video';
    const mediaType = payload.mediaType || MEDIA_TYPE.DIRECT;
    const ext = mode === 'audio_mp3' ? 'mp3' : (payload.ext || 'mp4');
    const domain = payload.domain || extractDomain(payload.pageUrl || payload.url);

    const naming = applySmartNaming(
      {
        title: payload.title || 'video',
        url: payload.url,
        pageUrl: payload.pageUrl,
        domain,
        quality: payload.quality || (mode === 'audio_mp3' ? 'audio' : 'source'),
        ext
      },
      settings
    );

    const job = {
      id: jobId,
      mediaId: payload.mediaId || '',
      url: payload.url,
      audioUrl: payload.audioUrl || '',
      subtitleUrl: payload.subtitleUrl || '',
      pageUrl: payload.pageUrl || '',
      domain,
      title: payload.title || domain || 'Untitled',
      mediaType,
      mode,
      quality: payload.quality || 'source',
      ext,
      filename: naming.filename,
      fullPath: naming.fullPath,
      headers: payload.headers || {},
      sabr: payload.sabr || null,
      status: DOWNLOAD_STATUS.QUEUED,
      stage: 'queued',
      progress: 0,
      bytesReceived: 0,
      totalBytes: payload.size || 0,
      speedBps: 0,
      error: '',
      chromeDownloadId: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    this.jobs.set(jobId, job);
    this._emitUpdate();
    this._pump();

    if (payload.subtitleUrl) {
      this._enqueueSubtitle(payload, naming, settings);
    }

    return job;
  }

  _enqueueSubtitle(parentPayload, parentNaming, settings) {
    const subUrl = parentPayload.subtitleUrl;
    const subExt = subUrl.match(/\.srt(\?|#|$)/i) ? 'srt' : 'vtt';
    const subNaming = applySmartNaming(
      {
        title: parentPayload.title || 'subtitle',
        url: subUrl,
        pageUrl: parentPayload.pageUrl,
        domain: parentPayload.domain,
        quality: parentPayload.subtitleLang || 'sub',
        ext: subExt
      },
      settings
    );
    const subId = `job_${Date.now().toString(36)}_${this.jobSeq++}`;
    this.jobs.set(subId, {
      id: subId,
      mediaId: parentPayload.mediaId || '',
      url: subUrl,
      pageUrl: parentPayload.pageUrl || '',
      domain: parentPayload.domain || extractDomain(subUrl),
      title: `${parentPayload.title || 'Subtitles'} (${subExt.toUpperCase()})`,
      mediaType: MEDIA_TYPE.DIRECT,
      mode: 'video',
      quality: parentPayload.subtitleLang || 'sub',
      ext: subExt,
      filename: subNaming.filename || parentNaming.filename.replace(/\.[^.]+$/, `.${subExt}`),
      fullPath: subNaming.fullPath,
      headers: parentPayload.headers || {},
      status: DOWNLOAD_STATUS.QUEUED,
      stage: 'queued',
      progress: 0,
      bytesReceived: 0,
      totalBytes: 0,
      speedBps: 0,
      error: '',
      chromeDownloadId: null,
      createdAt: Date.now(),
      updatedAt: Date.now()
    });
    this._pump();
  }

  _pump() {
    const maxConcurrent = Math.max(1, Number(this.getSettings()?.maxConcurrent) || 6);
    while (this._activeCount() < maxConcurrent) {
      const next = Array.from(this.jobs.values())
        .filter((j) => j.status === DOWNLOAD_STATUS.QUEUED)
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!next) break;
      this._startJob(next);
    }
  }

  async _startJob(job) {
    const settings = this.getSettings() || {};
    const useOffscreen =
      job.forceOffscreen ||
      job.mediaType === MEDIA_TYPE.HLS ||
      job.mediaType === MEDIA_TYPE.DASH ||
      job.mediaType === MEDIA_TYPE.SABR ||
      job.mode === 'audio_mp3';

    job.status = DOWNLOAD_STATUS.FETCHING;
    job.stage = useOffscreen ? 'fetching' : 'downloading';
    job.error = '';
    job.updatedAt = Date.now();
    this._emitUpdate();

    if (await this._tryStartOnHost(job)) return;

    if (!useOffscreen) {
      await this._startDirectDownload(job);
      return;
    }

    try {
      await this._ensureOffscreenDocument();
      if (job.sabr) {
        // googlevideo expects the player's origin, not chrome-extension://.
        await applyHeaderReplayRule(job.id, 'https://googlevideo.com/', {
          Origin: 'https://www.youtube.com',
          Referer: 'https://www.youtube.com/'
        });
      } else {
        await applyHeaderReplayRule(job.id, job.url, job.headers);
      }
      if (job.audioUrl) {
        await applyHeaderReplayRule(`${job.id}_audio`, job.audioUrl, job.headers);
      }

      await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: MSG.OFFSCREEN_START_JOB,
        payload: {
          jobId: job.id,
          type: job.mediaType,
          url: job.url,
          audioUrl: job.audioUrl,
          mode: job.mode,
          headers: job.headers,
          filename: job.filename,
          sabr: job.sabr,
          connections: settings.streamConnections,
          retries: settings.streamRetries,
          timeoutMs: Math.round((settings.streamTimeoutSec || 45) * 1000)
        }
      });
    } catch (err) {
      await this._failJob(job, err?.message || 'Failed to start offscreen job');
    }
  }

  /**
   * Hand the job to the local engine when settings allow and it is installed.
   * @returns {Promise<boolean>} true when the job was handled (started or failed) here.
   */
  async _tryStartOnHost(job) {
    const settings = this.getSettings() || {};
    const engine = settings.engine || 'auto';
    // SABR needs the googlevideo JS client, which only runs in the browser worker.
    if (engine === 'browser' || !this.host || job.mediaType === MEDIA_TYPE.SABR) return false;

    const info = await this.host.connect();
    const needsFfmpeg = job.mediaType !== MEDIA_TYPE.DIRECT || Boolean(job.audioUrl) || job.mode === 'audio_mp3';
    const problem = !info
      ? 'Local engine not installed (run host/install.ps1)'
      : needsFfmpeg && !info.ffmpeg
        ? 'Local engine has no ffmpeg (winget install Gyan.FFmpeg)'
        : '';
    if (problem) {
      if (engine !== 'host') return false; // auto: fall back to the in-browser engine
      await this._failJob(job, problem);
      return true;
    }

    job.engine = 'host';
    const sent = await this.host.post({
      type: 'start',
      job: {
        jobId: job.id,
        type: job.mediaType,
        mode: job.mode,
        url: job.url,
        audioUrl: job.audioUrl || '',
        headers: job.headers,
        outputDir: settings.hostOutputDir || '',
        relPath: job.fullPath,
        connections: settings.hostConnections,
        retries: settings.streamRetries,
        timeout: settings.streamTimeoutSec
      }
    });
    if (!sent) await this._failJob(job, 'Local engine disconnected');
    return true;
  }

  /**
   * Route a message from the local engine.
   * @param {{ type: string, jobId: string }} msg
   */
  async handleHostMessage(msg) {
    if (msg?.type === 'progress') {
      this.handleOffscreenProgress(msg);
    } else if (msg?.type === 'error') {
      await this.handleOffscreenError(msg);
    } else if (msg?.type === 'complete') {
      const job = this.jobs.get(msg.jobId);
      if (!job || job.status === DOWNLOAD_STATUS.CANCELLED) return;
      job.status = DOWNLOAD_STATUS.COMPLETED;
      job.stage = 'completed';
      job.progress = 1;
      job.totalBytes = Number(msg.size) || job.totalBytes;
      job.bytesReceived = job.totalBytes;
      job.savedPath = msg.path;
      job.filename = String(msg.path).split(/[\\/]/).pop() || job.filename;
      job.updatedAt = Date.now();
      this._emitUpdate();
      this.onComplete(job);
      this._pump();
    }
  }

  /** The engine process went away: anything it was running is lost. */
  async handleHostDisconnect() {
    for (const job of this.jobs.values()) {
      const active = job.status !== DOWNLOAD_STATUS.QUEUED && !this._isFinished(job);
      if (job.engine === 'host' && active) {
        await this._failJob(job, 'Local engine stopped unexpectedly');
      }
    }
  }

  _isFinished(job) {
    return [DOWNLOAD_STATUS.COMPLETED, DOWNLOAD_STATUS.ERROR, DOWNLOAD_STATUS.CANCELLED].includes(job.status);
  }

  async _startDirectDownload(job) {
    try {
      // CDNs often require the page's Referer/Cookie; without replaying them
      // chrome.downloads gets a 403 even though the player can fetch the file.
      await applyHeaderReplayRule(job.id, job.url, job.headers);
      this.pendingFilenames.set(job.url, { fullPath: job.fullPath, jobId: job.id });
      const downloadId = await chrome.downloads.download({
        url: job.url,
        filename: job.fullPath,
        saveAs: false
      });

      if (typeof downloadId !== 'number') {
        throw new Error('chrome.downloads.download did not return an ID');
      }

      job.chromeDownloadId = downloadId;
      job.status = DOWNLOAD_STATUS.DOWNLOADING;
      job.stage = 'downloading';
      job.updatedAt = Date.now();
      this.chromeDownloadMap.set(downloadId, {
        jobId: job.id,
        fullPath: job.fullPath
      });
      this._emitUpdate();
    } catch (err) {
      await removeHeaderReplayRule(job.id);
      this.pendingFilenames.delete(job.url);
      await this._failJob(job, err?.message || 'Direct download failed');
    }
  }

  async _ensureOffscreenDocument() {
    if (chrome.offscreen?.hasDocument) {
      const has = await chrome.offscreen.hasDocument();
      if (has) return;
    } else if (chrome.runtime?.getContexts) {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT']
      });
      if (contexts.length > 0) return;
    }

    if (this.creatingOffscreen) {
      await this.creatingOffscreen;
      return;
    }

    this.creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['WORKERS'],
      justification: 'Fetch, decrypt, and remux HLS/DASH media streams in a Web Worker'
    });

    try {
      await this.creatingOffscreen;
    } finally {
      this.creatingOffscreen = null;
    }
  }

  /**
   * Handle chrome.downloads.onDeterminingFilename to enforce Smart Naming.
   * @param {Object} downloadItem
   * @param {Function} suggest
   * @returns {boolean}
   */
  handleDeterminingFilename(downloadItem, suggest) {
    const mapped = this.chromeDownloadMap.get(downloadItem.id);
    if (mapped?.fullPath) {
      suggest({ filename: mapped.fullPath, conflictAction: 'uniquify' });
      return true;
    }
    const pending = this.pendingFilenames.get(downloadItem.url);
    if (pending?.fullPath) {
      suggest({ filename: pending.fullPath, conflictAction: 'uniquify' });
      return true;
    }
    return false;
  }

  /**
   * Handle progress updates from the offscreen document.
   * @param {Object} payload
   */
  handleOffscreenProgress(payload) {
    const job = this.jobs.get(payload?.jobId);
    if (!job || job.status === DOWNLOAD_STATUS.CANCELLED) return;

    const stage = payload.stage || job.stage;
    if (stage === 'decrypting') job.status = DOWNLOAD_STATUS.DECRYPTING;
    else if (stage === 'muxing') job.status = DOWNLOAD_STATUS.MUXING;
    else job.status = DOWNLOAD_STATUS.FETCHING;

    job.stage = stage;
    job.progress = Math.max(0, Math.min(100, Number(payload.progress) || 0));
    job.bytesReceived = Number(payload.bytesReceived) || job.bytesReceived;
    job.totalBytes = Number(payload.totalBytes) || job.totalBytes;
    job.speedBps = Number(payload.speedBps) || 0;
    job.updatedAt = Date.now();
    this._emitUpdate();
  }

  /**
   * Handle completion from the offscreen document: trigger chrome.downloads.download for blobUrl.
   * @param {Object} payload
   */
  async handleOffscreenComplete(payload) {
    const job = this.jobs.get(payload?.jobId);
    if (!job || job.status === DOWNLOAD_STATUS.CANCELLED) {
      if (payload?.blobUrl) this._revokeOffscreenUrl(payload.blobUrl);
      return;
    }

    await removeHeaderReplayRule(job.id);
    await removeHeaderReplayRule(`${job.id}_audio`);

    const finalExt = payload.ext || job.ext;
    if (finalExt && finalExt !== job.ext) {
      const settings = this.getSettings();
      const renamed = applySmartNaming(
        {
          title: job.title,
          url: job.url,
          pageUrl: job.pageUrl,
          domain: job.domain,
          quality: job.quality,
          ext: finalExt
        },
        settings
      );
      job.ext = finalExt;
      job.filename = renamed.filename;
      job.fullPath = renamed.fullPath;
    }

    job.totalBytes = Number(payload.size) || job.totalBytes;
    job.bytesReceived = job.totalBytes;
    job.status = DOWNLOAD_STATUS.DOWNLOADING;
    job.stage = 'downloading';
    job.progress = 99;
    job.updatedAt = Date.now();
    this._emitUpdate();

    try {
      this.pendingFilenames.set(payload.blobUrl, { fullPath: job.fullPath, jobId: job.id });
      const downloadId = await chrome.downloads.download({
        url: payload.blobUrl,
        filename: job.fullPath,
        saveAs: false
      });

      job.chromeDownloadId = downloadId;
      this.chromeDownloadMap.set(downloadId, {
        jobId: job.id,
        fullPath: job.fullPath,
        blobUrl: payload.blobUrl
      });
    } catch (err) {
      this.pendingFilenames.delete(payload.blobUrl);
      this._revokeOffscreenUrl(payload.blobUrl);
      await this._failJob(job, err?.message || 'Failed to save muxed file');
    }
  }

  /**
   * Handle error from the offscreen document.
   * @param {Object} payload
   */
  async handleOffscreenError(payload) {
    const job = this.jobs.get(payload?.jobId);
    // Engines echo "Download cancelled" after a cancel; keep the job cancelled, not errored.
    if (!job || job.status === DOWNLOAD_STATUS.CANCELLED) return;
    await this._failJob(job, payload?.error || 'Offscreen processing error');
  }

  /**
   * Handle chrome.downloads.onChanged events.
   * @param {Object} delta
   */
  async handleDownloadChanged(delta) {
    const mapping = this.chromeDownloadMap.get(delta.id);
    if (!mapping) return;
    const job = this.jobs.get(mapping.jobId);
    if (!job) return;

    if (delta.bytesReceived?.current !== undefined) {
      job.bytesReceived = delta.bytesReceived.current;
    }
    if (delta.totalBytes?.current !== undefined && delta.totalBytes.current > 0) {
      job.totalBytes = delta.totalBytes.current;
    }
    if (job.totalBytes > 0) {
      job.progress = Math.min(100, Math.round((job.bytesReceived / job.totalBytes) * 100));
    }

    const state = delta.state?.current;
    if (state === 'complete') {
      await removeHeaderReplayRule(job.id);
      await removeHeaderReplayRule(`${job.id}_audio`);
      job.status = DOWNLOAD_STATUS.COMPLETED;
      job.stage = 'completed';
      job.progress = 100;
      job.updatedAt = Date.now();
      this.pendingFilenames.delete(job.url);
      if (mapping.blobUrl) {
        this.pendingFilenames.delete(mapping.blobUrl);
        this._revokeOffscreenUrl(mapping.blobUrl);
      }
      this._emitUpdate();
      this.onComplete(job);
      this._pump();
    } else if (state === 'interrupted') {
      if (mapping.blobUrl) {
        this.pendingFilenames.delete(mapping.blobUrl);
        this._revokeOffscreenUrl(mapping.blobUrl);
      }
      if (job.status !== DOWNLOAD_STATUS.CANCELLED) {
        const rawError = delta.error?.current || '';
        // chrome.downloads cannot always replay Referer/Cookie, so a hotlink-
        // protected CDN may 403 there while the page session works. Retry once
        // through the offscreen worker, which fetches with the captured headers.
        const retryInWorker =
          !job.forceOffscreen &&
          !mapping.blobUrl &&
          (rawError === 'SERVER_FORBIDDEN' || rawError === 'SERVER_UNAUTHORIZED') &&
          hasReplayableHeaders(job.headers);

        if (retryInWorker) {
          this.chromeDownloadMap.delete(delta.id);
          this.pendingFilenames.delete(job.url);
          job.forceOffscreen = true;
          job.chromeDownloadId = null;
          job.status = DOWNLOAD_STATUS.QUEUED;
          job.stage = 'queued';
          job.error = '';
          job.updatedAt = Date.now();
          this._emitUpdate();
          this._pump();
          return;
        }

        await this._failJob(job, describeDownloadError(rawError));
      }
    } else {
      job.updatedAt = Date.now();
      this._emitUpdate();
    }
  }

  async _failJob(job, errorMsg) {
    await removeHeaderReplayRule(job.id);
    await removeHeaderReplayRule(`${job.id}_audio`);
    job.status = DOWNLOAD_STATUS.ERROR;
    job.stage = 'error';
    job.error = errorMsg;
    job.updatedAt = Date.now();
    this._emitUpdate();
    this._pump();
  }

  _revokeOffscreenUrl(blobUrl) {
    if (!blobUrl) return;
    chrome.runtime
      .sendMessage({
        target: 'offscreen',
        type: MSG.OFFSCREEN_REVOKE_URL,
        payload: { blobUrl }
      })
      .catch(() => {});
  }

  /**
   * Cancel an active or queued download job.
   * @param {string} jobId
   */
  async cancelDownload(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;

    job.status = DOWNLOAD_STATUS.CANCELLED;
    job.stage = 'cancelled';
    job.updatedAt = Date.now();

    await removeHeaderReplayRule(job.id);
    await removeHeaderReplayRule(`${job.id}_audio`);

    if (job.engine === 'host') {
      this.host?.post({ type: 'cancel', jobId }).catch(() => {});
    } else if (
      job.forceOffscreen ||
      job.mediaType === MEDIA_TYPE.HLS ||
      job.mediaType === MEDIA_TYPE.DASH ||
      job.mediaType === MEDIA_TYPE.SABR ||
      job.mode === 'audio_mp3'
    ) {
      chrome.runtime
        .sendMessage({
          target: 'offscreen',
          type: MSG.OFFSCREEN_CANCEL_JOB,
          payload: { jobId }
        })
        .catch(() => {});
    }

    if (typeof job.chromeDownloadId === 'number') {
      chrome.downloads.cancel(job.chromeDownloadId).catch(() => {});
    }

    this._emitUpdate();
    this._pump();
    return true;
  }

  /**
   * Retry a failed or cancelled download job.
   * @param {string} jobId
   */
  retryDownload(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    job.status = DOWNLOAD_STATUS.QUEUED;
    job.stage = 'queued';
    job.progress = 0;
    job.bytesReceived = 0;
    job.error = '';
    job.chromeDownloadId = null;
    job.engine = undefined;
    job.savedPath = undefined;
    job.updatedAt = Date.now();
    this._emitUpdate();
    this._pump();
    return true;
  }

  /**
   * Delete the downloaded file from disk and remove from queue.
   * @param {string} jobId
   */
  async deleteDownloadFile(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (job.savedPath) {
      await this.host?.post({ type: 'delete', path: job.savedPath });
    }
    if (typeof job.chromeDownloadId === 'number') {
      try {
        await chrome.downloads.removeFile(job.chromeDownloadId);
      } catch {
        // File may already be deleted
      }
      try {
        await chrome.downloads.erase({ id: job.chromeDownloadId });
      } catch {
        // Ignore
      }
    }
    this.jobs.delete(jobId);
    this._emitUpdate();
    return true;
  }

  /**
   * Open the containing folder for a completed download.
   * @param {string} jobId
   */
  async openDownloadFolder(jobId) {
    const job = this.jobs.get(jobId);
    if (job?.savedPath) {
      return this.host ? this.host.post({ type: 'reveal', path: job.savedPath }) : false;
    }
    if (!job || typeof job.chromeDownloadId !== 'number') return false;
    try {
      chrome.downloads.show(job.chromeDownloadId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Clear completed, errored, and cancelled jobs from the queue list.
   */
  clearCompleted() {
    for (const [id, job] of this.jobs.entries()) {
      if (
        job.status === DOWNLOAD_STATUS.COMPLETED ||
        job.status === DOWNLOAD_STATUS.ERROR ||
        job.status === DOWNLOAD_STATUS.CANCELLED
      ) {
        this.jobs.delete(id);
      }
    }
    this._emitUpdate();
    return this.getDownloads();
  }
}
