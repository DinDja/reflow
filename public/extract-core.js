// Reflow — extração de texto e estrutura de um PDF (núcleo neutro).
//
// Roda tanto no navegador (public/extract.js, com o PDF.js de /vendor/pdfjs)
// quanto no Node (lib/extract.mjs, usado pelos scripts e pela API local).
// Quem chama passa `getDocument`; aqui fica só a leitura das páginas, a
// remoção de cabeçalhos/rodapés e a montagem dos blocos.
//
// Estrutura devolvida (consumida por public/app.js e public/epub.js):
//   { title, author, language, pageCount, stats, blocks, toc }
//   blocks: [{ type: 'p'|'label'|'h1'|'h2'|'h3', text, id?, page }]
//   toc:    [{ id, block, text, level, page }]  (block = índice em blocks)
// O índice (toc) é o mesmo no leitor interno e no EPUB exportado: vem do
// outline/bookmarks do PDF quando ele existe e é plausível, senão das
// heurísticas de capítulo/título daqui. A página impressa de sumário nunca
// vira capítulo, e frases do corpo (diálogo em caixa alta, parágrafo inicial
// com capitular) não viram título.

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

    const outline = await readOutline(pdf, pageCount).catch(() => []);
    return assembleDocument({ pages, info: meta?.info ?? {}, filename, pageCount, outline });
  } finally {
    await loadingTask?.destroy().catch(() => {});
  }
}

// Outline/bookmarks do PDF -> [{ title, page (1-based), level }].
// Destinos podem ser nomeados (string) ou explícitos ([ref, {name}, x, y]).
async function readOutline(pdf, pageCount) {
  if (typeof pdf.getOutline !== 'function') return [];
  const raw = await pdf.getOutline();
  if (!Array.isArray(raw) || !raw.length) return [];

  const flat = [];
  const walk = (items, level) => {
    for (const item of items || []) {
      if (flat.length >= 600) return;
      flat.push({ title: String(item?.title || '').replace(/\s+/g, ' ').trim(), dest: item?.dest, level });
      walk(item?.items, level + 1);
    }
  };
  walk(raw, 1);

  const out = [];
  for (const entry of flat) {
    if (!entry.title) continue;
    let page = null;
    try {
      const dest = typeof entry.dest === 'string' ? await pdf.getDestination(entry.dest) : entry.dest;
      const target = Array.isArray(dest) ? dest[0] : null;
      if (typeof target === 'number') page = target + 1;
      else if (target && typeof target === 'object') page = (await pdf.getPageIndex(target)) + 1;
    } catch {
      page = null;
    }
    if (page != null && page >= 1 && page <= pageCount) {
      out.push({ title: entry.title, page, level: Math.min(3, entry.level) });
    }
  }
  return out;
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
      return { x, y, size, str: it.str, width: it.width || 0, font: it.fontName || '' };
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
    let row = null;
    for (let i = rows.length - 1; i >= 0 && i >= rows.length - 6; i--) {
      // A tolerância considera o maior glifo da linha: marcador de nota
      // sobrescrito (pequeno, elevado) pertence à linha do corpo, não é
      // uma linha própria no meio da frase.
      const tol = Math.max(2, Math.min(Math.max(g.size, rows[i].maxSize) * 0.48, 7));
      if (Math.abs(rows[i].y - g.y) <= tol) {
        row = rows[i];
        break;
      }
    }
    if (!row) {
      row = { y: g.y, maxSize: g.size, parts: [] };
      rows.push(row);
    }
    if (g.size > row.maxSize) {
      row.maxSize = g.size;
      row.y = g.y;
    }
    row.parts.push(g);
  }

  const dropCaps = [];
  const lines = rows
    .map((row) => {
      row.parts.sort((a, b) => a.x - b.x);
      // Tamanho/fonte dominantes (por caracteres): uma capitular gigante ou
      // a inicial decorada do sumário não pode inflar o tamanho da linha,
      // senão o parágrafo inicial vira "título".
      const sizeChars = new Map();
      const fontChars = new Map();
      let boldChars = 0;
      let totalChars = 0;
      for (const part of row.parts) {
        const chars = part.str.trim().length;
        if (!chars) continue;
        totalChars += chars;
        const sizeKey = Math.round(part.size * 10) / 10;
        sizeChars.set(sizeKey, (sizeChars.get(sizeKey) || 0) + chars);
        if (part.font) fontChars.set(part.font, (fontChars.get(part.font) || 0) + chars);
        if (/bold|black|heavy|semibold|demi/i.test(part.font)) boldChars += chars;
      }
      const dominant = (map, fallback) => {
        let best = fallback;
        let bestChars = -1;
        for (const [key, chars] of map) {
          if (chars > bestChars) { best = key; bestChars = chars; }
        }
        return best;
      };
      const size = dominant(sizeChars, row.maxSize);
      const font = dominant(fontChars, '');

      let text = '';
      let prevEnd = null;
      let minX = Infinity;
      let maxX = -Infinity;
      for (const part of row.parts) {
        const trimmed = part.str.trim();
        // Capitular: letra única muito maior que o resto da linha. Sai da
        // linha (a base dela cai 2-3 linhas abaixo do início do parágrafo)
        // e é recolocada no começo do parágrafo mais abaixo.
        if (
          /^[\p{Lu}]$/u.test(trimmed) &&
          part.size >= size * 2.2 &&
          totalChars - trimmed.length >= 8
        ) {
          dropCaps.push({ letter: trimmed, y: row.y, size: part.size });
          continue;
        }
        // Marcador de nota sobrescrito: vira "[n]" colado ao texto.
        const isNoteMarker =
          /^\d{1,3}$/.test(trimmed) && part.size <= size * 0.65 && size >= 7 && text.trim();
        if (text && prevEnd != null && !isNoteMarker) {
          const gap = part.x - prevEnd;
          if (gap > Math.max(0.2, part.size * 0.03) && !/\s$/.test(text) && !/^\s/.test(part.str)) {
            // Vão largo = fronteira de palavra mesmo em texto espaçado letra a
            // letra ("B A I X E" + vão + "L I V R O S"): marca com espaço duplo
            // para o normalizeText saber onde a palavra termina.
            text += gap > part.size * 0.55 ? '  ' : ' ';
          }
        }
        text += isNoteMarker ? `[${trimmed}]` : part.str;
        prevEnd = part.x + part.width;
        minX = Math.min(minX, part.x);
        maxX = Math.max(maxX, prevEnd);
      }
      return {
        text: normalizeText(text),
        x: minX,
        y: row.y,
        width: Math.max(0, maxX - minX),
        size,
        maxSize: row.maxSize,
        font,
        bold: totalChars > 0 && boldChars >= totalChars * 0.5,
      };
    })
    .filter((l) => l.text)
    .sort((a, b) => b.y - a.y || a.x - b.x);

  // Recoloca a capitular no início do parágrafo: a primeira linha dele está
  // acima da base da capitular, recuada, e começa com minúscula ("s gregos"
  // + "O" = "Os gregos").
  for (const cap of dropCaps) {
    const target = lines
      .filter((l) => l.y > cap.y + 2 && l.y <= cap.y + cap.size * 1.1 && /^\p{Ll}/u.test(l.text))
      .sort((a, b) => b.y - a.y)[0];
    if (target) target.text = cap.letter + target.text;
    else {
      const own = lines.find((l) => Math.abs(l.y - cap.y) <= 2);
      if (own) own.text = `${cap.letter} ${own.text}`;
    }
  }

  return lines;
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

  // Cabeçalho corrido alterna (título do livro numa página, do capítulo na
  // outra), então cada variante aparece em ~metade das páginas: o limiar
  // precisa ficar abaixo disso, mas acima de coincidência.
  const threshold = pages.length >= 6
    ? Math.max(3, Math.ceil(pages.length * 0.3))
    : pages.length >= 4 ? Math.ceil(pages.length * 0.45) : 2;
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
// 3. Padrão de capítulo ("— CAPÍTULO UM —", "Chapter 12", "Parte II" ...)
// ---------------------------------------------------------------------------

