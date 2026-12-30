// Teste da fonte BDeBooks: filtro de direitos e parser.
// Fixtures montadas a partir da estrutura real das páginas do site
// (seção "Ler ou baixar", aviso de domínio público, bloco SciELO/CC,
// links /ptdl/ e capas em img.bdebooks.com), conferida em 2026-12-30.
import assert from 'node:assert/strict';
import { detectRights, parseBookPage, parseExplorePage, searchBdebooks } from '../public/bdebooks.js';

const publicDomainPage = `
<html><head>
<meta property="og:title" content="Colonisação de Lourenço Marques de Alfredo Augusto Freire de Andrade · PDF e EPUB Grátis">
<meta property="og:image" content="https://img.bdebooks.com/book-covers/pt/colonisacao-w360.webp">
</head><body>
<h2>Sobre este livro</h2><p>Texto de apresentação.</p>
<p>Problema de direitos autorais? <a href="/pt/dmca/">Leia nossa política DMCA</a></p>
<h2>Ler ou baixar</h2>
<p><strong>Livro de domínio público</strong> Esta obra está no domínio público e está livre de direitos autorais. Qualquer pessoa pode lê-la, baixá-la e compartilhá-la.</p>
<a href="https://bdebooks.com/ptdl/abc123.epub">EPUB 29 KB Ideal para iPhone, Android, Kobo e tablets</a>
<a href="https://bdebooks.com/ptdl/abc123.pdf">PDF 250 KB Ideal para computador</a>
<h2>Dados do livro</h2>
<p>Autor <a href="/pt/autor/x/">Alfredo Augusto Freire de Andrade</a> Primeira publicação 1897 Idioma Português</p>
</body></html>`;

const ccPage = `
<html><head>
<meta property="og:title" content="Vigilância alimentar e nutricional para a saúde Indígena · PDF e EPUB Grátis">
</head><body>
<h2>Ler ou baixar</h2>
<p>SciELO Books. Todo o conteúdo deste trabalho, exceto quando houver ressalva, é publicado sob a licença Creative Commons Atribuição 4.0.</p>
<a href="https://bdebooks.com/ptdl/def456.epub">EPUB</a>
<h2>Dados do livro</h2><p>Autor Equipe SciELO Idioma Português</p>
</body></html>`;

// Livro comercial sem aviso de direitos: tem download, mas não pode aparecer.
const unmarkedPage = `
<html><head>
<meta property="og:title" content="Romance Contemporâneo Famoso de Autor Vivo · PDF e EPUB Grátis">
</head><body>
<h2>Ler ou baixar</h2>
<p>Baixe agora em EPUB ou PDF.</p>
<a href="https://bdebooks.com/ptdl/ghi789.epub">EPUB</a>
<a href="https://bdebooks.com/ptdl/ghi789.pdf">PDF</a>
<h2>Dados do livro</h2><p>Autor Autor Vivo Idioma Português</p>
</body></html>`;

// Aviso de domínio público só num livro relacionado, fora da seção de
// download deste livro: não libera este aqui.
const relatedOnlyPage = `
<html><head><meta property="og:title" content="Outro Romance de Autor Vivo · PDF e EPUB Grátis"></head><body>
<div>Livro de domínio público Esta obra está no domínio público e está livre de direitos autorais.</div>
<h2>Ler ou baixar</h2>
<p>Baixe agora.</p>
<a href="https://bdebooks.com/ptdl/jkl012.epub">EPUB</a>
</body></html>`;

const explorePage = `
<html><body>
<a href="https://bdebooks.com/pt/books/colonisacao-de-lourenco-marques-by-alfredo/">Colonisação</a>
<a href="/pt/books/vigilancia-alimentar/">Vigilância</a>
<a href="/pt/books/romance-contemporaneo-famoso/">Romance</a>
<a href="/pt/books/colonisacao-de-lourenco-marques-by-alfredo/">repetido</a>
<a href="/pt/books/romance-contemporaneo-famoso/read/">ler online</a>
<a href="https://outro-site.example/pt/books/x/">externo</a>
</body></html>`;

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`PASS ${name}`); };

check('domínio público explícito é detectado', () => {
  assert.equal(detectRights(publicDomainPage)?.label, 'Domínio público');
});
check('Creative Commons SciELO é detectado', () => {
  assert.match(detectRights(ccPage)?.label || '', /Creative Commons/);
});
check('livro sem aviso de direitos é recusado', () => {
  assert.equal(detectRights(unmarkedPage), null);
  assert.equal(parseBookPage(unmarkedPage, 'https://bdebooks.com/pt/books/romance/'), null);
});
check('aviso só em livro relacionado não libera', () => {
  assert.equal(detectRights(relatedOnlyPage), null);
});
check('página de domínio público vira item da loja', () => {
  const item = parseBookPage(publicDomainPage, 'https://bdebooks.com/pt/books/colonisacao-de-lourenco-marques-by-alfredo/');
  assert.equal(item.source, 'BDeBooks');
  assert.equal(item.title, 'Colonisação de Lourenço Marques');
  assert.equal(item.author, 'Alfredo Augusto Freire de Andrade');
  assert.equal(item.epubUrl, 'https://bdebooks.com/ptdl/abc123.epub');
  assert.equal(item.pdfUrl, 'https://bdebooks.com/ptdl/abc123.pdf');
  assert.match(item.coverUrl, /img\.bdebooks\.com/);
  assert.equal(item.rights, 'Domínio público');
});
check('página CC vira item com licença no selo', () => {
  const item = parseBookPage(ccPage, 'https://bdebooks.com/pt/books/vigilancia-alimentar/');
  assert.match(item.rights, /Creative Commons/);
  assert.ok(item.epubUrl);
});
check('exploração lista candidatos sem repetir nem sair do site', () => {
  const urls = parseExplorePage(explorePage);
  assert.equal(urls.length, 3);
  assert.ok(urls.every((u) => u.startsWith('https://bdebooks.com/pt/books/')));
});

// Busca completa com fetch falso: o livro sem aviso some do resultado.
const pages = new Map([
  ['https://bdebooks.com/pt/books/colonisacao-de-lourenco-marques-by-alfredo/', publicDomainPage],
  ['https://bdebooks.com/pt/books/vigilancia-alimentar/', ccPage],
  ['https://bdebooks.com/pt/books/romance-contemporaneo-famoso/', unmarkedPage],
]);
const fakeFetch = async (url) => {
  const body = String(url).includes('/explore/') ? explorePage : pages.get(String(url));
  if (!body) return { ok: false, status: 404, text: async () => '' };
  return { ok: true, status: 200, text: async () => body };
};
const { items } = await searchBdebooks('teste', { fetchImpl: fakeFetch });
check('busca devolve só livros com direitos explícitos', () => {
  assert.equal(items.length, 2);
  assert.ok(items.every((i) => i.rights));
  assert.ok(!items.some((i) => /Romance Contemporâneo/.test(i.title)));
});

// Bloqueio ou CORS: fonte devolve vazio, sem derrubar a loja.
const blockedFetch = async () => { throw new TypeError('Failed to fetch'); };
const blocked = await searchBdebooks('teste', { fetchImpl: blockedFetch });
check('bloqueio de rede vira lista vazia', () => {
  assert.deepEqual(blocked, { items: [], hasMore: false });
});

console.log(`\n${passed} testes passaram.`);
