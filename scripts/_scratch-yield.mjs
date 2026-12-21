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
console.log('scheduler:', await page.evaluate(() => ({
  hasScheduler: typeof scheduler,
  hasYield: typeof scheduler !== 'undefined' && typeof scheduler.yield,
  ua: navigator.userAgent,
})));
// Tempo de yields em sequência
console.log('yields:', await page.evaluate(async () => {
  const out = {};
  let t = performance.now();
  for (let i = 0; i < 50; i++) await scheduler.yield();
  out.scheduler50 = +(performance.now() - t).toFixed(1);
  t = performance.now();
  const ch = new MessageChannel();
  for (let i = 0; i < 50; i++) await new Promise((r) => { ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });
  out.messageChannel50 = +(performance.now() - t).toFixed(1);
  // com rAF contínuo?
  let stop = false;
  const loop = () => { if (!stop) requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  t = performance.now();
  for (let i = 0; i < 50; i++) await scheduler.yield();
  out.scheduler50WithRaf = +(performance.now() - t).toFixed(1);
  t = performance.now();
  for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0));
  out.timeout50WithRaf = +(performance.now() - t).toFixed(1);
  stop = true;
  return out;
}));

// abre o livro e inspeciona o estado
await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('reflow'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
await page.reload({ waitUntil: 'networkidle0' });
await page.evaluate(async (d) => {
  const db = await import('/db.js');
  const now = Date.now();
  await db.putBook({ id: d.id, addedAt: now, updatedAt: now, cover: null, doc: d });
}, doc);
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card', { timeout: 10000 });
await page.click('#shelf-list .book-cover-btn');
await new Promise((r) => setTimeout(r, 300));
let s = await page.evaluate(() => {
  const st = window.__reflowDebug.state;
  return {
    busy: st.paginationBusy, mode: st.paginateMode, page: st.page, pageCount: st.pageCount,
    readyChunks: st.readyChunks, readyPages: st.readyPages, measuredChunks: st.measuredChunks,
    chunks: st.chunks.length, ind: document.querySelector('#page-indicator').textContent,
    hint: document.querySelector('#page-hint').textContent,
    first: st.chunks.slice(0, 8).map((c) => ({ s: c.start, e: c.end, chars: c.chars, pages: c.pageCount, startPage: c.startPage, measured: c.measured })),
    chunkSizes: st.chunks.map((c) => c.chars),
  };
});
console.log('estado 300ms:', JSON.stringify({ ...s, chunkSizes: undefined }));
console.log('tamanhos em chars (primeiros 40):', s.chunkSizes.slice(0, 40).join(','));
console.log('maxChars:', Math.max(...s.chunkSizes), 'minChars:', Math.min(...s.chunkSizes));
// espera até 15s
const done = await page.waitForFunction(() => !window.__reflowDebug.state.paginationBusy, { timeout: 15000 }).then(() => true).catch(() => false);
console.log('terminou?', done);
if (!done) {
  s = await page.evaluate(() => {
    const st = window.__reflowDebug.state;
    return { busy: st.paginationBusy, mode: st.paginateMode, readyChunks: st.readyChunks, measuredChunks: st.measuredChunks, chunks: st.chunks.length, ind: document.querySelector('#page-indicator').textContent };
  });
  console.log('estado depois de 15s:', JSON.stringify(s));
} else {
  const info = await page.evaluate(() => {
    const st = window.__reflowDebug.state;
    return {
      page: st.page, pageCount: st.pageCount, chunks: st.chunks.length,
      ind: document.querySelector('#page-indicator').textContent,
      first: st.chunks.slice(0, 12).map((c) => ({ s: c.start, e: c.end, pages: c.pageCount, startPage: c.startPage })),
    };
  });
  console.log('final:', JSON.stringify(info));
  const turns = await page.evaluate(async () => {
    const st = window.__reflowDebug.state;
    const flow = document.querySelector('#reader-flow');
    const next = document.querySelector('#next-page');
    const out = [];
    for (let i = 0; i < 12; i++) {
      const b = st.chunkIndex + ':' + st.page;
      const t = performance.now();
      next.click();
      const sync = +(performance.now() - t).toFixed(1);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      out.push({ sync, before: b, after: st.chunkIndex + ':' + st.page, mounted: flow.children.length, ind: document.querySelector('#page-indicator').textContent });
    }
    return out;
  });
  for (const x of turns) console.log(' ', JSON.stringify(x));
}
await browser.close();
