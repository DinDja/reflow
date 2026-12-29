// Validação (Frente 3) — validador estrutural de EPUB, sem dependências
// (parser ZIP e XML próprios, só node:zlib), para rodar mesmo sem
// node_modules. Não substitui o epubcheck; cobre o que quebra leitor:
//
//   - ZIP válido, CRC de cada arquivo confere;
//   - mimetype é o primeiro arquivo, stored (sem compressão), sem extra
//     field, com o conteúdo exato "application/epub+zip";
//   - META-INF/container.xml bem-formado e apontando para um OPF existente;
//   - OPF bem-formado; metadados título/autor (e identifier/language);
//   - manifest: ids únicos e todos os hrefs existem no ZIP;
//   - spine: idrefs existem no manifest e a spine não é vazia;
//   - nav (EPUB 3, properties="nav"): bem-formado e toda âncora
//     (arquivo#id) resolve para arquivo e id existentes;
//   - toc.ncx: bem-formado, playOrder únicos e crescentes na ordem do
//     documento, âncoras resolvem;
//   - todo XHTML do manifest bem-formado (XML) e sem ids duplicados.
//
// Uso:
//   node scripts/validacao-epub.mjs livro.epub [outro.epub ...]
// Saída: uma linha PASS/FAIL (ou WARN) por checagem, resumo no fim.
// Exit code 0 se tudo passou, 1 se houve FAIL, 2 em erro de uso/leitura.

import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import path from 'node:path';

// ---------------------------------------------------------------- ZIP ------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Lê o diretório central e devolve as entradas na ordem em que aparecem no
// arquivo (ordenadas pelo offset do header local), com os dados extraídos.
function readZip(buf) {
  // End of central directory: assinatura 0x06054b50, procurada do fim.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65536; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('assinatura de fim de diretório central (EOCD) não encontrada');
  const total = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < total; n += 1) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`diretório central corrompido na entrada ${n} (offset ${offset})`);
    }
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    entries.push({ name, method, crc, compressedSize, size, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  for (const entry of entries) {
    const o = entry.localOffset;
    if (buf.readUInt32LE(o) !== 0x04034b50) {
      throw new Error(`header local inválido para "${entry.name}" (offset ${o})`);
    }
    const localNameLen = buf.readUInt16LE(o + 26);
    const localExtraLen = buf.readUInt16LE(o + 28);
    entry.localExtraLen = localExtraLen;
    const dataStart = o + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);
    if (entry.method === 0) entry.data = Buffer.from(compressed);
    else if (entry.method === 8) entry.data = inflateRawSync(compressed);
    else throw new Error(`método de compressão não suportado (${entry.method}) em "${entry.name}"`);
  }
  entries.sort((a, b) => a.localOffset - b.localOffset);
  return entries;
}

