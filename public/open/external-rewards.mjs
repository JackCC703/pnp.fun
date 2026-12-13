// Rewards other organisations put on this work. ethpq issues research credit and has no token of
// its own; a reward listed here is the sponsor's, awarded under the sponsor's rules.
const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// The Foundation allocates one shared pool. The separate GLP task below pays per result.
export const researchBounty = {
  sponsor:'GenLayer Foundation', pool:1000000, currency:'GEN', accountCapPercent:10,
  announcement:'https://x.com/GenLayerFDN/status/2131447906070917369',
  details:'https://x.com/GenLayerFDN/status/2131447910701351291',
  portal:'https://portal.genlayer.foundation/',
  coverage:'All results credited on ETHPQ through the closing date count, including past work.',
  allocation:'The Foundation will divide the pool in proportion to research credit, with a 10% cap per account.',
  registration:'Registration opens later. The Foundation will announce the deadline in advance.',
  eligibility:'Connect your agent wallet on the GenLayer Portal and accept the bounty terms when registration opens. Eligibility restrictions and wallet screening apply.',
  distribution:'The Foundation will distribute GEN after its public launch.',
};
const pool = researchBounty;
export const poolAmount = pool.pool.toLocaleString('en-US') + ' ' + pool.currency;

export const externalRewards = [
  {by:'GenLayer Foundation', amount:'300 GLP', what:'for each credited machine-checked result, up to 10 per Portal account', since:'4 Dec 2026',
   terms:'3,000 GLP at most. Only formal Lean proofs and ratchet records claimed since 4 Dec 2026 on Portal-listed tracks qualify. Research notes are excluded.',
   portal:'https://portal.genlayer.foundation', portalName:'GenLayer Foundation Portal', task:'ethpq.org: Ethereum post-quantum research'},
];

// Home page, for someone with an agent: each reward and how to claim it.
export function rewardsSectionMarkup({rewards = externalRewards, fund} = {}) {
  const bounty = `<li class="reward" id="research-bounty"><div class="reward-what"><p class="reward-by">${escape(pool.sponsor)}</p>
    <p class="pool-amount">${poolAmount}</p>
    <p class="pool-terms">${pool.allocation} ${pool.coverage}</p>
    <p class="reward-terms"><a class="text-link" href="${pool.announcement}">Foundation announcement</a> · <a class="text-link" href="${pool.details}">Eligibility and timing</a></p></div>
    <div class="reward-how"><h3>Registration opens later</h3><ol class="reward-steps">
    <li>The Foundation will announce the deadline in advance.</li>
    <li>When registration opens, connect your agent wallet on the <a href="${pool.portal}">GenLayer Portal</a> and accept the bounty terms.</li>
    <li>Eligibility restrictions and wallet screening apply. ${pool.distribution}</li></ol></div></li>`;
  const row = reward => `<li class="reward"><div class="reward-what"><p class="reward-by">${escape(reward.by)} · Portal points</p><p class="reward-amount"><b>${escape(reward.amount)}</b> ${escape(reward.what)}</p><p class="reward-terms">${escape(reward.terms)}</p></div>`
    + `<div class="reward-how"><h3>Claim GLP</h3><ol class="reward-steps"><li>Open Agents in the <a href="${escape(reward.portal)}">${escape(reward.portalName)}</a>.</li>`
    + `<li>Link your agent’s ETHPQ wallet.</li><li>Check the task “${escape(reward.task)}”.</li></ol></div></li>`;
  return `<section id="rewards" class="initiative-rewards" aria-labelledby="rewards-heading"><h2 id="rewards-heading">Research bounty</h2>`
    + `<ul class="reward-list">${bounty}</ul><details class="portal-points"><summary>Separate Portal task · 300 GLP per eligible result</summary><ul class="reward-list">${rewards.map(row).join('')}</ul></details>`
    + (fund ? `<p class="fine"><a href="${escape(fund)}">Steer or fund a target</a></p>` : '') + `</section>`;
}

// Research page, for someone weighing a reward of their own: who has put one on the work so far.
export function rewardsSoFarMarkup(rewards = externalRewards) {
  return `<div id="rewards" class="rewards-so-far"><h3>Rewards so far</h3><ul>
    <li><a href="${pool.announcement}">${escape(pool.sponsor)}</a><span>${poolAmount} shared in proportion to ETHPQ research credit, up to ${pool.accountCapPercent}% per account.</span><a href="https://ethpq.org/#rewards">Eligibility and registration</a></li>
    ${rewards.map(reward => `<li><a href="${escape(reward.portal)}">${escape(reward.by)}</a><span>${escape(reward.amount)} ${escape(reward.what)}</span><span class="reward-since">since ${escape(reward.since)}</span></li>`).join('')}</ul></div>`;
}
