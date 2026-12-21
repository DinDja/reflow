import puppeteer from 'puppeteer-core';
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
page.on('console', (m) => console.log('[console]', m.type(), m.text().slice(0, 400)));
page.on('pageerror', (e) => console.log('[pageerror]', e.message, e.stack?.slice(0, 600)));
page.on('requestfailed', (r) => console.log('[reqfail]', r.url(), r.failure()?.errorText));
await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.waitForTimeout?.(100);
await page.click('#sample-btn');
await new Promise((r) => setTimeout(r, 6000));
console.log(await page.evaluate(() => ({
  view: document.body.dataset.view,
  indicator: document.querySelector('#page-indicator')?.textContent,
  children: document.querySelectorAll('#reader-flow > *').length,
  stageW: document.querySelector('#reader-stage')?.clientWidth,
  err: document.querySelector('#upload-error')?.textContent,
  errHidden: document.querySelector('#upload-error')?.hidden,
  processingHidden: document.querySelector('#processing')?.hidden,
  toast: document.querySelector('#toast')?.textContent,
})));
await browser.close();
