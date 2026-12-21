// Reflow — cliente (sem framework, sem build)
//
// Peças principais:
//   • Estante: livros (texto + capa) guardados no IndexedDB (./db.js)
//   • Extração: texto e blocos saem do PDF no próprio navegador (./extract.js)
//   • Capa: 1ª página do PDF desenhada no canvas com PDF.js (./cover.js)
//   • EPUB: gerado no navegador a partir do IndexedDB (./epub.js)
//   • Leitor: texto fluido em colunas CSS; cada coluna é uma página, virada
//     por botões, teclado (← →) ou deslize.
//
// Tudo roda no aparelho: nenhum PDF nem texto sai do navegador.

import * as db from './db.js';
import { renderCover } from './cover.js';

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* armazenamento indisponível (modo privado, cota etc.) */
  }
}

const prefersReducedMotion = () =>
  Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

// ---------------------------------------------------------------------------
// Constantes e estado
// ---------------------------------------------------------------------------
const KEYS = {
  settings: 'reflow.settings.v1',
  legacyRecents: 'reflow.recents.v1',
  legacyProgress: 'reflow.progress.v1',
};

const DEFAULT_SETTINGS = Object.freeze({
  fontSize: 20,
  leading: 1.65,
  font: 'serif',
  theme: 'light',
});

const FONT_MIN = 15;
const FONT_MAX = 30;
const LEADING_OPTIONS = [1.45, 1.65, 1.9];
const THEMES = ['light', 'sepia', 'dark'];
const MAX_UPLOAD_MB = 80;
// Respiro entre colunas-página: cai fora da área visível e impede que um
// resquício de pixel da página seguinte apareça na borda direita.
const PAGE_GAP = 4;
// O texto é paginado em trechos ("cadernos"): só o trecho atual fica montado no
// palco. Livros enormes (milhares de páginas) deixam de criar um layer gigante e
// a virada de página — uma folha copiada do trecho atual — continua leve.
const CHUNK_MAX_BLOCKS = 70;
const CHUNK_MAX_CHARS = 10000;
// Capítulos muito curtos (front matter, folhas de rosto…) não viram trechos de
// uma página só: só abre um trecho novo no capítulo quando o atual já tem tamanho.
const CHUNK_MIN_SPLIT_BLOCKS = 16;
const CHUNK_MIN_SPLIT_CHARS = 1800;
// Tempo de trabalho por fatia ao medir os trechos em segundo plano: o livro
// abre na hora e o resto da paginação roda entre quadros, sem travar a tela.
const PAGINATE_BUDGET_MS = 10;
// Quantos layouts (fonte/tela) ficam guardados por livro para reabrir na hora.
const MAX_CACHED_LAYOUTS = 6;

const state = {
  book: null, // livro aberto: { id, doc, cover, ... }
  shelf: [], // livros guardados no IndexedDB
  progress: {}, // { [id]: { ratio, page, totalPages, updatedAt } }
  settings: loadSettings(),

  page: 0, // página global (0 … pageCount-1)
  pageCount: 1,
  pageWidth: 0,
  pageHeight: 0,
  chunks: [], // [{ start, end, chars, last, pageCount, startPage, measured, headingsLocal }]
  chunkIndex: 0,
  headingPages: [], // [{ id, text, page }] — página global de cada título
  activeTocId: null,

  // Paginação incremental + cache
  totalChars: 0,
  paginationToken: 0,
  paginationBusy: false,
  paginateMode: null, // 'prefix' (começo do livro) | 'ratio' (retomando no meio)
  pendingRatio: null,
  pendingEnd: false,
  pendingHeadingId: null,
  // Posição "de referência" (0..1): só muda quando o leitor vira página ou abre
  // o livro. Trocar fonte/entrelinha/girar a tela usa esta âncora, então
  // arredondamentos de uma troca não se acumulam na troca seguinte.
  ratioAnchor: 0,
  readyChunks: 0,
  readyPages: 0,
  readyChars: 0,
  measuredChunks: 0,
  busyPercentShown: -1,
  paginationMap: null,
  paginationMapBook: null,

  homeScroll: 0,
  coverUrls: [],
  coverTarget: null, // cartão à espera de um PDF para gerar a capa
  progressTimer: null,
  progressDirty: false,
  processingTimers: [],
  toastTimer: null,
  lastFocused: null,

  // Virada de página (a folha que gira em torno da lombada)
  flipLeaf: null, // a folha girando no momento (ou null)
  flipApply: null, // o que fazer quando a folha pousar (virada para trás)
};

const els = {
  root: document.documentElement,
  homeView: $('#home-view'),
  readerView: $('#reader-view'),
  brandLink: $('#brand-link'),
  library: $('#library'),
  dropzone: $('#dropzone'),
  fileInput: $('#file-input'),
  coverInput: $('#cover-input'),
  sampleBtn: $('#sample-btn'),
  uploadError: $('#upload-error'),

  shelfSection: $('#shelf-section'),
  shelfCount: $('#shelf-count'),
  shelfList: $('#shelf-list'),
  clearShelf: $('#clear-shelf'),

  readerBar: $('#reader-bar'),
  readerBarTitle: $('#reader-bar-title'),
  readerViewport: $('#reader-viewport'),
  readerStage: $('#reader-stage'),
  readerFlow: $('#reader-flow'),
  measure: null, // elemento oculto que mede os trechos (criado sob demanda)
  progressFill: $('#progress-fill'),
  backBtn: $('#back-btn'),
  tocBtn: $('#toc-btn'),
  settingsBtn: $('#settings-btn'),
  epubBtn: $('#epub-btn'),
  themeToggles: $$('[data-theme-toggle]'),
  prevBtn: $('#prev-page'),
  nextBtn: $('#next-page'),
  pageIndicator: $('#page-indicator'),
  pageHint: $('#page-hint'),

  tocDrawer: $('#toc-drawer'),
  tocScrim: $('#toc-scrim'),
  tocList: $('#toc-list'),
  tocClose: $('#toc-close'),

  settingsSheet: $('#settings-sheet'),
  settingsScrim: $('#settings-scrim'),
  settingsClose: $('#settings-close'),
  settingsReset: $('#settings-reset'),
  fontMinus: $('#font-minus'),
  fontPlus: $('#font-plus'),
  fontValue: $('#font-value'),
  sizeHint: $('#size-hint'),
  leadingControl: $('#leading-control'),
  fontControl: $('#font-control'),
  themeControl: $('#theme-control'),

  processing: $('#processing'),
  processingSteps: $('#processing-steps'),
  toast: $('#toast'),
};

// ---------------------------------------------------------------------------
// Aparência (fonte, entrelinha, tema) — preferências ficam no localStorage
// ---------------------------------------------------------------------------
function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const size = Number(s.fontSize);
  s.fontSize = Number.isFinite(size) ? clamp(Math.round(size), FONT_MIN, FONT_MAX) : DEFAULT_SETTINGS.fontSize;
  s.leading = LEADING_OPTIONS.includes(Number(s.leading)) ? Number(s.leading) : DEFAULT_SETTINGS.leading;
  s.font = s.font === 'sans' ? 'sans' : 'serif';
  s.theme = THEMES.includes(s.theme) ? s.theme : DEFAULT_SETTINGS.theme;
  return s;
}

function loadSettings() {
  return normalizeSettings(loadJSON(KEYS.settings, {}));
}

function applySettings() {
  const s = state.settings;
  els.root.dataset.theme = s.theme;
  els.root.style.setProperty('--reader-size', `${s.fontSize}px`);
  els.root.style.setProperty('--reader-leading', String(s.leading));
  els.root.style.setProperty('--reader-font', s.font === 'sans' ? 'var(--ui)' : 'var(--serif)');

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const paper = getComputedStyle(els.root).getPropertyValue('--paper').trim();
    if (paper) meta.setAttribute('content', paper);
  }

  els.sizeHint.textContent = `${s.fontSize} px`;
  els.fontValue.setAttribute('aria-label', `Tamanho do texto: ${s.fontSize} pixels. Toque para restaurar.`);
  $$('button', els.leadingControl).forEach((b) =>
    b.setAttribute('aria-pressed', String(Number(b.dataset.leading) === s.leading)),
  );
  $$('button', els.fontControl).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.font === s.font)));
  $$('button', els.themeControl).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.theme === s.theme)));
  const nextTheme = s.theme === 'dark' ? 'claro' : 'escuro';
  for (const btn of els.themeToggles) {
    btn.setAttribute('aria-label', `Mudar para o tema ${nextTheme}`);
    btn.setAttribute('aria-pressed', String(s.theme === 'dark'));
    btn.title = s.theme === 'dark' ? 'Mudar para o tema claro' : 'Mudar para o tema escuro';
  }

  saveJSON(KEYS.settings, s);
}

function changeSettings(mutator) {
  const reading = Boolean(state.book) && document.body.dataset.view === 'reader';
  const ratio = reading ? state.ratioAnchor : null;
  mutator(state.settings);
  applySettings();
  if (reading) {
    // Espera o novo tamanho de fonte chegar ao layout antes de remedir as colunas.
    requestAnimationFrame(() => relayout({ ratio }));
  }
}

