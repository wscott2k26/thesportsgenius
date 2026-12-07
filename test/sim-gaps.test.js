// Gap-fix tests (2026-12-07): background warmer + bounded waits, and
// props market shrinkage. The invariants:
//   * a request during warm-up never blocks on a hung/slow cold fetch —
//     ratings fall back to the bundled snapshot flagged stale;
//   * concurrent cold fetches for the same team are deduped to one;
//   * prop verdicts are computed from a projection blended halfway
//     toward the market line, and the Pure v2 bar applies AFTER the
//     blend — hot model edges cool to NO PLAY, real edges survive.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getRatingsWithBudget, clearSimCaches,
} from '../src/sim/ratings.js';
import {
  projectTeamProps, attachPropLines, probOver, shrinkProjection,
  PROP_SHRINKAGE, getTeamPlayers, clearPropsCaches,
} from '../src/sim/props.js';
import { BREAKEVEN_110, EDGE_THRESHOLD } from '../src/sim/engine.js';
import { warmNow, startWarmer, WARM_REFRESH_MS } from '../src/sim/warmer.js';
import { warmState, resetWarmState } from '../src/sim/warmstate.js';

// ------------------------- shrinkage -------------------------

test('shrinkage: blend is halfway to the line; no line -> untouched', () => {
  assert.equal(PROP_SHRINKAGE.modelWeight, 0.5);
  assert.equal(shrinkProjection(230, 250), 240);
  assert.equal(shrinkProjection(230, null), 230);
  assert.equal(shrinkProjection(230, undefined), 230);
  assert.equal(shrinkProjection(100, 200, 0.25), 175);
});

function qbPlayers(yards, tds, games = 10) {
  return {
    teamId: '7',
    qb: { athleteId: '10', name: 'Q B', position: 'QB', gamesPlayed: games, stats: { passingYards: yards, passingTouchdowns: tds } },
    rb1: null, wr1: null, leaders: {},
  };
}
const lineMap = (point) => new Map([
  ['player_pass_yds|q b', { market: 'player_pass_yds', player: 'Q B', point, overPrice: -110, underPrice: -110, books: 5 }],
]);

test('shrinkage: a hot raw edge cools to NO PLAY after the blend', () => {
  // 230 pass yds/game vs a 250 line. RAW model: sd = 0.42*230 = 96.6,
  // P(under) = Phi(20/96.6) ~= 58.2% -> edge ~+5.8, a PLAY under the raw
  // model. Blended mean 240: P(under) = Phi(10/100.8) ~= 54.0% -> edge
  // ~+1.6 < 3 -> NO PLAY. Both halves are asserted so the test cannot
  // pass vacuously.
  const rows = projectTeamProps(qbPlayers(2300, 20), 1.0, []);
  const yds = rows.find(r => r.market === 'player_pass_yds');
  assert.equal(yds.projected, 230);
  const rawUnderEdge = (1 - probOver(yds, 250)) * 100 - BREAKEVEN_110;
  assert.ok(rawUnderEdge >= EDGE_THRESHOLD, `raw edge ${rawUnderEdge} should have been a PLAY before shrinkage`);

  const attached = attachPropLines(rows, lineMap(250));
  const a = attached.find(r => r.market === 'player_pass_yds');
  assert.equal(a.projectedAdj, 240);
  assert.equal(a.shrinkage.modelWeight, 0.5);
  assert.equal(a.shrinkage.towardLine, 250);
  assert.equal(a.verdict, 'NO PLAY');
  assert.equal(a.play, null);
  assert.ok(a.edge < EDGE_THRESHOLD, `shrunk edge ${a.edge}`);
});

