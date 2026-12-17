import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  DEFAULT_UPSTREAM_SURFACE,
  ETHLIB_SOUNDNESS_RAW,
  LEANVM_LIMITATIONS_RAW,
  normalizeUpstreamSurface,
  parseEthlibSoundness,
  parseLeanVmLimitations,
} from '../public/open/upstream-surface.mjs';

export const AUTHOR = 'MuncleUscles';

export const UPSTREAM_REPOS = [
  'ethereum/EthLib',
  'leanEthereum/leanVM',
  'ZKNoxHQ/ETHDILITHIUM',
  'ZKNoxHQ/ETHFALCON',
  'Verified-zkEVM/VCVio',
  'Verified-zkEVM/ArkLib',
  'ethereum/lean-sphincs',
  'ethereum/lean-xmss',
];

export const TRACK_IDS = [
  'verified-ethereum',
  'pq-evm-blueprints',
  'post-quantum-signatures',
  'keccak-proving',
  'pq-theory',
  'pq-ratchets',
];

const DEFAULT_GOALS_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/open/research-goals.json');
const TRACK_PATTERN = TRACK_IDS.join('|');
const FULL_PR_REF_RE = new RegExp(`https://github\\.com/MuncleUscles/(${TRACK_PATTERN})/pull/([1-9][0-9]*)`, 'i');
const SHORT_PR_REF_RE = new RegExp(`\\bMuncleUscles/(${TRACK_PATTERN})#([1-9][0-9]*)\\b`, 'i');
const SHA40_RE = /^[0-9a-f]{40}$/i;

export function normalizeUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim().replace(/\/+$/, '');
  const gh = /^(https:\/\/github\.com\/[^/]+\/[^/]+\/(?:pull|issues|commit)\/[0-9a-f]+)/i.exec(trimmed);
  return (gh ? gh[1] : trimmed).toLowerCase();
}

export function parseTrackPrRef(title = '', body = '') {
  const text = `${body ?? ''}\n${title ?? ''}`;
  for (const re of [FULL_PR_REF_RE, SHORT_PR_REF_RE]) {
    const match = re.exec(text);
    if (match) {
      const track = TRACK_IDS.find(id => id === match[1].toLowerCase());
      const pr = Number(match[2]);
      if (track && Number.isSafeInteger(pr) && pr > 0) return {track, pr};
    }
  }
  return null;
}

export function cleanPrTitle(title) {
  const collapsed = String(title ?? '').replace(/\s+/g, ' ').trim();
  const stripped = collapsed.replace(/^(?:feat|fix|chore|docs|refactor|perf|test|ci|build|proof|lean)(?:\([^)]*\))?:\s*/i, '').trim();
  const result = stripped || collapsed;
  return result.length > 240 ? result.slice(0, 237).trimEnd() + '…' : result;
}

export function collectKnownUpstreams(goalsData) {
  const knownFullUrls = new Set();
  for (const track of goalsData?.tracks ?? []) {
    for (const goal of track?.goals ?? []) {
      if (goal?.upstream && goal?.changed) knownFullUrls.add(normalizeUrl(goal.upstream));
    }
  }
  for (const item of goalsData?.ported ?? []) {
    if (item?.upstream && item?.changed) knownFullUrls.add(normalizeUrl(item.upstream));
  }
  return knownFullUrls;
}

export function applyUpstreamPrs(goalsData, prs) {
  const data = structuredClone(goalsData);
  if (!Array.isArray(data.tracks)) data.tracks = [];
  if (!Array.isArray(data.ported)) data.ported = [];

  const knownUpstreams = new Set();
  const knownChanged = new Set();
  for (const track of data.tracks) {
    for (const goal of track?.goals ?? []) {
      if (goal?.upstream) knownUpstreams.add(normalizeUrl(goal.upstream));
      if (goal?.changed) knownChanged.add(normalizeUrl(goal.changed));
    }
  }
  for (const item of data.ported) {
    if (item?.upstream) knownUpstreams.add(normalizeUrl(item.upstream));
    if (item?.changed) knownChanged.add(normalizeUrl(item.changed));
  }

  let promoted = 0;
  let added = 0;

  for (const pr of prs ?? []) {
    if (!pr || !pr.merged_at || !SHA40_RE.test(String(pr.merge_commit_sha ?? ''))) continue;
    const repo = String(pr.repo ?? '').trim();
    if (!repo) continue;
    const prUrl = typeof pr.html_url === 'string' && pr.html_url.trim()
      ? pr.html_url.trim()
      : `https://github.com/${repo}/pull/${Number(pr.number)}`;
    const commitUrl = `https://github.com/${repo}/commit/${String(pr.merge_commit_sha).toLowerCase()}`;
    const normPr = normalizeUrl(prUrl);
    const normCommit = normalizeUrl(commitUrl);

    let matchedGoal = false;
    for (const track of data.tracks) {
      for (const goal of track?.goals ?? []) {
        if (goal?.upstream && normalizeUrl(goal.upstream) === normPr) {
          matchedGoal = true;
          if (!goal.changed) {
            goal.changed = commitUrl;
            knownChanged.add(normCommit);
            promoted++;
          }
        }
      }
    }

    if (matchedGoal || knownUpstreams.has(normPr) || knownChanged.has(normCommit)) continue;

    const ref = parseTrackPrRef(pr.title, pr.body);
    if (!ref) continue;
    const short = cleanPrTitle(pr.title);
    if (!short) continue;

    data.ported.push({
      track: ref.track,
      pr: ref.pr,
      short,
      upstream: prUrl,
      changed: commitUrl,
    });
    knownUpstreams.add(normPr);
    knownChanged.add(normCommit);
    added++;
  }

  return {data, promoted, added};
}

