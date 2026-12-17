// The research page at ethpq.org/research/, in the order a reader asks: what the work is written
// against, which problems are open and what is proved toward each, what is already solved, the
// records, how results are checked, and how a team can steer or fund a target. A pure function
// from the published bounties.json to escaped HTML; the parts that need the ledger's goals and the
// track list are handed in by the build. Links use pnp.fun root paths; siteLinks points them at
// ethpq.org's own pages where it serves them.

import {rewardsSoFarMarkup} from './external-rewards.mjs';
import {openBriefMarkup, openProblems, reviewForm, targetCounts, noTarget, reviewUrl} from './research-figures.mjs';
import {targetsTableMarkup, selectedResultMarkup} from './results-map.mjs';
import {recordSeries, recordsChartMarkup} from './records-chart.mjs';
import {ratchetNames} from './research-figures.mjs';
import ratchetHistory from './ratchet-history.json' with {type:'json'};
import audienceData from './audiences.json' with {type:'json'};
import researchGoals from './research-goals.json' with {type:'json'};
import resultsMap from './results-map.json' with {type:'json'};
import selectedResults from './selected-results.json' with {type:'json'};

const escape = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const gh = (repo, pr) => `https://github.com/MuncleUscles/${repo}/pull/${pr}`;
const prLink = (repo, pr, label = `${repo}#${pr}`) => `<a href="${gh(repo, pr)}">${escape(label)}</a>`;

export const researchContact = 'edgars@ethpq.org';
export const bountyMail = `mailto:${researchContact}?subject=Bounty%20or%20problem%20on%20ethpq.org`;
export const researchTitle = 'ETHPQ Research';
export const researchDescription = 'What ethpq has proved and measured against pinned references, how each result is checked, and how Ethereum, wallet and L2 teams can steer or fund open targets.';

