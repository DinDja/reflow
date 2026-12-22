// Reflow — extração no navegador.
//
// O PDF nunca sai do aparelho: a leitura das páginas acontece aqui, com o
// PDF.js servido pelo próprio site em /vendor/pdfjs. O núcleo (regras de
// linhas, colunas, cabeçalhos e parágrafos) é o mesmo usado pelos scripts
// no Node — veja public/extract-core.js.

import * as pdfjsLib from '/vendor/pdfjs/pdf.min.mjs';
import { extractDocument as extractWithPdfjs } from './extract-core.js?v=4';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';

export function extractDocument(buffer, { filename = '', onProgress } = {}) {
  return extractWithPdfjs(buffer, {
    filename,
    onProgress,
    getDocument: (options) => pdfjsLib.getDocument(options),
  });
}
