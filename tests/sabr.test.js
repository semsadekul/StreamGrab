import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VideoPlaybackAbrRequest } from '../src/lib/googlevideo.js';
import {
  buildSabrJobSpec,
  buildSabrVariants,
  findSabrSession,
  parseSabrCapture,
  rememberSabrSession
} from '../src/background/sabr.js';
import { createBoxSplitter, boxType, concatUint8Arrays } from '../src/worker/remuxer.js';

const toB64 = (bytes) => Buffer.from(bytes).toString('base64');
const SABR_URL = 'https://rr3---sn-abc.googlevideo.com/videoplayback?id=o-ABC&sabr=1&n=transformed';

function box(type, payloadLen) {
  const out = new Uint8Array(8 + payloadLen);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  return out;
}

// Shapes taken from a YouTube player response (URLs stripped, as SABR formats arrive).
const FORMATS = [
  { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', qualityLabel: '1080p', width: 1920, height: 1080, contentLength: '50000000', bitrate: 4000000, lastModified: '1', approxDurationMs: '60000' },
  { itag: 399, mimeType: 'video/mp4; codecs="av01.0.08M.08"', qualityLabel: '1080p', width: 1920, height: 1080, contentLength: '30000000', bitrate: 2000000, lastModified: '1', approxDurationMs: '60000' },
  { itag: 400, mimeType: 'video/mp4; codecs="av01.0.12M.08"', qualityLabel: '1440p', width: 2560, height: 1440, contentLength: '80000000', bitrate: 6000000, lastModified: '1', approxDurationMs: '60000' },
  { itag: 248, mimeType: 'video/webm; codecs="vp9"', qualityLabel: '1080p', width: 1920, height: 1080, contentLength: '40000000', bitrate: 3000000, lastModified: '1', approxDurationMs: '60000' },
  { itag: 134, mimeType: 'video/mp4; codecs="avc1.4d401e"', qualityLabel: '360p', width: 640, height: 360, contentLength: '9000000', bitrate: 700000, lastModified: '1', approxDurationMs: '60000' },
  { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', audioQuality: 'AUDIO_QUALITY_MEDIUM', contentLength: '1000000', bitrate: 130000, lastModified: '1', approxDurationMs: '60000' },
  { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', audioQuality: 'AUDIO_QUALITY_LOW', contentLength: '400000', bitrate: 50000, lastModified: '1', approxDurationMs: '60000' },
  { itag: 251, mimeType: 'audio/webm; codecs="opus"', audioQuality: 'AUDIO_QUALITY_MEDIUM', contentLength: '900000', bitrate: 140000, lastModified: '1', approxDurationMs: '60000' }
];

describe('YouTube SABR', () => {
  it('turns a copied player request into a session (token, client info, config)', () => {
    const body = VideoPlaybackAbrRequest.encode({
      initializationFormatIds: [], bufferedRanges: [], selectedAudioFormatIds: [], selectedVideoFormatIds: [],
      selectedCaptionFormatIds: [], ssapPlaybackInfos: [], field1000: [],
      videoPlaybackUstreamerConfig: new Uint8Array([9, 8, 7]),
      streamerContext: {
        clientInfo: { clientName: 1, clientVersion: '2.20261201', osName: 'Windows' },
        poToken: new Uint8Array([1, 2, 3, 4]),
        sabrContexts: [], unsentSabrContexts: []
      }
    }).finish();

    const session = parseSabrCapture(SABR_URL, toB64(body), 1000);
    assert.deepEqual(session, {
      url: SABR_URL,
      abrId: 'o-ABC',
      poToken: toB64([1, 2, 3, 4]),
      clientInfo: { clientName: 1, clientVersion: '2.20261201', osName: 'Windows' },
      ustreamerConfig: toB64([9, 8, 7]),
      capturedAt: 1000
    });

    assert.equal(parseSabrCapture('https://evil.example.com/videoplayback?x', toB64(body)), null, 'only googlevideo');
    assert.equal(parseSabrCapture(SABR_URL, 'not base64 protobuf!!'), null);
    const noToken = VideoPlaybackAbrRequest.encode({ initializationFormatIds: [], bufferedRanges: [], selectedAudioFormatIds: [], selectedVideoFormatIds: [], selectedCaptionFormatIds: [], ssapPlaybackInfos: [], field1000: [] }).finish();
    assert.equal(parseSabrCapture(SABR_URL, toB64(noToken)), null, 'no token, nothing to reuse');
  });

  it('lists MP4 qualities (H.264 first, AV1 when it is the only MP4) plus the best AAC audio', () => {
    const variants = buildSabrVariants(FORMATS, new Set(['360p']));
    assert.deepEqual(variants.map((v) => [v.label, v.itag, v.audioItag]), [
      ['1440p', 400, 140],
      ['1080p', 137, 140],
      ['Audio (m4a)', 140, 140]
    ]);
    assert.equal(variants[1].size, 51000000, 'video + audio size');
    assert.equal(variants[2].mode, 'audio_mp3');
    assert.ok(variants.every((v) => v.mediaType === 'sabr'));
    assert.deepEqual(buildSabrVariants(FORMATS.filter((f) => !f.mimeType.startsWith('audio/mp4'))), [], 'no AAC audio, nothing to merge');
  });

  it('builds a job from the session that matches the video, and refuses without one', () => {
    const item = { sabrConfig: { videoId: 'vid', abrId: 'o-ABC', ustreamerConfig: 'cfg', formats: FORMATS } };
    const variant = buildSabrVariants(FORMATS)[0];
    assert.throws(() => buildSabrJobSpec(99, item, variant), /Play the video/);

    rememberSabrSession(99, { url: SABR_URL, abrId: 'o-ABC', poToken: 'tok', clientInfo: { clientName: 1 }, ustreamerConfig: '' });
    rememberSabrSession(99, { url: 'https://x.googlevideo.com/videoplayback?id=o-AD', abrId: 'o-AD', poToken: 'adtok', clientInfo: {}, ustreamerConfig: '' });
    assert.equal(findSabrSession(99, 'o-ABC').poToken, 'tok', 'ad stream does not replace the video session');

    const spec = buildSabrJobSpec(99, item, variant);
    assert.equal(spec.url, SABR_URL, 'uses the URL the player actually requested');
    assert.equal(spec.ustreamerConfig, 'cfg', 'falls back to the player-response config');
    assert.equal(spec.videoItag, 400);
    assert.equal(buildSabrJobSpec(99, item, buildSabrVariants(FORMATS).at(-1)).videoItag, null, 'audio-only');
  });

  it('splits a streamed fMP4 into whole boxes across arbitrary chunk boundaries', () => {
    const big = box('mdat', 0);
    const large = new Uint8Array(16 + 5); // 64-bit size header
    const dv = new DataView(large.buffer);
    dv.setUint32(0, 1);
    large.set([0x6d, 0x64, 0x61, 0x74], 4);
    dv.setUint32(12, large.length);
    const boxes = [box('ftyp', 4), box('moov', 20), box('moof', 30), box('mdat', 1000), big, large];
    const stream = concatUint8Arrays(boxes);

    for (const step of [1, 7, 64, stream.length]) {
      const splitter = createBoxSplitter();
      const out = [];
      for (let i = 0; i < stream.length; i += step) out.push(...splitter.push(stream.subarray(i, i + step)));
      out.push(...splitter.end());
      assert.deepEqual(out.map(boxType), ['ftyp', 'moov', 'moof', 'mdat', 'mdat', 'mdat'], `chunk size ${step}`);
      assert.deepEqual(concatUint8Arrays(out), stream);
    }
  });
});
