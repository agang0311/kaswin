/**
 * End-to-end unit & real-VM (kaspa-txscript 2.1.0) verification for Kaswin v3 Phase 2 engine
 * (`scripts/protocols/kaswin-v3/*`). Uses only synthetic deterministic keys and offline mocks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  blake2b256,
  cat,
  covenantId,
  hex,
  le,
  p2pk,
  p2sh,
  unhex,
} from '../../scripts/core.mjs';
import { domainHash } from '../../scripts/core/lib/blake3.js';
import { spkText } from '../../scripts/chain/nodes.mjs';
import { MAINNET } from '../../scripts/chain/mainnet.mjs';
import { openMemoryWallet } from '../../scripts/wallet/wallet.mjs';
import { KCC20_OWNER_SCHEME, MAINNET_KUSDT_CID } from '../../scripts/protocols/kusdt-v2/constants.mjs';
import { kcc20RedeemAndSpk } from '../../scripts/protocols/kusdt-v2/codec.mjs';
import {
  COLLECT_BASE_RESERVE,
  COLLECT_PER_BUY_RESERVE,
  DECISION,
  DRAW_DELAY_DAA,
  FACTORY_DEPOSIT,
  FACTORY_SLOTS,
  FACTORY_STRIDE,
  FROZEN_V3_TEMPLATE_HASHES,
  KASWIN_V3_TEMPLATE_ORDER,
  KASWIN_V3_VERSION,
  MANAGER_DEPOSIT,
  PRICE_MIN_KAS,
  REROLL_TIMEOUT_DAA,
  ROLE,
  SELF_CLAIM_WINDOW_DAA,
  SHARD_KAS_DEPOSIT,
  SHARD_KCC20_TOTAL_DEPOSIT,
  SHARD_LEDGER_DEPOSIT,
  SHARD_VAULT_DEPOSIT,
  WINNER_CARRIER_MIN,
  ZERO32,
  buildBuyTx,
  buildCollectBatchTx,
  buildCreateRoundTx,
  buildDrawTx,
  buildEmptyCloseTx,
  buildFactoryGenesisTx,
  buildOpenShardTx,
  buildRerollTx,
  buildSettleBatchTx,
  buildStartCollectTx,
  collectReserveForRecords,
  computeBatchMeta,
  decodeAnyV3State,
  discoverKaswinV3Root,
  discoverKaswinV3RoundShards,
  encodeKaswinV3State,
  freezeShardOpenState,
  kaswinV3DrawSample,
  loadKaswinV3Profile,
  recoverCollectBatchPreimages,
  recoverCovenantUtxoState,
  recoverFactorySlotLocally,
  redeemForState,
  resolveKaswinV3DrawWinner,
  verifyKaswinV3Redeem,
} from '../../scripts/protocols/kaswin-v3/index.mjs';

const VM_BIN = process.env.KASWIN_VM_BIN
  || '/root/kaspa/references/toolchains/rolling-vm-target/release/kaswin-rolling-vm';
const V3_ARTIFACTS_DIR = join(process.cwd(), 'contracts/kaswin-v3/artifacts');
const KCC20_SUFFIX = Uint8Array.from(
  Buffer.from(
    JSON.parse(readFileSync(join(process.cwd(), 'contracts/kusdt-v2/artifacts/kcc20-suffix.json'), 'utf8')).suffixHex,
    'hex',
  ),
);

const ASSET_CID = MAINNET_KUSDT_CID;
const PRICE_KAS = PRICE_MIN_KAS;
const PRICE_KCC20 = 1_000_000n;
const DAA_BASE = 700_000_000n;
const CLOSE_DAA = 700_005_000n;
const NOW_DAA = DAA_BASE;

const wCreator = openMemoryWallet('11'.repeat(32), { prefix: MAINNET.addressPrefix });
const wBuyer = openMemoryWallet('22'.repeat(32), { prefix: MAINNET.addressPrefix });
const wWinner = openMemoryWallet('33'.repeat(32), { prefix: MAINNET.addressPrefix });
const wActor = openMemoryWallet('44'.repeat(32), { prefix: MAINNET.addressPrefix });

function loadTestProfile() {
  const artifacts = {};
  for (const name of KASWIN_V3_TEMPLATE_ORDER) {
    artifacts[name] = JSON.parse(readFileSync(join(V3_ARTIFACTS_DIR, `${name}.json`), 'utf8'));
  }
  return loadKaswinV3Profile(artifacts);
}

const txidFor = label => createHash('sha256').update(`kaswin-v3-engine:${label}`).digest('hex');
const cidFor = label => createHash('sha256').update(`kaswin-v3-engine-cid:${label}`).digest('hex');

function fundUtxo(label, value = 10_000_000_000n, wallet = wActor, daa = DAA_BASE, index = 0) {
  return {
    outpoint: { transactionId: txidFor(`fund-${label}`), index },
    value,
    spk: p2pk(wallet.key),
    daa,
    utxoDaa: daa,
    covenantId: null,
  };
}

function kcc20Utxo(label, amount, owner, ownerScheme = KCC20_OWNER_SCHEME.P2PK_SCHNORR, value = SHARD_VAULT_DEPOSIT, daa = DAA_BASE) {
  const { redeem, scriptPubKey } = kcc20RedeemAndSpk({ amount, owner, ownerScheme }, KCC20_SUFFIX);
  return {
    outpoint: { transactionId: txidFor(`kcc20-${label}`), index: 0 },
    value,
    amount,
    owner,
    ownerKey: owner,
    spk: scriptPubKey,
    redeem,
    daa,
    utxoDaa: daa,
    covenantId: ASSET_CID,
  };
}

function u64(n) {
  return le(BigInt(n), 8);
}

function buildPassAProof(utxoDaa, nonce = 7) {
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

async function signBuiltDraft(built, signers = [wActor, wWinner, wBuyer, wCreator]) {
  const byKey = new Map(signers.map(w => [w.key, w]));
  if (built.authorizedInputIndices?.length) {
    await wActor.sign({ ...built, scriptInputs: [] });
  }
  if (built.scriptInputs?.length) {
    for (const si of built.scriptInputs) {
      const ownerKey = si.ownerKey ?? si.ownerPk;
      const w = byKey.get(ownerKey);
      assert.ok(w, `Missing signer for ${ownerKey}`);
      const normalizedSi = {
        ...si,
        ownerKey,
        prebuiltSignatureScript: built.transaction.inputs[si.inputIndex].signatureScript,
        signatureOffsets: si.signatureOffsets ?? [si.sigOffset],
      };
      await w.sign({ ...built, authorizedInputIndices: [], scriptInputs: [normalizedSi] });
    }
  }
  return built;
}

function toVmCase(name, draft, { execute, accessor = null } = {}) {
  const t = draft.transaction;
  return {
    name,
    expect: 'pass',
    limited: false,
    execute: execute ?? t.inputs.map((inp, i) => (draft.inputUtxos[i]?.covenantId ? i : -1)).filter(i => i >= 0),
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

function runRealVmBatch(vmCases) {
  assert.ok(existsSync(VM_BIN), `Missing VM binary: ${VM_BIN}`);
  const tmpDir = mkdtempSync(join(tmpdir(), 'kaswin-v3-engine-vm-'));
  try {
    const inFile = join(tmpDir, 'cases.ndjson');
    const outFile = join(tmpDir, 'results.ndjson');
    writeFileSync(inFile, vmCases.map(c => JSON.stringify(c)).join('\n') + '\n');
    const proc = spawnSync(VM_BIN, [inFile, outFile], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(proc.error, undefined, `VM spawn error: ${proc.error}`);
    assert.ok(proc.status === 0 || proc.status === 1, `VM exit=${proc.status} stderr=${proc.stderr}`);
    const results = readFileSync(outFile, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(results.length, vmCases.length);
    for (let idx = 0; idx < results.length; idx++) {
      const r = results[idx];
      const err = r.contextError
        ? `CTX:${r.contextError}`
        : r.inputs.filter(x => !x.ok).map(x => `in${x.input}:${x.error}`).join('; ');
      assert.equal(r.matches, true, `VM mismatch on ${vmCases[idx].name}: ${err}`);
    }
    return results;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function txToRawRpc(built, { acceptingBlock = null } = {}) {
  const t = built.transaction;
  return {
    verboseData: {
      transactionId: built.txid,
      blockHash: acceptingBlock ?? txidFor(`blk-${built.txid}`),
    },
    inputs: t.inputs.map(i => ({
      previousOutpoint: {
        transactionId: i.previousOutpoint.transactionId,
        index: i.previousOutpoint.index,
      },
      signatureScript: i.signatureScript,
    })),
    outputs: t.outputs.map((o, idx) => ({
      amount: String(o.value),
      scriptPublicKey: {
        version: o.scriptPublicKey.version,
        scriptPublicKey: o.scriptPublicKey.script,
      },
      verboseData: {
        covenantId: o.covenant?.covenantId ?? null,
        index: idx,
      },
    })),
  };
}

function asDispatchShard(fs, daa = DAA_BASE) {
  return {
    shardCid: fs.shardCid,
    redeem: fs.redeem,
    utxo: { outpoint: fs.outpoint, value: fs.value, spk: fs.spk, daa, covenantId: fs.shardCid },
  };
}

// ============================================================================
// 1. Profile & Codec round-trip + verifyKaswinV3Redeem
// ============================================================================
test('1. Profile hashes match FROZEN_V3_TEMPLATE_HASHES and all 9 state codecs round-trip', () => {
  const profile = loadTestProfile();
  assert.equal(Object.keys(profile.frames).length, 11);
  for (const name of KASWIN_V3_TEMPLATE_ORDER) {
    assert.equal(profile.frames[name].templateHash, FROZEN_V3_TEMPLATE_HASHES[name], `hash mismatch: ${name}`);
  }

  const mgrCid = cidFor('codec-mgr');
  const sOpen3 = {
    role: ROLE.S_OPEN,
    stage: ROLE.S_OPEN,
    version: KASWIN_V3_VERSION,
    managerCid: mgrCid,
    roundId: 4n,
    assetCid: ZERO32,
    firstBuyerPk: wBuyer.key,
    price: 100_000_000n,
    recordCount: 3,
    records: [
      { cumTickets: 1, buyerPk: wBuyer.key },
      { cumTickets: 2, buyerPk: wActor.key },
      { cumTickets: 3, buyerPk: wWinner.key },
    ],
    shardTickets: 3,
  };
  const sOpen2 = {
    ...sOpen3,
    recordCount: 2,
    records: sOpen3.records.slice(0, 2),
    shardTickets: 2,
  };
  const sOpen1 = {
    ...sOpen3,
    recordCount: 1,
    records: sOpen3.records.slice(0, 1),
    shardTickets: 1,
  };
  const sFrozenCompact = freezeShardOpenState(sOpen3); // 120B compact
  const sFrozenMicro2 = freezeShardOpenState(sOpen2);  // 188B micro
  const sFrozenMicro1 = freezeShardOpenState(sOpen1);  // 152B micro
  assert.equal(encodeKaswinV3State(sFrozenCompact).length, 120);
  assert.equal(encodeKaswinV3State(sFrozenMicro2).length, 188);
  assert.equal(encodeKaswinV3State(sFrozenMicro1).length, 152);

  const sOpen3Bytes = encodeKaswinV3State(sOpen3);
  const bm = computeBatchMeta([{ ledgerHash: hex(blake2b256(sOpen3Bytes)), cumTickets: 3n }]);

  const samples = [
    { kind: 'factory', st: { role: ROLE.FACTORY, version: KASWIN_V3_VERSION, nextRoundId: 12n, stride: FACTORY_STRIDE } },
    {
      kind: 'manager',
      st: {
        role: ROLE.M_OPEN,
        version: KASWIN_V3_VERSION,
        roundId: 4n,
        assetCid: ZERO32,
        creatorPk: wCreator.key,
        price: 100_000_000n,
        execReward: 10_000_000n,
        closeDaa: CLOSE_DAA,
        openedCount: 1,
        cursor: 0,
        totalTickets: 0n,
        decision: DECISION.UNDECIDED,
        reserved: 0,
        batchCount: 0,
        shardCids: [cidFor('sh-0')],
      },
    },
    {
      kind: 'manager',
      st: {
        role: ROLE.M_COLLECT,
        version: KASWIN_V3_VERSION,
        roundId: 4n,
        assetCid: ASSET_CID,
        creatorPk: wCreator.key,
        price: 1_000_000n,
        execReward: 100_000n,
        closeDaa: CLOSE_DAA,
        openedCount: 2,
        cursor: 1,
        totalTickets: 3n,
        decision: DECISION.UNDECIDED,
        reserved: 0,
        batchCount: 1,
        shardCids: [cidFor('sh-0'), cidFor('sh-1')],
        batchMeta: [{ batchHash: bm.batchHash, cumTickets: bm.cumTickets }],
      },
    },
    {
      kind: 'manager',
      st: {
        role: ROLE.M_SEALED,
        version: KASWIN_V3_VERSION,
        roundId: 4n,
        assetCid: ZERO32,
        creatorPk: wCreator.key,
        price: 100_000_000n,
        execReward: 10_000_000n,
        closeDaa: CLOSE_DAA,
        openedCount: 1,
        cursor: 0,
        totalTickets: 3n,
        decision: DECISION.UNDECIDED,
        reserved: 0,
        batchCount: 1,
        shardCids: [cidFor('sh-0')],
        batchMeta: [{ batchHash: bm.batchHash, cumTickets: bm.cumTickets }],
      },
    },
    {
      kind: 'manager',
      st: {
        role: ROLE.M_SETTLE,
        version: KASWIN_V3_VERSION,
        roundId: 4n,
        assetCid: ZERO32,
        creatorPk: wCreator.key,
        price: 100_000_000n,
        execReward: 10_000_000n,
        closeDaa: CLOSE_DAA,
        remainingCount: 1,
        openedCount: 1,
        cursor: 0,
        totalTickets: 3n,
        decision: DECISION.PAYOUT,
        reserved: 0,
        batchCount: 0,
        winnerPk: wWinner.key,
        unlockDaa: 0n,
        shardCids: [cidFor('sh-0')],
      },
    },
    {
      kind: 'manager',
      st: {
        role: ROLE.M_SETTLE,
        version: KASWIN_V3_VERSION,
        roundId: 5n,
        assetCid: ASSET_CID,
        creatorPk: wCreator.key,
        price: 1_000_000n,
        execReward: 100_000n,
        closeDaa: CLOSE_DAA,
        remainingCount: 1,
        openedCount: 1,
        cursor: 0,
        totalTickets: 3n,
        decision: DECISION.PAYOUT,
        reserved: 0,
        batchCount: 0,
        winnerPk: wWinner.key,
        unlockDaa: CLOSE_DAA + SELF_CLAIM_WINDOW_DAA,
        shardCids: [cidFor('sh-1')],
      },
    },
    { kind: 'shard', st: sOpen3 },
    { kind: 'shard', st: sFrozenCompact },
    { kind: 'shard', st: sFrozenMicro2 },
    { kind: 'shard', st: sFrozenMicro1 },
  ];

  for (const { kind, st } of samples) {
    const encoded = encodeKaswinV3State(st);
    const decoded = decodeAnyV3State(encoded);
    assert.equal(decoded.role, st.role);
    const redeem = redeemForState(st, profile);
    const verified = verifyKaswinV3Redeem(redeem, profile, kind);
    assert.equal(verified.state.role, st.role);
    assert.throws(() => verifyKaswinV3Redeem(redeem, profile, kind === 'shard' ? 'manager' : 'shard'));
  }
});

// ============================================================================
// 2. Full KAS lifecycle in real kaswin-rolling-vm (incl. REROLL & 0-fund COLLECT_BATCH)
// ============================================================================
test('2. Full KAS lifecycle (FACTORY -> CREATE -> OPEN_SHARD -> BUY -> START_COLLECT -> 0-fund COLLECT_BATCH k=2/k=1/k=4 -> REROLL -> DRAW -> DISPATCH -> PAYOUT_SELF/EXEC) passes real VM', async () => {
  const profile = loadTestProfile();
  const vmCases = [];

  // 2.1 FACTORY_GENESIS -> 4 slots
  const gen = await signBuiltDraft(buildFactoryGenesisTx({
    fundingUtxos: [fundUtxo('kas-gen', 5_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const kaswinCid = gen.kaswinCid;
  const slot0 = gen.slots[0];

  // 2.2 CREATE_ROUND (KAS)
  const createTx = await signBuiltDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: slot0.outpoint, value: slot0.value, spk: slot0.spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: slot0.redeem,
    kaswinCid,
    assetCid: ZERO32,
    creatorPk: wCreator.key,
    price: 100_000_000n,
    execReward: 10_000_000n,
    closeDaa: CLOSE_DAA,
    nowDaa: NOW_DAA,
    fundingUtxos: [fundUtxo('kas-create', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  vmCases.push(toVmCase('KAS_CREATE_ROUND', createTx, { execute: [0] }));

  let mgrUtxo = { outpoint: { transactionId: createTx.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: createTx.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid };
  let mgrRedeem = createTx.initMgrRedeem;

  // 2.3 OPEN_SHARD x3 (shard 0: qty=2, shard 1: qty=2, shard 2: qty=3)
  const shards = [];
  for (let idx = 0; idx < 3; idx++) {
    const qty = idx === 2 ? 3 : 2;
    const os = await signBuiltDraft(buildOpenShardTx({
      managerUtxo: mgrUtxo,
      managerRedeem: mgrRedeem,
      kaswinCid,
      qty,
      buyerPk: idx === 0 ? wWinner.key : wBuyer.key,
      fundingUtxos: [fundUtxo(`kas-os-${idx}`, 2_000_000_000n)],
      changeSpk: p2pk(wActor.key),
      profile,
    }));
    vmCases.push(toVmCase(`KAS_OPEN_SHARD_${idx}`, os, { execute: [0] }));
    mgrUtxo = { outpoint: { transactionId: os.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid };
    mgrRedeem = os.nextMgrRedeem;
    shards.push({
      shardCid: os.shardCid,
      utxo: { outpoint: { transactionId: os.txid, index: 1 }, value: os.shardOutVal, spk: os.initShardSpk, daa: DAA_BASE, covenantId: os.shardCid },
      redeem: os.initShardRedeem,
    });
  }

  // 2.4 BUY on shard 0 (+1 ticket -> 3 tickets -> compact 120B S_FROZEN on freeze); shard 1 stays 2 tickets (152B micro-shard)
  const buy0 = await signBuiltDraft(buildBuyTx({
    shardUtxo: shards[0].utxo,
    shardRedeem: shards[0].redeem,
    shardCid: shards[0].shardCid,
    qty: 1,
    buyerPk: wBuyer.key,
    fundingUtxos: [fundUtxo('kas-buy-0', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  vmCases.push(toVmCase('KAS_BUY_0', buy0, { execute: [0] }));
  shards[0] = {
    shardCid: shards[0].shardCid,
    utxo: { outpoint: { transactionId: buy0.txid, index: 0 }, value: buy0.shardOutVal, spk: buy0.nextShardSpk, daa: DAA_BASE, covenantId: shards[0].shardCid },
    redeem: buy0.nextShardRedeem,
  };

  // 2.5 START_COLLECT
  const startCollect = await signBuiltDraft(buildStartCollectTx({
    managerUtxo: mgrUtxo,
    managerRedeem: mgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('kas-sc', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  vmCases.push(toVmCase('KAS_START_COLLECT', startCollect, { execute: [0] }));

  // 2.6 COLLECT_BATCH #1 (0 extra funding inputs! k=2 mixed compact 120B + micro 152B)
  const col1 = await signBuiltDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: startCollect.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: startCollect.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: startCollect.nextMgrRedeem,
    kaswinCid,
    shards: [shards[0], shards[1]],
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 60_000n,
    profile,
  }));
  assert.equal(col1.transaction.inputs.length, 3, '0 extra funding inputs');
  vmCases.push(toVmCase('KAS_COLLECT_0FUND_k2_MIXED', col1, { execute: [0, 1, 2] }));

  // 2.7 COLLECT_BATCH #2 (0 extra funding inputs! k=1 final -> M_SEALED)
  const col2 = await signBuiltDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: col1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: col1.nextMgrRedeem,
    kaswinCid,
    shards: [shards[2]],
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 50_000n,
    profile,
  }));
  assert.equal(col2.transaction.inputs.length, 2, '0 extra funding inputs');
  assert.equal(col2.nextMgrState.role, ROLE.M_SEALED);
  vmCases.push(toVmCase('KAS_COLLECT_0FUND_k1_SEALED', col2, { execute: [0, 1] }));

  const sealedUtxo = { outpoint: { transactionId: col2.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col2.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid };

  // 2.8 REROLL
  const reroll = await signBuiltDraft(buildRerollTx({
    managerUtxo: sealedUtxo,
    managerRedeem: col2.nextMgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('kas-reroll', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  vmCases.push(toVmCase('KAS_REROLL', reroll, { execute: [0] }));

  const sealedAfterReroll = { outpoint: { transactionId: reroll.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: reroll.nextMgrSpk, daa: CLOSE_DAA + REROLL_TIMEOUT_DAA, covenantId: kaswinCid };

  // 2.9 DRAW (using kaswinV3DrawSample + resolveKaswinV3DrawWinner)
  const { proof, accessor } = buildPassAProof(sealedAfterReroll.daa, 7);
  const sample = kaswinV3DrawSample({
    utxoDaa: sealedAfterReroll.daa,
    currentDaa: sealedAfterReroll.daa + DRAW_DELAY_DAA,
    totalTickets: col2.nextMgrState.totalTickets,
    proof,
    accessor,
  });
  const batches = [
    { batchRaw: col1.batchSummary.batchRaw, sOpenStates: col1.sOpenStatesBytes },
    { batchRaw: col2.batchSummary.batchRaw, sOpenStates: col2.sOpenStatesBytes },
  ];
  const resolved = resolveKaswinV3DrawWinner(col2.nextMgrState, batches, sample.ticket);
  const drawTx = await signBuiltDraft(buildDrawTx({
    managerUtxo: sealedAfterReroll,
    managerRedeem: col2.nextMgrRedeem,
    kaswinCid,
    proof,
    resolvedWinner: resolved,
    fundingUtxos: [fundUtxo('kas-draw', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  vmCases.push(toVmCase('KAS_DRAW', drawTx, { execute: [0], accessor }));

  // 2.10 Unified M_SETTLE_KAS:
  //   - SETTLE_1 (non-final k=1, PAYOUT_SELF, anchors unlockDaa = DAA_BASE + SELF_CLAIM_WINDOW_DAA)
  //   - SETTLE_2_FINAL (final k=2, PAYOUT_EXECUTOR via lockTime >= unlockDaa, destroys manager -> 4 KAS to creator)
  //   - SETTLE_EXEC_FIRST (non-final k=1, PAYOUT_EXECUTOR on unlockDaa == 0 via sequence >= SELF_CLAIM_WINDOW_DAA)
  const frozenAll = [...col1.frozenShards, ...col2.frozenShards].map(fs => asDispatchShard(fs));
  const settle1 = await signBuiltDraft(buildSettleBatchTx({
    mode: 'self',
    managerUtxo: { outpoint: { transactionId: drawTx.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: drawTx.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: drawTx.nextMgrRedeem,
    kaswinCid,
    shards: [frozenAll[0]],
    fundingUtxos: [fundUtxo('kas-settle-1', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  assert.equal(settle1.managerDestroyed, false);
  assert.equal(settle1.nextMgrState.unlockDaa, DAA_BASE + SELF_CLAIM_WINDOW_DAA);
  vmCases.push(toVmCase('KAS_SETTLE_SELF_1', settle1, { execute: [0, 1] }));

  const settle2Final = await signBuiltDraft(buildSettleBatchTx({
    mode: 'executor',
    managerUtxo: { outpoint: { transactionId: settle1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: settle1.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE + 10n, covenantId: kaswinCid },
    managerRedeem: settle1.nextMgrRedeem,
    kaswinCid,
    shards: [frozenAll[1], frozenAll[2]],
    fundingUtxos: [fundUtxo('kas-settle-2', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  assert.equal(settle2Final.managerDestroyed, true);
  assert.equal(settle2Final.transaction.outputs[0].value, MANAGER_DEPOSIT);
  vmCases.push(toVmCase('KAS_SETTLE_EXEC_2_FINAL', settle2Final, { execute: [0, 1, 2] }));

  const settleExecFirst = await signBuiltDraft(buildSettleBatchTx({
    mode: 'executor',
    managerUtxo: { outpoint: { transactionId: drawTx.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: drawTx.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: drawTx.nextMgrRedeem,
    kaswinCid,
    shards: [frozenAll[0]],
    fundingUtxos: [fundUtxo('kas-settle-exec0', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  assert.equal(settleExecFirst.managerDestroyed, false);
  vmCases.push(toVmCase('KAS_SETTLE_EXEC_FIRST', settleExecFirst, { execute: [0, 1] }));

  runRealVmBatch(vmCases);
});

// ============================================================================
// 3. Full KCC-20 lifecycle + 0-fund COLLECT_BATCH k=4 + merge 0/1/2 PAYOUT
// ============================================================================
test('3. Full KCC-20 lifecycle (OPEN_SHARD with/without kccChange -> BUY with/without kccChange -> 0-fund COLLECT_BATCH k=4 -> DRAW -> DISPATCH -> PAYOUT merge 0/1/2 & EXEC) passes real VM', async () => {
  const profile = loadTestProfile();
  const vmCases = [];

  const gen = await signBuiltDraft(buildFactoryGenesisTx({
    fundingUtxos: [fundUtxo('kcc-gen', 5_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const kaswinCid = gen.kaswinCid;
  const slot0 = gen.slots[0];

  const createTx = await signBuiltDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: slot0.outpoint, value: slot0.value, spk: slot0.spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: slot0.redeem,
    kaswinCid,
    assetCid: ASSET_CID,
    creatorPk: wCreator.key,
    price: PRICE_KCC20,
    execReward: 100_000n,
    closeDaa: CLOSE_DAA,
    nowDaa: NOW_DAA,
    fundingUtxos: [fundUtxo('kcc-create', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  vmCases.push(toVmCase('KCC20_CREATE_ROUND', createTx, { execute: [0] }));

  let mgrUtxo = { outpoint: { transactionId: createTx.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: createTx.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid };
  let mgrRedeem = createTx.initMgrRedeem;

  // Open 4 shards (shard 0 with kccChange, shards 1..3 exact kcc amount without change)
  const shards = [];
  for (let idx = 0; idx < 4; idx++) {
    const qty = 3;
    const exactAmt = BigInt(qty) * PRICE_KCC20;
    const hasChange = idx === 0;
    const buyerKcc = kcc20Utxo(`kcc-os-in-${idx}`, exactAmt + (hasChange ? 500_000n : 0n), wWinner.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, 300_000_000n);
    const os = await signBuiltDraft(buildOpenShardTx({
      managerUtxo: mgrUtxo,
      managerRedeem: mgrRedeem,
      kaswinCid,
      qty,
      buyerPk: wWinner.key,
      fundingUtxos: [fundUtxo(`kcc-os-f-${idx}`, 2_000_000_000n)],
      buyerKcc20Utxos: [buyerKcc],
      changeSpk: p2pk(wActor.key),
      kcc20Suffix: KCC20_SUFFIX,
      profile,
    }));
    vmCases.push(toVmCase(`KCC20_OPEN_SHARD_${idx}`, os, { execute: [0, 2] }));
    mgrUtxo = { outpoint: { transactionId: os.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid };
    mgrRedeem = os.nextMgrRedeem;
    shards.push({
      shardCid: os.shardCid,
      utxo: { outpoint: { transactionId: os.txid, index: 1 }, value: os.shardOutVal, spk: os.initShardSpk, daa: DAA_BASE, covenantId: os.shardCid },
      redeem: os.initShardRedeem,
      vaultUtxo: { outpoint: { transactionId: os.txid, index: 2 }, value: SHARD_VAULT_DEPOSIT, amount: exactAmt, spk: os.vaultSpk, redeem: os.vaultRedeem, daa: DAA_BASE, covenantId: ASSET_CID },
      vaultRedeem: os.vaultRedeem,
    });
  }

  // BUY_KCC20 on shard 0 (with kccChange) & shard 1 (without kccChange)
  for (let idx = 0; idx < 2; idx++) {
    const hasChange = idx === 0;
    const qty = 2;
    const deltaAmt = BigInt(qty) * PRICE_KCC20;
    const buyerKcc = kcc20Utxo(`kcc-buy-in-${idx}`, deltaAmt + (hasChange ? 300_000n : 0n), wBuyer.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, 300_000_000n);
    const buyTx = await signBuiltDraft(buildBuyTx({
      shardUtxo: shards[idx].utxo,
      shardRedeem: shards[idx].redeem,
      shardCid: shards[idx].shardCid,
      qty,
      buyerPk: wBuyer.key,
      fundingUtxos: [fundUtxo(`kcc-buy-f-${idx}`, 1_000_000_000n)],
      vaultUtxo: shards[idx].vaultUtxo,
      vaultRedeem: shards[idx].vaultRedeem,
      buyerKcc20Utxos: [buyerKcc],
      changeSpk: p2pk(wActor.key),
      kcc20Suffix: KCC20_SUFFIX,
      profile,
    }));
    vmCases.push(toVmCase(`KCC20_BUY_${idx}`, buyTx, { execute: [0, 1, 2] }));
    shards[idx] = {
      ...shards[idx],
      utxo: { outpoint: { transactionId: buyTx.txid, index: 0 }, value: buyTx.shardOutVal, spk: buyTx.nextShardSpk, daa: DAA_BASE, covenantId: shards[idx].shardCid },
      redeem: buyTx.nextShardRedeem,
      vaultUtxo: { outpoint: { transactionId: buyTx.txid, index: 1 }, value: SHARD_VAULT_DEPOSIT, amount: shards[idx].vaultUtxo.amount + deltaAmt, spk: buyTx.newVaultSpk, redeem: buyTx.newVaultRedeem, daa: DAA_BASE, covenantId: ASSET_CID },
      vaultRedeem: buyTx.newVaultRedeem,
    };
  }

  // START_COLLECT
  const startCollect = await signBuiltDraft(buildStartCollectTx({
    managerUtxo: mgrUtxo,
    managerRedeem: mgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('kcc-sc', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  vmCases.push(toVmCase('KCC20_START_COLLECT', startCollect, { execute: [0] }));

  // COLLECT_BATCH (0 extra funding inputs! k=4 -> M_SEALED)
  const col = await signBuiltDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: startCollect.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: startCollect.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: startCollect.nextMgrRedeem,
    kaswinCid,
    shards,
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 100_000n,
    profile,
  }));
  assert.equal(col.transaction.inputs.length, 5, '0 extra funding inputs for k=4');
  assert.equal(col.nextMgrState.role, ROLE.M_SEALED);
  vmCases.push(toVmCase('KCC20_COLLECT_0FUND_k4', col, { execute: [0, 1, 2, 3, 4] }));

  // DRAW
  const sealedUtxo = { outpoint: { transactionId: col.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid };
  const { proof, accessor } = buildPassAProof(sealedUtxo.daa, 3);
  const sample = kaswinV3DrawSample({
    utxoDaa: sealedUtxo.daa,
    currentDaa: sealedUtxo.daa + DRAW_DELAY_DAA,
    totalTickets: col.nextMgrState.totalTickets,
    proof,
    accessor,
  });
  const resolved = resolveKaswinV3DrawWinner(col.nextMgrState, [{ batchRaw: col.batchSummary.batchRaw, sOpenStates: col.sOpenStatesBytes }], sample.ticket);
  const drawTx = await signBuiltDraft(buildDrawTx({
    managerUtxo: sealedUtxo,
    managerRedeem: col.nextMgrRedeem,
    kaswinCid,
    proof,
    resolvedWinner: resolved,
    fundingUtxos: [fundUtxo('kcc-draw', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  vmCases.push(toVmCase('KCC20_DRAW', drawTx, { execute: [0], accessor }));

  // Unified M_SETTLE_KCC20 (MAX_KCC20_BATCH=3 per deployed 3,885B KCC-20 MAX_DELEGATES=2):
  // - 1) Multi-shard k=3 non-final + k=1 final PAYOUT_SELF_KCC20 (destroys manager on final batch)
  // - 2) Step-by-step merge 0, merge 1, merge 2 (non-final k=1 each, 1+mergeCount<=3) + final k=1 PAYOUT_EXECUTOR_KCC20
  const frozenKcc = col.frozenShards.map((fs, i) => ({
    ...asDispatchShard(fs),
    vaultUtxo: shards[i].vaultUtxo,
    vaultRedeem: shards[i].vaultRedeem,
  }));

  // 1) Multi-shard k=3 non-final + k=1 final KCC-20 settlement
  const settleK3 = await signBuiltDraft(buildSettleBatchTx({
    mode: 'self',
    managerUtxo: { outpoint: { transactionId: drawTx.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: drawTx.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: drawTx.nextMgrRedeem,
    kaswinCid,
    shards: frozenKcc.slice(0, 3),
    fundingUtxos: [fundUtxo('kcc-settle-k3', 400_000_000n)],
    changeSpk: p2pk(wActor.key),
    kcc20Suffix: KCC20_SUFFIX,
    profile,
  }));
  assert.equal(settleK3.managerDestroyed, false);
  vmCases.push(toVmCase('KCC20_SETTLE_SELF_k3_NONFINAL', settleK3, { execute: [0, 1, 2, 3, 4, 5, 6] }));

  const settleK1Final = await signBuiltDraft(buildSettleBatchTx({
    mode: 'self',
    managerUtxo: { outpoint: { transactionId: settleK3.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: settleK3.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE + 1n, covenantId: kaswinCid },
    managerRedeem: settleK3.nextMgrRedeem,
    kaswinCid,
    shards: [frozenKcc[3]],
    fundingUtxos: [fundUtxo('kcc-settle-k1-final', 400_000_000n)],
    changeSpk: p2pk(wActor.key),
    kcc20Suffix: KCC20_SUFFIX,
    profile,
  }));
  assert.equal(settleK1Final.managerDestroyed, true);
  vmCases.push(toVmCase('KCC20_SETTLE_SELF_k1_FINAL', settleK1Final, { execute: [0, 1, 2] }));

  // 2) Step-by-step merge 0, merge 1, merge 2 (non-final k=1 each) + final k=1 PAYOUT_EXECUTOR_KCC20
  let curMgrUtxo = { outpoint: { transactionId: drawTx.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: drawTx.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid };
  let curMgrRedeem = drawTx.nextMgrRedeem;
  for (const mergeCount of [0, 1, 2]) {
    const extraWinnerKcc = Array.from({ length: mergeCount }, (_, mIdx) =>
      kcc20Utxo(`kcc-merge-${mergeCount}-${mIdx}`, 500_000n, drawTx.nextMgrState.winnerPk, KCC20_OWNER_SCHEME.P2PK_SCHNORR, 200_000_000n),
    );
    const paySelf = await signBuiltDraft(buildSettleBatchTx({
      mode: 'self',
      managerUtxo: curMgrUtxo,
      managerRedeem: curMgrRedeem,
      kaswinCid,
      shards: [frozenKcc[mergeCount]],
      winnerMergeKcc20Utxos: extraWinnerKcc,
      fundingUtxos: [fundUtxo(`kcc-pay-self-${mergeCount}`, 400_000_000n)],
      changeSpk: p2pk(wActor.key),
      kcc20Suffix: KCC20_SUFFIX,
      profile,
    }));
    assert.equal(paySelf.managerDestroyed, false);
    vmCases.push(toVmCase(`KCC20_SETTLE_SELF_merge${mergeCount}`, paySelf, { execute: Array.from({ length: 3 + mergeCount }, (_, i) => i) }));
    curMgrUtxo = { outpoint: { transactionId: paySelf.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: paySelf.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE + BigInt(mergeCount + 1), covenantId: kaswinCid };
    curMgrRedeem = paySelf.nextMgrRedeem;
  }

  const payExec = await signBuiltDraft(buildSettleBatchTx({
    mode: 'executor',
    managerUtxo: curMgrUtxo,
    managerRedeem: curMgrRedeem,
    kaswinCid,
    shards: [frozenKcc[3]],
    executorPk: wActor.key,
    fundingUtxos: [fundUtxo('kcc-pay-exec', 400_000_000n)],
    changeSpk: p2pk(wActor.key),
    kcc20Suffix: KCC20_SUFFIX,
    profile,
  }));
  assert.equal(payExec.managerDestroyed, true);
  vmCases.push(toVmCase('KCC20_SETTLE_EXEC_FINAL', payExec, { execute: [0, 1, 2] }));

  runRealVmBatch(vmCases);
});

// ============================================================================
// 4. EMPTY_CLOSE (KAS & KCC20) + 1~2 ticket REFUND lifecycles (KAS & KCC20)
// ============================================================================
test('4. EMPTY_CLOSE (KAS & KCC20) and 1~2 ticket REFUND lifecycles (KAS & KCC20) pass real VM', async () => {
  const profile = loadTestProfile();
  const vmCases = [];

  const gen = await signBuiltDraft(buildFactoryGenesisTx({
    fundingUtxos: [fundUtxo('ref-gen', 10_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const kaswinCid = gen.kaswinCid;

  // 4.1 EMPTY_CLOSE KAS & KCC20 (slots 0 & 1)
  for (let idx = 0; idx < 2; idx++) {
    const isKas = idx === 0;
    const slot = gen.slots[idx];
    const cr = await signBuiltDraft(buildCreateRoundTx({
      factoryUtxo: { outpoint: slot.outpoint, value: slot.value, spk: slot.spk, daa: DAA_BASE, covenantId: kaswinCid },
      factoryRedeem: slot.redeem,
      kaswinCid,
      assetCid: isKas ? ZERO32 : ASSET_CID,
      creatorPk: wCreator.key,
      price: isKas ? PRICE_KAS : PRICE_KCC20,
      execReward: 0n,
      closeDaa: CLOSE_DAA,
      nowDaa: NOW_DAA,
      fundingUtxos: [fundUtxo(`ec-cr-${idx}`, 1_000_000_000n)],
      changeSpk: p2pk(wActor.key),
      profile,
    }));
    const ec = await signBuiltDraft(buildEmptyCloseTx({
      managerUtxo: { outpoint: { transactionId: cr.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: cr.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
      managerRedeem: cr.initMgrRedeem,
      kaswinCid,
      fundingUtxos: [fundUtxo(`ec-go-${idx}`, 100_000_000n)],
      changeSpk: p2pk(wActor.key),
      profile,
    }));
    vmCases.push(toVmCase(`EMPTY_CLOSE_${isKas ? 'KAS' : 'KCC20'}`, ec, { execute: [0] }));
  }

  // 4.2 1~2 ticket REFUND lifecycle (KAS & KCC20, slots 2 & 3)
  for (let idx = 0; idx < 2; idx++) {
    const isKas = idx === 0;
    const slot = gen.slots[2 + idx];
    const price = isKas ? PRICE_KAS : PRICE_KCC20;
    const cr = await signBuiltDraft(buildCreateRoundTx({
      factoryUtxo: { outpoint: slot.outpoint, value: slot.value, spk: slot.spk, daa: DAA_BASE, covenantId: kaswinCid },
      factoryRedeem: slot.redeem,
      kaswinCid,
      assetCid: isKas ? ZERO32 : ASSET_CID,
      creatorPk: wCreator.key,
      price,
      execReward: 0n,
      closeDaa: CLOSE_DAA,
      nowDaa: NOW_DAA,
      fundingUtxos: [fundUtxo(`ref-cr-${idx}`, 1_000_000_000n)],
      changeSpk: p2pk(wActor.key),
      profile,
    }));
    const os = await signBuiltDraft(buildOpenShardTx({
      managerUtxo: { outpoint: { transactionId: cr.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: cr.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
      managerRedeem: cr.initMgrRedeem,
      kaswinCid,
      qty: 1,
      buyerPk: wBuyer.key,
      fundingUtxos: [fundUtxo(`ref-os-${idx}`, 2_000_000_000n)],
      buyerKcc20Utxos: isKas ? [] : [kcc20Utxo(`ref-os-kcc-${idx}`, price, wBuyer.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, 300_000_000n)],
      changeSpk: p2pk(wActor.key),
      kcc20Suffix: isKas ? null : KCC20_SUFFIX,
      profile,
    }));
    let vaultUtxo = isKas ? null : { outpoint: { transactionId: os.txid, index: 2 }, value: SHARD_VAULT_DEPOSIT, amount: price, spk: os.vaultSpk, redeem: os.vaultRedeem, daa: DAA_BASE, covenantId: ASSET_CID };
    let vaultRedeem = isKas ? null : os.vaultRedeem;

    const buy = await signBuiltDraft(buildBuyTx({
      shardUtxo: { outpoint: { transactionId: os.txid, index: 1 }, value: os.shardOutVal, spk: os.initShardSpk, daa: DAA_BASE, covenantId: os.shardCid },
      shardRedeem: os.initShardRedeem,
      shardCid: os.shardCid,
      qty: 1,
      buyerPk: wWinner.key,
      fundingUtxos: [fundUtxo(`ref-buy-${idx}`, 1_000_000_000n)],
      vaultUtxo,
      vaultRedeem,
      buyerKcc20Utxos: isKas ? [] : [kcc20Utxo(`ref-buy-kcc-${idx}`, price, wWinner.key, KCC20_OWNER_SCHEME.P2PK_SCHNORR, 300_000_000n)],
      changeSpk: p2pk(wActor.key),
      kcc20Suffix: isKas ? null : KCC20_SUFFIX,
      profile,
    }));
    if (!isKas) {
      vaultUtxo = { outpoint: { transactionId: buy.txid, index: 1 }, value: SHARD_VAULT_DEPOSIT, amount: price * 2n, spk: buy.newVaultSpk, redeem: buy.newVaultRedeem, daa: DAA_BASE, covenantId: ASSET_CID };
      vaultRedeem = buy.newVaultRedeem;
    }

    const sc = await signBuiltDraft(buildStartCollectTx({
      managerUtxo: { outpoint: { transactionId: os.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
      managerRedeem: os.nextMgrRedeem,
      kaswinCid,
      fundingUtxos: [fundUtxo(`ref-sc-${idx}`, 100_000_000n)],
      changeSpk: p2pk(wActor.key),
      profile,
    }));

    const col = await signBuiltDraft(buildCollectBatchTx({
      managerUtxo: { outpoint: { transactionId: sc.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: sc.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
      managerRedeem: sc.nextMgrRedeem,
      kaswinCid,
      shards: [{
        shardCid: os.shardCid,
        utxo: { outpoint: { transactionId: buy.txid, index: 0 }, value: buy.shardOutVal, spk: buy.nextShardSpk, daa: DAA_BASE, covenantId: os.shardCid },
        redeem: buy.nextShardRedeem,
      }],
      fundingUtxos: [],
      changeSpk: p2pk(wActor.key),
      fee: 50_000n,
      profile,
    }));
    assert.equal(col.nextMgrState.role, ROLE.M_SETTLE);
    assert.equal(col.nextMgrState.decision, DECISION.REFUND);
    vmCases.push(toVmCase(`REFUND_COLLECT_${isKas ? 'KAS' : 'KCC20'}`, col, { execute: [0, 1] }));

    // Unified 1-tx REFUND_ALL (k=1, rc=2 -> refunds both buyers + shard deposit + 4 KAS creator deposit!)
    const refAll = await signBuiltDraft(buildSettleBatchTx({
      mode: 'refund',
      managerUtxo: { outpoint: { transactionId: col.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
      managerRedeem: col.nextMgrRedeem,
      kaswinCid,
      shards: [{ ...asDispatchShard(col.frozenShards[0]), vaultUtxo, vaultRedeem }],
      fundingUtxos: [fundUtxo(`ref-all-${idx}`, 500_000_000n)],
      changeSpk: p2pk(wActor.key),
      kcc20Suffix: isKas ? null : KCC20_SUFFIX,
      profile,
    }));
    assert.equal(refAll.managerDestroyed, true);
    assert.equal(refAll.transaction.outputs[0].value, MANAGER_DEPOSIT);
    assert.equal(refAll.transaction.outputs[1].value, isKas ? SHARD_KAS_DEPOSIT : SHARD_KCC20_TOTAL_DEPOSIT);
    vmCases.push(toVmCase(`REFUND_ALL_${isKas ? 'KAS' : 'KCC20'}`, refAll, { execute: isKas ? [0, 1] : [0, 1, 2] }));
  }

  runRealVmBatch(vmCases);
});

// ============================================================================
// 5. Indexer-free Node-direct Discovery, REST Fallback, Anti-poisoning, Factory Local Scan, & DRAW Preimage Recovery
// ============================================================================
test('5. Node-direct discovery (paginated PR #1164), REST fallback, zero-trust anti-poisoning, local FACTORY scan, and DRAW preimage recovery', async () => {
  const profile = loadTestProfile();

  // Build real transactions for all states:
  // - 4 FACTORY slots (slot 0 advanced to round 4, slots 1..3 at 1..3)
  // - M_OPEN (round 0, with 1 S_OPEN), M_COLLECT (with 1 S_FROZEN), M_SEALED, M_DISPATCH (with 1 S_PAYOUT & 1 S_REFUND)
  const gen = await signBuiltDraft(buildFactoryGenesisTx({
    fundingUtxos: [fundUtxo('disc-gen', 10_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const kaswinCid = gen.kaswinCid;

  // Round 0 (M_OPEN + S_OPEN)
  const cr0 = await signBuiltDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: gen.slots[0].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[0].spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: gen.slots[0].redeem,
    kaswinCid,
    assetCid: ZERO32,
    creatorPk: wCreator.key,
    price: PRICE_KAS,
    execReward: 10_000_000n,
    closeDaa: CLOSE_DAA,
    nowDaa: NOW_DAA,
    fundingUtxos: [fundUtxo('disc-cr0', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const os0 = await signBuiltDraft(buildOpenShardTx({
    managerUtxo: { outpoint: { transactionId: cr0.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: cr0.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: cr0.initMgrRedeem,
    kaswinCid,
    qty: 3,
    buyerPk: wBuyer.key,
    fundingUtxos: [fundUtxo('disc-os0', 2_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));

  // Round 1 (M_COLLECT + S_FROZEN)
  const cr1 = await signBuiltDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: gen.slots[1].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[1].spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: gen.slots[1].redeem,
    kaswinCid,
    assetCid: ZERO32,
    creatorPk: wCreator.key,
    price: PRICE_KAS,
    execReward: 10_000_000n,
    closeDaa: CLOSE_DAA,
    nowDaa: NOW_DAA,
    fundingUtxos: [fundUtxo('disc-cr1', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const os1a = await signBuiltDraft(buildOpenShardTx({
    managerUtxo: { outpoint: { transactionId: cr1.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: cr1.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: cr1.initMgrRedeem,
    kaswinCid,
    qty: 3,
    buyerPk: wWinner.key,
    fundingUtxos: [fundUtxo('disc-os1a', 2_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const os1b = await signBuiltDraft(buildOpenShardTx({
    managerUtxo: { outpoint: { transactionId: os1a.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os1a.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: os1a.nextMgrRedeem,
    kaswinCid,
    qty: 4,
    buyerPk: wBuyer.key,
    fundingUtxos: [fundUtxo('disc-os1b', 2_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const sc1 = await signBuiltDraft(buildStartCollectTx({
    managerUtxo: { outpoint: { transactionId: os1b.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os1b.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: os1b.nextMgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('disc-sc1', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  const col1a = await signBuiltDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: sc1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: sc1.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: sc1.nextMgrRedeem,
    kaswinCid,
    shards: [{ shardCid: os1a.shardCid, utxo: { outpoint: { transactionId: os1a.txid, index: 1 }, value: os1a.shardOutVal, spk: os1a.initShardSpk, daa: DAA_BASE, covenantId: os1a.shardCid }, redeem: os1a.initShardRedeem }],
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 50_000n,
    profile,
  }));
  assert.equal(col1a.nextMgrState.role, ROLE.M_COLLECT);

  // Round 2 (M_SEALED -> DRAW using recoverCollectBatchPreimages!)
  const col1b = await signBuiltDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: col1a.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1a.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: col1a.nextMgrRedeem,
    kaswinCid,
    shards: [{ shardCid: os1b.shardCid, utxo: { outpoint: { transactionId: os1b.txid, index: 1 }, value: os1b.shardOutVal, spk: os1b.initShardSpk, daa: DAA_BASE, covenantId: os1b.shardCid }, redeem: os1b.initShardRedeem }],
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 50_000n,
    profile,
  }));
  assert.equal(col1b.nextMgrState.role, ROLE.M_SEALED);

  // Round 3 (M_DISPATCH -> S_PAYOUT + S_REFUND)
  const { proof, accessor } = buildPassAProof(CLOSE_DAA, 5);
  const sample = kaswinV3DrawSample({
    utxoDaa: CLOSE_DAA,
    currentDaa: CLOSE_DAA + DRAW_DELAY_DAA,
    totalTickets: col1b.nextMgrState.totalTickets,
    proof,
    accessor,
  });
  // Test recoverCollectBatchPreimages (indexer-free DRAW preimage recovery!)
  const recoveredBatches = recoverCollectBatchPreimages({
    managerState: col1b.nextMgrState,
    collectTxs: [txToRawRpc(col1a), txToRawRpc(col1b)],
    profile,
  });
  assert.equal(recoveredBatches.length, 2);
  const resolvedFromRecovered = resolveKaswinV3DrawWinner(col1b.nextMgrState, recoveredBatches, sample.ticket);
  const drawFromRecovered = await signBuiltDraft(buildDrawTx({
    managerUtxo: { outpoint: { transactionId: col1b.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1b.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: col1b.nextMgrRedeem,
    kaswinCid,
    proof,
    resolvedWinner: resolvedFromRecovered,
    fundingUtxos: [fundUtxo('disc-draw', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));
  runRealVmBatch([toVmCase('DRAW_FROM_RECOVERED_PREIMAGES', drawFromRecovered, { execute: [0], accessor })]);

  // Also run non-final SETTLE_BATCH (k=1) so M_SETTLE' with anchored unlockDaa is reconstructed cleanly by discovery!
  const settleMid = await signBuiltDraft(buildSettleBatchTx({
    mode: 'self',
    managerUtxo: { outpoint: { transactionId: drawFromRecovered.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: drawFromRecovered.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: drawFromRecovered.nextMgrRedeem,
    kaswinCid,
    shards: [asDispatchShard(col1a.frozenShards[0])],
    fundingUtxos: [fundUtxo('disc-settle', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile,
  }));

  // Map accepting blocks -> raw txs for mock PR #1164 RPC
  const allTxs = [gen, cr0, os0, cr1, os1a, os1b, sc1, col1a, col1b, drawFromRecovered, settleMid];
  const blockToTxs = new Map();
  const txidToRaw = new Map();
  for (const btx of allTxs) {
    const blk = txidFor(`blk-${btx.txid}`);
    const raw = txToRawRpc(btx, { acceptingBlock: blk });
    blockToTxs.set(blk, [raw]);
    txidToRaw.set(btx.txid, raw);
  }

  const rootUtxos = [
    // 4 FACTORY slots (slot 0 -> round 4, slot 1 -> round 5, slots 2..3 -> 2..3)
    { outpoint: { transactionId: cr0.txid, index: 0 }, value: FACTORY_DEPOSIT, spk: cr0.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid },
    { outpoint: { transactionId: cr1.txid, index: 0 }, value: FACTORY_DEPOSIT, spk: cr1.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid },
    { outpoint: gen.slots[2].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[2].spk, daa: DAA_BASE, covenantId: kaswinCid },
    { outpoint: gen.slots[3].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[3].spk, daa: DAA_BASE, covenantId: kaswinCid },
    // Active managers: M_OPEN (os0), M_COLLECT (col1a), M_SEALED (col1b), M_SETTLE (settleMid)
    { outpoint: { transactionId: os0.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os0.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid },
    { outpoint: { transactionId: col1a.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1a.transaction.outputs[0].scriptPublicKey, daa: CLOSE_DAA, covenantId: kaswinCid },
    { outpoint: { transactionId: col1b.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1b.transaction.outputs[0].scriptPublicKey, daa: CLOSE_DAA, covenantId: kaswinCid },
    { outpoint: { transactionId: settleMid.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: settleMid.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid },
  ];

  const shardUtxos = [
    // S_OPEN (os0), S_FROZEN (col1b)
    { outpoint: { transactionId: os0.txid, index: 1 }, value: os0.shardOutVal, spk: os0.initShardSpk, daa: DAA_BASE, covenantId: os0.shardCid },
    { outpoint: col1b.frozenShards[0].outpoint, value: col1b.frozenShards[0].value, spk: col1b.frozenShards[0].spk, daa: CLOSE_DAA, covenantId: col1b.frozenShards[0].shardCid },
  ];

  const mockRpc = {
    async call(method, params) {
      if (method === 'getUtxosByCovenantIds') {
        assert.ok(Array.isArray(params.scriptPublicKeys), 'getUtxosByCovenantIds must pass scriptPublicKeys');
        const ids = new Set(params.covenantIds);
        const all = [...rootUtxos, ...shardUtxos].filter(u => ids.has(u.covenantId));
        // First page intentionally returns empty entries with non-null nextCursor,
        // then paginates 3 items per page to exercise cursor pagination.
        if (params.cursor == null) {
          return { entries: [], nextCursor: '0' };
        }
        const start = Number(params.cursor);
        const page = all.slice(start, start + 3);
        const nextCursor = start + 3 < all.length ? String(start + 3) : null;
        return {
          entries: page.map(u => ({
            outpoint: u.outpoint,
            utxoEntry: {
              amount: String(u.value),
              scriptPublicKey: spkText(u.spk),
              blockDaaScore: String(u.daa),
              covenantId: u.covenantId,
            },
          })),
          nextCursor,
        };
      }
      if (method === 'getTransactionsByAcceptingBlock') {
        assert.ok(
          params.acceptingBlock && typeof params.acceptingBlock.daaScore === 'number',
          'getTransactionsByAcceptingBlock must pass acceptingBlock.daaScore',
        );
        assert.ok(
          Array.isArray(params.transactionIds) && params.transactionIds.length === 1,
          'getTransactionsByAcceptingBlock must pass transactionIds array',
        );
        const raw = txidToRaw.get(params.transactionIds[0]);
        if (!raw) throw new Error('PRUNED_BLOCK');
        return { transactions: [raw] };
      }
      throw new Error(`UNEXPECTED_RPC:${method}`);
    },
  };

  // 5.1 Root discovery (4 FACTORY slots + 4 manager roles, incl. M_SETTLE with anchored unlockDaa)
  const root = await discoverKaswinV3Root({ rpc: mockRpc, kaswinCid, profile });
  assert.equal(root.failedUtxos.length, 0);
  assert.equal(root.factorySlots.length, 4);
  assert.deepEqual(root.factorySlots.map(f => f.state.nextRoundId), [2n, 3n, 4n, 5n]);
  assert.equal(root.activeRounds.length, 4);
  assert.deepEqual(root.activeRounds.map(r => r.state.role).sort((a, b) => a - b), [ROLE.M_OPEN, ROLE.M_SEALED, ROLE.M_SETTLE, ROLE.M_COLLECT]);
  const recSettle = root.activeRounds.find(r => r.state.role === ROLE.M_SETTLE);
  assert.equal(recSettle.state.unlockDaa, DAA_BASE + SELF_CLAIM_WINDOW_DAA);

  // 5.2 Shard discovery (S_OPEN, S_FROZEN)
  const dsRes = await discoverKaswinV3RoundShards({
    rpc: mockRpc,
    shardCids: [os0.shardCid, col1b.frozenShards[0].shardCid],
    profile,
  });
  assert.equal(dsRes.failedShards.length, 0);
  assert.equal(dsRes.shards.get(os0.shardCid).state.role, ROLE.S_OPEN);
  assert.equal(dsRes.shards.get(col1b.frozenShards[0].shardCid).state.role, ROLE.S_FROZEN);

  // 5.3 REST fallback when node RPC getTransactionsByAcceptingBlock throws (simulating >30d pruning)
  const prunedRpc = {
    async call(method, params) {
      if (method === 'getTransactionsByAcceptingBlock') throw new Error('PRUNED_OUTSIDE_30D_WINDOW');
      return mockRpc.call(method, params);
    },
  };
  const mockFetcher = async url => {
    const m = url.match(/\/transactions\/([0-9a-f]{64})/);
    const raw = m ? txidToRaw.get(m[1]) : null;
    if (!raw) return { ok: false, status: 404 };
    return { ok: true, async json() { return raw; } };
  };
  const restRecovered = await recoverCovenantUtxoState({
    utxo: rootUtxos[4], // os0 manager
    rpc: prunedRpc,
    profile,
    expectedKind: 'manager',
    restBase: 'https://api.kaspa.org',
    fetcher: mockFetcher,
  });
  assert.equal(restRecovered.source, 'rest');
  assert.equal(restRecovered.state.role, ROLE.M_OPEN);
  assert.equal(restRecovered.state.openedCount, 1);

  // 5.4 Zero-trust anti-poisoning: tampered REST tx (modified buyerPk in OPEN_SHARD data) must fail with KASWIN_V3_SPK_MISMATCH
  const poisonedFetcher = async url => {
    const m = url.match(/\/transactions\/([0-9a-f]{64})/);
    const raw = m ? structuredClone(txidToRaw.get(m[1])) : null;
    if (!raw) return { ok: false, status: 404 };
    // Flip 1 byte inside buyerPk in OPEN_SHARD data (which appears right after action=1, ownTailBytes=0, nextTail in sig0)
    const oldBuyerHex = wBuyer.key;
    const poisonedBuyerHex = (oldBuyerHex.startsWith('00') ? '11' : '00') + oldBuyerHex.slice(2);
    assert.ok(raw.inputs[0].signatureScript.includes(oldBuyerHex), 'expected buyerPk in sig0');
    raw.inputs[0].signatureScript = raw.inputs[0].signatureScript.replace(oldBuyerHex, poisonedBuyerHex);
    return { ok: true, async json() { return raw; } };
  };
  await assert.rejects(
    () => recoverCovenantUtxoState({
      utxo: shardUtxos[0], // S_OPEN from os0
      rpc: prunedRpc,
      profile,
      expectedKind: 'shard',
      restBase: 'https://api.kaspa.org',
      fetcher: poisonedFetcher,
    }),
    /KASWIN_V3_SPK_MISMATCH/,
  );

  // 5.5 Pruning-proof local FACTORY scan when both RPC and REST fail
  const deadRpc = { async call() { throw new Error('OFFLINE'); } };
  const localFactory = await recoverCovenantUtxoState({
    utxo: rootUtxos[0], // slot 0 advanced to nextRoundId = 4n
    rpc: deadRpc,
    profile,
    expectedKind: 'factory',
    restBase: 'https://api.kaspa.org',
    fetcher: async () => ({ ok: false, status: 500 }),
    factoryHints: [0n],
  });
  assert.equal(localFactory.state.role, ROLE.FACTORY);
  assert.equal(localFactory.state.nextRoundId, 4n);

  const directLocal = recoverFactorySlotLocally({ utxo: rootUtxos[1], profile, startRoundIds: [0n, 1n, 2n, 3n] });
  assert.equal(directLocal.state.nextRoundId, 5n);
});
