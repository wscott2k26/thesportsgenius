// NFL team ratings + injuries from ESPN's public endpoints.
//
// Ratings: season points for/against per game from ESPN's v2 standings —
// the exact source of the verified Python prototype (sports-sim/fetch_data.py).
// Live fetch is cached 6h; if ESPN is unreachable we fall back to the
// bundled snapshot (data/sim-ratings-snapshot.json, itself an ESPN pull)
// and flag the payload `stale: true` so the UI can say so. Numbers are
// never invented: if both live and snapshot fail, callers get an error.
//
// Injuries: ESPN's public league injury report. Statuses that take a
// player off the field ("Out", "Injured Reserve") drive the conservative
// ratings adjustment below; "Questionable"/"Doubtful" are displayed but
// never adjusted for (too uncertain to price).
import fs from 'node:fs';

const UA = { 'User-Agent': 'SportsGenius/1.0' };
const STANDINGS_URL = 'https://site.api.espn.com/apis/v2/sports/football/nfl/standings';
const INJURIES_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/injuries';
const TEAMS_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams?limit=40';

const RATINGS_TTL = 6 * 3600_000;
const INJURIES_TTL = 30 * 60_000;
const TEAMS_TTL = 24 * 3600_000;

let ratingsCache = null;   // { at, data }
let injuriesCache = null;  // { at, byTeamId: Map, byAbbr: Map }
let teamIdCache = null;    // { at, abbrToId: Map, idToAbbr: Map }
// In-flight dedupe: while the background warmer and a user request race
// to fill the same cold cache, they share ONE fetch instead of doubling
// the load (and the user's wait) on ESPN. An in-flight entry older than
// INFLIGHT_MAX_MS is treated as wedged (a fetch that never settles) and
// replaced — no single hung request can poison the cache forever.
const INFLIGHT_MAX_MS = 30_000;
let ratingsInflight = null, ratingsInflightAt = 0;
let injuriesInflight = null;
let teamIdInflight = null;

async function getJson(url, fetchFn = fetch) {
  const res = await fetchFn(url, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`espn_http_${res.status}`);
  return res.json();
}

// ------------------------------ ratings ------------------------------
export function parseStandings(d) {
  const entries = [];
  (function walk(node) {
    for (const child of node.children || []) walk(child);
    for (const e of (node.standings && node.standings.entries) || []) entries.push(e);
  })(d || {});
  const teams = {};
  for (const e of entries) {
    const stats = {};
    for (const s of e.stats || []) stats[s.name] = s.value;
    const wins = Math.trunc(stats.wins || 0);
    const losses = Math.trunc(stats.losses || 0);
    const ties = Math.trunc(stats.ties || 0);
    const games = wins + losses + ties;
    if (!games) continue;
    const pf = Number(stats.pointsFor || 0);
    const pa = Number(stats.pointsAgainst || 0);
    const abbr = (e.team && e.team.abbreviation || '').toUpperCase();
    if (!abbr) continue;
    teams[abbr] = {
      abbr,
      name: (e.team && e.team.displayName) || abbr,
      wins, losses, ties, gamesPlayed: games,
      pointsFor: Math.round(pf), pointsAgainst: Math.round(pa),
      offPpg: +(pf / games).toFixed(3),
      defPag: +(pa / games).toFixed(3),
    };
  }
  const totalGames = Object.values(teams).reduce((s, t) => s + t.gamesPlayed, 0);
  const totalPf = Object.values(teams).reduce((s, t) => s + t.pointsFor, 0);
  return {
    teams,
    leaguePpg: totalGames ? +(totalPf / totalGames).toFixed(3) : 0,
    teamsCount: Object.keys(teams).length,
  };
}

function loadSnapshot() {
  const p = new URL('./ratings-snapshot.json', import.meta.url);
  const snap = JSON.parse(fs.readFileSync(p, 'utf8'));
  const teams = {};
  for (const [abbr, t] of Object.entries(snap.teams || {})) {
    teams[abbr.toUpperCase()] = {
      abbr: abbr.toUpperCase(),
      name: t.name, wins: t.wins, losses: t.losses, ties: t.ties,
      gamesPlayed: t.games_played,
      pointsFor: t.points_for, pointsAgainst: t.points_against,
      offPpg: t.off_ppg, defPag: t.def_pag,
    };
  }
  return {
    teams,
    leaguePpg: snap.meta ? snap.meta.league_avg_ppg : 0,
    teamsCount: Object.keys(teams).length,
    snapshotAt: snap.meta ? snap.meta.fetched_at_utc : null,
  };
}

