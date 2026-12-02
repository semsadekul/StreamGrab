import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Mock chrome.* APIs before importing background modules
const sessionRulesStore = new Map();
const downloadCalls = [];
const runtimeMessages = [];
const notificationsCalls = [];
const storageData = {};

globalThis.chrome = {
  declarativeNetRequest: {
    updateSessionRules: async ({ addRules = [], removeRuleIds = [] } = {}) => {
      for (const id of removeRuleIds) sessionRulesStore.delete(id);
      for (const r of addRules) sessionRulesStore.set(r.id, r);
    }
  },
  downloads: {
    download: async (opts) => {
      const id = downloadCalls.length + 1;
      downloadCalls.push({ id, ...opts });
      return id;
    },
    cancel: async () => {},
    removeFile: async () => {},
    erase: async () => {},
    show: () => {}
  },
  offscreen: {
    createDocument: async () => {}
  },
  runtime: {
    getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
    sendMessage: async (msg) => {
      runtimeMessages.push(msg);
      return { ok: true };
    }
  },
  notifications: {
    create: async (...args) => {
      notificationsCalls.push(args);
    }
  },
  storage: {
    local: {
      get: async (key) => ({ [key]: storageData[key] }),
      set: async (obj) => Object.assign(storageData, obj)
    }
  }
};

const {
  HEADER_TTL_MS,
  extractReplayableHeaders,
  cacheRequestHeaders,
  getCachedHeaders,
  pruneExpiredHeaders,
  applyHeaderReplayRule,
  removeHeaderReplayRule
} = await import('../src/background/header_replay.js');

const {
  isGenericTitle,
  getCanonicalMediaKey,
  classifyMediaResponse,
  addDetectedMedia,
  enrichMediaItem,
  updateTabPageMeta,
  getTabMedia,
  clearTabMedia,
  findMediaById
} = await import('../src/background/sniffer.js');

const { DownloadQueue } = await import('../src/background/queue.js');
const { DOWNLOAD_STATUS, MEDIA_TYPE, MSG } = await import('../src/shared/protocol.js');

describe('Header Replay', () => {
  it('extracts replayable headers and enforces 600s TTL', () => {
    const headers = [
      { name: 'Referer', value: 'https://example.com/' },
      { name: 'Origin', value: 'https://example.com' },
      { name: 'X-Custom-Token', value: 'abc123' },
      { name: 'Accept', value: '*/*' }
    ];
    const extracted = extractReplayableHeaders(headers);
    assert.deepEqual(extracted, {
      Referer: 'https://example.com/',
      Origin: 'https://example.com',
      'X-Custom-Token': 'abc123'
    });

    const t0 = 1_000_000;
    cacheRequestHeaders('https://cdn.example.com/v.m3u8', headers, t0);
    assert.equal(getCachedHeaders('https://cdn.example.com/v.m3u8', t0 + 1000).Referer, 'https://example.com/');
    assert.deepEqual(getCachedHeaders('https://cdn.example.com/v.m3u8', t0 + HEADER_TTL_MS + 1), {});

    cacheRequestHeaders('https://cdn.example.com/old.mp4', headers, t0);
    const pruned = pruneExpiredHeaders(t0 + HEADER_TTL_MS + 10);
    assert.equal(pruned, 1);
  });

  it('registers and removes declarativeNetRequest session rules', async () => {
    const ruleId = await applyHeaderReplayRule('job_1', 'https://cdn.example.com/video.mp4', {
      Referer: 'https://example.com/'
    });
    assert.equal(typeof ruleId, 'number');
    assert.equal(sessionRulesStore.has(ruleId), true);

    await removeHeaderReplayRule('job_1');
    assert.equal(sessionRulesStore.has(ruleId), false);
  });
});

