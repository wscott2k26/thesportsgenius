// Monte Carlo NFL game simulator — Node port of the verified Python
// prototype (~/workspace/sports-sim/sim.py). Same model, same constants,
// same house laws. Do not "improve" numbers here without re-verifying
// against the prototype's sanity checks (see test/sim.test.js).
//
// Model
// -----
// Drive-by-drive simulation:
//   * Expected points come from a multiplicative ratings model:
//         exp_pts(team vs opp) = off_ppg(team) * def_pag(opp) / league_ppg
//     plus a home-field adjustment of +/- HFA_POINTS (home +, away -).
//   * A game is ~11-12 drives per team. Each drive ends in 0, 2, 3, 6, 7 or
//     8 points, drawn from a league-average drive-outcome distribution
//     re-scaled (linearly, on scoring outcomes) so its mean matches the
//     team's expected points per drive. This reproduces the lumpy 3/7
//     scoring pattern of real NFL scores instead of a smooth normal blur.
//   * Regulation ties go to a simplified overtime: paired drives, first
//     team to outscore the other in a round wins; max 4 rounds, then a
//     tie stands.
//
// House laws (Sports Genius "Pure v2")
// ------------------------------------
//   * Confidence is calibrated: the reported confidence IS the simulated
//     win probability. Never inflated, never dressed up as a "lock".
//   * NO PLAY rule: a side/total/prop is only a play if its simulated
//     probability beats the -110 break-even (52.38%) by at least
//     EDGE_THRESHOLD probability points (3.0). Otherwise the verdict is
//     NO PLAY — the model refuses to force a pick.

// ----------------------------- model constants -----------------------------
export const DRIVE_POINTS = [0, 2, 3, 6, 7, 8];
export const DRIVE_PROBS_BASE = [0.630, 0.008, 0.150, 0.018, 0.186, 0.008];
export const BASE_PTS_PER_DRIVE =
  DRIVE_POINTS.reduce((s, p, i) => s + p * DRIVE_PROBS_BASE[i], 0); // 1.94

export const AVG_DRIVES = 11.7;        // drives per team per game
export const HFA_POINTS = 1.3;         // home-field edge, expected points each way
export const MIN_ZERO_PROB = 0.30;     // floor on P(scoreless drive) when calibrating
export const BREAKEVEN_110 = 100 * 110 / 210; // 52.38% — win rate needed at -110
export const EDGE_THRESHOLD = 3.0;     // probability points of edge required for a play
export const MARGIN_STD = 13.45;       // historical NFL margin std, for market-implied WP

// ----------------------------- RNG -----------------------------
// mulberry32: small deterministic PRNG so a game's sampled play-by-play is
// stable per event (every visitor sees the same sampled game) and tests
// are reproducible. Aggregate sims may use any seed.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Standard normal via Box-Muller on top of the uniform PRNG.
export function makeNormal(rng) {
  let spare = null;
  return function () {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0, v = 0, s = 0;
    do {
      u = rng() * 2 - 1; v = rng() * 2 - 1; s = u * u + v * v;
    } while (s >= 1 || s === 0);
    const mul = Math.sqrt(-2 * Math.log(s) / s);
    spare = v * mul;
    return u * mul;
  };
}

// Abramowitz & Stegun 7.1.26 — |error| <= 1.5e-7, far beyond our needs.
export function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}
export function normCdf(x) { return 0.5 * (1 + erf(x / Math.SQRT2)); }

// ----------------------------- core model -----------------------------
export function calibrateDriveProbs(targetPtsPerDrive) {
  const f = targetPtsPerDrive / BASE_PTS_PER_DRIVE;
  const probs = DRIVE_PROBS_BASE.slice();
  for (let i = 1; i < probs.length; i++) probs[i] *= f;
  probs[0] = 1 - probs.slice(1).reduce((a, b) => a + b, 0);
  if (probs[0] < MIN_ZERO_PROB) {
    probs[0] = MIN_ZERO_PROB;
    const rest = probs.slice(1).reduce((a, b) => a + b, 0);
    const scale = (1 - MIN_ZERO_PROB) / rest;
    for (let i = 1; i < probs.length; i++) probs[i] *= scale;
  }
  const sum = probs.reduce((a, b) => a + b, 0);
  return probs.map(p => p / sum);
}

export function expectedPoints(offPpg, oppDefPag, leaguePpg, home) {
  const exp = offPpg * oppDefPag / leaguePpg;
  return home ? exp + HFA_POINTS : exp - HFA_POINTS;
}

