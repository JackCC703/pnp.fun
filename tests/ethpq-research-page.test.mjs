import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bounties from '../public/open/bounties.json' with {type:'json'};
import resultsMap from '../public/open/results-map.json' with {type:'json'};
import {openBoardMarkup, openProblems, problemContext, reviewUrl, reviewForm} from '../public/open/research-figures.mjs';
import {researchBriefMarkup, ratchetResults, recordCount, bountyMail} from '../public/open/research-brief.mjs';
import {publishInitiativePages} from '../scripts/initiative-pages.mjs';
import {siteLinks} from '../public/open/initiative-origin.mjs';

const allPools = bounties.challenges.flatMap(challenge => challenge.subPools);
const pools = allPools.filter(pool => pool.status !== 'closed');
const targets = bounties.ratchets.targets;
// Targets pinned in the checker whose ledger enrollment is pending have no ledger record row yet.
const liveTargets = targets.filter(t => t.status !== 'enrollment-pending');
const banned = /royalt|payout|management fee|Wave|Season|co-sponsor/i;

const rendered = (options) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ethpq-research-'));
  publishInitiativePages(dir, 'abc123', undefined, false, undefined, undefined, options);
  const read = slug => fs.readFileSync(path.join(dir, slug, 'index.html'), 'utf8');
  const pages = {home: read('ethpq'), research: read('ethpq/research'), old: read('ethereum-pq/research')};
  fs.rmSync(dir, {recursive:true, force:true});
  return pages;
};

test('every open problem and live ratchet says why it matters and who it helps', () => {
  assert.equal(pools.length, 20);
  assert.equal(allPools.length, 23);
  assert.equal(targets.length, 21);   // 7 Epoch 1 + 4 Epoch 2 + 10 active-main Epoch 3, all enrolled
  // Every open problem carries a unique suggested rank 1..20: IV-H (#5604/EIP-8151 EL) first, IV-I (M5-v2) runner-up, I-D third, IV-G (#2060 CL tail) ninth.
  assert.deepEqual(pools.map(p => p.priorityRank).sort((a, b) => a - b), pools.map((_, i) => i + 1));
  const ranked = [...pools].sort((a, b) => a.priorityRank - b.priorityRank).map(p => p.id);
  assert.deepEqual(ranked, ['IV-H', 'IV-I', 'I-D', 'II-A', 'IV-D', 'III-A', 'III-B', 'III-E', 'IV-G', 'IV-C', 'II-D', 'II-B', 'II-C', 'III-C', 'I-E', 'I-C', 'IV-F', 'IV-E', 'I-A', 'I-B']);
  assert.deepEqual(pools.filter(p => p.priorityTag).map(p => [p.id, p.priorityTag]).sort(), [['IV-H', 'Recommended #1'], ['IV-I', 'Runner-up']]);
  const top = pools.find(p => p.id === 'IV-H'), second = pools.find(p => p.id === 'IV-I'), keccakTop = pools.find(p => p.id === 'I-D');
  assert.equal(top.acceptanceCriteria.length, 3);
  assert.equal(second.acceptanceCriteria.length, 3);
  assert.equal(keccakTop.acceptanceCriteria.length, 3);
  assert.ok(top.acceptanceCriteria[0].includes('ethlib-eip8151-ecrecover-optin-isolation-v2') && top.acceptanceCriteria[2].includes('ethlibLint: true'));
  assert.ok(second.acceptanceCriteria[0].includes('leanSphincs_evm_processMessage_iff_verify') && second.acceptanceCriteria[2].includes('ethlibLint: true'));
  assert.ok(keccakTop.acceptanceCriteria[0].includes('24 rounds') && keccakTop.acceptanceCriteria[1].includes('leanEthereum/leanVM@d3228718'));
  const clTail = pools.find(p => p.id === 'IV-G');
  assert.equal(clTail.acceptanceCriteria.length, 3);
  assert.ok(clTail.acceptanceCriteria[0].includes('quorumDriftWithin_pq') && clTail.acceptanceCriteria[2].includes('ethlibLint: true'));
  for (const item of [...pools, ...targets]) {
    assert.equal(typeof item.whyItMatters, 'string', item.id);
    assert.ok(item.whyItMatters.length >= 60 && item.whyItMatters.length <= 400, item.id);
    assert.ok(item.whyItMatters.split(/(?<=[.!?])\s+(?=[A-Z])/).length <= 3, item.id + ': one or two sentences');
    assert.doesNotMatch(item.whyItMatters, banned, item.id);
    assert.ok(Array.isArray(item.beneficiaries) && item.beneficiaries.length >= 2 && item.beneficiaries.length <= 4, item.id);
    for (const name of item.beneficiaries) assert.ok(typeof name === 'string' && name.trim() && !banned.test(name), item.id + ' ' + name);
    // Signals are optional; when present each names its kind and who gave it.
    for (const signal of item.signals ?? []) assert.ok(['useful', 'reviewed'].includes(signal.kind) && signal.by, item.id);
  }
});

