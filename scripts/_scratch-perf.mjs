import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const doc = JSON.parse(await readFile('data/docs/dc6fe883-11a5-4692-bd64-d0fa0c080dab.json', 'utf8'));
const cpu = Number(process.env.CPU || 4);
const font = Number(process.env.FONT || 20);
const opt = process.env.OPT || ''; // ex.: "willchange", "smallchunks"
const mode = process.env.MODE || 'all';

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 180000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
const cdp = await page.createCDPSession();
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(
  (f) => {
    const s = JSON.parse(localStorage.getItem('reflow.settings.v1') || '{}');
    s.fontSize = f;
    localStorage.setItem('reflow.settings.v1', JSON.stringify(s));
  },
  font,
);
await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('reflow'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
await page.reload({ waitUntil: 'networkidle0' });
await page.evaluate(async (d) => {
  const db = await import('/db.js');
  const now = Date.now();
  await db.putBook({ id: d.id, addedAt: now, updatedAt: now, cover: null, doc: d });
}, doc);
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card', { timeout: 10000 });
if (opt === 'willchange') await page.addStyleTag({ content: '.reader-flow{will-change:transform}' });
if (opt === 'contain') await page.addStyleTag({ content: '.reader-flow{will-change:transform;contain:strict}' });

await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });

// Long tasks durante toda a sessão
await page.evaluate(() => {
  window.__long = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) window.__long.push(Math.round(e.duration));
  }).observe({ entryTypes: ['longtask'] });
});

// 1) Abertura: clique no livro até a paginação estar pronta
const open = await page.evaluate(async () => {
  const t = performance.now();
  document.querySelector('#shelf-list .book-cover-btn').click();
  const opened = performance.now() - t;
  const ind = document.querySelector('#page-indicator');
  await new Promise((res) => {
    const check = () => (/de \d{3,}/.test(ind.textContent) ? res() : setTimeout(check, 5));
    check();
  });
  return { opened: +opened.toFixed(1), ready: +(performance.now() - t).toFixed(1), ind: ind.textContent, long: window.__long.slice() };
});
console.log(`[cpu=${cpu} font=${font} opt=${opt || '-'}] abertura:`, JSON.stringify(open));

// Espera dois frames
await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

// 2) Viradas: mede (a) tempo síncrono do clique, (b) tempo até o quadro pintado com o indicador novo
const turn = async (sel = '#next-page') => {
  return page.evaluate(async (s) => {
    const ind = document.querySelector('#page-indicator');
    const before = ind.textContent;
    const flow = document.querySelector('#reader-flow');
    const firstBefore = flow.firstElementChild;
    let changedAt = 0;
    const t = performance.now();
    document.querySelector(s).click();
    const sync = performance.now() - t;
    await new Promise((res) => {
      const tick = () => {
        if (ind.textContent !== before) { changedAt = performance.now() - t; res(); }
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const painted = performance.now() - t;
    const swapped = flow.firstElementChild !== firstBefore;
    return { sync: +sync.toFixed(1), changedAt: +changedAt.toFixed(1), painted: +painted.toFixed(1), swapped, ind: ind.textContent };
  }, sel);
};
const stats = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
  return { n: s.length, avg: +(s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)).toFixed(1), p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +(s[s.length - 1] || 0).toFixed(1) };
};

// 15 viradas para a frente (inclui várias fronteiras de trecho)
const fwd = [];
let swaps = 0;
for (let i = 0; i < 15; i++) {
  const r = await turn('#next-page');
  fwd.push(r.painted);
  if (r.swapped) swaps++;
}
console.log('  15 próximas (painted ms):', JSON.stringify(stats(fwd)), 'trocas de trecho:', swaps);

// No fim do trecho alcançado, 8 voltas
const back = [];
let swapsBack = 0;
for (let i = 0; i < 8; i++) {
  const r = await turn('#prev-page');
  back.push(r.painted);
  if (r.swapped) swapsBack++;
}
console.log('  8 anteriores (painted ms):', JSON.stringify(stats(back)), 'trocas de trecho:', swapsBack);

// 3) Troca de fonte pelo painel (repagina tudo) — mede até o quadro pintado
if (mode === 'all') {
  const t0 = Date.now();
  await page.evaluate(async () => {
    const ind = document.querySelector('#page-indicator');
    const before = ind.textContent;
    const t = performance.now();
    document.querySelector('#settings-btn').click();
    await new Promise((r) => setTimeout(r, 30));
    document.querySelector('#font-plus').click();
    await new Promise((res) => {
      const tick = () => (ind.textContent !== before ? res() : requestAnimationFrame(tick));
      requestAnimationFrame(tick);
    });
    window.__fontMs = +(performance.now() - t).toFixed(1);
    document.querySelector('#font-minus').click();
    await new Promise((r) => setTimeout(r, 50));
  });
  console.log('  +1 fonte (relayout total):', await page.evaluate(() => window.__fontMs), 'ms');
}
console.log('  long tasks:', JSON.stringify(await page.evaluate(() => window.__long)));
await browser.close();
