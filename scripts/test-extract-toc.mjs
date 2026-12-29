// Teste da frente conversão/índice: PDF real do Bruno + PDF sintético que
// reproduz o bug do sumário (página "Conteúdo" virando capítulo, frases do
// corpo virando capítulos falsos) + validação estrutural do EPUB gerado.
// Uso: node scripts/test-extract-toc.mjs [--keep]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { inflateRawSync } from 'node:zlib';
import { extractDocument } from '../lib/extract.mjs';
import { buildEpub } from '../lib/epub.mjs';
import { _internals } from '../public/extract-core.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'test-pdfs', 'toc-check');
mkdirSync(outDir, { recursive: true });

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
};

// ---------------------------------------------------------------------------
// 1. PDF sintético reproduzindo o bug
// ---------------------------------------------------------------------------

const NUMERAIS = ['UM', 'DOIS', 'TRÊS', 'QUATRO', 'CINCO', 'SEIS', 'SETE', 'OITO', 'NOVE', 'DEZ',
  'ONZE', 'DOZE', 'TREZE', 'QUATORZE', 'QUINZE', 'DEZESSEIS', 'DEZESSETE'];
const TITULOS = ['O menino que sobreviveu', 'O vidro que sumiu', 'As cartas de ninguém',
  'O guardião das chaves', 'O Beco Diagonal', 'A viagem da plataforma', 'O chapéu seletor',
  'O mestre das poções', 'O duelo da meia-noite', 'O Dia das Bruxas', 'Quadribol',
  'O espelho de Ojesed', 'Nicolau Flamel', 'Norberto, o dragão', 'A Floresta Proibida',
  'Pelo alçapão', 'O homem de duas caras'];

function makeSyntheticPdf({ outline = false } = {}) {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: 'A4', margin: 72 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    if (outline) doc.outline.addItem('Conteúdo');
    // Página de conteúdo (o sumário impresso do livro).
    doc.font('Times-Bold').fontSize(16).text('Conteúdo', { align: 'center' });
    doc.moveDown(2);
    NUMERAIS.forEach((n, i) => {
      doc.font('Times-Roman').fontSize(11)
        .text(`— CAPÍTULO ${n} —`, { continued: true })
        .text(`   ${5 + i * 12}`, { align: 'right' });
      doc.moveDown(0.4);
    });

    // Capítulos reais: título em fonte maior, parágrafo inicial em frase
    // corrida e, no capítulo 1, linhas de diálogo em caixa alta.
    TITULOS.forEach((titulo, i) => {
      doc.addPage();
      if (outline) doc.outline.addItem(`Capítulo ${NUMERAIS[i].toLowerCase()}`);
      doc.moveDown(4);
      doc.font('Times-Bold').fontSize(14).text(`— CAPÍTULO ${NUMERAIS[i]} —`, { align: 'center' });
      doc.moveDown(0.6);
      doc.font('Times-Bold').fontSize(13).text(titulo, { align: 'center' });
      doc.moveDown(2);
      doc.font('Times-Roman').fontSize(11);
      if (i === 0) {
        doc.text('O Sr. e a Sra. Dursley, da rua dos Alfeneiros, nº 4, se orgulhavam de dizer que eram perfeitamente normais, muito bem, obrigado. Eram as últimas pessoas que se esperaria ver envolvidas em alguma coisa estranha ou misteriosa, porque simplesmente não compactuavam com esse tipo de bobagem.', { align: 'justify' });
        doc.moveDown();
        doc.text('— MOTOCICLETAS NÃO VOAM!', { align: 'left' });
        doc.moveDown();
        doc.text('FAZENDO!', { align: 'left' });
        doc.moveDown();
        doc.text('O Sr. Dursley ficou parado, congelado de medo. Então, por fim, engoliu em seco e gaguejou alguma coisa sobre ter de ir trabalhar.', { align: 'justify' });
      } else {
        doc.text(`Era uma manhã comum quando tudo começou de novo no capítulo ${i + 1}, e ninguém na casa suspeitava do que viria a seguir. O vento batia nas janelas e a rua inteira parecia prender a respiração, esperando alguma coisa acontecer sem saber exatamente o quê.`, { align: 'justify' });
        doc.moveDown();
        doc.text('Depois de algum tempo, as coisas se acalmaram outra vez, mas a sensação de que algo mudara para sempre continuou ali, quieta, no canto da sala, como um gato dormindo que ninguém ousa acordar.', { align: 'justify' });
      }
      // Número de página no rodapé.
      doc.fontSize(9).text(String(5 + i * 12), 72, 790, { align: 'center', lineBreak: false });
    });
    doc.end();
  });
}

