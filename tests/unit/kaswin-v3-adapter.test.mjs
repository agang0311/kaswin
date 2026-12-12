/**
 * Offline unit tests for Kaswin v3 Phase 3 ProtocolAdapter (`scripts/protocols/kaswin-v3.mjs`),
 * multi-protocol registry (`buildProtocolRegistryFromBundles`), node-direct discovery (`discoverFromNode`),
 * `syncRound`, `prepareForController`, `signAndRecord`, and `controller.mjs` (`refreshIndex`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { blake2b256, cat, hex, le, p2pk, p2sh, unhex } from '../../scripts/core.mjs';
import { spkText, txToRpc } from '../../scripts/chain/nodes.mjs';
import { domainHash } from '../../scripts/core/lib/blake3.js';
import { COINBASE_LANE_KEY } from '../../scripts/core/lib/pass-a.js';
import { MAINNET } from '../../scripts/chain/mainnet.mjs';
import { openMemoryWallet } from '../../scripts/wallet/wallet.mjs';
import { spkToAddress } from '../../scripts/wallet/address.mjs';
import { profile as rollingProfile } from '../contracts/fixtures.mjs';
import { profileToData } from '../../scripts/contract/profile-data.mjs';
import { validateProtocolAdapter } from '../../scripts/protocols/registry.mjs';
import { buildProtocolRegistryFromBundles } from '../../scripts/protocols/installed.mjs';
import { FROZEN_MAINNET_TEMPLATE_HASHES, KUSDT_V2_TEMPLATE_ORDER, MAINNET_KUSDT_CID } from '../../scripts/protocols/kusdt-v2/constants.mjs';
import {
  DECISION,
  DRAW_DELAY_DAA,
  FACTORY_DEPOSIT,
  FROZEN_V3_TEMPLATE_HASHES,
  KASWIN_V3_PROTOCOL_ID,
  KASWIN_V3_TEMPLATE_ORDER,
  KCC20_OWNER_SCHEME,
  MANAGER_DEPOSIT,
  kcc20RedeemAndSpk,
  PRICE_MIN_KAS,
  ROLE,
  SELF_CLAIM_WINDOW_DAA,
  SHARD_KAS_DEPOSIT,
  ZERO32,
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
  fetchCollectBatchTxsForSealed,
  kaswinV3DrawSample,
  recoverCollectBatchPreimages,
  resolveKaswinV3DrawWinner,
  v3RoundKey,
} from '../../scripts/protocols/kaswin-v3/index.mjs';
import { createController } from '../../scripts/round/controller.mjs';
import { RoundStore, MemoryStore } from '../../scripts/store/round-store.mjs';

const V2_ARTIFACTS_DIR = join(process.cwd(), 'contracts/kusdt-v2/artifacts');
const V3_ARTIFACTS_DIR = join(process.cwd(), 'contracts/kaswin-v3/artifacts');
const KCC20_SUFFIX_HEX = JSON.parse(readFileSync(join(V2_ARTIFACTS_DIR, 'kcc20-suffix.json'), 'utf8')).suffixHex;

function loadArtifacts(dir, order) {
  const out = {};
  for (const name of order) {
    out[name] = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
  }
  return out;
}

function buildTestBundles(kaswinCid = null) {
  return [
    { id: 'rolling-v1', profileData: profileToData(rollingProfile) },
    {
      id: 'kusdt-v2',
      artifacts: loadArtifacts(V2_ARTIFACTS_DIR, KUSDT_V2_TEMPLATE_ORDER),
      pins: { kusdtCid: MAINNET_KUSDT_CID, templates: FROZEN_MAINNET_TEMPLATE_HASHES },
      kcc20SuffixHex: KCC20_SUFFIX_HEX,
    },
    {
      id: 'kaswin-v3',
      artifacts: loadArtifacts(V3_ARTIFACTS_DIR, KASWIN_V3_TEMPLATE_ORDER),
      pins: { templates: FROZEN_V3_TEMPLATE_HASHES, ...(kaswinCid ? { kaswinCid } : {}) },
      kcc20SuffixHex: KCC20_SUFFIX_HEX,
    },
  ];
}

const txidFor = label => createHash('sha256').update(`kaswin-v3-adapter:${label}`).digest('hex');
const DAA_BASE = 700_000_000n;
const CLOSE_DAA = 700_005_000n;

const wCreator = openMemoryWallet('11'.repeat(32), { prefix: MAINNET.addressPrefix });
const wBuyer = openMemoryWallet('22'.repeat(32), { prefix: MAINNET.addressPrefix });
const wActor = openMemoryWallet('44'.repeat(32), { prefix: MAINNET.addressPrefix });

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

async function signDraft(built, wallet = wActor) {
  if (built.authorizedInputIndices?.length) {
    await wallet.sign({ ...built, scriptInputs: [] });
  }
  return built;
}

function toRpcTx(built, acceptingBlock = null) {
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

/** Build a genuine 3-block Pass-A chain (grandparent -> parent -> target) that satisfies `acquirePassAProof` & `assemblePassA`. */
function buildPassAChain({ sealedTx, sealedDaa }) {
  const boundary = sealedDaa + DRAW_DELAY_DAA;
  const H = (tag, ...parts) => domainHash(tag, cat(...parts));
  const branch = (l, r) => H('SeqCommitmentMerkleBranchHash', l, r);
  const Z = new Uint8Array(32);
  const smtProof = [...Array(32).fill(0xff), 1, 0];
  const lane = { tip: ZERO32, blueScore: '1' };
  const lr = H('SeqCommitActiveCollapsedNode', unhex(COINBASE_LANE_KEY, 32), H('SeqCommitActiveLeaf', Z, le(1n, 8)));
  const activity = H('SeqCommitActivityRoot', Z, lr);

  const gp = {
    hash: txidFor(`gp-${sealedTx.txid}`),
    selectedParent: ZERO32,
    daa: sealedDaa,
    blue: 1n,
    timestamp: 1_700_000_000n,
    blueWork: '01',
    seqCommit: ZERO32,
    blues: [ZERO32],
    reds: [],
  };

  function makeChild(label, sp, daa, blue, ts) {
    const workBytes = unhex(sp.blueWork);
    let first = 0;
    while (first < workBytes.length && workBytes[first] === 0) first++;
    const leaf = H('SeqCommitMinerPayloadLeaf', unhex(sp.hash, 32), le(BigInt(workBytes.length - first), 8), workBytes.slice(first), H('PayloadDigest', new Uint8Array(0)));
    const ctx = H('SeqCommitMergesetContext', le(sp.timestamp, 8), le(daa, 8), le(blue, 8));
    const payloadAndCtxDigest = hex(branch(ctx, leaf));
    const seqCommit = hex(branch(unhex(sp.seqCommit, 32), branch(activity, unhex(payloadAndCtxDigest, 32))));
    return {
      hash: txidFor(`${label}-${sealedTx.txid}`),
      selectedParent: sp.hash,
      daa,
      blue,
      timestamp: ts,
      blueWork: '02',
      seqCommit,
      parentSeqCommit: sp.seqCommit,
      payloadAndCtxDigest,
      blues: [sp.hash],
      reds: [],
    };
  }

  const parent = makeChild('parent', gp, boundary - 1n, 2n, 1_700_000_010n);
  const target = makeChild('target', parent, boundary, 3n, 1_700_000_020n);
  const sink = makeChild('sink', target, boundary + 300n, 303n, 1_700_000_320n);
  const byHash = new Map([[gp.hash, gp], [parent.hash, parent], [target.hash, target], [sink.hash, sink]]);

  function toHeader(b) {
    return {
      hash: b.hash,
      acceptedIdMerkleRoot: b.seqCommit,
      blueWork: b.blueWork,
      daaScore: String(b.daa),
      blueScore: String(b.blue),
      timestamp: String(b.timestamp),
      parentsByLevel: [[b.selectedParent]],
    };
  }

  function toRpcBlock(b, includeTransactions) {
    return {
      header: toHeader(b),
      verboseData: {
        isChainBlock: true,
        selectedParentHash: b.selectedParent,
        mergeSetBluesHashes: b.blues,
        mergeSetRedsHashes: b.reds,
      },
      ...(includeTransactions ? {
        transactions: [
          { subnetworkId: '0100000000000000000000000000000000000000', payload: '' },
          ...(b.hash === gp.hash ? [{ ...txToRpc(sealedTx.transaction), verboseData: { transactionId: sealedTx.txid } }] : []),
        ],
      } : {}),
    };
  }

  return { gp, parent, target, sink, byHash, smtProof, lane, sealedTx, toHeader, toRpcBlock };
}

// ============================================================================
// 1. Multi-protocol registry & KaswinV3Adapter contract
// ============================================================================
test('1. buildProtocolRegistryFromBundles coexists rolling-v1 + kusdt-v2 + kaswin-v3 and validates contract', () => {
  const kaswinCid = txidFor('registry-kaswin-cid');
  const reg = buildProtocolRegistryFromBundles(buildTestBundles(kaswinCid));
  assert.equal(reg.list().length, 3);

  const v1 = reg.list().find(a => a.id === 'rolling-v1');
  const v2 = reg.list().find(a => a.id === 'kusdt-v2');
  const v3 = reg.list().find(a => a.id === KASWIN_V3_PROTOCOL_ID);
  assert.ok(v1 && v2 && v3);
  validateProtocolAdapter(v3);

  assert.equal(v3.capabilities.nodeDirectDiscovery, true);
  const compat = reg.compatibleProfiles(MAINNET);
  assert.equal(compat.length, 3);
  assert.ok(compat.some(c => c.protocolId === KASWIN_V3_PROTOCOL_ID && c.profileId === v3.profileId));
  const specs = reg.createSpecs(MAINNET);
  assert.ok(specs.some(s => s.protocolId === KASWIN_V3_PROTOCOL_ID && s.profileId === v3.profileId));

  const rkey = v3RoundKey(kaswinCid, 4n);
  assert.match(rkey, /^[0-9a-f]{64}$/);
  assert.equal(v3RoundKey(kaswinCid, 4n), rkey);
  assert.notEqual(v3RoundKey(kaswinCid, 5n), rkey);
});

