import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {publishInitiativePages} from '../scripts/initiative-pages.mjs';
import {blueprintIndex} from '../scripts/build-open-site.mjs';
import updates from '../public/open/changelog.json' with {type:'json'};

const rendered = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ethpq-static-'));
  publishInitiativePages(dir, 'abc123');
  const read = slug => fs.readFileSync(path.join(dir, slug, 'index.html'), 'utf8');
  return {changelog: read('changelog'), home: read('ethpq')};
};

test('changelog keeps the pnp.fun look and folds long notes', () => {
  const {changelog} = rendered();
  assert.match(changelog, /<html lang="en"><head>/, 'no theme class: the changelog covers every pnp.fun track');
  assert.match(changelog, /<title>Research changelog · pnp\.fun<\/title>/);
  assert.ok(changelog.includes('<a class="wordmark" href="/">pnp.fun</a>'));
  assert.ok(changelog.includes('href="/changelog.json"'));
  for (const entry of updates.entries) assert.ok(changelog.includes(entry.title.replaceAll('&', '&amp;')), entry.title);
  for (const date of new Set(updates.entries.map(e => e.date))) assert.ok(changelog.includes(`<time datetime="${date}">`));
  const long = updates.entries.filter(e => e.summary.length > 320).length;
  assert.equal(changelog.match(/<summary>Full notes<\/summary>/g)?.length ?? 0, long);
  assert.ok(!changelog.includes('href="https://pnp.fun/ethereum-pq/"'), 'initiative links skip the redirect');
  assert.ok(changelog.includes('href="https://ethpq.org/"'));
  assert.ok(changelog.includes('<li>Keccak Optimization</li>'));
  assert.doesNotMatch(changelog.replace(/<main[\s\S]*<\/main>/, ''), /Wave|Season/);
});

test('ethpq.org keeps its relative wordmark link', () => {
  const {home} = rendered();
  assert.ok(home.includes('<html lang="en" class="theme-ethpq" data-nav-one data-nav-free'));
  assert.ok(home.includes('<a class="lockup-mark" href="./" tabindex="-1" aria-hidden="true"><img src="https://pnp.fun/assets/ethpq-logo.webp" alt="" width="64" height="64"></a><a class="wordmark" href="./" aria-label="ethpq home">eth<span>pq</span></a><a class="run-on" href="https://pnp.fun/">runs on pnp.fun</a>'));
});

const nodes = [
  {id:'A', title:'Spec <one>', status:'ready', dependsOn:[], leanTarget:{topTheorem:'W.a'}},
  {id:'B', title:'Lemma', status:'pending', dependsOn:['A']},
  {id:'C', title:'Done', status:'proved', dependsOn:['A']},
  {id:'D', title:'Top', status:'pending', dependsOn:['B', 'C', 'missing']},
];

