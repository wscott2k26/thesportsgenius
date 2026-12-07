// Sim service: discovers upcoming NFL games, runs the engine for each,
// and assembles the payloads behind /api/sims*. Everything is cached
// server-side; every payload carries its data provenance (ratings source,
// odds availability, injury availability) so the UI never has to guess.
import { getScoreboard, normalizeEvent } from '../providers/espn.js';
import { getOdds, oddsAvailable, findOddsForPick } from '../providers/odds.js';
import { simulateMatchup, sampleGame, expectedPoints, winProbHome } from './engine.js';
import { getRatings, getRatingsWithBudget, getSnapshotRatings, getInjuries, getTeamIdMap, injuryAdjustment } from './ratings.js';
import { getTeamPlayers, projectTeamProps, getPropLines, attachPropLines } from './props.js';
import { warmState } from './warmstate.js';
import { expandSampledGame } from './play-sequence.js';
import { getAlternateGameData } from './nflverse.js';

const UA = { 'User-Agent': 'SportsGenius/1.0' };
const SIM_TTL = 30 * 60_000;         // per-game sim results
const SCHEDULE_TTL = 10 * 60_000;    // upcoming-games list

// Bounded waits for the request path WHILE a background warm cycle is
// in flight (see warmstate.js / warmer.js). A request never sits behind
// the full cold fetch: ratings fall back to the bundled snapshot
// (flagged stale) after RATINGS_WAIT_MS, and player data is used only
// if it lands within PLAYERS_WAIT_MS — the fetch keeps running either
// way and fills the cache for the next request. Patient callers (the
// warmer itself) skip the budgets and always do the full fetch.
const RATINGS_WAIT_MS = 3000;
const PLAYERS_WAIT_MS = 1000;
const TIMEOUT = Symbol('timeout');
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function ratingsForRequest(fetchFn, patient) {
  if (patient || !warmState.warming) return getRatings({ fetchFn });
  return getRatingsWithBudget(RATINGS_WAIT_MS, { fetchFn });
}

const simCache = new Map(); // eventId -> { at, data }
let scheduleCache = null;   // { at, events }
let scheduleInflight = null;
let oddsInflight = null;
const MAX_MARKET_AGE = 15 * 60_000;

async function sharedOdds(fetchFn) {
  if (oddsInflight) return oddsInflight;
  const pending = getOdds('nfl', { fetchFn });
  oddsInflight = pending;
  try { return await pending; }
  finally { if (oddsInflight === pending) oddsInflight = null; }
}

// Provider IDs remain in the simulation namespace; never pass them to ESPN.
export function normalizeAlternateSchedule(data, ratings, now = Date.now()) {
  const norm = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const names = new Map(Object.values(ratings.teams || {}).map(t => [norm(t.name), t]));
  const team = t => ({ abbr: t.abbr, name: t.name, record: [t.wins,t.losses,t.ties || 0].join('-'), logo: '', color: '' });
  return (data.events || []).flatMap(e => {
    const h = names.get(norm(e.homeTeam)), a = names.get(norm(e.awayTeam));
    const when = Date.parse(e.commence);
    if (!e.id || !h || !a || h.abbr === a.abbr || !Number.isFinite(when) || when <= now) return [];
    return [{ id: 'odds-' + e.id, league: 'nfl', source: 'odds_api_schedule', scheduleFetchedAt: data.fetchedAt || null,
      date: e.commence, name: a.name + ' at ' + h.name, home: team(h), away: team(a),
      status: { state: 'pre' }, broadcasts: [] }];
  });
}

function seedFor(eventId) {
  let h = 2166136261;
  const s = String(eventId);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) || 1;
}

