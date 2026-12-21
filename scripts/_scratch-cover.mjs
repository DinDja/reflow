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
page.on('requestfailed', (r) => console.log('[reqfail]', r.url(), r.failure()?.errorText));
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('reflow'); r.onsuccess = r.onerror = r.onblocked = () => res(); }));
await page.reload({ waitUntil: 'networkidle0' });
await new Promise((r) => setTimeout(r, 400));

const input = await page.$('#file-input');
const t0 = Date.now();
await input.uploadFile(file);
await page.waitForFunction(() => document.body.dataset.view === 'reader', { timeout: 120000 });
console.log('reader aberto em', Date.now() - t0, 'ms');
const poll = async (ms) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const info = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const req = indexedDB.open('reflow');
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction('books', 'readonly');
            const all = tx.objectStore('books').getAll();
            tx.oncomplete = () => {
              db.close();
              resolve(all.result.map((b) => ({ id: b.id, title: b.doc?.title, coverSize: b.cover?.size || 0, coverType: b.cover?.type || null })));
            };
          };
        }),
    );
    console.log(Date.now() - t0, 'ms', JSON.stringify(info));
    if (info.some((b) => b.coverSize > 0)) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
};
await poll(Number(process.argv[3] || 20000));
await browser.close();
