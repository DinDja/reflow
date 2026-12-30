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
import { searchBdebooks } from './bdebooks.js';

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
  theme: 'original',
  brightness: 100,
});

const FONT_MIN = 15;
const FONT_MAX = 30;
const LEADING_OPTIONS = [1.45, 1.65, 1.9];
const THEMES = ['original', 'silencioso', 'papel', 'negrito', 'relaxante', 'foco'];
const LEGACY_THEMES = { light: 'papel', sepia: 'relaxante', dark: 'original' };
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
  shelf: [],
  shelfFilter: { q: '', status: 'all', sort: 'recent' }, // livros guardados no IndexedDB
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
  tab: 'home', // tela atual do menu inferior: home | library | store | search | config
  lastTab: 'home', // última tela do menu (para voltar ao fechar as configurações)
  coverUrls: [],
  searchCoverUrls: [], // capas dos resultados da busca (revogadas a cada busca)
  menuBookId: null, // livro do menu "..." aberto
  menuAnchor: null, // botão "..." que abriu o menu
  editBookId: null, // livro sendo renomeado na folha de edição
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
  shelfSearch: $('#shelf-search'),
  shelfStatus: $('#shelf-status'),
  shelfSort: $('#shelf-sort'),
  shelfNone: $('#shelf-none'),

  configBtn: $('#config-btn'),
  tabHome: $('#tab-home'),
  tabLibrary: $('#tab-library'),
  tabSearch: $('#tab-search'),
  homeEmpty: $('#home-empty'),
  homeContinueSection: $('#home-continue-section'),
  homeContinue: $('#home-continue'),
  homeRecentSection: $('#home-recent-section'),
  homeRecent: $('#home-recent'),
  librarySearchForm: $('#library-search-form'),
  librarySearch: $('#library-search'),
  librarySearchStatus: $('#library-search-status'),
  librarySearchResults: $('#library-search-results'),
  librarySearchNone: $('#library-search-none'),
  searchInStore: $('#search-in-store'),

  bookMenu: $('#book-menu'),
  bookMenuEdit: $('#book-menu-edit'),
  bookMenuRemove: $('#book-menu-remove'),
  editSheet: $('#edit-sheet'),
  editScrim: $('#edit-scrim'),
  editForm: $('#edit-form'),
  editTitleInput: $('#edit-book-title'),
  editAuthorInput: $('#edit-book-author'),
  editError: $('#edit-error'),
  editSave: $('#edit-save'),
  editCancel: $('#edit-cancel'),
  editClose: $('#edit-close'),
  tocEditBook: $('#toc-edit-book'),

  readerBar: $('#reader-bar'),
  readerBarTitle: $('#reader-bar-title'),
  readerQuietTitle: $('#reader-quiet-title'),
  readerQuietPage: $('#reader-quiet-page'),
  readerPager: $('#reader-pager'),
  readerViewport: $('#reader-viewport'),
  readerStage: $('#reader-stage'),
  readerFlow: $('#reader-flow'),
  measure: null, // elemento oculto que mede os trechos (criado sob demanda)
  progressFill: $('#progress-fill'),
  backBtn: $('#back-btn'),
  tocBtn: $('#toc-btn'),
  searchBtn: $('#search-btn'),
  bookmarkBtn: $('#bookmark-btn'),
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
  tocTitle: $('#toc-title'),
  tocPage: $('#toc-page'),
  bookmarkList: $('#bookmark-list'),
  highlightList: $('#highlight-list'),

  searchSheet: $('#search-sheet'),
  searchScrim: $('#search-scrim'),
  searchForm: $('#search-form'),
  searchInput: $('#search-input'),
  searchResults: $('#search-results'),
  searchClose: $('#search-close'),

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
  s.theme = LEGACY_THEMES[s.theme] || s.theme;
  s.theme = THEMES.includes(s.theme) ? s.theme : DEFAULT_SETTINGS.theme;
  const brightness = Number(s.brightness);
  s.brightness = Number.isFinite(brightness) ? clamp(Math.round(brightness), 55, 115) : DEFAULT_SETTINGS.brightness;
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
  els.root.style.setProperty('--reader-brightness', String(s.brightness / 100));
  els.root.style.setProperty('--reader-weight', s.theme === 'negrito' ? '650' : '400');
  const brightnessInput = $('#brightness');
  if (brightnessInput && Number(brightnessInput.value) !== s.brightness) brightnessInput.value = String(s.brightness);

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
  const isDark = s.theme !== 'papel' && s.theme !== 'relaxante';
  const nextTheme = isDark ? 'claro' : 'escuro';
  for (const btn of els.themeToggles) {
    btn.setAttribute('aria-label', `Mudar para o tema ${nextTheme}`);
    btn.setAttribute('aria-pressed', String(isDark));
    btn.title = isDark ? 'Mudar para o tema claro' : 'Mudar para o tema escuro';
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
    renderHome();
    if (els.tabSearch && !els.tabSearch.hidden) renderLibrarySearch();
    return;
  }

  els.shelfSection.hidden = false;
  const visible = filteredShelf();
  els.shelfCount.textContent =
    visible.length === state.shelf.length
      ? `${state.shelf.length} ${state.shelf.length === 1 ? 'livro' : 'livros'}`
      : `${visible.length} de ${state.shelf.length}`;
  for (const book of visible) els.shelfList.append(buildBookCard(book));
  if (els.shelfNone) els.shelfNone.hidden = visible.length > 0;
  renderHome();
  if (els.tabSearch && !els.tabSearch.hidden) renderLibrarySearch();
}

/** Início: "Continuar" (em leitura, mais recente primeiro) + "Recentes". */
function renderHome() {
  renderGoalRing();
  if (!els.homeContinue || !els.homeRecent) return;
  const inProgress = state.shelf
    .filter((book) => {
      const { percent } = progressFor(book.id);
      return percent > 0 && percent < 98;
    })
    .sort(
      (a, b) =>
        (state.progress[b.id]?.updatedAt || b.addedAt || 0) - (state.progress[a.id]?.updatedAt || a.addedAt || 0),
    )
    .slice(0, 10);
  const inProgressIds = new Set(inProgress.map((book) => book.id));
  const recent = state.shelf
    .filter((book) => !inProgressIds.has(book.id))
    .slice()
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
    .slice(0, 10);

  if (els.homeEmpty) els.homeEmpty.hidden = state.shelf.length > 0;
  if (els.homeContinueSection) els.homeContinueSection.hidden = !inProgress.length;
  if (els.homeRecentSection) els.homeRecentSection.hidden = !recent.length;
  els.homeContinue.replaceChildren(...inProgress.map((book) => buildBookCard(book)));
  els.homeRecent.replaceChildren(...recent.map((book) => buildBookCard(book)));
}

/** Buscar: filtra a biblioteca na hora e oferece a mesma busca na loja. */
function renderLibrarySearch() {
  if (!els.librarySearchResults) return;
  for (const url of state.searchCoverUrls) URL.revokeObjectURL(url);
  state.searchCoverUrls = [];
  els.librarySearchResults.replaceChildren();

  const query = (els.librarySearch?.value || '').trim();
  const needle = normalizeForSearch(query);
  if (els.searchInStore) {
    els.searchInStore.disabled = !query;
    els.searchInStore.textContent = query
      ? `Buscar “${truncate(query, 28)}” na Loja de Livros`
      : 'Buscar na Loja de Livros';
  }
  if (!needle) {
    if (els.librarySearchNone) els.librarySearchNone.hidden = true;
    if (els.librarySearchStatus) {
      els.librarySearchStatus.textContent = state.shelf.length
        ? `${state.shelf.length} ${state.shelf.length === 1 ? 'livro' : 'livros'} na sua biblioteca. Digite um título ou autor para filtrar.`
        : 'Sua biblioteca está vazia. Digite um título ou autor para buscar na Loja de Livros.';
    }
    return;
  }

  const matches = state.shelf.filter((book) =>
    normalizeForSearch(`${book.doc?.title || ''} ${book.doc?.author || ''}`).includes(needle),
  );
  if (els.librarySearchStatus) {
    els.librarySearchStatus.textContent = matches.length
      ? `${matches.length} ${matches.length === 1 ? 'livro' : 'livros'} na sua biblioteca`
      : '';
  }
  if (els.librarySearchNone) els.librarySearchNone.hidden = matches.length > 0;
  for (const book of matches) els.librarySearchResults.append(buildBookCard(book, state.searchCoverUrls));
}

function filteredShelf() {
  const { q, status, sort } = state.shelfFilter || { q: '', status: 'all', sort: 'recent' };
  const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const needle = norm(q).trim();
  let list = state.shelf.filter((book) => {
    const doc = book.doc || {};
    if (needle && !norm(`${doc.title || ''} ${doc.author || ''}`).includes(needle)) return false;
    if (status !== 'all') {
      const { percent } = progressFor(book.id);
      if (status === 'unread' && percent > 0) return false;
      if (status === 'reading' && (percent === 0 || percent >= 98)) return false;
      if (status === 'done' && percent < 98) return false;
    }
    return true;
  });
  const byTitle = (a, b) => String(a.doc?.title || '').localeCompare(String(b.doc?.title || ''), 'pt-BR');
  if (sort === 'title') list = list.slice().sort(byTitle);
  else if (sort === 'author') list = list.slice().sort((a, b) => String(a.doc?.author || '').localeCompare(String(b.doc?.author || ''), 'pt-BR') || byTitle(a, b));
  else if (sort === 'progress') list = list.slice().sort((a, b) => progressFor(b.id).percent - progressFor(a.id).percent);
  else if (sort === 'pages') list = list.slice().sort((a, b) => (b.doc?.pageCount || 0) - (a.doc?.pageCount || 0));
  else list = list.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  return list;
}

