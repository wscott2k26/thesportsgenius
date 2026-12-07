// Sim engine tests — the invariants the whole product leans on:
// calibration keeps drive outcomes a real distribution, the mirror
// matchup lands near the prototype's home-field sanity check (~60%),
// probabilities always sum, and the NO PLAY law fires when the sim
// agrees with the market.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calibrateDriveProbs, expectedPoints, simulateMatchup, sampleGame,
  DRIVE_POINTS, BREAKEVEN_110,
} from '../src/sim/engine.js';
import { injuryAdjustment, parseStandings } from '../src/sim/ratings.js';
import { poissonOver, poissonPmf, projectTeamProps, attachPropLines } from '../src/sim/props.js';

test('calibration produces a probability distribution for a range of targets', () => {
  for (const target of [1.2, 1.6, 1.94, 2.3, 2.8, 3.4]) {
    const probs = calibrateDriveProbs(target);
    const sum = probs.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, `sum ${sum} for target ${target}`);
    assert.ok(probs.every(p => p >= 0), 'no negative probabilities');
    const mean = probs.reduce((a, p, i) => a + p * DRIVE_POINTS[i], 0);
    assert.ok(Math.abs(mean - target) < 0.06, `mean ${mean} vs target ${target}`);
    assert.ok(probs[0] >= 0.30 - 1e-9, 'zero-outcome floor respected');
  }
});

test('expected points: league-average mirror splits home field +/- 1.3', () => {
  const league = 23.081;
  const home = expectedPoints(league, league, league, true);
  const away = expectedPoints(league, league, league, false);
  assert.ok(Math.abs(home - (league + 1.3)) < 1e-9);
  assert.ok(Math.abs(away - (league - 1.3)) < 1e-9);
});

test('mirror matchup: identical teams, home wins ~60% (prototype sanity check)', () => {
  const t = { offPpg: 23.081, defPag: 23.081 };
  const { analysis } = simulateMatchup({
    homeAbbr: 'H', awayAbbr: 'A', home: t, away: t, leaguePpg: 23.081,
    spread: -3, total: 47.5, nSims: 20000, seed: 42,
  });
  assert.ok(analysis.pHomeWin > 55 && analysis.pHomeWin < 66, `home win ${analysis.pHomeWin}`);
  assert.ok(Math.abs(analysis.pHomeWin + analysis.pAwayWin + analysis.pTie - 100) < 0.2);
  assert.ok(analysis.marginP10 < analysis.marginMedian && analysis.marginMedian < analysis.marginP90);
});

test('NO PLAY law: sim agreeing with the market yields no play', () => {
  // The real DAL @ SEA ratings from the bundled ESPN snapshot — the exact
  // matchup the Python prototype graded NO PLAY (70.5% vs market 69.9%).
  const home = { offPpg: 21.818, defPag: 17.727 };  // SEA
  const away = { offPpg: 31.25, defPag: 29.25 };   // DAL
  const { analysis } = simulateMatchup({
    homeAbbr: 'SEA', awayAbbr: 'DAL', home, away, leaguePpg: 23.081,
    spread: -7, total: 51.5, nSims: 10000, seed: 20261207,
  });
  // Moneyline market-implied from -7 spread is ~69.9%; sim should be near it.
  assert.ok(Math.abs(analysis.marketImpliedHomeWp - 69.9) < 1.5, `implied ${analysis.marketImpliedHomeWp}`);
  assert.ok(analysis.pHomeWin > 60 && analysis.pHomeWin < 80, `sim ${analysis.pHomeWin}`);
  assert.ok(Math.abs(analysis.mlEdgeHome) < 3, `moneyline edge ${analysis.mlEdgeHome} must stay under the 3-pt play threshold`);
});

test('no market line: verdicts are NO PLAY with flags, never a play', () => {
  const t = { offPpg: 30, defPag: 15 };
  const w = { offPpg: 15, defPag: 30 };
  const { analysis } = simulateMatchup({
    homeAbbr: 'H', awayAbbr: 'A', home: t, away: w, leaguePpg: 23.081,
    spread: null, total: null, nSims: 2000, seed: 7,
  });
  assert.equal(analysis.atsPlay, null);
  assert.equal(analysis.totalPlay, null);
  assert.equal(analysis.atsVerdict, 'NO PLAY');
  assert.equal(analysis.atsNoLine, true);
});