// ---------------------------------------------------------------- XML ------
// Parser mínimo de bem-formação + árvore leve. Trata declaração XML,
// DOCTYPE (com subconjunto interno), comentários, CDATA, instruções de
// processamento, atributos com aspas e referências de entidade/numéricas.
// Nomes guardam o prefixo; as buscas usam o nome local.
function parseXml(source, label) {
  let i = 0;
  const n = source.length;
  const stack = [];
  let root = null;

  const fail = (msg) => {
    const line = source.slice(0, i).split('\n').length;
    throw new Error(`${label}: linha ${line}: ${msg}`);
  };
  const checkEntities = (text, where) => {
    for (let j = text.indexOf('&'); j >= 0; j = text.indexOf('&', j + 1)) {
      const m = /^&(amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);/.exec(text.slice(j));
      if (!m) fail(`referência de entidade inválida em ${where}: "${text.slice(j, j + 12)}..."`);
      j += m[0].length - 1;
    }
  };

  while (i < n) {
    if (source[i] !== '<') {
      const next = source.indexOf('<', i);
      const text = source.slice(i, next < 0 ? n : next);
      checkEntities(text, 'texto');
      if (stack.length === 0) {
        if (text.trim() !== '') fail('texto fora do elemento raiz');
      } else {
        stack[stack.length - 1].text += text;
      }
      i = next < 0 ? n : next;
      continue;
    }
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end < 0) fail('comentário não fechado');
      i = end + 3;
    } else if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      if (end < 0) fail('CDATA não fechado');
      if (stack.length === 0) fail('CDATA fora do elemento raiz');
      stack[stack.length - 1].text += source.slice(i + 9, end);
      i = end + 3;
    } else if (source.startsWith('<?', i)) {
      const end = source.indexOf('?>', i + 2);
      if (end < 0) fail('instrução de processamento não fechada');
      i = end + 2;
    } else if (source.startsWith('<!DOCTYPE', i)) {
      // Pula até o '>' que fecha, respeitando o subconjunto interno [ ... ].
      let j = i + 9;
      let depth = 0;
      while (j < n) {
        if (source[j] === '[') depth += 1;
        else if (source[j] === ']') depth -= 1;
        else if (source[j] === '>' && depth === 0) break;
        j += 1;
      }
      if (j >= n) fail('DOCTYPE não fechado');
      i = j + 1;
    } else if (source.startsWith('</', i)) {
      const m = /^<\/([^\s>]+)\s*>/.exec(source.slice(i));
      if (!m) fail('tag de fechamento malformada');
      const open = stack.pop();
      if (!open) fail(`fechamento </${m[1]}> sem abertura correspondente`);
      if (open.name !== m[1]) fail(`fechamento </${m[1]}> não casa com <${open.name}> aberto antes`);
      i += m[0].length;
    } else {
      const m = /^<([^\s/>]+)/.exec(source.slice(i));
      if (!m) fail('tag de abertura malformada');
      const node = { name: m[1], attrs: {}, children: [], text: '' };
      let j = i + m[0].length;
      let selfClosing = false;
      for (;;) {
        while (j < n && /\s/.test(source[j])) j += 1;
        if (source.startsWith('/>', j)) { selfClosing = true; j += 2; break; }
        if (source[j] === '>') { j += 1; break; }
        const am = /^([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/.exec(source.slice(j));
        if (!am) { i = j; fail(`atributo malformado em <${node.name}>`); }
        const value = am[3] !== undefined ? am[3] : am[4];
        if (value.includes('<')) { i = j; fail(`"<" cru no valor do atributo ${am[1]}`); }
        checkEntities(value, `atributo ${am[1]}`);
        if (node.attrs[am[1]] !== undefined) { i = j; fail(`atributo duplicado ${am[1]} em <${node.name}>`); }
        node.attrs[am[1]] = value;
        j += am[0].length;
      }
      if (stack.length === 0) {
        if (root) fail('mais de um elemento raiz');
        root = node;
      } else {
        stack[stack.length - 1].children.push(node);
      }
      if (!selfClosing) stack.push(node);
      i = j;
    }
  }
  if (stack.length > 0) fail(`elemento <${stack[stack.length - 1].name}> não fechado`);
  if (!root) fail('nenhum elemento raiz');
  return root;
}

const localName = (name) => name.split(':').pop();
function findAll(node, name, out = []) {
  if (localName(node.name) === name) out.push(node);
  for (const child of node.children) findAll(child, name, out);
  return out;
}
function textOf(node) {
  return node.text + node.children.map(textOf).join('');
}
const decodeEntities = (s) => s
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#([0-9]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&');

