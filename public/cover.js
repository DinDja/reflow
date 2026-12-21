// Reflow — capa do livro.
//
// Estratégia para preservar a capa original:
//   1. Se a 1ª página é essencialmente uma imagem grande (capa típica de EPUB
//      convertido para PDF), usa a própria imagem embutida no PDF, na largura e
//      proporção originais — sem cortar, esticar nem redesenhar a página.
//   2. Caso contrário (capa desenhada com vetores/texto), renderiza a 1ª página
//      inteira com PDF.js, mantendo a proporção da página.
//
// O PDF.js do navegador é servido pelo próprio servidor em /vendor/pdfjs
// (cópia do pacote pdfjs-dist instalado no projeto; nada vem de CDN).

import * as pdfjsLib from '/vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';

const { OPS } = pdfjsLib;

const MAX_PAGE_COVER_WIDTH = 720; // capa renderizada da página
const MAX_IMAGE_COVER_WIDTH = 1100; // imagem original embutida no PDF
const PAGE_JPEG_QUALITY = 0.87;
const IMAGE_JPEG_QUALITY = 0.9;
const MIN_COVER_BYTES = 600;

// ---------------------------------------------------------------------------
// Geometria (mesma convenção de matrizes do PDF.js: 6 números, y para baixo)
// ---------------------------------------------------------------------------
function multiply(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/**
 * Procura, na lista de operadores da página, a imagem que ocupa a maior parte
 * da área visível. Devolve `{ objId, coverage }` ou null.
 */
function findDominantImage(ops, viewport) {
  const fnArray = ops?.fnArray;
  const argsArray = ops?.argsArray;
  if (!fnArray || !argsArray) return null;

  const pageArea = viewport.width * viewport.height;
  if (!(pageArea > 0)) return null;

  let ctm = viewport.transform.slice();
  const stack = [];
  let best = null;

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];

    if (fn === OPS.save) {
      stack.push(ctm);
    } else if (fn === OPS.restore) {
      ctm = stack.pop() || viewport.transform.slice();
    } else if (fn === OPS.transform && Array.isArray(args) && args.length === 6) {
      ctm = multiply(ctm, args);
    } else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      const m = args?.[0];
      if (Array.isArray(m) && m.length === 6) ctm = multiply(ctm, m);
    } else if (fn === OPS.paintFormXObjectEnd) {
      ctm = stack.pop() || ctm;
    } else if (fn === OPS.paintImageXObject) {
      const objId = args?.[0];
      if (typeof objId !== 'string') continue;
      const [ax, ay] = applyMatrix(ctm, 0, 0);
      const [bx, by] = applyMatrix(ctm, 1, 1);
      const x0 = Math.max(0, Math.min(ax, bx));
      const x1 = Math.min(viewport.width, Math.max(ax, bx));
      const y0 = Math.max(0, Math.min(ay, by));
      const y1 = Math.min(viewport.height, Math.max(ay, by));
      const area = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
      const coverage = area / pageArea;
      if (coverage > (best?.coverage || 0)) best = { objId, coverage };
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Imagem embutida -> canvas
// ---------------------------------------------------------------------------
function imageDataToCanvas(imgData) {
  const { width, height, data, bitmap } = imgData || {};
  if (!(width >= 200 && height >= 200)) return null;

  const scale = Math.min(1, MAX_IMAGE_COVER_WIDTH / width);
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  if (bitmap) {
    ctx.drawImage(bitmap, 0, 0, outW, outH);
    return canvas;
  }
  if (!data) return null;

  // Dados decodificados crus (sem bitmap): converte para RGBA num canvas temporário.
  const tmp = document.createElement('canvas');
  tmp.width = width;
  tmp.height = height;
  const tctx = tmp.getContext('2d');
  if (!tctx) return null;
  const out = tctx.createImageData(width, height);
  const kind = pdfjsLib.ImageKind || { GRAYSCALE_1BPP: 1, RGB_24BPP: 2, RGBA_32BPP: 3 };
  if (imgData.kind === kind.RGBA_32BPP) {
    out.data.set(data);
  } else if (imgData.kind === kind.RGB_24BPP) {
    const src = data;
    const dst = out.data;
    for (let i = 0, j = 0; i < src.length; i += 3, j += 4) {
      dst[j] = src[i];
      dst[j + 1] = src[i + 1];
      dst[j + 2] = src[i + 2];
      dst[j + 3] = 255;
    }
  } else if (imgData.kind === kind.GRAYSCALE_1BPP) {
    const src = data;
    const dst = out.data;
    const rowBytes = (width + 7) >> 3;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bit = (src[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
        const v = bit ? 255 : 0;
        const j = (y * width + x) * 4;
        dst[j] = v;
        dst[j + 1] = v;
        dst[j + 2] = v;
        dst[j + 3] = 255;
      }
    }
  } else {
    return null;
  }
  tctx.putImageData(out, 0, 0);
  ctx.drawImage(tmp, 0, 0, outW, outH);
  return canvas;
}

/**
 * Tenta extrair a imagem original da capa. Só considera quando a 1ª página não
 * tem texto (capa "só imagem") e há uma imagem cobrindo a maior parte da página.
 * Devolve um canvas ou null.
 */
async function extractOriginalCover(page) {
  const text = await page.getTextContent();
  const visibleChars = (text.items || []).reduce((n, item) => n + String(item.str || '').trim().length, 0);
  if (visibleChars > 2) return null;

  const baseViewport = page.getViewport({ scale: 1 });
  const ops = await page.getOperatorList();
  const candidate = findDominantImage(ops, baseViewport);
  if (!candidate || candidate.coverage < 0.7) return null;

  // Um render minúsculo força o PDF.js a decodificar e entregar a imagem.
  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = Math.max(1, Math.round(baseViewport.width / 8));
  probeCanvas.height = Math.max(1, Math.round(baseViewport.height / 8));
  const probeCtx = probeCanvas.getContext('2d', { alpha: false });
  if (!probeCtx) return null;
  const probeViewport = page.getViewport({ scale: (baseViewport.width ? probeCanvas.width / baseViewport.width : 0.125) });
  await page.render({ canvas: probeCanvas, canvasContext: probeCtx, viewport: probeViewport, background: '#ffffff' }).promise;

  let imgData = null;
  try {
    imgData = page.objs.get(candidate.objId);
  } catch {
    imgData = null;
  }
  if (!imgData) return null;

  const canvas = imageDataToCanvas(imgData);
  if (!canvas) return null;

  // Capas deitadas ou miniaturas não são capa de livro.
  const ratio = imgData.width / imgData.height;
  if (ratio > 1.02 || ratio < 0.25) return null;
  return canvas;
}

// ---------------------------------------------------------------------------
// Renderização da 1ª página (fallback e capas vetoriais)
// ---------------------------------------------------------------------------
async function renderPageCover(page) {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(3, MAX_PAGE_COVER_WIDTH / base.width);
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({ canvas, canvasContext: ctx, viewport, background: '#ffffff' }).promise;
  return canvas;
}

function canvasToBlob(canvas, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

/**
 * Gera uma capa JPEG (Blob) preservando a capa original do PDF.
 * Devolve null se não for possível — o app usa então a capa tipográfica.
 */
export async function renderCover(file) {
  if (!file) return null;
  let loadingTask = null;
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    loadingTask = pdfjsLib.getDocument({
      data,
      verbosity: 0,
      isEvalSupported: false,
      disableFontFace: true,
    });
    const pdf = await loadingTask.promise;
    const page = await pdf.getPage(1);

    let blob = null;
    let coverCanvas = null;
    try {
      coverCanvas = await extractOriginalCover(page);
    } catch (err) {
      console.warn('[capa] imagem embutida indisponível, desenhando a página:', err?.message || err);
      coverCanvas = null;
    }

    if (coverCanvas) {
      blob = await canvasToBlob(coverCanvas, IMAGE_JPEG_QUALITY);
      if (!blob || blob.size < MIN_COVER_BYTES) {
        blob = null;
        coverCanvas = null;
      }
    }

    if (!blob) {
      // Se a extração não serviu, redesenha a 1ª página inteira (texto/vetores inclusos).
      coverCanvas = await renderPageCover(page);
      if (coverCanvas) blob = await canvasToBlob(coverCanvas, PAGE_JPEG_QUALITY);
    }

    if (!blob || blob.size < MIN_COVER_BYTES) return null;
    return blob;
  } catch (err) {
    console.warn('[capa] não foi possível gerar a capa:', err?.message || err);
    return null;
  } finally {
    try {
      await loadingTask?.destroy();
    } catch {
      /* ignora */
    }
  }
}
