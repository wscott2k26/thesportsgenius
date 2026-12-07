// Player props projections for NFL games.
//
// Usage data: ESPN's public core API — team leaders (season totals),
// team rosters (names/positions), and per-athlete season statistics
// (games played + full counting stats). Every number shown traces to one
// of those payloads; nothing is estimated from thin air, and if ESPN does
// not publish a player's line, that player simply has no projection.
//
// Projection model (deliberately simple, documented in the UI):
//   perGame   = player's season total / HIS games played
//   projected = perGame x (sim's expected team points / team's season
//               points per game)
// i.e. a player's share of his offense, scaled by how much the sim
// expects that offense to score in this matchup (opponent + injuries
// already inside the sim's expectation).
//
// Uncertainty model for over/under probabilities:
//   * yardage & receptions: Normal(mean = projected, sd = CV x mean)
//     with CV 0.42 passing yards, 0.55 rushing/receiving yards,
//     0.50 receptions — game-to-game volatility at these positions.
//   * passing TDs: Poisson(lambda = projected).
// Verdicts follow the same Pure v2 law as the game sim: a side is a PLAY
// only if its probability beats the -110 break-even (52.38%) by >= 3
// points; otherwise NO PLAY. If no market line exists, the projection is
// shown with NO PLAY — there is no price to beat.
//
// SHRINKAGE (conservatism fix): the raw projection is a pure model read —
// a player's season rate scaled by expected team scoring — and it used
// to disagree with market lines too aggressively (the market prices
// role, game script, and matchup detail this model cannot see). When a
// consensus market line exists, the mean that feeds the probability is
// blended toward the line:
//
//   effectiveMean = 0.5 x rawProjection + 0.5 x marketLine
//
// i.e. half model, half market (PROP_SHRINKAGE.modelWeight = 0.5). The
// raw projection is still displayed (as `projected`, with the blended
// number shown beside it as `projectedAdj`); only the probability — and
// therefore the verdict — uses the shrunk mean, and the Pure v2 bar
// (beat 52.38% by >= 3 points) is applied AFTER shrinkage, unchanged.
// With no market line there is nothing to shrink toward: the raw
// projection stands alone and the verdict is NO PLAY, as before.
import { normCdf, BREAKEVEN_110, EDGE_THRESHOLD } from './engine.js';
import { oddsAvailable } from '../providers/odds.js';

const UA = { 'User-Agent': 'SportsGenius/1.0' };
const CORE = 'https://sports.core.api.espn.com/v2/sports/football/leagues/nfl';
const SITE = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';

const CACHE_TTL = 6 * 3600_000;
const teamCache = new Map();  // teamId -> { at, data }
const teamInflight = new Map(); // teamId -> Promise<data> (dedupe: the
// background warmer and a user request share one cold fetch per team
// instead of doubling ESPN calls — this fetch is the expensive one)
const teamInflightAt = new Map(); // teamId -> ms timestamp; an entry
// older than INFLIGHT_MAX_MS is treated as wedged and replaced
const INFLIGHT_MAX_MS = 30_000;
const linesCache = new Map(); // oddsEventId -> { at, data }

export function currentSeasonYear(date = new Date()) {
  // NFL season runs Aug-Feb: from March onward it is this year's season.
  return date.getMonth() >= 2 ? date.getFullYear() : date.getFullYear() - 1;
}

async function getJson(url, fetchFn = fetch) {
  const res = await fetchFn(url, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`espn_http_${res.status}`);
  return res.json();
}

function refId(ref) {
  const m = /\/(\d+)(?:\?|$)/.exec((ref && ref.$ref) || '');
  return m ? m[1] : null;
}

function statMap(statisticsPayload) {
  // { gamesPlayed, passingYards, passingTouchdowns, rushingYards, ... }
  const out = {};
  const cats = (statisticsPayload.splits && statisticsPayload.splits.categories) || [];
  for (const c of cats) {
    for (const s of c.stats || []) {
      const v = Number(String(s.displayValue ?? s.value ?? '').replace(/,/g, ''));
      if (Number.isFinite(v)) out[s.name] = v;
    }
  }
  return out;
}

function leaderOf(leadersPayload, category) {
  const cat = (leadersPayload.categories || []).find(c => c.name === category);
  if (!cat || !cat.leaders || !cat.leaders.length) return null;
  const top = cat.leaders[0];
  return { athleteId: refId(top.athlete), value: Number(top.value) || 0, displayValue: top.displayValue || '' };
}

