import deployments from './wallet-tracks.json' with {type:'json'};
import newTracks from './ethereum-pq.json' with {type:'json'};

// Only deployed tracks have a ledger to read; a launch-pending track joins once it is in wallet-tracks.json.
export const initiativeIds = ['post-quantum-signatures', ...newTracks.filter(track => Object.hasOwn(deployments, track.id)).map(track => track.id)];
export const SEASON_1_CUTOFF = '2026-12-03T18:00:00Z';
const SEASON_1_CUTOFF_MS = Date.parse(SEASON_1_CUTOFF);

export function isSeason0Calibration(track, submittedAt) {
  if (!initiativeIds.includes(track)) return false;
  const at = Date.parse(submittedAt);
  return Number.isFinite(at) && at < SEASON_1_CUTOFF_MS;
}

const validKey = key => typeof key === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/.test(key);
const validRow = row => row && validKey(row.id) && typeof row.author === 'string' && /^[1-9][0-9]*$/.test(row.author) &&
  typeof row.creditedProof === 'boolean' && typeof row.final === 'boolean' && typeof row.season0 === 'boolean';
// A ledger that moved to a new policy in place (ResearchV6 rotate_policy) lists its earlier
// policies; records credited under them stay part of the same track.
const trackPolicies = id => [deployments[id].policy, ...(deployments[id].priorPolicyHashes ?? [])];
const bound = (track, id) => track?.ledger === deployments[id].ledger && trackPolicies(id).includes(track.policy);

function countRows(snapshot, archived = false) {
  if (snapshot?.version !== 2 || !Number.isFinite(Date.parse(snapshot.checkedAt))) return null;
  let submissions = 0, proofs = 0;
  const authors = new Set();
  for (const id of initiativeIds) {
    const track = snapshot.tracks?.[id];
    if (!bound(track,id) || !Array.isArray(track.rows) || !track.rows.every(validRow) ||
        new Set(track.rows.map(row => row.id)).size !== track.rows.length) return null;
    for (const row of track.rows) {
      if (row.season0 !== archived) continue;
      submissions++;
      authors.add(row.author);
      if (row.creditedProof) proofs++;
    }
  }
  return {submissions, contributors:authors.size, proofs};
}

export function initiativeTotals(snapshot) {
  return countRows(snapshot, false);
}

export function initiativeSeason0Totals(snapshot) {
  return countRows(snapshot, true);
}

function summary(id, author, kind, status, track, submittedAt) {
  const row = {id, author:String(author), creditedProof:kind === 'formal' && status === 'credited',
    final:status === 'credited' || status === 'rejected', season0:isSeason0Calibration(track, submittedAt)};
  if (!validRow(row) || !['formal','research-note','ratchet'].includes(kind) || !['submitted','provisional','challenged','approved','credited','rejected','expired'].includes(status))
    throw Error('Invalid initiative contribution');
  return row;
}

// A ResearchV6 ledger that took over an earlier one holds that ledger's records as they were filed:
// they name the earlier contract and its policy. The ledger checked each imported page against the
// predecessor it was deployed with, and says which records it inherited and from where. These are
// counts, so the ledger's word is enough here; a published row is checked in full by the snapshot.
const field = (value, key) => value instanceof Map ? value.get(key) : value?.[key];
async function inherited(id, key, evidence, read) {
  const from = deployments[id].pagedPredecessor?.address?.toLowerCase();
  if (!from || String(evidence.contract).toLowerCase() !== from) return false;
  const origin = await read('get_inheritance',[key]);
  return field(origin,'inherited') === true && String(field(origin,'predecessor')).toLowerCase() === from;
}