// Upcoming (state 'pre') NFL events: the current scoreboard week plus the
// following week, so the lab always shows the next full slate, not just
// tonight's leftover game.
export async function getUpcomingGames({ fetchFn = fetch } = {}) {
  const now = Date.now();
  if (scheduleCache && now - scheduleCache.at < SCHEDULE_TTL) return scheduleCache.events;
  if (scheduleInflight) return scheduleInflight;
  const pending = (async () => {
    let espn = null;
    try { espn = await getScoreboard('nfl', { fetchFn }); } catch {}
    const events = espn?.events || [];
    const all = new Map(events.map(e => [e.id, {...e, source: 'espn'}]));
    const weeks = events.map(e => e.week).filter(Boolean);
    if (espn && !espn.delayed && weeks.length) {
      const nextWeek = Math.max(...weeks) + 1;
      const seasonType = events.find(e => e.seasonType)?.seasonType || 2;
      try {
        const url = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=' + seasonType + '&week=' + nextWeek;
        const res = await fetchFn(url, { headers: UA, signal: AbortSignal.timeout(8000) });
        if (res.ok) {
          const d = await res.json();
          for (const e of d.events || []) {
            const n = normalizeEvent(e, 'nfl');
            if (!all.has(n.id)) all.set(n.id, {...n, source: 'espn'});
          }
        }
      } catch {}
    }
    let upcoming = [...all.values()].filter(e => e.status?.state === 'pre' && Date.parse(e.date) > now);
    if (!upcoming.length && oddsAvailable()) {
      const odds = await sharedOdds(fetchFn).catch(() => null);
      if (odds?.available && !odds.error && Array.isArray(odds.events)) {
        upcoming = normalizeAlternateSchedule(odds, getSnapshotRatings(), now);
      } else if (!espn || espn.delayed) {
        throw new Error('schedule_unavailable');
      }
    } else if (!upcoming.length && (!espn || espn.delayed)) {
      throw new Error('schedule_unavailable');
    }
    upcoming.sort((a, b) => new Date(a.date) - new Date(b.date));
    scheduleCache = { at: Date.now(), events: upcoming };
    return upcoming;
  })();
  scheduleInflight = pending;
  try { return await pending; }
  finally { if (scheduleInflight === pending) scheduleInflight = null; }
}

async function findEvent(eventId, fetchFn) {
  const upcoming = await getUpcomingGames({ fetchFn }).catch(() => []);
  const hit = upcoming.find(e => e.id === String(eventId));
  if (hit) return hit;
  if (String(eventId).startsWith('odds-')) return null;
  const { events } = await getScoreboard('nfl', { fetchFn }).catch(() => ({events:[]}));
  return events.find(e => e.id === String(eventId)) || null;
}

// Consensus market line for a game: median spread/total across books
// (robust to one stale book — same median philosophy as the picks gate).
function consensusLine(oddsEvent) {
  if (!oddsEvent) return { spread: null, total: null, books: 0, moneyline: null };
  const spreads = [], totals = [];
  let mlHome = null, mlAway = null;
  const mlPrices = { home: [], away: [] };
  for (const b of Object.values(oddsEvent.books || {})) {
    if (b.spread && b.spread.point != null) spreads.push(b.spread.point);
    if (b.total && b.total.point != null) totals.push(b.total.point);
    if (b.h2h) { mlPrices.home.push(b.h2h.home); mlPrices.away.push(b.h2h.away); }
  }
  const median = (arr) => {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor((s.length - 1) / 2)];
  };
  const mh = median(mlPrices.home), ma = median(mlPrices.away);
  if (mh != null && ma != null) mlHome = mh, mlAway = ma;
  return {
    spread: median(spreads),
    total: median(totals),
    books: Object.keys(oddsEvent.books || {}).length,
    moneyline: mlHome != null ? { home: mlHome, away: mlAway } : null,
  };
}

