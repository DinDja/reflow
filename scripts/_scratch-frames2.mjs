import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const doc = JSON.parse(await readFile('data/docs/dc6fe883-11a5-4692-bd64-d0fa0c080dab.json', 'utf8'));
const gpu = process.env.GPU !== '0';
const font = Number(process.env.FONT || 20);
const dpr = Number(process.env.DPR || 2);

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: gpu ? ['--no-sandbox'] : ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 120000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: dpr, isMobile: true, hasTouch: true });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
if (font !== 20) {
  await page.evaluate((f) => {
    const s = JSON.parse(localStorage.getItem('reflow.settings.v1') || '{}');
    s.fontSize = f;
    localStorage.setItem('reflow.settings.v1', JSON.stringify(s));
  }, font);
}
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
await page.waitForFunction(
  () => document.body.dataset.view === 'reader' && /de (\d+)/.test(document.querySelector('#page-indicator')?.textContent || '') && Number(/de (\d+)/.exec(document.querySelector('#page-indicator').textContent)[1]) > 1000 && document.querySelectorAll('#reader-flow > *').length > 2,
  { timeout: 30000 },
);
console.log(`gpu=${gpu} font=${font} dpr=${dpr} abriu em ${Date.now() - t0} ms`);

const chunkInfo = () =>
  page.evaluate(() => {
    const stage = document.querySelector('#reader-stage');
    const flow = document.querySelector('#reader-flow');
    const cs = getComputedStyle(stage);
    const pageW = parseFloat(cs.getPropertyValue('--page-w')) || 1;
    const gap = parseFloat(cs.getPropertyValue('--page-gap')) || 0;
    const pages = Math.max(1, Math.round((flow.scrollWidth + gap) / (pageW + gap)));
    const b = flow.getBoundingClientRect();
    return {
      indicator: document.querySelector('#page-indicator').textContent,
      chunkPages: pages,
      layerW: Math.round(pages * (pageW + gap) * devicePixelRatio),
      mounted: flow.querySelectorAll(':scope > *').length,
    };
  });

// Procura um trecho grande (>= 10 páginas) no começo do livro
let info = await chunkInfo();
for (let i = 0; i < 120 && info.chunkPages < 10; i++) {
  await page.evaluate(() => document.querySelector('#next-page').click());
  info = await chunkInfo();
}
console.log('trecho grande:', JSON.stringify(info));

const measureTurn = async (label) => {
  const res = await page.evaluate(async () => {
    const frames = [];
    let stop = false;
    let last = performance.now();
    const loop = (t) => { frames.push(t - last); last = t; if (!stop) requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    document.querySelector('#next-page').click();
    await new Promise((r) => setTimeout(r, 700));
    stop = true;
    const sorted = frames.slice(1).sort((a, b) => a - b);
    return {
      indicator: document.querySelector('#page-indicator').textContent,
      frames: frames.length,
      avg: +(sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length)).toFixed(1),
      p95: +(sorted[Math.floor(sorted.length * 0.95)] || 0).toFixed(1),
      max: +Math.max(0, ...sorted).toFixed(1),
      over50: sorted.filter((x) => x > 50).length,
      over100: sorted.filter((x) => x > 100).length,
    };
  });
  console.log(label, JSON.stringify(res));
};

// 4 viradas dentro do trecho grande
for (let i = 0; i < 4; i++) {
  const before = await chunkInfo();
  await measureTurn('animada ' + (i + 1) + ' (' + before.chunkPages + ' pgs)');
  const after = await chunkInfo();
  if (after.chunkPages !== before.chunkPages) { console.log('  trocou de trecho ->', JSON.stringify(after)); break; }
}

// Sem animação (prefers-reduced-motion)
await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
for (let i = 0; i < 2; i++) await measureTurn('instantânea ' + (i + 1));
await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);

await browser.close();
