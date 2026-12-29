// Reflow — geração de EPUB no Node (API local e scripts).
// A implementação fica em public/epub.js e é a mesma usada pelo navegador.
import { buildEpub as buildEpubBytes } from '../public/epub.js';

/**
 * Devolve o EPUB como Buffer (para Content-Length e res.end no Express).
 * cover: { bytes: Uint8Array, mediaType: 'image/jpeg' | 'image/png' } | null
 */
export function buildEpub(doc, cover = null) {
  return Buffer.from(buildEpubBytes(doc, cover));
}
