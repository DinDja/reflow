import puppeteer from 'puppeteer-core';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const docsDir = path.resolve('data/docs');
const files = (await readdir(docsDir)).filter((f) => f.endsWith('.json'));
let doc = null;
for (const f of files) {
  const d = JSON.parse(await readFile(path.join(docsDir, f), 'utf8'));
  if ((d.title || '').startsWith('It:')) doc = doc && doc.stats.chars > d.stats.chars ? doc : d;
}
if (!doc) throw new Error('doc do It não encontrado em data/docs');
console.log('doc:', doc.title, doc.blocks.length, 'blocos');

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: process.env.GPU === '1' ? ['--no-sandbox'] : ['--no-sandbox', '--disable-gpu'],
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

// Observa long tasks durante a leitura
await page.evaluate(() => {
  window.__long = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) window.__long.push(Math.round(e.duration));
  }).observe({ entryTypes: ['longtask'] });
});

const t0 = Date.now();
await page.click('#shelf-list .book-cover-btn');
await page.waitForFunction(() => /Página 1 de \d+/.test(document.querySelector('#page-indicator')?.textContent || ''), { timeout: 60000 });
console.log('abriu leitor em', Date.now() - t0, 'ms');
const info = await page.evaluate(() => {
  const flow = document.querySelector('#reader-flow');
  const cs = getComputedStyle(flow);
  return {
    indicator: document.querySelector('#page-indicator').textContent,
    flowScrollW: flow.scrollWidth,
    pageW: flow.style.getPropertyValue('--page-w'),
    cols: Math.round(flow.scrollWidth / parseFloat(flow.style.getPropertyValue('--page-w'))),
    children: flow.children.length,
    h1: flow.querySelectorAll('.block-h1').length,
    hs: flow.querySelectorAll('.block-h1,.block-h2,.block-h3').length,
    transform: cs.transform,
  };
});
console.log('flow:', JSON.stringify(info));

const turn = async (sel) => {
  const res = await page.evaluate(async (s) => {
    window.__long = [];
    const frames = [];
    let last = performance.now();
    let stop = false;
    const loop = (t) => {
      frames.push(Math.round(t - last));
      last = t;
      if (!stop) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    const t = performance.now();
    document.querySelector(s).click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const clickToPaint = performance.now() - t;
    await new Promise((r) => setTimeout(r, 500));
    stop = true;
    return {
      clickToPaint: Math.round(clickToPaint),
      frames,
      long: window.__long,
      indicator: document.querySelector('#page-indicator').textContent,
    };
  }, sel);
  console.log('virar', sel, JSON.stringify(res));
};
await turn('#next-page');
await turn('#next-page');
await turn('#next-page');
await turn('#prev-page');
await turn('#toc-btn');
await page.screenshot({ path: 'test-pdfs/shots/_bench-toc.png' });
await browser.close();
