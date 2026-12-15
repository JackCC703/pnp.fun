import {archiveRows} from '../public/open/contribution-pages.mjs';
import {readTrackPage} from '../public/open/problem-directory.mjs';
import {rpcRateLimit} from '../src/rpc-errors.mjs';
import deployments from '../public/open/wallet-tracks.json' with {type:'json'};

// The history is every record below the newest page, which was read earlier in the same build. A
// ledger that gained a record in between still holds the same records at those positions, so the
// history is read as it stands rather than refused.
// One failed read is tried again before a track falls back to the history it had: a track left
// with older history than its newest page has a gap, and the pages cannot total it without a live read.
export async function collectContributionArchive(feeds, problems, readers, previous, {attempts = 3, wait = ms => new Promise(resolve => setTimeout(resolve, ms))} = {}) {
  const again = async read => {
    for (let attempt = 1; ; attempt++) {
      try { return await read(); }
      catch (error) { if (attempt >= attempts || rpcRateLimit(error)) throw error; await wait(3000 * attempt); }
    }
  };
  const tracks = {};
  for (const [id,summary] of Object.entries(feeds)) {
    const cached = archiveRows(previous,id);
    const previousRows = new Map(cached.map(row => [row.id,row]));
    const rows = [];
    let end = summary.offset;
    try {
      while (end > 0) {
        const at = end, page = await again(() => readTrackPage(id,readers[id],summary,at,{problem:problems[id],previous:previousRows,grown:true}));
        rows.unshift(...page.rows);
        end = page.offset;
      }
      if (new Set(rows.map(row => row.id)).size !== summary.offset) throw Error('Incomplete contribution history');
      tracks[id] = {ledger:deployments[id].ledger,policy:deployments[id].policy,checkedAt:new Date().toISOString(),rows};
    } catch (error) {
      if (cached.length) tracks[id] = previous.tracks[id];
      console.warn('Could not refresh earlier contributions for', id, error.message);
    }
  }
  for (const [id, entry] of Object.entries(previous?.tracks ?? {})) {
    if (!(id in tracks) && entry && Array.isArray(entry.rows) && entry.rows.length) {
      tracks[id] = entry;
    }
  }
  return {version:1,tracks};
}
