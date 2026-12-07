export function fieldMarkup() {
  const lines = Array.from({length:9},(_,i)=>10+(i+1)*8).map(x=>`<line x1="${x}" y1="0" x2="${x}" y2="48" stroke="white" stroke-opacity=".65" stroke-width=".32"/>`).join('');
  const numbers = [10,20,30,40,50,40,30,20,10].map((n,i)=>`<text x="${18+i*8}" y="8" class="field-number">${n}</text><text x="${18+i*8}" y="43" class="field-number">${n}</text>`).join('');
  return `<div class="sim-field-shell" id="sim-field-shell">
    <div class="sim-field-head"><span id="field-possession">Possession</span><span id="field-clock">Q1 · 15:00</span></div>
    <div class="sim-field-graphic"><svg viewBox="0 0 100 48" role="img" aria-label="Illustrative American football field">
      <rect width="100" height="48" fill="#23613c"/>
      <path d="M10 0h8v48h-8z M26 0h8v48h-8z M42 0h8v48h-8z M58 0h8v48h-8z M74 0h8v48h-8z M90 0h10v48h-10z" fill="#2c7547"/>
      <rect width="10" height="48" fill="#24384f"/><rect x="90" width="10" height="48" fill="#51363a"/>
      <path d="M10 0v48M90 0v48M0 0h100v48H0z" stroke="white" stroke-width=".5" fill="none"/>
      ${lines}${numbers}
      <path d="M10 19h80M10 29h80" stroke="#fff" stroke-dasharray=".6 1.4" stroke-width=".35" opacity=".7"/>
      <text id="field-away" x="5" y="24" transform="rotate(-90 5 24)" class="field-endzone">AWAY</text>
      <text id="field-home" x="95" y="24" transform="rotate(90 95 24)" class="field-endzone">HOME</text>
      <circle cx="50" cy="24" r="4" fill="none" stroke="#fff" stroke-opacity=".7" stroke-width=".4"/>
    </svg><div id="field-los" class="field-line los" aria-hidden="true"></div><div id="field-first" class="field-line first" aria-hidden="true"></div><div class="field-ball" id="field-ball" aria-hidden="true">🏈</div><div class="field-result" id="field-result" aria-live="polite">Ready for kickoff</div></div>
    <div class="sim-field-foot"><span id="field-drive">Drive 0</span><span id="field-down">1st &amp; 10</span><span id="field-yard">Own 25</span><span>Synthetic play sequence · not live tracking</span></div>
    </div>`;
}

export function yardX(yard,team){const y=Math.max(0,Math.min(100,Number(yard)||0));return team==='home'?90-y*.8:10+y*.8;}
export function yardLabel(y){return y===100?'End zone':y===0?'Own goal line':y===50?'50-yard line':y<50?'Own '+y:'Opp '+(100-y);}
export function updateField(root,play,event,finished,count,speed=1){
  const el=id=>root.querySelector('#'+id);
  if(!el('sim-field-shell'))return;
  const team=play?.team||'away',from=play?.fromYardline??25,to=play?.toYardline??25;
  el('field-home').textContent=event.home.abbr;el('field-away').textContent=event.away.abbr;
  el('field-possession').textContent=finished?'FINAL':event[team].abbr+' · possession '+(team==='home'?'←':'→');
  el('field-clock').textContent=(play?.quarter===5?'OT':'Q'+(play?.quarter||1))+' · '+(play?.clock||'15:00');
  el('field-result').textContent=play?.text||'Ready for kickoff';
  el('field-drive').textContent='Drive '+(play?.drive||0)+' / '+count;
  el('field-down').textContent=play?.kind==='conversion'?'Try':play?(['','1st','2nd','3rd','4th'][play.down]||'Down')+' & '+(play.distance===100-from?'Goal':play.distance):'1st & 10';
  el('field-yard').textContent=yardLabel(to);
  const ball=el('field-ball'),los=el('field-los'),first=el('field-first');
  los.style.left=yardX(from,team)+'%';first.style.left=yardX(play?.firstDownYardline??35,team)+'%';
  los.hidden=first.hidden=finished||play?.kind==='conversion';
  ball.classList.toggle('field-scoring',!!play?.points);
  ball.style.transition='none';ball.style.left=yardX(from,team)+'%';
  ball.style.top=play?.kind==='pass'?'43%':play?.kind==='run'?'55%':'50%';
  void ball.offsetWidth;
  const reduced=typeof matchMedia==='function'&&matchMedia('(prefers-reduced-motion: reduce)').matches;
  ball.style.transition=reduced?'none':'left '+Math.min(650,550/speed)+'ms cubic-bezier(.2,.8,.3,1), top 180ms ease';
  ball.style.left=yardX(to,team)+'%';ball.dataset.yardline=String(to);
}
