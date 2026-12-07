import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCollegeScoreFallback, normalizeCollegeScore } from '../src/providers/college-score-fallback.js';
const now = Date.parse('2026-12-06T15:00:00Z');
const game = { id: 'provider-id', home_team: 'Home', away_team: 'Away',
  commence_time: '2026-12-06T12:00:00Z', completed: true,
  scores: [{name:'Home',score:'21'},{name:'Away',score:'0'}] };
test('normalizes scores, preserves zero, and isolates external IDs', () => {
  const g = normalizeCollegeScore(game, now);
  assert.equal(g.source, 'odds_api_scores');
  assert.equal(g.home.score,21); assert.equal(g.away.score,0);
  assert.equal(g.home.winner,true); assert.equal(g.status.state,'post');
  assert.equal(normalizeCollegeScore({...game,completed:false,scores:null},now).status.state,'unknown');
  assert.equal(normalizeCollegeScore({...game,commence_time:'bad'},now),null);
});
test('missing key prevents requests; concurrent requests share one 24-hour snapshot', async () => {
  let calls = 0, clock = now, key = '';
  const get = createCollegeScoreFallback({now:()=>clock,getKey:()=>key,fetchImpl:async()=> {
    calls++; return {ok:true,json:async()=>[game]};
  }});
  assert.equal(await get(),null); assert.equal(calls,0);
  key = 'test-only';
  const [a,b] = await Promise.all([get(),get()]);
  assert.equal(calls,1); assert.deepEqual(a,b); assert.equal(a.delayed,true);
  await get(); assert.equal(calls,1);
  clock += 24*60*60*1000; await get(); assert.equal(calls,2);
});
test('upstream errors do not leak secrets or retry on every page poll', async () => {
  let calls=0;
  const get=createCollegeScoreFallback({now:()=>now,getKey:()=> 'secret', fetchImpl:async()=> {
    calls++; throw new Error('secret');
  }});
  assert.equal(await get(),null); assert.equal(await get(),null); assert.equal(calls,1);
});
