/**
 * Shared UI utilities for Free Video Downloader.
 * Provides defensive chrome.runtime.sendMessage wrappers, formatting helpers,
 * theme management, and toast notifications.
 */

export const ACTIONS = {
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
  GET_MEDIA_DETAILS: 'GET_MEDIA_DETAILS'
};

export const DEFAULT_UI_SETTINGS = {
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
  engine: 'auto',
  hostOutputDir: '',
  hostConnections: 8,
  streamConnections: 4,
  streamRetries: 4,
  streamTimeoutSec: 45
};

/**
 * Send a message to the background service worker safely.
 * @param {string} type
 * @param {object} [payload]
 * @returns {Promise<any>}
 */
export async function sendBgMessage(type, payload = {}) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return { ok: false, error: 'Extension runtime unavailable' };
  }
  try {
    const response = await chrome.runtime.sendMessage({ type, ...payload, payload });
    return response ?? { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Apply theme ('light' | 'dark' | 'system') to documentElement.
 * @param {string} theme
 */
export function applyTheme(theme) {
  const valid = ['light', 'dark', 'system'].includes(theme) ? theme : 'system';
  document.documentElement.setAttribute('data-theme', valid);
}

/**
 * Format byte count to human-readable string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

/**
 * Format speed in bytes/sec.
 * @param {number} bps
 * @returns {string}
 */
export function formatSpeed(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  return `${formatBytes(bps)}/s`;
}

/**
 * Format seconds to mm:ss or hh:mm:ss.
 * @param {number} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${m}:${pad(rem)}`;
}

/**
 * Extract hostname from a URL safely.
 * @param {string} url
 * @returns {string}
 */
export function getDomain(url) {
  if (!url) return '';
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * Open an extension page in a new tab.
 * @param {string} relativePath
 */
export function openExtensionPage(relativePath) {
  const url = chrome?.runtime?.getURL ? chrome.runtime.getURL(relativePath) : relativePath;
  if (chrome?.tabs?.create) {
    chrome.tabs.create({ url });
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

/**
 * Display a temporary toast notification.
 * @param {string} message
 */
export function showToast(message) {
  let el = document.getElementById('app-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'app-toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove('show'), 2200);
}
