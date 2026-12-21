import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const doc = JSON.parse(await readFile('data/docs/dc6fe883-11a5-4692-bd64-d0fa0c080dab.json', 'utf8'));
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 120000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('console', (m) => { if (m.type() !== 'log') console.log('[console]', m.type(), m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('reflow'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
await page.reload({ waitUntil: 'networkidle0' });
await page.evaluate(async (d) => {
  const db = await import('/db.js');
  const now = Date.now();
  await db.putBook({ id: d.id, addedAt: now, updatedAt: now, cover: null, doc: d });
  await db.putProgress({ id: d.id, ratio: 0.42, updatedAt: now });
}, doc);
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card', { timeout: 10000 });

const watchOpen = async (label, trigger) => {
  return page.evaluate(async (label) => {
    const st = () => window.__reflowDebug.state;
    const ind = document.querySelector('#page-indicator');
    const hint = document.querySelector('#page-hint');
    const flow = document.querySelector('#reader-flow');
    const t = performance.now();
    const events = [];
    let last = '';
    let stop = false;
    const tick = () => {
      const s = st();
      const key = [ind.textContent, hint.textContent, s.paginationBusy, s.paginateMode, s.chunkIndex, flow.children.length].join(' | ');
      if (key !== last) {
        events.push({ ms: Math.round(performance.now() - t), ind: ind.textContent, hint: hint.textContent, busy: s.paginationBusy, mode: s.paginateMode, chunk: `${s.chunkIndex}:${s.page}`, title: document.querySelector('#reader-bar-title').textContent });
        last = key;
      }
      if (!stop) requestAnimationFrame(tick);
    };
    const waitFinal = new Promise((res) => {
      const chk = () => {
        const m = /^Página (\d+) de (\d+)$/.exec(ind.textContent);
        if (document.body.dataset.view === 'reader' && flow.children.length > 0 && m && !st().paginationBusy) res({ ms: Math.round(performance.now() - t), page: +m[1], total: +m[2], title: document.querySelector('#reader-bar-title').textContent, hint: hint.textContent });
        else requestAnimationFrame(chk);
      };
      requestAnimationFrame(chk);
    });
    requestAnimationFrame(tick);
    document.querySelector('#shelf-list .book-card .book-cover-btn').click();
    const first = await new Promise((res) => {
      const chk = () => {
        if (document.body.dataset.view === 'reader' && flow.children.length > 0) res(Math.round(performance.now() - t));
        else requestAnimationFrame(chk);
      };
      requestAnimationFrame(chk);
    });
    const final = await waitFinal;
    stop = true;
    return { label, firstContentMs: first, ...final, events: events.slice(0, 8) };
  }, label);
};

// 1) Retomar em 42% sem cache
const r1 = await watchOpen('retomar 42% sem cache');
console.log('1) retomar 42%:', JSON.stringify({ first: r1.firstContentMs, final: r1.ms, page: r1.page, total: r1.total, title: r1.title, hint: r1.hint }));
for (const e of r1.events) console.log('   ', JSON.stringify(e));
console.log('   esperado page ≈', Math.round(0.42 * (r1.total - 1)) + 1);
await page.screenshot({ path: 'test-pdfs/shots/_cache-resume.png' });

// volta para a estante e reabre (cache em memória)
await page.click('#back-btn');
await new Promise((r) => setTimeout(r, 400));
const r2 = await watchOpen('reabrir com cache em memória');
console.log('2) reabrir (cache memória):', JSON.stringify({ first: r2.firstContentMs, final: r2.ms, page: r2.page, total: r2.total, title: r2.title }));

// recarrega a página e reabre (cache vindo do IndexedDB)
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card', { timeout: 10000 });
const r3 = await watchOpen('reabrir com cache do IndexedDB');
console.log('3) reabrir (cache IDB):', JSON.stringify({ first: r3.firstContentMs, final: r3.ms, page: r3.page, total: r3.total, title: r3.title }));
for (const e of r3.events) console.log('   ', JSON.stringify(e));

// IndexedDB paginations
const idb = await page.evaluate(() => new Promise((resolve) => {
  const req = indexedDB.open('reflow');
  req.onsuccess = () => {
    const db = req.result;
    const stores = Array.from(db.objectStoreNames);
    const tx = db.transaction('paginations', 'readonly');
    const all = tx.objectStore('paginations').getAll();
    tx.oncomplete = () => { const out = { stores, rows: all.result.map((r) => ({ id: r.id, layouts: Object.keys(r.layouts).map((k) => ({ k, pages: r.layouts[k].pages.length, total: r.layouts[k].pages.reduce((a, b) => a + b, 0) })) })) }; db.close(); resolve(out); };
  };
}));
console.log('4) IDB paginations:', JSON.stringify(idb));

// viradas após cache
const turns = await page.evaluate(async () => {
  const st = () => window.__reflowDebug.state;
  const out = [];
  for (let i = 0; i < 5; i++) {
    const before = `${st().chunkIndex}:${st().page}`;
    const t = performance.now();
    document.querySelector('#next-page').click();
    const sync = +(performance.now() - t).toFixed(1);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    out.push({ sync, before, after: `${st().chunkIndex}:${st().page}`, ind: document.querySelector('#page-indicator').textContent, title: document.querySelector('#reader-bar-title').textContent });
  }
  return out;
});
for (const x of turns) console.log('   virada', JSON.stringify(x));

// Sumário: clicar em um capítulo
const toc = await page.evaluate(async () => {
  document.querySelector('#toc-btn').click();
  await new Promise((r) => setTimeout(r, 200));
  const items = Array.from(document.querySelectorAll('.toc-item'));
  const target = items.find((b) => b.textContent.includes('PARTE 3')) || items[Math.floor(items.length / 2)];
  const label = target.textContent.trim();
  target.click();
  await new Promise((r) => setTimeout(r, 300));
  return { label, items: items.length, ind: document.querySelector('#page-indicator').textContent, title: document.querySelector('#reader-bar-title').textContent, active: document.querySelector('.toc-item.is-active')?.textContent.trim() || null, drawerHidden: document.querySelector('#toc-drawer').hidden };
});
console.log('5) sumário →', JSON.stringify(toc));

// Troca de fonte (lado a lado: +1 cria layout novo, -1 volta ao cache)
const fontTest = async (sel) => page.evaluate(async (sel) => {
  const st = window.__reflowDebug.state;
  const ind = document.querySelector('#page-indicator');
  const before = { ind: ind.textContent, page: st.page, total: st.pageCount };
  const t = performance.now();
  document.querySelector('#settings-btn').click();
  await new Promise((r) => setTimeout(r, 120));
  document.querySelector(sel).click();
  const final = await new Promise((res) => {
    const chk = () => {
      const m = /^Página (\d+) de (\d+)$/.exec(ind.textContent);
      if (m && !st.paginationBusy) res({ ms: Math.round(performance.now() - t), page: +m[1], total: +m[2] });
      else requestAnimationFrame(chk);
    };
    requestAnimationFrame(chk);
  });
  document.querySelector('#settings-close').click();
  await new Promise((r) => setTimeout(r, 150));
  return { before, final, ratio: +((final.page - 1) / Math.max(1, final.total - 1)).toFixed(4) };
}, sel);
console.log('6) fonte +1 (novo layout):', JSON.stringify(await fontTest('#font-plus')));
console.log('7) fonte -1 (volta ao cache):', JSON.stringify(await fontTest('#font-minus')));

await browser.close();