// ---------------------------------------------------------------------------
// Estante (IndexedDB)
// ---------------------------------------------------------------------------
function progressFor(id) {
  const p = state.progress[id];
  const ratio = clamp(Number(p?.ratio) || 0, 0, 1);
  return { ratio, percent: Math.round(ratio * 100) };
}

async function refreshShelf() {
  try {
    const [books, progress] = await Promise.all([db.listBooks(), db.getAllProgress()]);
    state.shelf = books
      .filter((b) => b && b.id && b.doc && Array.isArray(b.doc.blocks))
      .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    state.progress = progress || {};
  } catch (err) {
    console.error('[estante] falha ao carregar:', err);
  }
  renderShelf();
}

const COVER_PALETTES = [
  ['#7c2f24', '#f7e8d2'],
  ['#244a58', '#f2e8d6'],
  ['#3e3966', '#f4ebdd'],
  ['#5a4826', '#f8eed9'],
  ['#2c5343', '#f2ebd9'],
  ['#6a2f4f', '#f7e9df'],
];

function formatMinutes(total) {
  const minutes = Math.max(1, Math.round(Number(total) || 0));
  if (minutes < 90) return `${minutes} min`;
  return `${Math.round(minutes / 60)} h`;
}

function coverPalette(text) {
  let hash = 0;
  for (const ch of String(text || '')) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return COVER_PALETTES[hash % COVER_PALETTES.length];
}

function renderShelf() {
  for (const url of state.coverUrls) URL.revokeObjectURL(url);
  state.coverUrls = [];
  els.shelfList.replaceChildren();

  const empty = !state.shelf.length;
  els.library.classList.toggle('is-empty', empty);
  if (empty) {
    els.shelfSection.hidden = true;
    els.shelfCount.textContent = '';
    return;
  }

  els.shelfSection.hidden = false;
  els.shelfCount.textContent = `${state.shelf.length} ${state.shelf.length === 1 ? 'livro' : 'livros'}`;
  for (const book of state.shelf) els.shelfList.append(buildBookCard(book));
}

function buildBookCard(book) {
  const doc = book.doc || {};
  const title = doc.title || 'Documento sem título';
  const { percent } = progressFor(book.id);

  const status = percent >= 98 ? 'Concluído' : percent > 0 ? `${percent}% lido` : 'Não lido';
  const metaBits = [status];
  if (doc.stats?.readingMinutes) metaBits.push(formatMinutes(doc.stats.readingMinutes));
  if (doc.pageCount) metaBits.push(`${doc.pageCount} ${doc.pageCount === 1 ? 'pág.' : 'págs.'}`);

  const card = document.createElement('article');
  card.className = 'book-card';
  card.dataset.id = book.id;

  const hasCover = book.cover instanceof Blob && book.cover.size > 0;
  const wrap = document.createElement('div');
  wrap.className = 'book-cover-wrap';

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'book-cover-btn';
  openBtn.setAttribute('aria-label', `${percent > 0 && percent < 98 ? 'Continuar' : 'Ler'} ${title}`);

  const cover = document.createElement('span');
  cover.className = 'book-cover';
  if (hasCover) {
    const url = URL.createObjectURL(book.cover);
    state.coverUrls.push(url);
    const img = document.createElement('img');
    img.className = 'bc-img';
    img.src = url;
    img.alt = '';
    img.decoding = 'async';
    // A capa assume a proporção original da imagem: aparece inteira, sem corte.
    img.addEventListener('load', () => {
      const { naturalWidth: nw, naturalHeight: nh } = img;
      if (nw > 0 && nh > 0) cover.style.aspectRatio = `${nw} / ${nh}`;
    });
    cover.append(img);
  } else {
    cover.classList.add('book-cover--fallback');
    const [bg, ink] = coverPalette(title);
    cover.style.setProperty('--bc-bg', bg);
    cover.style.setProperty('--bc-ink', ink);

    const face = document.createElement('span');
    face.className = 'bc-fallback';
    face.setAttribute('aria-hidden', 'true');
    const mark = document.createElement('span');
    mark.className = 'bc-fallback-mark';
    mark.textContent = 'Reflow';
    const rule = document.createElement('span');
    rule.className = 'bc-fallback-rule';
    const t = document.createElement('span');
    t.className = 'bc-fallback-title';
    t.textContent = title;
    face.append(mark, rule, t);
    cover.append(face);
  }

  if (percent > 0) {
    const bar = document.createElement('span');
    bar.className = 'book-progress';
    bar.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('i');
    fill.style.width = `${percent}%`;
    bar.append(fill);
    cover.append(bar);
  }

  openBtn.append(cover);
  openBtn.addEventListener('click', () => openBook(book.id));
  wrap.append(openBtn);

  // Livro sem capa guardada (ex.: importado da versão antiga): deixa escolher o
  // PDF original para desenhar a capa de verdade a partir da 1ª página.
  if (!hasCover) {
    const setBtn = document.createElement('button');
    setBtn.type = 'button';
    setBtn.className = 'book-cover-set';
    setBtn.setAttribute('aria-label', `Usar a capa original do PDF de ${title}`);
    setBtn.title = 'Escolher o PDF original para gerar a capa';
    setBtn.innerHTML = '<svg aria-hidden="true"><use href="#i-image"></use></svg><span>Capa do PDF</span>';
    setBtn.addEventListener('click', () => pickCoverFile({ id: book.id, title, button: setBtn }));
    wrap.append(setBtn);
  }

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'book-remove';
  removeBtn.setAttribute('aria-label', `Remover ${title} da estante`);
  removeBtn.title = 'Remover da estante';
  removeBtn.innerHTML = '<svg aria-hidden="true"><use href="#i-trash"></use></svg>';
  removeBtn.addEventListener('click', () => removeBook(book.id, title));
  wrap.append(removeBtn);

  const info = document.createElement('div');
  info.className = 'book-info';
  const h3 = document.createElement('h3');
  h3.className = 'book-title';
  h3.textContent = title;
  const meta = document.createElement('p');
  meta.className = 'book-meta';
  meta.textContent = metaBits.join(' · ');
  info.append(h3, meta);

  card.append(wrap, info);
  return card;
}

async function removeBook(id, title) {
  try {
    await db.deleteBook(id);
  } catch (err) {
    console.error('[estante] falha ao remover:', err);
  }
  state.shelf = state.shelf.filter((b) => b.id !== id);
  delete state.progress[id];
  renderShelf();
  showToast(`“${truncate(title, 42)}” saiu da estante.`, 2600);
}

async function clearShelf() {
  if (!state.shelf.length) return;
  const count = state.shelf.length;
  const question =
    count === 1
      ? 'Remover o único livro da estante? O PDF original no seu computador não é afetado.'
      : `Remover todos os ${count} livros da estante? Os PDFs originais no seu computador não são afetados.`;
  if (!window.confirm(question)) return;
  try {
    await db.clearBooks();
  } catch (err) {
    console.error('[estante] falha ao limpar:', err);
  }
  state.shelf = [];
  state.progress = {};
  renderShelf();
  showToast('Estante limpa.', 2600);
}

async function openBook(id) {
  try {
    const book = await db.getBook(id);
    if (!book || !book.doc) {
      showToast('Esse livro não está mais na estante.');
      await refreshShelf();
      return;
    }
    openReader(book, state.progress[id] || null);
  } catch (err) {
    console.error('[estante] falha ao abrir:', err);
    showToast('Não foi possível abrir o livro. O armazenamento do navegador está disponível?', 4200);
  }
}

/** Traz livros/progresso da versão anterior (localStorage + JSON no servidor) para o IndexedDB. */
async function migrateLegacyStore() {
  const legacyRecents = loadJSON(KEYS.legacyRecents, []);
  const legacyProgress = loadJSON(KEYS.legacyProgress, {});
  const hasRecents = Array.isArray(legacyRecents) && legacyRecents.length > 0;
  const hasProgress = Boolean(legacyProgress && typeof legacyProgress === 'object' && Object.keys(legacyProgress).length);

  if (hasRecents) {
    let migratedAll = true;
    for (const item of legacyRecents) {
      if (!item || typeof item.id !== 'string') continue;
      try {
        const existing = await db.getBook(item.id);
        if (existing) continue;
        const res = await fetch(`/api/doc/${encodeURIComponent(item.id)}`);
        if (!res.ok) {
          migratedAll = false;
          continue;
        }
        const doc = await res.json();
        if (!doc || !Array.isArray(doc.blocks)) {
          migratedAll = false;
          continue;
        }
        await db.putBook({
          id: doc.id,
          addedAt: Number(item.addedAt) || Date.now(),
          updatedAt: Date.now(),
          cover: null,
          doc,
        });
      } catch {
        migratedAll = false;
      }
    }
    if (migratedAll) {
      try {
        localStorage.removeItem(KEYS.legacyRecents);
      } catch {
        /* ignora */
      }
    }
  }

  if (hasProgress) {
    try {
      const current = await db.getAllProgress();
      for (const [id, prog] of Object.entries(legacyProgress)) {
        if (!prog || current[id]) continue;
        await db.putProgress({
          id,
          ratio: clamp(Number(prog.ratio) || 0, 0, 1),
          updatedAt: Number(prog.updatedAt) || Date.now(),
        });
      }
      localStorage.removeItem(KEYS.legacyProgress);
    } catch {
      /* tenta de novo na próxima */
    }
  }
}

