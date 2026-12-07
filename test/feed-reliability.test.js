import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchScoreboard, getScoreboard, clearCache } from '../src/providers/espn.js';

const ok = () => ({ ok: true, json: async () => ({ events: [] }) });
test('scoreboard retries once on a transient 503', async () => {
  let calls = 0;
  const events = await fetchScoreboard('nfl', { fetchFn: async (_url, opts) => {
    assert.ok(opts.signal);
    return ++calls === 1 ? { ok: false, status: 503 } : ok();
  }});
  assert.deepEqual(events, []);
  assert.equal(calls, 2);
});
test('rate limiting is not retried immediately', async () => {
  let calls = 0;
  await assert.rejects(fetchScoreboard('nfl', { fetchFn: async () => {
    calls++; return { ok: false, status: 429 };
  }}), /espn_http_429/);
  assert.equal(calls, 1);
});
test('unexpected JSON is not silently converted into an empty schedule', async () => {
  await assert.rejects(fetchScoreboard('nfl', { fetchFn: async () => ({
    ok: true, json: async () => ({ message: 'unavailable' })
  }) }), /espn_invalid_scoreboard/);
});
test('simultaneous scoreboard reads share a single upstream request', async () => {
  clearCache();
  let calls = 0;
  const opts = { fetchFn: async () => { calls++; await new Promise(r => setTimeout(r, 10)); return ok(); } };
  const results = await Promise.all([getScoreboard('nfl', opts), getScoreboard('nfl', opts)]);
  assert.equal(calls, 1);
  assert.deepEqual(results[0], results[1]);
});
