import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseM3u8, parseAttributes, resolveUrl } from '../src/worker/m3u8_parser.js';

describe('HLS .m3u8 parser', () => {
  it('resolveUrl resolves relative, root-relative, and absolute URIs', () => {
    assert.equal(
      resolveUrl('seg_01.ts', 'https://cdn.example.com/hls/720p/index.m3u8'),
      'https://cdn.example.com/hls/720p/seg_01.ts'
    );
    assert.equal(
      resolveUrl('/keys/k.bin', 'https://cdn.example.com/hls/720p/index.m3u8'),
      'https://cdn.example.com/keys/k.bin'
    );
    assert.equal(
      resolveUrl('https://other.example.com/a.ts', 'https://cdn.example.com/index.m3u8'),
      'https://other.example.com/a.ts'
    );
  });

  it('parseAttributes parses quoted and unquoted attributes', () => {
    const attrs = parseAttributes('BANDWIDTH=2500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"');
    assert.equal(attrs.BANDWIDTH, '2500000');
    assert.equal(attrs.RESOLUTION, '1920x1080');
    assert.equal(attrs.CODECS, 'avc1.640028,mp4a.40.2');
    assert.equal(attrs.AUDIO, 'aud');
  });

  it('parses master playlist variants, audio tracks, and subtitles sorted by resolution', () => {
    const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English CC",LANGUAGE="en",URI="subs/en.vtt.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,AUDIO="aud",SUBTITLES="subs"
480p/prog.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=60,AUDIO="aud",SUBTITLES="subs"
1080p/prog.m3u8
`;
    const parsed = parseM3u8(master, 'https://cdn.example.com/master.m3u8');
    assert.equal(parsed.type, 'master');
    assert.equal(parsed.variants.length, 2);
    assert.equal(parsed.variants[0].height, 1080);
    assert.equal(parsed.variants[0].label, '1080p');
    assert.equal(parsed.variants[0].frameRate, 60);
    assert.equal(parsed.variants[0].uri, 'https://cdn.example.com/1080p/prog.m3u8');
    assert.equal(parsed.variants[1].height, 480);

    assert.equal(parsed.audioTracks.length, 1);
    assert.equal(parsed.audioTracks[0].uri, 'https://cdn.example.com/audio/en.m3u8');
    assert.equal(parsed.subtitleTracks.length, 1);
    assert.equal(parsed.subtitleTracks[0].uri, 'https://cdn.example.com/subs/en.vtt.m3u8');
  });

  it('parses media playlist with AES-128 key, EXT-X-MAP, and BYTERANGE', () => {
    const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/key1",IV=0x0000000000000000000000000000000a
#EXTINF:5.5,
#EXT-X-BYTERANGE:1000@720
seg10.m4s
#EXT-X-KEY:METHOD=NONE
#EXTINF:4.5,
seg11.m4s
#EXT-X-ENDLIST
`;
    const parsed = parseM3u8(media, 'https://cdn.example.com/vod/index.m3u8');
    assert.equal(parsed.type, 'media');
    assert.equal(parsed.targetDuration, 6);
    assert.equal(parsed.mediaSequence, 10);
    assert.equal(parsed.endList, true);
    assert.equal(parsed.totalDuration, 10);
    assert.equal(parsed.segments.length, 2);

    const s0 = parsed.segments[0];
    assert.equal(s0.index, 10);
    assert.equal(s0.uri, 'https://cdn.example.com/vod/seg10.m4s');
    assert.equal(s0.key?.method, 'AES-128');
    assert.equal(s0.key?.uri, 'https://keys.example.com/key1');
    assert.equal(s0.map?.uri, 'https://cdn.example.com/vod/init.mp4');
    assert.deepEqual(s0.byteRange, { length: 1000, offset: 720 });

    const s1 = parsed.segments[1];
    assert.equal(s1.index, 11);
    assert.equal(s1.key, null);
    assert.equal(parsed.isDrm, false);
  });

  it('detects DRM key formats but treats plain AES-128 as not DRM', () => {
    const drm = parseM3u8(
      `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXTINF:6,
seg0.ts
#EXT-X-ENDLIST`,
      'https://cdn.example.com/media.m3u8'
    );
    assert.equal(drm.isDrm, true);
    assert.deepEqual(drm.drmSystems, ['FairPlay']);
  });

  it('detects Widevine EXT-X-SESSION-KEY in a master playlist', () => {
    const master = `#EXTM3U
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720
720p.m3u8`;
    const parsed = parseM3u8(master, 'https://cdn.example.com/master.m3u8');
    assert.equal(parsed.isDrm, true);
    assert.deepEqual(parsed.drmSystems, ['Widevine']);
  });
});
