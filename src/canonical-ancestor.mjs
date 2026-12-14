// Ancestor-snapshot semantics for research-branch contributions.
//
// A contribution is one commit adding exactly two new plain files
// (research/submissions/<slug>.json + research/{artifacts,notes}/<slug>.{json,md})
// directly on a signed base B. It stays mergeable after other contributions
// land on the canonical branch as long as B is a bounded canonical ancestor of
// the live head and none of its paths collides with the live tree. After the
// merge, the exact merge tree must equal the first parent's tree plus exactly
// those two blobs (tree conservation), so nothing else can ride along.
//
// Every check here is fail-closed for admission and fail-safe for expiration:
// only an HTTP 404 or a well-formed response failing the predicate yields
// `false`; transport and 5xx errors propagate so callers retry instead of
// releasing a valid claim.

export const MAX_CANONICAL_ANCESTOR_LAG = 250;
const COMMIT = /^[a-f0-9]{40}$/;
const SLUG = '[a-z0-9][a-z0-9-]{0,63}';
const RECORD_PATH = new RegExp(`^research/submissions/(${SLUG})\\.json$`);
const ARTIFACT_PATH = new RegExp(`^research/(artifacts|notes)/(${SLUG})\\.(json|md)$`);

export class CanonicalMergeMismatch extends Error {
  constructor(message) { super(message); this.code = 'CANONICAL_MERGE_MISMATCH'; }
}
const mismatch = (ok, message) => { if (!ok) throw new CanonicalMergeMismatch(message); };
const isCommit = value => typeof value === 'string' && COMMIT.test(value);
function requireCommit(value, label) {
  if (!isCommit(value)) throw Error(`Invalid ${label} commit SHA`);
}

const TREE_CACHE_MAX = 16;
const ANCESTOR_CACHE_MAX = 512;

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
  return value;
}

function lruSet(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
}

let clientCaches = new WeakMap();
function cachesFor(github) {
  if (!github || typeof github !== 'object' || typeof github.noteCacheHit !== 'function' || typeof github.repository !== 'string') return null;
  let entry = clientCaches.get(github);
  if (!entry) {
    entry = {trees: new Map(), ancestors: new Map()};
    clientCaches.set(github, entry);
  }
  return entry;
}

export function clearCanonicalCaches() {
  clientCaches = new WeakMap();
}

/**
 * True when `ancestorSha` is `descendantSha` or one of its first-class ancestors
 * at most MAX_CANONICAL_ANCESTOR_LAG commits behind. Equal SHAs make no API call.
 * GitHub 404 (unknown/unrelated commit) => false. Any other failure throws.
 */
export async function isCanonicalAncestor(github, ancestorSha, descendantSha) {
  requireCommit(ancestorSha, 'ancestor');
  requireCommit(descendantSha, 'descendant');
  if (ancestorSha === descendantSha) return true;
  const cache = cachesFor(github);
  const cacheKey = cache && `${github.repository}:${ancestorSha}...${descendantSha}`;
  if (cache) {
    const cached = lruGet(cache.ancestors, cacheKey);
    if (cached !== undefined) {
      github.noteCacheHit();
      return cached;
    }
  }
  let c;
  try {
    c = await github.request(`/compare/${ancestorSha}...${descendantSha}`);
  } catch (error) {
    if (error?.message === 'GitHub 404') return false;
    throw error;
  }
  if (!c || typeof c !== 'object') throw Error('Malformed GitHub compare response');
  const ok = (c.status === 'ahead' || c.status === 'identical') && c.behind_by === 0 &&
    c.merge_base_commit?.sha === ancestorSha && Number.isSafeInteger(c.ahead_by) &&
    c.ahead_by >= 0 && c.ahead_by <= MAX_CANONICAL_ANCESTOR_LAG;
  if (cache) lruSet(cache.ancestors, cacheKey, ok, ANCESTOR_CACHE_MAX);
  return ok;
}

/** Validate a complete, non-truncated recursive tree with unique string paths. */
export function requireCompleteTree(tree) {
  if (!tree || tree.truncated !== false || !Array.isArray(tree.tree) ||
      !tree.tree.every(e => e && typeof e.path === 'string' && e.path.length > 0 && typeof e.type === 'string') ||
      new Set(tree.tree.map(e => e.path)).size !== tree.tree.length)
    throw Error('Complete immutable tree with unique paths required');
  return tree;
}

/**
 * Whether a tree entry blocks adding a regular file at `path`: the same path,
 * anything beneath `path` (it would have to be a directory), or a non-directory
 * (blob, symlink, submodule) at any parent of `path`. Ordinary parent
 * directories (`research`, `research/submissions`) never collide.
 */
export function entryCollides(entry, path) {
  if (entry.path === path || entry.path.startsWith(path + '/')) return true;
  return entry.type !== 'tree' && path.startsWith(entry.path + '/');
}

/** Pure path relation, regardless of entry type. */
export function pathsCollide(a, b) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

