// Reflow — geração de EPUB 3 (roda no navegador e no Node).
//
// O EPUB é um ZIP com:
//   mimetype (sem compressão, primeiro)
//   META-INF/container.xml
//   OEBPS/content.opf, nav.xhtml, toc.ncx, style.css, chapter-N.xhtml
//
// Nada aqui depende de Node: o download acontece no próprio navegador, a
// partir do documento guardado no IndexedDB.
//
// O índice do EPUB é o mesmo do leitor interno (doc.toc): um arquivo por
// capítulo de nível 1, e nav.xhtml/toc.ncx aninhados apontando para o
// arquivo + âncora (id do bloco) de cada entrada. Documentos antigos, sem
// índice utilizável, caem na divisão por h1/h2 ou em partes por tamanho.

import { zipSync, strToU8 } from './vendor/fflate.mjs';

const CHUNK_CHARS = 12000;

/**
 * Gera um EPUB 3 a partir do documento estruturado.
 * Devolve um Uint8Array com o arquivo .epub.
 */
export function buildEpub(doc, cover = null) {
  // cover: { bytes: Uint8Array, mediaType: 'image/jpeg' | 'image/png' } | null
  const coverExt = cover?.mediaType === 'image/png' ? 'png' : 'jpg';
  const coverHref = cover?.bytes?.length ? `cover.${coverExt}` : null;
  const lang = doc.language || 'pt-BR';
  const title = doc.title || 'Documento sem título';
  const { chapters, nav } = planBook(doc);
  const identifier = `urn:uuid:${isUuid(doc.id) ? doc.id : newUuid()}`;
  const modified = toIsoUtc(doc.createdAt || new Date().toISOString());

  const files = {};
  files['mimetype'] = [strToU8('application/epub+zip'), { level: 0 }];
  files['META-INF/container.xml'] = strToU8(containerXml());
  files['OEBPS/content.opf'] = strToU8(contentOpf({ doc, title, lang, identifier, modified, chapters, coverHref, coverType: cover?.mediaType }));
  if (coverHref) {
    files[`OEBPS/${coverHref}`] = cover.bytes;
    files['OEBPS/cover.xhtml'] = strToU8(coverXhtml({ title, lang, coverHref }));
  }
  files['OEBPS/nav.xhtml'] = strToU8(navXhtml({ title, lang, nav }));
  files['OEBPS/toc.ncx'] = strToU8(tocNcx({ title, lang, identifier, nav }));
  files['OEBPS/style.css'] = strToU8(STYLESHEET);

  chapters.forEach((chapter, index) => {
    files[`OEBPS/chapter-${index + 1}.xhtml`] = strToU8(chapterXhtml({ chapter, lang, index }));
  });

  return zipSync(files, { level: 6 });
}

