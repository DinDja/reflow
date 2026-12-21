import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';

const doc = JSON.parse(await readFile('data/docs/dc6fe883-11a5-4692-bd64-d0fa0c080dab.json', 'utf8'));
const cpu = Number(process.env.CPU || 4);
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 180000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warn') errors.push(`[${m.type()}] ${m.text().slice(0, 200)}`); });
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
const cdp = await page.createCDPSession();
const rafWait = (ms) => page.evaluate((ms) => new Promise((r) => setTimeout(r, ms)), ms);
const snap = () => page.evaluate(() => {
  const st = window.__reflowDebug.state;
  return {
    ind: document.querySelector('#page-indicator').textContent,
    hint: document.querySelector('#page-hint').textContent,
    busy: st.paginationBusy, mode: st.paginateMode, page: st.page, pageCount: st.pageCount,
    readyChunks: st.readyChunks, readyPages: st.readyPages, chunks: st.chunks.length,
    chunkIndex: st.chunkIndex, pendingEnd: st.pendingEnd, pendingHeadingId: st.pendingHeadingId,
    title: document.querySelector('#reader-bar-title').textContent,
    first: document.querySelector('#reader-flow')?.firstElementChild?.textContent?.slice(0, 40) || '',
    mounted: document.querySelectorAll('#reader-flow > *').length,
    prevDisabled: document.querySelector('#prev-page').disabled,
    nextDisabled: document.querySelector('#next-page').disabled,
    view: document.body.dataset.view,
  };
});

const freshBook = async () => {
  await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
  await page.evaluate(async (d) => {
    localStorage.removeItem('reflow.settings.v1');
    const db = await import('/db.js');
    await db.clearBooks();
    const now = Date.now();
    await db.putBook({ id: d.id, addedAt: now, updatedAt: now, cover: null, doc: d });
  }, doc);
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForSelector('#shelf-list .book-card', { timeout: 10000 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
  await page.evaluate(() => {
    window.__long = [];
    new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__long.push(Math.round(e.duration)); }).observe({ entryTypes: ['longtask'] });
  });
};