function cumsum(arr) {
  const out = [];
  let s = 0;
  for (const v of arr) { s += v; out.push(s); }
  return out;
}
function drawFromCdf(cdf, u) {
  for (let i = 0; i < cdf.length; i++) if (u <= cdf[i]) return i;
  return cdf.length - 1;
}

const MAX_DRIVES = 15;

// Run nSims games; returns { home: Float64Array, away: Float64Array } of
// final scores (overtime applied), exactly like the Python simulate_game.
export function simulateGames(expHome, expAway, nSims, rng) {
  const normal = makeNormal(rng);
  const cdfHome = cumsum(calibrateDriveProbs(expHome / AVG_DRIVES));
  const cdfAway = cumsum(calibrateDriveProbs(expAway / AVG_DRIVES));
  const homeScore = new Float64Array(nSims);
  const awayScore = new Float64Array(nSims);

  for (let g = 0; g < nSims; g++) {
    const base = Math.min(14, Math.max(10, Math.round(normal() * 0.9 + AVG_DRIVES)));
    const homeN = base;
    const awayN = base - Math.floor(rng() * 2);
    let hs = 0, as = 0;
    for (let d = 0; d < homeN; d++) hs += DRIVE_POINTS[drawFromCdf(cdfHome, rng())];
    for (let d = 0; d < awayN; d++) as += DRIVE_POINTS[drawFromCdf(cdfAway, rng())];
    // Simplified overtime for regulation ties: paired drives, max 4 rounds.
    if (hs === as) {
      let oh = 0, oa = 0;
      for (let round = 0; round < 4 && oh === oa; round++) {
        oh += DRIVE_POINTS[drawFromCdf(cdfHome, rng())];
        oa += DRIVE_POINTS[drawFromCdf(cdfAway, rng())];
      }
      hs += oh; as += oa;
    }
    homeScore[g] = hs; awayScore[g] = as;
  }
  return { home: homeScore, away: awayScore };
}

function mean(a) { let s = 0; for (const v of a) s += v; return s / a.length; }
function medianSorted(s) {
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}
// numpy 'linear' percentile.
function percentile(a, q) {
  const s = Float64Array.from(a).sort();
  if (s.length === 1) return s[0];
  const rank = (q / 100) * (s.length - 1);
  const lo = Math.floor(rank), hi = Math.ceil(rank);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (rank - lo);
}
function std(a, m) {
  let s = 0; for (const v of a) s += (v - m) * (v - m);
  return Math.sqrt(s / a.length); // numpy default: population std (ddof=0)
}

