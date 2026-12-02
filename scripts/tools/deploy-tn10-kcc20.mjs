#!/usr/bin/env node
/** Deploy a standard Argent KCC-20 test token on Testnet 10 with official KCC-23 metadata binding:
 *   Tx 1 (Preparation): carries `0x00 || JSON({decimals, description, name, symbol})` in tx.payload
 *   Tx 2 (Genesis):     spends prep:0 to mint initial KCC-20 supply cell (bound to assetCid)
 *   Tx 3 (Distribute):  standard KCC-20 leader transfer splitting supply to recipient wallets so
 *                       every live cell has a standard leader witness (`col0..col5`) for node-direct discovery.
 *
 * Safety invariants:
 *   - Strict CLI parsing: rejects unknown/malformed flags and requires explicit `--distribute` & `--wallet-name`.
 *   - Pure offline `--dry-run`: NEVER reads KASWIN_TN10_PRIVKEY, NEVER touches network/locks/journal/signing.
 *   - Calibrated compute budgets: KCC20_INPUT_BUDGET = 28, FUNDING_INPUT_BUDGET = 10 (matches kaswin-v3/tx.mjs).
 *   - All fees converged via `convergeFee` against actual mass & feerate, hard-capped at `FEE_CAP` (0.5 KAS).
 *   - Excludes mempool-spent outpoints (`mempoolSpentOutpoints`) and verifies live inputs before submit.
 *   - Shared process wallet lock (`acquireWalletLock`) defaults to `tests/output/rolling-runs` with explicit `--wallet-name`.
 *   - Atomic resumable journal (file fsync + rename + parent-dir fsync) binds ALL parameters (`network`, `ownerKey`,
 *     `symbol`, `name`, `description`, `decimals`, `totalSupply`, `payload`, `nextStates`), records both `startCursor`
 *     and `cursor`, rechecks `ACCEPTED` steps on resume, and only considers resubmit when `searchAccepted` is complete
 *     and tx is absent from mempool.
 *   - Never prints or logs any private key.
 *
 * Usage (dry-run, pure offline):
 *   node scripts/tools/deploy-tn10-kcc20.mjs --dry-run \
 *     --symbol=tUSDT --name="Test USDT" --decimals=6 --supply=1000000 \
 *     --distribute=<pk1>:10000,<pk2>:10000
 *
 * Usage (live TN10):
 *   KASWIN_TN10_PRIVKEY=<64-hex> node scripts/tools/deploy-tn10-kcc20.mjs \
 *     --node=wss://<your-tn10-node> \
 *     --wallet-name=creator \
 *     --journal=/tmp/tn10-kcc20-deploy.json \
 *     --symbol=tUSDT --name="Test USDT" --decimals=6 --supply=1000000 \
 *     --distribute=<pk1>:10000,<pk2>:10000 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {check, convergeFee, covenantId, FEE_CAP, hex, massOf, referenceTxId, unhex} from '../core.mjs';
import {TN10} from '../chain/tn10.mjs';
import {connectNetwork, nodeFeeRate} from '../round/prepare.mjs';
import {acceptedAt, commonUtxos, matchesDraft, mempoolEntry, REORG_RECHECK_DAA, searchAccepted, verifyInputsLive} from '../chain/chain.mjs';
import {jsonText, parseJson} from '../chain/json.mjs';
import {txToRpc} from '../chain/nodes.mjs';
import {openMemoryWallet, verifyOrdinarySignatures, verifyScriptSignatures} from '../wallet/wallet.mjs';
import {decodeAddress, spkToAddress} from '../wallet/address.mjs';
import {p2pk} from '../core/lib/covenant-id.js';
import {KCC20_OWNER_SCHEME} from '../protocols/kaswin-v3/constants.mjs';
import {buildKcc20Witness, kcc20RedeemAndSpk, verifyKcc20Suffix} from '../protocols/kaswin-v3/codec.mjs';
import {encodeKcc23Payload} from '../protocols/kaswin-v3/kcc20.mjs';
import {acquireWalletLock} from '../../tests/web/lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const DEFAULT_LOCK_DIR = path.join(ROOT, 'tests/output/rolling-runs');
const SUBNETWORK_NATIVE = '00'.repeat(20);
const FUNDING_INPUT_BUDGET = 10;
const KCC20_INPUT_BUDGET = 28;
const CARRIER_SOMPI = 100_000_000n; // 1 KAS carrier per KCC-20 cell
const DUST_CHANGE_MIN = 2_500_000n; // 0.025 KAS avoids KIP-0009 storageMass spikes
// Keep >= 2 KAS change headroom in prepOut0Val so distribute's KAS change output stays ~1.9 KAS
// (matching the 1 KAS KCC-20 carriers and eliminating KIP-0009 harmonic-mean storageMass spikes).
const CHAIN_CHANGE_HEADROOM = 200_000_000n; // 2 KAS (all unused KAS returns to wallet.spk as change)
const STEP_FEE_BUDGET_UPPER = FEE_CAP; // 0.5 KAS hard cap per tx
const HASH64 = /^[0-9a-f]{64}$/;
const FEE_RATE_RE = /^(0|[1-9][0-9]*)(\.[0-9]{1,12})?$/;

const ALLOWED_KEYS = new Set([
  'node',
  'symbol',
  'name',
  'decimals',
  'supply',
  'description',
  'distribute',
  'journal',
  'lock-dir',
  'wallet-name',
  'timeout-sec',
  'feerate',
  'owner-pk',
]);

function parseArgs(argv) {
  const out = {
    node: TN10.nodes[0],
    symbol: '',
    name: '',
    decimals: 6,
    supply: '',
    description: 'Kaswin v3 TN10 KCC-20 test token',
    distribute: [],
    journal: '',
    lockDir: DEFAULT_LOCK_DIR,
    walletName: '',
    timeoutSec: 120,
    feerate: '1',
    ownerPk: '',
    dryRun: false,
  };
  const seen = new Set();
  for (const raw of argv) {
    if (raw === '--dry-run') { out.dryRun = true; continue; }
    const m = /^--([a-z0-9-]+)=(.*)$/.exec(raw);
    check(m, `INVALID_ARG_FORMAT:${raw} (expected --key=value or --dry-run)`);
    const [, k, v] = m;
    check(ALLOWED_KEYS.has(k), `UNKNOWN_ARG:--${k}`);
    check(!seen.has(k), `DUPLICATE_ARG:--${k}`);
    seen.add(k);
    if (k === 'node') out.node = v.trim();
    else if (k === 'symbol') out.symbol = v.trim();
    else if (k === 'name') out.name = v.trim();
    else if (k === 'decimals') {
      check(/^[0-9]{1,2}$/.test(v), `BAD_DECIMALS:${v}`);
      out.decimals = Number(v);
    } else if (k === 'supply') out.supply = v.trim();
    else if (k === 'description') out.description = v.trim();
    else if (k === 'journal') out.journal = v.trim();
    else if (k === 'lock-dir') out.lockDir = v.trim();
    else if (k === 'wallet-name') out.walletName = v.trim();
    else if (k === 'feerate') {
      check(FEE_RATE_RE.test(v.trim()), `BAD_FEERATE:${v}`);
      out.feerate = v.trim();
    } else if (k === 'owner-pk') {
      check(HASH64.test(v.trim().toLowerCase()), `BAD_OWNER_PK:${v}`);
      out.ownerPk = v.trim().toLowerCase();
    } else if (k === 'timeout-sec') {
      check(/^[1-9][0-9]{0,4}$/.test(v), `BAD_TIMEOUT:${v}`);
      out.timeoutSec = Math.max(15, Number(v));
    } else if (k === 'distribute') {
      const items = v.split(',').map(s => s.trim()).filter(Boolean);
      check(items.length >= 1, 'DISTRIBUTE_EMPTY');
      out.distribute = items.map(pair => {
        const idx = pair.lastIndexOf(':');
        check(idx > 0 && idx < pair.length - 1, `BAD_DISTRIBUTE:${pair}`);
        return {target: pair.slice(0, idx).trim(), amount: pair.slice(idx + 1).trim()};
      });
    }
  }
  check(out.symbol.length > 0, 'SYMBOL_REQUIRED');
  if (!out.name) out.name = out.symbol;
  check(out.supply.length > 0, 'SUPPLY_REQUIRED');
  check(out.distribute.length >= 1, 'DISTRIBUTE_REQUIRED');
  if (!out.dryRun) {
    check(out.walletName.length > 0 && /^[a-zA-Z0-9._-]+$/.test(out.walletName), 'WALLET_NAME_REQUIRED');
    check(out.lockDir.length > 0, 'LOCK_DIR_REQUIRED');
    check(out.node.length > 0, 'NODE_REQUIRED');
  }
  return out;
}

function toPubkeyHex(target) {
  const t = target.trim().toLowerCase();
  if (HASH64.test(t)) return t;
  const dec = decodeAddress(t, TN10.addressPrefix);
  check(dec.version === 0 && dec.payload.length === 32, `NOT_P2PK_ADDRESS:${target}`);
  return hex(dec.payload);
}

function parseUnits(raw, decimals) {
  const s = String(raw).trim();
  check(/^(0|[1-9][0-9]{0,14})(\.[0-9]+)?$/.test(s), `BAD_AMOUNT:${raw}`);
  const [w = '0', f = ''] = s.split('.');
  check(f.length <= decimals, `TOO_MANY_DECIMALS:${raw}`);
  return BigInt(w) * (10n ** BigInt(decimals)) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals));
}

function fsyncDir(dirPath) {
  try {
    const dfd = fs.openSync(dirPath, 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch { /* best-effort on filesystems that disallow dir fsync */ }
}