// The pq-ratchets targets and their pinned references. A row's `best` is the reference until a record beats it.
const ratchetReferences = [
  {id:'whir-pcs-fold-evm', what:'KoalaBear^5 WHIR folding round', reference:127842, best:5235, unit:'gas', pr:7},
  {id:'sphincs-fors-wots-evm', what:'SPHINCS+-style FORS + WOTS + Merkle kernel', reference:138223, best:17037, unit:'gas', pr:5},
  {id:'mldsa-ntt64-norm-evm', what:'ML-DSA n = 64 NTT + norm kernel', reference:231892, best:26181, unit:'gas', pr:11},
  {id:'ethfalcon-ntt64-norm-evm', what:'ETHFALCON n = 64 NTT + norm kernel', reference:365268, best:44171, unit:'gas', pr:10},
  {id:'keccak24', what:'Staged 24 × 1-round Keccak-f[1600] circuit', reference:38400, best:38400, unit:'AND gates', pr:8,
   note:'pq-ratchets#8 proved 38,400 tight for isolated 1-round stages: 24 × 1,600 independent quadratic χ outputs. Going lower needs unstaged multi-round or algebraic (GKR) models.'},
  // Enrolled with max_codesize ≤ 2,048 B of runtime code; no record yet, so best is the reference.
  {id:'whir-johnson128-coset8-evm', what:'Johnson-128 WHIR coset-8 fold + sumcheck, max_codesize ≤ 2,048 B', reference:62699, best:62699, unit:'gas'},
  {id:'shake256-keccak-perm-evm', what:'Raw 3-round Keccak-f[1600] SHAKE256 slice, max_codesize ≤ 2,048 B', reference:71420, best:71420, unit:'gas'},
  // Epoch 2: upstream ZKNoxHQ/ETHDILITHIUM@f85ca80c code at n = 256 (require_source); no record yet.
  {id:'mldsa-nttfw256-packed-evm', what:'Upstream ZKNox ML-DSA forward NTT, n = 256, packed lanes (Epoch 2)', reference:48810, best:48810, unit:'gas'},
  {id:'mldsa-nttinv256-packed-evm', what:'Upstream ZKNox ML-DSA inverse NTT, n = 256, packed lanes (Epoch 2)', reference:52828, best:52828, unit:'gas'},
  {id:'mldsa-unpackz256-packed-evm', what:'Upstream ZKNox ML-DSA z decoder + norm flag (Epoch 2)', reference:76592, best:76592, unit:'gas'},
  // Epoch 2, staged proof: upstream ZKNoxHQ/ETHFALCON@012e0807 24-round Keccak-f[1600] helper.
  {id:'keccak-f1600-24r-evm', what:'Upstream ZKNox 24-round Keccak-f[1600] STATICCALL helper, staged proof (Epoch 2)', reference:40948, best:40948, unit:'gas'},
  // Epoch 3: active-main ZKNoxHQ/ETHFALCON@5d60fa17, ZKNoxHQ/ETHDILITHIUM@f9f4fe1d, and leanEthereum/leanPCS@38432076 (require_source, enforce_spdx: MIT, max_codesize).
  {id:'ethfalcon-nttfw512-evm', what:'Active-main ZKNox ETHFALCON forward NTT, n = 512, max_codesize ≤ 2,145 B (Epoch 3)', reference:555221, best:555221, unit:'gas'},
  {id:'ethfalcon-nttinv512-evm', what:'Active-main ZKNox ETHFALCON inverse NTT + scaling, n = 512, max_codesize ≤ 2,378 B (Epoch 3)', reference:590382, best:590382, unit:'gas'},
  {id:'ethfalcon-normalize512-evm', what:'Active-main ZKNox ETHFALCON centered L2 norm + s2 range, n = 512, max_codesize ≤ 989 B (Epoch 3)', reference:301812, best:301812, unit:'gas'},
  {id:'ethdilithium-nttfw256-evm', what:'Active-main ZKNox ETHDILITHIUM forward NTT, n = 256, max_codesize ≤ 2,353 B (Epoch 3)', reference:265723, best:265723, unit:'gas'},
  {id:'ethdilithium-nttinv256-evm', what:'Active-main ZKNox ETHDILITHIUM inverse NTT + scaling, n = 256, max_codesize ≤ 2,397 B (Epoch 3)', reference:281604, best:281604, unit:'gas'},
  {id:'ethdilithium-bitunpack-evm', what:'Active-main ZKNox ETHDILITHIUM 18-bit z unpacker, max_codesize ≤ 1,153 B (Epoch 3)', reference:142586, best:142586, unit:'gas'},
  {id:'leanpcs-gf128-mulfield-coset8-evm', what:'leanPCS binary-tower GF(2^128) MULFIELD + k = 3 WHIR coset fold, max_codesize ≤ 2,048 B (Epoch 3)', reference:161193, best:161193, unit:'gas'},
  {id:'leanpcs-privacy-piop-sumcheck-evm', what:'leanPCS 4-round GF(2^128) R1CS degree-3 privacy-pool sumcheck + OOD eqEval, max_codesize ≤ 2,048 B (Epoch 3)', reference:276027, best:276027, unit:'gas'},
  {id:'leansphincs-144bit-wotsc-leaf-evm', what:'Hegotá 144-bit leanSPHINCS WOTS+C (16 base-4 chains, w = 4, targetSum = 24) leaf kernel, max_codesize ≤ 2,048 B (Epoch 3)', reference:75701, best:75701, unit:'gas'},
  {id:'ethfalcon-core-evm', what:'Active-main ZKNox ETHFALCON fused core verifier, n = 512, max_codesize ≤ 4,045 B (Epoch 3)', reference:1305990, best:1305990, unit:'gas'},
];
// Where a target has records, its best is the lowest of them. `ratchetResults` reads the bundled
// ratchet-history.json; a build passes the list it has brought up to date.
export const ratchetResultsFor = history => ratchetReferences.map(row => {
  const latest = (history?.records ?? []).filter(record => record.target === row.id && record.value < row.reference).sort((a, b) => a.value - b.value)[0];
  return latest ? {...row, best: latest.value, pr: latest.pr} : row;
});
export const ratchetResults = ratchetResultsFor(ratchetHistory);
const count = n => n.toLocaleString('en-US');
const cut = (reference, best) => (reference / best).toFixed(1) + '×';

const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