// ============================================================================
// 2. discoverFromNode, syncRound (incl. terminal states), & controller refreshIndex()
// ============================================================================
test('2. discoverFromNode, syncRound lifecycle/terminals, and controller.refreshIndex() node fallback', async () => {
  const profile = buildProtocolRegistryFromBundles(buildTestBundles()).list().find(a => a.id === KASWIN_V3_PROTOCOL_ID);
  // Load raw v3 profile via buildTestBundles + kaswin-v3/profile
  const { loadKaswinV3Profile } = await import('../../scripts/protocols/kaswin-v3/profile.mjs');
  const rawV3Profile = loadKaswinV3Profile(loadArtifacts(V3_ARTIFACTS_DIR, KASWIN_V3_TEMPLATE_ORDER), { expectedHashes: FROZEN_V3_TEMPLATE_HASHES });

  const gen = await signDraft(buildFactoryGenesisTx({
    fundingUtxos: [fundUtxo('d-gen', 10_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const kaswinCid = gen.kaswinCid;

  const reg = buildProtocolRegistryFromBundles(buildTestBundles(kaswinCid));
  const v3 = reg.list().find(a => a.id === KASWIN_V3_PROTOCOL_ID);

  // Build Round 0 (M_OPEN + 1 S_OPEN) and Round 1 (M_DISPATCH -> S_PAYOUT -> PAID)
  const cr0 = await signDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: gen.slots[0].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[0].spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: gen.slots[0].redeem,
    kaswinCid,
    assetCid: ZERO32,
    creatorPk: wCreator.key,
    price: PRICE_MIN_KAS,
    execReward: 10_000_000n,
    closeDaa: CLOSE_DAA,
    nowDaa: DAA_BASE,
    fundingUtxos: [fundUtxo('d-cr0', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const os0 = await signDraft(buildOpenShardTx({
    managerUtxo: { outpoint: { transactionId: cr0.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: cr0.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: cr0.initMgrRedeem,
    kaswinCid,
    qty: 3,
    buyerPk: wBuyer.key,
    fundingUtxos: [fundUtxo('d-os0', 2_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));

  // Round 1: CREATE -> OPEN -> START_COLLECT -> COLLECT -> DRAW -> DISPATCH (final, manager destroyed) -> PAYOUT
  const cr1 = await signDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: gen.slots[1].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[1].spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: gen.slots[1].redeem,
    kaswinCid,
    assetCid: ZERO32,
    creatorPk: wCreator.key,
    price: PRICE_MIN_KAS,
    execReward: 10_000_000n,
    closeDaa: CLOSE_DAA,
    nowDaa: DAA_BASE,
    fundingUtxos: [fundUtxo('d-cr1', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const os1 = await signDraft(buildOpenShardTx({
    managerUtxo: { outpoint: { transactionId: cr1.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: cr1.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: cr1.initMgrRedeem,
    kaswinCid,
    qty: 3,
    buyerPk: wBuyer.key,
    fundingUtxos: [fundUtxo('d-os1', 2_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const sc1 = await signDraft(buildStartCollectTx({
    managerUtxo: { outpoint: { transactionId: os1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os1.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: os1.nextMgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('d-sc1', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const col1 = await signDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: sc1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: sc1.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: sc1.nextMgrRedeem,
    kaswinCid,
    shards: [{ shardCid: os1.shardCid, utxo: { outpoint: { transactionId: os1.txid, index: 1 }, value: os1.shardOutVal, spk: os1.initShardSpk, daa: DAA_BASE, covenantId: os1.shardCid }, redeem: os1.initShardRedeem }],
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 50_000n,
    profile: rawV3Profile,
  }));

  // Mutable live UTXO table so we can step Round 1 through M_SEALED -> SETTLING -> PAID
  const txMap = new Map([gen, cr0, os0, cr1, os1, sc1, col1].map(t => [t.txid, toRpcTx(t)]));
  let liveCovUtxos = [
    { outpoint: { transactionId: cr0.txid, index: 0 }, value: FACTORY_DEPOSIT, spk: cr0.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid },
    { outpoint: { transactionId: os0.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os0.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid },
    { outpoint: { transactionId: os0.txid, index: 1 }, value: os0.shardOutVal, spk: os0.initShardSpk, daa: DAA_BASE, covenantId: os0.shardCid },
    { outpoint: { transactionId: col1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    { outpoint: col1.frozenShards[0].outpoint, value: col1.frozenShards[0].value, spk: col1.frozenShards[0].spk, daa: CLOSE_DAA, covenantId: col1.frozenShards[0].shardCid },
  ];

  const rpc = {
    url: 'ws://mock-v3.test',
    async currentDaa() { return DAA_BASE + 10n; },
    async call(method, params) {
      if (method === 'getUtxosByCovenantIds') {
        assert.ok(Array.isArray(params.scriptPublicKeys), 'getUtxosByCovenantIds must pass scriptPublicKeys');
        if (params.cursor == null) {
          return { entries: [], nextCursor: '1' };
        }
        const ids = new Set(params.covenantIds);
        return {
          entries: liveCovUtxos.filter(u => ids.has(u.covenantId)).map(u => ({
            outpoint: u.outpoint,
            utxoEntry: {
              amount: String(u.value),
              scriptPublicKey: spkText(u.spk),
              blockDaaScore: String(u.daa),
              covenantId: u.covenantId,
            },
          })),
          nextCursor: null,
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
        const raw = txMap.get(params.transactionIds[0]);
        if (!raw) throw new Error('NOT_FOUND');
        return { transactions: [raw] };
      }
      if (method === 'getUtxosByAddresses') return { entries: [] };
      throw new Error(`UNEXPECTED_RPC:${method}`);
    },
    close() {},
  };

  // 2.1 discoverFromNode finds both active rounds with deterministic v3RoundKey
  const discovered = await v3.discoverFromNode({ rpc, net: MAINNET });
  assert.equal(discovered.length, 2);
  const key0 = v3RoundKey(kaswinCid, 0n);
  const key1 = v3RoundKey(kaswinCid, 1n);
  assert.deepEqual(discovered.map(d => d.cid).sort(), [key0, key1].sort());
  const d1 = discovered.find(d => d.cid === key1);
  assert.equal(d1.phase, 'SEALED');
  assert.equal(d1.tickets, 3);

  // 2.2 syncRound on M_OPEN & M_SEALED
  const sync0 = await v3.syncRound({ rpc, cid: key0, net: MAINNET });
  assert.equal(sync0.round.v3.role, ROLE.M_OPEN);
  assert.equal(sync0.round.v3.shards.length, 1);

  const sync1Sealed = await v3.syncRound({ rpc, cid: key1, net: MAINNET });
  assert.equal(sync1Sealed.round.v3.role, ROLE.M_SEALED);

  // 2.3 After DRAW -> M_SETTLE live under kaswinCid (discoverable directly via node!) -> SETTLING
  const synDraw = await import('../contracts/fixtures.mjs').then(m => m.drawOp({ manager: { utxoDaa: CLOSE_DAA } }, 0));
  const sample = kaswinV3DrawSample({
    utxoDaa: CLOSE_DAA,
    currentDaa: CLOSE_DAA + DRAW_DELAY_DAA,
    totalTickets: col1.nextMgrState.totalTickets,
    proof: synDraw.proof,
    accessor: synDraw.accessor,
  });
  const resolved = resolveKaswinV3DrawWinner(col1.nextMgrState, [{ batchRaw: col1.batchSummary.batchRaw, sOpenStates: col1.sOpenStatesBytes }], sample.ticket);
  const drawTx = await signDraft(buildDrawTx({
    managerUtxo: { outpoint: { transactionId: col1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: col1.nextMgrRedeem,
    kaswinCid,
    proof: synDraw.proof,
    resolvedWinner: resolved,
    fundingUtxos: [fundUtxo('d-draw1', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const settle1 = await signDraft(buildSettleBatchTx({
    mode: 'self',
    managerUtxo: { outpoint: { transactionId: drawTx.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: drawTx.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: drawTx.nextMgrRedeem,
    kaswinCid,
    shards: [{ shardCid: col1.frozenShards[0].shardCid, redeem: col1.frozenShards[0].redeem, utxo: { outpoint: col1.frozenShards[0].outpoint, value: col1.frozenShards[0].value, spk: col1.frozenShards[0].spk, daa: CLOSE_DAA, covenantId: col1.frozenShards[0].shardCid } }],
    fundingUtxos: [fundUtxo('d-settle1', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  assert.equal(settle1.managerDestroyed, true);
  txMap.set(drawTx.txid, toRpcTx(drawTx));
  txMap.set(settle1.txid, toRpcTx(settle1));

  // Replace Round 1 Manager with M_SETTLE (still under kaswinCid!) + keep S_FROZEN live
  liveCovUtxos = [
    ...liveCovUtxos.slice(0, 3),
    { outpoint: { transactionId: drawTx.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: drawTx.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    { outpoint: col1.frozenShards[0].outpoint, value: col1.frozenShards[0].value, spk: col1.frozenShards[0].spk, daa: CLOSE_DAA, covenantId: col1.frozenShards[0].shardCid },
  ];
  // Plaza node-direct discovery MUST see the SETTLING round directly via kaswinCid (zero Indexer / zero REST)!
  const discSettling = await v3.discoverFromNode({ rpc, net: MAINNET });
  assert.equal(discSettling.find(d => d.cid === key1)?.phase, 'SETTLING');

  const sync1Settling = await v3.syncRound({ rpc, round: sync1Sealed.round, cid: key1, net: MAINNET });
  assert.ok(sync1Settling.round.manager);
  assert.equal(sync1Settling.round.v3.role, ROLE.M_SETTLE);
  assert.equal(sync1Settling.round.terminal, null);
  assert.equal(v3.toRoundSummary(sync1Settling.round).phase, 'SETTLING');

  // 2.4 Final SETTLE_BATCH destroys Manager + S_FROZEN -> terminal === 'PAID'
  liveCovUtxos = liveCovUtxos.slice(0, 3);
  const sync1Paid = await v3.syncRound({ rpc, round: sync1Settling.round, cid: key1, net: MAINNET });
  assert.equal(sync1Paid.round.terminal, 'PAID');

  // 2.5 controller.mjs refreshIndex() with no indexer & failing REST falls back to discoverNodeRounds (discoveredSource === 'node')
  const store = new RoundStore(new MemoryStore(), { genesis: MAINNET.genesis, profileId: rollingProfile.id });
  const ctl = createController({
    profile: rollingProfile,
    registry: reg,
    roundStore: store,
    net: MAINNET,
    connect: async () => rpc,
    fetcher: async () => ({ ok: false, status: 500, async json() { return {}; } }),
    sleep: async () => {},
  });
  await ctl.connectNode(['ws://mock-v3.test']);
  const refreshed = await ctl.refreshIndex();
  assert.equal(ctl.state.discoveredSource, 'node');
  assert.ok(ctl.state.discovered.some(d => d.cid === key0 && d.protocolId === KASWIN_V3_PROTOCOL_ID));
  assert.ok(refreshed.rounds.some(r => r.cid === key0));
});

// ============================================================================
// 3. prepareForController & signAndRecord (incl. 0-fund COLLECT_BATCH & DRAW backward fetch)
// ============================================================================
test('3. prepareForController covers GENESIS, BUY(OPEN_SHARD/BUY), CLOSE(EMPTY/START/0-fund COLLECT), DRAW, DISPATCH, PAYOUT, CLAIM_REFUND & signAndRecord', async () => {
  const { loadKaswinV3Profile } = await import('../../scripts/protocols/kaswin-v3/profile.mjs');
  const rawV3Profile = loadKaswinV3Profile(loadArtifacts(V3_ARTIFACTS_DIR, KASWIN_V3_TEMPLATE_ORDER), { expectedHashes: FROZEN_V3_TEMPLATE_HASHES });

  const gen = await signDraft(buildFactoryGenesisTx({
    fundingUtxos: [fundUtxo('p-gen', 10_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const kaswinCid = gen.kaswinCid;
  const reg = buildProtocolRegistryFromBundles(buildTestBundles(kaswinCid));
  const v3 = reg.list().find(a => a.id === KASWIN_V3_PROTOCOL_ID);

  const actorAddr = spkToAddress(p2pk(wActor.key), MAINNET.addressPrefix);
  const walletFunds = Array.from({ length: 20 }, (_, i) => fundUtxo(`p-w${i + 1}`, 5_000_000_000n));
  const utxosByAddr = new Map([[actorAddr, walletFunds.map(u => ({ ...u, spk: u.spk }))]]);
  const covUtxos = [
    ...gen.slots.map(s => ({ outpoint: s.outpoint, value: s.value, spk: s.spk, daa: DAA_BASE, covenantId: kaswinCid })),
  ];
  const txMap = new Map([[gen.txid, toRpcTx(gen)]]);
  let curDaa = DAA_BASE + 10n;
  let passAChain = null;

  function addSpkUtxo(spk, u) {
    const addr = spkToAddress(spk, MAINNET.addressPrefix);
    const prev = utxosByAddr.get(addr) ?? [];
    utxosByAddr.set(addr, [...prev, u]);
  }

  const rpc = {
    ws: { readyState: 1 },
    async holdChainObservation() { return { ok: true }; },
    chainObservationCurrent() { return true; },
    observeChainBlock(hash) { return { hash, revision: 1 }; },
    chainBlockCurrent() { return true; },
    async currentDaa() { return curDaa; },
    async call(method, params) {
      if (method === 'getUtxosByCovenantIds') {
        assert.ok(Array.isArray(params.scriptPublicKeys), 'getUtxosByCovenantIds must pass scriptPublicKeys');
        const ids = new Set(params.covenantIds);
        return {
          entries: covUtxos.filter(u => ids.has(u.covenantId)).map(u => ({
            outpoint: u.outpoint,
            utxoEntry: {
              amount: String(u.value),
              scriptPublicKey: spkText(u.spk),
              blockDaaScore: String(u.daa),
              covenantId: u.covenantId,
            },
          })),
          nextCursor: null,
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
        const raw = txMap.get(params.transactionIds[0]);
        if (!raw) throw new Error('NOT_FOUND');
        return { transactions: [raw] };
      }
      if (method === 'getUtxosByAddresses') {
        const entries = [];
        for (const addr of params.addresses ?? []) {
          for (const u of utxosByAddr.get(addr) ?? []) {
            entries.push({
              address: addr,
              outpoint: u.outpoint,
              utxoEntry: {
                amount: String(u.value),
                scriptPublicKey: spkText(u.spk),
                blockDaaScore: String(u.daa ?? DAA_BASE),
                isCoinbase: false,
                covenantId: u.covenantId ?? null,
              },
            });
          }
        }
        return { entries };
      }
      if (method === 'getMempoolEntriesByAddresses') return { entries: [] };
      if (method === 'getSink') return { sink: passAChain.sink.hash };
      if (method === 'getSinkBlueScore') return { blueScore: String((passAChain?.target.blue ?? 3n) + 300n) };
      if (method === 'getBlock') {
        const b = passAChain?.byHash.get(params.hash);
        if (!b) throw new Error(`UNKNOWN_BLOCK:${params.hash}`);
        return { block: passAChain.toRpcBlock(b, !!params.includeTransactions) };
      }
      if (method === 'getVirtualChainFromBlockV2') {
        if (params.dataVerbosityLevel === 'Full') {
          return {
            removedChainBlockHashes: [],
            addedChainBlockHashes: [passAChain.gp.hash],
            chainBlockAcceptedTransactions: [{
              chainBlockHeader: passAChain.toHeader(passAChain.gp),
              acceptedTransactions: [{ ...txToRpc(passAChain.sealedTx.transaction), verboseData: { transactionId: passAChain.sealedTx.txid } }],
            }],
          };
        }
        return {
          removedChainBlockHashes: [],
          addedChainBlockHashes: [passAChain.parent.hash, passAChain.target.hash],
          chainBlockAcceptedTransactions: [
            { chainBlockHeader: passAChain.toHeader(passAChain.parent) },
            { chainBlockHeader: passAChain.toHeader(passAChain.target) },
          ],
        };
      }
      if (method === 'getSeqCommitLaneProof') {
        const b = passAChain.byHash.get(params.blockHash);
        return {
          laneKey: COINBASE_LANE_KEY,
          smtProof: passAChain.smtProof,
          lane: passAChain.lane,
          inactivityShortcut: ZERO32,
          payloadAndCtxDigest: b.payloadAndCtxDigest,
          parentSeqCommit: b.parentSeqCommit,
        };
      }
      throw new Error(`UNEXPECTED_RPC:${method}`);
    },
  };

  // 3.1 GENESIS
  const prepGen = await v3.prepareForController({
    rpc,
    choice: { action: 'GENESIS', settings: { ticketPrice: PRICE_MIN_KAS, closeEligibleDaa: CLOSE_DAA }, assetCid: ZERO32, execReward: 10_000_000n },
    wallet: wActor,
    feerate: '100',
    net: MAINNET,
  });
  assert.equal(prepGen.subAction, 'GENESIS');
  const signedGen = await v3.signAndRecord({ wallet: wActor, prepared: prepGen });
  const intentGen = v3.buildPreparedIntent({ prepared: prepGen, signed: signedGen });
  let round0 = v3.createGenesisRound({ prepared: prepGen, signed: signedGen, intent: intentGen, wallet: wActor });
  txMap.set(signedGen.txid, toRpcTx(signedGen));
  covUtxos[0] = { outpoint: { transactionId: signedGen.txid, index: 0 }, value: FACTORY_DEPOSIT, spk: signedGen.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid };
  covUtxos.push({ outpoint: { transactionId: signedGen.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: signedGen.transaction.outputs[1].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid });
  addSpkUtxo(signedGen.transaction.outputs[1].scriptPublicKey, covUtxos[covUtxos.length - 1]);

  // 3.2 BUY -> OPEN_SHARD (qty=2) then BUY -> BUY (qty=1, reaching 3 tickets)
  const syncedOpen = (await v3.syncRound({ rpc, round: { ...round0, intent: null }, cid: round0.cid, net: MAINNET })).round;
  const prepOs = await v3.prepareForController({ rpc, round: syncedOpen, choice: { action: 'BUY', quantity: 2 }, wallet: wActor, feerate: '100', net: MAINNET });
  assert.equal(prepOs.subAction, 'OPEN_SHARD');
  const signedOs = await v3.signAndRecord({ wallet: wActor, prepared: prepOs });
  txMap.set(signedOs.txid, toRpcTx(signedOs));
  // Update live manager & add S_OPEN
  covUtxos.splice(covUtxos.findIndex(u => u.outpoint.transactionId === signedGen.txid && u.outpoint.index === 1), 1);
  const mgrAfterOs = { outpoint: { transactionId: signedOs.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: signedOs.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: kaswinCid };
  const shOpen0 = { outpoint: { transactionId: signedOs.txid, index: 1 }, value: signedOs.transaction.outputs[1].value, spk: signedOs.transaction.outputs[1].scriptPublicKey, daa: DAA_BASE, covenantId: prepOs.shardCid };
  covUtxos.push(mgrAfterOs, shOpen0);
  addSpkUtxo(mgrAfterOs.spk, mgrAfterOs);
  addSpkUtxo(shOpen0.spk, shOpen0);

  const syncedAfterOs = (await v3.syncRound({ rpc, round: syncedOpen, cid: round0.cid, net: MAINNET })).round;
  const prepBuy = await v3.prepareForController({ rpc, round: syncedAfterOs, choice: { action: 'BUY', quantity: 1, shardCid: prepOs.shardCid }, wallet: wActor, feerate: '100', net: MAINNET });
  assert.equal(prepBuy.subAction, 'BUY');
  const signedBuy = await v3.signAndRecord({ wallet: wActor, prepared: prepBuy });
  txMap.set(signedBuy.txid, toRpcTx(signedBuy));
  covUtxos.splice(covUtxos.indexOf(shOpen0), 1);
  const shOpen1 = { outpoint: { transactionId: signedBuy.txid, index: 0 }, value: signedBuy.transaction.outputs[0].value, spk: signedBuy.transaction.outputs[0].scriptPublicKey, daa: DAA_BASE, covenantId: prepOs.shardCid };
  covUtxos.push(shOpen1);
  addSpkUtxo(shOpen1.spk, shOpen1);

  // 3.3 CLOSE -> START_COLLECT, then CLOSE -> 0-fund COLLECT_BATCH (signAndRecord with wallet=null!)
  curDaa = CLOSE_DAA;
  const syncedBeforeSc = (await v3.syncRound({ rpc, round: syncedAfterOs, cid: round0.cid, net: MAINNET })).round;
  const prepSc = await v3.prepareForController({ rpc, round: syncedBeforeSc, choice: { action: 'CLOSE' }, wallet: wActor, feerate: '100', net: MAINNET });
  assert.equal(prepSc.subAction, 'START_COLLECT');
  const signedSc = await v3.signAndRecord({ wallet: wActor, prepared: prepSc });
  txMap.set(signedSc.txid, toRpcTx(signedSc));
  covUtxos.splice(covUtxos.indexOf(mgrAfterOs), 1);
  const mgrAfterSc = { outpoint: { transactionId: signedSc.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: signedSc.transaction.outputs[0].scriptPublicKey, daa: CLOSE_DAA, covenantId: kaswinCid };
  covUtxos.push(mgrAfterSc);
  addSpkUtxo(mgrAfterSc.spk, mgrAfterSc);

  const syncedMCollect = (await v3.syncRound({ rpc, round: syncedBeforeSc, cid: round0.cid, net: MAINNET })).round;
  const prepCol = await v3.prepareForController({ rpc, round: syncedMCollect, choice: { action: 'CLOSE' }, wallet: wActor, feerate: '1', net: MAINNET });
  assert.equal(prepCol.subAction, 'COLLECT_BATCH');
  assert.equal(prepCol.draft.authorizedInputIndices.length, 0, '0 extra funding inputs');
  // A supplied acceptance cursor must be reused without fetching or walking blocks.
  const preparedCursor = txidFor('prepared-collect-cursor');
  const cursorRpcCalls = [];
  const cursorRpc = { ...rpc, async call(method, params) {
    cursorRpcCalls.push([method, params]);
    return rpc.call(method, params);
  } };
  const preparedColWithCursor = { ...prepCol, cursor: preparedCursor };
  const signedCol = await v3.signAndRecord({ rpc: cursorRpc, wallet: null, prepared: preparedColWithCursor });
  assert.equal(signedCol.cursor, preparedCursor);
  assert.equal(v3.buildPreparedIntent({ prepared: preparedColWithCursor, signed: signedCol }).cursor, preparedCursor);
  assert.deepEqual(cursorRpcCalls, [], 'a prepared cursor must avoid getSink and getBlock backtracking');
  txMap.set(signedCol.txid, toRpcTx(signedCol));
  covUtxos.splice(covUtxos.indexOf(mgrAfterSc), 1);
  covUtxos.splice(covUtxos.indexOf(shOpen1), 1);
  const mgrSealed = { outpoint: { transactionId: signedCol.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: signedCol.transaction.outputs[0].scriptPublicKey, daa: CLOSE_DAA, covenantId: kaswinCid };
  const shFrozen = { outpoint: { transactionId: signedCol.txid, index: 1 }, value: signedCol.transaction.outputs[1].value, spk: signedCol.transaction.outputs[1].scriptPublicKey, daa: CLOSE_DAA, covenantId: prepOs.shardCid };
  covUtxos.push(mgrSealed, shFrozen);
  addSpkUtxo(mgrSealed.spk, mgrSealed);
  addSpkUtxo(shFrozen.spk, shFrozen);

  // 3.4 DRAW (uses fetchCollectBatchTxsForSealed backward walk + recoverCollectBatchPreimages + acquirePassAProof)
  passAChain = buildPassAChain({ sealedTx: signedCol, sealedDaa: CLOSE_DAA });
  curDaa = CLOSE_DAA + DRAW_DELAY_DAA + 10n;
  const syncedSealed = (await v3.syncRound({ rpc, round: { ...syncedMCollect, accepting: passAChain.gp.hash }, cid: round0.cid, net: MAINNET })).round;
  const prepDraw = await v3.prepareForController({ rpc, round: { ...syncedSealed, accepting: passAChain.gp.hash }, choice: { action: 'DRAW' }, wallet: wActor, feerate: '100', net: MAINNET });
  assert.equal(prepDraw.subAction, 'DRAW');
  const signedDraw = await v3.signAndRecord({ wallet: wActor, prepared: prepDraw });
  txMap.set(signedDraw.txid, toRpcTx(signedDraw));
  covUtxos.splice(covUtxos.indexOf(mgrSealed), 1);
  const mgrDispatch = { outpoint: { transactionId: signedDraw.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: signedDraw.transaction.outputs[0].scriptPublicKey, daa: curDaa, covenantId: kaswinCid };
  covUtxos.push(mgrDispatch);
  addSpkUtxo(mgrDispatch.spk, mgrDispatch);

  // 3.5 & 3.6 Unified PAYOUT_SELF & PAYOUT_EXECUTOR directly from M_SETTLE via prepareForController
  const syncedSettling = (await v3.syncRound({ rpc, round: syncedSealed, cid: round0.cid, net: MAINNET })).round;
  assert.ok(syncedSettling.manager);
  assert.equal(syncedSettling.v3.role, ROLE.M_SETTLE);
  const prepPaySelf = await v3.prepareForController({ rpc, round: syncedSettling, choice: { action: 'PAYOUT_SELF', shardCid: prepOs.shardCid }, wallet: wActor, feerate: '100', net: MAINNET });
  assert.equal(prepPaySelf.subAction, 'PAYOUT_SELF');
  assert.equal(prepPaySelf.managerDestroyed, true);
  await v3.signAndRecord({ wallet: wActor, prepared: prepPaySelf });

  const prepPayExec = await v3.prepareForController({ rpc, round: syncedSettling, choice: { action: 'PAYOUT_EXECUTOR', shardCid: prepOs.shardCid }, wallet: wActor, feerate: '1', net: MAINNET });
  assert.equal(prepPayExec.subAction, 'PAYOUT_EXECUTOR');
  assert.equal(prepPayExec.managerDestroyed, true);
  await v3.signAndRecord({ wallet: wActor, prepared: prepPayExec });

  // 3.7 EMPTY_CLOSE via prepareForController (slot 1 -> new 0-shard round)
  const emptyCloseDaa = curDaa + 1000n;
  const prepGenEmpty = await v3.prepareForController({
    rpc,
    choice: { action: 'GENESIS', settings: { ticketPrice: PRICE_MIN_KAS, closeEligibleDaa: emptyCloseDaa }, assetCid: ZERO32, execReward: 0n },
    wallet: wActor,
    feerate: '100',
    net: MAINNET,
  });
  const signedGenEmpty = await v3.signAndRecord({ wallet: wActor, prepared: prepGenEmpty });
  txMap.set(signedGenEmpty.txid, toRpcTx(signedGenEmpty));
  const emptyMgr = { outpoint: { transactionId: signedGenEmpty.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: signedGenEmpty.transaction.outputs[1].scriptPublicKey, daa: curDaa, covenantId: kaswinCid };
  covUtxos.push(emptyMgr);
  addSpkUtxo(emptyMgr.spk, emptyMgr);
  const emptyRound = (await v3.syncRound({ rpc, round: v3.createGenesisRound({ prepared: prepGenEmpty, signed: signedGenEmpty, intent: v3.buildPreparedIntent({ prepared: prepGenEmpty, signed: signedGenEmpty }), wallet: wActor }), cid: prepGenEmpty.cid, net: MAINNET })).round;
  curDaa = emptyCloseDaa;
  const prepEmptyClose = await v3.prepareForController({ rpc, round: emptyRound, choice: { action: 'CLOSE' }, wallet: wActor, feerate: '100', net: MAINNET });
  assert.equal(prepEmptyClose.subAction, 'EMPTY_CLOSE');
  await v3.signAndRecord({ wallet: wActor, prepared: prepEmptyClose });

  // 3.8 CLAIM_REFUND via prepareForController (synthetic 1-ticket S_REFUND round)
  const refGen = await signDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: gen.slots[2].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[2].spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: gen.slots[2].redeem,
    kaswinCid,
    assetCid: ZERO32,
    creatorPk: wCreator.key,
    price: PRICE_MIN_KAS,
    execReward: 0n,
    closeDaa: CLOSE_DAA,
    nowDaa: DAA_BASE,
    fundingUtxos: [fundUtxo('p-ref-cr', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const refOs = await signDraft(buildOpenShardTx({
    managerUtxo: { outpoint: { transactionId: refGen.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: refGen.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: refGen.initMgrRedeem,
    kaswinCid,
    qty: 1,
    buyerPk: wBuyer.key,
    fundingUtxos: [fundUtxo('p-ref-os', 2_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const refSc = await signDraft(buildStartCollectTx({
    managerUtxo: { outpoint: { transactionId: refOs.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: refOs.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: refOs.nextMgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('p-ref-sc', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const refCol = await signDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: refSc.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: refSc.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: refSc.nextMgrRedeem,
    kaswinCid,
    shards: [{ shardCid: refOs.shardCid, utxo: { outpoint: { transactionId: refOs.txid, index: 1 }, value: refOs.shardOutVal, spk: refOs.initShardSpk, daa: DAA_BASE, covenantId: refOs.shardCid }, redeem: refOs.initShardRedeem }],
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 50_000n,
    profile: rawV3Profile,
  }));
  for (const t of [refGen, refOs, refSc, refCol]) txMap.set(t.txid, toRpcTx(t));
  const refMgrUtxo = { outpoint: { transactionId: refCol.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: refCol.nextMgrSpk, daa: curDaa, covenantId: kaswinCid };
  const refShUtxo = { outpoint: refCol.frozenShards[0].outpoint, value: refCol.frozenShards[0].value, spk: refCol.frozenShards[0].spk, daa: curDaa, covenantId: refCol.frozenShards[0].shardCid };
  covUtxos.push(refMgrUtxo, refShUtxo);
  addSpkUtxo(refMgrUtxo.spk, refMgrUtxo);
  addSpkUtxo(refShUtxo.spk, refShUtxo);

  const refKey = v3RoundKey(kaswinCid, 2n);
  const syncedRef = (await v3.syncRound({ rpc, round: null, cid: refKey, net: MAINNET })).round;
  assert.equal(syncedRef.v3.role, ROLE.M_SETTLE);
  assert.equal(syncedRef.v3.decision, DECISION.REFUND);
  const prepRefund = await v3.prepareForController({ rpc, round: syncedRef, choice: { action: 'CLAIM_REFUND', shardCid: refCol.frozenShards[0].shardCid, recIdx: 0 }, wallet: wActor, feerate: '100', net: MAINNET });
  assert.equal(prepRefund.subAction, 'CLAIM_REFUND');
  assert.equal(prepRefund.managerDestroyed, true);
  await v3.signAndRecord({ wallet: wActor, prepared: prepRefund });
});

test('4. Dual-mode fallback: standard public node (no PR #1152/#1164) + mock KCI indexer completes GENESIS -> syncRound -> CLOSE -> DRAW -> DISPATCH', async () => {
  const { loadKaswinV3Profile } = await import('../../scripts/protocols/kaswin-v3/profile.mjs');
  const rawV3Profile = loadKaswinV3Profile(loadArtifacts(V3_ARTIFACTS_DIR, KASWIN_V3_TEMPLATE_ORDER), { expectedHashes: FROZEN_V3_TEMPLATE_HASHES });
  const noRestNet = { ...MAINNET, apiBase: '', apiUrl: '', explorerApi: '', restUrl: '', restBase: '' };
  const addrOf = spk => spkToAddress(spk, noRestNet.addressPrefix);

  const gen = await signDraft(buildFactoryGenesisTx({
    fundingUtxos: [fundUtxo('dm-gen', 10_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const kaswinCid = gen.kaswinCid;
  const reg = buildProtocolRegistryFromBundles(buildTestBundles(kaswinCid));
  const v3 = reg.list().find(a => a.id === KASWIN_V3_PROTOCOL_ID);

  // Advance slot 0 once on-chain so live factory slot is nextRoundId=4 (NOT deterministic 0..3)
  const advSlot0 = await signDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: gen.slots[0].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[0].spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: gen.slots[0].redeem,
    kaswinCid,
    assetCid: ZERO32,
    creatorPk: wCreator.key,
    price: PRICE_MIN_KAS,
    execReward: 0n,
    closeDaa: CLOSE_DAA,
    nowDaa: DAA_BASE,
    fundingUtxos: [fundUtxo('dm-adv0', 1_000_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const liveFactory4 = {
    outpoint: { transactionId: advSlot0.txid, index: 0 },
    value: FACTORY_DEPOSIT,
    spk: advSlot0.nextFactorySpk,
    redeem: advSlot0.nextFactoryRedeem,
    daa: DAA_BASE,
    covenantId: kaswinCid,
  };

  let curDaa = DAA_BASE;
  let passAChain = null;
  const utxosByAddr = new Map();
  const addSpkUtxo = (spk, u) => {
    const addr = addrOf(spk);
    const list = utxosByAddr.get(addr) ?? [];
    list.push(u);
    utxosByAddr.set(addr, list);
  };
  const delSpkUtxo = (spk, outpoint) => {
    const addr = addrOf(spk);
    const list = utxosByAddr.get(addr) ?? [];
    utxosByAddr.set(addr, list.filter(u => !(u.outpoint.transactionId === outpoint.transactionId && u.outpoint.index === outpoint.index)));
  };
  addSpkUtxo(liveFactory4.spk, liveFactory4);
  for (let i = 0; i < 8; i++) addSpkUtxo(p2pk(wActor.key), fundUtxo(`dm-actor-${i}`, 5_000_000_000n, wActor));
  for (let i = 0; i < 4; i++) addSpkUtxo(p2pk(wBuyer.key), fundUtxo(`dm-buyer-${i}`, 5_000_000_000n, wBuyer));

  const kciState = {
    factorySlots: [
      { redeemHex: hex(liveFactory4.redeem), outpoint: liveFactory4.outpoint },
    ],
    rounds: new Map(),
  };

  const rpc = {
    url: 'ws://standard-public-node.test',
    ws: { readyState: 1 },
    async holdChainObservation() { return { ok: true }; },
    chainObservationCurrent() { return true; },
    observeChainBlock(hash) { return { hash, revision: 1 }; },
    chainBlockCurrent() { return true; },
    async currentDaa() { return curDaa; },
    async call(method, params) {
      if (method === 'getUtxosByCovenantIds' || method === 'getTransactionsByAcceptingBlock') {
        throw new Error(`RPC_METHOD_NOT_FOUND:${method}`);
      }
      if (method === 'getUtxosByAddresses') {
        const entries = [];
        for (const addr of params.addresses ?? []) {
          for (const u of utxosByAddr.get(addr) ?? []) {
            entries.push({
              address: addr,
              outpoint: u.outpoint,
              utxoEntry: {
                amount: String(u.value),
                scriptPublicKey: spkText(u.spk),
                blockDaaScore: String(u.daa),
                covenantId: u.covenantId ?? null,
              },
            });
          }
        }
        return { entries };
      }
      if (method === 'getMempoolEntriesByAddresses') return { entries: [] };
      if (method === 'getSink') return { sink: passAChain.sink.hash };
      if (method === 'getSinkBlueScore') return { blueScore: String((passAChain?.target.blue ?? 3n) + 300n) };
      if (method === 'getBlock') {
        const b = passAChain?.byHash.get(params.hash);
        if (!b) throw new Error(`UNKNOWN_BLOCK:${params.hash}`);
        return { block: passAChain.toRpcBlock(b, !!params.includeTransactions) };
      }
      if (method === 'getVirtualChainFromBlockV2') {
        if (params.dataVerbosityLevel === 'Full') {
          return {
            removedChainBlockHashes: [],
            addedChainBlockHashes: [passAChain.gp.hash],
            chainBlockAcceptedTransactions: [{
              chainBlockHeader: passAChain.toHeader(passAChain.gp),
              acceptedTransactions: [{ ...txToRpc(passAChain.sealedTx.transaction), verboseData: { transactionId: passAChain.sealedTx.txid } }],
            }],
          };
        }
        return {
          removedChainBlockHashes: [],
          addedChainBlockHashes: [passAChain.parent.hash, passAChain.target.hash],
          chainBlockAcceptedTransactions: [
            { chainBlockHeader: passAChain.toHeader(passAChain.parent) },
            { chainBlockHeader: passAChain.toHeader(passAChain.target) },
          ],
        };
      }
      if (method === 'getSeqCommitLaneProof') {
        const b = passAChain.byHash.get(params.blockHash);
        return {
          laneKey: COINBASE_LANE_KEY,
          smtProof: passAChain.smtProof,
          lane: passAChain.lane,
          inactivityShortcut: ZERO32,
          payloadAndCtxDigest: b.payloadAndCtxDigest,
          parentSeqCommit: b.parentSeqCommit,
        };
      }
      throw new Error(`UNEXPECTED_RPC:${method}`);
    },
    close() {},
  };

  const indexer = {
    async covenant(cid) {
      assert.equal(cid, kaswinCid);
      return { covenant: { covenantId: kaswinCid, factorySlots: kciState.factorySlots } };
    },
    async roundDetail(cid) {
      const det = kciState.rounds.get(cid);
      if (!det) throw new Error('NOT_FOUND');
      return det;
    },
  };

  // 4.1 prepareForController(GENESIS) falls back to KCI factorySlots (nextRoundId=4) + getUtxosByAddresses
  const prepGen = await v3.prepareForController({
    rpc,
    indexer,
    choice: { action: 'GENESIS', settings: { ticketPrice: PRICE_MIN_KAS, closeEligibleDaa: CLOSE_DAA }, assetCid: ZERO32, execReward: 0n },
    wallet: wActor,
    feerate: '100',
    net: noRestNet,
  });
  assert.equal(prepGen.subAction, 'GENESIS');
  assert.equal(prepGen.cid, v3RoundKey(kaswinCid, 4n), 'picked nextRoundId=4 slot via KCI factorySlots + getUtxosByAddresses');
  const signedGen = await v3.signAndRecord({ wallet: wActor, prepared: prepGen });
  delSpkUtxo(liveFactory4.spk, liveFactory4.outpoint);
  const mgrOpen = {
    outpoint: { transactionId: signedGen.txid, index: 1 },
    value: MANAGER_DEPOSIT,
    spk: signedGen.transaction.outputs[1].scriptPublicKey,
    daa: DAA_BASE,
    covenantId: kaswinCid,
  };
  addSpkUtxo(mgrOpen.spk, mgrOpen);

  const round4Cid = prepGen.cid;
  const round4Ab = txidFor('r4-gen-ab');
  kciState.rounds.set(round4Cid, {
    profileId: v3.profileId,
    protocolData: { kaswinCid, roundId: '4' },
    manager: {
      outpoint: mgrOpen.outpoint,
      redeemHex: hex(prepGen.initMgrRedeem),
      spk: spkText(mgrOpen.spk),
      daaScore: String(DAA_BASE),
      value: String(MANAGER_DEPOSIT),
    },
    shards: {},
    receipts: [{ action: 'GENESIS', txid: signedGen.txid, acceptingBlock: round4Ab, acceptingDaa: String(DAA_BASE) }],
    head: { txid: signedGen.txid, acceptingBlock: round4Ab },
  });

  // 4.2 syncRound(round: null) falls back to KCI + getUtxosByAddresses and sets nodeVerified=true
  const syncedOpen = (await v3.syncRound({ rpc, indexer, round: null, cid: round4Cid, net: noRestNet })).round;
  assert.equal(syncedOpen.v3.nodeVerified, true);
  assert.equal(syncedOpen.v3.role, ROLE.M_OPEN);
  assert.equal(syncedOpen.manager.outpoint.transactionId, signedGen.txid);

  // Mode 2: KCI remains at GENESIS while the node has accepted EMPTY_CLOSE.
  // The receipt models the output of node acceptance tracking; this test exercises syncRound only.
  curDaa = CLOSE_DAA;
  const prepEmpty = await v3.prepareForController({
    rpc, indexer, round: syncedOpen, choice: { action: 'CLOSE' }, wallet: wActor, feerate: '100', net: noRestNet,
  });
  assert.equal(prepEmpty.subAction, 'EMPTY_CLOSE');
  const signedEmpty = await v3.signAndRecord({ wallet: wActor, prepared: prepEmpty });
  assert.ok(signedEmpty.transaction.inputs.some(i =>
    i.previousOutpoint.transactionId === mgrOpen.outpoint.transactionId && i.previousOutpoint.index === mgrOpen.outpoint.index));
  assert.equal(syncedOpen.v3.openedCount, 0);
  const closeReceipt = { action: 'EMPTY_CLOSE', txid: signedEmpty.txid, acceptingBlock: txidFor('dm-empty-accepting'), acceptingDaa: String(CLOSE_DAA) };
  const calls = [];
  const syncRpc = { ...rpc, async call(method, params) {
    calls.push([method, params]);
    return rpc.call(method, params);
  } };
  const offlineFetcher = async () => { throw new Error('unexpected REST request'); };
  const syncWithReceipts = receipts => v3.syncRound({
    rpc: syncRpc, indexer, round: { ...syncedOpen, intent: null, receipts }, cid: round4Cid, net: noRestNet, fetcher: offlineFetcher,
  });

  // A receipt cannot close a round whose manager is still live on the node.
  const stillLive = await syncWithReceipts([{ ...closeReceipt, accepted: true }]);
  assert.equal(stillLive.round.terminal, null);
  assert.equal(stillLive.round.manager.outpoint.transactionId, mgrOpen.outpoint.transactionId);

  delSpkUtxo(mgrOpen.spk, mgrOpen.outpoint);
  for (const evidence of [{ accepted: true }, { candidate: true }]) {
    calls.length = 0;
    const closed = await syncWithReceipts([{ ...closeReceipt, ...evidence }]);
    assert.equal(closed.round.terminal, 'EMPTY');
    assert.equal(closed.partial, false);
    assert.equal(closed.round.manager, null);
    assert.equal(closed.round.v3.nodeVerified, true);
    assert.ok(calls.some(([method]) => method === 'getUtxosByAddresses'), 'must probe the stale manager on the node');
  }
  for (const receipts of [[], [{ ...closeReceipt }], [{ ...closeReceipt, accepted: false, candidate: false }], [{ ...closeReceipt, action: 'START_COLLECT', accepted: true }]]) {
    const unresolved = await syncWithReceipts(receipts);
    assert.notEqual(unresolved.round.terminal, 'EMPTY');
    assert.equal(unresolved.partial, true);
    assert.equal(unresolved.round.v3.nodeVerified, false);
  }
  addSpkUtxo(mgrOpen.spk, mgrOpen);
  curDaa = DAA_BASE;

  // Advance on-chain via OPEN_SHARD, while keeping KCI lagging on spent mgrOpen
  const prepOs = await v3.prepareForController({
    rpc,
    indexer,
    round: syncedOpen,
    choice: { action: 'BUY', quantity: 3, buyerPk: wBuyer.key },
    wallet: wBuyer,
    feerate: '100',
    net: noRestNet,
  });
  assert.equal(prepOs.subAction, 'OPEN_SHARD');
  const signedOs = await v3.signAndRecord({ wallet: wBuyer, prepared: prepOs });
  delSpkUtxo(mgrOpen.spk, mgrOpen.outpoint);
  const mgrAfterOs = {
    outpoint: { transactionId: signedOs.txid, index: 0 },
    value: MANAGER_DEPOSIT,
    spk: signedOs.transaction.outputs[0].scriptPublicKey,
    daa: DAA_BASE + 1n,
    covenantId: kaswinCid,
  };
  const shOpen1 = {
    outpoint: { transactionId: signedOs.txid, index: 1 },
    value: signedOs.transaction.outputs[1].value,
    spk: signedOs.transaction.outputs[1].scriptPublicKey,
    daa: DAA_BASE + 1n,
    covenantId: prepOs.shardCid,
  };
  addSpkUtxo(mgrAfterOs.spk, mgrAfterOs);
  addSpkUtxo(shOpen1.spk, shOpen1);

  const localAfterOs = {
    ...syncedOpen,
    manager: {
      ...mgrAfterOs,
      utxoDaa: mgrAfterOs.daa,
      daaScore: mgrAfterOs.daa,
      redeemScript: prepOs.nextMgrRedeem,
    },
    v3: {
      ...syncedOpen.v3,
      openedCount: 1,
      totalTickets: 3,
      shardCids: [prepOs.shardCid],
      shards: [{
        shardCid: prepOs.shardCid,
        role: ROLE.S_OPEN,
        outpoint: shOpen1.outpoint,
        spk: shOpen1.spk,
        redeem: prepOs.initShardRedeem,
        tickets: 3,
        recordCount: 1,
      }],
    },
  };
  // KCI still points to spent mgrOpen, but syncRound MUST keep live local mgrAfterOs
  const syncedNoRollback = (await v3.syncRound({ rpc, indexer, round: localAfterOs, cid: round4Cid, net: noRestNet })).round;
  assert.equal(syncedNoRollback.v3.nodeVerified, true);
  assert.equal(syncedNoRollback.manager.outpoint.transactionId, signedOs.txid, 'lagging KCI must not overwrite live local manager');

  // 4.3 CLOSE (START_COLLECT -> COLLECT_BATCH) via getUtxosByAddresses fallback
  curDaa = CLOSE_DAA;
  const prepSc = await v3.prepareForController({ rpc, indexer, round: syncedNoRollback, choice: { action: 'CLOSE' }, wallet: wActor, feerate: '100', net: noRestNet });
  assert.equal(prepSc.subAction, 'START_COLLECT');
  const signedSc = await v3.signAndRecord({ wallet: wActor, prepared: prepSc });
  delSpkUtxo(mgrAfterOs.spk, mgrAfterOs.outpoint);
  const mgrAfterSc = {
    outpoint: { transactionId: signedSc.txid, index: 0 },
    value: MANAGER_DEPOSIT,
    spk: signedSc.transaction.outputs[0].scriptPublicKey,
    daa: CLOSE_DAA,
    covenantId: kaswinCid,
  };
  addSpkUtxo(mgrAfterSc.spk, mgrAfterSc);

  kciState.rounds.set(round4Cid, {
    profileId: v3.profileId,
    protocolData: { kaswinCid, roundId: '4' },
    manager: {
      outpoint: mgrAfterSc.outpoint,
      redeemHex: hex(prepSc.nextMgrRedeem),
      spk: spkText(mgrAfterSc.spk),
      daaScore: String(CLOSE_DAA),
      value: String(MANAGER_DEPOSIT),
    },
    shards: {
      [prepOs.shardCid]: {
        shardCid: prepOs.shardCid,
        outpoint: shOpen1.outpoint,
        redeemHex: hex(prepOs.initShardRedeem),
        spk: spkText(shOpen1.spk),
        daaScore: String(DAA_BASE + 1n),
        value: String(shOpen1.value),
      },
    },
    receipts: [{ action: 'START_COLLECT', txid: signedSc.txid, acceptingDaa: String(CLOSE_DAA) }],
    head: { txid: signedSc.txid },
  });

  const syncedMCollect = (await v3.syncRound({ rpc, indexer, round: null, cid: round4Cid, net: noRestNet })).round;
  assert.equal(syncedMCollect.v3.nodeVerified, true);
  assert.equal(syncedMCollect.v3.role, ROLE.M_COLLECT);

  const prepCol = await v3.prepareForController({ rpc, indexer, round: syncedMCollect, choice: { action: 'CLOSE' }, wallet: wActor, feerate: '1', net: noRestNet });
  assert.equal(prepCol.subAction, 'COLLECT_BATCH');
  const signedCol = await v3.signAndRecord({ wallet: null, prepared: prepCol });
  delSpkUtxo(mgrAfterSc.spk, mgrAfterSc.outpoint);
  delSpkUtxo(shOpen1.spk, shOpen1.outpoint);
  const mgrSealed = {
    outpoint: { transactionId: signedCol.txid, index: 0 },
    value: MANAGER_DEPOSIT,
    spk: signedCol.transaction.outputs[0].scriptPublicKey,
    daa: CLOSE_DAA,
    covenantId: kaswinCid,
  };
  const shFrozen = {
    outpoint: { transactionId: signedCol.txid, index: 1 },
    value: signedCol.transaction.outputs[1].value,
    spk: signedCol.transaction.outputs[1].scriptPublicKey,
    daa: CLOSE_DAA,
    covenantId: prepOs.shardCid,
  };
  addSpkUtxo(mgrSealed.spk, mgrSealed);
  addSpkUtxo(shFrozen.spk, shFrozen);

  // 4.4 DRAW via KCI collectBatches (tampered batchRawHex rejected by local blake2b256; valid batchRawHex succeeds)
  passAChain = buildPassAChain({ sealedTx: signedCol, sealedDaa: CLOSE_DAA });
  curDaa = CLOSE_DAA + DRAW_DELAY_DAA + 10n;

  const validBatchRaw = prepCol.batchSummary.batchRaw;
  const tamperedBatchRaw = new Uint8Array(validBatchRaw);
  tamperedBatchRaw[0] ^= 0xff;
  const validSOpenStatesHex = prepCol.sOpenStatesBytes.map(b => hex(b));

  const sealedDetBase = {
    profileId: v3.profileId,
    protocolData: { kaswinCid, roundId: '4' },
    manager: {
      outpoint: mgrSealed.outpoint,
      redeemHex: hex(prepCol.nextMgrRedeem),
      spk: spkText(mgrSealed.spk),
      daaScore: String(CLOSE_DAA),
      value: String(MANAGER_DEPOSIT),
    },
    shards: {
      [prepOs.shardCid]: {
        shardCid: prepOs.shardCid,
        outpoint: shFrozen.outpoint,
        redeemHex: hex(prepCol.frozenShards[0].redeem),
        spk: spkText(shFrozen.spk),
        daaScore: String(CLOSE_DAA),
        value: String(shFrozen.value),
      },
    },
    receipts: [{ action: 'COLLECT_BATCH', txid: signedCol.txid, acceptingBlock: passAChain.gp.hash, acceptingDaa: String(CLOSE_DAA) }],
    head: { txid: signedCol.txid, acceptingBlock: passAChain.gp.hash },
  };

  kciState.rounds.set(round4Cid, {
    ...sealedDetBase,
    collectBatches: [{
      batchIndex: 0,
      txid: signedCol.txid,
      acceptingBlock: passAChain.gp.hash,
      acceptingDaa: String(CLOSE_DAA),
      batchRawHex: hex(tamperedBatchRaw),
      sOpenStatesHex: validSOpenStatesHex,
    }],
  });

  const syncedTampered = (await v3.syncRound({ rpc, indexer, round: null, cid: round4Cid, net: noRestNet })).round;
  assert.equal(syncedTampered.v3.nodeVerified, true);
  assert.equal(syncedTampered.v3.role, ROLE.M_SEALED);
  assert.equal(syncedTampered.v3.collectBatches ?? undefined, undefined, 'tampered collectBatches must be rejected by blake2b256');
  await assert.rejects(
    () => v3.prepareForController({ rpc, indexer, round: syncedTampered, choice: { action: 'DRAW' }, wallet: wActor, feerate: '100', net: noRestNet }),
    /RPC_METHOD_NOT_FOUND|DRAW_PREIMAGE|NOT_FOUND/,
    'DRAW must reject tampered KCI collectBatches and fail when PR #1164 and REST are unavailable',
  );

  // Tamper sOpenStatesHex -> must be rejected by per-shard ledgerHash verification
  const tamperedSOpen0 = new Uint8Array(prepCol.sOpenStatesBytes[0]);
  tamperedSOpen0[tamperedSOpen0.length - 1] ^= 0xff;
  kciState.rounds.set(round4Cid, {
    ...sealedDetBase,
    collectBatches: [{
      batchIndex: 0,
      txid: signedCol.txid,
      acceptingBlock: passAChain.gp.hash,
      acceptingDaa: String(CLOSE_DAA),
      batchRawHex: hex(validBatchRaw),
      sOpenStatesHex: [hex(tamperedSOpen0)],
    }],
  });
  const syncedTamperedSOpen = (await v3.syncRound({ rpc, indexer, round: null, cid: round4Cid, net: noRestNet })).round;
  assert.equal(syncedTamperedSOpen.v3.collectBatches ?? undefined, undefined, 'tampered sOpenStatesHex must be rejected by ledgerHash');
  await assert.rejects(
    () => v3.prepareForController({ rpc, indexer, round: syncedTamperedSOpen, choice: { action: 'DRAW' }, wallet: wActor, feerate: '100', net: noRestNet }),
    /RPC_METHOD_NOT_FOUND|DRAW_PREIMAGE|NOT_FOUND/,
    'DRAW must reject tampered KCI sOpenStatesHex',
  );

  // Restore valid KCI collectBatches -> DRAW succeeds
  kciState.rounds.set(round4Cid, {
    ...sealedDetBase,
    collectBatches: [{
      batchIndex: 0,
      txid: signedCol.txid,
      acceptingBlock: passAChain.gp.hash,
      acceptingDaa: String(CLOSE_DAA),
      batchRawHex: hex(validBatchRaw),
      sOpenStatesHex: validSOpenStatesHex,
    }],
  });

  const syncedValidSealed = (await v3.syncRound({ rpc, indexer, round: null, cid: round4Cid, net: noRestNet })).round;
  assert.equal(syncedValidSealed.v3.nodeVerified, true);
  assert.equal(syncedValidSealed.v3.collectBatches?.length, 1);

  const prepDraw = await v3.prepareForController({ rpc, indexer, round: syncedValidSealed, choice: { action: 'DRAW' }, wallet: wActor, feerate: '100', net: noRestNet });
  assert.equal(prepDraw.subAction, 'DRAW');
  const signedDraw = await v3.signAndRecord({ wallet: wActor, prepared: prepDraw });
  delSpkUtxo(mgrSealed.spk, mgrSealed.outpoint);
  const mgrDispatch = {
    outpoint: { transactionId: signedDraw.txid, index: 0 },
    value: MANAGER_DEPOSIT,
    spk: signedDraw.transaction.outputs[0].scriptPublicKey,
    daa: curDaa,
    covenantId: kaswinCid,
  };
  addSpkUtxo(mgrDispatch.spk, mgrDispatch);

  // 4.5 PAY_OLD -> DISPATCH_BATCH via getUtxosByAddresses fallback
  kciState.rounds.set(round4Cid, {
    ...sealedDetBase,
    manager: {
      outpoint: mgrDispatch.outpoint,
      redeemHex: hex(prepDraw.nextMgrRedeem),
      spk: spkText(mgrDispatch.spk),
      daaScore: String(curDaa),
      value: String(MANAGER_DEPOSIT),
    },
    receipts: [{ action: 'DRAW', txid: signedDraw.txid, acceptingDaa: String(curDaa) }],
    head: { txid: signedDraw.txid },
  });

  const syncedDisp = (await v3.syncRound({ rpc, indexer, round: null, cid: round4Cid, net: noRestNet })).round;
  assert.equal(syncedDisp.v3.nodeVerified, true);
  assert.equal(syncedDisp.v3.role, ROLE.M_SETTLE);
  const prepSettle = await v3.prepareForController({ rpc, indexer, round: syncedDisp, choice: { action: 'PAYOUT_SELF' }, wallet: wActor, feerate: '100', net: noRestNet });
  assert.equal(prepSettle.subAction, 'PAYOUT_SELF');
  await v3.signAndRecord({ wallet: wActor, prepared: prepSettle });
});

test('5. uiActions: M_OPEN keeps BUY.ok === true when currentDaa >= closeDaa (alongside CLOSE.ok === true), and M_COLLECT sets BUY.ok === false', () => {
  const kaswinCid = txidFor('ui-actions-kaswin-cid');
  const v3 = buildProtocolRegistryFromBundles(buildTestBundles(kaswinCid)).list().find(a => a.id === 'kaswin-v3');
  assert.ok(v3);

  const closeDaa = 5000n;
  const baseOpenRound = {
    cid: txidFor('ui-actions-round'),
    manager: { outpoint: { transactionId: txidFor('mgr-open'), index: 0 }, utxoDaa: 4000n },
    v3: {
      role: ROLE.M_OPEN,
      closeDaa,
      openedCount: 1,
      cursor: 0,
      remainingCount: 0,
      shards: [{ shardCid: txidFor('sh-1'), role: ROLE.S_OPEN, terminal: false, recordCount: 1, tickets: 2 }],
    },
  };

  // Before closeDaa: BUY allowed, CLOSE blocked
  const beforeClose = v3.uiActions(baseOpenRound, closeDaa - 1n);
  assert.equal(beforeClose.BUY.ok, true);
  assert.equal(beforeClose.CLOSE.ok, false);

  // At and after closeDaa while still in M_OPEN (not yet START_COLLECT): both BUY and CLOSE allowed
  for (const daa of [closeDaa, closeDaa + 250n]) {
    const atOrAfterClose = v3.uiActions(baseOpenRound, daa);
    assert.equal(atOrAfterClose.BUY.ok, true, `M_OPEN at daa=${daa} must keep BUY.ok === true`);
    assert.equal(atOrAfterClose.CLOSE.ok, true, `M_OPEN at daa=${daa} must have CLOSE.ok === true`);
  }

  // Once START_COLLECT transitions round to M_COLLECT: BUY is stopped
  const collectRound = {
    ...baseOpenRound,
    manager: { outpoint: { transactionId: txidFor('mgr-collect'), index: 0 }, utxoDaa: closeDaa + 1n },
    v3: { ...baseOpenRound.v3, role: ROLE.M_COLLECT },
  };
  const inCollect = v3.uiActions(collectRound, closeDaa + 1n);
  assert.equal(inCollect.BUY.ok, false);
  assert.equal(inCollect.CLOSE.ok, true);
});

test('7. KCC20 OPEN_SHARD and BUY review account for owned token change and exact KAS net', async () => {
  const { loadKaswinV3Profile } = await import('../../scripts/protocols/kaswin-v3/profile.mjs');
  const profile = loadKaswinV3Profile(loadArtifacts(V3_ARTIFACTS_DIR, KASWIN_V3_TEMPLATE_ORDER), { expectedHashes: FROZEN_V3_TEMPLATE_HASHES });
  const factory = buildFactoryGenesisTx({ fundingUtxos: [fundUtxo('net-factory')], changeSpk: wActor.spk, profile });
  const kaswinCid = factory.kaswinCid;
  const v3 = buildProtocolRegistryFromBundles(buildTestBundles(kaswinCid)).list().find(a => a.id === KASWIN_V3_PROTOCOL_ID);
  const price = 1_000_000n;
  const created = buildCreateRoundTx({
    factoryUtxo: { ...factory.slots[0], daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: factory.slots[0].redeem, kaswinCid, assetCid: MAINNET_KUSDT_CID,
    creatorPk: wCreator.key, price, execReward: 0n, closeDaa: CLOSE_DAA, nowDaa: DAA_BASE,
    fundingUtxos: [fundUtxo('net-create')], changeSpk: wActor.spk, profile,
  });
  const manager = { outpoint: { transactionId: created.txid, index: 1 }, value: MANAGER_DEPOSIT,
    spk: created.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid };
  const kas = fundUtxo('net-buyer', 5_000_000_000n, wBuyer);
  const token = kcc20RedeemAndSpk({ amount: 5_000_000n, owner: wBuyer.key,
    ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR }, unhex(KCC20_SUFFIX_HEX));
  const tokenUtxo = { outpoint: { transactionId: txidFor('net-token'), index: 0 }, value: 100_000_000n,
    spk: token.scriptPubKey, daa: DAA_BASE, covenantId: MAINNET_KUSDT_CID };
  const live = [manager, kas, tokenUtxo];
  const rpc = {
    supportsCovenantRpc: false,
    async call(method, params) {
      if (method === 'getSink') return { sink: txidFor('net-sink') };
      if (method === 'getMempoolEntriesByAddresses') return { entries: [] };
      if (method === 'getUtxosByAddresses') return { entries: live
        .filter(u => params.addresses.includes(spkToAddress(u.spk, MAINNET.addressPrefix)))
        .map(u => ({ address: spkToAddress(u.spk, MAINNET.addressPrefix), outpoint: u.outpoint,
          utxoEntry: { amount: String(u.value), scriptPublicKey: spkText(u.spk), blockDaaScore: String(u.daa), covenantId: u.covenantId } })) };
      throw new Error(`UNEXPECTED_RPC:${method}`);
    },
  };
  const fetcher = async url => {
    assert.match(String(url), /kascov\.io/);
    return new Response(JSON.stringify({ network: 'mainnet', token_id: MAINNET_KUSDT_CID, owner: `00${wBuyer.key}`,
      cells: [{ is_minter: false, outpoint: `${tokenUtxo.outpoint.transactionId}:0`, program_hex: hex(token.redeem) }] }), { status: 200 });
  };
  const round = { cid: v3RoundKey(kaswinCid, 0n), manager: { ...manager, redeemScript: created.initMgrRedeem },
    v3: { kaswinCid, roundId: 0n, assetCid: MAINNET_KUSDT_CID, price, role: ROLE.M_OPEN, shards: [] } };
  const prepare = (r, choice) => v3.prepareForController({ rpc, round: r, choice, wallet: wBuyer, feerate: '100', net: MAINNET, fetcher });

  function assertNet(prepared, deposit, reserve, tokenChangeAmount) {
    const { inputs, outputs, assetDeltas, fee } = prepared.review;
    const tokenChange = outputs.find(o => o.role === 'TOKEN_CHANGE');
    assert.ok(tokenChange);
    assert.equal(tokenChange.mine, true);
    assert.equal(tokenChange.rollover, false);
    assert.equal(tokenChange.value, 100_000_000n);
    const expectedChange = kcc20RedeemAndSpk({ amount: tokenChangeAmount, owner: wBuyer.key,
      ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR }, unhex(KCC20_SUFFIX_HEX));
    assert.equal(tokenChange.script, expectedChange.scriptPubKey.script);
    assert.ok(fee > 0n);
    const kasDeltas = assetDeltas.filter(d => d.asset.kind === 'KAS');
    assert.equal(kasDeltas.reduce((sum, d) => sum + d.amount, 0n), -deposit - reserve - fee);
    assert.equal(kasDeltas.find(d => d.role === 'COLLECT_RESERVE')?.amount, -reserve);
    assert.equal(kasDeltas.find(d => d.role === 'FEE')?.amount, -fee);
    if (deposit) assert.equal(kasDeltas.find(d => d.role === 'REFUNDABLE_DEPOSIT')?.amount, -deposit);
    // Both wallet inputs are owned: the KAS funding and the token cell's 1 KAS carrier.
    // The manager/ledger/vault are contract rollovers, not wallet inputs.
    const walletInputs = prepared.inputUtxos.filter(u => [kas.outpoint.transactionId, tokenUtxo.outpoint.transactionId].includes(u.outpoint.transactionId));
    assert.equal(walletInputs.length, 2);
    const walletNet = outputs.filter(o => o.mine).reduce((sum, o) => sum + o.value, 0n)
      - walletInputs.reduce((sum, u) => sum + u.value, 0n);
    assert.equal(walletNet, -deposit - reserve - fee);
    assert.equal(inputs.reduce((sum, i) => sum + i.value, 0n) - outputs.reduce((sum, o) => sum + o.value, 0n), fee);
  }

  const opened = await prepare(round, { action: 'BUY', quantity: 2 });
  assert.equal(opened.subAction, 'OPEN_SHARD');
  assert.equal(opened.review.outputs.find(o => o.role === 'SHARD_DEPOSIT')?.value, 208_000_000n);
  assert.equal(opened.review.outputs.find(o => o.role === 'VAULT_DEPOSIT')?.value, 200_000_000n);
  assertNet(opened, 400_000_000n, 8_000_000n, 3_000_000n);

  // Use the unsigned draft's outputs as synthetic live UTXOs; no signature or broadcast occurs.
  const shard = { outpoint: { transactionId: opened.txid, index: 1 }, value: opened.transaction.outputs[1].value,
    spk: opened.transaction.outputs[1].scriptPublicKey, daa: DAA_BASE, covenantId: opened.shardCid };
  const vault = { outpoint: { transactionId: opened.txid, index: 2 }, value: opened.transaction.outputs[2].value,
    spk: opened.transaction.outputs[2].scriptPublicKey, daa: DAA_BASE, covenantId: MAINNET_KUSDT_CID };
  live.push(shard, vault);
  const roundWithShard = { ...round, v3: { ...round.v3, shards: [{ shardCid: opened.shardCid, role: ROLE.S_OPEN,
    outpoint: shard.outpoint, spk: shard.spk, redeem: opened.initShardRedeem, tickets: 2, recordCount: 1 }] } };
  const bought = await prepare(roundWithShard, { action: 'BUY', quantity: 1, shardCid: opened.shardCid });
  assert.equal(bought.subAction, 'BUY');
  assert.equal(bought.review.outputs[0].value - shard.value, 20_000n);
  assert.equal(bought.review.outputs.find(o => o.role === 'VAULT_DEPOSIT')?.value, vault.value);
  assertNet(bought, 0n, 20_000n, 4_000_000n);
});

test('6. interactiveModel closeFlow describes empty, opening and collecting rounds', () => {
  const v3 = buildProtocolRegistryFromBundles(buildTestBundles(txidFor('close-flow-cid')))
    .list().find(a => a.id === KASWIN_V3_PROTOCOL_ID);
  assert.ok(v3);

  const closeDaa = 5000n;
  const round = {
    cid: txidFor('close-flow-round'),
    manager: { outpoint: { transactionId: txidFor('close-flow-manager'), index: 0 }, utxoDaa: 4000n },
    v3: { role: ROLE.M_OPEN, assetCid: ZERO32, closeDaa, openedCount: 0, cursor: 0, shards: [] },
  };
  const flow = (r, currentDaa = closeDaa) => v3.interactiveModel(r, { currentDaa }).closeFlow;
  const withState = state => ({ ...round, v3: { ...round.v3, ...state } });

  const empty = { stage: 'empty_close', openedShards: 0, collectedShards: 0, nextBatchShards: 0, totalSteps: 1, currentStep: 1 };
  assert.deepEqual(flow(round, closeDaa - 1n), empty);
  assert.deepEqual(flow(round), empty);
  assert.equal(v3.uiActions(round, closeDaa - 1n).CLOSE.ok, false);
  assert.equal(v3.uiActions(round, closeDaa).CLOSE.ok, true);

  const shardCids = Array.from({ length: 10 }, (_, i) => txidFor(`close-flow-shard-${i}`));
  const shards = shardCids.map(shardCid => ({ shardCid, role: ROLE.S_OPEN, recordCount: 1, tickets: 1 }));
  const one = withState({ openedCount: 1, shardCids: shardCids.slice(0, 1), shards: shards.slice(0, 1) });
  assert.deepEqual(flow(one), {
    stage: 'start_collect', openedShards: 1, collectedShards: 0, nextBatchShards: 1, totalSteps: 2, currentStep: 1,
  });

  const ten = withState({ openedCount: 10, shardCids, shards });
  assert.deepEqual(flow(ten), {
    stage: 'start_collect', openedShards: 10, collectedShards: 0, nextBatchShards: 8, totalSteps: 3, currentStep: 1,
  });
  const eight = withState({ openedCount: 8, shardCids: shardCids.slice(0, 8), shards: shards.slice(0, 8) });
  assert.deepEqual(flow(eight), {
    stage: 'start_collect', openedShards: 8, collectedShards: 0, nextBatchShards: 8, totalSteps: 2, currentStep: 1,
  });

  const collecting = (cursor, batchCount) => ({
    ...ten,
    v3: { ...ten.v3, role: ROLE.M_COLLECT, cursor, batchCount,
      shards: shards.map((s, i) => i < cursor ? { ...s, role: ROLE.S_FROZEN } : s) },
  });
  assert.deepEqual(flow(collecting(0, 0)), {
    stage: 'collect_batch', openedShards: 10, collectedShards: 0, nextBatchShards: 8, totalSteps: 3, currentStep: 2,
  });
  assert.deepEqual(flow(collecting(8, 1)), {
    stage: 'collect_batch', openedShards: 10, collectedShards: 8, nextBatchShards: 2, totalSteps: 3, currentStep: 3,
  });
  // Two smaller completed batches change the step count even with the same cursor.
  assert.deepEqual(flow(collecting(8, 2)), {
    stage: 'collect_batch', openedShards: 10, collectedShards: 8, nextBatchShards: 2, totalSteps: 4, currentStep: 4,
  });
  assert.equal(flow(collecting(10, 2)), null);
  assert.equal(flow({ ...ten, manager: null }), null);
  assert.equal(flow({ ...ten, terminal: 'PAID' }), null);
  assert.equal(flow(withState({ role: ROLE.M_SEALED, openedCount: 1 })), null);
});

test('8. fetchCollectBatchTxsForSealed skips REROLL hops, preserves batch preimages, and fails closed on broken chains', async () => {
  const { loadKaswinV3Profile } = await import('../../scripts/protocols/kaswin-v3/profile.mjs');
  const rawV3Profile = loadKaswinV3Profile(loadArtifacts(V3_ARTIFACTS_DIR, KASWIN_V3_TEMPLATE_ORDER), { expectedHashes: FROZEN_V3_TEMPLATE_HASHES });
  const gen = buildFactoryGenesisTx({ fundingUtxos: [fundUtxo('rr-gen')], changeSpk: p2pk(wActor.key), profile: rawV3Profile });
  const kaswinCid = gen.kaswinCid;

  const cr = await signDraft(buildCreateRoundTx({
    factoryUtxo: { outpoint: gen.slots[0].outpoint, value: FACTORY_DEPOSIT, spk: gen.slots[0].spk, daa: DAA_BASE, covenantId: kaswinCid },
    factoryRedeem: gen.slots[0].redeem,
    kaswinCid,
    assetCid: ZERO32,
    creatorPk: wCreator.key,
    price: PRICE_MIN_KAS,
    execReward: 0n,
    closeDaa: CLOSE_DAA,
    nowDaa: DAA_BASE,
    fundingUtxos: [fundUtxo('rr-cr')],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const os0 = await signDraft(buildOpenShardTx({
    managerUtxo: { outpoint: { transactionId: cr.txid, index: 1 }, value: MANAGER_DEPOSIT, spk: cr.initMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: cr.initMgrRedeem,
    kaswinCid,
    qty: 2,
    buyerPk: wBuyer.key,
    fundingUtxos: [fundUtxo('rr-os0')],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const os1 = await signDraft(buildOpenShardTx({
    managerUtxo: { outpoint: { transactionId: os0.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os0.nextMgrSpk, daa: DAA_BASE, covenantId: kaswinCid },
    managerRedeem: os0.nextMgrRedeem,
    kaswinCid,
    qty: 1,
    buyerPk: wBuyer.key,
    fundingUtxos: [fundUtxo('rr-os1')],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const sc = await signDraft(buildStartCollectTx({
    managerUtxo: { outpoint: { transactionId: os1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: os1.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: os1.nextMgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('rr-sc', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const col0 = await signDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: sc.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: sc.nextMgrSpk, daa: CLOSE_DAA, covenantId: kaswinCid },
    managerRedeem: sc.nextMgrRedeem,
    kaswinCid,
    shards: [{ shardCid: os0.shardCid, utxo: { outpoint: { transactionId: os0.txid, index: 1 }, value: os0.shardOutVal, spk: os0.initShardSpk, daa: DAA_BASE, covenantId: os0.shardCid }, redeem: os0.initShardRedeem }],
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 50_000n,
    profile: rawV3Profile,
  }));
  const col1 = await signDraft(buildCollectBatchTx({
    managerUtxo: { outpoint: { transactionId: col0.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col0.nextMgrSpk, daa: CLOSE_DAA + 1n, covenantId: kaswinCid },
    managerRedeem: col0.nextMgrRedeem,
    kaswinCid,
    shards: [{ shardCid: os1.shardCid, utxo: { outpoint: { transactionId: os1.txid, index: 1 }, value: os1.shardOutVal, spk: os1.initShardSpk, daa: DAA_BASE, covenantId: os1.shardCid }, redeem: os1.initShardRedeem }],
    fundingUtxos: [],
    changeSpk: p2pk(wActor.key),
    fee: 50_000n,
    profile: rawV3Profile,
  }));
  assert.equal(col1.nextMgrState.role, ROLE.M_SEALED);
  assert.equal(col1.nextMgrState.batchCount, 2);

  const reroll1 = await signDraft(buildRerollTx({
    managerUtxo: { outpoint: { transactionId: col1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1.nextMgrSpk, daa: CLOSE_DAA + 2n, covenantId: kaswinCid },
    managerRedeem: col1.nextMgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('rr-1', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));
  const reroll2 = await signDraft(buildRerollTx({
    managerUtxo: { outpoint: { transactionId: reroll1.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1.nextMgrSpk, daa: CLOSE_DAA + 100n, covenantId: kaswinCid },
    managerRedeem: col1.nextMgrRedeem,
    kaswinCid,
    fundingUtxos: [fundUtxo('rr-2', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));

  const synDraw = await import('../contracts/fixtures.mjs').then(m => m.drawOp({ manager: { utxoDaa: CLOSE_DAA + 100n } }, 0));
  const preimages = [
    { batchRaw: col0.batchSummary.batchRaw, sOpenStates: col0.sOpenStatesBytes },
    { batchRaw: col1.batchSummary.batchRaw, sOpenStates: col1.sOpenStatesBytes },
  ];
  const sample = kaswinV3DrawSample({
    utxoDaa: CLOSE_DAA + 100n,
    currentDaa: CLOSE_DAA + 100n + DRAW_DELAY_DAA,
    totalTickets: col1.nextMgrState.totalTickets,
    proof: synDraw.proof,
    accessor: synDraw.accessor,
  });
  const resolved = resolveKaswinV3DrawWinner(col1.nextMgrState, preimages, sample.ticket);
  const drawTx = await signDraft(buildDrawTx({
    managerUtxo: { outpoint: { transactionId: reroll2.txid, index: 0 }, value: MANAGER_DEPOSIT, spk: col1.nextMgrSpk, daa: CLOSE_DAA + 100n, covenantId: kaswinCid },
    managerRedeem: col1.nextMgrRedeem,
    kaswinCid,
    proof: synDraw.proof,
    resolvedWinner: resolved,
    fundingUtxos: [fundUtxo('rr-draw', 100_000_000n)],
    changeSpk: p2pk(wActor.key),
    profile: rawV3Profile,
  }));

  const toRestTx = built => ({
    transaction_id: built.txid,
    inputs: built.transaction.inputs.map(i => ({
      previous_outpoint_hash: i.previousOutpoint.transactionId,
      previous_outpoint_index: i.previousOutpoint.index,
      signature_script: i.signatureScript,
    })),
    outputs: built.transaction.outputs.map(o => ({
      amount: String(o.value),
      script_public_key: o.scriptPublicKey.script,
      script_public_key_version: o.scriptPublicKey.version,
      covenant_id: o.covenant?.covenantId ?? null,
    })),
    is_accepted: true,
    payload: '',
  });

  const restMap = new Map([sc, col0, col1, reroll1, reroll2, drawTx].map(t => [t.txid, toRestTx(t)]));
  const rpcMap = new Map([sc, col0, col1, reroll1, reroll2, drawTx].map(t => [t.txid, toRpcTx(t)]));

  // Synthetic broken-chain cases:
  // A) COLLECT_BATCH pointing back to an M_SEALED tx (M_SEALED appearing after COLLECT_BATCH)
  const collectAfterSealedTxid = txidFor('rr-collect-after-sealed');
  const collectAfterSealedRest = {
    ...toRestTx(col1),
    transaction_id: collectAfterSealedTxid,
    inputs: [
      { ...toRestTx(col1).inputs[0], previous_outpoint_hash: reroll1.txid },
      ...toRestTx(col1).inputs.slice(1),
    ],
  };
  restMap.set(collectAfterSealedTxid, collectAfterSealedRest);

  // B) M_SEALED REROLL-witness tx whose output 0 scriptPubKey does not preserve the M_SEALED spk
  const badOutRerollTxid = txidFor('rr-bad-out0');
  const badOutRerollRest = {
    ...toRestTx(reroll1),
    transaction_id: badOutRerollTxid,
    outputs: [
      { ...toRestTx(reroll1).outputs[0], script_public_key: p2pk(wActor.key).script },
      ...toRestTx(reroll1).outputs.slice(1),
    ],
  };
  restMap.set(badOutRerollTxid, badOutRerollRest);

  // C) Self-loop cycle in M_SEALED REROLL chain
  const cycleTxid = txidFor('rr-cycle');
  restMap.set(cycleTxid, {
    ...toRestTx(reroll1),
    transaction_id: cycleTxid,
    inputs: [{ ...toRestTx(reroll1).inputs[0], previous_outpoint_hash: cycleTxid }],
  });

  const restFetcher = async url => {
    const m = String(url).match(/\/transactions\/([0-9a-f]{64})/);
    const row = m ? restMap.get(m[1]) : null;
    return row
      ? { ok: true, async json() { return row; } }
      : { ok: false, status: 404, async json() { return {}; } };
  };

  function assertRecoveredMatches(collectTxs) {
    assert.deepEqual(collectTxs.map(t => t.txid), [col0.txid, col1.txid]);
    const recovered = recoverCollectBatchPreimages({
      managerState: col1.nextMgrState,
      collectTxs,
      profile: rawV3Profile,
    });
    assert.equal(recovered.length, 2);
    assert.deepEqual(recovered[0].batchRaw, col0.batchSummary.batchRaw);
    assert.deepEqual(recovered[0].sOpenStates, col0.sOpenStatesBytes);
    assert.deepEqual(recovered[1].batchRaw, col1.batchSummary.batchRaw);
    assert.deepEqual(recovered[1].sOpenStates, col1.sOpenStatesBytes);
  }

  // 1) 0 REROLLs -> normal COLLECT_BATCH chain
  assertRecoveredMatches(await fetchCollectBatchTxsForSealed({
    sealedTxid: col1.txid,
    batchCount: 2,
    rpc: null,
    restBase: 'https://offline.invalid',
    fetcher: restFetcher,
    allowNodeTxRpc: false,
    profile: rawV3Profile,
  }));

  // 2) 1 REROLL -> skipped and preimages recovered identically
  assertRecoveredMatches(await fetchCollectBatchTxsForSealed({
    sealedTxid: reroll1.txid,
    batchCount: 2,
    rpc: null,
    restBase: 'https://offline.invalid',
    fetcher: restFetcher,
    allowNodeTxRpc: false,
    profile: rawV3Profile,
  }));

  // 3) Multiple consecutive REROLLs (no KCI, no local cache) -> REST path & node RPC path
  assertRecoveredMatches(await fetchCollectBatchTxsForSealed({
    sealedTxid: reroll2.txid,
    batchCount: 2,
    rpc: null,
    restBase: 'https://offline.invalid',
    fetcher: restFetcher,
    allowNodeTxRpc: false,
    profile: rawV3Profile,
  }));

  const daaByTxid = new Map([
    [reroll2.txid, CLOSE_DAA + 200n],
    [reroll1.txid, CLOSE_DAA + 100n],
    [col1.txid, CLOSE_DAA + 2n],
    [col0.txid, CLOSE_DAA + 1n],
  ]);
  const nodeOnlyRpc = {
    supportsTxByAccepting: true,
    async call(method, params) {
      assert.equal(method, 'getTransactionsByAcceptingBlock');
      const raw = rpcMap.get(params.transactionIds[0]);
      if (!raw) throw new Error('NOT_FOUND');
      return { transactions: [raw] };
    },
  };
  assertRecoveredMatches(await fetchCollectBatchTxsForSealed({
    sealedTxid: reroll2.txid,
    sealedDaa: CLOSE_DAA + 200n,
    batchCount: 2,
    knownDaaByTxid: daaByTxid,
    rpc: nodeOnlyRpc,
    restBase: null,
    fetcher: async () => { throw new Error('REST_MUST_NOT_BE_CALLED'); },
    allowNodeTxRpc: true,
    profile: rawV3Profile,
  }));

  // 4) Fail-closed cases -> KASWIN_V3_COLLECT_CHAIN_BROKEN
  await assert.rejects(() => fetchCollectBatchTxsForSealed({
    sealedTxid: reroll2.txid,
    batchCount: 2,
    rpc: null,
    restBase: 'https://offline.invalid',
    fetcher: restFetcher,
    allowNodeTxRpc: false,
    profile: rawV3Profile,
    maxRerollHops: 1,
  }), /KASWIN_V3_COLLECT_CHAIN_BROKEN/);

  await assert.rejects(() => fetchCollectBatchTxsForSealed({
    sealedTxid: collectAfterSealedTxid,
    batchCount: 2,
    rpc: null,
    restBase: 'https://offline.invalid',
    fetcher: restFetcher,
    allowNodeTxRpc: false,
    profile: rawV3Profile,
  }), /KASWIN_V3_COLLECT_CHAIN_BROKEN/);

  for (const brokenTxid of [drawTx.txid, badOutRerollTxid, cycleTxid, sc.txid]) {
    await assert.rejects(() => fetchCollectBatchTxsForSealed({
      sealedTxid: brokenTxid,
      batchCount: 2,
      rpc: null,
      restBase: 'https://offline.invalid',
      fetcher: restFetcher,
      allowNodeTxRpc: false,
      profile: rawV3Profile,
    }), /KASWIN_V3_COLLECT_CHAIN_BROKEN/);
  }
});
