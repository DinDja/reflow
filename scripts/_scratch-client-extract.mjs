import puppeteer from 'puppeteer-core';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
  protocolTimeout: 240000,
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const logs = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warn') logs.push(`[${m.type()}] ${m.text().slice(0, 300)}`); });
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
page.on('requestfailed', (r) => logs.push(`[requestfailed] ${r.url()} ${r.failure()?.errorText}`));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const idbBooks = () => page.evaluate(() => new Promise((resolve, reject) => {
  const req = indexedDB.open('reflow');
  req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const db = req.result;
    const tx = db.transaction(['books'], 'readonly');
    const all = tx.objectStore('books').getAll();
    tx.oncomplete = () => { db.close(); resolve(all.result.map((b) => ({
      id: b.id, title: b.doc?.title, blocks: b.doc?.blocks?.length, chars: b.doc?.stats?.chars,
      toc: b.doc?.toc?.length, cover: b.cover ? b.cover.size : 0, filename: b.doc?.filename, createdAt: b.doc?.createdAt,
    }))); };
    tx.onerror = () => reject(tx.error);
  };
}));

await page.goto('http://localhost:4173', { waitUntil: 'networkidle0' });
await page.evaluate(async () => { localStorage.removeItem('reflow.settings.v1'); const db = await import('/db.js'); await db.clearBooks(); });
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#sample-btn');

// 1) Exemplo
const t1 = Date.now();
await page.evaluate(() => document.querySelector('#sample-btn').click());
await page.waitForFunction(() => document.body.dataset.view === 'reader' && /^Página \d+ de \d+$/.test(document.querySelector('#page-indicator')?.textContent || '') && document.querySelectorAll('#reader-flow > *').length > 2, { timeout: 30000 });
console.log('exemplo: leitor em', Date.now() - t1, 'ms →', await page.evaluate(() => document.querySelector('#page-indicator').textContent));
console.log('  IDB:', JSON.stringify(await idbBooks()));
await page.click('#back-btn'); await wait(300);

// 2) attention.pdf
const [input] = await Promise.all([page.$('#file-input'), wait(50)]);
const t2 = Date.now();
await input.uploadFile(path.resolve('test-pdfs/attention.pdf'));
await page.waitForFunction(() => document.body.dataset.view === 'reader' && document.querySelector('#reader-bar-title')?.textContent.includes('Attention Is All You Need') && /^Página \d+ de \d+$/.test(document.querySelector('#page-indicator')?.textContent || ''), { timeout: 60000 });
console.log('attention: leitor em', Date.now() - t2, 'ms →', await page.evaluate(() => document.querySelector('#page-indicator').textContent + ' / ' + document.querySelector('#reader-flow').children.length + ' blocos montados'));
let books = await idbBooks();
const att = books.find((b) => /Attention/.test(b.title || ''));
console.log('  IDB:', JSON.stringify(att));
const oldAtt = JSON.parse(await readFile(process.env.TEMP + '/opencode/extract-old-attention.json', 'utf8'));
console.log('  confere com extração Node? blocos', att.blocks === oldAtt.blocks.length, 'chars', att.chars === oldAtt.stats.chars, 'toc', att.toc === oldAtt.toc.length);
await wait(1500);
books = await idbBooks();
const attCover = books.find((b) => /Attention/.test(b.title || ''));
console.log('  capa gerada (bytes):', attCover?.cover);
await page.click('#back-btn'); await wait(300);

// 3) It (PDF grande, 4.8 MB, 1291 páginas)
const itPath = 'C:/Users/Bruno Andrade/Downloads/Stephen King - It, a coisa.pdf';
const [input2] = await Promise.all([page.$('#file-input'), wait(50)]);
const t3 = Date.now();
await input2.uploadFile(itPath);
let seen = new Set();
const tPoll = setInterval(async () => {
  try {
    const s = await page.evaluate(() => ({
      processing: !document.querySelector('#processing')?.hidden,
      step: document.querySelector('#processing-steps li.is-active span')?.textContent || '',
      view: document.body.dataset.view,
      ind: document.querySelector('#page-indicator')?.textContent || '',
    }));
    const key = `${s.processing}|${s.step}|${s.view}`;
    if (!seen.has(key)) { seen.add(key); console.log(`  [it t+${Date.now() - t3}ms]`, JSON.stringify(s)); }
  } catch {}
}, 1000);
await page.waitForFunction(() => document.body.dataset.view === 'reader' && /^Página \d+ de \d+$/.test(document.querySelector('#page-indicator')?.textContent || '') && !document.querySelector('#processing')?.hidden === false, { timeout: 300000 });
clearInterval(tPoll);
console.log('It: leitor em', Date.now() - t3, 'ms →', await page.evaluate(() => document.querySelector('#page-indicator').textContent + ' / título: ' + document.querySelector('#reader-bar-title').textContent));
books = await idbBooks();
const it = books.find((b) => /It|coisa/i.test(b.title || ''));
console.log('  IDB:', JSON.stringify(it));
await wait(2500);
books = await idbBooks();
console.log('  capa gerada (bytes):', books.find((b) => /It|coisa/i.test(b.title || ''))?.cover);
console.log('logs/erros:', JSON.stringify(logs));
await browser.close();