// ---------------------------------------------------------------------------
// Leitor paginado
// ---------------------------------------------------------------------------
function isSpacedCaps(text) {
  const tokens = text.trim().split(/\s+/);
  if (tokens.length < 5) return false;
  const singles = tokens.filter((t) => Array.from(t).length === 1).length;
  return singles / tokens.length > 0.6;
}

function showView(name) {
  const reader = name === 'reader';
  els.homeView.hidden = reader;
  els.readerView.hidden = !reader;
  document.body.dataset.view = reader ? 'reader' : 'home';
}

function jumpTo(top) {
  const previous = els.root.style.scrollBehavior;
  els.root.style.scrollBehavior = 'auto';
  window.scrollTo(0, Math.max(0, top));
  els.root.style.scrollBehavior = previous;
}

function currentRatio() {
  return state.pageCount > 1 ? state.page / (state.pageCount - 1) : 0;
}

function makeBlockElement(block) {
  let el;
  if (block.type === 'p') {
    el = document.createElement('p');
    el.className = 'block-p';
  } else if (block.type === 'label') {
    el = document.createElement('p');
    el.className = `block-label${isSpacedCaps(block.text) ? ' is-spaced' : ''}`;
  } else {
    const tag = ['h1', 'h2', 'h3'].includes(block.type) ? block.type : 'p';
    el = document.createElement(tag);
    el.className = `block-${tag}`;
    if (block.id) el.id = block.id;
  }
  el.textContent = block.text;
  return el;
}

function createEndCard() {
  const end = document.createElement('div');
  end.className = 'reader-end';
  end.id = 'reader-end';
  const rule = document.createElement('span');
  rule.className = 'end-rule';
  rule.setAttribute('aria-hidden', 'true');
  const endLabel = document.createElement('p');
  endLabel.className = 'end-label';
  endLabel.textContent = 'Fim do livro';
  const homeBtn = document.createElement('button');
  homeBtn.type = 'button';
  homeBtn.className = 'btn btn-ghost';
  homeBtn.id = 'home-end-btn';
  homeBtn.textContent = 'Voltar à estante';
  homeBtn.addEventListener('click', goHome);
  end.append(rule, endLabel, homeBtn);
  return end;
}

/**
 * Divide os blocos em trechos que caibam confortavelmente em algumas páginas.
 * Um trecho novo começa em cada capítulo (h1, junto com o kicker/label que vem
 * logo antes dele) quando o trecho atual já tem tamanho; capítulos curtos
 * seguem juntos. Dentro de capítulos longos ou em documentos sem títulos, um
 * trecho novo começa a cada ~70 blocos / 10 mil caracteres — de preferência
 * antes de um título, para não deixá-lo órfão no fim do trecho.
 *
 * Só guarda os índices e o tamanho em caracteres; os elementos são criados sob
 * demanda (ao medir ou ao montar o trecho no palco).
 */
function buildChunks(doc) {
  const blocks = Array.isArray(doc.blocks) ? doc.blocks : [];
  const chunks = [];
  const isHeading = (b) => Boolean(b) && (b.type === 'h1' || b.type === 'h2' || b.type === 'h3');
  const isHeadingLike = (b) => isHeading(b) || (b && b.type === 'label');

  // Início de cada capítulo: o h1 e, se houver, os kickers logo antes dele.
  const chapterStarts = new Set();
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i]?.type !== 'h1') continue;
    let at = i;
    while (at > 0 && blocks[at - 1]?.type !== 'h1' && isHeadingLike(blocks[at - 1])) at -= 1;
    chapterStarts.add(at);
  }

  const push = (start, end, chars) => {
    chunks.push({
      start,
      end,
      chars,
      last: end >= blocks.length,
      pageCount: 0,
      startPage: 0,
      measured: false,
      headingsLocal: null,
    });
  };

  let start = 0;
  let chars = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const count = i - start;
    if (count > 0 && chapterStarts.has(i) && (count >= CHUNK_MIN_SPLIT_BLOCKS || chars >= CHUNK_MIN_SPLIT_CHARS)) {
      push(start, i, chars);
      start = i;
      chars = 0;
    } else if (count > 0 && (count >= CHUNK_MAX_BLOCKS || chars >= CHUNK_MAX_CHARS)) {
      const prev = blocks[i - 1];
      const hard = count >= CHUNK_MAX_BLOCKS + 16 || chars >= CHUNK_MAX_CHARS * 1.3;
      if (!isHeadingLike(prev) && (isHeading(block) || hard)) {
        push(start, i, chars);
        start = i;
        chars = 0;
      }
    }
    chars += String(block?.text || '').length;
  }
  push(start, blocks.length, chars);
  return chunks;
}

/** Cria os elementos do trecho (e devolve os títulos dele, na ordem). */
function buildChunkNodes(chunk) {
  const blocks = state.book?.doc?.blocks || [];
  const nodes = [];
  const headings = [];
  for (let i = chunk.start; i < chunk.end; i++) {
    const block = blocks[i];
    const el = makeBlockElement(block);
    nodes.push(el);
    if (block && (block.type === 'h1' || block.type === 'h2' || block.type === 'h3')) headings.push(el);
  }
  // O cartão "Fim do livro" faz parte do último trecho.
  if (chunk.last) nodes.push(createEndCard());
  return { nodes, headings };
}

function buildReader(book) {
  const doc = book.doc;
  const lang = doc.language || 'pt-BR';
  // O idioma fica no palco para valer também para o medidor (hifenização igual).
  els.readerStage.setAttribute('lang', lang);
  els.readerFlow.setAttribute('lang', lang);
  els.readerFlow.style.transform = 'translateX(0px)';
  els.readerFlow.replaceChildren();
  els.measure?.replaceChildren();

  cancelPagination();
  state.chunks = buildChunks(doc);
  state.totalChars = state.chunks.reduce((sum, c) => sum + c.chars, 0);
  state.chunkIndex = 0;
  state.headingPages = [];
  state.activeTocId = null;
  state.page = 0;
  state.pageCount = 1;
  state.pageWidth = 0;
  state.pageHeight = 0;
  state.readyChunks = 0;
  state.readyPages = 0;
  state.readyChars = 0;
  state.measuredChunks = 0;
  state.paginationMap = null;
  state.paginationMapBook = null;
  // Enquanto o primeiro quadro do leitor não é paginado, não mostra "Página 1 de 1".
  els.readerBarTitle.textContent = doc.title || 'Documento';
  els.pageIndicator.textContent = 'Preparando…';
  els.pageHint.textContent = 'Abrindo o livro';
  els.prevBtn.disabled = true;
  els.nextBtn.disabled = true;
  els.progressFill.style.width = '0%';
  buildToc(doc);
}

function buildToc(doc) {
  els.tocList.replaceChildren();
  const toc = Array.isArray(doc.toc) ? doc.toc : [];

  if (!toc.length) {
    const empty = document.createElement('p');
    empty.className = 'toc-empty';
    empty.textContent =
      'Este documento não tem títulos detectáveis. As páginas seguem em sequência — use os botões, as setas ou deslize para virar.';
    els.tocList.append(empty);
    return;
  }

  let chapterNumber = 0;
  for (const entry of toc) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toc-item';
    btn.dataset.level = String(entry.level);
    btn.dataset.target = entry.id;

    const num = document.createElement('span');
    num.className = 'toc-num';
    if (entry.level === 1) {
      chapterNumber += 1;
      num.textContent = String(chapterNumber).padStart(2, '0');
    } else {
      num.textContent = '·';
    }

    const label = document.createElement('span');
    label.textContent = entry.text;

    btn.append(num, label);
    btn.addEventListener('click', () => {
      closeToc();
      goToHeading(entry.id);
    });
    els.tocList.append(btn);
  }
}

// Devolve o controle ao navegador sem o mínimo de ~4 ms dos timers.
const yieldChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
const yieldQueue = [];
if (yieldChannel) {
  yieldChannel.port1.onmessage = () => {
    const resolve = yieldQueue.shift();
    if (resolve) resolve();
  };
}
function yieldToMain() {
  if (typeof scheduler !== 'undefined' && scheduler && typeof scheduler.yield === 'function') return scheduler.yield();
  if (!yieldChannel) return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    yieldQueue.push(resolve);
    yieldChannel.port2.postMessage(0);
  });
}

/** Interrompe a paginação em segundo plano (troca de livro, tela ou fonte). */
function cancelPagination() {
  state.paginationToken += 1;
  state.paginationBusy = false;
  state.paginateMode = null;
  state.pendingRatio = null;
  state.pendingEnd = false;
  state.pendingHeadingId = null;
  state.busyPercentShown = -1;
}