function bindShelfFilters() {
  els.shelfSearch?.addEventListener('input', () => {
    state.shelfFilter.q = els.shelfSearch.value;
    renderShelf();
  });
  els.shelfSort?.addEventListener('change', () => {
    state.shelfFilter.sort = els.shelfSort.value;
    renderShelf();
  });
  els.shelfStatus?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-status]');
    if (!btn) return;
    state.shelfFilter.status = btn.dataset.status;
    for (const chip of els.shelfStatus.querySelectorAll('.chip')) {
      chip.classList.toggle('is-active', chip === btn);
    }
    renderShelf();
  });
}

function buildBookCard(book, urlSink = state.coverUrls) {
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
    urlSink.push(url);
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
    if (doc.author) {
      const a = document.createElement('span');
      a.className = 'bc-fallback-author';
      a.textContent = doc.author;
      face.append(a);
    }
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

  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'book-menu-btn';
  menuBtn.setAttribute('aria-label', `Opções de ${title}`);
  menuBtn.setAttribute('aria-haspopup', 'menu');
  menuBtn.setAttribute('aria-expanded', 'false');
  menuBtn.title = 'Opções do livro';
  menuBtn.innerHTML = '<svg aria-hidden="true"><use href="#i-dots"></use></svg>';
  menuBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    openBookMenu(book.id, menuBtn);
  });
  wrap.append(menuBtn);

  const info = document.createElement('div');
  info.className = 'book-info';
  const h3 = document.createElement('h3');
  h3.className = 'book-title';
  h3.textContent = title;
  info.append(h3);
  if (doc.author) {
    const author = document.createElement('p');
    author.className = 'book-author';
    author.textContent = doc.author;
    info.append(author);
  }
  const meta = document.createElement('p');
  meta.className = 'book-meta';
  meta.textContent = metaBits.join(' · ');
  info.append(meta);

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

// ---------------------------------------------------------------------------
// Opções do livro ("...") e editar título/autor
// ---------------------------------------------------------------------------
function openBookMenu(id, anchor) {
  if (!els.bookMenu) return;
  if (state.menuBookId === id && !els.bookMenu.hidden) {
    closeBookMenu();
    return;
  }
  closeBookMenu();
  state.menuBookId = id;
  state.menuAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  els.bookMenu.hidden = false;

  const rect = anchor.getBoundingClientRect();
  const menuRect = els.bookMenu.getBoundingClientRect();
  const left = clamp(rect.right - menuRect.width, 8, Math.max(8, window.innerWidth - menuRect.width - 8));
  let top = rect.bottom + 6;
  if (top + menuRect.height > window.innerHeight - 8) top = Math.max(8, rect.top - menuRect.height - 6);
  els.bookMenu.style.left = `${left}px`;
  els.bookMenu.style.top = `${top}px`;
  els.bookMenuEdit?.focus({ preventScroll: true });
}

function closeBookMenu() {
  if (els.bookMenu) els.bookMenu.hidden = true;
  state.menuAnchor?.setAttribute('aria-expanded', 'false');
  state.menuBookId = null;
  state.menuAnchor = null;
}

function bookById(id) {
  return state.shelf.find((b) => b.id === id) || (state.book?.id === id ? state.book : null);
}

function syncEditSave() {
  const empty = !(els.editTitleInput?.value || '').trim();
  if (els.editSave) els.editSave.disabled = empty;
  if (els.editError) els.editError.hidden = !empty;
  return !empty;
}

function openEditBook(id) {
  const book = bookById(id);
  if (!book || !els.editSheet) return;
  state.editBookId = id;
  state.lastFocused = document.activeElement;
  els.editTitleInput.value = book.doc?.title || '';
  els.editAuthorInput.value = book.doc?.author || '';
  syncEditSave();
  els.editScrim.hidden = false;
  els.editSheet.hidden = false;
  syncScrollLock();
  els.editTitleInput.focus({ preventScroll: true });
  els.editTitleInput.select();
}

function closeEditBook() {
  if (!els.editSheet || els.editSheet.hidden) return;
  els.editSheet.hidden = true;
  els.editScrim.hidden = true;
  state.editBookId = null;
  syncScrollLock();
  restoreFocus();
}

/**
 * Renomeia o livro no registro do IndexedDB (mesmo id, sem duplicar) e
 * reflete na hora em estante, Início, busca, leitor e no EPUB exportado
 * (a exportação lê doc.title/doc.author do livro aberto).
 */