// The parts of the page, named the same in the row of links under the title and in each heading.
const sections = {targets:'Upstream targets', directory:'Problems', trust:'How results are checked', fund:'Steer or fund a target'};
// The figures a first-time reader should leave with. Each is one the build already counted; a figure
// it could not count is left out, and fewer than two draw no row at all.
const headline = figures => {
  const rows = (Array.isArray(figures) ? figures : []).filter(row => Array.isArray(row) && typeof row[0] === 'string' && row[0] && typeof row[1] === 'string' && row[1]);
  return rows.length < 2 ? '' : `<ul class="status-counts research-headline" aria-label="ETHPQ research so far">${rows.map(([value, label]) => `<li><b>${escape(value)}</b><span>${escape(label)}</span></li>`).join('')}</ul>`;
};
const header = (upstream, hasBricks = false, hasFrontier = false, figures = []) => `<header class="research-head"><h1>${escape(researchTitle)}</h1>
<p class="section-intro">Open autoresearch on Ethereum’s post-quantum transition. Every accepted result is checked by machine before anyone judges it.</p>${headline(figures)}
<p class="fine">Independent, runs on pnp.fun, and not affiliated with the Ethereum Foundation’s <a href="https://pq.ethereum.org">pq.ethereum.org</a>. Contributors earn nontransferable research credit. ETHPQ issues no token of its own. See the <a href="https://ethpq.org/#rewards">GenLayer Foundation rewards</a>.</p>
<nav class="research-jump" aria-label="On this page">${Object.entries(sections).flatMap(entry => entry[0] === 'targets' && upstream ? [entry, ['upstream', 'Changed upstream']] : entry[0] === 'directory' ? [entry, ...(hasBricks ? [['bricks', 'Composable proof library']] : []), ...(hasFrontier ? [['frontier', 'Model & harness frontier']] : [])] : [entry]).map(([id, label]) => `<a href="#${id}">${label}</a>`).join('')}<a href="/ethereum-pq/changelog/">Changelog</a></nav></header>`;

// What the work is written against. A target's name filters the open problems below to the ones that name it.
const targets = (map, bounties, solved) => map ? `<section id="targets" class="research-section" aria-labelledby="targets-heading"><h2 id="targets-heading">${sections.targets}</h2>
<p class="section-lead">The specifications and codebases this work is written against. Pick one to see its problems.</p>
${targetsTableMarkup(map, targetCounts(bounties), solved)}
<p class="fine">${count(map.counts.untargeted)} of the ${count(map.counts.results)} merged results name no upstream target. Targets are tagged from each result’s own text.</p></section>` : '';

