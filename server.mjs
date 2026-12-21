import express from 'express';
import multer from 'multer';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractDocument } from './lib/extract.mjs';
import { buildEpub } from './lib/epub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data', 'docs');
const PORT = Number(process.env.PORT) || 4173;
const MAX_UPLOAD_MB = 80;

// A pasta de dados é opcional: em ambientes somente leitura (ex.: função
// serverless) o servidor continua de pé; só não guarda cópias no disco.
// O navegador guarda os livros no IndexedDB de qualquer forma.
let canPersistDocs = true;
try {
  await mkdir(DATA_DIR, { recursive: true });
} catch (err) {
  canPersistDocs = false;
  console.warn('[dados] pasta de documentos indisponível:', err?.code || err?.message);
}

// Identificador da versão dos arquivos do cliente. Muda quando o servidor é
// reiniciado com arquivos novos, e o app aberto oferece recarregar a página.
const BUILD = await computeBuild();
async function computeBuild() {
  const hash = createHash('sha1');
  for (const name of [
    'index.html',
    'styles.css',
    'app.js',
    'cover.js',
    'db.js',
    'extract.js',
    'extract-core.js',
    'epub.js',
    'vendor/fflate.mjs',
  ]) {
    try {
      const info = await stat(path.join(PUBLIC_DIR, name));
      hash.update(`${name}:${Math.round(info.mtimeMs)}:${info.size}|`);
    } catch {
      hash.update(`${name}:missing|`);
    }
  }
  return hash.digest('hex').slice(0, 12);
}

const app = express();
app.disable('x-powered-by');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
});

// O DevTools do Chrome pede este arquivo ao anexar; responder 204 evita 404 no console.
app.get('/.well-known/appspecific/com.chrome.devtools.json', (_req, res) => {
  res.status(204).end();
});

// Arquivos do app sempre revalidados: um F5 nunca fica com JS/CSS velho em cache.
// Inclui o PDF.js do navegador em public/vendor/pdfjs (cópia do pacote instalado;
// nada vem de CDN) e o fflate usado para gerar EPUB no navegador.
app.use(
  express.static(PUBLIC_DIR, {
    extensions: ['html'],
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Reflow-Build', BUILD);
    },
  }),
);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, build: BUILD });
});

app.post('/api/convert', (req, res, next) => {
  upload.single('pdf')(req, res, (err) => {
    if (err) {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? `O arquivo passa de ${MAX_UPLOAD_MB} MB.`
          : 'Não foi possível receber o arquivo.';
      return res.status(400).json({ error: message });
    }
    handleConvert(req, res).catch(next);
  });
});

async function handleConvert(req, res) {
  const file = req.file;
  if (!file || !file.buffer?.length) {
    return res.status(400).json({ error: 'Envie um arquivo PDF.' });
  }
  if (!looksLikePdf(file.buffer)) {
    return res.status(400).json({ error: 'O arquivo enviado não parece ser um PDF.' });
  }

  let doc;
  try {
    doc = await extractDocument(file.buffer, { filename: decodeName(file.originalname) });
  } catch (err) {
    if (err?.code === 'NO_TEXT' || err?.code === 'PASSWORD' || err?.code === 'INVALID_PDF') {
      return res.status(422).json({ error: friendlyError(err.code) });
    }
    console.error('[convert] falha ao extrair:', err);
    return res.status(500).json({ error: 'Algo deu errado ao ler este PDF. Tente novamente com outro arquivo.' });
  }

  if (doc.stats.chars < 200) {
    return res.status(422).json({
      error:
        'Quase não há texto neste PDF — ele parece ser escaneado (só imagens). Para esse caso seria preciso OCR, que ainda não está incluído.',
    });
  }

  const id = randomUUID();
  doc.id = id;
  doc.createdAt = new Date().toISOString();
  doc.filename = decodeName(file.originalname || '');
  if (canPersistDocs) {
    try {
      await writeFile(path.join(DATA_DIR, `${id}.json`), JSON.stringify(doc), 'utf8');
    } catch (err) {
      console.warn('[convert] não foi possível guardar o documento no servidor:', err?.code || err?.message);
    }
  }

  res.json(doc);
}

