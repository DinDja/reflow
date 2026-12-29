// Reflow — leitura de EPUB (sem conversão).
//
// Um EPUB é um ZIP com XHTML dentro. Aqui a gente abre o ZIP na mão
// (diretório central + DecompressionStream, nativo do navegador),
// lê container.xml -> OPF (metadados, manifest, spine), o sumário
// (nav.xhtml ou toc.ncx) e transforma cada documento da spine em
// blocos { type, text } no mesmo formato que a extração de PDF gera.
// Assim o livro entra na mesma estante e abre no mesmo leitor.

const DECODER = new TextDecoder('utf-8');

// Entidades nomeadas: no navegador quem decodifica é o próprio parser
// HTML (textarea), que conhece a tabela inteira. Fora do navegador
// (teste em Node) vale a tabela abaixo: latinas acentuadas + pontuação.
// A substituição é em uma passada só, então "&amp;eacute;" vira o texto
// literal "&eacute;", sem decodificar duas vezes.
const NAMED_ENTITIES = (() => {
  const map = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    mdash: '—', ndash: '–', hellip: '…', ldquo: '“', rdquo: '”',
    lsquo: '‘', rsquo: '’', sbquo: '‚', bdquo: '„', laquo: '«', raquo: '»',
    lsquo2: '‹', rsaquo: '›', lsaquo: '‹', bull: '•', middot: '·',
    copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±', times: '×',
    divide: '÷', frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹',
    sup2: '²', sup3: '³', micro: 'µ', para: '¶', sect: '§', dagger: '†',
    Dagger: '‡', permil: '‰', prime: '′', Prime: '″', euro: '€',
    pound: '£', yen: '¥', cent: '¢', curren: '¤', brvbar: '¦', uml: '¨',
    ordf: 'ª', ordm: 'º', iexcl: '¡', iquest: '¿', szlig: 'ß',
    agrave: 'à', aelig: 'æ', AElig: 'Æ', oelig: 'œ', OElig: 'Œ',
    eth: 'ð', ETH: 'Ð', thorn: 'þ', THORN: 'Þ', oslash: 'ø', Oslash: 'Ø',
    aring: 'å', Aring: 'Å', scaron: 'š', Scaron: 'Š', zcaron: 'ž',
    Zcaron: 'Ž', fnof: 'ƒ', circ: 'ˆ', tilde: '˜', ensp: ' ', emsp: ' ',
    thinsp: ' ', zwnj: '', zwj: '', lrm: '', rlm: '', shy: '',
    minus: '−', lowast: '∗', radic: '√', infin: '∞', ne: '≠', le: '≤',
    ge: '≥', alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', omega: 'ω',
    Omega: 'Ω', pi: 'π', Sigma: 'Σ', Delta: 'Δ',
  };
  const accents = {
    grave: '̀', acute: '́', circ: '̂', tilde: '̃', uml: '̈',
    ring: '̊', cedil: '̧', macr: '̄', breve: '̆', dot: '̇',
    ogon: '̨', caron: '̌', dblac: '̋',
  };
  for (const letter of 'aeiouyAEIOUYnNcCsSzZlLrRgG') {
    for (const [name, combining] of Object.entries(accents)) {
      const composed = (letter + combining).normalize('NFC');
      if (composed.length === 1) map[letter + name] = composed;
    }
  }
  return map;
})();

let entityDecoderEl = null;

