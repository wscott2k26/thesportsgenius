// Browser QA runs only against an ephemeral local server/database in CI.
// This never uses Railway/Stripe keys or creates production customer records.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import app from '../src/app.js';
import { sampleGame } from '../src/sim/engine.js';
import { expandSampledGame } from '../src/sim/play-sequence.js';

assert.equal(process.env.DB_PATH, ':memory:', 'browser smoke requires an in-memory DB');
const server = await new Promise(resolve => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext();
  const page = await context.newPage();
  const suffix = randomUUID().slice(0, 12);
  const email = 'sg-browser-' + suffix + '@example.test';
  const password = 'local-qa-' + suffix + '-safe!';
  console.log('Browser smoke: open homepage');
  const response = await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  assert.equal(response.status(), 200);
  await page.locator('#nav-auth').getByText('Join free').waitFor({timeout:15000});
  await page.locator('#nav-auth').getByText('Join free').click();
  await page.locator('#auth-modal form[data-form="register"] input[name="email"]').fill(email);
  await page.locator('#auth-modal form[data-form="register"] input[name="password"]').fill(password);
  await page.locator('#auth-modal form[data-form="register"] button').click();
  await page.locator('#nav-auth').getByRole('button', {name:'Sign out'}).waitFor({timeout:15000});
  const me = await context.request.get(base + '/api/auth/me');
  assert.equal(me.status(), 200, 'new browser session must be signed in');
  assert.equal((await me.json()).user.email, email);
  const cookie = (await context.cookies()).find(c => c.name === 'sg_token');
  assert.ok(cookie?.httpOnly, 'session cookie is HttpOnly');
  assert.equal(cookie?.sameSite, 'Lax');
  console.log('Browser smoke: registration, cookie and user session passed');

  await page.locator('#nav-auth').getByRole('button', {name:'Sign out'}).click();
  await page.locator('#nav-auth').getByText('Join free').waitFor({timeout:15000});
  assert.equal((await context.request.get(base + '/api/auth/me')).status(), 401);
  console.log('Browser smoke: logout invalidation passed');

  await page.locator('#nav-auth').getByText('Sign in').click();
  await page.locator('#auth-modal form[data-form="login"] input[name="email"]').fill(email);
  await page.locator('#auth-modal form[data-form="login"] input[name="password"]').fill(password);
  await page.locator('#auth-modal form[data-form="login"] button').click();
  await page.locator('#nav-auth').getByRole('button', {name:'Sign out'}).waitFor({timeout:15000});
  assert.equal((await context.request.get(base + '/api/auth/me')).status(), 200);
  console.log('Browser smoke: login passed');
  const mobile=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
  const simPage=await mobile.newPage();
  const event={id:'qa-playback',home:{abbr:'SEA',name:'Seattle'},away:{abbr:'DAL',name:'Dallas'},date:'2026-12-08T01:00:00Z'};
  const sampled=sampleGame(24,20,1234);
  const plays=expandSampledGame(sampled,1234);
  await simPage.route('**/api/sims/qa-playback/playbyplay',r=>r.fulfill({json:{event,sampled:{...sampled,plays},expected:{home:24,away:20},winProbStart:.6,note:'Synthetic test game'}}));
  await simPage.route('**/api/sims/qa-playback',r=>r.fulfill({json:{event,sim:{pHomeWin:60,pAwayWin:40,homeScoreMean:24,awayScoreMean:20},market:{available:false},ratings:{home:{offPpg:24,defPag:20,adjustedOffPpg:24},away:{offPpg:20,defPag:24},leaguePpg:23},expected:{home:24,away:20},injuries:{available:false},props:{available:false}}}));
  await simPage.goto(base+'/sim-game?id=qa-playback',{waitUntil:'domcontentloaded'});
  await simPage.locator('#field-ball').waitFor({timeout:15000});
  const coords=new Set();
  for(let i=0;i<12;i++){await simPage.locator('#pbp-step').click();coords.add(await simPage.locator('#field-ball').getAttribute('data-yardline'));}
  assert.ok(coords.size>3,'ball must visit multiple yardlines');
  await simPage.locator('#pbp-reset').click();assert.match(await simPage.locator('#pbp-progress').textContent(),/^0 \/ /);
  await simPage.locator('#pbp-drive-step').click();assert.equal(await simPage.locator('#field-drive').textContent(),'Drive 1 / '+sampled.totalDrives);
  await simPage.locator('#pbp-speed').selectOption('4');await simPage.locator('#pbp-play').click();await simPage.waitForTimeout(800);await simPage.locator('#pbp-play').click();
  assert.ok(Number((await simPage.locator('#pbp-progress').textContent()).split(' / ')[0])>plays.findIndex(p=>p.driveEnd)+1);
  await mobile.close();console.log('Browser smoke: mobile play sequence and controls passed');
} finally {
  if (browser) await browser.close();
  await new Promise((resolve,reject) => server.close(error=>error?reject(error):resolve()));
}
