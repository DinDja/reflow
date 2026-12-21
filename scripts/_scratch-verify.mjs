import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const PDF = 'C:/Users/Bruno Andrade/Downloads/Stephen King - It, a coisa.pdf';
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
console.log('estante:', await page.evaluate(() => ({
  cards: document.querySelectorAll('.book-card').length,
  setBtn: !!document.querySelector('.book-cover-set'),
  fallback: !!document.querySelector('.book-cover--fallback'),
})));

// --- Leitor com o livro gigante -------------------------------------------
const t0 = Date.now();
await page.click('#shelf-list .book-cover-btn');
await page.waitForFunction(() => /Página 1 de \d+/.test(document.querySelector('#page-indicator')?.textContent || ''), { timeout: 20000 });
console.log('leitor abriu em', Date.now() - t0, 'ms');
console.log('inicio:', JSON.stringify(await page.evaluate(() => ({
  indicator: document.querySelector('#page-indicator').textContent,
  mounted: document.querySelectorAll('#reader-flow > *').length,
  barTitle: document.querySelector('#reader-bar-title').textContent,
}))));

const turn = async (sel) => {
  const r = await page.evaluate(async (s) => {
    const t = performance.now();
    document.querySelector(s).click();
    const sync = performance.now() - t;
    const indicator = document.querySelector('#page-indicator').textContent;
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    const painted = performance.now() - t;
    return {
      sync: +sync.toFixed(1),
      painted: +painted.toFixed(1),
      indicator,
      mounted: document.querySelectorAll('#reader-flow > *').length,
      barTitle: document.querySelector('#reader-bar-title').textContent,
    };
  }, sel);
  console.log('virar', sel, JSON.stringify(r));
};
for (let i = 0; i < 4; i++) await turn('#next-page');
for (let i = 0; i < 2; i++) await turn('#prev-page');
await page.screenshot({ path: 'test-pdfs/shots/_verify-reader.png' });

// Pular para o fim pelo menu/teclado e voltar para o início
const tEnd = Date.now();
await page.keyboard.press('End');
await page.waitForFunction(() => /Página (\d+) de (\1)$/.test(document.querySelector('#page-indicator')?.textContent || ''), { timeout: 5000 });
console.log('End em', Date.now() - tEnd, 'ms ->', await page.evaluate(() => ({
  indicator: document.querySelector('#page-indicator').textContent,
  mounted: document.querySelectorAll('#reader-flow > *').length,
  hasEnd: !!document.querySelector('#reader-end'),
})));
await page.screenshot({ path: 'test-pdfs/shots/_verify-reader-end.png' });
await page.keyboard.press('ArrowLeft');
await new Promise((r) => setTimeout(r, ));
console.log('antes do fim:', await page.evaluate(() => ({
  indicator: document.querySelector('#page-indicator').textContent,
  mounted: document.querySelectorAll('#reader-flow > *').length,
  hasEnd: !!document.querySelector('#reader-end'),
})));

await page.click('#back-btn');
await new Promise((r) => setTimeout(r, ));

// --- Capa original via botão "Capa do PDF" --------------------------------
console.log('na estante, antes:', await page.evaluate(() => ({
  hasImg: !!document.querySelector('.bc-img'),
  setBtn: document.querySelector('.book-cover-set span')?.textContent,
})));
const tCover = Date.now();
const [chooser] = await Promise.all([page.waitForFileChooser(), page.click('.book-cover-set')]);
await chooser.accept([PDF]);
await page.waitForFunction(() => {
  const img = document.querySelector('#shelf-list .bc-img');
  return img && img.complete && img.naturalWidth > 100;
}, { timeout: 45000 });
await new Promise((r) => setTimeout(r, ));
console.log('capa gerada em', Date.now() - tCover, 'ms:', JSON.stringify(await page.evaluate(() => {
  const card = document.querySelector('.book-card');
  const img = card.querySelector('.bc-img');
  const cover = card.querySelector('.book-cover');
  const r = cover.getBoundingClientRect();
  const ir = img.getBoundingClientRect();
  return {
    natural: `${img.naturalWidth}x${img.naturalHeight}`,
    objectFit: getComputedStyle(img).objectFit,
    coverBox: `${Math.round(r.width)}x${Math.round(r.height)} (${(r.width / r.height).toFixed(3)})`,
    imgBox: `${Math.round(ir.width)}x${Math.round(ir.height)}`,
    aspect: cover.style.aspectRatio,
    setBtn: !!card.querySelector('.book-cover-set'),
    toast: document.querySelector('#toast').textContent,
    coverBytes: null,
  };
})));
const idb = await page.evaluate(() => new Promise((resolve) => {
  const req = indexedDB.open('reflow');
  req.onsuccess = () => {
    const db = req.result;
    const tx = db.transaction('books', 'readonly');
    const all = tx.objectStore('books').getAll();
    tx.oncomplete = () => { db.close(); resolve(all.result.map((b) => ({ type: b.cover?.type, size: b.cover?.size }))); };
  };
}));
console.log('idb capa:', JSON.stringify(idb));
await page.screenshot({ path: 'test-pdfs/shots/_verify-shelf.png' });
await browser.close();