test('the open list shows the why, the beneficiaries and a feedback link per row, escaped', () => {
  const html = openBoardMarkup(bounties, {base:'/'});
  assert.equal(html.split('<p class="problem-why">').length - 1, pools.length);
  assert.equal(html.split('<ul class="problem-tags" aria-label="Who benefits">').length - 1, pools.length);
  assert.equal(html.split('class="problem-feedback"').length - 1, pools.length);
  assert.ok(html.includes(`href="${reviewForm.replaceAll('&', '&amp;')}&amp;title=%5BResearcher%20review%5D%20III-C&amp;target=III-C">Flag useful / critique spec</a>`));
  assert.ok(html.includes('<li>Arbitrum / ZKsync / OP Stack</li>'));
  // A bare fixture renders no empty blocks.
  const bare = openBoardMarkup({challenges:[{number:1, title:'t', repositories:['x/y'], subPools:[{id:'A', title:'a'}]}]});
  assert.ok(!bare.includes('problem-why') && !bare.includes('problem-tags') && bare.includes('class="problem-feedback"'));
  // Data is escaped, and a signal links out only to an https page.
  const hostile = problemContext({whyItMatters:'<script>x</script> & "q"', beneficiaries:['<b>', '', 7], signals:[
    {kind:'useful', by:'Team <A>', url:'https://example.org/a'}, {kind:'reviewed', by:'B', url:'javascript:alert(1)'}, {kind:'bogus', by:'C'}, {kind:'useful'}]});
  assert.ok(hostile.includes('<p class="problem-why">&lt;script&gt;x&lt;/script&gt; &amp; &quot;q&quot;</p>'));
  assert.ok(hostile.includes('<li>&lt;b&gt;</li>') && hostile.split('<li').length - 1 === 3);
  assert.ok(hostile.includes('<li class="problem-signal useful"><a href="https://example.org/a">Useful to Team &lt;A&gt;</a></li>'));
  assert.ok(hostile.includes('<li class="problem-signal reviewed">Reviewed by B</li>') && !hostile.includes('javascript:'));
  assert.equal(problemContext({}), '');
  assert.equal(problemContext({signals:[{kind:'reviewed', by:'EthLib'}]}), '<ul class="problem-tags" aria-label="Who benefits"><li class="problem-signal reviewed">Reviewed by EthLib</li></ul>');
});

test('review links prefill the form with the exact ID, by intent', () => {
  assert.equal(reviewUrl('IV-B', 'useful'), reviewForm + '&title=%5BUseful%20to%20us%5D%20IV-B&target=IV-B');
  assert.equal(reviewUrl('keccak24', 'spec'), reviewForm + '&title=%5BSpec%20review%5D%20keccak24&target=keccak24');
  assert.equal(reviewUrl('a&b'), reviewForm + '&title=%5BResearcher%20review%5D%20a%26b&target=a%26b');
  assert.equal(reviewUrl(''), reviewForm);
});

test('ethpq.org home names one problem in plain words; researchers leave for the brief from the hero', () => {
  const {home} = rendered();
  const next = /<section id="next"[^>]*>([\s\S]*?)<\/section>/.exec(home)?.[1];
  assert.ok(next, 'next section present');
  // The top-ranked problem, in the plain words bounties.json gives it, and the way to the full list.
  const top = openProblems(bounties).flatMap(challenge => challenge.problems).find(problem => problem.priorityRank === 1);
  assert.ok(top.plainTitle.length < 70 && top.plainLine.length < 170 && !/[\^\[\]]|->/.test(top.plainTitle + top.plainLine));
  assert.ok(next.includes('<h2>' + top.plainTitle + '</h2>') && next.includes(top.plainLine) && !next.includes(top.title.slice(0, 30)));
  assert.ok(next.includes('<a class="text-link" href="research/#directory">All 20 open problems, ranked</a>'));
  assert.ok(!next.includes('href="research/"'), 'the brief has two ways in, the header and the hero');
  assert.ok(home.indexOf('class="track-strip"') < home.indexOf('id="record"') && home.indexOf('id="record"') < home.indexOf('id="next"') && home.indexOf('id="next"') < home.indexOf('id="agent"'));
  // The home page carries no problem specifications: those are the brief's.
  for (const text of ['class="open-board"', 'class="problem-criteria"', 'class="goal-board"', 'class="bounds-figure"', 'id="checks"']) assert.ok(!home.includes(text), text);
  const pitch = home.slice(home.indexOf('class="hero-pitch"'), home.indexOf('class="initiative-numbers"'));
  assert.ok(pitch.includes('<a class="button secondary" href="research/">Inspect the results</a>') && pitch.split('research/').length === 2);
  assert.ok(home.includes('<a href="research/">For researchers</a>'), 'header link');
  assert.equal(/royalt|payout|management fee/i.test(home.replace(/<textarea[\s\S]*?<\/textarea>/g, '')), false);
});

