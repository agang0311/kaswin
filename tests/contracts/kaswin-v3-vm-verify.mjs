/**
 * Offline real-VM (kaspa-txscript 2.1.0) verification & boundary calibration for Kaswin v3 (11-template M_SETTLE acyclic DAG).
 * Uses only synthetic deterministic test keys; never modifies contracts/kaswin-v3 or touches real wallets/nodes.
 *
 * Usage:
 *   KASWIN_VM_BIN=/root/kaspa/references/toolchains/rolling-vm-target/release/kaswin-rolling-vm \
 *     node tests/contracts/kaswin-v3-vm-verify.mjs
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  blake2b256,
  cat,
  check,
  covenantId,
  hex,
  le,
  massOf,
  p2pk,
  p2sh,
  pushBytes,
  pushInt,
  scriptFor,
  unhex,
} from '../../scripts/core.mjs';
import { domainHash } from '../../scripts/core/lib/blake3.js';
import { MAINNET } from '../../scripts/chain/mainnet.mjs';
import { openMemoryWallet } from '../../scripts/wallet/wallet.mjs';
import { KCC20_OWNER_SCHEME, MAINNET_KUSDT_CID } from '../../scripts/protocols/kusdt-v2/constants.mjs';
import { buildKcc20Witness, kcc20RedeemAndSpk } from '../../scripts/protocols/kusdt-v2/codec.mjs';

const VM_BIN = process.env.KASWIN_VM_BIN
  || '/root/kaspa/references/toolchains/rolling-vm-target/release/kaswin-rolling-vm';
const V3_ARTIFACTS = join(process.cwd(), 'contracts/kaswin-v3/artifacts');
const KCC20_SUFFIX = Uint8Array.from(
  Buffer.from(
    JSON.parse(readFileSync(join(process.cwd(), 'contracts/kusdt-v2/artifacts/kcc20-suffix.json'), 'utf8')).suffixHex,
    'hex',
  ),
);

const ZERO32 = '00'.repeat(32);
const ZERO32_B = new Uint8Array(32);
const SUBNETWORK_NATIVE = '00'.repeat(20);
const ASSET_CID = MAINNET_KUSDT_CID;

// Protocol constants (V3-UNIFIED-SPEC §1)
const PROTOCOL_VERSION = 0x03;
const FACTORY_DEPOSIT = 400_000_000n;
const FACTORY_STRIDE = 4;
const MANAGER_DEPOSIT = 400_000_000n;
const SHARD_KAS_DEPOSIT = 200_000_000n;
const SHARD_LEDGER_DEPOSIT = 200_000_000n;
const SHARD_VAULT_DEPOSIT = 200_000_000n;
const SHARD_KCC20_TOTAL_DEPOSIT = 400_000_000n;
const WINNER_CARRIER_MIN = 150_000_000n;
const PRICE_KAS = 100_000_000n;
const PRICE_KCC20 = 1_000_000n;
const EXEC_REWARD_KAS = 10_000_000n;
const EXEC_REWARD_KCC20 = 100_000n;
const MAX_DURATION_DAA = 315_360_000n;
const DRAW_DELAY_DAA = 100n;
const REROLL_TIMEOUT_DAA = 432_000n;
const SELF_CLAIM_WINDOW_DAA = 432_000n;
const COLLECT_BASE_RESERVE = 8_000_000n;
const COLLECT_PER_BUY_RESERVE = 20_000n;
const reserveForRc = rc => COLLECT_BASE_RESERVE + BigInt(rc - 1) * COLLECT_PER_BUY_RESERVE;
const VALUE_LIMIT = 9_000_000_000_000_000n;
const DAA_BASE = 700_000_000n;
const CLOSE_DAA = 700_005_000n;
const DEFAULT_FEE = 1_000_000n;

// Load all 11 Kaswin v3 artifacts
const TEMPLATES = {
  factory: 'KaswinV3Factory',
  m_open_kas: 'KaswinV3ManagerOpenKas',
  m_open_kcc20: 'KaswinV3ManagerOpenKcc20',
  m_collect_kas: 'KaswinV3ManagerCollectKas',
  m_collect_kcc20: 'KaswinV3ManagerCollectKcc20',
  m_sealed: 'KaswinV3ManagerSealed',
  m_settle_kas: 'KaswinV3ManagerSettleKas',
  m_settle_kcc20: 'KaswinV3ManagerSettleKcc20',
  s_open_kas: 'KaswinV3ShardOpenKas',
  s_open_kcc20: 'KaswinV3ShardOpenKcc20',
  s_frozen: 'KaswinV3ShardFrozen',
};

const T = {};
for (const [key, cname] of Object.entries(TEMPLATES)) {
  const json = JSON.parse(readFileSync(join(V3_ARTIFACTS, `${key}.json`), 'utf8'));
  const c = json.contracts[cname];
  const comp = c.compiled;
  const bytecode = Uint8Array.from(comp.bytecode);
  const tail = bytecode.slice(comp.state_span.offset + comp.state_span.len);
  check(tail[0] === 0x6c, `TAIL_BOUNDARY:${key}`);
  T[key] = {
    name: cname,
    bytecode,
    tail,
    tailLen: tail.length,
    dispatchTag: unhex(c.entries.spend.dispatch_tag, 4),
    templateHash: hex(Uint8Array.from(comp.template_hash)),
  };
}

// Deterministic synthetic wallets
const wCreator = openMemoryWallet('11'.repeat(32), { prefix: MAINNET.addressPrefix });
const wBuyer = openMemoryWallet('22'.repeat(32), { prefix: MAINNET.addressPrefix });
const wWinner = openMemoryWallet('33'.repeat(32), { prefix: MAINNET.addressPrefix });
const wActor = openMemoryWallet('44'.repeat(32), { prefix: MAINNET.addressPrefix });

const txidFor = label => createHash('sha256').update(`kaswin-v3-vm:${label}`).digest('hex');
const cidFor = label => createHash('sha256').update(`kaswin-v3-cid:${label}`).digest('hex');

const KASWIN_CID = cidFor('kaswin-global');
const MGR_CID = cidFor('manager-0');

const u16 = n => le(BigInt(n), 2);
const u32 = n => le(BigInt(n), 4);
const u64 = n => le(BigInt(n), 8);

function encodeFactoryState(roundId = 0n, stride = FACTORY_STRIDE) {
  return cat(Uint8Array.of(0x00, PROTOCOL_VERSION), u64(roundId), u16(stride));
}

function encodeMOpenState({
  roundId = 0n,
  assetCid = ZERO32,
  creatorPk = wCreator.key,
  price = PRICE_KAS,
  execReward = EXEC_REWARD_KAS,
  closeDaa = CLOSE_DAA,
  openedCount = 0,
  shardCids = [],
}) {
  check(shardCids.length === openedCount, 'M_OPEN_LEN');
  return cat(
    Uint8Array.of(0x01, PROTOCOL_VERSION),
    u64(roundId),
    unhex(assetCid, 32),
    unhex(creatorPk, 32),
    u64(price),
    u64(execReward),
    u64(closeDaa),
    u16(openedCount),
    u16(0),
    u64(0n),
    Uint8Array.of(0x00, 0x00),
    u16(0),
    ...shardCids.map(c => unhex(c, 32)),
  );
}

function encodeMCollectOrSealedState({
  stageByte = 0x04,
  roundId = 0n,
  assetCid = ZERO32,
  creatorPk = wCreator.key,
  price = PRICE_KAS,
  execReward = EXEC_REWARD_KAS,
  closeDaa = CLOSE_DAA,
  openedCount,
  cursor = 0,
  totalTickets,
  batchCount,
  shardCids,
  batchMetas,
}) {
  check(shardCids.length === openedCount && batchMetas.length === batchCount, 'M_COLLECT_SEALED_LEN');
  return cat(
    Uint8Array.of(stageByte, PROTOCOL_VERSION),
    u64(roundId),
    unhex(assetCid, 32),
    unhex(creatorPk, 32),
    u64(price),
    u64(execReward),
    u64(closeDaa),
    u16(openedCount),
    u16(cursor),
    u64(totalTickets),
    Uint8Array.of(0x00, 0x00),
    u16(batchCount),
    ...shardCids.map(c => unhex(c, 32)),
    ...batchMetas.map(m => cat(unhex(m.hash, 32), u64(m.cumTotal))),
  );
}

function encodeMSettleState({
  roundId = 0n,
  assetCid = ZERO32,
  creatorPk = wCreator.key,
  price = PRICE_KAS,
  execReward = EXEC_REWARD_KAS,
  closeDaa = CLOSE_DAA,
  remainingCount,
  totalTickets,
  decision = 1,
  winnerPk = wWinner.key,
  unlockDaa = 0n,
  shardCids,
}) {
  check(shardCids.length === remainingCount, 'M_SETTLE_LEN');
  return cat(
    Uint8Array.of(0x03, PROTOCOL_VERSION),
    u64(roundId),
    unhex(assetCid, 32),
    unhex(creatorPk, 32),
    u64(price),
    u64(execReward),
    u64(closeDaa),
    u16(remainingCount),
    u16(0),
    u64(totalTickets),
    Uint8Array.of(decision, 0x00, 0x00, 0x00),
    unhex(winnerPk, 32),
    u64(unlockDaa),
    ...shardCids.map(c => unhex(c, 32)),
  );
}

function encodeShardOpenState({
  managerCid = MGR_CID,
  roundId = 0n,
  assetCid = ZERO32,
  firstBuyerPk = wBuyer.key,
  price = PRICE_KAS,
  records,
}) {
  return cat(
    Uint8Array.of(0x11, PROTOCOL_VERSION),
    unhex(managerCid, 32),
    u64(roundId),
    unhex(assetCid, 32),
    unhex(firstBuyerPk, 32),
    u64(price),
    u16(records.length),
    ...records.map(r => cat(u32(r.cum), unhex(r.pk, 32))),
  );
}

function encodeShardFrozenState(openState, shardTickets) {
  if (shardTickets >= 3) {
    // Compact 120B frozen state: [114..116)=rc(0), [116..120)=shardTickets
    return cat(Uint8Array.of(0x12), openState.slice(1, 114), Uint8Array.of(0x00, 0x00), u32(shardTickets));
  }
  return cat(Uint8Array.of(0x12), openState.slice(1));
}

function encodeWitness(args, tplKey, redeemBytes) {
  return hex(
    cat(
      ...args.map(v => (typeof v === 'bigint' ? pushInt(v) : v instanceof Uint8Array ? pushBytes(v) : pushBytes(unhex(v)))),
      pushBytes(T[tplKey].dispatchTag),
      pushBytes(redeemBytes),
    ),
  );
}

function spkOf(redeemBytes) {
  return p2sh(hex(blake2b256(redeemBytes)));
}

function makeRecords(count, { firstPk = wBuyer.key, winnerAt = -1, winnerPk = wWinner.key, per = 1 } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    cum: (i + 1) * per,
    pk: i === 0 ? firstPk : i === winnerAt ? winnerPk : wBuyer.key,
  }));
}

function makeShardFixture(j, rc, { isKas = true, per = 1, winnerAt = -1 } = {}) {
  const assetCid = isKas ? ZERO32 : ASSET_CID;
  const price = isKas ? PRICE_KAS : PRICE_KCC20;
  const firstPk = cidFor(`first-buyer-${j}`);
  const recs = makeRecords(rc, { firstPk, winnerAt, per });
  const openState = encodeShardOpenState({
    managerCid: MGR_CID,
    assetCid,
    firstBuyerPk: firstPk,
    price,
    records: recs,
  });
  const shardTickets = recs[recs.length - 1].cum;
  const frozenState = encodeShardFrozenState(openState, shardTickets);
  const openRedeem = scriptFor(openState, T[isKas ? 's_open_kas' : 's_open_kcc20'].tail);
  const frozenRedeem = scriptFor(frozenState, T.s_frozen.tail);
  const frozenValue = isKas ? SHARD_KAS_DEPOSIT + BigInt(shardTickets) * price : SHARD_LEDGER_DEPOSIT;
  const reserve = reserveForRc(rc);
  return {
    j,
    rc,
    shardCid: cidFor(`shard-${isKas ? 'kas' : 'kcc20'}-${j}-${rc}`),
    firstPk,
    recs,
    shardTickets,
    openState,
    openHash: hex(blake2b256(openState)),
    frozenState,
    openRedeem,
    frozenRedeem,
    openSpk: spkOf(openRedeem),
    frozenSpk: spkOf(frozenRedeem),
    reserve,
    kasValue: frozenValue,
    openValue: frozenValue + reserve,
  };
}

// Synthetic PASS-A 240B proof matching M_SEALED.drawTicket (direct BE first 7B of thash % total)
function buildPassAProof(utxoDaa, nonce = 0) {
  const boundary = utxoDaa + DRAW_DELAY_DAA;
  const proof = new Uint8Array(240);
  proof.set(Uint8Array.from({ length: 32 }, (_, i) => i + 1), 0);
  proof[6] = nonce & 0xff;
  proof[5] = (nonce >> 8) & 0xff;
  proof[4] = (nonce >> 16) & 0xff;
  proof.set(u64(0n), 96);
  proof.set(u64(boundary + 5n), 104);
  proof.set(u64(10n), 112);
  proof.set(u64(0n), 216);
  proof.set(u64(boundary - 1n), 224);
  proof.set(u64(1n), 232);
  const branch = (a, b) => domainHash('SeqCommitmentMerkleBranchHash', cat(a, b));
  const open = (base, parent) =>
    branch(
      parent,
      branch(
        proof.slice(base, base + 32),
        branch(domainHash('SeqCommitMergesetContext', proof.slice(base + 64, base + 88)), proof.slice(base + 32, base + 64)),
      ),
    );
  const seq = open(32, open(152, proof.slice(120, 152)));
  return {
    proof,
    thash: proof.slice(0, 32),
    accessor: { blockHash: hex(proof.slice(0, 32)), sequenceCommitment: hex(seq) },
  };
}

function sampleBe7(thash, totalTickets) {
  let sample = 0n;
  for (let i = 0; i < 7; i++) {
    sample = (sample << 8n) | BigInt(thash[i]);
  }
  return Number(sample % BigInt(totalTickets));
}

function sampleLe7(thash, totalTickets) {
  let sample = 0n;
  for (let i = 6; i >= 0; i--) {
    sample = (sample << 8n) | BigInt(thash[i]);
  }
  return Number(sample % BigInt(totalTickets));
}

function fundUtxo(label, value = 10_000_000_000n, wallet = wActor, daa = DAA_BASE) {
  return {
    outpoint: { transactionId: txidFor(`fund-${label}`), index: 0 },
    value,
    spk: p2pk(wallet.key),
    daa,
    utxoDaa: daa,
    covenantId: null,
  };
}

function covUtxo(label, redeem, value, cid, daa = DAA_BASE, index = 0) {
  return {
    outpoint: { transactionId: txidFor(`cov-${label}`), index },
    value,
    spk: spkOf(redeem),
    daa,
    utxoDaa: daa,
    covenantId: cid,
  };
}

function kcc20Out({ amount, owner, ownerScheme }) {
  const { redeem, scriptPubKey } = kcc20RedeemAndSpk({ amount, owner, ownerScheme }, KCC20_SUFFIX);
  return { redeemBytes: redeem, spk: scriptPubKey };
}

function kcc20Utxo(label, amount, owner, ownerScheme = KCC20_OWNER_SCHEME.P2PK_SCHNORR, value = SHARD_VAULT_DEPOSIT, daa = DAA_BASE) {
  const { redeemBytes, spk } = kcc20Out({ amount, owner, ownerScheme });
  return {
    outpoint: { transactionId: txidFor(`kcc20-${label}`), index: 0 },
    value,
    spk,
    redeem: redeemBytes,
    daa,
    utxoDaa: daa,
    covenantId: ASSET_CID,
  };
}

async function buildSignedDraft({
  inputs,
  inputUtxos,
  outputs,
  lockTime = 0n,
  authorizedInputIndices = [],
  scriptInputs = [],
  signer = wActor,
}) {
  const transaction = {
    version: 1,
    inputs,
    outputs,
    lockTime,
    subnetworkId: SUBNETWORK_NATIVE,
    gas: 0n,
    payload: '',
    storageMass: 0n,
  };
  const inTotal = inputUtxos.reduce((s, u) => s + BigInt(u.value), 0n);
  const outTotal = outputs.reduce((s, o) => s + BigInt(o.value), 0n);
  const fee = inTotal - outTotal;
  const draft = {
    transaction,
    inputUtxos,
    authorizedInputIndices,
    fee,
    ...(scriptInputs.length ? { scriptInputs } : {}),
  };
  if (authorizedInputIndices.length > 0 || scriptInputs.length > 0) {
    if (signer === wActor) {
      await signer.sign(draft);
    } else {
      if (authorizedInputIndices.length > 0) {
        await wActor.sign({ ...draft, scriptInputs: [] });
      }
      if (scriptInputs.length > 0) {
        await signer.sign({ ...draft, authorizedInputIndices: [] });
      }
    }
  }
  let mass;
  try {
    mass = massOf(draft);
  } catch (err) {
    if (err?.code !== 'MASS_FEE') throw err;
    mass = { size: 0n, computeMass: 0n, transientMass: 0n, normalizedTransient: 0n, storageMass: 0n, feeMass: 0n, orderingMass: 0n, relayFloor: 0n };
  }
  transaction.storageMass = mass.storageMass;
  return { draft, mass };
}

function toVmCase(name, expect, draft, { execute, accessor = null, limited = false } = {}) {
  const t = draft.transaction;
  return {
    name,
    expect,
    limited,
    execute: execute ?? t.inputs.map((_, i) => i),
    seq: accessor ? [{ blockHash: accessor.blockHash, commitment: accessor.sequenceCommitment }] : [],
    tx: {
      version: t.version,
      lockTime: String(t.lockTime),
      subnetworkId: t.subnetworkId,
      gas: String(t.gas),
      payload: t.payload,
      inputs: t.inputs.map(i => ({
        txid: i.previousOutpoint.transactionId,
        index: i.previousOutpoint.index,
        sigscript: i.signatureScript,
        sequence: String(i.sequence),
        computeBudget: i.computeBudget,
      })),
      outputs: t.outputs.map(o => ({
        value: String(o.value),
        spkVersion: o.scriptPublicKey.version,
        spk: o.scriptPublicKey.script,
        covenant: o.covenant ?? null,
      })),
    },
    utxos: draft.inputUtxos.map(u => ({
      value: String(u.value),
      spkVersion: u.spk.version,
      spk: u.spk.script,
      daa: String(u.utxoDaa ?? u.daa),
      covenantId: u.covenantId ?? null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Build all positive and negative test cases
// ---------------------------------------------------------------------------
const records = [];
function addCase(name, expect, built, vmOpts) {
  records.push({
    name,
    expect,
    draft: built.draft,
    mass: built.mass,
    vmCase: toVmCase(name, expect, built.draft, vmOpts),
  });
}

// Helper: FACTORY -> M_OPEN_*
async function caseFactory({
  name,
  expect = 'pass',
  isKas = true,
  assetCid = isKas ? ZERO32 : ASSET_CID,
  price = isKas ? PRICE_KAS : PRICE_KCC20,
  execReward = isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
  closeDaa = CLOSE_DAA,
  nowDaa = DAA_BASE,
  lockTime = DAA_BASE,
  extraShardInput = false,
}) {
  const fState = encodeFactoryState(0n, FACTORY_STRIDE);
  const fRedeem = scriptFor(fState, T.factory.tail);
  const nextFState = encodeFactoryState(4n, FACTORY_STRIDE);
  const nextFRedeem = scriptFor(nextFState, T.factory.tail);

  const mgrTailKey = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const initMgr = encodeMOpenState({
    roundId: 0n,
    assetCid,
    creatorPk: wCreator.key,
    price,
    execReward,
    closeDaa,
    openedCount: 0,
    shardCids: [],
  });
  check(initMgr.length === 114, `INIT_MGR_114_${initMgr.length}`);
  const initMgrRedeem = scriptFor(initMgr, T[mgrTailKey].tail);

  const fUtxo = covUtxo(name + '-f', fRedeem, FACTORY_DEPOSIT, KASWIN_CID);
  const fund = fundUtxo(name + '-fund', 2_000_000_000n);
  const inputs = [
    {
      previousOutpoint: fUtxo.outpoint,
      signatureScript: encodeWitness(
        [assetCid, wCreator.key, price, execReward, closeDaa, nowDaa, BigInt(T.factory.tailLen), T[mgrTailKey].tail],
        'factory',
        fRedeem,
      ),
      sequence: 0n,
      computeBudget: 30,
    },
    { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
  ];
  const inputUtxos = [fUtxo, fund];
  let extraVal = 0n;
  if (extraShardInput) {
    const sh = makeShardFixture(0, 1, { isKas: true });
    extraVal = sh.kasValue;
    const shUtxo = covUtxo(name + '-sh', sh.openRedeem, sh.kasValue, sh.shardCid);
    inputs.push({
      previousOutpoint: shUtxo.outpoint,
      signatureScript: encodeWitness([1n, 1n, wBuyer.key, BigInt(T.s_open_kas.tailLen), 0n, 0n], 's_open_kas', sh.openRedeem),
      sequence: 0n,
      computeBudget: 50,
    });
    inputUtxos.push(shUtxo);
  }
  const outputs = [
    { value: FACTORY_DEPOSIT, scriptPublicKey: spkOf(nextFRedeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } },
    { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(initMgrRedeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } },
    { value: 1_599_000_000n + extraVal, scriptPublicKey: p2pk(wActor.key), covenant: null },
  ];
  const built = await buildSignedDraft({
    inputs,
    inputUtxos,
    outputs,
    lockTime,
    authorizedInputIndices: [1],
  });
  addCase(name, expect, built, { execute: extraShardInput ? [0, 2] : [0] });
}

await caseFactory({ name: 'POS_01_FACTORY_KAS', isKas: true });
await caseFactory({ name: 'POS_02_FACTORY_KCC20', isKas: false });
await caseFactory({ name: 'NEG_01_FACTORY_CLOSE_LE_NOW', expect: 'fail', closeDaa: DAA_BASE });
await caseFactory({ name: 'NEG_02_FACTORY_CLOSE_OVER_MAX_DUR', expect: 'fail', closeDaa: DAA_BASE + MAX_DURATION_DAA + 1n });
await caseFactory({ name: 'NEG_03_FACTORY_ASSETCID_EQ_KASWIN', expect: 'fail', isKas: false, assetCid: KASWIN_CID });
await caseFactory({ name: 'NEG_04_FACTORY_KAS_PRICE_OVER_LIMIT', expect: 'fail', isKas: true, price: (VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE - COLLECT_PER_BUY_RESERVE) / 2n + 1n });
await caseFactory({ name: 'NEG_06_MIX_FACTORY_SHARD_INPUT', expect: 'fail', isKas: true, extraShardInput: true });

// Helper: OPEN_SHARD_KAS
async function caseOpenShardKas({ name, expect = 'pass', openedCount = 0, qty = 2n, badAuthInput = false, reserveOverride = COLLECT_BASE_RESERVE }) {
  const existing = Array.from({ length: openedCount }, (_, j) => cidFor(`open-sh-${j}`));
  const mgrState = encodeMOpenState({
    assetCid: ZERO32,
    openedCount,
    shardCids: existing,
  });
  const mgrRedeem = scriptFor(mgrState, T.m_open_kas.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo(name + '-fund', 2_000_000_000n);

  const initShardState = encodeShardOpenState({
    managerCid: MGR_CID,
    assetCid: ZERO32,
    firstBuyerPk: wBuyer.key,
    price: PRICE_KAS,
    records: [{ cum: Number(qty), pk: wBuyer.key }],
  });
  const initShardRedeem = scriptFor(initShardState, T.s_open_kas.tail);
  const initShardSpk = spkOf(initShardRedeem);
  const shardOutVal = SHARD_KAS_DEPOSIT + reserveOverride + qty * PRICE_KAS;
  const newShardCid = covenantId(fund.outpoint, [{ index: 1, value: shardOutVal, spk: initShardSpk }]);

  const nextMgrState = encodeMOpenState({
    assetCid: ZERO32,
    openedCount: openedCount + 1,
    shardCids: [...existing, newShardCid],
  });
  const nextMgrRedeem = scriptFor(nextMgrState, T.m_open_kas.tail);

  const data = cat(u32(qty), unhex(wBuyer.key, 32));
  const inputs = [
    {
      previousOutpoint: mgrUtxo.outpoint,
      signatureScript: encodeWitness([1n, BigInt(T.m_open_kas.tailLen), T.s_open_kas.tail, data], 'm_open_kas', mgrRedeem),
      sequence: 0n,
      computeBudget: 600,
    },
    { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
  ];
  const outputs = [
    { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
    { value: shardOutVal, scriptPublicKey: initShardSpk, covenant: { authorizingInput: badAuthInput ? 0 : 1, covenantId: newShardCid } },
    { value: 2_000_000_000n - shardOutVal - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
  ];
  const built = await buildSignedDraft({
    inputs,
    inputUtxos: [mgrUtxo, fund],
    outputs,
    authorizedInputIndices: [1],
  });
  addCase(name, expect, built, { execute: [0] });
}

await caseOpenShardKas({ name: 'POS_03_OPEN_SHARD_KAS_0to1', openedCount: 0 });
await caseOpenShardKas({ name: 'POS_04_OPEN_SHARD_KAS_1023to1024', openedCount: 1023 });
await caseOpenShardKas({ name: 'NEG_05_OPEN_SHARD_KAS_BAD_AUTH_INPUT', expect: 'fail', openedCount: 0, badAuthInput: true });

// Helper: OPEN_SHARD_KCC20
async function caseOpenShardKcc20({ name, expect = 'pass', openedCount = 0, qty = 2n, fakeShardAtIn2 = false, reserveOverride = COLLECT_BASE_RESERVE }) {
  const existing = Array.from({ length: openedCount }, (_, j) => cidFor(`open-kcc20-sh-${j}`));
  const mgrState = encodeMOpenState({
    assetCid: fakeShardAtIn2 ? cidFor('fake-shard-cid') : ASSET_CID,
    price: PRICE_KCC20,
    execReward: EXEC_REWARD_KCC20,
    openedCount,
    shardCids: existing,
  });
  const mgrRedeem = scriptFor(mgrState, T.m_open_kcc20.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const authFund = fundUtxo(name + '-auth', 2_000_000_000n);

  const initShardState = encodeShardOpenState({
    managerCid: MGR_CID,
    assetCid: fakeShardAtIn2 ? cidFor('fake-shard-cid') : ASSET_CID,
    firstBuyerPk: wBuyer.key,
    price: PRICE_KCC20,
    records: [{ cum: Number(qty), pk: wBuyer.key }],
  });
  const initShardRedeem = scriptFor(initShardState, T.s_open_kcc20.tail);
  const initShardSpk = spkOf(initShardRedeem);
  const ledgerOutVal = SHARD_LEDGER_DEPOSIT + reserveOverride;
  const newShardCid = covenantId(authFund.outpoint, [{ index: 1, value: ledgerOutVal, spk: initShardSpk }]);

  const tokenSpend = qty * PRICE_KCC20;
  const kccInAmt = tokenSpend + 500_000n;
  let in2Utxo;
  let in2SigScript;
  let scriptInputs = [];
  if (fakeShardAtIn2) {
    const fakeSh = makeShardFixture(99, 1, { isKas: false });
    in2Utxo = covUtxo(name + '-fakesh', fakeSh.openRedeem, SHARD_LEDGER_DEPOSIT, cidFor('fake-shard-cid'));
    in2SigScript = encodeWitness([1n, 1n, wBuyer.key, BigInt(T.s_open_kcc20.tailLen), 0n, 0n], 's_open_kcc20', fakeSh.openRedeem);
  } else {
    in2Utxo = kcc20Utxo(name + '-kcc', kccInAmt, wActor.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, 300_000_000n);
  }

  const vaultOut = kcc20Out({ amount: tokenSpend, owner: newShardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID });
  const changeKccOut = kcc20Out({ amount: 500_000n, owner: wActor.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR });
  if (!fakeShardAtIn2) {
    const wKcc = buildKcc20Witness({
      nextStates: [
        { amount: tokenSpend, owner: newShardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID },
        { amount: 500_000n, owner: wActor.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
      ],
      redeemBytes: in2Utxo.redeem,
      leader: true,
      ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR,
    });
    in2SigScript = wKcc.scriptHex;
    scriptInputs = [{ inputIndex: 2, prebuiltSignatureScript: wKcc.scriptHex, signatureOffsets: [wKcc.sigOffset], ownerKey: wActor.key }];
  }

  const nextMgrState = encodeMOpenState({
    assetCid: fakeShardAtIn2 ? cidFor('fake-shard-cid') : ASSET_CID,
    price: PRICE_KCC20,
    execReward: EXEC_REWARD_KCC20,
    openedCount: openedCount + 1,
    shardCids: [...existing, newShardCid],
  });
  const nextMgrRedeem = scriptFor(nextMgrState, T.m_open_kcc20.tail);

  const data = cat(u32(qty), unhex(wBuyer.key, 32));
  const built = await buildSignedDraft({
    inputs: [
      {
        previousOutpoint: mgrUtxo.outpoint,
        signatureScript: encodeWitness([1n, BigInt(T.m_open_kcc20.tailLen), T.s_open_kcc20.tail, data], 'm_open_kcc20', mgrRedeem),
        sequence: 0n,
        computeBudget: 600,
      },
      { previousOutpoint: authFund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      { previousOutpoint: in2Utxo.outpoint, signatureScript: in2SigScript, sequence: 0n, computeBudget: 40 },
    ],
    inputUtxos: [mgrUtxo, authFund, in2Utxo],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: ledgerOutVal, scriptPublicKey: initShardSpk, covenant: { authorizingInput: 1, covenantId: newShardCid } },
      { value: SHARD_VAULT_DEPOSIT, scriptPublicKey: vaultOut.spk, covenant: { authorizingInput: 2, covenantId: ASSET_CID } },
      { value: 100_000_000n, scriptPublicKey: changeKccOut.spk, covenant: { authorizingInput: 2, covenantId: ASSET_CID } },
      { value: 2_000_000_000n + in2Utxo.value - ledgerOutVal - SHARD_VAULT_DEPOSIT - 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
    ],
    authorizedInputIndices: [1],
    scriptInputs,
  });
  addCase(name, expect, built, { execute: fakeShardAtIn2 ? [0] : [0, 2] });
}

await caseOpenShardKcc20({ name: 'POS_05_OPEN_SHARD_KCC20_0to1', openedCount: 0 });
await caseOpenShardKcc20({ name: 'POS_06_OPEN_SHARD_KCC20_1023to1024', openedCount: 1023 });
await caseOpenShardKcc20({ name: 'NEG_08_OPEN_SHARD_KCC20_FAKE_SHARD_AT_IN2', expect: 'fail', openedCount: 0, fakeShardAtIn2: true });

// BUY_KAS (31->32 typical & 1023->1024 full)
async function caseBuyKas(name, rc, { expect = 'pass', addReserve = COLLECT_PER_BUY_RESERVE } = {}) {
  const sh = makeShardFixture(0, rc, { isKas: true });
  const shUtxo = covUtxo(name + '-sh', sh.openRedeem, sh.openValue, sh.shardCid);
  const fund = fundUtxo(name + '-fund', 2_000_000_000n);
  const qty = 2n;
  const newTickets = BigInt(sh.shardTickets) + qty;
  const nextState = encodeShardOpenState({
    managerCid: MGR_CID,
    assetCid: ZERO32,
    firstBuyerPk: sh.firstPk,
    price: PRICE_KAS,
    records: [...sh.recs, { cum: Number(newTickets), pk: wBuyer.key }],
  });
  const nextRedeem = scriptFor(nextState, T.s_open_kas.tail);
  const outVal = SHARD_KAS_DEPOSIT + sh.reserve + addReserve + newTickets * PRICE_KAS;
  const built = await buildSignedDraft({
    inputs: [
      {
        previousOutpoint: shUtxo.outpoint,
        signatureScript: encodeWitness([1n, qty, wBuyer.key, BigInt(T.s_open_kas.tailLen), 0n, 0n], 's_open_kas', sh.openRedeem),
        sequence: 0n,
        computeBudget: 300,
      },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [shUtxo, fund],
    outputs: [
      { value: outVal, scriptPublicKey: spkOf(nextRedeem), covenant: { authorizingInput: 0, covenantId: sh.shardCid } },
      { value: 2_000_000_000n + sh.openValue - outVal - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
    ],
    authorizedInputIndices: [1],
  });
  addCase(name, expect, built, { execute: [0] });
}

await caseBuyKas('POS_07a_BUY_KAS_31to32', 31);
await caseBuyKas('POS_07b_BUY_KAS_1023to1024', 1023);

// BUY_KCC20 (31->32 typical & 1023->1024 full)
async function caseBuyKcc20(name, rc, { expect = 'pass', addReserve = COLLECT_PER_BUY_RESERVE } = {}) {
  const sh = makeShardFixture(0, rc, { isKas: false });
  const shUtxo = covUtxo(name + '-sh', sh.openRedeem, sh.openValue, sh.shardCid);
  const oldVaultAmt = BigInt(sh.shardTickets) * PRICE_KCC20;
  const vaultUtxo = kcc20Utxo(name + '-vault', oldVaultAmt, sh.shardCid, KCC20_OWNER_SCHEME.OWNER_COVENANT_ID, SHARD_VAULT_DEPOSIT);
  const qty = 2n;
  const deltaAmt = qty * PRICE_KCC20;
  const buyerKccAmt = deltaAmt + 500_000n;
  const buyerKccUtxo = kcc20Utxo(name + '-in', buyerKccAmt, wActor.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, 300_000_000n);
  const fund = fundUtxo(name + '-fund', 1_000_000_000n);

  const newTickets = BigInt(sh.shardTickets) + qty;
  const nextState = encodeShardOpenState({
    managerCid: MGR_CID,
    assetCid: ASSET_CID,
    firstBuyerPk: sh.firstPk,
    price: PRICE_KCC20,
    records: [...sh.recs, { cum: Number(newTickets), pk: wBuyer.key }],
  });
  const nextRedeem = scriptFor(nextState, T.s_open_kcc20.tail);

  const newVaultOut = kcc20Out({
    amount: oldVaultAmt + deltaAmt,
    owner: sh.shardCid,
    ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID,
  });
  const changeKccOut = kcc20Out({
    amount: buyerKccAmt - deltaAmt,
    owner: wActor.key,
    ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR,
  });
  const wVault = buildKcc20Witness({
    nextStates: [
      { amount: oldVaultAmt + deltaAmt, owner: sh.shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID },
      { amount: buyerKccAmt - deltaAmt, owner: wActor.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
    ],
    redeemBytes: vaultUtxo.redeem,
    leader: true,
    ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID,
  });
  const wBuyerKcc = buildKcc20Witness({
    redeemBytes: buyerKccUtxo.redeem,
    leader: false,
    ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR,
  });

  const built = await buildSignedDraft({
    inputs: [
      {
        previousOutpoint: shUtxo.outpoint,
        signatureScript: encodeWitness([1n, qty, wBuyer.key, BigInt(T.s_open_kcc20.tailLen), 0n, 0n], 's_open_kcc20', sh.openRedeem),
        sequence: 0n,
        computeBudget: 300,
      },
      { previousOutpoint: vaultUtxo.outpoint, signatureScript: wVault.scriptHex, sequence: 0n, computeBudget: 30 },
      { previousOutpoint: buyerKccUtxo.outpoint, signatureScript: wBuyerKcc.scriptHex, sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [shUtxo, vaultUtxo, buyerKccUtxo, fund],
    outputs: [
      { value: sh.openValue + addReserve, scriptPublicKey: spkOf(nextRedeem), covenant: { authorizingInput: 0, covenantId: sh.shardCid } },
      { value: SHARD_VAULT_DEPOSIT, scriptPublicKey: newVaultOut.spk, covenant: { authorizingInput: 1, covenantId: ASSET_CID } },
      { value: 100_000_000n, scriptPublicKey: changeKccOut.spk, covenant: { authorizingInput: 1, covenantId: ASSET_CID } },
      { value: 1_000_000_000n + buyerKccUtxo.value - addReserve - 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
    ],
    authorizedInputIndices: [3],
    scriptInputs: [{ inputIndex: 2, prebuiltSignatureScript: wBuyerKcc.scriptHex, signatureOffsets: [wBuyerKcc.sigOffset], ownerKey: wActor.key }],
  });
  addCase(name, expect, built, { execute: [0, 1, 2] });
}

await caseBuyKcc20('POS_08a_BUY_KCC20_31to32', 31);
await caseBuyKcc20('POS_08b_BUY_KCC20_1023to1024', 1023);

// EMPTY_CLOSE (KAS & KCC20)
for (const isKas of [true, false]) {
  const name = isKas ? 'POS_09_EMPTY_CLOSE_KAS' : 'POS_10_EMPTY_CLOSE_KCC20';
  const tplKey = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const mgrState = encodeMOpenState({
    assetCid: isKas ? ZERO32 : ASSET_CID,
    price: isKas ? PRICE_KAS : PRICE_KCC20,
    execReward: isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
    openedCount: 0,
    shardCids: [],
  });
  const mgrRedeem = scriptFor(mgrState, T[tplKey].tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo(name + '-fund', 100_000_000n);
  const built = await buildSignedDraft({
    inputs: [
      {
        previousOutpoint: mgrUtxo.outpoint,
        signatureScript: encodeWitness([2n, 0n, new Uint8Array(0), new Uint8Array(0)], tplKey, mgrRedeem),
        sequence: 0n,
        computeBudget: 30,
      },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key), covenant: null },
      { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
    ],
    lockTime: CLOSE_DAA,
    authorizedInputIndices: [1],
  });
  addCase(name, 'pass', built, { execute: [0] });
}

// START_COLLECT (M_OPEN_* -> M_COLLECT_*)
async function caseStartCollect({
  name,
  expect = 'pass',
  isKas = true,
  openedCount = 1,
  lockTime = CLOSE_DAA,
  mixShard = false,
}) {
  const tplKey = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const collectKey = isKas ? 'm_collect_kas' : 'm_collect_kcc20';
  const assetCid = isKas ? ZERO32 : ASSET_CID;
  const price = isKas ? PRICE_KAS : PRICE_KCC20;
  const execReward = isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20;
  const shardCids = Array.from({ length: openedCount }, (_, j) => cidFor(`sc-sh-${j}`));

  const mgrState = encodeMOpenState({ assetCid, price, execReward, openedCount, shardCids });
  const mgrRedeem = scriptFor(mgrState, T[tplKey].tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  const nextState = encodeMCollectOrSealedState({
    stageByte: 0x04,
    assetCid,
    price,
    execReward,
    openedCount,
    cursor: 0,
    totalTickets: 0n,
    batchCount: 0,
    shardCids,
    batchMetas: [],
  });
  const nextRedeem = scriptFor(nextState, T[collectKey].tail);
  const fund = fundUtxo(name + '-fund', 100_000_000n);

  const inputs = [
    {
      previousOutpoint: mgrUtxo.outpoint,
      signatureScript: encodeWitness([3n, 0n, T[collectKey].tail, new Uint8Array(0)], tplKey, mgrRedeem),
      sequence: 0n,
      computeBudget: 100,
    },
    { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
  ];
  const inputUtxos = [mgrUtxo, fund];
  const outputs = [
    { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
    { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
  ];
  if (mixShard) {
    const sh = makeShardFixture(0, 1, { isKas });
    const shUtxo = covUtxo(name + '-sh', sh.openRedeem, sh.kasValue, sh.shardCid);
    inputs.push({ previousOutpoint: shUtxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 });
    inputUtxos.push(shUtxo);
    outputs.push({ value: sh.kasValue, scriptPublicKey: sh.openSpk, covenant: { authorizingInput: 2, covenantId: sh.shardCid } });
  }
  const built = await buildSignedDraft({
    inputs,
    inputUtxos,
    outputs,
    lockTime,
    authorizedInputIndices: [1],
  });
  addCase(name, expect, built, { execute: [0] });
}

await caseStartCollect({ name: 'POS_10a_START_COLLECT_KAS_1', isKas: true, openedCount: 1 });
await caseStartCollect({ name: 'POS_10b_START_COLLECT_KAS_1024', isKas: true, openedCount: 1024 });
await caseStartCollect({ name: 'POS_10c_START_COLLECT_KCC20_1024', isKas: false, openedCount: 1024 });
await caseStartCollect({ name: 'NEG_20_START_COLLECT_EARLY', expect: 'fail', isKas: true, openedCount: 1, lockTime: CLOSE_DAA - 1n });
await caseStartCollect({ name: 'NEG_21_START_COLLECT_MIX_SHARD', expect: 'fail', isKas: true, openedCount: 1, mixShard: true });

// Prebuild reusable 1024-record shard templates for j=0..1023
const sh1024Kas0 = makeShardFixture(0, 1024, { isKas: true });
const sh1024Kcc0 = makeShardFixture(0, 1024, { isKas: false });

const poolCache = new Map();
function makeShardPool(count, rc, { isKas = true } = {}) {
  const key = `${count}:${rc}:${isKas}`;
  if (poolCache.has(key)) return poolCache.get(key);
  const base = rc === 1024 ? (isKas ? sh1024Kas0 : sh1024Kcc0) : makeShardFixture(0, rc, { isKas });
  const res = Array.from({ length: count }, (_, j) => {
    if (j === 0) return base;
    const firstPk = cidFor(`pool-fb-${isKas ? 'kas' : 'kcc'}-${j}`);
    const openState = new Uint8Array(base.openState);
    openState.set(unhex(firstPk, 32), 74);
    openState.set(unhex(firstPk, 32), 120);
    const frozenState = encodeShardFrozenState(openState, base.shardTickets);
    const openRedeem = scriptFor(openState, T[isKas ? 's_open_kas' : 's_open_kcc20'].tail);
    const frozenRedeem = scriptFor(frozenState, T.s_frozen.tail);
    return {
      ...base,
      j,
      shardCid: cidFor(`pool-cid-${isKas ? 'kas' : 'kcc'}-${j}-${rc}`),
      firstPk,
      recs: base.recs.map((r, idx) => (idx === 0 ? { ...r, pk: firstPk } : r)),
      openState,
      openHash: hex(blake2b256(openState)),
      frozenState,
      openRedeem,
      frozenRedeem,
      openSpk: spkOf(openRedeem),
      frozenSpk: spkOf(frozenRedeem),
    };
  });
  poolCache.set(key, res);
  return res;
}

function buildBatchMetas(pool, batchSize, limitCount = pool.length) {
  const metas = [];
  let runningTotal = 0n;
  for (let start = 0; start < limitCount; start += batchSize) {
    const end = Math.min(start + batchSize, limitCount);
    const rawParts = [];
    for (let j = start; j < end; j++) {
      runningTotal += BigInt(pool[j].shardTickets);
      rawParts.push(cat(unhex(pool[j].openHash, 32), u64(runningTotal)));
    }
    const batchRaw = cat(...rawParts);
    metas.push({
      hash: hex(blake2b256(batchRaw)),
      cumTotal: runningTotal,
      batchRaw,
      k: end - start,
    });
  }
  return { metas, totalTickets: runningTotal };
}

// Helper: COLLECT_BATCH (M_COLLECT_KAS / M_COLLECT_KCC20)
async function caseCollectBatch({
  name,
  expect = 'pass',
  isKas = true,
  openedCount = 1024,
  rc = 1024,
  cursor,
  k,
  preBatchSize = k,
  sOpenAction = 2n,
  zeroFundInput = false,
  withRewardOutput = true,
  rewardOutOverride = null,
  shardOutDelta = 0n,
  lockTime = CLOSE_DAA,
  mixFrozenInput = false,
  mixSecondManager = false,
  badTailOff = false,
}) {
  const pool = makeShardPool(openedCount, rc, { isKas });
  const assetCid = isKas ? ZERO32 : ASSET_CID;
  const price = isKas ? PRICE_KAS : PRICE_KCC20;
  const execReward = isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20;
  const tplKey = isKas ? 'm_collect_kas' : 'm_collect_kcc20';
  const sOpenKey = isKas ? 's_open_kas' : 's_open_kcc20';

  const { metas: preMetas, totalTickets: cum } = buildBatchMetas(pool, preBatchSize, cursor);
  const mgrState = encodeMCollectOrSealedState({
    stageByte: 0x04,
    assetCid,
    price,
    execReward,
    openedCount,
    cursor,
    totalTickets: cum,
    batchCount: preMetas.length,
    shardCids: pool.map(s => s.shardCid),
    batchMetas: preMetas,
  });
  const mgrRedeem = scriptFor(mgrState, T[tplKey].tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  const newCursor = cursor + k;
  const isFinal = newCursor === openedCount;
  let runningTotal = cum;
  const batchRawParts = [];
  for (let j = 0; j < k; j++) {
    runningTotal += BigInt(pool[cursor + j].shardTickets);
    batchRawParts.push(cat(unhex(pool[cursor + j].openHash, 32), u64(runningTotal)));
  }
  const batchEntry = { hash: hex(blake2b256(cat(...batchRawParts))), cumTotal: runningTotal };

  let nextMgrRedeem;
  let extraBytes;
  let ownTailBytes;
  if (!isFinal) {
    extraBytes = new Uint8Array(0);
    ownTailBytes = BigInt(T[tplKey].tailLen);
    const nextState = encodeMCollectOrSealedState({
      stageByte: 0x04,
      assetCid,
      price,
      execReward,
      openedCount,
      cursor: newCursor,
      totalTickets: runningTotal,
      batchCount: preMetas.length + 1,
      shardCids: pool.map(s => s.shardCid),
      batchMetas: [...preMetas, batchEntry],
    });
    nextMgrRedeem = scriptFor(nextState, T[tplKey].tail);
  } else {
    ownTailBytes = 0n;
    if (runningTotal >= 3n) {
      extraBytes = T.m_sealed.tail;
      const nextState = encodeMCollectOrSealedState({
        stageByte: 0x02,
        assetCid,
        price,
        execReward,
        openedCount,
        cursor: 0,
        totalTickets: runningTotal,
        batchCount: preMetas.length + 1,
        shardCids: pool.map(s => s.shardCid),
        batchMetas: [...preMetas, batchEntry],
      });
      nextMgrRedeem = scriptFor(nextState, T.m_sealed.tail);
    } else {
      const settleKey = isKas ? 'm_settle_kas' : 'm_settle_kcc20';
      extraBytes = T[settleKey].tail;
      const nextState = encodeMSettleState({
        assetCid,
        price,
        execReward,
        remainingCount: openedCount,
        totalTickets: runningTotal,
        decision: 2,
        winnerPk: ZERO32,
        unlockDaa: 0n,
        shardCids: pool.map(s => s.shardCid),
      });
      nextMgrRedeem = scriptFor(nextState, T[settleKey].tail);
    }
  }

  // Zero-copy offset of T.s_frozen.tail inside input 0 scriptSig: [ownTailBytes, T.s_frozen.tail, extraBytes, data]
  const preTailLen = pushInt(ownTailBytes).length;
  const tailPushPrefixLen = pushBytes(T.s_frozen.tail).length - T.s_frozen.tail.length;
  const tailOff = BigInt(preTailLen + tailPushPrefixLen);
  const tailLen = BigInt(T.s_frozen.tail.length);

  const shardInputs = [];
  const shardUtxos = [];
  const shardOutputs = [];
  const rLens = [];
  let totalReserve = 0n;
  for (let j = 0; j < k; j++) {
    const sh = pool[cursor + j];
    const useFrozen = mixFrozenInput && j === 0;
    const inRedeem = useFrozen ? sh.frozenRedeem : sh.openRedeem;
    const inVal = useFrozen ? sh.kasValue : sh.openValue;
    const useOff = badTailOff && j === 0 ? tailOff + 1n : tailOff;
    const inSig = useFrozen
      ? encodeWitness([], 's_frozen', inRedeem)
      : encodeWitness([sOpenAction, 0n, ZERO32_B, 0n, useOff, tailLen], sOpenKey, inRedeem);
    const outVal = sh.kasValue + (j === 0 ? shardOutDelta : 0n);
    totalReserve += inVal - outVal;
    shardInputs.push({ previousOutpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, signatureScript: inSig, sequence: 0n, computeBudget: 500 });
    shardUtxos.push({ outpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, value: inVal, spk: useFrozen ? sh.frozenSpk : sh.openSpk, daa: DAA_BASE, utxoDaa: DAA_BASE, covenantId: sh.shardCid });
    shardOutputs.push({ value: outVal, scriptPublicKey: sh.frozenSpk, covenant: { authorizingInput: 1 + j, covenantId: sh.shardCid } });
    rLens.push(u32(inRedeem.length));
  }

  const data = cat(u16(k), u32(T[sOpenKey].tailLen), ...rLens);
  const inputs = [
    {
      previousOutpoint: mgrUtxo.outpoint,
      signatureScript: encodeWitness([ownTailBytes, T.s_frozen.tail, extraBytes, data], tplKey, mgrRedeem),
      sequence: 0n,
      computeBudget: 1500,
    },
    ...shardInputs,
  ];
  const inputUtxos = [mgrUtxo, ...shardUtxos];
  let authorizedInputIndices = [];
  if (!zeroFundInput) {
    const fund = fundUtxo(name + '-fund', 100_000_000n);
    inputs.push({ previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 });
    inputUtxos.push(fund);
    authorizedInputIndices = [1 + k];
  }
  if (mixSecondManager) {
    const mgr2Utxo = covUtxo(name + '-mgr2', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
    inputs.push({ previousOutpoint: mgr2Utxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 });
    inputUtxos.push(mgr2Utxo);
  }
  const outputs = [
    { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
    ...shardOutputs,
  ];
  if (!zeroFundInput) {
    outputs.push({
      value: 100_000_000n + totalReserve + (mixSecondManager ? MANAGER_DEPOSIT : 0n) - DEFAULT_FEE,
      scriptPublicKey: p2pk(wActor.key),
      covenant: null,
    });
  } else if (withRewardOutput) {
    outputs.push({
      value: rewardOutOverride ?? (totalReserve - DEFAULT_FEE),
      scriptPublicKey: p2pk(wActor.key),
      covenant: null,
    });
  }
  const built = await buildSignedDraft({
    inputs,
    inputUtxos,
    outputs,
    lockTime,
    authorizedInputIndices,
  });
  addCase(name, expect, built, { execute: Array.from({ length: 1 + k }, (_, idx) => idx) });
}

// 1024x1024 COLLECT_BATCH: k=1,2,3,4 (realistic batchCount=256/341) + extreme batchCount=1023->1024 (73,842B)
await caseCollectBatch({ name: 'POS_11a_COLLECT_KAS_1024x1024_k1_SEALED_bc256', isKas: true, openedCount: 1024, rc: 1024, cursor: 1023, k: 1, preBatchSize: 4 });
await caseCollectBatch({ name: 'POS_11b_COLLECT_KAS_1024x1024_k2_MID_bc256', isKas: true, openedCount: 1024, rc: 1024, cursor: 1020, k: 2, preBatchSize: 4 });
await caseCollectBatch({ name: 'POS_11c_COLLECT_KAS_1024x1024_k3_MID_bc341', isKas: true, openedCount: 1024, rc: 1024, cursor: 1018, k: 3, preBatchSize: 3 });
await caseCollectBatch({ name: 'POS_11d_COLLECT_KAS_1024x1024_k4_SEALED_bc256', isKas: true, openedCount: 1024, rc: 1024, cursor: 1020, k: 4, preBatchSize: 4 });
await caseCollectBatch({ name: 'POS_11d2_COLLECT_KAS_1024x1024_k1_SEALED_MAX73842B', isKas: true, openedCount: 1024, rc: 1024, cursor: 1023, k: 1, preBatchSize: 1 });
await caseCollectBatch({ name: 'POS_11e_COLLECT_KAS_8x1_k8_SEALED', isKas: true, openedCount: 8, rc: 1, cursor: 0, k: 8 });
await caseCollectBatch({ name: 'POS_11f_COLLECT_KCC20_1024x1024_k1_SEALED_bc256', isKas: false, openedCount: 1024, rc: 1024, cursor: 1023, k: 1, preBatchSize: 4 });
await caseCollectBatch({ name: 'POS_11g_COLLECT_KCC20_1024x1024_k2_MID_bc256', isKas: false, openedCount: 1024, rc: 1024, cursor: 1020, k: 2, preBatchSize: 4 });
await caseCollectBatch({ name: 'POS_11h_COLLECT_KCC20_1024x1024_k3_MID_bc341', isKas: false, openedCount: 1024, rc: 1024, cursor: 1018, k: 3, preBatchSize: 3 });
await caseCollectBatch({ name: 'POS_11i_COLLECT_KCC20_1024x1024_k4_SEALED_bc256', isKas: false, openedCount: 1024, rc: 1024, cursor: 1020, k: 4, preBatchSize: 4 });
await caseCollectBatch({ name: 'POS_11i2_COLLECT_KCC20_1024x1024_k1_SEALED_MAX73842B', isKas: false, openedCount: 1024, rc: 1024, cursor: 1023, k: 1, preBatchSize: 1 });
await caseCollectBatch({ name: 'POS_11j_COLLECT_KCC20_8x1_k8_SEALED', isKas: false, openedCount: 8, rc: 1, cursor: 0, k: 8 });
await caseCollectBatch({ name: 'POS_11k_COLLECT_KAS_REFUND_2x1_k2', isKas: true, openedCount: 2, rc: 1, cursor: 0, k: 2 });

await caseCollectBatch({ name: 'NEG_09_MIX_COLLECT_WITH_FROZEN_SHARD', expect: 'fail', isKas: true, openedCount: 4, rc: 1, cursor: 0, k: 2, mixFrozenInput: true });
await caseCollectBatch({ name: 'NEG_11_DUP_MANAGER_INPUT', expect: 'fail', isKas: true, openedCount: 4, rc: 1, cursor: 0, k: 2, mixSecondManager: true });
await caseCollectBatch({ name: 'NEG_26_S_OPEN_COLLECT_BAD_TAILOFF', expect: 'fail', isKas: true, openedCount: 4, rc: 1, cursor: 0, k: 2, badTailOff: true });

// DRAW & REROLL on 1024x1024 M_SEALED (batchCount=256 k=4, batchCount=128 k=8, batchCount=1024 k=1)
async function caseDrawAndReroll({ batchSize, label, runExtraNegatives = false }) {
  const pool = makeShardPool(1024, 1024, { isKas: true });
  const { metas, totalTickets: cum } = buildBatchMetas(pool, batchSize, 1024);
  const sealedState = encodeMCollectOrSealedState({
    stageByte: 0x02,
    assetCid: ZERO32,
    openedCount: 1024,
    cursor: 0,
    totalTickets: cum,
    batchCount: metas.length,
    shardCids: pool.map(s => s.shardCid),
    batchMetas: metas,
  });
  const sealedRedeem = scriptFor(sealedState, T.m_sealed.tail);
  const sealedUtxo = covUtxo(`sealed-${label}`, sealedRedeem, MANAGER_DEPOSIT, MGR_CID);

  const { proof, thash, accessor } = buildPassAProof(DAA_BASE, 7);
  const t = sampleBe7(thash, Number(cum));
  const globalJ = Math.floor(t / 1024);
  const b = Math.floor(globalJ / batchSize);
  const j = globalJ % batchSize;
  const i = t % 1024;
  const sh = pool[globalJ];
  const winnerPk = hex(sh.openState.slice(116 + 36 * i + 4, 116 + 36 * i + 36));
  const settleState = encodeMSettleState({
    assetCid: ZERO32,
    remainingCount: 1024,
    totalTickets: cum,
    decision: 1,
    winnerPk,
    unlockDaa: 0n,
    shardCids: pool.map(s => s.shardCid),
  });
  const settleRedeem = scriptFor(settleState, T.m_settle_kas.tail);

  // Valid DRAW
  {
    const fund = fundUtxo(`draw-${label}-fund`, 100_000_000n);
    const data = cat(proof, u16(b), u16(metas[b].k), u16(j), u16(i), metas[b].batchRaw, sh.openState);
    const built = await buildSignedDraft({
      inputs: [
        {
          previousOutpoint: sealedUtxo.outpoint,
          signatureScript: encodeWitness([1n, T.m_settle_kas.tail, data], 'm_sealed', sealedRedeem),
          sequence: DRAW_DELAY_DAA,
          computeBudget: 1000,
        },
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [sealedUtxo, fund],
      outputs: [
        { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(settleRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
        { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
      ],
      authorizedInputIndices: [1],
    });
    addCase(`POS_12_DRAW_1024x1024_${label}`, 'pass', built, { execute: [0], accessor });
  }

  // Valid REROLL
  {
    const fund = fundUtxo(`reroll-${label}-fund`, 100_000_000n);
    const built = await buildSignedDraft({
      inputs: [
        {
          previousOutpoint: sealedUtxo.outpoint,
          signatureScript: encodeWitness([2n, new Uint8Array(0), new Uint8Array(0)], 'm_sealed', sealedRedeem),
          sequence: REROLL_TIMEOUT_DAA,
          computeBudget: 500,
        },
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [sealedUtxo, fund],
      outputs: [
        { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(sealedRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
        { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
      ],
      authorizedInputIndices: [1],
    });
    addCase(`POS_13_REROLL_1024_${label}`, 'pass', built, { execute: [0] });
  }

  if (runExtraNegatives) {
    // NEG: DRAW with unreversed LE thash picking wrong j/i
    {
      const tLe = sampleLe7(thash, Number(cum));
      const gJ = Math.floor(tLe / 1024);
      const bLe = Math.floor(gJ / batchSize);
      const jLe = gJ % batchSize;
      const iLe = tLe % 1024;
      const shLe = pool[gJ];
      const wPkLe = hex(shLe.openState.slice(116 + 36 * iLe + 4, 116 + 36 * iLe + 36));
      const dStateLe = encodeMSettleState({
        assetCid: ZERO32,
        remainingCount: 1024,
        totalTickets: cum,
        decision: 1,
        winnerPk: wPkLe,
        unlockDaa: 0n,
        shardCids: pool.map(s => s.shardCid),
      });
      const fund = fundUtxo('draw-bad-le', 100_000_000n);
      const data = cat(proof, u16(bLe), u16(metas[bLe].k), u16(jLe), u16(iLe), metas[bLe].batchRaw, shLe.openState);
      const built = await buildSignedDraft({
        inputs: [
          {
            previousOutpoint: sealedUtxo.outpoint,
            signatureScript: encodeWitness([1n, T.m_settle_kas.tail, data], 'm_sealed', sealedRedeem),
            sequence: DRAW_DELAY_DAA,
            computeBudget: 1000,
          },
          { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
        ],
        inputUtxos: [sealedUtxo, fund],
        outputs: [
          { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(scriptFor(dStateLe, T.m_settle_kas.tail)), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
          { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
        ],
        authorizedInputIndices: [1],
      });
      addCase('NEG_12_DRAW_UNREVERSED_THASH', 'fail', built, { execute: [0], accessor });
    }

    // NEG: DRAW with ageDaa = 99 < 100
    {
      const fund = fundUtxo('draw-early', 100_000_000n);
      const data = cat(proof, u16(b), u16(metas[b].k), u16(j), u16(i), metas[b].batchRaw, sh.openState);
      const built = await buildSignedDraft({
        inputs: [
          {
            previousOutpoint: sealedUtxo.outpoint,
            signatureScript: encodeWitness([1n, T.m_settle_kas.tail, data], 'm_sealed', sealedRedeem),
            sequence: 99n,
            computeBudget: 1000,
          },
          { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
        ],
        inputUtxos: [sealedUtxo, fund],
        outputs: [
          { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(settleRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
          { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
        ],
        authorizedInputIndices: [1],
      });
      addCase('NEG_13_DRAW_BEFORE_100_DAA', 'fail', built, { execute: [0], accessor });
    }

    // NEG: M_SEALED mixing shard input
    {
      const sh0 = pool[0];
      const shUtxo = covUtxo('sealed-mix-sh', sh0.frozenRedeem, sh0.kasValue, sh0.shardCid);
      const fund = fundUtxo('sealed-mix-fund', 100_000_000n);
      const built = await buildSignedDraft({
        inputs: [
          {
            previousOutpoint: sealedUtxo.outpoint,
            signatureScript: encodeWitness([2n, new Uint8Array(0), new Uint8Array(0)], 'm_sealed', sealedRedeem),
            sequence: REROLL_TIMEOUT_DAA,
            computeBudget: 500,
          },
          { previousOutpoint: shUtxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
          { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
        ],
        inputUtxos: [sealedUtxo, shUtxo, fund],
        outputs: [
          { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(sealedRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
          { value: sh0.kasValue, scriptPublicKey: sh0.frozenSpk, covenant: { authorizingInput: 1, covenantId: sh0.shardCid } },
          { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
        ],
        authorizedInputIndices: [2],
      });
      addCase('NEG_07_MIX_M_SEALED_SHARD_INPUT', 'fail', built, { execute: [0] });
    }

    // NEG: DRAW tamper batchRaw
    {
      const fund = fundUtxo('draw-tamper-raw', 100_000_000n);
      const badRaw = new Uint8Array(metas[b].batchRaw);
      badRaw[0] ^= 0xff;
      const data = cat(proof, u16(b), u16(metas[b].k), u16(j), u16(i), badRaw, sh.openState);
      const built = await buildSignedDraft({
        inputs: [
          {
            previousOutpoint: sealedUtxo.outpoint,
            signatureScript: encodeWitness([1n, T.m_settle_kas.tail, data], 'm_sealed', sealedRedeem),
            sequence: DRAW_DELAY_DAA,
            computeBudget: 1000,
          },
          { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
        ],
        inputUtxos: [sealedUtxo, fund],
        outputs: [
          { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(settleRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
          { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
        ],
        authorizedInputIndices: [1],
      });
      addCase('NEG_22_DRAW_TAMPER_BATCH_RAW', 'fail', built, { execute: [0], accessor });
    }

    // NEG: DRAW forge k'
    {
      const fund = fundUtxo('draw-forge-k', 100_000_000n);
      const forgedK = metas[b].k - 1;
      const forgedRaw = metas[b].batchRaw.slice(0, 40 * forgedK);
      const data = cat(proof, u16(b), u16(forgedK), u16(Math.min(j, forgedK - 1)), u16(i), forgedRaw, sh.openState);
      const built = await buildSignedDraft({
        inputs: [
          {
            previousOutpoint: sealedUtxo.outpoint,
            signatureScript: encodeWitness([1n, T.m_settle_kas.tail, data], 'm_sealed', sealedRedeem),
            sequence: DRAW_DELAY_DAA,
            computeBudget: 1000,
          },
          { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
        ],
        inputUtxos: [sealedUtxo, fund],
        outputs: [
          { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(settleRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
          { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
        ],
        authorizedInputIndices: [1],
      });
      addCase('NEG_23_DRAW_FORGE_K', 'fail', built, { execute: [0], accessor });
    }

    // NEG: DRAW submit 0x1203 frozenState instead of 0x1103 openState
    {
      const fund = fundUtxo('draw-frozen-sopen', 100_000_000n);
      const fakeFrozen = new Uint8Array(sh.openState);
      fakeFrozen[0] = 0x12;
      const data = cat(proof, u16(b), u16(metas[b].k), u16(j), u16(i), metas[b].batchRaw, fakeFrozen);
      const built = await buildSignedDraft({
        inputs: [
          {
            previousOutpoint: sealedUtxo.outpoint,
            signatureScript: encodeWitness([1n, T.m_settle_kas.tail, data], 'm_sealed', sealedRedeem),
            sequence: DRAW_DELAY_DAA,
            computeBudget: 1000,
          },
          { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
        ],
        inputUtxos: [sealedUtxo, fund],
        outputs: [
          { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(settleRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
          { value: 100_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
        ],
        authorizedInputIndices: [1],
      });
      addCase('NEG_24_DRAW_SUBMIT_FROZEN_STATE', 'fail', built, { execute: [0], accessor });
    }
  }
}

await caseDrawAndReroll({ batchSize: 4, label: 'bc256_k4', runExtraNegatives: true });
await caseDrawAndReroll({ batchSize: 8, label: 'bc128_k8', runExtraNegatives: false });
await caseDrawAndReroll({ batchSize: 1, label: 'bc1024_k1', runExtraNegatives: false });

// Unified M_SETTLE_KAS / M_SETTLE_KCC20 + slim 264B S_FROZEN verification matrix
async function caseSettleKasPayout({
  name,
  expect = 'pass',
  action = 2, // 1=PAYOUT_EXECUTOR, 2=PAYOUT_SELF
  remainingCount = 1024,
  rc = 1024,
  k = 8,
  execReward = EXEC_REWARD_KAS,
  unlockDaa = 0n,
  sequenceOverride = null,
  lockTimeOverride = null,
  inDaaOverride = null,
  mixOpenShard = false,
}) {
  const pool = makeShardPool(remainingCount, rc, { isKas: true });
  const totalTickets = pool.reduce((s, sh) => s + BigInt(sh.shardTickets), 0n);
  const mgrState = encodeMSettleState({
    assetCid: ZERO32,
    price: PRICE_KAS,
    execReward,
    remainingCount,
    totalTickets,
    decision: 1,
    winnerPk: wWinner.key,
    unlockDaa,
    shardCids: pool.map(s => s.shardCid),
  });
  const mgrRedeem = scriptFor(mgrState, T.m_settle_kas.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  const isFinal = k === remainingCount;
  const ownTailBytes = isFinal ? 0n : BigInt(T.m_settle_kas.tailLen);
  const inDaa = inDaaOverride ?? (unlockDaa === 0n && !isFinal ? DAA_BASE : 0n);
  const nextUnlockDaa = unlockDaa === 0n && !isFinal ? inDaa + SELF_CLAIM_WINDOW_DAA : unlockDaa;
  const sequence = sequenceOverride ?? (action === 1 && unlockDaa === 0n ? SELF_CLAIM_WINDOW_DAA : 0n);
  const lockTime = lockTimeOverride ?? (action === 1 && unlockDaa > 0n ? unlockDaa : 0n);

  const rLens = [];
  const shardInputs = [];
  const shardUtxos = [];
  const depositOutputs = [];
  let totalPrize = 0n;
  for (let j = 0; j < k; j++) {
    const sh = pool[j];
    const useOpen = mixOpenShard && j === 0;
    const inRedeem = useOpen ? sh.openRedeem : sh.frozenRedeem;
    const inSpk = useOpen ? sh.openSpk : sh.frozenSpk;
    const inVal = useOpen ? sh.openValue : sh.kasValue;
    const inSig = useOpen
      ? encodeWitness([2n, 0n, ZERO32_B, 0n, 0n, 0n], 's_open_kas', inRedeem)
      : encodeWitness([], 's_frozen', inRedeem);
    rLens.push(u32(inRedeem.length));
    totalPrize += BigInt(sh.shardTickets) * PRICE_KAS;
    shardInputs.push({ previousOutpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, signatureScript: inSig, sequence: 0n, computeBudget: 30 });
    shardUtxos.push({ outpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, value: inVal, spk: inSpk, daa: DAA_BASE, utxoDaa: DAA_BASE, covenantId: sh.shardCid });
    depositOutputs.push({ value: SHARD_KAS_DEPOSIT, scriptPublicKey: p2pk(sh.firstPk), covenant: null });
  }
  const data = cat(u32(T.s_frozen.tailLen), ...rLens);
  const out0 = isFinal
    ? { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key), covenant: null }
    : {
        value: MANAGER_DEPOSIT,
        scriptPublicKey: spkOf(scriptFor(encodeMSettleState({
          assetCid: ZERO32,
          price: PRICE_KAS,
          execReward,
          remainingCount: remainingCount - k,
          totalTickets,
          decision: 1,
          winnerPk: wWinner.key,
          unlockDaa: nextUnlockDaa,
          shardCids: pool.slice(k).map(s => s.shardCid),
        }), T.m_settle_kas.tail)),
        covenant: { authorizingInput: 0, covenantId: MGR_CID },
      };

  const totalRew = execReward * BigInt(k);
  const winnerAmt = action === 1 ? (totalPrize > totalRew ? totalPrize - totalRew : 100_000_000n) : totalPrize;
  const fund = fundUtxo(name + '-fund', 200_000_000n);
  const changeAmt = 200_000_000n + (totalPrize - winnerAmt) - DEFAULT_FEE;
  const built = await buildSignedDraft({
    inputs: [
      {
        previousOutpoint: mgrUtxo.outpoint,
        signatureScript: encodeWitness([BigInt(action), BigInt(k), ownTailBytes, inDaa, data], 'm_settle_kas', mgrRedeem),
        sequence,
        computeBudget: 800,
      },
      ...shardInputs,
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, ...shardUtxos, fund],
    outputs: [
      out0,
      ...depositOutputs,
      { value: winnerAmt, scriptPublicKey: p2pk(wWinner.key), covenant: null },
      ...(changeAmt > 0n ? [{ value: changeAmt, scriptPublicKey: p2pk(wActor.key), covenant: null }] : []),
    ],
    lockTime,
    authorizedInputIndices: [1 + k],
  });
  addCase(name, expect, built, { execute: Array.from({ length: 1 + k }, (_, idx) => idx) });
}

async function caseSettleKcc20Payout({
  name,
  expect = 'pass',
  action = 2, // 1=PAYOUT_EXECUTOR, 2=PAYOUT_SELF
  remainingCount = 1024,
  rc = 1024,
  k = 3,
  mergeInputs = 0,
  execReward = EXEC_REWARD_KCC20,
  unlockDaa = 0n,
  splitSecondOutput = false,
  underpayWinner = false,
}) {
  const pool = makeShardPool(remainingCount, rc, { isKas: false });
  const totalTickets = pool.reduce((s, sh) => s + BigInt(sh.shardTickets), 0n);
  const mgrState = encodeMSettleState({
    assetCid: ASSET_CID,
    price: PRICE_KCC20,
    execReward,
    remainingCount,
    totalTickets,
    decision: 1,
    winnerPk: wWinner.key,
    unlockDaa,
    shardCids: pool.map(s => s.shardCid),
  });
  const mgrRedeem = scriptFor(mgrState, T.m_settle_kcc20.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  const isFinal = k === remainingCount;
  const ownTailBytes = isFinal ? 0n : BigInt(T.m_settle_kcc20.tailLen);
  const inDaa = unlockDaa === 0n && !isFinal ? DAA_BASE : 0n;
  const nextUnlockDaa = unlockDaa === 0n && !isFinal ? inDaa + SELF_CLAIM_WINDOW_DAA : unlockDaa;
  const sequence = action === 1 && unlockDaa === 0n ? SELF_CLAIM_WINDOW_DAA : 0n;
  const lockTime = action === 1 && unlockDaa > 0n ? unlockDaa : 0n;

  const rLens = [];
  const shardInputs = [];
  const shardUtxos = [];
  const vaultUtxos = [];
  const depositOutputs = [];
  let totalPrize = 0n;
  for (let j = 0; j < k; j++) {
    const sh = pool[j];
    const shardPrize = BigInt(sh.shardTickets) * PRICE_KCC20;
    totalPrize += shardPrize;
    rLens.push(u32(sh.frozenRedeem.length));
    shardInputs.push({
      previousOutpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 },
      signatureScript: encodeWitness([], 's_frozen', sh.frozenRedeem),
      sequence: 0n,
      computeBudget: 30,
    });
    shardUtxos.push({ outpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, value: SHARD_LEDGER_DEPOSIT, spk: sh.frozenSpk, daa: DAA_BASE, utxoDaa: DAA_BASE, covenantId: sh.shardCid });
    vaultUtxos.push(kcc20Utxo(`${name}-vault-${j}`, shardPrize, sh.shardCid, KCC20_OWNER_SCHEME.OWNER_COVENANT_ID, SHARD_VAULT_DEPOSIT));
    depositOutputs.push({ value: SHARD_KCC20_TOTAL_DEPOSIT, scriptPublicKey: p2pk(sh.firstPk), covenant: null });
  }
  const extraUtxos = Array.from({ length: mergeInputs }, (_, idx) =>
    kcc20Utxo(`${name}-m-${idx}`, 500_000n, wWinner.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, 200_000_000n),
  );
  const totalMerge = BigInt(mergeInputs) * 500_000n;
  const totalRew = execReward * BigInt(k);
  const mergedOutAmt = action === 1
    ? 0n
    : underpayWinner
      ? totalPrize - 1n
      : splitSecondOutput
        ? totalPrize + totalMerge - 100_000n
        : totalPrize + totalMerge;

  const nextKccStates = action === 1
    ? [
        { amount: totalPrize - totalRew, owner: wWinner.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
        { amount: totalRew, owner: wActor.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
      ]
    : splitSecondOutput
      ? [
          { amount: mergedOutAmt, owner: wWinner.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
          { amount: 100_000n, owner: wActor.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
        ]
      : [{ amount: mergedOutAmt > 0n ? mergedOutAmt : 1n, owner: wWinner.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR }];

  const vaultInputs = vaultUtxos.map((vu, idx) => {
    const wv = buildKcc20Witness({
      nextStates: idx === 0 ? nextKccStates : [],
      redeemBytes: vu.redeem,
      leader: idx === 0,
      ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID,
    });
    return { previousOutpoint: vu.outpoint, signatureScript: wv.scriptHex, sequence: 0n, computeBudget: 35 };
  });

  const extraInputs = [];
  const scriptInputs = [];
  for (let idx = 0; idx < extraUtxos.length; idx++) {
    const wEx = buildKcc20Witness({
      redeemBytes: extraUtxos[idx].redeem,
      leader: false,
      ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR,
    });
    const inIdx = 1 + 2 * k + idx;
    extraInputs.push({ previousOutpoint: extraUtxos[idx].outpoint, signatureScript: wEx.scriptHex, sequence: 0n, computeBudget: 35 });
    scriptInputs.push({ inputIndex: inIdx, prebuiltSignatureScript: wEx.scriptHex, signatureOffsets: [wEx.sigOffset], ownerKey: wWinner.key });
  }

  const out0 = isFinal
    ? { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key), covenant: null }
    : {
        value: MANAGER_DEPOSIT,
        scriptPublicKey: spkOf(scriptFor(encodeMSettleState({
          assetCid: ASSET_CID,
          price: PRICE_KCC20,
          execReward,
          remainingCount: remainingCount - k,
          totalTickets,
          decision: 1,
          winnerPk: wWinner.key,
          unlockDaa: nextUnlockDaa,
          shardCids: pool.slice(k).map(s => s.shardCid),
        }), T.m_settle_kcc20.tail)),
        covenant: { authorizingInput: 0, covenantId: MGR_CID },
      };

  const kccOutputs = nextKccStates.map((st, idx) => {
    const { spk } = kcc20Out({ amount: st.amount, owner: st.owner, ownerScheme: st.ownerScheme });
    return { value: idx === 0 ? WINNER_CARRIER_MIN : 100_000_000n, scriptPublicKey: spk, covenant: { authorizingInput: 1 + k, covenantId: ASSET_CID } };
  });

  const fund = fundUtxo(name + '-fund', 400_000_000n);
  const inputUtxos = [mgrUtxo, ...shardUtxos, ...vaultUtxos, ...extraUtxos, fund];
  const kasIn = inputUtxos.reduce((s, u) => s + BigInt(u.value), 0n);
  const kasOutFixed = MANAGER_DEPOSIT + depositOutputs.reduce((s, o) => s + o.value, 0n) + kccOutputs.reduce((s, o) => s + o.value, 0n);
  const data = cat(u32(T.s_frozen.tailLen), ...rLens);
  const built = await buildSignedDraft({
    inputs: [
      {
        previousOutpoint: mgrUtxo.outpoint,
        signatureScript: encodeWitness([BigInt(action), BigInt(k), ownTailBytes, mergedOutAmt, inDaa, data], 'm_settle_kcc20', mgrRedeem),
        sequence,
        computeBudget: 900,
      },
      ...shardInputs,
      ...vaultInputs,
      ...extraInputs,
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos,
    outputs: [
      out0,
      ...depositOutputs,
      ...kccOutputs,
      { value: kasIn - kasOutFixed - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
    ],
    lockTime,
    authorizedInputIndices: [1 + 2 * k + mergeInputs],
    scriptInputs,
    signer: mergeInputs > 0 ? wWinner : wActor,
  });
  addCase(name, expect, built, { execute: Array.from({ length: 1 + 2 * k + mergeInputs }, (_, idx) => idx) });
}

async function caseSettleRefund({
  name,
  expect = 'pass',
  isKas = true,
  k = 2,
  rc = 1,
  forceCompactRefund = false,
}) {
  const pool = makeShardPool(k, forceCompactRefund ? 3 : rc, { isKas });
  const assetCid = isKas ? ZERO32 : ASSET_CID;
  const price = isKas ? PRICE_KAS : PRICE_KCC20;
  const totalTickets = pool.reduce((s, sh) => s + BigInt(sh.shardTickets), 0n);
  const settleKey = isKas ? 'm_settle_kas' : 'm_settle_kcc20';
  const mgrState = encodeMSettleState({
    assetCid,
    price,
    execReward: 0n,
    remainingCount: k,
    totalTickets,
    decision: 2,
    winnerPk: ZERO32,
    unlockDaa: 0n,
    shardCids: pool.map(s => s.shardCid),
  });
  const mgrRedeem = scriptFor(mgrState, T[settleKey].tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  const rLens = [];
  const shardInputs = [];
  const shardUtxos = [];
  const vaultUtxos = [];
  const depositOutputs = [];
  const buyerRefunds = [];
  for (let j = 0; j < k; j++) {
    const sh = pool[j];
    rLens.push(u32(sh.frozenRedeem.length));
    shardInputs.push({
      previousOutpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 },
      signatureScript: encodeWitness([], 's_frozen', sh.frozenRedeem),
      sequence: 0n,
      computeBudget: 30,
    });
    shardUtxos.push({
      outpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 },
      value: isKas ? sh.kasValue : SHARD_LEDGER_DEPOSIT,
      spk: sh.frozenSpk,
      daa: DAA_BASE,
      utxoDaa: DAA_BASE,
      covenantId: sh.shardCid,
    });
    depositOutputs.push({
      value: isKas ? SHARD_KAS_DEPOSIT : SHARD_KCC20_TOTAL_DEPOSIT,
      scriptPublicKey: p2pk(sh.firstPk),
      covenant: null,
    });
    if (!isKas) {
      vaultUtxos.push(kcc20Utxo(`${name}-vault-${j}`, BigInt(sh.shardTickets) * price, sh.shardCid, KCC20_OWNER_SCHEME.OWNER_COVENANT_ID, SHARD_VAULT_DEPOSIT));
    }
    sh.recs.forEach((rec, idx) => {
      const prev = idx === 0 ? 0 : sh.recs[idx - 1].cum;
      const qty = BigInt(rec.cum - prev);
      buyerRefunds.push({ pk: rec.pk, amount: qty * price });
    });
  }
  const data = cat(u32(T.s_frozen.tailLen), ...rLens);
  const fund = fundUtxo(name + '-fund', 500_000_000n);

  if (isKas) {
    const refundOutputs = buyerRefunds.map(r => ({ value: r.amount, scriptPublicKey: p2pk(r.pk), covenant: null }));
    const built = await buildSignedDraft({
      inputs: [
        {
          previousOutpoint: mgrUtxo.outpoint,
          signatureScript: encodeWitness([3n, BigInt(k), 0n, 0n, data], 'm_settle_kas', mgrRedeem),
          sequence: 0n,
          computeBudget: 500,
        },
        ...shardInputs,
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [mgrUtxo, ...shardUtxos, fund],
      outputs: [
        { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key), covenant: null },
        ...depositOutputs,
        ...refundOutputs,
        { value: 500_000_000n - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
      ],
      authorizedInputIndices: [1 + k],
    });
    addCase(name, expect, built, { execute: Array.from({ length: 1 + k }, (_, idx) => idx) });
    return;
  }

  const nextKccStates = buyerRefunds.map(r => ({ amount: r.amount, owner: r.pk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR }));
  const vaultInputs = vaultUtxos.map((vu, idx) => {
    const wv = buildKcc20Witness({
      nextStates: idx === 0 ? nextKccStates : [],
      redeemBytes: vu.redeem,
      leader: idx === 0,
      ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID,
    });
    return { previousOutpoint: vu.outpoint, signatureScript: wv.scriptHex, sequence: 0n, computeBudget: 35 };
  });
  const kccOutputs = nextKccStates.map(st => {
    const { spk } = kcc20Out({ amount: st.amount, owner: st.owner, ownerScheme: st.ownerScheme });
    return { value: WINNER_CARRIER_MIN, scriptPublicKey: spk, covenant: { authorizingInput: 1 + k, covenantId: ASSET_CID } };
  });
  const inputUtxos = [mgrUtxo, ...shardUtxos, ...vaultUtxos, fund];
  const kasIn = inputUtxos.reduce((s, u) => s + BigInt(u.value), 0n);
  const kasOutFixed = MANAGER_DEPOSIT + depositOutputs.reduce((s, o) => s + o.value, 0n) + kccOutputs.reduce((s, o) => s + o.value, 0n);
  const built = await buildSignedDraft({
    inputs: [
      {
        previousOutpoint: mgrUtxo.outpoint,
        signatureScript: encodeWitness([3n, BigInt(k), 0n, 0n, 0n, data], 'm_settle_kcc20', mgrRedeem),
        sequence: 0n,
        computeBudget: 600,
      },
      ...shardInputs,
      ...vaultInputs,
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos,
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key), covenant: null },
      ...depositOutputs,
      ...kccOutputs,
      { value: kasIn - kasOutFixed - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key), covenant: null },
    ],
    authorizedInputIndices: [1 + 2 * k],
  });
  addCase(name, expect, built, { execute: Array.from({ length: 1 + 2 * k }, (_, idx) => idx) });
}

// M_SETTLE_KAS full-load rem=1024 (k=1,4,5,8), mid rem=512 (unlockDaa>0, k=8), final rem=8 (k=8 destroys Manager)
for (const k of [1, 4, 5, 8]) {
  await caseSettleKasPayout({ name: `POS_14a_SETTLE_SELF_KAS_rem1024_k${k}`, remainingCount: 1024, rc: 1024, k });
}
await caseSettleKasPayout({ name: 'POS_14b_SETTLE_SELF_KAS_rem512_k8', remainingCount: 512, rc: 1024, k: 8, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA });
await caseSettleKasPayout({ name: 'POS_14c_SETTLE_SELF_KAS_rem8_k8_FINAL', remainingCount: 8, rc: 1024, k: 8, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA });

// M_SETTLE_KCC20 full-load rem=1024 (k=1,2,3 per MAX_KCC20_BATCH=3), mid rem=512 (k=3), final rem=3 (k=3 destroys Manager)
for (const k of [1, 2, 3]) {
  await caseSettleKcc20Payout({ name: `POS_15a_SETTLE_SELF_KCC20_rem1024_k${k}`, remainingCount: 1024, rc: 1024, k });
}
await caseSettleKcc20Payout({ name: 'POS_15b_SETTLE_SELF_KCC20_rem512_k3', remainingCount: 512, rc: 1024, k: 3, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA });
await caseSettleKcc20Payout({ name: 'POS_15c_SETTLE_SELF_KCC20_rem3_k3_FINAL', remainingCount: 3, rc: 1024, k: 3, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA });

// PAYOUT_EXECUTOR_KAS (unlockDaa==0 via sequence + unlockDaa>0 via lockTime) & negatives
await caseSettleKasPayout({ name: 'POS_18_SETTLE_EXEC_KAS_first_seq', action: 1, remainingCount: 4, rc: 10, k: 2, unlockDaa: 0n });
await caseSettleKasPayout({ name: 'POS_19_SETTLE_EXEC_KAS_next_locktime', action: 1, remainingCount: 2, rc: 10, k: 2, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA });
await caseSettleKasPayout({ name: 'NEG_10_MIX_SETTLE_WITH_S_OPEN', expect: 'fail', remainingCount: 4, rc: 1, k: 2, mixOpenShard: true });
await caseSettleKasPayout({ name: 'NEG_14_SETTLE_EXEC_KAS_EARLY_SEQ', expect: 'fail', action: 1, remainingCount: 4, rc: 10, k: 2, unlockDaa: 0n, sequenceOverride: SELF_CLAIM_WINDOW_DAA - 1n });
await caseSettleKasPayout({ name: 'NEG_14b_SETTLE_EXEC_KAS_EARLY_LOCKTIME', expect: 'fail', action: 1, remainingCount: 2, rc: 10, k: 2, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA, lockTimeOverride: DAA_BASE + SELF_CLAIM_WINDOW_DAA - 1n });
await caseSettleKasPayout({ name: 'NEG_14c_SETTLE_KAS_BAD_INDAA', expect: 'fail', action: 2, remainingCount: 4, rc: 10, k: 2, unlockDaa: 0n, inDaaOverride: DAA_BASE + 1n });
await caseSettleKasPayout({ name: 'NEG_15_SETTLE_EXEC_KAS_ZERO_REWARD', expect: 'fail', action: 1, remainingCount: 2, rc: 10, k: 2, execReward: 0n });
await caseSettleKasPayout({ name: 'NEG_16_SETTLE_EXEC_KAS_REWARD_GE_PRIZE', expect: 'fail', action: 1, remainingCount: 2, rc: 3, k: 2, execReward: PRICE_KAS * 3n });

// M_SETTLE_KCC20 merge 0/1/2 (k=1) + executor + negatives
await caseSettleKcc20Payout({ name: 'POS_20_SETTLE_SELF_KCC20_merge0', action: 2, remainingCount: 4, rc: 10, k: 1, mergeInputs: 0 });
await caseSettleKcc20Payout({ name: 'POS_21_SETTLE_SELF_KCC20_merge1', action: 2, remainingCount: 4, rc: 10, k: 1, mergeInputs: 1 });
await caseSettleKcc20Payout({ name: 'POS_22_SETTLE_SELF_KCC20_merge2', action: 2, remainingCount: 4, rc: 10, k: 1, mergeInputs: 2 });
await caseSettleKcc20Payout({ name: 'POS_23_SETTLE_EXEC_KCC20_k3', action: 1, remainingCount: 3, rc: 10, k: 3, mergeInputs: 0 });
await caseSettleKcc20Payout({ name: 'NEG_17_SETTLE_SELF_KCC20_SPLIT', expect: 'fail', action: 2, remainingCount: 4, rc: 10, k: 1, mergeInputs: 1, splitSecondOutput: true });
await caseSettleKcc20Payout({ name: 'NEG_18_SETTLE_SELF_KCC20_UNDERPAY', expect: 'fail', action: 2, remainingCount: 4, rc: 10, k: 1, mergeInputs: 0, underpayWinner: true });

// 1-tx REFUND_ALL (KAS & KCC20, k=1 rc=1/2 & k=2 rc=1) + compact frozen negative
await caseSettleRefund({ name: 'POS_24_REFUND_ALL_KAS_k1_rc2', isKas: true, k: 1, rc: 2 });
await caseSettleRefund({ name: 'POS_25_REFUND_ALL_KAS_k2_rc1', isKas: true, k: 2, rc: 1 });
await caseSettleRefund({ name: 'POS_26_REFUND_ALL_KCC20_k1_rc2', isKas: false, k: 1, rc: 2 });
await caseSettleRefund({ name: 'POS_27_REFUND_ALL_KCC20_k2_rc1', isKas: false, k: 2, rc: 1 });
await caseSettleRefund({ name: 'NEG_25_COMPACT_FROZEN_REFUND', expect: 'fail', isKas: true, k: 2, rc: 1, forceCompactRefund: true });

// ---------------------------------------------------------------------------
// Kaswin v3.3 Instant Permissionless COLLECT_BATCH Reserve Pool (0 extra fund)
// ---------------------------------------------------------------------------
for (const isKas of [true, false]) {
  const tag = isKas ? 'KAS' : 'KCC20';
  const pfx = isKas ? 'POS_30' : 'POS_31';
  // 1. Tiny round 1x3 (rc=3, reserve=0.0804 KAS): 0-fund no-change vs 1-fund merged change
  await caseCollectBatch({ name: `${pfx}a_COLLECT_${tag}_1x3_0fund_nochange`, isKas, openedCount: 1, rc: 3, cursor: 0, k: 1, zeroFundInput: true, withRewardOutput: false });
  await caseCollectBatch({ name: `${pfx}b_COLLECT_${tag}_1x3_1fund_merged`, isKas, openedCount: 1, rc: 3, cursor: 0, k: 1, zeroFundInput: false });
  // 2. Regular small round 32 tickets/shard (rc=32, reserve=0.0862 KAS/shard): k=4, k=8
  await caseCollectBatch({ name: `${pfx}c_COLLECT_${tag}_32_0fund_k4`, isKas, openedCount: 64, rc: 32, cursor: 0, k: 4, zeroFundInput: true, rewardOutOverride: 29_000_000n });
  await caseCollectBatch({ name: `${pfx}d_COLLECT_${tag}_32_0fund_k8`, isKas, openedCount: 64, rc: 32, cursor: 0, k: 8, zeroFundInput: true, rewardOutOverride: 59_000_000n });
  // 3. Large round 1024x32 (rc=32, reserve=0.0862 KAS/shard): k=8
  await caseCollectBatch({ name: `${pfx}e_COLLECT_${tag}_1024x32_0fund_k8`, isKas, openedCount: 1024, rc: 32, cursor: 0, k: 8, zeroFundInput: true, rewardOutOverride: 44_000_000n });
  // 4. Full-load 1024x1024 (rc=1024, reserve=0.2846 KAS/shard): k=1,2,3,4 (k=1 also profitable with ~0.10 KAS change!)
  await caseCollectBatch({ name: `${pfx}f_COLLECT_${tag}_1024x1024_0fund_k1`, isKas, openedCount: 1024, rc: 1024, cursor: 1020, k: 1, preBatchSize: 4, zeroFundInput: true, rewardOutOverride: 9_400_000n });
  await caseCollectBatch({ name: `${pfx}g_COLLECT_${tag}_1024x1024_0fund_k2`, isKas, openedCount: 1024, rc: 1024, cursor: 1020, k: 2, preBatchSize: 4, zeroFundInput: true, rewardOutOverride: 30_600_000n });
  await caseCollectBatch({ name: `${pfx}h_COLLECT_${tag}_1024x1024_0fund_k3`, isKas, openedCount: 1024, rc: 1024, cursor: 1018, k: 3, preBatchSize: 3, zeroFundInput: true, rewardOutOverride: 50_600_000n });
  await caseCollectBatch({ name: `${pfx}i_COLLECT_${tag}_1024x1024_0fund_k4`, isKas, openedCount: 1024, rc: 1024, cursor: 1020, k: 4, preBatchSize: 4, zeroFundInput: true, rewardOutOverride: 71_400_000n });
}

// ---------------------------------------------------------------------------
// Kaswin v3.3 Reserve Pool Negative Cases
// ---------------------------------------------------------------------------
await caseOpenShardKas({ name: 'NEG_28_OPEN_SHARD_KAS_MISSING_RESERVE', expect: 'fail', openedCount: 0, reserveOverride: 0n });
await caseOpenShardKcc20({ name: 'NEG_29_OPEN_SHARD_KCC20_MISSING_RESERVE', expect: 'fail', openedCount: 0, reserveOverride: 0n });
await caseBuyKas('NEG_30_BUY_KAS_MISSING_RESERVE', 31, { expect: 'fail', addReserve: 0n });
await caseBuyKcc20('NEG_31_BUY_KCC20_MISSING_RESERVE', 31, { expect: 'fail', addReserve: 0n });
await caseCollectBatch({ name: 'NEG_32_COLLECT_KEEP_RESERVE_IN_FROZEN', expect: 'fail', isKas: true, openedCount: 4, rc: 4, cursor: 0, k: 2, shardOutDelta: reserveForRc(4) });
await caseCollectBatch({ name: 'NEG_33_COLLECT_OVER_DEDUCT_1SOMPI', expect: 'fail', isKas: true, openedCount: 4, rc: 4, cursor: 0, k: 2, shardOutDelta: -1n });
await caseCollectBatch({ name: 'NEG_34_COLLECT_0FUND_OVERCLAIM_1SOMPI', expect: 'fail', isKas: true, openedCount: 4, rc: 4, cursor: 0, k: 2, zeroFundInput: true, rewardOutOverride: reserveForRc(4) * 2n + 1n });
await caseCollectBatch({ name: 'NEG_35_COLLECT_EARLY_BEFORE_CLOSE', expect: 'fail', isKas: true, openedCount: 4, rc: 4, cursor: 0, k: 2, lockTime: CLOSE_DAA - 1n });
await caseCollectBatch({ name: 'NEG_36_S_OPEN_OLD_ACTION_3', expect: 'fail', isKas: true, openedCount: 4, rc: 4, cursor: 0, k: 2, sOpenAction: 3n });

// ---------------------------------------------------------------------------
// Execute all cases in real kaspa-txscript 2.1.0 VM
// ---------------------------------------------------------------------------
const tmpDir = mkdtempSync(join(tmpdir(), 'kaswin-v3-vm-'));
let results = [];
try {
  const inFile = join(tmpDir, 'cases.ndjson');
  const outFile = join(tmpDir, 'results.ndjson');
  writeFileSync(inFile, records.map(r => JSON.stringify(r.vmCase)).join('\n') + '\n');
  const proc = spawnSync(VM_BIN, [inFile, outFile], { encoding: 'utf8', timeout: 180_000, maxBuffer: 64 * 1024 * 1024 });
  if (proc.error || (proc.status !== 0 && proc.status !== 1)) {
    console.error('VM_PROC_ERROR', proc.status, proc.error, proc.stderr, proc.stdout);
    process.exit(1);
  }
  results = readFileSync(outFile, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

const summary = records.map((rec, idx) => {
  const res = results[idx];
  const sig0 = Math.floor(rec.draft.transaction.inputs[0].signatureScript.length / 2);
  const maxUnits = res.inputs.reduce((m, x) => Math.max(m, x.usedScriptUnits), 0);
  const minBudgets = res.inputs.map(x => `${x.input}:${x.minBudget}(${x.usedScriptUnits})`).join(',');
  const errors = res.contextError
    ? `CTX:${res.contextError}`
    : res.inputs.filter(x => !x.ok).map(x => `in${x.input}:${x.error}`).join('; ');
  const clonedDraft = {
    ...rec.draft,
    fee: rec.draft.fee > 0n ? rec.draft.fee : 1n,
    transaction: {
      ...rec.draft.transaction,
      inputs: rec.draft.transaction.inputs.map((inp, i) => {
        const found = res.inputs.find(x => x.input === i);
        return { ...inp, computeBudget: found ? Math.max(10, found.minBudget + 1) : 10 };
      }),
    },
  };
  let tightMass;
  try {
    tightMass = massOf(clonedDraft);
  } catch (err) {
    if (err?.code !== 'MASS_FEE') throw err;
    tightMass = { size: 0n, computeMass: 0n, transientMass: 0n, normalizedTransient: 0n, storageMass: 0n, feeMass: 0n, orderingMass: 0n, relayFloor: 0n };
  }
  const feeAt1 = Number(tightMass.orderingMass) / 1e8;
  const feeAt100 = Number(tightMass.relayFloor > tightMass.orderingMass * 100n ? tightMass.relayFloor : tightMass.orderingMass * 100n) / 1e8;
  return {
    name: rec.name,
    expect: rec.expect,
    matches: res.matches,
    sig0,
    txSize: Number(tightMass.size),
    computeMass: Number(tightMass.computeMass),
    transientMass: Number(tightMass.transientMass),
    normalizedTransient: Number(tightMass.normalizedTransient),
    storageMass: Number(tightMass.storageMass),
    orderingMass: Number(tightMass.orderingMass),
    relayFloor: Number(tightMass.relayFloor),
    feeAt1Kas: feeAt1.toFixed(6),
    feeAt100Kas: feeAt100.toFixed(6),
    maxUnits,
    minBudgets,
    errors,
  };
});

console.log(JSON.stringify(summary, null, 2));
const failures = summary.filter(s => !s.matches);
console.error(`TOTAL=${summary.length} MATCHES=${summary.length - failures.length} MISMATCHES=${failures.length}`);
if (failures.length > 0) {
  console.error('MISMATCH_NAMES:', failures.map(f => `${f.name}(${f.errors})`));
  process.exit(2);
}