function githubHeaders(token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'pnp-fun-sync-upstreams',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function fetchJson(url, {fetchImpl, headers, timeoutMs = 15000}) {
  const response = await fetchImpl(url, {headers, signal: AbortSignal.timeout(timeoutMs)});
  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers?.get?.('x-ratelimit-remaining');
    const reset = response.headers?.get?.('x-ratelimit-reset');
    const err = new Error(`GitHub API rate-limited (${response.status}, remaining=${remaining ?? 'unknown'}, reset=${reset ?? 'unknown'})`);
    err.code = 'RATE_LIMITED';
    err.status = response.status;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(`GitHub API HTTP ${response.status} for ${url}`);
    err.status = response.status;
    throw err;
  }
  return response.json();
}

export async function fetchRepoPrs({
  repo,
  author = AUTHOR,
  token = '',
  fetchImpl = globalThis.fetch,
  knownFullUrls = new Set(),
  maxPages = 10,
  timeoutMs = 15000,
}) {
  const headers = githubHeaders(token);
  const prs = [];

  for (let page = 1; page <= maxPages; page++) {
    const q = encodeURIComponent(`is:pr author:${author} repo:${repo}`);
    const url = `https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=100&page=${page}`;
    const payload = await fetchJson(url, {fetchImpl, headers, timeoutMs});
    const items = Array.isArray(payload?.items) ? payload.items : [];
    for (const item of items) {
      const mergedAt = item?.pull_request?.merged_at ?? null;
      const htmlUrl = item?.html_url ?? `https://github.com/${repo}/pull/${item?.number}`;
      if (!mergedAt) {
        prs.push({
          repo,
          number: item.number,
          html_url: htmlUrl,
          title: item.title ?? '',
          body: item.body ?? '',
          merged_at: null,
          merge_commit_sha: null,
        });
        continue;
      }
      if (knownFullUrls.has(normalizeUrl(htmlUrl))) {
        continue;
      }
      const detailUrl = `https://api.github.com/repos/${repo}/pulls/${item.number}`;
      const detail = await fetchJson(detailUrl, {fetchImpl, headers, timeoutMs});
      prs.push({
        repo,
        number: detail.number ?? item.number,
        html_url: detail.html_url ?? htmlUrl,
        title: detail.title ?? item.title ?? '',
        body: detail.body ?? item.body ?? '',
        merged_at: detail.merged_at ?? mergedAt,
        merge_commit_sha: detail.merge_commit_sha ?? null,
      });
    }
    if (items.length < 100) break;
  }

  return prs;
}

export function countChangedUpstream(goalsData) {
  const isSettled = goal => goal?.state === 'proved' || goal?.state === 'refuted';
  const settledChanged = (goalsData?.tracks ?? []).reduce(
    (sum, track) => sum + (track?.goals ?? []).filter(goal => isSettled(goal) && typeof goal.changed === 'string' && goal.changed.startsWith('https://')).length,
    0,
  );
  const portedChanged = (goalsData?.ported ?? []).filter(
    item => typeof item?.changed === 'string' && item.changed.startsWith('https://') && typeof item?.upstream === 'string' && item.upstream.startsWith('https://'),
  ).length;
  return settledChanged + portedChanged;
}