describe('Media Sniffer', () => {
  beforeEach(() => {
    clearTabMedia(42);
  });

  it('classifies HLS, DASH, and direct media while ignoring raw segments and tiny range probes', () => {
    const hls = classifyMediaResponse({
      url: 'https://cdn.example.com/master.m3u8',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Length', value: '4096' }]
    });
    assert.equal(hls?.mediaType, MEDIA_TYPE.HLS);
    assert.equal(hls?.size, null);

    const dash = classifyMediaResponse({
      url: 'https://cdn.example.com/manifest.mpd',
      statusCode: 200,
      responseHeaders: [{ name: 'Content-Length', value: '8192' }]
    });
    assert.equal(dash?.mediaType, MEDIA_TYPE.DASH);
    assert.equal(dash?.size, null);

    assert.equal(
      classifyMediaResponse({
        url: 'https://cdn.example.com/clip.mp4',
        statusCode: 206,
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }, { name: 'Content-Length', value: '100000' }]
      })?.size,
      100000
    );

    // Filter out non-googlevideo < 50 KB 206 range probes and range= URLs
    assert.equal(
      classifyMediaResponse({
        url: 'https://cdn.example.com/clip.mp4',
        statusCode: 206,
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }, { name: 'Content-Length', value: '8400' }]
      }),
      null
    );
    assert.equal(
      classifyMediaResponse({
        url: 'https://cdn.example.com/clip.mp4?range=0-4095',
        statusCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }, { name: 'Content-Length', value: '4096' }]
      }),
      null
    );

    // Keep googlevideo.com/videoplayback even with range= and extract clen + itag quality
    const gv = classifyMediaResponse({
      url: 'https://rr1---sn.googlevideo.com/videoplayback?id=abc&itag=137&clen=52428800&range=0-4095&rn=1',
      statusCode: 206,
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }, { name: 'Content-Length', value: '4096' }]
    });
    assert.equal(gv?.mediaType, MEDIA_TYPE.DIRECT);
    assert.equal(gv?.size, 52428800);
    assert.equal(gv?.quality, '1080p');
    assert.ok(!gv?.url?.includes('range='));

    // SABR/UMP requests (no itag) are not downloadable files
    assert.equal(classifyMediaResponse({ url: 'https://rr1---sn.googlevideo.com/videoplayback?id=abc&sabr=1&rn=3', statusCode: 200 }), null);
    assert.equal(classifyMediaResponse({ url: 'https://cdn.example.com/seg01.ts', statusCode: 200 }), null);
    assert.equal(classifyMediaResponse({ url: 'https://cdn.example.com/seg01.m4s', statusCode: 200 }), null);
    assert.equal(classifyMediaResponse({ url: 'https://cdn.example.com/fail.mp4', statusCode: 404 }), null);
  });

  it('deduplicates googlevideo.com/videoplayback by id + itag and replaces generic titles', () => {
    assert.equal(isGenericTitle('YouTube', 'youtube.com'), true);
    assert.equal(isGenericTitle('youtube.com', 'youtube.com'), true);
    assert.equal(isGenericTitle('Never Gonna Give You Up', 'youtube.com'), false);

    const k1 = getCanonicalMediaKey('https://rr1---sn.googlevideo.com/videoplayback?id=vid1&itag=137&range=0-100&rn=1');
    const k2 = getCanonicalMediaKey('https://rr2---sn.googlevideo.com/videoplayback?id=vid1&itag=137&range=101-200&rn=2');
    assert.equal(k1, k2);

    const first = addDetectedMedia(42, {
      url: 'https://rr1---sn.googlevideo.com/videoplayback?id=vid1&itag=137&rn=1',
      title: 'YouTube',
      mediaType: MEDIA_TYPE.DIRECT,
      ext: 'mp4',
      size: 120000,
      pageUrl: 'https://www.youtube.com/watch?v=vid1'
    });
    const second = addDetectedMedia(42, {
      url: 'https://rr2---sn.googlevideo.com/videoplayback?id=vid1&itag=137&rn=2',
      title: 'YouTube',
      mediaType: MEDIA_TYPE.DIRECT,
      ext: 'mp4',
      size: 240000,
      pageUrl: 'https://www.youtube.com/watch?v=vid1'
    });
    assert.equal(first.id, second.id);
    assert.equal(getTabMedia(42).length, 1);

    updateTabPageMeta(42, { title: 'Real YouTube Title', poster: 'https://i.ytimg.com/vi/vid1/hqdefault.jpg' });
    enrichMediaItem(42, second.url, {
      variants: [{ label: '1080p', height: 1080, url: second.url }],
      subtitles: [{ label: 'English', lang: 'en', url: 'https://example.com/en.vtt' }]
    });

    const items = getTabMedia(42);
    assert.equal(items[0].title, 'Real YouTube Title');
    assert.equal(items[0].variants.length, 1);
    assert.equal(items[0].subtitles.length, 1);
  });

  it('groups every YouTube stream of one video into a single card with a quality dropdown', () => {
    const tab = 77;
    const gv = (itag, extra = '') => `https://rr1---sn.googlevideo.com/videoplayback?id=vidX&itag=${itag}&clen=1000${extra}`;
    for (const itag of [134, 140, 137, 251]) {
      addDetectedMedia(tab, { ...classifyMediaResponse({ url: gv(itag, '&range=0-99'), statusCode: 206 }), url: gv(itag) });
    }
    let cards = getTabMedia(tab);
    assert.equal(cards.length, 1);
    const labels = cards[0].variants.map((v) => v.label);
    assert.deepEqual(labels.slice(0, 2), ['1080p', '360p']);
    assert.ok(labels.includes('Audio (m4a)') && labels.includes('Audio (opus)'));
    const v1080 = cards[0].variants.find((v) => v.label === '1080p');
    assert.equal(v1080.audioUrl, gv(140), 'video-only stream gets the m4a track');
    assert.equal(cards[0].url, gv(137), 'card defaults to the best video');

    // Player data arrives: the stand-alone card is absorbed, sniffed URLs win for the same itag.
    addDetectedMedia(tab, {
      dedupeKey: 'youtube:abc123',
      url: gv(18, '&player=1'),
      title: 'Real Title',
      mediaType: MEDIA_TYPE.DIRECT,
      variants: [
        { id: 'yt_18', label: '360p', url: gv(18, '&player=1') },
        { id: 'yt_137', label: '1080p', url: gv(137, '&player=1'), audioUrl: gv(140, '&player=1') }
      ]
    });
    cards = getTabMedia(tab);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].title, 'Real Title');
    const merged = cards[0].variants.find((v) => v.id === 'yt_137');
    assert.equal(merged.url, gv(137));
    assert.equal(merged.audioUrl, gv(140));
    assert.equal(cards[0].variants.find((v) => v.id === 'yt_18').audioUrl, undefined, 'progressive keeps its own audio');

    // A re-probe must not throw the sniffed streams away; later sniffs join the same card.
    addDetectedMedia(tab, {
      dedupeKey: 'youtube:abc123',
      url: gv(18, '&player=1'),
      mediaType: MEDIA_TYPE.DIRECT,
      variants: [{ id: 'yt_137', label: '1080p', url: gv(137, '&player=2') }]
    });
    addDetectedMedia(tab, { url: gv(136), mediaType: MEDIA_TYPE.DIRECT });
    cards = getTabMedia(tab);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].variants.find((v) => v.id === 'yt_137').url, gv(137));
    assert.ok(cards[0].variants.some((v) => v.id === 'yt_136'));
  });

  it('keeps DRM flags per item instead of applying page-level DRM to every stream', () => {
    const m1 = addDetectedMedia(42, {
      url: 'https://cdn.example.com/low.mp4',
      mediaType: MEDIA_TYPE.DIRECT,
      ext: 'mp4',
      size: 1000,
      pageUrl: 'https://example.com/watch',
      isDrm: true
    });
    const m2 = addDetectedMedia(42, {
      url: 'https://cdn.example.com/master.m3u8',
      mediaType: MEDIA_TYPE.HLS,
      ext: 'mp4',
      pageUrl: 'https://example.com/watch'
    });

    assert.ok(m1.id && m2.id);
    assert.ok(findMediaById(m2.id));

    updateTabPageMeta(42, {
      title: 'Awesome Stream',
      poster: 'https://example.com/poster.jpg',
      isDrm: true
    });

    const smart = getTabMedia(42, 'smart');
    assert.equal(smart.length, 2);
    assert.equal(smart[0].mediaType, MEDIA_TYPE.HLS);
    assert.equal(smart[0].title, 'Awesome Stream');
    // Page-level DRM must not leak onto a stream with no DRM evidence of its own.
    assert.equal(smart[0].isDrm, false);
    assert.equal(smart.find((m) => m.id === m1.id).isDrm, true);
  });
});

