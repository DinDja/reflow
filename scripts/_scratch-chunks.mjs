import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const doc = JSON.parse(await readFile('data/docs/dc6fe883-11a5-4692-bd64-d0fa0c080dab.json', 'utf8'));
const cpu = Number(process.env.CPU || 1);

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 180000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('console', (m) => { if (m.type() !== 'log') console.log('[console]', m.type(), m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
const cdp = await page.createCDPSession();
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
await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });

const timeline = await page.evaluate(async () => {
  const ind = document.querySelector('#page-indicator');
  const hint = document.querySelector('#page-hint');
  const flow = document.querySelector('#reader-flow');
  const samples = [];
  const t = performance.now();
  let lastText = '';
  await new Promise((res) => {
    const tick = () => {
      const text = ind.textContent + ' | ' + hint.textContent + ' | mounted=' + flow.children.length;
      if (text !== lastText) {
        samples.push({ ms: Math.round(performance.now() - t), text });
        lastText = text;
      }
      if (/^Página \d+ de \d+ \|/.test(ind.textContent)) res();
      else requestAnimationFrame(tick);
    };
    document.querySelector('#shelf-list .book-cover-btn').click();
    requestAnimationFrame(tick);
  });
  return { total: Math.round(performance.now() - t), samples: samples.slice(0, 25), last: samples[samples.length - 1] };
});
console.log('cpu', cpu, 'timeline total(ms):', timeline.total, 'amostras:', timeline.samples.length);
for (const s of timeline.samples.slice(0, 12)) console.log('  ', s.ms, s.text);
console.log('  último:', timeline.last.ms, timeline.last.text);

const turns = await page.evaluate(async () => {
  const ind = document.querySelector('#page-indicator');
  const flow = document.querySelector('#reader-flow');
  const next = document.querySelector('#next-page');
  const out = [];
  for (let i = 0; i < 25; i++) {
    const b = flow.firstElementChild?.textContent?.slice(0, 20) || '';
    const t = performance.now();
    next.click();
    const sync = performance.now() - t;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const a = flow.firstElementChild?.textContent?.slice(0, 20) || '';
    out.push({ ind: ind.textContent, sync: +sync.toFixed(1), swap: a !== b, first: a, mounted: flow.querySelectorAll(':scope > *').length });
  }
  return out;
});
for (const x of turns) console.log(' ', JSON.stringify(x));

const dbg = await page.evaluate(() => {
  const ind = document.querySelector('#page-indicator');
  const hint = document.querySelector('#page-hint');
  return { ind: ind.textContent, hint: hint.textContent };
});
console.log('fim:', JSON.stringify(dbg));
await browser.close();
