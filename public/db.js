// Reflow — armazenamento local no navegador (IndexedDB)
//
// Banco "reflow", versão 2:
//   books       → { id, addedAt, updatedAt, cover: Blob|null, doc: { ...blocos, toc, metadados } }
//   progress    → { id, ratio, page, totalPages, updatedAt }
//   paginations → { id, layouts: { [assinaturaDoLayout]: { pages, headings, at } } }
//                 (paginação já medida por layout: reabrir e trocar fonte fica instantâneo)
//
// Se o IndexedDB não estiver disponível (ex.: algumas janelas privadas),
// tudo continua funcionando em memória durante a sessão.

const DB_NAME = 'reflow';
const DB_VERSION = 2;
const BOOKS = 'books';
const PROGRESS = 'progress';
const PAGINATIONS = 'paginations';

let dbPromise = null;
let memory = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB indisponível'));
      return;
    }
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(BOOKS)) {
        database.createObjectStore(BOOKS, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(PROGRESS)) {
        database.createObjectStore(PROGRESS, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(PAGINATIONS)) {
        database.createObjectStore(PAGINATIONS, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      // Se outra aba abrir uma versão futura, não segure a conexão antiga.
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error || new Error('Falha ao abrir o banco local.'));
    request.onblocked = () => reject(new Error('O banco local está aberto em outra aba.'));
  });
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

/** Devolve a conexão ou null quando o IndexedDB não está disponível (usa memória). */
async function getDb() {
  try {
    return await openDb();
  } catch (err) {
    console.warn('[db] IndexedDB indisponível, usando memória:', err?.message || err);
    return null;
  }
}

function mem() {
  if (!memory) memory = { books: new Map(), progress: new Map(), paginations: new Map() };
  return memory;
}

function requestDone(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Falha ao ler o banco local.'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Falha ao gravar no banco local.'));
    tx.onabort = () => reject(tx.error || new Error('Gravação cancelada no banco local.'));
  });
}

// ---------------------------------------------------------------------------
// Livros
// ---------------------------------------------------------------------------

export async function listBooks() {
  const database = await getDb();
  if (!database) return Array.from(mem().books.values());
  const tx = database.transaction(BOOKS, 'readonly');
  const request = tx.objectStore(BOOKS).getAll();
  const [rows] = await Promise.all([requestDone(request), txDone(tx)]);
  return Array.isArray(rows) ? rows : [];
}

export async function getBook(id) {
  if (!id) return null;
  const database = await getDb();
  if (!database) return mem().books.get(id) || null;
  const tx = database.transaction(BOOKS, 'readonly');
  const request = tx.objectStore(BOOKS).get(id);
  const [row] = await Promise.all([requestDone(request), txDone(tx)]);
  return row || null;
}

export async function putBook(book) {
  if (!book || !book.id) throw new Error('Livro inválido.');
  const record = { ...book, updatedAt: book.updatedAt || Date.now() };
  const database = await getDb();
  if (!database) {
    mem().books.set(record.id, record);
    return record;
  }
  const tx = database.transaction(BOOKS, 'readwrite');
  const request = tx.objectStore(BOOKS).put(record);
  await Promise.all([requestDone(request), txDone(tx)]);
  return record;
}

export async function deleteBook(id) {
  if (!id) return;
  const database = await getDb();
  if (!database) {
    mem().books.delete(id);
    mem().progress.delete(id);
    mem().paginations.delete(id);
    return;
  }
  const tx = database.transaction([BOOKS, PROGRESS, PAGINATIONS], 'readwrite');
  tx.objectStore(BOOKS).delete(id);
  tx.objectStore(PROGRESS).delete(id);
  tx.objectStore(PAGINATIONS).delete(id);
  await txDone(tx);
}

export async function clearBooks() {
  const database = await getDb();
  if (!database) {
    mem().books.clear();
    mem().progress.clear();
    mem().paginations.clear();
    return;
  }
  const tx = database.transaction([BOOKS, PROGRESS, PAGINATIONS], 'readwrite');
  tx.objectStore(BOOKS).clear();
  tx.objectStore(PROGRESS).clear();
  tx.objectStore(PAGINATIONS).clear();
  await txDone(tx);
}

// ---------------------------------------------------------------------------
// Progresso de leitura
// ---------------------------------------------------------------------------

/** Mapa { [id]: { ratio, page, totalPages, updatedAt } }. */
export async function getAllProgress() {
  const database = await getDb();
  if (!database) return Object.fromEntries(Array.from(mem().progress.entries()).map(([k, v]) => [k, { ...v }]));
  const tx = database.transaction(PROGRESS, 'readonly');
  const request = tx.objectStore(PROGRESS).getAll();
  const [rows] = await Promise.all([requestDone(request), txDone(tx)]);
  const map = {};
  for (const row of rows || []) {
    if (row && row.id) map[row.id] = row;
  }
  return map;
}

export async function getProgress(id) {
  if (!id) return null;
  const database = await getDb();
  if (!database) return mem().progress.get(id) || null;
  const tx = database.transaction(PROGRESS, 'readonly');
  const request = tx.objectStore(PROGRESS).get(id);
  const [row] = await Promise.all([requestDone(request), txDone(tx)]);
  return row || null;
}

export async function putProgress(entry) {
  if (!entry || !entry.id) return;
  const record = { ...entry, updatedAt: entry.updatedAt || Date.now() };
  const database = await getDb();
  if (!database) {
    mem().progress.set(record.id, record);
    return;
  }
  const tx = database.transaction(PROGRESS, 'readwrite');
  const request = tx.objectStore(PROGRESS).put(record);
  await Promise.all([requestDone(request), txDone(tx)]);
}

// ---------------------------------------------------------------------------
// Paginação medida (por livro e por layout: fonte, entrelinha, tamanho da tela)
// ---------------------------------------------------------------------------

/** Devolve o mapa { [assinatura]: { pages: number[], headings: [{ id, text, local }][], at } } do livro. */
export async function getPagination(id) {
  if (!id) return null;
  const database = await getDb();
  if (!database) return mem().paginations.get(id) || null;
  const tx = database.transaction(PAGINATIONS, 'readonly');
  const request = tx.objectStore(PAGINATIONS).get(id);
  const [row] = await Promise.all([requestDone(request), txDone(tx)]);
  return row && row.layouts ? row.layouts : null;
}

export async function putPagination(id, layouts) {
  if (!id || !layouts) return;
  const database = await getDb();
  if (!database) {
    mem().paginations.set(id, layouts);
    return;
  }
  const tx = database.transaction(PAGINATIONS, 'readwrite');
  const request = tx.objectStore(PAGINATIONS).put({ id, layouts });
  await Promise.all([requestDone(request), txDone(tx)]);
}
