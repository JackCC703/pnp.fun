import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import map from '../public/open/results-map.json' with {type:'json'};
import selected from '../public/open/selected-results.json' with {type:'json'};
import resultTargets from '../public/open/result-targets.json' with {type:'json'};
import {highlightLean, leanBlock} from '../public/open/lean-highlight.mjs';
import {resultsMapMarkup, resultsMapTips, targetsTableMarkup, selectedResultsMarkup, exampleResultMarkup} from '../public/open/results-map.mjs';
import {publishInitiativePages} from '../scripts/initiative-pages.mjs';
import audiences from '../public/open/audiences.json' with {type:'json'};
import history from '../public/open/ratchet-history.json' with {type:'json'};
import bounties from '../public/open/bounties.json' with {type:'json'};
import {audienceRows, helpsMarkup} from '../public/open/audiences.mjs';
import {recordSeries, recordsChartMarkup} from '../public/open/records-chart.mjs';

test('Lean source is escaped before it is highlighted: only the highlighter’s own spans are markup', () => {
  const html = highlightLean('theorem t : ∀ k : ℕ, 30≤k → P k -- <img src=x onerror=alert(1)>\n  a<b && "c" </pre><script>x</script>');
  assert.equal(html.replace(/<\/?span[^>]*>/g, '').includes('<'), false);
  assert.deepEqual([...new Set([...html.matchAll(/<span class="([^"]*)">/g)].map(match => match[1]))].sort(), ['cm', 'dn', 'kw', 'nm']);
  assert.ok(html.startsWith('<span class="kw">theorem</span> <span class="dn">t</span> : <span class="kw">∀</span> k : ℕ, <span class="nm">30</span>≤k'));
  assert.ok(html.includes('<span class="cm">-- &lt;img src=x onerror=alert(1)&gt;</span>') && html.includes('a&lt;b &amp;&amp; &quot;c&quot; &lt;/pre&gt;&lt;script&gt;x&lt;/script&gt;'));
  // The text itself is unchanged: taking the spans away and unescaping gives the source back.
  const source = 'def Packing (k d : ℕ) := ∃ (e : V k → Poly), e 0 = 0 -- note';
  assert.equal(highlightLean(source).replace(/<[^>]+>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&'), source);
  assert.equal(highlightLean(undefined), '');
  assert.ok(leanBlock('theorem x : True').startsWith('<pre class="lean"><code><span class="kw">theorem</span>'));
});

test('the results map data adds up: every result is one node with a place in both layouts', () => {
  const {counts, nodes, edges, targets, layouts} = map;
  assert.equal(nodes.length, counts.results);
  assert.equal(counts.lean + counts.note + counts.bytecode, counts.results);
  for (const form of ['lean', 'note', 'bytecode']) assert.equal(nodes.filter(node => node.form === form).length, counts[form], form);
  assert.equal(edges.length, counts.links);
  assert.ok(edges.every(([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a !== b && a >= 0 && b >= 0 && a < nodes.length && b < nodes.length));
  assert.equal(nodes.filter(node => node.target === -1).length, counts.untargeted);
  assert.equal(targets.reduce((sum, target) => sum + target.results, 0) + counts.untargeted, counts.results);
  targets.forEach((target, index) => assert.equal(nodes.filter(node => node.target === index).length, target.results, target.name));
  assert.equal(new Set(nodes.map(node => node.by)).size, counts.contributors);
  for (const layout of [layouts.wide, layouts.tall]) {
    assert.equal(layout.xy.length, nodes.length);
    assert.ok(layout.xy.every(([x, y]) => x >= 0 && y >= 0 && x <= layout.w && y <= layout.h));
    // Every target has a label, and so does the group of results that name none.
    assert.deepEqual(layout.labels.map(label => label.name).sort(), [...targets.map(target => target.name), 'No named target'].sort());
  }
  // A result's target, where it has one, is a target of the map.
  const names = new Set(targets.map(target => target.name));
  for (const [track, prs] of Object.entries(resultTargets.tracks)) for (const [pr, name] of Object.entries(prs)) assert.ok(names.has(name) && /^\d+$/.test(pr), track + '#' + pr);
});

test('the map is drawn twice, wide and tall, with a legend that carries the counts', () => {
  const html = resultsMapMarkup(map);
  assert.equal(html.split('<svg class="map-').length - 1, 2);
  assert.ok(html.includes('<svg class="map-wide" viewBox="0 0 1120 760" role="img"') && html.includes('<svg class="map-tall" viewBox="0 0 390 850" role="img"'));
  assert.equal(html.split('<circle ').length - 1, 2 * map.counts.results);
  assert.equal(html.split('<line ').length - 1, 2 * map.counts.links);
  assert.equal(html.split('<g class="map-label').length - 1, 2 * (map.targets.length + 1));
  assert.equal(html.split('<g class="map-label none" data-target="-1"').length - 1, 2);
  assert.equal(html.split(' none" data-i=').length - 1, 2 * map.counts.untargeted);
  for (const text of [`<b>Lean proof</b> ${map.counts.lean}`, `<b>Research note</b> ${map.counts.note}`, `<b>Bytecode record</b> ${map.counts.bytecode}`, `<b>Builds on</b> ${map.counts.links}`, `Faded: ${map.counts.untargeted} name no target.`])
    assert.ok(html.includes(text), text);
  // Upstream is what a result targets; the page never says a result landed or was adopted there.
  assert.doesNotMatch(html + targetsTableMarkup(map), /landed|adopted|used by|merged upstream/i);
  // The tooltip file leaves the layouts out and keeps one row per node.
  // A result the maintainers upstream changed their code for is lit, and the key links the commit.
  const one = map.nodes.find(node => node.target >= 0), commit = 'https://github.com/example/target/commit/abc1234';
  const marked = resultsMapMarkup(map, {changed:[{track:one.track, pr:one.pr, href:commit}, {track:'no-such-track', pr:1, href:commit}, {track:one.track, pr:one.pr, href:'javascript:alert(1)'}]});
  assert.equal(marked.match(/ changed" data-i="/g).length, 2);
  assert.ok(marked.includes('<span><i class="key-changed"></i><b><a href="' + commit + '">Changed upstream</a></b> 1</span>'));
  assert.ok(!html.includes('changed') && !resultsMapMarkup(map, {changed:[{track:'no-such-track', pr:1, href:commit}]}).includes('changed'));
  // A result named by two upstream changes is one lit dot and counts once in the key.
  const twice = resultsMapMarkup(map, {changed:[{track:one.track, pr:one.pr, href:commit}, {track:one.track, pr:one.pr, href:commit + '5'}]});
  assert.equal(twice.match(/ changed" data-i="/g).length, 2);
  assert.ok(twice.includes('Changed upstream</a></b> 1</span>'));
  assert.deepEqual(resultsMapTips(map, {}, [{track:one.track, pr:one.pr, href:commit}]).changed, [map.nodes.indexOf(one)]);
  assert.ok(!('changed' in resultsMapTips(map, {})));
  const tips = resultsMapTips(map, {'keccak-proving':'Keccak Optimization'});
  assert.equal(tips.nodes.length, map.nodes.length);
  assert.ok(!('layouts' in tips) && tips.tracks['keccak-proving'] === 'Keccak Optimization' && tips.targets[0] === map.targets[0].name);
  assert.ok(tips.nodes.every(node => node.length === 8 && node[0].length <= 180 && Number.isInteger(node[7]) && node[7] >= 0));
  assert.ok(tips.nodes.some(node => node[7] === 0) && Number.isFinite(Date.parse(tips.first)) && tips.edges.length === map.counts.links);
  // The controls are in the page but hidden: the script shows them once it can replay the map.
  assert.ok(html.includes(`<div class="map-bar" hidden><button type="button" class="map-play">Replay</button><input type="range" class="map-time" min="0" max="${map.counts.results}"`));
});

test('selected results show the statement as checked, name no calendar, and link what they target', () => {
  const html = selectedResultsMarkup(selected);
  assert.equal(html.split('<li class="selected-result"').length - 1, selected.results.length);
  for (const result of selected.results) for (const statement of result.statements)
    assert.ok(html.includes(`href="https://github.com/MuncleUscles/${statement.repository}/pull/${statement.pr}"`), result.id);
  assert.ok(html.includes('<a href="https://github.com/leanEthereum/leanVM/issues/721"><code>leanEthereum/leanVM#721</code></a>'));
  assert.ok(html.includes('<a href="https://github.com/ethereum/EthLib/tree/212d502f"><code>ethereum/EthLib@212d502f</code></a>'));
  assert.doesNotMatch(html, /Wave|Season|royalt|payout/);
  // A hostile data file stays text.
  const hostile = selectedResultsMarkup({results:[{id:'x', tier:'<b>', target:'<i>', title:'<script>', line:'"q"', also:[], caveat:'<u>', statements:[{name:'A.b', repository:'r', pr:1, by:'<a>', lean:'theorem <x>'}]}]});
  assert.ok(!/<(b|i|u|script|x)>/.test(hostile) && hostile.includes('&lt;script&gt;') && hostile.includes('@&lt;a&gt;'));
  const example = exampleResultMarkup(selected, map);
  assert.ok(example.includes('<h3>Example result</h3>') && example.includes('<math display="block">') && example.includes('<pre class="lean"><code><span class="kw">def</span> <span class="dn">Packing</span>'));
  assert.ok(example.includes('href="https://github.com/MuncleUscles/keccak-proving/pull/34"') && /Built on by<\/dt><dd>\d+ later results/.test(example));
  // GenLayer is credited with judging, never with checking, and the link is this result's own review.
  assert.ok(example.includes('<dt>Checked by</dt><dd>Six Lean 4.36 checkers</dd>') && /<dt>Judged by<\/dt><dd><a href="https:\/\/explorer-studio\.genlayer\.com\/tx\/0x[0-9a-f]{64}">GenLayer validators<\/a><\/dd>/.test(example));
  assert.doesNotMatch(example, /Verified by/);
  const unreviewed = structuredClone(selected);
  for (const result of unreviewed.results) for (const statement of result.statements) statement.review = '"><script>';
  assert.doesNotMatch(exampleResultMarkup(unreviewed, map), /Judged by|script/);
  assert.equal(exampleResultMarkup({results:[]}, map), '');
});

test('the home page carries the map, one worked example and three steps for an agent, under plain headings', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-register-'));
  publishInitiativePages(out, 'abc123', undefined, true, undefined, undefined, {redirected:false});
  const home = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8'), old = fs.readFileSync(path.join(out, 'ethereum-pq/index.html'), 'utf8');
  const results = home.slice(home.indexOf('<section id="results"'), home.indexOf('<section id="record"'));
  assert.ok(results.includes('<h2 id="results-heading">All results</h2>') && results.includes(`${map.counts.results.toLocaleString('en-US')} merged results as of 10 Dec 2026, grouped by what they target.`));
  assert.ok(results.includes('<figure class="results-map">') && results.includes('href="research/#targets"'));
  assert.ok(home.indexOf('<section id="record"') < home.indexOf('class="example-result"') && home.indexOf('class="example-result"') < home.indexOf('<section id="progress"'));
  // Headings are plain labels: none is a sentence with a comma in it.
  for (const [, heading] of home.matchAll(/<h[23][^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]+)<\/h[23]>/g)) assert.ok(!heading.includes(','), heading);
  const agent = home.slice(home.indexOf('<section id="agent"'));
  assert.equal(/<ol class="agent-steps">(.*?)<\/ol>/.exec(agent)[1].split('<li>').length - 1, 3);
  assert.ok(agent.includes('<details class="fold agent-prompt"><summary>Choose a track or read the prompt</summary><label for="pq-agent-track">Assignment</label><select id="pq-agent-track">'));
  assert.ok(agent.includes('id="pq-copy-status"') && agent.includes('id="pq-guide"') && !agent.includes('class="eyebrow"'));
  assert.doesNotMatch(home.replace(/<textarea[\s\S]*?<\/textarea>/g, ''), /Wave \d|royalt|payout|\$\d/);
  // pnp.fun's copy of the page, when it is not a redirect, keeps the page it had: no map, no example.
  assert.ok(!old.includes('id="results"') && !old.includes('class="example-result"') && old.includes('<ol class="agent-steps">'));
  // The tooltips' data is published beside the other feeds.
  const tips = JSON.parse(fs.readFileSync(path.join(out, 'ethereum-pq/results-map.json'), 'utf8'));
  assert.equal(tips.nodes.length, map.counts.results);
  assert.equal(tips.tracks['verified-ethereum'], 'Protocol Soundness');
  fs.rmSync(out, {recursive:true, force:true});
});

test('who it helps is a short list of project types, each tied to targets and open problems, with named projects only as examples', () => {
  const rows = audienceRows(audiences, map, bounties);
  assert.deepEqual(rows.map(row => row.id), ['wallets', 'rollups', 'privacy', 'validators', 'provers', 'bridges']);
  // Every tag names a target of the map and a known type; every target is relevant to someone.
  const names = new Set(map.targets.map(target => target.name)), ids = new Set(rows.map(row => row.id));
  assert.deepEqual(Object.keys(audiences.targets).sort(), [...names].sort());
  for (const [name, tags] of Object.entries(audiences.targets)) assert.ok(names.has(name) && tags.length && tags.every(id => ids.has(id)), name);
  for (const row of rows) {
    assert.ok(row.targets.length && row.open > 0 && row.gives.split(' ').length <= 9, row.id);
    assert.equal(row.results, row.targets.reduce((sum, index) => sum + map.targets[index].results, 0), row.id);
  }
  const pools = bounties.challenges.flatMap(challenge => challenge.subPools);
  for (const pool of pools) assert.ok(pool.audiences.length && pool.audiences.every(id => ids.has(id)), pool.id);
  const html = helpsMarkup(rows, {research:'research/'});
  assert.ok(html.startsWith('<section id="helps" class="initiative-helps" aria-labelledby="helps-heading"><h2 id="helps-heading">Who it helps</h2>'));
  assert.equal(html.split('<button type="button" class="helps-pick"').length - 1, 6);
  assert.ok(html.includes('data-group="rollups" data-name="Rollups" data-targets="3 7" aria-pressed="false">Rollups</button>') && html.includes('<a href="research/#for-rollups">5 open</a>'));
  // A named project is an example of a type: the page says so, and never says a project uses or backs the work.
  assert.ok(html.includes('Named projects are examples, not affiliates.'));
  assert.doesNotMatch(html + JSON.stringify(audiences.groups), /used by|adopted|partner|endorse|backed by/i);
  assert.equal(helpsMarkup([]), '');
});

test('the records are drawn as steps down from each reference, from the merged record history', () => {
  const targets = bounties.ratchets.targets, ids = new Set(targets.map(target => target.id));
  // The history names real targets, runs in merge order, and within a target only ever goes down by at least the minimum step.
  assert.ok(history.records.every(record => ids.has(record.target) && Number.isSafeInteger(record.value) && Number.isInteger(record.pr) && Number.isFinite(Date.parse(record.at))));
  assert.deepEqual(history.records.map(record => record.at), history.records.map(record => record.at).sort());
  const number = text => Number(String(text).replace(/[^0-9]/g, ''));
  for (const target of targets) {
    let best = number(target.baseline);
    for (const record of history.records.filter(record => record.target === target.id)) {
      assert.ok(record.value <= best - number(target.minStep), target.id + ' PR ' + record.pr);
      best = record.value;
    }
  }
  assert.ok(history.omitted.every(record => ids.has(record.target) && !history.records.some(other => other.pr === record.pr)));
  const series = recordSeries(targets, history, {'ethdilithium-bitunpack-evm':'ZKNox ML-DSA 18-bit z unpacker', 'whir-pcs-fold-evm':'WHIR folding round'});
  assert.equal(series[0].name, 'ZKNox ML-DSA 18-bit z unpacker');
  assert.deepEqual([series[0].reference, series[0].best, series[0].steps.length], [142586, 4294, 3]);
  assert.equal(series[1].name, 'WHIR folding round');
  assert.deepEqual([series[1].reference, series[1].best, series[1].steps.length], [127842, 3899, 3]);
  assert.ok(series.every((row, index) => row.steps.length && (!index || series[index - 1].reference / series[index - 1].best >= row.reference / row.best)));
  assert.equal(series.reduce((sum, row) => sum + row.steps.length, 0), history.records.length);
  const html = recordsChartMarkup(series, history);
  assert.equal(html.split('<li class="record-panel">').length - 1, series.length);
  assert.equal(html.split('<circle ').length - 1, history.records.length);
  assert.ok(html.includes('<p class="record-cut"><b>32.8×</b> less gas</p>') && html.includes('<a href="https://github.com/MuncleUscles/pq-ratchets/pull/7"><circle '));
  assert.ok(html.includes('<summary>Show as a table</summary>') && !html.includes('is not drawn'));
  assert.ok(recordsChartMarkup(series, {...history, omitted:[{target:targets[0].id, pr:1, why:'x'}]}).includes('1 record that states no exact figure is not drawn.'));
  // The home page takes the panels alone; hostile names stay text.
  assert.ok(recordsChartMarkup(series.slice(0, 4), history, {caption:false}).startsWith('<ul class="record-panels">'));
  assert.ok(!recordsChartMarkup(recordSeries([{id:'x', metric:'exec_gas', baseline:'100 gas'}], {records:[{target:'x', pr:1, by:'<b>', at:'2026-12-06T00:00:00Z', value:50}]}, {x:'<script>'}), {records:[{at:'2026-12-06T00:00:00Z'}]}).includes('<script>'));
  assert.equal(recordsChartMarkup([], history), '');
});

test('the home page says who the work helps above the map, and draws its gas records as charts', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pnp-helps-'));
  publishInitiativePages(out, 'abc123', undefined, true, undefined, undefined, {redirected:false});
  const home = fs.readFileSync(path.join(out, 'ethpq/index.html'), 'utf8'), old = fs.readFileSync(path.join(out, 'ethereum-pq/index.html'), 'utf8');
  assert.ok(home.indexOf('<section id="helps"') > 0 && home.indexOf('<section id="helps"') < home.indexOf('<section id="results"'));
  const research = fs.readFileSync(path.join(out, 'ethpq/research/index.html'), 'utf8');
  assert.ok(home.includes('href="research/#for-wallets"') && research.includes('id="for-wallets" data-for="wallets"'));
  const record = home.slice(home.indexOf('<section id="record"'), home.indexOf('<section id="progress"'));
  assert.equal(record.split('<li class="record-panel">').length - 1, 4);
  assert.ok(!old.includes('id="helps"') && !old.includes('record-panel') && old.includes('<ol class="record-cuts">'));
  // The research page: the targets say what is solved and open for each, then one section holds every problem.
  assert.ok(research.includes('<th scope="col" class="target-number">Goals solved</th><th scope="col" class="target-number">Open problems</th>'));
  const solved = research.slice(research.indexOf('id="solved"'), research.indexOf('id="measured"'));
  assert.equal(solved.split('<li class="problem ').length - 1, 88);
  assert.equal(solved.split(' data-targets="').length - 1, 88);
  assert.ok(solved.includes('<summary class="solved-more">Show all 88</summary>') && solved.includes(' data-targets="leanVM" data-for="validators|provers">'));
  assert.equal(research.split('<h2').length - 1, 9);
  // A reward from outside the project. The home page, for someone with an agent, says who pays, how much
  // and how to claim it; the research page only lists it, beside the way to add another.
  const rewards = home.slice(home.indexOf('<section id="rewards"'), home.indexOf('<section id="questions"'));
  assert.ok(home.indexOf('<section id="agent"') < home.indexOf('<section id="rewards"'));
  assert.ok(rewards.includes('<h2 id="rewards-heading">Research bounty</h2>') && rewards.includes('<p class="reward-by">GenLayer Foundation</p>') && rewards.includes('<b>300 GLP</b> for each credited machine-checked result, up to 10 per Portal account') && rewards.includes('3,000 GLP at most') && !rewards.includes('No cap') && rewards.includes('Claim GLP'));
  assert.equal(rewards.split('<ol class="reward-steps">')[1].split('</ol>')[0].split('<li>').length - 1, 3);
  assert.ok(rewards.includes('<a href="https://portal.genlayer.foundation">GenLayer Foundation Portal</a>') && rewards.includes('href="research/#fund"'));
  const hero=home.slice(home.indexOf('class="initiative-hero"'),home.indexOf('id="tracks"'));
  assert.ok(hero.includes('class="bounty-link" href="#rewards"><strong>1,000,000 GEN</strong>'));
  assert.ok(!hero.includes('GLP'));
  assert.ok(rewards.includes('<details class="portal-points"><summary>'));
  const [pool,glp]=rewards.split('<details class="portal-points">');
  assert.match(pool, /class="pool-amount">1,000,000 GEN/);
  assert.doesNotMatch(JSON.stringify(bounties), /"[^"]*(?:Usd|referencePoolSummary|coSponsorshipTiers|payoutModel)"/);
  assert.match(pool, /in proportion to research credit.*10% cap per account.*including past work/);
  assert.match(pool, /Registration opens later/);
  assert.match(pool, /wallet screening apply/);
  assert.match(pool, /after its public launch/);
  assert.doesNotMatch(pool, /300 GLP|10 results|4 Dec|per Portal account/);
  assert.match(glp, /300 GLP.*up to 10 per Portal account/);
  assert.match(glp, /4 Dec 2026/);
  assert.doesNotMatch(glp, /1,000,000 GEN|10% of the pool/);
  const fund = research.slice(research.indexOf('<section id="fund"'));
  assert.match(fund, /1,000,000 GEN shared in proportion to ETHPQ research credit/);
  assert.match(fund, /300 GLP for each credited machine-checked result, up to 10 per Portal account/);
  assert.ok(!research.includes('reward-steps') && fund.indexOf('id="rewards"') < fund.indexOf('class="research-actions"'));
  fs.rmSync(out, {recursive:true, force:true});
});

test('the map replay never asks for a count outside the results', () => {
  // A frame's timestamp can be earlier than the click that started the replay; the count it gives
  // was once negative, which read past the start of the results and stopped the animation on an empty map.
  const script = fs.readFileSync(new URL('../public/open/initiative-page.mjs', import.meta.url), 'utf8');
  assert.ok(script.includes('Math.min(1, Math.max(0, (now - started) / length))'));
  assert.ok(script.includes('const count = Math.max(0, Math.min(order.length, Math.round(Number(upTo) || 0)));'));
});