test('sampled game is internally consistent', () => {
  const g = sampleGame(24.4, 20.1, 1234);
  assert.equal(g.finalHome, g.drives.filter(d => d.team === 'home').reduce((a, d) => a + d.points, 0));
  assert.equal(g.finalAway, g.drives.filter(d => d.team === 'away').reduce((a, d) => a + d.points, 0));
  assert.ok(g.drives.every(d => d.wpHome >= 0 && d.wpHome <= 1));
  assert.ok(g.totalDrives >= 19 && g.totalDrives <= 32); // 19-28 regulation + possible OT drives
});

test('injury adjustment: QB out x0.92, star skill x0.98, floor 0.85, questionable ignored', () => {
  const injuries = [
    { athleteId: '1', name: 'Q B', position: 'QB', status: 'Out' },
    { athleteId: '2', name: 'R B', position: 'RB', status: 'Injured Reserve' },
    { athleteId: '3', name: 'W R', position: 'WR', status: 'Questionable' },
  ];
  const leaders = { qb: { athleteId: '1' }, rb1: { athleteId: '2' }, wr1: { athleteId: '3' } };
  const adj = injuryAdjustment('TST', injuries, leaders);
  assert.ok(Math.abs(adj.factor - 0.92 * 0.98) < 1e-9, `factor ${adj.factor}`);
  assert.equal(adj.applied.length, 2); // WR is Questionable -> not priced
  const none = injuryAdjustment('TST', [], leaders);
  assert.equal(none.factor, 1);
});

test('injury adjustment: a BACKUP QB on IR never moves the number', () => {
  // Regression: SEA's backup Drew Lock on IR must not trigger the QB rule
  // when the passing leader (the actual starter) is healthy.
  const injuries = [{ athleteId: '99', name: 'Backup Qb', position: 'QB', status: 'Injured Reserve' }];
  const leaders = { qb: { athleteId: '1' }, rb1: null, wr1: null };
  const adj = injuryAdjustment('SEA', injuries, leaders);
  assert.equal(adj.factor, 1);
  assert.equal(adj.applied.length, 0);
  // And with no leaders at all, nothing is assumed.
  assert.equal(injuryAdjustment('SEA', injuries, null).factor, 1);
});

test('parseStandings computes per-game rates from ESPN-shaped payload', () => {
  const payload = { children: [{ standings: { entries: [
    { team: { abbreviation: 'TST', displayName: 'Testers' }, stats: [
      { name: 'wins', value: 8 }, { name: 'losses', value: 4 }, { name: 'ties', value: 0 },
      { name: 'pointsFor', value: 300 }, { name: 'pointsAgainst', value: 240 },
    ] },
  ] } }] };
  const out = parseStandings(payload);
  assert.equal(out.teams.TST.offPpg, 25);
  assert.equal(out.teams.TST.defPag, 20);
  assert.equal(out.leaguePpg, 25);
});

test('poisson helpers behave', () => {
  assert.ok(Math.abs(poissonPmf(0, 2) - Math.exp(-2)) < 1e-9);
  const over = poissonOver(2.5, 2.0); // P(X >= 3) for lambda 2 ~ 0.323
  assert.ok(over > 0.30 && over < 0.35, `over ${over}`);
});

test('props: projection scales season rate; no line -> NO PLAY; out player forced NO PLAY', () => {
  const players = {
    teamId: '7',
    qb: { athleteId: '10', name: 'Q B', position: 'QB', gamesPlayed: 10, stats: { passingYards: 2500, passingTouchdowns: 20 } },
    rb1: null, wr1: null, leaders: {},
  };
  const rows = projectTeamProps(players, 1.0, []);
  const yds = rows.find(r => r.market === 'player_pass_yds');
  assert.equal(yds.projected, 250);
  const withLines = attachPropLines(rows, null);
  assert.ok(withLines.every(r => r.verdict === 'NO PLAY' && r.play === null));
  const outRows = projectTeamProps(players, 1.0, [{ athleteId: '10', status: 'Out', name: 'Q B' }]);
  const attached = attachPropLines(outRows, new Map([
    ['player_pass_yds|q b', { market: 'player_pass_yds', player: 'Q B', point: 200.5, overPrice: -110, underPrice: -110, books: 3 }],
  ]));
  const ydsOut = attached.find(r => r.market === 'player_pass_yds');
  assert.equal(ydsOut.verdict, 'NO PLAY');
  assert.ok(ydsOut.outNote);
});

test('breakeven constant matches -110 pricing', () => {
  assert.ok(Math.abs(BREAKEVEN_110 - 52.381) < 0.001);
});