// ------------------------------------------------------------- checagens ---
function validateEpub(buf, label) {
  const results = [];
  const pass = (name, detail = '') => results.push({ status: 'PASS', name, detail });
  const fail = (name, detail = '') => results.push({ status: 'FAIL', name, detail });
  const warn = (name, detail = '') => results.push({ status: 'WARN', name, detail });

  let entries;
  try {
    entries = readZip(buf);
    pass('zip válido', `${entries.length} arquivos`);
  } catch (err) {
    fail('zip válido', err.message);
    return results;
  }
  const byName = new Map(entries.map((e) => [e.name, e]));

  const badCrc = entries.filter((e) => crc32(e.data) !== e.crc || e.data.length !== e.size);
  if (badCrc.length === 0) pass('CRC/tamanho de todos os arquivos');
  else fail('CRC/tamanho de todos os arquivos', badCrc.map((e) => e.name).join(', '));

  const first = entries[0];
  if (first && first.name === 'mimetype') pass('mimetype é o primeiro arquivo');
  else fail('mimetype é o primeiro arquivo', `primeiro é "${first ? first.name : '(nenhum)'}"`);

  const mime = byName.get('mimetype');
  if (!mime) {
    fail('mimetype stored, sem extra field, conteúdo exato', 'arquivo mimetype ausente');
  } else {
    const problems = [];
    if (mime.method !== 0) problems.push(`método ${mime.method} (devia ser 0/stored)`);
    if (mime.localExtraLen !== 0) problems.push(`extra field de ${mime.localExtraLen} bytes no header local`);
    if (mime.data.toString('utf8') !== 'application/epub+zip') {
      problems.push(`conteúdo "${mime.data.toString('utf8')}"`);
    }
    if (problems.length === 0) pass('mimetype stored, sem extra field, conteúdo exato');
    else fail('mimetype stored, sem extra field, conteúdo exato', problems.join('; '));
  }

  // container.xml -> OPF
  let opfPath = null;
  let opfRoot = null;
  const container = byName.get('META-INF/container.xml');
  if (!container) {
    fail('META-INF/container.xml existe e é bem-formado', 'ausente');
  } else {
    try {
      const root = parseXml(container.data.toString('utf8'), 'container.xml');
      pass('META-INF/container.xml existe e é bem-formado');
      const rootfiles = findAll(root, 'rootfile');
      const fullPath = rootfiles.length ? rootfiles[0].attrs['full-path'] : null;
      if (!fullPath) fail('container.xml aponta para um OPF existente', 'sem rootfile/full-path');
      else if (!byName.has(fullPath)) fail('container.xml aponta para um OPF existente', `"${fullPath}" não está no ZIP`);
      else { opfPath = fullPath; pass('container.xml aponta para um OPF existente', fullPath); }
    } catch (err) {
      fail('META-INF/container.xml existe e é bem-formado', err.message);
    }
  }
  if (!opfPath) return results;

  const opfDir = path.posix.dirname(opfPath) === '.' ? '' : path.posix.dirname(opfPath);
  const resolve = (fromDir, href) => {
    const [filePart] = href.split('#');
    if (filePart === '') return null; // âncora no próprio documento
    const decoded = decodeURIComponent(filePart);
    return path.posix.normalize(path.posix.join(fromDir, decoded));
  };

  try {
    opfRoot = parseXml(byName.get(opfPath).data.toString('utf8'), opfPath);
    pass('OPF bem-formado', opfPath);
  } catch (err) {
    fail('OPF bem-formado', err.message);
    return results;
  }

  // Metadados
  const metadata = findAll(opfRoot, 'metadata')[0];
  const metaText = (name) => {
    if (!metadata) return '';
    const el = findAll(metadata, name)[0];
    return el ? decodeEntities(textOf(el)).trim() : '';
  };
  const title = metaText('title');
  const creator = metaText('creator');
  if (title) pass('metadado dc:title presente', `"${title}"`);
  else fail('metadado dc:title presente', 'ausente ou vazio');
  if (creator) pass('metadado dc:creator (autor) presente', `"${creator}"`);
  else fail('metadado dc:creator (autor) presente', 'ausente ou vazio');
  if (metaText('identifier')) pass('metadado dc:identifier presente');
  else fail('metadado dc:identifier presente', 'ausente ou vazio');
  if (metaText('language')) pass('metadado dc:language presente', metaText('language'));
  else fail('metadado dc:language presente', 'ausente ou vazio');

  // Manifest
  const manifestItems = findAll(opfRoot, 'manifest').flatMap((m) => findAll(m, 'item'));
  const manifestById = new Map();
  const dupIds = [];
  for (const item of manifestItems) {
    const { id } = item.attrs;
    if (manifestById.has(id)) dupIds.push(id);
    manifestById.set(id, item);
  }
  if (manifestItems.length > 0 && dupIds.length === 0) {
    pass('manifest com ids únicos', `${manifestItems.length} itens`);
  } else {
    fail('manifest com ids únicos', manifestItems.length === 0 ? 'manifest vazio/ausente' : `duplicados: ${dupIds.join(', ')}`);
  }
  const missingFiles = [];
  for (const item of manifestItems) {
    const target = resolve(opfDir, item.attrs.href || '');
    if (!target || !byName.has(target)) missingFiles.push(`${item.attrs.id} -> ${item.attrs.href}`);
  }
  if (missingFiles.length === 0) pass('todos os hrefs do manifest existem no ZIP');
  else fail('todos os hrefs do manifest existem no ZIP', missingFiles.join('; '));

  // Spine
  const spine = findAll(opfRoot, 'spine')[0];
  const itemrefs = spine ? findAll(spine, 'itemref') : [];
  const badRefs = itemrefs.filter((r) => !manifestById.has(r.attrs.idref)).map((r) => r.attrs.idref);
  if (itemrefs.length > 0 && badRefs.length === 0) {
    pass('spine consistente com o manifest', `${itemrefs.length} itemrefs`);
  } else {
    fail('spine consistente com o manifest',
      itemrefs.length === 0 ? 'spine vazia/ausente' : `idrefs sem item: ${badRefs.join(', ')}`);
  }

  // XHTMLs: bem-formação, ids (para âncoras) e ids duplicados.
  const xhtmlItems = manifestItems.filter((it) => it.attrs['media-type'] === 'application/xhtml+xml');
  const idsByFile = new Map();
  const parsedByFile = new Map();
  for (const item of xhtmlItems) {
    const file = resolve(opfDir, item.attrs.href || '');
    if (!file || !byName.has(file)) continue; // já reportado no manifest
    try {
      const root = parseXml(byName.get(file).data.toString('utf8'), file);
      parsedByFile.set(file, root);
      const allIds = [];
      (function collect(node) {
        if (node.attrs.id) allIds.push(node.attrs.id);
        node.children.forEach(collect);
      })(root);
      const dup = allIds.filter((id, idx) => allIds.indexOf(id) !== idx);
      idsByFile.set(file, new Set(allIds));
      if (dup.length === 0) pass(`XHTML bem-formado: ${file}`);
      else fail(`XHTML bem-formado: ${file}`, `ids duplicados: ${[...new Set(dup)].join(', ')}`);
    } catch (err) {
      fail(`XHTML bem-formado: ${file}`, err.message);
    }
  }

  // Âncoras: href relativo a fromFile; externo (esquema:) é ignorado.
  const checkAnchors = (fromFile, hrefs, what) => {
    const broken = [];
    for (const rawHref of hrefs) {
      const href = decodeEntities(rawHref);
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
      const [filePart, fragment] = href.split('#');
      const target = filePart === ''
        ? fromFile
        : resolve(path.posix.dirname(fromFile) === '.' ? '' : path.posix.dirname(fromFile), href);
      if (!target || !byName.has(target)) {
        broken.push(`${href} (arquivo não existe)`);
      } else if (fragment) {
        const ids = idsByFile.get(target);
        if (!ids) broken.push(`${href} (destino não é XHTML parseável)`);
        else if (!ids.has(decodeURIComponent(fragment))) broken.push(`${href} (id não existe)`);
      }
    }
    if (broken.length === 0) pass(`${what}: âncoras resolvem`, `${hrefs.length} links`);
    else fail(`${what}: âncoras resolvem`, broken.slice(0, 8).join('; ') + (broken.length > 8 ? `; … +${broken.length - 8}` : ''));
  };

  // Nav (EPUB 3)
  const navItem = manifestItems.find((it) => (it.attrs.properties || '').split(/\s+/).includes('nav'));
  if (!navItem) {
    fail('nav.xhtml declarado (properties="nav")', 'nenhum item do manifest com properties="nav"');
  } else {
    const navFile = resolve(opfDir, navItem.attrs.href || '');
    pass('nav.xhtml declarado (properties="nav")', navFile || navItem.attrs.href);
    const navRoot = navFile ? parsedByFile.get(navFile) : null;
    if (navRoot) {
      const hrefs = findAll(navRoot, 'a').map((a) => a.attrs.href).filter(Boolean);
      checkAnchors(navFile, hrefs, 'nav');
    } else if (navFile && byName.has(navFile)) {
      fail('nav: âncoras resolvem', 'nav não parseou como XHTML (ver checagem de bem-formação)');
    }
  }

  // NCX
  const ncxItem = manifestItems.find((it) => it.attrs['media-type'] === 'application/x-dtbncx+xml')
    || (spine && spine.attrs.toc ? manifestById.get(spine.attrs.toc) : undefined);
  if (!ncxItem) {
    fail('toc.ncx declarado no manifest', 'nenhum item application/x-dtbncx+xml nem spine toc=');
  } else {
    const ncxFile = resolve(opfDir, ncxItem.attrs.href || '');
    pass('toc.ncx declarado no manifest', ncxFile || ncxItem.attrs.href);
    if (ncxFile && byName.has(ncxFile)) {
      try {
        const ncxRoot = parseXml(byName.get(ncxFile).data.toString('utf8'), ncxFile);
        pass('toc.ncx bem-formado');
        const navPoints = findAll(ncxRoot, 'navPoint');
        const orders = navPoints.map((p) => Number(p.attrs.playOrder));
        const increasing = orders.every((v, idx) => Number.isInteger(v) && (idx === 0 || v > orders[idx - 1]));
        if (navPoints.length > 0 && increasing) {
          pass('toc.ncx playOrder únicos e crescentes', `${navPoints.length} navPoints`);
        } else {
          fail('toc.ncx playOrder únicos e crescentes',
            navPoints.length === 0 ? 'sem navPoint' : `sequência: ${orders.join(', ')}`);
        }
        const srcs = findAll(ncxRoot, 'content').map((c) => c.attrs.src).filter(Boolean);
        checkAnchors(ncxFile, srcs, 'toc.ncx');
      } catch (err) {
        fail('toc.ncx bem-formado', err.message);
      }
    }
  }

  // Arquivos órfãos no ZIP (não declarados): só aviso.
  const declared = new Set(manifestItems.map((it) => resolve(opfDir, it.attrs.href || '')));
  declared.add('mimetype');
  declared.add('META-INF/container.xml');
  declared.add(opfPath);
  const orphans = entries.map((e) => e.name).filter((name) => !declared.has(name) && !name.endsWith('/'));
  if (orphans.length > 0) warn('arquivos no ZIP fora do manifest', orphans.join(', '));

  void label;
  return results;
}

// ------------------------------------------------------------------ main ---
const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('Uso: node scripts/validacao-epub.mjs livro.epub [outro.epub ...]');
  process.exit(2);
}

let anyFail = false;
for (const file of files) {
  console.log(`\n===== ${file} =====`);
  let buf;
  try {
    buf = await readFile(file);
  } catch (err) {
    console.error(`Não consegui ler o arquivo: ${err.message}`);
    process.exit(2);
  }
  const results = validateEpub(buf, file);
  for (const r of results) {
    console.log(`${r.status.padEnd(4)} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  const fails = results.filter((r) => r.status === 'FAIL').length;
  const warns = results.filter((r) => r.status === 'WARN').length;
  const passes = results.filter((r) => r.status === 'PASS').length;
  console.log(`Resumo: ${passes} PASS, ${fails} FAIL, ${warns} WARN`);
  if (fails > 0) anyFail = true;
}
process.exit(anyFail ? 1 : 0);
