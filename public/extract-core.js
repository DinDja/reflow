// Reflow — extração de texto e estrutura de um PDF (núcleo neutro).
//
// Roda tanto no navegador (public/extract.js, com o PDF.js de /vendor/pdfjs)
// quanto no Node (lib/extract.mjs, usado pelos scripts e pela API local).
// Quem chama passa `getDocument`; aqui fica só a leitura das páginas, a
// remoção de cabeçalhos/rodapés e a montagem dos blocos.

/**
 * Extrai texto e estrutura de um PDF e devolve um documento pronto para
 * leitura em tela (blocos de título/parágrafo) e para gerar EPUB.
 *
 * A ideia central: PDF guarda posições; aqui a gente tenta recuperar
 * a ordem de leitura, remover "fantasmas" (cabeçalhos, rodapés, números
 * de página) e reconstruir parágrafos a partir de pistas de layout.
 *
 * @param {ArrayBuffer|Uint8Array} buffer
 * @param {object} options
 * @param {string} [options.filename]
 * @param {Function} options.getDocument  getDocument do PDF.js (Node ou navegador)
 * @param {object} [options.documentOptions]  opções extras repassadas ao getDocument
 * @param {(page: number, total: number) => void} [options.onProgress]
 */
export async function extractDocument(
  buffer,
  { filename = '', getDocument, documentOptions = {}, onProgress } = {},
) {
  if (typeof getDocument !== 'function') {
    throw new TypeError('extractDocument precisa receber getDocument.');
  }
  let loadingTask;
  let pdf;
  try {
    loadingTask = getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      verbosity: 0,
      ...documentOptions,
    });
    pdf = await loadingTask.promise;
  } catch (err) {
    if (err?.name === 'PasswordException') {
      const e = new Error('Este PDF está protegido por senha.');
      e.code = 'PASSWORD';
      throw e;
    }
    const e = new Error('Não foi possível abrir o arquivo como PDF.');
    e.code = 'INVALID_PDF';
    throw e;
  }

  try {
    const meta = await pdf.getMetadata().catch(() => null);
    const pageCount = pdf.numPages;
    const pages = [];

    for (let n = 1; n <= pageCount; n++) {
      const page = await pdf.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      pages.push({
        number: n,
        width: viewport.width,
        height: viewport.height,
        lines: buildLines(content.items, viewport.width),
      });
      page.cleanup();
      onProgress?.(n, pageCount);
    }

    return assembleDocument({ pages, info: meta?.info ?? {}, filename, pageCount });
  } finally {
    await loadingTask?.destroy().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 1. Itens soltos -> linhas visuais (com detecção de duas colunas)
// ---------------------------------------------------------------------------

function buildLines(items, pageWidth) {
  const glyphs = items
    .filter((it) => {
      const t = it.transform;
      if (!it.str || !it.str.trim() || !t || !Number.isFinite(t[4])) return false;
      // Texto girado (marcas d'água, carimbos laterais, cabeçalhos verticais) não
      // participa do fluxo de leitura. Ex.: o carimbo do arXiv na margem.
      return Math.abs(t[1]) < 0.05 && Math.abs(t[2]) < 0.05;
    })
    .map((it) => {
      const [, , c, d, x, y] = it.transform;
      const size = Math.hypot(c, d) || it.height || 10;
      return { x, y, size, str: it.str, width: it.width || 0 };
    });

  if (!glyphs.length) return [];

  const mid = pageWidth / 2;
  let leftChars = 0;
  let rightChars = 0;
  let crossChars = 0;

  for (const g of glyphs) {
    const len = g.str.trim().length;
    if (!len) continue;
    const end = g.x + g.width;
    if (end <= mid + 4) leftChars += len;
    else if (g.x >= mid - 4) rightChars += len;
    else crossChars += len;
  }

  const total = leftChars + rightChars + crossChars;
  const looksTwoColumn =
    total > 0 && leftChars / total > 0.25 && rightChars / total > 0.25 && crossChars / total < 0.2;

  if (looksTwoColumn) {
    const left = [];
    const right = [];
    const spanning = [];
    for (const g of glyphs) {
      const end = g.x + g.width;
      if (end <= mid + 4) left.push(g);
      else if (g.x >= mid - 4) right.push(g);
      else spanning.push(g);
    }

    const leftLines = linesFromGlyphs(left);
    const rightLines = linesFromGlyphs(right);
    const spanLines = linesFromGlyphs(spanning);

    if (leftLines.length >= 4 && rightLines.length >= 4) {
      const firstColY = Math.max(...leftLines.map((l) => l.y), ...rightLines.map((l) => l.y));
      const lastColY = Math.min(...leftLines.map((l) => l.y), ...rightLines.map((l) => l.y));
      const before = [];
      const middle = [];
      const after = [];
      for (const l of spanLines) {
        if (l.y >= firstColY - 2) before.push(l);
        else if (l.y <= lastColY + 2) after.push(l);
        else middle.push(l);
      }
      return [...before, ...leftLines, ...rightLines, ...middle, ...after];
    }
  }

  return linesFromGlyphs(glyphs);
}

function linesFromGlyphs(glyphs) {
  const sorted = glyphs.slice().sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];

  for (const g of sorted) {
    const tol = Math.max(2, Math.min(g.size * 0.32, 4));
    let row = null;
    for (let i = rows.length - 1; i >= 0 && i >= rows.length - 5; i--) {
      if (Math.abs(rows[i].y - g.y) <= tol) {
        row = rows[i];
        break;
      }
    }
    if (!row) {
      row = { y: g.y, parts: [] };
      rows.push(row);
    }
    row.parts.push(g);
  }

  return rows
    .map((row) => {
      row.parts.sort((a, b) => a.x - b.x);
      let text = '';
      let prevEnd = null;
      let minX = Infinity;
      let maxX = -Infinity;
      let size = 0;
      for (const part of row.parts) {
        if (text && prevEnd != null) {
          const gap = part.x - prevEnd;
          if (gap > Math.max(0.2, part.size * 0.03) && !/\s$/.test(text) && !/^\s/.test(part.str)) {
            // Vão largo = fronteira de palavra mesmo em texto espaçado letra a
            // letra ("B A I X E" + vão + "L I V R O S"): marca com espaço duplo
            // para o normalizeText saber onde a palavra termina.
            text += gap > part.size * 0.55 ? '  ' : ' ';
          }
        }
        text += part.str;
        prevEnd = part.x + part.width;
        minX = Math.min(minX, part.x);
        maxX = Math.max(maxX, prevEnd);
        size = Math.max(size, part.size);
      }
      return {
        text: normalizeText(text),
        x: minX,
        y: row.y,
        width: Math.max(0, maxX - minX),
        size,
      };
    })
    .filter((l) => l.text)
    .sort((a, b) => b.y - a.y || a.x - b.x);
}

