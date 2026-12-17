import {activityMarkup, collectInitiativeActivity, publishedActivity} from './initiative-activity.mjs';

// Whether a reading taken at `checkedAt` may replace the one on screen, dated `shownAt`.
export const supersedes = (checkedAt, shownAt) => {
  const next = Date.parse(checkedAt), shown = Date.parse(shownAt ?? '');
  return Number.isFinite(next) && (!Number.isFinite(shown) || next >= shown);
};
import {siteUrl, siteLinks} from './initiative-origin.mjs';

export function followInitiativeActivity(readers) {
  const panel = document.querySelector('[data-initiative-activity]');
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
