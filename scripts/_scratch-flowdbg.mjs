import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const doc = JSON.parse(await readFile('data/docs/dc6fe883-11a5-4692-bd64-d0fa0c080dab.json', 'utf8'));
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 60000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('console', (m) => console.log('[console]', m.type(), m.text().slice(0, 200)));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
const cdp = await page.createCDPSession();
const state = () => page.evaluate(() => { const st = window.__reflowDebug.state; return { view: document.body.dataset.view, busy: st.paginationBusy, ready: st.readyChunks, chunks: st.chunks.length, ind: document.querySelector('#page-indicator').textContent, first: document.querySelector('#reader-flow')?.firstElementChild?.textContent?.slice(0, 25) }; });
const idb = () => page.evaluate(async (id) => { const db = await import('/db.js'); const p = await db.getPagination(id); return p ? Object.keys(p) : null; }, doc.id);

await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(async (d) => { localStorage.removeItem('reflow.settings.v1'); const db = await import('/db.js'); await db.clearBooks(); await db.putBook({ id: d.id, addedAt: Date.now(), updatedAt: Date.now(), cover: null, doc: d }); }, doc);
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card');
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
await page.evaluate(() => document.querySelector('#shelf-list .book-card .book-cover-btn').click());
await page.waitForFunction(() => false, { timeout: 10 }).catch(() => {});
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 200));
  const s = await state();
  if (i % 3 === 0 || !s.busy) console.log('passo1 t+' + (i + 1) * 200, JSON.stringify(s));
  if (!s.busy && s.chunks > 0) break;
}
console.log('IDB após passo 1:', JSON.stringify(await idb()));

console.log('--- passo 2: goto + clearBooks + putBook + reload ---');
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
console.log('após goto:', JSON.stringify(await state()));
await page.evaluate(async (d) => {
  localStorage.removeItem('reflow.settings.v1');
  const db = await import('/db.js');
  await db.clearBooks();
  console.log('clearBooks ok; pagination agora:', JSON.stringify(await db.getPagination(d.id)));
  await db.putBook({ id: d.id, addedAt: Date.now(), updatedAt: Date.now(), cover: null, doc: d });
}, doc);
console.log('IDB após clear+put:', JSON.stringify(await idb()));
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card');
console.log('após reload, view:', await page.evaluate(() => document.body.dataset.view), 'IDB:', JSON.stringify(await idb()));
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
await page.evaluate(() => {
  window.__ev = [];
  const t0 = performance.now();
  let stop = false;
  const tick = () => {
    const st = window.__reflowDebug?.state;
    if (st) window.__ev.push({ ms: Math.round(performance.now() - t0), view: document.body.dataset.view, busy: st.paginationBusy, ready: st.readyChunks, chunks: st.chunks.length, ind: document.querySelector('#page-indicator').textContent });
    if (!stop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__stopEv = () => { stop = true; };
});
await page.click('#shelf-list .book-card .book-cover-btn');
await new Promise((r) => setTimeout(r, 4000));
const ev = await page.evaluate(() => { window.__stopEv(); return window.__ev; });
for (const x of ev.filter((x, i) => i === 0 || x.ind !== ev[i - 1].ind || x.busy !== ev[i - 1].busy || x.chunks !== ev[i - 1].chunks).slice(0, 25)) console.log('   ', JSON.stringify(x));
await browser.close();
