// Verificação da animação de virada de página (folha 3D).
// Requer o servidor em http://localhost:4173. Uso: node scripts/_scratch-flip-check.mjs
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { existsSync } from 'node:fs';

const candidates = [
  process.env.BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].filter(Boolean);
const executablePath = candidates.find((p) => existsSync(p));
if (!executablePath) {
  console.error('Nenhum Edge/Chrome encontrado.');
  process.exit(1);
}

const BASE = process.env.BASE_URL || 'http://localhost:4173';
const shotsDir = path.resolve('test-pdfs/shots-flip');
const { mkdir } = await import('node:fs/promises');
await mkdir(shotsDir, { recursive: true });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail) });
  console.log(`${ok ? '✔' : '✘'} ${name}${ok ? '' : ` — ${detail}`}`);
};

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'],
});

const consoleErrors = [];
const pageErrors = [];

try {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  page.on('pageerror', (e) => pageErrors.push(e.message));

  const indicator = () =>
    page.evaluate(() => {
      const m = /Página (\d+) de (\d+)/.exec(document.querySelector('#page-indicator')?.textContent || '');
      return m ? { page: Number(m[1]), total: Number(m[2]) } : null;
    });

  const leafInfo = () =>
    page.evaluate(() => {
      const leaf = document.querySelector('.reader-leaf');
      if (!leaf) return null;
      const anims = leaf.getAnimations({ subtree: true });
      const flow = leaf.querySelector('.reader-flow');
      const stage = document.querySelector('#reader-stage');
      // offset* são o leiaute antes da transformação (o rect seria o projéctado).
      return {
        animations: anims.length,
        playing: anims.some((a) => a.playState === 'running'),
        transform: getComputedStyle(leaf).transform,
        coversStage:
          leaf.offsetWidth === stage.offsetWidth &&
          leaf.offsetHeight === stage.offsetHeight &&
          leaf.offsetLeft === stage.offsetLeft &&
          leaf.offsetTop === stage.offsetTop,
        hasShade: Boolean(leaf.querySelector('.leaf-shade')),
        flowText: (flow?.textContent || '').slice(0, 40),
      };
    });

  const flowTransform = () => page.evaluate(() => document.querySelector('#reader-flow').style.transform);

  // Abre o PDF de exemplo
  await page.goto(BASE, { waitUntil: 'networkidle0' });
  await page.click('#sample-btn');
  await page.waitForFunction(
    () => {
      if (document.body.dataset.view !== 'reader') return false;
      const m = /Página (\d+) de (\d+)/.exec(document.querySelector('#page-indicator')?.textContent || '');
      return m && Number(m[2]) >= 2 && document.querySelectorAll('#reader-flow > *').length > 2;
    },
    { timeout: 30000 },
  );
  await wait(300);

  const start = await indicator();
  check('leitor abriu com 2+ páginas', start && start.total >= 2, JSON.stringify(start));
  check('sem folha antes de virar', (await leafInfo()) === null);

  // --- Virada para a frente (botão) ---
  const beforeNext = await flowTransform();
  await page.click('#next-page');
  await wait(120); // no meio da animação
  const midForward = await leafInfo();
  await page.screenshot({ path: path.join(shotsDir, 'forward-mid.png') });
  check('folha existe durante a virada (frente)', midForward !== null, JSON.stringify(midForward));
  check('folha tem animação rodando', midForward?.playing === true, JSON.stringify(midForward));
  check('folha cobre o palco exato', midForward?.coversStage === true, JSON.stringify(midForward));
  check('folha tem sombra', midForward?.hasShade === true);
  check('folha gira em rotateY', /matrix3d/.test(midForward?.transform || ''), midForward?.transform);
  check('fluxo por baixo já trocou (frente)', (await flowTransform()) !== beforeNext);

  await wait(600); // fim da animação
  const afterForward = await indicator();
  check('página avançou', afterForward.page === start.page + 1, JSON.stringify({ start, afterForward }));
  check('folha removida ao pousar', (await leafInfo()) === null);

  // --- Virada para trás (botão): o fluxo só troca quando a folha pousa ---
  const beforePrev = await flowTransform();
  await page.click('#prev-page');
  await wait(120);
  const midBack = await leafInfo();
  await page.screenshot({ path: path.join(shotsDir, 'back-mid.png') });
  check('folha existe durante a virada (trás)', midBack !== null);
  check('fluxo por baixo NÃO trocou ainda (trás)', (await flowTransform()) === beforePrev, await flowTransform());

  await wait(600);
  const afterPrev = await indicator();
  check('voltou à página inicial', afterPrev.page === start.page, JSON.stringify(afterPrev));
  check('fluxo trocou depois de pousar (trás)', (await flowTransform()) !== beforePrev);
  check('folha removida ao pousar (trás)', (await leafInfo()) === null);

  // --- Teclado ---
  await page.keyboard.press('ArrowRight');
  await wait(120);
  check('folha no teclado (frente)', (await leafInfo()) !== null);
  await wait(600);
  const afterKey = await indicator();
  check('avançou pelo teclado', afterKey.page === start.page + 1, JSON.stringify(afterKey));

  // --- Viradas rápidas (interrupção): duas cliques seguidos ---
  await page.click('#next-page');
  await wait(80);
  await page.click('#next-page');
  await wait(80);
  const leaves = await page.evaluate(() => document.querySelectorAll('.reader-leaf').length);
  check('uma folha por vez (interrupção)', leaves === 1, `folhas=${leaves}`);
  await wait(900);
  const afterFast = await indicator();
  check('avançou 2 páginas (cliques rápidos)', afterFast.page === start.page + 3, JSON.stringify(afterFast));
  check('nenhuma folha sobrando', (await page.evaluate(() => document.querySelectorAll('.reader-leaf').length)) === 0);

  // --- Reduced motion: sem folha, troca instantânea ---
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await wait(100);
  const rmBefore = await flowTransform();
  await page.click('#next-page');
  await wait(60);
  check('reduced motion: sem folha', (await leafInfo()) === null);
  check('reduced motion: troca instantânea', (await flowTransform()) !== rmBefore);
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);

  // --- Sumário (salto longo) não quebra ---
  await page.click('#toc-btn');
  await wait(300);
  const items = await page.evaluate(() => document.querySelectorAll('.toc-item').length);
  if (items > 1) {
    await page.evaluate((n) => document.querySelectorAll('.toc-item')[n - 1].click(), items);
    await wait(150);
    check('folha no salto do sumário', (await leafInfo()) !== null);
    await wait(700);
    check('salto do sumário concluiu sem folha', (await leafInfo()) === null);
  } else {
    check('sumário com 1+ capítulo', false, `itens=${items}`);
    await page.keyboard.press('Escape');
  }

  check('sem erros de console', consoleErrors.length === 0, consoleErrors.join(' | '));
  check('sem erros de página', pageErrors.length === 0, pageErrors.join(' | '));
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} verificações OK`);
process.exit(failed.length ? 1 : 0);
