import { extractDocument } from '../lib/extract.mjs';
import { readFile } from 'node:fs/promises';
const buf = await readFile(process.argv[2] || 'public/exemplo.pdf');
const doc = await extractDocument(buf, { filename: 'exemplo.pdf' });
console.log('title:', doc.title);
console.log('author:', doc.author);
console.log('pages:', doc.pageCount, 'stats:', doc.stats);
for (const b of doc.blocks) console.log(`\n[${b.type}${b.id ? ' #' + b.id : ''}] ${b.text}`);
console.log('\nTOC:', doc.toc);
