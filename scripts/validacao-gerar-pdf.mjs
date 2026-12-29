// Validação (Frente 3) — gera um PDF sintético estilo livro que reproduz o
// bug reportado pelo Bruno: a página "Conteúdo" lista "— CAPÍTULO UM —" até
// "— CAPÍTULO DEZESSETE —" (um por linha) e os capítulos reais começam com
// "— CAPÍTULO UM — O menino que sobreviveu" (e seguintes, com título).
//
// Também inclui as armadilhas clássicas de extração:
//   - parágrafo inicial em frase corrida longa;
//   - linha de diálogo em caixa alta no corpo ("— MOTOCICLETAS NÃO VOAM!");
//   - cabeçalho repetido e número de página no rodapé;
//   - palavras hifenizadas no fim da linha (compreen-/são, extraordi-/nário
//     e o composto bem-/estar, cujo hífen deve sobreviver à junção).
//
// Uso:
//   node scripts/validacao-gerar-pdf.mjs [saida.pdf]
// Sem argumento, escreve em /tmp/reflow-validacao-sintetico.pdf.
// Requer pdfkit (devDependency): rode `npm ci` antes, se node_modules faltar.

import PDFDocument from 'pdfkit';
import { createWriteStream } from 'node:fs';
import path from 'node:path';

const out = process.argv[2] || '/tmp/reflow-validacao-sintetico.pdf';

const NUMEROS = [
  'UM', 'DOIS', 'TRÊS', 'QUATRO', 'CINCO', 'SEIS', 'SETE', 'OITO', 'NOVE',
  'DEZ', 'ONZE', 'DOZE', 'TREZE', 'QUATORZE', 'QUINZE', 'DEZESSEIS',
  'DEZESSETE',
];
const TITULOS = [
  'O menino que sobreviveu',
  'O vidro que sumiu',
  'Cartas sem remetente',
  'O guardião das chaves',
  'A rua dos sussurros',
  'O trem das onze',
  'O chapéu que falava',
  'A primeira aula',
  'O corredor proibido',
  'A noite das abóboras',
  'O jogo mais longo',
  'O espelho antigo',
  'A pedra escondida',
  'O dragão de estimação',
  'A floresta escura',
  'O enigma das garrafas',
  'A última câmara',
];

const HEADER = 'O MENINO QUE SOBREVIVEU';
const MARGIN = 54;
const BODY_FONT = 'Times-Roman';
const BODY_SIZE = 11;
const LINE_HEIGHT = 15.5;

const doc = new PDFDocument({
  size: 'A5',
  margins: { top: 0, bottom: 0, left: 0, right: 0 },
  info: {
    Title: 'O Menino que Sobreviveu (sintético de validação)',
    Author: 'Autor Sintético',
    Subject: 'PDF sintético para validar a detecção de capítulos do Reflow',
    Lang: 'pt-BR',
  },
});
doc.pipe(createWriteStream(out));

const PAGE_W = doc.page.width;
const PAGE_H = doc.page.height;
const TEXT_W = PAGE_W - MARGIN * 2;
let pageNumber = 1; // a página de rosto é a 1, sem cabeçalho nem rodapé

function drawRunningElements() {
  doc.save();
  doc.font(BODY_FONT).fontSize(8).fillColor('#555555');
  const hw = doc.widthOfString(HEADER);
  doc.text(HEADER, (PAGE_W - hw) / 2, 36, { lineBreak: false });
  doc.fontSize(9);
  const label = String(pageNumber);
  const lw = doc.widthOfString(label);
  doc.text(label, (PAGE_W - lw) / 2, PAGE_H - 42, { lineBreak: false });
  doc.restore();
  doc.fillColor('#000000');
}

function newPage() {
  doc.addPage();
  pageNumber += 1;
  drawRunningElements();
  return 72; // y inicial do corpo
}

