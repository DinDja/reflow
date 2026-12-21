import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readFile } from 'node:fs/promises';

for (const file of [
  'C:/Users/Bruno Andrade/Downloads/Stephen King - It, a coisa.pdf',
  'C:/Users/Bruno Andrade/Downloads/It_-A-coisa-Stephen-King.pdf',
]) {
  const buf = await readFile(file);
  const pdf = await getDocument({ data: new Uint8Array(buf), verbosity: 0, isEvalSupported: false }).promise;
  const page = await pdf.getPage(1);
  const vp = page.getViewport({ scale: 1 });
  const text = await page.getTextContent();
  const ops = await page.getOperatorList();
  const names = Object.fromEntries(
    Object.entries((await import('pdfjs-dist/legacy/build/pdf.mjs')).OPS).map(([k, v]) => [v, k]),
  );
  const counts = {};
  for (const fn of ops.fnArray) counts[names[fn] || fn] = (counts[names[fn] || fn] || 0) + 1;
  console.log('\n==', file.split('/').pop(), buf.length, 'bytes, pages:', pdf.numPages);
  console.log('meta:', JSON.stringify((await pdf.getMetadata()).info));
  for (let p = 1; p <= 3; p++) {
    const pg = await pdf.getPage(p);
    const v = pg.getViewport({ scale: 1 });
    const t = await pg.getTextContent();
    console.log(`page ${p}: ${v.width.toFixed(1)}x${v.height.toFixed(1)} rot=${pg.rotate} items=${t.items.length} text=${JSON.stringify(t.items.slice(0, 5).map((i) => i.str).join(' ').slice(0, 80))}`);
  }
  console.log('page1 ops:', JSON.stringify(counts));
  await pdf.destroy();
}