const synthetic = await makeSyntheticPdf();
writeFileSync(join(outDir, 'sintetico.pdf'), synthetic);
const docSyn = await extractDocument(synthetic, { filename: 'sintetico.pdf' });

console.log('\n== Sintético (estilo Harry Potter) ==');
console.log(`páginas=${docSyn.pageCount} blocos=${docSyn.blocks.length} toc=${docSyn.toc.length}`);
for (const t of docSyn.toc) console.log(`  h${t.level} [bloco ${t.block}] ${t.text}`);

const tocTexts = docSyn.toc.map((t) => t.text);
check('sintético: 17 capítulos no toc', docSyn.toc.length === 17, `toc=${docSyn.toc.length}`);
check('sintético: nenhum item junta vários CAPÍTULO',
  tocTexts.every((t) => (t.match(/CAPÍTULO/g) || []).length <= 1));
check('sintético: página Conteúdo não virou capítulo',
  tocTexts.every((t) => !/^conte[úu]do$/i.test(t.trim())));
check('sintético: frase inicial não virou capítulo',
  tocTexts.every((t) => !/Dursley/.test(t)));
check('sintético: diálogo em caixa alta não virou capítulo',
  tocTexts.every((t) => !/MOTOCICLETAS|FAZENDO/.test(t)));
check('sintético: títulos reais presentes',
  TITULOS.every((t) => tocTexts.some((x) => x.includes(t))));
check('sintético: capítulos são h1', docSyn.toc.every((t) => t.level === 1));

// ---------------------------------------------------------------------------
// 2. PDF real do Bruno
// ---------------------------------------------------------------------------

const realPath = join(process.env.HOME, 'workspace/user/files/caracteres.pdf');
const real = readFileSync(realPath);
const docReal = await extractDocument(real, { filename: 'caracteres.pdf' });

console.log('\n== caracteres.pdf (real) ==');
console.log(`título=${JSON.stringify(docReal.title)} autor=${JSON.stringify(docReal.author)} ` +
  `páginas=${docReal.pageCount} blocos=${docReal.blocks.length} palavras=${docReal.stats.words} toc=${docReal.toc.length}`);
const byType = {};
for (const b of docReal.blocks) byType[b.type] = (byType[b.type] || 0) + 1;
console.log('blocos por tipo:', JSON.stringify(byType));
for (const t of docReal.toc) console.log(`  h${t.level} [bloco ${t.block}] ${t.text}`);

const allText = docReal.blocks.map((b) => b.text).join('\n');
for (const rotulo of ['BAIXE LIVROS', 'FICHA TÉCNICA', 'TÍTULO ORIGINAL', 'ESTA EDIÇÃO', 'SOBRE ESTA EDIÇÃO']) {
  check(`real: rótulo "${rotulo}" presente`, allText.includes(rotulo));
}
check('real: nenhum item do toc junta vários capítulos',
  docReal.toc.every((t) => (t.text.match(/CAP[ÍI]TULO/gi) || []).length <= 1));
check('real: nenhum item do toc é frase longa de corpo',
  docReal.toc.every((t) => t.text.length <= 140), docReal.toc.map((t) => t.text.length).join(','));