async function marketFor(event, fetchFn, ratingsStale = false) {
  if (!oddsAvailable()) return { available: false, oddsEvent: null, line: consensusLine(null) };
  try {
    const oddsData = await sharedOdds(fetchFn);
    const fetchedAt = oddsData.fetchedAt || null;
    const age = Date.now() - Date.parse(fetchedAt);
    if (ratingsStale || oddsData.error || oddsData.stale || !Number.isFinite(age) || age < 0 || age > MAX_MARKET_AGE) {
      return { available: false, oddsEvent: null, line: consensusLine(null), fetchedAt };
    }
    let oddsEvent = event.source === 'odds_api_schedule'
      ? (oddsData.events || []).find(e => 'odds-' + e.id === event.id)
      : findOddsForPick(oddsData, event.home.abbr + ' ' + event.home.name, event.away.abbr + ' ' + event.away.name);
    if (oddsEvent && Math.abs(Date.parse(oddsEvent.commence) - Date.parse(event.date)) > 86400000) oddsEvent = null;
    return { available: !!oddsEvent, oddsEvent, line: consensusLine(oddsEvent), fetchedAt };
  } catch {
    return { available: false, oddsEvent: null, line: consensusLine(null) };
  }
}

// Full sim payload for one event. Cached 30 min (ratings refresh at 6h,
// odds at the odds provider's own cadence, injuries at 30 min).
// `patient` (warmer) = always full fetches, no bounded waits.
// `force` (warmer) = recompute even if the 30-min cache is fresh, so
// the cache clock restarts each warm cycle.
export async function getGameSim(eventId, { fetchFn = fetch, withProps = true, patient = false, force = false } = {}) {
  const now = Date.now();
  const cacheKey = `${eventId}:${withProps ? 'full' : 'basic'}`;
  const c = simCache.get(cacheKey);
  if (!force && c && now - c.at < SIM_TTL && Date.parse(c.data.event?.date) > now && (!c.data.market?.available || now - Date.parse(c.data.market.fetchedAt) <= MAX_MARKET_AGE)) return c.data;

  const event = await findEvent(eventId, fetchFn);
  if (!event) return null;

  const ratings = await ratingsForRequest(fetchFn, patient);
  const homeR = ratings.teams[(event.home.abbr || '').toUpperCase()];
  const awayR = ratings.teams[(event.away.abbr || '').toUpperCase()];
  if (!homeR || !awayR) {
    return { event, error: 'ratings_unavailable', ratingsMeta: ratingsMeta(ratings) };
  }

  const [market, idMap] = await Promise.all([
    marketFor(event, fetchFn, ratings.stale),
    getTeamIdMap({ fetchFn }).catch(() => null),
  ]);
  const homeId = idMap ? idMap.abbrToId.get((event.home.abbr || '').toUpperCase()) : null;
  const awayId = idMap ? idMap.abbrToId.get((event.away.abbr || '').toUpperCase()) : null;

  // Injuries + team leaders (leaders also feed the props model and the
  // "star player" test inside the injury adjustment).
  let injuries = null, injuriesError = null;
  try { injuries = await getInjuries({ fetchFn }); }
  catch (e) { injuriesError = String((e && e.message) || e); }
  const homeInj = injuries ? (injuries.byAbbr.get((event.home.abbr || '').toUpperCase()) || []) : null;
  const awayInj = injuries ? (injuries.byAbbr.get((event.away.abbr || '').toUpperCase()) || []) : null;

  // Team players/leaders are ALWAYS fetched (6h-cached): the injury
  // adjustment needs verified starters, and the list view must produce
  // the identical sim to the detail view. withProps only gates the
  // prop-line fetching and row building below.
  // Exception: while a warm cycle is in flight, a non-patient request
  // waits at most PLAYERS_WAIT_MS per team — on timeout it proceeds
  // with players = null (no injury adjustment, props marked pending)
  // while the shared fetch keeps running and fills the cache.
  let homePlayers = null, awayPlayers = null, playersError = null, playersPending = false;
  const fetchPlayers = async (teamId) => {
    if (!teamId) return { value: null, pending: false };
    const promise = getTeamPlayers(teamId, { fetchFn });
    if (patient || !warmState.warming) return { value: await promise, pending: false };
    const raced = await Promise.race([
      promise.then(v => ({ v }), e => ({ err: e })),
      delay(PLAYERS_WAIT_MS).then(() => TIMEOUT),
    ]);
    if (raced === TIMEOUT) { promise.catch(() => {}); return { value: null, pending: true }; }
    if (raced.err) throw raced.err;
    return { value: raced.v, pending: false };
  };
  try {
    const [hRes, aRes] = await Promise.all([fetchPlayers(homeId), fetchPlayers(awayId)]);
    homePlayers = hRes.value; awayPlayers = aRes.value;
    playersPending = hRes.pending || aRes.pending;
  } catch (e) { playersError = String((e && e.message) || e); }

  // Injury adjustment (documented rule in ratings.js). Leaders verify
  // starter/star status; without them nothing is adjusted.
  const leadersOf = (p) => p ? { qb: p.qb, rb1: p.rb1, wr1: p.wr1 } : null;
  const homeAdj = injuryAdjustment(event.home.abbr, homeInj || [], leadersOf(homePlayers));
  const awayAdj = injuryAdjustment(event.away.abbr, awayInj || [], leadersOf(awayPlayers));
  const adjHome = { ...homeR, offPpg: +(homeR.offPpg * homeAdj.factor).toFixed(3) };
  const adjAway = { ...awayR, offPpg: +(awayR.offPpg * awayAdj.factor).toFixed(3) };

  const seed = seedFor(event.id);
  const { expHome, expAway, analysis } = simulateMatchup({
    homeAbbr: event.home.abbr, awayAbbr: event.away.abbr,
    home: adjHome, away: adjAway, leaguePpg: ratings.leaguePpg,
    spread: market.line.spread, total: market.line.total,
    nSims: 10000, seed,
  });

  // Props: scale each player's season rate by how much the sim expects
  // his team to score vs its season average (opponent + injuries inside).
  let props = null, alternate = null;
  if (withProps && (injuriesError || !homePlayers || !awayPlayers)) {
    alternate = await getAlternateGameData(event,{fetchFn}).catch(()=>null);
  }
  if (withProps) {
    // Scale = this matchup's expected points for the team / the points it
    // would expect against a league-average defense (same ratings, same
    // home/away treatment). >1 means a softer-than-average matchup.
    const homeBase = expectedPoints(adjHome.offPpg, ratings.leaguePpg, ratings.leaguePpg, true);
    const awayBase = expectedPoints(adjAway.offPpg, ratings.leaguePpg, ratings.leaguePpg, false);
    const hScale = homeBase ? expHome / homeBase : 1;
    const aScale = awayBase ? expAway / awayBase : 1;
    const hAlt = !homePlayers && alternate?.players?.home;
    const aAlt = !awayPlayers && alternate?.players?.away;
    let homeRows = projectTeamProps(homePlayers || hAlt, hScale, hAlt ? alternate?.injuries?.home || [] : homeInj || []);
    let awayRows = projectTeamProps(awayPlayers || aAlt, aScale, aAlt ? alternate?.injuries?.away || [] : awayInj || []);
    for (const row of homeRows) row.source = hAlt ? 'nflverse' : 'ESPN';
    for (const row of awayRows) row.source = aAlt ? 'nflverse' : 'ESPN';
    let lines = { available: false, lines: new Map() };
    if (!hAlt && !aAlt && process.env.SIM_PROP_LINES_ENABLED === 'true' && market.oddsEvent && market.oddsEvent.id) {
      lines = await getPropLines(market.oddsEvent.id, { fetchFn }).catch(() => lines);
    }
    if (lines.available) {
      homeRows = attachPropLines(homeRows, lines.lines);
      awayRows = attachPropLines(awayRows, lines.lines);
    } else {
      homeRows = attachPropLines(homeRows, null);
      awayRows = attachPropLines(awayRows, null);
    }
    for (const r of homeRows) r.teamAbbr = event.home.abbr;
    for (const r of awayRows) r.teamAbbr = event.away.abbr;
    props = {
      available: !!(homeRows.length || awayRows.length),
      linesAvailable: !!lines.available,
      rows: [...awayRows, ...homeRows],
      alternateStats: hAlt || aAlt ? { source:'nflverse', fetchedAt:alternate.players.fetchedAt, publishedAt:alternate.players.publishedAt, throughWeek:alternate.week-1 } : null,
      error: playersError,
      // True only when this payload was served during warm-up before
      // player data landed — rows are absent because the fetch is still
      // running in the background, not because ESPN lacks the players.
      pending: playersPending,
    };
  }

  const data = {
    event: {
      id: event.id, date: event.date, name: event.name, week: event.week, source: event.source || 'espn', scheduleFetchedAt: event.scheduleFetchedAt || null,
      venue: event.venue, venueCity: event.venueCity, venueState: event.venueState,
      broadcasts: event.broadcasts, status: event.status,
      home: { abbr: event.home.abbr, name: event.home.name, record: event.home.record, logo: event.home.logo, color: event.home.color },
      away: { abbr: event.away.abbr, name: event.away.name, record: event.away.record, logo: event.away.logo, color: event.away.color },
    },
    ratings: {
      home: { ...homeR, adjustedOffPpg: adjHome.offPpg, injuryFactor: homeAdj.factor },
      away: { ...awayR, adjustedOffPpg: adjAway.offPpg, injuryFactor: awayAdj.factor },
      leaguePpg: ratings.leaguePpg,
    },
    ratingsMeta: ratingsMeta(ratings),
    expected: { home: +expHome.toFixed(1), away: +expAway.toFixed(1) },
    sim: roundAnalysis(analysis),
    market: {
      available: market.available,
      spread: market.line.spread,
      total: market.line.total,
      moneyline: market.line.moneyline,
      books: market.line.books,
      fetchedAt: market.fetchedAt || null,
    },
    injuries: injuriesError
      ? (alternate?.injuries ? { available:true, source:'nflverse', home:alternate.injuries.home, away:alternate.injuries.away, reported:alternate.injuries.reported, week:alternate.week, fetchedAt:alternate.injuries.fetchedAt, publishedAt:alternate.injuries.publishedAt, reportUpdatedAt:alternate.injuries.latest, displayOnly:true } : { available: false, error: injuriesError })
      : { available: true, home: homeInj || [], away: awayInj || [], fetchedAt: injuries.fetchedAt,
          adjustments: { home: homeAdj, away: awayAdj } },
    props,
    seed,
    warming: warmState.warming,
    generatedAt: new Date().toISOString(),
  };
  // Never cache a partial warm-up payload: it was served early on
  // purpose, and the next request should recompute against the (by
  // then warm) player cache rather than inherit the gap for 30 min.
  if (!playersPending) simCache.set(cacheKey, { at: now, data });
  return data;
}

