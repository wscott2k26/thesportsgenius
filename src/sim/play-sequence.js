// Deterministic synthetic play sequences, conditioned on existing sampled drive outcomes.
// These are illustrative plays, NOT play-level forecasts, player tracking, or live data.
// A separate PRNG preserves every aggregate simulation and sampled drive result.
import { mulberry32 } from './engine.js';
const clamp=(n,l,h)=>Math.max(l,Math.min(h,n));
const other=t=>t==='home'?'away':'home';
const rand=(rng,a,b)=>a+Math.floor(rng()*(b-a+1));
function elapsed(d){
  if(d.quarter===5)return 3600;
  const [m,s]=String(d.clock).split(':').map(Number);
  return clamp((d.quarter-1)*900+900-(m*60+s),0,3600);
}
function clockAt(t){
  const q=Math.min(4,Math.floor(t/900)+1);
  const left=Math.max(0,q*900-Math.floor(t));
  return {quarter:q,clock:Math.floor(left/60)+':'+String(left%60).padStart(2,'0')};
}
export function expandSampledGame(sampled,seed){
  const rng=mulberry32((seed^0x71eaf928)>>>0);
  const plays=[];let home=0,away=0,prevEnd=0,nextStart=25,prevTeam=null;
  for(const d of sampled.drives){
    const safety=d.points===2,team=safety?other(d.team):d.team;
    const halfReset=prevEnd<1800&&elapsed(d)>=1800&&prevEnd>=1650;
    let y=safety?rand(rng,1,5):clamp(prevTeam&&prevTeam!==team&&!halfReset?nextStart:rand(rng,20,35),1,98);
    const start=y,frames=[];let down=1,toGo=Math.min(10,100-y);
    const emit=(kind,end,label,points=0,scoringTeam=team,terminal=false)=>{
      const from=y,yds=end-from;
      if(points){if(scoringTeam==='home')home+=points;else away+=points;}
      frames.push({drive:d.n,team,kind,text:label,fromYardline:from,toYardline:end,yards:yds,down,distance:toGo,firstDownYardline:Math.min(100,from+toGo),points,scoringTeam,homeScore:home,awayScore:away,driveEnd:terminal});
      y=end;
    };
    const normal=g=>{
      const gain=clamp(g,1-y,99-y);
      const kind=gain===0&&rng()<.7?'incomplete':rng()<.48?'run':'pass';
      const label=kind==='incomplete'?'Incomplete pass':(kind==='run'?'Rush':'Pass')+(gain===0?' — no gain':gain<0?' — loss of '+(-gain)+' yd':' — gain of '+gain+' yd');
      const first=gain>=toGo;
      emit(kind,y+gain,label+(first?' · FIRST DOWN':''));
      if(first){down=1;toGo=Math.min(10,100-y);}else{down++;toGo=Math.min(100-y,toGo-gain);}
    };
    // Advance toward a conditioned goal; every fourth down either converts
    // or ends the drive. Progress on conversion bounds the number of plays.
    const advance=target=>{
      let iterations=0;
      while(y<target&&iterations++<45){
        let need=target-y;
        let g=down>=4?Math.min(need,toGo):Math.min(need,rand(rng,-3,16));
        // Don't leave a drive at an impossible fifth down.
        if(down===4&&g<toGo)break;
        normal(g);
      }
    };
    const text=String(d.text||'').toLowerCase();
    if(safety){
      emit('safety',0,'Safety — defense scores 2',2,d.team,true);
      nextStart=rand(rng,25,40);
    }else if(d.points>=6){
      advance(rand(rng,82,97));
      emit('touchdown',100,'TOUCHDOWN — '+(100-y)+' yd '+(rng()<.5?'rush':'pass'),6,team,false);
      const extra=d.points-6;
      emit('conversion',100,extra===2?'Two-point conversion GOOD':extra===1?'Extra point GOOD':'Extra point MISSED',extra,team,true);
      nextStart=rand(rng,25,35);
    }else if(d.points===3){
      advance(Math.max(y,rand(rng,62,85)));
      emit('field_goal',y,(117-y)+' yd field goal — GOOD',3,team,true);
      nextStart=rand(rng,25,35);
    }else if(text.includes('three-and-out')){
      normal(rand(rng,-2,3));normal(rand(rng,-2,3));normal(rand(rng,-2,3));
      const end=Math.min(100,y+rand(rng,35,53));emit('punt',end,'Punt — '+(end-y)+' yd',0,team,true);
      nextStart=end===100?20:clamp(100-end+rand(rng,0,8),1,98);
    }else{
      let target=Math.max(y,rand(rng,24,78));
      if(text.includes('field goal'))target=Math.max(y,rand(rng,62,84));
      advance(target);
      if(text.includes('interception')){emit('interception',Math.min(99,y+rand(rng,0,16)),'INTERCEPTION — possession changes',0,team,true);nextStart=clamp(100-y+rand(rng,0,12),1,98);}
      else if(text.includes('fumble')){emit('fumble',Math.min(99,y+rand(rng,0,4)),'FUMBLE LOST — possession changes',0,team,true);nextStart=clamp(100-y,1,98);}
      else if(text.includes('downs')){while(down<4)normal(0);emit('turnover',y,'Fourth down — turnover on downs',0,team,true);nextStart=clamp(100-y,1,98);}
      else if(text.includes('field goal')){while(down<4)normal(0);emit('missed_fg',y,(117-y)+' yd field goal — MISSED',0,team,true);nextStart=clamp(100-y+7,20,98);}
      else{while(down<4)normal(0);const end=Math.min(100,y+rand(rng,35,53));emit('punt',end,'Punt — '+(end-y)+' yd',0,team,true);nextStart=end===100?20:clamp(100-end+rand(rng,0,8),1,98);}
    }
    const end=elapsed(d);
    frames.forEach((p,i)=>{
      const time=d.quarter===5?{quarter:5,clock:'—'}:clockAt(prevEnd+(end-prevEnd)*(i+1)/frames.length);
      plays.push({...p,...time,n:plays.length+1,drivePlay:i+1,driveStartYardline:start,wpHome:p.driveEnd?d.wpHome:null});
    });
    if(home!==d.homeScore||away!==d.awayScore)throw Error('play_score_mismatch');
    prevEnd=end;prevTeam=team;
  }
  return plays;
}