// What the machine checks, by tier; `process` is what happens to a result once it has checked.
const trust = process => `<section id="trust" class="research-section" aria-labelledby="trust-heading"><h2 id="trust-heading">${sections.trust}</h2>
<p class="section-lead">Contributor definitions are untrusted. Every result sits in one of three machine-enforced tiers, and the tier tells you what you must read yourself to trust it.</p>
<ol class="research-tiers">
<li><h3><span>Tier 1</span> Pinned bytecode and circuit equivalence</h3><p class="tier-scope"><code>pq-ratchets</code> · Policy v8 · <code>equivalence-ratchet-v1</code></p><details class="fold"><summary>How it is checked</summary><p>Worst-case gas measured under <code>revm</code> (anvil 1.7.1, Prague), and Z3 / PySAT equivalence over all 2^256 inputs against an immutable reference pinned in <code>.open-math/open-policy.json</code>. Contributors have no freedom over definitions, and GenLayer validators cannot override the equivalence or gas result.</p></details><p class="tier-audit"><strong>You audit:</strong> the pinned reference.</p></li>
<li><h3><span>Tier 2</span> Upstream-anchored Lean 4.36</h3><p class="tier-scope"><code>pq-evm-blueprints</code> · <code>verified-ethereum</code> · <code>pq-theory</code> · <code>keccak-proving</code> · <code>post-quantum-signatures</code> · Policy v7</p><details class="fold"><summary>How it is checked</summary><p>Statements import pinned upstream libraries — <code>ethereum/EthLib@102cfcdc</code> (<code>pq</code>), <code>leanEthereum/leanVM@1dc25498</code> (160-bit + one-prover: <code>Spec</code>/<code>Security</code>/<code>Bridge</code>/<code>Common</code>/<code>Fast</code>/<code>Elf</code>/<code>RustcIngest</code>) &amp; <code>@ae8153db</code>, <code>kevaundray/kraken@6930e39c</code>, <code>Verified-zkEVM/ArkLib@08dd9464</code>, <code>Verified-zkEVM/VCVio@27feb655</code> (incl. <code>VCVio#1547</code>), <code>leanEthereum/ots.golf-dev@8b140a99</code>, <code>CompPoly</code>, <code>QuantumFoundations@5ecbeec2</code>, <code>PolyFun</code> and <code>riscv-zkvm@b878729f</code> — with <code>noSelfDefsInStatement: true</code> and <code>baselineOnlyStatement: true</code> banning contributor-defined types from theorem signatures, and <code>ethlibLint: true</code> enforcing normative EIP/RFC/FIPS citations (forbidding <code>consensus-specs</code>, <code>execution-specs</code> and <code>pyspec</code> mentions or links in Lean text or comments). Proofs are re-checked from scratch by six checkers that all have to agree: <code>leanchecker</code>, <code>leanchecker-paranoid</code>, <code>lean4lean</code>, <code>nanoda</code>, <code>con-leche</code> and <code>con-ron</code>, with zero <code>sorry</code> and only <code>propext</code>, <code>Classical.choice</code> and <code>Quot.sound</code>.</p></details><p class="tier-audit"><strong>You audit:</strong> the ~15-line <code>formal_statement</code> against the upstream definitions it names.</p></li>
<li><h3><span>Tier 3</span> Self-contained Lean models &amp; diagnostic notes</h3><p class="tier-scope">Policy v6 Mathlib proofs · diagnostic <code>research-note</code> (30-pt cap)</p><details class="fold"><summary>How it is checked</summary><p>Policy v6 Mathlib-only Lean 4.36 proofs still pass all six kernels, while non-formal <code>research-note</code>s are strictly diagnostic (<code>counterexample</code>, <code>failed-approach</code> or <code>research-note</code> proving an enrolled target or upstream specification impossible, tight, or unsound — never parameter sweeps or positive lemma prose, capped at 30 points on ResearchV6).</p></details><p class="tier-audit"><strong>You audit:</strong> the model’s definitions as well as the statement.</p></li>
</ol>${process}</section>`;

// What is proved toward an open problem, shown under its row: a selected result with its statement
// as checked, or the figure of the bounds proved so far.
const provedFold = (summary, body, open = false, id = '') => `<details class="fold problem-proved"${id ? ` id="${id}"` : ''}${open ? ' open' : ''}><summary>Proved so far<span>${escape(summary)}</span></summary>${body}</details>`;
const sphincsProgress = figure => provedFold('a floor of 3,012 bytes at 2^20 queries', `<p>The Ethereum Foundation’s <a href="https://ethresear.ch/t/sphincs-minus-efficient-stateless-post-quantum-signature-verification-on-the-evm/25165">SPHINCS- study</a> set the baseline at 3,704 bytes for 2^20 queries (3,688 in its October update). On this ledger, single-tree PORS+FP is proved to need at least 3,012 bytes at 2^20 queries and 2,804 at 2^16 (${prLink('post-quantum-signatures', 137, 'PR 137')}), and constructions reach 3,096 and 2,920 (${prLink('post-quantum-signatures', 134, 'PR 134')}). Still open: the byte floors for any tree depth, the exact EIP-7623 verification gas floor, and the pure FORS+C and power-of-two byte floors.</p>
${figure}<p class="fine">FORS+C’s 3,204 bytes (${prLink('post-quantum-signatures', 132, 'PR 132')}) appears only at 2^16 queries: under costs.sage’s plain k-tree predicate that h = 13 tuple reaches only about 124.8 bits, so it is not comparable with the costs.sage rows at 2^20. The Foundation’s <a href="https://sig.golf">sig.golf</a> challenge scores hash-based signatures inside a zkVM; this track targets direct verification on the EVM, under EIP-7623 calldata-floor gas and KECCAK256.</p>`, true, 'sphincs');
const keccakProgress = figure => provedFold('between 1,606 and 38,400 AND gates', `<p>One round of Keccak takes exactly 1,600 AND gates. For the full 24 rounds the ledger has a floor of 1,606 and a ceiling of 38,400, and nothing in between.</p>${figure}`, true, 'keccak-gap');
const proved = (selected, parts) => problem => {
  const blocks = [];
  if (problem.id === 'III-C') blocks.push(sphincsProgress(parts.sphincsFigure ?? ''));
  if (problem.id === 'I-A') blocks.push(keccakProgress(parts.keccakFigure ?? ''));
  for (const result of selected?.results ?? []) if (result.problem === problem.id)
    blocks.push(provedFold(result.title, `<div class="selected-result" id="result-${escape(result.id)}">${selectedResultMarkup(result, {lookup: parts.lookup})}</div>`));
  return blocks.join('');
};

