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
page.on('console', (m) => console.log('[console]', m.type(), m.text().slice(0, 300)));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('reflow'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
await page.reload({ waitUntil: 'networkidle0' });
await page.evaluate(async (d) => {
  const db = await import('/db.js');
  const now = Date.now();
  await db.putBook({ id: d.id, addedAt: now, updatedAt: now, cover: null, doc: d });
}, doc);
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card', { timeout: 10000 });
const result = await page.evaluate(async () => {
  const out = [];
  const t0 = performance.now();
  const pick = () => {
    const st = window.__reflowDebug?.state;
    const stage = document.querySelector('#reader-stage');
    const pager = document.querySelector('#reader-pager');
    const bar = document.querySelector('#reader-bar');
    const vp = document.querySelector('#reader-viewport');
    const view = document.querySelector('#reader-view');
    const ind = document.querySelector('#page-indicator');
    return {
      ms: Math.round(performance.now() - t0),
      sw: st?.pageWidth || 0,
      sh: st?.pageHeight || 0,
      busy: st ? st.paginationBusy : null,
      mode: st ? st.paginateMode : null,
      ready: st ? st.readyChunks : 0,
      chunks: st ? st.chunks.length : 0,
      stageH: +stage.getBoundingClientRect().height.toFixed(2),
      stageW: +stage.getBoundingClientRect().width.toFixed(2),
      pagerH: +pager.getBoundingClientRect().height.toFixed(2),
      barH: +bar.getBoundingClientRect().height.toFixed(2),
      vpH: +vp.getBoundingClientRect().height.toFixed(2),
      viewH: +view.getBoundingClientRect().height.toFixed(2),
      innerH: window.innerHeight,
      ind: ind.textContent,
      hint: document.querySelector('#page-hint').textContent,
    };
  };
  document.querySelector('#shelf-list .book-cover-btn').click();
  let last = '';
  let stop = false;
  const tick = () => {
    const p = pick();
    const key = JSON.stringify([p.sw, p.sh, p.busy, p.mode, p.ready, p.stageH, p.stageW, p.pagerH, p.barH, p.vpH, p.viewH, p.innerH, p.chunks]);
    if (key !== last) { out.push(p); last = key; }
    if (!stop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  await new Promise((r) => setTimeout(r, 3500));
  stop = true;
  return out;
});
for (const s of result) console.log(JSON.stringify(s));
await browser.close();