test('ethpq.org/research/ is an ethpq page: its header, links on ethpq.org, no calendar or sales words', () => {
  const {research} = rendered();
  assert.ok(research.includes('<html lang="en" class="theme-ethpq" data-nav-one data-nav-free'));
  assert.ok(research.includes('<link rel="canonical" href="https://ethpq.org/research/">'));
  assert.match(research, /<title>ETHPQ Research · ethpq — runs on pnp\.fun<\/title>/);
  for (const href of ['../#tracks', '../app/#/contributions?track=ethereum-pq', '../app/#/leaderboard?track=ethereum-pq', '../app/#/how-it-works?track=ethereum-pq', '../#agent', '../research/'])
    assert.ok(research.includes('href="' + href + '"'), href);
  assert.ok(!/href="(https:\/\/pnp\.fun)?\/#\//.test(research), 'no link into the app on pnp.fun');
  assert.equal(/(href|src)="\/(?!\/)/.test(research), false, 'no root path left for the wrong site');
  assert.ok(research.includes('href="../blueprints/"') && research.includes('href="../app/#/problems/pq-ratchets"'));
  // Each open problem is on the page once, in the brief's list, with its step drawing.
  assert.equal(research.split('<li class="problem open"').length - 1, pools.length);
  assert.ok(!research.includes('class="open-board"') && research.includes('class="problem-figure problem-steps" href="../blueprints/#'));
  for (const {id} of pools) assert.equal(research.split(`<code class="problem-id">${id}</code>`).length - 1, 1, id);
  assert.doesNotMatch(research, /Wave|Season/);
  assert.doesNotMatch(research, /royalt|payout|co-sponsor/i);
});

test('the page opens with a title, two sentences and the way down; then the targets, the problems with what is proved toward them, the records and the tiers', () => {
  const html = researchBriefMarkup(bounties);
  // The head asks for nothing: the title, the disclaimer and the sections by name, in page order.
  const head = /<header class="research-head">([\s\S]*?)<\/header>/.exec(html)[1];
  assert.ok(head.startsWith('<h1>ETHPQ Research</h1>') && !head.includes('class="eyebrow"') && !head.includes('class="button'));
  const jump = [...head.matchAll(/<a href="#([a-z]+)">([^<]+)<\/a>/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(jump, [['targets', 'Upstream targets'], ['directory', 'Problems'], ['trust', 'How results are checked'], ['fund', 'Steer or fund a target']]);
  for (const [id, label] of jump) assert.match(html, new RegExp(`<section id="${id}"[^>]*><(?:div class="bounty-lead"><)?h2 id="${id}-heading">${label}</h2>`), id);
  assert.deepEqual(jump.map(([id]) => html.indexOf(`<section id="${id}"`)), jump.map(([id]) => html.indexOf(`<section id="${id}"`)).sort((a, b) => a - b));
  // No label sits above a heading, and no heading is a sentence with a comma in it.
  assert.equal(html.split('class="eyebrow"').length - 1, 0);
  for (const [, heading] of html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)) assert.ok(!heading.includes(','), heading);
  assert.ok(html.includes('not affiliated with the Ethereum Foundation') && html.includes('no token'));
  // Upstream targets: one row for each target of the results map, with the open problems that name it.
  const targetsPart = html.slice(html.indexOf('id="targets"'), html.indexOf('id="directory"'));
  assert.equal(targetsPart.split('<tr><th scope="row">').length - 1, resultsMap.targets.length);
  for (const target of resultsMap.targets) assert.ok(targetsPart.includes(`<a href="#directory" data-target="${target.name}">${target.name}</a>`), target.name);
  assert.ok(targetsPart.includes('>leanVM</a><code>leanEthereum/leanVM</code></th>') && !/landed|adopted|used by/i.test(targetsPart));
  for (const tier of ['Tier 1</span> Pinned bytecode and circuit equivalence', 'Tier 2</span> Upstream-anchored Lean 4.36', 'Tier 3</span> Self-contained Lean models &amp; diagnostic notes']) assert.ok(html.includes(tier), tier);
  for (const pin of ['ethereum/EthLib@7e6e4b91', 'leanEthereum/leanVM@b813e679', 'VCVio@de1c84d6', 'QuantumFoundations@5ecbeec2', 'PolyFun@7f64d8b2', 'anvil 1.7.1', '.open-math/open-policy.json', 'con-ron', 'leanchecker-paranoid']) assert.ok(html.includes(pin), pin);
  // Measured results: reference, best, reduction and evidence per ratchet target.
  assert.deepEqual(ratchetResults.map(r => r.id).sort(), liveTargets.map(t => t.id).sort());
  for (const r of ratchetResults) {
    assert.equal(r.reference.toLocaleString('en-US') + ' ' + (r.unit === 'gas' ? 'gas' : 'AND gates'), targets.find(t => t.id === r.id).baseline, r.id);
    if (r.pr) assert.ok(html.includes(`href="https://github.com/MuncleUscles/pq-ratchets/pull/${r.pr}"`), r.id);
  }
  // Each ratchet is on the page once by its ID, as a table row with its minimum step and its records;
  // the charts above the table name the targets in words.
  for (const t of liveTargets) {
    assert.equal(html.split(`<code>${t.id}</code>`).length - 1, 1, t.id);
    assert.ok(html.includes(`<td>${t.minStep}</td>`), t.id);
  }
  assert.ok(html.includes('<th scope="col">Reduction</th><th scope="col">Minimum step</th><th scope="col">Records</th></tr>') && !html.includes('Flag or review'));
  assert.ok(!html.includes('Live ratchets (') && !html.includes('class="directory-row"'));
  for (const text of ['52,828 gas</td><td>34,155 gas</td><td>1.5× cut', '62,699 gas</td><td>4,628 gas</td><td>13.5× cut'])
    assert.ok(html.includes(text), text);
  for (const text of ['127,842 gas</td><td>3,899 gas</td><td>32.8× cut', '138,223 gas</td><td>17,037 gas</td><td>8.1× cut', '231,892 gas</td><td>12,560 gas</td><td>18.5× cut', '365,268 gas</td><td>19,392 gas</td><td>18.8× cut', '38,400 AND gates</td><td>38,400 AND gates</td><td>Tight for this model'])
    assert.ok(html.includes(text), text);
  assert.ok(html.includes('24 × 1,600 independent quadratic χ outputs'));
  // What is proved sits under the open problem it bears on: the statement as checked, its PRs and the candid caveats.
  const formal = html.slice(html.indexOf('id="open"'), html.indexOf('id="measured"'));
  assert.ok(html.indexOf('id="open"') < html.indexOf('id="measured"') && !html.includes('>Selected results</h3>') && !html.includes('id="record"'));
  assert.equal(formal.split('<div class="selected-result"').length - 1, 4);
  for (const [problem, result] of [['I-C', 'packing-width'], ['II-A', 'whir-round-binding'], ['III-B', 'fors-quantum-bounds'], ['IV-G', 'ethlib-retirement']]) {
    const row = formal.slice(formal.indexOf(`<code class="problem-id">${problem}</code>`));
    assert.ok(row.indexOf(`id="result-${result}"`) > 0 && row.indexOf(`id="result-${result}"`) < row.indexOf('<details class="fold problem-more">'), problem);
  }
  assert.equal(formal.split('<summary>Proved so far<span>').length - 1, 6);
  assert.ok(formal.split('<pre class="lean"><code>').length - 1 >= 4 && formal.includes('<span class="kw">theorem</span> <span class="dn">result</span>'));
  assert.ok(formal.includes('<details class="fold"><summary>Lean statement, ') && formal.includes('<summary>Scope and caveats</summary>'));
  for (const [repo, pr] of [['pq-evm-blueprints', 141], ['keccak-proving', 34], ['keccak-proving', 49], ['pq-evm-blueprints', 140], ['pq-evm-blueprints', 143], ['pq-evm-blueprints', 158], ['pq-evm-blueprints', 160], ['pq-evm-blueprints', 168], ['pq-evm-blueprints', 175], ['post-quantum-signatures', 132], ['post-quantum-signatures', 134], ['post-quantum-signatures', 137]])
    assert.ok(html.includes(`https://github.com/MuncleUscles/${repo}/pull/${pr}`), repo + '#' + pr);
  assert.ok(html.includes('https://github.com/leanEthereum/leanVM/issues/721'));
  assert.ok(html.includes('r2 = c2 − c5 + c7 + c8') && html.includes('caught by the Z3 miter'));
  assert.doesNotMatch(html, /KoalaBear is prime/i);
  // The SPHINCS- question is told once: three lines, no table of its own, and the one caveat the figure does not carry.
  const sphincs = html.slice(html.indexOf('id="sphincs"'), html.indexOf('<details class="fold problem-more">', html.indexOf('id="sphincs"')));
  assert.ok(html.lastIndexOf('<code class="problem-id">III-C</code>', html.indexOf('id="sphincs"')) > html.lastIndexOf('<li class="problem open"', html.indexOf('id="sphincs"')), 'the SPHINCS- figure is in the row of III-C');
  for (const bytes of ['3,704 bytes', '3,688', '3,096', '3,012 bytes', '2,920', '3,204 bytes', '2,804']) assert.ok(sphincs.includes(bytes), bytes);
  assert.ok(sphincs.includes('about 124.8 bits') && sphincs.includes('https://sig.golf') && !sphincs.includes('<table'));
  // The digest items are headed a level below the part they sit in.
  assert.equal(html.split('<h4>').length - 1, 4);
  // The rendered page draws the figure, whose caption names the box and whose table view has the rows.
  const {research} = rendered();
  const drawn = research.slice(research.indexOf('id="sphincs"'), research.indexOf('<details class="fold problem-more">', research.indexOf('id="sphincs"')));
  assert.ok(drawn.includes('class="bounds-figure"') && drawn.includes('SECURITY-ANALYSIS.md') && drawn.split('<table').length - 1 === 1);
  assert.ok(drawn.includes('<summary>Notes and table</summary><p>') && drawn.replace(/<details[\s\S]*?<\/details>/g, '').replace(/<[^>]+>/g, ' ').split(/\s+/).length < 450, 'the SPHINCS- part stays short');
});

test('the page ends with the ask: steer or fund a target, released only when the checks pass', () => {
  const html = researchBriefMarkup(bounties);
  assert.ok(html.indexOf('id="directory"') < html.indexOf('id="fund"'));
  const fund = html.slice(html.indexOf('id="fund"'));
  assert.ok(fund.includes('class="research-section bounty"') && fund.includes('>Steer or fund a target</h2>'));
  // The ways to answer are in one row, here and nowhere else on the page.
  assert.equal(html.split('<ol class="research-actions">').length - 1, 1);
  const bar = /<ol class="research-actions">([\s\S]*?)<\/ol>/.exec(fund)[1];
  assert.equal(bar.split('<a ').length - 1, 4);
  assert.ok(bar.includes('Propose a kernel or theorem') && bar.includes('Flag a problem useful / tighten a spec') && bar.includes('>Email Edgars<'));
  assert.equal(bar.split('template=researcher-review.yml').length - 1, 2);
  assert.ok(fund.includes('href="' + bountyMail + '"') && bountyMail === 'mailto:edgars@ethpq.org?subject=Bounty%20or%20problem%20on%20ethpq.org');
  assert.ok(fund.includes('href="https://x.com/EdgarsNemse"') && fund.includes('template=researcher-review.yml'));
  assert.ok(fund.includes('releases only when') && /Arbitrum, ZKsync/.test(fund));
  assert.doesNotMatch(fund, /royalt|payout|co-sponsor|Wave|Season/i);
});

test('the open list has every open problem once, with prefilled review links, and points at the ratchet rows', () => {
  const html = researchBriefMarkup(bounties);
  const directory = html.slice(html.indexOf('id="directory"'), html.indexOf('id="fund"'));
  assert.equal(directory.split('<li class="problem open"').length - 1, pools.length);
  assert.ok(directory.includes(`<h3 class="research-subhead">Open<span>${pools.length}</span></h3>`) && directory.includes('In suggested order of impact'));
  // The count by state leads the section: what is open, what is solved (when the build hands the goals in) and the records.
  assert.ok(directory.includes(`<ul class="status-counts"><li><b>${pools.length}</b>open</li><li><b>${recordCount}</b>records</li></ul>`));
  // A row is short: an ID, a short title, one line, the targets it names. The rest is folded under it.
  for (const pool of pools) {
    assert.ok(pool.shortTitle.length < 60 && pool.shortLine.length < 170 && Array.isArray(pool.targets), pool.id);
    for (const name of pool.targets) assert.ok(resultsMap.targets.some(target => target.name === name), pool.id + ' targets ' + name);
    assert.ok(directory.includes(`<code class="problem-id">${pool.id}</code>${pool.shortTitle}`) && directory.includes(`<p class="problem-line">${pool.shortLine}</p>`), pool.id);
  }
  assert.equal(directory.split('<details class="fold problem-more"><summary>Details</summary><p class="problem-full">').length - 1, pools.length);
  assert.ok(directory.includes('<li class="problem open" data-targets="leanVM|Keccak-256" data-for="provers|validators">') && directory.includes('<li class="problem open" data-targets="No named target" data-for="privacy">'));
  // The filter names each target some problem names, with its count; it stays hidden until the page's script runs.
  const filter = /<div class="target-filter" data-filter="target" role="group" aria-label="Filter by upstream target" hidden>(.*?)<\/div>/.exec(directory)[1];
  assert.ok(filter.startsWith(`<span class="filter-label">Target</span><button type="button" class="target-chip" data-target="" aria-pressed="true">Any<span>${pools.length}</span></button>`));
  // A second filter is by who a problem is relevant to: a project type, never a named project.
  const helps = /<div class="target-filter" data-filter="for" role="group" aria-label="Filter by who it is relevant to" hidden>(.*?)<\/div>/.exec(directory)[1];
  assert.equal(helps.split('<button ').length - 1, 7);
  const walletCount = pools.filter(p => p.audiences.includes('wallets')).length;
  const leanVmCount = pools.filter(p => p.targets.includes('leanVM')).length;
  assert.ok(helps.includes('id="for-wallets" data-for="wallets"') && helps.includes(`>Wallets and accounts<span>${walletCount}</span></button>`) && helps.includes('>Privacy protocols<span>1</span></button>'));
  for (const pool of pools) assert.ok(pool.audiences.length && pool.audiences.every(id => helps.includes(`data-for="${id}"`)), pool.id);
  assert.doesNotMatch(directory.replace(/data-examples="[^"]*"/g, ''), /used by|adopted|partner/i);
  assert.ok(filter.includes(`data-target="leanVM" aria-pressed="false">leanVM<span>${leanVmCount}</span>`) && !filter.includes('ML-DSA'));
  // One key to the dots, and a drawing in every problem row.
  assert.equal(directory.split('class="blueprint-key"').length - 1, 1);
  assert.equal(directory.split('class="problem-figure').length - 1, pools.length);
  for (const {id} of pools) {
    assert.ok(directory.includes(`<code class="problem-id">${id}</code>`), id);
    assert.ok(directory.includes(reviewUrl(id, 'useful').replaceAll('&', '&amp;') + '">Flag useful to us</a>'), id);
    assert.ok(directory.includes(reviewUrl(id, 'spec').replaceAll('&', '&amp;') + '">Tighten spec / review</a>'), id);
  }
  assert.equal(directory.split('<p class="problem-why">').length - 1, pools.length);
  // Problems run #1..#20 in suggested order of impact.
  const problemsPart = directory.slice(directory.indexOf('class="problem-list open-list"'));
  const ids = [...problemsPart.matchAll(/<li class="problem open"[^>]*>[\s\S]*?<code class="problem-id">([^<]+)<\/code>/g)].map(m => m[1]);
  assert.ok(!problemsPart.includes('class="problem-feedback"') && !directory.includes('href="#record"'));
  assert.deepEqual(ids.map(id => pools.find(p => p.id === id).priorityRank), pools.map((_, i) => i + 1));
  assert.deepEqual(ids.slice(0, 2), ['IV-H', 'IV-I']);
  // Missing data does not break the page.
  assert.ok(researchBriefMarkup({}).includes('<h3 class="research-subhead">Open<span>0</span></h3>') && !researchBriefMarkup({}).includes('target-filter'));
});

test('the recommended problem IV-H leads the open list as its first row, followed by IV-I, with no panel of its own; what counts is in its row', () => {
  const html = researchBriefMarkup(bounties);
  assert.ok(!html.includes('research-spotlight') && !html.includes('id="recommended"'));
  const list = html.slice(html.indexOf('class="problem-list open-list"'));
  const rows = list.split('<li class="problem open"');
  const first = rows[1], second = rows[2];
  assert.ok(first.includes('<code class="problem-id">IV-H</code>') && first.includes('<strong class="priority-badge">Recommended #1</strong>'));
  assert.ok(second.includes('<code class="problem-id">IV-I</code>') && second.includes('<strong class="priority-badge">Runner-up</strong>'));
  // Its three acceptance criteria are on the page once, folded under the row, with the spec-review link.
  assert.ok(first.includes('What counts') && first.includes(reviewUrl('IV-H', 'spec').replaceAll('&', '&amp;')));
  assert.equal(html.split(pools.find(p => p.id === 'IV-H').acceptanceCriteria[0].replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')).length - 1, 1);
  // The rendered page says nothing about calendars.
  const {research} = rendered();
  assert.ok(research.includes('max_codesize ≤ 2,048 B') && research.includes('970f40f4091ef05ec5a9584ed4e4afac82b33d3d0cbf599f80cc267425b6ea03'));
  assert.doesNotMatch(research, /Wave|Season/);
});

test('agents see IV-H and IV-I as the recommended targets in the initiative prompt, the pq-evm-blueprints prompt and llms.txt', async () => {
  const {initiativeAgentPrompt, agentPrompt, agentTracks, recommendedTargetBlock} = await import('../public/open/agent-guide.mjs');
  const initiative = initiativeAgentPrompt();
  assert.ok(initiative.includes('★ RECOMMENDED HIGH-IMPACT TARGETS (`IV-H` #1 & `IV-I` #2 on `MuncleUscles/pq-evm-blueprints`)'));
  assert.ok(initiative.indexOf('RECOMMENDED HIGH-IMPACT TARGETS') < initiative.indexOf('Challenge III-C'), 'beside III-C');
  for (const text of ['EthLib#5604', 'ethlibLint: true', 'consensus-specs', 'execution-specs', '[RECOMMENDED #1/#2: IV-H & IV-I]', '[PRIORITY #3: I-D]', '[TIER-1 NO-LEAN: EPOCH 3]']) assert.ok(initiative.includes(text), text);
  const blueprintsPrompt = agentPrompt(agentTracks.find(t => t.id === 'pq-evm-blueprints'));
  assert.ok(blueprintsPrompt.includes(recommendedTargetBlock) && blueprintsPrompt.includes('gh pr list -R MuncleUscles/pq-evm-blueprints --state open --base research'));
  assert.ok(recommendedTargetBlock.includes('ethlibLint: true') && recommendedTargetBlock.includes('consensus-specs'));
  const keccak = agentPrompt(agentTracks.find(t => t.id === 'keccak-proving'));
  assert.ok(keccak.includes('I-D') && keccak.includes('do NOT submit abstract soundness on a simplified bipolar/toy model'));
  const ratchets = agentPrompt(agentTracks.find(t => t.id === 'pq-ratchets'));
  for (const text of ['whir-johnson128-coset8-evm` (62,699 gas, step 630', 'shake256-keccak-perm-evm` (71,420 gas, step 720', '`max_codesize` 2,048 bytes']) assert.ok(ratchets.includes(text), text);
  const build = fs.readFileSync('scripts/build-open-site.mjs', 'utf8');
  assert.ok(build.includes("'- [★ Recommended #1 · ' + recommendedTarget.title") && build.includes('recommendedProblem:recommendedTarget.id'));
});

test('the brief address on pnp.fun follows the home page to ethpq.org, and can be undone', () => {
  assert.ok(rendered().old.includes('<meta http-equiv="refresh" content="0; url=https://ethpq.org/research/">'));
  const unmoved = rendered({redirected:false}).old;
  assert.ok(unmoved.includes('<link rel="canonical" href="https://pnp.fun/ethereum-pq/research/">') && unmoved.includes('class="research-brief"'));
});

test('initiative paths point at ethpq.org pages, at any depth', () => {
  const html = '<a href="/ethereum-pq/research/">r</a><a href="/ethereum-pq/#record">h</a><a href="/ethereum-pq/">i</a><a href="/ethereum-pq/progress.json">p</a>';
  assert.equal(siteLinks(html), html);
  assert.equal(siteLinks(html, 'https://pnp.fun'), '<a href="research/">r</a><a href="./#record">h</a><a href="./">i</a><a href="https://pnp.fun/ethereum-pq/progress.json">p</a>');
  assert.equal(siteLinks(html, 'https://pnp.fun', '../'), '<a href="../research/">r</a><a href="../#record">h</a><a href="../">i</a><a href="https://pnp.fun/ethereum-pq/progress.json">p</a>');
});

test('the researcher review form asks the four questions', () => {
  const form = fs.readFileSync('.github/ISSUE_TEMPLATE/researcher-review.yml', 'utf8');
  assert.match(form, /^name: /m);
  assert.match(form, /type: dropdown\n\s+id: intent\n\s+attributes:\n\s+label: How can we make this useful for you\?/);
  for (const option of ['Flag an open problem or ratchet as useful to our team / EIP ("this matters to us")', 'Suggest a tighter specification, parameter box, or upstream EthLib / leanVM pin', 'Review or sign off on a solved theorem statement or ratchet kernel', 'Propose a new Ethereum, wallet, or L2 bottleneck for provers'])
    assert.ok(form.includes('        - ' + option), option);
  // The `target` id is what review links prefill.
  assert.match(form, /type: input\n\s+id: target\n\s+attributes:\n\s+label: Problem ID, ratchet ID, PR link, or new target name/);
  assert.match(form, /type: input\n\s+id: affiliation\n\s+attributes:\n\s+label: Team, client, EIP, or affiliation/);
  assert.match(form, /type: textarea\n\s+id: feedback/);
  assert.ok(form.includes('edgars@ethpq.org'));
});

test('the Pages workflow deploys ethpq.org/research/, and llms.txt points agents at it', () => {
  const yaml = fs.readFileSync('.github/workflows/pages.yml', 'utf8');
  assert.match(yaml, /mkdir -p app blueprints changelog research\n/);
  assert.match(yaml, /cp \.\.\/site\/ethpq\/research\/index\.html research\/index\.html\n/);
  assert.ok(yaml.indexOf('research/index.html') < yaml.indexOf('git add --all'));
  const build = fs.readFileSync('scripts/build-open-site.mjs', 'utf8');
  assert.ok(build.includes('[Technical Brief for Researchers & Maintainers](https://ethpq.org/research/)'));
});

test('the figures row leads with the library’s Lean proofs, then the listed problems settled', () => {
  const library = {stats: {totalBricks: 835}, bricks: []};
  const row = html => html.match(/<ul class="status-counts research-headline"[^>]*>(.*?)<\/ul>/)[1];
  // The same count the library section gives further down the page, ahead of the smaller count of problems.
  assert.match(row(rendered({bricks: library}).research), /^<li><b>835<\/b><span>Lean proofs<\/span><\/li><li><b>\d+<\/b><span>listed problems settled<\/span><\/li><li><b>[\d.]+×<\/b><span>largest gas cut<\/span><\/li>/);
  // With no library the row does not claim Lean for what it cannot count.
  assert.equal(row(rendered({bricks: null}).research).includes('Lean proofs'), false);
  assert.equal(rendered({bricks: library}).research.includes('problems solved'), false);
});

test('the research page opens on headline figures, and results merged upstream without a named goal are listed', async () => {
  const {researchBriefMarkup} = await import('../public/open/research-brief.mjs');
  const bounties = JSON.parse(fs.readFileSync(new URL('../public/open/bounties.json', import.meta.url), 'utf8'));
  const html = researchBriefMarkup(bounties, {parts: {headline: [['695', 'Lean proofs'], ['61', 'listed problems settled'], ['33.2×', 'largest gas cut'], ['173', 'contributors']]}});
  const head = html.split('<header class="research-head">')[1].split('</header>')[0];
  assert.ok(head.startsWith('<h1>ETHPQ Research</h1>') && head.includes('Open autoresearch on Ethereum’s post-quantum transition.'));
  assert.ok(head.includes('<ul class="status-counts research-headline" aria-label="ETHPQ research so far"><li><b>695</b><span>Lean proofs</span></li><li><b>61</b><span>listed problems settled</span></li><li><b>33.2×</b><span>largest gas cut</span></li><li><b>173</b><span>contributors</span></li></ul>'));
  // The row sits between the opening sentence and the small print, and is left out when the build counted too little.
  assert.ok(head.indexOf('research-headline') > head.indexOf('section-intro') && head.indexOf('research-headline') < head.indexOf('class="fine"'));
  for (const headline of [undefined, [], [['61', 'listed problems settled']], [['', 'x'], [61, 'y'], null]])
    assert.ok(!researchBriefMarkup(bounties, {parts: {headline}}).includes('research-headline'));
  assert.ok(researchBriefMarkup(bounties, {parts: {headline: [['<b>', 'a"b'], ['2', 'c']]}}).includes('<li><b>&lt;b&gt;</b><span>a&quot;b</span></li>'));
  // Every ported result names a track pull request, a merged upstream pull request and its commit in the same repository.
  const goals = JSON.parse(fs.readFileSync(new URL('../public/open/research-goals.json', import.meta.url), 'utf8'));
  assert.equal(goals.ported.length, 143);
  for (const item of goals.ported) {
    assert.ok(/^(pq-evm-blueprints|keccak-proving|verified-ethereum|pq-ratchets)$/.test(item.track) && Number.isSafeInteger(item.pr) && item.short.endsWith('.'));
    assert.match(item.upstream, /^https:\/\/github\.com\/(ethereum\/EthLib|ZKNoxHQ\/ETHDILITHIUM)\/pull\/\d+$/);
    assert.match(item.changed, /^https:\/\/github\.com\/(ethereum\/EthLib|ZKNoxHQ\/ETHDILITHIUM)\/commit\/[0-9a-f]{40}$/);
  }
});

test('the research page credits watched external leanVM PQ soundness problems without enrolling unstatable targets', () => {
  const {research} = rendered();
  const start = research.indexOf('id="watching"');
  const watching = research.slice(start, research.indexOf('</section>', start));
  assert.ok(watching.includes('Open problems we are watching'), 'watching heading');
  assert.ok(watching.includes('Not yet an enrolled target'), 'status badge');
  assert.ok(watching.includes('Aria Naraghi') && watching.includes('@arianaraghi') && watching.includes('@aryaethn'));
  for (const url of [
    'https://ethresear.ch/t/post-quantum-soundness-of-leanvm-a-58-bit-bound-in-a-two-oracle-qrom-and-what-is-still-open/26382',
    'https://github.com/aryaethn/leanvm-pq-soundness',
    'https://github.com/aryaethn/leanVM/blob/fa8ac52eba602f13874bc84b629cae4094363dcb/formal/lean_vm/LeanVM/Protocol/PQBridge.lean',
    'https://github.com/leanEthereum/leanVM/issues/1056',
    'https://github.com/leanEthereum/leanVM/pull/760',
  ]) assert.ok(watching.includes(url), url);
  for (const needle of ['Q1', 'Q2', 'Model-I', 'Why not enrolled yet:', 'How to help right now']) {
    assert.ok(watching.includes(needle), needle);
  }
  assert.ok(watching.includes('id="watching-lean-sphincs-mu-and-qrpm"'));
  assert.ok(watching.includes('George Kadianakis') && watching.includes('@asn-d6') && watching.includes('@asn_d6'));
  for (const url of [
    'https://github.com/ethereum/lean-sphincs/issues/9',
    'https://github.com/ethereum/lean-sphincs/pull/54',
    'https://github.com/ethereum/lean-sphincs/issues/10',
    'https://github.com/Verified-zkEVM/VCVio/pull/1509',
    'https://github.com/ethereum/lean-sphincs',
  ]) assert.ok(watching.includes(url), url);
  for (const needle of ['MU-SUF-CMA', 'Model/MuSufCma.lean', 'multiUserStronglyUnforgeable_one_iff', 'qrpmSpec', '132-bit security at u &lt;= 2^20', '128-bit security at u &lt;= 2^30']) {
    assert.ok(watching.includes(needle), needle);
  }
  assert.doesNotMatch(watching, /royalt|payout|management fee|Wave|Season|co-sponsor|used by|adopted|partner|\b(?:prize|token|price|GEN|USD|bounty)\b/i);
});
