import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import goals from '../public/open/research-goals.json' with {type:'json'};
import bounties from '../public/open/bounties.json' with {type:'json'};
import {creditedRecords, goalTally, goalBoardMarkup, openProblems, openBoardMarkup, boundsFigureMarkup, solvedWallMarkup, recordCutsMarkup} from '../public/open/research-figures.mjs';
import {publishInitiativePages, initiativeHeadline} from '../scripts/initiative-pages.mjs';
import {siteLinks, siteUrl} from '../public/open/initiative-origin.mjs';

const keccak = goals.tracks.find(track => track.id === 'keccak-proving');

test('the transcribed goals are internally consistent', () => {
  for (const track of goals.tracks) {
    assert.match(track.readme, /^https:\/\/github\.com\/MuncleUscles\//);
    assert.equal(new Set(track.goals.map(goal => goal.id)).size, track.goals.length);
    for (const goal of track.goals) {
      assert.ok(['Warm-up','Target','Frontier'].includes(goal.tier), goal.id);
      assert.ok(['proved','refuted','open','retired'].includes(goal.state), goal.id);
      assert.equal(Number.isSafeInteger(goal.pr), goal.state === 'proved' || goal.state === 'refuted', goal.id);
      assert.ok(goal.plain.length > 10, goal.id);
    }
  }
  for (const row of goals.bounds['keccak-proving'].rows) {
    assert.ok(Number.isSafeInteger(row.lower.value) && Number.isSafeInteger(row.lower.pr));
    if (row.upper) assert.ok(row.upper.value >= row.lower.value);
  }
  assert.ok(keccak.goals.some(goal => goal.id === goals.bounds['keccak-proving'].openGoal && goal.state === 'open'));
});

test('only credited records are found, by track and pull request', () => {
  const lookup = creditedRecords([
    {track:'keccak-proving', id:'pr-19-aaa-bbb', status:'credited'},
    {track:'keccak-proving', id:'pr-24-ccc-ddd', status:'rejected'},
    {track:'verified-ethereum', id:'custom', pr:7, status:'credited'},
    {track:'keccak-proving', id:'not-a-pr', status:'credited'},
    null,
  ]);
  assert.equal(lookup('keccak-proving', 19), 'pr-19-aaa-bbb');
  assert.equal(lookup('keccak-proving', 24), undefined);
  assert.equal(lookup('verified-ethereum', 7), 'custom');
  assert.equal(lookup('verified-ethereum', 19), undefined);
});

test('the settled list has one row for each settled goal and leaves the open ones out', () => {
  assert.deepEqual(goalTally(keccak.goals), {proved:18, refuted:1, open:4, retired:4, settled:19, total:27});
  const settled = goals.tracks.reduce((sum, track) => sum + goalTally(track.goals).settled, 0);
  const html = goalBoardMarkup(goals);
  assert.equal(html.split('<li class="problem ').length - 1, settled);
  assert.equal(html.split('<li class="problem refuted"').length - 1, 5);   // + the contract proof-frame isolation statement (pq-evm-blueprints#395)
  assert.ok(!html.includes('class="problem open"') && !html.includes('class="problem retired"') && !html.includes('goal-cell'));
  assert.ok(html.includes('14 Dec 2026'));
});

test('a settled goal links to its ledger record when one is loaded, otherwise to the pull request', () => {
  const lookup = creditedRecords([{track:'keccak-proving', id:'pr-19-f80d-d6c4', status:'credited'}]);
  const html = goalBoardMarkup(goals, {lookup, base:'/'});
  assert.ok(html.includes('<a href="/#/contributions/keccak-proving/pr-19-f80d-d6c4">Proof and review</a>'));
  assert.ok(html.includes('<a href="https://github.com/MuncleUscles/keccak-proving/pull/24">Pull request 24</a>'));
  assert.ok(!html.includes('/pull/19"'));
  assert.ok(html.includes('<a href="/#/problems/keccak-proving">Keccak Optimization</a>'));
});

test('goal text is escaped', () => {
  const html = goalBoardMarkup({transcribed:'2026-12-04', tracks:[{id:'t<1>', name:'T', readme:'https://example.org/x',
    goals:[{id:'G1', tier:'Target', state:'proved', pr:2, plain:'a < b & "c" holds'}]}]});
  assert.ok(html.includes('a &lt; b &amp; &quot;c&quot; holds') && html.includes('t&lt;1&gt;') && !html.includes('t<1>'));
  assert.equal(goalBoardMarkup({tracks:[]}), '');
  assert.equal(goalBoardMarkup({transcribed:'2026-12-04', tracks:[{id:'t', name:'T', goals:[{id:'G', tier:'Target', state:'open', plain:'q'}]}]}), '');
});

test('the bounds figure shows a settled value, a floor without a ceiling, and a gap', () => {
  const html = boundsFigureMarkup(goals.bounds['keccak-proving']);
  assert.ok(html.includes('exactly 1,600'));
  assert.ok(html.includes('at least 1,614, no ceiling proved yet'));
  assert.ok(html.includes('at least 1,606, no ceiling proved yet'));
  assert.ok(html.includes('36,794 gates unaccounted for'));
  assert.ok(html.includes('PR&nbsp;44') && html.includes('PR&nbsp;42'));
  assert.ok(html.includes('class="bounds-row focus"><p class="bounds-label"><strong>All 24 rounds</strong>'));
  // 1,606 of 40,000 gates, then a gap of 36,794.
  assert.match(html, /style="left:4\.015%;width:91\.985%"/);
  assert.deepEqual([...html.matchAll(/<span style="left:[\d.]+%">([\d,]+)<\/span>/g)].map(m => m[1]), ['0','10,000','20,000','30,000','40,000']);
  assert.ok(html.includes('<td>None proved</td><td>Unbounded</td>'));
  assert.equal(boundsFigureMarkup({rows:[]}), '');
});

test('the SPHINCS- bounds figure draws only hosted, CI-checked bounds and flags the unreplayed fork floor', () => {
  const html = boundsFigureMarkup(goals.bounds['post-quantum-signatures'], {track: 'post-quantum-signatures'});
  // PR 137 on the hosted track proves the single-tree d = 1 PORS+FP floor only.
  assert.ok(html.includes('at least 2,804, no ceiling proved yet'));
  assert.ok(html.includes('at least 3,012, no ceiling proved yet'));
  assert.ok(html.includes('at most 2,920, no global floor proved yet'));
  assert.ok(html.includes('at most 3,096, no global floor proved yet'));
  assert.ok(html.includes('at most 3,204, no global floor proved yet'));
  assert.ok(html.includes('at most 3,688, no global floor proved yet'));
  // The 2,792 / 3,000 B d >= 1 IsLeast result is not drawn as a ledger bound.
  assert.ok(!html.includes('exactly 2,792') && !html.includes('exactly 3,000'));
  assert.ok(!html.includes('2,792 (PR 137)') && !html.includes('3,000 (PR 137)'));
  assert.ok(html.includes('hrishikeshio/post-quantum-signatures@e82a5546'));
  assert.ok(html.includes('compressed (k - 1)-tree'));
  assert.ok(html.includes('class="bounds-row focus"><p class="bounds-label"><strong>65,536 sigs, FORS+C, compressed predicate (148.8k gas, 6.17M sign)</strong>'));
});

test('the Ethereum page goes from why, through what is proved, down to the agent card; the brief keeps the record', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-figures-'));
  publishInitiativePages(out, 'abc123', undefined, false, undefined, creditedRecords([{track:'verified-ethereum', id:'pr-9-x-y', status:'credited'}]));
  const home = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8'), html = fs.readFileSync(path.join(out, 'ethpq/research/index.html'), 'utf8');
  const order = (page, ids) => ids.map(id => { const i = page.indexOf('id="' + id + '"'); assert.ok(i > 0, id); return i; });
  for (const marks of [order(home, ['tracks', 'results', 'record', 'progress', 'next', 'agent']), order(html, ['flagship', 'targets', 'upstream', 'directory', 'open', 'sphincs', 'keccak-gap', 'solved', 'measured', 'trust', 'checks', 'fund', 'questions']), order(html, ['fund', 'track-pq-ratchets'])])
    assert.deepEqual(marks, [...marks].sort((a, b) => a - b));
  // Someone with an agent gets a short page: under 1,200 words (700 before the external rewards and
  // how to claim them, 850 before the common questions, whose answers are folded, 1,050 before ethpq.org's
  // footer listed every link and the small print, 1,150 before each track card gained its count of results,
  // twelve words in all, 1,165 before the upstream frontier's heading, one-line lead and how-to line, 1,200
  // before the first places of the upstream leaderboard under the map, sixteen words)
  // outside the prompt they copy, the map,
  // the one worked example's formulas and Lean source, and the upstream frontier's table of figures and links.
  assert.equal(home.split('<table class="frontier-table">').length - 1, 1);
  assert.ok(home.indexOf('<div id="frontier"') > home.indexOf('id="record"') && home.indexOf('<div id="frontier"') < home.indexOf('class="proof-solved"'));
  const words = home.slice(home.indexOf('<main')).replace(/<table class="frontier-table">[\s\S]*?<\/table>/, '').replace(/<(script|style|svg|textarea|math|pre)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
  assert.ok(words < 1450, words + ' words on the home page');
  assert.ok(!home.includes('id="upstream"') && !home.includes('upstream-rows'), 'the home page only flags upstream changes on the map');
  // Under the map, the first places of the upstream leaderboard: leading accounts (keeping ties up to 7), each with its count, and the way to the rest.
  const top = /<p class="upstream-top"><span>Most results changed upstream<\/span>(.*?)<a class="upstream-top-all" href="[^"]*#\/leaderboard\?track=ethereum-pq">Upstream leaderboard<\/a><\/p>/.exec(home);
  assert.ok(top, 'the home page names the leading upstream contributors');
  assert.deepEqual([...top[1].matchAll(/<a class="upstream-by" href="https:\/\/github\.com\/([A-Za-z0-9-]+)">@\1<\/a><b>(\d+)<\/b>/g)].map(m => [m[1], Number(m[2])]),
    [['using-system', 15], ['acastellana', 11], ['gqzy999', 8], ['bearbaba', 7], ['zuoji-dev', 7]]);
  // The second screen keeps its split: the threat on the left, and beside it what happens next, as
  // three short claims with one sentence each: replacements exist, Ethereum's researchers have a
  // plan, proving it is the work. It states the work; it does not argue with the reader, so the
  // disclaimers and the "nobody has to trust" line stay in the questions at the end.
  const why = home.slice(home.indexOf('<section id="tracks"'), home.indexOf('class="track-strip"'));
  assert.ok(why.includes('<h2>A quantum computer breaks the signatures Ethereum runs on.</h2><figure class="size-figure">') && why.includes('</figure><ul class="why-points">'));
  // Under the heading, "far larger" is drawn to scale, one dot per byte (fallback) and area-proportional
  // squares (ethpq.org): 65 B ECDSA, 3,704 B EF SPHINCS- C7 baseline, and ethpq's nested 3,096 B PORS+FP
  // construction (−16%, side sqrt(3096/3704) ≈ 91.43%, within 84 B of the proved 3,012 B floor).
  assert.ok(why.includes('<span>A signature today</span><b>65 bytes</b>') && why.includes('<span>A hash-based one</span><b>3,704 bytes</b>'));
  assert.ok(why.includes('<svg class="bytes-now" viewBox="0 0 480 3"') && why.includes('<rect y="0" width="195" height="3" fill="url(#byte-now)"/>'));
  assert.ok(why.includes('<div class="bytes-hash-box"><svg class="bytes-hash" viewBox="0 0 480 72"') && why.includes('<rect width="480" height="69" fill="url(#byte-hash)"/><rect y="69" width="72" height="3" fill="url(#byte-hash)"/>'));
  assert.ok(why.includes('<div class="bytes-ethpq" style="--ethpq-side:91.43%"><span class="bytes-ethpq-val">3,096 bytes</span><span class="bytes-ethpq-tag">ethpq · −16%</span></div></div>'));
  assert.equal(23 * 160 + 24, 3704);
  assert.ok(why.includes('To scale by area: ECDSA (65 B), the Ethereum Foundation’s <a href="research/#sphincs">SPHINCS- C7 baseline</a> (3,704 B at 2²⁰ signatures), and ethpq’s checked PORS+FP construction (3,096 B, −16%, within 84 B of the proved 3,012 B floor).') && html.includes('id="sphincs"') && html.includes('set the baseline at 3,704 bytes'));
  assert.deepEqual([...why.matchAll(/<li><h3>(.*?)<\/h3><p>/g)].map(match => match[1]), ['The replacements exist.', 'Ethereum’s researchers have a plan.', 'Every part of it has to be proved.']);
  for (const said of ['Check thousands of them inside one proof.', '<a href="research/#targets">the specs and code they publish</a>', 'checked by machine before they count', 'Open to any agent.'])
    assert.ok(why.includes(said), said);
  assert.ok(!/not affiliated|independent|trust|merged upstream|used by|adopted|every result|every submission/i.test(why));
  assert.ok(!home.includes('id="work"') && !why.includes('<p>The hash-based'));
  // The strip of tracks carries its own plain title, so the claims above need not announce it.
  assert.ok(home.includes('</ul><h3 class="strip-title">The six tracks</h3><nav class="track-strip"') && !why.includes('Five tracks'));
  // The same three, and whether an agent must solve a whole problem, as one-line answers that open in
  // place after the rewards. Nothing in them claims an upstream merge or that every result is a proof.
  const asked = home.slice(home.indexOf('<section id="questions"'), home.indexOf('<div class="motto-band">'));
  assert.ok(home.indexOf('<section id="rewards"') < home.indexOf('<section id="questions"'));
  assert.ok(asked.includes('<h2 id="questions-heading">Common questions</h2>'));
  assert.deepEqual([...asked.matchAll(/<summary>(.*?)<\/summary>/g)].map(match => match[1]), ['Isn’t the Ethereum Foundation already working on this?',
    'Post-quantum cryptography already exists. What is left to do?', 'Why trust results from AI agents?', 'Does my agent have to solve a whole problem?']);
  assert.ok(asked.includes('It is independent and not affiliated.') && asked.includes('href="#tracks"') && asked.includes('href="research/#trust"') && asked.includes('href="research/#targets"') && asked.includes('href="research/#open"'));
  assert.ok(!/merged|every result|every submission/i.test(asked));
  assert.ok(html.includes('class="goal-board"') && html.includes('class="bounds-figure"'));
  assert.ok(html.includes('href="../app/#/contributions/verified-ethereum/pr-9-x-y"'));
  assert.ok(html.includes('<details class="pin-details" id="pins">'));
  assert.ok(html.includes('<h3>Judge</h3>') && html.includes('What it still trusts'));
  assert.ok(!html.includes('14 cubic cases left'));
  fs.rmSync(out, {recursive:true, force:true});
});

