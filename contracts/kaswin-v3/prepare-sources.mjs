/** Expand one Kaswin v3 unified contract source stage (14-template DAG); intentionally does NOT compile, test, approve or broadcast.
 * Usage: node contracts/kaswin-v3/prepare-sources.mjs <module> [--out-dir <dir>] [--pins <template-pins.json>]
 *        [--max-batch <1..16>] [--max-shards <1..4096>] [--max-records <1..4096>]
 */
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const MODULES = [
  's_frozen',
  'm_settle_kas',
  'm_settle_kcc20',
  's_open_kas',
  's_open_kcc20',
  'm_sealed',
  'm_collect_kas',
  'm_collect_kcc20',
  'm_open_kas',
  'm_open_kcc20',
  'factory',
];

const DEFAULT_MAX_BATCH = 8;
const DEFAULT_MAX_SHARDS = 1024;
const DEFAULT_MAX_RECORDS = 1024;

const args = process.argv.slice(2);
const mod = args.shift();
if (!MODULES.includes(mod)) {
  throw new Error('Expected one module: ' + MODULES.join('/'));
}

let pins = {};
let outDir = here;
let maxBatch = DEFAULT_MAX_BATCH;
let maxShards = DEFAULT_MAX_SHARDS;
let maxRecords = DEFAULT_MAX_RECORDS;

while (args.length) {
  const flag = args.shift();
  const val = args.shift();
  if (flag === '--pins' && val) pins = JSON.parse(await readFile(val, 'utf8'));
  else if (flag === '--out-dir' && val) outDir = resolve(val);
  else if (flag === '--max-batch' && val) maxBatch = Number(val);
  else if (flag === '--max-shards' && val) maxShards = Number(val);
  else if (flag === '--max-records' && val) maxRecords = Number(val);
  else throw new Error('Supported flags: [--pins <path>] [--out-dir <dir>] [--max-batch <1..16>] [--max-shards <1..4096>] [--max-records <1..4096>]');
}

if (!Number.isInteger(maxBatch) || maxBatch < 1 || maxBatch > 16) {
  throw new Error('Invalid --max-batch (expected integer 1..16)');
}
if (!Number.isInteger(maxShards) || maxShards < 1 || maxShards > 4096) {
  throw new Error('Invalid --max-shards (expected integer 1..4096)');
}
if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 4096) {
  throw new Error('Invalid --max-records (expected integer 1..4096)');
}

const maxStateBytes = Math.max(114 + 72 * maxShards, 116 + 36 * maxRecords);

let source = await readFile(join(here, 'templates', mod + '.sil.in'), 'utf8');
if (source.includes('{{COMMON}}')) {
  source = source.replace('{{COMMON}}', await readFile(join(here, 'templates', 'common.sil.inc'), 'utf8'));
}

source = source
  .replaceAll('{{MAX_BATCH}}', String(maxBatch))
  .replaceAll('{{MAX_SHARDS}}', String(maxShards))
  .replaceAll('{{MAX_RECORDS}}', String(maxRecords))
  .replaceAll('{{MAX_STATE_BYTES}}', String(maxStateBytes))
  .replaceAll('{{BATCH_FEE_INPUTS}}', String(maxBatch + 9))
  .replaceAll('{{BATCH_FEE_OUTPUTS}}', String(maxBatch + 2))
  .replaceAll('{{SETTLE_KAS_FEE_OUTPUTS}}', String(maxBatch + 3))
  .replaceAll('{{SETTLE_KCC20_FEE_INPUTS}}', String(2 * 3 + 7))
  .replaceAll('{{SETTLE_KCC20_FEE_OUTPUTS}}', String(3 + 4));

const READERS = {U16: 2, U32: 4, U63: 8};
function splitArgs(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i])) depth--;
    else if (text[i] === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}

function expandReaders(text) {
  for (;;) {
    const m = /\b(U16|U32|U63)\(/.exec(text);
    if (!m) return text;
    let depth = 1;
    let i = m.index + m[0].length;
    const from = i;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
    }
    if (depth !== 0) throw new Error('Unbalanced ' + m[1] + ' macro');
    const [bytes, at, ...extra] = splitArgs(text.slice(from, i - 1));
    if (!bytes || !at || extra.length) throw new Error(m[1] + ' expects (bytes, offset)');
    const n = READERS[m[1]];
    const body = bytes + '.slice(' + at + ', (' + at + ') + ' + n + ')';
    text = text.slice(0, m.index) + 'OpBin2Num(' + body + (n === 8 ? '' : ' + byte[](0x00)') + ')' + text.slice(i);
  }
}

source = expandReaders(source);

const pinMap = pins.templates || pins;
source = source.replace(/\{\{([A-Z0-9_]+)_HASH\}\}/g, (_, name) => {
  const hash = pinMap[name.toLowerCase()]?.templateHash;
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || /^0+$/.test(hash)) {
    throw new Error('Missing nonzero trusted template hash: ' + name);
  }
  return hash;
});

if (source.includes('{{')) {
  throw new Error('Unresolved source placeholder in ' + mod);
}

await mkdir(outDir, {recursive: true});
await writeFile(join(outDir, mod + '.sil'), source);
console.log('Prepared ' + mod + '.sil; compilation and all validation NOT_RUN');
