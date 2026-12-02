/**
 * Shared message protocol, constants, and default settings for Free Video Downloader.
 */

export const MSG = Object.freeze({
  // UI <-> Background
  GET_STATE: 'GET_STATE',
  START_DOWNLOAD: 'START_DOWNLOAD',
  CANCEL_DOWNLOAD: 'CANCEL_DOWNLOAD',
  RETRY_DOWNLOAD: 'RETRY_DOWNLOAD',
  DELETE_DOWNLOAD_FILE: 'DELETE_DOWNLOAD_FILE',
  OPEN_DOWNLOAD_FOLDER: 'OPEN_DOWNLOAD_FOLDER',
  CLEAR_COMPLETED: 'CLEAR_COMPLETED',
  CLEAR_TAB_MEDIA: 'CLEAR_TAB_MEDIA',
  GET_HISTORY: 'GET_HISTORY',
  CLEAR_HISTORY: 'CLEAR_HISTORY',
  DELETE_HISTORY_ITEM: 'DELETE_HISTORY_ITEM',
  GET_SETTINGS: 'GET_SETTINGS',
  GET_HOST_STATUS: 'GET_HOST_STATUS',
  UPDATE_SETTINGS: 'UPDATE_SETTINGS',
  GET_MEDIA_DETAILS: 'GET_MEDIA_DETAILS',
  PROBE_TAB: 'PROBE_TAB',
  STATE_UPDATED: 'STATE_UPDATED',

  // Background <-> Offscreen
  OFFSCREEN_START_JOB: 'OFFSCREEN_START_JOB',
  OFFSCREEN_CANCEL_JOB: 'OFFSCREEN_CANCEL_JOB',
  OFFSCREEN_REVOKE_URL: 'OFFSCREEN_REVOKE_URL',
  OFFSCREEN_JOB_PROGRESS: 'OFFSCREEN_JOB_PROGRESS',
  OFFSCREEN_JOB_COMPLETE: 'OFFSCREEN_JOB_COMPLETE',
  OFFSCREEN_JOB_ERROR: 'OFFSCREEN_JOB_ERROR',

  // Content <-> Background
  SABR_CAPTURE: 'SABR_CAPTURE',
  PAGE_META_RESULT: 'PAGE_META_RESULT'
});

export const DOWNLOAD_STATUS = Object.freeze({
  QUEUED: 'queued',
  FETCHING: 'fetching',
  DECRYPTING: 'decrypting',
  MUXING: 'muxing',
  DOWNLOADING: 'downloading',
  COMPLETED: 'completed',
  ERROR: 'error',
  CANCELLED: 'cancelled'
});

export const MEDIA_TYPE = Object.freeze({
  HLS: 'hls',
  DASH: 'dash',
  DIRECT: 'direct',
  // YouTube's server-driven streaming: downloaded with the player's own token (see background/sabr.js)
  SABR: 'sabr'
});

export const STORAGE_KEYS = Object.freeze({
  SETTINGS: 'fvd_settings',
  HISTORY: 'fvd_history'
});

export const DEFAULT_SETTINGS = Object.freeze({
  maxConcurrent: 6,
  preferredQuality: 'highest',
  preferredContainer: 'mp4',
  audioLanguage: '',
  subtitleLanguage: '',
  theme: 'system',
  sortOrder: 'smart',
  previewMode: 'video',
  historyEnabled: true,
  historyRetentionDays: 30,
  notificationsEnabled: true,
  smartNamingRules: [],
  // Download engine: 'auto' uses the local engine when installed, else the browser.
  engine: 'auto',
  hostOutputDir: '',
  hostConnections: 8,
  // Per-stream resilience; lower connections + longer timeout help unstable links.
  streamConnections: 4,
  streamRetries: 4,
  streamTimeoutSec: 45
});

export const DEFAULT_NAMING_TEMPLATE = '%title%';
