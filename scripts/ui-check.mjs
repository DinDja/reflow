// Verificação ponta a ponta da interface (viewport de celular + desktop).
// Usa o Edge/Chrome já instalado. Requer o servidor rodando em http://localhost:4173.
// Uso: node scripts/ui-check.mjs
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { mkdir, rm, writeFile, readdir, readFile } from 'node:fs/promises';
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
  console.error('Nenhum Edge/Chrome encontrado. Defina BROWSER_PATH.');
  process.exit(1);
}

const BASE = process.env.BASE_URL || 'http://localhost:4173';
const shotsDir = path.resolve('test-pdfs/shots');
await rm(shotsDir, { recursive: true, force: true });
await mkdir(shotsDir, { recursive: true });

// Um id de documento no servidor, para testar a migração do armazenamento antigo.
// Se data/docs estiver vazio, converte o PDF de exemplo uma vez para criar um.
const docsDir = path.resolve('data/docs');
const docIds = (await readdir(docsDir).catch(() => [])).filter((f) => f.endsWith('.json'));
let legacyDocId = docIds.length ? docIds.sort()[0].replace(/\.json$/, '') : null;
if (!legacyDocId) {
  try {
    const pdf = await readFile(path.resolve('public/exemplo.pdf'));
    const form = new FormData();
    form.append('pdf', new Blob([pdf], { type: 'application/pdf' }), 'exemplo.pdf');
    const res = await fetch(`${BASE}/api/convert`, { method: 'POST', body: form });
    if (res.ok) legacyDocId = (await res.json()).id || null;
  } catch {
    /* sem servidor? o teste falha adiante */
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail) });
};

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'],
});

const consoleErrors = [];
const pageErrors = [];

function watch(page) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
}

const parseIndicator = (text) => {
  const m = /Página (\d+) de (\d+)/.exec(text || '');
  return m ? { page: Number(m[1]), total: Number(m[2]) } : null;
};