function decodeEntities(text) {
  const raw = String(text ?? '');
  if (!raw.includes('&')) return raw;
  if (typeof document !== 'undefined' && document.createElement) {
    entityDecoderEl ??= document.createElement('textarea');
    entityDecoderEl.innerHTML = raw;
    return entityDecoderEl.value;
  }
  return raw.replace(/&(#x[0-9a-f]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      return safeCodePoint(code) || whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

function safeCodePoint(code) {
  try {
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
  } catch {
    return '';
  }
}

const INLINE_TAGS =
  'span|b|i|em|strong|a|sup|sub|small|abbr|cite|q|code|font|u|s|mark|time|wbr';

function cleanText(html) {
  let inner = String(html ?? '');
  // Capitular: letra inicial em elemento próprio (class drop/capitular ou
  // span de uma letra só no começo do bloco) cola no resto da palavra,
  // mesmo se houver espaço depois do elemento: "E" + "ra" = "Era".
  inner = inner.replace(
    /^\s*<(?:span|font|b|strong)\b[^>]*(?:class|style)\s*=\s*"[^"]*(?:drop|capitular|initial|lettrine|font-size)[^"]*"[^>]*>\s*([A-Za-zÀ-Þ])\s*<\/(?:span|font|b|strong)>\s*(?=[a-zà-ÿ])/i,
    '$1',
  );
  return decodeEntities(
    inner
      .replace(/<br\s*\/?>/gi, ' ')
      // Tag inline não separa palavra: <span>E</span>ra continua "Era",
      // e <em>palavra</em> colada na pontuação não ganha espaço.
      .replace(new RegExp(`</?(?:${INLINE_TAGS})\\b[^>]*>`, 'gi'), '')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function attr(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return match ? decodeEntities(match[1] ?? match[2] ?? '') : '';
}

function tagText(xml, localName) {
  const match = new RegExp(
    `<(?:[\\w.-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${localName}>`,
    'i',
  ).exec(xml);
  return match ? cleanText(match[1]) : '';
}

function allTags(xml, localName) {
  const tags = [];
  const re = new RegExp(`<(?:[\\w.-]+:)?${localName}\\b[^>]*>`, 'gi');
  let match;
  while ((match = re.exec(xml)) !== null) tags.push(match[0]);
  return tags;
}

// ---------------------------------------------------------------------------
// ZIP mínimo (só leitura): diretório central + inflate nativo
// ---------------------------------------------------------------------------

async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Este navegador não sabe descompactar EPUB (sem DecompressionStream).');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function unzip(buffer) {
  const data = new Uint8Array(buffer);
  const view = new DataView(buffer);
  // Acha o End of Central Directory (assinatura PK\x05\x06) de trás pra frente.
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65536); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('O arquivo não parece ser um EPUB (ZIP não encontrado).');

  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries = new Map();

  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = DECODER.decode(data.subarray(offset + 46, offset + 46 + nameLength));
    offset += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) continue;
    // Cabeçalho local: os tamanhos de nome/extra podem diferir do central.
    if (view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = data.subarray(start, start + compressedSize);
    entries.set(name, { method, compressed });
  }

  const files = new Map();
  for (const [name, entry] of entries) {
    if (entry.method === 0) files.set(name, entry.compressed.slice());
    else if (entry.method === 8) files.set(name, await inflateRaw(entry.compressed));
    // Outros métodos são raros em EPUB; o arquivo é ignorado.
  }
  return files;
}

// ---------------------------------------------------------------------------
// Caminhos dentro do EPUB
// ---------------------------------------------------------------------------

function normalizePath(path) {
  const parts = [];
  for (const part of String(path).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

function resolveHref(baseDir, href) {
  const clean = decodeURIComponent(String(href || '').split('#')[0]);
  if (!clean) return '';
  return normalizePath(baseDir ? `${baseDir}/${clean}` : clean);
}

function dirOf(path) {
  const at = path.lastIndexOf('/');
  return at === -1 ? '' : path.slice(0, at);
}

function baseOf(path) {
  return path.split('/').pop() || path;
}

// ---------------------------------------------------------------------------
// XHTML -> blocos
// ---------------------------------------------------------------------------

const BLOCK_TAGS = 'h1|h2|h3|h4|h5|h6|p|li|blockquote|pre|dt|dd|figcaption';

function xhtmlToBlocks(xhtml) {
  let body = String(xhtml ?? '');
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(body);
  if (bodyMatch) body = bodyMatch[1];
  body = body
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ');

  const blocks = [];
  const re = new RegExp(`<(${BLOCK_TAGS})\\b[^>]*>([\\s\\S]*?)</\\1>`, 'gi');
  let match;
  let lastEnd = 0;
  let sawBlock = false;
  while ((match = re.exec(body)) !== null) {
    sawBlock = true;
    lastEnd = re.lastIndex;
    const tag = match[1].toLowerCase();
    // blockquote/pre costumam embrulhar <p>: deixa os de dentro falarem.
    if ((tag === 'blockquote' || tag === 'pre') && /<p\b/i.test(match[2])) continue;
    const text = cleanText(match[2]);
    if (!text) continue;
    if (tag === 'h1' || tag === 'h2' || tag === 'h3') {
      blocks.push({ type: tag, text });
    } else if (tag === 'h4' || tag === 'h5' || tag === 'h6') {
      blocks.push({ type: 'h3', text });
    } else {
      blocks.push({ type: 'p', text });
    }
  }

  if (!sawBlock) {
    // Documento sem tags de bloco: quebra por <br> e parágrafos soltos.
    for (const chunk of body.split(/<br\s*\/?>\s*<br\s*\/?>|<\/div>/i)) {
      const text = cleanText(chunk);
      if (text) blocks.push({ type: 'p', text });
    }
  }
  void lastEnd;
  return dropDuplicateHeadings(blocks);
}

// Título repetido no começo do documento (h1 e logo abaixo o mesmo texto
// em outro elemento, comum em EPUB convertido) aparece uma vez só.
function normalizeHeading(text) {
  return String(text)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function dropDuplicateHeadings(blocks) {
  const seen = new Set();
  return blocks.filter((block, index) => {
    if (index > 2) return true;
    const key = normalizeHeading(block.text);
    if (!key || block.text.length > 120) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Sumário (nav.xhtml do EPUB 3 ou toc.ncx do EPUB 2)
// ---------------------------------------------------------------------------

function tocLabels(files, manifest, opfDir) {
  const labels = new Map(); // caminho resolvido -> rótulo
  const navItem = [...manifest.values()].find((item) => /\bnav\b/.test(item.properties));
  const ncxItem = [...manifest.values()].find((item) => /ncx/i.test(item.mediaType));

  if (navItem) {
    const path = resolveHref(opfDir, navItem.href);
    const xml = files.has(path) ? DECODER.decode(files.get(path)) : '';
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = re.exec(xml)) !== null) {
      const href = attr(`<a${match[1]}>`, 'href');
      const label = cleanText(match[2]);
      const target = resolveHref(dirOf(path), href);
      if (target && label && !labels.has(target)) labels.set(target, label);
    }
  }
  if (!labels.size && ncxItem) {
    const path = resolveHref(opfDir, ncxItem.href);
    const xml = files.has(path) ? DECODER.decode(files.get(path)) : '';
    const re = /<navPoint\b[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b([^>]*)\/>/gi;
    let match;
    while ((match = re.exec(xml)) !== null) {
      const label = cleanText(match[1]);
      const src = attr(`<content${match[2]}>`, 'src');
      const target = resolveHref(dirOf(path), src);
      if (target && label && !labels.has(target)) labels.set(target, label);
    }
  }
  return labels;
}

// ---------------------------------------------------------------------------
// Entrada principal
// ---------------------------------------------------------------------------

/**
 * Lê um EPUB e devolve { doc, cover } no formato da estante.
 * doc.blocks: [{ type: 'h1'|'h2'|'h3'|'p', text, id? }]
 * doc.toc:    [{ id, text, level }]
 * cover: Blob da capa ou null.
 */
export async function parseEpub(buffer, { filename = '' } = {}) {
  const files = await unzip(buffer);
  const textOf = (path) => (files.has(path) ? DECODER.decode(files.get(path)) : '');

  if (!files.has('META-INF/container.xml')) {
    throw new Error('O arquivo não parece ser um EPUB (sem META-INF/container.xml).');
  }
  const container = textOf('META-INF/container.xml');
  const rootfile = allTags(container, 'rootfile')[0] || '';
  const opfPath = normalizePath(attr(rootfile, 'full-path'));
  if (!opfPath || !files.has(opfPath)) {
    throw new Error('EPUB sem pacote OPF legível.');
  }
  const opfDir = dirOf(opfPath);
  const opf = textOf(opfPath);

  const title =
    tagText(opf, 'title') ||
    baseOf(filename).replace(/\.epub$/i, '').replace(/[-_]+/g, ' ').trim() ||
    'Livro sem título';
  const author = tagText(opf, 'creator');
  const language = tagText(opf, 'language') || 'pt-BR';

  const manifest = new Map();
  for (const tag of allTags(opf, 'item')) {
    const id = attr(tag, 'id');
    if (!id) continue;
    manifest.set(id, {
      id,
      href: attr(tag, 'href'),
      mediaType: attr(tag, 'media-type'),
      properties: attr(tag, 'properties'),
    });
  }

  const spineIds = allTags(opf, 'itemref')
    .filter((tag) => attr(tag, 'linear') !== 'no')
    .map((tag) => attr(tag, 'idref'))
    .filter(Boolean);
  if (!spineIds.length) throw new Error('EPUB sem ordem de leitura (spine vazia).');

  const labels = tocLabels(files, manifest, opfDir);
  const blocks = [];
  const toc = [];
  let headingSeq = 0;

  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item || !/xhtml|html/i.test(item.mediaType || 'xhtml')) continue;
    const path = resolveHref(opfDir, item.href);
    if (!files.has(path)) continue;
    const docBlocks = xhtmlToBlocks(textOf(path));
    if (!docBlocks.length) continue;

    const label = labels.get(path);
    const firstHeadingAt = docBlocks.findIndex((b) => b.type === 'h1' || b.type === 'h2');
    if (label && firstHeadingAt === -1) {
      // Se o primeiro bloco já é o título do sumário, promove ele a h1
      // em vez de inserir o mesmo título de novo acima.
      if (normalizeHeading(docBlocks[0].text) === normalizeHeading(label)) {
        docBlocks[0].type = 'h1';
      } else {
        docBlocks.unshift({ type: 'h1', text: label });
      }
    }

    let tocEntryMade = false;
    for (const block of docBlocks) {
      if (block.type === 'h1' || block.type === 'h2' || block.type === 'h3') {
        headingSeq += 1;
        block.id = `epub-h-${headingSeq}`;
        // O sumário lista h1/h2; h3 fica só como título no texto.
        if (block.type !== 'h3') {
          toc.push({ id: block.id, text: label && !tocEntryMade && block.type === 'h1' ? label : block.text, level: block.type === 'h1' ? 1 : 2 });
          tocEntryMade = true;
        }
      }
      blocks.push(block);
    }
  }

  if (!blocks.length) throw new Error('Não achei texto legível neste EPUB.');

  // Capa: properties="cover-image", meta name="cover" ou arquivo *cover*.
  let cover = null;
  const coverMeta = allTags(opf, 'meta').find((tag) => attr(tag, 'name') === 'cover');
  const coverItem =
    [...manifest.values()].find((item) => /\bcover-image\b/.test(item.properties)) ||
    (coverMeta ? manifest.get(attr(coverMeta, 'content')) : null) ||
    [...manifest.values()].find(
      (item) => /^image\//.test(item.mediaType) && /cover/i.test(baseOf(item.href)),
    );
  if (coverItem) {
    const path = resolveHref(opfDir, coverItem.href);
    if (files.has(path)) {
      cover = new Blob([files.get(path)], { type: coverItem.mediaType || 'image/jpeg' });
    }
  }

  const chars = blocks.reduce((sum, b) => sum + b.text.length, 0);
  const doc = {
    title,
    author,
    language,
    blocks,
    toc,
    pageCount: Math.max(1, Math.round(chars / 1800)),
    stats: { chars, readingMinutes: Math.max(1, Math.round(chars / 900)) },
    sourceFormat: 'epub',
  };
  return { doc, cover };
}
