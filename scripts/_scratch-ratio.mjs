import puppeteer from 'puppeteer-core';
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'],
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
page.on('console', (m) => { if (m.type() !== 'log') console.log('[console]', m.type(), m.text().slice(0, 200)); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('reflow'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
await page.reload({ waitUntil: 'networkidle0' });
await page.click('#sample-btn');
await page.waitForFunction(() => {
  const m = /Página (\d+) de (\d+)/.exec(document.querySelector('#page-indicator')?.textContent || '');
  return document.body.dataset.view === 'reader' && m && Number(m[2]) >= 5 && document.querySelectorAll('#reader-flow > *').length > 2;
}, { timeout: 30000 });
await wait(300);
const snap = (label) => page.evaluate((label) => {
  const st = window.__reflowDebug.state;
  const ind = document.querySelector('#page-indicator').textContent;
  const m = /Página (\d+) de (\d+)/.exec(ind);
  return { label, ind, busy: st.paginationBusy, mode: st.paginateMode, page: st.page, total: st.pageCount, chunk: st.chunkIndex, pendingRatio: st.pendingRatio, readyPages: st.readyPages, chunks: st.chunks.length, w: st.pageWidth, h: st.pageHeight, sig: `${st.pageWidth.toFixed(2)}x${st.pageHeight.toFixed(2)}|${st.settings.fontSize}|${st.settings.leading}|${st.settings.font}` };
}, label);
console.log(JSON.stringify(await snap('abriu')));
await page.click('#toc-btn'); await wait(450);
await page.click('#toc-list .toc-item:nth-child(4)'); await wait(900);
console.log(JSON.stringify(await snap('após sumário')));
await page.click('#settings-btn'); await wait(450);
console.log(JSON.stringify(await snap('painel aberto')));
await page.click('#theme-control [data-theme="dark"]'); await wait(220);
console.log(JSON.stringify(await snap('tema escuro')));
await page.click('#font-plus'); await wait(180);
console.log(JSON.stringify(await snap('fonte +1')));
await page.click('#font-plus'); await wait(180);
console.log(JSON.stringify(await snap('fonte +2')));
await page.click('#leading-control [data-leading="1.9"]'); await wait(550);
console.log(JSON.stringify(await snap('entrelinha 1.9')));
await wait(1200);
console.log(JSON.stringify(await snap('depois 1.75s')));
await browser.close();