const syntheticOutline = await makeSyntheticPdf({ outline: true });
const docSynOutline = await extractDocument(syntheticOutline, { filename: 'sintetico-outline.pdf' });
console.log(`\n== Sintético com outline: toc=${docSynOutline.toc.length} ==`);
for (const t of docSynOutline.toc.slice(0, 3)) console.log(`  h${t.level} ${t.text}`);
check('sintético+outline: 17 capítulos (Conteúdo fora)', docSynOutline.toc.length === 17);
check('sintético+outline: título completo preservado',
  docSynOutline.toc[0]?.text.includes('O menino que sobreviveu'));

// Asserções do livro real: outline manda, capitular e notas consertadas.
check('real: toc do outline', JSON.stringify(docReal.toc.map((t) => t.text)) ===
  JSON.stringify(['Prefácio', 'Caracteres', 'Posfácio', 'Notas de tradução']),
  docReal.toc.map((t) => t.text).join(' | '));
check('real: capitular recolocada ("Os gregos")',
  docReal.blocks.some((b) => b.text.startsWith('Os gregos chamavam')));
check('real: nenhum parágrafo é só marcador de nota',
  docReal.blocks.every((b) => !/^\d{1,3}$/.test(b.text.trim())));
check('real: hifenização "To - mando-as" juntada',
  allText.includes('Tomando-as') && !allText.includes('To - mando'));
check('real: subheads viraram h3 ("1. O dissimulado")',
  docReal.blocks.some((b) => b.type === 'h3' && b.text === '1. O dissimulado'));
check('real: entrada do sumário não é título',
  docReal.blocks.every((b) => !/^h[1-3]$/.test(b.type) || !/\.{3,}/.test(b.text)));

// ---------------------------------------------------------------------------
// 3. EPUB do sintético: estrutura, nav, ncx, XHTML bem-formado, âncoras
// ---------------------------------------------------------------------------

const epub = buildEpub({ ...docSyn, id: undefined });
writeFileSync(join(outDir, 'sintetico.epub'), epub);
console.log(`\n== EPUB sintético: ${epub.length} bytes ==`);

const entries = readZipEntries(epub);
console.log('entradas:', entries.map((e) => `${e.name}${e.method === 0 ? ' (stored)' : ''}`).join(', '));
check('epub: mimetype é a primeira entrada', entries[0]?.name === 'mimetype');
check('epub: mimetype stored (sem compressão)', entries[0]?.method === 0);
check('epub: conteúdo do mimetype', entries[0]?.data.toString() === 'application/epub+zip');
for (const name of ['META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx', 'OEBPS/style.css']) {
  check(`epub: contém ${name}`, entries.some((e) => e.name === name));
}
const chapterFiles = entries.filter((e) => /^OEBPS\/chapter-\d+\.xhtml$/.test(e.name));
check('epub: Abertura + um arquivo por capítulo (18)', chapterFiles.length === 18, `arquivos=${chapterFiles.length}`);

const byName = new Map(entries.map((e) => [e.name, e.data.toString('utf8')]));
for (const [name, xml] of byName) {
  if (/\.(xhtml|opf|ncx|xml)$/.test(name)) {
    const err = xmlWellFormedError(xml);
    check(`epub: XML bem-formado ${name}`, !err, err || '');
  }
}

// Âncoras do nav e do ncx apontam para arquivo/id existentes.
const idsByFile = new Map();
for (const [name, xml] of byName) {
  if (name.endsWith('.xhtml')) {
    idsByFile.set(name.replace('OEBPS/', ''), new Set([...xml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])));
  }
}
const hrefs = [
  ...[...(byName.get('OEBPS/nav.xhtml') || '').matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]),
  ...[...(byName.get('OEBPS/toc.ncx') || '').matchAll(/<content src="([^"]+)"/g)].map((m) => m[1]),
];
check('epub: nav+ncx têm âncoras', hrefs.length >= 34, `âncoras=${hrefs.length}`);
for (const href of hrefs) {
  const [file, frag] = href.split('#');
  const ok = idsByFile.has(file) && (!frag || idsByFile.get(file).has(frag));
  if (!ok) check(`epub: âncora resolve ${href}`, false);
}
check('epub: todas as âncoras resolvem', hrefs.every((href) => {
  const [file, frag] = href.split('#');
  return idsByFile.has(file) && (!frag || idsByFile.get(file).has(frag));
}));