function findChunkForPage(page, count = state.chunks.length) {
  let lo = 0;
  let hi = Math.max(0, count - 1);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (state.chunks[mid].startPage <= page) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function localPage() {
  const chunk = state.chunks[state.chunkIndex];
  if (!chunk) return 0;
  return clamp(state.page - chunk.startPage, 0, chunk.pageCount - 1);
}

function goToHeading(id) {
  if (state.paginationBusy && state.paginateMode === 'ratio') {
    state.pendingHeadingId = id;
    return;
  }
  const heading = state.headingPages.find((h) => h.id === id);
  if (heading) {
    goToPage(heading.page);
    return;
  }
  if (state.paginationBusy) state.pendingHeadingId = id;
}

/** Mede a área disponível e publica as variáveis de página no palco (herdadas pelo fluxo e pelo medidor). */
function measureStage() {
  // Usa a largura fracionária real do palco (ex.: 353,21875 px) para que a
  // coluna seguinte comece exatamente na borda e não "vaze" na página atual.
  // Arredonda para baixo em 1/64 px para garantir que nada apareça na borda.
  const rect = els.readerStage.getBoundingClientRect();
  const w = Math.floor(rect.width * 64) / 64;
  const h = Math.floor(rect.height * 64) / 64;
  if (w < 40 || h < 40) return false;
  state.pageWidth = w;
  state.pageHeight = h;
  els.readerStage.style.setProperty('--page-w', `${w}px`);
  els.readerStage.style.setProperty('--page-h', `${h}px`);
  els.readerStage.style.setProperty('--page-gap', `${PAGE_GAP}px`);
  return true;
}

/** Distância entre o início de uma página e o da seguinte. */
function pageStep() {
  return state.pageWidth + PAGE_GAP;
}

function ensureMeasurer() {
  if (els.measure && els.measure.isConnected) return els.measure;
  const m = document.createElement('div');
  m.className = 'reader-flow reader-measure';
  m.id = 'reader-measure';
  m.setAttribute('aria-hidden', 'true');
  els.readerStage.append(m);
  els.measure = m;
  return m;
}

// ---------------------------------------------------------------------------
// Medição dos trechos: uma fatia por vez, em segundo plano
// ---------------------------------------------------------------------------
function layoutSignature() {
  const s = state.settings;
  return [
    'v1',
    state.book?.doc?.language || 'pt',
    `${state.pageWidth.toFixed(2)}x${state.pageHeight.toFixed(2)}`,
    `f${s.fontSize}`,
    `l${s.leading}`,
    s.font,
    `g${PAGE_GAP}`,
  ].join('|');
}

function isValidCachedPagination(cached) {
  const chunks = state.chunks;
  if (!cached || !Array.isArray(cached.pages) || cached.pages.length !== chunks.length) return false;
  for (const n of cached.pages) if (!Number.isInteger(n) || n < 1) return false;
  if (!Array.isArray(cached.headings) || cached.headings.length !== chunks.length) return false;
  for (const list of cached.headings) if (!Array.isArray(list)) return false;
  return true;
}

async function getCachedPagination(bookId, signature) {
  if (state.paginationMapBook !== bookId) {
    let layouts = null;
    try {
      layouts = await db.getPagination(bookId);
    } catch (err) {
      console.warn('[paginação] cache indisponível:', err?.message || err);
    }
    if (state.paginationMapBook !== bookId) {
      state.paginationMapBook = bookId;
      state.paginationMap = layouts && typeof layouts === 'object' ? layouts : {};
    }
  }
  const cached = state.paginationMap ? state.paginationMap[signature] : null;
  return isValidCachedPagination(cached) ? cached : null;
}

function applyCachedPagination(cached) {
  state.chunks.forEach((chunk, i) => {
    chunk.pageCount = cached.pages[i];
    chunk.headingsLocal = cached.headings[i];
    chunk.measured = true;
  });
}

function savePagination(signature) {
  const book = state.book;
  if (!book || !state.paginationMap || !state.chunks.length) return;
  const layouts = state.paginationMap;
  layouts[signature] = {
    pages: state.chunks.map((c) => c.pageCount),
    headings: state.chunks.map((c) => (c.headingsLocal || []).map((h) => ({ id: h.id, text: h.text, local: h.local }))),
    at: Date.now(),
  };
  const keys = Object.keys(layouts).sort((a, b) => (Number(layouts[b]?.at) || 0) - (Number(layouts[a]?.at) || 0));
  for (const key of keys.slice(MAX_CACHED_LAYOUTS)) delete layouts[key];
  db.putPagination(book.id, layouts).catch((err) => console.warn('[paginação] não foi possível guardar:', err?.message || err));
}

/**
 * Mede um trecho no mesmo layout do palco (largura, altura e colunas iguais) e
 * anota páginas do trecho e a posição local de cada título. Só um trecho fica no
 * medidor por vez; os elementos são recriados sob demanda (sem guardar DOM).
 */
function measureChunkInDom(chunk, measurer) {
  if (chunk.measured) return;
  const { nodes, headings } = buildChunkNodes(chunk);
  measurer.replaceChildren(...nodes);
  const step = pageStep();
  // scrollWidth = N × página + (N − 1) × respiro  →  N = (scrollWidth + respiro) / passo
  const pages = Math.max(1, Math.round((measurer.scrollWidth + PAGE_GAP) / step));
  const last = pages - 1;
  const headingsLocal = [];
  if (headings.length) {
    const baseLeft = measurer.getBoundingClientRect().left;
    for (const el of headings) {
      const left = el.getBoundingClientRect().left - baseLeft;
      headingsLocal.push({ id: el.id, text: el.textContent, local: clamp(Math.round(left / step), 0, last) });
    }
  }
  measurer.replaceChildren();
  chunk.pageCount = pages;
  chunk.headingsLocal = headingsLocal;
  chunk.measured = true;
  state.measuredChunks += 1;
}

/** Páginas acumuladas, página inicial de cada trecho e página global de cada título. */
function rebuildPageIndex() {
  let start = 0;
  const headingPages = [];
  for (const chunk of state.chunks) {
    chunk.startPage = start;
    start += chunk.pageCount;
    if (chunk.headingsLocal && chunk.headingsLocal.length) {
      for (const h of chunk.headingsLocal) {
        headingPages.push({ id: h.id, text: h.text, page: chunk.startPage + h.local });
      }
    }
  }
  state.pageCount = Math.max(1, start);
  state.headingPages = headingPages;
}

/**
 * Avança o "prefixo pronto": trechos medidos em sequência desde o começo do
 * livro. Enquanto a paginação roda, as páginas desse prefixo já são navegáveis.
 */
function bumpReady() {
  while (state.readyChunks < state.chunks.length && state.chunks[state.readyChunks].measured) {
    const chunk = state.chunks[state.readyChunks];
    chunk.startPage = state.readyPages;
    if (chunk.headingsLocal && chunk.headingsLocal.length) {
      for (const h of chunk.headingsLocal) {
        state.headingPages.push({ id: h.id, text: h.text, page: chunk.startPage + h.local });
      }
    }
    state.readyPages += chunk.pageCount;
    state.readyChars += chunk.chars;
    state.readyChunks += 1;
  }
}

function estimatedTotalPages() {
  if (!state.readyChars || state.readyChars >= state.totalChars) return Math.max(1, state.readyPages);
  return Math.max(state.readyPages, Math.round((state.readyPages * state.totalChars) / state.readyChars));
}

function paginationPercent() {
  const total = state.chunks.length;
  return total ? Math.round((state.measuredChunks / total) * 100) : 100;
}

/** Posição relativa (0..1) do que está sendo lido, mesmo durante a paginação. */
function readingRatio() {
  if (state.paginationBusy) {
    if (state.pendingRatio != null) return clamp(state.pendingRatio, 0, 1);
    const total = estimatedTotalPages();
    return total > 1 ? clamp(state.page / (total - 1), 0, 1) : 0;
  }
  return currentRatio();
}

/** Trecho estimado para uma proporção do livro (caracteres ≈ páginas). */
function estimateChunkForRatio(ratio) {
  const chunks = state.chunks;
  const target = clamp(ratio, 0, 1) * state.totalChars;
  let acc = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (acc + chunks[i].chars >= target) return { index: i, charsBefore: acc };
    acc += chunks[i].chars;
  }
  return { index: Math.max(0, chunks.length - 1), charsBefore: Math.max(0, state.totalChars - (chunks[chunks.length - 1]?.chars || 0)) };
}

/**
 * Recalcula a paginação depois de abrir o livro, mudar fonte, entrelinha ou
 * tamanho da janela. `ratio` (0..1) mantém a posição relativa; `page` força uma
 * página específica.
 *
 * - Com paginação guardada para este layout: aplica na hora (nenhuma medição).
 * - Sem cache: mede o primeiro trecho (ou o estimado pela proporção) e já mostra
 *   texto; o resto é medido em fatias de ~10 ms entre quadros.
 */
