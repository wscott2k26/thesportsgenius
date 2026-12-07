import { api, esc, fmtTime } from './app.js';

const grid = document.getElementById('sims-grid');
const meta = document.getElementById('sim-meta');

function verdictPill(play, verdictText, noPlayText) {
  if (play) return `<span class="verdict-pill play">${esc(verdictText || 'PLAY')}</span>`;
  return `<span class="verdict-pill noplay">${esc(noPlayText || 'NO PLAY')}</span>`;
}

function card(g) {
  const e = g.event;
  const s = g.sim;
  const homePct = s ? s.pHomeWin : null;
  const awayPct = s ? s.pAwayWin : null;
  const injAdj = [];
  if (g.injuries && g.injuries.available) {
    for (const side of ['home', 'away']) {
      const adj = g.injuries.adjustments && g.injuries.adjustments[side];
      if (adj && adj.applied && adj.applied.length) {
        const team = side === 'home' ? e.home.abbr : e.away.abbr;
        injAdj.push(`${team}: ${adj.applied.map(a => esc(a.player) + ' out').join(', ')}`);
      }
    }
  }
  return `<div class="card">
    <div class="row" style="justify-content:space-between">
      <span class="chip">NFL</span>
      <span class="meta">${esc(fmtTime(e.date))}${e.week ? ` · Week ${esc(e.week)}` : ''}${e.source === 'odds_api_schedule' ? ' · Alternate schedule' : ''}</span>
    </div>
    <h3 style="margin:12px 0 2px">${esc(e.away.name)} at ${esc(e.home.name)}</h3>
    ${s ? `
    <div class="sim-bar-row">
      <span class="sim-bar-label">${e.away.logo ? `<img src="${esc(e.away.logo)}" alt="">` : ''}${esc(e.away.abbr)}</span>
      <span class="sim-bar"><i style="width:${awayPct}%;background:${e.away.color ? '#' + esc(e.away.color) : 'var(--gold-deep)'}"></i></span>
      <span class="sim-bar-pct">${awayPct}%</span>
    </div>
    <div class="sim-bar-row">
      <span class="sim-bar-label">${e.home.logo ? `<img src="${esc(e.home.logo)}" alt="">` : ''}${esc(e.home.abbr)}</span>
      <span class="sim-bar"><i style="width:${homePct}%;background:${e.home.color ? '#' + esc(e.home.color) : 'var(--gold)'}"></i></span>
      <span class="sim-bar-pct">${homePct}%</span>
    </div>
    <p class="proj-score">${esc(e.away.abbr)} ${Math.round(s.awayScoreMean)} — ${Math.round(s.homeScoreMean)} ${esc(e.home.abbr)}</p>
    <p class="reason">Projected score (mean of 10,000 sims). Median margin and full market comparison on the game page.</p>
    <div class="row" style="gap:8px;flex-wrap:wrap">
      ${verdictPill(s.atsPlay, s.atsVerdict, g.market && g.market.available && g.market.spread != null ? 'NO PLAY — spread' : 'NO PLAY — no line')}
      ${verdictPill(s.totalPlay, s.totalVerdict, g.market && g.market.available && g.market.total != null ? 'NO PLAY — total' : 'NO PLAY — no line')}
    </div>
    ${injAdj.length ? `<p class="sim-meta" style="margin-top:10px">Injury-adjusted: ${injAdj.join(' · ')}</p>` : ''}
    <a class="btn-gold" href="/sim-game?id=${encodeURIComponent(e.id)}" style="display:inline-block;margin-top:12px">Full sim, props &amp; play-by-play →</a>`
    : `<p class="reason">Sim unavailable for this game (${esc(g.error || 'no ratings')}). Nothing is shown rather than a made-up number.</p>`}
  </div>`;
}

async function load() {
  try {
    const { res, data: d } = await api('/api/sims');
    if (!res.ok || !Array.isArray(d.games)) throw new Error('sim_list_unavailable');
    const rm = d.ratingsMeta;
    meta.innerHTML = rm
      ? `Ratings: <b>${esc(rm.source === 'espn-live' ? 'ESPN live standings' : 'ESPN snapshot (live feed unreachable)')}</b> · fetched ${esc(String(rm.fetchedAt || '').slice(0, 16).replace('T', ' '))} UTC · ${esc(rm.teamsCount)} teams${rm.stale ? ' · <b>STALE</b>' : ''} · Odds: <b>${d.oddsAvailable ? 'recent market snapshot (The Odds API)' : 'market comparison unavailable — stale or missing inputs'}</b>`
      : 'Ratings unavailable.';
    grid.innerHTML = d.games.length ? d.games.map(card).join('') : '<div class="card"><p class="reason">No upcoming NFL games right now. The lab wakes up when the next slate posts.</p></div>';
  } catch (e) {
    grid.innerHTML = '<div class="card"><p class="reason">Could not load the sim lab. Try again in a moment.</p></div>';
  }
}
load();
