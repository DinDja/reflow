import PDFDocument from 'pdfkit';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, '..', 'public');
await mkdir(outDir, { recursive: true });

const out = path.join(outDir, 'exemplo.pdf');
const doc = new PDFDocument({
  size: 'A5',
  margins: { top: 76, bottom: 74, left: 54, right: 54 },
  info: {
    Title: 'A Arte de Ler no Celular',
    Author: 'Reflow — edição de demonstração',
    Subject: 'PDF, reflow e leitura mobile',
    Lang: 'pt-BR',
  },
});

doc.pipe(createWriteStream(out));

const HEADER = 'A Arte de Ler no Celular';
let pageNumber = 0;

doc.on('pageAdded', () => {
  pageNumber += 1;
  const bottom = doc.page.height;
  const savedX = doc.x;
  const savedY = doc.y;
  doc.save();
  doc.font('Helvetica').fontSize(7.5).fillColor('#8a8175');
  const label = String(pageNumber);
  doc.text(HEADER, 54, 34, { lineBreak: false });
  doc.text(label, (doc.page.width - doc.widthOfString(label)) / 2, bottom - 46, { lineBreak: false });
  doc.restore();
  doc.x = savedX;
  doc.y = savedY;
});

function paragraph(text, opts = {}) {
  doc.font('Helvetica').fontSize(10.5).fillColor('#1d1a16');
  doc.text(text, {
    align: 'justify',
    lineGap: 2.6,
    paragraphGap: 7,
    indent: 0,
    ...opts,
  });
}

function chapter(kicker, title, paragraphs) {
  doc.addPage();
  doc.font('Helvetica-Bold').fontSize(8).fillColor('#b45309');
  doc.text(kicker.toUpperCase(), { characterSpacing: 1.2 });
  doc.moveDown(0.35);
  doc.font('Helvetica-Bold').fontSize(19).fillColor('#1d1a16');
  doc.text(title, { lineGap: 1 });
  doc.moveDown(0.9);
  for (const p of paragraphs) paragraph(p);
}

// ---- Capa -------------------------------------------------------------
doc.y = 150;
doc.font('Helvetica-Bold').fontSize(9).fillColor('#b45309');
doc.text('ENSAIO SOBRE LEITURA DIGITAL', { align: 'center', characterSpacing: 1.4 });
doc.moveDown(1.2);
doc.font('Helvetica-Bold').fontSize(31).fillColor('#1d1a16');
doc.text('A Arte de\nLer no Celular', { align: 'center', lineGap: 2 });
doc.moveDown(1.4);
doc.font('Helvetica').fontSize(11.5).fillColor('#5f574b');
doc.text(
  'Como transformar páginas fixas em texto que se adapta à tela — sem zoom, sem arrastar para os lados.',
  { align: 'center', width: 260, lineGap: 3 },
);
doc.moveDown(2.2);
doc.font('Helvetica-Oblique').fontSize(10).fillColor('#8a8175');
doc.text('Reflow · edição de demonstração', { align: 'center' });

// ---- Capítulos --------------------------------------------------------
chapter('Capítulo 1', 'O problema do zoom', [
  'Todo mundo que já tentou ler um PDF no celular conhece a coreografia: aproxima com dois dedos, arrasta para a direita, lê três linhas, arrasta de volta, aproxima mais um pouco porque a letra continua pequena. A página foi desenhada para uma folha de papel, não para a palma da mão. O resultado é uma leitura aos pedaços, em que o olho nunca encontra o ritmo certo.',
  'O PDF nasceu para ser fiel. Ele guarda posições: este título fica a tantos pontos do topo, esta linha começa exatamente aqui, esta figura ocupa aquela caixa. É uma qualidade para contratos, recibos e diagramas técnicos. Para textos corridos, porém, essa fidelidade vira uma camisa de força. O conteúdo não sabe se adaptar, porque o formato nunca foi pensado para isso.',
  'A sensação de cansaço tem nome: custo de navegação. Cada gesto de pinça e cada rolagem lateral interrompe a compreensão. Em uma tela pequena, o cérebro gasta energia decidindo para onde olhar em vez de acompanhar o argumento. Quanto mais longo o documento, mais caro fica cada parágrafo. Ler assim é possível, mas não é prazeroso.',
]);

chapter('Capítulo 2', 'O que é reflow', [
  'Reflow, ou refluxo, é a ideia de que o texto é um fluxo e não uma posição. Em vez de guardar onde cada palavra está na página, o arquivo guarda a ordem das palavras e a estrutura do texto: este bloco é um parágrafo, aquele é um subtítulo, este trecho é uma citação. Quem decide a largura da linha e o tamanho da letra é o aparelho, no momento da leitura.',
  'É o que já acontece em um e-mail, em uma notícia de site ou em um livro comprado na loja do Kindle. Você aumenta a fonte e o texto se reorganiza; a linha quebra em outro lugar, o parágrafo cresce, a página seguinte começa mais adiante. Nada se perde. O conteúdo continua inteiro, apenas vestido de outra forma.',
  'Há um limite saudável para esse fluxo. Romances, ensaios, notícias e relatórios de texto corrido se dão muito bem com reflow. Já uma planta de engenharia, uma partitura ou uma tabela complexa dependem da posição exata. A regra prática é simples: se o documento é feito para ser lido em sequência, ele ganha com reflow; se é feito para ser consultado como um mapa, é melhor preservar o layout.',
]);