test('shrinkage: a genuine edge survives the blend as a PLAY', () => {
  // 300 yds/game vs a 200.5 line. Blended mean 250.25 still clears the
  // bar comfortably (P(over) ~= 68%), so the PLAY must survive.
  const rows = projectTeamProps(qbPlayers(3000, 24), 1.0, []);
  const attached = attachPropLines(rows, lineMap(200.5));
  const a = attached.find(r => r.market === 'player_pass_yds');
  assert.equal(a.projectedAdj, 250.3); // 250.25 rounded for display
  assert.ok(a.verdict.startsWith('PLAY: OVER'), a.verdict);
  assert.equal(a.play.side, 'over');
});

test('shrinkage: poisson TDs blend the lambda too; no line -> no blend fields', () => {
  const rows = projectTeamProps(qbPlayers(2500, 20), 1.0, []);
  const withTdLine = attachPropLines(rows, new Map([
    ['player_pass_tds|q b', { market: 'player_pass_tds', player: 'Q B', point: 1.5, overPrice: -110, underPrice: -110, books: 4 }],
  ]));
  const td = withTdLine.find(r => r.market === 'player_pass_tds');
  assert.equal(td.projected, 2);
  assert.ok(Math.abs(td.projectedAdj - 1.8) <= 0.06, `td adj ${td.projectedAdj}`); // 0.5*2 + 0.5*1.5 = 1.75

  const noLine = attachPropLines(rows, null);
  assert.ok(noLine.every(r => r.projectedAdj === undefined && r.shrinkage === undefined));
  assert.ok(noLine.every(r => r.verdict === 'NO PLAY'));
});

// ------------------- warmer fallback (ratings) -------------------

function standingsPayload(n = 32) {
  const entries = [];
  for (let i = 0; i < n; i++) {
    entries.push({
      team: { abbreviation: `T${i}`, displayName: `Team ${i}` },
      stats: [
        { name: 'wins', value: 8 }, { name: 'losses', value: 4 }, { name: 'ties', value: 0 },
        { name: 'pointsFor', value: 276 }, { name: 'pointsAgainst', value: 240 },
      ],
    });
  }
  return { children: [{ standings: { entries } }] };
}

test('warmer fallback: a hung ratings fetch serves the snapshot, flagged stale, fast', async () => {
  clearSimCaches();
  const hangingFetch = () => new Promise(() => {}); // never settles
  const t0 = Date.now();
  const out = await getRatingsWithBudget(50, { fetchFn: hangingFetch });
  const elapsed = Date.now() - t0;
  assert.equal(out.source, 'bundled-snapshot');
  assert.equal(out.stale, true);
  assert.ok(out.teamsCount >= 30, `snapshot teams ${out.teamsCount}`);
  assert.ok(elapsed < 2000, `budget path took ${elapsed}ms`);
  clearSimCaches();
});

test('warmer fallback: a fast live fetch wins the race and is not stale', async () => {
  clearSimCaches();
  const fastFetch = async () => ({ ok: true, json: async () => standingsPayload(32) });
  const out = await getRatingsWithBudget(5000, { fetchFn: fastFetch });
  assert.equal(out.source, 'espn-live');
  assert.equal(out.stale, false);
  assert.equal(out.teamsCount, 32);
  clearSimCaches();
});

// ------------------- in-flight dedupe (players) -------------------

function espnPlayersFetch(counter) {
  const leaders = {
    categories: [
      { name: 'passingYards', leaders: [{ athlete: { $ref: 'https://sports.core.api.espn.com/v2/athletes/10' }, value: 2500, displayValue: '2,500' }] },
      { name: 'rushingYards', leaders: [{ athlete: { $ref: 'https://sports.core.api.espn.com/v2/athletes/11' }, value: 900, displayValue: '900' }] },
      { name: 'receivingYards', leaders: [{ athlete: { $ref: 'https://sports.core.api.espn.com/v2/athletes/12' }, value: 1100, displayValue: '1,100' }] },
    ],
  };
  const roster = { athletes: [{ items: [
    { id: '10', displayName: 'Q B', position: { abbreviation: 'QB' } },
    { id: '11', displayName: 'R B', position: { abbreviation: 'RB' } },
    { id: '12', displayName: 'W R', position: { abbreviation: 'WR' } },
  ] }] };
  const stats = { splits: { categories: [{ stats: [
    { name: 'gamesPlayed', value: '10' }, { name: 'passingYards', value: '2500' },
    { name: 'passingTouchdowns', value: '20' }, { name: 'rushingYards', value: '900' },
    { name: 'receivingYards', value: '1100' }, { name: 'receptions', value: '80' },
  ] }] } };
  return async (url) => {
    counter.n++;
    await new Promise(r => setTimeout(r, 5)); // force the calls to overlap
    const body = url.includes('/leaders') ? leaders : url.includes('/roster') ? roster : stats;
    return { ok: true, json: async () => body };
  };
}

