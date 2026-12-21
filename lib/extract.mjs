// Reflow — extração no Node (scripts, linha de comando e API local).
// O núcleo fica em public/extract-core.js e é o mesmo que o navegador usa.
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  extractDocument as extractWithPdfjs,
  _internals as coreInternals,
} from '../public/extract-core.js';

export function extractDocument(buffer, { filename = '', onProgress } = {}) {
  return extractWithPdfjs(buffer, {
    filename,
    onProgress,
    getDocument,
    documentOptions: { useSystemFonts: true },
  });
}

export const _internals = coreInternals;
