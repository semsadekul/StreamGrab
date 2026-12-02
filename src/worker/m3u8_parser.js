/**
 * Pure-JS HLS (.m3u8) Master & Media Playlist Parser.
 * Runs in Web Workers with zero DOM dependencies.
 */

export function resolveUrl(uri, baseUrl) {
  if (!uri) return '';
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

/**
 * Parses comma-separated HLS attribute lists like:
 * BANDWIDTH=1280000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
 */
export function parseAttributes(attrStr) {
  const attrs = {};
  if (!attrStr) return attrs;
  let i = 0;
  const len = attrStr.length;

  while (i < len) {
    while (i < len && (attrStr[i] === ' ' || attrStr[i] === ',')) i++;
    if (i >= len) break;

    const eqIdx = attrStr.indexOf('=', i);
    if (eqIdx === -1) break;

    const key = attrStr.slice(i, eqIdx).trim().toUpperCase();
    i = eqIdx + 1;

    let value = '';
    if (i < len && attrStr[i] === '"') {
      i++;
      const endQuote = attrStr.indexOf('"', i);
      if (endQuote === -1) {
        value = attrStr.slice(i);
        i = len;
      } else {
        value = attrStr.slice(i, endQuote);
        i = endQuote + 1;
      }
    } else {
      const commaIdx = attrStr.indexOf(',', i);
      if (commaIdx === -1) {
        value = attrStr.slice(i).trim();
        i = len;
      } else {
        value = attrStr.slice(i, commaIdx).trim();
        i = commaIdx + 1;
      }
    }

    attrs[key] = value;
  }
  return attrs;
}

const DRM_KEYFORMATS = new Map([
  ['urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', 'Widevine'],
  ['com.widevine.alpha', 'Widevine'],
  ['urn:uuid:9a04f079-9840-4286-ab92-e4be65d8f9e3', 'PlayReady'],
  ['com.microsoft.playready', 'PlayReady'],
  ['urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2', 'FairPlay'],
  ['com.apple.streamingkeydelivery', 'FairPlay'],
  ['urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e', 'ClearKey'],
  ['org.w3.clearkey', 'ClearKey']
]);

/**
 * Maps an HLS KEYFORMAT to a DRM system name.
 * The default "identity" format means the key is served directly in the playlist
 * (plain AES-128), which is not DRM.
 */
export function drmSystemForKeyFormat(keyFormat) {
  const normalized = String(keyFormat || 'identity').trim().toLowerCase();
  if (normalized === '' || normalized === 'identity') return '';
  return DRM_KEYFORMATS.get(normalized) || 'DRM';
}

function parseByteRange(raw, prevEndOffset = 0) {
  if (!raw) return null;
  const parts = raw.split('@');
  const length = Number.parseInt(parts[0], 10);
  if (!Number.isFinite(length) || length <= 0) return null;
  const offset = parts.length > 1 ? Number.parseInt(parts[1], 10) : prevEndOffset;
  return { length, offset: Number.isFinite(offset) ? offset : 0 };
}

function parseResolution(resStr) {
  if (!resStr) return { width: 0, height: 0, label: '' };
  const m = /^(\d+)x(\d+)$/i.exec(resStr.trim());
  if (!m) return { width: 0, height: 0, label: resStr };
  const width = Number.parseInt(m[1], 10);
  const height = Number.parseInt(m[2], 10);
  return { width, height, label: `${height}p` };
}

/**
 * Parses an HLS playlist string (master or media) into a structured object.
 * @param {string} text
 * @param {string} baseUrl
 */
export function parseM3u8(text, baseUrl = '') {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const isMaster = lines.some(
    (l) => l.startsWith('#EXT-X-STREAM-INF:') || l.startsWith('#EXT-X-I-FRAME-STREAM-INF:')
  );

  if (isMaster) {
    return parseMasterPlaylist(lines, baseUrl);
  }
  return parseMediaPlaylist(lines, baseUrl);
}

function parseMasterPlaylist(lines, baseUrl) {
  const variants = [];
  const audioTracks = [];
  const subtitleTracks = [];
  const drmSystems = new Set();
  let pendingStreamInf = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-SESSION-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      const system = drmSystemForKeyFormat(attrs.KEYFORMAT);
      if (method !== 'NONE' && system) drmSystems.add(system);
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const mediaType = (attrs.TYPE || '').toUpperCase();
      const track = {
        type: mediaType,
        groupId: attrs['GROUP-ID'] || '',
        name: attrs.NAME || attrs.LANGUAGE || 'Track',
        language: attrs.LANGUAGE || '',
        uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
        isDefault: attrs.DEFAULT === 'YES',
        autoselect: attrs.AUTOSELECT === 'YES',
        channels: attrs.CHANNELS || ''
      };
      if (mediaType === 'AUDIO') {
        audioTracks.push(track);
      } else if (mediaType === 'SUBTITLES') {
        subtitleTracks.push(track);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingStreamInf = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    if (pendingStreamInf) {
      const bandwidth = Number.parseInt(pendingStreamInf.BANDWIDTH || '0', 10) || 0;
      const averageBandwidth = Number.parseInt(pendingStreamInf['AVERAGE-BANDWIDTH'] || '0', 10) || 0;
      const res = parseResolution(pendingStreamInf.RESOLUTION);
      const frameRate = Number.parseFloat(pendingStreamInf['FRAME-RATE'] || '0') || 0;
      variants.push({
        uri: resolveUrl(line, baseUrl),
        bandwidth,
        averageBandwidth,
        resolution: pendingStreamInf.RESOLUTION || '',
        width: res.width,
        height: res.height,
        label: res.label || (bandwidth ? `${Math.round(bandwidth / 1000)}kbps` : 'Stream'),
        codecs: pendingStreamInf.CODECS || '',
        frameRate,
        audioGroup: pendingStreamInf.AUDIO || '',
        subtitleGroup: pendingStreamInf.SUBTITLES || ''
      });
      pendingStreamInf = null;
    }
  }

  variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

  return {
    type: 'master',
    baseUrl,
    variants,
    audioTracks,
    subtitleTracks,
    isDrm: drmSystems.size > 0,
    drmSystems: [...drmSystems]
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  let targetDuration = 0;
  let mediaSequence = 0;
  let playlistType = '';
  let endList = false;
  let totalDuration = 0;

  let currentKey = null;
  let currentMap = null;
  let pendingDuration = 0;
  let pendingTitle = '';
  let pendingByteRange = null;
  let pendingDiscontinuity = false;
  let lastByteRangeEnd = 0;
  const drmSystems = new Set();

  const segments = [];

  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number.parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number.parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase();
      continue;
    }
    if (line === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }
    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true;
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method === 'NONE') {
        currentKey = null;
      } else {
        currentKey = {
          method,
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
          iv: attrs.IV || null,
          keyFormat: attrs.KEYFORMAT || 'identity'
        };
        const system = drmSystemForKeyFormat(attrs.KEYFORMAT);
        if (system) drmSystems.add(system);
      }
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      currentMap = {
        uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
        byteRange: parseByteRange(attrs.BYTERANGE, 0)
      };
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastByteRangeEnd);
      if (pendingByteRange) {
        lastByteRangeEnd = pendingByteRange.offset + pendingByteRange.length;
      }
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const rest = line.slice('#EXTINF:'.length);
      const commaIdx = rest.indexOf(',');
      if (commaIdx === -1) {
        pendingDuration = Number.parseFloat(rest) || 0;
        pendingTitle = '';
      } else {
        pendingDuration = Number.parseFloat(rest.slice(0, commaIdx)) || 0;
        pendingTitle = rest.slice(commaIdx + 1).trim();
      }
      continue;
    }
    if (line.startsWith('#')) {
      continue;
    }

    const segIndex = mediaSequence + segments.length;
    totalDuration += pendingDuration;
    segments.push({
      index: segIndex,
      uri: resolveUrl(line, baseUrl),
      duration: pendingDuration,
      title: pendingTitle,
      byteRange: pendingByteRange,
      key: currentKey ? { ...currentKey } : null,
      map: currentMap ? { ...currentMap } : null,
      discontinuity: pendingDiscontinuity
    });

    pendingDuration = 0;
    pendingTitle = '';
    pendingByteRange = null;
    pendingDiscontinuity = false;
  }

  return {
    type: 'media',
    baseUrl,
    targetDuration,
    mediaSequence,
    playlistType,
    endList,
    isLive: !endList && playlistType !== 'VOD',
    map: currentMap,
    totalDuration,
    isDrm: drmSystems.size > 0,
    drmSystems: [...drmSystems],
    segments
  };
}