const NUM_WORDS = {
  um: 1, uma: 1, dois: 2, duas: 2, 'três': 3, tres: 3, quatro: 4, cinco: 5,
  seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, treze: 13,
  quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezasseis: 16,
  dezessete: 17, dezassete: 17, dezoito: 18, dezenove: 19, vinte: 20,
  trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70,
  oitenta: 80, noventa: 90, cem: 100, cento: 100,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70,
  eighty: 80, ninety: 90,
};
const ORDINAL_WORDS = {
  primeiro: 1, primeira: 1, segundo: 2, segunda: 2, terceiro: 3, terceira: 3,
  quarto: 4, quarta: 4, quinto: 5, quinta: 5, sexto: 6, sexta: 6,
  'sétimo': 7, setimo: 7, 'sétima': 7, oitavo: 8, oitava: 8, nono: 9, nona: 9,
  'décimo': 10, decimo: 10, 'décima': 10,
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7,
  eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12,
};

function romanValue(token) {
  if (!/^[ivxlcdm]{1,9}$/i.test(token)) return null;
  const values = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  let total = 0;
  const s = token.toLowerCase();
  for (let i = 0; i < s.length; i++) {
    const v = values[s[i]];
    const next = values[s[i + 1]] || 0;
    total += v < next ? -v : v;
  }
  if (total < 1 || total > 300) return null;
  // Só aceita a grafia canônica ("xii" sim; "di" ou "il" não são numeral aqui).
  const table = [[1000,'m'],[900,'cm'],[500,'d'],[400,'cd'],[100,'c'],[90,'xc'],
    [50,'l'],[40,'xl'],[10,'x'],[9,'ix'],[5,'v'],[4,'iv'],[1,'i']];
  let rest = total;
  let canonical = '';
  for (const [v, glyph] of table) {
    while (rest >= v) { canonical += glyph; rest -= v; }
  }
  return canonical === s ? total : null;
}

