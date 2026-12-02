/**
 * Adversarial Red-Team Harness for Kaswin v3 (14-template acyclic DAG, 1,024 x 1,024)
 * Executes real kaspa-txscript 2.1.0 VM (`kaswin-rolling-vm`) against 80+ hostile attack vectors.
 * Never modifies contracts/kaswin-v3, never touches real wallets/nodes/network, never commits.
 *
 * Usage:
 *   KASWIN_VM_BIN=/root/kaspa/references/toolchains/rolling-vm-target/release/kaswin-rolling-vm \
 *     node tests/redteam/kaswin-v3-redteam.mjs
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
const VALUE_LIMIT = 9_000_000_000_000_000n;
const FEE_CAP = 50_000_000n;
const reserveOf = rc => COLLECT_BASE_RESERVE + BigInt(rc - 1) * COLLECT_PER_BUY_RESERVE;
const DAA_BASE = 700_000_000n;
const CLOSE_DAA = 700_005_000n;
const DEFAULT_FEE = 1_000_000n;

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

const wCreator = openMemoryWallet('11'.repeat(32), { prefix: MAINNET.addressPrefix });
const wBuyer = openMemoryWallet('22'.repeat(32), { prefix: MAINNET.addressPrefix });
const wWinner = openMemoryWallet('33'.repeat(32), { prefix: MAINNET.addressPrefix });
const wAttacker = openMemoryWallet('99'.repeat(32), { prefix: MAINNET.addressPrefix });
const wActor = openMemoryWallet('44'.repeat(32), { prefix: MAINNET.addressPrefix });

const txidFor = label => createHash('sha256').update(`kaswin-v3-rt14:${label}`).digest('hex');
const cidFor = label => createHash('sha256').update(`kaswin-v3-rt14-cid:${label}`).digest('hex');

const KASWIN_CID = cidFor('kaswin-global');
const MGR_CID = KASWIN_CID;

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
  totalTickets = 0n,
  batchCount = 0,
  shardCids,
  batchMetas = [],
}) {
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

function encodeShardFrozenState(openState, shardTickets, { forceCompact = null } = {}) {
  const compact = forceCompact ?? (shardTickets >= 3);
  if (compact) {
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

function makeShardFixture(j, rc, { isKas = true, per = 1, winnerAt = -1, roundId = 0n, forceCompact = null } = {}) {
  const assetCid = isKas ? ZERO32 : ASSET_CID;
  const price = isKas ? PRICE_KAS : PRICE_KCC20;
  const firstPk = cidFor(`first-buyer-${j}`);
  const recs = makeRecords(rc, { firstPk, winnerAt, per });
  const openState = encodeShardOpenState({
    managerCid: MGR_CID,
    roundId,
    assetCid,
    firstBuyerPk: firstPk,
    price,
    records: recs,
  });
  const shardTickets = recs[recs.length - 1].cum;
  const frozenState = encodeShardFrozenState(openState, shardTickets, { forceCompact });
  const openRedeem = scriptFor(openState, T[isKas ? 's_open_kas' : 's_open_kcc20'].tail);
  const frozenRedeem = scriptFor(frozenState, T.s_frozen.tail);
  const kasValue = isKas ? SHARD_KAS_DEPOSIT + BigInt(shardTickets) * price : SHARD_LEDGER_DEPOSIT;
  return {
    j,
    shardCid: cidFor(`shard-${isKas ? 'kas' : 'kcc20'}-${j}-${rc}-r${roundId}`),
    firstPk,
    recs,
    rc,
    reserve: reserveOf(rc),
    shardTickets,
    openState,
    openHash: hex(blake2b256(openState)),
    frozenState,
    frozenHash: hex(blake2b256(frozenState)),
    openRedeem,
    frozenRedeem,
    openSpk: spkOf(openRedeem),
    frozenSpk: spkOf(frozenRedeem),
    kasValue,
    openKasValue: kasValue + reserveOf(rc),
  };
}

function buildPassAProof(utxoDaa, nonce = 0, {
  pDaaOverride = null,
  tDaaOverride = null,
  pBlueOverride = null,
  tBlueOverride = null,
} = {}) {
  const boundary = utxoDaa + DRAW_DELAY_DAA;
  const proof = new Uint8Array(240);
  proof.set(Uint8Array.from({ length: 32 }, (_, i) => i + 1), 0);
  proof[6] = nonce & 0xff;
  proof[5] = (nonce >> 8) & 0xff;
  proof[4] = (nonce >> 16) & 0xff;
  proof.set(u64(0n), 96);
  proof.set(u64(tDaaOverride ?? (boundary + 5n)), 104);
  proof.set(u64(tBlueOverride ?? 10n), 112);
  proof.set(u64(0n), 216);
  proof.set(u64(pDaaOverride ?? (boundary - 1n)), 224);
  proof.set(u64(pBlueOverride ?? 1n), 232);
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

function kcc20Out({ amount, owner, ownerScheme, corruptSuffix = false }) {
  const { redeem, scriptPubKey } = kcc20RedeemAndSpk({ amount, owner, ownerScheme }, KCC20_SUFFIX);
  if (!corruptSuffix) return { redeemBytes: redeem, spk: scriptPubKey };
  const bad = new Uint8Array(redeem);
  bad[bad.length - 50] ^= 0xff;
  return { redeemBytes: bad, spk: spkOf(bad) };
}

function kcc20Utxo(label, amount, owner, ownerScheme = KCC20_OWNER_SCHEME.P2PK_SCHNORR, value = SHARD_VAULT_DEPOSIT, daa = DAA_BASE, cid = ASSET_CID, corruptSuffix = false) {
  const { redeemBytes, spk } = kcc20Out({ amount, owner, ownerScheme, corruptSuffix });
  return {
    outpoint: { transactionId: txidFor(`kcc20-${label}`), index: 0 },
    value,
    spk,
    redeem: redeemBytes,
    daa,
    utxoDaa: daa,
    covenantId: cid,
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
  let mass = null;
  if (fee > 0n) {
    try {
      mass = massOf(draft);
      transaction.storageMass = mass.storageMass;
    } catch {
      mass = null;
    }
  }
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

const attacks = [];
function addAttack(surface, name, built, vmOpts) {
  attacks.push({
    surface,
    name,
    vmCase: toVmCase(name, 'fail', built.draft, vmOpts),
  });
}

// ===========================================================================
// Surface 1: 5-Role Shared KASWIN_CID Cross-Template Confusion & Factory Hijack
// ===========================================================================
async function buildFactoryAttack(name, {
  nextRoundId = 4n,
  nextStride = FACTORY_STRIDE,
  factoryOutVal = FACTORY_DEPOSIT,
  spawnTplKey = 'm_open_kas',
  assetCid = ZERO32,
  closeDaa = CLOSE_DAA,
  nowDaa = DAA_BASE,
  lockTime = DAA_BASE,
  inputTplKey = 'factory',
} = {}) {
  let fState;
  if (inputTplKey === 'factory') {
    fState = encodeFactoryState(0n, FACTORY_STRIDE);
  } else if (inputTplKey === 'm_open_kas') {
    fState = encodeMOpenState({ openedCount: 0 });
  } else {
    const sh = makeShardFixture(0, 1, { isKas: true });
    fState = encodeMCollectOrSealedState({ stageByte: 0x04, openedCount: 1, shardCids: [sh.shardCid] });
  }
  const fRedeem = scriptFor(fState, T[inputTplKey].tail);
  const nextFState = encodeFactoryState(nextRoundId, nextStride);
  const nextFRedeem = scriptFor(nextFState, T.factory.tail);

  let initMgrRedeem;
  if (spawnTplKey === 'm_open_kas' || spawnTplKey === 'm_open_kcc20') {
    const initMgr = encodeMOpenState({
      roundId: 0n,
      assetCid,
      creatorPk: wCreator.key,
      price: assetCid === ZERO32 ? PRICE_KAS : PRICE_KCC20,
      execReward: assetCid === ZERO32 ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
      closeDaa,
      openedCount: 0,
    });
    initMgrRedeem = scriptFor(initMgr, T[spawnTplKey].tail);
  } else if (spawnTplKey === 'm_collect_kas') {
    initMgrRedeem = scriptFor(encodeMCollectOrSealedState({
      stageByte: 0x04, openedCount: 0, shardCids: [],
    }), T.m_collect_kas.tail);
  } else if (spawnTplKey === 'm_sealed') {
    const sh = makeShardFixture(0, 3, { isKas: true });
    initMgrRedeem = scriptFor(encodeMCollectOrSealedState({
      stageByte: 0x02, openedCount: 1, totalTickets: 3n, batchCount: 1, shardCids: [sh.shardCid], batchMetas: [{ hash: cidFor('b'), cumTotal: 3n }],
    }), T.m_sealed.tail);
  } else if (spawnTplKey === 'm_settle_kas') {
    const sh = makeShardFixture(0, 3, { isKas: true });
    initMgrRedeem = scriptFor(encodeMSettleState({
      remainingCount: 1, totalTickets: 3n, shardCids: [sh.shardCid],
    }), T.m_settle_kas.tail);
  } else {
    initMgrRedeem = scriptFor(encodeFactoryState(999n, FACTORY_STRIDE), T.factory.tail);
  }

  const fUtxo = covUtxo(name, fRedeem, FACTORY_DEPOSIT, KASWIN_CID);
  const fund = fundUtxo(name);
  const change = fund.value + FACTORY_DEPOSIT - factoryOutVal - MANAGER_DEPOSIT - DEFAULT_FEE;

  const built = await buildSignedDraft({
    lockTime,
    inputs: [
      {
        previousOutpoint: fUtxo.outpoint,
        signatureScript: encodeWitness([
          unhex(assetCid, 32),
          unhex(wCreator.key, 32),
          assetCid === ZERO32 ? PRICE_KAS : PRICE_KCC20,
          assetCid === ZERO32 ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
          closeDaa,
          nowDaa,
          BigInt(T.factory.tailLen),
          T[spawnTplKey].tail,
        ], 'factory', fRedeem),
        sequence: 0n,
        computeBudget: 30,
      },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [fUtxo, fund],
    outputs: [
      { value: factoryOutVal, scriptPublicKey: spkOf(nextFRedeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } },
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(initMgrRedeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } },
      { value: change, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1],
  });
  addAttack('1-5Role/Factory', name, built, { execute: [0] });
}

await buildFactoryAttack('ATK_1_1_FACTORY_MISMATCH_M_OPEN_AS_FACTORY', { inputTplKey: 'm_open_kas' });
await buildFactoryAttack('ATK_1_2_FACTORY_MISMATCH_M_COLLECT_AS_FACTORY', { inputTplKey: 'm_collect_kas' });
await buildFactoryAttack('ATK_1_3_FACTORY_FAKE_ROUND_ID', { nextRoundId: 999n });
await buildFactoryAttack('ATK_1_4_FACTORY_FAKE_STRIDE', { nextStride: 1 });
await buildFactoryAttack('ATK_1_5_FACTORY_SKIM_DEPOSIT', { factoryOutVal: 350_000_000n });
await buildFactoryAttack('ATK_1_6_FACTORY_SPAWN_M_COLLECT', { spawnTplKey: 'm_collect_kas' });
await buildFactoryAttack('ATK_1_7_FACTORY_SPAWN_M_SEALED', { spawnTplKey: 'm_sealed' });
await buildFactoryAttack('ATK_1_8_FACTORY_SPAWN_M_SETTLE_KAS', { spawnTplKey: 'm_settle_kas' });
await buildFactoryAttack('ATK_1_9_FACTORY_SPAWN_FACTORY', { spawnTplKey: 'factory' });
await buildFactoryAttack('ATK_1_10_FACTORY_ZERO_ASSET_WITH_M_OPEN_KCC20', { assetCid: ZERO32, spawnTplKey: 'm_open_kcc20' });
await buildFactoryAttack('ATK_1_11_FACTORY_NONZERO_ASSET_WITH_M_OPEN_KAS', { assetCid: ASSET_CID, spawnTplKey: 'm_open_kas' });
await buildFactoryAttack('ATK_1_12_FACTORY_BYPASS_1YEAR_DAA', { nowDaa: DAA_BASE, closeDaa: DAA_BASE + MAX_DURATION_DAA + 1n });
await buildFactoryAttack('ATK_1_13_FACTORY_EXPIRED_ROUND', { nowDaa: DAA_BASE, closeDaa: DAA_BASE });
await buildFactoryAttack('ATK_1_14_FACTORY_NOW_DAA_EXCEED_LOCKTIME', { nowDaa: DAA_BASE + 100n, lockTime: DAA_BASE, closeDaa: CLOSE_DAA });

// START_COLLECT & M_COLLECT_* cross-role attacks
async function buildStartCollectAttack(name, {
  isKas = true,
  openedCount = 1,
  lockTime = CLOSE_DAA,
  nextTplKey = isKas ? 'm_collect_kas' : 'm_collect_kcc20',
  mixShardInput = false,
} = {}) {
  const sh0 = makeShardFixture(0, 3, { isKas });
  const shardCids = openedCount > 0 ? [sh0.shardCid] : [];
  const mgrKey = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const mgrState = encodeMOpenState({
    assetCid: isKas ? ZERO32 : ASSET_CID,
    price: isKas ? PRICE_KAS : PRICE_KCC20,
    execReward: isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
    openedCount,
    shardCids,
  });
  const mgrRedeem = scriptFor(mgrState, T[mgrKey].tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const nextState = encodeMCollectOrSealedState({
    stageByte: 0x04,
    assetCid: isKas ? ZERO32 : ASSET_CID,
    price: isKas ? PRICE_KAS : PRICE_KCC20,
    execReward: isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
    openedCount,
    shardCids,
  });
  const nextRedeem = scriptFor(nextState, T[nextTplKey].tail);
  const fund = fundUtxo(name + '-fund');

  const inputUtxos = [mgrUtxo];
  const inputs = [
    { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([3n, 0n, T[nextTplKey].tail, new Uint8Array(0)], mgrKey, mgrRedeem), sequence: 0n, computeBudget: 30 },
  ];
  const outputs = [
    { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
  ];
  if (mixShardInput) {
    const shUtxo = covUtxo(name + '-sh', sh0.openRedeem, sh0.kasValue, sh0.shardCid);
    inputUtxos.push(shUtxo);
    inputs.push({ previousOutpoint: shUtxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 });
  }
  inputUtxos.push(fund);
  inputs.push({ previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 });
  const inSum = inputUtxos.reduce((a, b) => a + b.value, 0n);
  outputs.push({ value: inSum - MANAGER_DEPOSIT - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) });

  const built = await buildSignedDraft({
    lockTime,
    inputs,
    inputUtxos,
    outputs,
    authorizedInputIndices: [inputUtxos.length - 1],
  });
  addAttack('1-5Role/Factory', name, built, { execute: [0] });
}

await buildStartCollectAttack('ATK_1_15_START_COLLECT_EARLY_BEFORE_CLOSE_DAA', { lockTime: CLOSE_DAA - 1n });
await buildStartCollectAttack('ATK_1_16_START_COLLECT_EMPTY_OPENED_COUNT_0', { openedCount: 0 });
await buildStartCollectAttack('ATK_1_17_START_COLLECT_KAS_TO_COLLECT_KCC20', { isKas: true, nextTplKey: 'm_collect_kcc20' });
await buildStartCollectAttack('ATK_1_18_START_COLLECT_KCC20_TO_COLLECT_KAS', { isKas: false, nextTplKey: 'm_collect_kas' });
await buildStartCollectAttack('ATK_1_19_START_COLLECT_MIX_SHARD_INPUT', { mixShardInput: true });

// M_COLLECT impersonating M_OPEN or M_SEALED, or forging batchCount/totalTickets at cursor==0
{
  const sh0 = makeShardFixture(0, 3, { isKas: true });
  const cState = encodeMCollectOrSealedState({
    stageByte: 0x04, openedCount: 1, cursor: 0, totalTickets: 0n, batchCount: 0, shardCids: [sh0.shardCid],
  });
  const cRedeem = scriptFor(cState, T.m_collect_kas.tail);
  const cUtxo = covUtxo('atk120-c', cRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo('atk120-fund');
  const nextM = encodeMCollectOrSealedState({
    stageByte: 0x04, openedCount: 1, cursor: 0, totalTickets: 0n, batchCount: 0, shardCids: [sh0.shardCid],
  });
  const built = await buildSignedDraft({
    lockTime: CLOSE_DAA,
    inputs: [
      { previousOutpoint: cUtxo.outpoint, signatureScript: encodeWitness([3n, 0n, T.m_collect_kas.tail, new Uint8Array(0)], 'm_open_kas', cRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [cUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(scriptFor(nextM, T.m_collect_kas.tail)), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: fund.value - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1],
  });
  addAttack('1-5Role/Factory', 'ATK_1_20_M_COLLECT_IMPERSONATE_M_OPEN', built, { execute: [0] });
}

{
  const sh0 = makeShardFixture(0, 3, { isKas: true });
  const badCState = encodeMCollectOrSealedState({
    stageByte: 0x04, openedCount: 1, cursor: 0, totalTickets: 3n, batchCount: 1, shardCids: [sh0.shardCid], batchMetas: [{ hash: cidFor('b0'), cumTotal: 3n }],
  });
  const cRedeem = scriptFor(badCState, T.m_collect_kas.tail);
  const cUtxo = covUtxo('atk121-c', cRedeem, MANAGER_DEPOSIT, MGR_CID);
  const sUtxo = covUtxo('atk121-s', sh0.openRedeem, sh0.openKasValue, sh0.shardCid);
  const fund = fundUtxo('atk121-fund');
  const data = cat(u16(1), u32(T.s_open_kas.tailLen), u32(sh0.openRedeem.length));
  const nextM = encodeMCollectOrSealedState({
    stageByte: 0x02, openedCount: 1, cursor: 0, totalTickets: 6n, batchCount: 2, shardCids: [sh0.shardCid], batchMetas: [{ hash: cidFor('b0'), cumTotal: 3n }, { hash: cidFor('b1'), cumTotal: 6n }],
  });
  const built = await buildSignedDraft({
    lockTime: CLOSE_DAA,
    inputs: [
      { previousOutpoint: cUtxo.outpoint, signatureScript: encodeWitness([0n, T.s_frozen.tail, T.m_sealed.tail, data], 'm_collect_kas', cRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([2n, 0n, ZERO32_B, 0n, 0n, BigInt(T.s_frozen.tailLen)], 's_open_kas', sh0.openRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [cUtxo, sUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(scriptFor(nextM, T.m_sealed.tail)), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: sh0.kasValue, scriptPublicKey: sh0.frozenSpk, covenant: { authorizingInput: 1, covenantId: sh0.shardCid } },
      { value: fund.value + sh0.reserve - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [2],
  });
  addAttack('1-5Role/Factory', 'ATK_1_21_M_COLLECT_CURSOR_0_FORGED_BATCHCOUNT', built, { execute: [0] });
}

// ===========================================================================
// Surface 2: Malicious Fake Round (assetCid = real shardCid) & Genesis & Zero-Copy KCC20 Suffix
// ===========================================================================
{
  // ATK_2_1: Fake KCC20 round with assetCid = victim S_OPEN_KAS shardCid, hijacking victim as input 2 in OPEN_SHARD_KCC20
  const victim = makeShardFixture(0, 1, { isKas: true });
  const mgrState = encodeMOpenState({ assetCid: victim.shardCid, price: PRICE_KCC20, execReward: EXEC_REWARD_KCC20, openedCount: 0 });
  const mgrRedeem = scriptFor(mgrState, T.m_open_kcc20.tail);
  const mgrUtxo = covUtxo('atk21-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo('atk21-fund');
  const victimUtxo = covUtxo('atk21-vic', victim.openRedeem, victim.kasValue, victim.shardCid);
  const initShard = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: victim.shardCid, firstBuyerPk: wBuyer.key, price: PRICE_KCC20, records: [{ cum: 1, pk: wBuyer.key }],
  });
  const initShardRedeem = scriptFor(initShard, T.s_open_kcc20.tail);
  const shardCid = covenantId(fund.outpoint, [{ index: 1, value: SHARD_LEDGER_DEPOSIT, spk: spkOf(initShardRedeem) }]);
  const nextMgrRedeem = scriptFor(encodeMOpenState({
    assetCid: victim.shardCid, price: PRICE_KCC20, execReward: EXEC_REWARD_KCC20, openedCount: 1, shardCids: [shardCid],
  }), T.m_open_kcc20.tail);
  const fakeVault = kcc20Out({ amount: PRICE_KCC20, owner: shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID });
  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([1n, BigInt(T.m_open_kcc20.tailLen), T.s_open_kcc20.tail, cat(u32(1), unhex(wBuyer.key, 32))], 'm_open_kcc20', mgrRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      { previousOutpoint: victimUtxo.outpoint, signatureScript: encodeWitness([1n, 1n, unhex(wAttacker.key, 32), BigInt(T.s_open_kas.tailLen), 0n, 0n], 's_open_kas', victim.openRedeem), sequence: 0n, computeBudget: 30 },
    ],
    inputUtxos: [mgrUtxo, fund, victimUtxo],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: SHARD_LEDGER_DEPOSIT, scriptPublicKey: spkOf(initShardRedeem), covenant: { authorizingInput: 1, covenantId: shardCid } },
      { value: SHARD_VAULT_DEPOSIT, scriptPublicKey: fakeVault.spk, covenant: { authorizingInput: 2, covenantId: victim.shardCid } },
      { value: fund.value + victim.kasValue - SHARD_LEDGER_DEPOSIT - SHARD_VAULT_DEPOSIT - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
    ],
    authorizedInputIndices: [1],
  });
  addAttack('2-FakeRound/Genesis', 'ATK_2_1_FAKE_ROUND_HIJACK_SHARD_IN_OPEN', built, { execute: [0, 2] });
}

{
  // ATK_2_2: Fake KCC20 round hijacking victim S_OPEN_KAS as input 1 in BUY_KCC20
  const victim = makeShardFixture(0, 1, { isKas: true });
  const fakeSOpen = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: victim.shardCid, firstBuyerPk: wBuyer.key, price: PRICE_KCC20, records: [{ cum: 1, pk: wBuyer.key }],
  });
  const fakeSOpenRedeem = scriptFor(fakeSOpen, T.s_open_kcc20.tail);
  const fakeShardCid = cidFor('atk22-fake-shard');
  const sUtxo = covUtxo('atk22-s', fakeSOpenRedeem, SHARD_LEDGER_DEPOSIT, fakeShardCid);
  const victimUtxo = covUtxo('atk22-vic', victim.openRedeem, victim.kasValue, victim.shardCid);
  const fund = fundUtxo('atk22-fund');
  const nextS = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: victim.shardCid, firstBuyerPk: wBuyer.key, price: PRICE_KCC20, records: [{ cum: 1, pk: wBuyer.key }, { cum: 2, pk: wAttacker.key }],
  });
  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([1n, 1n, unhex(wAttacker.key, 32), BigInt(T.s_open_kcc20.tailLen), 0n, 0n], 's_open_kcc20', fakeSOpenRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: victimUtxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [sUtxo, victimUtxo, fund],
    outputs: [
      { value: SHARD_LEDGER_DEPOSIT, scriptPublicKey: spkOf(scriptFor(nextS, T.s_open_kcc20.tail)), covenant: { authorizingInput: 0, covenantId: fakeShardCid } },
      { value: victim.kasValue + fund.value - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
    ],
    authorizedInputIndices: [2],
  });
  addAttack('2-FakeRound/Genesis', 'ATK_2_2_FAKE_ROUND_HIJACK_SHARD_IN_BUY', built, { execute: [0] });
}

{
  // ATK_2_3: Fake KCC20 round hijacking victim S_FROZEN as vault input 2 in M_SETTLE_KCC20
  const victim = makeShardFixture(0, 3, { isKas: true });
  const victimCid = victim.shardCid;
  const victimUtxo = covUtxo('atk23-vic', victim.frozenRedeem, victim.kasValue, victimCid);
  const shFake = makeShardFixture(0, 3, { isKas: false });
  const fakeMgrState = encodeMSettleState({
    assetCid: victimCid, price: PRICE_KCC20, execReward: EXEC_REWARD_KCC20, remainingCount: 1, totalTickets: 3n, decision: 1, winnerPk: wAttacker.key, shardCids: [shFake.shardCid],
  });
  const fakeMgrRedeem = scriptFor(fakeMgrState, T.m_settle_kcc20.tail);
  const mgrUtxo = covUtxo('atk23-mgr', fakeMgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const sUtxo = covUtxo('atk23-s', shFake.frozenRedeem, SHARD_LEDGER_DEPOSIT, shFake.shardCid);
  const fund = fundUtxo('atk23-fund');
  const outWin = kcc20Out({ amount: 3n * PRICE_KCC20, owner: wAttacker.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR });
  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([2n, 1n, 0n, 3n * PRICE_KCC20, 0n, cat(u32(T.s_frozen.tailLen), u32(shFake.frozenRedeem.length))], 'm_settle_kcc20', fakeMgrRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([], 's_frozen', shFake.frozenRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: victimUtxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, sUtxo, victimUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) },
      { value: SHARD_KCC20_TOTAL_DEPOSIT, scriptPublicKey: p2pk(shFake.firstPk) },
      { value: WINNER_CARRIER_MIN, scriptPublicKey: outWin.spk, covenant: { authorizingInput: 2, covenantId: victimCid } },
      { value: fund.value + victimUtxo.value + SHARD_LEDGER_DEPOSIT - SHARD_KCC20_TOTAL_DEPOSIT - WINNER_CARRIER_MIN - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
    ],
    authorizedInputIndices: [3],
  });
  addAttack('2-FakeRound/Genesis', 'ATK_2_3_FAKE_ROUND_HIJACK_SHARD_IN_SETTLE_KCC20', built, { execute: [0, 1] });
}

{
  // ATK_2_4: OPEN_SHARD_KAS duplicate genesis outputs sharing same shardCid
  const mgrState = encodeMOpenState({ openedCount: 0 });
  const mgrRedeem = scriptFor(mgrState, T.m_open_kas.tail);
  const mgrUtxo = covUtxo('atk24-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo('atk24-fund');
  const initShard = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: ZERO32, firstBuyerPk: wBuyer.key, price: PRICE_KAS, records: [{ cum: 1, pk: wBuyer.key }],
  });
  const initShardRedeem = scriptFor(initShard, T.s_open_kas.tail);
  const shardOutVal = SHARD_KAS_DEPOSIT + PRICE_KAS;
  const shardCid = covenantId(fund.outpoint, [{ index: 1, value: shardOutVal, spk: spkOf(initShardRedeem) }]);
  const nextMgrRedeem = scriptFor(encodeMOpenState({ openedCount: 1, shardCids: [shardCid] }), T.m_open_kas.tail);
  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([1n, BigInt(T.m_open_kas.tailLen), T.s_open_kas.tail, cat(u32(1), unhex(wBuyer.key, 32))], 'm_open_kas', mgrRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: shardOutVal, scriptPublicKey: spkOf(initShardRedeem), covenant: { authorizingInput: 1, covenantId: shardCid } },
      { value: shardOutVal, scriptPublicKey: spkOf(initShardRedeem), covenant: { authorizingInput: 1, covenantId: shardCid } },
      { value: fund.value - 2n * shardOutVal - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1],
  });
  addAttack('2-FakeRound/Genesis', 'ATK_2_4_OPEN_SHARD_DUPLICATE_GENESIS', built, { execute: [0] });
}

{
  // ATK_2_5: OPEN_SHARD_KAS reuse existing shardCid (already in input 2)
  const mgrState = encodeMOpenState({ openedCount: 0 });
  const mgrRedeem = scriptFor(mgrState, T.m_open_kas.tail);
  const mgrUtxo = covUtxo('atk25-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo('atk25-fund');
  const existing = makeShardFixture(99, 1, { isKas: true });
  const existingUtxo = covUtxo('atk25-exist', existing.openRedeem, existing.kasValue, existing.shardCid);
  const initShard = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: ZERO32, firstBuyerPk: wBuyer.key, price: PRICE_KAS, records: [{ cum: 1, pk: wBuyer.key }],
  });
  const initShardRedeem = scriptFor(initShard, T.s_open_kas.tail);
  const nextMgrRedeem = scriptFor(encodeMOpenState({ openedCount: 1, shardCids: [existing.shardCid] }), T.m_open_kas.tail);
  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([1n, BigInt(T.m_open_kas.tailLen), T.s_open_kas.tail, cat(u32(1), unhex(wBuyer.key, 32))], 'm_open_kas', mgrRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      { previousOutpoint: existingUtxo.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, fund, existingUtxo],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: SHARD_KAS_DEPOSIT + PRICE_KAS, scriptPublicKey: spkOf(initShardRedeem), covenant: { authorizingInput: 2, covenantId: existing.shardCid } },
      { value: fund.value + existing.kasValue - SHARD_KAS_DEPOSIT - PRICE_KAS - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
    ],
    authorizedInputIndices: [1],
  });
  addAttack('2-FakeRound/Genesis', 'ATK_2_5_OPEN_SHARD_REUSE_EXISTING_CID', built, { execute: [0] });
}

{
  // ATK_2_6: OPEN_SHARD_KAS forged authorizingInput = 2 on output 1 (bypass checkShardGenesis1)
  const mgrState = encodeMOpenState({ openedCount: 0 });
  const mgrRedeem = scriptFor(mgrState, T.m_open_kas.tail);
  const mgrUtxo = covUtxo('atk26-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund1 = fundUtxo('atk26-fund1');
  const fund2 = fundUtxo('atk26-fund2');
  const initShard = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: ZERO32, firstBuyerPk: wBuyer.key, price: PRICE_KAS, records: [{ cum: 1, pk: wBuyer.key }],
  });
  const initShardRedeem = scriptFor(initShard, T.s_open_kas.tail);
  const shardOutVal = SHARD_KAS_DEPOSIT + PRICE_KAS;
  const shardCid = covenantId(fund2.outpoint, [{ index: 1, value: shardOutVal, spk: spkOf(initShardRedeem) }]);
  const nextMgrRedeem = scriptFor(encodeMOpenState({ openedCount: 1, shardCids: [shardCid] }), T.m_open_kas.tail);
  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([1n, BigInt(T.m_open_kas.tailLen), T.s_open_kas.tail, cat(u32(1), unhex(wBuyer.key, 32))], 'm_open_kas', mgrRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund1.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      { previousOutpoint: fund2.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, fund1, fund2],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: shardOutVal, scriptPublicKey: spkOf(initShardRedeem), covenant: { authorizingInput: 2, covenantId: shardCid } },
      { value: fund1.value + fund2.value - shardOutVal - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1, 2],
  });
  addAttack('2-FakeRound/Genesis', 'ATK_2_6_OPEN_SHARD_FORGED_AUTH_INPUT1', built, { execute: [0] });
}

// ===========================================================================
// Surface 3: COLLECT_BATCH Frame Parsing, Compact S_FROZEN (120B) & State Tampering
// ===========================================================================
async function buildCollectAttack(name, {
  prefixOverride = null,
  rLenDelta = 0,
  frozenTailKey = 's_frozen',
  shardIsKas = true,
  shardRoundId = 0n,
  outOfOrderShard = false,
  tamperRunningTotal = 0n,
  forceNextRole = null, // 'refund' | 'sealed'
  totalTicketsTarget = 3,
  forceCompact = null,
  tamperCompactTickets = 0,
  badTailOff = false,
  negTailOff = false,
  oobTailLen = false,
  wrongTailTemplate = false,
} = {}) {
  const sh0 = makeShardFixture(0, totalTicketsTarget, { isKas: shardIsKas, roundId: shardRoundId, forceCompact });
  const sh1 = makeShardFixture(1, 1, { isKas: true, roundId: 0n });
  const openedCount = outOfOrderShard ? 2 : 1;
  const shardCids = outOfOrderShard ? [sh0.shardCid, sh1.shardCid] : [sh0.shardCid];
  const mgrState = encodeMCollectOrSealedState({
    stageByte: 0x04, openedCount, cursor: 0, totalTickets: 0n, batchCount: 0, shardCids,
  });
  const mgrRedeem = scriptFor(mgrState, T.m_collect_kas.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  const chosenSh = outOfOrderShard ? sh1 : sh0;
  let sRedeem = chosenSh.openRedeem;
  if (prefixOverride === '0x4d') {
    sRedeem = cat(Uint8Array.of(0x6b, 0x4d), u16(chosenSh.openState.length), chosenSh.openState, T.s_open_kas.tail);
  } else if (prefixOverride === '0x4e') {
    sRedeem = cat(Uint8Array.of(0x6b, 0x4e), u32(chosenSh.openState.length), chosenSh.openState, T.s_open_kas.tail);
  }
  const sUtxo = covUtxo(name + '-s', sRedeem, chosenSh.openKasValue, chosenSh.shardCid);
  const fund = fundUtxo(name + '-fund');

  const rt = BigInt(chosenSh.shardTickets) + tamperRunningTotal;
  const batchRaw = cat(unhex(chosenSh.openHash, 32), u64(rt));
  const batchMeta = { hash: hex(blake2b256(batchRaw)), cumTotal: rt };

  let nextMgrRedeem;
  let extraBytes = new Uint8Array(0);
  if (outOfOrderShard) {
    nextMgrRedeem = scriptFor(encodeMCollectOrSealedState({
      stageByte: 0x04, openedCount: 2, cursor: 1, totalTickets: rt, batchCount: 1, shardCids, batchMetas: [batchMeta],
    }), T.m_collect_kas.tail);
  } else if (forceNextRole === 'refund' || (forceNextRole === null && rt < 3n)) {
    extraBytes = T.m_settle_kas.tail;
    nextMgrRedeem = scriptFor(encodeMSettleState({
      remainingCount: 1, totalTickets: rt, decision: 2, winnerPk: ZERO32, shardCids: [chosenSh.shardCid],
    }), T.m_settle_kas.tail);
  } else {
    extraBytes = T.m_sealed.tail;
    nextMgrRedeem = scriptFor(encodeMCollectOrSealedState({
      stageByte: 0x02, openedCount: 1, cursor: 0, totalTickets: rt, batchCount: 1, shardCids: [chosenSh.shardCid], batchMetas: [batchMeta],
    }), T.m_sealed.tail);
  }

  let outFrozenState = chosenSh.frozenState;
  if (tamperCompactTickets !== 0 && outFrozenState.length === 120) {
    outFrozenState = new Uint8Array(outFrozenState);
    outFrozenState.set(u32(chosenSh.shardTickets + tamperCompactTickets), 116);
  }

  const rLen = chosenSh.openRedeem.length + rLenDelta;
  const data = cat(u16(1), u32(T[shardIsKas ? 's_open_kas' : 's_open_kcc20'].tailLen), u32(rLen));
  const ownTailBytes = outOfOrderShard ? BigInt(T.m_collect_kas.tailLen) : 0n;

  const embeddedTailKey = wrongTailTemplate ? 'm_settle_kcc20' : frozenTailKey;
  const embeddedTail = T[embeddedTailKey].tail;
  const preTailLen = pushInt(ownTailBytes).length;
  const tailPushPrefixLen = pushBytes(embeddedTail).length - embeddedTail.length;
  const tailOff = negTailOff ? Uint8Array.of(0x81) : BigInt(preTailLen + tailPushPrefixLen + (badTailOff ? 1 : 0));
  const tailLen = BigInt(embeddedTail.length + (oobTailLen ? 50000 : 0));

  const built = await buildSignedDraft({
    lockTime: CLOSE_DAA,
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([ownTailBytes, embeddedTail, extraBytes, data], 'm_collect_kas', mgrRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([2n, 0n, ZERO32_B, 0n, tailOff, tailLen], shardIsKas ? 's_open_kas' : 's_open_kcc20', sRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, sUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: chosenSh.kasValue, scriptPublicKey: spkOf(scriptFor(outFrozenState, embeddedTail)), covenant: { authorizingInput: 1, covenantId: chosenSh.shardCid } },
      { value: fund.value + chosenSh.reserve - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [2],
  });
  addAttack('3-Collect/CompactFrozen', name, built, { execute: [0, 1] });
}

await buildCollectAttack('ATK_3_1_COLLECT_NONCANONICAL_PREFIX_4D', { prefixOverride: '0x4d' });
await buildCollectAttack('ATK_3_2_COLLECT_NONCANONICAL_PREFIX_4E', { prefixOverride: '0x4e' });
await buildCollectAttack('ATK_3_3_COLLECT_TRUNCATED_RLEN', { rLenDelta: -10 });
await buildCollectAttack('ATK_3_4_COLLECT_WRONG_FROZEN_TAIL', { frozenTailKey: 's_open_kas' });
await buildCollectAttack('ATK_3_5_COLLECT_CROSS_ASSET_S_OPEN', { shardIsKas: false });
await buildCollectAttack('ATK_3_6_COLLECT_CROSS_ROUND_SHARD', { shardRoundId: 4n });
await buildCollectAttack('ATK_3_7_COLLECT_OUT_OF_ORDER_CURSOR', { outOfOrderShard: true });
await buildCollectAttack('ATK_3_8_COLLECT_TAMPER_RUNNING_TOTAL', { tamperRunningTotal: 5n });
await buildCollectAttack('ATK_3_9_COLLECT_FORCE_REFUND_WHEN_3_TICKETS', { totalTicketsTarget: 3, forceNextRole: 'refund' });
await buildCollectAttack('ATK_3_10_COLLECT_FORCE_SEALED_WHEN_2_TICKETS', { totalTicketsTarget: 2, forceNextRole: 'sealed' });
await buildCollectAttack('ATK_3_11_COMPACT_3TKT_KEEP_RECORDS', { totalTicketsTarget: 3, forceCompact: false });
await buildCollectAttack('ATK_3_12_COMPACT_3TKT_TAMPER_TICKETS', { totalTicketsTarget: 3, tamperCompactTickets: 1 });
await buildCollectAttack('ATK_3_13_COMPACT_2TKT_DROP_RECORDS_FORGE_120B', { totalTicketsTarget: 2, forceCompact: true });
await buildCollectAttack('ATK_3_14_ZERO_COPY_SOPEN_TAILOFF_PLUS_1', { badTailOff: true });
await buildCollectAttack('ATK_3_15_ZERO_COPY_SOPEN_NEG_TAILOFF', { negTailOff: true });
await buildCollectAttack('ATK_3_16_ZERO_COPY_SOPEN_OOB_TAILLEN', { oobTailLen: true });
await buildCollectAttack('ATK_3_17_ZERO_COPY_SOPEN_WRONG_TEMPLATE', { wrongTailTemplate: true });

// Direct S_FROZEN forged rc=0 / rc=1 attacks against M_SETTLE_KAS
async function buildFrozenIntegrityAttack(name, { rcField = 0, ticketsField = 2, decision = 1 } = {}) {
  const sh = makeShardFixture(0, 3, { isKas: true });
  const badFrozen = rcField === 0
    ? cat(Uint8Array.of(0x12), sh.openState.slice(1, 114), Uint8Array.of(0x00, 0x00), u32(ticketsField))
    : cat(Uint8Array.of(0x12), sh.openState.slice(1, 114), u16(1), u32(ticketsField), unhex(wBuyer.key, 32));
  const fRedeem = scriptFor(badFrozen, T.s_frozen.tail);
  const sUtxo = covUtxo(name + '-s', fRedeem, SHARD_KAS_DEPOSIT + BigInt(ticketsField) * PRICE_KAS, sh.shardCid);
  const mgrState = encodeMSettleState({
    remainingCount: 1, totalTickets: BigInt(ticketsField), decision, winnerPk: decision === 1 ? wWinner.key : ZERO32, shardCids: [sh.shardCid],
  });
  const mgrRedeem = scriptFor(mgrState, T.m_settle_kas.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo(name + '-fund');
  const data = cat(u32(T.s_frozen.tailLen), u32(fRedeem.length));
  const action = decision === 1 ? 2n : 3n;
  const outputs = [
    { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) },
    { value: SHARD_KAS_DEPOSIT, scriptPublicKey: p2pk(sh.firstPk) },
    { value: BigInt(ticketsField) * PRICE_KAS, scriptPublicKey: p2pk(decision === 1 ? wWinner.key : wBuyer.key) },
    { value: fund.value - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
  ];

  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([action, 1n, 0n, 0n, data], 'm_settle_kas', mgrRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([], 's_frozen', fRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, sUtxo, fund],
    outputs,
    authorizedInputIndices: [2],
  });
  addAttack('3-Collect/CompactFrozen', name, built, { execute: [0, 1] });
}

await buildFrozenIntegrityAttack('ATK_3_18_COMPACT_120B_FORCE_REFUND', { rcField: 0, ticketsField: 3, decision: 2 });
await buildFrozenIntegrityAttack('ATK_3_19_FORGED_FROZEN_RC0_TICKETS_2', { rcField: 0, ticketsField: 2, decision: 1 });
await buildFrozenIntegrityAttack('ATK_3_20_FORGED_FROZEN_RC1_TICKETS_3', { rcField: 1, ticketsField: 3, decision: 1 });

// ===========================================================================
// Surface 4: DRAW (batchRaw / sOpen 2-level verification) & REROLL manipulation
// ===========================================================================
async function buildDrawAttack(name, {
  pDaaOverride = null,
  tDaaOverride = null,
  pBlueOverride = null,
  tBlueOverride = null,
  wrongSeqCommit = false,
  useLeHash = false,
  jOffset = 0,
  iOffset = 0,
  tamperBatchRawByte = false,
  fakeBatchK = null,
  borrowOtherBatch = false,
  tamperBatchCum = false,
  submitFrozenAsOpen = false,
  tamperShardCidSlice = false,
} = {}) {
  const sh0 = makeShardFixture(0, 2, { isKas: true });
  const sh1 = makeShardFixture(1, 2, { isKas: true, winnerAt: 1 });
  const totalTickets = 4;
  const mgrDaa = DAA_BASE;
  const proofInfo = buildPassAProof(mgrDaa, 0, { pDaaOverride, tDaaOverride, pBlueOverride, tBlueOverride });
  const t = useLeHash ? sampleLe7(proofInfo.thash, totalTickets) : sampleBe7(proofInfo.thash, totalTickets);

  let b = t < 2 ? 0 : 1;
  if (borrowOtherBatch) b = 1 - b;
  const chosenSh = b === 0 ? sh0 : sh1;
  let k = fakeBatchK ?? 1;
  let j = Math.max(0, Math.min(k - 1, 0 + jOffset));
  let i = Math.max(0, Math.min(1, (t % 2) + iOffset));

  const batchRaw0 = cat(unhex(sh0.openHash, 32), u64(2n));
  const batchRaw1 = cat(unhex(sh1.openHash, 32), u64(4n));
  const batchMetas = [
    { hash: hex(blake2b256(batchRaw0)), cumTotal: 2n },
    { hash: hex(blake2b256(batchRaw1)), cumTotal: 4n },
  ];

  let batchRaw = b === 0 ? new Uint8Array(batchRaw0) : new Uint8Array(batchRaw1);
  if (fakeBatchK === 2) {
    batchRaw = cat(batchRaw0, batchRaw1);
  }
  if (tamperBatchRawByte) {
    batchRaw[5] ^= 0xff;
  }
  if (tamperBatchCum) {
    batchRaw.set(u64(b === 0 ? 3n : 5n), 32);
  }

  let sOpen = submitFrozenAsOpen ? chosenSh.frozenState : chosenSh.openState;
  const winnerPk = hex(chosenSh.openState.slice(116 + 36 * i + 4, 116 + 36 * i + 36));
  const mgrState = encodeMCollectOrSealedState({
    stageByte: 0x02,
    openedCount: 2,
    cursor: 0,
    totalTickets: BigInt(totalTickets),
    batchCount: 2,
    shardCids: [sh0.shardCid, sh1.shardCid],
    batchMetas,
  });
  const mgrRedeem = scriptFor(mgrState, T.m_sealed.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID, mgrDaa);
  const fund = fundUtxo(name + '-fund', 10_000_000_000n, wActor, mgrDaa + DRAW_DELAY_DAA);
  const nextShardCids = tamperShardCidSlice ? [sh0.shardCid, cidFor('attacker-cid')] : [sh0.shardCid, sh1.shardCid];
  const nextMgrRedeem = scriptFor(encodeMSettleState({
    remainingCount: 2, totalTickets: BigInt(totalTickets), decision: 1, winnerPk, shardCids: nextShardCids,
  }), T.m_settle_kas.tail);

  const data = cat(proofInfo.proof, u16(b), u16(k), u16(j), u16(i), batchRaw, sOpen);
  const built = await buildSignedDraft({
    lockTime: mgrDaa + DRAW_DELAY_DAA,
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([1n, T.m_settle_kas.tail, data], 'm_sealed', mgrRedeem), sequence: DRAW_DELAY_DAA, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: fund.value - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1],
  });
  const accessor = wrongSeqCommit
    ? { blockHash: proofInfo.accessor.blockHash, sequenceCommitment: cidFor('wrong-seq') }
    : proofInfo.accessor;
  addAttack('4-Draw/Reroll', name, built, { execute: [0], accessor });
}

await buildDrawAttack('ATK_4_1_DRAW_P_DAA_GE_BOUNDARY', { pDaaOverride: DAA_BASE + DRAW_DELAY_DAA });
await buildDrawAttack('ATK_4_2_DRAW_T_DAA_LT_BOUNDARY', { tDaaOverride: DAA_BASE + DRAW_DELAY_DAA - 1n });
await buildDrawAttack('ATK_4_3_DRAW_BLUESCORE_INVERTED', { pBlueOverride: 10n, tBlueOverride: 10n });
await buildDrawAttack('ATK_4_4_DRAW_WRONG_SEQCOMMIT', { wrongSeqCommit: true });
await buildDrawAttack('ATK_4_5_DRAW_UNREVERSED_LE_THASH', { useLeHash: true });
await buildDrawAttack('ATK_4_6_DRAW_OFF_BY_ONE_I', { iOffset: 1 });
await buildDrawAttack('ATK_4_7_DRAW_TAMPER_BATCH_RAW_BYTE', { tamperBatchRawByte: true });
await buildDrawAttack('ATK_4_8_DRAW_FAKE_BATCH_K_2', { fakeBatchK: 2 });
await buildDrawAttack('ATK_4_9_DRAW_BORROW_OTHER_BATCH', { borrowOtherBatch: true });
await buildDrawAttack('ATK_4_10_DRAW_TAMPER_BATCH_CUM_TICKETS', { tamperBatchCum: true });
await buildDrawAttack('ATK_4_11_DRAW_SUBMIT_FROZEN_AS_OPEN', { submitFrozenAsOpen: true });
await buildDrawAttack('ATK_4_12_DRAW_TAMPER_SHARD_CID_SLICE', { tamperShardCidSlice: true });

{
  // ATK_4_13: REROLL early at ageDaa = 431999
  const sh0 = makeShardFixture(0, 3, { isKas: true });
  const mgrState = encodeMCollectOrSealedState({
    stageByte: 0x02, openedCount: 1, totalTickets: 3n, batchCount: 1, shardCids: [sh0.shardCid], batchMetas: [{ hash: cidFor('b0'), cumTotal: 3n }],
  });
  const mgrRedeem = scriptFor(mgrState, T.m_sealed.tail);
  const mgrUtxo = covUtxo('atk413-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID, DAA_BASE);
  const fund = fundUtxo('atk413-fund');
  const built = await buildSignedDraft({
    lockTime: DAA_BASE + REROLL_TIMEOUT_DAA - 1n,
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([2n, new Uint8Array(0), new Uint8Array(0)], 'm_sealed', mgrRedeem), sequence: REROLL_TIMEOUT_DAA - 1n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(mgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: fund.value - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1],
  });
  addAttack('4-Draw/Reroll', 'ATK_4_13_REROLL_EARLY_431999', built, { execute: [0] });
}

{
  // ATK_4_14: REROLL mutating state bytes
  const sh0 = makeShardFixture(0, 3, { isKas: true });
  const mgrState = encodeMCollectOrSealedState({
    stageByte: 0x02, openedCount: 1, totalTickets: 3n, batchCount: 1, shardCids: [sh0.shardCid], batchMetas: [{ hash: cidFor('b0'), cumTotal: 3n }],
  });
  const badState = encodeMCollectOrSealedState({
    stageByte: 0x02, openedCount: 1, totalTickets: 3n, batchCount: 1, closeDaa: CLOSE_DAA + 1n, shardCids: [sh0.shardCid], batchMetas: [{ hash: cidFor('b0'), cumTotal: 3n }],
  });
  const mgrRedeem = scriptFor(mgrState, T.m_sealed.tail);
  const mgrUtxo = covUtxo('atk414-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID, DAA_BASE);
  const fund = fundUtxo('atk414-fund');
  const built = await buildSignedDraft({
    lockTime: DAA_BASE + REROLL_TIMEOUT_DAA,
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([2n, new Uint8Array(0), new Uint8Array(0)], 'm_sealed', mgrRedeem), sequence: REROLL_TIMEOUT_DAA, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(scriptFor(badState, T.m_sealed.tail)), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
      { value: fund.value - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1],
  });
  addAttack('4-Draw/Reroll', 'ATK_4_14_REROLL_MUTATE_STATE', built, { execute: [0] });
}

// ===========================================================================
// Surface 5: M_SETTLE_KAS & 264B S_FROZEN Coupling, Parsing, unlockDaa & Theft
// ===========================================================================

// 5A. 264B S_FROZEN cross-template co-spend & destruction bypass
async function buildSFrozenCrossTemplateAttack(name, {
  input0Kind = 'factory', // 'factory' | 'm_open_kas' | 'm_open_kcc20_fake' | 'm_collect_kas' | 'm_sealed' | 'm_settle_other_round'
  continueFrozen = false,
} = {}) {
  const sh = makeShardFixture(0, 3, { isKas: true, roundId: 4n });
  const fund = fundUtxo(name + '-fund');
  let in0Redeem;
  let in0Val = MANAGER_DEPOSIT;
  let in0Witness;
  let out0;
  let lockTime = DAA_BASE;

  if (input0Kind === 'factory') {
    in0Redeem = scriptFor(encodeFactoryState(0n, FACTORY_STRIDE), T.factory.tail);
    in0Val = FACTORY_DEPOSIT;
    in0Witness = encodeWitness([unhex(ZERO32, 32), unhex(wCreator.key, 32), PRICE_KAS, EXEC_REWARD_KAS, CLOSE_DAA, DAA_BASE, BigInt(T.factory.tailLen), T.m_open_kas.tail], 'factory', in0Redeem);
    out0 = { value: FACTORY_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  } else if (input0Kind === 'm_open_kas' || input0Kind === 'm_open_kcc20_fake') {
    const isFakeKcc = input0Kind === 'm_open_kcc20_fake';
    const mgrKey = isFakeKcc ? 'm_open_kcc20' : 'm_open_kas';
    in0Redeem = scriptFor(encodeMOpenState({
      roundId: 4n, assetCid: isFakeKcc ? sh.shardCid : ZERO32, price: isFakeKcc ? PRICE_KCC20 : PRICE_KAS, execReward: isFakeKcc ? EXEC_REWARD_KCC20 : EXEC_REWARD_KAS, openedCount: 0,
    }), T[mgrKey].tail);
    in0Witness = encodeWitness([2n, 0n, new Uint8Array(0), new Uint8Array(0)], mgrKey, in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) };
  } else if (input0Kind === 'm_open_kcc20_open_shard') {
    in0Redeem = scriptFor(encodeMOpenState({
      roundId: 4n, assetCid: sh.shardCid, price: PRICE_KCC20, execReward: EXEC_REWARD_KCC20, openedCount: 0,
    }), T.m_open_kcc20.tail);
    in0Witness = encodeWitness([1n, BigInt(T.m_open_kcc20.tailLen), T.s_open_kcc20.tail, cat(u32(1), unhex(wBuyer.key, 32))], 'm_open_kcc20', in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  } else if (input0Kind === 'm_collect_kas') {
    lockTime = CLOSE_DAA;
    in0Redeem = scriptFor(encodeMCollectOrSealedState({
      stageByte: 0x04, roundId: 4n, openedCount: 1, cursor: 0, totalTickets: 0n, batchCount: 0, shardCids: [sh.shardCid],
    }), T.m_collect_kas.tail);
    in0Witness = encodeWitness([0n, T.s_frozen.tail, T.m_sealed.tail, cat(u16(1), u32(T.s_open_kas.tailLen), u32(sh.openRedeem.length))], 'm_collect_kas', in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  } else if (input0Kind === 'm_sealed') {
    in0Redeem = scriptFor(encodeMCollectOrSealedState({
      stageByte: 0x02, roundId: 4n, openedCount: 1, totalTickets: 3n, batchCount: 1, shardCids: [sh.shardCid], batchMetas: [{ hash: cidFor('b0'), cumTotal: 3n }],
    }), T.m_sealed.tail);
    in0Witness = encodeWitness([2n, new Uint8Array(0), new Uint8Array(0)], 'm_sealed', in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  } else {
    // m_settle_other_round (roundId=0) or self-round with continueFrozen
    const targetRound = continueFrozen ? 4n : 0n;
    in0Redeem = scriptFor(encodeMSettleState({
      roundId: targetRound, remainingCount: 1, totalTickets: 3n, decision: 1, winnerPk: wWinner.key, shardCids: [sh.shardCid],
    }), T.m_settle_kas.tail);
    in0Witness = encodeWitness([2n, 1n, 0n, 0n, cat(u32(T.s_frozen.tailLen), u32(sh.frozenRedeem.length))], 'm_settle_kas', in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) };
  }

  const in0Utxo = covUtxo(name + '-in0', in0Redeem, in0Val, KASWIN_CID);
  const sUtxo = covUtxo(name + '-s', sh.frozenRedeem, sh.kasValue, sh.shardCid);
  const outputs = [out0];
  if (continueFrozen) {
    outputs.push({ value: sh.kasValue, scriptPublicKey: sh.frozenSpk, covenant: { authorizingInput: 1, covenantId: sh.shardCid } });
    outputs.push({ value: in0Val + fund.value - out0.value - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) });
  } else {
    outputs.push({ value: in0Val + sh.kasValue + fund.value - out0.value - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) });
  }

  const built = await buildSignedDraft({
    lockTime,
    inputs: [
      { previousOutpoint: in0Utxo.outpoint, signatureScript: in0Witness, sequence: 0n, computeBudget: 30 },
      { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([], 's_frozen', sh.frozenRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [in0Utxo, sUtxo, fund],
    outputs,
    authorizedInputIndices: [2],
  });
  addAttack('5-SettleKas/SFrozen', name, built, { execute: [0, 1] });
}

await buildSFrozenCrossTemplateAttack('ATK_5_1_SFROZEN_COSIGN_FACTORY', { input0Kind: 'factory' });
await buildSFrozenCrossTemplateAttack('ATK_5_2_SFROZEN_COSIGN_M_OPEN_KAS', { input0Kind: 'm_open_kas' });
await buildSFrozenCrossTemplateAttack('ATK_5_3_SFROZEN_COSIGN_M_OPEN_KCC20_FAKE', { input0Kind: 'm_open_kcc20_fake' });
await buildSFrozenCrossTemplateAttack('ATK_5_3b_SFROZEN_COSIGN_M_OPEN_KCC20_OPEN_SHARD', { input0Kind: 'm_open_kcc20_open_shard' });
await buildSFrozenCrossTemplateAttack('ATK_5_4_SFROZEN_COSIGN_M_COLLECT_KAS', { input0Kind: 'm_collect_kas' });
await buildSFrozenCrossTemplateAttack('ATK_5_5_SFROZEN_COSIGN_M_SEALED', { input0Kind: 'm_sealed' });
await buildSFrozenCrossTemplateAttack('ATK_5_6_SFROZEN_NON_ZERO_AUTH_OUTPUT', { input0Kind: 'm_settle_self', continueFrozen: true });
await buildSFrozenCrossTemplateAttack('ATK_5_7_SFROZEN_CROSS_ROUND_M_SETTLE', { input0Kind: 'm_settle_other_round' });

// 5B. M_SETTLE_KAS parsing, queue-pop, unlockDaa, and theft attacks
async function buildSettleKasAttack(name, {
  action = 2,
  remainingCount = 2,
  k = 1,
  unlockDaa = 0n,
  inDaaOverride = null,
  nextUnlockDaaOverride = null,
  sequenceOverride = null,
  lockTimeOverride = null,
  execReward = EXEC_REWARD_KAS,
  prefixOverride = null, // '0x4d'
  rLenDelta = 0,
  tailLenDelta = 0,
  impersonateSOpen = false,
  skipQueueHead = false,
  duplicateShard = false,
  badPopBytes = 0, // -32 | 32
  noDecrementRemaining = false,
  earlyDestroyManager = false,
  finalNoDestroyManager = false,
  finalSkimCreator4Kas = false,
  skimFirstBuyerDeposit = false,
  underpayWinner = 0n,
  zeroFundInput = false,
  overDrainReward = 0n,
  extraCovInput = false,
  ghostCovOutput = false,
} = {}) {
  const sh0 = makeShardFixture(0, 3, { isKas: true });
  const sh1 = makeShardFixture(1, 3, { isKas: true });
  const sh2 = makeShardFixture(2, 3, { isKas: true });
  const allShards = [sh0, sh1, sh2].slice(0, remainingCount);
  const totalTickets = allShards.reduce((s, sh) => s + BigInt(sh.shardTickets), 0n);

  const mgrState = encodeMSettleState({
    remainingCount, totalTickets, decision: 1, winnerPk: wWinner.key, unlockDaa, execReward, shardCids: allShards.map(s => s.shardCid),
  });
  const mgrRedeem = scriptFor(mgrState, T.m_settle_kas.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  const isFinal = k === remainingCount;
  const continueMgr = (!isFinal && !earlyDestroyManager) || (isFinal && finalNoDestroyManager);
  const ownTailBytes = continueMgr ? BigInt(T.m_settle_kas.tailLen) : 0n;
  const inDaa = inDaaOverride ?? (unlockDaa === 0n && !isFinal ? DAA_BASE : 0n);
  const nextUnlockDaa = nextUnlockDaaOverride ?? (unlockDaa === 0n && !isFinal ? inDaa + SELF_CLAIM_WINDOW_DAA : unlockDaa);
  const sequence = sequenceOverride ?? (action === 1 && unlockDaa === 0n ? SELF_CLAIM_WINDOW_DAA : 0n);
  const lockTime = lockTimeOverride ?? (action === 1 && unlockDaa > 0n ? unlockDaa : 0n);

  const chosen = [];
  for (let j = 0; j < k; j++) {
    if (skipQueueHead && j === 0 && remainingCount >= 2) chosen.push(allShards[1]);
    else if (duplicateShard && j === 1) chosen.push(allShards[0]);
    else chosen.push(allShards[j]);
  }

  const rLens = [];
  const shardInputs = [];
  const shardUtxos = [];
  const depositOutputs = [];
  let totalPrize = 0n;

  for (let j = 0; j < k; j++) {
    const sh = chosen[j];
    let inRedeem = impersonateSOpen && j === 0 ? sh.openRedeem : sh.frozenRedeem;
    if (prefixOverride === '0x4d' && j === 0) {
      inRedeem = cat(Uint8Array.of(0x6b, 0x4d), u16(sh.frozenState.length), sh.frozenState, T.s_frozen.tail);
    }
    const inSpk = spkOf(inRedeem);
    const inVal = impersonateSOpen && j === 0 ? sh.openKasValue : sh.kasValue;
    const inSig = impersonateSOpen && j === 0
      ? encodeWitness([2n, 0n, ZERO32_B, 0n, 0n, 0n], 's_open_kas', inRedeem)
      : encodeWitness([], 's_frozen', inRedeem);
    rLens.push(u32(inRedeem.length + (j === 0 ? rLenDelta : 0)));
    totalPrize += BigInt(sh.shardTickets) * PRICE_KAS;
    shardInputs.push({ previousOutpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, signatureScript: inSig, sequence: 0n, computeBudget: 30 });
    shardUtxos.push({ outpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, value: inVal, spk: inSpk, daa: DAA_BASE, utxoDaa: DAA_BASE, covenantId: sh.shardCid });
    const depVal = skimFirstBuyerDeposit && j === 0 ? SHARD_KAS_DEPOSIT - 10_000_000n : SHARD_KAS_DEPOSIT;
    depositOutputs.push({ value: depVal, scriptPublicKey: p2pk(skimFirstBuyerDeposit && j === 0 ? wAttacker.key : sh.firstPk) });
  }

  let out0;
  if (continueMgr) {
    let nextQueue = allShards.slice(k).map(s => s.shardCid);
    if (badPopBytes === -32) nextQueue = allShards.map(s => s.shardCid);
    else if (badPopBytes === 32) nextQueue = allShards.slice(k + 1).map(s => s.shardCid);
    const nextRem = noDecrementRemaining ? remainingCount : nextQueue.length;
    const nextState = encodeMSettleState({
      remainingCount: nextRem, totalTickets, decision: 1, winnerPk: wWinner.key, unlockDaa: nextUnlockDaa, execReward, shardCids: nextQueue,
    });
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(scriptFor(nextState, T.m_settle_kas.tail)), covenant: { authorizingInput: 0, covenantId: MGR_CID } };
  } else {
    out0 = {
      value: finalSkimCreator4Kas ? MANAGER_DEPOSIT - 10_000_000n : MANAGER_DEPOSIT,
      scriptPublicKey: p2pk(finalSkimCreator4Kas || earlyDestroyManager ? wAttacker.key : wCreator.key),
    };
  }

  const totalRew = execReward * BigInt(k);
  const baseWinnerAmt = action === 1 ? (totalPrize > totalRew ? totalPrize - totalRew : 100_000_000n) : totalPrize;
  const winnerAmt = baseWinnerAmt - underpayWinner;

  const extraInputs = [];
  const extraUtxos = [];
  if (extraCovInput) {
    const ext = makeShardFixture(9, 1, { isKas: true });
    extraInputs.push({ previousOutpoint: { transactionId: txidFor(`${name}-ext`), index: 1 }, signatureScript: encodeWitness([], 's_frozen', ext.frozenRedeem), sequence: 0n, computeBudget: 30 });
    extraUtxos.push({ outpoint: { transactionId: txidFor(`${name}-ext`), index: 1 }, value: ext.kasValue, spk: ext.frozenSpk, daa: DAA_BASE, utxoDaa: DAA_BASE, covenantId: ext.shardCid });
  }
  const fund = zeroFundInput ? null : fundUtxo(name + '-fund', 200_000_000n);
  const inputUtxos = [mgrUtxo, ...shardUtxos, ...extraUtxos, ...(fund ? [fund] : [])];
  const inputs = [
    { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([BigInt(action), BigInt(k), ownTailBytes, inDaa, cat(u32(T.s_frozen.tailLen + tailLenDelta), ...rLens)], 'm_settle_kas', mgrRedeem), sequence, computeBudget: 30 },
    ...shardInputs,
    ...extraInputs,
    ...(fund ? [{ previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 }] : []),
  ];

  const outputs = [
    out0,
    ...depositOutputs,
    { value: winnerAmt, scriptPublicKey: p2pk(wWinner.key) },
  ];
  if (ghostCovOutput) {
    outputs.push({ value: 100_000_000n, scriptPublicKey: sh0.frozenSpk, covenant: { authorizingInput: 0, covenantId: MGR_CID } });
  }
  if (!zeroFundInput || overDrainReward > 0n) {
    const inSum = inputUtxos.reduce((a, b) => a + b.value, 0n);
    const outSum = outputs.reduce((a, b) => a + b.value, 0n);
    const chg = overDrainReward > 0n ? overDrainReward : (inSum - outSum - DEFAULT_FEE);
    if (chg > 0n) outputs.push({ value: chg, scriptPublicKey: p2pk(wAttacker.key) });
  }

  const built = await buildSignedDraft({
    lockTime,
    inputs,
    inputUtxos,
    outputs,
    authorizedInputIndices: zeroFundInput ? [] : [1 + k + extraUtxos.length],
  });
  addAttack('5-SettleKas/SFrozen', name, built, { execute: [0, 1] });
}

await buildSettleKasAttack('ATK_5_8_MSETTLE_S_OPEN_IMPERSONATE_FROZEN', { impersonateSOpen: true, remainingCount: 1, k: 1 });
await buildSettleKasAttack('ATK_5_9_MSETTLE_NONCANONICAL_PREFIX_4D', { prefixOverride: '0x4d', remainingCount: 1, k: 1 });
await buildSettleKasAttack('ATK_5_10_MSETTLE_TRUNCATED_RLEN', { rLenDelta: -10, remainingCount: 1, k: 1 });
await buildSettleKasAttack('ATK_5_11_MSETTLE_WRONG_SFROZEN_TAIL', { tailLenDelta: -10, remainingCount: 1, k: 1 });
await buildSettleKasAttack('ATK_5_12_MSETTLE_SKIP_QUEUE_HEAD', { skipQueueHead: true, remainingCount: 2, k: 1 });
await buildSettleKasAttack('ATK_5_13_MSETTLE_DUPLICATE_SHARD_CID', { duplicateShard: true, remainingCount: 2, k: 2 });
await buildSettleKasAttack('ATK_5_14_MSETTLE_BAD_POP_LEN_ZERO', { badPopBytes: -32, noDecrementRemaining: true, remainingCount: 2, k: 1 });
await buildSettleKasAttack('ATK_5_15_MSETTLE_BAD_POP_LEN_64', { badPopBytes: 32, remainingCount: 3, k: 1 });
await buildSettleKasAttack('ATK_5_16_MSETTLE_EARLY_DESTROY_MANAGER', { earlyDestroyManager: true, remainingCount: 2, k: 1 });
await buildSettleKasAttack('ATK_5_17_MSETTLE_FINAL_NO_DESTROY_MANAGER', { finalNoDestroyManager: true, remainingCount: 1, k: 1 });
await buildSettleKasAttack('ATK_5_18_MSETTLE_FINAL_SKIM_CREATOR_4KAS', { finalSkimCreator4Kas: true, remainingCount: 1, k: 1 });
await buildSettleKasAttack('ATK_5_19_MSETTLE_UNLOCK0_MID_TAMPER_INDAA', { remainingCount: 2, k: 1, unlockDaa: 0n, inDaaOverride: DAA_BASE - 1000n });
await buildSettleKasAttack('ATK_5_20_MSETTLE_UNLOCK_NONZERO_RESET_TO_0', { remainingCount: 2, k: 1, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA, nextUnlockDaaOverride: 0n });
await buildSettleKasAttack('ATK_5_21_MSETTLE_UNLOCK_NONZERO_EXTEND', { remainingCount: 2, k: 1, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA, nextUnlockDaaOverride: DAA_BASE + SELF_CLAIM_WINDOW_DAA + 1000n });
await buildSettleKasAttack('ATK_5_22_MSETTLE_EXEC_EARLY_AGE_431999', { action: 1, remainingCount: 1, k: 1, unlockDaa: 0n, sequenceOverride: SELF_CLAIM_WINDOW_DAA - 1n });
await buildSettleKasAttack('ATK_5_23_MSETTLE_EXEC_EARLY_CLTV', { action: 1, remainingCount: 1, k: 1, unlockDaa: DAA_BASE + SELF_CLAIM_WINDOW_DAA, lockTimeOverride: DAA_BASE + SELF_CLAIM_WINDOW_DAA - 1n });
await buildSettleKasAttack('ATK_5_24_MSETTLE_EXEC_ZERO_REWARD', { action: 1, remainingCount: 1, k: 1, unlockDaa: 0n, execReward: 0n });
await buildSettleKasAttack('ATK_5_25_MSETTLE_EXEC_DRAIN_WINNER', { action: 1, remainingCount: 1, k: 1, unlockDaa: 0n, execReward: 3n * PRICE_KAS });
await buildSettleKasAttack('ATK_5_26_MSETTLE_KAS_SKIM_FIRST_BUYER_DEPOSIT', { remainingCount: 1, k: 1, skimFirstBuyerDeposit: true });
await buildSettleKasAttack('ATK_5_27_MSETTLE_KAS_UNDERPAY_WINNER', { remainingCount: 1, k: 1, underpayWinner: 1n });
await buildSettleKasAttack('ATK_5_28_MSETTLE_KAS_0FUND_OVER_REWARD', { action: 1, remainingCount: 1, k: 1, zeroFundInput: true, overDrainReward: EXEC_REWARD_KAS + 10_000_000n });
await buildSettleKasAttack('ATK_5_29_MSETTLE_KAS_EXTRA_COV_INPUT', { remainingCount: 1, k: 1, extraCovInput: true });
await buildSettleKasAttack('ATK_5_30_MSETTLE_KAS_GHOST_COV_OUTPUT', { remainingCount: 1, k: 1, ghostCovOutput: true });

// ===========================================================================
// Surface 6: M_SETTLE_KCC20 & 1-tx REFUND_ALL (KAS + KCC20)
// ===========================================================================
async function buildSettleKcc20Attack(name, {
  action = 2,
  remainingCount = 2,
  k = 1,
  mergeInputs = 0,
  wrongVaultOwner = false,
  splitSecondOutput = false,
  underpayWinner = false,
  carrierKas = WINNER_CARRIER_MIN,
  ownerScheme = KCC20_OWNER_SCHEME.P2PK_SCHNORR,
  corruptKcc20Suffix = false,
  extraExecKcc20Input = false,
  skim4KasDeposit = false,
} = {}) {
  const pool = Array.from({ length: Math.max(remainingCount, k) }, (_, j) => makeShardFixture(j, 3, { isKas: false }));
  const totalTickets = pool.slice(0, remainingCount).reduce((s, sh) => s + BigInt(sh.shardTickets), 0n);
  const mgrState = encodeMSettleState({
    assetCid: ASSET_CID, price: PRICE_KCC20, execReward: EXEC_REWARD_KCC20, remainingCount, totalTickets, decision: 1, winnerPk: wWinner.key, shardCids: pool.slice(0, remainingCount).map(s => s.shardCid),
  });
  const mgrRedeem = scriptFor(mgrState, T.m_settle_kcc20.tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  const isFinal = k >= remainingCount;
  const ownTailBytes = isFinal ? 0n : BigInt(T.m_settle_kcc20.tailLen);
  const inDaa = !isFinal ? DAA_BASE : 0n;
  const nextUnlockDaa = !isFinal ? inDaa + SELF_CLAIM_WINDOW_DAA : 0n;
  const sequence = action === 1 ? SELF_CLAIM_WINDOW_DAA : 0n;

  const rLens = [];
  const shardInputs = [];
  const shardUtxos = [];
  const vaultUtxos = [];
  const depositOutputs = [];
  let totalPrize = 0n;

  for (let j = 0; j < k; j++) {
    const sh = pool[j];
    rLens.push(u32(sh.frozenRedeem.length));
    const sp = BigInt(sh.shardTickets) * PRICE_KCC20;
    totalPrize += sp;
    shardInputs.push({ previousOutpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, signatureScript: encodeWitness([], 's_frozen', sh.frozenRedeem), sequence: 0n, computeBudget: 30 });
    shardUtxos.push({ outpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, value: SHARD_LEDGER_DEPOSIT, spk: sh.frozenSpk, daa: DAA_BASE, utxoDaa: DAA_BASE, covenantId: sh.shardCid });
    const vOwner = wrongVaultOwner && j === 0 ? pool[1].shardCid : sh.shardCid;
    vaultUtxos.push(kcc20Utxo(`${name}-v-${j}`, sp, vOwner, KCC20_OWNER_SCHEME.OWNER_COVENANT_ID, SHARD_VAULT_DEPOSIT, DAA_BASE, ASSET_CID, corruptKcc20Suffix));
    depositOutputs.push({ value: skim4KasDeposit && j === 0 ? SHARD_KCC20_TOTAL_DEPOSIT - 10_000_000n : SHARD_KCC20_TOTAL_DEPOSIT, scriptPublicKey: p2pk(sh.firstPk) });
  }

  const mergeCount = mergeInputs + (extraExecKcc20Input ? 1 : 0);
  const extraUtxos = Array.from({ length: mergeCount }, (_, m) =>
    kcc20Utxo(`${name}-m-${m}`, 100_000n, wWinner.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, SHARD_VAULT_DEPOSIT),
  );
  const mergeTotal = BigInt(mergeCount) * 100_000n;
  const totalRew = EXEC_REWARD_KCC20 * BigInt(k);
  const mergedOutAmt = action === 1 ? 0n : (underpayWinner ? totalPrize + mergeTotal - 1n : totalPrize + mergeTotal);

  const nextKccStates = action === 1
    ? [
        { amount: totalPrize - totalRew + mergeTotal, owner: wWinner.key, ownerScheme },
        { amount: totalRew, owner: wAttacker.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
      ]
    : splitSecondOutput
      ? [
          { amount: mergedOutAmt - 100_000n, owner: wWinner.key, ownerScheme },
          { amount: 100_000n, owner: wAttacker.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
        ]
      : [{ amount: mergedOutAmt, owner: wWinner.key, ownerScheme }];

  const vaultInputs = vaultUtxos.map((vu, idx) => {
    const wv = buildKcc20Witness({ nextStates: idx === 0 ? nextKccStates : [], redeemBytes: vu.redeem, leader: idx === 0, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID });
    return { previousOutpoint: vu.outpoint, signatureScript: wv.scriptHex, sequence: 0n, computeBudget: 35 };
  });

  const extraInputs = [];
  const scriptInputs = [];
  for (let idx = 0; idx < extraUtxos.length; idx++) {
    const wEx = buildKcc20Witness({ redeemBytes: extraUtxos[idx].redeem, leader: false, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR });
    extraInputs.push({ previousOutpoint: extraUtxos[idx].outpoint, signatureScript: wEx.scriptHex, sequence: 0n, computeBudget: 35 });
    scriptInputs.push({ inputIndex: 1 + 2 * k + idx, prebuiltSignatureScript: wEx.scriptHex, signatureOffsets: [wEx.sigOffset], ownerKey: wWinner.key });
  }

  const out0 = isFinal
    ? { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) }
    : {
        value: MANAGER_DEPOSIT,
        scriptPublicKey: spkOf(scriptFor(encodeMSettleState({
          assetCid: ASSET_CID, price: PRICE_KCC20, execReward: EXEC_REWARD_KCC20, remainingCount: remainingCount - k, totalTickets, decision: 1, winnerPk: wWinner.key, unlockDaa: nextUnlockDaa, shardCids: pool.slice(k, remainingCount).map(s => s.shardCid),
        }), T.m_settle_kcc20.tail)),
        covenant: { authorizingInput: 0, covenantId: MGR_CID },
      };

  const kccOutputs = nextKccStates.map((st, idx) => {
    const { spk } = kcc20Out({ amount: st.amount, owner: st.owner, ownerScheme: st.ownerScheme, corruptSuffix: corruptKcc20Suffix });
    return { value: idx === 0 ? carrierKas : 150_000_000n, scriptPublicKey: spk, covenant: { authorizingInput: 1 + k, covenantId: ASSET_CID } };
  });

  const fund = fundUtxo(name + '-fund', 400_000_000n);
  const inputUtxos = [mgrUtxo, ...shardUtxos, ...vaultUtxos, ...extraUtxos, fund];
  const kasIn = inputUtxos.reduce((s, u) => s + u.value, 0n);
  const kasOutFixed = out0.value + depositOutputs.reduce((s, o) => s + o.value, 0n) + kccOutputs.reduce((s, o) => s + o.value, 0n);

  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([BigInt(action), BigInt(k), ownTailBytes, mergedOutAmt, inDaa, cat(u32(T.s_frozen.tailLen), ...rLens)], 'm_settle_kcc20', mgrRedeem), sequence, computeBudget: 30 },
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
      { value: kasIn - kasOutFixed - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1 + 2 * k + mergeCount],
    scriptInputs,
    signer: mergeCount > 0 ? wWinner : wActor,
  });
  addAttack('6-SettleKcc20/RefundAll', name, built, { execute: [0, 1] });
}

await buildSettleKcc20Attack('ATK_6_1_SETTLE_KCC20_WRONG_VAULT_OWNER', { wrongVaultOwner: true });
await buildSettleKcc20Attack('ATK_6_2_SETTLE_KCC20_K4_OVER_MAX_BATCH', { remainingCount: 4, k: 4 });
await buildSettleKcc20Attack('ATK_6_3_SETTLE_KCC20_MERGE_PLUS_K_GT_3', { remainingCount: 2, k: 2, mergeInputs: 2 });
await buildSettleKcc20Attack('ATK_6_4_SETTLE_KCC20_SELF_SPLIT_SECOND_OUTPUT', { remainingCount: 1, k: 1, mergeInputs: 1, splitSecondOutput: true });
await buildSettleKcc20Attack('ATK_6_5_SETTLE_KCC20_SELF_UNDERPAY_WINNER', { remainingCount: 1, k: 1, underpayWinner: true });
await buildSettleKcc20Attack('ATK_6_6_SETTLE_KCC20_SELF_LOW_CARRIER', { remainingCount: 1, k: 1, carrierKas: WINNER_CARRIER_MIN - 1n });
await buildSettleKcc20Attack('ATK_6_7_SETTLE_KCC20_SELF_NON_P2PK_SCHEME', { remainingCount: 1, k: 1, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID });
await buildSettleKcc20Attack('ATK_6_8_SETTLE_KCC20_FORGED_SUFFIX_FROM_INPUT', { remainingCount: 1, k: 1, corruptKcc20Suffix: true });
await buildSettleKcc20Attack('ATK_6_9_SETTLE_KCC20_EXEC_EXTRA_KCC20_INPUT', { action: 1, remainingCount: 1, k: 1, extraExecKcc20Input: true });
await buildSettleKcc20Attack('ATK_6_10_SETTLE_KCC20_SKIM_4KAS_DEPOSIT', { remainingCount: 1, k: 1, skim4KasDeposit: true });

// 6B. 1-tx REFUND_ALL (action=3) KAS & KCC-20 attacks
async function buildRefundAllAttack(name, {
  isKas = true,
  remainingCount = 1,
  k = 1,
  rc = 2,
  forceCompact = false,
  swapBuyerPk = false,
  skimFirstBuyerDep = false,
  truncateRecords = false,
  splitKcc20Refund = false,
} = {}) {
  const pool = Array.from({ length: remainingCount }, (_, j) => makeShardFixture(j, forceCompact ? 3 : rc, { isKas, forceCompact }));
  const assetCid = isKas ? ZERO32 : ASSET_CID;
  const price = isKas ? PRICE_KAS : PRICE_KCC20;
  const totalTickets = pool.reduce((s, sh) => s + BigInt(sh.shardTickets), 0n);
  const settleKey = isKas ? 'm_settle_kas' : 'm_settle_kcc20';
  const mgrState = encodeMSettleState({
    assetCid, price, execReward: 0n, remainingCount, totalTickets, decision: 2, winnerPk: ZERO32, shardCids: pool.map(s => s.shardCid),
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
    let inRedeem = sh.frozenRedeem;
    if (truncateRecords && j === 0) {
      const truncState = encodeShardFrozenState(encodeShardOpenState({
        managerCid: MGR_CID, assetCid, firstBuyerPk: sh.firstPk, price, records: [{ cum: 1, pk: sh.firstPk }],
      }), 1);
      inRedeem = scriptFor(truncState, T.s_frozen.tail);
    }
    rLens.push(u32(inRedeem.length));
    shardInputs.push({ previousOutpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, signatureScript: encodeWitness([], 's_frozen', inRedeem), sequence: 0n, computeBudget: 30 });
    shardUtxos.push({ outpoint: { transactionId: txidFor(`${name}-sh-${j}`), index: 1 }, value: isKas ? sh.kasValue : SHARD_LEDGER_DEPOSIT, spk: spkOf(inRedeem), daa: DAA_BASE, utxoDaa: DAA_BASE, covenantId: sh.shardCid });
    const baseDep = isKas ? SHARD_KAS_DEPOSIT : SHARD_KCC20_TOTAL_DEPOSIT;
    depositOutputs.push({ value: skimFirstBuyerDep && j === 0 ? baseDep - 10_000_000n : baseDep, scriptPublicKey: p2pk(sh.firstPk) });
    if (!isKas) {
      vaultUtxos.push(kcc20Utxo(`${name}-v-${j}`, BigInt(sh.shardTickets) * price, sh.shardCid, KCC20_OWNER_SCHEME.OWNER_COVENANT_ID, SHARD_VAULT_DEPOSIT));
    }
    sh.recs.forEach((rec, idx) => {
      const prev = idx === 0 ? 0 : sh.recs[idx - 1].cum;
      buyerRefunds.push({ pk: swapBuyerPk && idx === 0 ? wAttacker.key : rec.pk, amount: BigInt(rec.cum - prev) * price });
    });
  }

  const data = cat(u32(T.s_frozen.tailLen), ...rLens);
  const fund = fundUtxo(name + '-fund', 500_000_000n);

  if (isKas) {
    const refundOutputs = buyerRefunds.map(r => ({ value: r.amount, scriptPublicKey: p2pk(r.pk) }));
    const inSum = MANAGER_DEPOSIT + shardUtxos.reduce((s, u) => s + u.value, 0n) + fund.value;
    const outSumFixed = MANAGER_DEPOSIT + depositOutputs.reduce((s, o) => s + o.value, 0n) + refundOutputs.reduce((s, o) => s + o.value, 0n);
    const built = await buildSignedDraft({
      inputs: [
        { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([3n, BigInt(k), 0n, 0n, data], 'm_settle_kas', mgrRedeem), sequence: 0n, computeBudget: 30 },
        ...shardInputs,
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [mgrUtxo, ...shardUtxos, fund],
      outputs: [
        { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) },
        ...depositOutputs,
        ...refundOutputs,
        { value: inSum - outSumFixed - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
      ],
      authorizedInputIndices: [1 + k],
    });
    addAttack('6-SettleKcc20/RefundAll', name, built, { execute: [0, 1] });
    return;
  }

  const nextKccStates = splitKcc20Refund
    ? [
        { amount: buyerRefunds[0].amount - 100_000n, owner: buyerRefunds[0].pk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
        { amount: 100_000n, owner: wAttacker.key, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR },
      ]
    : buyerRefunds.map(r => ({ amount: r.amount, owner: r.pk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR }));
  const vaultInputs = vaultUtxos.map((vu, idx) => {
    const wv = buildKcc20Witness({ nextStates: idx === 0 ? nextKccStates : [], redeemBytes: vu.redeem, leader: idx === 0, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID });
    return { previousOutpoint: vu.outpoint, signatureScript: wv.scriptHex, sequence: 0n, computeBudget: 35 };
  });
  const kccOutputs = nextKccStates.map(st => {
    const { spk } = kcc20Out({ amount: st.amount, owner: st.owner, ownerScheme: st.ownerScheme });
    return { value: WINNER_CARRIER_MIN, scriptPublicKey: spk, covenant: { authorizingInput: 1 + k, covenantId: ASSET_CID } };
  });
  const inputUtxos = [mgrUtxo, ...shardUtxos, ...vaultUtxos, fund];
  const kasIn = inputUtxos.reduce((s, u) => s + u.value, 0n);
  const kasOutFixed = MANAGER_DEPOSIT + depositOutputs.reduce((s, o) => s + o.value, 0n) + kccOutputs.reduce((s, o) => s + o.value, 0n);
  const built = await buildSignedDraft({
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([3n, BigInt(k), 0n, 0n, 0n, data], 'm_settle_kcc20', mgrRedeem), sequence: 0n, computeBudget: 30 },
      ...shardInputs,
      ...vaultInputs,
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos,
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) },
      ...depositOutputs,
      ...kccOutputs,
      { value: kasIn - kasOutFixed - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1 + 2 * k],
  });
  addAttack('6-SettleKcc20/RefundAll', name, built, { execute: [0, 1] });
}

await buildRefundAllAttack('ATK_6_11_REFUND_ALL_KAS_PARTIAL_K1_OF_2', { isKas: true, remainingCount: 2, k: 1, rc: 1 });
await buildRefundAllAttack('ATK_6_12_REFUND_ALL_KAS_COMPACT_120B_FORCED', { isKas: true, remainingCount: 1, k: 1, forceCompact: true });
await buildRefundAllAttack('ATK_6_13_REFUND_ALL_KAS_SWAP_BUYER_PK', { isKas: true, remainingCount: 1, k: 1, rc: 2, swapBuyerPk: true });
await buildRefundAllAttack('ATK_6_14_REFUND_ALL_KAS_SKIM_FIRST_BUYER_DEPOSIT', { isKas: true, remainingCount: 2, k: 2, rc: 1, skimFirstBuyerDep: true });
await buildRefundAllAttack('ATK_6_15_REFUND_ALL_KAS_TRUNCATED_RECORDS', { isKas: true, remainingCount: 1, k: 1, rc: 2, truncateRecords: true });
await buildRefundAllAttack('ATK_6_16_REFUND_ALL_KCC20_SWAP_BUYER_PK', { isKas: false, remainingCount: 2, k: 2, rc: 1, swapBuyerPk: true });
await buildRefundAllAttack('ATK_6_17_REFUND_ALL_KCC20_SKIM_4KAS_DEPOSIT', { isKas: false, remainingCount: 1, k: 1, rc: 1, skimFirstBuyerDep: true });
await buildRefundAllAttack('ATK_6_18_REFUND_ALL_KCC20_SPLIT_BUYER_OUTPUT', { isKas: false, remainingCount: 1, k: 1, rc: 1, splitKcc20Refund: true });

// ===========================================================================
// Surface 7: v3.3 — Immediate Permissionless Collect Reserve Pool (0.08 + 0.0002*(rc-1) KAS)
// ===========================================================================

// 1. Short-reserve on OPEN_SHARD_* and BUY_*
async function buildOpenShardReserveAttack(name, { isKas = true, reserveVal = 0n } = {}) {
  const mgrKey = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const sOpenKey = isKas ? 's_open_kas' : 's_open_kcc20';
  const price = isKas ? PRICE_KAS : PRICE_KCC20;
  const execReward = isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20;
  const mgrState = encodeMOpenState({ assetCid: isKas ? ZERO32 : ASSET_CID, price, execReward, openedCount: 0 });
  const mgrRedeem = scriptFor(mgrState, T[mgrKey].tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo(name + '-fund');

  const initShard = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: isKas ? ZERO32 : ASSET_CID, firstBuyerPk: wBuyer.key, price, records: [{ cum: 1, pk: wBuyer.key }],
  });
  const initShardRedeem = scriptFor(initShard, T[sOpenKey].tail);
  const shardOutVal = (isKas ? SHARD_KAS_DEPOSIT + price : SHARD_LEDGER_DEPOSIT) + reserveVal;
  const shardCid = covenantId(fund.outpoint, [{ index: 1, value: shardOutVal, spk: spkOf(initShardRedeem) }]);
  const nextMgrRedeem = scriptFor(encodeMOpenState({
    assetCid: isKas ? ZERO32 : ASSET_CID, price, execReward, openedCount: 1, shardCids: [shardCid],
  }), T[mgrKey].tail);

  if (isKas) {
    const built = await buildSignedDraft({
      inputs: [
        { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([1n, BigInt(T[mgrKey].tailLen), T[sOpenKey].tail, cat(u32(1), unhex(wBuyer.key, 32))], mgrKey, mgrRedeem), sequence: 0n, computeBudget: 30 },
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [mgrUtxo, fund],
      outputs: [
        { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
        { value: shardOutVal, scriptPublicKey: spkOf(initShardRedeem), covenant: { authorizingInput: 1, covenantId: shardCid } },
        { value: fund.value - shardOutVal - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
      ],
      authorizedInputIndices: [1],
    });
    addAttack('7-v3.3/ReservePool', name, built, { execute: [0] });
  } else {
    const buyerKcc = kcc20Utxo(name + '-kcc', price, wBuyer.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, SHARD_VAULT_DEPOSIT);
    const outVault = kcc20Out({ amount: price, owner: shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID });
    const wKcc = buildKcc20Witness({ nextStates: [{ amount: price, owner: shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID }], redeemBytes: buyerKcc.redeem, mode: 'p2pk' });
    const built = await buildSignedDraft({
      inputs: [
        { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([1n, BigInt(T[mgrKey].tailLen), T[sOpenKey].tail, cat(u32(1), unhex(wBuyer.key, 32))], mgrKey, mgrRedeem), sequence: 0n, computeBudget: 30 },
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
        { previousOutpoint: buyerKcc.outpoint, signatureScript: wKcc.scriptHex, sequence: 0n, computeBudget: 30 },
      ],
      inputUtxos: [mgrUtxo, fund, buyerKcc],
      outputs: [
        { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
        { value: shardOutVal, scriptPublicKey: spkOf(initShardRedeem), covenant: { authorizingInput: 1, covenantId: shardCid } },
        { value: SHARD_VAULT_DEPOSIT, scriptPublicKey: outVault.spk, covenant: { authorizingInput: 2, covenantId: ASSET_CID } },
        { value: fund.value - shardOutVal - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
      ],
      authorizedInputIndices: [1],
      scriptInputs: [{ inputIndex: 2, prebuiltSignatureScript: wKcc.scriptHex, signatureOffsets: [wKcc.sigOffset], ownerKey: wBuyer.key }],
      signer: wBuyer,
    });
    addAttack('7-v3.3/ReservePool', name, built, { execute: [0] });
  }
}

await buildOpenShardReserveAttack('ATK_7_1_OPEN_SHARD_KAS_SHORT_008KAS', { isKas: true, reserveVal: 0n });
await buildOpenShardReserveAttack('ATK_7_2_OPEN_SHARD_KAS_SHORT_1SOMPI', { isKas: true, reserveVal: COLLECT_BASE_RESERVE - 1n });
await buildOpenShardReserveAttack('ATK_7_3_OPEN_SHARD_KCC20_SHORT_008KAS', { isKas: false, reserveVal: 0n });
await buildOpenShardReserveAttack('ATK_7_4_OPEN_SHARD_KCC20_SHORT_1SOMPI', { isKas: false, reserveVal: COLLECT_BASE_RESERVE - 1n });

async function buildBuyReserveAttack(name, { isKas = true, nextReserveOverride = COLLECT_BASE_RESERVE, priceOverride = null } = {}) {
  const price = priceOverride ?? (isKas ? PRICE_KAS : PRICE_KCC20);
  const sOpenKey = isKas ? 's_open_kas' : 's_open_kcc20';
  const sState = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: isKas ? ZERO32 : ASSET_CID, firstBuyerPk: wBuyer.key, price, records: [{ cum: 1, pk: wBuyer.key }],
  });
  const nextS = encodeShardOpenState({
    managerCid: MGR_CID, assetCid: isKas ? ZERO32 : ASSET_CID, firstBuyerPk: wBuyer.key, price, records: [{ cum: 1, pk: wBuyer.key }, { cum: 2, pk: wAttacker.key }],
  });
  const sRedeem = scriptFor(sState, T[sOpenKey].tail);
  const shardCid = cidFor(name);
  const sInVal = (isKas ? SHARD_KAS_DEPOSIT + price : SHARD_LEDGER_DEPOSIT) + COLLECT_BASE_RESERVE;
  const sOutVal = (isKas ? SHARD_KAS_DEPOSIT + 2n * price : SHARD_LEDGER_DEPOSIT) + nextReserveOverride;
  const sUtxo = covUtxo(name + '-s', sRedeem, sInVal, shardCid);
  const fund = fundUtxo(name + '-fund', priceOverride ? 4_600_000_000_000_000n : 10_000_000_000n);

  if (isKas) {
    const built = await buildSignedDraft({
      inputs: [
        { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([1n, 1n, unhex(wAttacker.key, 32), BigInt(T[sOpenKey].tailLen), 0n, 0n], sOpenKey, sRedeem), sequence: 0n, computeBudget: 30 },
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [sUtxo, fund],
      outputs: [
        { value: sOutVal, scriptPublicKey: spkOf(scriptFor(nextS, T[sOpenKey].tail)), covenant: { authorizingInput: 0, covenantId: shardCid } },
        { value: sInVal + fund.value - sOutVal - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
      ],
      authorizedInputIndices: [1],
    });
    addAttack('7-v3.3/ReservePool', name, built, { execute: [0] });
  } else {
    const vUtxo = kcc20Utxo(name + '-v', price, shardCid, KCC20_OWNER_SCHEME.OWNER_COVENANT_ID, SHARD_VAULT_DEPOSIT);
    const bUtxo = kcc20Utxo(name + '-b', price, wAttacker.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, SHARD_VAULT_DEPOSIT);
    const wV = buildKcc20Witness({ nextStates: [{ amount: 2n * price, owner: shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID }], redeemBytes: vUtxo.redeem, mode: 'covenant', covInputIndex: 0 });
    const wB = buildKcc20Witness({ redeemBytes: bUtxo.redeem, leader: false, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR });
    const outV = kcc20Out({ amount: 2n * price, owner: shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID });
    const built = await buildSignedDraft({
      inputs: [
        { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([1n, 1n, unhex(wAttacker.key, 32), BigInt(T[sOpenKey].tailLen), 0n, 0n], sOpenKey, sRedeem), sequence: 0n, computeBudget: 30 },
        { previousOutpoint: vUtxo.outpoint, signatureScript: wV.scriptHex, sequence: 0n, computeBudget: 30 },
        { previousOutpoint: bUtxo.outpoint, signatureScript: wB.scriptHex, sequence: 0n, computeBudget: 30 },
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [sUtxo, vUtxo, bUtxo, fund],
      outputs: [
        { value: sOutVal, scriptPublicKey: spkOf(scriptFor(nextS, T[sOpenKey].tail)), covenant: { authorizingInput: 0, covenantId: shardCid } },
        { value: SHARD_VAULT_DEPOSIT, scriptPublicKey: outV.spk, covenant: { authorizingInput: 1, covenantId: ASSET_CID } },
        { value: sInVal + 2n * SHARD_VAULT_DEPOSIT + fund.value - sOutVal - SHARD_VAULT_DEPOSIT - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
      ],
      authorizedInputIndices: [3],
      scriptInputs: [{ inputIndex: 2, prebuiltSignatureScript: wB.scriptHex, signatureOffsets: [wB.sigOffset], ownerKey: wAttacker.key }],
      signer: wAttacker,
    });
    addAttack('7-v3.3/ReservePool', name, built, { execute: [0] });
  }
}

await buildBuyReserveAttack('ATK_7_5_BUY_KAS_NO_PER_BUY_RESERVE', { isKas: true, nextReserveOverride: COLLECT_BASE_RESERVE });
await buildBuyReserveAttack('ATK_7_6_BUY_KAS_SHORT_1SOMPI', { isKas: true, nextReserveOverride: COLLECT_BASE_RESERVE + COLLECT_PER_BUY_RESERVE - 1n });
await buildBuyReserveAttack('ATK_7_7_BUY_KAS_OVER_1SOMPI', { isKas: true, nextReserveOverride: COLLECT_BASE_RESERVE + COLLECT_PER_BUY_RESERVE + 1n });
await buildBuyReserveAttack('ATK_7_8_BUY_KCC20_NO_PER_BUY_RESERVE', { isKas: false, nextReserveOverride: COLLECT_BASE_RESERVE });
await buildBuyReserveAttack('ATK_7_9_BUY_KCC20_SHORT_1SOMPI', { isKas: false, nextReserveOverride: COLLECT_BASE_RESERVE + COLLECT_PER_BUY_RESERVE - 1n });

// 2. Pre-closeDaa front-run & cross-template co-spend to steal reserve
async function buildReserveCollectAttack(name, {
  isKas = true,
  k = 1,
  rc = 3,
  lockTime = CLOSE_DAA,
  overDeduct = 0n,
  skimManager = 0n,
  keepReserveInFrozen = false,
  zeroFundInput = false,
  rewardOutOverride = null,
  omitChangeOutput = false,
  sOpenAction = 2,
} = {}) {
  const shards = Array.from({ length: k }, (_, j) => makeShardFixture(j, rc, { isKas }));
  const shardCids = shards.map(s => s.shardCid);
  const mgrKey = isKas ? 'm_collect_kas' : 'm_collect_kcc20';
  const sOpenKey = isKas ? 's_open_kas' : 's_open_kcc20';
  const mgrState = encodeMCollectOrSealedState({
    stageByte: 0x04,
    assetCid: isKas ? ZERO32 : ASSET_CID,
    price: isKas ? PRICE_KAS : PRICE_KCC20,
    execReward: isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
    openedCount: k,
    cursor: 0,
    totalTickets: 0n,
    batchCount: 0,
    shardCids,
  });
  const mgrRedeem = scriptFor(mgrState, T[mgrKey].tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);

  let runTot = 0n;
  const rawParts = [];
  for (const sh of shards) {
    runTot += BigInt(sh.shardTickets);
    rawParts.push(cat(unhex(sh.openHash, 32), u64(runTot)));
  }
  const batchMeta = { hash: hex(blake2b256(cat(...rawParts))), cumTotal: runTot };
  const nextMgrRedeem = scriptFor(encodeMCollectOrSealedState({
    stageByte: 0x02,
    assetCid: isKas ? ZERO32 : ASSET_CID,
    price: isKas ? PRICE_KAS : PRICE_KCC20,
    execReward: isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
    openedCount: k,
    cursor: 0,
    totalTickets: runTot,
    batchCount: 1,
    shardCids,
    batchMetas: [batchMeta],
  }), T.m_sealed.tail);

  const data = cat(u16(k), u32(T[sOpenKey].tailLen), ...shards.map(s => u32(s.openRedeem.length)));
  const preTailLen = pushInt(0n).length;
  const tailPushPrefixLen = pushBytes(T.s_frozen.tail).length - T.s_frozen.tail.length;
  const tailOff = BigInt(preTailLen + tailPushPrefixLen);
  const tailLen = BigInt(T.s_frozen.tailLen);

  const inputs = [
    { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([0n, T.s_frozen.tail, T.m_sealed.tail, data], mgrKey, mgrRedeem), sequence: 0n, computeBudget: 30 },
  ];
  const inputUtxos = [mgrUtxo];
  const outputs = [
    { value: MANAGER_DEPOSIT - skimManager, scriptPublicKey: spkOf(nextMgrRedeem), covenant: { authorizingInput: 0, covenantId: MGR_CID } },
  ];

  for (let j = 0; j < k; j++) {
    const sh = shards[j];
    const sUtxo = covUtxo(`${name}-s${j}`, sh.openRedeem, sh.openKasValue, sh.shardCid);
    inputUtxos.push(sUtxo);
    inputs.push({ previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([BigInt(sOpenAction), 0n, ZERO32_B, 0n, tailOff, tailLen], sOpenKey, sh.openRedeem), sequence: 0n, computeBudget: 30 });
    const outVal = keepReserveInFrozen ? sh.openKasValue : (sh.kasValue - overDeduct);
    outputs.push({
      value: outVal,
      scriptPublicKey: sh.frozenSpk,
      covenant: { authorizingInput: 1 + j, covenantId: sh.shardCid },
    });
  }

  if (!zeroFundInput) {
    const fund = fundUtxo(name + '-fund');
    inputUtxos.push(fund);
    inputs.push({ previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 });
  }
  if (!omitChangeOutput) {
    const inSum = inputUtxos.reduce((a, b) => a + b.value, 0n);
    const outSum = outputs.reduce((a, b) => a + b.value, 0n);
    const chgVal = rewardOutOverride ?? (inSum - outSum - DEFAULT_FEE);
    outputs.push({ value: chgVal, scriptPublicKey: p2pk(wAttacker.key) });
  }

  const built = await buildSignedDraft({
    lockTime,
    inputs,
    inputUtxos,
    outputs,
    authorizedInputIndices: zeroFundInput ? [] : [1 + k],
  });
  addAttack('7-v3.3/ReservePool', name, built, { execute: [0, 1] });
}

await buildReserveCollectAttack('ATK_7_10_COLLECT_EARLY_BEFORE_CLOSE_KAS', { isKas: true, lockTime: CLOSE_DAA - 1n });
await buildReserveCollectAttack('ATK_7_11_COLLECT_EARLY_BEFORE_CLOSE_KCC20', { isKas: false, lockTime: CLOSE_DAA - 1n });

async function buildSOpenCollectCrossTemplateAttack(name, { input0Kind = 'factory', isKasShard = true } = {}) {
  const sh = makeShardFixture(0, 3, { isKas: isKasShard, roundId: 4n });
  const sOpenKey = isKasShard ? 's_open_kas' : 's_open_kcc20';
  const fund = fundUtxo(name + '-fund');

  let in0Redeem;
  let in0Val = MANAGER_DEPOSIT;
  let in0Witness;
  let out0;
  let lockTime = DAA_BASE;

  const tailOff = 0n;
  const tailLen = BigInt(T.s_frozen.tailLen);
  const embeddedTailArg = T.s_frozen.tail;

  if (input0Kind === 'factory') {
    in0Redeem = scriptFor(encodeFactoryState(0n, FACTORY_STRIDE), T.factory.tail);
    in0Val = FACTORY_DEPOSIT;
    in0Witness = encodeWitness([unhex(ZERO32, 32), unhex(wCreator.key, 32), PRICE_KAS, EXEC_REWARD_KAS, CLOSE_DAA, DAA_BASE, BigInt(T.factory.tailLen), embeddedTailArg], 'factory', in0Redeem);
    out0 = { value: FACTORY_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  } else if (input0Kind === 'm_open_kas' || input0Kind === 'm_open_kcc20_fake') {
    const isFakeKcc = input0Kind === 'm_open_kcc20_fake';
    const mgrKey = isFakeKcc ? 'm_open_kcc20' : 'm_open_kas';
    in0Redeem = scriptFor(encodeMOpenState({
      roundId: 4n, assetCid: isFakeKcc ? sh.shardCid : ZERO32, price: isFakeKcc ? PRICE_KCC20 : PRICE_KAS, execReward: isFakeKcc ? EXEC_REWARD_KCC20 : EXEC_REWARD_KAS, openedCount: 0,
    }), T[mgrKey].tail);
    in0Witness = encodeWitness([3n, 0n, embeddedTailArg, new Uint8Array(0)], mgrKey, in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  } else if (input0Kind === 'm_sealed') {
    in0Redeem = scriptFor(encodeMCollectOrSealedState({
      stageByte: 0x02, openedCount: 1, totalTickets: 3n, batchCount: 1, shardCids: [sh.shardCid], batchMetas: [{ hash: cidFor('b0'), cumTotal: 3n }],
    }), T.m_sealed.tail);
    in0Witness = encodeWitness([2n, embeddedTailArg, new Uint8Array(0)], 'm_sealed', in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  } else if (input0Kind === 'm_settle_kas') {
    in0Redeem = scriptFor(encodeMSettleState({
      remainingCount: 1, totalTickets: 3n, decision: 1, winnerPk: wWinner.key, shardCids: [sh.shardCid],
    }), T.m_settle_kas.tail);
    in0Witness = encodeWitness([2n, 1n, 0n, 0n, cat(u32(T.s_frozen.tailLen), u32(sh.frozenRedeem.length))], 'm_settle_kas', in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  } else {
    lockTime = CLOSE_DAA;
    in0Redeem = scriptFor(encodeMCollectOrSealedState({
      stageByte: 0x04, roundId: 0n, openedCount: 1, cursor: 0, totalTickets: 0n, batchCount: 0, shardCids: [sh.shardCid],
    }), T.m_collect_kas.tail);
    const data = cat(u16(1), u32(T[sOpenKey].tailLen), u32(sh.openRedeem.length));
    in0Witness = encodeWitness([0n, embeddedTailArg, T.m_sealed.tail, data], 'm_collect_kas', in0Redeem);
    out0 = { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(in0Redeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } };
  }

  const in0Utxo = covUtxo(name + '-in0', in0Redeem, in0Val, KASWIN_CID);
  const sUtxo = covUtxo(name + '-s', sh.openRedeem, sh.openKasValue, sh.shardCid);
  const inSum = in0Val + sh.openKasValue + fund.value;

  const built = await buildSignedDraft({
    lockTime,
    inputs: [
      { previousOutpoint: in0Utxo.outpoint, signatureScript: in0Witness, sequence: 0n, computeBudget: 30 },
      { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([2n, 0n, ZERO32_B, 0n, tailOff, tailLen], sOpenKey, sh.openRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [in0Utxo, sUtxo, fund],
    outputs: [
      out0,
      { value: sh.kasValue, scriptPublicKey: sh.frozenSpk, covenant: { authorizingInput: 1, covenantId: sh.shardCid } },
      { value: inSum - out0.value - sh.kasValue - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
    ],
    authorizedInputIndices: [2],
  });
  addAttack('7-v3.3/ReservePool', name, built, { execute: [1] });
}

await buildSOpenCollectCrossTemplateAttack('ATK_7_12_SOPEN_COLLECT_COSIGN_FACTORY', { input0Kind: 'factory' });
await buildSOpenCollectCrossTemplateAttack('ATK_7_13_SOPEN_COLLECT_COSIGN_M_OPEN_KAS', { input0Kind: 'm_open_kas' });
await buildSOpenCollectCrossTemplateAttack('ATK_7_14_SOPEN_COLLECT_COSIGN_M_OPEN_KCC20_FAKE', { input0Kind: 'm_open_kcc20_fake', isKasShard: false });
await buildSOpenCollectCrossTemplateAttack('ATK_7_15_SOPEN_COLLECT_COSIGN_M_SEALED', { input0Kind: 'm_sealed' });
await buildSOpenCollectCrossTemplateAttack('ATK_7_16_SOPEN_COLLECT_COSIGN_M_SETTLE_KAS', { input0Kind: 'm_settle_kas' });
await buildSOpenCollectCrossTemplateAttack('ATK_7_17_SOPEN_COLLECT_CROSS_ROUND_MCOLLECT', { input0Kind: 'm_collect_other_round' });

// 3. Over-deduct / retain reserve / 0-funding-input drain & FEE_CAP bypass
await buildReserveCollectAttack('ATK_7_18_COLLECT_OVER_DEDUCT_1SOMPI', { overDeduct: 1n });
await buildReserveCollectAttack('ATK_7_19_COLLECT_SKIM_MANAGER_4KAS', { skimManager: COLLECT_BASE_RESERVE });
await buildReserveCollectAttack('ATK_7_20_COLLECT_KEEP_RESERVE_IN_FROZEN', { keepReserveInFrozen: true });
await buildReserveCollectAttack('ATK_7_21_COLLECT_0FUND_OVER_RESERVE', {
  k: 1, rc: 3, zeroFundInput: true, rewardOutOverride: reserveOf(3) + 10_000_000n,
});
await buildReserveCollectAttack('ATK_7_22_COLLECT_0FUND_K2_FULL_SHARD_NO_CHANGE', {
  k: 2, rc: 1024, zeroFundInput: true, omitChangeOutput: true,
});

// 4. Deprecated action=3 & tightened KAS price upper-bound overflow
await buildReserveCollectAttack('ATK_7_23_SOPEN_DEPRECATED_ACTION_3', { sOpenAction: 3 });
await buildFactoryAttack('ATK_7_24_FACTORY_EXCEED_TIGHTENED_KAS_PRICE', {
  // Factory uses PRICE_KAS normally; override via custom test below
});
{
  // ATK_7_24: Factory tightened KAS price check (> (VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE - COLLECT_PER_BUY_RESERVE) / 2)
  const overPrice = (VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE - COLLECT_PER_BUY_RESERVE) / 2n + 1n;
  const fState = encodeFactoryState(0n, FACTORY_STRIDE);
  const fRedeem = scriptFor(fState, T.factory.tail);
  const nextFRedeem = scriptFor(encodeFactoryState(4n, FACTORY_STRIDE), T.factory.tail);
  const initMgrRedeem = scriptFor(encodeMOpenState({ price: overPrice, execReward: EXEC_REWARD_KAS }), T.m_open_kas.tail);
  const fUtxo = covUtxo('atk724-f', fRedeem, FACTORY_DEPOSIT, KASWIN_CID);
  const fund = fundUtxo('atk724-fund');
  const built = await buildSignedDraft({
    lockTime: DAA_BASE,
    inputs: [
      { previousOutpoint: fUtxo.outpoint, signatureScript: encodeWitness([unhex(ZERO32, 32), unhex(wCreator.key, 32), overPrice, EXEC_REWARD_KAS, CLOSE_DAA, DAA_BASE, BigInt(T.factory.tailLen), T.m_open_kas.tail], 'factory', fRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [fUtxo, fund],
    outputs: [
      { value: FACTORY_DEPOSIT, scriptPublicKey: spkOf(nextFRedeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } },
      { value: MANAGER_DEPOSIT, scriptPublicKey: spkOf(initMgrRedeem), covenant: { authorizingInput: 0, covenantId: KASWIN_CID } },
      { value: fund.value - MANAGER_DEPOSIT - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1],
  });
  attacks[attacks.length - 1] = { surface: '7-v3.3/ReservePool', name: 'ATK_7_24_FACTORY_EXCEED_TIGHTENED_KAS_PRICE', vmCase: toVmCase('ATK_7_24_FACTORY_EXCEED_TIGHTENED_KAS_PRICE', 'fail', built.draft, { execute: [0] }) };
}
{
  // ATK_7_25: M_OPEN_KAS with over-tightened KAS price
  const overPrice = (VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE - COLLECT_PER_BUY_RESERVE) / 2n + 1n;
  const mgrRedeem = scriptFor(encodeMOpenState({ price: overPrice, openedCount: 0 }), T.m_open_kas.tail);
  const mgrUtxo = covUtxo('atk725-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const fund = fundUtxo('atk725-fund');
  const built = await buildSignedDraft({
    lockTime: CLOSE_DAA,
    inputs: [
      { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([2n, 0n, new Uint8Array(0), new Uint8Array(0)], 'm_open_kas', mgrRedeem), sequence: 0n, computeBudget: 30 },
      { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
    ],
    inputUtxos: [mgrUtxo, fund],
    outputs: [
      { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) },
      { value: fund.value - DEFAULT_FEE, scriptPublicKey: p2pk(wActor.key) },
    ],
    authorizedInputIndices: [1],
  });
  addAttack('7-v3.3/ReservePool', 'ATK_7_25_MOPEN_KAS_EXCEED_TIGHTENED_KAS_PRICE', built, { execute: [0] });
}
await buildBuyReserveAttack('ATK_7_26_BUY_KAS_OVERFLOW_VALUE_LIMIT', {
  isKas: true,
  priceOverride: (VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE) / 2n,
  nextReserveOverride: COLLECT_BASE_RESERVE + COLLECT_PER_BUY_RESERVE,
});

// 5. Terminal full-deposit conservation via M_SETTLE_* (reject old v3.2 1.80 / 3.80 KAS skim)
async function buildTerminalFullDepositSkimAttack(name, { isKas = true, isRefund = false } = {}) {
  const rc = isRefund ? 1 : 3;
  const sh = makeShardFixture(0, rc, { isKas });
  const assetCid = isKas ? ZERO32 : ASSET_CID;
  const price = isKas ? PRICE_KAS : PRICE_KCC20;
  const vaultAmount = BigInt(sh.shardTickets) * price;
  const settleKey = isKas ? 'm_settle_kas' : 'm_settle_kcc20';
  const mgrState = encodeMSettleState({
    assetCid,
    price,
    execReward: isKas ? EXEC_REWARD_KAS : EXEC_REWARD_KCC20,
    remainingCount: 1,
    totalTickets: BigInt(sh.shardTickets),
    decision: isRefund ? 2 : 1,
    winnerPk: isRefund ? ZERO32 : wWinner.key,
    shardCids: [sh.shardCid],
  });
  const mgrRedeem = scriptFor(mgrState, T[settleKey].tail);
  const mgrUtxo = covUtxo(name + '-mgr', mgrRedeem, MANAGER_DEPOSIT, MGR_CID);
  const sUtxo = covUtxo(name + '-s', sh.frozenRedeem, sh.kasValue, sh.shardCid);
  const fund = fundUtxo(name + '-fund');
  const action = isRefund ? 3n : 2n;
  const data = cat(u32(T.s_frozen.tailLen), u32(sh.frozenRedeem.length));
  const fullDep = isKas ? SHARD_KAS_DEPOSIT : SHARD_KCC20_TOTAL_DEPOSIT;
  const skimDep = fullDep - 20_000_000n;

  if (isKas) {
    const built = await buildSignedDraft({
      inputs: [
        { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([action, 1n, 0n, 0n, data], settleKey, mgrRedeem), sequence: 0n, computeBudget: 30 },
        { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([], 's_frozen', sh.frozenRedeem), sequence: 0n, computeBudget: 30 },
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [mgrUtxo, sUtxo, fund],
      outputs: [
        { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) },
        { value: skimDep, scriptPublicKey: p2pk(sh.firstPk) },
        { value: vaultAmount, scriptPublicKey: p2pk(isRefund ? sh.firstPk : wWinner.key) },
        { value: sUtxo.value + fund.value - skimDep - vaultAmount - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
      ],
      authorizedInputIndices: [2],
    });
    addAttack('7-v3.3/ReservePool', name, built, { execute: [0, 1] });
  } else {
    const vUtxo = kcc20Utxo(name + '-v', vaultAmount, sh.shardCid, KCC20_OWNER_SCHEME.OWNER_COVENANT_ID, SHARD_VAULT_DEPOSIT);
    const outOwner = isRefund ? sh.firstPk : wWinner.key;
    const outKcc = kcc20Out({ amount: vaultAmount, owner: outOwner, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR });
    const wV = buildKcc20Witness({ nextStates: [{ amount: vaultAmount, owner: outOwner, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR }], redeemBytes: vUtxo.redeem, mode: 'covenant', covInputIndex: 0 });
    const built = await buildSignedDraft({
      inputs: [
        { previousOutpoint: mgrUtxo.outpoint, signatureScript: encodeWitness([action, 1n, 0n, isRefund ? 0n : vaultAmount, 0n, data], settleKey, mgrRedeem), sequence: 0n, computeBudget: 30 },
        { previousOutpoint: sUtxo.outpoint, signatureScript: encodeWitness([], 's_frozen', sh.frozenRedeem), sequence: 0n, computeBudget: 30 },
        { previousOutpoint: vUtxo.outpoint, signatureScript: wV.scriptHex, sequence: 0n, computeBudget: 30 },
        { previousOutpoint: fund.outpoint, signatureScript: '', sequence: 0n, computeBudget: 10 },
      ],
      inputUtxos: [mgrUtxo, sUtxo, vUtxo, fund],
      outputs: [
        { value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(wCreator.key) },
        { value: skimDep, scriptPublicKey: p2pk(sh.firstPk) },
        { value: WINNER_CARRIER_MIN, scriptPublicKey: outKcc.spk, covenant: { authorizingInput: 2, covenantId: ASSET_CID } },
        { value: sUtxo.value + vUtxo.value + fund.value - skimDep - WINNER_CARRIER_MIN - DEFAULT_FEE, scriptPublicKey: p2pk(wAttacker.key) },
      ],
      authorizedInputIndices: [3],
    });
    addAttack('7-v3.3/ReservePool', name, built, { execute: [0, 1] });
  }
}

await buildTerminalFullDepositSkimAttack('ATK_7_27_SETTLE_PAYOUT_KAS_SKIM_020KAS_TO_180', { isKas: true, isRefund: false });
await buildTerminalFullDepositSkimAttack('ATK_7_28_SETTLE_PAYOUT_KCC20_SKIM_020KAS_TO_380', { isKas: false, isRefund: false });
await buildTerminalFullDepositSkimAttack('ATK_7_29_SETTLE_REFUND_KAS_SKIM_020KAS_TO_180', { isKas: true, isRefund: true });
await buildTerminalFullDepositSkimAttack('ATK_7_30_SETTLE_REFUND_KCC20_SKIM_020KAS_TO_380', { isKas: false, isRefund: true });

// ===========================================================================
// Execute all adversarial vectors in real kaspa-txscript 2.1.0 VM
// ===========================================================================
const tmpDir = mkdtempSync(join(tmpdir(), 'kaswin-v3-redteam14-'));
let results = [];
try {
  const inFile = join(tmpDir, 'attacks.ndjson');
  const outFile = join(tmpDir, 'results.ndjson');
  writeFileSync(inFile, attacks.map(a => JSON.stringify(a.vmCase)).join('\n') + '\n');
  const proc = spawnSync(VM_BIN, [inFile, outFile], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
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

const report = attacks.map((atk, idx) => {
  const res = results[idx];
  const rejected = !res.matches ? false : true;
  const errors = res.contextError
    ? `CTX:${res.contextError}`
    : res.inputs.filter(x => !x.ok).map(x => `in${x.input}:${x.error}`).join('; ');
  return {
    surface: atk.surface,
    name: atk.name,
    blocked: rejected,
    exploited: !rejected,
    reason: errors || 'ACCEPTED_BY_VM',
  };
});

console.log(JSON.stringify(report, null, 2));
const exploited = report.filter(r => r.exploited);
console.error(`REDTEAM_TOTAL=${report.length} BLOCKED=${report.length - exploited.length} EXPLOITED=${exploited.length}`);
if (exploited.length > 0) {
  console.error('EXPLOITED_VECTORS:', exploited.map(e => e.name));
  process.exit(2);
}