const LIGATURES = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
  '\u00AD': '', // hífen suave
  '\u200B': '',
  '\u200C': '',
  '\u200D': '',
  '\uFEFF': '',
};


// Texto com tracking largo chega letra a letra: "F I C H A  T É C N I C A"
// (espaço duplo = fronteira de palavra, marcado em linesFromGlyphs).
// Junta as letras de cada palavra: "FICHA TÉCNICA".
function despaceLetters(text) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 4) return text;
  const singles = tokens.filter((t) => Array.from(t).length === 1).length;
  if (singles / tokens.length < 0.6) return text;
  return text
    .trim()
    .split(/ {2,}/)
    .map((word) => word.replace(/\s+/g, ''))
    .join(' ');
}

function normalizeText(text) {
  text = despaceLetters(text);
  const cleaned = text
    .replace(/[\uFB00-\uFB06\u00AD\u200B-\u200D\uFEFF]/g, (ch) => LIGATURES[ch] ?? '')
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return splitMergedCaps(cleaned);
}

// Rótulos com tracking largo ("E S T A   E D I Ç Ã O") às vezes chegam sem o
// espaço entre palavras: "ESTAEDIÇÃO", "SOBREESTAEDIÇÃO". Se a linha é toda em
// caixa alta e um token se divide inteiro em palavras conhecidas de front
// matter, devolve os espaços. Sem divisão completa, não mexe.
const CAPS_WORDS = new Set((
  'A O E DE DA DO DAS DOS EM NA NO NAS NOS POR PARA COM SEM SOBRE ESTA ESTE ESTAS ESTES ' +
  'EDIÇÃO TRADUÇÃO CAPA AUTOR AUTORA OBRA TEXTO NOTAS NOTA PREFÁCIO POSFÁCIO INTRODUÇÃO ' +
  'SUMÁRIO ÍNDICE APRESENTAÇÃO AGRADECIMENTOS DEDICATÓRIA EPÍGRAFE CONCLUSÃO REFERÊNCIAS ' +
  'BIBLIOGRAFIA APÊNDICE ANEXO GLOSSÁRIO CRONOLOGIA BIOGRAFIA ORIGINAL PRIMEIRA SEGUNDA ' +
  'TERCEIRA NOVA REVISTA AMPLIADA COMPLETA INTEGRAL CAPÍTULO PARTE LIVRO VOLUME TOMO ' +
  'ASSUNTO PÚBLICO REGISTRO FICHA TÉCNICA CATALOGRÁFICA TÍTULO SUBTÍTULO BAIXE LIVROS LIVRO ' +
  'EDITORA EDITORIAL PUBLICAÇÕES GRÁFICA OFFSET PAPEL MIOLO TIPO FONTE COMPOSTO DIREITOS RESERVADOS EDITORA IMPRESSÃO ' +
  'REIMPRESSÃO TIRAGEM COLEÇÃO SÉRIE ORGANIZAÇÃO REVISÃO ILUSTRAÇÃO ILUSTRAÇÕES FOTOGRAFIA ' +
  'UM UMA DOIS DUAS TRÊS QUATRO CINCO SEIS SETE OITO NOVE DEZ ' +
  'PROJETO GRÁFICO DIAGRAMAÇÃO PRODUÇÃO EDITORIAL COORDENAÇÃO SUPERVISÃO PREPARAÇÃO'
).split(' '));

