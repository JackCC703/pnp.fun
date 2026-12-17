import { createHash } from 'node:crypto';
import { busyRead, studioRead } from './studio-overload.mjs';
import { boundedJSON } from '../src/bounded-json.mjs';

const endpoint = 'https://explorer-studio.genlayer.com/api/transactions';
const addressPattern = /^0x[0-9a-f]{40}$/i;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const pageBytes = 32 * 1024 * 1024;
const maxScanCalldataBytes = 512 * 1024 * 1024;
const calldataFingerprint = value => typeof value === 'string'
  ? `s:${value.length}:${createHash('sha256').update(value).digest('hex')}`
  : value;

// These filters intersect an exact address with the other full address. Studio's
// explorer reads the same transaction table as its JSON-RPC endpoint.
export async function fetchHistoryPage({ address, sender, page, limit }) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ address, search: sender, page, limit });
  const response = await fetch(url, {
    headers: { Accept: 'application/json' }, redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    const message = `Studio history HTTP ${response.status}`;
    throw [502, 503, 504].includes(response.status) ? busyRead(message) : Error(message);
  }
  return studioRead(() => boundedJSON(response, pageBytes, 'Studio history'));
}

export const MAX_HISTORY_SCAN_ROWS = 1000;

// The explorer lists the newest transaction first. A caller that knows its call
// cannot have been sent before `since` (epoch ms) may stop at the first older row.
// `complete` asks for the whole history whenever it still fits the row limit.
// A page that is not ordered newest first cancels the bound for this scan.
export async function readOperatorHistory({ address, sender, since, complete = false }, readPage = fetchHistoryPage) {
  if (!addressPattern.test(address) || !addressPattern.test(sender)) throw Error('Invalid Studio history addresses');
  if (since !== undefined && !(Number.isSafeInteger(since) && since > 0)) throw Error('Invalid Studio history lower bound');
  // Only fresh, time-bounded worker calls need the wider page. Retain the
  // original page size for uncertain broadcasts and full-history readers.
  return scanHistory({ address, sender, since, complete }, readPage, since !== undefined && !complete ? 20 : 4);
}

async function scanHistory(query, readPage, limit, restart) {
  const { address, sender, since, complete } = query;
  const contract = address.toLowerCase(), operator = sender.toLowerCase();
  const seen = new Map(), rows = [];
  let total, offset = 0, totalCalldataBytes = 0, lostOrder = false;
  let bounded = since !== undefined, newest = Infinity, reachedBound = false;
  do {
    const page = offset / limit + 1;
    let result;
    try {
      result = await readPage({ address, sender, page, limit });
    } catch (error) {
      // Each smaller size divides the previous one, so pagination resumes at
      // exactly this offset. All three sizes also divide the 1,000-row cap.
      if (limit === 1 || error.code !== 'RESPONSE_BYTE_LIMIT') throw error;
      limit = limit === 20 ? 4 : 1;
      continue;
    }
    const meta = result?.pagination, items = result?.transactions;
    if (!meta || meta.page !== page || meta.limit !== limit || !Number.isSafeInteger(meta.total) ||
        meta.total < 0 || meta.totalPages !== Math.ceil(meta.total / limit) ||
        (restart && meta.total !== restart.total) || !Array.isArray(items) ||
        items.length !== Math.min(limit, meta.total - offset)) throw Error('Incomplete or changing Studio history');
    let shifted;
    if (total !== undefined && meta.total !== total) {
      // Only allow a prepend with exactly the expected overlap.
      // Pin the fields relevant to receipt recovery, never reuse partial results.
      const added = meta.total - total;
      if (added < 1 || added > Math.min(offset, limit)) throw Error('Incomplete or changing Studio history');
      shifted = new Array(added).concat([...seen.values()]);
      for (let i = 0; i < added; i++) seen.delete(shifted[offset + i][0]);
      newest = Infinity; // Validate this shifted page in its own chronological order.
    }
    total = meta.total;
    // A history that fits is read whole when the caller asked for a complete scan.
    if (bounded && complete && total <= MAX_HISTORY_SCAN_ROWS) bounded = false;
    if (!bounded && total > MAX_HISTORY_SCAN_ROWS) throw Error('Incomplete or changing Studio history');
    let pageCalldataBytes = 0;
    for (const [i, row] of items.entries()) {
      if (!hashPattern.test(row?.hash) || seen.has(row.hash.toLowerCase())) throw Error('Invalid or overlapping Studio history page');
      if (bounded) {
        const created = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
        if (!Number.isFinite(created) || created > newest) {
          // Without a trustworthy order the bound proves nothing; read everything instead.
          bounded = false; reachedBound = false; lostOrder = true;
          if (restart || total > MAX_HISTORY_SCAN_ROWS) throw Error('Incomplete or changing Studio history');
        } else {
          newest = created;
          if (created < since) reachedBound = true;
        }
      }
      // The explorer's address filter is bidirectional. Only an outbound operator call can match.
      const from = row.from_address?.toLowerCase(), to = row.to_address?.toLowerCase();
      const hash = row.hash.toLowerCase();
      const outbound = from === operator && to === contract;
      const witness = [hash, bounded ? newest : null, outbound];
      if (outbound) witness.push(row.type, row.nonce, row.triggered_by_hash, calldataFingerprint(row.data?.calldata));
      const expected = (shifted ?? restart?.prefix)?.[offset + i];
      if (expected && expected.some((value, j) => value !== witness[j])) throw Error('Incomplete or changing Studio history');
      if (shifted) shifted[offset + i] = witness;
      seen.set(hash, witness);
      if (!outbound) {
        if ((from === contract && to === operator) || (operator === contract && (from === contract || to === contract))) continue;
        throw Error('Unexpected transaction in filtered Studio history');
      }
      if (!Number.isInteger(row.type) || row.type < 0 || row.type > 2) throw Error('Unexpected operator transaction type');
      const calldata = row.data?.calldata;
      if (row.type === 2 && typeof calldata !== 'string') throw Error('Missing Studio history calldata');
      const calldataLen = typeof calldata === 'string' ? calldata.length : 0;
      pageCalldataBytes += calldataLen;
      totalCalldataBytes += calldataLen;
      if (calldataLen >= pageBytes || pageCalldataBytes > pageBytes || totalCalldataBytes > maxScanCalldataBytes) {
        throw Error('Studio history calldata exceeds the byte limit');
      }
      rows.push({ hash: row.hash, type: row.type, from_address: row.from_address, to_address: row.to_address,
        nonce: row.nonce, triggered_by_hash: row.triggered_by_hash, data: { calldata } });
    }
    offset += items.length;
    if (bounded && !reachedBound && offset >= MAX_HISTORY_SCAN_ROWS && offset < total) {
      throw Error('Incomplete or changing Studio history');
    }
    if (shifted) {
      if (lostOrder) throw Error('Incomplete or changing Studio history');
      // Restart only after validating the whole page. Keep any byte-limit
      // fallback, and pin the new total even on the next first page.
      return scanHistory(query, readPage, limit, { total, prefix: shifted });
    }
  } while (total === undefined || (offset < total && !(bounded && reachedBound)));
  if (restart && offset < restart.prefix.length) throw Error('Incomplete or changing Studio history');
  return rows;
}

export const operatorHistory = (client, query) => client.readOperatorHistory
  ? client.readOperatorHistory(query) : readOperatorHistory(query);