async function relayout(options = {}) {
  if (!state.book || document.body.dataset.view !== 'reader') return;
  if (!measureStage()) return;
  const flow = els.readerFlow;
  const book = state.book;

  cancelPagination();
  settleFlip();
  const token = state.paginationToken;
  const alive = () => token === state.paginationToken;

  // Cada layout tem a sua paginação: zera as medições dos trechos.
  for (const chunk of state.chunks) {
    chunk.startPage = 0;
    chunk.pageCount = 0;
    chunk.measured = false;
    chunk.headingsLocal = null;
  }
  state.headingPages = [];
  state.readyChunks = 0;
  state.readyPages = 0;
  state.readyChars = 0;
  state.measuredChunks = 0;

  // O trecho que estava no palco sai antes de medir (os nós são recriados sob demanda).
  flow.replaceChildren();
  els.measure?.replaceChildren();

  const signature = layoutSignature();
  const ratio = options.ratio != null ? clamp(Number(options.ratio) || 0, 0, 1) : null;

  const cached = await getCachedPagination(book.id, signature);
  if (!alive()) return;

  if (cached) {
    applyCachedPagination(cached);
    rebuildPageIndex();
    state.measuredChunks = state.chunks.length;
    const total = state.pageCount;
    let target;
    if (options.page != null) target = options.page;
    else if (ratio != null) target = total > 1 ? Math.round(ratio * (total - 1)) : 0;
    else target = state.page;
    state.page = clamp(target, 0, total - 1);
    state.chunkIndex = findChunkForPage(state.page);
    if (options.page != null) state.ratioAnchor = currentRatio();
    renderCurrentChunk();
    updatePageUi();
    updateChapterUi();
    markProgressDirty();
    return;
  }

  const measurer = ensureMeasurer();

  if (options.page == null && ratio != null && ratio > 0) {
    // Retomando no meio do livro sem paginação guardada: estima o trecho pela
    // proporção de caracteres, mede e mostra já o texto nessa região. O resto é
    // medido em segundo plano e a página exata é aplicada ao final.
    const estimate = estimateChunkForRatio(ratio);
    const chunk = state.chunks[estimate.index];
    measureChunkInDom(chunk, measurer);
    let local = 0;
    if (chunk.pageCount > 1) {
      const within = Math.max(0, ratio * state.totalChars - estimate.charsBefore);
      local = clamp(Math.floor((within / Math.max(1, chunk.chars)) * chunk.pageCount), 0, chunk.pageCount - 1);
    }
    state.chunkIndex = estimate.index;
    state.page = local;
    state.pageCount = Math.max(1, chunk.pageCount);
    state.paginationBusy = true;
    state.paginateMode = 'ratio';
    state.pendingRatio = ratio;
    state.busyPercentShown = -1;
    renderCurrentChunk();
    updatePageUi();
    updateChapterUi();
    await paginateInBackground(token, { mode: 'ratio', ratio, signature });
    return;
  }

  // Começo do livro (ou página específica): mede o primeiro trecho e já mostra.
  measureChunkInDom(state.chunks[0], measurer);
  bumpReady();
  let target = 0;
  if (options.page != null) target = options.page;
  else if (ratio != null && state.readyPages > 1) target = Math.round(ratio * (state.readyPages - 1));
  state.page = clamp(target, 0, Math.max(0, state.readyPages - 1));
  state.chunkIndex = findChunkForPage(state.page, state.readyChunks);
  state.paginationBusy = state.chunks.length > 1;
  state.paginateMode = 'prefix';
  state.pendingRatio = null;
  state.busyPercentShown = -1;
  renderCurrentChunk();
  updatePageUi();
  updateChapterUi();
  // Livros pequenos terminam a medição nesta mesma tarefa (e já saem com o total final).
  await paginateInBackground(token, { mode: 'prefix', ratio, signature });
}

/**
 * Mede os trechos que faltam em fatias de PAGINATE_BUDGET_MS, devolvendo o
 * controle ao navegador entre elas para a tela continuar respondendo.
 */
async function paginateInBackground(token, { mode, ratio, signature }) {
  const chunks = state.chunks;
  const measurer = ensureMeasurer();
  const alive = () => token === state.paginationToken;
  let sliceStart = performance.now();

  for (let i = 0; i < chunks.length; i++) {
    if (chunks[i].measured) continue;
    measureChunkInDom(chunks[i], measurer);
    if (mode === 'prefix') bumpReady();

    if (performance.now() - sliceStart >= PAGINATE_BUDGET_MS) {
      if (alive()) {
        if (mode === 'ratio') {
          const pct = paginationPercent();
          if (pct !== state.busyPercentShown) {
            state.busyPercentShown = pct;
            updatePageUi();
          }
        } else {
          updatePageUi();
        }
      }
      await yieldToMain();
      if (!alive()) return;
      sliceStart = performance.now();
    }
  }

  if (measurer.isConnected) measurer.replaceChildren();
  if (!alive()) return;
  finishPagination(token, { mode, ratio, signature });
}

function finishPagination(token, { mode, ratio, signature }) {
  if (token !== state.paginationToken) return;
  settleFlip();
  rebuildPageIndex();
  state.readyChunks = state.chunks.length;
  state.readyPages = state.pageCount;
  state.readyChars = state.totalChars;
  state.measuredChunks = state.chunks.length;
  state.paginationBusy = false;
  state.paginateMode = null;
  state.pendingRatio = null;

  let target;
  const pendingHeading = state.pendingHeadingId ? state.headingPages.find((h) => h.id === state.pendingHeadingId) : null;
  const pendingEnd = state.pendingEnd;
  if (pendingHeading) target = pendingHeading.page;
  else if (pendingEnd) target = state.pageCount - 1;
  else if (mode === 'ratio') target = state.pageCount > 1 ? Math.round(ratio * (state.pageCount - 1)) : 0;
  // No modo prefixo o índice absoluto já alcançado não muda com o total final.
  else target = state.page;
  state.pendingHeadingId = null;
  state.pendingEnd = false;

  state.page = clamp(target, 0, state.pageCount - 1);
  state.chunkIndex = findChunkForPage(state.page);
  // Retomando por proporção mantém a âncora original; nos demais casos a âncora
  // passa a ser a página em que o leitor realmente ficou.
  if (mode !== 'ratio' || pendingHeading || pendingEnd) state.ratioAnchor = currentRatio();
  renderCurrentChunk();
  updatePageUi();
  updateChapterUi();
  markProgressDirty();
  savePagination(signature);
}

function renderCurrentChunk() {
  const flow = els.readerFlow;
  const chunk = state.chunks[state.chunkIndex];
  if (!chunk) {
    flow.replaceChildren();
    return;
  }
  const { nodes } = buildChunkNodes(chunk);
  flow.replaceChildren(...nodes);
  flow.style.transform = `translateX(${-localPage() * pageStep()}px)`;
}

// O fluxo em si troca de página no mesmo quadro; a animação vem da folha que
// cobre o palco (animateFlipLeaf abaixo), movida só por transform.
function applyTransform() {
  els.readerFlow.style.transform = `translateX(${-localPage() * pageStep()}px)`;
}

// ---------------------------------------------------------------------------
// Virada de página: uma folha girando em torno da lombada
// ---------------------------------------------------------------------------
//
// Cada virada recorta uma cópia do texto (a "folha") que cobre o palco exato e
// gira em torno da borda esquerda — o mesmo eixo da lombada de um livro:
//   • para a frente: a página atual levanta para a esquerda e revela a nova
//     página por baixo;
//   • para trás: a página de destino se desenrola da lombada por cima da atual,
//     e o fluxo só troca quando a folha pousa.
// Só o transform da folha é animado (GPU), e a folha é uma cópia pequena do
// trecho atual — leve até no celular. Com "reduzir movimento" ligado, a virada
// continua instantânea, como antes.

const FLIP_DURATION_MS = 450;
const FLIP_EASING = 'cubic-bezier(0.45, 0, 0.25, 1)';

/** Recorta a folha com o texto atual, posicionada na página corrente. */
function buildFlipLeaf() {
  const chunk = state.chunks[state.chunkIndex];
  if (!chunk) return null;

  const leaf = document.createElement('div');
  leaf.className = 'reader-leaf';
  leaf.setAttribute('aria-hidden', 'true');

  // A folha mora no palco (dentro do viewport, para a perspectiva 3D não ser
  // cortada pelo overflow) e herda as variáveis de página do palco.
  const stageStyle = getComputedStyle(els.readerStage);
  for (const name of ['--page-w', '--page-h', '--page-gap']) {
    leaf.style.setProperty(name, stageStyle.getPropertyValue(name));
  }

  const flow = document.createElement('article');
  flow.className = 'reader-flow';
  flow.lang = els.readerFlow.lang || 'pt-BR';
  flow.append(...buildChunkNodes(chunk).nodes);
  flow.style.transform = `translateX(${-localPage() * pageStep()}px)`;
  leaf.append(flow);

  const shade = document.createElement('div');
  shade.className = 'leaf-shade';
  leaf.append(shade);

  // Cobre o palco exato, onde quer que ele esteja dentro do viewport.
  const stage = els.readerStage.getBoundingClientRect();
  const host = els.readerViewport.getBoundingClientRect();
  leaf.style.left = `${stage.left - host.left}px`;
  leaf.style.top = `${stage.top - host.top}px`;
  leaf.style.width = `${stage.width}px`;
  leaf.style.height = `${stage.height}px`;

  return leaf;
}

function removeFlipLeaf() {
  const leaf = state.flipLeaf;
  if (!leaf) return;
  state.flipLeaf = null;
  for (const anim of leaf.getAnimations({ subtree: true })) anim.cancel();
  leaf.remove();
}

/** Conclui uma virada em andamento antes de uma nova virada ou repaginação. */
function settleFlip() {
  const pending = state.flipApply;
  state.flipApply = null;
  if (!pending && !state.flipLeaf) return;
  removeFlipLeaf();
  pending?.();
}