// The bundled snapshot in getRatings() shape, always flagged stale.
// Used when ESPN is unreachable AND as the bounded-wait fallback below.
export function getSnapshotRatings() {
  const snap = loadSnapshot();
  return { ...snap, source: 'bundled-snapshot', fetchedAt: snap.snapshotAt, stale: true };
}

// { teams, leaguePpg, source: 'espn-live'|'bundled-snapshot', fetchedAt, stale }
export async function getRatings({ fetchFn = fetch } = {}) {
  const now = Date.now();
  if (ratingsCache && now - ratingsCache.at < RATINGS_TTL) return ratingsCache.data;
  if (ratingsInflight && now - ratingsInflightAt < INFLIGHT_MAX_MS) return ratingsInflight;
  ratingsInflightAt = now;
  ratingsInflight = (async () => {
    try {
      const d = await getJson(STANDINGS_URL, fetchFn);
      const parsed = parseStandings(d);
      if (parsed.teamsCount < 30) throw new Error('standings_incomplete');
      const data = { ...parsed, source: 'espn-live', fetchedAt: new Date().toISOString(), stale: false };
      ratingsCache = { at: Date.now(), data };
      return data;
    } catch (err) {
      if (ratingsCache) return { ...ratingsCache.data, stale: true };
      const data = getSnapshotRatings();
      ratingsCache = { at: Date.now(), data };
      return data;
    }
  })();
  try { return await ratingsInflight; }
  finally { ratingsInflight = null; }
}

// Bounded-wait ratings for the request path during a background warm:
// race the real fetch against `budgetMs`; if it has not landed in time,
// serve the bundled snapshot flagged stale instead of blocking. The
// underlying fetch is NOT cancelled — it keeps running and fills the
// cache, so the next request gets live numbers.
export async function getRatingsWithBudget(budgetMs, { fetchFn = fetch } = {}) {
  let timer = null;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), budgetMs); });
  const raced = await Promise.race([
    getRatings({ fetchFn }).then(d => ({ d }), () => ({ d: null })),
    timeout,
  ]);
  if (timer) clearTimeout(timer);
  if (raced && raced.d) return raced.d;
  return getSnapshotRatings();
}

// ------------------------------ team ids ------------------------------
export async function getTeamIdMap({ fetchFn = fetch } = {}) {
  const now = Date.now();
  if (teamIdCache && now - teamIdCache.at < TEAMS_TTL) return teamIdCache.data;
  if (teamIdInflight) return teamIdInflight;
  teamIdInflight = (async () => {
  const d = await getJson(TEAMS_URL, fetchFn);
  const abbrToId = new Map();
  const idToAbbr = new Map();
  for (const s of d.sports || []) {
    for (const lg of s.leagues || []) {
      for (const t of lg.teams || []) {
        const tm = t.team || {};
        if (tm.id && tm.abbreviation) {
          abbrToId.set(tm.abbreviation.toUpperCase(), String(tm.id));
          idToAbbr.set(String(tm.id), tm.abbreviation.toUpperCase());
        }
      }
    }
  }
  const data = { abbrToId, idToAbbr };
  teamIdCache = { at: Date.now(), data };
  return data;
  })();
  try { return await teamIdInflight; }
  finally { teamIdInflight = null; }
}

// ------------------------------ injuries ------------------------------
export const OFF_FIELD_STATUSES = ['Out', 'Injured Reserve'];
export const UNCERTAIN_STATUSES = ['Questionable', 'Doubtful'];

function athleteIdFromLinks(athlete) {
  for (const l of athlete.links || []) {
    const m = /\/id\/(\d+)\//.exec(l.href || '');
    if (m) return m[1];
  }
  return null;
}

export function normalizeInjuryEntry(entry) {
  const a = entry.athlete || {};
  const det = entry.details || {};
  return {
    athleteId: athleteIdFromLinks(a),
    name: a.displayName || a.shortName || 'Unknown',
    position: (a.position && a.position.abbreviation) || '',
    status: entry.status || '',
    injury: [det.type, det.location].filter(Boolean).join(' — ') || '',
    returnDate: det.returnDate || null,
    comment: entry.shortComment || '',
  };
}