function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, {recursive: true});
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, jsonText(obj));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  fsyncDir(dir);
}

function readJournal(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return parseJson(fs.readFileSync(filePath, 'utf8'));
}

function serializeDraft(draft) {
  return {
    txid: draft.txid,
    fee: draft.fee.toString(),
    authorizedInputIndices: [...draft.authorizedInputIndices],
    ...(draft.scriptInputs ? {scriptInputs: draft.scriptInputs} : {}),
    inputUtxos: draft.inputUtxos.map(u => ({
      outpoint: u.outpoint,
      value: u.value.toString(),
      spk: u.spk,
      daa: (u.daa ?? u.utxoDaa ?? 0n).toString(),
      utxoDaa: (u.utxoDaa ?? u.daa ?? 0n).toString(),
      covenantId: u.covenantId ?? null,
    })),
    transaction: {
      ...draft.transaction,
      lockTime: draft.transaction.lockTime.toString(),
      gas: draft.transaction.gas.toString(),
      storageMass: draft.transaction.storageMass.toString(),
      inputs: draft.transaction.inputs.map(i => ({...i, sequence: i.sequence.toString()})),
      outputs: draft.transaction.outputs.map(o => ({...o, value: o.value.toString()})),
    },
    mass: {
      computeMass: draft.mass.computeMass.toString(),
      storageMass: draft.mass.storageMass.toString(),
      transientMass: draft.mass.transientMass.toString(),
    },
  };
}