app.get('/api/doc/:id', async (req, res, next) => {
  try {
    const doc = await loadDoc(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Documento não encontrado. Ele pode ter sido removido.' });
    res.json(doc);
  } catch (err) {
    next(err);
  }
});

app.get('/api/doc/:id/epub', async (req, res, next) => {
  try {
    const doc = await loadDoc(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Documento não encontrado.' });
    sendEpub(res, doc);
  } catch (err) {
    next(err);
  }
});

// Gera o EPUB a partir do documento guardado no navegador (IndexedDB).
// Assim o download continua funcionando mesmo se o servidor não tiver mais o JSON.
app.post('/api/epub', express.json({ limit: '25mb' }), (req, res, next) => {
  try {
    const doc = req.body?.doc ?? req.body;
    if (!doc || !Array.isArray(doc.blocks) || !doc.blocks.length) {
      return res.status(400).json({ error: 'Documento inválido para gerar o EPUB.' });
    }
    sendEpub(res, doc);
  } catch (err) {
    next(err);
  }
});

function sendEpub(res, doc) {
  const epub = buildEpub(doc);
  const base = slugify(doc.title || 'livro');
  res.setHeader('Content-Type', 'application/epub+zip');
  res.setHeader('Content-Length', String(epub.length));
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${base}.epub"; filename*=UTF-8''${encodeURIComponent(base)}.epub`,
  );
  res.end(epub);
}

// Conteúdo do EPUB para conferência rápida no navegador (opcional):
// /api/doc/:id/epub/contents
app.get('/api/doc/:id/epub/contents', async (req, res, next) => {
  try {
    const doc = await loadDoc(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Documento não encontrado.' });
    res.json({ chapters: countChapters(doc), blocks: doc.blocks.length, title: doc.title });
  } catch (err) {
    next(err);
  }
});

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Rota não encontrada.' });
});

app.use((err, _req, res, _next) => {
  console.error('[erro]', err);
  if (res.headersSent) return res.end();
  res.status(500).json({ error: 'Erro inesperado no servidor.' });
});

// ---------------------------------------------------------------------------
// Auxiliares
// ---------------------------------------------------------------------------

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadDoc(id) {
  if (!ID_RE.test(id || '')) return null;
  try {
    const raw = await readFile(path.join(DATA_DIR, `${id}.json`), 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'EROFS' || err?.code === 'EACCES') return null;
    throw err;
  }
}

function looksLikePdf(buffer) {
  const head = buffer.subarray(0, 1024);
  return head.includes(Buffer.from('%PDF-'));
}

function decodeName(name) {
  if (!name) return '';
  try {
    const converted = Buffer.from(name, 'latin1').toString('utf8');
    return converted.includes('\uFFFD') ? name : converted;
  } catch {
    return name;
  }
}

function friendlyError(code) {
  if (code === 'PASSWORD') {
    return 'Este PDF está protegido por senha. Remova a proteção e tente de novo.';
  }
  if (code === 'NO_TEXT') {
    return 'Este PDF não tem texto selecionável — parece ser digitalizado (só imagens). Para esse caso seria preciso OCR, que ainda não está incluído.';
  }
  return 'Não foi possível abrir o arquivo. Ele pode estar corrompido ou não ser um PDF de verdade.';
}

function slugify(text) {
  const base = String(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return base || 'livro';
}

function countChapters(doc) {
  const h1 = doc.blocks.filter((b) => b.type === 'h1').length;
  const h2 = doc.blocks.filter((b) => b.type === 'h2').length;
  return Math.max(1, h1 || h2 || 1);
}

const server = app.listen(PORT, () => {
  console.log(`Reflow rodando em http://localhost:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