export function pathsAbsentFromTree(tree, paths) {
  requireCompleteTree(tree);
  if (!Array.isArray(paths) || !paths.length || !paths.every(p => typeof p === 'string' && p.length > 0 && !p.endsWith('/')))
    throw Error('Contribution paths required');
  return !tree.tree.some(entry => paths.some(p => entryCollides(entry, p)));
}

export const canonicalTreeHasAnyPath = (tree, paths) => !pathsAbsentFromTree(tree, paths);

/** Every path a contribution with this record path could add (for callers without the record bytes). */
export function submissionSlugCandidatePaths(submissionPath) {
  const m = typeof submissionPath === 'string' && submissionPath.match(RECORD_PATH);
  if (!m) throw Error('Valid research/submissions/<slug>.json path required');
  return [submissionPath, `research/artifacts/${m[1]}.json`, `research/notes/${m[1]}.md`];
}

/** True when `paths` is exactly one record plus its matching artifact or note. */
export function contributionPathPair(paths) {
  if (!Array.isArray(paths) || paths.length !== 2) return false;
  const record = paths.find(p => RECORD_PATH.test(p)), artifact = paths.find(p => p !== record);
  const r = record?.match(RECORD_PATH), a = artifact?.match(ARTIFACT_PATH);
  return Boolean(r && a && a[2] === r[1] && ((a[1] === 'artifacts' && a[3] === 'json') || (a[1] === 'notes' && a[3] === 'md')));
}

export async function readCanonicalTree(github, treeSha) {
  requireCommit(treeSha, 'tree');
  const cache = cachesFor(github);
  const cacheKey = cache && `${github.repository}:${treeSha}`;
  if (cache) {
    const cached = lruGet(cache.trees, cacheKey);
    if (cached !== undefined) {
      github.noteCacheHit();
      return structuredClone(cached);
    }
  }
  const tree = await github.request(`/git/trees/${treeSha}?recursive=1`);
  requireCompleteTree(tree);
  if (tree.sha !== treeSha) throw Error('Complete immutable tree with unique paths required');
  if (cache) lruSet(cache.trees, cacheKey, structuredClone(tree), TREE_CACHE_MAX);
  return tree;
}

/** Recursive tree of an exact commit. */
export async function readCommitTree(github, commitSha, {readCommit = sha => github.commit(sha), readTree = sha => readCanonicalTree(github, sha)} = {}) {
  requireCommit(commitSha, 'tree owner');
  const commit = await readCommit(commitSha);
  if (commit?.sha !== commitSha || !isCommit(commit.tree?.sha)) throw Error('Immutable commit and tree binding required');
  return readTree(commit.tree.sha);
}

/**
 * Whether the branch ruleset requires PRs to be up to date before merging
 * (strict required status checks). Strict tracks keep exact-base semantics, so
 * nothing upstream of the merge accepts a claim the executor would refuse.
 * Reads the public branch-rules endpoint; failures propagate.
 */
export async function requiresUpToDateBranch(github, branch) {
  const rules = await github.request(`/rules/branches/${encodeURIComponent(branch)}?per_page=100`);
  if (!Array.isArray(rules) || rules.length === 100) throw Error('Complete branch rule snapshot required');
  return rules.some(rule => rule?.type === 'required_status_checks' && Boolean(rule.parameters?.strict_required_status_checks_policy));
}

/**
 * Whether a contribution signed on `signedBase` can still merge on `canonicalHead`.
 * Returns {ok:true} or {ok:false, reason:'non-ancestor'|'pr-base'|'strict-branch'|'path-collision'}.
 * `isAncestor`, `upToDateRequired` and `loadTree` may be memoized by callers scanning many claims.
 */
export async function ancestorSnapshotCurrent({
  github, branch, signedBase, prBase, canonicalHead, paths,
  isAncestor = (a, b) => isCanonicalAncestor(github, a, b),
  upToDateRequired = () => requiresUpToDateBranch(github, branch),
  loadTree = () => readCommitTree(github, canonicalHead),
}) {
  requireCommit(canonicalHead, 'canonical head');
  if (!await isAncestor(signedBase, canonicalHead)) return {ok: false, reason: 'non-ancestor'};
  if (prBase !== undefined && prBase !== signedBase && prBase !== canonicalHead && !await isAncestor(prBase, canonicalHead))
    return {ok: false, reason: 'pr-base'};
  if (canonicalHead !== signedBase) {
    if (await upToDateRequired()) return {ok: false, reason: 'strict-branch'};
    if (!pathsAbsentFromTree(await loadTree(), paths)) return {ok: false, reason: 'path-collision'};
  }
  return {ok: true};
}