// Returns Map<teamAbbr, injuries[]> with only non-Active entries.
// Throws if ESPN fails and no cache exists — callers must surface
// "injuries unavailable" rather than guessing (house rule).
export async function getInjuries({ fetchFn = fetch } = {}) {
  const now = Date.now();
  if (injuriesCache && now - injuriesCache.at < INJURIES_TTL) return injuriesCache.data;
  if (injuriesInflight) return injuriesInflight;
  injuriesInflight = (async () => {
  const { idToAbbr } = await getTeamIdMap({ fetchFn });
  const d = await getJson(INJURIES_URL, fetchFn);
  const byAbbr = new Map();
  for (const teamEntry of d.injuries || []) {
    const abbr = idToAbbr.get(String(teamEntry.id)) ||
      (teamEntry.displayName || '').toUpperCase();
    const list = (teamEntry.injuries || [])
      .map(normalizeInjuryEntry)
      .filter(i => i.status && i.status !== 'Active');
    // Off-field first, then uncertain; alphabetical within a group.
    const rank = s => OFF_FIELD_STATUSES.includes(s) ? 0 : 1;
    list.sort((x, y) => rank(x.status) - rank(y.status) || x.name.localeCompare(y.name));
    if (abbr) byAbbr.set(abbr, list);
  }
  const data = { byAbbr, fetchedAt: new Date().toISOString(), source: INJURIES_URL };
  injuriesCache = { at: Date.now(), data };
  return data;
  })();
  try { return await injuriesInflight; }
  finally { injuriesInflight = null; }
}

// --------------------- injury ratings adjustment ---------------------
// CONSERVATIVE RULE (also shown verbatim in the UI footnote):
//   * Starting QB listed Out or on Injured Reserve: team off_ppg x 0.92.
//   * The team's #1 rusher or #1 receiver (by season yards, ESPN leaders)
//     listed Out/IR: off_ppg x 0.98 each, at most two skill adjustments.
//   * Questionable/Doubtful players: NO adjustment — too uncertain to price.
//   * Total factor is floored at 0.85. Defense is not adjusted in v1:
//     pricing defensive absences off a single stat line is guesswork.
// `leaders` is the team's leaders payload from props.js ({ qb, rb1, wr1 }
// with athleteId fields). EVERY rule requires leaders: "starting QB" and
// "star" status must be verified against ESPN's usage leaders, never
// assumed from the injury list alone — a backup QB on IR (e.g. Drew Lock
// behind Sam Darnold) must not move the number. Without leaders, no
// adjustment is applied at all.
export const INJURY_RULES = {
  QB_OUT_FACTOR: 0.92,
  SKILL_OUT_FACTOR: 0.98,
  MAX_SKILL_ADJUSTMENTS: 2,
  FACTOR_FLOOR: 0.85,
};

export function injuryAdjustment(teamAbbr, injuries, leaders) {
  const list = injuries || [];
  const offField = list.filter(i => OFF_FIELD_STATUSES.includes(i.status));
  const applied = [];
  let factor = 1;

  if (leaders && leaders.qb && leaders.qb.athleteId) {
    const qbOut = offField.find(i => i.athleteId && i.athleteId === leaders.qb.athleteId);
    if (qbOut) {
      factor *= INJURY_RULES.QB_OUT_FACTOR;
      applied.push({ player: qbOut.name, position: 'QB', status: qbOut.status, rule: `starting QB out: offense x ${INJURY_RULES.QB_OUT_FACTOR}` });
    }
  }

  if (leaders) {
    const stars = [];
    if (leaders.rb1 && leaders.rb1.athleteId) stars.push({ ...leaders.rb1, label: '#1 rusher' });
    if (leaders.wr1 && leaders.wr1.athleteId) stars.push({ ...leaders.wr1, label: '#1 receiver' });
    let counted = 0;
    for (const star of stars) {
      if (counted >= INJURY_RULES.MAX_SKILL_ADJUSTMENTS) break;
      const hit = offField.find(i => i.athleteId && i.athleteId === star.athleteId);
      if (hit) {
        factor *= INJURY_RULES.SKILL_OUT_FACTOR;
        counted++;
        applied.push({ player: hit.name, position: hit.position, status: hit.status, rule: `${star.label} out: offense x ${INJURY_RULES.SKILL_OUT_FACTOR}` });
      }
    }
  }

  factor = Math.max(INJURY_RULES.FACTOR_FLOOR, factor);
  return { factor: +factor.toFixed(4), applied };
}

export function clearSimCaches() {
  ratingsCache = null; injuriesCache = null; teamIdCache = null;
  ratingsInflight = null; ratingsInflightAt = 0;
  injuriesInflight = null; teamIdInflight = null;
}
