// Public nflverse releases (CC BY 4.0). Historical snapshots, not live feeds.
// Only match injuries to the exact scheduled matchup's season/week.
const BASE='https://github.com/nflverse/nflverse-data/releases/download/';
const TTL=6*60*60*1000, MAX=12*1024*1024;
const cache=new Map(), pending=new Map(), failedAt=new Map();
export const NFLVERSE_SOURCE='nflverse';
export function parseCsv(text) {
  const rows=[]; let row=[],cell='',quoted=false;
  text=String(text).replace(/^\uFEFF/,'');
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'){if(quoted && text[i+1]==='"'){cell+='"';i++;}else quoted=!quoted;}
    else if(c===','&&!quoted){row.push(cell);cell='';}
    else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&text[i+1]==='\n')i++;row.push(cell);if(row.some(Boolean))rows.push(row);row=[];cell='';}
    else cell+=c;
  }
  if(quoted)throw Error('invalid CSV');
  if(cell||row.length){row.push(cell);rows.push(row);}
  const header=rows.shift();if(!header||!header.length)return [];
  return rows.filter(r=>r.length===header.length).map(r=>Object.fromEntries(header.map((h,i)=>[h,r[i]])));
}
async function loadCsv(path,fetchFn){
  const c=cache.get(path);if(c&&Date.now()-c.at<TTL)return c;
  if(pending.has(path))return pending.get(path);
  if(Date.now()-(failedAt.get(path)||0)<5*60_000)throw Error('source temporarily unavailable');
  const task=(async()=>{
    const res=await fetchFn(BASE+path,{signal:AbortSignal.timeout(12000),headers:{'User-Agent':'SportsGenius/1.0'}});
    if(!res.ok)throw Error('source unavailable');
    const size=Number(res.headers?.get('content-length')||0);if(size>MAX)throw Error('source too large');
    let csv;
    if(res.body?.getReader){const reader=res.body.getReader(),decoder=new TextDecoder();let n=0;csv='';try{while(true){const {done,value}=await reader.read();if(done)break;n+=value.byteLength;if(n>MAX)throw Error('source too large');csv+=decoder.decode(value,{stream:true});}csv+=decoder.decode();}finally{await reader.cancel().catch(()=>{});}}
    else {csv=await res.text();if(csv.length>MAX)throw Error('source too large');}
    const rows=parseCsv(csv);if(!rows.length)throw Error('empty source');
    const modified=res.headers?.get('last-modified');
    const value={at:Date.now(),fetchedAt:new Date().toISOString(),publishedAt:Number.isFinite(Date.parse(modified))?new Date(modified).toISOString():null,rows};
    cache.set(path,value);return value;
  })();
  pending.set(path,task);try{return await task;}catch(e){failedAt.set(path,Date.now());throw e;}finally{pending.delete(path);}
}
const aliases={WSH:'WAS',WAS:'WAS',JAC:'JAX',JAX:'JAX',LAR:'LA',LA:'LA',LV:'LV',OAK:'LV',SD:'LAC',LAC:'LAC',STL:'LA',SF:'SF'};
const abbr=v=>aliases[String(v||'').toUpperCase()]||String(v||'').toUpperCase();
const validNum=v=>v!==null&&v!==undefined&&String(v).trim()!==''&&Number.isFinite(Number(v));
export function matchSchedule(rows,event,season){
  const date=new Date(event.date);if(!Number.isFinite(+date))return null;
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
  const matches=rows.filter(r=>Number(r.season)===season&&abbr(r.home_team)===abbr(event.home.abbr)&&abbr(r.away_team)===abbr(event.away.abbr)&&r.gameday===day&&validNum(r.week));
  return matches.length===1?{week:Number(matches[0].week),seasonType:matches[0].game_type==='REG'?'REG':'POST'}:null;
}
export function injurySnapshot(rows,event,season,game){
  if(!game)return null;
  const result={home:[],away:[],reported:{home:false,away:false},latest:null};
  for(const side of ['home','away']){
    const records=rows.filter(r=>Number(r.season)===season&&Number(r.week)===game.week&&abbr(r.team)===abbr(event[side].abbr)&&String(r.season_type||r.game_type||'REG')===game.seasonType&&r.full_name);
    if(!records.length)continue;
    result.reported[side]=true;
    const latest=new Map();
    for(const r of records){const id=r.gsis_id||r.full_name;const ts=Date.parse(r.date_modified);const prev=latest.get(id);if(!prev||(!Number.isFinite(Date.parse(prev.date_modified)))||ts>=Date.parse(prev.date_modified))latest.set(id,r);}
    for(const r of latest.values()){
      const ts=Date.parse(r.date_modified);
      if(Number.isFinite(ts)&&(!result.latest||ts>Date.parse(result.latest)))result.latest=new Date(ts).toISOString();
      const status=String(r.report_status||'').trim();const practice=String(r.practice_status||'').trim();
      if(!status&&!practice)continue;
      if(status==='Active')continue;
      result[side].push({athleteId:r.gsis_id?'gsis:'+r.gsis_id:null,name:r.full_name,position:r.position||'',status:status||'Game status not reported',injury:[r.report_primary_injury||r.practice_primary_injury,r.report_secondary_injury].filter(Boolean).join(' — '),practiceStatus:practice||null});
    }
  }
  return result.reported.home||result.reported.away?result:null;
}
export function playerLeaders(rows,team,season,cutoffWeek){
  const players=new Map();
  for(const r of rows){
    if(Number(r.season)!==season||r.season_type!=='REG'||!r.player_id||!validNum(r.week)||Number(r.week)>=cutoffWeek)continue;
    const week=Number(r.week),t=abbr(r.team);
    let p=players.get(r.player_id);if(!p){p={latestWeek:0,latestTeam:'',teams:new Map()};players.set(r.player_id,p);}
    if(week>=p.latestWeek){p.latestWeek=week;p.latestTeam=t;}
    let group=p.teams.get(t);if(!group){group={athleteId:'gsis:'+r.player_id,name:r.player_display_name||r.player_name,position:r.position||'',weeks:new Set(),stats:{}};p.teams.set(t,group);}
    if(group.weeks.has(week))continue;
    group.weeks.add(week);
    for(const [key,col] of Object.entries({passingYards:'passing_yards',passingTouchdowns:'passing_tds',rushingYards:'rushing_yards',receivingYards:'receiving_yards',receptions:'receptions'}))if(validNum(r[col]))group.stats[key]=(group.stats[key]||0)+Number(r[col]);
  }
  const candidates=[...players.values()].filter(p=>p.latestTeam===abbr(team)).map(p=>{const g=p.teams.get(abbr(team));return {...g,gamesPlayed:g.weeks.size};}).filter(p=>p.name&&p.gamesPlayed);
  const top=key=>candidates.filter(p=>p.stats[key]>0).sort((a,b)=>b.stats[key]-a.stats[key])[0]||null;
  return {teamId:abbr(team),qb:top('passingYards'),rb1:top('rushingYards'),wr1:top('receivingYards')};
}
export async function getAlternateGameData(event,{fetchFn=fetch}={}){
  const date=new Date(event.date);const season=date.getUTCMonth()<3?date.getUTCFullYear()-1:date.getUTCFullYear();
  if(!Number.isInteger(season))return {};
  const schedule=await loadCsv('schedules/games.csv',fetchFn).catch(()=>null);
  const game=schedule&&matchSchedule(schedule.rows,event,season);
  if(!game)return {};
  const [stats,inj]=await Promise.all([loadCsv('stats_player/stats_player_week_'+season+'.csv',fetchFn).catch(()=>null),loadCsv('injuries/injuries_'+season+'.csv',fetchFn).catch(()=>null)]);
  const injury=inj&&injurySnapshot(inj.rows,event,season,game);
  return {week:game.week,players:stats?{home:playerLeaders(stats.rows,event.home.abbr,season,game.week),away:playerLeaders(stats.rows,event.away.abbr,season,game.week),fetchedAt:stats.fetchedAt,publishedAt:stats.publishedAt}:null,injuries:injury?{...injury,fetchedAt:inj.fetchedAt,publishedAt:inj.publishedAt}:null};
}
