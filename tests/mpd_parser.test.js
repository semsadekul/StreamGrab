import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseXml, parseIsoDuration, parseMpd } from '../src/worker/mpd_parser.js';

describe('DASH .mpd parser', () => {
  it('parseIsoDuration parses ISO-8601 durations', () => {
    assert.equal(parseIsoDuration('PT1H2M3.5S'), 3723.5);
    assert.equal(parseIsoDuration('PT45S'), 45);
    assert.equal(parseIsoDuration(''), 0);
  });

  it('parseXml parses nested XML nodes and attributes', () => {
    const doc = parseXml('<MPD type="static"><Period id="p0"><BaseURL>media/</BaseURL></Period></MPD>');
    assert.equal(doc.tag, 'MPD');
    assert.equal(doc.attrs.type, 'static');
    assert.equal(doc.children[0].tag, 'Period');
    assert.equal(doc.children[0].children[0].text, 'media/');
  });

  it('parseMpd handles SegmentTemplate + SegmentTimeline for video and audio', () => {
    const mpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <Period id="0">
    <BaseURL>https://cdn.example.com/dash/</BaseURL>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Time$.m4s">
        <SegmentTimeline>
          <S t="0" d="4000" r="2"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v720" width="1280" height="720" bandwidth="2500000" codecs="avc1.4d401f"/>
      <Representation id="v1080" width="1920" height="1080" bandwidth="5000000" codecs="avc1.640028"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <SegmentTemplate timescale="1000" startNumber="1" duration="4000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number$.m4s"/>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseMpd(mpd, 'https://cdn.example.com/dash/manifest.mpd');
    assert.equal(parsed.duration, 12);
    assert.equal(parsed.isLive, false);
    assert.equal(parsed.videoTracks.length, 2);
    assert.equal(parsed.videoTracks[0].id, 'v1080');
    assert.equal(parsed.videoTracks[0].label, '1080p');
    assert.equal(parsed.videoTracks[0].initUrl, 'https://cdn.example.com/dash/v1080/init.mp4');
    assert.equal(parsed.videoTracks[0].segments.length, 3);
    assert.deepEqual(
      parsed.videoTracks[0].segments.map((s) => s.url),
      [
        'https://cdn.example.com/dash/v1080/seg-0.m4s',
        'https://cdn.example.com/dash/v1080/seg-4000.m4s',
        'https://cdn.example.com/dash/v1080/seg-8000.m4s'
      ]
    );

    assert.equal(parsed.audioTracks.length, 1);
    assert.equal(parsed.audioTracks[0].lang, 'en');
    assert.equal(parsed.audioTracks[0].segments.length, 3);
    assert.equal(parsed.audioTracks[0].segments[0].url, 'https://cdn.example.com/dash/a128/seg-1.m4s');
  });

  it('parseMpd handles SegmentList', () => {
    const mpd = `<MPD type="static" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="1" width="640" height="360" bandwidth="600000">
        <SegmentList>
          <Initialization sourceURL="init.mp4"/>
          <SegmentURL media="chunk1.m4s"/>
          <SegmentURL media="chunk2.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const parsed = parseMpd(mpd, 'https://example.com/video/stream.mpd');
    assert.equal(parsed.videoTracks.length, 1);
    assert.equal(parsed.videoTracks[0].initUrl, 'https://example.com/video/init.mp4');
    assert.deepEqual(
      parsed.videoTracks[0].segments.map((s) => s.url),
      [
        'https://example.com/video/chunk1.m4s',
        'https://example.com/video/chunk2.m4s'
      ]
    );
  });

  it('detects DRM ContentProtection schemes', () => {
    const mpd = `<MPD type="static" mediaPresentationDuration="PT6S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="v1" width="1280" height="720" bandwidth="2000000">
        <SegmentTemplate media="seg-$Number$.m4s" initialization="init.mp4" duration="2" timescale="1" startNumber="1"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const parsed = parseMpd(mpd, 'https://cdn.example.com/manifest.mpd');
    assert.equal(parsed.isDrm, true);
    assert.deepEqual(parsed.drmSystems, ['Widevine']);
  });
});