// Fetch + normalize everything the props model needs for one team:
// { qb, rb1, wr1 } where each is { athleteId, name, position, gamesPlayed,
//   stats } or null when ESPN publishes nothing usable.
export async function getTeamPlayers(teamId, { fetchFn = fetch } = {}) {
  const now = Date.now();
  const c = teamCache.get(String(teamId));
  if (c && now - c.at < CACHE_TTL) return c.data;
  const pending = teamInflight.get(String(teamId));
  if (pending && now - (teamInflightAt.get(String(teamId)) || 0) < INFLIGHT_MAX_MS) return pending;
  const promise = fetchTeamPlayers(teamId, { fetchFn });
  teamInflight.set(String(teamId), promise);
  teamInflightAt.set(String(teamId), now);
  try { return await promise; }
  finally {
    if (teamInflight.get(String(teamId)) === promise) {
      teamInflight.delete(String(teamId));
      teamInflightAt.delete(String(teamId));
    }
  }
}

async function fetchTeamPlayers(teamId, { fetchFn = fetch } = {}) {
  const season = currentSeasonYear();
  const base = `${CORE}/seasons/${season}/types/2/teams/${teamId}`;
  const [leaders, roster] = await Promise.all([
    getJson(`${base}/leaders`, fetchFn),
    getJson(`${SITE}/teams/${teamId}/roster`, fetchFn).catch(() => null),
  ]);
  const nameById = new Map();
  if (roster) {
    for (const group of roster.athletes || []) {
      for (const a of group.items || []) {
        nameById.set(String(a.id), {
          name: a.displayName || a.fullName || '',
          position: (a.position && a.position.abbreviation) || '',
        });
      }
    }
  }
  const picks = {
    qb: leaderOf(leaders, 'passingYards'),
    rb1: leaderOf(leaders, 'rushingYards'),
    wr1: leaderOf(leaders, 'receivingYards'),
  };
  const out = { teamId: String(teamId), qb: null, rb1: null, wr1: null, leaders: picks };
  await Promise.all(Object.entries(picks).map(async ([slot, lead]) => {
    if (!lead || !lead.athleteId) return;
    try {
      const statsPayload = await getJson(`${base}/athletes/${lead.athleteId}/statistics/0`, fetchFn);
      const stats = statMap(statsPayload);
      const info = nameById.get(lead.athleteId) || {};
      out[slot] = {
        athleteId: lead.athleteId,
        name: info.name || `ESPN athlete ${lead.athleteId}`,
        position: info.position || (slot === 'qb' ? 'QB' : slot === 'rb1' ? 'RB' : 'WR'),
        gamesPlayed: stats.gamesPlayed || 0,
        stats,
      };
    } catch { /* player unsupported by ESPN payloads — leave null, honestly absent */ }
  }));
  teamCache.set(String(teamId), { at: Date.now(), data: out });
  return out;
}

// ------------------------- projection math -------------------------
export const PROP_CV = { passYds: 0.42, rushYds: 0.55, recYds: 0.55, receptions: 0.50 };

export function poissonPmf(k, lambda) {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) p *= lambda / i;
  return p;
}
export function poissonOver(line, lambda) {
  // P(X > line) for integer-valued X. Works for .5 lines (no push) and
  // whole lines (push handled by caller via poissonPmf at the line).
  const kMax = Math.floor(line);
  let cdf = 0;
  for (let k = 0; k <= kMax; k++) cdf += poissonPmf(k, lambda);
  return 1 - cdf;
}
function normalOver(line, mean, sd) {
  if (!(sd > 0)) return mean > line ? 1 : 0;
  return 1 - normCdf((line - mean) / sd);
}

function verdictFor(pOver, pUnder) {
  const overEdge = pOver * 100 - BREAKEVEN_110;
  const underEdge = pUnder * 100 - BREAKEVEN_110;
  const best = Math.max(overEdge, underEdge);
  if (best < EDGE_THRESHOLD) return { verdict: 'NO PLAY', play: null, edge: best };
  return overEdge >= underEdge
    ? { verdict: `PLAY: OVER (edge ${overEdge >= 0 ? '+' : ''}${overEdge.toFixed(1)} pts)`, play: { side: 'over', prob: pOver }, edge: overEdge }
    : { verdict: `PLAY: UNDER (edge ${underEdge >= 0 ? '+' : ''}${underEdge.toFixed(1)} pts)`, play: { side: 'under', prob: pUnder }, edge: underEdge };
}