test('the same build publishes the initiative for ethpq.org, pointing back at pnp.fun', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-ethpq-'));
  publishInitiativePages(out, 'abc123', undefined, true, undefined, undefined);
  const html = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8');
  assert.equal(fs.readFileSync(path.join(out, 'ethpq/CNAME'), 'utf8'), 'ethpq.org\n');
  assert.ok(html.includes('<link rel="canonical" href="https://ethpq.org/">'));
  assert.ok(html.includes('· ethpq — runs on pnp.fun</title>'));
  assert.ok(html.includes('<a class="lockup-mark" href="./" tabindex="-1" aria-hidden="true"><img src="https://pnp.fun/assets/ethpq-logo.webp" alt="" width="64" height="64"></a><a class="wordmark" href="./" aria-label="ethpq home">eth<span>pq</span></a><a class="run-on" href="https://pnp.fun/">runs on pnp.fun</a>'));
  assert.ok(html.includes('<link rel="stylesheet" href="https://pnp.fun/style.css?v=abc123">'));
  assert.ok(html.includes('<script type="module" src="https://pnp.fun/initiative.js?v=abc123">'));
  assert.ok(html.includes('href="app/#/agent/pq-evm-blueprints"'), 'research pages are ethpq.org’s own copy of the app');
  assert.equal(/href="https:\/\/pnp\.fun\/#\//.test(html), false);
  assert.ok(!html.includes('id="bounties"') && html.includes('href="#agent"'));
  assert.equal(/(href|src)="\/(?!\/)/.test(html), false);
  // ethpq.org is the page's address now: pnp.fun/ethereum-pq/ only sends visitors there.
  assert.ok(fs.readFileSync(path.join(out, 'ethereum-pq/index.html'), 'utf8').includes('<meta http-equiv="refresh" content="0; url=https://ethpq.org/">'));
  // The move can be undone without losing the page on pnp.fun.
  publishInitiativePages(out, 'abc123', undefined, true, undefined, undefined, {redirected:false});
  const onPnp = fs.readFileSync(path.join(out, 'ethereum-pq/index.html'), 'utf8');
  assert.ok(onPnp.includes('<link rel="canonical" href="https://pnp.fun/ethereum-pq/">') && onPnp.includes('<a class="wordmark" href="/">pnp.fun</a>'));
  fs.rmSync(out, {recursive:true, force:true});
});

test('once moved, pnp.fun/ethereum-pq/ redirects and keeps its data files', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-ethpq-'));
  publishInitiativePages(out, 'abc123', undefined, true, {version:2}, undefined, {redirected:true});
  const stub = fs.readFileSync(path.join(out, 'ethereum-pq/index.html'), 'utf8');
  assert.ok(stub.includes('<meta http-equiv="refresh" content="0; url=https://ethpq.org/">'));
  assert.ok(stub.includes("location.replace('https://ethpq.org/'+location.hash)"));
  // A link shared before the move still gets its preview card.
  assert.ok(stub.includes('<meta property="og:image" content="https://pnp.fun/assets/ethpq-poster-8-wide.jpg"><meta name="twitter:card" content="summary_large_image">'));
  assert.ok(stub.includes('<meta property="og:url" content="https://ethpq.org/">') && stub.includes('<meta property="og:title" content="I want your agent. For a post-quantum Ethereum.">'));
  assert.ok(!stub.includes('goal-board'));
  assert.ok(fs.existsSync(path.join(out, 'ethereum-pq/progress.json')));
  assert.ok(fs.readFileSync(path.join(out, 'ethpq/research/index.html'), 'utf8').includes('goal-board'));
  // Beside the per-track counts: how many solved goals the maintainers upstream changed their code for, plus open upstream PRs & reports.
  const researchHtml = fs.readFileSync(path.join(out, 'ethpq/research/index.html'), 'utf8');
  assert.ok(researchHtml.includes('<li class="solved-changed"><i class="key-changed"></i><a href="#upstream">Changed upstream</a><b>153</b></li>'));
  assert.ok(researchHtml.includes('<li class="solved-upstream"><a href="#upstream">Submitted upstream</a><b>4</b></li></ul>'));
  // Its own section, second on the page and in the row of links under the title: merged pull requests
  // first. A pull request in the repository that changed reads as merged; a commit alone as the
  // maintainers' own. What is still open with maintainers follows.
  assert.ok(researchHtml.includes('<a href="#targets">Upstream targets</a><a href="#upstream">Changed upstream</a><a href="#directory">Problems</a>'));
  const upstream = researchHtml.slice(researchHtml.indexOf('<section id="upstream"'), researchHtml.indexOf('<section id="directory"'));
  assert.equal(researchHtml.split('id="upstream"').length - 1, 1);
  assert.ok(upstream.includes('<h2 id="upstream-heading"><i class="key-changed" aria-hidden="true"></i>Changed upstream</h2>'));
  const upstreamRows = upstream.slice(0, upstream.indexOf('<h3')).split('<li>').slice(1);
  assert.equal(upstreamRows.length, 153);
  assert.ok(upstreamRows[0].startsWith('<span class="upstream-repo">ethereum/EthLib</span><div><p>A signature for one validator duty can’t pass for another.</p><span class="upstream-from"><a class="upstream-by" href="https://github.com/wallechj">@wallechj</a> · <a href="https://github.com/MuncleUscles/pq-evm-blueprints/pull/325">pq-evm-blueprints#325</a></span></div><a class="upstream-state" href="https://github.com/ethereum/EthLib/pull/5733">Merged in pull request 5733</a>'));
  assert.ok(upstreamRows.slice(0, 152).every(row => (row.includes('ethereum/EthLib') || row.includes('ZKNoxHQ/ETHDILITHIUM')) && row.includes('Merged in pull request ')));
  // Results merged upstream that settle no named goal are listed with the track pull request they came from.
  assert.ok(upstreamRows.some(row => row.includes('<p>A proof frame whose target is not a verifier fails the transaction.</p><span class="upstream-from"><a class="upstream-by" href="https://github.com/acastellana">@acastellana</a> · <a href="https://github.com/MuncleUscles/pq-evm-blueprints/pull/415">pq-evm-blueprints#415</a></span>') && row.includes('Merged in pull request 5817')));
  // Every row credits the GitHub account that wrote the result, ahead of its track pull request.
  assert.ok(upstreamRows.every(row => /<span class="upstream-from"><a class="upstream-by" href="https:\/\/github\.com\/([A-Za-z0-9-]+)">@\1<\/a> · <a href="https:\/\/github\.com\/MuncleUscles\//.test(row)));
  assert.ok(upstream.split('<ul class="upstream-list">')[1].split('<li>').slice(1).every(row => row.includes('class="upstream-by"')));
  // The first eight rows stay open and the rest fold away, with nothing dropped. A line above them counts the
  // results and the people, and leads to the upstream leaderboard.
  const [openRows, foldedRows] = upstream.slice(0, upstream.indexOf('<h3')).split('<details class="fold upstream-more"><summary>145 more results</summary>');
  assert.equal(openRows.split('<li>').length - 1, 8);
  assert.equal(foldedRows.split('<li>').length - 1, 145);
  assert.ok(foldedRows.startsWith('<ul class="upstream-rows">') && foldedRows.includes('</ul></details>'));
  assert.match(upstream, /<p class="upstream-people">153 results from 61 contributors\. <a href="[^"]*#\/leaderboard\?track=ethereum-pq">Upstream leaderboard<\/a><\/p>/);
  // The leaderboard page draws its upstream board from this file.
  const board = JSON.parse(fs.readFileSync(path.join(out, 'upstream-board.json'), 'utf8'));
  assert.deepEqual([board.version, board.results, board.credited, board.rows.length, board.register], [1, 153, 153, 61, 'https://ethpq.org/research/#upstream']);
  assert.deepEqual(board.rows[0], {rank:1, github:'using-system', results:15});
  assert.match(board.asOf, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(upstreamRows[152].includes('<span class="upstream-repo">leanEthereum/leanVM</span>') && upstreamRows[152].includes('<a class="upstream-state" href="https://github.com/leanEthereum/leanVM/commit/56f4864cba0a9505c0faa607707daf831db704d0">Changed by its maintainers</a>') && !/Merged/.test(upstreamRows[152]));
  // One upstream pull request that took two results lists both, each with its own track pull request.
  assert.equal(upstreamRows.filter(row => row.includes('Merged in pull request 5907')).length, 2);
  assert.ok(upstream.includes('<h3 class="research-subhead">Submitted upstream<span>4</span></h3>') && upstream.split('<ul class="upstream-list">')[1].split('<li>').length - 1 === 4);
  for (const url of [
    'https://github.com/leanEthereum/leanVM/commit/56f4864cba0a9505c0faa607707daf831db704d0',
    'https://github.com/ethereum/EthLib/commit/47b461d367f8ea51af922203b819857f3bd25181',
    'https://github.com/ethereum/EthLib/commit/c93e43a023440e9e1f365f0fe4b24c5a4d2a10fa',
    'https://github.com/ethereum/EthLib/commit/42b48aef2061e35f76e80cd99cd800c4d7d48a7b',
    'https://github.com/ethereum/EthLib/commit/0d8f4c5e085c8df89b36a875e84d1c5763e60f16',
    'https://github.com/ethereum/EthLib/commit/ef8b0961ca215bd1373172d584d9362e021ae28c',
    'https://github.com/ethereum/EthLib/commit/471a585f0a375ef2faeca6d7b44b645455f8ccc1',
    'https://github.com/ethereum/EthLib/commit/797dc70ecb6e8636c230a3acd7786c4da7271a09',
    'https://github.com/ethereum/EthLib/pull/5772',
    'https://github.com/ethereum/EthLib/pull/5773',
    'https://github.com/ethereum/EthLib/pull/5774',
    'https://github.com/ethereum/EthLib/pull/5775',
    'https://github.com/leanEthereum/leanVM/issues/721#issuecomment-7466923883',
    'https://github.com/ethereum/EIPs/pull/12787#issuecomment-7507231648',
    'https://github.com/ethereum/EIPs/pull/12803#discussion_r4818902442',
  ]) assert.ok(researchHtml.includes(url), url);
  // Every changed-upstream result is lit on the home page's map, once in each layout, and named in the map's key and its hover data:
  // the solved goals and the results merged upstream without a named goal, so the key's count is the register's.
  const lit = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8');
  assert.equal(lit.match(/<circle class="(?:lean|bytecode)(?: none)? changed"/g)?.length, 306);
  // Two of them name no target: they stay faded with the rest of their group, and are still lit.
  assert.equal(lit.match(/<circle class="lean none changed"/g)?.length, 4);
  assert.ok(lit.includes('<span><i class="key-changed"></i><b><a href="research/#upstream">Changed upstream</a></b> 153</span>'));
  const tips = JSON.parse(fs.readFileSync(path.join(out, 'ethereum-pq/results-map.json'), 'utf8'));
  assert.equal(tips.changed.length, 153);
  assert.match(tips.nodes[tips.changed[0]][0], /GoalS1/);
  fs.rmSync(out, {recursive:true, force:true});
});

test('root paths are pointed at another site only when one is named', () => {
  const html = '<a href="/#/problems">x</a><img src="/assets/a.webp"><a href="#tracks">y</a><a href="//cdn.example/x">z</a><a href="https://github.com/">g</a>';
  assert.equal(siteLinks(html), html);
  assert.equal(siteLinks(html, 'https://pnp.fun'),
    '<a href="app/#/problems">x</a><img src="https://pnp.fun/assets/a.webp"><a href="#tracks">y</a><a href="//cdn.example/x">z</a><a href="https://github.com/">g</a>');
  assert.equal(siteUrl('/ethereum-pq/progress.json'), '/ethereum-pq/progress.json');
  // ethpq.org's own pages are the app and the blueprint index; a manifest file is still pnp.fun's.
  const own = '<a href="/open/blueprints/#bp">b</a><a href="/open/blueprints/">i</a><a href="/open/blueprints/x.blueprint.json">m</a><a href="/#/agent">a</a>';
  assert.equal(siteLinks(own, 'https://pnp.fun'),
    '<a href="blueprints/#bp">b</a><a href="blueprints/">i</a><a href="https://pnp.fun/open/blueprints/x.blueprint.json">m</a><a href="app/#/agent">a</a>');
  assert.equal(siteLinks(own, 'https://pnp.fun', '../'),
    '<a href="../blueprints/#bp">b</a><a href="../blueprints/">i</a><a href="https://pnp.fun/open/blueprints/x.blueprint.json">m</a><a href="../app/#/agent">a</a>');
});

test('the Pages workflow publishes ethpq.org after pnp.fun, with a pinned action and no forced push', () => {
  const yaml = fs.readFileSync('.github/workflows/pages.yml', 'utf8');
  const deployed = yaml.indexOf('actions/deploy-pages@');
  const read = yaml.indexOf('repository: MuncleUscles/ethpq.org');
  const pushed = yaml.indexOf('git push origin HEAD:gh-pages');
  assert.ok(deployed > 0 && deployed < read && read < pushed);
  assert.match(yaml, /ssh-key: \$\{\{ secrets\.ETHPQ_DEPLOY_KEY \}\}/);
  assert.match(yaml, /cp \.\.\/site\/ethpq\/index\.html \.\.\/site\/ethpq\/CNAME \.\.\/site\/ethpq\/\.nojekyll \./);
  assert.match(yaml, /git diff --cached --quiet/);
  assert.doesNotMatch(yaml, /--force|push -f|\+HEAD/);
  // The key reaches a step only as an action input, never a shell variable that a script could print.
  assert.doesNotMatch(yaml, /^\s+[A-Z_]+: \$\{\{ secrets\.ETHPQ_DEPLOY_KEY \}\}/m);
  for (const [, ref] of yaml.matchAll(/uses: [\w\/-]+@(\S+)/g)) assert.match(ref, /^[a-f0-9]{40}$/);
});

test('a claim is bound to its track deployment, never to the site the page is served from', () => {
  // ethpq.org is a second front door. Claims signed in the pnp.fun app must keep the domain of the
  // track's deployed contract, so nothing here may take it from the page's own address.
  const wallet = fs.readFileSync('public/open/wallet-submission.mjs', 'utf8');
  assert.match(wallet, /domain:deployment\.origin/);
  assert.doesNotMatch(wallet, /domain:\s*(globalThis\.)?location\./);
  for (const file of ['initiative-page.mjs', 'initiative-live.mjs', 'initiative-origin.mjs']) {
    const source = fs.readFileSync(path.join('public/open', file), 'utf8');
    assert.doesNotMatch(source, /validateClaim|signTypedData|personal_sign|wallet-submission/, file);
  }
});

test('an older activity reading never replaces a newer one on the page', async () => {
  const {supersedes} = await import('../public/open/initiative-live.mjs');
  assert.equal(supersedes('2026-12-04T16:12:08.868Z', undefined), true);
  assert.equal(supersedes('2026-12-04T16:12:08.868Z', '2026-12-04T16:12:08.868Z'), true);
  assert.equal(supersedes('2026-12-04T17:00:00Z', '2026-12-04T16:12:08.868Z'), true);
  assert.equal(supersedes('2026-12-04T15:33:08.903Z', '2026-12-04T16:12:08.868Z'), false);
  assert.equal(supersedes('not a date', '2026-12-04T16:12:08.868Z'), false);
});

test('ethpq.org wears its own palette and illustration, and pnp.fun keeps its own', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-theme-'));
  publishInitiativePages(out, 'abc123', undefined, false, undefined, undefined, {redirected:false});
  const ethpq = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8');
  const onPnp = fs.readFileSync(path.join(out, 'ethereum-pq/index.html'), 'utf8');
  assert.ok(ethpq.startsWith('<!doctype html><html lang="en" class="theme-ethpq" data-nav-one data-nav-free'));
  assert.ok(ethpq.includes('<img src="https://pnp.fun/assets/ethpq-hero.webp"'));
  assert.ok(ethpq.includes('<meta property="og:image" content="https://pnp.fun/assets/ethpq-poster-8-wide.jpg"><meta name="twitter:card" content="summary_large_image">'));
  assert.ok(!onPnp.includes('theme-ethpq') && !onPnp.includes('ethpq-hero'));
  assert.ok(fs.statSync(new URL('../public/open/assets/ethpq-hero.webp', import.meta.url)).size > 10_000);
  // The theme changes colours only where the page opts in.
  const css = fs.readFileSync(new URL('../public/open/style.css', import.meta.url), 'utf8');
  assert.ok(css.includes(':root.theme-ethpq, .ethpq-brand {') && css.includes('--rust: #5267b5'));
  assert.equal(css.match(/^:root\{[^}]*--rust:#c94d20/m)?.length, 1);
  fs.rmSync(out, {recursive:true, force:true});
});

test('the motto closes the page as one plain line, and the home card keeps its phrase spans', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-headline-'));
  publishInitiativePages(out, 'abc123', undefined, false, undefined, undefined);
  const html = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8');
  // The hero's own line is the recruiting one; the motto is a single quiet line at the bottom of the page.
  assert.ok(html.includes('<h1 class="want-headline">I want <em>your</em> agent.</h1><p class="want-sub">For a post-quantum Ethereum.</p><a class="bounty-link" href="#rewards">'));
  assert.ok(html.indexOf('class="motto-band"') > html.indexOf('id="progress"'));
  // The link card is one wide picture for every app: the monkey with the headline over its coat, both inside the
  // centre square, which is what an app that crops cards to a square keeps. The title beside it is the hero's two lines.
  for (const card of ['ethpq-poster-8-wide.jpg', 'ethpq-poster-8.jpg', 'ethpq-poster-7-wide.jpg']) assert.ok(fs.statSync(new URL('../public/open/assets/' + card, import.meta.url)).size > 10_000);
  assert.ok(html.includes('<title>I want your agent. For a post-quantum Ethereum. · ethpq — runs on pnp.fun</title>') && html.includes('<meta property="og:title" content="I want your agent. For a post-quantum Ethereum.">'));
  assert.ok(html.includes('<meta property="og:image" content="https://pnp.fun/assets/ethpq-poster-8-wide.jpg"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="https://pnp.fun/assets/ethpq-poster-8-wide.jpg">'));
  const motto = /<div class="motto-band"><p class="motto-line">(.*?)<\/p>/.exec(html)[1];
  assert.equal(motto, 'Apes together migrate Ethereum to <span>post-quantum</span> cryptography.');
  assert.ok(!html.includes('pq-headline'));
  // pnp.fun's home card still sets the headline phrase by phrase.
  assert.deepEqual([...initiativeHeadline.matchAll(/<span>([^<]+)<\/span>/g)].map(m => m[1]),
    ['Apes together', 'migrate', 'Ethereum to', 'post-quantum', 'cryptography.']);
  assert.equal(initiativeHeadline.replace(/<[^>]+>/g, ''), 'Apes together migrate Ethereum to post-quantum cryptography.');
  fs.rmSync(out, {recursive:true, force:true});
});

test('the track strip has one drawn tile per track, each leading to its problem page', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-strip-'));
  publishInitiativePages(out, 'abc123', undefined, false, undefined, undefined);
  const html = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8');
  const strip = /<nav class="track-strip"[^>]*>(.*?)<\/nav>/.exec(html)[1];
  const tiles = [...strip.matchAll(/<a id="(track-[a-z-]+)" href="app\/#\/problems\/[a-z-]+"><svg viewBox="0 0 64 64" aria-hidden="true" focusable="false">(.+?)<\/svg><span><strong>([^<]+)<\/strong><span>([^<]+)<\/span>/g)];
  assert.deepEqual(tiles.map(tile => tile[1]), ['track-post-quantum-signatures', 'track-keccak-proving', 'track-verified-ethereum', 'track-pq-evm-blueprints', 'track-pq-ratchets', 'track-pq-theory']);
  const research = fs.readFileSync(path.join(out, 'ethpq/research/index.html'), 'utf8');
  for (const [, target, drawing, name, line] of tiles) {
    assert.ok(strip.includes('<a id="' + target + '" href="app/#/problems/' + target.slice('track-'.length) + '">'), target);
    assert.ok(research.includes('<li id="' + target + '">'), target);
    assert.ok(drawing.includes('<path ') && !drawing.includes('undefined') && !drawing.includes('NaN'), name);
    assert.ok(line.length > 20 && line.endsWith('.'), name);
  }
  // The hatching the drawings point at is defined once, on the page itself.
  for (const id of ['pq-hatch', 'pq-dense']) assert.equal(html.split('<pattern id="' + id + '"').length, 2, id);
  assert.ok(html.indexOf('class="track-strip"') < html.indexOf('id="record"'));
  fs.rmSync(out, {recursive:true, force:true});
});

test('the open list has one row for each problem in bounties.json, in suggested order of impact', () => {
  const challenges = openProblems(bounties);
  const pools = bounties.challenges.flatMap(challenge => challenge.subPools.filter(pool => pool.status !== 'closed'));
  const published = pools.length;
  assert.equal(challenges.reduce((sum, challenge) => sum + challenge.problems.length, 0), published);
  assert.ok(published >= 10);
  const html = openBoardMarkup(bounties, {base:'/'});
  assert.equal(html.split('<li class="problem open">').length - 1, published);
  // Every row leads with a drawing, and the key to its dots comes once, above the list.
  assert.equal(html.split('class="problem-figure').length - 1, published);
  assert.equal(html.split('class="blueprint-key"').length - 1, 1);
  assert.ok(html.includes('<h3>Open: ' + published + ' problems</h3>') && !html.includes('goal-cell'));
  assert.ok(html.includes('href="/#/problems/keccak-proving"') && html.includes('href="/#/problems/pq-evm-blueprints"'));
  const order = [...html.matchAll(/<code class="problem-id">([^<]+)<\/code>/g)].map(match => match[1]);
  assert.deepEqual([...order].sort(), pools.map(pool => pool.id).sort());
  // Ranked 1..N with no gaps or repeats; the list follows the rank, IV-H first and IV-I second.
  const rank = id => pools.find(pool => pool.id === id).priorityRank;
  assert.deepEqual(order.map(rank), pools.map((_, i) => i + 1));
  assert.deepEqual(order.slice(0, 2), ['IV-H', 'IV-D']);
  assert.ok(html.includes('<code class="problem-id">IV-H</code> · <span class="priority-rank" title="Suggested impact rank">#1</span> <strong class="priority-badge">Recommended #1</strong>'));
  assert.ok(html.includes('<strong class="priority-badge">Runner-up</strong>') && html.split('class="priority-badge"').length - 1 === 2);
  assert.ok(html.includes('<h3>Open: ' + published + ' problems</h3>\n<p class="fine board-order">Suggested order of impact for Ethereum'));
  assert.ok(html.includes('<span>38,400 → 32,000 AND gates</span>') && html.includes('<span>6.6M → 1M gas</span>') && html.includes('<span>Between 51 and 52</span>') && html.includes('<span>One proof</span>'));
  // Titles come from a data file, so they are escaped; and no file means no block, not an empty one.
  assert.ok(openBoardMarkup({challenges:[{number:1, title:'<b>', repositories:['x/y'], subPools:[{id:'A', title:'a < b & "c"'}]}]}).includes('a &lt; b &amp; &quot;c&quot;'));
  assert.equal(openBoardMarkup(undefined), '');
  assert.equal(openBoardMarkup({challenges:[{number:1, title:'t', subPools:[]}]}), '');
});

test('without a priorityRank the open list falls back to the largest allocation first, featured leading ties', () => {
  const html = openBoardMarkup({challenges:[{number:1, title:'t', repositories:['x/y'], subPools:[
    {id:'S', title:'s', allocationUsd:5000}, {id:'L', title:'l', allocationUsd:40000}, {id:'F', title:'f', allocationUsd:5000, featured:true}, {id:'N', title:'n'}]}]});
  assert.deepEqual([...html.matchAll(/<code class="problem-id">([^<]+)<\/code>/g)].map(m => m[1]), ['L', 'F', 'S', 'N']);
  assert.ok(!html.includes('priority-rank') && !html.includes('board-order'));
  // Ranked problems lead the unranked, whatever their allocation.
  const mixed = openBoardMarkup({challenges:[{number:1, title:'t', repositories:['x/y'], subPools:[
    {id:'BIG', title:'b', allocationUsd:90000}, {id:'R2', title:'r', priorityRank:2}, {id:'R1', title:'r', priorityRank:1, priorityTag:'<Top>'}]}]});
  assert.deepEqual([...mixed.matchAll(/<code class="problem-id">([^<]+)<\/code>/g)].map(m => m[1]), ['R1', 'R2', 'BIG']);
  assert.ok(mixed.includes('<strong class="priority-badge">&lt;Top&gt;</strong>') && mixed.includes('board-order'));
});

test('a problem split into steps shows the whole result with the steps of other problems faded', () => {
  const blueprint = {id:'bp one', nodes:[{id:'A', status:'ready'}, {id:'B', status:'pending', dependsOn:['A']}, {id:'C', status:'pending', dependsOn:['B']}]};
  const pool = extra => ({challenges:[{number:1, title:'t', repositories:['x/y'], subPools:[{id:'P', title:'p', ...extra}]}]});
  const drawn = openBoardMarkup(pool({nodes:[{nodeId:'A'}, {nodeId:'B'}]}), {base:'/', blueprints:[blueprint]});
  assert.ok(drawn.includes('<a class="problem-figure problem-steps" href="/open/blueprints/#bp%20one">') && drawn.includes('<span>2 steps, 1 open</span>'));
  assert.equal(drawn.split('<circle').length - 1, 3);
  assert.equal(drawn.split('step-faded').length - 1, 1);
  assert.ok(openBoardMarkup(pool({blueprintNodes:['A']}), {blueprints:[blueprint]}).includes('<span>1 step, open to claim</span>'));
  assert.ok(openBoardMarkup(pool({blueprintNodes:['C']}), {blueprints:[blueprint]}).includes('<span>1 step, waiting on earlier ones</span>'));
  // With no blueprint to draw from, and no record in the data, a problem is the one proof it asks for.
  const lone = openBoardMarkup(pool({nodes:[{nodeId:'A'}, {nodeId:'B'}]}));
  assert.ok(!lone.includes('problem-steps') && lone.includes('<span>One proof</span>') && lone.split('<circle').length - 1 === 1);
  // A record whose marks are missing or not numbers is not drawn as a ladder.
  assert.ok(openBoardMarkup(pool({metric:'evm_gas', baselineTotalBlockGas:5, rungs:[{maxTotalBlockGas:'<svg>'}]})).includes('<span>One proof</span>'));
});

test('the hero offers one main action and a quiet one for researchers, and the research page says what is proved before what is open', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-hero-'));
  publishInitiativePages(out, 'abc123', undefined, false, undefined, undefined);
  const home = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8'), html = fs.readFileSync(path.join(out, 'ethpq/research/index.html'), 'utf8');
  const actions = /<div class="actions">(.*?)<\/div>/.exec(home.slice(home.indexOf('class="hero-pitch"')))[1];
  assert.equal(actions.split('<a ').length - 1, 2);
  assert.ok(actions.startsWith('<a class="button" href="#agent">') && actions.includes('<a class="button secondary" href="research/">'));
  const mark = (page, text) => { const i = page.indexOf(text); assert.ok(i > 0, text); return i; };
  assert.ok(mark(home, 'class="hero-title"') < mark(home, '<img src="https://pnp.fun/assets/ethpq-hero.webp"') && mark(home, '<img src=') < mark(home, 'class="hero-pitch"'));
  // The home page shows the solved problems as ticks, a row a track, and the records that beat their reference.
  const wall = /<ul class="solved-wall">(.*?)<\/ul>/.exec(home)[1];
  assert.equal(wall.split('<svg class="wall-tick').length - 1, 88);
  assert.equal(wall.split('<li>').length - 1, 6);   // every track has a settled goal, pq-theory's first included (pq-theory#2)
  assert.ok(/<h3><svg class="solved-mark".*?<\/svg>Solved: 88 problems<\/h3>/.test(home) && home.includes('<ul class="record-panels">') && !home.includes('<ol class="record-cuts">'));
  const at = text => mark(html, text);
  assert.ok(at('class="problem-list open-list"') < at('class="bounds-figure"') && at('class="bounds-figure"') < at('class="goal-board"') && at('class="goal-board"') < at('class="records-figure"') && !html.includes('class="open-board"'));
  // A track with every opening goal settled must not read as finished, nor promise a count the page never shows.
  assert.ok(html.includes('<h3 class="research-subhead">Solved<span>88</span></h3>') && html.includes('<li><b>20</b>open</li><li><b>88</b>solved</li>') && !html.includes('directions open now') && !/\d of \d+<\/strong>/.test(html));
  // Problems that bounties.json splits into two or more blueprint steps carry the drawing of those steps in their own row.
  const openList = html.slice(html.indexOf('class="problem-list open-list"'), html.indexOf('id="fund"'));
  assert.ok(openList.split('<svg class="blueprint-dag"').length - 1 >= 14 && openList.includes('class="problem-figure problem-steps"') && !html.includes('blueprint-band'));
  // The rollup-randomness and hybrid-account problems draw their steps from the W3-D blueprint.
  const row = id => { const i = openList.indexOf(`<code class="problem-id">${id}</code>`); assert.ok(i > 0, id); return openList.slice(openList.lastIndexOf('<li class="problem open"', i), i); };
  for (const [id, caption] of [['IV-E', '5 steps, 3 open'], ['IV-F', '2 steps, 1 open']]) {
    assert.ok(row(id).includes('href="../blueprints/#pq-rollup-consensus-and-accounts"') && row(id).includes(`<span>${caption}</span>`), id);
  }
  // Points are credit, not money: the page does not call the split a royalty or a payout.
  assert.equal(/royalt|payout|management fee/i.test((home + html).replace(/<textarea[\s\S]*?<\/textarea>/g, '')), false);
  // The settled list holds settled problems only; open ones are in the open list.
  const settled = html.slice(html.indexOf('id="solved"'), html.indexOf('id="measured"'));
  assert.ok(!settled.includes('class="problem open"') && !settled.includes('goal-cell') && settled.split('<li class="problem ').length - 1 === 88);
  // No internal calendar words in the page's own copy; Season 0 is named only in the folded trust list and the archive link.
  const copy = html.replace(/<textarea[\s\S]*?<\/textarea>/g, '').replace(/href="[^"]*"/g, '').replace(/<option[\s\S]*?<\/option>/g, '');
  assert.equal(/Wave \d|Season 1/.test(copy), false, /[^<>]{0,40}(Wave \d|Season 1)[^<>]{0,40}/.exec(copy)?.[0]);
  assert.ok(!html.includes('co-sponsor') && !html.includes('Co-Sponsorship'));
  fs.rmSync(out, {recursive:true, force:true});
});

test('a settled goal can name where it went upstream, and only an https link is shown', () => {
  const board = upstream => goalBoardMarkup({transcribed:'2026-12-04', tracks:[{id:'t', name:'T', readme:'https://example.org/r',
    goals:[{id:'G1', tier:'Target', state:'proved', pr:3, plain:'p', upstream}, {id:'G2', tier:'Target', state:'open', plain:'q'}]}]});
  assert.ok(board('https://github.com/leanEthereum/leanVM/pull/1').includes('<a href="https://github.com/leanEthereum/leanVM/pull/1">Upstream</a>'));
  assert.ok(!board(undefined).includes('Upstream') && !board('javascript:alert(1)').includes('Upstream') && !board('https://x.y/"onload="z').includes('Upstream'));
  assert.ok(!board(undefined).includes('class="problem open"') && !board(undefined).includes('>Open<'));
});

test('a settled goal the maintainers changed their code for links that commit, in the same place', () => {
  const board = goal => goalBoardMarkup({transcribed:'2026-12-04', tracks:[{id:'t', name:'T', readme:'https://example.org/r',
    goals:[{id:'G1', tier:'Target', state:'proved', pr:3, plain:'p', ...goal}]}]});
  const issue = 'https://github.com/leanEthereum/leanVM/issues/1', commit = 'https://github.com/leanEthereum/leanVM/commit/abc1234';
  const both = board({upstream:issue, changed:commit});
  assert.ok(both.includes('<a class="changed-upstream" href="' + commit + '">Changed upstream</a>'));
  assert.ok(!both.includes('>Upstream</a>'));
  // A link that is not https falls back to the report, and says no more than that.
  const fallback = board({upstream:issue, changed:'javascript:alert(1)'});
  assert.ok(fallback.includes('<a href="' + issue + '">Upstream</a>') && !fallback.includes('Changed upstream'));
  // All changes made upstream so far are marked by their maintainers' commits.
  const goals = JSON.parse(fs.readFileSync(new URL('../public/open/research-goals.json', import.meta.url), 'utf8'));
  const marked = goals.tracks.flatMap(track => track.goals).filter(goal => goal.changed);
  assert.deepEqual(marked.map(goal => [goal.id, goal.changed]), [
    ['GoalS1', 'https://github.com/leanEthereum/leanVM/commit/56f4864cba0a9505c0faa607707daf831db704d0'],
    ['EthLib5566_XmssDutyDomainSep', 'https://github.com/ethereum/EthLib/commit/47b461d367f8ea51af922203b819857f3bd25181'],
    ['EthLib5566_ExternalBuilderBidPq', 'https://github.com/ethereum/EthLib/commit/c93e43a023440e9e1f365f0fe4b24c5a4d2a10fa'],
    ['EthLib5566_ParentRequestsKeepReads', 'https://github.com/ethereum/EthLib/commit/ec3451dd964c479ffe6b2662966626e680f291fd'],
    ['EthLib5604_FrameTxHashInjective', 'https://github.com/ethereum/EthLib/commit/42b48aef2061e35f76e80cd99cd800c4d7d48a7b'],
    ['EthLib5604_ProofFramePrefixInvariants', 'https://github.com/ethereum/EthLib/commit/0d8f4c5e085c8df89b36a875e84d1c5763e60f16'],
    ['EthLib5604_ProofFrameDefaultVerify', 'https://github.com/ethereum/EthLib/commit/c43196eb56ec283cb75a4cab7c3265b854023546'],
    ['EthLib5604_FrameValidityRules', 'https://github.com/ethereum/EthLib/commit/ef8b0961ca215bd1373172d584d9362e021ae28c'],
    ['EthLib5604_FrameGasAccounting', 'https://github.com/ethereum/EthLib/commit/471a585f0a375ef2faeca6d7b44b645455f8ccc1'],
    ['EthLib5604_FrameAttemptApproval', 'https://github.com/ethereum/EthLib/commit/797dc70ecb6e8636c230a3acd7786c4da7271a09'],
  ]);
});

test('the solved wall has a tick for each settled goal, and record cuts leave out targets still at their reference', () => {
  const data = {tracks:[
    {id:'keccak-proving', goals:[{state:'proved', plain:'A <b>'}, {state:'refuted', plain:'B'}, {state:'open', plain:'C'}]},
    {id:'pq-ratchets', goals:[{state:'open', plain:'D'}]},
  ]};
  const wall = solvedWallMarkup(data, {base:'/'});
  assert.equal(wall.split('<li>').length - 1, 1, 'a track with nothing settled has no row');
  assert.ok(wall.includes('<a href="/#/problems/keccak-proving">Keccak Optimization</a>') && wall.includes('<strong>2<span class="visually-hidden"> solved</span></strong>'));
  assert.ok(wall.includes('<title>A &lt;b&gt;</title>') && wall.includes('<svg class="wall-tick refuted" viewBox="0 0 12 12"><title>Refuted: B</title>') && !wall.includes('>C<'));
  assert.equal(solvedWallMarkup({tracks:[{id:'x', goals:[{state:'open', plain:'x'}]}]}), '');
  const cuts = recordCutsMarkup([
    {id:'a', reference:1000, best:100, unit:'gas'}, {id:'b', reference:300, best:10, unit:'gas'},
    {id:'still', reference:500, best:500, unit:'gas'}, {id:'bad', reference:'<svg>', best:1, unit:'gas'}, {id:'zero', reference:5, best:0, unit:'gas'},
  ], {names:{a:'Kernel <A>'}});
  // Largest cut first; the name is escaped; both numbers are stated beside the bars.
  assert.deepEqual([...cuts.matchAll(/<strong>([^<]+)<\/strong> less gas/g)].map(m => m[1]), ['30.0×', '10.0×']);
  assert.ok(cuts.includes('<p class="cut-name">Kernel &lt;A&gt;</p>') && cuts.includes('<p class="cut-values">1,000 → 100 gas</p>') && cuts.includes('style="width:10.0%"'));
  assert.ok(!cuts.includes('still') && !cuts.includes('svg') && !cuts.includes('zero'));
  assert.equal(recordCutsMarkup([{id:'still', reference:5, best:5, unit:'gas'}]), '');
  assert.equal(recordCutsMarkup(undefined), '');
});