function deserializeDraft(s) {
  const tx = {
    ...s.transaction,
    lockTime: BigInt(s.transaction.lockTime),
    gas: BigInt(s.transaction.gas),
    storageMass: BigInt(s.transaction.storageMass),
    inputs: s.transaction.inputs.map(i => ({...i, sequence: BigInt(i.sequence)})),
    outputs: s.transaction.outputs.map(o => ({...o, value: BigInt(o.value)})),
  };
  const computedTxid = referenceTxId(tx);
  check(computedTxid === s.txid, 'JOURNAL_DRAFT_TXID_MISMATCH');
  return {
    txid: computedTxid,
    fee: BigInt(s.fee),
    authorizedInputIndices: s.authorizedInputIndices,
    ...(s.scriptInputs ? {scriptInputs: s.scriptInputs} : {}),
    inputUtxos: s.inputUtxos.map(u => ({
      ...u,
      value: BigInt(u.value),
      daa: BigInt(u.daa),
      utxoDaa: BigInt(u.utxoDaa),
    })),
    transaction: tx,
    mass: {
      computeMass: BigInt(s.mass.computeMass),
      storageMass: BigInt(s.mass.storageMass),
      transientMass: BigInt(s.mass.transientMass),
    },
  };
}

/** Fail-closed mempool spent-outpoint lookup (throws on RPC failure or malformed entries instead of silently returning empty). */
async function strictMempoolSpentOutpoints(rpc, address) {
  const res = await rpc.call('getMempoolEntriesByAddresses', {
    addresses: [address],
    includeOrphanPool: true,
    filterTransactionPool: false,
  });
  check(res && Array.isArray(res.entries), 'MEMPOOL_ENTRIES_RESPONSE');
  const spent = new Set();
  for (const e of res.entries) {
    check(e && typeof e === 'object', 'MEMPOOL_ENTRY_SHAPE');
    const sending = e.sending ?? [];
    check(Array.isArray(sending), 'MEMPOOL_SENDING_SHAPE');
    for (const s of sending) {
      const inputs = s?.transaction?.inputs;
      check(Array.isArray(inputs), 'MEMPOOL_TX_INPUTS_SHAPE');
      for (const inp of inputs) {
        const op = inp?.previousOutpoint;
        const txid = String(op?.transactionId ?? '').toLowerCase();
        const idx = Number(op?.index);
        check(HASH64.test(txid) && Number.isInteger(idx) && idx >= 0, 'MEMPOOL_OUTPOINT_SHAPE');
        spent.add(`${txid}:${idx}`);
      }
    }
  }
  return spent;
}

function finalizeWithMass(tx, inputUtxos, authorizedInputIndices, fee, scriptInputs = []) {
  check(fee > 0n && fee <= FEE_CAP, 'FEE_CAP');
  const draft = {transaction: tx, inputUtxos, authorizedInputIndices, fee, ...(scriptInputs.length ? {scriptInputs} : {})};
  const m = massOf(draft);
  tx.storageMass = m.storageMass;
  const txid = referenceTxId(tx);
  return {...draft, txid, mass: m};
}

function buildConverged(makeDraft, feerateStr) {
  let lastBuilt = null;
  const res = convergeFee(f => {
    lastBuilt = makeDraft(f);
    return lastBuilt;
  }, feerateStr, {cap: FEE_CAP});
  return {...lastBuilt, fee: res.fee, mass: res.quote, txid: referenceTxId(lastBuilt.transaction)};
}

async function chainCursorBack(rpc, back = 16) {
  const dag = await rpc.call('getBlockDagInfo');
  let h = String(dag?.sink ?? '').toLowerCase();
  check(HASH64.test(h), 'CURSOR_SINK_MISSING');
  for (let i = 0; i < back; i++) {
    const b = await rpc.call('getBlock', {hash: h, includeTransactions: false});
    const p = String(b?.block?.verboseData?.selectedParentHash ?? b?.block?.header?.parentsByLevel?.[0]?.[0] ?? '').toLowerCase();
    if (!HASH64.test(p)) break;
    h = p;
  }
  return h;
}

/** Search forward on selected chain; if `cursor` was reorged off-chain, fall back to `startCursor` once (fail-closed if startCursor also reorged). */
async function searchAcceptedWithReorgFallback(rpc, txid, cursor, startCursor) {
  try {
    return await searchAccepted(rpc, txid, cursor);
  } catch (e) {
    const code = e?.code ?? e?.message ?? '';
    if (startCursor && startCursor !== cursor && (code === 'CURSOR_REORG' || code === 'NOT_CHAIN' || code === 'REORG' || code === 'SEARCH_RANGE')) {
      return await searchAccepted(rpc, txid, startCursor);
    }
    throw e;
  }
}

