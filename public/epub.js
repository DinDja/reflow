// Reflow — geração de EPUB 3 (roda no navegador e no Node).
//
// O EPUB é um ZIP com:
//   mimetype (sem compressão, primeiro)
//   META-INF/container.xml
//   OEBPS/content.opf, nav.xhtml, style.css, chapter-N.xhtml
//
// Nada aqui depende de Node: o download acontece no próprio navegador, a
// partir do documento guardado no IndexedDB.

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
  const chapters = splitChapters(doc);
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
  files['OEBPS/nav.xhtml'] = strToU8(navXhtml({ title, lang, chapters }));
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
// Capítulos
// ---------------------------------------------------------------------------

function splitChapters(doc) {
  const blocks = Array.isArray(doc.blocks) ? doc.blocks : [];

  let starts = [];
  let splitLevel = 1;
  let h1s = [];
  let h2s = [];
  blocks.forEach((b, i) => {
    if (b.type === 'h1') h1s.push(i);
    else if (b.type === 'h2') h2s.push(i);
  });

  if (h1s.length) {
    starts = h1s;
  } else if (h2s.length) {
    starts = h2s;
    splitLevel = 2;
  }

  if (starts.length) {
    // Rótulos ("CAPÍTULO 1") logo antes do título entram no mesmo capítulo.
    starts = [...new Set(starts.map((i) => {
      let s = i;
      while (s > 0 && blocks[s - 1].type === 'label') s--;
      return s;
    }))].sort((a, b) => a - b);

    const chapters = [];
    if (starts[0] > 0) {
      const head = blocks.slice(0, starts[0]);
      if (head.some((b) => b.type !== 'label')) {
        chapters.push({ title: 'Abertura', blocks: head, splitLevel });
      }
    }
    starts.forEach((start, i) => {
      const end = i + 1 < starts.length ? starts[i + 1] : blocks.length;
      const slice = blocks.slice(start, end);
      const heading = slice.find((b) => /^h[1-3]$/.test(b.type));
      chapters.push({
        title: heading ? heading.text : `Parte ${chapters.length + 1}`,
        blocks: slice,
        splitLevel,
      });
    });
    return chapters;
  }

  // Sem títulos detectáveis: divide em partes de tamanho confortável.
  const chapters = [];
  let current = [];
  let size = 0;
  for (const b of blocks) {
    current.push(b);
    size += b.text.length;
    if (size >= CHUNK_CHARS) {
      chapters.push({ title: `Parte ${chapters.length + 1}`, blocks: current, splitLevel: 1 });
      current = [];
      size = 0;
    }
  }
  if (current.length) chapters.push({ title: `Parte ${chapters.length + 1}`, blocks: current, splitLevel: 1 });
  if (!chapters.length) chapters.push({ title: 'Texto', blocks: [], splitLevel: 1 });
  return chapters;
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
  const creator = doc.author ? `\n    <dc:creator>${escapeXml(doc.author)}</dc:creator>` : '';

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
    <item id="css" href="style.css" media-type="text/css"/>${coverItems}
${manifest}
  </manifest>
  <spine>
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

function navXhtml({ title, lang, chapters }) {
  const items = chapters
    .map((ch, i) => `      <li><a href="chapter-${i + 1}.xhtml">${escapeXml(ch.title)}</a></li>`)
    .join('\n');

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
    <ol>
${items}
    </ol>
  </nav>
</body>
</html>
`;
}

function chapterXhtml({ chapter, lang, index }) {
  const shift = chapter.splitLevel === 2 ? 1 : 0;
  const body = chapter.blocks
    .map((b) => {
      const text = escapeXml(b.text);
      if (b.type === 'p') return `    <p>${text}</p>`;
      if (b.type === 'label') return `    <p class="label">${text}</p>`;
      const level = Math.max(1, Math.min(3, Number(b.type[1]) - shift));
      return `    <h${level}>${text}</h${level}>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(lang)}" lang="${escapeXml(lang)}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(chapter.title)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <section id="chapter-${index + 1}">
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
