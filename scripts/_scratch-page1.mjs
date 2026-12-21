import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readFile } from 'node:fs/promises';

const file = process.argv[2] || 'C:/Users/Bruno Andrade/Downloads/Stephen King - It, a coisa.pdf';
const buf = await readFile(file);
const pdf = await getDocument({ data: new Uint8Array(buf), verbosity: 0, isEvalSupported: false }).promise;
const names = Object.fromEntries(Object.entries(OPS).map(([k, v]) => [v, k]));
for (let p = 1; p <= 4; p++) {
  const page = await pdf.getPage(p);
  const vp = page.getViewport({ scale: 1 });
  const ops = await page.getOperatorList();
  console.log(`\npage ${p}: ${vp.width}x${vp.height} rot=${page.rotate}`);
  ops.fnArray.forEach((fn, i) => {
    const name = names[fn] || fn;
    if (/paintImage|paintJpeg|transform|constructPath|paintForm|setFill/.test(name)) {
      console.log(' ', name, JSON.stringify(ops.argsArray[i]));
    }
  });
}
await pdf.loadingTask.destroy();