// Round every numeric field of the engine analysis to 1 decimal for
// display/API cleanliness (verdict strings and play objects pass through;
// play prob/edge are rounded too).
function roundAnalysis(a) {
  const r1 = (v) => typeof v === 'number' ? +v.toFixed(1) : v;
  const out = {};
  for (const [k, v] of Object.entries(a)) {
    if (v && typeof v === 'object') {
      out[k] = Array.isArray(v) ? v : Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, r1(vv)]));
    } else out[k] = r1(v);
  }
  return out;
}

function ratingsMeta(ratings) {
  return {
    source: ratings.source,
    fetchedAt: ratings.fetchedAt,
    stale: !!ratings.stale,
    teamsCount: ratings.teamsCount,
  };
}

// Headline list for the lab index: every upcoming game with its sim
// summary. Runs the same cached per-game sims as the detail pages.
// Games are built with bounded concurrency (LIST_CONCURRENCY): the old
// strictly-sequential loop made a cold list build — above all the first
// hit during warm-up — pay every game's wait back to back.
const LIST_CONCURRENCY = 4;
export async function getSimList({ fetchFn = fetch, patient = false, force = false } = {}) {
  const events = await getUpcomingGames({ fetchFn });
  const ratings = await ratingsForRequest(fetchFn, patient).catch(() => null);
  const games = new Array(events.length);
  let nextIdx = 0;
  const buildOne = async (ev) => {
    try {
      const full = await getGameSim(ev.id, { fetchFn, withProps: false, patient, force });
      if (!full || full.error) {
        return { event: slimEvent(ev), error: full ? full.error : 'not_found' };
      }
      return {
        event: full.event,
        expected: full.expected,
        sim: {
          pHomeWin: full.sim.pHomeWin, pAwayWin: full.sim.pAwayWin, pTie: full.sim.pTie,
          homeScoreMean: full.sim.homeScoreMean, awayScoreMean: full.sim.awayScoreMean,
          homeScoreMedian: full.sim.homeScoreMedian, awayScoreMedian: full.sim.awayScoreMedian,
          atsVerdict: full.sim.atsVerdict, totalVerdict: full.sim.totalVerdict,
          atsPlay: full.sim.atsPlay, totalPlay: full.sim.totalPlay,
        },
        market: full.market,
        injuries: full.injuries && full.injuries.available
          ? { available: true, adjustments: full.injuries.adjustments }
          : { available: false },
      };
    } catch (e) {
      return { event: slimEvent(ev), error: String((e && e.message) || e) };
    }
  };
  const workers = Array.from({ length: Math.min(LIST_CONCURRENCY, events.length) }, async () => {
    while (nextIdx < events.length) {
      const i = nextIdx++;
      games[i] = await buildOne(events[i]);
    }
  });
  await Promise.all(workers);
  return {
    games,
    ratingsMeta: ratings ? ratingsMeta(ratings) : null,
    oddsAvailable: games.some(g => g?.market?.available),
    warming: warmState.warming,
    generatedAt: new Date().toISOString(),
  };
}