test('blueprint index is an ethpq.org page: its home and the app beside it, the rest on pnp.fun', () => {
  const html = blueprintIndex([
    {file:'x&y.blueprint.json', id:'x', problem:'keccak-proving', title:'<script>alert(1)</script> & co', description:'Uses "quotes"', nodes},
    {file:'bare.blueprint.json', id:'bare'},
  ], 'abc123');
  assert.ok(html.includes('<html lang="en" class="theme-ethpq" data-nav-one data-nav-free'));
  assert.ok(html.includes('<a class="lockup-mark" href="../" tabindex="-1" aria-hidden="true"><img src="https://pnp.fun/assets/ethpq-logo.webp" alt="" width="64" height="64"></a><a class="wordmark" href="../" aria-label="ethpq home">eth<span>pq</span></a><a class="run-on" href="https://pnp.fun/">runs on pnp.fun</a>'));
  // The header is the one every ethpq page has, and it stays on ethpq.org.
  for (const href of ['../#tracks', '../app/#/contributions?track=ethereum-pq', '../app/#/leaderboard?track=ethereum-pq', '../app/#/how-it-works?track=ethereum-pq', '../#agent']) assert.ok(html.includes('href="' + href + '"'), href);
  assert.ok(!/href="(https:\/\/pnp\.fun)?\/#\//.test(html), 'no link into the app on pnp.fun');
  // A local preview keeps the page's files on its own server.
  assert.ok(blueprintIndex([], 'abc123', 'http://localhost:1').includes('href="http://localhost:1/style.css?v=abc123"'));
  assert.match(html, /<title>Blueprints · ethpq — runs on pnp\.fun<\/title>/);
  assert.ok(html.includes('<meta property="og:site_name" content="ethpq — runs on pnp.fun">'));
  assert.ok(html.includes('<link rel="canonical" href="https://ethpq.org/blueprints/">'));
  assert.ok(html.includes('/assets/ethpq-poster-8-wide.jpg'));
  assert.ok(html.includes('href="https://pnp.fun/style.css?v=abc123"'));
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; co'));
  assert.ok(html.includes('Spec &lt;one&gt;'));
  assert.ok(html.includes('Uses &quot;quotes&quot;'));
  assert.ok(html.includes('href="https://pnp.fun/open/blueprints/x%26y.blueprint.json"'));
  assert.ok(html.includes('4 steps · 1 open to claim · 1 proved'));
  assert.ok(html.includes('Keccak Proving Optimization'));
  assert.equal(html.match(/<circle /g).length, nodes.length);
  assert.ok(html.includes('0 steps · 0 open to claim'), 'a manifest without nodes still lists');
  assert.ok(html.includes('href="../#record"'));
  assert.doesNotMatch(html, /Wave|Season/);
});

// Run as a command, the build starts on the entry line; a helper declared below that line is not
// yet initialised when the build reaches it, and the deploy fails where the imported build passes.
test('the build script keeps its command-line entry after every helper', () => {
  const lines = fs.readFileSync(new URL('../scripts/build-open-site.mjs', import.meta.url), 'utf8').trimEnd().split('\n');
  assert.ok(lines.at(-1).startsWith('if(process.argv[1]&&'));
  assert.equal(lines.filter(line => line.includes('await buildOpenSite(')).length, 1);
});

// The tab icon is the two letters "pq" from the wordmark, flat enough to read at 16 pixels.
test('ethpq pages use the pq mark as their tab icon', () => {
  assert.ok(rendered().home.includes('<link rel="icon" href="https://pnp.fun/assets/ethpq-pq.png" type="image/png"><link rel="apple-touch-icon" href="https://pnp.fun/assets/ethpq-pq-180.png">'));
  for (const file of ['ethpq-pq.png', 'ethpq-pq-180.png']) assert.ok(fs.statSync(new URL('../public/open/assets/' + file, import.meta.url)).size > 500);
  assert.ok(fs.readFileSync(new URL('../public/open/app.mjs', import.meta.url), 'utf8').includes("initiative?'assets/ethpq-pq.png':'favicon.svg'"));
});

test('the hero carries the upstream and solved counts and the strip names the third track by what it proves', () => {
  const {home} = rendered();
  assert.match(home, /<div class="initiative-numbers" data-initiative-activity data-upstream="[1-9][0-9]*" data-solved="[1-9][0-9]*">/);
  assert.ok(home.includes('<strong>Protocol Soundness</strong><span>Hunt real bugs in 160-bit + one-prover leanVM@1dc25498, close LIMITATIONS.md, and verify EIP-8288.</span>'));
  const live = fs.readFileSync(new URL('../public/open/initiative-live.mjs', import.meta.url), 'utf8');
  assert.ok(live.includes('activityMarkup(snapshot, lead)'));
  assert.ok(live.includes('panel.dataset.upstream'));
  const css = fs.readFileSync(new URL('../public/open/style.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.lockup\s+\.run-on\s*\{[^}]*display:\s*none/);
  assert.match(css, /\.theme-ethpq\s+\.initiative-hero\s+\.initiative-numbers\s+dl\s*\{[^}]*repeat\(4,\s*minmax\(0,1fr\)\)/);
});