test('dedupe: concurrent cold getTeamPlayers calls share one fetch', async () => {
  clearPropsCaches();
  const single = { n: 0 };
  const one = await getTeamPlayers('7', { fetchFn: espnPlayersFetch(single) });
  assert.equal(one.qb.name, 'Q B');

  clearPropsCaches();
  const dual = { n: 0 };
  const fetchFn = espnPlayersFetch(dual);
  const [a, b] = await Promise.all([getTeamPlayers('7', { fetchFn }), getTeamPlayers('7', { fetchFn })]);
  assert.equal(a, b); // literally the same shared result
  assert.equal(dual.n, single.n, `concurrent calls fetched ${dual.n}x vs ${single.n}x for one`);
  clearPropsCaches();
});

// ------------------------- warmer cycle -------------------------

const quietLog = { log() {}, warn() {} };

test('warmer: a cycle warms the list and every game, then stamps state', async () => {
  resetWarmState();
  const gamesWarmed = [];
  const ok = await warmNow({
    warmList: async () => ({ games: [{ event: { id: '1' } }, { event: { id: '2' } }, { event: {} }] }),
    warmGame: async (id) => { gamesWarmed.push(id); },
    log: quietLog,
  });
  assert.equal(ok, true);
  assert.deepEqual(gamesWarmed, ['1', '2']);
  assert.equal(warmState.warming, false);
  assert.ok(warmState.lastWarmAt);
  assert.equal(warmState.lastError, null);
});

test('warmer: cycles never overlap, and a failed cycle records the error', async () => {
  resetWarmState();
  let release;
  const gate = new Promise(r => { release = r; });
  const first = warmNow({ warmList: () => gate, warmGame: async () => {}, log: quietLog });
  assert.equal(warmState.warming, true);
  const second = await warmNow({ warmList: async () => ({ games: [] }), warmGame: async () => {}, log: quietLog });
  assert.equal(second, false); // already in flight -> skipped
  release({ games: [] });
  assert.equal(await first, true);
  assert.equal(warmState.warming, false);

  const failed = await warmNow({
    warmList: async () => { throw new Error('espn_down'); },
    warmGame: async () => {}, log: quietLog,
  });
  assert.equal(failed, false);
  assert.equal(warmState.lastError, 'espn_down');
  assert.equal(warmState.warming, false);
});

test('warmer: startWarmer fires at boot, repeats on the interval, and is idempotent', async () => {
  resetWarmState();
  assert.ok(WARM_REFRESH_MS < 30 * 60_000, 'refresh must sit inside the shortest (30m) cache TTL');
  let listCalls = 0;
  const timer = startWarmer({
    warmList: async () => { listCalls++; return { games: [] }; },
    warmGame: async () => {},
    intervalMs: 15,
    log: quietLog,
  });
  assert.ok(timer);
  assert.equal(startWarmer({ warmList: async () => ({ games: [] }), warmGame: async () => {} }), null);
  await new Promise(r => setTimeout(r, 80));
  assert.ok(listCalls >= 2, `expected boot warm + >=1 interval warm, got ${listCalls}`);
  clearInterval(timer);
  resetWarmState();
});
