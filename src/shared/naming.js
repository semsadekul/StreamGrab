/**
 * Smart Naming engine for Free Video Downloader.
 * Supports per-site regex/domain matching, template tokens, character replacements,
 * max length enforcement, and sanitized subdirectories.
 */

import { DEFAULT_NAMING_TEMPLATE } from './protocol.js';

const RESERVED_WINDOWS_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
]);

/**
 * Extract a clean hostname (without leading "www.") from a URL or domain string.
 * @param {string} urlOrDomain
 * @returns {string}
 */
export function extractDomain(urlOrDomain) {
  if (!urlOrDomain || typeof urlOrDomain !== 'string') return 'unknown';
  try {
    const parsed = urlOrDomain.includes('://')
      ? new URL(urlOrDomain)
      : new URL(`https://${urlOrDomain}`);
    return parsed.hostname.replace(/^www\./i, '') || 'unknown';
  } catch {
    return urlOrDomain.replace(/^www\./i, '').split('/')[0] || 'unknown';
  }
}

/**
 * Sanitize a single filename (without directory separators).
 * @param {string} name
 * @param {number} [maxLength=200]
 * @returns {string}
 */
export function sanitizeFilename(name, maxLength = 200) {
  const limit = Number.isFinite(maxLength) && maxLength > 10 ? Math.floor(maxLength) : 200;
  let clean = String(name ?? '')
    // Replace control characters and illegal filename chars
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Strip leading/trailing dots and spaces (Windows restriction)
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!clean) {
    clean = 'video';
  }

  const baseUpper = clean.split('.')[0].toUpperCase();
  if (RESERVED_WINDOWS_NAMES.has(baseUpper)) {
    clean = `_${clean}`;
  }

  if (clean.length > limit) {
    const lastDot = clean.lastIndexOf('.');
    if (lastDot > 0 && clean.length - lastDot <= 12) {
      const ext = clean.slice(lastDot);
      const stemLimit = Math.max(1, limit - ext.length);
      clean = clean.slice(0, stemLimit).replace(/[.\s]+$/, '') + ext;
    } else {
      clean = clean.slice(0, limit).replace(/[.\s]+$/, '');
    }
  }

  return clean || 'video';
}

/**
 * Sanitize a relative subdirectory path.
 * @param {string} subdir
 * @returns {string}
 */
export function sanitizeSubdirectory(subdir) {
  if (!subdir || typeof subdir !== 'string') return '';
  const parts = subdir
    .split(/[/\\]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => sanitizeFilename(seg, 80))
    .filter(Boolean);
  return parts.join('/');
}

/**
 * Apply character/substring replacements configured on a Smart Naming rule.
 * Supports either an array of `{ from, to, isRegex }` or a plain `{ [from]: to }` map.
 * @param {string} value
 * @param {Array|Object} replacements
 * @returns {string}
 */
export function applyReplacements(value, replacements) {
  let result = String(value ?? '');
  if (!replacements) return result;

  if (Array.isArray(replacements)) {
    for (const item of replacements) {
      if (!item || !item.from) continue;
      const to = item.to ?? '';
      if (item.isRegex) {
        try {
          result = result.replace(new RegExp(item.from, 'g'), to);
        } catch {
          // Ignore invalid regex in user rule
        }
      } else {
        result = result.split(item.from).join(to);
      }
    }
    return result;
  }

  if (typeof replacements === 'object') {
    for (const [from, to] of Object.entries(replacements)) {
      if (!from) continue;
      result = result.split(from).join(String(to ?? ''));
    }
  }

  return result;
}

/**
 * Match the first enabled Smart Naming rule against a URL or domain.
 * @param {Array} rules
 * @param {string} url
 * @param {string} [domain]
 * @returns {Object|null}
 */
export function matchNamingRule(rules, url = '', domain = '') {
  if (!Array.isArray(rules) || rules.length === 0) return null;
  const host = (domain || extractDomain(url)).toLowerCase();
  const targetUrl = String(url || '').toLowerCase();

  for (const rule of rules) {
    if (!rule || rule.enabled === false || !rule.pattern) continue;
    const pattern = String(rule.pattern).trim();
    if (!pattern) continue;

    if (rule.isRegex) {
      try {
        const re = new RegExp(pattern, 'i');
        if (re.test(url || '') || re.test(host)) {
          return rule;
        }
      } catch {
        // Ignore invalid regex
      }
      continue;
    }

    const patLower = pattern.toLowerCase();
    if (patLower.includes('*')) {
      const escaped = patLower
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');
      const wildcardRe = new RegExp(`^${escaped}$`, 'i');
      if (wildcardRe.test(host) || wildcardRe.test(targetUrl)) {
        return rule;
      }
    } else if (
      host === patLower ||
      host.endsWith(`.${patLower}`) ||
      targetUrl.includes(patLower)
    ) {
      return rule;
    }
  }

  return null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Format a filename and optional subdirectory using Smart Naming rules.
 * @param {Object} mediaInfo
 * @param {string} [mediaInfo.title]
 * @param {string} [mediaInfo.url]
 * @param {string} [mediaInfo.pageUrl]
 * @param {string} [mediaInfo.domain]
 * @param {string} [mediaInfo.quality]
 * @param {string} [mediaInfo.ext]
 * @param {Object} [settings]
 * @param {Date} [now]
 * @returns {{ filename: string, subdirectory: string, fullPath: string, matchedRule: Object|null }}
 */
export function applySmartNaming(mediaInfo = {}, settings = {}, now = new Date()) {
  const urlForMatch = mediaInfo.pageUrl || mediaInfo.url || '';
  const domain = extractDomain(mediaInfo.domain || urlForMatch);
  const rules = Array.isArray(settings?.smartNamingRules) ? settings.smartNamingRules : [];
  const matchedRule = matchNamingRule(rules, urlForMatch, domain);

  const ext = String(mediaInfo.ext || 'mp4')
    .replace(/^\.+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '') || 'mp4';

  const dateStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const timeStr = `${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;
  const rawTitle = (mediaInfo.title || 'video').trim() || 'video';
  const quality = (mediaInfo.quality || 'source').trim() || 'source';

  const template = (matchedRule?.template && String(matchedRule.template).trim())
    || DEFAULT_NAMING_TEMPLATE;
  const maxLength = Number(matchedRule?.maxLength) || 200;

  const tokens = {
    '%title%': rawTitle,
    '%domain%': domain,
    '%date%': dateStr,
    '%time%': timeStr,
    '%quality%': quality,
    '%ext%': ext
  };

  let rendered = template;
  const hasExtToken = /%ext%/i.test(template);

  for (const [token, val] of Object.entries(tokens)) {
    rendered = rendered.replace(new RegExp(token, 'gi'), val);
  }

  if (matchedRule?.replacements) {
    rendered = applyReplacements(rendered, matchedRule.replacements);
  }

  if (!hasExtToken) {
    rendered = `${rendered}.${ext}`;
  }

  const filename = sanitizeFilename(rendered, maxLength);

  let subdirectory = '';
  if (matchedRule?.subdirectory) {
    let rawSub = String(matchedRule.subdirectory);
    for (const [token, val] of Object.entries(tokens)) {
      rawSub = rawSub.replace(new RegExp(token, 'gi'), val);
    }
    subdirectory = sanitizeSubdirectory(rawSub);
  }

  const fullPath = subdirectory ? `${subdirectory}/${filename}` : filename;
  return { filename, subdirectory, fullPath, matchedRule };
}