// Build projection rows for one team.
// scale = expTeamPoints / teamOffPpg (from the sim). injuries: the team's
// normalized injury list — a projected player listed Out/IR is flagged and
// his rows are forced NO PLAY (he is not expected to play).
export function projectTeamProps(players, scale, injuries) {
  if (!players) return [];
  const outStatuses = new Set(['Out', 'Injured Reserve']);
  const isOut = (p) => (injuries || []).some(i => i.athleteId && i.athleteId === p.athleteId && outStatuses.has(i.status));
  const rows = [];
  const push = (player, market, label, rawTotal, dist) => {
    if (!player || !(player.gamesPlayed > 0) || rawTotal == null) return;
    const perGame = rawTotal / player.gamesPlayed;
    const projected = perGame * scale;
    const row = {
      athleteId: player.athleteId,
      player: player.name,
      position: player.position,
      team: players.teamId,
      market, label,
      seasonTotal: rawTotal,
      gamesPlayed: player.gamesPlayed,
      perGame: +perGame.toFixed(1),
      projected: +projected.toFixed(1),
      dist,
      playerOut: isOut(player),
      line: null, // filled by attachPropLines when a market line exists
    };
    rows.push(row);
  };
  const qb = players.qb, rb = players.rb1, wr = players.wr1;
  if (qb) {
    push(qb, 'player_pass_yds', 'Passing Yards', qb.stats.passingYards, 'normal');
    push(qb, 'player_pass_tds', 'Passing TDs', qb.stats.passingTouchdowns, 'poisson');
  }
  if (rb) push(rb, 'player_rush_yds', 'Rushing Yards', rb.stats.rushingYards, 'normal');
  if (wr) {
    push(wr, 'player_reception_yds', 'Receiving Yards', wr.stats.receivingYards, 'normal');
    push(wr, 'player_receptions', 'Receptions', wr.stats.receptions, 'normal');
  }
  return rows;
}

const CV_BY_MARKET = {
  player_pass_yds: PROP_CV.passYds,
  player_rush_yds: PROP_CV.rushYds,
  player_reception_yds: PROP_CV.recYds,
  player_receptions: PROP_CV.receptions,
};

// Probability of going over `line` for a projection row. `mean`
// defaults to the row's raw projection; attachPropLines passes the
// shrunk (market-blended) mean so verdicts are computed conservatively.
export function probOver(row, line, mean = row.projected) {
  if (row.dist === 'poisson') return poissonOver(line, mean);
  const cv = CV_BY_MARKET[row.market] ?? 0.5;
  return normalOver(line, mean, cv * mean);
}

// ------------------------- market shrinkage -------------------------
// Blend weight for the market-shrinkage rule documented at the top of
// this file: 0.5 = the probability mean is halfway between the model's
// raw projection and the market consensus line.
export const PROP_SHRINKAGE = { modelWeight: 0.5 };

export function shrinkProjection(projected, line, modelWeight = PROP_SHRINKAGE.modelWeight) {
  if (line == null || !Number.isFinite(line) || !Number.isFinite(projected)) return projected;
  return +(modelWeight * projected + (1 - modelWeight) * line).toFixed(3);
}

// ------------------------- market prop lines -------------------------
// The Odds API per-event player props (same source/credits discipline as
// providers/odds.js: cached 6h, on-demand only, no key -> unavailable).
export const PROP_LINE_MARKETS = [
  'player_pass_yds', 'player_pass_tds', 'player_rush_yds',
  'player_reception_yds', 'player_receptions',
];

