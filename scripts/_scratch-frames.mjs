import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const doc = JSON.parse(await readFile('data/docs/dc6fe883-11a5-4692-bd64-d0fa0c080dab.json', 'utf8'));
const gpu = process.env.GPU === '1';

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: gpu ? ['--no-sandbox'] : ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 120000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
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

const t0 = Date.now();
await page.click('#shelf-list .book-cover-btn');
await page.waitForFunction(() => /Página 1 de \d+/.test(document.querySelector('#page-indicator')?.textContent || ''), { timeout: 20000 });
console.log('gpu:', gpu, 'abriu em', Date.now() - t0, 'ms');

// Mapeia tamanho dos trechos andando pelo livro.
const map = await page.evaluate(async () => {
  const flow = document.querySelector('#reader-flow');
  const next = document.querySelector('#next-page');
  const ind = document.querySelector('#page-indicator');
  const sizes = [];
  let lastKey = null;
  let steps = 0;
  const t = performance.now();
  while (!next.disabled && steps < 900) {
    const key = flow.firstElementChild?.textContent?.slice(0, 24) + '|' + flow.querySelectorAll(':scope > *').length;
    if (key !== lastKey) {
      const pageW = parseFloat(flow.style.getPropertyValue('--page-w')) || 1;
      const gap = parseFloat(flow.style.getPropertyValue('--page-gap')) || 0;
      const pages = Math.max(1, Math.round((flow.scrollWidth + gap) / (pageW + gap)));
      sizes.push(pages);
      lastKey = key;
    }
    next.click();
    steps++;
    if (steps % 300 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  return { steps, total: /de (\d+)/.exec(ind.textContent)[1], sizes, ms: Math.round(performance.now() - t) };
});
console.log('passos:', map.steps, 'total:', map.total, 'ms:', map.ms, 'páginas por trecho:', JSON.stringify(map.sizes));
const avg = map.sizes.reduce((a, b) => a + b, 0) / Math.max(1, map.sizes.length);
console.log('trechos amostrados:', map.sizes.length, 'média pgs/trecho:', avg.toFixed(1), 'max:', Math.max(...map.sizes));

// Volta ao início via teclado
await page.keyboard.press('Home');
await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));

// Mede frames durante a virada animada (300ms)
const measureTurn = async (label) => {
  const res = await page.evaluate(async () => {
    const frames = [];
    let stop = false;
    let last = performance.now();
    const loop = (t) => { frames.push(t - last); last = t; if (!stop) requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    const t = performance.now();
    document.querySelector('#next-page').click();
    await new Promise((r) => setTimeout(r, 550));
    stop = true;
    const sorted = frames.slice(1).sort((a, b) => a - b);
    return {
      indicator: document.querySelector('#page-indicator').textContent,
      frames: frames.length,
      avg: +(sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length)).toFixed(1),
      max: +Math.max(0, ...sorted).toFixed(1),
      over33: sorted.filter((x) => x > 33).length,
      over50: sorted.filter((x) => x > 50).length,
    };
  });
  console.log(label, JSON.stringify(res));
};
for (let i = 0; i < 6; i++) await measureTurn('virada ' + (i + 1));

// Cruza fronteira de trecho: anda até achar troca de conteúdo no DOM
const cross = await page.evaluate(async () => {
  const flow = document.querySelector('#reader-flow');
  const next = document.querySelector('#next-page');
  const ind = document.querySelector('#page-indicator');
  let prev = flow.firstElementChild?.textContent?.slice(0, 24);
  let steps = 0;
  const times = [];
  while (steps < 40 && !next.disabled) {
    const t = performance.now();
    next.click();
    times.push(+(performance.now() - t).toFixed(1));
    steps++;
    const now = flow.firstElementChild?.textContent?.slice(0, 24);
    if (now !== prev) return { crossed: true, steps, at: ind.textContent, times, mounted: flow.querySelectorAll(':scope > *').length };
    prev = now;
    await new Promise((r) => setTimeout(r, 20));
  }
  return { crossed: false, steps, times };
});
console.log('fronteira de trecho:', JSON.stringify(cross));
await browser.close();
