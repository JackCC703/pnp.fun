import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_UPSTREAM_SURFACE,
  bughuntSurfaceMarkup,
  normalizeUpstreamSurface,
  parseEthlibSoundness,
  parseLeanVmLimitations,
  surfaceGridSvg,
  surfaceMetrics,
} from '../public/open/upstream-surface.mjs';
import {fetchUpstreamSurface} from '../scripts/sync-upstreams.mjs';

test('parseEthlibSoundness extracts pq row and rejects invalid tables', () => {
  const md = `
<!-- generated: proof-coverage -->
| Fork | Rules touched | Rules characterized |
| --- | ---: | ---: |
| heze | 1200 | 300 |
| pq | 1,820 | 181 |
`;
  assert.deepEqual(parseEthlibSoundness(md), {fork: 'pq', touched: 1820, characterized: 181});
  assert.equal(parseEthlibSoundness('| pq | 100 | 150 |'), null);
  assert.equal(parseEthlibSoundness('| pq | 0 | 0 |'), null);
  assert.equal(parseEthlibSoundness('no table here'), null);
});

test('parseLeanVmLimitations counts top-level bullets under ## The rest only', () => {
  const md = `
## Intro
- ignored intro bullet

## The rest
- Item 1
  - nested sub-bullet ignored
- Item 2
- Item 3

## Appendix
- ignored appendix bullet
`;
  assert.equal(parseLeanVmLimitations(md), 3);
  assert.equal(parseLeanVmLimitations('## Other\n- a\n'), null);
});

test('surfaceMetrics and 25x4 SVG grid math stay exact and bounded', () => {
  const m = surfaceMetrics({
    checkedAt: '2026-12-17T23:30:00Z',
    ethlib: {fork: 'pq', touched: 1820, characterized: 181},
    leanvm: {commits7d: 64, openLimitations: 8},
  });
  assert.equal(m.open, 1639);
  assert.equal(m.openPct, 90);
  assert.equal(m.settledCells, 10);
  assert.equal(m.openCells, 90);

  const svg = surfaceGridSvg(m.settledCells);
  assert.equal((svg.match(/class="bs-cell-settled"/g) || []).length, 10);
  assert.equal((svg.match(/class="bs-cell-open"/g) || []).length, 90);

  const html = bughuntSurfaceMarkup(DEFAULT_UPSTREAM_SURFACE);
  assert.ok(html.includes('data-bughunt-surface'));
  assert.ok(html.includes('EthLib pq consensus rules'));
  assert.ok(html.includes('1,639 of 1,820 uncharacterized (90%)'));
  assert.ok(html.includes('64 commits (7d)'));
  assert.ok(html.includes('8 open limitations'));
});

test('fetchUpstreamSurface updates live values and falls back gracefully on errors', async () => {
  const okFetch = async url => {
    if (url.includes('SOUNDNESS.md')) {
      return {ok: true, status: 200, text: async () => '| pq | 1900 | 380 |'};
    }
    if (url.includes('LIMITATIONS.md')) {
      return {ok: true, status: 200, text: async () => '## The rest\n- A\n- B\n- C\n- D\n- E\n- F\n'};
    }
    if (url.includes('page=1')) {
      return {ok: true, status: 200, json: async () => Array.from({length: 42}, (_, i) => ({sha: String(i)}))};
    }
    return {ok: false, status: 404, text: async () => ''};
  };
  const live = await fetchUpstreamSurface({fetchImpl: okFetch, now: new Date('2026-12-18T00:00:00Z')});
  assert.equal(live.warnings.length, 0);
  assert.deepEqual(live.upstreamSurface.ethlib, {fork: 'pq', touched: 1900, characterized: 380});
  assert.deepEqual(live.upstreamSurface.leanvm, {commits7d: 42, openLimitations: 6});

  const failingFetch = async () => { throw new Error('offline'); };
  const fallback = await fetchUpstreamSurface({fetchImpl: failingFetch, fallback: DEFAULT_UPSTREAM_SURFACE});
  assert.equal(fallback.warnings.length, 3);
  assert.deepEqual(fallback.upstreamSurface.ethlib, DEFAULT_UPSTREAM_SURFACE.ethlib);
  assert.deepEqual(fallback.upstreamSurface.leanvm, DEFAULT_UPSTREAM_SURFACE.leanvm);
  assert.deepEqual(normalizeUpstreamSurface(null), DEFAULT_UPSTREAM_SURFACE);
});
