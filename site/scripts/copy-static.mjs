#!/usr/bin/env node
/**
 * Kopierer repoets statiske mapper (data, billeder, slides …) ind i dist/,
 * så gamle URL'er som https://cederdorff.com/race/data/users.json virker som før.
 *
 * Spring over med SKIP_STATIC=1 (hurtigere lokale builds).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(SITE, '..');
const DIST = path.join(SITE, 'dist');
const FOLDERS = ['data', 'images', 'pdfs', 'reels', 'slides', 'videos'];

if (process.env.SKIP_STATIC) {
  console.log('SKIP_STATIC er sat: kopierer ikke statiske mapper.');
} else {
  for (const folder of FOLDERS) {
    const from = path.join(ROOT, folder);
    if (!(await fs.stat(from).catch(() => null))) continue;
    await fs.cp(from, path.join(DIST, folder), {
      recursive: true,
      filter: (src) => path.basename(src) !== '.DS_Store',
    });
    console.log(`Kopierede ${folder}/`);
  }
}