// spread: home-team spread (negative = home favored). total: O/U line.
// Either may be null — verdicts then report NO PLAY (no line to beat).
export function analyzeGames(res, homeAbbr, awayAbbr, spread, total) {
  const { home, away } = res;
  const n = home.length;
  const margin = new Float64Array(n);
  const tot = new Float64Array(n);
  let hw = 0, aw = 0, ties = 0;
  for (let i = 0; i < n; i++) {
    margin[i] = home[i] - away[i];
    tot[i] = home[i] + away[i];
    if (margin[i] > 0) hw++; else if (margin[i] < 0) aw++; else ties++;
  }
  const out = {
    nSims: n,
    home: homeAbbr, away: awayAbbr,
    pHomeWin: 100 * hw / n,
    pAwayWin: 100 * aw / n,
    pTie: 100 * ties / n,
    homeScoreMean: mean(home), homeScoreMedian: percentile(home, 50),
    awayScoreMean: mean(away), awayScoreMedian: percentile(away, 50),
    marginMean: mean(margin), marginMedian: percentile(margin, 50),
    marginStd: std(margin, mean(margin)),
    marginP10: percentile(margin, 10), marginP25: percentile(margin, 25),
    marginP75: percentile(margin, 75), marginP90: percentile(margin, 90),
    totalMean: mean(tot), totalMedian: percentile(tot, 50),
  };

  if (spread !== null && spread !== undefined) {
    const coverLine = -spread; // home must win by MORE than this to cover
    let hc = 0, ac = 0, push = 0;
    for (let i = 0; i < n; i++) {
      if (margin[i] > coverLine) hc++; else if (margin[i] < coverLine) ac++; else push++;
    }
    out.spread = spread;
    out.pHomeCover = 100 * hc / n;
    out.pPushSpread = 100 * push / n;
    out.pAwayCover = 100 * ac / n;
    out.marketImpliedHomeWp = 100 * normCdf(-spread / MARGIN_STD);
    out.mlEdgeHome = out.pHomeWin - out.marketImpliedHomeWp;
    out.mlEdgeAway = out.pAwayWin - (100 - out.marketImpliedHomeWp);
    const atsEdgeHome = out.pHomeCover - BREAKEVEN_110;
    const atsEdgeAway = out.pAwayCover - BREAKEVEN_110;
    out.atsEdgeBest = Math.max(atsEdgeHome, atsEdgeAway);
    if (out.atsEdgeBest < EDGE_THRESHOLD) {
      out.atsVerdict = 'NO PLAY';
      out.atsPlay = null;
    } else if (atsEdgeHome >= atsEdgeAway) {
      out.atsVerdict = `PLAY: ${homeAbbr} ${fmtSigned(spread)} (edge ${fmtEdge(atsEdgeHome)} pts)`;
      out.atsPlay = { side: 'home', team: homeAbbr, line: spread, edge: atsEdgeHome, prob: out.pHomeCover };
    } else {
      out.atsVerdict = `PLAY: ${awayAbbr} ${fmtSigned(-spread)} (edge ${fmtEdge(atsEdgeAway)} pts)`;
      out.atsPlay = { side: 'away', team: awayAbbr, line: -spread, edge: atsEdgeAway, prob: out.pAwayCover };
    }
  } else {
    out.atsVerdict = 'NO PLAY';
    out.atsPlay = null;
    out.atsNoLine = true;
  }

  if (total !== null && total !== undefined) {
    let over = 0, under = 0, push = 0;
    for (let i = 0; i < n; i++) {
      if (tot[i] > total) over++; else if (tot[i] < total) under++; else push++;
    }
    out.totalLine = total;
    out.pOver = 100 * over / n;
    out.pPushTotal = 100 * push / n;
    out.pUnder = 100 * under / n;
    const totEdgeOver = out.pOver - BREAKEVEN_110;
    const totEdgeUnder = out.pUnder - BREAKEVEN_110;
    out.totalEdgeBest = Math.max(totEdgeOver, totEdgeUnder);
    if (out.totalEdgeBest < EDGE_THRESHOLD) {
      out.totalVerdict = 'NO PLAY';
      out.totalPlay = null;
    } else if (totEdgeOver >= totEdgeUnder) {
      out.totalVerdict = `PLAY: OVER ${fmtNum(total)} (edge ${fmtEdge(totEdgeOver)} pts)`;
      out.totalPlay = { side: 'over', line: total, edge: totEdgeOver, prob: out.pOver };
    } else {
      out.totalVerdict = `PLAY: UNDER ${fmtNum(total)} (edge ${fmtEdge(totEdgeUnder)} pts)`;
      out.totalPlay = { side: 'under', line: total, edge: totEdgeUnder, prob: out.pUnder };
    }
  } else {
    out.totalVerdict = 'NO PLAY';
    out.totalPlay = null;
    out.totalNoLine = true;
  }
  return out;
}

function fmtSigned(x) { return x > 0 ? `+${x}` : `${x}`; }
function fmtNum(x) { return Number.isInteger(x) ? `${x}` : `${x}`; }
function fmtEdge(x) { return x >= 0 ? `+${x.toFixed(1)}` : x.toFixed(1); }

// Convenience: expected points + full analysis for a matchup.
// ratings: { home: {offPpg, defPag}, away: {...} } — already injury-adjusted
// by the caller when applicable.
export function simulateMatchup({ homeAbbr, awayAbbr, home, away, leaguePpg, spread = null, total = null, nSims = 10000, seed = 20261207 }) {
  const expHome = expectedPoints(home.offPpg, away.defPag, leaguePpg, true);
  const expAway = expectedPoints(away.offPpg, home.defPag, leaguePpg, false);
  const rng = mulberry32(seed);
  const res = simulateGames(expHome, expAway, nSims, rng);
  const analysis = analyzeGames(res, homeAbbr, awayAbbr, spread, total);
  return { expHome, expAway, analysis };
}

// ------------------------- play-by-play sampling -------------------------
const DRIVE_TEXT = {
  0: ['Drive stalls — punt', 'Turnover on downs', 'Punt away', 'Drive ends in a punt', 'Fumble lost', 'Interception thrown', 'Missed field goal', 'Three-and-out — punt'],
  2: ['SAFETY — defense scores 2'],
  3: ['Field goal is GOOD'],
  6: ['TOUCHDOWN — PAT missed'],
  7: ['TOUCHDOWN — PAT good'],
  8: ['TOUCHDOWN — 2-pt conversion good'],
};

