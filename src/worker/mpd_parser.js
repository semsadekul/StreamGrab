/**
 * Pure-JS DASH (.mpd) XML Parser for Web Workers (no DOMParser required).
 */

import { resolveUrl } from './m3u8_parser.js';

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseXmlAttributes(attrStr) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

const DRM_SCHEMES = new Map([
  ['urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', 'Widevine'],
  ['urn:uuid:9a04f079-9840-4286-ab92-e4be65d8f9e3', 'PlayReady'],
  ['urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2', 'FairPlay'],
  ['urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e', 'ClearKey'],
  ['urn:mpeg:dash:mp4protection:2011', 'MPEG-CENC']
]);

/** Maps a DASH ContentProtection schemeIdUri to a DRM system name. */
export function drmSystemForScheme(schemeIdUri) {
  const normalized = String(schemeIdUri || '').trim().toLowerCase();
  if (!normalized) return '';
  return DRM_SCHEMES.get(normalized) || 'DRM';
}

/**
 * Lightweight XML tree parser sufficient for DASH MPD documents.
 */
export function parseXml(xmlText) {
  const cleaned = String(xmlText || '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const root = { tag: '#root', attrs: {}, text: '', children: [] };
  const stack = [root];
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^<>]*?)?)(\/?)>/g;

  let lastIndex = 0;
  let m;
  while ((m = tagRe.exec(cleaned)) !== null) {
    const textChunk = cleaned.slice(lastIndex, m.index).trim();
    if (textChunk) {
      stack[stack.length - 1].text += decodeXmlEntities(textChunk);
    }
    lastIndex = tagRe.lastIndex;

    const isClose = m[1] === '/';
    const tagName = m[2];
    const attrStr = m[3] || '';
    const isSelfClose = m[4] === '/';

    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tagName) {
          stack.length = i;
          break;
        }
      }
    } else {
      const node = {
        tag: tagName,
        attrs: parseXmlAttributes(attrStr),
        text: '',
        children: []
      };
      stack[stack.length - 1].children.push(node);
      if (!isSelfClose) {
        stack.push(node);
      }
    }
  }
  return root.children[0] || root;
}

function findChildren(node, tagName) {
  if (!node || !node.children) return [];
  return node.children.filter((c) => c.tag === tagName || c.tag.endsWith(`:${tagName}`));
}

function findChild(node, tagName) {
  return findChildren(node, tagName)[0] || null;
}

export function parseIsoDuration(iso) {
  if (!iso) return 0;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/i.exec(iso.trim());
  if (!m) return 0;
  const days = Number.parseFloat(m[1] || '0');
  const hours = Number.parseFloat(m[2] || '0');
  const mins = Number.parseFloat(m[3] || '0');
  const secs = Number.parseFloat(m[4] || '0');
  return days * 86400 + hours * 3600 + mins * 60 + secs;
}

function expandTemplate(template, vars) {
  if (!template) return '';
  return template
    .replace(/\$\$/g, '$')
    .replace(/\$RepresentationID\$/g, vars.id ?? '')
    .replace(/\$Bandwidth\$/g, String(vars.bandwidth ?? ''))
    .replace(/\$Time\$/g, String(vars.time ?? 0))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, width) => {
      const numStr = String(vars.number ?? 0);
      if (!width) return numStr;
      return numStr.padStart(Number.parseInt(width, 10), '0');
    });
}

function mergeBaseUrl(parentBase, node) {
  const baseNode = findChild(node, 'BaseURL');
  if (baseNode && baseNode.text) {
    return resolveUrl(baseNode.text.trim(), parentBase);
  }
  return parentBase;
}

function parseByteRangeAttr(rangeStr) {
  if (!rangeStr) return null;
  const m = /^(\d+)-(\d+)$/.exec(rangeStr.trim());
  if (!m) return null;
  const start = Number.parseInt(m[1], 10);
  const end = Number.parseInt(m[2], 10);
  return { offset: start, length: end - start + 1 };
}