async function waitSelectedChainAccept(rpc, draft, cursor, startCursor, timeoutMs, onCursor = null) {
  let cur = cursor;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await searchAcceptedWithReorgFallback(rpc, draft.txid, cur, startCursor);
    if (found.cursor && found.cursor !== cur) {
      cur = found.cursor;
      onCursor?.(cur);
    }
    if (found.accepting) {
      const ev = await acceptedAt(rpc, draft.txid, found.accepting);
      const actualFee = matchesDraft(ev, draft);
      return {
        txid: draft.txid,
        acceptingBlock: ev.accepting,
        acceptingDaa: ev.acceptingDaa.toString(),
        actualFee: actualFee.toString(),
        quotedFee: draft.fee.toString(),
        computeMass: ev.computeMass?.toString() ?? draft.mass.computeMass.toString(),
        storageMass: ev.tx.storageMass.toString(),
        transientMass: draft.mass.transientMass.toString(),
        cursor: cur,
      };
    }
    await new Promise(r => setTimeout(r, 1500));
  }
  throw new Error(`SELECTED_CHAIN_ACCEPT_TIMEOUT:${draft.txid}`);
}

async function waitUtxoLive(rpc, address, txid, index, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const utxos = await commonUtxos(rpc, address);
    const hit = utxos.find(u => u.outpoint?.transactionId === txid && u.outpoint?.index === index);
    if (hit) return hit;
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`WAIT_UTXO_TIMEOUT:${txid}:${index}`);
}

/** Pure 3-tx dry-run simulation (verifies all fees, masses, and change bounds without touching keys or network). */
function simulateThreeTxChain({ownerKey, ownerSpk, fundOutpoint, fundValue, payload, totalSupply, nextStates, extraCarriers, prepOut0Val, kcc20Suffix, feerateStr}) {
  const p1 = buildConverged(fee => {
    const change = fundValue - prepOut0Val - fee;
    check(change === 0n || change >= DUST_CHANGE_MIN, 'PREP_CHANGE_DUST');
    const tx = {
      version: 1,
      inputs: [{previousOutpoint: fundOutpoint, signatureScript: '', sequence: 0n, computeBudget: FUNDING_INPUT_BUDGET}],
      outputs: [
        {value: prepOut0Val, scriptPublicKey: ownerSpk, covenant: null},
        ...(change > 0n ? [{value: change, scriptPublicKey: ownerSpk, covenant: null}] : []),
      ],
      lockTime: 0n,
      subnetworkId: SUBNETWORK_NATIVE,
      gas: 0n,
      payload,
      storageMass: 0n,
    };
    return finalizeWithMass(tx, [{outpoint: fundOutpoint, value: fundValue, spk: ownerSpk, daa: 1n}], [0], fee);
  }, feerateStr);

  const genesisState = {amount: totalSupply, owner: ownerKey, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR};
  const {redeem: genRedeem, scriptPubKey: genSpk} = kcc20RedeemAndSpk(genesisState, kcc20Suffix);
  const mockPrepOut = {transactionId: p1.txid, index: 0};
  const mockAssetCid = covenantId(mockPrepOut, [{index: 0, value: CARRIER_SOMPI, spk: genSpk}]);

  const p2 = buildConverged(fee => {
    const genChange = prepOut0Val - CARRIER_SOMPI - fee;
    check(genChange >= extraCarriers + STEP_FEE_BUDGET_UPPER + DUST_CHANGE_MIN, 'GENESIS_CHANGE_LOW');
    const tx = {
      version: 1,
      inputs: [{previousOutpoint: mockPrepOut, signatureScript: '', sequence: 0n, computeBudget: FUNDING_INPUT_BUDGET}],
      outputs: [
        {value: CARRIER_SOMPI, scriptPublicKey: genSpk, covenant: {covenantId: mockAssetCid, authorizingInput: 0}},
        {value: genChange, scriptPublicKey: ownerSpk, covenant: null},
      ],
      lockTime: 0n,
      subnetworkId: SUBNETWORK_NATIVE,
      gas: 0n,
      payload: '',
      storageMass: 0n,
    };
    return finalizeWithMass(tx, [{outpoint: mockPrepOut, value: prepOut0Val, spk: ownerSpk, daa: 1n}], [0], fee);
  }, feerateStr);

  const genChangeVal = p2.transaction.outputs[1].value;
  const leaderW = buildKcc20Witness({nextStates, redeemBytes: genRedeem, leader: true, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR});

  const p3 = buildConverged(fee => {
    const kasChange = genChangeVal - extraCarriers - fee;
    check(kasChange >= DUST_CHANGE_MIN, 'DIST_CHANGE_LOW');
    const distOuts = nextStates.map(st => ({
      value: CARRIER_SOMPI,
      scriptPublicKey: kcc20RedeemAndSpk(st, kcc20Suffix).scriptPubKey,
      covenant: {covenantId: mockAssetCid, authorizingInput: 0},
    }));
    distOuts.push({value: kasChange, scriptPublicKey: ownerSpk, covenant: null});
    const tx = {
      version: 1,
      inputs: [
        {previousOutpoint: {transactionId: p2.txid, index: 0}, signatureScript: leaderW.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET},
        {previousOutpoint: {transactionId: p2.txid, index: 1}, signatureScript: '', sequence: 0n, computeBudget: FUNDING_INPUT_BUDGET},
      ],
      outputs: distOuts,
      lockTime: 0n,
      subnetworkId: SUBNETWORK_NATIVE,
      gas: 0n,
      payload: '',
      storageMass: 0n,
    };
    return finalizeWithMass(
      tx,
      [
        {outpoint: {transactionId: p2.txid, index: 0}, value: CARRIER_SOMPI, spk: genSpk, covenantId: mockAssetCid, daa: 1n},
        {outpoint: {transactionId: p2.txid, index: 1}, value: genChangeVal, spk: ownerSpk, daa: 1n},
      ],
      [1],
      fee,
      [{inputIndex: 0, ownerKey, prebuiltSignatureScript: leaderW.scriptHex, signatureOffsets: [leaderW.sigOffset]}],
    );
  }, feerateStr);

  return {p1, p2, p3, mockAssetCid};
}