// Quebra um parágrafo em linhas que cabem em TEXT_W (sem hifenizar).
function wrap(text, font = BODY_FONT, size = BODY_SIZE) {
  doc.font(font).fontSize(size);
  const words = text.split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (doc.widthOfString(candidate) <= TEXT_W || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

// Desenha linhas já quebradas a partir de y; devolve o novo y.
// Linhas manuais (hifenizadas) são conferidas contra a largura do texto.
function drawLines(lines, y, { font = BODY_FONT, size = BODY_SIZE, gapAfter = 8 } = {}) {
  doc.font(font).fontSize(size).fillColor('#000000');
  for (const line of lines) {
    const w = doc.widthOfString(line);
    if (w > TEXT_W) {
      console.warn(`AVISO: linha larga demais (${w.toFixed(1)}pt > ${TEXT_W.toFixed(1)}pt): ${line}`);
    }
    if (y > PAGE_H - 72) y = newPage();
    doc.font(font).fontSize(size);
    doc.text(line, MARGIN, y, { lineBreak: false });
    y += LINE_HEIGHT;
  }
  return y + gapAfter;
}

function paragraph(text, y) {
  return drawLines(wrap(text), y);
}

// ---- Página de rosto -------------------------------------------------------
doc.font(BODY_FONT).fontSize(12).fillColor('#000000');
{
  const author = 'AUTOR SINTÉTICO';
  doc.text(author, (PAGE_W - doc.widthOfString(author)) / 2, 110, { lineBreak: false });
}
doc.font('Times-Bold').fontSize(26);
for (const [i, line] of ['O MENINO QUE', 'SOBREVIVEU'].entries()) {
  doc.text(line, (PAGE_W - doc.widthOfString(line)) / 2, 190 + i * 34, { lineBreak: false });
}
doc.font('Times-Italic').fontSize(12);
{
  const sub = 'Um romance sintético para testes de extração';
  doc.text(sub, (PAGE_W - doc.widthOfString(sub)) / 2, 290, { lineBreak: false });
}
doc.font(BODY_FONT).fontSize(11);
{
  const ed = 'Editora Validação';
  doc.text(ed, (PAGE_W - doc.widthOfString(ed)) / 2, PAGE_H - 110, { lineBreak: false });
}

// ---- Página "Conteúdo": só os rótulos, um por linha, sem títulos -----------
{
  let y = newPage();
  doc.font('Times-Bold').fontSize(16);
  const heading = 'Conteúdo';
  doc.text(heading, (PAGE_W - doc.widthOfString(heading)) / 2, y, { lineBreak: false });
  y += 44;
  doc.font(BODY_FONT).fontSize(BODY_SIZE);
  for (const numero of NUMEROS) {
    const line = `— CAPÍTULO ${numero} —`;
    doc.text(line, MARGIN + 30, y, { lineBreak: false });
    y += 21;
  }
}

// ---- Corpo dos capítulos ---------------------------------------------------
// Parágrafos genéricos em frase corrida longa, com o número/título do
// capítulo embutidos para cada capítulo ter texto próprio e pesquisável.
function genericParagraphs(i) {
  const n = i + 1;
  const titulo = TITULOS[i].toLowerCase();
  return [
    `Na manhã em que começou o capítulo ${n}, ninguém na casa da esquina imaginava que ${titulo} mudaria o rumo de todas as conversas, porque as coisas importantes quase nunca anunciam a própria chegada, elas simplesmente se instalam no meio da rotina, entre a xícara de café esquecida sobre a mesa e a carta que ninguém teve coragem de abrir, e quando alguém finalmente percebe o que aconteceu já é tarde demais para fingir que nada mudou.`,
    `O vizinho do número quatro, que observava tudo da janela com a paciência de quem coleciona segredos alheios, jurava que tinha visto uma luz estranha na véspera, embora ninguém acreditasse nele desde o episódio do gato, e mesmo assim a história se espalhou pela rua inteira antes do almoço, ganhando detalhes novos a cada esquina, como acontece com toda notícia que encontra ouvidos dispostos e bocas desocupadas.`,
    `Foi só no fim da tarde, quando o céu já ameaçava chuva e as crianças voltavam da escola arrastando as mochilas pelo chão, que a verdade começou a aparecer em pedaços pequenos, um aqui, outro ali, nenhum deles suficiente sozinho, mas todos juntos formando um desenho que ninguém conseguia mais ignorar, por mais que tentasse mudar de assunto ou fingir interesse pelo jornal.`,
  ];
}

// Linhas manuais com hifenização de fim de linha (capítulos 1, 2 e 3).
const MANUAL = {
  0: [
    'O senhor da casa número quatro era o último homem do mundo de',
    'quem se esperaria qualquer coisa estranha, porque ele fazia',
    'questão de ser per-',
    'feitamente normal, e a sua compre-',
    'ensão do mundo cabia numa planilha bem organizada, com colunas',
    'para o que era aceitável e colunas para o que devia ser igno-',
    'rado, e foi por isso que ele demorou tanto a perceber que aquela',
    'terça-feira, aparentemente igual a todas as outras, escondia uma',
    'sequência de acontecimentos que nenhuma planilha seria capaz de',
    'prever ou de explicar depois que tudo já tivesse acontecido.',
  ],
  1: [
    'A visita ao zoológico tinha tudo para ser um passeio comum,',
    'desses que as famílias fazem sem pensar muito, mas o vidro do',
    'recinto desapareceu de um jeito extraordi-',
    'nário, sem barulho e sem explicação, e o menino, que só queria',
    'olhar os animais em paz, acabou no centro de uma confusão que',
    'ele não tinha começado e que ninguém, nem os guardas nem os',
    'professores, conseguiu explicar sem recorrer a palavras como',
    'impossível, absurdo e coincidência, nessa ordem ou em outra.',
  ],
  2: [
    'As cartas começaram a chegar numa segunda-feira e não pararam',
    'mais, apesar de todas as tentativas de fingir que aquilo não',
    'estava aconte-',
    'cendo, e o bem-',
    'estar da casa, que já não era grande coisa, desmoronou de vez',
    'quando o carteiro apareceu com um maço de envelopes amarrados',
    'com barbante e um sorriso de quem sabe que está entregando',
    'muito mais do que papel, tinta e más notícias para a família.',
  ],
};

for (let i = 0; i < NUMEROS.length; i += 1) {
  let y = newPage();
  const heading = `— CAPÍTULO ${NUMEROS[i]} — ${TITULOS[i]}`;
  // Título do capítulo numa linha só, em negrito e maior que o corpo;
  // encolhe o mínimo necessário para caber na largura do texto.
  let size = 13;
  doc.font('Times-Bold').fontSize(size);
  while (doc.widthOfString(heading) > TEXT_W && size > 11.5) {
    size -= 0.5;
    doc.fontSize(size);
  }
  doc.text(heading, (PAGE_W - doc.widthOfString(heading)) / 2, y, { lineBreak: false });
  y += 36;

  if (MANUAL[i]) y = drawLines(MANUAL[i], y);
  const [p1, p2, p3] = genericParagraphs(i);
  y = paragraph(p1, y);

  if (i === 0) {
    // Diálogo em caixa alta no meio do corpo, no tamanho do corpo:
    // não pode virar título de capítulo nem entrar no sumário.
    y = drawLines(['— MOTOCICLETAS NÃO VOAM!'], y);
    y = paragraph(
      'Ele gritou isso para ninguém em particular, olhando para o céu como quem discute com o próprio destino, e depois ficou em silêncio, envergonhado da própria voz, enquanto a rua inteira fingia não ter ouvido nada, que é o que as ruas educadas fazem quando alguém perde a compostura em público.',
      y,
    );
  }
  y = paragraph(p2, y);
  y = paragraph(p3, y);
}

doc.end();
doc.on('end', () => {
  console.log(`PDF sintético gerado em ${path.resolve(out)} (${pageNumber} páginas)`);
});
