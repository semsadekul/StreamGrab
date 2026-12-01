/**
 * Local download history manager with retention cleanup.
 */

import { STORAGE_KEYS } from '../shared/protocol.js';

const MAX_HISTORY_ITEMS = 500;

/**
 * Filter out history items older than retentionDays.
 * @param {Array<Object>} items
 * @param {number} retentionDays
 * @param {number} [now=Date.now()]
 * @returns {Array<Object>}
 */
export function filterByRetention(items = [], retentionDays = 30, now = Date.now()) {
  if (!Array.isArray(items)) return [];
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return items;
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  return items.filter((item) => (item?.timestamp || 0) >= cutoff);
}

/**
 * Load download history from chrome.storage.local, applying retention cleanup.
 * @param {number} [retentionDays=30]
 * @returns {Promise<Array<Object>>}
 */
export async function getHistory(retentionDays = 30) {
  const data = await chrome.storage.local.get(STORAGE_KEYS.HISTORY);
  const raw = Array.isArray(data?.[STORAGE_KEYS.HISTORY]) ? data[STORAGE_KEYS.HISTORY] : [];
  const filtered = filterByRetention(raw, retentionDays);
  if (filtered.length !== raw.length) {
    await chrome.storage.local.set({ [STORAGE_KEYS.HISTORY]: filtered });
  }
  return filtered;
}

/**
 * Add an entry to download history if historyEnabled is true.
 * @param {Object} entry
 * @param {Object} [settings]
 * @returns {Promise<Array<Object>>}
 */
export async function addHistoryEntry(entry, settings = {}) {
  if (settings.historyEnabled === false) {
    return getHistory(settings.historyRetentionDays ?? 30);
  }
  const retentionDays = settings.historyRetentionDays ?? 30;
  const current = await getHistory(retentionDays);
  const record = {
    id: entry.id || `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title: entry.title || 'Untitled',
    url: entry.url || '',
    pageUrl: entry.pageUrl || '',
    domain: entry.domain || '',
    quality: entry.quality || '',
    ext: entry.ext || 'mp4',
    size: entry.size || 0,
    status: entry.status || 'completed',
    filename: entry.filename || '',
    timestamp: entry.timestamp || Date.now()
  };

  const next = [record, ...current].slice(0, MAX_HISTORY_ITEMS);
  await chrome.storage.local.set({ [STORAGE_KEYS.HISTORY]: next });
  return next;
}

/**
 * Delete a single history entry by ID.
 * @param {string} id
 * @returns {Promise<Array<Object>>}
 */
export async function deleteHistoryItem(id) {
  const current = await getHistory(0);
  const next = current.filter((item) => item.id !== id);
  await chrome.storage.local.set({ [STORAGE_KEYS.HISTORY]: next });
  return next;
}

/**
 * Clear all download history.
 * @returns {Promise<Array>}
 */
export async function clearHistory() {
  await chrome.storage.local.set({ [STORAGE_KEYS.HISTORY]: [] });
  return [];
}
