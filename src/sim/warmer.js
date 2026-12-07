// Background warmer for the sim stack.
//
// WHY: the first /api/sims hit on a cold boot used to take ~20 s — the
// request itself had to warm player data for up to 32 teams from ESPN's
// core API before it could answer. Now the server warms everything in
// the background at boot and keeps it warm:
//
//   * startWarmer() fires a warm cycle immediately (fire-and-forget —
//     the HTTP listener is never blocked on it), then repeats on an
//     interval. The timer is unref'd so it never keeps a process alive.
//   * A cycle runs the list pipeline patiently, then force-refreshes
//     every upcoming game's full sim (props lines included), so the
//     30-minute sim cache is always younger than its TTL when a user
//     arrives.
//   * While a cycle is in flight, warmState.warming tells the request
//     path to use bounded waits (see warmstate.js) instead of blocking.
//
// REFRESH CADENCE: 25 minutes — just inside the shortest TTLs in the
// stack (sim results 30 min, injuries 30 min). The 6-hour caches
// (ratings, team player data, prop lines) are re-fetched by the same
// cycle whenever they have expired, and the odds provider keeps its own
// cadence underneath.
import { warmState } from './warmstate.js';

export const WARM_REFRESH_MS = 25 * 60_000;

// One warm cycle. Dependencies are injected (the real ones come from
// service.js via index.js) so the cycle logic is unit-testable without
// network. Returns true when a cycle ran, false when one was already in
// flight (cycles never overlap).
export async function warmNow({ warmList, warmGame, log = console } = {}) {
  if (warmState.warming) return false;
  warmState.warming = true;
  try {
    const list = await warmList();
    const games = (list && list.games) || [];
    let warmed = 0;
    for (const g of games) {
      const id = g && g.event && g.event.id;
      if (!id) continue;
      try { await warmGame(id); warmed++; }
      catch { /* one bad game must not fail the whole cycle */ }
    }
    warmState.lastWarmAt = new Date().toISOString();
    warmState.lastError = null;
    if (log && log.log) log.log(`[warmer] warm cycle complete: ${games.length} games listed, ${warmed} full sims refreshed`);
    return true;
  } catch (e) {
    warmState.lastError = String((e && e.message) || e);
    if (log && log.warn) log.warn(`[warmer] warm cycle failed: ${warmState.lastError}`);
    return false;
  } finally {
    warmState.warming = false;
  }
}

// Start the boot warm + periodic refresh. Idempotent: a second call is
// a no-op and returns null. Returns the interval timer otherwise.
export function startWarmer(deps = {}) {
  if (warmState.started) return null;
  warmState.started = true;
  warmNow(deps); // fire-and-forget: boot and serve immediately
  const timer = setInterval(() => { warmNow(deps); }, deps.intervalMs ?? WARM_REFRESH_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

export { warmState };
