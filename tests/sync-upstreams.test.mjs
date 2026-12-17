import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UPSTREAM_REPOS,
  TRACK_IDS,
  parseTrackPrRef,
  cleanPrTitle,
  applyUpstreamPrs,
  syncUpstreams,
} from '../scripts/sync-upstreams.mjs';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc';
const SHA_D = 'dddddddddddddddddddddddddddddddddddddddd';
const SHA_E = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

function sampleGoals() {
  return {
    transcribed: '2026-12-14',
    tracks: [
      {
        id: 'pq-evm-blueprints',
        goals: [
          {
            id: 'GoalOpenUpstream',
            state: 'proved',
            pr: 400,
            plain: 'An open upstream PR awaiting merge.',
            upstream: 'https://github.com/ethereum/EthLib/pull/7001',
          },
          {
            id: 'GoalAlreadyChanged',
            state: 'proved',
            pr: 401,
            plain: 'Already has a hand-curated changed commit.',
            upstream: 'https://github.com/ethereum/EthLib/pull/7002',
            changed: `https://github.com/ethereum/EthLib/commit/${SHA_A}`,
          },
        ],
      },
    ],
    ported: [
      {
        track: 'verified-ethereum',
        pr: 120,
        short: 'Hand-curated maintainer commit.',
        upstream: 'https://github.com/leanEthereum/leanVM/issues/900',
        changed: `https://github.com/leanEthereum/leanVM/commit/${SHA_B}`,
      },
      {
        track: 'pq-evm-blueprints',
        pr: 500,
        short: 'Already ported PR.',
        upstream: 'https://github.com/ethereum/EthLib/pull/7003',
        changed: `https://github.com/ethereum/EthLib/commit/${SHA_C}`,
      },
    ],
  };
}

test('parseTrackPrRef parses full URLs and short MuncleUscles/<track>#<pr> references across all 6 tracks', () => {
  for (const track of TRACK_IDS) {
    assert.deepEqual(
      parseTrackPrRef('Some title', `Ported from https://github.com/MuncleUscles/${track}/pull/42.`),
      {track, pr: 42},
    );
    assert.deepEqual(
      parseTrackPrRef(`Port MuncleUscles/${track}#99`, ''),
      {track, pr: 99},
    );
  }
  assert.equal(parseTrackPrRef('Unrelated PR', 'No track ref here or MuncleUscles/other-repo#12'), null);
});

test('cleanPrTitle strips conventional prefixes and normalizes whitespace', () => {
  assert.equal(cleanPrTitle('  feat(pq):   Add   Gloas   bounds  '), 'Add Gloas bounds');
  assert.equal(cleanPrTitle('fix: tighten bound'), 'tighten bound');
  assert.equal(cleanPrTitle('Plain title without prefix'), 'Plain title without prefix');
});

test('applyUpstreamPrs promotes open goal.upstream, appends new merged PRs, deduplicates, and preserves hand-curated entries', () => {
  const input = sampleGoals();
  const {data, promoted, added} = applyUpstreamPrs(input, [
    // Promotes GoalOpenUpstream
    {
      repo: 'ethereum/EthLib',
      number: 7001,
      html_url: 'https://github.com/ethereum/EthLib/pull/7001',
      title: 'feat: land open upstream PR',
      body: 'From MuncleUscles/pq-evm-blueprints#400',
      merged_at: '2026-12-16T10:00:00Z',
      merge_commit_sha: SHA_D,
    },
    // Already has goal.changed -> must preserve SHA_A, not overwrite
    {
      repo: 'ethereum/EthLib',
      number: 7002,
      html_url: 'https://github.com/ethereum/EthLib/pull/7002',
      title: 'Already changed goal',
      body: 'From MuncleUscles/pq-evm-blueprints#401',
      merged_at: '2026-12-16T10:00:00Z',
      merge_commit_sha: SHA_E,
    },
    // Already in ported by upstream URL -> must deduplicate
    {
      repo: 'ethereum/EthLib',
      number: 7003,
      html_url: 'https://github.com/ethereum/EthLib/pull/7003',
      title: 'Duplicate by upstream URL',
      body: 'From MuncleUscles/pq-evm-blueprints#500',
      merged_at: '2026-12-16T10:00:00Z',
      merge_commit_sha: SHA_C,
    },
    // Duplicate by changed commit SHA -> must deduplicate
    {
      repo: 'leanEthereum/leanVM',
      number: 999,
      html_url: 'https://github.com/leanEthereum/leanVM/pull/999',
      title: 'Duplicate by commit SHA',
      body: 'From MuncleUscles/verified-ethereum#120',
      merged_at: '2026-12-16T10:00:00Z',
      merge_commit_sha: SHA_B,
    },
    // Open (unmerged) PR -> must ignore
    {
      repo: 'ethereum/EthLib',
      number: 7004,
      html_url: 'https://github.com/ethereum/EthLib/pull/7004',
      title: 'Still open PR',
      body: 'From MuncleUscles/pq-evm-blueprints#601',
      merged_at: null,
      merge_commit_sha: null,
    },
    // New merged PR with full URL ref -> must append to ported
    {
      repo: 'ethereum/lean-sphincs',
      number: 55,
      html_url: 'https://github.com/ethereum/lean-sphincs/pull/55',
      title: 'feat(model): Add multi-user equivalence theorem',
      body: 'Ported from https://github.com/MuncleUscles/post-quantum-signatures/pull/612',
      merged_at: '2026-12-17T08:00:00Z',
      merge_commit_sha: SHA_E,
    },
  ]);

  assert.equal(promoted, 1);
  assert.equal(added, 1);
  assert.equal(data.tracks[0].goals[0].changed, `https://github.com/ethereum/EthLib/commit/${SHA_D}`);
  assert.equal(data.tracks[0].goals[1].changed, `https://github.com/ethereum/EthLib/commit/${SHA_A}`);
  assert.equal(data.ported.length, 3);
  assert.equal(data.ported[0].short, 'Hand-curated maintainer commit.');
  assert.deepEqual(data.ported[2], {
    track: 'post-quantum-signatures',
    pr: 612,
    short: 'Add multi-user equivalence theorem',
    upstream: 'https://github.com/ethereum/lean-sphincs/pull/55',
    changed: `https://github.com/ethereum/lean-sphincs/commit/${SHA_E}`,
  });
  // Input object was not mutated
  assert.equal(input.tracks[0].goals[0].changed, undefined);
  assert.equal(input.ported.length, 2);
});

