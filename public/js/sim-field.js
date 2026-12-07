// Schematic drive visualization. No yards, downs or play locations are inferred.
export function fieldState(drive, event, finished = false) {
  const team = drive?.team === 'home' ? event.home : event.away;
  const points = Number(drive?.points || 0);
  const outcome = !drive ? 'Ready for kickoff' : points >= 6 ? 'Touchdown' : points === 3 ? 'Field goal' : points === 2 ? 'Safety' : 'Scoreless drive';
  return { possession: finished ? 'Final' : team.abbr, outcome, quarter: drive?.quarter === 5 ? 'OT' : 'Q' + (drive?.quarter || 1), clock: drive?.clock || '15:00', direction: drive?.team === 'home' ? 'left' : 'right', scoring: points > 0, finished };
}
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
    </svg><div class="field-ball" id="field-ball" aria-hidden="true">🏈</div><div class="field-result" id="field-result" aria-live="polite">Ready for kickoff</div></div>
    <div class="sim-field-foot"><span id="field-drive">Drive 0</span><span>Illustrative drive animation · not exact field position</span></div>
    </div>`;
}
export function updateField(root, drive, event, finished, count) {
  const state = fieldState(drive,event,finished);
  const el = id => root.querySelector('#'+id);
  if(!el('sim-field-shell')) return;
  el('field-home').textContent=event.home.abbr;
  el('field-away').textContent=event.away.abbr;
  el('field-possession').textContent=finished?'FINAL':state.possession+' · possession';
  el('field-clock').textContent=state.quarter+' · '+state.clock;
  el('field-result').textContent=state.outcome;
  el('field-drive').textContent='Drive '+(drive?.n||0)+' / '+count;
  const ball=el('field-ball');
  ball.classList.remove('drive-left','drive-right','field-scoring');
  if(drive){void ball.offsetWidth;ball.classList.add('drive-'+state.direction);if(state.scoring)ball.classList.add('field-scoring');}
}