async function collectTrack(id, read, prior, feed) {
  const {ledger, policy} = deployments[id];
  const known = new Map((prior?.rows ?? []).filter(row => row.final).map(row => [row.id,row]));
  if (feed?.ledger === ledger) for (const r of feed.rows) {
    const row = summary(r.id,r.githubAuthorId,r.evidenceKind,r.status,id,r.submittedAt);
    if (row.final) known.set(r.id,row);
  }
  const keys = new Set();
  let total;
  do {
    const page = await read('list_contributions',[keys.size,100]);
    const size = Number(page.total);
    if (!/^(0|[1-9][0-9]*)$/.test(String(page.total)) || !Number.isSafeInteger(size) || size < 0 || (total !== undefined && total !== size) ||
        !Array.isArray(page.items) || page.items.length !== Math.min(100,size-keys.size))
      throw Error('Incomplete initiative ledger page');
    total = size;
    for (const key of page.items) {
      if (!validKey(key) || keys.has(key)) throw Error('Invalid initiative ledger key');
      keys.add(key);
    }
  } while (keys.size < total);
  const rows = [];
  for (const key of keys) {
    if (known.has(key)) { rows.push(known.get(key)); continue; }
    const record = await read('get',[key]), e = record.evidence;
    if (e?.id !== key || e.branch !== 'research' || (e.evidence_kind === 'formal' && e.verification !== 'verified') || e.problem !== id || e.repository !== 'MuncleUscles/'+id)
      throw Error('Initiative contribution belongs to another ledger');
    const own = e.contract?.toLowerCase() === ledger.toLowerCase() && trackPolicies(id).includes(e.policy);
    if (!own && !await inherited(id, key, e, read)) throw Error('Initiative contribution belongs to another ledger');
    rows.push(summary(key,e.github_author_id,e.evidence_kind,record.status,id,e.claim_comment_created_at));
  }
  return [id,{ledger,policy,rows}];
}

export async function collectInitiativeActivity(readers, previous, feeds = {}) {
  const cached = initiativeTotals(previous) ? previous.tracks : {};
  const tracks = await Promise.all(initiativeIds.map(id => collectTrack(id,readers[id],cached[id],feeds[id])));
  return {version:2,checkedAt:new Date().toISOString(),tracks:Object.fromEntries(tracks)};
}

// `lead` holds counts the page knows apart from the ledgers, such as problems solved; they come first.
export function activityMarkup(snapshot, lead = []) {
  const totals = initiativeTotals(snapshot), archive = initiativeSeason0Totals(snapshot);
  if (!totals || (!totals.submissions && !archive?.submissions)) return '';
  const date = new Date(snapshot.checkedAt);
  const stamp = date.toLocaleString('en-GB',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',timeZone:'UTC'});
  const archiveNote = archive?.submissions
    ? ' · ' + archive.submissions.toLocaleString('en-US') + ' pre-launch ' + (archive.submissions === 1 ? 'record' : 'records') + ' in Season 0 archive'
    : '';
  if (!totals.submissions) {
    return '<p>Open for submissions' + archiveNote + ' · GenLayer Studio · <time datetime="'+date.toISOString()+'">'+stamp+' UTC</time></p>';
  }
  // Submissions are counted to know the season has started, but not shown: the count says nothing
  // about what was achieved. Credited proofs and the people behind them do.
  const metrics = [...lead,[totals.proofs,'credited Lean proof'],[totals.contributors,'contributor']];
  const items = metrics.filter(([count]) => count).map(([count,label,options]) => {
    const text = count === 1 ? label : (options?.plural ?? (label + 's'));
    const value = count.toLocaleString('en-US');
    const href = typeof options?.href === 'string' && options.href ? options.href : '';
    const dt = href ? '<a href="'+href+'">'+text+'</a>' : text;
    const dd = href ? '<a href="'+href+'">'+value+'</a>' : value;
    return '<div><dt>'+dt+'</dt><dd>'+dd+'</dd></div>';
  }).join('');
  return '<dl aria-label="Activity across the six Ethereum research tracks">'+items+'</dl><p>GenLayer Studio · <time datetime="'+date.toISOString()+'">'+stamp+' UTC</time>' + archiveNote + '</p>';
}

export async function publishedActivity(url) {
  try {
    const response = await fetch(url,{cache:'no-cache',signal:AbortSignal.timeout(8000)});
    if (response.ok) {
      const snapshot = await response.json();
      if (initiativeTotals(snapshot)) return snapshot;
    }
  } catch { /* The finalized ledgers can still supply the counts. */ }
  return null;
}