function newUuid() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues) {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// ---------------------------------------------------------------------------
// Capítulos e navegação
// ---------------------------------------------------------------------------

// Decide a divisão em arquivos e a árvore de navegação.
// chapters: [{ title, start, end, blocks }]  (start/end = índices globais)
// nav: [{ text, level, href }] na ordem do índice.
function planBook(doc) {
  const blocks = Array.isArray(doc.blocks) ? doc.blocks : [];
  const toc = (Array.isArray(doc.toc) ? doc.toc : []).filter(
    (e) => e && typeof e.text === 'string' && e.text.trim(),
  );

  // Índice com índice de bloco (extração atual): nível 1 vira arquivo.
  const tocWithBlock = toc.filter(
    (e) => Number.isInteger(e.block) && e.block >= 0 && e.block < blocks.length,
  );
  const level1 = tocWithBlock.filter((e) => (e.level || 1) === 1);

  let starts = null;
  let splitTitles = null;
  if (level1.length >= 2 || (level1.length === 1 && tocWithBlock.length > 1)) {
    starts = level1.map((e) => e.block);
    splitTitles = level1.map((e) => e.text);
  } else {
    // Sem índice utilizável: divide por h1, senão h2 (documentos antigos).
    const h1s = [];
    const h2s = [];
    blocks.forEach((b, i) => {
      if (b.type === 'h1') h1s.push(i);
      else if (b.type === 'h2') h2s.push(i);
    });
    if (h1s.length) starts = h1s;
    else if (h2s.length) starts = h2s;
  }

  let chapters;
  if (starts?.length) {
    // Rótulos ("CAPÍTULO 1") logo antes do título entram no mesmo capítulo.
    const titleByStart = new Map();
    starts.forEach((start, i) => {
      let s = start;
      while (s > 0 && blocks[s - 1].type === 'label') s--;
      if (!titleByStart.has(s)) titleByStart.set(s, splitTitles?.[i]);
    });
    const uniqueStarts = [...titleByStart.keys()].sort((a, b) => a - b);
    chapters = [];
    if (uniqueStarts[0] > 0) {
      const head = blocks.slice(0, uniqueStarts[0]);
      if (head.some((b) => b.type !== 'label')) {
        chapters.push({ title: 'Abertura', start: 0, end: uniqueStarts[0], frontMatter: true });
      }
    }
    uniqueStarts.forEach((start, i) => {
      const end = i + 1 < uniqueStarts.length ? uniqueStarts[i + 1] : blocks.length;
      const slice = blocks.slice(start, end);
      const heading = slice.find((b) => /^h[1-3]$/.test(b.type));
      const tocTitle = titleByStart.get(start);
      chapters.push({
        title: tocTitle || (heading ? heading.text : `Parte ${chapters.length + 1}`),
        start,
        end,
      });
    });
  } else {
    // Sem títulos detectáveis: divide em partes de tamanho confortável.
    chapters = [];
    let start = 0;
    let size = 0;
    blocks.forEach((b, i) => {
      size += String(b.text || '').length;
      if (size >= CHUNK_CHARS && i + 1 < blocks.length) {
        chapters.push({ title: `Parte ${chapters.length + 1}`, start, end: i + 1 });
        start = i + 1;
        size = 0;
      }
    });
    if (start < blocks.length || !chapters.length) {
      chapters.push({ title: chapters.length ? `Parte ${chapters.length + 1}` : 'Texto', start, end: blocks.length });
    }
  }

  for (const chapter of chapters) {
    chapter.blocks = blocks.slice(chapter.start, chapter.end);
  }

  // Âncora de cada bloco: id existente ou b<índice global> (o mesmo esquema
  // da extração), gravado no XHTML do capítulo.
  const anchorOf = (blockIndex) => {
    const id = blocks[blockIndex]?.id;
    return typeof id === 'string' && /^[A-Za-z][\w.-]*$/.test(id) ? id : `b${blockIndex}`;
  };
  const chapterOfBlock = (blockIndex) =>
    chapters.findIndex((ch) => blockIndex >= ch.start && blockIndex < ch.end);
  const blockIndexById = new Map();
  blocks.forEach((b, i) => { if (b.id) blockIndexById.set(b.id, i); });

  // Navegação a partir do índice do documento, quando toda entrada resolve
  // para um arquivo/âncora; senão, um item por capítulo.
  let nav = null;
  if (toc.length) {
    const resolved = [];
    let allResolved = true;
    for (const entry of toc) {
      let blockIndex = Number.isInteger(entry.block) ? entry.block : blockIndexById.get(entry.id);
      if (blockIndex == null || blockIndex < 0 || blockIndex >= blocks.length) {
        allResolved = false;
        break;
      }
      const chapterIndex = chapterOfBlock(blockIndex);
      if (chapterIndex === -1) { allResolved = false; break; }
      resolved.push({
        text: entry.text,
        level: Math.max(1, Math.min(3, entry.level || 1)),
        href: `chapter-${chapterIndex + 1}.xhtml#${anchorOf(blockIndex)}`,
      });
    }
    if (allResolved && resolved.length) {
      nav = resolved;
      // Abertura (front matter antes do 1º capítulo) entra no índice também.
      if (chapters[0]?.frontMatter) {
        nav = [{ text: 'Abertura', level: 1, href: 'chapter-1.xhtml' }, ...nav];
      }
    }
  }
  if (!nav) {
    nav = chapters.map((ch, i) => ({ text: ch.title, level: 1, href: `chapter-${i + 1}.xhtml` }));
  }

  return { chapters, nav };
}

// Árvore aninhada a partir da lista plana com níveis.
function navTree(nav) {
  const root = [];
  const stack = [{ level: 0, children: root }];
  for (const entry of nav) {
    const node = { ...entry, children: [] };
    while (stack.length > 1 && stack[stack.length - 1].level >= entry.level) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push({ level: entry.level, children: node.children });
  }
  return root;
}

// ---------------------------------------------------------------------------
// Arquivos XML
// ---------------------------------------------------------------------------

function containerXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;
}

function contentOpf({ doc, title, lang, identifier, modified, chapters, coverHref, coverType }) {
  const manifest = chapters
    .map((_, i) => `    <item id="ch-${i + 1}" href="chapter-${i + 1}.xhtml" media-type="application/xhtml+xml"/>`)
    .join('\n');
  const spine = chapters.map((_, i) => `    <itemref idref="ch-${i + 1}"/>`).join('\n');
  const coverMeta = coverHref ? '\n    <meta name="cover" content="cover-image"/>' : '';
  const coverItems = coverHref
    ? `\n    <item id="cover-image" href="${coverHref}" media-type="${coverType || 'image/jpeg'}" properties="cover-image"/>` +
      '\n    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>'
    : '';
  const coverSpine = coverHref ? '    <itemref idref="cover"/>\n' : '';
  const creator = doc.author
    ? `\n    <dc:creator id="creator">${escapeXml(doc.author)}</dc:creator>` +
      '\n    <meta refines="#creator" property="role" scheme="marc:relators">aut</meta>'
    : '';

  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="${escapeXml(lang)}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">${escapeXml(identifier)}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:language>${escapeXml(lang)}</dc:language>${creator}
    <meta property="dcterms:modified">${escapeXml(modified)}</meta>${coverMeta}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>${coverItems}
${manifest}
  </manifest>
  <spine toc="ncx">
${coverSpine}${spine}
  </spine>
</package>
`;
}

function coverXhtml({ title, lang, coverHref }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(lang)}" lang="${escapeXml(lang)}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(title)}</title>
  <style>html,body{margin:0;padding:0}img{display:block;width:100%;height:auto}</style>
</head>
<body>
  <img src="${coverHref}" alt="${escapeXml(title)}"/>
</body>
</html>
`;
}

