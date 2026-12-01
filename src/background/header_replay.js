/**
 * Request header cache (600s TTL) and declarativeNetRequest session rule manager
 * for replaying Referer, Origin, and auth headers on extension-initiated fetches.
 */

export const HEADER_TTL_MS = 600 * 1000;

const REPLAYABLE_HEADERS = new Set([
  'referer',
  'origin',
  'authorization',
  'cookie',
  'user-agent',
  'accept-language'
]);

/** @type {Map<string, { headers: Record<string, string>, cachedAt: number }>} */
const headerCache = new Map();

/** @type {Map<string, number>} */
const activeSessionRules = new Map();
let nextRuleId = 1000;

/**
 * Extract replayable headers from Chrome webRequest header array.
 * @param {Array<{ name: string, value?: string }>} requestHeaders
 * @returns {Record<string, string>}
 */
export function extractReplayableHeaders(requestHeaders = []) {
  const out = {};
  if (!Array.isArray(requestHeaders)) return out;
  for (const h of requestHeaders) {
    if (!h?.name || typeof h.value !== 'string') continue;
    const lower = h.name.toLowerCase();
    if (REPLAYABLE_HEADERS.has(lower) || lower.startsWith('x-')) {
      out[h.name] = h.value;
    }
  }
  return out;
}

/**
 * Cache request headers for a URL with a 600s TTL.
 * @param {string} url
 * @param {Array<{ name: string, value?: string }>} requestHeaders
 * @param {number} [now=Date.now()]
 */
export function cacheRequestHeaders(url, requestHeaders, now = Date.now()) {
  if (!url || !Array.isArray(requestHeaders)) return;
  const headers = extractReplayableHeaders(requestHeaders);
  if (Object.keys(headers).length === 0) return;
  headerCache.set(url, { headers, cachedAt: now });
}

/**
 * Retrieve cached headers for a URL if not expired.
 * @param {string} url
 * @param {number} [now=Date.now()]
 * @returns {Record<string, string>}
 */
export function getCachedHeaders(url, now = Date.now()) {
  if (!url) return {};
  const entry = headerCache.get(url);
  if (!entry) return {};
  if (now - entry.cachedAt > HEADER_TTL_MS) {
    headerCache.delete(url);
    return {};
  }
  return { ...entry.headers };
}

/**
 * Remove expired entries from the header cache.
 * @param {number} [now=Date.now()]
 * @returns {number} Number of pruned entries
 */
export function pruneExpiredHeaders(now = Date.now()) {
  let pruned = 0;
  for (const [url, entry] of headerCache.entries()) {
    if (now - entry.cachedAt > HEADER_TTL_MS) {
      headerCache.delete(url);
      pruned += 1;
    }
  }
  return pruned;
}

/**
 * Register a declarativeNetRequest session rule to replay headers for a job's domain/URL.
 * @param {string} ruleKey
 * @param {string} targetUrl
 * @param {Record<string, string>} headers
 * @returns {Promise<number|null>}
 */
export async function applyHeaderReplayRule(ruleKey, targetUrl, headers = {}) {
  if (!chrome?.declarativeNetRequest?.updateSessionRules) return null;
  const entries = Object.entries(headers).filter(
    ([name, value]) => name && typeof value === 'string' && value.length > 0
  );
  if (entries.length === 0) return null;

  let domain = '';
  try {
    domain = new URL(targetUrl).hostname;
  } catch {
    return null;
  }
  if (!domain) return null;

  await removeHeaderReplayRule(ruleKey);

  const ruleId = nextRuleId++;
  const requestHeaders = entries.map(([header, value]) => ({
    header,
    operation: 'set',
    value
  }));

  const rule = {
    id: ruleId,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders
    },
    condition: {
      requestDomains: [domain],
      resourceTypes: ['xmlhttprequest', 'other', 'media']
    }
  };

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [rule]
    });
    activeSessionRules.set(ruleKey, ruleId);
    return ruleId;
  } catch {
    return null;
  }
}

/**
 * Remove a previously registered session rule by key.
 * @param {string} ruleKey
 */
export async function removeHeaderReplayRule(ruleKey) {
  const ruleId = activeSessionRules.get(ruleKey);
  if (!ruleId || !chrome?.declarativeNetRequest?.updateSessionRules) return;
  activeSessionRules.delete(ruleKey);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId]
    });
  } catch {
    // Ignore if rule already removed
  }
}

/**
 * Clear all active header replay session rules.
 */
export async function clearAllReplayRules() {
  if (!chrome?.declarativeNetRequest?.updateSessionRules) return;
  const ids = Array.from(activeSessionRules.values());
  activeSessionRules.clear();
  if (ids.length === 0) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: ids
    });
  } catch {
    // Ignore
  }
}