chapter('Capítulo 3', 'O caminho do PDF ao livro', [
  'O primeiro passo é extrair. Um PDF comum não é uma imagem: ele carrega os caracteres e as coordenadas de cada pedaço de texto. Um leitor como o PDF.js, da Mozilla, consegue devolver essas peças com posição, tamanho de fonte e largura. A partir daí começa um trabalho de arqueologia: reconstruir a ordem de leitura que o autor tinha em mente.',
  'O segundo passo é limpar. Cabeçalhos que se repetem em todas as páginas, números de página, marcas d’água e notas de rodapé precisam ser separados do corpo do texto. Depois vêm as decisões delicadas: juntar linhas quebradas, desfazer a hifenização no fim da linha e descobrir onde um parágrafo termina. Nenhuma dessas pistas é perfeita sozinha; o segredo é combiná-las.',
  'O terceiro passo é estruturar. Títulos maiores que o corpo viram capítulos; linhas em caixa alta e curtas podem ser subtítulos; o resto vira parágrafo. Com essa estrutura em mãos, é fácil gerar dois produtos: uma página de leitura que se ajusta ao navegador e um arquivo EPUB, o formato aberto que Kindle, Apple Books e praticamente todos os leitores digitais entendem.',
]);

chapter('Capítulo 4', 'Cabeçalhos, rodapés e outros fantasmas', [
  'Quando você extrai o texto de um livro, os fantasmas aparecem. O título do livro no alto de cada página, o nome do capítulo no pé, o número 42 centralizado, a marca do editor em letras cinzentas. Se nada for feito, essas linhas entram no meio da prosa e quebram a leitura. O leitor passa a tropeçar em informações que eram úteis apenas no papel.',
  'A boa notícia é que fantasmas são repetitivos. Se uma linha aparece na mesma faixa da página em boa parte do documento, com o mesmo texto ou apenas com o número trocado, é quase certo que ela não faz parte do conteúdo. Basta comparar as páginas, normalizar os dígitos e remover o que se repete. Números soltos nas margens também caem com facilidade.',
  'A hifenização é outro fantasma simpático. No papel, “compreensão” pode terminar uma linha como “compreen-” e continuar na seguinte como “são”. Ao juntar as duas, o hífen precisa desaparecer. Já um hífen verdadeiro, como em “bem-estar”, deveria permanecer. Sem dicionário, nenhum algoritmo acerta sempre; por isso a limpeza é heurística, e não matemática exata.',
]);

chapter('Capítulo 5', 'Quando o PDF é só uma imagem', [
  'Existe uma família de PDFs que não tem texto nenhum por dentro. São digitalizações: alguém passou páginas de papel no scanner e salvou tudo como imagem. Nesses arquivos, extrair texto é como pedir letras a uma fotografia. Antes de qualquer reflow, é preciso reconhecer os caracteres com OCR, o reconhecimento óptico de caracteres.',
  'O OCR evoluiu muito, mas continua sendo uma tradução com perdas. Funciona bem em digitalizações nítidas, com páginas retas e fontes comuns. Sofre com papel amarelado, letras borradas, colunas tortas e carimbos por cima do texto. O resultado costuma vir com erros pequenos e sistemáticos, que precisam de uma revisão antes de virar um livro digital.',
  'Vale a pena investir nesse caminho quando o acervo é valioso e recorrente. Para um PDF ocasional, a recomendação é mais simples: verifique se o arquivo tem texto selecionável. Se tiver, o reflow é direto. Se não tiver, o OCR entra como uma etapa extra — e o resultado deve ser conferido, não confiado cegamente.',
]);

chapter('Capítulo 6', 'Um formato para cada momento', [
  'Há duas formas práticas de consumir o resultado. A primeira é ler dentro do próprio navegador, em uma página feita para o celular, com controle de fonte, espaçamento, tema claro ou escuro e navegação por capítulos. É imediato: você envia o PDF e começa a ler. A segunda é exportar um EPUB e abrir no aplicativo que você já usa todos os dias.',
  'O EPUB tem vantagens de longo prazo. Ele sincroniza posição entre aparelhos, integra dicionário e tradução, permite anotações e destaca trechos. No iPhone, abre no Apple Books; no Android, no Google Play Livros ou no Moon+ Reader. Para o Kindle, o caminho é enviar o arquivo pelo serviço Enviar para Kindle, que aceita EPUB e converte para o formato do aparelho.',
  'As duas rotas compartilham o mesmo motor. O trabalho pesado acontece uma vez, na extração e na limpeza. Depois, é só vestir o texto com a roupa certa: uma interface de leitura para o momento, um arquivo padronizado para a estante. O PDF original permanece intacto, guardado como referência.',
]);

chapter('Capítulo 7', 'O que vem depois', [
  'Um conversor honesto não promete milagres. Ele entrega o que o PDF permite: texto na ordem certa, parágrafos reconstruídos, capítulos identificados. Figuras, tabelas e fórmulas são o próximo desafio. Uma tabela não é uma sequência de palavras; é uma grade com relações. Transformá-la em texto corrido costuma destruir justamente a informação que ela carrega.',
  'A inteligência artificial entra como assistente, não como mágica. Modelos de linguagem ajudam a corrigir hifenização, separar notas de rodapé e sugerir títulos de capítulo quando o PDF não os marca com clareza. Mas eles também inventam. Qualquer uso precisa de âncoras no texto original e de uma revisão humana, especialmente em documentos técnicos e jurídicos.',
  'No fim, o objetivo é modesto e transformador: devolver ao leitor o controle do tamanho da letra. Um livro não deveria exigir malabarismo para ser lido. Se o texto se adapta à tela, a atenção volta para o que importa — a frase que vem a seguir. É isso que este pequeno experimento tenta mostrar, uma página de cada vez.',
]);

doc.end();
doc.on('end', () => console.log(`PDF de exemplo gerado em ${out}`));
