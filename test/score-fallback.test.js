import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createScoreFallback,normalizeFallbackScore,memoryScoreState,fileScoreState} from '../src/providers/score-fallback.js';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const now=Date.parse('2026-12-20T20:00:00Z');
const game={id:'alternate',home_team:'Home',away_team:'Away',commence_time:'2026-12-20T18:00:00Z',completed:false,last_update:'2026-12-20T19:59:00Z',scores:[{name:'Home',score:'0'},{name:'Away',score:'21'}]};
const sports=[{key:'americanfootball_nfl',active:true},{key:'basketball_nba',active:true},{key:'baseball_mlb',active:false}];
const answer=(json,remaining='100',status=200)=>({ok:status===200,headers:{get:()=>remaining},json:async()=>json});
test('normalization preserves zero, provenance, timestamps, final and unknown states',()=>{
 const g=normalizeFallbackScore(game,'nfl',now);assert.equal(g.home.score,0);assert.equal(g.source,'odds_api_scores');assert.equal(g.status.state,'in');assert.equal(g.scoreUpdatedAt,game.last_update);
 assert.equal(normalizeFallbackScore({...game,completed:true},'nba',now).away.winner,true);
 assert.equal(normalizeFallbackScore({...game,completed:true,scores:null},'nfl',now).status.state,'unknown');
 assert.equal(normalizeFallbackScore({...game,commence_time:'bad'},'nfl',now),null);
});
test('deduplicates requests, persists snapshots across restart and respects off-season',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sg-scores-'));const store=fileScoreState(path.join(dir,'state.json'));let calls=0;
 try{
 const opts={now:()=>now,getKey:()=> 'test',store,fetchImpl:async(url,options)=>{assert.equal(options.headers['x-api-key'],'test');assert.ok(!url.includes('test'));calls++;return answer(url.includes('scores')?[game]:sports)}};
 const get=createScoreFallback(opts);const [a,b]=await Promise.all([get('nfl'),get('nfl')]);assert.deepEqual(a,b);assert.equal(calls,2);assert.equal(a.delayed,true);
 assert.deepEqual(await createScoreFallback(opts)('nfl'),a);assert.equal(calls,2);
 assert.equal((await get('mlb')).offSeason,true);assert.equal(calls,3);
 assert.equal(store.read().spent,2);
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test('quota floor, missing headers, missing key, and global spend cap fail closed',async()=>{
 let billable=0;const make=(remaining,monthlyCap=150,getKey=()=> 'test')=>createScoreFallback({now:()=>now,getKey,monthlyCap,fetchImpl:async url=>{if(url.includes('scores'))billable++;return answer(url.includes('scores')?[game]:sports,remaining)}});
 assert.equal(await make('51')('nfl'),null);assert.equal(await make(null)('nfl'),null);assert.equal(await make('100',150,()=> '')('nfl'),null);assert.equal(billable,0);
 const get=make('100',2);const a=await get('nfl');assert.equal(a.events.length,1);assert.equal(await get('nba'),null);assert.equal(billable,1);
});
test('provider errors retain prior snapshot and do not retry on page refresh',async()=>{
 let clock=now,fail=false,requests=0;const get=createScoreFallback({now:()=>clock,getKey:()=> 'test',fetchImpl:async url=>{if(url.includes('scores')){requests++;return answer([game],'100',fail?429:200)}return answer(sports)}});
 const first=await get('nfl');clock+=86400000;fail=true;assert.deepEqual(await get('nfl'),first);assert.deepEqual(await get('nfl'),first);assert.equal(requests,2);
});
