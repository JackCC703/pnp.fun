import {activityMarkup, collectInitiativeActivity, publishedActivity} from './initiative-activity.mjs';
import {
  ETHLIB_SOUNDNESS_RAW,
  LEANVM_LIMITATIONS_RAW,
  bughuntSurfaceInnerMarkup,
  normalizeUpstreamSurface,
  parseEthlibSoundness,
  parseLeanVmLimitations,
} from './upstream-surface.mjs';

// Whether a reading taken at `checkedAt` may replace the one on screen, dated `shownAt`.
export const supersedes = (checkedAt, shownAt) => {
  const next = Date.parse(checkedAt), shown = Date.parse(shownAt ?? '');
  return Number.isFinite(next) && (!Number.isFinite(shown) || next >= shown);
};
import {siteUrl, siteLinks} from './initiative-origin.mjs';

async function hydrateBughuntSurface() {
  const figure = document.querySelector('[data-bughunt-surface]');
  if (!figure) return;
  let current = normalizeUpstreamSurface({
    checkedAt: figure.dataset.checkedAt,
    ethlib: {fork: 'pq', touched: Number(figure.dataset.touched), characterized: Number(figure.dataset.characterized)},
    leanvm: {commits7d: Number(figure.dataset.commits7d), openLimitations: Number(figure.dataset.limitations)},
  });
  const apply = next => {
    current = normalizeUpstreamSurface(next, current);
    figure.dataset.checkedAt = current.checkedAt;
    figure.dataset.touched = String(current.ethlib.touched);
    figure.dataset.characterized = String(current.ethlib.characterized);
    figure.dataset.commits7d = String(current.leanvm.commits7d);
    figure.dataset.limitations = String(current.leanvm.openLimitations);
    figure.innerHTML = bughuntSurfaceInnerMarkup(current);
  };
  const fetchText = url => fetch(url).then(r => (r.ok ? r.text() : null)).catch(() => null);
  const fetchJson = url => fetch(url).then(r => (r.ok ? r.json() : null)).catch(() => null);
  const [publishedSurface, soundnessMd, limitationsMd] = await Promise.all([
    fetchJson(siteUrl('/ethereum-pq/upstream-surface.json')),
    fetchText(ETHLIB_SOUNDNESS_RAW),
    fetchText(LEANVM_LIMITATIONS_RAW),
  ]);
  if (publishedSurface && supersedes(publishedSurface.checkedAt, current.checkedAt)) {
    apply(publishedSurface);
  }
  const ethlib = parseEthlibSoundness(soundnessMd);
  const openLimitations = parseLeanVmLimitations(limitationsMd);
  if (ethlib || openLimitations !== null) {
    apply({
      checkedAt: new Date().toISOString(),
      ethlib: ethlib ?? current.ethlib,
      leanvm: {...current.leanvm, ...(openLimitations !== null ? {openLimitations} : {})},
    });
  }
}

export function followInitiativeActivity(readers) {
  const panel = document.querySelector('[data-initiative-activity]');
  void hydrateBughuntSurface();
  if (!panel) return;
  let previous, running = false, inView = false, lastAttempt = 0;
  // The page, the published file and the ledger are read at different moments and cached apart, so
  // a later read can be an older count. Counts only move forward: keep what is shown unless the
  // new reading is at least as recent, and never replace it with nothing.
  // The page states how many results changed upstream and how many problems are solved; a fresh reading of the ledgers keeps those counts in front.
  const upstream = Number(panel.dataset.upstream), solved = Number(panel.dataset.solved);
  const lead = [
    ...(upstream > 0 ? [[upstream, 'changed upstream', {plural: 'changed upstream', href: '/ethereum-pq/research/#upstream'}]] : []),
    ...(solved > 0 ? [[solved, 'solved problem']] : []),
  ];
  const show = snapshot => {
    const markup = activityMarkup(snapshot, lead);
    if (markup && supersedes(snapshot.checkedAt, panel.querySelector('time')?.dateTime)) panel.innerHTML = siteLinks(markup);
  };
  async function refresh() {
    if (!inView || document.hidden || running || Date.now()-lastAttempt < 300000) return;
    running = true;
    lastAttempt = Date.now();
    try {
      previous ??= await publishedActivity(siteUrl('/ethereum-pq/activity.json'));
      if (previous) show(previous);
      previous = await collectInitiativeActivity(readers, previous);
      show(previous);
    } catch { /* Keep the dated published totals when a Studio read is interrupted. */ }
    finally { running = false; }
  }
  new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; void refresh(); }).observe(panel);
  document.addEventListener('visibilitychange',refresh);
  window.setInterval(refresh,300000);
}