function buildTrackSegments({ rep, adapt, baseUrl, periodDuration }) {
  const repTpl = findChild(rep, 'SegmentTemplate');
  const adaptTpl = findChild(adapt, 'SegmentTemplate');
  const tpl = repTpl || adaptTpl;

  const repList = findChild(rep, 'SegmentList');
  const adaptList = findChild(adapt, 'SegmentList');
  const segList = repList || adaptList;

  const vars = {
    id: rep.attrs.id || '',
    bandwidth: rep.attrs.bandwidth || ''
  };

  if (tpl) {
    const mergedAttrs = { ...(adaptTpl?.attrs || {}), ...(repTpl?.attrs || {}) };
    const timescale = Number.parseInt(mergedAttrs.timescale || '1', 10) || 1;
    const startNumber = Number.parseInt(mergedAttrs.startNumber || '1', 10) || 1;
    const segDuration = Number.parseInt(mergedAttrs.duration || '0', 10) || 0;
    const initTpl = mergedAttrs.initialization || '';
    const mediaTpl = mergedAttrs.media || '';

    const initUrl = initTpl ? resolveUrl(expandTemplate(initTpl, vars), baseUrl) : '';
    const segments = [];

    const timeline = findChild(repTpl, 'SegmentTimeline') || findChild(adaptTpl, 'SegmentTimeline');
    if (timeline) {
      const sNodes = findChildren(timeline, 'S');
      let currentTime = 0;
      let num = startNumber;
      for (const s of sNodes) {
        if (s.attrs.t !== undefined) {
          currentTime = Number.parseInt(s.attrs.t, 10) || 0;
        }
        const d = Number.parseInt(s.attrs.d || '0', 10) || 0;
        const r = Number.parseInt(s.attrs.r || '0', 10) || 0;
        const count = r >= 0 ? r + 1 : 1;
        for (let k = 0; k < count; k++) {
          const segRel = expandTemplate(mediaTpl, { ...vars, number: num, time: currentTime });
          segments.push({ url: resolveUrl(segRel, baseUrl), byteRange: null });
          currentTime += d;
          num++;
        }
      }
    } else if (segDuration > 0 && periodDuration > 0) {
      const totalSegs = Math.max(1, Math.ceil((periodDuration * timescale) / segDuration));
      for (let i = 0; i < totalSegs; i++) {
        const num = startNumber + i;
        const time = i * segDuration;
        const segRel = expandTemplate(mediaTpl, { ...vars, number: num, time });
        segments.push({ url: resolveUrl(segRel, baseUrl), byteRange: null });
      }
    }

    return { initUrl, segments };
  }

  if (segList) {
    const initNode = findChild(segList, 'Initialization');
    const initUrl = initNode?.attrs?.sourceURL ? resolveUrl(initNode.attrs.sourceURL, baseUrl) : '';
    const segUrls = findChildren(segList, 'SegmentURL');
    const segments = segUrls.map((s) => ({
      url: resolveUrl(s.attrs.media || '', baseUrl),
      byteRange: parseByteRangeAttr(s.attrs.mediaRange)
    }));
    return { initUrl, segments };
  }

  // Single-file representation via BaseURL
  return {
    initUrl: '',
    segments: baseUrl ? [{ url: baseUrl, byteRange: null }] : []
  };
}

/**
 * Parses a DASH .mpd XML string into video, audio, and subtitle tracks.
 * @param {string} xmlText
 * @param {string} mpdUrl
 */
export function parseMpd(xmlText, mpdUrl = '') {
  const mpd = parseXml(xmlText);
  const mpdBase = mergeBaseUrl(mpdUrl, mpd);
  const duration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const isLive = (mpd.attrs.type || 'static').toLowerCase() === 'dynamic';

  const videoTracks = [];
  const audioTracks = [];
  const subtitleTracks = [];
  const drmSystems = new Set();

  const collectProtection = (node) => {
    for (const cp of findChildren(node, 'ContentProtection')) {
      drmSystems.add(drmSystemForScheme(cp.attrs.schemeIdUri) || 'DRM');
    }
  };

  const periods = findChildren(mpd, 'Period');
  for (const period of periods) {
    collectProtection(period);
    const periodBase = mergeBaseUrl(mpdBase, period);
    const periodDuration = parseIsoDuration(period.attrs.duration) || duration;
    const adaptationSets = findChildren(period, 'AdaptationSet');

    for (const adapt of adaptationSets) {
      collectProtection(adapt);
      const adaptBase = mergeBaseUrl(periodBase, adapt);
      const adaptMime = (adapt.attrs.mimeType || '').toLowerCase();
      const contentType = (adapt.attrs.contentType || '').toLowerCase();
      const lang = adapt.attrs.lang || '';

      const reps = findChildren(adapt, 'Representation');
      for (const rep of reps) {
        collectProtection(rep);
        const repBase = mergeBaseUrl(adaptBase, rep);
        const mimeType = (rep.attrs.mimeType || adaptMime).toLowerCase();
        const width = Number.parseInt(rep.attrs.width || adapt.attrs.width || '0', 10) || 0;
        const height = Number.parseInt(rep.attrs.height || adapt.attrs.height || '0', 10) || 0;
        const bandwidth = Number.parseInt(rep.attrs.bandwidth || '0', 10) || 0;
        const codecs = rep.attrs.codecs || adapt.attrs.codecs || '';

        const isVideo = contentType === 'video' || mimeType.startsWith('video/') || height > 0;
        const isAudio = contentType === 'audio' || mimeType.startsWith('audio/');
        const isSubtitle =
          contentType === 'text' ||
          mimeType.includes('vtt') ||
          mimeType.includes('ttml') ||
          mimeType.startsWith('text/');

        const { initUrl, segments } = buildTrackSegments({
          rep,
          adapt,
          baseUrl: repBase,
          periodDuration
        });

        const track = {
          id: rep.attrs.id || '',
          bandwidth,
          width,
          height,
          codecs,
          mimeType,
          lang,
          label: height ? `${height}p` : bandwidth ? `${Math.round(bandwidth / 1000)}kbps` : 'Track',
          initUrl,
          segments
        };

        if (isVideo) {
          videoTracks.push(track);
        } else if (isAudio) {
          audioTracks.push(track);
        } else if (isSubtitle) {
          subtitleTracks.push(track);
        }
      }
    }
  }

  videoTracks.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  audioTracks.sort((a, b) => b.bandwidth - a.bandwidth);

  return {
    duration,
    isLive,
    isDrm: drmSystems.size > 0,
    drmSystems: [...drmSystems],
    videoTracks,
    audioTracks,
    subtitleTracks
  };
}