// 1) Abertura fria: mede primeiro conteúdo e fim da paginação
await freshBook();
const open = await page.evaluate(async () => {
  const st = () => window.__reflowDebug.state;
  const ind = document.querySelector('#page-indicator');
  const flow = document.querySelector('#reader-flow');
  const t = performance.now();
  const events = [];
  let last = '';
  let stop = false;
  const tick = () => {
    const s = st();
    const key = [ind.textContent, document.querySelector('#page-hint').textContent, s.paginationBusy].join(' | ');
    if (key !== last) {
      events.push({ ms: Math.round(performance.now() - t), ind: ind.textContent, hint: document.querySelector('#page-hint').textContent });
      last = key;
    }
    if (!stop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  document.querySelector('#shelf-list .book-card .book-cover-btn').click();
  const first = await new Promise((res) => {
    const chk = () => (document.body.dataset.view === 'reader' && flow.children.length > 0 && st().paginationBusy ? res({ ms: Math.round(performance.now() - t), ind: ind.textContent, hint: document.querySelector('#page-hint').textContent, readyPages: st().readyPages }) : requestAnimationFrame(chk));
    requestAnimationFrame(chk);
  });
  const done = await new Promise((res) => {
    const chk = () => (!st().paginationBusy && /^Página \d+ de \d+$/.test(ind.textContent) ? res({ ms: Math.round(performance.now() - t), ind: ind.textContent, long: window.__long.slice() }) : requestAnimationFrame(chk));
    requestAnimationFrame(chk);
  });
  stop = true;
  return { first, done, events: events.slice(0, 6) };
});
console.log('1) abertura fria (cpu', cpu + '):', JSON.stringify(open));

// 2) Outra abertura fria: interage durante o preparo (tudo em um evaluate)
await freshBook();
const phase2 = await page.evaluate(async () => {
  const st = () => window.__reflowDebug.state;
  const ind = () => document.querySelector('#page-indicator').textContent;
  const hint = () => document.querySelector('#page-hint').textContent;
  const flow = () => document.querySelector('#reader-flow');
  const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const t0 = performance.now();
  document.querySelector('#shelf-list .book-card .book-cover-btn').click();
  while (!(st().paginationBusy && st().readyChunks >= 4)) await frame();
  const duringStart = { ms: Math.round(performance.now() - t0), ind: ind(), hint: hint(), readyChunks: st().readyChunks, readyPages: st().readyPages, nextDisabled: document.querySelector('#next-page').disabled };
  const turns = [];
  for (let i = 0; i < 3; i++) {
    const before = { page: st().page, first: flow()?.firstElementChild?.textContent?.slice(0, 30) };
    const t = performance.now();
    document.querySelector('#next-page').click();
    const sync = Math.round(performance.now() - t);
    await frame();
    turns.push({ sync, before: before.page, after: st().page, ind: ind(), mudou: before.first !== flow()?.firstElementChild?.textContent?.slice(0, 30), stillBusy: st().paginationBusy });
  }
  // End durante o preparo
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  const pendingEnd = st().pendingEnd;
  while (st().paginationBusy) await frame();
  await frame();
  const m = /Página (\d+) de (\d+)/.exec(ind());
  const atEnd = { ind: ind(), hint: hint(), isLast: m && m[1] === m[2], hasEnd: Boolean(document.querySelector('#reader-end')), nextDisabled: document.querySelector('#next-page').disabled, mounted: document.querySelectorAll('#reader-flow > *').length };
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  await frame();
  const back = { ind: ind(), hint: hint(), nextDisabled: document.querySelector('#next-page').disabled };
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  await frame();
  const home = { ind: ind(), hint: hint() };
  // Troca de fonte e espera ficar "localizando" (modo ratio, novo layout)
  document.querySelector('#settings-btn').click();
  await sleep(100);
  document.querySelector('#font-plus').click();
  let fontBusy = null;
  for (let i = 0; i < 400; i++) {
    await frame();
    if (st().paginationBusy) { fontBusy = { ind: ind(), hint: hint(), mode: st().paginateMode, mounted: flow().children.length }; break; }
  }
  const doneAt = performance.now();
  while (st().paginationBusy) await frame();
  const afterFont = { ms: Math.round(doneAt - t0), ind: ind(), hint: hint(), title: document.querySelector('#reader-bar-title').textContent };
  return { duringStart, turns, pendingEnd, atEnd, back, home, fontBusy, afterFont, long: window.__long.slice() };
});
console.log('2) durante preparo:', JSON.stringify(phase2.duringStart));
console.log('   viradas durante preparo:', JSON.stringify(phase2.turns));
console.log('   End pendente:', phase2.pendingEnd, '→ fim:', JSON.stringify(phase2.atEnd));
console.log('   ArrowLeft:', JSON.stringify(phase2.back), 'Home:', JSON.stringify(phase2.home));
console.log('   fonte +1 (busy):', JSON.stringify(phase2.fontBusy), '→ final:', JSON.stringify(phase2.afterFont));
console.log('   long tasks:', JSON.stringify(phase2.long));

// 3) Troca de fonte e volta para a estante no meio do preparo (layout novo = fonte 22)
await page.evaluate(async () => {
  document.querySelector('#settings-close').click();
  await new Promise((r) => setTimeout(r, 120));
  document.querySelector('#settings-btn').click();
  await new Promise((r) => setTimeout(r, 100));
  document.querySelector('#font-plus').click();
});
await rafWait(250);
const mid = await snap();
console.log('3) fonte +2 (preparando):', JSON.stringify({ ind: mid.ind, hint: mid.hint, mode: mid.mode, busy: mid.busy }));
await page.evaluate(() => document.querySelector('#settings-close').click());
await rafWait(150);
await page.evaluate(() => document.querySelector('#back-btn').click());
await rafWait(300);
const afterBack = await page.evaluate(() => ({ view: document.body.dataset.view, cards: document.querySelectorAll('#shelf-list .book-card').length, busy: window.__reflowDebug.state.paginationBusy, chunks: window.__reflowDebug.state.chunks.length }));
console.log('   voltou no meio do preparo:', JSON.stringify(afterBack));

// 4) Reabre: layout salvo anteriormente (fonte 20) está no cache em memória → instantâneo
const reopen = await page.evaluate(async () => {
  const st = () => window.__reflowDebug.state;
  const ind = document.querySelector('#page-indicator');
  const flow = document.querySelector('#reader-flow');
  const t = performance.now();
  const seen = [];
  let stop = false;
  const tick = () => {
    seen.push({ ms: Math.round(performance.now() - t), ind: ind.textContent, busy: st().paginationBusy, mounted: flow.children.length });
    if (!stop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  document.querySelector('#shelf-list .book-card .book-cover-btn').click();
  await new Promise((r) => setTimeout(r, 500));
  stop = true;
  const firstFinal = seen.find((x) => /^Página \d+ de \d+$/.test(x.ind));
  const firstContent = seen.find((x) => x.mounted > 0);
  return { firstContent, firstFinal, filtered: seen.filter((x, i) => i === 0 || x.ind !== seen[i - 1].ind || x.busy !== seen[i - 1].busy || x.mounted !== seen[i - 1].mounted).slice(0, 12) };
});
console.log('4) reabrir com cache (memória):', JSON.stringify(reopen));

// 5) Reload + reabrir com cache do IndexedDB (fonte 20)
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#shelf-list .book-card', { timeout: 10000 });
await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
const reopen2 = await page.evaluate(async () => {
  const st = () => window.__reflowDebug.state;
  const ind = document.querySelector('#page-indicator');
  const flow = document.querySelector('#reader-flow');
  const t = performance.now();
  const seen = [];
  let stop = false;
  const tick = () => {
    seen.push({ ms: Math.round(performance.now() - t), ind: ind.textContent, busy: st().paginationBusy, mounted: flow.children.length });
    if (!stop) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  document.querySelector('#shelf-list .book-card .book-cover-btn').click();
  await new Promise((r) => setTimeout(r, 500));
  stop = true;
  const firstFinal = seen.find((x) => /^Página \d+ de \d+$/.test(x.ind));
  const firstContent = seen.find((x) => x.mounted > 0);
  return { firstContent, firstFinal, filtered: seen.filter((x, i) => i === 0 || x.ind !== seen[i - 1].ind || x.busy !== seen[i - 1].busy || x.mounted !== seen[i - 1].mounted).slice(0, 12) };
});
console.log('5) reload + reabrir com cache IDB:', JSON.stringify(reopen2));

// 6) TOC: pula para PARTE 3, troca fonte +1 (volume novo → modo ratio) e -1 (cache)
const toc = await page.evaluate(async () => {
  document.querySelector('#toc-btn').click();
  await new Promise((r) => setTimeout(r, 200));
  const items = Array.from(document.querySelectorAll('.toc-item'));
  const target = items.find((b) => b.textContent.includes('PARTE 3')) || items[Math.floor(items.length / 2)];
  const label = target.textContent.trim();
  target.click();
  await new Promise((r) => setTimeout(r, 300));
  return { label, ind: document.querySelector('#page-indicator').textContent, title: document.querySelector('#reader-bar-title').textContent, active: document.querySelector('.toc-item.is-active')?.textContent.trim() || null };
});
console.log('6) TOC:', JSON.stringify(toc));

const fontTest = async (sel, label) => {
  const r = await page.evaluate(async (sel) => {
    const st = window.__reflowDebug.state;
    const ind = document.querySelector('#page-indicator');
    const flow = document.querySelector('#reader-flow');
    const t = performance.now();
    let firstContent = 0;
    let busyInfo = null;
    document.querySelector('#settings-btn').click();
    await new Promise((r) => setTimeout(r, 120));
    document.querySelector(sel).click();
    const final = await new Promise((res) => {
      const chk = () => {
        if (!firstContent && flow.children.length > 0) firstContent = Math.round(performance.now() - t);
        if (!busyInfo && st.paginationBusy) busyInfo = { ms: Math.round(performance.now() - t), hint: document.querySelector('#page-hint').textContent, mode: st.paginateMode, mounted: flow.children.length };
        const m = /^Página (\d+) de (\d+)$/.exec(ind.textContent);
        if (m && !st.paginationBusy) res({ finalAt: Math.round(performance.now() - t), ind: ind.textContent, hint: document.querySelector('#page-hint').textContent, page: st.page, total: st.pageCount, long: window.__long.slice() });
        else requestAnimationFrame(chk);
      };
      requestAnimationFrame(chk);
    });
    document.querySelector('#settings-close').click();
    await new Promise((r) => setTimeout(r, 100));
    return { firstContent, busyInfo, ...final };
  }, sel);
  console.log('   fonte', label, JSON.stringify(r));
};
await fontTest('#font-plus', '+1 (novo layout, retomando no meio)');
await fontTest('#font-minus', '-1 (cache, instantâneo)');

console.log('erros/avisos:', JSON.stringify(errors));
await browser.close();
