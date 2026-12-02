/** Compile the 14 Kaswin v3 unified templates with the pinned SilverScript 1.0.1 compiler, in strict DAG order.
 * Usage: node contracts/kaswin-v3/compile-contracts.mjs [--out-dir <dir>] [--max-batch <1..16>]
 *        [--max-shards <1..4096>] [--max-records <1..4096>]
 * Offline only: expands sources via prepare-sources.mjs, invokes silverc, and records actual template hashes in
 * artifacts/template-pins.json. Does NOT run tests, a VM, a node, or signing.
 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const contractsDir = resolve(here, '..');
const kaswinRoot = resolve(contractsDir, '..');

const DEFAULT_MAX_BATCH = 8;
const DEFAULT_MAX_SHARDS = 1024;
const DEFAULT_MAX_RECORDS = 1024;

const args = process.argv.slice(2);
let outDir = here;
let maxBatch = DEFAULT_MAX_BATCH;
let maxShards = DEFAULT_MAX_SHARDS;
let maxRecords = DEFAULT_MAX_RECORDS;

while (args.length) {
  const flag = args.shift();
  const val = args.shift();
  if (flag === '--out-dir' && val) outDir = resolve(val);
  else if (flag === '--max-batch' && val) maxBatch = Number(val);
  else if (flag === '--max-shards' && val) maxShards = Number(val);
  else if (flag === '--max-records' && val) maxRecords = Number(val);
  else throw new Error('Usage: node compile-contracts.mjs [--out-dir <dir>] [--max-batch <1..16>] [--max-shards <1..4096>] [--max-records <1..4096>]');
}

const tool = JSON.parse(await readFile(join(contractsDir, 'toolchain.json'), 'utf8'));
const silverc = resolve(kaswinRoot, tool.binaryPath);
if (!existsSync(silverc)) throw new Error('Pinned silverc is not installed: ' + tool.binaryPath);
const binarySha = createHash('sha256').update(await readFile(silverc)).digest('hex');
if (binarySha !== tool.compilerBinarySha256) {
  throw new Error('silverc does not match contracts/toolchain.json');
}

// Strict acyclic dependency order (Level 0 leaves -> Level 4 root FACTORY; 11 templates).
const ORDER = [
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

const CTOR_BYTES = {
  s_frozen: 120,
  m_settle_kas: 186,
  m_settle_kcc20: 186,
  s_open_kas: 152,
  s_open_kcc20: 152,
  m_sealed: 186,
  m_collect_kas: 146,
  m_collect_kcc20: 146,
  m_open_kas: 114,
  m_open_kcc20: 114,
  factory: 12,
};

const maxStateBytes = Math.max(114 + 72 * maxShards, 116 + 36 * maxRecords);
const artifacts = join(outDir, 'artifacts');
const pinsPath = join(artifacts, 'template-pins.json');
await mkdir(artifacts, {recursive: true});
for (const m of ORDER) await rm(join(artifacts, m + '.json'), {force: true});
await rm(pinsPath, {force: true});

const templates = {};
for (const m of ORDER) {
  const ctorPath = join(artifacts, m + '.ctor.json');
  await writeFile(ctorPath, JSON.stringify([{kind: 'bytes', value: new Array(CTOR_BYTES[m]).fill(0)}]));

  const prep = [
    join(here, 'prepare-sources.mjs'),
    m,
    '--out-dir', outDir,
    '--max-batch', String(maxBatch),
    '--max-shards', String(maxShards),
    '--max-records', String(maxRecords),
    ...(Object.keys(templates).length ? ['--pins', pinsPath] : []),
  ];
  execFileSync('node', prep, {stdio: ['ignore', 'ignore', 'inherit']});
  execFileSync(
    silverc,
    [join(outDir, m + '.sil'), '--constructor-args', ctorPath, '-o', join(artifacts, m + '.json')],
    {stdio: ['ignore', 'inherit', 'inherit']},
  );
  await rm(ctorPath, {force: true});

  const srcBytes = await readFile(join(outDir, m + '.sil'));
  const artBytes = await readFile(join(artifacts, m + '.json'));
  const artifact = JSON.parse(artBytes.toString('utf8'));
  const [contractName, contractObj] = Object.entries(artifact.contracts)[0];
  const compiled = contractObj.compiled;
  const tailBytes = compiled.bytecode.length - 1 - compiled.state_span.len;
  const templateHash = Buffer.from(compiled.template_hash).toString('hex');

  templates[m] = {
    contract: contractName,
    bytecodeBytes: compiled.bytecode.length,
    stateSpanLen: compiled.state_span.len,
    tailBytes,
    templateHash,
    sourceSha256: createHash('sha256').update(srcBytes).digest('hex'),
    artifactSha256: createHash('sha256').update(artBytes).digest('hex'),
  };

  const payload = {
    schemaVersion: 1,
    protocol: 'kaswin-v3',
    compilerPackage: tool.compilerPackage,
    compilerPackageVersion: tool.compilerPackageVersion,
    compilerBinarySha256: tool.compilerBinarySha256,
    maxBatch,
    maxShards,
    maxRecords,
    maxStateBytes,
    order: ORDER,
    templates,
  };
  await writeFile(pinsPath, JSON.stringify(payload, null, 2) + '\n');
  console.log(
    m.padEnd(16),
    contractName.padEnd(26),
    'bytecode', String(compiled.bytecode.length).padStart(6),
    'tail', String(tailBytes).padStart(6),
    'template', templateHash,
  );
}