export async function fetchUpstreamSurface({
  token = '',
  fetchImpl = globalThis.fetch,
  fallback = DEFAULT_UPSTREAM_SURFACE,
  now = new Date(),
  maxCommitPages = 3,
  timeoutMs = 15000,
} = {}) {
  const base = normalizeUpstreamSurface(fallback);
  const warnings = [];
  let ethlib = {...base.ethlib};
  let leanvm = {...base.leanvm};
  let updated = false;

  try {
    const res = await fetchImpl(ETHLIB_SOUNDNESS_RAW, {signal: AbortSignal.timeout(timeoutMs)});
    if (res.ok) {
      const parsed = parseEthlibSoundness(await res.text());
      if (parsed) { ethlib = parsed; updated = true; }
      else warnings.push('sync-upstreams: could not parse pq row in EthLib SOUNDNESS.md');
    } else {
      warnings.push(`sync-upstreams: EthLib SOUNDNESS.md HTTP ${res.status}`);
    }
  } catch (error) {
    warnings.push(`sync-upstreams: EthLib SOUNDNESS.md fetch failed (${error?.message ?? String(error)})`);
  }

  try {
    const res = await fetchImpl(LEANVM_LIMITATIONS_RAW, {signal: AbortSignal.timeout(timeoutMs)});
    if (res.ok) {
      const openLimitations = parseLeanVmLimitations(await res.text());
      if (openLimitations !== null) { leanvm.openLimitations = openLimitations; updated = true; }
      else warnings.push('sync-upstreams: could not parse open limitations in leanVM formal/LIMITATIONS.md');
    } else {
      warnings.push(`sync-upstreams: leanVM LIMITATIONS.md HTTP ${res.status}`);
    }
  } catch (error) {
    warnings.push(`sync-upstreams: leanVM LIMITATIONS.md fetch failed (${error?.message ?? String(error)})`);
  }

  try {
    const headers = githubHeaders(token);
    const since = new Date(now.getTime() - 7 * 86400 * 1000).toISOString();
    let total = 0;
    for (let page = 1; page <= maxCommitPages; page++) {
      const url = `https://api.github.com/repos/leanEthereum/leanVM/commits?sha=main&since=${encodeURIComponent(since)}&per_page=100&page=${page}`;
      const items = await fetchJson(url, {fetchImpl, headers, timeoutMs});
      if (!Array.isArray(items)) break;
      total += items.length;
      if (items.length < 100) break;
    }
    leanvm.commits7d = total;
    updated = true;
  } catch (error) {
    warnings.push(`sync-upstreams: leanVM 7d commit count fetch failed (${error?.message ?? String(error)})`);
  }

  return {
    upstreamSurface: normalizeUpstreamSurface({checkedAt: now.toISOString(), ethlib, leanvm}, base),
    updated,
    warnings,
  };
}

export async function syncUpstreams({
  goalsPath = DEFAULT_GOALS_PATH,
  dryRun = false,
  token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim(),
  fetchImpl = globalThis.fetch,
  repos = UPSTREAM_REPOS,
  author = AUTHOR,
  logger = console,
  includeSurface = true,
} = {}) {
  const raw = fs.readFileSync(goalsPath, 'utf8');
  const goalsData = JSON.parse(raw);
  const knownFullUrls = collectKnownUpstreams(goalsData);
  const allPrs = [];
  const warnings = [];

  for (const repo of repos) {
    try {
      const repoPrs = await fetchRepoPrs({repo, author, token, fetchImpl, knownFullUrls});
      allPrs.push(...repoPrs);
    } catch (error) {
      const msg = `sync-upstreams: skipping ${repo} (${error?.message ?? String(error)})`;
      warnings.push(msg);
      logger?.warn?.(msg);
      if (error?.code === 'RATE_LIMITED') break;
    }
  }

  const {data, promoted, added} = applyUpstreamPrs(goalsData, allPrs);
  let surfaceChanged = false;
  if (includeSurface) {
    const surfaceResult = await fetchUpstreamSurface({
      token,
      fetchImpl,
      fallback: goalsData.upstreamSurface ?? DEFAULT_UPSTREAM_SURFACE,
    });
    for (const msg of surfaceResult.warnings) {
      warnings.push(msg);
      logger?.warn?.(msg);
    }
    if (surfaceResult.updated) {
      const prev = goalsData.upstreamSurface;
      const next = surfaceResult.upstreamSurface;
      if (!prev || JSON.stringify({...prev, checkedAt: ''}) !== JSON.stringify({...next, checkedAt: ''})) {
        surfaceChanged = true;
      }
      data.upstreamSurface = next;
    }
  }

  const changed = promoted > 0 || added > 0 || surfaceChanged;
  if (changed && !dryRun) {
    fs.writeFileSync(goalsPath, JSON.stringify(data, null, 2) + '\n');
  }

  return {
    promoted,
    added,
    changed,
    warnings,
    totalChangedUpstream: countChangedUpstream(data),
    upstreamSurface: data.upstreamSurface ?? null,
  };
}

function parseCliArgs(argv) {
  let dryRun = false;
  let goalsPath = DEFAULT_GOALS_PATH;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--goals' && argv[i + 1]) goalsPath = path.resolve(argv[++i]);
  }
  return {dryRun, goalsPath};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {dryRun, goalsPath} = parseCliArgs(process.argv.slice(2));
  try {
    const result = await syncUpstreams({goalsPath, dryRun});
    console.log(JSON.stringify({dryRun, ...result}));
  } catch (error) {
    console.warn('sync-upstreams: non-fatal error:', error?.message ?? String(error));
  }
}