describe('DownloadQueue', () => {
  beforeEach(() => {
    downloadCalls.length = 0;
    runtimeMessages.length = 0;
  });

  it('enqueues direct download, enforces concurrency, and handles offscreen HLS jobs', async () => {
    const queue = new DownloadQueue({
      getSettings: () => ({ maxConcurrent: 1, smartNamingRules: [], notificationsEnabled: false })
    });

    const job1 = queue.enqueue({
      url: 'https://cdn.example.com/video1.mp4',
      title: 'First Video',
      mediaType: MEDIA_TYPE.DIRECT,
      ext: 'mp4'
    });

    // Wait a tick for _startDirectDownload async call
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(downloadCalls.length, 1);
    assert.equal(job1.status, DOWNLOAD_STATUS.DOWNLOADING);

    // Enqueue second job while maxConcurrent=1 -> remains QUEUED
    const job2 = queue.enqueue({
      url: 'https://cdn.example.com/master.m3u8',
      title: 'Second HLS',
      mediaType: MEDIA_TYPE.HLS,
      ext: 'mp4'
    });
    assert.equal(job2.status, DOWNLOAD_STATUS.QUEUED);

    // Complete job1 via chrome download change -> pumps job2 to offscreen
    await queue.handleDownloadChanged({ id: job1.chromeDownloadId, state: { current: 'complete' } });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(job1.status, DOWNLOAD_STATUS.COMPLETED);
    const startMsg = runtimeMessages.find((m) => m.type === MSG.OFFSCREEN_START_JOB);
    assert.ok(startMsg);
    assert.equal(startMsg.target, 'offscreen');
    assert.equal(startMsg.payload.jobId, job2.id);

    // Progress update
    queue.handleOffscreenProgress({ jobId: job2.id, progress: 0.5, stage: 'fetching', bytesReceived: 500, totalBytes: 1000 });
    assert.equal(job2.progress, 0.5);
    assert.equal(job2.status, DOWNLOAD_STATUS.FETCHING);

    // Cancel job2
    const cancelled = await queue.cancelDownload(job2.id);
    assert.equal(cancelled, true);
    assert.equal(job2.status, DOWNLOAD_STATUS.CANCELLED);
    assert.ok(runtimeMessages.some((m) => m.type === MSG.OFFSCREEN_CANCEL_JOB && m.payload.jobId === job2.id));
  });

  it('replays headers on direct downloads and retries a 403 through the worker', async () => {
    const queue = new DownloadQueue({
      getSettings: () => ({ maxConcurrent: 1, smartNamingRules: [], engine: 'browser' })
    });
    const job = queue.enqueue({
      url: 'https://cdn.example.com/hotlink.mp4',
      title: 'Hotlink',
      mediaType: MEDIA_TYPE.DIRECT,
      ext: 'mp4',
      headers: { Referer: 'https://example.com/watch' }
    });
    await tick();

    assert.equal(job.status, DOWNLOAD_STATUS.DOWNLOADING);
    const rule = [...sessionRulesStore.values()].find(
      (r) => r.condition?.requestDomains?.includes('cdn.example.com')
    );
    assert.ok(rule, 'direct download must register a header replay rule');
    assert.ok(rule.action.requestHeaders.some((h) => h.header === 'Referer'));

    await queue.handleDownloadChanged({
      id: job.chromeDownloadId,
      state: { current: 'interrupted' },
      error: { current: 'SERVER_FORBIDDEN' }
    });
    await tick();

    assert.equal(job.forceOffscreen, true);
    const startMsg = runtimeMessages.find((m) => m.type === MSG.OFFSCREEN_START_JOB);
    assert.ok(startMsg, '403 should retry through the offscreen worker');
    assert.equal(startMsg.payload.jobId, job.id);
    assert.equal(startMsg.payload.type, MEDIA_TYPE.DIRECT);
  });

  it('shows a readable message when a direct download is refused and cannot be retried', async () => {
    const queue = new DownloadQueue({
      getSettings: () => ({ maxConcurrent: 1, smartNamingRules: [], engine: 'browser' })
    });
    const job = queue.enqueue({
      url: 'https://cdn.example.com/no-headers.mp4',
      title: 'Refused',
      mediaType: MEDIA_TYPE.DIRECT,
      ext: 'mp4'
    });
    await tick();

    await queue.handleDownloadChanged({
      id: job.chromeDownloadId,
      state: { current: 'interrupted' },
      error: { current: 'SERVER_FORBIDDEN' }
    });

    assert.equal(job.status, DOWNLOAD_STATUS.ERROR);
    assert.match(job.error, /HTTP 403/);
    assert.match(job.error, /reload the page/i);
  });

  function fakeHost(info) {
    const posts = [];
    return { posts, connect: async () => info, post: async (msg) => (posts.push(msg), Boolean(info)) };
  }
  const tick = () => new Promise((r) => setTimeout(r, 10));

  it('auto engine sends jobs to the local engine and completes them from its messages', async () => {
    const host = fakeHost({ version: '1.0.0', ffmpeg: true, defaultDir: 'C:/Downloads' });
    const completed = [];
    const queue = new DownloadQueue({
      host,
      getSettings: () => ({ smartNamingRules: [], engine: 'auto', hostOutputDir: 'D:/Videos', hostConnections: 12 }),
      onComplete: (job) => completed.push(job)
    });
    const job = queue.enqueue({
      url: 'https://rr1.googlevideo.com/videoplayback?itag=137',
      audioUrl: 'https://rr1.googlevideo.com/videoplayback?itag=140',
      title: 'Clip',
      mediaType: MEDIA_TYPE.DIRECT,
      ext: 'mp4',
      headers: { Cookie: 'a=1' }
    });
    await tick();

    assert.equal(downloadCalls.length, 0, 'browser download must not start');
    const start = host.posts.find((m) => m.type === 'start');
    assert.equal(start.job.jobId, job.id);
    assert.equal(start.job.audioUrl, 'https://rr1.googlevideo.com/videoplayback?itag=140');
    assert.equal(start.job.outputDir, 'D:/Videos');
    assert.equal(start.job.relPath, job.fullPath);
    assert.equal(start.job.connections, 12);
    assert.deepEqual(start.job.headers, { Cookie: 'a=1' });

    await queue.handleHostMessage({ type: 'progress', jobId: job.id, progress: 0.4, stage: 'fetching' });
    assert.equal(job.progress, 0.4);
    await queue.handleHostMessage({ type: 'complete', jobId: job.id, path: 'D:\\Videos\\Clip (1).mp4', size: 42 });
    assert.equal(job.status, DOWNLOAD_STATUS.COMPLETED);
    assert.equal(job.filename, 'Clip (1).mp4');
    assert.equal(completed.length, 1);

    await queue.openDownloadFolder(job.id);
    assert.deepEqual(host.posts.at(-1), { type: 'reveal', path: 'D:\\Videos\\Clip (1).mp4' });
  });

  it('auto engine falls back to the browser when the local engine is missing', async () => {
    const queue = new DownloadQueue({ host: fakeHost(null), getSettings: () => ({ smartNamingRules: [], engine: 'auto' }) });
    const job = queue.enqueue({ url: 'https://cdn.example.com/a.mp4', title: 'A', mediaType: MEDIA_TYPE.DIRECT, ext: 'mp4' });
    await tick();
    assert.equal(downloadCalls.length, 1);
    assert.equal(job.engine, undefined);
  });

  it('host-only engine fails clearly when ffmpeg is missing for HLS', async () => {
    const host = fakeHost({ version: '1.0.0', ffmpeg: false });
    const queue = new DownloadQueue({ host, getSettings: () => ({ smartNamingRules: [], engine: 'host' }) });
    const job = queue.enqueue({ url: 'https://cdn.example.com/m.m3u8', title: 'H', mediaType: MEDIA_TYPE.HLS, ext: 'mp4' });
    await tick();
    assert.equal(job.status, DOWNLOAD_STATUS.ERROR);
    assert.match(job.error, /ffmpeg/);
    assert.equal(host.posts.length, 0);
  });

  it('a cancelled host job stays cancelled when the engine echoes an error', async () => {
    const host = fakeHost({ version: '1.0.0', ffmpeg: true });
    const queue = new DownloadQueue({ host, getSettings: () => ({ smartNamingRules: [], engine: 'host' }) });
    const job = queue.enqueue({ url: 'https://cdn.example.com/m.m3u8', title: 'H', mediaType: MEDIA_TYPE.HLS, ext: 'mp4' });
    await tick();
    await queue.cancelDownload(job.id);
    assert.deepEqual(host.posts.at(-1), { type: 'cancel', jobId: job.id });
    await queue.handleHostMessage({ type: 'error', jobId: job.id, error: 'Download cancelled' });
    assert.equal(job.status, DOWNLOAD_STATUS.CANCELLED);
  });

  it('engine disconnect fails only its active jobs', async () => {
    const host = fakeHost({ version: '1.0.0', ffmpeg: true });
    const queue = new DownloadQueue({ host, getSettings: () => ({ smartNamingRules: [], engine: 'host' }) });
    const job = queue.enqueue({ url: 'https://cdn.example.com/m.m3u8', title: 'H', mediaType: MEDIA_TYPE.HLS, ext: 'mp4' });
    await tick();
    await queue.handleHostDisconnect();
    assert.equal(job.status, DOWNLOAD_STATUS.ERROR);
    assert.match(job.error, /stopped/);
  });
});
