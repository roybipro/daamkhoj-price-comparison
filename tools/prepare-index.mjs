/* node tools/prepare-index.mjs [--file=data/price-index.json]

   Builds the search database and home page shelves for the price list ahead of time, beside it as
   price-index.db (not committed). `npm run build` runs it, so a deploy does this slow work before
   the new server starts. Without the file the server builds the same thing itself, so a failure
   here is reported but never stops a deploy. */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { prepareIndex } from '../server/price-index.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: { file: { type: 'string', default: process.env.PRICE_INDEX_FILE || path.join(root, 'data', 'price-index.json') } }
});

try {
  const started = performance.now();
  const { size, shops } = await prepareIndex(values.file);
  console.log(`prepared the price list: ${size} prices from ${shops} shops in ${((performance.now() - started) / 1000).toFixed(1)}s`);
} catch (error) {
  console.warn(`price list not prepared (${error.message}); the server will build it when it starts`);
}