/** Gira a folha em torno da lombada esquerda e a remove ao pousar. */
function animateFlipLeaf(leaf, forward) {
  els.readerViewport.append(leaf);
  state.flipLeaf = leaf;

  const timing = { duration: FLIP_DURATION_MS, easing: FLIP_EASING, fill: 'forwards' };
  const spin = leaf.animate(
    [
      { transform: `perspective(1600px) rotateY(${forward ? 0 : -90}deg)` },
      { transform: `perspective(1600px) rotateY(${forward ? -90 : 0}deg)` },
    ],
    timing,
  );
  // Sombra que sobe com a folha: mais escura junto à lombada no meio da virada.
  leaf.querySelector('.leaf-shade')?.animate(
    [{ opacity: 0 }, { opacity: 1, offset: 0.55 }, { opacity: 0 }],
    timing,
  );

  spin.finished
    .then(() => {
      // Ao pousar, a folha sai e o fluxo assume a página de destino no mesmo
      // quadro — a troca é invisível.
      const pending = state.flipApply;
      state.flipApply = null;
      pending?.();
      if (state.flipLeaf === leaf) state.flipLeaf = null;
      leaf.remove();
    })
    .catch(() => {
      /* interrompida: quem cancelou (settleFlip) já cuidou do resto */
    });
}

function goToPage(index) {
  // Enquanto a posição inicial (retomada no meio) ainda está sendo localizada,
  // a navegação espera — leva poucos instantes.
  if (state.paginationBusy && state.paginateMode === 'ratio') return;
  // Uma virada anterior, se ainda gira, pousa antes de começar outra.
  settleFlip();
  const busy = state.paginationBusy;
  const total = busy ? Math.max(1, state.readyPages) : state.pageCount;
  const target = clamp(index, 0, Math.max(0, total - 1));
  if (target === state.page) return;
  const chunkIndex = findChunkForPage(target, busy ? state.readyChunks : state.chunks.length);
  const sameChunk = chunkIndex === state.chunkIndex;
  const forward = target > state.page;
  const animate = !prefersReducedMotion();

  const setPageState = () => {
    state.page = target;
    state.chunkIndex = chunkIndex;
    if (state.pendingEnd) state.pendingEnd = false;
    if (state.pendingHeadingId) state.pendingHeadingId = null;
  };
  // Dentro do mesmo trecho basta deslocar; ao trocar de trecho, monta o novo
  // trecho já na página certa.
  const commitPage = () => (sameChunk ? applyTransform() : renderCurrentChunk());

  if (animate && forward) {
    // A folha é recortada com a página atual antes de qualquer mudança; a nova
    // página aparece por baixo conforme a folha levanta.
    const leaf = buildFlipLeaf();
    setPageState();
    commitPage();
    if (leaf) animateFlipLeaf(leaf, true);
  } else if (animate) {
    // Para trás: o fluxo só troca quando a folha com a página de destino
    // pousar, desenrolando-se por cima da atual.
    setPageState();
    const leaf = buildFlipLeaf();
    if (leaf) {
      state.flipApply = commitPage;
      animateFlipLeaf(leaf, false);
    } else {
      commitPage();
    }
  } else {
    setPageState();
    commitPage();
  }

  state.ratioAnchor = readingRatio();
  updatePageUi();
  updateChapterUi();
  markProgressDirty();
}

function updatePageUi() {
  const busy = state.paginationBusy;
  const mode = state.paginateMode;

  if (busy && mode === 'ratio') {
    els.pageIndicator.textContent = `Preparando… ${paginationPercent()}%`;
    els.prevBtn.disabled = true;
    els.nextBtn.disabled = true;
    els.progressFill.style.width = `${(readingRatio() * 100).toFixed(2)}%`;
    els.pageHint.textContent = 'Localizando a página';
    return;
  }

  const ratio = readingRatio();
  els.progressFill.style.width = `${(clamp(ratio, 0, 1) * 100).toFixed(2)}%`;

  if (busy) {
    const ready = Math.max(1, state.readyPages);
    els.pageIndicator.textContent = `Página ${state.page + 1} de ~${estimatedTotalPages()}`;
    els.prevBtn.disabled = state.page <= 0;
    els.nextBtn.disabled = state.page >= ready - 1;
    els.pageHint.textContent = `Preparando… ${paginationPercent()}%`;
    return;
  }

  const total = state.pageCount;
  els.pageIndicator.textContent = `Página ${state.page + 1} de ${total}`;
  els.prevBtn.disabled = state.page <= 0;
  els.nextBtn.disabled = state.page >= total - 1;
  if (total <= 1) els.pageHint.textContent = 'Tudo em uma página';
  else if (ratio >= 1) els.pageHint.textContent = 'Fim do livro';
  else els.pageHint.textContent = `${Math.round(ratio * 100)}% do livro`;
}

function updateChapterUi() {
  const doc = state.book?.doc;
  if (!doc) return;

  let current = null;
  for (const heading of state.headingPages) {
    if (heading.page <= state.page) current = heading;
    else break;
  }

  const title = current ? current.text : doc.title || 'Documento';
  if (els.readerBarTitle.textContent !== title) els.readerBarTitle.textContent = title;

  const activeId = current ? current.id : null;
  if (activeId !== state.activeTocId) {
    state.activeTocId = activeId;
    for (const btn of $$('.toc-item', els.tocList)) {
      const active = btn.dataset.target === activeId;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'location');
      else btn.removeAttribute('aria-current');
    }
  }
}

function markProgressDirty() {
  state.progressDirty = true;
  clearTimeout(state.progressTimer);
  state.progressTimer = setTimeout(flushProgress, 250);
}

function flushProgress() {
  clearTimeout(state.progressTimer);
  state.progressTimer = null;
  if (!state.progressDirty) return;
  state.progressDirty = false;
  const book = state.book;
  if (!book) return;

  const entry = {
    id: book.id,
    ratio: readingRatio(),
    page: state.page + 1,
    totalPages:
      state.paginationBusy && state.paginateMode === 'prefix'
        ? Math.max(state.page + 1, estimatedTotalPages())
        : state.pageCount,
    updatedAt: Date.now(),
  };
  state.progress[book.id] = entry;
  db.putProgress(entry).catch((err) => console.warn('[progresso] falha ao salvar:', err));
}

function openReader(book, progressEntry) {
  if (document.body.dataset.view === 'home') state.homeScroll = window.scrollY;

  state.book = book;
  const stored = progressEntry || state.progress[book.id];
  const ratio = clamp(Number(stored?.ratio) || 0, 0, 1);
  state.ratioAnchor = ratio;

  closeToc();
  closeSettings();
  buildReader(book);
  showView('reader');
  jumpTo(0);

  // Espera o navegador aplicar o layout da vista do leitor antes de medir.
  requestAnimationFrame(() => {
    relayout({ ratio });
    els.readerViewport.focus({ preventScroll: true });
  });
}

function goHome() {
  const lastId = state.book?.id || null;
  settleFlip();
  flushProgress();
  closeToc();
  closeSettings();
  state.book = null;
  cancelPagination();
  state.chunks = [];
  state.totalChars = 0;
  state.chunkIndex = 0;
  state.headingPages = [];
  state.page = 0;
  state.pageCount = 1;
  state.paginationMap = null;
  state.paginationMapBook = null;
  els.readerFlow.replaceChildren();
  els.measure?.replaceChildren();
  showView('home');
  renderShelf();
  jumpTo(state.homeScroll || 0);

  if (lastId) {
    const card = Array.from(els.shelfList.children).find((el) => el.dataset.id === lastId);
    card?.querySelector('.book-cover-btn')?.focus({ preventScroll: true });
  }
}

