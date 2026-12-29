// Validação (Frente 3) — linha de base da extração: roda o extrator atual
// (lib/extract.mjs -> public/extract-core.js) nos PDFs dados e reporta os
// capítulos detectados, para comparar antes/depois das correções.
//
// Uso:
//   node scripts/validacao-baseline.mjs [pdf ...] [--epub-out arquivo.epub]
// Sem PDFs, usa /tmp/reflow-validacao-sintetico.pdf (gere antes com
// scripts/validacao-gerar-pdf.mjs). Com --epub-out, gera um EPUB do PRIMEIRO
// PDF com o código atual (lib/epub.mjs) para o validador:
//   node scripts/validacao-baseline.mjs /tmp/reflow-validacao-sintetico.pdf \
//     ~/workspace/user/files/caracteres.pdf \
//     --epub-out /tmp/reflow-validacao-sintetico.epub
//   node scripts/validacao-epub.mjs /tmp/reflow-validacao-sintetico.epub
//
// Se a extração quebrar com erro de sintaxe, o arquivo provavelmente está
// em edição por outra frente: o script diz isso em vez de concluir bug.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const pdfs = [];
let epubOut = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--epub-out') epubOut = args[++i];
  else pdfs.push(args[i]);
}
if (pdfs.length === 0) pdfs.push('/tmp/reflow-validacao-sintetico.pdf');

let extractDocument;
let buildEpub;
try {
  ({ extractDocument } = await import('../lib/extract.mjs'));
  ({ buildEpub } = await import('../lib/epub.mjs'));
} catch (err) {
  console.error(`FALHA AO IMPORTAR lib/extract.mjs ou lib/epub.mjs: ${err.message}`);
  console.error('Se for erro de sintaxe, o arquivo está provavelmente EM EDIÇÃO por outra frente; rode de novo depois.');
  process.exit(2);
}

const isHeading = (b) => /^h[1-6]$/.test(b.type);
// Rótulo pelado da página "Conteúdo": "— CAPÍTULO UM —" sem título depois.
const BARE_LABEL = /^—\s*CAPÍTULO\s+\S+\s*—$/i;

let firstDoc = null;

for (const pdfPath of pdfs) {
  console.log(`\n===== ${pdfPath} =====`);
  let doc;
  try {
    const buf = await readFile(pdfPath);
    doc = await extractDocument(buf, { filename: path.basename(pdfPath) });
  } catch (err) {
    console.error(`EXTRAÇÃO FALHOU: ${err.stack || err.message}`);
    console.error('Erro de sintaxe/referência aqui sugere arquivo EM EDIÇÃO por outra frente, não necessariamente bug.');
    process.exitCode = 1;
    continue;
  }
  if (!firstDoc) firstDoc = doc;

  const headings = doc.blocks.filter(isHeading);
  console.log(`título: ${doc.title}`);
  console.log(`autor: ${doc.author}`);
  console.log(`páginas: ${doc.pageCount}  blocos: ${doc.blocks.length}  stats: ${JSON.stringify(doc.stats)}`);
  console.log(`\nTítulos detectados (${headings.length}):`);
  headings.forEach((b, i) => console.log(`  ${String(i + 1).padStart(3)}. [${b.type}] ${b.text}`));
  console.log(`\nTOC (${doc.toc.length} entradas):`);
  doc.toc.forEach((t, i) => console.log(`  ${String(i + 1).padStart(3)}. [h${t.level}] ${t.text}`));

  // Sondas do bug reportado (só fazem sentido no PDF sintético, mas são
  // inofensivas nos outros: imprimem "não encontrado").
  const bare = headings.filter((b) => BARE_LABEL.test(b.text.trim()));
  const withTitle = headings.filter((b) => /CAPÍTULO/i.test(b.text) && !BARE_LABEL.test(b.text.trim()));
  const capsDialogue = headings.filter((b) => /MOTOCICLETAS/i.test(b.text));
  const allText = doc.blocks.map((b) => b.text).join('\n');
  const headerLeaks = doc.blocks.filter((b) => b.text.includes('O MENINO QUE SOBREVIVEU') && !isHeading(b)).length;
  console.log('\nSondas:');
  console.log(`  rótulos pelados "— CAPÍTULO X —" viraram título: ${bare.length} (esperado pós-correção: 0)`);
  console.log(`  capítulos com título detectados: ${withTitle.length} (esperado no sintético: 17)`);
  console.log(`  diálogo em caixa alta virou título: ${capsDialogue.length} (esperado: 0)`);
  console.log(`  blocos de corpo contendo o cabeçalho repetido: ${headerLeaks} (esperado: 0)`);
  for (const word of ['compreensão', 'extraordinário', 'perfeitamente', 'bem-estar', 'bemestar', 'compre- ensão', 'extraordi- nário']) {
    console.log(`  texto contém "${word}": ${allText.includes(word) ? 'sim' : 'não'}`);
  }
}

if (epubOut && firstDoc) {
  const epub = buildEpub(firstDoc);
  await writeFile(epubOut, epub);
  console.log(`\nEPUB gerado com o código atual: ${epubOut} (${epub.length} bytes)`);
  console.log(`Valide com: node scripts/validacao-epub.mjs ${epubOut}`);
}