try {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  watch(page);
  const cdp = await page.createCDPSession();

  const shot = (name, p = page) => p.screenshot({ path: path.join(shotsDir, `${name}.png`) });
  const overflow = (p = page) =>
    p.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    }));

  const readerInfo = () =>
    page.evaluate(() => {
      const flow = document.querySelector('#reader-flow');
      const style = getComputedStyle(flow);
      const indicator = document.querySelector('#page-indicator').textContent.trim();
      const m = /Página (\d+) de (\d+)/.exec(indicator);
      return {
        indicator,
        page: m ? Number(m[1]) : null,
        total: m ? Number(m[2]) : null,
        hint: document.querySelector('#page-hint').textContent.trim(),
        prevDisabled: document.querySelector('#prev-page').disabled,
        nextDisabled: document.querySelector('#next-page').disabled,
        barTitle: document.querySelector('#reader-bar-title').textContent.trim(),
        transform: flow.style.transform,
        scrollWidth: flow.scrollWidth,
        stageW: document.querySelector('#reader-stage').clientWidth,
        stageH: document.querySelector('#reader-stage').clientHeight,
        pageW: parseFloat(getComputedStyle(flow).getPropertyValue('--page-w')) || 0,
        pageGap: parseFloat(getComputedStyle(flow).getPropertyValue('--page-gap')) || 0,
        fontSize: style.fontSize,
        fontFamily: style.fontFamily.slice(0, 30),
        progress: document.querySelector('#progress-fill').style.width,
        blocks: document.querySelectorAll('#reader-flow > *').length,
        firstBlock: document.querySelector('#reader-flow')?.firstElementChild?.textContent?.slice(0, 24) || '',
        theme: document.documentElement.dataset.theme,
        bg: getComputedStyle(document.body).backgroundColor,
        color: style.color,
      };
    });

  const activeToc = () =>
    page.evaluate(() => document.querySelector('.toc-item.is-active')?.textContent?.trim() || null);

  const readIdb = () =>
    page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open('reflow');
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const storeNames = Array.from(db.objectStoreNames);
            const tx = db.transaction(['books', 'progress'], 'readonly');
            const books = tx.objectStore('books').getAll();
            const progress = tx.objectStore('progress').getAll();
            tx.oncomplete = () => {
              const out = {
                storeNames,
                books: books.result.map((b) => ({
                  id: b.id,
                  title: b.doc?.title,
                  blocks: b.doc?.blocks?.length,
                  pages: b.doc?.pageCount,
                  coverType: b.cover?.type || null,
                  coverSize: b.cover?.size || 0,
                })),
                progress: progress.result.map((p) => ({ id: p.id, ratio: p.ratio, page: p.page, totalPages: p.totalPages })),
              };
              db.close();
              resolve(out);
            };
            tx.onerror = () => reject(tx.error);
          };
        }),
    );

  const waitReader = async (minPages = 2) => {
    await page.waitForFunction(
      (min) => {
        if (document.body.dataset.view !== 'reader') return false;
        const m = /Página (\d+) de (\d+)/.exec(document.querySelector('#page-indicator')?.textContent || '');
        return (
          m &&
          Number(m[2]) >= min &&
          document.querySelectorAll('#reader-flow > *').length > 2 &&
          document.querySelector('#reader-stage').clientWidth > 50
        );
      },
      { timeout: 30000 },
      minPages,
    );
    await wait(250);
  };

  const waitCovers = async (count) => {
    await page.waitForFunction(
      (n) => {
        const imgs = Array.from(document.querySelectorAll('#shelf-list .bc-img'));
        return imgs.length >= n && imgs.every((img) => img.complete && img.naturalWidth > 100);
      },
      { timeout: 25000 },
      count,
    );
  };

  // -------------------------------------------------------------------------
  // 1. Home vazia
  // -------------------------------------------------------------------------
  await page.goto(BASE, { waitUntil: 'networkidle0' });
  await wait(500);
  const emptyHome = await page.evaluate(() => ({
    isEmpty: document.querySelector('#library').classList.contains('is-empty'),
    shelfHidden: document.querySelector('#shelf-section').hidden,
    dropTitle: document.querySelector('#dropzone .drop-title').textContent.trim(),
    toggleLabel: document.querySelector('#home-view [data-theme-toggle]').getAttribute('aria-label'),
    theme: document.documentElement.dataset.theme,
    ctaVisible: getComputedStyle(document.querySelector('#dropzone .drop-cta')).display !== 'none',
    panelW: Math.round(document.querySelector('#upload-card').getBoundingClientRect().width),
    panelTop: Math.round(document.querySelector('#upload-card').getBoundingClientRect().top),
  }));
  check('home vazia usa estado expandido', emptyHome.isEmpty && emptyHome.shelfHidden && emptyHome.ctaVisible, JSON.stringify(emptyHome));
  check('sem overflow horizontal (home vazia)', !(await overflow()).overflow);
  await shot('mobile-01-home-empty');

  // -------------------------------------------------------------------------
  // 2. Converter o PDF de exemplo e abrir o leitor paginado
  // -------------------------------------------------------------------------
  await page.click('#sample-btn');
  await waitReader(5);
  const reader1 = await readerInfo();
  check('leitor abriu paginado', reader1.total >= 5 && reader1.page === 1, JSON.stringify(reader1));
  check('primeira página: anterior desabilitada, próxima ativa', reader1.prevDisabled && !reader1.nextDisabled);
  check('progresso começa em 0%', reader1.progress === '0.00%' || reader1.progress === '0%', reader1.progress);
  check('leitor sem overflow horizontal', !(await overflow()).overflow);
  check('sem rolagem vertical no leitor', await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1));
  await shot('mobile-02-reader-page1');

  // Próxima página pelo botão
  await page.click('#next-page');
  await wait(450);
  const reader2 = await readerInfo();
  check('botão Próxima vira para a página 2', reader2.page === 2 && !reader2.prevDisabled, JSON.stringify(reader2));
  const movedBy = Math.abs(Number(/translateX\((-?[\d.]+)px\)/.exec(reader2.transform)?.[1]) || 0);
  const sameChunk = reader1.firstBlock === reader2.firstBlock;
  const stepOk = sameChunk
    ? Math.abs(movedBy - (reader2.pageW + reader2.pageGap)) < 0.01
    : movedBy === 0 && reader1.firstBlock !== reader2.firstBlock;
  check('fluxo deslocado em 1 passo de página (largura + respiro) ou novo trecho no topo', stepOk, `${reader2.transform} vs ${-(reader2.pageW + reader2.pageGap)} · mesmo trecho: ${sameChunk}`);
  await shot('mobile-03-reader-page2');

  // Teclado
  await page.keyboard.press('ArrowRight');
  await wait(380);
  const reader3 = await readerInfo();
  check('seta → avança para a página 3', reader3.page === 3, reader3.indicator);
  await page.keyboard.press('ArrowLeft');
  await wait(380);
  const readerKb = await readerInfo();
  check('seta ← volta para a página 2', readerKb.page === 2, readerKb.indicator);

  // Deslizar o dedo (touch)
  const swipe = async (fromX, toX) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: fromX, y: 430 }] });
    for (let i = 1; i <= 4; i++) {
      const x = fromX + ((toX - fromX) * i) / 4;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 432 }] });
      await wait(25);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await wait(420);
  };
  await swipe(330, 80);
  const afterSwipeLeft = await readerInfo();
  check('deslizar para a esquerda avança de página', afterSwipeLeft.page === 3, afterSwipeLeft.indicator);
  await swipe(80, 330);
  const afterSwipeRight = await readerInfo();
  check('deslizar para a direita volta de página', afterSwipeRight.page === 2, afterSwipeRight.indicator);

  // -------------------------------------------------------------------------
  // 3. Sumário
  // -------------------------------------------------------------------------
  await page.click('#toc-btn');
  await wait(450);
  const tocOpen = await page.evaluate(() => ({
    hidden: document.querySelector('#toc-drawer').hidden,
    locked: document.documentElement.classList.contains('no-scroll'),
    focused: document.activeElement.id,
    items: Array.from(document.querySelectorAll('#toc-list .toc-item')).map((b) => b.textContent.trim()),
  }));
  check('sumário abre com 8 capítulos', !tocOpen.hidden && tocOpen.items.length === 8, JSON.stringify(tocOpen.items));
  await shot('mobile-04-toc');

  await page.click('#toc-list .toc-item:nth-child(4)');
  await wait(900);
  const afterToc = await readerInfo();
  const tocActive = await activeToc();
  check('sumário pula para o capítulo 4', afterToc.barTitle === 'O caminho do PDF ao livro' && afterToc.page >= 3, JSON.stringify({ t: afterToc.barTitle, p: afterToc.page }));
  check('sumário fecha e marca o capítulo ativo', tocActive === '04O caminho do PDF ao livro', tocActive);
  await shot('mobile-10-reader-goto');

  // -------------------------------------------------------------------------
  // 4. Aparência: tema, fonte, paginação preservada
  // -------------------------------------------------------------------------
  const beforeSettings = await readerInfo();
  const ratioBefore = (beforeSettings.page - 1) / Math.max(1, beforeSettings.total - 1);

  await page.click('#settings-btn');
  await wait(450);
  const sheet = await page.evaluate(() => {
    const r = document.querySelector('#settings-sheet').getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), innerH: window.innerHeight, innerW: window.innerWidth };
  });
  check('painel de aparência abre como bottom sheet', sheet.bottom <= sheet.innerH + 1 && sheet.width <= sheet.innerW && sheet.top > 100, JSON.stringify(sheet));
  await shot('mobile-05-settings');

  await page.click('#theme-control [data-theme="dark"]');
  await wait(220);
  await page.click('#font-plus');
  await wait(180);
  await page.click('#font-plus');
  await wait(180);
  await page.click('#leading-control [data-leading="1.9"]');
  await wait(550);
  const afterSettingsUi = await readerInfo();
  const ratioAfter = (afterSettingsUi.page - 1) / Math.max(1, afterSettingsUi.total - 1);
  const savedSettings = await page.evaluate(() => JSON.parse(localStorage.getItem('reflow.settings.v1') || '{}'));
  check('tema escuro aplicado', afterSettingsUi.theme === 'dark' && afterSettingsUi.bg === 'rgb(20, 18, 16)', afterSettingsUi.bg);
  check('fonte aumentada para 22px', afterSettingsUi.fontSize === '22px', afterSettingsUi.fontSize);
  check('preferências salvas', savedSettings.fontSize === 22 && savedSettings.theme === 'dark' && savedSettings.leading === 1.9, JSON.stringify(savedSettings));
  check('paginação recalculada (mais páginas com fonte maior)', afterSettingsUi.total > beforeSettings.total, `${beforeSettings.total} → ${afterSettingsUi.total}`);
  check('posição relativa preservada ao mudar aparência', Math.abs(ratioAfter - ratioBefore) <= 1 / Math.max(1, afterSettingsUi.total - 1) + 0.001, `${ratioBefore.toFixed(3)} → ${ratioAfter.toFixed(3)}`);
  check('capítulo atual preservado', afterSettingsUi.barTitle === 'O caminho do PDF ao livro', afterSettingsUi.barTitle);
  await shot('mobile-06-settings-dark');

  await page.keyboard.press('Escape');
  await wait(420);
  check('Esc fecha o painel de aparência', await page.evaluate(() => document.querySelector('#settings-sheet').hidden));
  await shot('mobile-06b-reader-dark');

  // Botão de alternar tema no leitor
  const toggleLabelBefore = await page.$eval('#reader-view [data-theme-toggle]', (el) => el.getAttribute('aria-label'));
  await page.click('#reader-view [data-theme-toggle]');
  await wait(350);
  const toggle1 = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    label: document.querySelector('#reader-view [data-theme-toggle]').getAttribute('aria-label'),
    swatch: document.querySelector('#theme-control [data-theme="light"]').getAttribute('aria-pressed'),
    saved: JSON.parse(localStorage.getItem('reflow.settings.v1') || '{}').theme,
  }));
  check('botão de tema no leitor alterna escuro → claro', toggle1.theme === 'light' && toggle1.saved === 'light', JSON.stringify(toggle1));
  check('rótulo do botão atualizado', toggleLabelBefore === 'Mudar para o tema claro' && toggle1.label === 'Mudar para o tema escuro', `${toggleLabelBefore} / ${toggle1.label}`);
  check('página permanece a mesma ao trocar só o tema', (await readerInfo()).page === afterSettingsUi.page);
  await page.click('#reader-view [data-theme-toggle]');
  await wait(350);
  check('botão de tema no leitor alterna claro → escuro', await page.evaluate(() => document.documentElement.dataset.theme === 'dark' && JSON.parse(localStorage.getItem('reflow.settings.v1')).theme === 'dark'));
  const beforeBack = await readerInfo();

  // -------------------------------------------------------------------------
  // 5. Voltar: estante com capa, progresso e IndexedDB
  // -------------------------------------------------------------------------
  await page.click('#back-btn');
  await wait(400);
  await waitCovers(1);
  await wait(250);
  const shelf1 = await page.evaluate(() => {
    const card = document.querySelector('#shelf-list .book-card');
    const img = card?.querySelector('.bc-img');
    const cover = card?.querySelector('.book-cover');
    const coverRect = cover?.getBoundingClientRect();
    return {
      cards: document.querySelectorAll('#shelf-list .book-card').length,
      isEmpty: document.querySelector('#library').classList.contains('is-empty'),
      shelfHidden: document.querySelector('#shelf-section').hidden,
      count: document.querySelector('#shelf-count').textContent.trim(),
      title: card?.querySelector('.book-title')?.textContent,
      meta: card?.querySelector('.book-meta')?.textContent,
      coverNatural: img ? { w: img.naturalWidth, h: img.naturalHeight } : null,
      coverSrc: img?.src?.slice(0, 5) || null,
      coverFit: img ? getComputedStyle(img).objectFit : null,
      coverRatio: img && coverRect ? coverRect.width / coverRect.height : null,
      naturalRatio: img && img.naturalWidth ? img.naturalWidth / img.naturalHeight : null,
      hasProgressBar: Boolean(card?.querySelector('.book-progress')),
      focused: document.activeElement.className,
      theme: document.documentElement.dataset.theme,
      toggleLabel: document.querySelector('#home-view [data-theme-toggle]').getAttribute('aria-label'),
    };
  });
  check('estante mostra 1 livro com capa renderizada do PDF', shelf1.cards === 1 && !shelf1.isEmpty && shelf1.coverNatural && shelf1.coverNatural.w > 200 && shelf1.coverSrc === 'blob:', JSON.stringify(shelf1));
  check(
    'capa aparece inteira, na proporção original (sem corte)',
    shelf1.coverFit === 'contain' && shelf1.coverRatio > 0 && Math.abs(shelf1.coverRatio - shelf1.naturalRatio) < 0.02,
    JSON.stringify({ fit: shelf1.coverFit, box: shelf1.coverRatio, img: shelf1.naturalRatio }),
  );
  check('cartão mostra progresso e minutos', /% lido/.test(shelf1.meta || '') && /min/.test(shelf1.meta || ''), shelf1.meta);
  check('tema escuro persistiu na home', shelf1.theme === 'dark');
  await shot('mobile-08-home-shelf-dark');

  // Botão de tema na home: escuro → claro
  await page.click('#home-view [data-theme-toggle]');
  await wait(450);
  const homeLight = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    label: document.querySelector('#home-view [data-theme-toggle]').getAttribute('aria-label'),
    bg: getComputedStyle(document.body).backgroundColor,
    ink: getComputedStyle(document.body).color,
    metaColor: document.querySelector('.theme-toggle') ? getComputedStyle(document.querySelector('.theme-toggle')).color : null,
  }));
  check('botão de tema na home alterna escuro → claro', homeLight.theme === 'light' && homeLight.bg === 'rgb(247, 243, 234)' && homeLight.label === 'Mudar para o tema escuro', JSON.stringify(homeLight));
  await shot('mobile-07-home-shelf');
  check('estante sem overflow horizontal', !(await overflow()).overflow);

  const idb1 = await readIdb();
  check('IndexedDB tem o livro com blocos e capa', idb1.storeNames.includes('books') && idb1.storeNames.includes('progress') && idb1.books.length === 1 && idb1.books[0].coverSize > 1000 && idb1.books[0].blocks === 40, JSON.stringify({ stores: idb1.storeNames, books: idb1.books.length, cover: idb1.books[0]?.coverSize, blocks: idb1.books[0]?.blocks }));
  check('IndexedDB guardou o progresso', idb1.progress.length === 1 && idb1.progress[0].ratio > 0 && idb1.progress[0].totalPages === beforeBack.total, JSON.stringify(idb1.progress[0]));

  // -------------------------------------------------------------------------
  // 6. Recarregar: estante e preferências continuam; retomar leitura abre na página certa
  // -------------------------------------------------------------------------
  const storedRatio = idb1.progress[0].ratio;
  await page.reload({ waitUntil: 'networkidle0' });
  await waitCovers(1);
  await wait(250);
  const afterReload = await page.evaluate(() => ({
    cards: document.querySelectorAll('#shelf-list .book-card').length,
    meta: document.querySelector('#shelf-list .book-meta')?.textContent,
    progressW: document.querySelector('#shelf-list .book-progress i')?.style.width,
    theme: document.documentElement.dataset.theme,
    size: getComputedStyle(document.documentElement).getPropertyValue('--reader-size').trim(),
    shared: !document.querySelector('#library').classList.contains('is-empty') && document.querySelector('#shelf-section').hidden === false,
    dropRow: getComputedStyle(document.querySelector('#dropzone')).flexDirection === 'row',
    dropCtaDisplay: getComputedStyle(document.querySelector('#dropzone .drop-cta')).display,
  }));
  check('após recarregar, estante continua com capa e progresso', afterReload.cards === 1 && /% lido/.test(afterReload.meta || '') && afterReload.theme === 'light' && afterReload.size === '22px', JSON.stringify(afterReload));
  check('upload compacto (faixa horizontal) na home com estante', afterReload.shared && afterReload.dropRow, JSON.stringify({ shared: afterReload.shared, row: afterReload.dropRow }));

  await page.click('#shelf-list .book-cover-btn');
  await waitReader(3);
  const resumed = await readerInfo();
  const resumedRatio = (resumed.page - 1) / Math.max(1, resumed.total - 1);
  check('reabrir pelo IndexedDB retoma a posição salva', resumed.total >= 5 && Math.abs(resumedRatio - storedRatio) <= 1 / Math.max(1, resumed.total - 1) + 0.001, `${storedRatio.toFixed(3)} vs ${resumedRatio.toFixed(3)} (${resumed.indicator})`);
  check('configurações de leitura persistiram', resumed.fontSize === '22px' && resumed.theme === 'light', `${resumed.fontSize} ${resumed.theme}`);

  // -------------------------------------------------------------------------
  // 7. EPUB gerado no próprio navegador (sem servidor) e botão de tema
  // -------------------------------------------------------------------------
  await page.evaluate(() => {
    window.__epub = { blobs: [], download: null };
    const origCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      window.__epub.blobs.push(blob);
      return origCreate(blob);
    };
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__epub.download = { name: this.download, href: String(this.href).slice(0, 5) };
      window.__epub.downloads = (window.__epub.downloads || 0) + 1;
      // Não dispara o download de verdade no teste; só registra o clique.
      if (this.download) return;
      return origClick.call(this);
    };
  });
  await page.click('#epub-btn');
  await page.waitForFunction(
    () => window.__epub?.blobs?.some((b) => b.type === 'application/epub+zip') && document.querySelector('#toast')?.classList.contains('is-visible'),
    { timeout: 15000 },
  ).catch(() => {});
  await wait(350);
  const epub = await page.evaluate(async () => {
    const blob = window.__epub?.blobs?.find((b) => b.type === 'application/epub+zip');
    if (!blob) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 60000)));
    return {
      type: blob.type,
      size: blob.size,
      magic: String.fromCharCode(bytes[0], bytes[1]),
      stored: bytes[8] === 0 && bytes[9] === 0, // mimetype sem compressão (método 0)
      hasMimetype: head.includes('application/epub+zip') || head.includes('mimetype'),
      hasOpf: head.includes('OEBPS/content.opf'),
      download: window.__epub.download,
    };
  });
  const toast = await page.evaluate(() => ({ text: document.querySelector('#toast').textContent, visible: document.querySelector('#toast').classList.contains('is-visible') }));
  check(
    'EPUB gerado no navegador a partir do IndexedDB (zip válido, sem servidor)',
    Boolean(epub) && epub.type === 'application/epub+zip' && epub.magic === 'PK' && epub.size > 3000 && epub.stored && epub.hasMimetype && epub.hasOpf && epub.download?.name === 'a-arte-de-ler-no-celular.epub' && epub.download?.href === 'blob:',
    JSON.stringify(epub),
  );
  check('toast do EPUB exibido', toast.visible && /EPUB baixado/.test(toast.text), JSON.stringify(toast));

  // -------------------------------------------------------------------------
  // 8. Segundo PDF (arXiv, duas colunas) via input file
  // -------------------------------------------------------------------------
  await page.click('#back-btn');
  await wait(450);
  const input = await page.$('#file-input');
  await input.uploadFile(path.resolve('test-pdfs/attention.pdf'));
  await page.waitForFunction(
    () => document.body.dataset.view === 'reader' && document.querySelector('#reader-bar-title')?.textContent.includes('Attention Is All You Need'),
    { timeout: 45000 },
  );
  await waitReader(10);
  const arxiv = await page.evaluate(() => ({
    barTitle: document.querySelector('#reader-bar-title').textContent.trim(),
    indicator: document.querySelector('#page-indicator').textContent.trim(),
    blocks: document.querySelectorAll('#reader-flow > *').length,
    firstP: document.querySelector('#reader-flow .block-p')?.textContent.slice(0, 90),
    tocFirst: document.querySelector('#toc-list .toc-item')?.textContent.trim(),
    tocCount: document.querySelectorAll('#toc-list .toc-item').length,
    hasLicenseText: document.querySelector('#reader-flow')?.textContent.includes('Provided proper attribution') || document.querySelector('#toc-list')?.textContent.includes('Provided proper attribution'),
    theme: document.documentElement.dataset.theme,
  }));
  check('PDF real: título e páginas corretos', arxiv.barTitle === 'Attention Is All You Need' && arxiv.blocks > 2 && arxiv.blocks <= 90 && arxiv.tocCount >= 1, JSON.stringify({ b: arxiv.barTitle, n: arxiv.blocks, toc: arxiv.tocCount }));
  check('carimbo de licença do arXiv fora do texto e do sumário', arxiv.hasLicenseText === false && arxiv.tocFirst.startsWith('01Attention Is All You Need'), arxiv.tocFirst);
  check('leitor paginado do arXiv (10+ páginas)', parseIndicator(arxiv.indicator)?.total >= 10, arxiv.indicator);
  await shot('mobile-11-reader-arxiv');
  await page.click('#next-page');
  await wait(450);
  await shot('mobile-11b-reader-arxiv-p2');

  // -------------------------------------------------------------------------
  // Desktop (mesmo contexto: estante compartilhada)
  // -------------------------------------------------------------------------
  await page.click('#back-btn');
  await wait(400);
  await waitCovers(1);
  const desktop = await context.newPage();
  await desktop.setViewport({ width: 1280, height: 820, deviceScaleFactor: 1 });
  watch(desktop);
  await desktop.goto(BASE, { waitUntil: 'networkidle0' });
  await desktop.waitForSelector('#shelf-list .book-card', { timeout: 8000 });
  await wait(500);
  const desktopHome = await desktop.evaluate(() => ({
    cards: document.querySelectorAll('#shelf-list .book-card').length,
    cols: getComputedStyle(document.querySelector('#shelf-list')).gridTemplateColumns.split(' ').length,
    isEmpty: document.querySelector('#library').classList.contains('is-empty'),
    ctaDisplay: getComputedStyle(document.querySelector('#dropzone .drop-cta')).display,
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  }));
  check('desktop: estante em grade com botão de upload compacto', desktopHome.cards >= 1 && desktopHome.cols >= 3 && !desktopHome.overflow && !desktopHome.isEmpty, JSON.stringify(desktopHome));
  await desktop.screenshot({ path: path.join(shotsDir, 'desktop-01-home.png') });

  await desktop.click('#shelf-list .book-cover-btn');
  await desktop.waitForFunction(() => /de (\d+)$/.test(document.querySelector('#page-indicator')?.textContent || '') && Number(/de (\d+)$/.exec(document.querySelector('#page-indicator').textContent)[1]) >= 3, { timeout: 10000 });
  await wait(500);
  await desktop.screenshot({ path: path.join(shotsDir, 'desktop-02-reader.png') });
  const deskReader1 = await desktop.evaluate(() => ({ indicator: document.querySelector('#page-indicator').textContent.trim(), w: document.querySelector('#reader-stage').clientWidth }));
  await desktop.keyboard.press('ArrowRight');
  await wait(420);
  const deskReader2 = await desktop.evaluate(() => document.querySelector('#page-indicator').textContent.trim());
  check('desktop: leitor paginado com medida confortável e seta →', deskReader1.w <= 660 && deskReader1.indicator !== deskReader2, `${JSON.stringify(deskReader1)} → ${deskReader2}`);
  await desktop.close();

  // -------------------------------------------------------------------------
  // 9. Erro com arquivo inválido e gestão da estante
  // -------------------------------------------------------------------------
  const fakePath = path.resolve('test-pdfs/fake.pdf');
  await writeFile(fakePath, 'isto não é um pdf de verdade', 'utf8');
  await waitCovers(1);
  const countBeforeError = await page.evaluate(() => document.querySelectorAll('#shelf-list .book-card').length);
  const input2 = await page.$('#file-input');
  await input2.uploadFile(fakePath);
  await page.waitForSelector('#upload-error:not([hidden])', { timeout: 8000 });
  await wait(350);
  const fakeErr = await page.evaluate(() => ({
    error: document.querySelector('#upload-error').textContent.trim(),
    view: document.body.dataset.view,
    processingHidden: document.querySelector('#processing').hidden,
    locked: document.documentElement.classList.contains('no-scroll'),
  }));
  check('arquivo inválido mostra erro amigável e continua na estante', /não parece ser um PDF/.test(fakeErr.error) && fakeErr.view === 'home' && fakeErr.processingHidden && !fakeErr.locked, JSON.stringify(fakeErr));
  check('erro não cria cartão na estante', (await page.evaluate(() => document.querySelectorAll('#shelf-list .book-card').length)) === countBeforeError);
  await shot('mobile-13-error');

  // Capas dos dois livros geradas
  await waitCovers(2);
  await page.evaluate(() => window.scrollTo(0, 0));
  await wait(350);
  const shelf2 = await page.evaluate(() => ({
    cards: document.querySelectorAll('#shelf-list .book-card').length,
    count: document.querySelector('#shelf-count').textContent.trim(),
    titles: Array.from(document.querySelectorAll('#shelf-list .book-title')).map((el) => el.textContent),
    covers: Array.from(document.querySelectorAll('#shelf-list .bc-img')).map((img) => `${img.naturalWidth}x${img.naturalHeight}`),
  }));
  check('estante com 2 livros e 2 capas', shelf2.cards === 2 && shelf2.count === '2 livros' && shelf2.covers.every((c) => !c.startsWith('0x')), JSON.stringify(shelf2));
  await shot('mobile-12-home-two-books');

  // Remover um livro
  await page.click('#shelf-list .book-card:first-child .book-remove');
  await wait(450);
  const afterRemove = await page.evaluate(() => ({
    cards: document.querySelectorAll('#shelf-list .book-card').length,
    count: document.querySelector('#shelf-count').textContent.trim(),
    toast: document.querySelector('#toast').textContent,
  }));
  check('remover livro atualiza a estante', afterRemove.cards === 1 && afterRemove.count === '1 livro' && /saiu da estante/.test(afterRemove.toast), JSON.stringify(afterRemove));
  const idb2 = await readIdb();
  check('remover livro apaga do IndexedDB (livro + progresso)', idb2.books.length === 1 && idb2.progress.length === 1, JSON.stringify({ b: idb2.books.length, p: idb2.progress.length }));

  // Limpar estante (com confirmação)
  page.once('dialog', (dialog) => dialog.accept());
  await page.click('#clear-shelf');
  await wait(500);
  const afterClear = await page.evaluate(() => ({
    isEmpty: document.querySelector('#library').classList.contains('is-empty'),
    shelfHidden: document.querySelector('#shelf-section').hidden,
    toast: document.querySelector('#toast').textContent,
  }));
  const idb3 = await readIdb();
  check('limpar estante esvazia IndexedDB e volta ao estado inicial', afterClear.isEmpty && afterClear.shelfHidden && idb3.books.length === 0 && idb3.progress.length === 0 && /Estante limpa/.test(afterClear.toast), JSON.stringify({ afterClear, idb3: { b: idb3.books.length, p: idb3.progress.length } }));

  // -------------------------------------------------------------------------
  // 10. Migração do armazenamento antigo (localStorage → IndexedDB)
  // -------------------------------------------------------------------------
  if (legacyDocId) {
    await page.evaluate(
      (id) => {
        localStorage.setItem('reflow.recents.v1', JSON.stringify([{ id, title: 'antigo', pages: 15, minutes: 29, addedAt: Date.now() - 9000 }]));
        localStorage.setItem('reflow.progress.v1', JSON.stringify({ [id]: { ratio: 0.5, updatedAt: Date.now() - 8000 } }));
      },
      legacyDocId,
    );
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#shelf-list .book-card', { timeout: 8000 });
    await wait(500);
    const migrated = await page.evaluate(() => ({
      cards: document.querySelectorAll('#shelf-list .book-card').length,
      title: document.querySelector('#shelf-list .book-title')?.textContent,
      meta: document.querySelector('#shelf-list .book-meta')?.textContent,
      fallbackCover: Boolean(document.querySelector('#shelf-list .book-cover--fallback')),
      legacyRecents: localStorage.getItem('reflow.recents.v1'),
      legacyProgress: localStorage.getItem('reflow.progress.v1'),
    }));
    check('migração: doc antigo vira livro na estante com capa tipográfica e progresso', migrated.cards === 1 && migrated.fallbackCover && /50% lido/.test(migrated.meta || '') && migrated.legacyRecents === null && migrated.legacyProgress === null, JSON.stringify(migrated));
    await shot('mobile-14-home-migrated');

    // Livro sem capa ganha a capa original escolhendo o PDF do livro.
    const [coverChooser] = await Promise.all([page.waitForFileChooser(), page.click('#shelf-list .book-cover-set')]);
    await coverChooser.accept([path.resolve('public/exemplo.pdf')]);
    await page.waitForFunction(
      () => {
        const img = document.querySelector('#shelf-list .bc-img');
        return img && img.complete && img.naturalWidth > 100;
      },
      { timeout: 20000 },
    );
    await wait(350);
    const coverFixed = await page.evaluate(() => {
      const card = document.querySelector('#shelf-list .book-card');
      const img = card?.querySelector('.bc-img');
      const cover = card?.querySelector('.book-cover');
      const r = cover?.getBoundingClientRect();
      return {
        hasImg: Boolean(img),
        setBtnGone: !card?.querySelector('.book-cover-set'),
        fallbackGone: !card?.querySelector('.book-cover--fallback'),
        fit: img ? getComputedStyle(img).objectFit : null,
        ratio: img && r ? r.width / r.height : 0,
        naturalRatio: img && img.naturalWidth ? img.naturalWidth / img.naturalHeight : 0,
        toast: document.querySelector('#toast').textContent,
      };
    });
    const idbCover = await readIdb();
    check(
      'botão Capa do PDF gera e guarda a capa original',
      coverFixed.hasImg && coverFixed.setBtnGone && coverFixed.fallbackGone && coverFixed.fit === 'contain' && Math.abs(coverFixed.ratio - coverFixed.naturalRatio) < 0.02 && /Capa original aplicada/.test(coverFixed.toast) && idbCover.books[0]?.coverSize > 1000 && idbCover.books[0]?.coverType === 'image/jpeg',
      JSON.stringify({ coverFixed, cover: idbCover.books[0] }),
    );
    await shot('mobile-14b-home-cover-fixed');
  } else {
    check('migração: documento de teste disponível em data/docs', false, 'data/docs vazio');
  }

  // -------------------------------------------------------------------------
  // 11. Livro grande: paginação em trechos (só o trecho atual fica montado)
  // -------------------------------------------------------------------------
  const bigBook = {
    id: 'teste-livro-grande',
    title: 'Livro grande de teste',
    language: 'pt-BR',
    pageCount: 999,
    stats: { chars: 0, words: 0, readingMinutes: 900 },
    toc: [],
    blocks: [],
  };
  const paragraph =
    'Este é um parágrafo de teste com tamanho parecido com o de um livro de verdade, para que a paginação em trechos seja exercitada como em um livro longo, com várias páginas por capítulo e muitos capítulos ao longo de toda a obra. ';
  let bigChars = 0;
  for (let c = 0; c < 100; c++) {
    bigBook.blocks.push({ id: `h${c}`, type: 'h1', text: `Capítulo ${c + 1}` });
    bigBook.toc.push({ id: `h${c}`, block: bigBook.blocks.length - 1, level: 1, text: `Capítulo ${c + 1}` });
    for (let p = 0; p < 14; p++) {
      const text = `${paragraph}(${c + 1}.${p + 1})`;
      bigBook.blocks.push({ id: `p${c}_${p}`, type: 'p', text });
      bigChars += text.length;
    }
  }
  bigBook.stats.chars = bigChars;
  bigBook.stats.words = Math.round(bigChars / 5.5);
  await page.evaluate(async (book) => {
    const db = await import('/db.js');
    await db.putBook({ id: book.id, addedAt: Date.now() + 60000, updatedAt: Date.now(), cover: null, doc: book });
  }, bigBook);
  await page.reload({ waitUntil: 'networkidle0' });
  await page.waitForFunction(() => document.querySelectorAll('#shelf-list .book-card').length === 2, { timeout: 8000 });
  await page.click('#shelf-list .book-card:first-child .book-cover-btn');
  await page.waitForFunction(
    () => {
      if (document.body.dataset.view !== 'reader') return false;
      const m = /Página (\d+) de (\d+)/.exec(document.querySelector('#page-indicator')?.textContent || '');
      return m && Number(m[2]) >= 50 && document.querySelectorAll('#reader-flow > *').length > 2;
    },
    { timeout: 30000 },
  );
  await wait(200);
  const big1 = await page.evaluate(() => {
    const flow = document.querySelector('#reader-flow');
    const m = /Página (\d+) de (\d+)/.exec(document.querySelector('#page-indicator').textContent);
    return {
      page: Number(m[1]),
      total: Number(m[2]),
      mounted: flow.querySelectorAll(':scope > *').length,
      barTitle: document.querySelector('#reader-bar-title').textContent.trim(),
      transition: getComputedStyle(flow).transitionDuration,
    };
  });
  check(
    'livro grande pagina em trechos (só parte dos 1.500 blocos fica montada)',
    big1.mounted > 2 && big1.mounted <= 90 && big1.total >= 50 && big1.page === 1 && big1.barTitle === 'Capítulo 1',
    JSON.stringify(big1),
  );
  check('virada de página sem transição pesada no fluxo', big1.transition === '0s', big1.transition);

  // 5 viradas rápidas + 40 viradas em sequência (atravessa trechos)
  const bigTurns = await page.evaluate(async () => {
    const next = document.querySelector('#next-page');
    const ind = document.querySelector('#page-indicator');
    const flow = document.querySelector('#reader-flow');
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) {
      next.click();
      flow.getBoundingClientRect();
    }
    const five = performance.now() - t0;
    let switches = 0;
    let lastKey = flow.querySelector(':scope > *')?.id || '';
    for (let i = 0; i < 40; i++) {
      next.click();
      const key = flow.querySelector(':scope > *')?.id || '';
      if (key !== lastKey) {
        switches += 1;
        lastKey = key;
      }
      flow.getBoundingClientRect();
      await new Promise((r) => setTimeout(r, 0));
    }
    const m = /Página (\d+) de (\d+)/.exec(ind.textContent);
    return {
      five: Math.round(five),
      page: Number(m[1]),
      total: Number(m[2]),
      switches,
      mounted: flow.querySelectorAll(':scope > *').length,
    };
  });
  check(
    'viradas rápidas em livro grande: 5 em menos de 150 ms e 45 páginas avançadas',
    bigTurns.five < 150 && bigTurns.page === 46 && bigTurns.mounted <= 90 && bigTurns.switches >= 1,
    JSON.stringify(bigTurns),
  );

  const bigEnd = await page.evaluate(async () => {
    const next = document.querySelector('#next-page');
    const ind = document.querySelector('#page-indicator');
    const flow = document.querySelector('#reader-flow');
    // End pelo teclado
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    const m = /Página (\d+) de (\d+)/.exec(ind.textContent);
    const atEnd = {
      indicator: ind.textContent.trim(),
      isLast: m && m[1] === m[2],
      hasEnd: Boolean(document.querySelector('#reader-end')),
      nextDisabled: next.disabled,
      mounted: flow.querySelectorAll(':scope > *').length,
    };
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    return {
      atEnd,
      afterBack: ind.textContent.trim(),
      nextDisabledAfterBack: next.disabled,
      mountedAfterBack: flow.querySelectorAll(':scope > *').length,
    };
  });
  check(
    'livro grande: End vai ao fim, ArrowLeft volta uma página',
    bigEnd.atEnd.isLast && bigEnd.atEnd.hasEnd && bigEnd.atEnd.nextDisabled && bigEnd.atEnd.mounted <= 90 && bigEnd.afterBack === 'Página 799 de 800' && !bigEnd.nextDisabledAfterBack,
    JSON.stringify(bigEnd),
  );

  await page.click('#back-btn');
  await wait(450);
  await page.click('#shelf-list .book-card:first-child .book-remove');
  await wait(500);
  const afterBig = await page.evaluate(() => ({
    cards: document.querySelectorAll('#shelf-list .book-card').length,
    titles: Array.from(document.querySelectorAll('#shelf-list .book-title')).map((el) => el.textContent),
  }));
  check('livro grande de teste removido da estante', afterBig.cards === 1 && !afterBig.titles.includes('Livro grande de teste'), JSON.stringify(afterBig));
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.ok);
const summary = {
  total: checks.length,
  passed: checks.length - failed.length,
  failed,
  consoleErrors,
  pageErrors,
};
console.log(JSON.stringify(summary, null, 2));
if (failed.length || pageErrors.length) process.exitCode = 1;