async function saveBookMeta(id, title, author) {
  let stored = null;
  try {
    stored = await db.getBook(id);
  } catch (err) {
    console.error('[renomear] falha ao ler o livro:', err);
  }
  if (!stored) stored = bookById(id);
  if (!stored || !stored.doc) {
    showToast('Esse livro não está mais na estante.');
    return false;
  }
  stored.doc = { ...stored.doc, title, author };
  stored.updatedAt = Date.now();
  try {
    await db.putBook(stored);
  } catch (err) {
    console.error('[renomear] falha ao salvar:', err);
    showToast('Não foi possível salvar o novo título (armazenamento do navegador indisponível).', 5000);
    return false;
  }

  const index = state.shelf.findIndex((b) => b.id === id);
  if (index !== -1) state.shelf[index] = stored;
  if (state.book?.id === id) {
    state.book.doc = { ...state.book.doc, title, author };
    if (els.tocTitle) els.tocTitle.textContent = title;
    updateChapterUi();
    const coverTitle = $('.cover-face-title', els.readerFlow);
    if (coverTitle) coverTitle.textContent = title;
    const coverAuthor = $('.cover-face-author', els.readerFlow);
    if (coverAuthor) coverAuthor.textContent = author;
  }
  renderShelf();
  showToast(`“${truncate(title, 42)}” atualizado.`, 2600);
  return true;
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
/** Página de capa: imagem guardada ou capa tipográfica com título/autor. */
function makeCoverElement() {
  const book = state.book;
  const doc = book?.doc || {};
  const wrap = document.createElement('div');
  wrap.className = 'block-cover-page';
  if (book?.cover instanceof Blob && book.cover.size > 0) {
    if (!state.readerCoverUrl) state.readerCoverUrl = URL.createObjectURL(book.cover);
    const img = document.createElement('img');
    img.src = state.readerCoverUrl;
    img.alt = doc.title || 'Capa';
    wrap.append(img);
  } else {
    const [bg, ink] = coverPalette(doc.title || '');
    const face = document.createElement('div');
    face.className = 'cover-face';
    face.style.setProperty('--bc-bg', bg);
    face.style.setProperty('--bc-ink', ink);
    const mark = document.createElement('span');
    mark.className = 'cover-face-mark';
    mark.textContent = 'Reflow';
    const title = document.createElement('span');
    title.className = 'cover-face-title';
    title.textContent = doc.title || 'Documento sem título';
    face.append(mark, title);
    if (doc.author) {
      const author = document.createElement('span');
      author.className = 'cover-face-author';
      author.textContent = doc.author;
      face.append(author);
    }
    wrap.append(face);
  }
  return wrap;
}

function buildChunkNodes(chunk) {
  const blocks = state.book?.doc?.blocks || [];
  const nodes = [];
  const headings = [];
  // A capa abre o livro: primeira página, antes do primeiro bloco.
  if (chunk.start === 0) nodes.push(makeCoverElement());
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
  if (state.readerCoverUrl) { URL.revokeObjectURL(state.readerCoverUrl); state.readerCoverUrl = null; }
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
  if (els.readerQuietTitle) els.readerQuietTitle.textContent = doc.title || 'Documento';
  if (els.readerQuietPage) els.readerQuietPage.textContent = '';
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
      'Este livro não tem capítulos detectáveis. As páginas seguem em sequência — use os botões, as setas ou deslize para virar.';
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
    label.className = 'toc-label';
    label.textContent = entry.text;

    const page = document.createElement('span');
    page.className = 'toc-page-num';
    page.dataset.tocPageFor = entry.id;

    btn.append(num, label, page);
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

const FLIP_DURATION_MS = 640;
const FLIP_EASING = 'cubic-bezier(0.32, 0.72, 0.24, 1)';

/** Recorta a folha com o texto atual, posicionada na página corrente. */
function buildFlipLeaf() {
  const chunk = state.chunks[state.chunkIndex];
  if (!chunk) return null;

  const leaf = document.createElement('div');
  leaf.className = 'reader-leaf';
  leaf.setAttribute('aria-hidden', 'true');

  const stageStyle = getComputedStyle(els.readerStage);
  for (const name of ['--page-w', '--page-h', '--page-gap']) {
    leaf.style.setProperty(name, stageStyle.getPropertyValue(name));
  }

  const stage = els.readerStage.getBoundingClientRect();
  const host = els.readerViewport.getBoundingClientRect();
  leaf.style.left = `${stage.left - host.left}px`;
  leaf.style.top = `${stage.top - host.top}px`;
  leaf.style.width = `${stage.width}px`;
  leaf.style.height = `${stage.height}px`;
  leaf.dataset.width = String(stage.width);
  leaf.dataset.height = String(stage.height);

  // Dobra de canto estilo turn.js: a página da frente é recortada pela linha
  // da dobra e a aba dobrada (verso do papel) aparece por cima, com sombra.
  const front = document.createElement('div');
  front.className = 'leaf-front';
  const flow = document.createElement('article');
  flow.className = 'reader-flow';
  flow.lang = els.readerFlow.lang || 'pt-BR';
  flow.append(...buildChunkNodes(chunk).nodes);
  flow.style.transform = `translateX(${-localPage() * pageStep()}px)`;
  front.append(flow);

  const shadow = document.createElement('div');
  shadow.className = 'leaf-shadow';

  const flap = document.createElement('div');
  flap.className = 'leaf-flap';
  // Verso do papel: o mesmo texto refletido sobre a linha da dobra,
  // apagado como tinta vista através da folha.
  const flapContent = document.createElement('div');
  flapContent.className = 'leaf-flap-content';
  const flapFlow = document.createElement('article');
  flapFlow.className = 'reader-flow';
  flapFlow.lang = els.readerFlow.lang || 'pt-BR';
  flapFlow.append(...buildChunkNodes(chunk).nodes);
  flapFlow.style.transform = `translateX(${-localPage() * pageStep()}px)`;
  flapContent.append(flapFlow);
  const flapShade = document.createElement('div');
  flapShade.className = 'leaf-flap-shade';
  flap.append(flapContent, flapShade);

  leaf.append(shadow, front, flap);
  return leaf;
}

// --- Geometria da dobra -------------------------------------------------
// Canto arrastado C, ponto do dedo P: a linha da dobra é a mediatriz de C-P.
// A frente fica com o lado da lombada; a aba é o pedaço cortado refletido
// sobre a linha da dobra, como papel de verdade.

function clipHalfPlane(poly, mx, my, nx, ny, keepSign) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const da = (a[0] - mx) * nx + (a[1] - my) * ny;
    const db = (b[0] - mx) * nx + (b[1] - my) * ny;
    const ina = da * keepSign >= 0;
    const inb = db * keepSign >= 0;
    if (ina) out.push(a);
    if (ina !== inb) {
      const t = da / (da - db);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

function reflectPoint([x, y], mx, my, nx, ny) {
  const d = (x - mx) * nx + (y - my) * ny;
  const len2 = nx * nx + ny * ny || 1;
  return [x - (2 * d * nx) / len2, y - (2 * d * ny) / len2];
}

const polyCss = (poly) =>
  poly.length >= 3
    ? `polygon(${poly.map(([x, y]) => `${x.toFixed(1)}px ${y.toFixed(1)}px`).join(',')})`
    : 'polygon(0 0, 0 0, 0 0)';

/**
 * Dobra a folha em p (0 = plana, 1 = virada), arrastando o canto inferior
 * no sentido da virada, com leve arco vertical como no turn.js.
 */
function setCurl(leaf, p, forward = true, corner = 'bottom') {
  const W = Number(leaf.dataset.width) || leaf.clientWidth || 1;
  const H = Number(leaf.dataset.height) || leaf.clientHeight || 1;
  const front = leaf.querySelector('.leaf-front');
  const flap = leaf.querySelector('.leaf-flap');
  if (!front || !flap) return;
  p = clamp(p, 0, 1);
  if (p <= 0.001) {
    front.style.clipPath = 'none';
    flap.style.clipPath = polyCss([]);
    return;
  }
  const cx = forward ? W : 0;
  const cy = corner === 'top' ? 0 : H;
  // Ponto do dedo: sai do canto, cruza a página e termina do outro lado.
  const px = forward ? W - p * 2.2 * W : p * 2.2 * W;
  const arc = Math.sin(Math.PI * Math.min(1, p * 1.15)) * H * 0.16;
  const py = corner === 'top' ? arc : H - arc;
  const mx = (cx + px) / 2;
  const my = (cy + py) / 2;
  const nx = cx - px;
  const ny = cy - py;
  const rect = [[0, 0], [W, 0], [W, H], [0, H]];
  const keep = -1; // lado da lombada, nos dois sentidos
  const frontPoly = clipHalfPlane(rect, mx, my, nx, ny, keep);
  const cutPoly = clipHalfPlane(rect, mx, my, nx, ny, -keep);
  const flapPoly = cutPoly.map((pt) => reflectPoint(pt, mx, my, nx, ny));
  front.style.clipPath = polyCss(frontPoly);
  flap.style.clipPath = polyCss(flapPoly);
  const shadow = leaf.querySelector('.leaf-shadow');
  if (shadow) {
    shadow.style.clipPath = polyCss(flapPoly);
    shadow.style.opacity = String(0.55 * Math.sin(Math.PI * p));
  }
  const flapContent = flap.querySelector('.leaf-flap-content');
  if (flapContent) {
    // Reflexão sobre a linha da dobra: R = 2uu^T - I, t = M - R*M.
    const len = Math.hypot(nx, ny) || 1;
    const ux = -ny / len;
    const uy = nx / len;
    const a = 2 * ux * ux - 1;
    const b = 2 * ux * uy;
    const d = 2 * uy * uy - 1;
    const e = mx - (a * mx + b * my);
    const f = my - (b * mx + d * my);
    flapContent.style.transform = `matrix(${a.toFixed(4)}, ${b.toFixed(4)}, ${b.toFixed(4)}, ${d.toFixed(4)}, ${e.toFixed(1)}, ${f.toFixed(1)})`;
  }
  const shade = flap.querySelector('.leaf-flap-shade');
  if (shade) {
    const angle = Math.atan2(ny, nx);
    const deg = ((angle * 180) / Math.PI + 90).toFixed(1);
    const dark = 0.16 + 0.22 * Math.sin(Math.PI * p);
    shade.style.background =
      `linear-gradient(${deg}deg, rgba(20,12,4,${dark.toFixed(3)}), ` +
      `rgba(255,252,244,0.06) 55%, rgba(20,12,4,${(dark * 0.6).toFixed(3)}))`;
  }
}

/** Anima a folha de p0 até p1 com easing suave (arrasto solto ou virada). */
function animateCurlTo(leaf, p0, p1, done, forward = true, corner = 'bottom') {
  const duration = Math.max(240, 820 * Math.abs(p1 - p0));
  const start = performance.now();
  const ease = (t) => 1 - Math.pow(1 - t, 3);
  const step = (now) => {
    if (!leaf.isConnected) return;
    const t = clamp((now - start) / duration, 0, 1);
    setCurl(leaf, p0 + (p1 - p0) * ease(t), forward, corner);
    if (t < 1) requestAnimationFrame(step);
    else done?.();
  };
  requestAnimationFrame(step);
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
  setCurl(leaf, forward ? 0 : 1, true);
  animateCurlTo(leaf, forward ? 0 : 1, forward ? 1 : 0, () => {
    const pending = state.flipApply;
    state.flipApply = null;
    pending?.();
    if (state.flipLeaf === leaf) state.flipLeaf = null;
    leaf.remove();
  }, true);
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
  if (els.readerQuietPage) els.readerQuietPage.textContent = String(state.page + 1);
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

  const next = state.headingPages.find((h) => h.page > state.page);
  const chapterEnd = next ? next.page : state.pageCount;
  const remaining = Math.max(0, chapterEnd - state.page - 1);
  const title = current
    ? remaining > 0
      ? `${remaining} ${remaining === 1 ? 'página restante' : 'páginas restantes'} no capítulo`
      : current.text
    : doc.title || 'Documento';
  if (els.readerBarTitle.textContent !== title) els.readerBarTitle.textContent = title;

  // Números de página na folha de capítulos (quando a paginação já mediu).
  for (const el of $$('[data-toc-page-for]', els.tocList)) {
    const heading = state.headingPages.find((h) => h.id === el.dataset.tocPageFor);
    el.textContent = heading ? String(heading.page + 1) : '';
  }
  if (els.tocTitle) els.tocTitle.textContent = doc.title || 'Capítulos';
  if (els.readerQuietTitle) els.readerQuietTitle.textContent = doc.title || 'Documento';
  if (els.tocPage) els.tocPage.textContent = `Página ${state.page + 1} de ${state.pageCount}`;
  syncBookmarkButton();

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
  if (entry.ratio >= 0.98) noteBookFinished(book.id);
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
  closeSearch(true);
  closeBookMenu();
  closeEditBook();
  buildReader(book);
  setReaderControls(false);
  showView('reader');
  startGoalTracking();
  jumpTo(0);

  // Espera o navegador aplicar o layout da vista do leitor antes de medir.
  requestAnimationFrame(() => {
    relayout({ ratio });
    els.readerViewport.focus({ preventScroll: true });
  });
}

function goHome() {
  setReaderControls(false);
  stopGoalTracking();
  const lastId = state.book?.id || null;
  settleFlip();
  flushProgress();
  closeToc();
  closeSettings();
  closeSearch(true);
  closeBookMenu();
  closeEditBook();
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
    // Foca o cartão na tela visível (Início ou Biblioteca).
    const card = $$('.book-card').find((el) => el.dataset.id === lastId && el.offsetParent !== null);
    card?.querySelector('.book-cover-btn')?.focus({ preventScroll: true });
  }
}

function onKeyDown(event) {
  if (event.key === 'Escape') {
    if (els.editSheet && !els.editSheet.hidden) closeEditBook();
    else if (els.bookMenu && !els.bookMenu.hidden) closeBookMenu();
    else if (els.searchSheet && !els.searchSheet.hidden) closeSearch();
    else if (!els.settingsSheet.hidden) closeSettings();
    else if (!els.tocDrawer.hidden) closeToc();
    else if (document.body.dataset.view === 'reader' && readerControlsVisible()) setReaderControls(false);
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
  return (
    !els.tocDrawer.hidden ||
    !els.settingsSheet.hidden ||
    (els.searchSheet && !els.searchSheet.hidden) ||
    (els.editSheet && !els.editSheet.hidden)
  );
}

function syncScrollLock() {
  els.root.classList.toggle('no-scroll', anyPanelOpen());
}

function openToc() {
  if (!state.book) return;
  state.lastFocused = document.activeElement;
  els.settingsSheet.hidden = true;
  els.settingsScrim.hidden = true;
  closeSearch(true);
  updateChapterUi();
  renderBookmarks();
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
  closeSearch(true);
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

// ---------------------------------------------------------------------------
// Buscar no livro + marcadores
// ---------------------------------------------------------------------------
const BOOKMARKS_KEY = 'reflow.bookmarks.v1';

function loadBookmarks() {
  const raw = loadJSON(BOOKMARKS_KEY, {});
  return raw && typeof raw === 'object' ? raw : {};
}

function bookBookmarks() {
  if (!state.book) return [];
  const list = loadBookmarks()[state.book.id];
  return Array.isArray(list) ? list : [];
}

function saveBookBookmarks(list) {
  if (!state.book) return;
  const all = loadBookmarks();
  if (list.length) all[state.book.id] = list;
  else delete all[state.book.id];
  saveJSON(BOOKMARKS_KEY, all);
}

function syncBookmarkButton() {
  if (!els.bookmarkBtn) return;
  const marked = bookBookmarks().some((b) => b.page === state.page);
  els.bookmarkBtn.setAttribute('aria-pressed', String(marked));
  els.bookmarkBtn.classList.toggle('is-marked', marked);
  els.bookmarkBtn.setAttribute('aria-label', marked ? 'Remover marcador desta página' : 'Marcar esta página');
}

function toggleBookmark() {
  if (!state.book) return;
  const list = bookBookmarks();
  const at = list.findIndex((b) => b.page === state.page);
  if (at !== -1) {
    list.splice(at, 1);
    showToast('Marcador removido.', 2200);
  } else {
    const chapter = [...state.headingPages].reverse().find((h) => h.page <= state.page);
    list.push({
      page: state.page,
      ratio: readingRatio(),
      chapter: chapter ? chapter.text : state.book.doc.title || '',
      createdAt: Date.now(),
    });
    list.sort((a, b) => a.page - b.page);
    showToast(`Página ${state.page + 1} marcada.`, 2200);
  }
  saveBookBookmarks(list);
  syncBookmarkButton();
  renderBookmarks();
}

function renderBookmarks() {
  if (!els.bookmarkList) return;
  els.bookmarkList.replaceChildren();
  const list = bookBookmarks();
  if (!list.length) {
    const empty = document.createElement('p');
    empty.className = 'toc-empty';
    empty.textContent = 'Nenhum marcador ainda. Toque no marcador na barra do leitor para guardar a página atual.';
    els.bookmarkList.append(empty);
    return;
  }
  for (const mark of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toc-item';
    const label = document.createElement('span');
    label.className = 'toc-label';
    label.textContent = mark.chapter || 'Marcador';
    const page = document.createElement('span');
    page.className = 'toc-page-num';
    page.textContent = String(mark.page + 1);
    btn.append(label, page);
    btn.addEventListener('click', () => {
      closeToc();
      goToPage(mark.page);
    });
    els.bookmarkList.append(btn);
  }
}

function normalizeForSearch(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function pageForBlock(blockIndex) {
  const chunk = state.chunks.find((c) => blockIndex >= c.start && blockIndex < c.end);
  if (!chunk || !chunk.measured) {
    const blocks = state.book?.doc?.blocks || [];
    const before = blocks.slice(0, blockIndex).reduce((n, b) => n + String(b.text || '').length, 0);
    const ratio = state.totalChars ? before / state.totalChars : 0;
    return clamp(Math.round(ratio * (state.pageCount - 1)), 0, Math.max(0, state.pageCount - 1));
  }
  const blocks = state.book.doc.blocks;
  const inChunk = blocks.slice(chunk.start, blockIndex).reduce((n, b) => n + String(b.text || '').length, 0);
  const ratio = chunk.chars ? inChunk / chunk.chars : 0;
  return clamp(chunk.startPage + Math.round(ratio * Math.max(0, chunk.pageCount - 1)), 0, Math.max(0, state.pageCount - 1));
}

function runBookSearch(query) {
  const q = normalizeForSearch(query.trim());
  els.searchResults.replaceChildren();
  if (q.length < 2) {
    const hint = document.createElement('p');
    hint.className = 'toc-empty';
    hint.textContent = 'Digite pelo menos duas letras para buscar.';
    els.searchResults.append(hint);
    return;
  }
  const blocks = state.book?.doc?.blocks || [];
  const hits = [];
  let chapter = state.book?.doc?.title || '';
  blocks.forEach((block, index) => {
    if (block.type === 'h1' || block.type === 'h2') chapter = block.text;
    const at = normalizeForSearch(block.text).indexOf(q);
    if (at !== -1 && hits.length < 60) hits.push({ block, index, at, chapter });
  });
  if (!hits.length) {
    const empty = document.createElement('p');
    empty.className = 'toc-empty';
    empty.textContent = `Nada encontrado para "${query.trim()}".`;
    els.searchResults.append(empty);
    return;
  }
  const count = document.createElement('p');
  count.className = 'search-count';
  count.textContent = `${hits.length}${hits.length === 60 ? '+' : ''} ${hits.length === 1 ? 'resultado' : 'resultados'}`;
  els.searchResults.append(count);
  for (const hit of hits) {
    const page = pageForBlock(hit.index);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'search-hit';
    const head = document.createElement('span');
    head.className = 'search-hit-head';
    head.textContent = `${hit.chapter} · página ${page + 1}`;
    const snippet = document.createElement('span');
    snippet.className = 'search-hit-text';
    const from = Math.max(0, hit.at - 60);
    snippet.textContent = `${from > 0 ? '…' : ''}${hit.block.text.slice(from, hit.at + q.length + 90)}…`;
    btn.append(head, snippet);
    btn.addEventListener('click', () => {
      closeSearch();
      goToPage(page);
    });
    els.searchResults.append(btn);
  }
}

function openSearch() {
  if (!state.book) return;
  state.lastFocused = document.activeElement;
  els.tocDrawer.hidden = true;
  els.tocScrim.hidden = true;
  els.settingsSheet.hidden = true;
  els.settingsScrim.hidden = true;
  els.searchScrim.hidden = false;
  els.searchSheet.hidden = false;
  syncScrollLock();
  els.searchInput.focus({ preventScroll: true });
  els.searchInput.select();
}

function closeSearch(silent = false) {
  if (!els.searchSheet || els.searchSheet.hidden) return;
  els.searchSheet.hidden = true;
  els.searchScrim.hidden = true;
  syncScrollLock();
  if (!silent) restoreFocus();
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

function fileKind(file) {
  if (!file) return '';
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '')) return 'pdf';
  if (file.type === 'application/epub+zip' || /\.epub$/i.test(file.name || '')) return 'epub';
  return '';
}

function validateFile(file) {
  if (!file) return 'Nenhum arquivo escolhido.';
  if (!fileKind(file)) return 'Escolha um arquivo PDF ou EPUB (a extensão precisa ser .pdf ou .epub).';
  if (file.size === 0) return 'O arquivo está vazio.';
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) return `O arquivo passa de ${MAX_UPLOAD_MB} MB.`;
  return '';
}

function validatePdfFile(file) {
  if (!file) return 'Nenhum arquivo escolhido.';
  if (fileKind(file) !== 'pdf') return 'Para gerar a capa, escolha o PDF original do livro.';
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
    if (fileKind(file) === 'epub') {
      await convertEpubFile(file);
      return;
    }
    // A extração acontece aqui, no navegador: o PDF não é enviado a servidor nenhum.
    let extractDocument;
    try {
      ({ extractDocument } = await import('./extract.js?v=5'));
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

/**
 * EPUB já nasce livro: nada de conversão. Lê capítulos, texto, capa e
 * metadados do próprio arquivo e guarda na mesma estante, no mesmo leitor.
 */
async function convertEpubFile(file) {
  let parseEpub;
  try {
    ({ parseEpub } = await import('./epub-read.js?v=1'));
  } catch (err) {
    console.error('[epub] falha ao carregar o leitor de EPUB:', err);
    throw new Error('Não foi possível carregar o leitor de EPUB. Recarregue a página e tente de novo.');
  }
  setProcessingStep(1);
  const buffer = await file.arrayBuffer();
  let parsed;
  try {
    parsed = await parseEpub(buffer, { filename: file.name || '' });
  } catch (err) {
    console.error('[epub] falha ao abrir:', err);
    throw new Error(err?.message || 'Não foi possível abrir este EPUB. Ele pode estar corrompido ou protegido (DRM).');
  }
  const { doc, cover } = parsed;
  if (!doc?.stats || doc.stats.chars < 200) {
    throw new Error('Quase não há texto neste EPUB. Ele pode estar protegido (DRM) ou ser só de imagens.');
  }
  doc.id = newBookId();
  doc.createdAt = new Date().toISOString();
  doc.filename = file.name || '';
  setProcessingStep(3);
  await finishProcessing();

  const now = Date.now();
  const book = { id: doc.id, addedAt: now, updatedAt: now, cover: cover || null, doc };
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

  const problem = validatePdfFile(file);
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

/** Capa para o EPUB: a imagem guardada na estante ou uma tipográfica gerada. */
async function epubCover(book) {
  let blob = book.cover instanceof Blob && book.cover.size > 0 ? book.cover : null;
  if (!blob) {
    const stored = await db.getBook(book.id).catch(() => null);
    if (stored?.cover instanceof Blob && stored.cover.size > 0) blob = stored.cover;
  }
  if (!blob) blob = await typographicCover(book.doc);
  if (!blob) return null;
  return {
    bytes: new Uint8Array(await blob.arrayBuffer()),
    mediaType: blob.type === 'image/png' ? 'image/png' : 'image/jpeg',
  };
}

function typographicCover(doc) {
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 1800;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  const [bg, ink] = coverPalette(doc.title || '');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = ink;
  ctx.fillRect(0, 0, 36, canvas.height);
  ctx.font = '700 44px sans-serif';
  ctx.globalAlpha = 0.75;
  ctx.fillText('REFLOW', 120, 180);
  ctx.globalAlpha = 1;
  ctx.fillRect(120, 240, 120, 6);
  ctx.font = '700 96px Georgia, serif';
  const words = String(doc.title || 'Documento sem título').split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > 16 && line) { lines.push(line); line = w; }
    else line = (line + ' ' + w).trim();
  }
  if (line) lines.push(line);
  lines.slice(0, 6).forEach((l, i) => ctx.fillText(l, 120, 420 + i * 120));
  if (doc.author) {
    ctx.font = '500 52px sans-serif';
    ctx.globalAlpha = 0.85;
    ctx.fillText(doc.author, 120, canvas.height - 160);
  }
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
}

async function downloadEpub() {
  const book = state.book;
  if (!book || !book.doc) return;
  els.epubBtn.disabled = true;
  try {
    // O EPUB é montado aqui mesmo, com o documento do IndexedDB — sem servidor.
    await wait(20);
    const { buildEpub } = await import('./epub.js?v=5');
    const cover = await epubCover(book);
    const blob = new Blob([buildEpub(book.doc, cover)], { type: 'application/epub+zip' });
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
    showTab('home');
    jumpTo(0);
  });
  els.clearShelf.addEventListener('click', clearShelf);
  bindShelfFilters();
  bindStore();
  bindLibraryTabs();
  bindConfigPage();
  bindBookMenuEdit();
  $('#fab-pdf')?.addEventListener('click', () => els.fileInput?.click());
  $('#home-add')?.addEventListener('click', () => els.fileInput?.click());
  $('#home-empty-add')?.addEventListener('click', () => els.fileInput?.click());
  $('#home-empty-store')?.addEventListener('click', () => showTab('store'));
  $('#home-see-library')?.addEventListener('click', () => showTab('library'));
  els.librarySearch?.addEventListener('input', renderLibrarySearch);
  els.librarySearchForm?.addEventListener('submit', (event) => event.preventDefault());
  els.searchInStore?.addEventListener('click', () => {
    const query = (els.librarySearch?.value || '').trim();
    if (!query) return;
    showTab('store');
    const storeQuery = $('#store-query');
    if (storeQuery) storeQuery.value = query;
    runStoreSearch(query);
  });
  els.coverInput.addEventListener('change', onCoverFileChosen);
}

function bindBookMenuEdit() {
  els.bookMenuEdit?.addEventListener('click', () => {
    const id = state.menuBookId;
    closeBookMenu();
    if (id) openEditBook(id);
  });
  els.bookMenuRemove?.addEventListener('click', () => {
    const id = state.menuBookId;
    const title = bookById(id)?.doc?.title || 'Documento sem título';
    closeBookMenu();
    if (id) removeBook(id, title);
  });
  document.addEventListener('click', (event) => {
    if (!els.bookMenu || els.bookMenu.hidden) return;
    if (!event.target.closest('#book-menu')) closeBookMenu();
  });
  window.addEventListener('resize', () => closeBookMenu());
  window.addEventListener(
    'scroll',
    () => {
      if (els.bookMenu && !els.bookMenu.hidden) closeBookMenu();
    },
    { passive: true },
  );

  els.editTitleInput?.addEventListener('input', syncEditSave);
  els.editCancel?.addEventListener('click', closeEditBook);
  els.editClose?.addEventListener('click', closeEditBook);
  els.editScrim?.addEventListener('click', closeEditBook);
  els.editForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const id = state.editBookId;
    const title = (els.editTitleInput?.value || '').trim();
    const author = (els.editAuthorInput?.value || '').trim();
    if (!id || !title) {
      syncEditSave();
      els.editTitleInput?.focus({ preventScroll: true });
      return;
    }
    if (els.editSave) els.editSave.disabled = true;
    const ok = await saveBookMeta(id, title, author);
    if (ok) closeEditBook();
    else syncEditSave();
  });
  els.tocEditBook?.addEventListener('click', () => {
    if (state.book) openEditBook(state.book.id);
  });
}

// ---------------------------------------------------------------------------
// Leitor imersivo: botões ocultos na leitura, toque no centro alterna.
// Laterais viram página; arrastar vira página; nenhum dos dois alterna.
// ---------------------------------------------------------------------------
let readerControlsTimer = null;

function readerControlsVisible() {
  return !els.readerView.classList.contains('controls-hidden');
}

function scheduleReaderControlsHide() {
  clearTimeout(readerControlsTimer);
  readerControlsTimer = setTimeout(() => {
    if (document.body.dataset.view !== 'reader' || !state.book) return;
    if (anyPanelOpen()) { scheduleReaderControlsHide(); return; }
    setReaderControls(false);
  }, 4000);
}

function setReaderControls(visible) {
  els.readerView.classList.toggle('controls-hidden', !visible);
  for (const bar of [els.readerBar, els.readerPager]) {
    if (!bar) continue;
    bar.inert = !visible;
    bar.setAttribute('aria-hidden', String(!visible));
  }
  if (!visible) {
    clearTimeout(readerControlsTimer);
    const active = document.activeElement;
    if (active && (els.readerBar.contains(active) || els.readerPager?.contains(active))) {
      els.readerViewport.focus({ preventScroll: true });
    }
  } else {
    scheduleReaderControlsHide();
  }
}

function toggleReaderControls() {
  setReaderControls(!readerControlsVisible());
}

function bindReaderEvents() {
  // Mexer nos controles renova o prazo do auto-hide.
  for (const bar of [els.readerBar, els.readerPager]) {
    bar?.addEventListener('pointerdown', () => { if (readerControlsVisible()) scheduleReaderControlsHide(); });
    bar?.addEventListener('keydown', () => { if (readerControlsVisible()) scheduleReaderControlsHide(); });
  }
  els.backBtn.addEventListener('click', goHome);
  els.tocBtn.addEventListener('click', () => (els.tocDrawer.hidden ? openToc() : closeToc()));
  els.tocClose.addEventListener('click', closeToc);
  els.tocScrim.addEventListener('click', closeToc);

  els.searchBtn?.addEventListener('click', () => (els.searchSheet.hidden ? openSearch() : closeSearch()));
  els.searchClose?.addEventListener('click', () => closeSearch());
  els.searchScrim?.addEventListener('click', () => closeSearch());
  els.searchForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    runBookSearch(els.searchInput.value);
  });
  let searchTimer = null;
  els.searchInput?.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runBookSearch(els.searchInput.value), 220);
  });
  els.bookmarkBtn?.addEventListener('click', toggleBookmark);
  for (const tab of $$('[data-toc-tab]')) {
    tab.addEventListener('click', () => {
      for (const t of $$('[data-toc-tab]')) {
        t.classList.toggle('is-active', t === tab);
        t.setAttribute('aria-selected', String(t === tab));
      }
      els.tocList.hidden = tab.dataset.tocTab !== 'chapters';
      if (els.bookmarkList) els.bookmarkList.hidden = tab.dataset.tocTab !== 'bookmarks';
      if (els.highlightList) els.highlightList.hidden = tab.dataset.tocTab !== 'highlights';
      if (tab.dataset.tocTab === 'bookmarks') renderBookmarks();
    });
  }

  els.settingsBtn.addEventListener('click', () => (els.settingsSheet.hidden ? openSettings() : closeSettings()));
  els.settingsClose.addEventListener('click', closeSettings);
  els.settingsScrim.addEventListener('click', closeSettings);

  els.epubBtn.addEventListener('click', downloadEpub);
  els.prevBtn.addEventListener('click', () => goToPage(state.page - 1));
  els.nextBtn.addEventListener('click', () => goToPage(state.page + 1));

  document.addEventListener('keydown', onKeyDown);

  // Deslizar o dedo na horizontal vira a página.
  // Sem zoom de pinça nem de dois toques no leitor (pedido do Bruno):
  // o viewport já trava a escala; aqui barramos o gesto do iOS e o dblclick.
  document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
  els.readerViewport.addEventListener('dblclick', (e) => e.preventDefault());
  // Arrastar a página com o dedo/mouse: a folha dobra seguindo o arrasto,
  // estilo flipbook. Soltar depois de ~1/3 completa a virada; antes, volta.
  let drag = null;
  const stageWidth = () => Math.max(1, els.readerStage.getBoundingClientRect().width);

  function startDragFlip(forward) {
    if (state.paginationBusy || anyPanelOpen() || !state.book) return null;
    settleFlip();
    const origin = state.page;
    const target = origin + (forward ? 1 : -1);
    const total = state.pageCount;
    if (target < 0 || target >= total) return null;
    const chunkIndex = findChunkForPage(target, state.chunks.length);
    const sameChunk = chunkIndex === state.chunkIndex;
    const commit = () => (sameChunk ? applyTransform() : renderCurrentChunk());
    let leaf;
    if (forward) {
      leaf = buildFlipLeaf();
      state.page = target;
      state.chunkIndex = chunkIndex;
      commit();
    } else {
      state.page = target;
      state.chunkIndex = chunkIndex;
      leaf = buildFlipLeaf();
      state.page = origin;
      state.chunkIndex = findChunkForPage(origin, state.chunks.length);
    }
    if (!leaf) return null;
    els.readerViewport.append(leaf);
    state.flipLeaf = leaf;
    els.readerViewport.classList.add('is-dragging');
    return { forward, origin, target, leaf, commit, reveal: 0 };
  }

  function endDragFlip(complete) {
    const d = drag;
    drag = null;
    if (!d) return;
    els.readerViewport.classList.remove('is-dragging');
    const pNow = d.forward ? d.reveal : 1 - d.reveal;
    const pEnd = complete ? (d.forward ? 1 : 0) : d.forward ? 0 : 1;
    animateCurlTo(d.leaf, pNow, pEnd, () => {
      if (state.flipLeaf === d.leaf) state.flipLeaf = null;
      d.leaf.remove();
      if (!d.forward && complete) {
        state.page = d.target;
        state.chunkIndex = findChunkForPage(d.target, state.chunks.length);
        d.commit();
      } else if (d.forward && !complete) {
        state.page = d.origin;
        state.chunkIndex = findChunkForPage(d.origin, state.chunks.length);
        renderCurrentChunk();
      }
      state.ratioAnchor = readingRatio();
      updatePageUi();
      updateChapterUi();
      markProgressDirty();
    }, true, d.corner);
  }

  let pointerStart = null;
  els.readerViewport.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointerStart = { x: event.clientX, y: event.clientY, time: performance.now(), id: event.pointerId };
  });
  els.readerViewport.addEventListener('pointermove', (event) => {
    if (!pointerStart || event.pointerId !== pointerStart.id) return;
    const dx = event.clientX - pointerStart.x;
    const dy = event.clientY - pointerStart.y;
    if (!drag) {
      if (Math.abs(dx) < 14 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
      const selection = window.getSelection && window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 1) return;
      drag = startDragFlip(dx < 0);
      if (drag) drag.corner = pointerStart.y < els.readerStage.getBoundingClientRect().top + els.readerStage.clientHeight / 2 ? 'top' : 'bottom';
      if (!drag) { pointerStart = null; return; }
    }
    drag.reveal = clamp(Math.abs(dx) / stageWidth(), 0, 1);
    setCurl(drag.leaf, drag.forward ? drag.reveal : 1 - drag.reveal, true, drag.corner);
  });
  const finishPointer = (event) => {
    if (!pointerStart || event.pointerId !== pointerStart.id) return;
    const elapsed = Math.max(1, performance.now() - pointerStart.time);
    const dx = event.clientX - pointerStart.x;
    const dy = event.clientY - pointerStart.y;
    const start = pointerStart;
    pointerStart = null;
    if (!drag) {
      // Toque curto e parado: laterais viram página, centro alterna botões.
      // Seleção de texto ou sheet aberta não disparam nada aqui.
      if (elapsed > 500 || Math.hypot(dx, dy) > 10) return;
      if (!state.book || anyPanelOpen() || state.paginationBusy) return;
      const selection = window.getSelection && window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) return;
      const rect = els.readerViewport.getBoundingClientRect();
      const ratio = (start.x - rect.left) / Math.max(1, rect.width);
      if (ratio < 0.25) goToPage(state.page - 1);
      else if (ratio > 0.75) goToPage(state.page + 1);
      else toggleReaderControls();
      return;
    }
    const velocity = Math.abs(dx) / elapsed; // px/ms
    endDragFlip(drag.reveal > 0.32 || velocity > 0.55);
  };
  els.readerViewport.addEventListener('pointerup', finishPointer);
  els.readerViewport.addEventListener('pointercancel', () => { pointerStart = null; if (drag) endDragFlip(false); });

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

  $('#brightness')?.addEventListener('input', (event) => {
    const value = clamp(Math.round(Number(event.target.value) || 100), 55, 115);
    state.settings.brightness = value;
    els.root.style.setProperty('--reader-brightness', String(value / 100));
    saveJSON(KEYS.settings, state.settings);
  });
  $('#personalize-btn')?.addEventListener('click', (event) => {
    const panel = $('#personalize-panel');
    if (!panel) return;
    panel.hidden = !panel.hidden;
    event.currentTarget.setAttribute('aria-expanded', String(!panel.hidden));
  });

  els.settingsReset.addEventListener('click', () => {
    changeSettings((s) => {
      Object.assign(s, DEFAULT_SETTINGS);
    });
  });

  for (const btn of els.themeToggles) {
    btn.addEventListener('click', () => {
      changeSettings((s) => {
        s.theme = s.theme === 'papel' || s.theme === 'relaxante' ? 'original' : 'papel';
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Loja de domínio público: Project Gutenberg (Gutendex), Internet Archive e
// BDeBooks. Na BDeBooks só entram livros cuja página afirma domínio público
// ou licença Creative Commons (ver bdebooks.js); sem aviso, nem aparece.
// Busca, capa e download direto para a estante. Texto puro vira blocos sem
// passar pela extração de PDF; PDF do Archive entra pelo fluxo normal.
// ---------------------------------------------------------------------------

const storeState = { loading: false, query: '', lang: 'pt', page: 1, more: { gutenberg: true, archive: true, bdebooks: true } };

function storeEls() {
  return {
    form: $('#store-form'),
    query: $('#store-query'),
    lang: $('#store-lang'),
    grid: $('#store-grid'),
    status: $('#store-status'),
  };
}

async function fetchWithTimeout(url, ms = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function searchGutenberg(query, lang, page = 1) {
  const params = new URLSearchParams({ search: query, page: String(page) });
  if (lang) params.set('languages', lang);
  const res = await fetchWithTimeout(`https://gutendex.com/books?${params}`);
  if (!res.ok) throw new Error('Gutenberg fora do ar');
  const data = await res.json();
  storeState.more.gutenberg = Boolean(data.next);
  return (data.results || []).slice(0, 18).map((book) => {
    const formats = book.formats || {};
    const textUrl =
      formats['text/plain; charset=utf-8'] ||
      formats['text/plain; charset=us-ascii'] ||
      formats['text/plain'] ||
      null;
    const epubUrl = formats['application/epub+zip'] || null;
    return {
      source: 'Gutenberg',
      id: `gutenberg-${book.id}`,
      title: book.title || 'Sem título',
      author: (book.authors || []).map((a) => a.name).join(', '),
      coverUrl: formats['image/jpeg'] || null,
      textUrl,
      epubUrl,
      pdfUrl: null,
      downloads: book.download_count || 0,
    };
  }).filter((b) => b.textUrl || b.epubUrl);
}

async function searchArchive(query, lang, page = 1) {
  const langName = lang === 'pt' ? 'portuguese' : lang === 'en' ? 'english' : '';
  const q = [
    `(${query})`,
    'mediatype:(texts)',
    langName ? `language:(${langName})` : '',
    '-collection:(inlibrary)',
  ].filter(Boolean).join(' AND ');
  const params = new URLSearchParams({
    q,
    rows: '18',
    page: String(page),
    output: 'json',
    sort: 'downloads desc',
  });
  params.append('fl[]', 'identifier');
  params.append('fl[]', 'title');
  params.append('fl[]', 'creator');
  params.append('fl[]', 'downloads');
  const res = await fetchWithTimeout(`https://archive.org/advancedsearch.php?${params}`, 12000);
  if (!res.ok) throw new Error('Internet Archive fora do ar');
  const data = await res.json();
  storeState.more.archive = page * 18 < (data.response?.numFound || 0);
  return (data.response?.docs || []).map((doc) => ({
    source: 'Archive',
    id: `archive-${doc.identifier}`,
    identifier: doc.identifier,
    title: Array.isArray(doc.title) ? doc.title[0] : doc.title || 'Sem título',
    author: Array.isArray(doc.creator) ? doc.creator.join(', ') : doc.creator || '',
    coverUrl: `https://archive.org/services/img/${doc.identifier}`,
    textUrl: null,
    epubUrl: null,
    pdfUrl: null,
    downloads: doc.downloads || 0,
  }));
}

async function searchBdebooksSource(query, page = 1) {
  const { items, hasMore } = await searchBdebooks(query, { page });
  storeState.more.bdebooks = hasMore;
  return items;
}

async function archiveFileUrls(identifier) {
  const res = await fetch(`https://archive.org/metadata/${identifier}`);
  if (!res.ok) throw new Error('Não consegui listar os arquivos deste livro.');
  const data = await res.json();
  const files = data.files || [];
  const text = files.find((f) => /_text\.txt$/i.test(f.name)) ||
    files.find((f) => /\.txt$/i.test(f.name) && !/meta|files/i.test(f.name));
  const pdf = files.find((f) => /\.pdf$/i.test(f.name));
  const epub = files.find((f) => /\.epub$/i.test(f.name));
  const base = `https://archive.org/download/${identifier}/`;
  return {
    textUrl: text ? base + encodeURIComponent(text.name) : null,
    epubUrl: epub ? base + encodeURIComponent(epub.name) : null,
    pdfUrl: pdf ? base + encodeURIComponent(pdf.name) : null,
  };
}

/** Texto puro (Gutenberg/Archive) -> blocos do leitor. */
function textToBlocks(raw) {
  let text = raw.replace(/\r\n?/g, '\n');
  const start = text.search(/\*\*\* START OF (THE|THIS) PROJECT GUTENBERG[^\n]*\n/i);
  if (start !== -1) text = text.slice(text.indexOf('\n', start) + 1);
  const end = text.search(/\*\*\* END OF (THE|THIS) PROJECT GUTENBERG/i);
  if (end !== -1) text = text.slice(0, end);
  const blocks = [];
  for (const chunk of text.split(/\n{2,}/)) {
    const clean = chunk.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const isChapter = /^(cap[ií]tulo|chapter|parte|livro|pr[oó]logo|ep[ií]logo)\b/i.test(clean) && clean.length < 90;
    const isHeading = clean.length < 70 && clean === clean.toUpperCase() && /[A-ZÁÉÍÓÚÂÊÔÃÕÇ]/.test(clean);
    blocks.push({ type: isChapter || isHeading ? 'h1' : 'p', text: clean });
  }
  return blocks;
}

async function downloadStoreBook(item, button) {
  if (button) { button.disabled = true; button.textContent = 'Baixando...'; }
  try {
    let { textUrl, pdfUrl, epubUrl } = item;
    if (item.source === 'Archive' && !textUrl && !pdfUrl && !epubUrl) {
      ({ textUrl, pdfUrl, epubUrl } = await archiveFileUrls(item.identifier));
    }
    // EPUB da loja abre direto no leitor, sem conversão. Se o download
    // falhar (CORS, arquivo quebrado), cai para texto/PDF do mesmo item.
    if (epubUrl) {
      try {
        const res = await fetch(epubUrl);
        if (!res.ok) throw new Error('Download do EPUB falhou.');
        const blob = await res.blob();
        await convertFile(new File([blob], `${slugify(item.title)}.epub`, { type: 'application/epub+zip' }));
        if (button) button.textContent = 'Na estante';
        return;
      } catch (err) {
        if (!textUrl && !pdfUrl) throw err;
        console.warn('[loja] EPUB falhou, tentando texto/PDF:', err);
      }
    }
    if (!textUrl && pdfUrl) {
      const res = await fetch(pdfUrl);
      if (!res.ok) throw new Error('Download do PDF falhou.');
      const blob = await res.blob();
      await convertFile(new File([blob], `${slugify(item.title)}.pdf`, { type: 'application/pdf' }));
      return;
    }
    if (!textUrl) throw new Error('Este item não tem EPUB, texto nem PDF baixável.');
    const res = await fetch(textUrl);
    if (!res.ok) throw new Error('Download do texto falhou.');
    const blocks = textToBlocks(await res.text());
    if (blocks.length < 3) throw new Error('O texto veio vazio ou ilegível.');
    const chars = blocks.reduce((n, b) => n + b.text.length, 0);
    const doc = {
      id: newBookId(),
      title: item.title,
      author: item.author,
      blocks,
      pageCount: Math.max(1, Math.round(chars / 1800)),
      stats: { chars, readingMinutes: Math.max(1, Math.round(chars / 900)) },
      createdAt: new Date().toISOString(),
      filename: item.id,
    };
    let cover = null;
    if (item.coverUrl) {
      try {
        const coverRes = await fetch(item.coverUrl);
        if (coverRes.ok) cover = await coverRes.blob();
      } catch { /* capa tipográfica cobre a falta */ }
    }
    const now = Date.now();
    const book = { id: doc.id, addedAt: now, updatedAt: now, cover, doc };
    await db.putBook(book);
    state.shelf = [book, ...state.shelf.filter((b) => b.id !== book.id)];
    state.progress[book.id] = { id: book.id, ratio: 0, page: 1, totalPages: 1, updatedAt: now };
    renderShelf();
    showToast(`"${item.title}" entrou na sua estante.`);
    if (button) button.textContent = 'Na estante';
  } catch (err) {
    console.error('[loja] falha:', err);
    showToast(err?.message || 'Não consegui baixar este livro.', 5000);
    if (button) { button.disabled = false; button.textContent = 'Baixar'; }
  }
}

function buildStoreCard(item) {
  const card = document.createElement('article');
  card.className = 'store-card';
  const cover = document.createElement('div');
  cover.className = 'store-cover';
  if (item.coverUrl) {
    const img = document.createElement('img');
    img.src = item.coverUrl;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => img.remove());
    cover.append(img);
  }
  const title = document.createElement('h3');
  title.textContent = item.title;
  const author = document.createElement('p');
  author.className = 'store-author';
  author.textContent = item.author || 'Autor desconhecido';
  const badge = document.createElement('span');
  badge.className = 'store-badge';
  badge.textContent = item.rights ? `${item.source} · ${item.rights}` : item.source;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'store-download';
  btn.textContent = 'Baixar';
  btn.addEventListener('click', () => downloadStoreBook(item, btn));
  card.append(cover, title, author, badge, btn);
  return card;
}

async function runStoreSearch(query, append = false) {
  const { grid, status, lang } = storeEls();
  const loader = $('#store-loader');
  if (!grid || storeState.loading) return;
  storeState.loading = true;
  status.textContent = '';
  if (loader) loader.hidden = false;
  const moreBtn = $('#store-more');
  if (moreBtn) moreBtn.hidden = true;
  if (!append) {
    grid.replaceChildren();
    storeState.query = query;
    storeState.lang = lang?.value ?? 'pt';
    storeState.page = 1;
    storeState.more = { gutenberg: true, archive: true, bdebooks: true };
  } else {
    storeState.page += 1;
  }
  const language = storeState.lang;
  let found = 0;
  let settled = 0;
  const render = (items) => {
    found += items.length;
    for (const item of items) grid.append(buildStoreCard(item));
    if (found) status.textContent = `${found} livros livres para baixar. Baixar coloca direto na estante.`;
  };
  const done = () => {
    settled += 1;
    if (settled < 3) return;
    storeState.loading = false;
    if (loader) loader.hidden = true;
    if (!found && !append) status.textContent = 'Nada encontrado. Tenta outro título ou autor, ou muda o idioma.';
    const moreBtn = $('#store-more');
    if (moreBtn) moreBtn.hidden = !(storeState.more.gutenberg || storeState.more.archive || storeState.more.bdebooks);
  };
  // Cada fonte entra na grade assim que responde; uma lenta não trava a outra.
  if (storeState.more.archive) searchArchive(storeState.query, language, storeState.page).then(render, () => {}).finally(done); else done();
  if (storeState.more.gutenberg) searchGutenberg(storeState.query, language, storeState.page).then(render, () => {}).finally(done); else done();
  // BDeBooks só em português: nos outros idiomas a fonte nem é chamada.
  if (language === 'pt' && storeState.more.bdebooks) searchBdebooksSource(storeState.query, storeState.page).then(render, () => {}).finally(done); else done();
}

/** Troca a tela do menu inferior (configurações entram pela engrenagem). */
function showTab(target) {
  const sections = {
    home: els.tabHome,
    library: els.tabLibrary,
    store: $('#store-section'),
    search: els.tabSearch,
    config: $('#config-section'),
    goals: $('#goals-section'),
  };
  if (!sections[target]) return;
  if (target !== 'config') state.lastTab = target;
  state.tab = target;
  closeBookMenu();

  for (const tab of $$('.library-tab')) {
    const active = tab.dataset.tab === target;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  for (const [name, section] of Object.entries(sections)) {
    if (section) section.hidden = name !== target;
  }
  if (els.configBtn) {
    els.configBtn.classList.toggle('is-active', target === 'config');
    els.configBtn.setAttribute('aria-pressed', String(target === 'config'));
  }
  const fab = $('#fab-pdf');
  if (fab) fab.hidden = target !== 'home' && target !== 'library';
  if (target === 'config') syncConfigPage();
  if (target === 'goals') renderGoals();
  if (target === 'search') {
    renderLibrarySearch();
    setTimeout(() => els.librarySearch?.focus({ preventScroll: true }), 60);
  }
}

function bindLibraryTabs() {
  for (const tab of $$('.library-tab')) {
    tab.addEventListener('click', () => {
      showTab(tab.dataset.tab);
      jumpTo(0);
    });
  }
  els.configBtn?.addEventListener('click', () => {
    showTab(state.tab === 'config' ? state.lastTab : 'config');
    jumpTo(0);
  });
}

function syncConfigPage() {
  const s = state.settings;
  const mark = (selector, attr, value) => {
    for (const btn of document.querySelectorAll(`${selector} button`)) {
      btn.setAttribute('aria-pressed', String(btn.dataset[attr] === String(value)));
      btn.classList.toggle('is-active', btn.dataset[attr] === String(value));
    }
  };
  mark('#config-theme', 'theme', s.theme);
  mark('#config-font', 'font', s.font);
  mark('#config-leading', 'leading', s.leading);
  const hint = $('#config-size-hint');
  if (hint) hint.textContent = `${s.fontSize} px`;
  const info = $('#config-library-info');
  if (info) {
    const n = state.shelf.length;
    info.textContent = n
      ? `${n} ${n === 1 ? 'livro guardado' : 'livros guardados'} neste navegador, com progresso de leitura.`
      : 'Nenhum livro guardado ainda. Seus livros ficam salvos neste navegador.';
  }
}

function bindConfigPage() {
  $('#config-theme')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-theme]');
    if (btn) changeSettings((s) => { s.theme = btn.dataset.theme; });
    syncConfigPage();
  });
  $('#config-font')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-font]');
    if (btn) changeSettings((s) => { s.font = btn.dataset.font; });
    syncConfigPage();
  });
  $('#config-leading')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-leading]');
    if (btn) changeSettings((s) => { s.leading = Number(btn.dataset.leading); });
    syncConfigPage();
  });
  $('#config-font-minus')?.addEventListener('click', () => {
    changeSettings((s) => { s.fontSize = clamp(s.fontSize - 1, FONT_MIN, FONT_MAX); });
    syncConfigPage();
  });
  $('#config-font-plus')?.addEventListener('click', () => {
    changeSettings((s) => { s.fontSize = clamp(s.fontSize + 1, FONT_MIN, FONT_MAX); });
    syncConfigPage();
  });
  $('#config-reset')?.addEventListener('click', () => {
    changeSettings((s) => Object.assign(s, DEFAULT_SETTINGS));
    syncConfigPage();
  });
  $('#config-clear')?.addEventListener('click', async () => {
    await clearShelf();
    syncConfigPage();
  });
}