function onKeyDown(event) {
  if (event.key === 'Escape') {
    if (!els.settingsSheet.hidden) closeSettings();
    else if (!els.tocDrawer.hidden) closeToc();
    return;
  }

  if (document.body.dataset.view !== 'reader' || !state.book || anyPanelOpen()) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;

  const target = event.target;
  const interactive =
    target && typeof target.closest === 'function' && target.closest('button, a[href], input, select, textarea, [contenteditable="true"]');

  switch (event.key) {
    case 'ArrowRight':
    case 'PageDown':
      event.preventDefault();
      goToPage(state.page + 1);
      break;
    case 'ArrowLeft':
    case 'PageUp':
      event.preventDefault();
      goToPage(state.page - 1);
      break;
    case ' ':
      if (interactive) return; // deixa o botão focado receber o espaço
      event.preventDefault();
      goToPage(state.page + (event.shiftKey ? -1 : 1));
      break;
    case 'Home':
      event.preventDefault();
      goToPage(0);
      break;
    case 'End':
      event.preventDefault();
      // Com a paginação ainda correndo, guarda o pedido e vai ao fim ao terminar.
      if (state.paginationBusy) {
        if (state.paginateMode === 'prefix') state.pendingEnd = true;
        break;
      }
      goToPage(state.pageCount - 1);
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Painéis: sumário e aparência
// ---------------------------------------------------------------------------
function anyPanelOpen() {
  return !els.tocDrawer.hidden || !els.settingsSheet.hidden;
}

function syncScrollLock() {
  els.root.classList.toggle('no-scroll', anyPanelOpen());
}

function openToc() {
  if (!state.book) return;
  state.lastFocused = document.activeElement;
  els.settingsSheet.hidden = true;
  els.settingsScrim.hidden = true;
  els.tocScrim.hidden = false;
  els.tocDrawer.hidden = false;
  syncScrollLock();

  const active = $('.toc-item.is-active', els.tocList) || $('.toc-item', els.tocList);
  if (active && active.scrollIntoView) active.scrollIntoView({ block: 'center' });
  els.tocClose.focus({ preventScroll: true });
}

function closeToc() {
  if (els.tocDrawer.hidden) return;
  els.tocDrawer.hidden = true;
  els.tocScrim.hidden = true;
  syncScrollLock();
  restoreFocus();
}

function openSettings() {
  state.lastFocused = document.activeElement;
  els.tocDrawer.hidden = true;
  els.tocScrim.hidden = true;
  els.settingsScrim.hidden = false;
  els.settingsSheet.hidden = false;
  syncScrollLock();
  els.settingsClose.focus({ preventScroll: true });
}

function closeSettings() {
  if (els.settingsSheet.hidden) return;
  els.settingsSheet.hidden = true;
  els.settingsScrim.hidden = true;
  syncScrollLock();
  restoreFocus();
}

function restoreFocus() {
  const target = state.lastFocused;
  state.lastFocused = null;
  if (target && typeof target.focus === 'function' && document.contains(target)) {
    target.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------------------
// Conversão (upload) e capa
// ---------------------------------------------------------------------------
function showUploadError(message) {
  els.uploadError.textContent = message || '';
  els.uploadError.hidden = !message;
  if (message) {
    els.uploadError.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }
}

function validateFile(file) {
  if (!file) return 'Nenhum arquivo escolhido.';
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  if (!isPdf) return 'Escolha um arquivo PDF (a extensão precisa ser .pdf).';
  if (file.size === 0) return 'O arquivo está vazio.';
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) return `O arquivo passa de ${MAX_UPLOAD_MB} MB.`;
  return '';
}

function clearProcessingTimers() {
  for (const timer of state.processingTimers) {
    clearInterval(timer);
    clearTimeout(timer);
  }
  state.processingTimers = [];
}

/** Marca o passo `active` como atual e os anteriores como concluídos. */
function setProcessingStep(active) {
  $$('li', els.processingSteps).forEach((li, index) => {
    li.classList.toggle('is-done', index < active);
    li.classList.toggle('is-active', index === active);
    const label = li.querySelector('span');
    if (label && li.dataset.label) label.textContent = li.dataset.label;
  });
}

/** Mostra o andamento real da leitura do PDF ("Lendo o PDF — 12 de 300"). */
function setProcessingProgress(page, total) {
  const label = els.processingSteps?.querySelector('li[data-step="0"] span');
  if (!label) return;
  if (!label.dataset.base) label.dataset.base = label.textContent.trim();
  label.textContent = total > 0 ? `${label.dataset.base} — ${page} de ${total}` : label.dataset.base;
}

function startProcessing() {
  clearProcessingTimers();
  $$('li', els.processingSteps).forEach((li) => {
    const label = li.querySelector('span');
    if (label) {
      if (!li.dataset.label) li.dataset.label = label.textContent.trim();
      label.textContent = li.dataset.label;
    }
    li.classList.remove('is-done', 'is-active');
  });
  setProcessingStep(0);
  els.processing.hidden = false;
  els.root.classList.add('no-scroll');
}

function stopProcessing() {
  clearProcessingTimers();
  els.processing.hidden = true;
  if (!anyPanelOpen()) els.root.classList.remove('no-scroll');
}

async function finishProcessing() {
  clearProcessingTimers();
  for (const li of $$('li', els.processingSteps)) {
    li.classList.remove('is-active');
    li.classList.add('is-done');
  }
  await wait(prefersReducedMotion() ? 0 : 280);
  els.processing.hidden = true;
  if (!anyPanelOpen()) els.root.classList.remove('no-scroll');
}

const UUID_FALLBACK = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx';
function newBookId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return UUID_FALLBACK.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Confere a assinatura "%PDF-" nos primeiros 1 KB (mesma checagem que o servidor fazia). */
function looksLikePdf(buffer) {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 1024));
  for (let i = 0; i <= bytes.length - 5; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

function friendlyExtractError(code) {
  if (code === 'PASSWORD') {
    return 'Este PDF está protegido por senha. Remova a proteção e tente de novo.';
  }
  if (code === 'NO_TEXT') {
    return 'Este PDF não tem texto selecionável — parece ser digitalizado (só imagens). Para esse caso seria preciso OCR, que ainda não está incluído.';
  }
  return 'Não foi possível abrir o arquivo. Ele pode estar corrompido ou não ser um PDF de verdade.';
}

async function convertFile(file) {
  const problem = validateFile(file);
  if (problem) {
    showUploadError(problem);
    return;
  }
  showUploadError('');
  startProcessing();

  try {
    // A extração acontece aqui, no navegador: o PDF não é enviado a servidor nenhum.
    let extractDocument;
    try {
      ({ extractDocument } = await import('./extract.js'));
    } catch (err) {
      console.error('[converter] falha ao carregar o leitor de PDF:', err);
      throw new Error('Não foi possível carregar o leitor de PDF. Recarregue a página e tente de novo.');
    }

    const buffer = await file.arrayBuffer();
    if (!looksLikePdf(buffer)) {
      throw new Error('O arquivo enviado não parece ser um PDF.');
    }

    let doc;
    try {
      doc = await extractDocument(buffer, {
        filename: file.name || '',
        onProgress: (page, total) => setProcessingProgress(page, total),
      });
    } catch (err) {
      if (err?.code === 'PASSWORD' || err?.code === 'INVALID_PDF' || err?.code === 'NO_TEXT') {
        throw new Error(friendlyExtractError(err.code));
      }
      console.error('[converter] falha ao extrair:', err);
      throw new Error('Algo deu errado ao ler este PDF. Tente novamente com outro arquivo.');
    }

    if (!doc?.stats || doc.stats.chars < 200) {
      throw new Error(
        'Quase não há texto neste PDF — ele parece ser escaneado (só imagens). Para esse caso seria preciso OCR, que ainda não está incluído.',
      );
    }

    doc.id = newBookId();
    doc.createdAt = new Date().toISOString();
    doc.filename = file.name || '';

    setProcessingStep(3);
    await finishProcessing();

    const now = Date.now();
    const book = { id: doc.id, addedAt: now, updatedAt: now, cover: null, doc };
    try {
      await db.putBook(book);
    } catch (err) {
      console.error('[estante] falha ao salvar:', err);
      showToast('O livro abriu, mas não foi possível guardá-lo na estante (armazenamento do navegador indisponível).', 5000);
    }

    state.shelf = [book, ...state.shelf.filter((b) => b.id !== book.id)];
    state.progress[book.id] = { id: book.id, ratio: 0, page: 1, totalPages: 1, updatedAt: now };
    renderShelf();
    openReader(book, state.progress[book.id]);

    // A capa é desenhada em segundo plano, depois do primeiro quadro do leitor
    // (não atrasa a abertura nem a primeira virada de página).
    requestAnimationFrame(() => {
      setTimeout(() => generateAndSaveCover(file, book.id), 0);
    });
  } catch (err) {
    stopProcessing();
    showUploadError(err?.message || 'Não foi possível converter este PDF.');
  }
}

async function setBookCover(id, cover) {
  const stored = await db.getBook(id);
  if (!stored) return false;
  stored.cover = cover;
  stored.updatedAt = Date.now();
  await db.putBook(stored);
  const index = state.shelf.findIndex((b) => b.id === id);
  if (index !== -1) state.shelf[index] = stored;
  if (state.book && state.book.id === id) state.book.cover = cover;
  return true;
}

async function generateAndSaveCover(file, id) {
  const cover = await renderCover(file);
  if (!cover) return;
  try {
    const ok = await setBookCover(id, cover);
    if (ok) renderShelf();
  } catch (err) {
    console.warn('[capa] não foi possível guardar a capa:', err);
  }
}

/**
 * Livro sem capa (ex.: migrado da versão antiga): pede o PDF original e gera a
 * capa a partir dele, guardando-a no IndexedDB.
 */
function pickCoverFile(target) {
  state.coverTarget = target;
  els.coverInput.value = '';
  els.coverInput.click();
}

async function onCoverFileChosen() {
  const target = state.coverTarget;
  state.coverTarget = null;
  const file = els.coverInput.files && els.coverInput.files[0];
  els.coverInput.value = '';
  if (!target || !file) return;

  const problem = validateFile(file);
  if (problem) {
    showToast(problem, 4200);
    return;
  }

  const btn = target.button;
  const label = btn?.querySelector('span');
  if (btn) {
    btn.disabled = true;
    if (label) label.textContent = 'Gerando…';
  }
  // Dá um instante para o navegador pintar o estado "Gerando…" antes do PDF.js.
  await wait(40);

  const cover = await renderCover(file);
  if (btn) {
    btn.disabled = false;
    if (label) label.textContent = 'Capa do PDF';
  }
  if (!cover) {
    showToast('Não foi possível ler a capa desse PDF. Confira se é o mesmo arquivo do livro.', 4600);
    return;
  }
  try {
    const ok = await setBookCover(target.id, cover);
    if (!ok) {
      showToast('Esse livro não está mais na estante.', 3600);
      return;
    }
    if (document.body.dataset.view === 'home') renderShelf();
    showToast('Capa original aplicada.', 2800);
  } catch (err) {
    console.warn('[capa] não foi possível guardar a capa:', err);
    showToast('Não foi possível guardar a capa no navegador.', 4200);
  }
}

async function convertSample() {
  els.sampleBtn.disabled = true;
  try {
    const res = await fetch('/exemplo.pdf');
    if (!res.ok) throw new Error('O PDF de exemplo não foi encontrado no servidor.');
    const blob = await res.blob();
    const file = new File([blob], 'exemplo.pdf', { type: 'application/pdf' });
    await convertFile(file);
  } catch (err) {
    showUploadError(err.message || 'Não foi possível carregar o PDF de exemplo.');
  } finally {
    els.sampleBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------
function slugify(text) {
  const base = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return base || 'livro';
}

async function downloadEpub() {
  const book = state.book;
  if (!book || !book.doc) return;
  els.epubBtn.disabled = true;
  try {
    // O EPUB é montado aqui mesmo, com o documento do IndexedDB — sem servidor.
    await wait(20);
    const { buildEpub } = await import('./epub.js');
    const blob = new Blob([buildEpub(book.doc)], { type: 'application/epub+zip' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slugify(book.doc.title || 'livro')}.epub`;
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);

    showToast('EPUB baixado. No Kindle, use “Enviar para Kindle”; no iPhone, abra no Apple Books.', 6000);
  } catch (err) {
    console.error('[epub] falha ao gerar:', err);
    showToast(err?.message || 'Não foi possível gerar o EPUB.', 5000);
  } finally {
    els.epubBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------
function showToast(message, duration = 3800, action = null) {
  els.toast.replaceChildren();
  const text = document.createElement('span');
  text.textContent = message;
  els.toast.append(text);
  if (action && action.label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener(
      'click',
      () => {
        hideToast();
        action.onClick?.();
      },
      { once: true },
    );
    els.toast.append(btn);
  }
  els.toast.classList.add('is-visible');
  clearTimeout(state.toastTimer);
  state.toastTimer = duration > 0 ? setTimeout(hideToast, duration) : null;
}

function hideToast() {
  els.toast.classList.remove('is-visible');
}

// ---------------------------------------------------------------------------
// Atualização de versão: se o servidor local for reiniciado com arquivos novos
// enquanto a aba continua aberta, oferece recarregar em vez de ficar no código velho.
// ---------------------------------------------------------------------------
let appBuild = null;
let updatePrompted = false;
let lastBuildCheck = 0;

// A versão dos arquivos vem do próprio site:
//  • servidor local (server.mjs): cabeçalho X-Reflow-Build, um hash dos arquivos do app;
//  • hospedagem estática (Vercel): ETag/Last-Modified do index.html.
// Assim funciona nos dois lugares sem nenhuma rota de API.
async function fetchBuild() {
  try {
    const res = await fetch('/', { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) return null;
    return res.headers.get('x-reflow-build') || res.headers.get('etag') || res.headers.get('last-modified') || null;
  } catch {
    return null;
  }
}

async function checkForUpdate({ initial = false } = {}) {
  const now = Date.now();
  if (!initial && now - lastBuildCheck < 15000) return;
  lastBuildCheck = now;
  const build = await fetchBuild();
  if (!build) return;
  if (!appBuild) {
    appBuild = build;
    return;
  }
  if (build !== appBuild && !updatePrompted) {
    updatePrompted = true;
    showToast('O Reflow foi atualizado. Recarregue para usar a versão nova.', 0, {
      label: 'Recarregar',
      onClick: () => window.location.reload(),
    });
  }
}

// ---------------------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------------------
function bindUploadEvents() {
  const openPicker = () => els.fileInput.click();

  els.dropzone.addEventListener('click', openPicker);
  els.dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPicker();
    }
  });

  els.fileInput.addEventListener('change', () => {
    const file = els.fileInput.files && els.fileInput.files[0];
    els.fileInput.value = '';
    if (file) convertFile(file);
  });

  let dragDepth = 0;
  els.dropzone.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dragDepth += 1;
    els.dropzone.classList.add('is-drag');
  });
  els.dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  els.dropzone.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropzone.classList.remove('is-drag');
  });
  els.dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    els.dropzone.classList.remove('is-drag');
    const file = event.dataTransfer?.files?.[0];
    if (file) convertFile(file);
  });

  // Evita que o navegador abra o PDF se a pessoa soltar o arquivo fora da área.
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());

  els.sampleBtn.addEventListener('click', convertSample);
}

function bindHomeEvents() {
  els.brandLink.addEventListener('click', (event) => {
    event.preventDefault();
    jumpTo(0);
  });
  els.clearShelf.addEventListener('click', clearShelf);
  els.coverInput.addEventListener('change', onCoverFileChosen);
}

function bindReaderEvents() {
  els.backBtn.addEventListener('click', goHome);
  els.tocBtn.addEventListener('click', () => (els.tocDrawer.hidden ? openToc() : closeToc()));
  els.tocClose.addEventListener('click', closeToc);
  els.tocScrim.addEventListener('click', closeToc);

  els.settingsBtn.addEventListener('click', () => (els.settingsSheet.hidden ? openSettings() : closeSettings()));
  els.settingsClose.addEventListener('click', closeSettings);
  els.settingsScrim.addEventListener('click', closeSettings);

  els.epubBtn.addEventListener('click', downloadEpub);
  els.prevBtn.addEventListener('click', () => goToPage(state.page - 1));
  els.nextBtn.addEventListener('click', () => goToPage(state.page + 1));

  document.addEventListener('keydown', onKeyDown);

  // Deslizar o dedo na horizontal vira a página.
  let touchStart = null;
  els.readerViewport.addEventListener(
    'touchstart',
    (event) => {
      if (event.touches.length !== 1) {
        touchStart = null;
        return;
      }
      const touch = event.touches[0];
      touchStart = { x: touch.clientX, y: touch.clientY, time: performance.now() };
    },
    { passive: true },
  );
  els.readerViewport.addEventListener(
    'touchend',
    (event) => {
      const start = touchStart;
      touchStart = null;
      if (!start || anyPanelOpen() || !state.book) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      const elapsed = performance.now() - start.time;
      if (elapsed > 900 || Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
      const selection = window.getSelection && window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 1) return;
      goToPage(state.page + (dx < 0 ? 1 : -1));
    },
    { passive: true },
  );

  window.addEventListener('pagehide', flushProgress);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushProgress();
    else checkForUpdate();
  });
  window.addEventListener('focus', () => checkForUpdate());

  // Girar o celular ou redimensionar a janela: repagina mantendo a posição relativa.
  let resizeRaf = 0;
  const observer = new ResizeObserver(() => {
    if (document.body.dataset.view !== 'reader' || !state.book) return;
    if (els.readerStage.clientWidth < 40 || els.readerStage.clientHeight < 40) return;
    const ratio = state.ratioAnchor;
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      const rect = els.readerStage.getBoundingClientRect();
      const w = Math.floor(rect.width * 64) / 64;
      const h = Math.floor(rect.height * 64) / 64;
      if (w === state.pageWidth && h === state.pageHeight) return;
      relayout({ ratio });
    });
  });
  observer.observe(els.readerStage);
}

function bindSettingsEvents() {
  const nudgeFont = (delta) => {
    changeSettings((s) => {
      s.fontSize = clamp(s.fontSize + delta, FONT_MIN, FONT_MAX);
    });
  };
  els.fontMinus.addEventListener('click', () => nudgeFont(-1));
  els.fontPlus.addEventListener('click', () => nudgeFont(1));
  els.fontValue.addEventListener('click', () => {
    changeSettings((s) => {
      s.fontSize = DEFAULT_SETTINGS.fontSize;
    });
  });

  for (const btn of $$('button', els.leadingControl)) {
    btn.addEventListener('click', () => {
      const value = Number(btn.dataset.leading);
      if (!LEADING_OPTIONS.includes(value)) return;
      changeSettings((s) => {
        s.leading = value;
      });
    });
  }

  for (const btn of $$('button', els.fontControl)) {
    btn.addEventListener('click', () => {
      const value = btn.dataset.font === 'sans' ? 'sans' : 'serif';
      changeSettings((s) => {
        s.font = value;
      });
    });
  }

  for (const btn of $$('button', els.themeControl)) {
    btn.addEventListener('click', () => {
      const value = btn.dataset.theme;
      if (!THEMES.includes(value)) return;
      changeSettings((s) => {
        s.theme = value;
      });
    });
  }

  els.settingsReset.addEventListener('click', () => {
    changeSettings((s) => {
      Object.assign(s, DEFAULT_SETTINGS);
    });
  });

  for (const btn of els.themeToggles) {
    btn.addEventListener('click', () => {
      changeSettings((s) => {
        s.theme = s.theme === 'dark' ? 'light' : 'dark';
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------
async function init() {
  state.settings = loadSettings();
  applySettings();
  bindUploadEvents();
  bindHomeEvents();
  bindReaderEvents();
  bindSettingsEvents();
  document.body.dataset.view = 'home';

  await migrateLegacyStore();
  await refreshShelf();
  checkForUpdate({ initial: true });
  window.__reflowDebug = { state, els };
}

init();
