import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractDomain,
  sanitizeFilename,
  sanitizeSubdirectory,
  applyReplacements,
  matchNamingRule,
  applySmartNaming
} from '../src/shared/naming.js';

describe('Smart Naming engine', () => {
  it('extractDomain strips www and handles bare domains or invalid inputs', () => {
    assert.equal(extractDomain('https://www.example.com/watch?v=1'), 'example.com');
    assert.equal(extractDomain('sub.vimeo.com/123'), 'sub.vimeo.com');
    assert.equal(extractDomain(''), 'unknown');
    assert.equal(extractDomain(null), 'unknown');
  });

  it('sanitizeFilename removes illegal characters, handles Windows reserved names, and truncates safely', () => {
    assert.equal(sanitizeFilename('My: Video <Test>?/\\|*'), 'My Video Test');
    assert.equal(sanitizeFilename('...   '), 'video');
    assert.equal(sanitizeFilename('CON.mp4'), '_CON.mp4');
    assert.equal(sanitizeFilename('nul'), '_nul');

    const longName = `${'a'.repeat(100)}.mp4`;
    const truncated = sanitizeFilename(longName, 30);
    assert.equal(truncated.length, 30);
    assert.ok(truncated.endsWith('.mp4'));
  });

  it('sanitizeSubdirectory removes traversal segments and illegal chars', () => {
    assert.equal(sanitizeSubdirectory('../Videos\\2026: Clips/./test'), 'Videos/2026 Clips/test');
    assert.equal(sanitizeSubdirectory(''), '');
  });

  it('applyReplacements supports both array (string/regex) and plain object maps', () => {
    assert.equal(
      applyReplacements('Foo - Bar [Official]', [
        { from: ' [Official]', to: '', isRegex: false },
        { from: '\\s+-\\s+', to: '_', isRegex: true }
      ]),
      'Foo_Bar'
    );
    assert.equal(
      applyReplacements('a:b:c', { ':': '-' }),
      'a-b-c'
    );
  });

  it('matchNamingRule matches wildcard, domain, regex, and skips disabled rules', () => {
    const rules = [
      { id: '1', enabled: false, pattern: 'example.com', template: 'disabled' },
      { id: '2', enabled: true, pattern: '*.vimeo.com', template: 'vimeo_%title%' },
      { id: '3', enabled: true, pattern: 'youtube.com', template: 'yt_%title%' },
      { id: '4', enabled: true, pattern: '^https://cdn\\.test\\.org/live/', isRegex: true, template: 'live_%title%' }
    ];

    assert.equal(matchNamingRule(rules, 'https://example.com/v.mp4')?.id, undefined);
    assert.equal(matchNamingRule(rules, 'https://player.vimeo.com/video/1')?.id, '2');
    assert.equal(matchNamingRule(rules, 'https://www.youtube.com/watch?v=1')?.id, '3');
    assert.equal(matchNamingRule(rules, 'https://cdn.test.org/live/stream.m3u8')?.id, '4');
  });

  it('applySmartNaming renders all tokens, replacements, subdirectory, and default fallback', () => {
    const fixedDate = new Date(2026, 4, 9, 8, 5, 3); // 2026-05-09 08:05:03
    const settings = {
      smartNamingRules: [
        {
          enabled: true,
          pattern: 'example.com',
          template: '[%domain%] %title% (%quality%) %date%_%time%',
          subdirectory: 'Downloads/%domain%/%date%',
          maxLength: 120,
          replacements: [{ from: ' ', to: '_', isRegex: false }]
        }
      ]
    };

    const result = applySmartNaming(
      {
        title: 'Demo Clip',
        pageUrl: 'https://www.example.com/video/1',
        quality: '1080p',
        ext: '.mp4'
      },
      settings,
      fixedDate
    );

    assert.equal(result.filename, '[example.com]_Demo_Clip_(1080p)_2026-05-09_08-05-03.mp4');
    assert.equal(result.subdirectory, 'Downloads/example.com/2026-05-09');
    assert.equal(result.fullPath, 'Downloads/example.com/2026-05-09/[example.com]_Demo_Clip_(1080p)_2026-05-09_08-05-03.mp4');

    const fallback = applySmartNaming({ title: 'Plain Video', ext: 'webm' }, {}, fixedDate);
    assert.equal(fallback.filename, 'Plain Video.webm');
    assert.equal(fallback.fullPath, 'Plain Video.webm');
    assert.equal(fallback.matchedRule, null);
  });
});
