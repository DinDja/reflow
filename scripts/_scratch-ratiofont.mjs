import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const doc = JSON.parse(await readFile('data/docs/dc6fe883-11a5-4692-bd64-d0fa0c080dab.json', 'utf8'));
const cpu = Number(process.env.CPU || 1);
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 30000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('console', (m) => console.log('[console]', m.type(), m.text().slice(0, 300)));
page.on('pageerror', (e) => console.log('[pageerror]', e.message, '\n', (e.stack || '').split('\n').slice(0, 6).join('\n')));
const cdp = await page.createCDPSession();
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(async (d) => {
  localStorage.removeItem('reflow.settings.v1');
  const db = await import('/db.js');
  await db.clearBooks();
  await db.putBook({ id: d.id, addedAt: Date.now(), updatedAt: Date.now(), cover: null, doc: d });
}, doc);
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card');
await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });

// Abre e espera finalizar
await page.evaluate(async () => {
  document.querySelector('#shelf-list .book-card .book-cover-btn').click();
  const st = () => window.__reflowDebug.state;
  await new Promise((res) => { const chk = () => (document.body.dataset.view === 'reader' && !st().paginationBusy && /^Página \d+ de \d+$/.test(document.querySelector('#page-indicator').textContent) ? res() : requestAnimationFrame(chk)); chk(); });
});
console.log('aberto:', await page.evaluate(() => document.querySelector('#page-indicator').textContent));
// TOC → PARTE 3
const toc = await page.evaluate(async () => {
  document.querySelector('#toc-btn').click();
  await new Promise((r) => setTimeout(r, 200));
  const items = Array.from(document.querySelectorAll('.toc-item'));
  const target = items.find((b) => b.textContent.includes('PARTE 3')) || items[Math.floor(items.length / 2)];
  const label = target.textContent.trim();
  target.click();
  await new Promise((r) => setTimeout(r, 300));
  return { label, ind: document.querySelector('#page-indicator').textContent, anchor: window.__reflowDebug.state.ratioAnchor };
});
console.log('TOC:', JSON.stringify(toc));
// fonte +1
await page.evaluate(() => { document.querySelector('#settings-btn').click(); });
await new Promise((r) => setTimeout(r, 300));
console.log('painel aberto, estado:', await page.evaluate(() => { const s = window.__reflowDebug.state; return { busy: s.paginationBusy, ind: document.querySelector('#page-indicator').textContent }; }));
await page.evaluate(() => { document.querySelector('#font-plus').click(); });
for (let i = 0; i < 20; i++) {
  await new Promise((r) => setTimeout(r, 300));
  console.log('  t+' + (i + 1) * 300, JSON.stringify(await page.evaluate(() => { const s = window.__reflowDebug.state; return { ind: document.querySelector('#page-indicator').textContent, hint: document.querySelector('#page-hint').textContent, busy: s.paginationBusy, mode: s.paginateMode, page: s.page, total: s.pageCount, measured: s.measuredChunks, chunks: s.chunks.length, ready: s.readyChunks }; })));
  const busy = await page.evaluate(() => window.__reflowDebug.state.paginationBusy);
  if (!busy && i > 2) break;
}
await browser.close();
