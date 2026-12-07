/* Betting splits: % of bets vs % of handle. Honest feed only — if no data
   provider is wired, the page says so plainly instead of faking numbers. */
import { api, esc, refreshUser, fmtTime } from './app.js';

function splitBar(label, bets, handle) {
  const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
  const bar = (value, name, money = false) => valid(value)
    ? `<div class="split-bar${money ? ' money' : ''}"><i style="width:${value}%"></i><span>${value}% ${name}</span></div>`
    : `<p class="reason" style="margin:4px 0">${name}: not reported</p>`;
  return `<div class="split-row"><span class="split-label">${esc(label)}</span>
    <div class="split-bars">${bar(bets, 'bets')}${bar(handle, 'handle', true)}</div></div>`;
}

function splitCard(g) {
  const mk = g.markets || {};
  const sections = [];
  if (mk.moneyline) sections.push(`<div class="split-sec"><b>Moneyline</b>${splitBar(g.homeTeam, mk.moneyline.home?.bets, mk.moneyline.home?.handle)}${splitBar(g.awayTeam, mk.moneyline.away?.bets, mk.moneyline.away?.handle)}</div>`);
  if (mk.spread) sections.push(`<div class="split-sec"><b>Spread</b>${splitBar(g.homeTeam, mk.spread.home?.bets, mk.spread.home?.handle)}${splitBar(g.awayTeam, mk.spread.away?.bets, mk.spread.away?.handle)}</div>`);
  if (mk.total) sections.push(`<div class="split-sec"><b>Total</b>${splitBar('Over', mk.total.over?.bets, mk.total.over?.handle)}${splitBar('Under', mk.total.under?.bets, mk.total.under?.handle)}</div>`);
  return `<div class="card">
    <div class="league-tag">${esc((g.league || '').toUpperCase())}</div>
    <div class="matchup" style="font-size:22px">${esc(g.awayTeam)} @ ${esc(g.homeTeam)}</div>
    <p class="reason" style="font-size:12.5px">${g.commence ? esc(fmtTime(g.commence)) : ''}</p>
    ${sections.join('') || '<p class="reason">No split markets reported for this game.</p>'}
  </div>`;
}

function coverageSection(rows) {
  const cards = (Array.isArray(rows) ? rows : []).map(r => `<div class="card">
    <div class="league-tag">${esc(String(r.league || '').toUpperCase())}</div>
    <div class="matchup" style="font-size:22px">${esc(r.games)} games · ${esc(r.books)} books</div>
    <p class="reason">${esc(r.markets)} market types · ${esc(r.observations)} stored quote observations</p>
    <p class="reason">Latest recorded: ${esc(r.latestAt || 'not available')}</p>
  </div>`).join('');
  return `<section style="margin-top:20px"><h2 class="sec-title">RECORDED MARKET COVERAGE</h2>
    <p class="reason">The last seven days of stored price observations, not wagers, bet counts, handle or live quotes. This view does not request additional provider data.</p>
    ${cards ? '<div class="grid">' + cards + '</div>' : '<div class="card"><p class="reason">No recorded quote snapshots in the last seven days.</p></div>'}</section>`;
}

async function load() {
  const feed = document.getElementById('splits-feed');
  try {
    const { data } = await api('/api/splits');
    if (!data.available) {
      feed.innerHTML = `<div class="card">
        <div class="league-tag">STATUS</div>
        <div class="matchup" style="font-size:24px">Public betting percentages unavailable</div>
        <p class="reason">${esc(data.note || 'Public betting splits are not available yet.')}</p>
        <p class="reason">Betting percentages and handle data will appear only when a verified feed is available. No estimated or simulated splits are shown here.</p>
        <p class="reason" style="font-size:12.5px">Market data availability is shown separately on the <a href="/alerts" style="color:var(--gold)">Alerts</a> page.</p>
      </div>${coverageSection(data.marketCoverage)}`;
      return;
    }
    if (!data.splits.length) {
      feed.innerHTML = '<div class="card"><p class="reason">No games with reported splits right now.</p></div>' + coverageSection(data.marketCoverage);
      return;
    }
    feed.innerHTML = `<div class="grid">${data.splits.map(splitCard).join('')}</div>` + coverageSection(data.marketCoverage);
  } catch {
    feed.innerHTML = '<div class="card"><p class="reason">Could not load splits right now. Try refreshing.</p></div>';
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  await refreshUser();
  load();
});