test('syncUpstreams fetches merged PRs via GitHub API, skips already-recorded PR detail calls, and writes updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-upstreams-'));
  const goalsPath = path.join(dir, 'research-goals.json');
  fs.writeFileSync(goalsPath, JSON.stringify(sampleGoals(), null, 2) + '\n');

  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    if (url.startsWith('https://api.github.com/search/issues?')) {
      if (url.includes('ethereum%2FEthLib')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              // Already recorded with changed -> should NOT trigger /pulls/7003 fetch
              {
                number: 7003,
                html_url: 'https://github.com/ethereum/EthLib/pull/7003',
                title: 'Already ported PR.',
                body: 'MuncleUscles/pq-evm-blueprints#500',
                pull_request: {merged_at: '2026-12-14T00:00:00Z'},
              },
              // Newly merged -> should fetch /pulls/7010
              {
                number: 7010,
                html_url: 'https://github.com/ethereum/EthLib/pull/7010',
                title: 'feat: prove EIP-8151 isolation lemma',
                body: 'Upstreamed from MuncleUscles/pq-evm-blueprints#1205',
                pull_request: {merged_at: '2026-12-17T12:00:00Z'},
              },
            ],
          }),
        };
      }
      return {ok: true, status: 200, json: async () => ({items: []})};
    }
    if (url === 'https://api.github.com/repos/ethereum/EthLib/pulls/7010') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          number: 7010,
          html_url: 'https://github.com/ethereum/EthLib/pull/7010',
          title: 'feat: prove EIP-8151 isolation lemma',
          body: 'Upstreamed from MuncleUscles/pq-evm-blueprints#1205',
          merged_at: '2026-12-17T12:00:00Z',
          merge_commit_sha: SHA_E,
        }),
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const res = await syncUpstreams({
      goalsPath,
      repos: ['ethereum/EthLib', 'leanEthereum/leanVM'],
      fetchImpl,
      logger: {warn() {}},
      includeSurface: false,
    });
    assert.equal(res.promoted, 0);
    assert.equal(res.added, 1);
    assert.equal(res.changed, true);
    assert.equal(res.warnings.length, 0);
    assert.equal(calls.some(u => u.includes('/pulls/7003')), false, 'skips detail fetch for already-recorded PR');
    assert.equal(calls.some(u => u.includes('/pulls/7010')), true, 'fetches detail for newly merged PR');

    const written = JSON.parse(fs.readFileSync(goalsPath, 'utf8'));
    assert.equal(written.ported.length, 3);
    assert.equal(written.ported[2].pr, 1205);
    assert.equal(written.ported[2].changed, `https://github.com/ethereum/EthLib/commit/${SHA_E}`);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('syncUpstreams degrades gracefully on network errors and rate limits without modifying file or throwing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-upstreams-err-'));
  const goalsPath = path.join(dir, 'research-goals.json');
  const initialText = JSON.stringify(sampleGoals(), null, 2) + '\n';
  fs.writeFileSync(goalsPath, initialText);

  try {
    // Network error
    const netWarnings = [];
    const netRes = await syncUpstreams({
      goalsPath,
      repos: ['ethereum/EthLib'],
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
      logger: {warn: msg => netWarnings.push(msg)},
      includeSurface: false,
    });
    assert.equal(netRes.changed, false);
    assert.equal(netRes.warnings.length, 1);
    assert.equal(netWarnings.length, 1);
    assert.equal(fs.readFileSync(goalsPath, 'utf8'), initialText);

    // Rate limit (403) stops further repo calls and does not throw
    let rateCalls = 0;
    const rateRes = await syncUpstreams({
      goalsPath,
      repos: UPSTREAM_REPOS,
      fetchImpl: async () => {
        rateCalls++;
        return {ok: false, status: 403, headers: new Map([['x-ratelimit-remaining', '0']])};
      },
      logger: {warn() {}},
      includeSurface: false,
    });
    assert.equal(rateCalls, 1, 'stops immediately after hitting rate limit');
    assert.equal(rateRes.changed, false);
    assert.equal(rateRes.warnings.length, 1);
    assert.match(rateRes.warnings[0], /rate-limited/i);
    assert.equal(fs.readFileSync(goalsPath, 'utf8'), initialText);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('pages.yml runs sync-upstreams.mjs with GITHUB_TOKEN before build-open-site.mjs', () => {
  const yaml = fs.readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');
  const syncIdx = yaml.indexOf('node scripts/sync-upstreams.mjs');
  const buildIdx = yaml.indexOf('node scripts/build-open-site.mjs');
  assert.ok(syncIdx > 0 && buildIdx > syncIdx, 'sync-upstreams.mjs runs before build-open-site.mjs');
  const stepSlice = yaml.slice(Math.max(0, syncIdx - 200), syncIdx + 120);
  assert.match(stepSlice, /GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
});