// Lê um numeral no começo de `rest`: arábico, romano, por extenso
// ("vinte e um", "twenty-one") ou ordinal ("décimo primeiro", "único").
// Devolve { value, display, consumed } ou null.
function parseNumeral(rest) {
  const arabic = rest.match(/^(\d{1,3})(?=$|[\s—–\-:.)\]])/);
  if (arabic) return { value: Number(arabic[1]), display: arabic[1], consumed: arabic[1].length };

  const words = rest.split(/[\s-]+/).filter(Boolean);
  if (!words.length) return null;
  const clean = (w) => w.toLowerCase().replace(/[^\p{L}]/gu, '');
  const titleCase = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  const consumedOf = (count) => {
    // Comprimento em `rest` das `count` primeiras palavras (com separadores).
    let idx = 0;
    for (let i = 0; i < count; i++) {
      const at = rest.toLowerCase().indexOf(words[i].toLowerCase(), idx);
      idx = at + words[i].length;
    }
    return idx;
  };

  const first = clean(words[0]);
  if (first === 'único' || first === 'unico' || first === 'única') {
    return { value: 1, display: titleCase(words[0]), consumed: consumedOf(1) };
  }
  // Ordinal composto: "décimo primeiro" = 11.
  if (ORDINAL_WORDS[first] === 10 && words[1] && ORDINAL_WORDS[clean(words[1])] < 10) {
    return {
      value: 10 + ORDINAL_WORDS[clean(words[1])],
      display: `${titleCase(words[0])} ${words[1].toLowerCase()}`,
      consumed: consumedOf(2),
    };
  }
  if (ORDINAL_WORDS[first] != null) {
    return { value: ORDINAL_WORDS[first], display: titleCase(words[0]), consumed: consumedOf(1) };
  }
  if (NUM_WORDS[first] != null) {
    const base = NUM_WORDS[first];
    // Composto: "vinte e um" / "twenty one" (dezena + unidade).
    if (base >= 20 && base % 10 === 0) {
      let unitAt = 1;
      if (words[1] && clean(words[1]) === 'e') unitAt = 2;
      const unit = words[unitAt] ? NUM_WORDS[clean(words[unitAt])] : null;
      if (unit != null && unit < 10) {
        const display = unitAt === 2
          ? `${titleCase(words[0])} e ${words[2].toLowerCase()}`
          : `${titleCase(words[0])}-${words[1].toLowerCase()}`;
        return { value: base + unit, display, consumed: consumedOf(unitAt + 1) };
      }
    }
    return { value: base, display: titleCase(words[0]), consumed: consumedOf(1) };
  }
  const roman = words[0].match(/^([ivxlcdm]{1,9})(?=$|[^\p{L}])/iu);
  if (roman) {
    const value = romanValue(roman[1]);
    if (value != null) return { value, display: roman[1].toUpperCase(), consumed: roman[1].length };
  }
  return null;
}

const KIND_DISPLAY = {
  'capítulo': 'Capítulo', capitulo: 'Capítulo', chapter: 'Chapter',
  parte: 'Parte', part: 'Part', livro: 'Livro', book: 'Book',
  'seção': 'Seção', secao: 'Seção', section: 'Section',
  tomo: 'Tomo', volume: 'Volume',
};
const KIND_GROUP = {
  'capítulo': 'capitulo', capitulo: 'capitulo', chapter: 'capitulo',
  parte: 'parte', part: 'parte', livro: 'parte', book: 'parte',
  tomo: 'parte', volume: 'parte',
  'seção': 'secao', secao: 'secao', section: 'secao',
};

/**
 * Reconhece uma linha de abertura de capítulo/parte/seção.
 * "— CAPÍTULO UM — O menino que sobreviveu" ->
 *   { group:'capitulo', num:1, label:'Capítulo Um', title:'O menino...' }
 * Devolve null se a linha não começa com o padrão + numeral.
 */
function chapterMatch(text) {
  const t = String(text || '').trim().replace(/^[—–\-·•*]+\s*/, '');
  const m = t.match(/^(cap[íi]tulo|chapter|parte|part|livro|book|se[çc][ãa]o|section|tomo|volume)(?=[\s\d])/i);
  if (!m) return null;
  const kindWord = m[1].toLowerCase();
  const rest = t.slice(m[1].length).replace(/^[\s.:#-]+/, '');
  const numeral = parseNumeral(rest);
  if (!numeral) return null;
  const title = rest
    .slice(numeral.consumed)
    .replace(/^[\s—–\-:.)\]]+/, '')
    .replace(/\s*[—–-]$/, '')
    .trim();
  return {
    group: KIND_GROUP[kindWord] || 'capitulo',
    num: numeral.value,
    label: `${KIND_DISPLAY[kindWord] || m[1]} ${numeral.display}`,
    title,
  };
}

// ---------------------------------------------------------------------------
// 4. Página impressa de sumário/conteúdo (nunca é capítulo)
// ---------------------------------------------------------------------------

const CONTENTS_TITLE = /^(conte[úu]do|sum[áa]rio|[íi]ndice(?:\s+geral)?|contents|table of contents)[.:]?$/i;

function isTocEntryLine(text) {
  const t = text.trim();
  if (/\.{3,}/.test(t)) return true; // pontilhado até o número da página
  if (/[.…]{2,}\s*(?:\d{1,4}|[ivxlcdm]{1,7})$/i.test(t)) return true;
  const chapter = chapterMatch(t);
  if (chapter) {
    // Entrada de sumário: padrão de capítulo curto, com ou sem página no fim.
    const withoutPage = t.replace(/\s+\d{1,4}$/, '');
    if (withoutPage.length <= 90 && !/[.!?…]$/.test(withoutPage.replace(/\s*[—–-]$/, ''))) return true;
  }
  // "Título do capítulo        42" (título curto + página no fim).
  if (t.length <= 80 && /\s\d{1,4}$/.test(t) && !/[.!?…:,;]$/.test(t.replace(/\s+\d{1,4}$/, ''))) {
    const words = t.split(/\s+/).length;
    if (words <= 10) return true;
  }
  return false;
}

