// These tracks use the submitted claim's pre-verification as their only hosted Lean check.
// Match the trusted track identity, never a fork, issue author or PR-supplied setting.
const tracks=new Set([
 'muncleuscles/verified-ethereum',
 'muncleuscles/pq-evm-blueprints',
 'muncleuscles/post-quantum-signatures',
 'muncleuscles/keccak-proving',
 'muncleuscles/pq-theory',
]);

export const requiresSubmittedClaim=repository=>tracks.has(repository?.toLowerCase());
export const STATIC_PREFLIGHT_TITLE='Static checks passed · submit a claim for hosted Lean';
