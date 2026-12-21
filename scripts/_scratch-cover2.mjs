import puppeteer from 'puppeteer-core';
const file = process.argv[2] || 'C:/Users/Bruno Andrade/Downloads/Stephen King - It, a coisa.pdf';
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('console', (m) => console.log('[console]', m.type(), m.text()));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('reflow'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
await page.reload({ waitUntil: 'networkidle0' });
await new Promise((r) => setTimeout(r, 400));

const input = await page.$('#file-input');
const t0 = Date.now();
await input.uploadFile(file);
await page.waitForFunction(() => document.body.dataset.view === 'reader', { timeout: 120000 });
console.log('reader aberto em', Date.now() - t0, 'ms');
await new Promise((r) => setTimeout(r, 300));
await page.click('#back-btn');
const state = () =>
  page.evaluate(() => {
    const card = document.querySelector('#shelf-list .book-card');
    const img = card?.querySelector('.bc-img');
    return {
      img: img ? `${img.src.slice(0, 12)} ${img.naturalWidth}x${img.naturalHeight}` : null,
      fallback: Boolean(card?.querySelector('.book-cover--fallback')),
      meta: card?.querySelector('.book-meta')?.textContent,
    };
  });
console.log('logo apos voltar:', Date.now() - t0, 'ms', JSON.stringify(await state()));
const t = Date.now();
while (Date.now() - t < 45000) {
  await new Promise((r) => setTimeout(r, 1000));
  const s = await state();
  if (s.img) {
    console.log('capa apareceu na estante em', Date.now() - t0, 'ms', JSON.stringify(s));
    break;
  }
  if (Date.now() - t < 3000 || (Date.now() - t) % 5000 < 1000) console.log(Date.now() - t0, 'ms', JSON.stringify(s));
}
await page.screenshot({ path: 'test-pdfs/shots/_it-shelf.png' });
await browser.close();
