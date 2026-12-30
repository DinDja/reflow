// Reflow: fonte BDeBooks da Loja de Livros, com filtro de direitos por livro.
//
// A BDeBooks marca na página de cada livro quando a obra é de domínio
// público ("Livro de domínio público. Esta obra está no domínio público e
// está livre de direitos autorais.") ou quando é publicada sob licença
// Creative Commons (ex.: acervo SciELO Books, CC BY 4.0). Só esses livros
// entram na loja: candidato sem aviso explícito de direitos na própria
// página é descartado inteiro, sem mostrar título, capa ou link.
//
// A busca usa a página pública de exploração do site e depois lê a página
// de cada candidato, um por vez, com intervalo entre pedidos. Sem espelhar
// catálogo, sem download em massa, sem contornar proteção do site. Se o
// navegador não puder ler as páginas (CORS ou bloqueio), a fonte devolve
// lista vazia e as outras fontes da loja seguem normalmente.

const BASE = 'https://bdebooks.com';
const MAX_CANDIDATES = 12;
const REQUEST_GAP_MS = 350;
const FETCH_TIMEOUT_MS = 12000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function htmlToText(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

function absoluteUrl(href, base = BASE) {
  try {
    return new URL(decodeEntities(href), base).href;
  } catch {
    return null;
  }
}

/**
 * Direitos explícitos na página do livro. Devolve null quando a página não
 * afirma domínio público nem licença Creative Commons: nesse caso o livro
 * não aparece na loja de jeito nenhum.
 */
export function detectRights(html) {
  const text = htmlToText(html);
  // O aviso de direitos fica na seção "Ler ou baixar". Quando ela existe,
  // só ela conta, para um livro relacionado na mesma página não liberar
  // este aqui por engano.
  const sectionStart = Math.max(text.lastIndexOf('Ler ou baixar'), text.lastIndexOf('Read or download'));
  const scope = sectionStart === -1 ? text : text.slice(sectionStart);

  if (/Livro de domínio público/i.test(scope) && /livre de direitos autorais/i.test(scope)) {
    return { kind: 'public-domain', label: 'Domínio público' };
  }
  if (/Public domain book/i.test(scope) && /free of copyright/i.test(scope)) {
    return { kind: 'public-domain', label: 'Domínio público' };
  }
  const cc =
    scope.match(/licença Creative Commons (Atribuição[^.]*)/i) ||
    scope.match(/sob (?:a )?licença Creative Commons/i) ||
    scope.match(/Creative Commons (?:licen[çc]e|Atribuição)/i) ||
    scope.match(/\bCC BY(?:-SA|-NC|-ND)?(?: 4\.0)?\b/);
  if (cc) {
    const detail = cc[1] ? ` ${cc[1].trim()}` : '';
    return { kind: 'creative-commons', label: `Creative Commons${detail}` };
  }
  return null;
}

function metaContent(html, property) {
  const patterns = [
    new RegExp(`<meta[^>]+property=["']${property}["'][^>]+content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${property}["']`, 'i'),
    new RegExp(`<meta[^>]+name=["']${property}["'][^>]+content=["']([^"']*)["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = String(html).match(pattern);
    if (match) return decodeEntities(match[1]).trim();
  }
  return '';
}

function jsonLdBook(html) {
  const blocks = String(html).matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const block of blocks) {
    try {
      const data = JSON.parse(block[1]);
      const nodes = Array.isArray(data) ? data : data['@graph'] || [data];
      const book = nodes.find((node) => /Book/i.test(String(node?.['@type'] || '')));
      if (book) return book;
    } catch {
      /* JSON-LD quebrado não derruba a fonte */
    }
  }
  return null;
}

function cleanTitle(raw) {
  return decodeEntities(raw)
    .replace(/\s*[·|-]\s*(PDF e EPUB Grátis|Free PDF, EPUB|PDF, EPUB|EPUB Grátis)\s*$/i, '')
    .trim();
}

function authorFromPage(html, title) {
  const ld = jsonLdBook(html);
  const ldAuthor = Array.isArray(ld?.author) ? ld.author[0] : ld?.author;
  const ldName = typeof ldAuthor === 'string' ? ldAuthor : ldAuthor?.name;
  if (ldName) return decodeEntities(ldName).trim();

  const text = htmlToText(html);
  const dados = text.match(/Dados do livro Autor (.+?)(?: Primeira publicação| Tempo de leitura| Páginas| Idioma)/i);
  if (dados) return dados[1].trim();

  // Título no formato "Nome do livro de Autor" da própria página.
  const og = cleanTitle(metaContent(html, 'og:title'));
  const split = og.match(/^(.+?) de ([^·]+)$/);
  if (split && split[1].trim() === title) return split[2].trim();
  return '';
}

function downloadUrls(html, pageUrl) {
  let epubUrl = null;
  let pdfUrl = null;
  const anchors = String(html).matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi);
  for (const anchor of anchors) {
    const href = absoluteUrl(anchor[1], pageUrl);
    if (!href || !href.startsWith(BASE)) continue;
    const label = htmlToText(anchor[2]);
    const isDownload = /\/(?:ptdl|dl|esdl|frdl)\//i.test(href) || /\.(?:epub|pdf)(?:\?|$)/i.test(href);
    if (!isDownload) continue;
    if (!epubUrl && (/\.epub(?:\?|$)/i.test(href) || /\bEPUB\b/i.test(label))) epubUrl = href;
    else if (!pdfUrl && (/\.pdf(?:\?|$)/i.test(href) || /\bPDF\b/i.test(label))) pdfUrl = href;
  }
  return { epubUrl, pdfUrl };
}

/**
 * Página de um livro -> item da loja, ou null sem direitos explícitos ou
 * sem arquivo baixável.
 */
export function parseBookPage(html, pageUrl) {
  const rights = detectRights(html);
  if (!rights) return null;

  const ld = jsonLdBook(html);
  const ogTitle = cleanTitle(metaContent(html, 'og:title'));
  let title = decodeEntities(ld?.name || '').trim() || ogTitle;
  if (!title) return null;
  // og:title vem como "Título de Autor": tira o autor conhecido do fim,
  // sem cortar título que tenha "de" no meio.
  const knownAuthor = authorFromPage(html, title);
  if (!ld?.name && knownAuthor && title.endsWith(` de ${knownAuthor}`)) {
    title = title.slice(0, -(` de ${knownAuthor}`).length).trim();
  }

  const { epubUrl, pdfUrl } = downloadUrls(html, pageUrl);
  if (!epubUrl && !pdfUrl) return null;

  const coverRaw = metaContent(html, 'og:image') || (typeof ld?.image === 'string' ? ld.image : ld?.image?.url) || '';
  const slug = (() => {
    try {
      return new URL(pageUrl).pathname.replace(/\/+$/, '').split('/').pop();
    } catch {
      return title;
    }
  })();

  return {
    source: 'BDeBooks',
    id: `bdebooks-${slug}`,
    title,
    author: knownAuthor,
    coverUrl: coverRaw ? absoluteUrl(coverRaw, pageUrl) : null,
    textUrl: null,
    epubUrl,
    pdfUrl,
    downloads: 0,
    rights: rights.label,
  };
}

/** Página de exploração -> URLs candidatas de livros, sem repetir. */
export function parseExplorePage(html) {
  const seen = new Set();
  const urls = [];
  const anchors = String(html).matchAll(/href=["']([^"']*\/books\/[^"'#?]+\/?)["']/gi);
  for (const anchor of anchors) {
    const url = absoluteUrl(anchor[1]);
    if (!url || !url.startsWith(`${BASE}/`)) continue;
    if (/\/(?:read|listen)\/?$/i.test(url)) continue;
    const clean = url.replace(/\/?$/, '/');
    if (seen.has(clean)) continue;
    seen.add(clean);
    urls.push(clean);
    if (urls.length >= MAX_CANDIDATES) break;
  }
  return urls;
}

async function fetchText(url, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: controller.signal, credentials: 'omit' });
    if (!res.ok) throw new Error(`BDeBooks respondeu ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Busca na BDeBooks e devolve só livros com direitos explícitos na página.
 * Qualquer falha de rede ou bloqueio vira lista vazia: a loja continua com
 * Gutenberg e Internet Archive.
 */
export async function searchBdebooks(query, { page = 1, fetchImpl = fetch } = {}) {
  const params = new URLSearchParams({ q: query });
  if (page > 1) params.set('page', String(page));
  let exploreHtml;
  try {
    exploreHtml = await fetchText(`${BASE}/pt/explore/?${params}`, fetchImpl);
  } catch {
    return { items: [], hasMore: false };
  }

  const candidates = parseExplorePage(exploreHtml);
  const items = [];
  for (const url of candidates) {
    await wait(REQUEST_GAP_MS);
    try {
      const html = await fetchText(url, fetchImpl);
      const item = parseBookPage(html, url);
      if (item) items.push(item);
    } catch {
      /* um candidato ilegível não derruba os outros */
    }
  }
  return { items, hasMore: candidates.length >= MAX_CANDIDATES };
}