export function normalizePropLines(ev) {
  // Group outcomes by (market, player). The Odds API puts the player in
  // `description` and Over/Under in `name` for player props.
  const byKey = new Map();
  for (const b of ev.bookmakers || []) {
    for (const m of b.markets || []) {
      if (!PROP_LINE_MARKETS.includes(m.key)) continue;
      for (const o of m.outcomes || []) {
        const player = o.description || '';
        if (!player || o.point == null) continue;
        const key = `${m.key}|${player.toLowerCase()}`;
        if (!byKey.has(key)) byKey.set(key, { market: m.key, player, points: new Map() });
        const rec = byKey.get(key);
        if (!rec.points.has(o.point)) rec.points.set(o.point, { point: o.point, books: 0, over: null, under: null });
        const slot = rec.points.get(o.point);
        slot.books++;
        const side = String(o.name).toLowerCase();
        if (side === 'over' && (slot.over == null || o.price > slot.over)) slot.over = o.price;
        if (side === 'under' && (slot.under == null || o.price > slot.under)) slot.under = o.price;
      }
    }
  }
  // Consensus line = the point offered by the most books (ties -> median).
  const out = new Map();
  for (const [key, rec] of byKey) {
    const pts = [...rec.points.values()].sort((a, b) => b.books - a.books || a.point - b.point);
    const top = pts[0];
    const tied = pts.filter(p => p.books === top.books);
    const chosen = tied[Math.floor((tied.length - 1) / 2)];
    out.set(key, { market: rec.market, player: rec.player, point: chosen.point, overPrice: chosen.over, underPrice: chosen.under, books: chosen.books });
  }
  return out;
}

export async function getPropLines(oddsEventId, { fetchFn = fetch } = {}) {
  if (!oddsAvailable() || !oddsEventId) return { available: false, lines: new Map() };
  const now = Date.now();
  const c = linesCache.get(oddsEventId);
  if (c && now - c.at < CACHE_TTL) return c.data;
  const url = `https://api.the-odds-api.com/v4/sports/americanfootball_nfl/events/${encodeURIComponent(oddsEventId)}/odds/` +
    `?apiKey=${process.env.ODDS_API_KEY}&regions=us&markets=${PROP_LINE_MARKETS.join(',')}&oddsFormat=american`;
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`props_http_${res.status}`);
    const json = await res.json();
    const data = { available: true, lines: normalizePropLines(json), fetchedAt: new Date().toISOString() };
    linesCache.set(oddsEventId, { at: now, data });
    return data;
  } catch (err) {
    if (c) return { ...c.data, stale: true };
    return { available: true, lines: new Map(), error: String((err && err.message) || err) };
  }
}

function normPlayerName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Attach market lines + verdicts to projection rows (mutates copies).
export function attachPropLines(rows, linesMap) {
  return rows.map(row => {
    const r = { ...row };
    const line = linesMap ? linesMap.get(`${row.market}|${normPlayerName(row.player)}`) : null;
    // normalizePropLines keys use the raw lowercase name; rebuild lookup by
    // normalized name for suffix/punctuation tolerance.
    let found = line || null;
    if (!found && linesMap) {
      for (const [k, v] of linesMap) {
        const [mk, nm] = k.split('|');
        if (mk === row.market && normPlayerName(nm) === normPlayerName(row.player)) { found = v; break; }
      }
    }
    if (found) {
      r.line = { point: found.point, overPrice: found.overPrice, underPrice: found.underPrice, books: found.books };
      // Shrinkage: probabilities (and the verdict) use the mean blended
      // halfway toward the market line; the raw projection stays on the
      // row for display. See the SHRINKAGE note at the top of this file.
      const effMean = shrinkProjection(r.projected, found.point);
      r.projectedAdj = +effMean.toFixed(1);
      r.shrinkage = { modelWeight: PROP_SHRINKAGE.modelWeight, towardLine: found.point };
      const pOver = probOver(r, found.point, effMean);
      let pPush = 0;
      if (r.dist === 'poisson' && Number.isInteger(found.point)) pPush = poissonPmf(found.point, effMean);
      const pUnder = Math.max(0, 1 - pOver - pPush);
      r.pOver = +(pOver * 100).toFixed(1);
      r.pUnder = +(pUnder * 100).toFixed(1);
      const v = verdictFor(pOver, pUnder);
      r.verdict = v.verdict; r.play = v.play; r.edge = +v.edge.toFixed(1);
    } else {
      r.line = null;
      r.verdict = 'NO PLAY';
      r.play = null;
      r.noLine = true;
    }
    if (r.playerOut) {
      r.verdict = 'NO PLAY';
      r.play = null;
      r.outNote = 'Listed OUT — season-rate projection shown for reference; he is not expected to play.';
    }
    return r;
  });
}

export function clearPropsCaches() { teamCache.clear(); teamInflight.clear(); teamInflightAt.clear(); linesCache.clear(); }