function slimEvent(ev) {
  return {
    id: ev.id, date: ev.date, name: ev.name, week: ev.week, status: ev.status, source: ev.source || 'espn', scheduleFetchedAt: ev.scheduleFetchedAt || null,
    home: { abbr: ev.home.abbr, name: ev.home.name, record: ev.home.record, logo: ev.home.logo },
    away: { abbr: ev.away.abbr, name: ev.away.name, record: ev.away.record, logo: ev.away.logo },
  };
}

// One sampled game for the play-by-play viewer. Uses the same adjusted
// expectations and the same per-event seed family as the aggregate sim,
// so the sampled game is one of the worlds the 10,000 sims describe.
export async function getPlayByPlay(eventId, { fetchFn = fetch } = {}) {
  const full = await getGameSim(eventId, { fetchFn, withProps: false });
  if (!full || full.error) return null;
  const ratings = await ratingsForRequest(fetchFn, false);
  const homeR = ratings.teams[(full.event.home.abbr || '').toUpperCase()];
  const awayR = ratings.teams[(full.event.away.abbr || '').toUpperCase()];
  const expHome = expectedPoints(full.ratings.home.adjustedOffPpg, awayR.defPag, ratings.leaguePpg, true);
  const expAway = expectedPoints(full.ratings.away.adjustedOffPpg, homeR.defPag, ratings.leaguePpg, false);
  const sampled = sampleGame(expHome, expAway, full.seed ^ 0x9e3779b9);
  return {
    event: full.event,
    expected: { home: +expHome.toFixed(1), away: +expAway.toFixed(1) },
    winProbStart: +winProbHome(0, expHome, expAway, sampled.totalDrives, sampled.totalDrives).toFixed(4),
    sampled: { ...sampled, plays: expandSampledGame(sampled, full.seed), playbackVersion: 2 },
    note: 'One hypothetical game: generated play sequences are conditioned on the sampled drive outcomes. Yardage, downs and play descriptions are illustrative, not live tracking or predictions of actual plays.',
  };
}

export function clearServiceCaches() { simCache.clear(); scheduleCache = null; }
export { seedFor };