// EPUB do PDF real também.
const epubReal = buildEpub(docReal);
writeFileSync(join(outDir, 'caracteres.epub'), epubReal);
const entriesReal = readZipEntries(epubReal);
console.log(`\n== EPUB caracteres.pdf: ${epubReal.length} bytes, ${entriesReal.length} entradas ==`);
check('epub real: mimetype primeiro e stored', entriesReal[0]?.name === 'mimetype' && entriesReal[0]?.method === 0);
for (const e of entriesReal) {
  if (/\.(xhtml|opf|ncx|xml)$/.test(e.name)) {
    const err = xmlWellFormedError(e.data.toString('utf8'));
    if (err) check(`epub real: XML bem-formado ${e.name}`, false, err);
  }
}
check('epub real: todo XML bem-formado', true);

// ---------------------------------------------------------------------------
// 4. Padrões de capítulo, hierarquia Parte/Capítulo, capa e doc antigo
// ---------------------------------------------------------------------------

console.log('\n== Padrões e hierarquia ==');
const cm = _internals.chapterMatch;
check('padrão: extenso composto', cm('CAPÍTULO VINTE E UM')?.num === 21);
check('padrão: romano', cm('Capítulo XII — O fim')?.num === 12 && cm('Capítulo XII — O fim')?.title === 'O fim');
check('padrão: inglês composto', cm('Chapter Twenty-One')?.num === 21);
check('padrão: ordinal composto', cm('Capítulo décimo primeiro')?.num === 11);
check('padrão: arábico com título', cm('Capítulo 3: A fuga')?.title === 'A fuga');
check('padrão: menção sem numeral não casa', cm('Capítulo anterior tratava disso') === null);

function makePartsPdf() {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: 'A4', margin: 72 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    const body = 'Texto do corpo com frases completas para encher a página e dar contexto ao capítulo, sem nenhuma linha especial no meio do caminho.';
    const page = (label, title) => {
      doc.font('Times-Bold').fontSize(15).text(label, { align: 'center' });
      if (title) { doc.moveDown(0.5); doc.font('Times-Bold').fontSize(13).text(title, { align: 'center' }); }
      doc.moveDown(2);
      doc.font('Times-Roman').fontSize(11).text(body, { align: 'justify' });
    };
    page('PARTE UM', null);
    doc.addPage(); page('— CAPÍTULO UM —', 'Começo');
    doc.addPage(); page('— CAPÍTULO DOIS —', 'Meio');
    doc.addPage(); page('PARTE DOIS', null);
    doc.addPage(); page('— CAPÍTULO UM —', 'Recomeço');
    doc.end();
  });
}
const docParts = await extractDocument(await makePartsPdf(), { filename: 'partes.pdf' });
console.log('toc partes:', docParts.toc.map((t) => `h${t.level} ${t.text}`).join(' | '));
check('partes: hierarquia Parte h1 / Capítulo h2, numeração reinicia',
  JSON.stringify(docParts.toc.map((t) => t.level)) === JSON.stringify([1, 2, 2, 1, 2]) &&
  docParts.toc.length === 5);
const epubParts = buildEpub(docParts);
const entriesParts = readZipEntries(epubParts);
const navParts = entriesParts.find((e) => e.name === 'OEBPS/nav.xhtml').data.toString();
check('partes: epub com 2 arquivos (uma por parte)',
  entriesParts.filter((e) => /chapter-\d+\.xhtml/.test(e.name)).length === 2);
check('partes: nav aninhado (ol dentro de li)', /<li><a[^>]*>Parte Um<\/a>\s*<ol>/.test(navParts));

