// Self-check of the test page: pretend people, whose true shape is known, are
// shown to its camera. Needs lab.bin and map.json from run.sh.
//   node scripts/avatar-likeness/check-page.mjs [folder for screenshots]
/* global window, document, Image */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const HERE = path.dirname(fileURLToPath(import.meta.url)), CACHE = path.join(HERE, '../../node_modules/.cache/gnm/likeness');
const shots = process.argv[2] || CACHE;
// [who, id, conditions]. 5000 is one person in two conditions, never calibrated on.
const PEOPLE = [['me', 5000, 'wide'], ['me', 5000, 'train'], ['other', 3, 'alien'], ['third', 5, 'test']];
const VIEWS = [[0, 0], [20, 0], [-20, 0], [35, 0], [-35, 0]].flatMap((v) => Array(9).fill(v.join(','))).join(';');
const run = (args, env) => new Promise((ok, no) => {
  const p = spawn('node', args, { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
  p.on('exit', (c) => (c ? no(new Error(args + ' exit ' + c)) : ok()));
});
await Promise.all(PEOPLE.map(([, id, mode]) => run([path.join(HERE, 'render.mjs'), `${CACHE}/page-${mode}.ndjson`, id, 1, mode, 1], { VIEWS })));

const PORT = 8177;
const server = spawn('node', [path.join(HERE, 'test-page.mjs')], { env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((r) => server.stdout.once('data', r));
const b = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
let bad = 0;
const check = (ok, what) => { console.log(ok ? '✓' : '✗', what); if (!ok) bad++; };
try {
  const page = await b.newPage({ viewport: { width: 1100, height: 1000 } });
  const outside = [];
  // Answers, not attempts: MediaPipe tries to log its usage to Google, and the page's policy stops it.
  page.on('response', (r) => { if (!/^(http:\/\/localhost:8177\/|data:|blob:)/.test(r.url())) outside.push(r.url()); });
  page.on('pageerror', (e) => { bad++; console.log('✗ page error', e.message); });
  page.on('console', (m) => { if (/Content Security/.test(m.text())) console.log('  blocked:', m.text().slice(0, 160)); });
  await page.goto(`http://localhost:${PORT}/`);
  await page.click('#start');
  await page.waitForSelector('#scanner:not([hidden])', { timeout: 60000 });
  await page.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 480;
    const x = c.getContext('2d');
    window.show = async (list) => {
      const im = await Promise.all(list.map(async (d) => { const i = new Image(); i.src = d; await i.decode(); return i; }));
      window.clearInterval(window.film);
      let k = 0;
      window.film = window.setInterval(() => x.drawImage(im[k++ % im.length], 0, 0), 60);
    };
    const v = document.getElementById('video');
    v.srcObject.getTracks().forEach((t) => t.stop());
    v.srcObject = c.captureStream(30);
    v.autoplay = true;   // play() would wait for the first picture
  });
  const truth = [];
  for (const [n, [who, id, mode]] of PEOPLE.entries()) {
    const f = `${CACHE}/page-${mode}.ndjson`;
    truth.push(JSON.parse(fs.readFileSync(f, 'utf8')).z.slice(0, 32));
    await page.evaluate((l) => window.show(l), VIEWS.split(';').map((_, k) => 'data:image/jpeg;base64,' + fs.readFileSync(`${f}.${id}.${k}.jpg`, 'base64')));
    await page.selectOption('#who', who);
    await page.click('#scan');
    if (n === 0) { await page.waitForTimeout(700); await page.screenshot({ path: `${shots}/page-scan.png` }); }
    await page.waitForFunction((k) => window.faceTest.scans.length === k && window.faceTest.heads.length === 6, n + 1, { timeout: 90000 });
    if (n === 0) await page.screenshot({ path: `${shots}/page-lineup.png`, fullPage: true });
    if (n === 3) await page.click('#skip');
    else await page.locator('#lineupHeads figure').nth(await page.evaluate((k) => window.faceTest.scans[k].place, n)).click();
    await page.waitForFunction((k) => window.faceTest.heads.length === k, n + 2);
  }
  await page.screenshot({ path: `${shots}/page-results.png`, fullPage: true });
  const e = await page.evaluate((t) => window.faceTest.scans.map((s, i) => ['sharp', 'steady'].map((m) => +window.faceTest.mm(s.z[m], t[i]).toFixed(2)).concat(+window.faceTest.mm(t[i].map(() => 0), t[i]).toFixed(2))), truth);
  PEOPLE.forEach(([, id, mode], i) => console.log(`  ${mode} ${id}: sharp ${e[i][0]} mm, steady ${e[i][1]}, average face ${e[i][2]}`));
  check(e[0][0] < e[0][2] && e[3][0] < e[3][2], 'in known conditions the fit beats the average face');
  console.log(await page.textContent('#report'));
  await page.selectOption('#method', 'steady');
  await page.waitForFunction(() => window.faceTest.heads.length === 5);
  await page.click('#forget');
  check(await page.evaluate(() => window.faceTest.scans.length === 0 && window.faceTest.heads.length === 0 && document.getElementById('results').hidden), 'forget everything');
  check(await page.evaluate(() => window.localStorage.length + window.sessionStorage.length === 0 && !document.cookie), 'nothing stored');
  check(outside.length === 0, 'nothing outside this computer was reached ' + outside.join(' '));
  check(await page.evaluate(() => window.fetch('https://example.com/').then(() => false, () => true)), 'the browser refuses to send elsewhere');
} finally { await b.close(); server.kill(); }
process.exit(bad ? 1 : 0);