function markContentsPages(pages) {
  for (const page of pages) {
    const lines = page.lines;
    if (lines.length < 3) continue;
    const titleAt = lines.slice(0, 3).findIndex((l) => CONTENTS_TITLE.test(l.text.trim()));
    const entries = lines.filter((l) => isTocEntryLine(l.text)).length;
    const dotLeaders = lines.filter((l) => /\.{3,}/.test(l.text)).length;
    const ratio = entries / lines.length;
    page.contents =
      (titleAt !== -1 && entries >= 3) ||
      (entries >= 4 && ratio >= 0.45) ||
      (dotLeaders >= 3 && ratio >= 0.4);
    page.contentsTitleAt = page.contents ? titleAt : -1;
  }
}

// Limpa uma entrada do sumário impresso para virar parágrafo comum:
// tira pontilhado, número de página e travessões das pontas.
function cleanTocEntry(text) {
  return text
    .replace(/\.{3,}.*$/, '')
    .replace(/\s+\d{1,4}$/, '')
    .replace(/\s+[ivxlcdm]{1,7}$/i, (m) => (/\.{2,}/.test(text) ? '' : m))
    .replace(/^[—–\-·•*]+\s*/, '')
    .replace(/\s*[—–-]$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// 5. Montagem dos blocos (títulos, rótulos e parágrafos)
// ---------------------------------------------------------------------------

const MATTER_TITLE = /^(pr[óo]logo|ep[íi]logo|pref[áa]cio|posf[áa]cio|introdu[çc][ãa]o|conclus[ãa]o|ap[êe]ndice|agradecimentos|dedicat[óo]ria|ep[íi]grafe|notas\b|prologue|epilogue|preface|introduction|conclusion|appendix|acknowledg)/i;
const ORNAMENT = /^(?:\*\s*){3,}$|^[·•*✦❦§]{1,5}$|^[—–-]{3,}$/;

function assembleDocument({ pages, info, filename, pageCount, outline = [] }) {
  stripRunningElements(pages);
  markContentsPages(pages);

  const allLines = pages.flatMap((p) => p.lines);
  if (!allLines.length) {
    const err = new Error('Este PDF não tem texto selecionável (parece ser digitalizado).');
    err.code = 'NO_TEXT';
    throw err;
  }

  const bodySize = weightedMedian(allLines.map((l) => [l.size, l.text.length]));
  const isBodyLine = (l) => Math.abs(l.size - bodySize) <= Math.max(0.6, bodySize * 0.12);
  const bodyLines = allLines.filter(isBodyLine);
  const bodyFont = dominantValue(bodyLines.map((l) => [l.font, l.text.length]));

  const bodyLeft = mode(bodyLines.map((l) => Math.round(l.x / 2) * 2));
  const widthSample = bodyLines.filter((l) => l.text.length > 25).map((l) => l.width);
  const maxWidth = percentile(widthSample, 0.92) || 300;

  // Linhas achatadas com contexto (página, vãos, página de sumário) para a
  // classificação poder olhar vizinhos sem perder a ordem de leitura.
  const entries = [];
  for (const page of pages) {
    page.lines.forEach((line, indexInPage) => {
      const prevLine = page.lines[indexInPage - 1];
      const nextLine = page.lines[indexInPage + 1];
      entries.push({
        line,
        page: page.number,
        pageWidth: page.width,
        contents: Boolean(page.contents),
        contentsTitle: page.contents && indexInPage === page.contentsTitleAt,
        prevGap: prevLine ? prevLine.y - line.y : null,
        nextGap: nextLine ? line.y - nextLine.y : null,
      });
    });
  }

  const ctx = { bodySize, bodyFont, bodyLeft, maxWidth };

  // Níveis: se o livro tem Partes e Capítulos, Parte = h1 e Capítulo = h2;
  // só capítulos, Capítulo = h1 (é o que o leitor usa como início de capítulo).
  let hasParte = false;
  let capituloCount = 0;
  for (const entry of entries) {
    if (entry.contents) continue;
    const match = chapterMatch(entry.line.text);
    if (match && chapterEvidence(entry, match, ctx)) {
      if (match.group === 'parte') hasParte = true;
      if (match.group === 'capitulo') capituloCount++;
    }
  }
  const chapterLevel = (group) => {
    if (group === 'parte') return 1;
    if (group === 'capitulo') return hasParte ? 2 : 1;
    return capituloCount ? (hasParte ? 3 : 2) : 1;
  };

  const rawBlocks = [];
  let para = null;
  let paraLines = 0;
  let paraSize = 0;
  let paraPage = null;
  let paraInfo = null; // último parágrafo empurrado (para detectar rótulos/kickers)
  let prev = null;
  let heading = null; // { block, level, page, y, size }
  let pendingNote = null; // marcador de nota solto ("2") esperando o texto da nota

  const flushParagraph = () => {
    if (!para) return;
    const text = cleanParagraph(para);
    if (text) {
      const last = rawBlocks[rawBlocks.length - 1];
      if (!last || last.type !== 'p' || last.text !== text) {
        rawBlocks.push({ type: 'p', text, page: paraPage });
        paraInfo = { index: rawBlocks.length - 1, lines: paraLines, size: paraSize, page: paraPage, text };
      }
    }
    para = null;
    prev = null;
    paraLines = 0;
    paraSize = 0;
    paraPage = null;
  };

  const pushHeading = (entry, level, text, chapter) => {
    flushParagraph();
    pendingNote = null;
    const last = rawBlocks[rawBlocks.length - 1];
    const kickerInfo = paraInfo;
    let tocText = text;
    let finalLevel = level;
    let finalChapter = chapter || null;

    // Linha curta logo antes de um título vira rótulo (kicker), em vez de
    // parágrafo. Se o rótulo é o padrão de capítulo ("CAPÍTULO 1") e o título
    // é o nome do capítulo, os dois juntos formam o item do índice.
    if (
      !chapter &&
      kickerInfo &&
      kickerInfo.index === rawBlocks.length - 1 &&
      kickerInfo.lines === 1 &&
      kickerInfo.page === entry.page &&
      kickerInfo.text.length <= 70 &&
      (kickerInfo.size <= bodySize * 0.96 || chapterMatch(kickerInfo.text))
    ) {
      last.type = 'label';
      const kickerChapter = chapterMatch(kickerInfo.text);
      if (kickerChapter && !kickerChapter.title) {
        finalChapter = kickerChapter;
        finalLevel = chapterLevel(kickerChapter.group);
        tocText = `${kickerChapter.label} — ${text}`;
      }
      paraInfo = null;
    }

    const block = {
      type: `h${finalLevel}`,
      text,
      page: entry.page,
      _tocText: tocText,
      _chapter: finalChapter,
      _weak: !isStrongHeadingLine(entry, ctx),
    };
    rawBlocks.push(block);
    heading = { block, level: finalLevel, page: entry.page, y: entry.line.y, size: entry.line.size };
    paraInfo = null;
    prev = null;
    return block;
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const { line } = entry;

    // Página de sumário impresso: título vira rótulo, entradas viram
    // parágrafos limpos, nada vira capítulo.
    if (entry.contents) {
      flushParagraph();
      pendingNote = null;
      if (entry.contentsTitle) {
        rawBlocks.push({ type: 'label', text: line.text, page: entry.page });
      } else if (isTocEntryLine(line.text)) {
        const text = cleanTocEntry(line.text);
        if (text) rawBlocks.push({ type: 'p', text, page: entry.page });
      } else {
        rawBlocks.push({ type: 'p', text: cleanParagraph(line.text), page: entry.page });
      }
      paraInfo = null;
      prev = null;
      heading = null;
      continue;
    }

    // Marcador de nota solto no pé da página: cola no texto da nota seguinte
    // ("2" + "O propósito declarado..." -> "2. O propósito..."), em vez de
    // virar um parágrafo "2" no meio do livro.
    if (/^\d{1,3}$/.test(line.text) && line.size <= bodySize * 0.75) {
      flushParagraph();
      pendingNote = line.text;
      continue;
    }

    // Separador de cena ("* * *") vira rótulo, não parágrafo.
    if (ORNAMENT.test(line.text)) {
      flushParagraph();
      pendingNote = null;
      rawBlocks.push({ type: 'label', text: '* * *', page: entry.page });
      paraInfo = null;
      prev = null;
      heading = null;
      continue;
    }

    const chapter = chapterMatch(line.text);
    if (chapter && chapterEvidence(entry, chapter, ctx)) {
      let text = chapter.title ? `${chapter.label} — ${chapter.title}` : chapter.label;
      // Título do capítulo na linha seguinte ("— CAPÍTULO UM —" / "O menino
      // que sobreviveu"): funde no mesmo bloco, um item só no índice.
      const next = entries[i + 1];
      if (
        !chapter.title &&
        next &&
        next.page === entry.page &&
        !next.contents &&
        isChapterTitleLine(next, ctx)
      ) {
        text = `${chapter.label} — ${next.line.text}`;
        i++;
      }
      pushHeading(entry, chapterLevel(chapter.group), text, chapter);
      continue;
    }

    const level = headingLevel(entry, ctx);
    if (level) {
      const last = rawBlocks[rawBlocks.length - 1];
      // Continuação de título quebrado em duas linhas: funde no título
      // anterior se estiver colada nele e o resultado continuar curto.
      // (Sem o teto de tamanho, a página de sumário virava um título só.)
      const nearPrevHeading =
        heading &&
        heading.block === last &&
        heading.page === entry.page &&
        heading.y - line.y <= line.size * 1.7 &&
        (heading.level === level || heading.block._chapter) &&
        last.text.length + line.text.length <= 150 &&
        !looksLikeSentence(line.text);
      if (nearPrevHeading) {
        flushParagraph();
        last.text = `${last.text} ${line.text}`.replace(/\s+/g, ' ').trim();
        if (last._tocText) last._tocText = last.text;
        heading.y = line.y;
        paraInfo = null;
        prev = null;
        continue;
      }
      pushHeading(entry, level, line.text, null);
      continue;
    }

    // Linha de corpo: junta no parágrafo atual ou começa um novo.
    let join = false;
    if (para && prev && !pendingNote) {
      const samePage = prev.page === entry.page;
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
      if (/[\p{L}]\s*[-\u2010\u2011]$/u.test(prev.text) && !sizeChanged) join = true;
    }

    if (join && para && prev) {
      if (/[\p{L}]\s*[-\u2010\u2011]$/u.test(prev.text)) {
        para = para.replace(/\s*[-\u2010\u2011]$/, '') + line.text;
      } else {
        para = `${para} ${line.text}`;
      }
      paraLines += 1;
    } else {
      flushParagraph();
      para = pendingNote ? `${pendingNote}. ${line.text}` : line.text;
      pendingNote = null;
      paraLines = 1;
      paraSize = line.size;
      paraPage = entry.page;
    }
    prev = { ...line, page: entry.page };
  }
  flushParagraph();

  let blocks = rawBlocks.filter(
    (b) => !(b.type === 'p' && b.text.trim().length === 0) && !isLicenseStamp(b.text),
  );

  blocks = filterChapterSequence(blocks);
  promoteMatterHeadings(blocks);

  const toc = buildToc({ blocks, outline, info, pageCount });
  blocks.forEach((block, index) => {
    if (/^h[1-3]$/.test(block.type)) block.id = `b${index}`;
    delete block._tocText;
    delete block._chapter;
    delete block._weak;
  });
  for (const entry of toc) entry.id = blocks[entry.block].id;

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

// ---------------------------------------------------------------------------
// 6. Classificação de títulos
// ---------------------------------------------------------------------------

function isCapsText(text) {
  const letters = text.replace(/[^\p{L}]/gu, '');
  return letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
}

function isCentered(entry, ctx) {
  const { line, pageWidth } = entry;
  if (!pageWidth) return false;
  const left = line.x - ctx.bodyLeft;
  const right = pageWidth - (line.x + line.width) - ctx.bodyLeft;
  return left > ctx.bodySize * 2 && right > ctx.bodySize * 2 &&
    Math.abs(left - right) < pageWidth * 0.22;
}

function isIsolated(entry) {
  const { line, prevGap, nextGap } = entry;
  const before = prevGap == null || prevGap > line.size * 1.85;
  const after = nextGap == null || nextGap > line.size * 1.5;
  return before && after;
}

function isStrongHeadingLine(entry, ctx) {
  const { line } = entry;
  return line.size / ctx.bodySize >= 1.1 || line.bold || isCentered(entry, ctx);
}

// Frase de corpo disfarçada: longa, maioria minúscula, com pontuação de frase.
// Título de verdade raramente tem fronteira de frase no meio ou vírgula no fim.
function looksLikeSentence(text) {
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words < 8) return false;
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (!letters.length) return false;
  const lower = (text.match(/\p{Ll}/gu) || []).length;
  if (lower / letters.length < 0.5) return false;
  if (/[.!?…]["'”’)\]]?\s+\p{Lu}/u.test(text)) return true;
  if (/,$/.test(text.trim())) return true;
  if (words >= 10 && /[.!?…]["'”’)\]]?$/.test(text.trim())) return true;
  return false;
}

// Uma linha com padrão de capítulo só é abertura de capítulo se tiver alguma
// evidência de título. Menção no corpo ("Capítulo 3 trata de...") é linha de
// largura cheia, fonte do corpo, sem vão em volta e com frase depois.
function chapterEvidence(entry, chapter, ctx) {
  const { line } = entry;
  if (line.text.length > 130) return false;
  if (chapter.title && looksLikeSentence(chapter.title)) return false;
  if (/,$/.test(line.text.trim())) return false;
  const ratio = line.size / ctx.bodySize;
  if (ratio >= 1.08 || line.bold || isCapsText(line.text) || isCentered(entry, ctx)) return true;
  if (line.font && ctx.bodyFont && line.font !== ctx.bodyFont && ratio >= 0.98) return true;
  if (isIsolated(entry)) return true;
  if (entry.prevGap == null) return true; // topo da página
  // Título curto na linha seguinte também é evidência ("CAPÍTULO UM" sozinho).
  if (!chapter.title && line.text.length <= 40 && entry.nextGap != null && entry.nextGap > line.size * 1.5) {
    return true;
  }
  return false;
}

// Linha seguinte ao padrão de capítulo que é o nome do capítulo: curta, sem
// cara de frase, com algum destaque (maior, negrito, outra fonte, centrada).
function isChapterTitleLine(entry, ctx) {
  const { line } = entry;
  const text = line.text;
  if (text.length > 90 || text.split(/\s+/).length > 14) return false;
  if (looksLikeSentence(text) || /^[—–-]\s/.test(text)) return false;
  if (chapterMatch(text)) return false;
  const ratio = line.size / ctx.bodySize;
  if (ratio >= 1.08 || line.bold) return true;
  if (isCentered(entry, ctx) && ratio >= 0.98) return true;
  if (line.font && ctx.bodyFont && line.font !== ctx.bodyFont && ratio >= 1.0) return true;
  if (isCapsText(text) && ratio >= 0.98 && !/[.!?…]$/.test(text)) return true;
  return false;
}

function headingLevel(entry, ctx) {
  const { line } = entry;
  const { bodySize, bodyFont } = ctx;
  const ratio = line.size / bodySize;
  const text = line.text;
  const words = text.split(/\s+/).filter(Boolean).length;
  const dialogue = /^[—–-]\s/.test(text);
  const exclaims = /[!?]["'”’)\]]?$/.test(text.trim());

  if (text.length > 140 || words > 18) return 0;
  if (looksLikeSentence(text)) return 0;
  // Diálogo em caixa alta ("— MOTOCICLETAS NÃO VOAM!") é corpo, não capítulo.
  if (dialogue) return 0;

  if (ratio >= 1.15) {
    if (exclaims && ratio < 1.3) return 0;
    if (ratio >= 1.55) return 1;
    if (ratio >= 1.28) return 2;
    return 3;
  }
  // Caixa alta no tamanho do corpo só é título com evidência extra
  // (negrito, outra fonte, centrada, isolada por vãos ou um pouco maior).
  if (ratio >= 0.95 && text.length <= 70 && words <= 10 && isCapsText(text)) {
    if (exclaims) return 0;
    const evidence =
      line.bold ||
      (line.font && bodyFont && line.font !== bodyFont) ||
      isCentered(entry, ctx) ||
      isIsolated(entry) ||
      ratio >= 1.06;
    if (evidence) return 2;
    return 0;
  }
  // Subtítulo em outra fonte (itálico/negrito de exibição) um pouco maior que
  // o corpo: "Uma palavra de moedeiro", "1. O dissimulado". Sem pontuação
  // final de frase e isolado por vãos, para não pegar citação/epígrafe.
  if (
    ratio >= 1.02 &&
    text.length <= 85 &&
    words <= 12 &&
    line.font && bodyFont && line.font !== bodyFont &&
    !/[.,;:!?]["'”’)\]]?$/.test(text.trim()) &&
    (isIsolated(entry) || entry.prevGap == null || /^\d{1,2}[.)]\s/.test(text))
  ) {
    return 3;
  }
  // Seção numerada na fonte do corpo, isolada: "3. Resultados".
  if (
    ratio >= 0.98 &&
    text.length <= 70 &&
    words <= 10 &&
    /^\d{1,2}[.)]\s+\p{Lu}/u.test(text) &&
    !/[.!?…]$/.test(text.trim()) &&
    isIsolated(entry)
  ) {
    return 3;
  }
  return 0;
}

function cleanParagraph(text) {
  return text
    .replace(/\s+/g, ' ')
    // Hífen de quebra de linha que sobrou na junção: "dis- cutida" e também
    // "pra - ta" (espaço antes do hífen, comum em PDF justificado).
    // Só com continuação minúscula, para não tocar em composto nem travessão.
    .replace(/([\p{L}])\s*[-\u2010\u2011]\s+(\p{Ll})/gu, '$1$2')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

// Sequência de capítulos coerente: duplicata exata (número + título) e
// capítulo fraco fora de ordem (menção que escapou) voltam a ser parágrafo.
// Capítulo forte fora de ordem fica: pode ser reinício de numeração por parte.
function filterChapterSequence(blocks) {
  const seen = new Set();
  let lastNum = 0;
  for (const block of blocks) {
    const chapter = block._chapter;
    if (!chapter || !/^h[1-3]$/.test(block.type)) continue;
    if (chapter.group === 'parte') {
      lastNum = 0;
      continue;
    }
    if (chapter.group !== 'capitulo') continue;
    const key = `${chapter.num}|${normalizeForMatch(block.text)}`;
    const duplicate = seen.has(key);
    const outOfOrder = chapter.num <= lastNum && !(chapter.num === 1 && lastNum > 3);
    if (duplicate || (outOfOrder && block._weak)) {
      block.type = 'p';
      block._chapter = null;
      continue;
    }
    seen.add(key);
    if (chapter.num > lastNum) lastNum = chapter.num;
    else if (chapter.num === 1) lastNum = 1;
  }
  return blocks;
}

// Com capítulos h1 no livro, front/back matter em h2/h3 sobe para h1,
// para o índice e a divisão do EPUB tratarem tudo no mesmo nível.
function promoteMatterHeadings(blocks) {
  const hasChapterH1 = blocks.some((b) => b.type === 'h1' && b._chapter?.group === 'capitulo');
  if (!hasChapterH1) return;
  for (const block of blocks) {
    if ((block.type === 'h2' || block.type === 'h3') && MATTER_TITLE.test(block.text)) {
      block.type = 'h1';
    }
  }
}

// ---------------------------------------------------------------------------
// 7. Índice (toc): outline do PDF quando plausível, senão heurística
// ---------------------------------------------------------------------------

function normalizeForMatch(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const OUTLINE_JUNK = /^(capa|contracapa|cover|back cover|conte[úu]do|sum[áa]rio|[íi]ndice|contents|table of contents|folha de rosto|title page|p[áa]gina de t[íi]tulo)$/i;

function buildToc({ blocks, outline, info }) {
  const heuristic = [];
  const metaTitle = normalizeForMatch(cleanMetaTitle(info?.Title));
  blocks.forEach((block, index) => {
    if (!/^h[1-3]$/.test(block.type)) return;
    // O título do livro na página de rosto não é capítulo do índice.
    if (index <= 2 && metaTitle && normalizeForMatch(block.text) === metaTitle) return;
    heuristic.push({
      block: index,
      text: block._tocText || block.text,
      level: Number(block.type[1]),
      page: block.page,
      chapter: Boolean(block._chapter),
    });
  });

  const fromOutline = outlineToc({ blocks, outline });
  let toc;
  if (fromOutline) {
    // Outline manda; capítulos detectados por padrão que o outline não cobre
    // (ex.: outline só com as partes) entram no índice mesmo assim.
    const covered = new Set(fromOutline.map((e) => e.block));
    toc = [
      ...fromOutline,
      ...heuristic.filter((e) => e.chapter && !covered.has(e.block)),
    ].sort((a, b) => a.block - b.block);
  } else {
    toc = heuristic;
  }

  // Sem duplicata consecutiva e com níveis começando em 1.
  toc = toc.filter((entry, i) => {
    const prevEntry = toc[i - 1];
    return !prevEntry || prevEntry.block !== entry.block ||
      normalizeForMatch(prevEntry.text) !== normalizeForMatch(entry.text);
  });
  if (toc.length) {
    const minLevel = Math.min(...toc.map((e) => e.level));
    if (minLevel > 1) toc.forEach((e) => { e.level -= minLevel - 1; });
    toc.forEach((e) => { e.level = Math.max(1, Math.min(3, e.level)); delete e.chapter; });
  }
  return toc;
}

// Casa cada entrada do outline com um bloco da página de destino.
// Devolve null se o outline não for plausível (poucas entradas, destinos
// que não casam com texto nenhum, títulos só números etc.).
function outlineToc({ blocks, outline }) {
  const entries = (outline || []).filter(
    (e) => e.title.length >= 2 && !OUTLINE_JUNK.test(e.title.trim()),
  );
  if (entries.length < 2) return null;
  const numericTitles = entries.filter((e) => /^[\d\s.:-]+$/.test(e.title)).length;
  if (numericTitles > entries.length / 2) return null;

  const matched = [];
  for (const entry of entries) {
    const target = normalizeForMatch(entry.title);
    const onPage = blocks
      .map((block, index) => ({ block, index }))
      .filter(({ block }) => block.page === entry.page);
    if (!onPage.length) continue;

    const score = ({ block }) => {
      const text = normalizeForMatch(block._tocText || block.text);
      let s = 0;
      if (text === target) s += 100;
      else if (text.startsWith(target) || target.startsWith(text)) s += 70;
      else if (text.includes(target) || target.includes(text)) s += 40;
      if (/^h[1-3]$/.test(block.type)) s += 30;
      if (block._chapter) s += 20;
      if (block.type === 'label' && chapterMatch(block.text)) s += 10;
      if (block.type === 'p' && block.text.length > 90) s -= 50;
      return s;
    };
    const best = onPage
      .map((candidate) => ({ ...candidate, score: score(candidate) }))
      .sort((a, b) => b.score - a.score || a.index - b.index)[0];

    let { block, index } = best;
    if (best.score < 40) {
      // Sem casamento de texto: aceita o primeiro título da página, se houver.
      const firstHeading = onPage.find(({ block: b }) => /^h[1-3]$/.test(b.type));
      if (!firstHeading) continue;
      ({ block, index } = firstHeading);
    }
    // Rótulo de capítulo ("CAPÍTULO 1") aponta para o título seguinte.
    if (block.type === 'label' && blocks[index + 1] && /^h[1-3]$/.test(blocks[index + 1].type)) {
      index += 1;
      block = blocks[index];
    }
    if (matched.some((e) => e.block === index)) continue;

    // Promove o bloco casado a título no nível do outline.
    const level = Math.max(1, Math.min(3, entry.level || 1));
    if (block.type === 'p' || block.type === 'label') {
      if (block.text.length > 140) continue;
      block.type = `h${level}`;
    } else if (/^h[1-3]$/.test(block.type)) {
      block.type = `h${level}`;
    }
    // Texto do índice: o mais informativo entre outline e bloco
    // ("Capítulo Um" no outline x "Capítulo Um — O menino..." no bloco).
    const blockText = block._tocText || block.text;
    const text =
      normalizeForMatch(blockText).startsWith(normalizeForMatch(entry.title)) &&
      blockText.length > entry.title.length
        ? blockText
        : entry.title;
    matched.push({ block: index, text, level, page: entry.page, chapter: Boolean(block._chapter) });
  }

  if (matched.length < 2) return null;
  if (matched.length < Math.ceil(entries.length * 0.5)) return null;
  const distinctPages = new Set(matched.map((e) => e.page)).size;
  if (distinctPages < 2 && matched.length > 2) return null;
  return matched.sort((a, b) => a.block - b.block);
}

// ---------------------------------------------------------------------------
// 8. Metadados, título e estatísticas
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
// 9. Utilidades estatísticas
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

function dominantValue(pairs) {
  const counts = new Map();
  for (const [value, weight] of pairs) {
    if (!value) continue;
    counts.set(value, (counts.get(value) || 0) + weight);
  }
  let best = '';
  let bestWeight = -1;
  for (const [value, weight] of counts) {
    if (weight > bestWeight) { best = value; bestWeight = weight; }
  }
  return best;
}

export const _internals = { buildLines, stripRunningElements, chapterMatch, markContentsPages };