function navXhtml({ title, lang, nav }) {
  const renderList = (nodes, indent) => {
    const pad = ' '.repeat(indent);
    const items = nodes.map((node) => {
      const link = `<a href="${escapeXml(node.href)}">${escapeXml(node.text)}</a>`;
      if (!node.children.length) return `${pad}  <li>${link}</li>`;
      return `${pad}  <li>${link}\n${renderList(node.children, indent + 4)}\n${pad}  </li>`;
    });
    return `${pad}<ol>\n${items.join('\n')}\n${pad}</ol>`;
  };

  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(lang)}" lang="${escapeXml(lang)}">
<head>
  <meta charset="utf-8"/>
  <title>Sumário — ${escapeXml(title)}</title>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Sumário</h1>
${renderList(navTree(nav), 4)}
  </nav>
</body>
</html>
`;
}

function tocNcx({ title, lang, identifier, nav }) {
  let playOrder = 0;
  const renderPoints = (nodes, indent) => {
    const pad = ' '.repeat(indent);
    return nodes.map((node) => {
      playOrder += 1;
      const order = playOrder;
      const head =
        `${pad}<navPoint id="nav-${order}" playOrder="${order}">\n` +
        `${pad}  <navLabel><text>${escapeXml(node.text)}</text></navLabel>\n` +
        `${pad}  <content src="${escapeXml(node.href)}"/>`;
      if (!node.children.length) return `${head}\n${pad}</navPoint>`;
      return `${head}\n${renderPoints(node.children, indent + 2)}\n${pad}</navPoint>`;
    }).join('\n');
  };
  const depth = Math.max(1, ...nav.map((e) => e.level));

  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="${escapeXml(lang)}">
  <head>
    <meta name="dtb:uid" content="${escapeXml(identifier)}"/>
    <meta name="dtb:depth" content="${depth}"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <navMap>
${renderPoints(navTree(nav), 4)}
  </navMap>
</ncx>
`;
}

function chapterXhtml({ chapter, lang, index }) {
  // Se o capítulo abre com h2 (divisão antiga por h2), sobe os títulos um
  // nível no arquivo para o capítulo ter um h1.
  const firstHeading = chapter.blocks.find((b) => /^h[1-3]$/.test(b.type));
  const shift = firstHeading?.type === 'h2' ? 1 : 0;
  const body = chapter.blocks
    .map((b, i) => {
      const text = escapeXml(b.text);
      const globalIndex = chapter.start + i;
      const anchor = typeof b.id === 'string' && /^[A-Za-z][\w.-]*$/.test(b.id) ? b.id : `b${globalIndex}`;
      if (/^h[1-3]$/.test(b.type)) {
        const level = Math.max(1, Math.min(3, Number(b.type[1]) - shift));
        return `    <h${level} id="${anchor}">${text}</h${level}>`;
      }
      if (b.type === 'label') return `    <p class="label" id="${anchor}">${text}</p>`;
      return `    <p id="${anchor}">${text}</p>`;
    })
    .join('\n');
  const epubType = chapter.frontMatter ? 'frontmatter' : 'chapter';

  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(lang)}" lang="${escapeXml(lang)}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(chapter.title)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <section id="chapter-${index + 1}" epub:type="${epubType}">
${body}
  </section>
</body>
</html>
`;
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value || '');
}

function toIsoUtc(value) {
  const d = new Date(value);
  const date = Number.isNaN(d.getTime()) ? new Date() : d;
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const STYLESHEET = `@charset "utf-8";

html, body {
  margin: 0;
  padding: 0;
}

body {
  font-family: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
  line-height: 1.6;
  text-align: justify;
  overflow-wrap: break-word;
  hyphens: auto;
  -webkit-hyphens: auto;
}

p {
  margin: 0 0 0.65em;
  text-indent: 1.4em;
  orphans: 2;
  widows: 2;
}

p.label + p,
p.label + h1,
p.label + h2,
h1 + p,
h2 + p,
h3 + p,
p:first-child {
  text-indent: 0;
}

h1, h2, h3, p.label {
  text-align: left;
  hyphens: none;
  -webkit-hyphens: none;
}

h1 {
  font-size: 1.6em;
  line-height: 1.2;
  margin: 1.2em 0 0.9em;
  page-break-before: always;
}

h2 {
  font-size: 1.25em;
  line-height: 1.25;
  margin: 1.4em 0 0.6em;
}

h3 {
  font-size: 1.08em;
  margin: 1.2em 0 0.45em;
}

p.label {
  font-family: sans-serif;
  font-size: 0.72em;
  font-weight: bold;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: #b45309;
  margin: 1.2em 0 0.35em;
  text-indent: 0;
}
`;
