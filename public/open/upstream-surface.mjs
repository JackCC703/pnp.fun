// Shared upstream attack-surface parser & renderer for ethpq.org #bughunt.
// Browser-safe (zero Node imports) so both build-time static rendering and live
// browser hydration produce identical markup.

export const ETHLIB_SOUNDNESS_RAW = 'https://raw.githubusercontent.com/ethereum/EthLib/pq/SOUNDNESS.md';
export const LEANVM_LIMITATIONS_RAW = 'https://raw.githubusercontent.com/leanEthereum/leanVM/main/formal/LIMITATIONS.md';

export const DEFAULT_UPSTREAM_SURFACE = Object.freeze({
  checkedAt: '2026-12-17T23:30:00Z',
  ethlib: Object.freeze({fork: 'pq', touched: 1820, characterized: 181}),
  leanvm: Object.freeze({commits7d: 64, openLimitations: 8}),
});

/** Parse `| pq | <touched> | <characterized> |` from ethereum/EthLib SOUNDNESS.md. */
export function parseEthlibSoundness(markdown, fork = 'pq') {
  if (typeof markdown !== 'string' || !markdown) return null;
  const escaped = fork.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\|\\s*${escaped}\\s*\\|\\s*([0-9,]+)\\s*\\|\\s*([0-9,]+)\\s*\\|`, 'm');
  const match = re.exec(markdown);
  if (!match) return null;
  const touched = Number(match[1].replace(/,/g, ''));
  const characterized = Number(match[2].replace(/,/g, ''));
  if (!Number.isSafeInteger(touched) || !Number.isSafeInteger(characterized) || touched <= 0 || characterized < 0 || characterized > touched) {
    return null;
  }
  return {fork, touched, characterized};
}

/** Count top-level `- ` bullets under `## The rest` in leanEthereum/leanVM formal/LIMITATIONS.md. */
export function parseLeanVmLimitations(markdown) {
  if (typeof markdown !== 'string' || !markdown) return null;
  const heading = /^##\s+The rest\b[^\n]*$/m.exec(markdown);
  if (!heading) return null;
  const rest = markdown.slice(heading.index + heading[0].length);
  const nextHeading = /\n##\s+/.exec(rest);
  const block = nextHeading ? rest.slice(0, nextHeading.index) : rest;
  const bullets = block.split('\n').filter(line => /^- \S/.test(line)).length;
  return bullets > 0 ? bullets : null;
}

/** Merge partial live updates onto a baseline surface, keeping valid positive numbers only. */
export function normalizeUpstreamSurface(surface, fallback = DEFAULT_UPSTREAM_SURFACE) {
  const base = fallback ?? DEFAULT_UPSTREAM_SURFACE;
  const touched = Number.isSafeInteger(surface?.ethlib?.touched) && surface.ethlib.touched > 0
    ? surface.ethlib.touched : base.ethlib.touched;
  const characterizedRaw = surface?.ethlib?.characterized;
  const characterized = Number.isSafeInteger(characterizedRaw) && characterizedRaw >= 0 && characterizedRaw <= touched
    ? characterizedRaw : Math.min(base.ethlib.characterized, touched);
  const commits7d = Number.isSafeInteger(surface?.leanvm?.commits7d) && surface.leanvm.commits7d >= 0
    ? surface.leanvm.commits7d : base.leanvm.commits7d;
  const openLimitations = Number.isSafeInteger(surface?.leanvm?.openLimitations) && surface.leanvm.openLimitations >= 0
    ? surface.leanvm.openLimitations : base.leanvm.openLimitations;
  const checkedAt = typeof surface?.checkedAt === 'string' && Number.isFinite(Date.parse(surface.checkedAt))
    ? surface.checkedAt : base.checkedAt;
  return {
    checkedAt,
    ethlib: {fork: surface?.ethlib?.fork || base.ethlib.fork || 'pq', touched, characterized},
    leanvm: {commits7d, openLimitations},
  };
}

export function surfaceMetrics(surface) {
  const norm = normalizeUpstreamSurface(surface);
  const {touched, characterized} = norm.ethlib;
  const open = Math.max(0, touched - characterized);
  const openPct = Math.round((open / touched) * 100);
  const settledCells = Math.max(0, Math.min(100, Math.round((characterized / touched) * 100)));
  const openCells = 100 - settledCells;
  return {
    checkedAt: norm.checkedAt,
    touched,
    characterized,
    open,
    openPct,
    settledCells,
    openCells,
    commits7d: norm.leanvm.commits7d,
    openLimitations: norm.leanvm.openLimitations,
  };
}

export function surfaceGridSvg(settledCells) {
  const settled = Math.max(0, Math.min(100, Number(settledCells) || 0));
  const cols = 25, rows = 4, size = 14, gap = 3, pad = 1;
  const vbW = cols * (size + gap) - gap + pad * 2;
  const vbH = rows * (size + gap) - gap + pad * 2;
  let rects = '';
  for (let i = 0; i < 100; i++) {
    const c = i % cols, r = Math.floor(i / cols);
    const x = pad + c * (size + gap), y = pad + r * (size + gap);
    rects += i < settled
      ? `<rect class="bs-cell-settled" x="${x}" y="${y}" width="${size}" height="${size}" fill="rgba(149, 142, 127, 0.22)" stroke="#35322b" stroke-width="1"/>`
      : `<rect class="bs-cell-open" x="${x}" y="${y}" width="${size}" height="${size}" fill="rgba(116, 136, 226, 0.24)" stroke="#7488e2" stroke-width="1"/>`;
  }
  return `<svg class="bs-grid" viewBox="0 0 ${vbW} ${vbH}" role="img" aria-label="100-tile grid: ${settled} characterized rules, ${100 - settled} uncharacterized rules">${rects}</svg>`;
}

const fmt = n => Number(n).toLocaleString('en-US');

export function bughuntSurfaceInnerMarkup(surface) {
  const m = surfaceMetrics(surface);
  const limWord = m.openLimitations === 1 ? 'open limitation' : 'open limitations';
  const commitWord = m.commits7d === 1 ? 'commit' : 'commits';
  return `<div class="bs-head"><a href="https://github.com/ethereum/EthLib/blob/pq/SOUNDNESS.md">EthLib pq consensus rules</a><b>${fmt(m.open)} of ${fmt(m.touched)} uncharacterized (${m.openPct}%)</b></div>`
    + surfaceGridSvg(m.settledCells)
    + `<div class="bs-legend"><span><i class="bs-swatch bs-settled"></i>${fmt(m.characterized)} characterized</span><span><i class="bs-swatch bs-open"></i>${fmt(m.open)} open to hunt or prove</span></div>`
    + `<div class="bs-fresh"><a href="https://github.com/leanEthereum/leanVM/blob/main/formal/LIMITATIONS.md">leanVM 160-bit + one-prover</a><b>${fmt(m.commits7d)} ${commitWord} (7d) <em>· ${fmt(m.openLimitations)} ${limWord}</em></b></div>`
    + `<figcaption>Pick an open module, prove a concrete break in Lean 4.36, and earn research points plus upstream credit.</figcaption>`;
}

export function bughuntSurfaceMarkup(surface) {
  const m = surfaceMetrics(surface);
  return `<figure class="bughunt-surface" data-bughunt-surface data-checked-at="${m.checkedAt}" data-touched="${m.touched}" data-characterized="${m.characterized}" data-commits7d="${m.commits7d}" data-limitations="${m.openLimitations}" aria-label="Open attack surface across EthLib and leanVM">${bughuntSurfaceInnerMarkup(surface)}</figure>`;
}
