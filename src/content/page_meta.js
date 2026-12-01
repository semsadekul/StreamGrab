/**
 * Lightweight page metadata & media element inspector.
 * Executed on demand via chrome.scripting.executeScript to extract page title,
 * poster/thumbnail, <video>/<audio>/<source>/<track> elements, and DRM/EME indicators.
 */
(() => {
  function getMetaContent(selectors) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const val = el?.getAttribute('content')?.trim();
      if (val) return val;
    }
    return '';
  }

  function resolveUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    try {
      return new URL(raw, document.baseURI).href;
    } catch {
      return raw;
    }
  }

  function extractTitle() {
    const host = window.location.hostname.toLowerCase();
    const isYouTube = host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';

    if (isYouTube) {
      const ytHeading =
        document.querySelector('ytd-watch-metadata h1 yt-formatted-string')?.textContent?.trim() ||
        document.querySelector('#title h1 yt-formatted-string')?.textContent?.trim() ||
        document.querySelector('h1.ytd-watch-metadata')?.textContent?.trim() ||
        document.querySelector('ytd-reel-video-renderer[is-active] h2')?.textContent?.trim();
      if (ytHeading) return ytHeading;
    }

    const docTitle = (document.title || '')
      .replace(/^\(\d+\)\s+/, '')
      .replace(/\s+-\s+YouTube$/i, '')
      .trim();

    const metaTitle = getMetaContent([
      'meta[property="og:title"]',
      'meta[name="twitter:title"]',
      'meta[name="title"]'
    ]);

    if (metaTitle && metaTitle.toLowerCase() !== 'youtube') {
      return metaTitle;
    }
    if (docTitle && docTitle.toLowerCase() !== 'youtube') {
      return docTitle;
    }

    const h1 = document.querySelector('h1')?.textContent?.trim();
    return h1 || docTitle || metaTitle || '';
  }

  const title = extractTitle();

  let poster = getMetaContent([
    'meta[property="og:image"]',
    'meta[property="og:image:secure_url"]',
    'meta[name="twitter:image"]'
  ]);
  if (poster) poster = resolveUrl(poster);

  const host = window.location.hostname.toLowerCase();
  if ((host === 'youtube.com' || host.endsWith('.youtube.com')) && !poster) {
    const vid = new URLSearchParams(window.location.search).get('v');
    if (vid) {
      poster = `https://i.ytimg.com/vi/${encodeURIComponent(vid)}/hqdefault.jpg`;
    }
  }

  let isDrm = false;
  let duration = 0;
  const videos = [];
  const audios = [];

  const videoEls = Array.from(document.querySelectorAll('video'));
  for (const video of videoEls) {
    const hasMediaKeys = Boolean(video.mediaKeys);
    if (hasMediaKeys) isDrm = true;

    const videoDuration = Number.isFinite(video.duration) ? video.duration : 0;
    if (videoDuration > duration) duration = videoDuration;

    const videoPoster = video.poster ? resolveUrl(video.poster) : '';
    if (!poster && videoPoster) {
      poster = videoPoster;
    }

    const sources = [];
    if (video.currentSrc && !video.currentSrc.startsWith('blob:')) {
      sources.push({ src: video.currentSrc, type: '', label: '' });
    }
    if (video.src && !video.src.startsWith('blob:') && video.src !== video.currentSrc) {
      sources.push({ src: resolveUrl(video.src), type: '', label: '' });
    }
    for (const source of video.querySelectorAll('source')) {
      const src = source.getAttribute('src');
      if (!src || src.startsWith('blob:')) continue;
      sources.push({
        src: resolveUrl(src),
        type: source.getAttribute('type') || '',
        label: source.getAttribute('label') || source.getAttribute('data-quality') || ''
      });
    }

    const tracks = [];
    for (const track of video.querySelectorAll('track')) {
      const src = track.getAttribute('src');
      if (!src) continue;
      tracks.push({
        src: resolveUrl(src),
        url: resolveUrl(src),
        kind: track.getAttribute('kind') || 'subtitles',
        lang: track.getAttribute('srclang') || '',
        srclang: track.getAttribute('srclang') || '',
        label: track.getAttribute('label') || track.getAttribute('srclang') || 'Subtitles'
      });
    }

    videos.push({
      src: video.currentSrc || video.src || '',
      poster: videoPoster,
      duration: videoDuration,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      hasMediaKeys,
      sources,
      tracks
    });
  }

  const audioEls = Array.from(document.querySelectorAll('audio'));
  for (const audio of audioEls) {
    const hasMediaKeys = Boolean(audio.mediaKeys);
    if (hasMediaKeys) isDrm = true;

    const sources = [];
    if (audio.currentSrc && !audio.currentSrc.startsWith('blob:')) {
      sources.push({ src: audio.currentSrc, type: '' });
    }
    if (audio.src && !audio.src.startsWith('blob:') && audio.src !== audio.currentSrc) {
      sources.push({ src: resolveUrl(audio.src), type: '' });
    }
    for (const source of audio.querySelectorAll('source')) {
      const src = source.getAttribute('src');
      if (!src || src.startsWith('blob:')) continue;
      sources.push({
        src: resolveUrl(src),
        type: source.getAttribute('type') || ''
      });
    }

    audios.push({
      src: audio.currentSrc || audio.src || '',
      duration: Number.isFinite(audio.duration) ? audio.duration : 0,
      hasMediaKeys,
      sources
    });
  }

  return {
    title: title.trim(),
    pageUrl: window.location.href,
    poster,
    duration,
    isDrm,
    videos,
    audios
  };
})();