// Win probability for the home team given the current margin and the
// fraction of the game remaining. Expected remaining margin scales the
// pre-game expectation by the drives left; the spread of remaining margin
// scales with sqrt(drives left). Documented approximation, consistent with
// the aggregate engine's margin distribution.
export function winProbHome(curMargin, expHome, expAway, drivesLeft, drivesTotal) {
  if (drivesLeft <= 0) return curMargin > 0 ? 1 : curMargin < 0 ? 0 : 0.5;
  const frac = drivesLeft / drivesTotal;
  const expRemain = (expHome - expAway) * frac;
  const sd = MARGIN_STD * Math.sqrt(frac);
  return normCdf((curMargin + expRemain) / sd);
}

// Sample ONE full game drive-by-drive (deterministic per seed). Possession
// alternates; the visiting team gets the ball first (opening kickoff
// convention — arbitrary, documented). Returns the drive list with the
// running score and home win probability after each drive.
export function sampleGame(expHome, expAway, seed) {
  const rng = mulberry32(seed);
  const normal = makeNormal(rng);
  const cdfHome = cumsum(calibrateDriveProbs(expHome / AVG_DRIVES));
  const cdfAway = cumsum(calibrateDriveProbs(expAway / AVG_DRIVES));
  const base = Math.min(14, Math.max(10, Math.round(normal() * 0.9 + AVG_DRIVES)));
  const homeN = base;
  const awayN = base - Math.floor(rng() * 2);
  const totalDrives = homeN + awayN;

  const drives = [];
  let hs = 0, as = 0, hi = 0, ai = 0;
  const order = [];
  for (let i = 0; i < totalDrives; i++) order.push(i % 2 === 0 ? 'away' : 'home');
  // Trim the alternating order to each team's drive count.
  const seq = [];
  let hUsed = 0, aUsed = 0;
  for (const t of order) {
    if (t === 'home' && hUsed < homeN) { seq.push(t); hUsed++; }
    if (t === 'away' && aUsed < awayN) { seq.push(t); aUsed++; }
  }
  while (hUsed < homeN) { seq.push('home'); hUsed++; }
  while (aUsed < awayN) { seq.push('away'); aUsed++; }

  seq.forEach((team, idx) => {
    const cdf = team === 'home' ? cdfHome : cdfAway;
    const pts = DRIVE_POINTS[drawFromCdf(cdf, rng())];
    if (team === 'home') { hs += pts; hi++; } else { as += pts; ai++; }
    const elapsedMin = (idx + 1) / seq.length * 60;
    const quarter = Math.min(4, Math.floor(elapsedMin / 15) + 1);
    const clockInQ = 15 - (elapsedMin % 15);
    const clock = elapsedMin >= 60 ? '0:00'
      : `${Math.floor(clockInQ)}:${String(Math.floor((clockInQ % 1) * 60)).padStart(2, '0')}`;
    const texts = DRIVE_TEXT[pts];
    drives.push({
      n: idx + 1,
      team,
      points: pts,
      text: texts[Math.floor(rng() * texts.length)],
      homeScore: hs,
      awayScore: as,
      quarter,
      clock,
      wpHome: +winProbHome(hs - as, expHome, expAway, seq.length - idx - 1, seq.length).toFixed(4),
    });
  });

  // Overtime if tied (simplified, same rule as the aggregate engine:
  // paired drives per round, up to 4 rounds, then the tie stands).
  let ot = false;
  if (hs === as) {
    ot = true;
    for (let round = 0; round < 4 && hs === as; round++) {
      for (const team of ['home', 'away']) {
        const cdf = team === 'home' ? cdfHome : cdfAway;
        const pts = DRIVE_POINTS[drawFromCdf(cdf, rng())];
        if (team === 'home') hs += pts; else as += pts;
        const texts = DRIVE_TEXT[pts];
        const lastDrive = round === 3 || hs !== as;
        drives.push({
          n: drives.length + 1, team, points: pts,
          text: `OT — ${texts[Math.floor(rng() * texts.length)]}`,
          homeScore: hs, awayScore: as, quarter: 5, clock: '—',
          wpHome: lastDrive ? +(hs > as ? 1 : hs < as ? 0 : 0.5)
            : +winProbHome(hs - as, expHome, expAway, 2, 24).toFixed(4),
        });
      }
    }
  }
  return { drives, finalHome: hs, finalAway: as, overtime: ot, totalDrives: drives.length };
}
