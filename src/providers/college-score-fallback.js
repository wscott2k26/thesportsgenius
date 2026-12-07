// Separate score-only fallback. Provider IDs are never used as ESPN IDs.
const TTL = 24 * 60 * 60 * 1000;
export function normalizeCollegeScore(raw, now = Date.now()) {
  if (!raw || typeof raw.id !== 'string' || !raw.id ||
      typeof raw.home_team !== 'string' || !raw.home_team ||
      typeof raw.away_team !== 'string' || !raw.away_team ||
      !Number.isFinite(Date.parse(raw.commence_time))) return null;
  const scores = Array.isArray(raw.scores) ? raw.scores : [];
  const score = name => {
    const value = scores.find(s => s?.name === name)?.score;
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  const h = score(raw.home_team), a = score(raw.away_team);
  const state = raw.completed === true && h !== null && a !== null ? 'post' :
    h !== null && a !== null ? 'in' : Date.parse(raw.commence_time) > now ? 'pre' : 'unknown';
  const team = (name, points, other) => ({ shortName: name, abbr: name, score: points,
    winner: state === 'post' && points !== null && other !== null && points > other });
  return { id: raw.id, league: 'ncaaf', source: 'odds_api_scores', date: raw.commence_time,
    home: team(raw.home_team, h, a), away: team(raw.away_team, a, h),
    status: { state, shortDetail: state === 'in' ? 'Snapshot' : '' },
    broadcasts: [] };
}

export function createCollegeScoreFallback({ fetchImpl = fetch, now = Date.now,
  getKey = () => process.env.ODDS_API_KEY } = {}) {
  let lastAttempt = -Infinity, cached = null, inflight = null;
  return async function getCollegeScoreFallback() {
    const key = getKey();
    if (!key) return null;
    if (inflight) return inflight;
    if (now() - lastAttempt < TTL) return cached;
    lastAttempt = now();
    inflight = (async () => {
      try {
        const url = new URL('https://api.the-odds-api.com/v4/sports/americanfootball_ncaaf/scores/');
        url.searchParams.set('apiKey', key);
        url.searchParams.set('daysFrom', '1');
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return cached;
        const data = await res.json();
        if (!Array.isArray(data)) return cached;
        cached = { events: data.map(v => normalizeCollegeScore(v, now())).filter(Boolean),
          source: 'odds_api_scores', fetchedAt: new Date(now()).toISOString(), delayed: true };
        return cached;
      } catch {
        // Never emit provider errors containing the secret-bearing request URL.
        return cached;
      }
    })();
    try { return await inflight; } finally { inflight = null; }
  };
}
export const getCollegeScoreFallback = createCollegeScoreFallback();
