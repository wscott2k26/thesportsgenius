// Authorized score-only fallback. Provider event IDs must never reach ESPN Game Center or the picks ledger.
import fs from 'node:fs';
import path from 'node:path';
const DAY = 86400000;
const SPORTS = {nfl:'americanfootball_nfl',nba:'basketball_nba',wnba:'basketball_wnba',mlb:'baseball_mlb',nhl:'icehockey_nhl',ncaab:'basketball_ncaab',ncaaf:'americanfootball_ncaaf'};
const BASE='https://api.the-odds-api.com/v4/sports/';
const SOURCE='odds_api_scores';
const freshState=()=>({month:'',spent:0,leagues:{}});
export function memoryScoreState(){let value=freshState();return {read:()=>structuredClone(value),write:v=>{value=structuredClone(v)}};}
export function fileScoreState(file) {
  return {
    read(){try {const v=JSON.parse(fs.readFileSync(file,'utf8'));if(!v || typeof v.spent!=='number' || !v.leagues) throw Error('invalid state');return v;} catch(e){if(e.code==='ENOENT')return freshState();throw e;}},
    write(v){fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(v),{mode:0o600});fs.renameSync(temp,file);}
  };
}
export function normalizeFallbackScore(raw,league,now=Date.now()) {
  if(!SPORTS[league] || !raw || typeof raw.id!=='string'||!raw.id || typeof raw.home_team!=='string'||!raw.home_team || typeof raw.away_team!=='string'||!raw.away_team||!Number.isFinite(Date.parse(raw.commence_time)))return null;
  const scores=Array.isArray(raw.scores)?raw.scores:[];
  const score=name=>{const value=scores.find(v=>v?.name===name)?.score;if(value==null||value==='')return null;const n=Number(value);return Number.isInteger(n)&&n>=0?n:null;};
  const h=score(raw.home_team),a=score(raw.away_team);
  const state=raw.completed===true?(h!==null&&a!==null?'post':'unknown'):(h!==null&&a!==null?'in':Date.parse(raw.commence_time)>now?'pre':'unknown');
  const team=(name,points,other)=>({name,shortName:name,abbr:name,score:points,winner:state==='post'&&points!==null&&other!==null&&points>other});
  return {id:raw.id,league,source:SOURCE,date:raw.commence_time,scoreUpdatedAt:Number.isFinite(Date.parse(raw.last_update))?raw.last_update:null,kind:'match',home:team(raw.home_team,h,a),away:team(raw.away_team,a,h),status:{state,shortDetail:state==='in'?'Snapshot':'',completed:state==='post'},broadcasts:[]};
}
function quota(res){const v=res.headers?.get('x-requests-remaining');return typeof v==='string'&&/^\d+$/.test(v)?Number(v):null;}
export function createScoreFallback({fetchImpl=fetch,now=Date.now,getKey=()=>process.env.ODDS_API_KEY,store=memoryScoreState(),monthlyCap=150,reserve=50,interval=DAY}={}){
  let queue=Promise.resolve();
  const inflight=new Map();
  const safeFetch=(url,key)=>fetchImpl(url,{headers:{'x-api-key':key},signal:AbortSignal.timeout(8000)});
  async function run(league){
    const key=getKey();if(!key||!SPORTS[league])return null;
    let prior=null;
    try{
      const t=now(),month=new Date(t).toISOString().slice(0,7),s=store.read();
      if(s.month!==month){s.month=month;s.spent=0;}
      const old=s.leagues[league]||{};prior=old.payload||null;
      // Save attempts before consuming provider credits; durable on Railway's existing data volume.
      if(t-(old.attempt??-Infinity)<interval)return old.payload||null;
      const save=(payload=old.payload)=>{s.leagues[league]={attempt:t,payload};store.write(s);return payload||null;};
      if(s.spent+2>monthlyCap)return save();
      save();
      const listing=await safeFetch(BASE+'?all=true',key);
      if(!listing.ok)return save();
      const sports=await listing.json();
      if(!Array.isArray(sports))return save();
      const sport=sports.find(x=>x?.key===SPORTS[league]);
      if(!sport)return save();
      if(sport.active===false)return save({events:[],source:SOURCE,fetchedAt:new Date(t).toISOString(),delayed:true,offSeason:true});
      // No known quota means no billable score request. Reserve shared credits for existing odds features.
      const remaining=quota(listing);
      if(sport.active!==true||remaining===null||remaining-2<reserve)return save();
      s.spent+=2;save();
      const res=await safeFetch(BASE+SPORTS[league]+'/scores/?daysFrom=1',key);
      if(!res.ok)return old.payload||null;
      const data=await res.json();
      if(!Array.isArray(data))return old.payload||null;
      const events=data.map(x=>normalizeFallbackScore(x,league,now())).filter(Boolean);
      if(data.length && !events.length)return old.payload||null;
      const payload={events,source:SOURCE,fetchedAt:new Date(now()).toISOString(),delayed:true};
      return save(payload);
    }catch{console.warn('[score fallback] provider or persistent budget state unavailable');return prior;}
  }
  return function get(league){
    if(inflight.has(league))return inflight.get(league);
    const task=queue.then(()=>run(league));
    queue=task.catch(()=>null);inflight.set(league,task);
    return task.finally(()=>{if(inflight.get(league)===task)inflight.delete(league);});
  };
}
const dbPath=process.env.DB_PATH||path.join(process.cwd(),'data','genius.db');
export const getScoreFallback=createScoreFallback({store:dbPath===':memory:'?memoryScoreState():fileScoreState(path.join(path.dirname(dbPath),'score-fallback-v1.json'))});