/** Open-claim liveness from the signed record path only (no record bytes needed). */
export async function openClaimStillMergeable({github, claim, pr, canonicalHead, isAncestor, upToDateRequired, loadTree}) {
  if (pr?.mergeable === false) return {ok: false, reason: 'conflict'};
  const head = canonicalHead ?? await github.branchHead(claim.branch);
  return ancestorSnapshotCurrent({github, branch: claim.branch, signedBase: claim.base, prBase: pr?.base?.sha, canonicalHead: head,
    paths: submissionSlugCandidatePaths(claim.submission_path),
    ...(isAncestor ? {isAncestor} : {}), ...(upToDateRequired ? {upToDateRequired} : {}), ...(loadTree ? {loadTree} : {})});
}

const entryMap = tree => new Map(requireCompleteTree(tree).tree.filter(e => e.type !== 'tree').map(e => [e.path, e]));
const sameEntry = (a, b) => Boolean(a && b) && a.sha === b.sha && a.mode === b.mode && a.type === b.type;

/**
 * The two paths a one-commit contribution adds relative to its base, or null when
 * the diff is anything other than one new record plus its matching new artifact
 * as plain 100644 blobs (no modifications, deletions, symlinks or submodules).
 */
export function addedContributionPaths(baseTree, headTree) {
  const baseMap = entryMap(baseTree), headMap = entryMap(headTree);
  const changed = [...new Set([...baseMap.keys(), ...headMap.keys()])].filter(p => !sameEntry(baseMap.get(p), headMap.get(p)));
  return changed.length === 2 && contributionPathPair(changed) &&
    changed.every(p => !baseMap.has(p) && headMap.get(p)?.type === 'blob' && headMap.get(p)?.mode === '100644' && isCommit(headMap.get(p)?.sha))
    ? changed.sort() : null;
}

/**
 * Prove that `mergeSha` merged exactly the approved one-commit contribution
 * `headSha` (signed on `baseSha`) into the canonical branch.
 * - exact-base merge: merge = [base, head] and merge tree == head tree;
 * - ancestor-snapshot merge (allowAncestor): merge = [P, head] with base a bounded
 *   canonical ancestor of P, head adding exactly two new 100644 blobs that are
 *   absent from P, and merge tree == P tree + those two blobs, nothing else.
 * Verification failures throw CanonicalMergeMismatch; API failures propagate.
 */
export async function verifyCanonicalMergeCommit({github, branch, headSha, baseSha, mergeSha, checkCanonicalBranch = true, allowAncestor = true,
 readCommit = sha => github.commit(sha), readTree = sha => readCanonicalTree(github, sha)}) {
  requireCommit(headSha, 'head'); requireCommit(baseSha, 'base'); requireCommit(mergeSha, 'merge');
  const [head, merge, onBranch] = await Promise.all([
    readCommit(headSha), readCommit(mergeSha),
    checkCanonicalBranch ? github.canonicalMerge(branch, mergeSha) : true,
  ]);
  mismatch(onBranch === true, 'Merge commit is not on the canonical branch');
  mismatch(head?.sha === headSha && head.parents?.length === 1 && head.parents[0]?.sha === baseSha,
    'Approved head must be one commit directly on its signed base');
  mismatch(merge?.sha === mergeSha && merge.parents?.length === 2 && merge.parents[1]?.sha === headSha,
    'Merge commit does not bind the approved head');
  const parent0Sha = merge.parents[0]?.sha;
  if (parent0Sha === baseSha) {
    mismatch(isCommit(head.tree?.sha) && head.tree.sha === merge.tree?.sha, 'Exact-base merge tree differs from the approved head tree');
    return {head, merge, mode: 'exact-base'};
  }
  mismatch(allowAncestor && isCommit(parent0Sha), 'Merge commit does not bind the approved base');
  mismatch(await isCanonicalAncestor(github, baseSha, parent0Sha), 'Signed base is not a bounded canonical ancestor of the merge base');
  const [baseCommit, parent0] = await Promise.all([readCommit(baseSha), readCommit(parent0Sha)]);
  mismatch(baseCommit?.sha === baseSha && parent0?.sha === parent0Sha &&
    [head, merge, baseCommit, parent0].every(c => isCommit(c.tree?.sha)), 'Immutable commit and tree bindings required');
  const [headTree, baseTree, parent0Tree, mergeTree] = await Promise.all(
    [head, baseCommit, parent0, merge].map(c => readTree(c.tree.sha)));
  const added = addedContributionPaths(baseTree, headTree);
  mismatch(added, 'Approved head must add exactly one record and its matching artifact as new regular files');
  const headMap = entryMap(headTree), parent0Map = entryMap(parent0Tree), mergeMap = entryMap(mergeTree);
  mismatch(pathsAbsentFromTree(parent0Tree, added), 'Contribution path already exists on the canonical merge base');
  mismatch(mergeMap.size === parent0Map.size + 2 &&
    [...parent0Map].every(([p, entry]) => sameEntry(entry, mergeMap.get(p))) &&
    added.every(p => sameEntry(mergeMap.get(p), headMap.get(p))),
  'Merge tree must equal the canonical merge base plus exactly the approved files');
  return {head, merge, mode: 'ancestor-snapshot', added};
}
