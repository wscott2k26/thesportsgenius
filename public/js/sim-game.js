import { api, esc, fmtTime } from './app.js';
import { fieldMarkup, updateField } from './sim-field.js?v=2';

const root = document.getElementById('game-root');
const id = new URLSearchParams(location.search).get('id');

const fmtML = (v) => v == null ? '—' : (v > 0 ? `+${v}` : `${v}`);
const fmtSpread = (s, abbr) => s == null ? '—' : (s === 0 ? 'PK' : `${abbr} ${s < 0 ? s : '+' + s}`);
const ptsClass = (p) => p >= 6 ? 'td' : p === 3 || p === 2 ? 'fg' : 'zero';

function verdictPill(play, noPlayText) {
  if (play) {
    const label = play.team
      ? `${play.team} ${play.line > 0 ? '+' + play.line : play.line}`
      : (play.line != null ? `${String(play.side).toUpperCase()} ${play.line}` : String(play.side).toUpperCase());
    return `<span class="verdict-pill play">PLAY — ${esc(label)} · sim ${Number(play.prob).toFixed(1)}%${play.edge != null ? ` · edge ${play.edge >= 0 ? '+' : ''}${Number(play.edge).toFixed(1)} pts` : ''}</span>`;
  }
  return `<span class="verdict-pill noplay">${esc(noPlayText || 'NO PLAY')}</span>`;
}

function bar(team, pct) {
  return `<div class="sim-bar-row">
    <span class="sim-bar-label">${team.logo ? `<img src="${esc(team.logo)}" alt="">` : ''}${esc(team.abbr)}</span>
    <span class="sim-bar"><i style="width:${pct}%;background:${team.color ? '#' + esc(team.color) : 'var(--gold)'}"></i></span>
    <span class="sim-bar-pct">${pct}%</span>
  </div>`;
}

function injPanel(title, list) {
  if (!list) return `<div class="card"><h3 style="margin-top:0">${esc(title)}</h3><p class="reason">No injury report available for this team and matchup. No adjustment was guessed.</p></div>`;
  if (!list.length) return `<div class="card"><h3 style="margin-top:0">${esc(title)}</h3><p class="reason">No listed players in the available report.</p></div>`;
  const rows = list.map(i => {
    const off = i.status === 'Out' || i.status === 'Injured Reserve';
    return `<div class="drive-row">
      <span class="dt"><b>${esc(i.name)}</b> <span class="meta">${esc(i.position)}${i.injury ? ' · ' + esc(i.injury) : ''}</span></span>
      <span class="inj-status ${off ? 'out' : 'q'}">${esc(i.status)}</span>
    </div>`;
  }).join('');
  return `<div class="card"><h3 style="margin-top:0">${esc(title)}</h3>${rows}</div>`;
}

