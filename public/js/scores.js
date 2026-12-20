/* Scores page: league tabs + live scoreboard cards */
import { api, esc, fmtTime, isToday, toast } from './app.js';

const LEAGUE_META = { nfl: ['NFL', '🏈'], nba: ['NBA', '🏀'], wnba: ['WNBA', '🏀'], mlb: ['MLB', '⚾'], nhl: ['NHL', '🏒'], ncaab: ['NCAA Basketball', 'NCAA'], ncaaf: ['College FB', '🎓'] };
let current = new URLSearchParams(location.search).get('league')?.toLowerCase() || 'nfl';
if (!Object.prototype.hasOwnProperty.call(LEAGUE_META, current)) current = 'nfl';

function teamLine(t, isHome) {
  return `<div class="team-line">
    ${t.logo ? `<img class="logo" src="${esc(t.logo)}" alt="" loading="lazy">` : ''}
    <div><div class="nm">${esc(t.shortName || t.abbr)}</div>${t.record ? `<div class="rec">${esc(t.record)}</div>` : ''}</div>
  </div>`;
}

function card(e, delayed = false) {
  const st = e.status.state;
  const fallback = e.source === 'odds_api_scores';
  const chip = st === 'unknown' ? `<span class="status-chip">Status unconfirmed</span>` : st === 'in' && (fallback || delayed) ? `<span class="status-chip">Score snapshot</span>` : st === 'in' ? `<span class="status-chip live">● ${esc(e.status.shortDetail || 'LIVE')}</span>`
    : st === 'post' ? `<span class="status-chip">Final</span>`
    : `<span class="status-chip">${esc(fmtTime(e.date))}</span>`;
  const score = (t) => t.score != null ? `<span class="score-num ${t.winner ? 'winner' : ''}">${esc(t.score)}</span>` : '<span class="score-num"></span>';
  const meta = [e.venue ? esc(e.venue) : '', (e.broadcasts || []).slice(0, 2).map(esc).join(' / '), e.week ? `Week ${e.week}` : ''].filter(Boolean).join(' · ');
  return `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <span class="league-tag">${esc(LEAGUE_META[e.league]?.[0] || e.league.toUpperCase())} ${LEAGUE_META[e.league]?.[1] || ''}</span>
      ${chip}
    </div>
    <div class="score-row">${teamLine(e.away)}${score(e.away)}</div>
    <div class="score-row">${teamLine(e.home)}${score(e.home)}</div>
    ${meta ? `<div class="delayed-note">${meta}</div>` : ''}
    ${fallback ? '<div class="delayed-note">Alternate score provider · Game Center unavailable</div>' : `<a class="sg-gamecenter-link" href="/matchup/${encodeURIComponent(current)}/${encodeURIComponent(e.id)}/${encodeURIComponent(String(e.date).slice(0,10).replaceAll("-",""))}">Read matchup →</a>
    <a class="sg-gamecenter-link" href="/game?league=${encodeURIComponent(current)}&id=${encodeURIComponent(e.id)}&date=${encodeURIComponent(String(e.date).slice(0,10).replaceAll('-',''))}">Open Game Center →</a>`}
  </div>`;
}

let loadSequence = 0;
async function load() {
  const request = ++loadSequence;
  const league = current;
  const wrap = document.getElementById('scores-wrap');
  try {
    const { res, data } = await api('/api/scores?league=' + league + (league === 'ncaaf' ? '&scoreFallback=1' : ''));
    if (request !== loadSequence) return;
    if (!data?.leagues?.[league]) throw new Error('score_service_unavailable');
    const lg = data.leagues[league];
    const warning = document.getElementById('delayed-note');
    // Distinguish a provider outage from a legitimate off-day with zero games.
    if (lg.error && !(lg.events || []).length) {
      if (warning) {
        warning.textContent = '⚠ Live scores temporarily unavailable. Please try again shortly.';
        warning.style.display = '';
      }
      wrap.innerHTML = '<div class="card"><p class="reason">Live scores are temporarily unavailable. Please try refreshing soon.</p></div>';
      return;
    }
    const events = [...(lg.events || [])].sort((a, b) => new Date(a.date) - new Date(b.date));
    const live = events.filter(e => e.status.state === 'in' && (!lg.delayed || isToday(e.date)));
    const upcoming = events.filter(e => e.status.state === 'pre' && isToday(e.date) && (!lg.delayed || Date.parse(e.date)>=Date.now()));
    const done = events.filter(e => e.status.state === 'post' && isToday(e.date));
    // Show today's games first; on off-days show the next scheduled games instead of a blank scoreboard.
    const unknown = events.filter(e => e.status.state === 'unknown' && isToday(e.date));
    const ordered = [...live, ...upcoming, ...done, ...unknown];
    const nextGames = events.filter(e => e.status.state === 'pre' && new Date(e.date).getTime() >= Date.now()).slice(0, 16);
    const displayGames = ordered.length ? ordered : nextGames;
    wrap.innerHTML = displayGames.length ? displayGames.map(e=>card(e,lg.delayed)).join('')
      : '<div class="card"><p class="reason">No games on the schedule right now.</p></div>';
    if (warning) {
      const stamp = new Date(lg.fetchedAt || '');
      const updated = Number.isFinite(stamp.getTime()) ? ' Last updated: ' + stamp.toLocaleString() + '.' : '';
      warning.textContent = (lg.source === 'odds_api_scores' ? '⚠ ESPN unavailable — The Odds API snapshot (not live; refreshed at most daily, subject to quota).' : '⚠ Score feed delayed — showing cached scores.') + updated;
      warning.style.display = lg.delayed ? '' : 'none';
    }
  } catch {
    if (request !== loadSequence) return;
    const warning = document.getElementById('delayed-note');
    if (warning) {
      warning.textContent = '⚠ Live score service temporarily unreachable.';
      warning.style.display = '';
    }
    wrap.innerHTML = '<div class="card"><p class="reason">Scores unavailable right now. Try refreshing.</p></div>';
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const tabs = document.getElementById('league-tabs');
  if (!tabs) return;
  tabs.innerHTML = Object.entries(LEAGUE_META).map(([k, [label, emoji]]) =>
    `<button class="btn-ghost" data-lg="${k}" style="${k === current ? 'border-color:var(--gold);color:var(--gold);' : ''}">${emoji} ${label}</button>`).join('');
  tabs.querySelectorAll('button').forEach(b => b.onclick = () => {
    current = b.dataset.lg;
    tabs.querySelectorAll('button').forEach(x => x.style.cssText = '');
    b.style.cssText = 'border-color:var(--gold);color:var(--gold);';
    load();
  });
  load();
  setInterval(load, 60000);
});