// Capa: bytes fictícios de JPEG só para exercitar o caminho da capa.
const epubCover = buildEpub(docSyn, { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mediaType: 'image/jpeg' });
const entriesCover = readZipEntries(epubCover);
check('epub com capa: cover.jpg + cover.xhtml no zip',
  entriesCover.some((e) => e.name === 'OEBPS/cover.jpg') &&
  entriesCover.some((e) => e.name === 'OEBPS/cover.xhtml'));
check('epub com capa: OPF declara cover-image',
  entriesCover.find((e) => e.name === 'OEBPS/content.opf').data.toString().includes('properties="cover-image"'));

// Documento antigo (sem toc com bloco; toc só com id, estilo epub-read).
const oldDoc = {
  title: 'Livro antigo', author: 'Alguém', language: 'pt-BR',
  blocks: [
    { type: 'h1', text: 'Um', id: 'epub-h-1' },
    { type: 'p', text: 'Texto um.' },
    { type: 'h1', text: 'Dois', id: 'epub-h-2' },
    { type: 'p', text: 'Texto dois.' },
  ],
  toc: [
    { id: 'epub-h-1', text: 'Um', level: 1 },
    { id: 'epub-h-2', text: 'Dois', level: 1 },
  ],
};
const entriesOld = readZipEntries(buildEpub(oldDoc));
const navOld = entriesOld.find((e) => e.name === 'OEBPS/nav.xhtml').data.toString();
check('doc antigo: 2 capítulos e âncoras por id',
  entriesOld.filter((e) => /chapter-\d+\.xhtml/.test(e.name)).length === 2 &&
  navOld.includes('chapter-2.xhtml#epub-h-2'));

console.log(failures ? `\n${failures} FALHA(S)` : '\nTUDO OK');
process.exit(failures ? 1 : 0);

// ---------------------------------------------------------------------------
// Utilidades: leitura de zip (central directory) e checagem XML simples
// ---------------------------------------------------------------------------

function readZipEntries(buf) {
  // Acha o End of Central Directory.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip sem EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('central directory inválido');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    // Dados no local header.
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(comp) : inflateRawSync(comp);
    entries.push({ name, method, data, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  // Ordem física no arquivo (pelo offset do local header).
  return entries.sort((a, b) => a.localOff - b.localOff);
}

function xmlWellFormedError(xml) {
  // Parser mínimo: pilha de tags, atributos entre aspas, entidades válidas.
  const stack = [];
  let i = 0;
  const entityOk = (s) => !/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(s);
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    const text = lt === -1 ? xml.slice(i) : xml.slice(i, lt);
    if (!entityOk(text)) return `entidade inválida perto de ${JSON.stringify(text.slice(0, 40))}`;
    if (lt === -1) break;
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt);
      if (end === -1) return 'PI sem fechamento';
      i = end + 2;
    } else if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt);
      if (end === -1) return 'comentário sem fechamento';
      i = end + 3;
    } else if (xml.startsWith('<!DOCTYPE', lt)) {
      const end = xml.indexOf('>', lt);
      if (end === -1) return 'DOCTYPE sem fechamento';
      i = end + 1;
    } else {
      const end = xml.indexOf('>', lt);
      if (end === -1) return 'tag sem fechamento';
      const inside = xml.slice(lt + 1, end);
      if (!entityOk(inside)) return `entidade inválida em <${inside.slice(0, 40)}>`;
      if (inside.startsWith('/')) {
        const name = inside.slice(1).trim();
        if (stack.pop() !== name) return `fechamento inesperado </${name}>`;
      } else {
        const selfClose = inside.endsWith('/');
        const name = inside.split(/[\s/]/)[0];
        if (!/^[A-Za-z_][\w:.-]*$/.test(name)) return `nome de tag inválido ${name}`;
        if (!selfClose) stack.push(name);
      }
      i = end + 1;
    }
  }
  return stack.length ? `tags abertas: ${stack.join(',')}` : null;
}
