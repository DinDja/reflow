# Reflow

Leitor pessoal de PDFs e EPUBs que roda no seu computador. Você envia um PDF e ele vira um
livro de texto fluido; um EPUB abre direto, sem conversão, com capítulos, capa e
metadados do próprio arquivo. Tudo com **estante local**, **páginas numeradas**,
**busca no livro**, **marcadores**, temas de leitura estilo Apple Books e exportação
**EPUB** para Kindle / Apple Books.

Sem framework, sem build e sem CDN: HTML, CSS e JavaScript direto, servidos por um
único processo Node.

## Como rodar

```bash
npm install
npm start
# abra http://localhost:4173
```

- `npm run dev` — reinicia o servidor automaticamente ao editar arquivos do servidor.
- `npm run sample` — regenera `public/exemplo.pdf` (o PDF de demonstração).
- `npm run test:ui` — verifica a interface de ponta a ponta (celular + desktop) com Edge/Chrome em modo headless. Precisa do servidor rodando e de `puppeteer-core` (já está em `devDependencies`).

Requisitos: Node 20+ (testado no Node 26) e um navegador moderno (Chrome, Edge,
Firefox ou Safari).

## O que dá para fazer

### Estante (IndexedDB)

- Os livros ficam no **seu navegador**, no IndexedDB (banco `reflow`):
  - `books` — `{ id, addedAt, updatedAt, cover, doc }` (texto extraído + capa em JPEG);
  - `progress` — `{ id, ratio, page, totalPages, updatedAt }`.
- A estante mostra a **capa real** de cada livro: a primeira página do PDF é desenhada
  num canvas pelo PDF.js (servido localmente em `/vendor/pdfjs`) e guardada como Blob.
  Enquanto a capa não existe (ou se o PDF não permitir), aparece uma capa tipográfica
  com paleta derivada do título.
- Cada cartão mostra título, progresso de leitura (barra sobre a capa + “28% lido” /
  “Concluído” / “Não lido”), tempo estimado e número de páginas do PDF.
- Remover um livro ou “Limpar estante” apaga do IndexedDB (com confirmação). Os PDFs
  originais no seu computador não são tocados.
- Livros e progresso da versão anterior (que ficavam em `localStorage`) são migrados
  sozinhos na primeira abertura.

### Leitura paginada

- O texto é paginado em colunas do tamanho exato da tela: **cada coluna é uma página**.
  O rodapé mostra **“Página X de N”** e a porcentagem do livro.
- Vire a página por:
  - botões **Anterior** / **Próxima**;
  - teclado: `←` `→`, `PageUp` `PageDown`, `Espaço` / `Shift+Espaço`, `Home` / `End`;
  - deslize horizontal (swipe) no celular;
  - sumário lateral (capítulos detectados no PDF, com o capítulo atual destacado).
- Ao voltar para a estante e reabrir o livro, a leitura retoma na mesma posição.
- Aparência: tamanho do texto (15–30 px), entrelinha, serifa ou sem serifa e temas
  **claro**, **sépia** e **escuro** (botão de sol/lua alterna claro/escuro direto na
  barra, tanto na estante quanto no leitor).
- Mudar fonte, entrelinha ou girar o celular recalcula a paginação preservando a
  posição relativa no livro.

### EPUB

- O botão **EPUB** no leitor envia o documento guardado no IndexedDB para
  `POST /api/epub` e baixa um arquivo `.epub` gerado na hora (capítulos por `h1`,
  sumário `nav`, folha de estilo própria).
- Funciona mesmo que o servidor não tenha mais o JSON original em `data/docs`.

## Como funciona a paginação

1. O palco do leitor (`#reader-stage`) tem a largura útil da tela (máx. 41 rem).
2. O artigo `#reader-flow` recebe `--page-w` = largura do palco, `--page-h` = altura e
   usa CSS multi-coluna (`column-width: var(--page-w)`, `column-fill: auto`,
   `column-gap: 4px`). O que não cabe na altura transborda para a coluna seguinte.
3. O número de páginas é `(scrollWidth + respiro) / (largura + respiro)`; a página
   atual é mostrada com `transform: translateX(-página × passo)`.
4. O capítulo de cada título é calculado pela posição horizontal dele dentro do
   fluxo (invariante à translação); o capítulo ativo é o último título até a página.
5. O progresso é guardado como `ratio = página / (total − 1)` (0 na primeira, 1 na
   última), então continua fazendo sentido quando a fonte muda o total de páginas.

## Estrutura

```
server.mjs            servidor Express (estático, /api/convert, /api/doc, /api/epub, /vendor/pdfjs)
lib/extract.mjs       extração e limpeza do texto (PDF.js no servidor): colunas, títulos,
                      parágrafos, cabeçalhos/rodapés repetidos, hifenização, carimbos
lib/epub.mjs          geração do EPUB 3 (fflate)
public/index.html     interface (estante + leitor + painéis)
public/styles.css     temas, estante, leitor paginado, painéis
public/app.js         lógica do app (estante, paginação, interação, aparência)
public/db.js          IndexedDB (stores books/progress) com fallback em memória
public/cover.js       capa do livro: 1ª página do PDF → canvas → JPEG (PDF.js no cliente)
public/exemplo.pdf    PDF de demonstração
scripts/ui-check.mjs  teste de interface ponta a ponta (Edge/Chrome headless)
scripts/make-sample.mjs  gera o exemplo
```

Rotas principais:

| Rota | Uso |
| --- | --- |
| `POST /api/convert` | recebe o PDF (multipart `pdf`), devolve o documento extraído |
| `GET /api/doc/:id` | devolve um documento salvo em `data/docs` (usado na migração) |
| `POST /api/epub` | recebe `{ doc }` e devolve o `.epub` |
| `GET /api/doc/:id/epub` | EPUB a partir de um documento salvo no servidor |
| `GET /vendor/pdfjs/*` | PDF.js para o navegador (cópia local de `pdfjs-dist`) |

## Limitações conhecidas

- **PDFs escaneados (sem texto selecionável)** não são suportados: é preciso OCR, que
  não está incluído. O app explica isso ao usuário.
- Figuras, tabelas, fórmulas e diagramas não são preservados — só o texto.
- Layouts muito específicos (revistas, slides, várias colunas com caixas laterais)
  podem sair fora de ordem. Duas colunas simples e cabeçalhos/rodapés repetidos
  funcionam bem; foi testado com um artigo de duas colunas (arXiv) e com o exemplo.
- O EPUB é simples: capítulos por títulos detectados, sem imagens nem notas de rodapé.
- Os livros ficam no IndexedDB **daquele navegador**. Limpar os dados do site apaga a
  estante (o PDF original continua no computador). Não há sincronização entre
  aparelhos nem limite de tamanho próprio — vale o que o navegador permitir.
- O servidor precisa estar rodando para converter PDFs e gerar EPUB; a leitura dos
  livros já guardados e toda a navegação acontecem no cliente.

## Próximos passos possíveis

- OCR para PDFs digitalizados (por exemplo, Tesseract em WebAssembly ou no servidor).
- Importar EPUBs já prontos para a estante.
- Busca dentro do livro e dicionário.
- Ajuste de margens e largura de linha no modo paginado.
- Exportar/importar a estante (backup em arquivo).