/** Persist step intent BEFORE submit, recheck ACCEPTED steps against selected chain on resume,
 *  reconcile UNKNOWN/SUBMITTING strictly (never resubmitting when search is incomplete),
 *  and return verified selected-chain acceptance evidence. */
async function executeStep({name, rpc, wallet, journalPath, journal, buildDraft, timeoutMs}) {
  let step = journal.steps[name] ?? null;

  if (step?.status === 'ACCEPTED' && step.draft && step.evidence?.acceptingBlock) {
    const draft = deserializeDraft(step.draft);
    check(step.txid === draft.txid && step.evidence.txid === draft.txid, 'JOURNAL_STEP_TXID_MISMATCH');
    try {
      const ev = await acceptedAt(rpc, draft.txid, step.evidence.acceptingBlock);
      matchesDraft(ev, draft);
      return step;
    } catch (e) {
      const code = e?.code ?? e?.message ?? '';
      if (code !== 'NOT_CHAIN' && code !== 'REORG') throw e;
      // Accepting block reorged: downgrade to UNKNOWN and re-search from startCursor
      step = {...step, status: 'UNKNOWN', cursor: step.startCursor ?? step.cursor};
      journal.steps[name] = step;
      writeJsonAtomic(journalPath, journal);
    }
  }

  let draft;
  let cursor;
  let startCursor;
  if (step && (step.status === 'SUBMITTING' || step.status === 'UNKNOWN') && step.draft) {
    draft = deserializeDraft(step.draft);
    check(step.txid === draft.txid, 'JOURNAL_STEP_TXID_MISMATCH');
    cursor = step.cursor;
    startCursor = step.startCursor ?? step.cursor;
    const found = await searchAcceptedWithReorgFallback(rpc, draft.txid, cursor, startCursor);
    cursor = found.cursor;
    if (found.accepting) {
      const ev = await acceptedAt(rpc, draft.txid, found.accepting);
      const actualFee = matchesDraft(ev, draft);
      step = {
        ...step,
        status: 'ACCEPTED',
        cursor,
        evidence: {
          txid: draft.txid,
          acceptingBlock: ev.accepting,
          acceptingDaa: ev.acceptingDaa.toString(),
          actualFee: actualFee.toString(),
          quotedFee: draft.fee.toString(),
          computeMass: ev.computeMass?.toString() ?? draft.mass.computeMass.toString(),
          storageMass: ev.tx.storageMass.toString(),
          transientMass: draft.mass.transientMass.toString(),
        },
      };
      journal.steps[name] = step;
      writeJsonAtomic(journalPath, journal);
      return step;
    }
    // Fail-closed: ONLY resubmit if selected-chain search was complete, tx is not in mempool, and inputs are still live
    if (found.complete) {
      const inPool = await mempoolEntry(rpc, draft.txid);
      if (!inPool) {
        await verifyInputsLive(rpc, draft.inputUtxos, {allowDaaDrift: true});
        const wire = txToRpc(draft.transaction);
        const res = await rpc.call('submitTransaction', {transaction: wire, allowOrphan: false}, 30_000);
        const resTxid = typeof res === 'string' ? res : res?.transactionId;
        check(resTxid === draft.txid, `SUBMIT_TXID_MISMATCH:${resTxid}!=${draft.txid}`);
      }
    }
  } else {
    draft = await buildDraft();
    await verifyInputsLive(rpc, draft.inputUtxos, {allowDaaDrift: true});
    await wallet.sign(draft);
    await verifyOrdinarySignatures(draft);
    await verifyScriptSignatures(draft);
    cursor = await chainCursorBack(rpc, 16);
    startCursor = cursor;
    step = {
      status: 'SUBMITTING',
      txid: draft.txid,
      startCursor,
      cursor,
      draft: serializeDraft(draft),
      submittedAt: new Date().toISOString(),
    };
    journal.steps[name] = step;
    writeJsonAtomic(journalPath, journal);
    try {
      const wire = txToRpc(draft.transaction);
      const res = await rpc.call('submitTransaction', {transaction: wire, allowOrphan: false}, 30_000);
      const resTxid = typeof res === 'string' ? res : res?.transactionId;
      check(resTxid === draft.txid, `SUBMIT_TXID_MISMATCH:${resTxid}!=${draft.txid}`);
    } catch (e) {
      step.status = 'UNKNOWN';
      step.lastError = String(e?.message ?? e);
      journal.steps[name] = step;
      writeJsonAtomic(journalPath, journal);
      throw e;
    }
  }

  const evidence = await waitSelectedChainAccept(rpc, draft, cursor, startCursor, timeoutMs, nextCur => {
    step.cursor = nextCur;
    journal.steps[name] = step;
    writeJsonAtomic(journalPath, journal);
  });
  step = {
    ...step,
    status: 'ACCEPTED',
    cursor: evidence.cursor,
    evidence,
  };
  journal.steps[name] = step;
  writeJsonAtomic(journalPath, journal);
  return step;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  // Upfront strict parameter & KCC-23 payload validation BEFORE touching keys, locks, or network
  check(Number.isInteger(opts.decimals) && opts.decimals >= 0 && opts.decimals <= 18, 'BAD_DECIMALS');
  const payload = encodeKcc23Payload({
    name: opts.name,
    symbol: opts.symbol,
    decimals: opts.decimals,
    description: opts.description,
  });
  const totalSupply = parseUnits(opts.supply, opts.decimals);
  check(totalSupply > 0n, 'SUPPLY_POSITIVE');
  const distTargets = opts.distribute.map(d => {
    const amount = parseUnits(d.amount, opts.decimals);
    check(amount > 0n, `DIST_AMOUNT_POSITIVE:${d.amount}`);
    return {owner: toPubkeyHex(d.target), amount};
  });
  const remAmt = totalSupply - distTargets.reduce((s, d) => s + d.amount, 0n);
  check(remAmt >= 0n, 'DIST_EXCEEDS_SUPPLY');

  const suffixRaw = JSON.parse(await fsp.readFile(path.join(ROOT, 'contracts/kusdt-v2/artifacts/kcc20-suffix.json'), 'utf8'));
  const kcc20Suffix = verifyKcc20Suffix(unhex(suffixRaw.suffixHex));

  // Pure offline --dry-run: GUARANTEED exit before reading KASWIN_TN10_PRIVKEY, acquiring locks, opening journal, or connecting RPC!
  if (opts.dryRun) {
    const ownerKey = opts.ownerPk || '11'.repeat(32);
    const ownerSpk = p2pk(ownerKey);
    const nextStates = [
      ...distTargets.map(d => ({amount: d.amount, owner: d.owner, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR})),
      ...(remAmt > 0n ? [{amount: remAmt, owner: ownerKey, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR}] : []),
    ];
    check(nextStates.length >= 1 && nextStates.length <= 3, 'KCC20_MAX_3_OUTPUTS');
    const extraCarriers = BigInt(nextStates.length - 1) * CARRIER_SOMPI;
    const prepOut0Val = CARRIER_SOMPI + extraCarriers + CHAIN_CHANGE_HEADROOM;
    const totalKasRequired = prepOut0Val + STEP_FEE_BUDGET_UPPER + DUST_CHANGE_MIN;
    const sim = simulateThreeTxChain({
      ownerKey,
      ownerSpk,
      fundOutpoint: {transactionId: 'aa'.repeat(32), index: 0},
      fundValue: totalKasRequired + 100_000_000n,
      payload,
      totalSupply,
      nextStates,
      extraCarriers,
      prepOut0Val,
      kcc20Suffix,
      feerateStr: opts.feerate,
    });
    console.log(JSON.stringify({
      dryRun: true,
      offline: true,
      feerate: opts.feerate,
      minKasRequiredSompi: totalKasRequired.toString(),
      payload,
      prep: {fee: sim.p1.fee.toString(), computeMass: sim.p1.mass.computeMass.toString(), storageMass: sim.p1.mass.storageMass.toString(), transientMass: sim.p1.mass.transientMass.toString()},
      genesis: {fee: sim.p2.fee.toString(), computeMass: sim.p2.mass.computeMass.toString(), storageMass: sim.p2.mass.storageMass.toString(), transientMass: sim.p2.mass.transientMass.toString()},
      distribute: {fee: sim.p3.fee.toString(), computeMass: sim.p3.mass.computeMass.toString(), storageMass: sim.p3.mass.storageMass.toString(), transientMass: sim.p3.mass.transientMass.toString()},
    }, null, 2));
    return;
  }

  // Live TN10 execution path
  const privKey = (process.env.KASWIN_TN10_PRIVKEY ?? '').trim();
  check(/^[0-9a-fA-F]{64}$/.test(privKey), 'KASWIN_TN10_PRIVKEY_REQUIRED');
  const wallet = openMemoryWallet(privKey, {prefix: TN10.addressPrefix});

  const nextStates = [
    ...distTargets.map(d => ({amount: d.amount, owner: d.owner, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR})),
    ...(remAmt > 0n ? [{amount: remAmt, owner: wallet.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR}] : []),
  ];
  check(nextStates.length >= 1 && nextStates.length <= 3, 'KCC20_MAX_3_OUTPUTS');

  const extraCarriers = BigInt(nextStates.length - 1) * CARRIER_SOMPI;
  const prepOut0Val = CARRIER_SOMPI + extraCarriers + CHAIN_CHANGE_HEADROOM;
  const totalKasRequired = prepOut0Val + STEP_FEE_BUDGET_UPPER + DUST_CHANGE_MIN;

  const expectedConfig = {
    network: TN10.networkId,
    ownerKey: wallet.key,
    symbol: opts.symbol,
    name: opts.name,
    description: opts.description,
    decimals: opts.decimals,
    totalSupply: totalSupply.toString(),
    payload,
    nextStates: nextStates.map(s => ({amount: s.amount.toString(), owner: s.owner, ownerScheme: s.ownerScheme})),
  };

  const journalPath = opts.journal || path.join(ROOT, 'tests/output', `tn10-kcc20-${opts.symbol.toLowerCase()}.journal.json`);
  const releaseNamedLock = acquireWalletLock(opts.lockDir, opts.walletName, `deploy-tn10-kcc20:${opts.symbol}`);
  const canonicalLockName = `pk-${wallet.key.slice(0, 16)}`;
  let releaseCanonicalLock = () => {};
  try {
    releaseCanonicalLock = (opts.lockDir === DEFAULT_LOCK_DIR && opts.walletName === canonicalLockName)
      ? () => {}
      : acquireWalletLock(DEFAULT_LOCK_DIR, canonicalLockName, `deploy-tn10-kcc20:${opts.symbol}:${opts.walletName}`);
  } catch (e) {
    releaseNamedLock();
    throw e;
  }

  let rpc = null;
  try {
    let journal = readJournal(journalPath);
    if (journal) {
      check(journal.schema === 'KASWIN_TN10_KCC20_DEPLOY_2', 'JOURNAL_SCHEMA_MISMATCH');
      check(jsonText(journal.config) === jsonText(expectedConfig), 'JOURNAL_PARAMS_MISMATCH');
    } else {
      journal = {
        schema: 'KASWIN_TN10_KCC20_DEPLOY_2',
        config: expectedConfig,
        steps: {},
      };
    }

    rpc = await connectNetwork([opts.node], TN10);
    const feerateStr = String(await nodeFeeRate(rpc));
    const timeoutMs = opts.timeoutSec * 1000;

    // Upfront funding preflight + 3-tx chain simulation BEFORE broadcasting Tx 1
    let fund0 = null;
    if (!journal.steps.prep) {
      const [rawUtxos, spentInPool] = await Promise.all([
        commonUtxos(rpc, wallet.address),
        strictMempoolSpentOutpoints(rpc, wallet.address),
      ]);
      const avail = rawUtxos
        .filter(u => !u.isCoinbase && !u.covenantId && !spentInPool.has(`${u.outpoint.transactionId}:${u.outpoint.index}`))
        .sort((a, b) => (a.value > b.value ? -1 : 1));
      fund0 = avail.find(u => u.value >= totalKasRequired);
      check(
        fund0,
        `INSUFFICIENT_TN10_FUNDING:need=${totalKasRequired},maxAvailable=${avail[0]?.value ?? 0n}`,
      );
      simulateThreeTxChain({
        ownerKey: wallet.key,
        ownerSpk: wallet.spk,
        fundOutpoint: fund0.outpoint,
        fundValue: fund0.value,
        payload,
        totalSupply,
        nextStates,
        extraCarriers,
        prepOut0Val,
        kcc20Suffix,
        feerateStr,
      });
    }

    // Step 1: KCC-23 preparation tx
    const prepStep = await executeStep({
      name: 'prep',
      rpc,
      wallet,
      journalPath,
      journal,
      buildDraft: async () => buildConverged(fee => {
        const change = fund0.value - prepOut0Val - fee;
        check(change === 0n || change >= DUST_CHANGE_MIN, 'PREP_CHANGE_DUST');
        const tx = {
          version: 1,
          inputs: [{previousOutpoint: fund0.outpoint, signatureScript: '', sequence: 0n, computeBudget: FUNDING_INPUT_BUDGET}],
          outputs: [
            {value: prepOut0Val, scriptPublicKey: wallet.spk, covenant: null},
            ...(change > 0n ? [{value: change, scriptPublicKey: wallet.spk, covenant: null}] : []),
          ],
          lockTime: 0n,
          subnetworkId: SUBNETWORK_NATIVE,
          gas: 0n,
          payload,
          storageMass: 0n,
        };
        return finalizeWithMass(tx, [{...fund0, spk: fund0.spk ?? wallet.spk}], [0], fee);
      }, feerateStr),
      timeoutMs,
    });
    const prepTxid = prepStep.evidence.txid;

    // Step 2: KCC-20 genesis tx spending prep:0
    const genesisState = {amount: totalSupply, owner: wallet.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR};
    const {redeem: genRedeem, scriptPubKey: genSpk} = kcc20RedeemAndSpk(genesisState, kcc20Suffix);
    const assetCid = covenantId({transactionId: prepTxid, index: 0}, [{index: 0, value: CARRIER_SOMPI, spk: genSpk}]);
    journal.assetCid = assetCid;
    writeJsonAtomic(journalPath, journal);

    const genesisStep = await executeStep({
      name: 'genesis',
      rpc,
      wallet,
      journalPath,
      journal,
      buildDraft: async () => {
        const prepUtxo = await waitUtxoLive(rpc, wallet.address, prepTxid, 0);
        return buildConverged(fee => {
          const genChange = prepUtxo.value - CARRIER_SOMPI - fee;
          check(genChange >= extraCarriers + STEP_FEE_BUDGET_UPPER + DUST_CHANGE_MIN, 'GENESIS_CHANGE_LOW');
          const tx = {
            version: 1,
            inputs: [{previousOutpoint: prepUtxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: FUNDING_INPUT_BUDGET}],
            outputs: [
              {value: CARRIER_SOMPI, scriptPublicKey: genSpk, covenant: {covenantId: assetCid, authorizingInput: 0}},
              {value: genChange, scriptPublicKey: wallet.spk, covenant: null},
            ],
            lockTime: 0n,
            subnetworkId: SUBNETWORK_NATIVE,
            gas: 0n,
            payload: '',
            storageMass: 0n,
          };
          return finalizeWithMass(tx, [{...prepUtxo, spk: prepUtxo.spk ?? wallet.spk}], [0], fee);
        }, feerateStr);
      },
      timeoutMs,
    });
    const genesisTxid = genesisStep.evidence.txid;

    // Step 3: KCC-20 standard leader distribution tx spending genesis:0 (KCC-20) + genesis:1 (KAS change)
    const distributeStep = await executeStep({
      name: 'distribute',
      rpc,
      wallet,
      journalPath,
      journal,
      buildDraft: async () => {
        const genCellSpkAddr = spkToAddress(genSpk, TN10.addressPrefix);
        const [genCellUtxo, genFeeUtxo] = await Promise.all([
          waitUtxoLive(rpc, genCellSpkAddr, genesisTxid, 0),
          waitUtxoLive(rpc, wallet.address, genesisTxid, 1),
        ]);
        const leaderW = buildKcc20Witness({
          nextStates,
          redeemBytes: genRedeem,
          leader: true,
          ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR,
        });
        return buildConverged(fee => {
          const kasChange = genFeeUtxo.value - extraCarriers - fee;
          check(kasChange >= DUST_CHANGE_MIN, 'DIST_CHANGE_LOW');
          const distOutputs = nextStates.map(st => ({
            value: CARRIER_SOMPI,
            scriptPublicKey: kcc20RedeemAndSpk(st, kcc20Suffix).scriptPubKey,
            covenant: {covenantId: assetCid, authorizingInput: 0},
          }));
          distOutputs.push({value: kasChange, scriptPublicKey: wallet.spk, covenant: null});
          const tx = {
            version: 1,
            inputs: [
              {previousOutpoint: genCellUtxo.outpoint, signatureScript: leaderW.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET},
              {previousOutpoint: genFeeUtxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: FUNDING_INPUT_BUDGET},
            ],
            outputs: distOutputs,
            lockTime: 0n,
            subnetworkId: SUBNETWORK_NATIVE,
            gas: 0n,
            payload: '',
            storageMass: 0n,
          };
          return finalizeWithMass(
            tx,
            [
              {...genCellUtxo, spk: genSpk, covenantId: assetCid, utxoDaa: genCellUtxo.daa ?? 0n},
              {...genFeeUtxo, spk: genFeeUtxo.spk ?? wallet.spk, utxoDaa: genFeeUtxo.daa ?? 0n},
            ],
            [1],
            fee,
            [{
              inputIndex: 0,
              ownerKey: wallet.key,
              prebuiltSignatureScript: leaderW.scriptHex,
              signatureOffsets: [leaderW.sigOffset],
            }],
          );
        }, feerateStr);
      },
      timeoutMs,
    });

    // Final >= 100 DAA selected-chain recheck across all 3 steps (prep, genesis, distribute)
    const targetDaa = BigInt(distributeStep.evidence.acceptingDaa) + REORG_RECHECK_DAA;
    const recheckDeadline = Date.now() + Math.max(timeoutMs, 90_000);
    let finalDaa = await rpc.currentDaa();
    while (finalDaa < targetDaa && Date.now() < recheckDeadline) {
      await new Promise(r => setTimeout(r, 2000));
      finalDaa = await rpc.currentDaa();
    }
    check(finalDaa >= targetDaa, `FINAL_RECHECK_DAA_TIMEOUT:${finalDaa}<${targetDaa}`);
    const stepNames = ['prep', 'genesis', 'distribute'];
    const recheckResults = await Promise.all(stepNames.map(async stepName => {
      const st = journal.steps[stepName];
      const d = deserializeDraft(st.draft);
      const ev = await acceptedAt(rpc, d.txid, st.evidence.acceptingBlock);
      matchesDraft(ev, d);
      check(ev.acceptingDaa.toString() === st.evidence.acceptingDaa, `FINAL_RECHECK_DAA_MOVED:${stepName}`);
      check(finalDaa >= ev.acceptingDaa + REORG_RECHECK_DAA, `FINAL_RECHECK_DEPTH_LOW:${stepName}`);
      return stepName;
    }));
    void recheckResults;
    journal.finalRecheckDaa = finalDaa.toString();
    writeJsonAtomic(journalPath, journal);

    console.log(JSON.stringify({
      ok: true,
      network: TN10.networkId,
      journalPath,
      assetCid,
      symbol: opts.symbol,
      name: opts.name,
      decimals: opts.decimals,
      totalSupply: totalSupply.toString(),
      finalRecheckDaa: finalDaa.toString(),
      prep: prepStep.evidence,
      genesis: genesisStep.evidence,
      distribute: distributeStep.evidence,
      cells: nextStates.map((st, idx) => ({
        outpoint: `${distributeStep.evidence.txid}:${idx}`,
        owner: st.owner,
        amount: st.amount.toString(),
      })),
    }, null, 2));
  } finally {
    wallet.close();
    rpc?.close?.();
    releaseCanonicalLock();
    releaseNamedLock();
  }
}

main().catch(err => {
  console.error(err?.stack ?? String(err));
  process.exit(1);
});