function splitMergedCaps(text) {
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (letters.length < 6 || letters !== letters.toUpperCase() || letters === letters.toLowerCase()) {
    return text;
  }
  return text.replace(/[\p{Lu}]{6,}/gu, (token) => {
    const seg = segmentCaps(token);
    return seg && seg.length >= 2 ? seg.join(' ') : token;
  });
}

function segmentCaps(token) {
  const n = token.length;
  const dp = new Array(n + 1).fill(null);
  dp[0] = [];
  for (let i = 0; i < n; i++) {
    if (!dp[i]) continue;
    for (let j = i + 1; j <= n; j++) {
      const word = token.slice(i, j);
      if (CAPS_WORDS.has(word) && !dp[j]) dp[j] = [...dp[i], word];
    }
  }
  const seg = dp[n];
  // Exige pelo menos uma palavra "de verdade" para não fatiar siglas.
  if (!seg || !seg.some((w) => w.length >= 4)) return null;
  return seg;
}

// ---------------------------------------------------------------------------
// 2. Cabeçalhos, rodapés e números de página
// ---------------------------------------------------------------------------

function stripRunningElements(pages) {
  if (pages.length < 2) return;
  const counts = new Map();
  const keyOf = (line) => line.text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();

  for (const page of pages) {
    const seen = new Set();
    for (const line of page.lines) {
      if (!inMargin(line, page)) continue;
      const key = keyOf(line);
      if (!seen.has(key)) {
        seen.add(key);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
  }

  const threshold = pages.length >= 4 ? Math.ceil(pages.length * 0.45) : 2;
  const running = new Set([...counts].filter(([, c]) => c >= threshold).map(([k]) => k));

  for (const page of pages) {
    page.lines = page.lines.filter((line) => {
      if (!inMargin(line, page)) return true;
      if (running.has(keyOf(line))) return false;
      if (isPageNumber(line.text)) return false;
      return true;
    });
  }
}

function inMargin(line, page) {
  return line.y > page.height * 0.91 || line.y < page.height * 0.09;
}

function isPageNumber(text) {
  const t = text.trim();
  if (t.length > 24) return false;
  if (/^[0-9]{1,4}$/.test(t)) return true;
  if (/^[ivxlcdm]{1,7}$/i.test(t)) return true;
  if (/^(?:p[áa]g(?:ina)?\.?\s*)?[-–—]?\s*\d{1,4}\s*[-–—]?(?:\s*\/\s*\d{1,4})?$/i.test(t)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 3. Montagem dos blocos (títulos, rótulos e parágrafos)
// ---------------------------------------------------------------------------

function assembleDocument({ pages, info, filename, pageCount }) {
  stripRunningElements(pages);

  const allLines = pages.flatMap((p) => p.lines);
  if (!allLines.length) {
    const err = new Error('Este PDF não tem texto selecionável (parece ser digitalizado).');
    err.code = 'NO_TEXT';
    throw err;
  }

  const bodySize = weightedMedian(allLines.map((l) => [l.size, l.text.length]));
  const isBodyLine = (l) => Math.abs(l.size - bodySize) <= Math.max(0.6, bodySize * 0.12);
  const bodyLines = allLines.filter(isBodyLine);

  const bodyLeft = mode(bodyLines.map((l) => Math.round(l.x / 2) * 2));
  const widthSample = bodyLines.filter((l) => l.text.length > 25).map((l) => l.width);
  const maxWidth = percentile(widthSample, 0.92) || 300;

  const rawBlocks = [];
  let para = null;
  let paraLines = 0;
  let paraSize = 0;
  let paraPage = null;
  let paraInfo = null; // info sobre o último parágrafo empurrado (para detectar rótulos)
  let prev = null;
  let heading = null; // { block, level, page, y, size }

  const flushParagraph = () => {
    if (!para) return;
    const text = cleanParagraph(para);
    if (text) {
      const last = rawBlocks[rawBlocks.length - 1];
      if (!last || last.type !== 'p' || last.text !== text) {
        rawBlocks.push({ type: 'p', text });
        paraInfo = { index: rawBlocks.length - 1, lines: paraLines, size: paraSize, page: paraPage, text };
      }
    }
    para = null;
    prev = null;
    paraLines = 0;
    paraSize = 0;
    paraPage = null;
  };

  for (const page of pages) {
    for (const line of page.lines) {
      const level = headingLevel(line, bodySize);

      if (level) {
        flushParagraph();
        const kickerInfo = paraInfo;
        const last = rawBlocks[rawBlocks.length - 1];

        // Linha curta e menor que o corpo logo antes de um título vira rótulo
        // (ex.: "CAPÍTULO 1"), em vez de virar parágrafo.
        if (
          kickerInfo &&
          kickerInfo.index === rawBlocks.length - 1 &&
          kickerInfo.lines === 1 &&
          kickerInfo.page === page.number &&
          kickerInfo.size <= bodySize * 0.96 &&
          kickerInfo.text.length <= 70
        ) {
          last.type = 'label';
          paraInfo = null;
        }

        const nearPrevHeading =
          heading &&
          heading.block === last &&
          heading.level === level &&
          heading.page === page.number &&
          heading.y - line.y <= line.size * 1.7;

        if (nearPrevHeading) {
          last.text = `${last.text} ${line.text}`.replace(/\s+/g, ' ').trim();
          heading.y = line.y;
        } else {
          const block = { type: `h${level}`, text: line.text };
          rawBlocks.push(block);
          heading = { block, level, page: page.number, y: line.y, size: line.size };
        }
        paraInfo = null;
        prev = null;
        continue;
      }

      let join = false;
      if (para && prev) {
        const samePage = prev.page === page.number;
        const gap = samePage ? prev.y - line.y : 0;
        const bigGap = samePage && gap > prev.size * 1.78;
        const sizeChanged = Math.abs(line.size - prev.size) > Math.max(0.5, bodySize * 0.12);
        const indented =
          isBodyLine(line) &&
          line.x > bodyLeft + bodySize * 0.75 &&
          prev.x <= bodyLeft + bodySize * 0.5;
        const prevEnds = /[.!?…:;]["'”’)\]]?$/.test(prev.text);
        const prevShort = prev.width < maxWidth * 0.8;
        const isList = /^(?:[•·▪◦‣∙]\s|[-–—]\s|\d{1,2}[.)]\s|[a-z][.)]\s)/.test(line.text);

        let score = 0;
        if (prevEnds) score += 1;
        if (prevShort) score += 1;
        if (indented) score += 1;
        if (bigGap) score += 1;
        if (!samePage && prevEnds) score += 1;
        if (sizeChanged) score += 2;
        if (isList) score += 2;

        join = score < 2;
        // Palavra hifenizada no fim da linha: junta sem hífen e sem espaço.
        if (/[\p{L}][-\u2010\u2011]$/u.test(prev.text) && !sizeChanged) join = true;
      }

      if (join && para && prev) {
        if (/[\p{L}][-\u2010\u2011]$/u.test(prev.text)) para = para.slice(0, -1) + line.text;
        else para = `${para} ${line.text}`;
        paraLines += 1;
      } else {
        flushParagraph();
        para = line.text;
        paraLines = 1;
        paraSize = line.size;
        paraPage = page.number;
      }
      prev = { ...line, page: page.number };
    }
  }
  flushParagraph();

  const blocks = rawBlocks.filter(
    (b) => !(b.type === 'p' && b.text.trim().length === 0) && !isLicenseStamp(b.text),
  );
  const toc = [];
  blocks.forEach((block, index) => {
    if (block.type === 'h1' || block.type === 'h2' || block.type === 'h3') {
      block.id = `b${index}`;
      toc.push({ id: block.id, block: index, text: block.text, level: Number(block.type[1]) });
    }
  });

  const stats = computeStats(blocks);
  const title = pickTitle({ info, blocks, filename });
  const author = cleanMetaAuthor(info?.Author);
  const language = /^[a-z]{2}(-[a-z]{2,4})?$/i.test(info?.Language || '') ? info.Language : 'pt-BR';

  return {
    title,
    author,
    language,
    pageCount,
    stats,
    blocks,
    toc,
  };
}

/** Carimbo de licença do arXiv: parágrafo no topo da 1ª página, maior que o corpo, que não faz parte do texto. */
function isLicenseStamp(text) {
  return /^Provided proper attribution is provided,?\s+Google hereby grants permission/i.test(String(text || '').trim());
}

function headingLevel(line, bodySize) {
  const ratio = line.size / bodySize;
  const text = line.text;
  const words = text.split(/\s+/).length;

  if (ratio >= 1.15 && text.length <= 140 && words <= 18) {
    if (ratio >= 1.55) return 1;
    if (ratio >= 1.28) return 2;
    return 3;
  }
  if (ratio >= 0.95 && ratio < 1.15 && text.length <= 70 && words <= 10) {
    const letters = text.replace(/[^\p{L}]/gu, '');
    if (letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase()) {
      return 2;
    }
  }
  return 0;
}

function cleanParagraph(text) {
  return text
    .replace(/\s+/g, ' ')
    // Hífen de quebra de linha que sobrou na junção: "dis- cutida" -> "discutida".
    // Só quando há espaço depois do hífen e a continuação é minúscula, para não
    // tocar em compostos ("bem- vindo" não existe; travessão tem espaço antes).
    .replace(/([\p{L}])[-\u2010\u2011]\s+(\p{Ll})/gu, '$1$2')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

// ---------------------------------------------------------------------------
// 4. Metadados, título e estatísticas
// ---------------------------------------------------------------------------

function pickTitle({ info, blocks, filename }) {
  const meta = cleanMetaTitle(info?.Title);
  if (meta) return meta;
  const firstHeading = blocks.find((b) => b.type === 'h1') || blocks.find((b) => b.type === 'h2');
  if (firstHeading) return firstHeading.text;
  const base = (filename || '')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base || 'Documento sem título';
}

function cleanMetaTitle(raw) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^microsoft (?:word|powerpoint|excel)\s*[-–:]\s*/i, '');
  if (t.length < 3 || t.length > 160) return '';
  if (/^(?:untitled|sem t[íi]tulo|documento\d*|book\d*|dvi)$/i.test(t)) return '';
  if (/\.(?:docx?|pptx?|xlsx?|tex|dvi|indd|pdf|qxd)$/i.test(t)) return '';
  if (/^[a-z0-9_.-]+$/i.test(t) && /[_.]/.test(t)) return '';
  return t;
}

function cleanMetaAuthor(raw) {
  const a = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!a || a.length > 120) return '';
  return a;
}

function computeStats(blocks) {
  let chars = 0;
  let words = 0;
  for (const b of blocks) {
    if (b.type === 'label') continue;
    const text = b.text.trim();
    chars += text.length;
    if (text) words += text.split(/\s+/).length;
  }
  return { chars, words, readingMinutes: Math.max(1, Math.round(words / 200)) };
}

// ---------------------------------------------------------------------------
// 5. Utilidades estatísticas
// ---------------------------------------------------------------------------

function weightedMedian(pairs) {
  const sorted = pairs.slice().sort((a, b) => a[0] - b[0]);
  const total = sorted.reduce((sum, [, w]) => sum + w, 0);
  let acc = 0;
  for (const [value, weight] of sorted) {
    acc += weight;
    if (acc >= total / 2) return value;
  }
  return sorted.length ? sorted[sorted.length - 1][0] : 10;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function mode(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  let best = values[0] ?? 0;
  let bestCount = 0;
  for (const [v, c] of counts) {
    if (c > bestCount) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

export const _internals = { buildLines, stripRunningElements };