function propsTable(props, e) {
  if (!props || !props.available) {
    return `<div class="card"><h2 class="sec-title" style="font-size:24px;margin-top:0">Player props projections</h2>
    <p class="reason">No usable source statistics were returned for this game's key players, so no projections are shown. We would rather show nothing than invent a stat line.</p></div>`;
  }
  const rows = props.rows.map(r => {
    const lineCell = r.line
      ? `${r.line.point} <span class="meta">(${fmtML(r.line.overPrice)} / ${fmtML(r.line.underPrice)})</span>`
      : '<span class="meta">no market line</span>';
    const probCell = r.line ? `O ${r.pOver}% · U ${r.pUnder}%` : '<span class="meta">—</span>';
    const projCell = (r.projectedAdj != null && r.projectedAdj !== r.projected)
      ? `${esc(r.projectedAdj)} <span class="meta">(model ${esc(r.projected)})</span>`
      : esc(r.projected);
    return `<tr>
      <td><b>${esc(r.player)}</b> <span class="meta">${esc(r.position)} · ${esc(r.teamAbbr || '')} · ${esc(r.source || 'ESPN')}</span><br><span class="meta">${esc(r.label)} — season ${esc(r.seasonTotal)} in ${esc(r.gamesPlayed)} games (${esc(r.perGame)}/g)</span>${r.outNote ? `<br><span class="meta">${esc(r.outNote)}</span>` : ''}</td>
      <td class="num">${projCell}</td>
      <td class="num">${lineCell}</td>
      <td class="num">${probCell}</td>
      <td>${verdictPill(r.play, r.noLine ? 'NO PLAY — no line' : 'NO PLAY')}</td>
    </tr>`;
  }).join('');
  return `<div class="card"><h2 class="sec-title" style="font-size:24px;margin-top:0">Player props projections</h2>
    <p class="sim-meta">${props.alternateStats ? `Alternate data: <a href="https://github.com/nflverse/nflverse-data" rel="noopener">nflverse</a> (CC BY 4.0), recorded season statistics before week ${esc(props.alternateStats.throughWeek+1)}; historical projections only. Current starting status is not verified.` : ""}</p><p class="reason">Projection = the player's per-game season rate, scaled by how much the sim expects his offense to score in this matchup. ${props.linesAvailable ? 'Lines are the consensus (most common) line across books via The Odds API. Verdict probabilities are deliberately conservative: they are computed from a projection blended halfway toward the market line (50% model / 50% market — the blended number is the one shown, with the raw model projection beside it), and a prop is a PLAY only if that blended probability still beats the −110 break-even (52.4%) by 3+ points.' : 'No prop lines are connected for this game, so every prop is NO PLAY by rule — a projection without a price is not a pick.'}</p>
    <table class="bet-table"><thead><tr><th>Player</th><th>Projection</th><th>Market line</th><th>Sim probability</th><th>Verdict</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

// ------------------------- play-sequence viewer -------------------------
let pbp=null,pbpIdx=0,pbpTimer=null,pbpSpeed=1;
function renderPbp(){
  const box=document.getElementById('pbp-drives');
  if(!box||!pbp)return;
  const {plays,drives}=pbp.sampled,shown=plays.slice(0,pbpIdx),last=shown.at(-1),finished=pbpIdx>=plays.length;
  const hs=last?.homeScore??0,as=last?.awayScore??0;
  const wp=shown.findLast(p=>p.wpHome!=null)?.wpHome??pbp.winProbStart;
  updateField(document,last,pbp.event,finished,drives.length,pbpSpeed);
  document.getElementById('pbp-score').textContent=pbp.event.away.abbr+' '+as+' — '+hs+' '+pbp.event.home.abbr;
  document.getElementById('pbp-wp').textContent=pbp.event.home.abbr+' win probability (last completed drive): '+(wp*100).toFixed(1)+'%';
  document.getElementById('pbp-wpbar').style.width=(wp*100).toFixed(1)+'%';
  document.getElementById('pbp-progress').textContent=pbpIdx+' / '+plays.length+' simulated plays';
  document.getElementById('pbp-step').disabled=finished;document.getElementById('pbp-drive-step').disabled=finished;
  box.innerHTML=shown.slice(-60).map((p,i)=>`<div class="drive-row ${i===Math.min(shown.length,60)-1?'current':''}"><span class="dn">#${esc(p.n)}</span><span class="dt"><b>${esc(pbp.event[p.team].abbr)}</b> — ${esc(p.text)} <span class="meta">Drive ${esc(p.drive)} · ${p.quarter===5?'OT':'Q'+esc(p.quarter)} ${esc(p.clock)}</span></span><span class="drive-pts ${ptsClass(p.points)}">+${esc(p.points)}</span><span class="ds">${esc(p.awayScore)}–${esc(p.homeScore)}</span></div>`).join('')||'<p class="reason">Press Play or Step play to watch the sampled game unfold.</p>';
  if(finished){box.innerHTML+=`<p class="reason"><b>Final (sampled): ${esc(pbp.event.away.abbr)} ${esc(pbp.sampled.finalAway)} — ${esc(pbp.sampled.finalHome)} ${esc(pbp.event.home.abbr)}</b>${pbp.sampled.overtime?' (OT)':''}. This is one synthetic game, not a prediction of the actual play sequence.</p>`;stopPbp();}
  box.scrollTop=box.scrollHeight;
}
function stopPbp(){if(pbpTimer){clearInterval(pbpTimer);pbpTimer=null;}const btn=document.getElementById('pbp-play');if(btn)btn.textContent='▶ Play';}
function startPbp(){if(pbpIdx>=pbp.sampled.plays.length){pbpIdx=0;renderPbp();}document.getElementById('pbp-play').textContent='⏸ Pause';pbpTimer=setInterval(()=>{if(pbpIdx<pbp.sampled.plays.length)pbpIdx++;renderPbp();},1000/pbpSpeed);}
function wirePbp(){
  document.getElementById('pbp-play').addEventListener('click',()=>pbpTimer?stopPbp():startPbp());
  document.getElementById('pbp-step').addEventListener('click',()=>{stopPbp();pbpIdx=Math.min(pbpIdx+1,pbp.sampled.plays.length);renderPbp();});
  document.getElementById('pbp-drive-step').addEventListener('click',()=>{stopPbp();while(pbpIdx<pbp.sampled.plays.length){if(pbp.sampled.plays[pbpIdx++].driveEnd)break;}renderPbp();});
  document.getElementById('pbp-reset').addEventListener('click',()=>{stopPbp();pbpIdx=0;renderPbp();});
  document.getElementById('pbp-speed').addEventListener('change',e=>{const running=!!pbpTimer;stopPbp();pbpSpeed=Number(e.target.value)||1;if(running)startPbp();});
}
async function loadPbp(){
  try{
    const {res,data}=await api('/api/sims/'+encodeURIComponent(id)+'/playbyplay');
    if(!res.ok||!data.event||!Array.isArray(data.sampled?.plays)||!data.sampled.plays.length)throw Error('simulation_unavailable');
    pbp=data;pbpIdx=0;stopPbp();
    const sec=document.getElementById('pbp-section');
    sec.innerHTML=`<h2 class="sec-title" style="font-size:24px;margin-top:0">Watch a simulation</h2>
      <p class="reason">${esc(pbp.note)}</p>
      <div class="proj-score" id="pbp-score"></div>
      <div class="wp-track"><i id="pbp-wpbar"></i></div><p class="sim-meta" id="pbp-wp"></p>
      ${fieldMarkup()}
      <div class="pbp-controls"><button class="btn-gold" id="pbp-play">▶ Play</button><button class="btn-ghost" id="pbp-step">Step play →</button><button class="btn-ghost" id="pbp-drive-step">Next drive</button><button class="btn-ghost" id="pbp-reset">Reset</button><label class="sim-speed">Speed <select id="pbp-speed" aria-label="Playback speed"><option value=".5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option><option value="4">4×</option></select></label></div>
      <p class="sim-meta"><span id="pbp-progress"></span> · ${esc(pbp.sampled.totalDrives)} drives · expected score ${esc(pbp.expected.away)}–${esc(pbp.expected.home)}</p><div id="pbp-drives"></div>`;
    wirePbp();renderPbp();
  }catch{document.getElementById('pbp-section').innerHTML='<p class="reason">Play-by-play sample unavailable for this game. Refresh to retry.</p>';}
}