function bindStore() {
  const { form, query } = storeEls();
  if (!form) return;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const q = query.value.trim();
    if (q) runStoreSearch(q);
  });
  $('#store-more')?.addEventListener('click', () => runStoreSearch(storeState.query, true));
  // Vitrine inicial: clássicos em português, sem precisar buscar.
  runStoreSearch('Machado de Assis');
}


// ---------------------------------------------------------------------------
// Metas de leitura (anel no Início + tela de metas, estilo Apple Books)
// Tempo conta só com o leitor aberto e visível; pausa após 5 min sem
// interação (virar página, tocar, rolar, tecla) para não inflar a meta.
// ---------------------------------------------------------------------------
const GOALS_KEY = 'reflow.goals.v1';
const GOAL_IDLE_MS = 5 * 60 * 1000;
let goalsCache = null;
let goalTimer = null;
let goalLastTick = 0;
let goalLastInteract = 0;

function loadGoals() {
  if (goalsCache) return goalsCache;
  let g = {};
  try { g = JSON.parse(localStorage.getItem(GOALS_KEY) || '{}') || {}; } catch { g = {}; }
  goalsCache = {
    dailyGoal: Math.max(1, Number(g.dailyGoal) || 30),
    annualGoal: Math.max(1, Number(g.annualGoal) || 12),
    days: g.days && typeof g.days === 'object' ? g.days : {},
    finished: g.finished && typeof g.finished === 'object' ? g.finished : {},
  };
  return goalsCache;
}
function saveGoals() {
  try { localStorage.setItem(GOALS_KEY, JSON.stringify(loadGoals())); } catch {}
}
function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function todaySeconds() { return Math.floor(Number(loadGoals().days[dayKey()]) || 0); }
function formatGoalTime(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function setRing(el, ratio) {
  if (!el) return;
  const r = Number(el.getAttribute('r')) || 27;
  const c = 2 * Math.PI * r;
  el.style.strokeDasharray = String(c);
  el.style.strokeDashoffset = String(c * (1 - clamp(ratio, 0, 1)));
}
function renderGoalRing() {
  const g = loadGoals(), sec = todaySeconds();
  const num = $('#goal-ring-num'), goal = $('#goal-ring-goal');
  if (num) num.textContent = String(Math.floor(sec / 60));
  if (goal) goal.textContent = String(g.dailyGoal);
  setRing($('#goal-ring-fill'), sec / (g.dailyGoal * 60));
  const btn = $('#goal-ring');
  if (btn) btn.setAttribute('aria-label', `Metas de leitura: ${Math.floor(sec / 60)} de ${g.dailyGoal} minutos hoje`);
}
function goalStreak() {
  const days = loadGoals().days;
  let streak = 0;
  const d = new Date();
  if (!(Number(days[dayKey(d)]) > 0)) d.setDate(d.getDate() - 1);
  while (Number(days[dayKey(d)]) > 0) { streak++; d.setDate(d.getDate() - 1); }
  return streak;
}
function renderGoals() {
  const g = loadGoals(), sec = todaySeconds();
  renderGoalRing();
  const t = $('#goal-today-time'); if (t) t.textContent = formatGoalTime(sec);
  setRing($('#goal-big-fill'), sec / (g.dailyGoal * 60));
  const de = $('#goal-daily-edit');
  if (de) de.textContent = `de sua meta de ${g.dailyGoal} minutos`;
  const ae = $('#goal-annual-edit');
  if (ae) ae.textContent = `Meta anual: ${g.annualGoal} livros`;
  // Semana domingo a sábado
  const week = $('#goal-week');
  if (week) {
    week.replaceChildren();
    const now = new Date(), start = new Date(now);
    start.setDate(now.getDate() - now.getDay());
    'DSTQQSS'.split('').forEach((letter, i) => {
      const d = new Date(start); d.setDate(start.getDate() + i);
      const read = Number(g.days[dayKey(d)]) > 0;
      const cell = document.createElement('div');
      cell.className = 'goal-day' + (read ? ' is-read' : '') + (dayKey(d) === dayKey(now) ? ' is-today' : '');
      cell.innerHTML = `<span class="goal-day-letter">${letter}</span><span class="goal-day-dot">${read ? '✓' : d.getDate()}</span>`;
      week.append(cell);
    });
  }
  const streak = goalStreak();
  const st = $('#goal-streak');
  if (st) st.textContent = streak > 0
    ? `Sequência de ${streak} ${streak === 1 ? 'dia' : 'dias'} lendo`
    : 'Começar uma nova sequência';
  // Livros concluídos no ano + espaços numerados
  const year = new Date().getFullYear();
  const yt = $('#goal-year-title');
  if (yt) yt.textContent = `Livros lidos este ano (${year})`;
  const grid = $('#goal-year-grid');
  if (grid) {
    for (const url of state.goalCoverUrls || []) URL.revokeObjectURL(url);
    state.goalCoverUrls = [];
    grid.replaceChildren();
    const done = Object.entries(g.finished)
      .filter(([, ts]) => new Date(ts).getFullYear() === year)
      .sort((a, b) => a[1] - b[1]);
    const slots = Math.max(g.annualGoal, done.length);
    for (let i = 0; i < slots; i++) {
      const slot = document.createElement('div');
      slot.className = 'goal-book-slot';
      const entry = done[i];
      const book = entry && state.shelf.find((b) => b.id === entry[0]);
      if (book && book.cover instanceof Blob && book.cover.size > 0) {
        const url = URL.createObjectURL(book.cover);
        state.goalCoverUrls.push(url);
        const img = document.createElement('img');
        img.src = url; img.alt = book.doc?.title || '';
        slot.append(img);
      } else if (book) {
        slot.classList.add('is-done');
        slot.textContent = (book.doc?.title || '?').slice(0, 2).toUpperCase();
        slot.title = book.doc?.title || '';
      } else {
        slot.classList.add('is-empty');
        slot.textContent = String(i + 1);
      }
      grid.append(slot);
    }
  }
  const cont = $('#goal-continue');
  if (cont) {
    const current = state.shelf
      .filter((b) => { const p = progressFor(b.id).percent; return p > 0 && p < 98; })
      .sort((a, b) => (state.progress[b.id]?.updatedAt || 0) - (state.progress[a.id]?.updatedAt || 0))[0];
    cont.textContent = current ? `Continuar lendo: ${truncate(current.doc?.title || 'livro', 32)}` : 'Continuar lendo';
    cont.onclick = () => { if (current) openBook(current.id); else showTab('library'); };
  }
}
function noteBookFinished(id) {
  const g = loadGoals();
  if (!g.finished[id]) { g.finished[id] = Date.now(); saveGoals(); }
}
function goalTick() {
  const now = Date.now();
  const elapsed = Math.min(10, (now - goalLastTick) / 1000);
  goalLastTick = now;
  if (document.visibilityState !== 'visible' || !state.book) return;
  if (now - goalLastInteract > GOAL_IDLE_MS) return;
  const g = loadGoals(), key = dayKey();
  g.days[key] = (Number(g.days[key]) || 0) + elapsed;
  saveGoals();
  renderGoalRing();
  if (state.tab === 'goals') renderGoals();
}
function startGoalTracking() {
  goalLastTick = Date.now();
  goalLastInteract = Date.now();
  if (!goalTimer) goalTimer = setInterval(goalTick, 1000);
}
function stopGoalTracking() {
  goalTick();
  if (goalTimer) { clearInterval(goalTimer); goalTimer = null; }
  renderGoalRing();
}
function bindGoals() {
  $('#goal-ring')?.addEventListener('click', () => { showTab('goals'); jumpTo(0); });
  $('#goals-back')?.addEventListener('click', () => { showTab('home'); jumpTo(0); });
  $('#goal-daily-edit')?.addEventListener('click', () => {
    const g = loadGoals();
    const v = prompt('Meta diária de leitura (minutos):', String(g.dailyGoal));
    const n = Math.round(Number(v));
    if (v !== null && n >= 1 && n <= 1440) { g.dailyGoal = n; saveGoals(); renderGoals(); }
  });
  $('#goal-annual-edit')?.addEventListener('click', () => {
    const g = loadGoals();
    const v = prompt('Meta de livros por ano:', String(g.annualGoal));
    const n = Math.round(Number(v));
    if (v !== null && n >= 1 && n <= 365) { g.annualGoal = n; saveGoals(); renderGoals(); }
  });
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    document.addEventListener(ev, () => { goalLastInteract = Date.now(); }, { passive: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { goalTick(); saveGoals(); }
    else { goalLastTick = Date.now(); goalLastInteract = Date.now(); }
  });
  renderGoalRing();
}

function hideAppSplash() {
  if (window.__reflowSplashTimer) clearTimeout(window.__reflowSplashTimer);
  const splash = document.getElementById('app-splash');
  if (!splash) return;
  splash.classList.add('is-hidden');
  setTimeout(() => splash.remove(), 500);
}

async function init() {
  state.settings = loadSettings();
  applySettings();
  bindUploadEvents();
  bindHomeEvents();
  bindReaderEvents();
  setReaderControls(false);
  bindSettingsEvents();
  bindGoals();
  document.body.dataset.view = 'home';
  showTab('home');

  await migrateLegacyStore();
  await refreshShelf();
  checkForUpdate({ initial: true });
  window.__reflowDebug = { state, els };
  hideAppSplash();
}

init();
