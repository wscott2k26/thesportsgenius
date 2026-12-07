// Shared warm-up state for the sim stack. Kept in its own dependency-free
// module so service.js (which reacts to it) and warmer.js (which drives
// it) never form an import cycle.
//
// The contract:
//   * `warming` is true while a background warm cycle is in flight.
//     Request handlers use it to switch to bounded-wait mode: they never
//     sit behind the full cold fetch — they race it, and on timeout serve
//     what is available (bundled snapshot ratings flagged stale, sims
//     without player props yet) while the underlying fetch keeps running
//     and fills the caches for the next request.
//   * When no warm cycle is in flight, request handlers use the normal
//     patient path — a cold cache then means the caller genuinely asked
//     first (e.g. warmer disabled), and correctness beats latency.
export const warmState = {
  started: false,    // startWarmer() has run (server entrypoint only)
  warming: false,    // a warm cycle is in flight right now
  lastWarmAt: null,  // ISO timestamp of the last completed cycle
  lastError: null,   // message from the last failed cycle, if any
};

// Test support: restore the pristine state between test cases.
export function resetWarmState() {
  warmState.started = false;
  warmState.warming = false;
  warmState.lastWarmAt = null;
  warmState.lastError = null;
}