// ------------------------------- main -------------------------------
async function load() {
  if (!id) { root.innerHTML = '<div class="card"><p class="reason">No game selected. <a href="/sims" style="color:var(--gold)">Open the Sim Lab</a>.</p></div>'; return; }
  try {
    const { res, data: d } = await api(`/api/sims/${encodeURIComponent(id)}`);
    if (!res.ok || !d.event || !d.sim) throw new Error('simulation_unavailable');
    const e = d.event, s = d.sim, m = d.market;
    const r = d.ratings;
    document.title = `${e.away.name} at ${e.home.name} — Sim | The Sports Genius`;
    const adjNote = (side) => {
      const adj = d.injuries && d.injuries.adjustments && d.injuries.adjustments[side];
      if (!adj || !adj.applied || !adj.applied.length) return '';
      const team = side === 'home' ? e.home : e.away;
      const rr = side === 'home' ? r.home : r.away;
      return `<p class="sim-meta"><b>${esc(team.abbr)} injury adjustment:</b> offense ${rr.offPpg} → ${rr.adjustedOffPpg} pts/game (×${adj.factor}) — ${adj.applied.map(a => esc(a.rule)).join('; ')}.</p>`;
    };
    root.innerHTML = `
    <section class="hero" style="padding:26px 0 6px">
      <h1 class="display" style="font-size:clamp(30px,5vw,52px)">${esc(e.away.name)} at ${esc(e.home.name)}</h1>
      <p class="sub">${esc(fmtTime(e.date))}${e.week ? ` · Week ${esc(e.week)}` : ''}${e.venue ? ` · ${esc(e.venue)}` : ''}${e.broadcasts && e.broadcasts.length ? ` · ${esc(e.broadcasts.join(', '))}` : ''}${e.source === 'odds_api_schedule' ? ' · Alternate schedule snapshot' : ''}</p>
    </section>

    <div class="card">
      <h2 class="sec-title" style="font-size:24px;margin-top:0">10,000-game simulation</h2>
      ${bar(e.away, s.pAwayWin)}
      ${bar(e.home, s.pHomeWin)}
      <p class="proj-score">Projected: ${esc(e.away.abbr)} ${s.awayScoreMean} — ${s.homeScoreMean} ${esc(e.home.abbr)}</p>
      <p class="reason">Mean score ${s.awayScoreMean}–${s.homeScoreMean} · median ${s.awayScoreMedian}–${s.homeScoreMedian} · margin (home) median ${s.marginMedian > 0 ? '+' : ''}${s.marginMedian}, 25th–75th percentile ${s.marginP25} to ${s.marginP75}, 10th–90th ${s.marginP10} to ${s.marginP90}.${s.pTie > 0.1 ? ` Regulation ties: ${s.pTie}%.` : ''}</p>
      <p class="sim-meta">Expected points from season ratings: ${esc(e.away.abbr)} ${d.expected.away} (scores ${r.away.offPpg}/g, allows ${r.away.defPag}/g) · ${esc(e.home.abbr)} ${d.expected.home} (scores ${r.home.adjustedOffPpg !== r.home.offPpg ? r.home.adjustedOffPpg + ' adj. from ' + r.home.offPpg : r.home.offPpg}/g, allows ${r.home.defPag}/g) · league avg ${r.leaguePpg}/g · +1.3 home field.</p>
      ${adjNote('away')}${adjNote('home')}
    </div>

    <div class="card" style="margin-top:16px" id="pbp-section"><p class="reason">Loading the sampled game…</p></div>

    <div class="card" style="margin-top:16px">
      <h2 class="sec-title" style="font-size:24px;margin-top:0">Sim vs the market</h2>
      ${m.available ? `<p class="reason">Consensus across ${esc(m.books)} books (median line). Moneyline: ${esc(e.away.abbr)} ${fmtML(m.moneyline ? m.moneyline.away : null)} · ${esc(e.home.abbr)} ${fmtML(m.moneyline ? m.moneyline.home : null)}${s.marketImpliedHomeWp != null ? ` — the market prices ${esc(e.home.abbr)} at ${s.marketImpliedHomeWp}% to win; the sim says ${s.pHomeWin}% (edge ${s.mlEdgeHome >= 0 ? '+' : ''}${s.mlEdgeHome} pts)` : ''}.</p>
      <table class="bet-table"><thead><tr><th>Market</th><th>Line</th><th>Sim cover / over %</th><th>Best edge vs −110</th><th>Verdict</th></tr></thead><tbody>
        <tr><td>Spread</td><td class="num">${fmtSpread(m.spread, e.home.abbr)}</td><td class="num">${s.pHomeCover != null ? `${esc(e.home.abbr)} covers ${s.pHomeCover}% · ${esc(e.away.abbr)} covers ${s.pAwayCover}%` : '—'}</td><td class="num">${s.atsEdgeBest != null ? `${s.atsEdgeBest >= 0 ? '+' : ''}${s.atsEdgeBest} pts` : '—'}</td><td>${verdictPill(s.atsPlay, m.spread == null ? 'NO PLAY — no line' : 'NO PLAY')}</td></tr>
        <tr><td>Total</td><td class="num">${m.total != null ? m.total : '—'}</td><td class="num">${s.pOver != null ? `Over ${s.pOver}% · Under ${s.pUnder}%` : '—'}</td><td class="num">${s.totalEdgeBest != null ? `${s.totalEdgeBest >= 0 ? '+' : ''}${s.totalEdgeBest} pts` : '—'}</td><td>${verdictPill(s.totalPlay, m.total == null ? 'NO PLAY — no line' : 'NO PLAY')}</td></tr>
      </tbody></table>
      <p class="reason">A PLAY needs the sim's probability to beat the −110 break-even (52.38%) by at least 3 points. Anything less is priced in — NO PLAY, and the ledger never counts it.</p>`
      : `<p class="reason">Current market comparison is unavailable because the required data is missing or stale. The model estimates above remain illustrative, not current betting recommendations.</p>`}
    </div>



    <div style="margin-top:16px">${propsTable(d.props, e)}</div>

    <h2 class="sec-title" style="margin-top:26px">Injury report <span class="meta" style="font-family:var(--sans);font-size:13px">— ${esc(d.injuries?.source || 'ESPN')}, ${d.injuries && d.injuries.available ? 'updated ' + esc(String(d.injuries.reportUpdatedAt || d.injuries.fetchedAt || '').slice(0, 16).replace('T', ' ')) + ' UTC' : 'unavailable'}</span></h2>
    ${d.injuries?.displayOnly ? `<p class="sim-meta">Alternate <a href="https://github.com/nflverse/nflverse-data" rel="noopener">nflverse</a> report for week ${esc(d.injuries.week)} (CC BY 4.0). Historical report snapshot; not a real-time status guarantee. Display only — no automatic model adjustment.</p>` : ''}
    <div class="grid">
      ${injPanel(e.away.name, d.injuries && d.injuries.available && d.injuries.reported?.away !== false ? d.injuries.away : null)}
      ${injPanel(e.home.name, d.injuries && d.injuries.available && d.injuries.reported?.home !== false ? d.injuries.home : null)}
    </div>

    <div class="card" style="margin-top:16px">
      <h3 style="margin-top:0">How Josie's sim works</h3>
      <p class="sim-meta">Drive-by-drive Monte Carlo: each team gets ~12 drives; every drive's outcome (punt/turnover, field goal, touchdown…) is drawn from the league's real drive distribution, scaled so the team's expected points match its season scoring rate against this opponent's defense, plus 1.3 points of home field. 10,000 games per matchup. Ratings come from ESPN season points for/against${d.ratingsMeta && d.ratingsMeta.stale ? ' (bundled snapshot — the live feed was unreachable)' : ''}.<br><br>
      <b>Injury rule (conservative, offense only):</b> a starting QB listed Out or on Injured Reserve cuts his team's expected scoring by 8% (×0.92); the team's #1 rusher or #1 receiver (by ESPN season leaders) Out/IR cuts it 2% each (×0.98, max two); the combined factor never goes below ×0.85. Questionable/Doubtful players are shown but never priced — too uncertain. Defensive injuries are listed but not adjusted in v1: pricing them off a headline would be guesswork.<br><br>
      Confidence is the raw simulated probability — never inflated. A pick is only a PLAY when the sim beats the −110 break-even (52.38%) by 3+ points; otherwise it's NO PLAY and never enters the public record. ${esc(d.disclaimer || '')}</p>
    </div>`;
    loadPbp();
  } catch (err) {
    root.innerHTML = '<div class="card"><p class="reason">Could not load this game\'s sim. <a href="/sims" style="color:var(--gold)">Back to the Sim Lab</a>.</p></div>';
  }
}
load();