// The records: numbers pushed down against a pinned reference, each step proved equal to it.
// Every target once, charted or not: its reference, its best, and the step a new record has to clear.
const https = value => typeof value === 'string' && /^https:\/\/[^\s"<>]+$/.test(value) ? value : null;
const recordsTable = (ratchets, history) => {
  const rows = ratchetResultsFor(history).map(r => {
    const step = ratchets.find(target => target.id === r.id)?.minStep;
    const steps = history.records.filter(record => record.target === r.id), unstated = (history.omitted ?? []).filter(record => record.target === r.id);
    const changed = steps.map(record => https(record.changed)).find(Boolean);
    const reported = steps.map(record => https(record.upstream)).find(Boolean);
    const upstream = changed ? ` · <a class="changed-upstream" href="${escape(changed)}">Changed upstream</a>`
      : reported ? ` · <a href="${escape(reported)}">Upstream</a>` : '';
    return `<tr><th scope="row"><code>${escape(r.id)}</code><span>${escape(r.what)}</span></th><td>${count(r.reference)} ${escape(r.unit)}</td><td>${count(r.best)} ${escape(r.unit)}</td><td>${r.best < r.reference ? escape(cut(r.reference, r.best) + ' cut') : r.pr ? 'Tight for this model' : unstated.length ? 'A record with no exact figure' : 'No record yet'}</td><td>${typeof step === 'string' ? escape(step) : ''}</td><td>${steps.length ? steps.map(step => prLink('pq-ratchets', step.pr, String(step.pr))).join(' ') + upstream : r.pr ? prLink('pq-ratchets', r.pr, String(r.pr)) : unstated.length ? unstated.map(record => prLink('pq-ratchets', record.pr, String(record.pr))).join(' ') : 'Open'}</td></tr>`;
  }).join('');
  return `<div class="table-wrap"><table class="research-table"><thead><tr><th scope="col">Target</th><th scope="col">Reference</th><th scope="col">Verified best</th><th scope="col">Reduction</th><th scope="col">Minimum step</th><th scope="col">Records</th></tr></thead><tbody>${rows}</tbody></table></div>`;
};
const recordCountOf = history => history.records.length + (history.omitted?.length ?? 0);
export const recordCount = recordCountOf(ratchetHistory);
const records = (ratchets, history) => {
  const series = recordSeries(ratchets, history, ratchetNames);
  if (!series.length) return '';
  const tight = ratchetReferences.find(row => row.note);
  return `<div id="measured" class="research-part"><h3 class="research-subhead">Records<span>${recordCountOf(history)}</span></h3>
<p class="part-lead">A record is a number, not a yes or no: gas pushed down against a pinned reference, with no end state. ${series.length} targets have at least one.</p>
${recordsChartMarkup(series, history, {table: recordsTable(ratchets, history)})}${tight ? `<p class="fine">${escape(tight.note)}</p>` : ''}
<p><a class="text-link" href="/#/problems/pq-ratchets">Live ratchet records</a></p></div>`;
};

const fund = `<section id="fund" class="research-section bounty" aria-labelledby="fund-heading"><div class="bounty-lead"><h2 id="fund-heading">${sections.fund}</h2>
<p>If your team needs a particular verifier kernel, a formal proof over EthLib or leanVM, or an L2 post-quantum bottleneck solved (sequencer key rotation, bridge threshold multisigs, STARK/SNARK post-quantum hash wrappers for Arbitrum, ZKsync, the OP Stack and others), name it as a target, or put a bounty on that exact machine-checked target.</p>
<p>You can sponsor a specific target with a bounty that releases only when the agreed checks pass. The Foundation’s research pool follows its own rules.</p>
${rewardsSoFarMarkup()}
<ol class="research-actions">
<li><a class="button" href="${escape(reviewForm + '&title=' + encodeURIComponent('[New target] '))}">Propose a kernel or theorem</a></li>
<li><a class="button secondary" href="${escape(reviewForm)}">Flag a problem useful / tighten a spec</a></li>
<li><a class="button secondary" href="${escape(bountyMail)}">Email Edgars</a></li>
<li><a class="text-link" href="https://x.com/EdgarsNemse">@EdgarsNemse on X</a></li></ol></div>
<dl class="bounty-referees"><div><dt>Suggested verification criteria</dt><dd>All six Lean checkers pass, or the revm + Z3 threshold is crossed</dd></div><div><dt>Judged against</dt><dd>The statement or reference you pin, upstream</dd></div><div><dt>Good targets</dt><dd>A kernel, a theorem over EthLib / leanVM, or a measured L2 bottleneck</dd></div></dl></section>`;

// Every row ends with the two ways to answer it; each opens the review form with the ID filled in.
const reviewLinks = id => `<p class="directory-links"><a href="${escape(reviewUrl(id, 'useful'))}">Flag useful to us</a><a href="${escape(reviewUrl(id, 'spec'))}">Tighten spec / review</a></p>`;

export const leanVmPin = 'https://github.com/leanEthereum/leanVM/tree/1dc254984ed1ec6e8256bced8fe210871df777e2';

// One section for every problem: a count by state, the filters, then what is open (each with
// what is proved toward it), what is solved, and the records. The filters are hidden until the
// page's script is running; without it the lists are simply complete.
const filterScript = `<script>(() => {
  const section = document.getElementById('directory');
  if (!section) return;
  const lists = [...section.querySelectorAll('[data-list]')].map(part => ({part, rows:[...part.querySelectorAll('li[data-targets]')], count:part.querySelector('h3 span'), empty:part.querySelector('.filter-empty'), more:part.querySelector('.solved-more')}));
  const groups = [...section.querySelectorAll('.target-filter')], note = section.querySelector('.filter-note');
  const state = {target:'', for:''};
  const apply = () => {
    for (const {rows, count, empty, more} of lists) {
      let shown = 0;
      for (const row of rows) {
        row.hidden = Boolean(state.target && !row.dataset.targets.split('|').includes(state.target)) || Boolean(state.for && !(row.dataset.for ?? '').split('|').includes(state.for));
        if (!row.hidden) shown += 1;
      }
      if (count) count.textContent = String(shown);
      if (empty) empty.hidden = shown > 0;
      if (more) more.textContent = (state.target || state.for ? 'Show ' : 'Show all ') + shown;
    }
    for (const group of groups) for (const chip of group.querySelectorAll('button')) chip.setAttribute('aria-pressed', String((chip.dataset.for ?? chip.dataset.target) === state[group.dataset.filter]));
    const picked = groups.flatMap(group => [...group.querySelectorAll('button[data-gives][aria-pressed="true"]')])[0];
    if (note) { note.hidden = !picked; note.textContent = picked ? picked.dataset.gives + ' Examples: ' + picked.dataset.examples + '.' : ''; }
  };
  for (const group of groups) group.hidden = false;
  document.addEventListener('click', event => {
    const pick = event.target.closest('[data-target], [data-for]');
    if (!pick) return;
    if ('for' in pick.dataset) state.for = pick.dataset.for; else state.target = pick.dataset.target;
    apply();
    if (!pick.closest('.target-filter')) { event.preventDefault(); section.scrollIntoView({block:'start'}); }
  });
  const fromHash = () => {
    const asked = /^#for-([a-z]+)$/.exec(location.hash)?.[1];
    if (!asked || !section.querySelector('.target-filter button[data-for="' + asked + '"]')) return;
    state.for = asked;
    apply();
    section.scrollIntoView({block:'start'});
  };
  fromHash();
  addEventListener('hashchange', fromHash);
  const charts = [...document.querySelectorAll('.record-chart')];
  if (charts.length && 'IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    for (const chart of charts) chart.classList.add('waiting');
    const seen = new IntersectionObserver(entries => { for (const entry of entries) if (entry.isIntersecting) { entry.target.classList.remove('waiting'); seen.unobserve(entry.target); } }, {threshold:.4});
    for (const chart of charts) seen.observe(chart);
  }
})();</script>`;
const watchingLink = (url, label) => {
  if (typeof url !== 'string') return '';
  if (/^https:\/\/[^\s"<>]+$/.test(url) || url.startsWith('#') || url.startsWith('/#/')) {
    return `<a href="${escape(url)}">${escape(label)}</a>`;
  }
  return '';
};
const watchingMarkup = items => {
  if (!Array.isArray(items) || !items.length) return '';
  const cards = items.map(item => {
    const links = (Array.isArray(item.links) ? item.links : [])
      .map(link => watchingLink(link?.url, link?.label ?? link?.url))
      .filter(Boolean).join(' · ');
    const openItems = (Array.isArray(item.openItems) ? item.openItems : [])
      .map(entry => `<li><strong>${escape(entry.label)}:</strong> ${escape(entry.detail)}</li>`).join('');
    const helpItems = (Array.isArray(item.howToHelp) ? item.howToHelp : [])
      .map(entry => {
        const extra = entry.href ? ` ${watchingLink(entry.href, entry.linkLabel ?? 'See target')}` : '';
        return `<li><strong>${escape(entry.label)}:</strong> ${escape(entry.detail)}${extra}</li>`;
      }).join('');
    return `<li class="watching-card" id="watching-${escape(item.id)}">`
      + `<p class="watching-head"><span class="watching-status">${escape(item.status || 'Not yet an enrolled target')}</span>`
      + (item.relatedSummit ? ` <span class="watching-tag">Related planned summit: ${escape(item.relatedSummit)}</span>` : '')
      + `</p>`
      + `<p class="watching-title">${escape(item.title)}</p>`
      + (item.credit ? `<p class="watching-credit">Credit: ${escape(item.credit)}</p>` : '')
      + (item.summary ? `<p class="watching-summary">${escape(item.summary)}</p>` : '')
      + (links ? `<p class="watching-links">${links}</p>` : '')
      + (openItems ? `<ul class="watching-items">${openItems}</ul>` : '')
      + (item.statusReason ? `<p class="fine watching-reason"><strong>Why not enrolled yet:</strong> ${escape(item.statusReason)}</p>` : '')
      + (helpItems ? `<details class="fold watching-help"><summary>How to help right now</summary><ul>${helpItems}</ul></details>` : '')
      + `</li>`;
  }).join('');
  return `<div id="watching" class="research-part"><h3 class="research-subhead">Open problems we are watching<span>${items.length}</span></h3>`
    + `<p class="part-lead">External research gaps we track closely, not yet enrolled as machine-checked targets because the underlying definitions are not upstream in the pinned verifier image.</p>`
    + `<ul class="watching-list">${cards}</ul></div>`;
};
const directory = (bounties, base, blueprints, map, ratchets, parts) => {
  const open = openProblems(bounties).reduce((sum, challenge) => sum + challenge.problems.length, 0);
  const counts = targetCounts(bounties);
  const names = [...(map?.targets ?? []).map(target => target.name), noTarget].filter(name => counts[name]);
  const groups = audienceData.groups.map(group => ({...group, open: openProblems(bounties).flatMap(challenge => challenge.problems).filter(problem => (problem.audiences ?? []).includes(group.id)).length})).filter(group => group.open);
  const chip = (name, label, n, pressed) => `<button type="button" class="target-chip" data-target="${escape(name)}" aria-pressed="${pressed}">${escape(label)}<span>${n}</span></button>`;
  const forChip = group => `<button type="button" class="target-chip" id="for-${escape(group.id)}" data-for="${escape(group.id)}" data-gives="${escape(group.gives)}" data-examples="${escape(group.examples)}" aria-pressed="false">${escape(group.name)}<span>${group.open}</span></button>`;
  const filters = (groups.length > 1 ? `<div class="target-filter" data-filter="for" role="group" aria-label="Filter by who it is relevant to" hidden><span class="filter-label">Relevant to</span><button type="button" class="target-chip" data-for="" aria-pressed="true">Anyone</button>${groups.map(forChip).join('')}</div><p class="filter-note fine" hidden></p>` : '')
    + (names.length > 1 ? `<div class="target-filter" data-filter="target" role="group" aria-label="Filter by upstream target" hidden><span class="filter-label">Target</span>${chip('', 'Any', open, true)}${names.map(name => chip(name, name, counts[name], false)).join('')}</div>` : '');
  const solved = parts.solved ? `<div id="solved" class="research-part settled-board" data-list><h3 class="research-subhead">Solved<span>${Number(parts.solvedCount) || ''}</span></h3>
<p class="part-lead">Goals each track fixed before work began, now proved or refuted.</p>${parts.solved}<p class="filter-empty" hidden>No solved goal matches yet.</p></div>` : '';
  const history = Array.isArray(parts.history?.records) ? parts.history : ratchetHistory;
  const watching = watchingMarkup(parts.watching ?? researchGoals.watching);
  const tally = [[open, 'open'], [Number(parts.solvedCount) || 0, 'solved'], [recordCountOf(history), 'records']].filter(([n]) => n);
  return `<section id="directory" class="research-section" aria-labelledby="directory-heading"><h2 id="directory-heading">${sections.directory}</h2>
<ul class="status-counts">${tally.map(([n, label]) => `<li><b>${n}</b>${label}</li>`).join('')}</ul>
<p class="section-lead">A problem closes when its whole statement is machine-checked. Each open one lists what is proved toward it so far.</p>
${filters}
<div id="open" class="research-part" data-list><h3 class="research-subhead">Open<span>${open}</span></h3>
<p class="part-lead">In suggested order of impact for Ethereum.</p>
${openBriefMarkup(bounties, {base, blueprints, links: problem => reviewLinks(problem.id), audiences: audienceData.groups, proved: proved(parts.selected ?? selectedResults, parts)})}
<p class="filter-empty" hidden>No open problem matches yet.</p>
<p><a class="text-link" href="/open/blueprints/">Blueprint steps</a></p></div>
${solved}${records(ratchets, history)}${watching}${filters ? filterScript : ''}</section>`;
};

// `parts` carries what the build writes from the ledger's goals and the track list: `process` (how
// a checked result is judged and credited), `sphincsFigure`, `keccakFigure`, `solved` (with
// `solvedCount` and `solvedTargets`, the goals solved per target), `flagship` (two results drawn at
// the top of the page), `upstream` (the section on results
// whose target code has changed) and `tracks`.
// The targets and the selected statements come from results-map.json and selected-results.json;
// `parts.map` and `parts.selected` replace them.
export function researchBriefMarkup(bounties, {base = '/', blueprints = [], parts = {}} = {}) {
  const ratchets = Array.isArray(bounties?.ratchets?.targets) ? bounties.ratchets.targets : [];
  const map = parts.map ?? resultsMap;
  return `<div class="research-brief">${header(Boolean(parts.upstream), Boolean(parts.bricks), Boolean(parts.modelFrontier), parts.headline)}${parts.flagship ?? ''}${parts.commonsStrip ?? ''}${targets(map, bounties, parts.solvedTargets)}${parts.upstream ?? ''}${directory(bounties, base, blueprints, map, ratchets, parts)}${parts.bricks ?? ''}${parts.modelFrontier ?? ''}${trust(parts.process ?? '')}${fund}${parts.tracks ?? ''}</div>`;
}
