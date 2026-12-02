/** End-to-end Playwright Chromium browser test for Kaswin v3 (pure v3 build, mobile 390x844 viewport).
 * Drives the real built TN10 single-page HTML against an offline mock ordinary public TN10 node
 * (no PR #1152/#1164 — closes WS on unknown covenant RPCs) and a mock KCI v3 indexer.
 * Uses only synthetic unfunded test keys; never touches real wallets or any real network.
 *
 * Covers every user-facing page & interaction:
 *   1. Plaza (v3-only, no legacy rounds archive), Help modal (v3 rules, no v1/v2 copy), Settings
 *   2. Create page (no registry option, optional execReward, 365d duration, Factory auto-list confirm copy)
 *   3. Buy page:
 *      - Expanding "高级选项" stays open across live 2.5s+ background DAA re-renders
 *      - Buying remains enabled after currentDaa >= closeDaa while still in M_OPEN
 *      - Opening 2 shards + buying 4 tickets across buyer1 & buyer2
 *   4. Close & Draw:
 *      - START_COLLECT -> COLLECT_BATCH (caches KCI collectBatches) -> wait 100 DAA + 100 confs -> DRAW
 *      - Expanding "开奖验真" shows green OK banner, big-endian 7-byte 0x prefix, zero empty seed/digest,
 *        and valid standalone Python 3 verification script
 *   5. Payout role separation & 12h exclusive self-claim window:
 *      - DISPATCH_BATCH -> S_PAYOUT
 *      - Winner wallet sees ONLY "领取全额奖金" (with per-shard amount), NEVER "帮忙派发奖金"
 *      - Non-winner wallet within 12h window sees NEITHER button, sees 12h wait notice
 *      - Non-winner wallet after 12h (432,000 DAA) sees ONLY "帮忙派发奖金", NEVER "领取全额奖金"
 *      - Winner claims all shards -> PAID terminal
 *   6. Pixel map tab, My rounds tab, English switch (0 Chinese leftovers), 0 console/page errors.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {buildKaswin} from '../../build/build.mjs';
import {loadInstalledProtocolBundles} from '../../build/protocol-bundles.mjs';
import {TN10} from '../../scripts/chain/tn10.mjs';
import {TN10_GENESIS, TN10_NETWORK_ID} from '../../scripts/contract/protocol.mjs';
import {openMemoryWallet} from '../../scripts/wallet/wallet.mjs';
import {spkToAddress} from '../../scripts/wallet/address.mjs';
import {spkText, txFromRpc} from '../../scripts/chain/nodes.mjs';
import {jsonText} from '../../scripts/chain/json.mjs';
import {blake2b256, cat, fromLe, hex, le, scriptNumber, scriptPushes, unhex} from '../../scripts/core.mjs';
import {domainHash} from '../../scripts/core/lib/blake3.js';
import {COINBASE_LANE_KEY, laneRoot} from '../../scripts/core/lib/pass-a.js';
import {referenceTxId} from '../../scripts/core/lib/transaction.js';
import {loadKaswinV3Profile, redeemForState, verifyKaswinV3Redeem} from '../../scripts/protocols/kaswin-v3/profile.mjs';
import {
  computeBatchMeta,
  decodeShardOpenState,
  DECISION,
  FACTORY_DEPOSIT,
  freezeShardOpenState,
  KASWIN_V3_PROTOCOL_ID,
  MANAGER_DEPOSIT,
  ROLE,
  SELF_CLAIM_WINDOW_DAA,
  v3RoundKey,
  ZERO32,
} from '../../scripts/protocols/kaswin-v3/index.mjs';

const ROOT = path.resolve(new URL('../../', import.meta.url).pathname);
const synthKey = tag => createHash('sha256').update(`kaswin-v3-browser-unfunded-${tag}`).digest('hex');

const COINBASE_SUBNET = '0100000000000000000000000000000000000000';
const EMPTY_SMT_PROOF = [...new Uint8Array(32).fill(0xff), 0];
const EMPTY_LANE_ROOT = laneRoot(EMPTY_SMT_PROOF, COINBASE_LANE_KEY, null);
const EMPTY_ACTIVITY_ROOT = domainHash('SeqCommitActivityRoot', cat(new Uint8Array(32), EMPTY_LANE_ROOT));
const seqBranch = (a, b) => domainHash('SeqCommitmentMerkleBranchHash', cat(a, b));

function spkWire(spk) {
  return spkText(spk);
}

function minerPayloadLeaf(hash, blueWork, payload) {
  const work = unhex(blueWork);
  const bytes = unhex(payload);
  let first = 0;
  while (first < work.length && work[first] === 0) first++;
  return domainHash(
    'SeqCommitMinerPayloadLeaf',
    cat(unhex(hash, 32), le(BigInt(work.length - first), 8), work.slice(first), domainHash('PayloadDigest', bytes)),
  );
}

test('Kaswin v3 full browser E2E (mobile 390x844): create, buy/details-sticky/post-closeDaa, draw-verify, winner/non-winner payout & 12h window', async t => {
  const loaded = await loadInstalledProtocolBundles(ROOT, TN10);
  const v3Bundle = loaded.protocolBundles.find(b => b.id === KASWIN_V3_PROTOCOL_ID);
  assert.ok(v3Bundle, 'v3 bundle must be installed');
  const v3Profile = loadKaswinV3Profile(v3Bundle.artifacts, {expectedHashes: v3Bundle.pins.templates});
  const kaswinCid = v3Bundle.networkPins.tn10.kaswinCid;
  assert.ok(/^[0-9a-f]{64}$/.test(kaswinCid), 'TN10 kaswinCid pin must exist');

  // Build real TN10 single-page artifact into temp dir
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kaswin-v3-browser-'));
  t.after(() => rm(tmpDir, {recursive: true, force: true}));

  // 3 synthetic unfunded wallets
  const secCreator = synthKey('creator');
  const secB1 = synthKey('buyer1');
  const secB2 = synthKey('buyer2');
  const wCreator = openMemoryWallet(secCreator, {net: TN10});
  const wB1 = openMemoryWallet(secB1, {net: TN10});
  const wB2 = openMemoryWallet(secB2, {net: TN10});
  const secretByKey = new Map([
    [wCreator.key, secCreator],
    [wB1.key, secB1],
    [wB2.key, secB2],
  ]);

  // Continuous in-memory TN10 selected chain with real PASS-A SeqCommit & lane proofs
  const chain = []; // ordered array of block records
  const blocksByHash = new Map();
  let chainSeq = 0;

  function appendBlock({daa, included = [], accepted = []} = {}) {
    const prev = chain.at(-1) ?? null;
    const idx = chainSeq++;
    const blue = prev ? prev.blue + 1n : 10_000n;
    const nextDaa = daa != null ? BigInt(daa) : (prev ? prev.daa + 1n : 700_000_000n);
    const timestamp = prev ? prev.timestamp + 100n : 1_700_000_000_000n;
    const blueWork = '01';
    const coinbasePayload = '00';

    let seqCommit;
    let laneProof = null;
    if (!prev) {
      seqCommit = hex(blake2b256(new TextEncoder().encode('genesis-seq-commit')));
    } else {
      const pLeaf = minerPayloadLeaf(prev.hash, prev.blueWork, prev.coinbasePayload);
      const ctx = domainHash('SeqCommitMergesetContext', cat(le(prev.timestamp, 8), le(nextDaa, 8), le(blue, 8)));
      const payloadAndCtxDigest = seqBranch(ctx, pLeaf);
      const seqBytes = seqBranch(unhex(prev.seqCommit, 32), seqBranch(EMPTY_ACTIVITY_ROOT, payloadAndCtxDigest));
      seqCommit = hex(seqBytes);
      laneProof = {
        laneKey: COINBASE_LANE_KEY,
        lane: null,
        smtProof: EMPTY_SMT_PROOF,
        inactivityShortcut: '00'.repeat(32),
        payloadAndCtxDigest: hex(payloadAndCtxDigest),
        parentSeqCommit: prev.seqCommit,
      };
    }

    const parentHash = prev ? prev.hash : '00'.repeat(32);
    const hash = hex(blake2b256(cat(new TextEncoder().encode('BLK'), le(BigInt(idx), 8), le(nextDaa, 8), unhex(seqCommit, 32))));
    const header = {
      hash,
      version: 1,
      parentsByLevel: prev ? [[parentHash]] : [],
      daaScore: String(nextDaa),
      blueScore: String(blue),
      blueWork,
      timestamp: String(timestamp),
      acceptedIdMerkleRoot: seqCommit,
    };
    const coinbaseTx = {subnetworkId: COINBASE_SUBNET, payload: coinbasePayload, inputs: [], outputs: []};
    const verboseData = {
      hash,
      isChainBlock: true,
      selectedParentHash: parentHash,
      mergeSetBluesHashes: prev ? [parentHash] : [],
      mergeSetRedsHashes: [],
    };
    const rec = {
      index: chain.length,
      hash,
      parentHash,
      daa: nextDaa,
      blue,
      timestamp,
      blueWork,
      coinbasePayload,
      seqCommit,
      laneProof,
      header,
      verboseData,
      coinbaseTx,
      included, // transactions contained in this block (accepted by its selected child)
      accepted, // [{txid, rpcTx, spentEntries}] accepted by this chain block
    };
    chain.push(rec);
    blocksByHash.set(hash, rec);
    return rec;
  }

  // Seed initial chain tip (at least 3 blocks so selectedParent always exists)
  appendBlock({daa: 699_999_998n});
  appendBlock({daa: 699_999_999n});
  appendBlock({daa: 700_000_000n});
  const tip = () => chain.at(-1);

  const utxosByAddr = new Map(); // addr -> Map("txid:idx", entry)
  const addUtxo = (spk, outpoint, value, daaScore, covenantId = null) => {
    const addr = spkToAddress(spk, 'kaspatest');
    let m = utxosByAddr.get(addr);
    if (!m) { m = new Map(); utxosByAddr.set(addr, m); }
    const key = `${outpoint.transactionId}:${outpoint.index}`;
    m.set(key, {
      address: addr,
      outpoint: {transactionId: outpoint.transactionId, index: Number(outpoint.index)},
      utxoEntry: {
        amount: String(value),
        scriptPublicKey: spkWire(spk),
        blockDaaScore: String(daaScore),
        isCoinbase: false,
        covenantId: covenantId ?? null,
      },
    });
  };
  const delOutpoint = outpoint => {
    const key = `${outpoint.transactionId}:${outpoint.index}`;
    for (const m of utxosByAddr.values()) m.delete(key);
  };

  // Seed generous synthetic balances for 3 test wallets
  for (const [tag, w] of [['c', wCreator], ['1', wB1], ['2', wB2]]) {
    for (let i = 0; i < 4; i++) {
      const txid = hex(blake2b256(new TextEncoder().encode(`seed-${tag}-${i}`)));
      addUtxo(w.spk, {transactionId: txid, index: 0}, 500_000_000_000n, tip().daa - 1000n);
    }
  }

  // Seed 4 live FACTORY slots for the pinned TN10 kaswinCid
  const factorySlots = new Map();
  const factoryGenTxid = hex(blake2b256(new TextEncoder().encode('mock-factory-genesis')));
  for (let i = 0; i < 4; i++) {
    const st = {role: ROLE.FACTORY, version: 3, nextRoundId: BigInt(i), stride: 4};
    const redeem = redeemForState(st, v3Profile);
    const spk = {version: 0, script: `aa20${hex(blake2b256(redeem))}87`};
    const op = {transactionId: factoryGenTxid, index: i};
    addUtxo(spk, op, FACTORY_DEPOSIT, tip().daa - 500n, kaswinCid);
    factorySlots.set(i, {
      slotIndex: i,
      nextRoundId: String(i),
      outpoint: op,
      value: String(FACTORY_DEPOSIT),
      spk,
      redeemHex: hex(redeem),
      utxoDaa: String(tip().daa - 500n),
    });
  }

  const kciRounds = new Map();
  // Seed 1 historical finished v3 round (EMPTY_CLOSED, roundId 99) & serve legacy top-level rolling-v1 profileId
  // exactly like the real multi-protocol KCI on cd311.cn, so the test verifies finished rounds load into Plaza!
  const LEGACY_KCI_TOP_PROFILE_ID = 'b56bcd9cb654610b238a32bae25c41128ebd2837cc7a91b3ea835f8a102fc4e5';
  const histCid = v3RoundKey(kaswinCid, 99n);
  const histCid2 = v3RoundKey(kaswinCid, 120n);
  kciRounds.set(histCid, {
    cid: histCid,
    kaswinCid,
    roundId: 99n,
    managerState: null,
    manager: null,
    shards: new Map(),
    collectBatches: [],
    receipts: [],
    terminal: 'EMPTY_CLOSED',
    head: null,
    updatedAt: Date.now() - 10_000,
  });
  kciRounds.set(histCid2, {
    cid: histCid2,
    kaswinCid,
    roundId: 120n,
    managerState: null,
    manager: null,
    shards: new Map(),
    collectBatches: [],
    receipts: [],
    terminal: 'EMPTY_CLOSED',
    head: null,
    updatedAt: Date.now() - 90_000,
  });

  function mineTx(rpcTx) {
    const tx = txFromRpc(rpcTx);
    const txid = referenceTxId(tx);
    const spentEntries = tx.inputs.map(inp => {
      const k = `${inp.previousOutpoint.transactionId}:${inp.previousOutpoint.index}`;
      for (const m of utxosByAddr.values()) {
        if (m.has(k)) return m.get(k);
      }
      return null;
    });
    assert.ok(spentEntries.every(Boolean), `mock cannot accept ${txid} without every spent UTXO`);
    for (const inp of tx.inputs) delOutpoint(inp.previousOutpoint);

    // A selected-chain block accepts its selected parent's transactions. Keep the
    // containing block distinct from the accepting block and retain the spent
    // UTXO snapshot for every later Full recheck.
    const accepted = {txid, rpcTx: structuredClone(rpcTx), spentEntries: structuredClone(spentEntries)};
    appendBlock({included: [accepted]});
    const blk = appendBlock({accepted: [accepted]});
    const currentDaa = blk.daa;
    const blkHash = blk.hash;

    tx.outputs.forEach((o, idx) => {
      addUtxo(o.scriptPublicKey, {transactionId: txid, index: idx}, o.value, currentDaa, o.covenant?.covenantId ?? null);
    });

    // Decode v3 covenant transition to update mock KCI state
    const sig0 = unhex(tx.inputs[0].signatureScript);
    const pushes0 = scriptPushes(sig0);
    const redeem0 = pushes0[pushes0.length - 1];
    const v0 = verifyKaswinV3Redeem(redeem0, v3Profile, null);
    const spentKind = v0.name === 'factory' || v0.name.startsWith('m_') ? 'manager' : 'shard';
    const spentState = v0.state;

    const pushReceipt = (rec, rc) => {
      rec.receipts.push({...rc, txid, accepting: blkHash, acceptingBlock: blkHash, acceptingDaa: String(currentDaa)});
      rec.head = {txid, acceptingBlock: blkHash, acceptingDaa: String(currentDaa)};
      rec.updatedAt = Date.now();
    };

    if (spentKind === 'manager' && spentState.role === ROLE.FACTORY) {
      const rid = BigInt(spentState.nextRoundId);
      const slotIdx = Number(rid % 4n);
      const nextF = {role: ROLE.FACTORY, version: 3, nextRoundId: rid + 4n, stride: 4};
      const nextFRedeem = redeemForState(nextF, v3Profile);
      factorySlots.set(slotIdx, {
        slotIndex: slotIdx,
        nextRoundId: String(rid + 4n),
        outpoint: {transactionId: txid, index: 0},
        value: String(tx.outputs[0].value),
        spk: tx.outputs[0].scriptPublicKey,
        redeemHex: hex(nextFRedeem),
        utxoDaa: String(currentDaa),
      });
      const assetCid = hex(pushes0[0]);
      const creatorPk = hex(pushes0[1]);
      const price = scriptNumber(pushes0[2]);
      const execReward = scriptNumber(pushes0[3]);
      const closeDaa = scriptNumber(pushes0[4]);
      const mgrState = {role: ROLE.M_OPEN, version: 3, roundId: rid, assetCid, creatorPk, price, execReward, closeDaa, openedCount: 0, cursor: 0, totalTickets: 0n, decision: 0, batchCount: 0, shardCids: [], batchMeta: []};
      const mgrRedeem = redeemForState(mgrState, v3Profile);
      const roundCid = v3RoundKey(kaswinCid, rid);
      const rec = {
        cid: roundCid,
        kaswinCid,
        roundId: rid,
        managerState: mgrState,
        manager: {outpoint: {transactionId: txid, index: 1}, value: String(MANAGER_DEPOSIT), spk: tx.outputs[1].scriptPublicKey, redeemHex: hex(mgrRedeem), utxoDaa: String(currentDaa), daaScore: String(currentDaa)},
        shards: new Map(),
        collectBatches: [],
        receipts: [],
        terminal: null,
        head: null,
        updatedAt: Date.now(),
      };
      pushReceipt(rec, {action: 'GENESIS', feeSompi: '0'});
      kciRounds.set(roundCid, rec);
    } else if (spentKind === 'manager') {
      const roundCid = v3RoundKey(kaswinCid, spentState.roundId);
      const rec = kciRounds.get(roundCid);
      assert.ok(rec, `KCI round missing for ${roundCid}`);
      if (spentState.role === ROLE.M_OPEN) {
        const act = Number(scriptNumber(pushes0[0]));
        if (act === 1) {
          const data = pushes0[3];
          const qty = Number(fromLe(data.slice(0, 4)));
          const buyerPk = hex(data.slice(4, 36));
          const shardCid = tx.outputs[1].covenant.covenantId;
          const nextMgr = {...spentState, openedCount: spentState.openedCount + 1, shardCids: [...spentState.shardCids, shardCid]};
          const nextMgrRedeem = redeemForState(nextMgr, v3Profile);
          const initSh = {role: ROLE.S_OPEN, version: 3, managerCid: kaswinCid, roundId: spentState.roundId, assetCid: spentState.assetCid, firstBuyerPk: buyerPk, price: spentState.price, recordCount: 1, shardTickets: qty, records: [{cumTickets: qty, buyerPk}]};
          const initShRedeem = redeemForState(initSh, v3Profile);
          rec.managerState = nextMgr;
          rec.manager = {outpoint: {transactionId: txid, index: 0}, value: String(tx.outputs[0].value), spk: tx.outputs[0].scriptPublicKey, redeemHex: hex(nextMgrRedeem), utxoDaa: String(currentDaa), daaScore: String(currentDaa)};
          rec.shards.set(shardCid, {
            cid: shardCid,
            outpoint: {transactionId: txid, index: 1},
            value: String(tx.outputs[1].value),
            spk: tx.outputs[1].scriptPublicKey,
            redeemHex: hex(initShRedeem),
            utxoDaa: String(currentDaa),
            terminal: null,
            state: initSh,
          });
          pushReceipt(rec, {action: 'OPEN_SHARD', shardCid, buyerPk, qty, recordIndex: 0});
        } else if (act === 2) {
          rec.managerState = null;
          rec.manager = null;
          rec.terminal = 'EMPTY';
          pushReceipt(rec, {action: 'EMPTY_CLOSE'});
        } else if (act === 3) {
          const nextMgr = {...spentState, role: ROLE.M_COLLECT, cursor: 0, totalTickets: 0n, batchCount: 0, batchMeta: []};
          const nextMgrRedeem = redeemForState(nextMgr, v3Profile);
          rec.managerState = nextMgr;
          rec.manager = {outpoint: {transactionId: txid, index: 0}, value: String(tx.outputs[0].value), spk: tx.outputs[0].scriptPublicKey, redeemHex: hex(nextMgrRedeem), utxoDaa: String(currentDaa), daaScore: String(currentDaa)};
          pushReceipt(rec, {action: 'START_COLLECT'});
        }
      } else if (spentState.role === ROLE.M_COLLECT) {
        const data = pushes0[3];
        const k = Number(fromLe(data.slice(0, 2)));
        const entries = [];
        const sOpenStatesHex = [];
        let running = BigInt(spentState.totalTickets);
        for (let j = 0; j < k; j++) {
          const shPushes = scriptPushes(unhex(tx.inputs[j + 1].signatureScript));
          const shRedeem = shPushes[shPushes.length - 1];
          const vSh = verifyKaswinV3Redeem(shRedeem, v3Profile, 'shard');
          const sOpenRaw = vSh.stateBytes;
          sOpenStatesHex.push(hex(sOpenRaw));
          running += BigInt(vSh.state.shardTickets);
          entries.push({ledgerHash: hex(blake2b256(sOpenRaw)), cumTickets: running});
          const scid = spentState.shardCids[spentState.cursor + j];
          const frozenState = freezeShardOpenState(vSh.state);
          const frozenRedeem = redeemForState(frozenState, v3Profile);
          rec.shards.set(scid, {
            cid: scid,
            outpoint: {transactionId: txid, index: j + 1},
            value: String(tx.outputs[j + 1].value),
            spk: tx.outputs[j + 1].scriptPublicKey,
            redeemHex: hex(frozenRedeem),
            utxoDaa: String(currentDaa),
            terminal: null,
            state: frozenState,
          });
        }
        const {batchRaw, batchHash, cumTickets} = computeBatchMeta(entries);
        const meta = {batchHash, cumTickets};
        const batchIdx = spentState.batchCount;
        const newCursor = spentState.cursor + k;
        let nextMgr;
        if (newCursor < spentState.openedCount) {
          nextMgr = {...spentState, role: ROLE.M_COLLECT, cursor: newCursor, totalTickets: running, batchCount: batchIdx + 1, batchMeta: [...spentState.batchMeta, meta]};
        } else if (running >= 3n) {
          nextMgr = {...spentState, role: ROLE.M_SEALED, cursor: 0, totalTickets: running, batchCount: batchIdx + 1, batchMeta: [...spentState.batchMeta, meta]};
        } else {
          nextMgr = {...spentState, role: ROLE.M_SETTLE, remainingCount: spentState.openedCount, cursor: 0, totalTickets: running, decision: DECISION.REFUND, batchCount: 0, batchMeta: [], winnerPk: ZERO32, unlockDaa: 0n};
        }
        const nextMgrRedeem = redeemForState(nextMgr, v3Profile);
        rec.managerState = nextMgr;
        rec.manager = {outpoint: {transactionId: txid, index: 0}, value: String(tx.outputs[0].value), spk: tx.outputs[0].scriptPublicKey, redeemHex: hex(nextMgrRedeem), utxoDaa: String(currentDaa), daaScore: String(currentDaa)};
        rec.collectBatches.push({
          batchIndex: batchIdx,
          k,
          txid,
          batchHash: meta.batchHash,
          cumTickets: String(meta.cumTickets),
          batchRawHex: hex(batchRaw),
          sOpenStatesHex,
        });
        pushReceipt(rec, {action: 'COLLECT_BATCH', k, batchIndex: batchIdx});
      } else if (spentState.role === ROLE.M_SEALED) {
        const act = Number(scriptNumber(pushes0[0]));
        if (act === 1) {
          const data = pushes0[2];
          const k = Number(fromLe(data.slice(242, 244)));
          const i = Number(fromLe(data.slice(246, 248)));
          const sOpen = decodeShardOpenState(data.slice(248 + 40 * k));
          const winnerPk = sOpen.records[i].buyerPk;
          const nextMgr = {...spentState, role: ROLE.M_SETTLE, remainingCount: spentState.openedCount, cursor: 0, decision: DECISION.PAYOUT, batchCount: 0, batchMeta: [], winnerPk, unlockDaa: 0n};
          const nextMgrRedeem = redeemForState(nextMgr, v3Profile);
          rec.managerState = nextMgr;
          rec.manager = {outpoint: {transactionId: txid, index: 0}, value: String(tx.outputs[0].value), spk: tx.outputs[0].scriptPublicKey, redeemHex: hex(nextMgrRedeem), utxoDaa: String(currentDaa), daaScore: String(currentDaa)};
          pushReceipt(rec, {action: 'DRAW', record: i});
        }
      } else if (spentState.role === ROLE.M_SETTLE) {
        const act = Number(scriptNumber(pushes0[0]));
        const k = Number(scriptNumber(pushes0[1]));
        const inDaa = scriptNumber(pushes0[3]);
        const isFinal = k === spentState.remainingCount;
        const actName = act === 1 ? 'PAYOUT_EXECUTOR' : act === 2 ? 'PAYOUT_SELF' : 'CLAIM_REFUND';
        for (let j = 0; j < k; j++) {
          const scid = spentState.shardCids[j];
          const curSh = rec.shards.get(scid);
          if (curSh) rec.shards.set(scid, {...curSh, outpoint: null, terminal: actName});
        }
        if (isFinal) {
          rec.managerState = null;
          rec.manager = null;
          rec.terminal = spentState.decision === DECISION.REFUND ? 'REFUNDED' : 'PAID';
        } else {
          const nextUnlockDaa = BigInt(spentState.unlockDaa ?? 0n) > 0n ? BigInt(spentState.unlockDaa) : (inDaa + SELF_CLAIM_WINDOW_DAA);
          const nextMgr = {...spentState, remainingCount: spentState.remainingCount - k, openedCount: spentState.remainingCount - k, unlockDaa: nextUnlockDaa, shardCids: spentState.shardCids.slice(k)};
          const nextMgrRedeem = redeemForState(nextMgr, v3Profile);
          rec.managerState = nextMgr;
          rec.manager = {outpoint: {transactionId: txid, index: 0}, value: String(tx.outputs[0].value), spk: tx.outputs[0].scriptPublicKey, redeemHex: hex(nextMgrRedeem), utxoDaa: String(currentDaa), daaScore: String(currentDaa)};
        }
        pushReceipt(rec, {action: actName, k});
      }
    } else if (spentKind === 'shard') {
      const roundCid = v3RoundKey(kaswinCid, spentState.roundId);
      const rec = kciRounds.get(roundCid);
      assert.ok(rec, `KCI round missing for shard spend in ${roundCid}`);
      const scid = spentEntries[0]?.utxoEntry?.covenantId;
      assert.ok(scid, 'shardCid missing on spent input');
      if (spentState.role === ROLE.S_OPEN) {
        const qty = Number(scriptNumber(pushes0[1]));
        const buyerPk = hex(pushes0[2]);
        const prevCum = spentState.records[spentState.records.length - 1].cumTickets;
        const records = [...spentState.records, {cumTickets: prevCum + qty, buyerPk}];
        const nextSh = {...spentState, recordCount: records.length, shardTickets: prevCum + qty, records};
        const nextShRedeem = redeemForState(nextSh, v3Profile);
        rec.shards.set(scid, {
          cid: scid,
          outpoint: {transactionId: txid, index: 0},
          value: String(tx.outputs[0].value),
          spk: tx.outputs[0].scriptPublicKey,
          redeemHex: hex(nextShRedeem),
          utxoDaa: String(currentDaa),
          terminal: null,
          state: nextSh,
        });
        pushReceipt(rec, {action: 'BUY', shardCid: scid, buyerPk, qty, recordIndex: records.length - 1});
      }
    }
    return {txid, blkHash};
  }

  function kciSummaryOf(rec) {
    const ms = rec.managerState;
    const shards = [...rec.shards.values()];
    const totalTickets = ms
      ? (ms.role === ROLE.M_OPEN ? shards.reduce((a, s) => a + Number(s.state?.shardTickets ?? 0), 0) : Number(ms.totalTickets))
      : shards.reduce((a, s) => a + Number(s.state?.shardTickets ?? 0), 0);
    const phase = rec.terminal ? 'DONE' : ms?.role === ROLE.M_OPEN ? 'OPEN' : ms?.role === ROLE.M_COLLECT ? 'CLOSING' : ms?.role === ROLE.M_SEALED ? 'SEALED' : 'SETTLING';
    return {
      cid: rec.cid,
      protocolId: KASWIN_V3_PROTOCOL_ID,
      profileId: v3Profile.id,
      terminal: rec.terminal,
      phase,
      subPhase: rec.terminal ?? phase.toLowerCase(),
      tickets: totalTickets,
      ticketsSold: totalTickets,
      ticketPrice: String(ms?.price ?? shards[0]?.state?.price ?? 100_000_000n),
      ticketCap: 1024 * 1024,
      updatedAt: rec.updatedAt,
      protocolData: {
        kaswinCid: rec.kaswinCid,
        roundId: String(rec.roundId),
        assetCid: ms?.assetCid ?? ZERO32,
        role: ms?.role ?? null,
        openedCount: ms?.openedCount ?? shards.length,
        cursor: ms?.cursor ?? 0,
        remainingCount: ms?.remainingCount ?? 0,
        closeDaa: String(ms?.closeDaa ?? 0n),
        creatorPk: ms?.creatorPk ?? null,
        winnerPk: ms?.winnerPk ?? shards.find(s => s.state?.winnerPk)?.state?.winnerPk ?? null,
        execReward: String(ms?.execReward ?? 50_000_000n),
        shardCids: ms?.shardCids ?? [...rec.shards.keys()],
      },
    };
  }

  // Start HTTP server hosting the built TN10 page + mock KCI
  let builtHtml = '';
  let builtWcJs = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
      res.end(builtHtml);
      return;
    }
    if (url.pathname === '/kaspire-wc.js') {
      res.writeHead(200, {'content-type': 'application/javascript; charset=utf-8'});
      res.end(builtWcJs);
      return;
    }
    if (url.pathname === '/idx/info') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        schema: 1,
        network: TN10_NETWORK_ID,
        genesisHash: TN10_GENESIS,
        profileId: LEGACY_KCI_TOP_PROFILE_ID,
        profiles: [
          {protocolId: 'rolling-v1', profileId: LEGACY_KCI_TOP_PROFILE_ID},
          {protocolId: KASWIN_V3_PROTOCOL_ID, name: 'KAS / KCC-20 (Kaswin v3)', profileId: v3Profile.id},
        ],
        readOnly: true,
        stale: false,
        roundsCount: kciRounds.size,
      }));
      return;
    }
    if (url.pathname === '/idx/rounds') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        schema: 1,
        network: TN10_NETWORK_ID,
        genesisHash: TN10_GENESIS,
        profileId: LEGACY_KCI_TOP_PROFILE_ID,
        rounds: [...kciRounds.values()].map(kciSummaryOf),
        nextCursor: null,
      }));
      return;
    }
    if (url.pathname === `/idx/covenants/${kaswinCid}`) {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        schema: 1,
        network: TN10_NETWORK_ID,
        genesisHash: TN10_GENESIS,
        covenant: {
          kind: 'factory',
          kaswinCid,
          factorySlots: [...factorySlots.values()],
        },
      }));
      return;
    }
    const rMatch = /^\/idx\/rounds\/([0-9a-f]{64})$/.exec(url.pathname);
    if (rMatch) {
      const rec = kciRounds.get(rMatch[1]);
      if (!rec) {
        res.writeHead(404, {'content-type': 'application/json'});
        res.end(JSON.stringify({detail: 'NOT_FOUND'}));
        return;
      }
      const shardsObj = {};
      for (const [scid, sh] of rec.shards.entries()) {
        shardsObj[scid] = {
          cid: scid,
          outpoint: sh.outpoint,
          value: sh.value,
          spk: sh.spk,
          redeemHex: sh.redeemHex,
          utxoDaa: sh.utxoDaa,
          terminal: sh.terminal,
          state: sh.state ? {...sh.state, roundId: String(sh.state.roundId), price: sh.state.price != null ? String(sh.state.price) : undefined, vaultAmount: sh.state.vaultAmount != null ? String(sh.state.vaultAmount) : undefined, execReward: sh.state.execReward != null ? String(sh.state.execReward) : undefined} : null,
        };
      }
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({
        schema: 1,
        network: TN10_NETWORK_ID,
        genesisHash: TN10_GENESIS,
        cid: rec.cid,
        summary: kciSummaryOf(rec),
        protocolData: kciSummaryOf(rec).protocolData,
        manager: rec.manager,
        shards: shardsObj,
        collectBatches: rec.collectBatches,
        receipts: rec.receipts,
        terminal: rec.terminal,
        head: rec.head,
      }));
      return;
    }
    const wMatch = /^\/idx\/wallets\/([0-9a-f]{64})\/activity$/.exec(url.pathname);
    if (wMatch) {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({schema: 1, network: TN10_NETWORK_ID, genesisHash: TN10_GENESIS, activities: []}));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  t.after(() => new Promise(r => server.close(() => r())));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  const built = await buildKaswin({
    mode: 'tn10',
    outDir: tmpDir,
    defaults: {
      tn10Node: `ws://127.0.0.1:${port}/mock-node`,
      tn10Indexer: `${origin}/idx`,
    },
  });
  builtHtml = built.html;
  builtWcJs = built.wcJs;

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({viewport: {width: 390, height: 844}, locale: 'zh-CN'});
  const page = await context.newPage();

  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  // Mock ordinary public TN10 node WebSocket (no PR #1152/#1164; closes on unknown RPCs)
  let unknownRpcCount = 0;
  const mockErrors = [];
  const rpcTrace = [];
  const fullTrace = [];
  await page.routeWebSocket('**/mock-node', ws => {
    ws.onMessage(raw => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch (e) {
        mockErrors.push(`ws parse: ${e}`);
        return;
      }
      const {id, method, params} = msg;
      rpcTrace.push(method);
      if (rpcTrace.length > 30) rpcTrace.shift();
      const ok = payload => ws.send(jsonText({id, method, params: payload}));
      const rpcErr = message => ws.send(jsonText({id, method, error: {message}}));
      try {
      if (method === 'getUtxosByCovenantIds' || method === 'getTransactionsByAcceptingBlock') {
        unknownRpcCount++;
        ws.close();
        return;
      }
      if (method === 'getServerInfo') {
        return ok({networkId: TN10_NETWORK_ID, isSynced: true, hasUtxoIndex: true, virtualDaaScore: String(tip().daa), serverVersion: '2.1.0'});
      }
      if (method === 'getBlockDagInfo') {
        return ok({network: TN10_NETWORK_ID, blockCount: String(chain.length), headerCount: String(chain.length), tipHashes: [tip().hash], virtualDaaScore: String(tip().daa), pruningPointHash: TN10_GENESIS});
      }
      if (method === 'getSinkBlueScore') {
        return ok({blueScore: String(tip().blue)});
      }
      if (method === 'getSink') {
        return ok({sink: tip().hash});
      }
      if (method === 'getFeeEstimate') {
        return ok({estimate: {priorityBucket: {feerate: 1, estimatedSeconds: 1}, normalBuckets: [{feerate: 1, estimatedSeconds: 1}], lowBuckets: [{feerate: 1, estimatedSeconds: 10}]}});
      }
      if (method === 'getUtxosByAddresses') {
        const entries = [];
        for (const a of (params?.addresses ?? [])) {
          const m = utxosByAddr.get(a);
          if (m) entries.push(...m.values());
        }
        return ok({entries});
      }
      if (method === 'getMempoolEntry') {
        return rpcErr(`Transaction ${params?.transactionId ?? ''} not found`);
      }
      if (method === 'getMempoolEntriesByAddresses') {
        return ok({entries: (params?.addresses ?? []).map(a => ({address: a, sending: [], receiving: []}))});
      }
      if (method === 'getBlock') {
        const h = String(params?.hash ?? '').toLowerCase();
        const b = blocksByHash.get(h);
        if (!b) return rpcErr('block not found');
        const txs = params?.includeTransactions
          ? [b.coinbaseTx, ...b.included.map(a => ({...a.rpcTx, verboseData: {transactionId: a.txid, hash: a.txid, blockHash: b.hash, computeMass: 1000}}))]
          : [];
        return ok({block: {header: b.header, verboseData: b.verboseData, transactions: txs}});
      }
      if (method === 'getVirtualChainFromBlock') {
        const start = blocksByHash.get(String(params?.startHash ?? '').toLowerCase());
        if (!start) return rpcErr('startHash not found');
        const added = chain.slice(start.index + 1);
        return ok({
          removedChainBlockHashes: [],
          addedChainBlockHashes: added.map(b => b.hash),
          acceptedTransactionIds: added.map(b => ({acceptingBlockHash: b.hash, acceptedTransactionIds: b.accepted.map(x => x.txid)})),
        });
      }
      if (method === 'getVirtualChainFromBlockV2') {
        const start = blocksByHash.get(String(params?.startHash ?? '').toLowerCase());
        if (!start) return rpcErr('startHash not found');
        // rusty-kaspa strips heads whose distance is <= minConfirmationCount;
        // zero disables trimming. Blue-score depth is independent of DAA depth.
        const minConfirmations = BigInt(params?.minConfirmationCount ?? 0);
        const added = chain.slice(start.index + 1).filter(b =>
          minConfirmations === 0n || tip().blue - b.blue > minConfirmations);
        fullTrace.push({start: start.hash, minConfirmations: String(minConfirmations), sinkBlue: String(tip().blue),
          sinkDaa: String(tip().daa), rows: added.map(b => ({hash: b.hash, daa: String(b.daa),
            txids: b.accepted.map(x => x.txid)})).filter(row => row.txids.length)});
        if (fullTrace.length > 20) fullTrace.shift();
        return ok({
          removedChainBlockHashes: [],
          addedChainBlockHashes: added.map(b => b.hash),
          chainBlockAcceptedTransactions: added.map(b => ({
            chainBlockHeader: b.header,
            acceptedTransactions: b.accepted.map(x => ({
              ...x.rpcTx,
              inputs: (x.rpcTx.inputs ?? []).map((inp, idx) => ({
                ...inp,
                verboseData: x.spentEntries[idx] ? {utxoEntry: x.spentEntries[idx].utxoEntry} : undefined,
              })),
              verboseData: {transactionId: x.txid, hash: x.txid, blockHash: b.hash, computeMass: 1000},
            })),
          })),
        });
      }
      if (method === 'getSeqCommitLaneProof') {
        const h = String(params?.blockHash ?? '').toLowerCase();
        const b = blocksByHash.get(h);
        if (!b?.laneProof) return rpcErr('seq proof not found');
        return ok(b.laneProof);
      }
      if (method === 'subscribe' || method === 'unsubscribe' || method === 'notifyVirtualChainChanged' || method === 'stopNotifyingVirtualChainChanged') {
        return ok({});
      }
      if (method === 'submitTransaction') {
        const {txid} = mineTx(params.transaction);
        return ok({transactionId: txid});
      }
      return rpcErr(`unsupported method ${method}`);
      } catch (err) {
        mockErrors.push(`${method}: ${err?.stack || err}`);
        rpcErr(`mock error in ${method}: ${err?.message || err}`);
      }
    });
  });

  // Helper: connect a memory wallet via real Wallet modal UI
  async function connectWallet(secretHex) {
    await page.click('#walletBtn');
    await page.waitForSelector('#modal[open]', {timeout: 10_000});
    const discBtn = page.locator('#modal [data-act="disconnect"]');
    if (await discBtn.count()) {
      await discBtn.click();
      await page.waitForFunction(() => !document.querySelector('#modal')?.open, {timeout: 10_000});
      await page.click('#walletBtn');
      await page.waitForSelector('#modal[open]', {timeout: 10_000});
    }
    const keyTab = page.locator('#modal [data-wtab="key"]');
    if (await keyTab.count()) await keyTab.click();
    await page.waitForSelector('#wKey', {timeout: 10_000});
    await page.fill('#wKey', secretHex);
    await page.click('#modal [data-act="connectWallet"]');
    await page.waitForFunction(() => !document.querySelector('#modal')?.open && document.querySelector('#walletBtn')?.classList.contains('on'), {timeout: 10_000});
  }

  // Helper: confirm transaction modal and wait for completion
  async function confirmTxModal({expectText = null, forbidText = null} = {}) {
    await page.waitForSelector('#modal[open] [data-act="send"]', {timeout: 15_000});
    const modalText = await page.locator('#modal').innerText();
    if (expectText) assert.match(modalText, expectText);
    if (forbidText) assert.doesNotMatch(modalText, forbidText);
    await page.click('#modal [data-act="send"]');
    await page.waitForFunction(() => !document.querySelector('#modal')?.open, {timeout: 25_000});
  }

  // Observe this transaction's actual candidate, then give it >=100 DAA and
  // blue-score depth and wait until the UI consumes its finalized receipt.
  async function waitForBuyFinalized(txid) {
    const prefix = txid.slice(0, 8);
    await page.waitForFunction(prefix => [...document.querySelectorAll('#view table tr')]
      .some(row => row.innerText.includes(prefix) && row.innerText.includes('确认中')), prefix, {timeout: 22_000});
    const accepting = chain.find(b => b.accepted.some(x => x.txid === txid));
    assert.ok(accepting, `missing mock accepting block for ${txid}`);
    for (let i = 0; i < 101; i++) appendBlock();
    await page.waitForFunction(prefix => {
      const row = [...document.querySelectorAll('#view table tr')].find(row => row.innerText.includes(prefix));
      // Finalized buys are normally omitted from this table and summarized in the map.
      return row ? row.innerText.includes('已接受') :
        !!document.querySelector('#view table') && document.querySelector('#view')?.innerText.includes('已确认购买交易');
    }, prefix, {timeout: 35_000});
    assert.ok(fullTrace.some(call => BigInt(call.sinkDaa) >= accepting.daa + 100n &&
      call.rows.some(row => row.hash === accepting.hash && row.txids.includes(txid))),
    `finalized buy ${txid} must have a fresh Full acceptance read at >=100 DAA`);
  }

  try {
  // 1. Open page, verify plaza loads finished rounds from multi-protocol KCI (legacy top-level profileId!) & Help modal
  await page.goto(`${origin}/`, {waitUntil: 'domcontentloaded'});
  await page.waitForSelector('.plaza-toolbar', {timeout: 15_000});
  assert.equal(await page.locator('.other-rounds-details').count(), 0, 'legacy rounds archive must not render');
  await page.waitForFunction(() => document.querySelector('[data-filter="done"] .c')?.textContent?.trim() === '2', {timeout: 15_000});
  await page.click('[data-filter="done"]');
  await page.waitForFunction(() => document.body.innerText.includes('空轮结束') && document.body.innerText.includes('#120') && document.body.innerText.includes('#99'), {timeout: 10_000});
  // Verify descending roundId order (#120 before #99 even though #99 has newer updatedAt)
  const doneOrder = await page.evaluate(() => [...document.querySelectorAll('.grid article.card')].map(el => el.innerText));
  assert.ok(doneOrder[0].includes('#120') && doneOrder[1].includes('#99'), `plaza must sort by roundId DESC: ${JSON.stringify(doneOrder)}`);

  // Verify entering round detail directly by roundId (via always-open Join input AND via URL #/round/<roundId>)
  await page.waitForSelector('#joinText', {state: 'visible', timeout: 5_000});
  await page.fill('#joinText', '99');
  await page.click('[data-act="join"]');
  await page.waitForSelector('.round-shell', {timeout: 15_000});
  assert.equal(await page.evaluate(() => location.hash), '#/round/99', 'joining by roundId 99 must use clean #/round/99 URL');
  await page.waitForFunction(() => document.body.innerText.includes('第 99 轮'), {timeout: 15_000});
  // Direct URL navigation by roundId (#/round/120)
  await page.evaluate(() => { location.hash = '#/round/120'; });
  await page.waitForFunction(() => document.body.innerText.includes('第 120 轮'), {timeout: 15_000});
  await page.click('[data-go2="explore"]');
  await page.waitForSelector('.plaza-toolbar', {timeout: 10_000});
  await page.click('[data-filter="live"]');

  // Open Help via footer button
  await page.click('#footHelpBtn');
  await page.waitForSelector('#modal[open]', {timeout: 10_000});
  const helpText = await page.locator('#modal').innerText();
  assert.match(helpText, /Kaswin v3/);
  assert.match(helpText, /2 TKAS/);
  assert.doesNotMatch(helpText, /3\.98|Rolling v1|kUSDT v2/);
  await page.click('#modal [data-act="closeModal"]');
  await page.waitForFunction(() => !document.querySelector('#modal')?.open, {timeout: 10_000});

  // 2. Connect creator wallet & inspect Create page
  await connectWallet(secCreator);
  await page.click('#menuBtn');
  await page.click('#menuDrawer [data-go="create"]');
  await page.waitForSelector('.create-shell', {timeout: 10_000});

  assert.equal(await page.locator('#cReg').count(), 0, 'v3 create page must NOT show registry checkbox');
  assert.equal(await page.locator('#cRegAddr').count(), 0, 'v3 create page must NOT show registry address input');
  assert.equal(await page.locator('[data-proto]').count(), 0, 'single v3 protocol should not show redundant protocol switcher');

  // Verify execReward in More options & custom 10m duration
  await page.click('.create-shell details[data-dkey="create-adv"] > summary');
  await page.waitForSelector('#cExecReward');
  await page.fill('#cExecReward', '0.5');
  await page.fill('#cPrice', '1');
  await page.click('[data-dur="custom"]');
  await page.waitForSelector('#cCustom');
  await page.fill('#cCustom', '10');

  await page.click('[data-act="create"]');
  await confirmTxModal({
    expectText: /通过工厂自动纳入广场，免 0\.2 TKAS 登记费/,
    forbidText: /不附带索引登记输出/,
  });

  // Should land on the newly created v3 round detail page showing unified roundId (#0) + shared kaswinCid
  await page.waitForSelector('.round-shell', {timeout: 15_000});
  const roundHashArg = await page.evaluate(() => location.hash.replace(/^#\/round\//, ''));
  const roundCid = /^[0-9]+$/.test(roundHashArg) ? v3RoundKey(kaswinCid, BigInt(roundHashArg)) : roundHashArg;
  assert.match(roundCid, /^[0-9a-f]{64}$/);
  await page.waitForSelector('#buySubmit', {timeout: 15_000});
  const heroHeaderText = await page.locator('.round-hero').innerText();
  assert.match(heroHeaderText, /第 0 轮/, 'round hero must show human-readable on-chain roundId #0 instead of synthetic hash');
  const techDetails = page.locator('details[data-dkey="round-tech"]');
  await techDetails.locator('summary').click();
  const techText = await techDetails.innerText();
  assert.match(techText, /统一合约 CID/, 'technical info must label unified kaswinCid');
  assert.ok(techText.includes(kaswinCid.slice(0, 12)), 'technical info must show unified kaswinCid');
  assert.match(techText, /轮次编号[\s\S]*#0/, 'technical info must show roundId #0');
  assert.doesNotMatch(techText, /完整 Profile|轮次索引键|累计网络费|数据来源/, 'simplified technical info must omit redundant internal rows');
  await techDetails.locator('summary').click();

  // 3. Test "高级选项" stays open across live 1s countdown & background refreshes!
  const buyAdv = page.locator('details[data-dkey="buy-adv"]');
  await buyAdv.locator('summary').click();
  assert.equal(await buyAdv.evaluate(el => el.open), true, 'buy-adv should open on click');
  for (let tick = 0; tick < 3; tick++) {
    appendBlock({daa: tip().daa + 10n});
    await page.waitForTimeout(900);
  }
  assert.equal(await buyAdv.evaluate(el => el.open), true, 'buy-adv MUST stay open across periodic re-renders');

  // 4. Advance past closeDaa while still in M_OPEN -> verify BUY stays enabled!
  const recCreated = kciRounds.get(roundCid);
  assert.ok(recCreated, `KCI round should be indexed after CREATE_ROUND (${roundCid})`);
  appendBlock({daa: BigInt(recCreated.managerState.closeDaa) + 50n});
  await page.waitForFunction(() => document.body.innerText.includes('已满足封盘条件'), {timeout: 22_000});
  assert.equal(await page.locator('#buySubmit').isDisabled(), false, 'BUY MUST remain enabled after closeDaa while still in M_OPEN');

  // Connect buyer1 and buy 2 tickets (opens shard #1)
  await connectWallet(secB1);
  await page.fill('#qty', '2');
  await page.click('#buySubmit');
  await confirmTxModal({expectText: /暂锁 2 TKAS 可退押金/});
  await page.waitForFunction(() => document.body.innerText.includes('2 张'), {timeout: 15_000});
  // Finalize the actual first-buy candidate before opening the wallet dialog.
  const firstBuyTxid = recCreated.receipts.at(-1).txid;
  await waitForBuyFinalized(firstBuyTxid);

  // Connect buyer2: open shard #2 with 1 ticket via Advanced channel selector
  await connectWallet(secB2);
  const buyAdv2 = page.locator('details[data-dkey="buy-adv"]');
  if (!(await buyAdv2.evaluate(el => el.open))) await buyAdv2.locator('summary').click();
  await page.selectOption('#buyShardSelect', 'new');
  await page.fill('#qty', '1');
  await page.click('#buySubmit');
  await confirmTxModal({expectText: /暂锁 2 TKAS 可退押金/});
  await page.waitForFunction(() => /已售票数\s*3 张/.test(document.body.innerText), {timeout: 15_000});

  // Buy 1 more ticket on existing channel (total 4 tickets across 2 shards)
  await page.selectOption('#buyShardSelect', 'auto');
  await page.fill('#qty', '1');
  await page.click('#buySubmit');
  await confirmTxModal({expectText: /免 2 TKAS 分片押金/});
  await page.waitForFunction(() => document.body.innerText.includes('4 张'), {timeout: 15_000});

  // 5. Close (START_COLLECT -> COLLECT_BATCH) -> M_SEALED
  await page.getByText('结束售票（第 1/2 步：锁定分片）', {exact:true}).waitFor({timeout:15_000});
  assert.match(await page.locator('[data-act="CLOSE"]').innerText(), /锁定分片（1\/2）/);
  await page.click('[data-act="CLOSE"]');
  await confirmTxModal({expectText: /开始封盘/});
  await page.getByText('已锁定分片，待汇总封盘（已汇总 0/2 片）', {exact:true}).waitFor({timeout:15_000});
  assert.equal((await page.locator('.round-hero .badge').first().innerText()).trim(), '封盘汇总');
  await page.getByText('汇总封盘（第 2/2 步：冻结分片）', {exact:true}).waitFor({timeout:15_000});
  assert.match(await page.locator('[data-act="CLOSE"]').innerText(), /汇总封盘（2\/2）/);
  await page.click('[data-act="CLOSE"]');
  await confirmTxModal({expectText: /封盘汇总/});
  await page.waitForFunction(() => document.querySelector('.round-hero .badge')?.textContent?.trim() === '待开奖', {timeout: 15_000});

  // Check pixel map while M_SEALED: compact frozen shard must NOT falsely claim "已完成派奖并被合约回收" or show "张 张"
  await page.click('[data-dtab="map"]');
  await page.waitForSelector('.shard-wall .shard-card', {timeout: 5_000});
  await page.locator('.shard-card').first().click();
  await page.waitForSelector('.shard-detail', {timeout: 5_000});
  const sealedShardText = await page.locator('.shard-detail').innerText();
  assert.doesNotMatch(sealedShardText, /已完成派奖|已被合约回收|张 张/, `M_SEALED frozen shard must not claim paid/reclaimed or duplicate 张: ${sealedShardText}`);
  await page.click('[data-dtab="rules"]');

  // Advance selected chain to PASS-A first-crossing target (sealedDaa + 100) + 105 confirmations!
  const recSealed = kciRounds.get(roundCid);
  assert.equal(recSealed.managerState.role, ROLE.M_SEALED);
  const sealedDaa = BigInt(recSealed.manager.utxoDaa);
  const boundaryDaa = sealedDaa + 100n;
  appendBlock({daa: boundaryDaa - 1n}); // direct parent P with DAA < boundary
  const targetBlk = appendBlock({daa: boundaryDaa}); // target T with DAA >= boundary
  for (let i = 1; i <= 105; i++) {
    appendBlock({daa: boundaryDaa + BigInt(i)});
  }

  // Wait for DRAW button ready and click DRAW
  await page.waitForSelector('[data-act="DRAW"]:not([disabled])', {timeout: 20_000});
  await page.click('[data-act="DRAW"]');
  await confirmTxModal({expectText: /开奖/});
  await page.waitForSelector('details[data-dkey="draw-verify"]', {timeout: 20_000});

  // 6. Verify "开奖验真" renders green OK banner, big-endian 0x prefix, NO empty seed/digest, and valid Python script!
  const verifyBox = page.locator('details[data-dkey="draw-verify"]');
  await verifyBox.locator('summary').click();
  await verifyBox.locator('.notice.ok').waitFor({state: 'visible', timeout: 10_000});
  const verifyText = await verifyBox.innerText();
  assert.match(verifyText, /本地独立复算通过（目标块哈希前 7 字节大端序）/);
  assert.doesNotMatch(verifyText, /本地复算与链上开奖记录不一致|随机种子 seed|抽样摘要 digest/);
  assert.ok(verifyText.includes(`0x${targetBlk.hash.slice(0, 14)}`), 'must display big-endian 7-byte hex prefix');
  const pyScript = await verifyBox.locator('.btnrow button[data-copy]').getAttribute('data-copy');
  assert.ok(pyScript && pyScript.includes('int(target_block_hash[:14], 16)'), 'Python verify script must use big-endian 7-byte prefix');

  // 7. Unified M_SETTLE right after DRAW (no intermediate DISPATCH_BATCH!) — test winner vs non-winner + 12h window!
  const recPayout = kciRounds.get(roundCid);
  const winnerPk = recPayout.managerState.winnerPk;
  const winnerSec = secretByKey.get(winnerPk);
  const loserSec = winnerPk === wB1.key ? secB2 : secB1;
  assert.ok(winnerSec && loserSec);

  // 7a. Winner wallet: ONLY PAYOUT_SELF (combined 1-click batch with total prize), NEVER PAYOUT_EXECUTOR
  await connectWallet(winnerSec);
  await page.waitForSelector('[data-proto-act="PAYOUT_SELF"]', {timeout: 15_000});
  assert.equal(await page.locator('[data-proto-act="PAYOUT_SELF"]').count(), 1, 'winner should see 1 unified batch self-payout button');
  assert.equal(await page.locator('[data-proto-act="PAYOUT_EXECUTOR"]').count(), 0, 'winner MUST NOT see PAYOUT_EXECUTOR');
  const heroTextWinner = await page.locator('.act-hero').innerText();
  assert.match(heroTextWinner, /领取全额奖金（4 TKAS）/);
  assert.doesNotMatch(heroTextWinner, /帮忙派发/);

  // 7b. Non-winner wallet within 12h exclusive window: NEITHER button, wait notice shown
  await connectWallet(loserSec);
  await page.waitForFunction(() => document.body.innerText.includes('12 小时专属自领期'), {timeout: 15_000});
  assert.equal(await page.locator('[data-proto-act="PAYOUT_SELF"]').count(), 0, 'non-winner MUST NOT see PAYOUT_SELF');
  assert.equal(await page.locator('[data-proto-act="PAYOUT_EXECUTOR"]').count(), 0, 'non-winner MUST NOT see PAYOUT_EXECUTOR during 12h window');

  // 7c. Non-winner wallet AFTER 12h exclusive window (+432,000 DAA): ONLY PAYOUT_EXECUTOR, NEVER PAYOUT_SELF
  appendBlock({daa: tip().daa + SELF_CLAIM_WINDOW_DAA + 100n});
  await page.waitForSelector('[data-proto-act="PAYOUT_EXECUTOR"]', {timeout: 22_000});
  assert.equal(await page.locator('[data-proto-act="PAYOUT_SELF"]').count(), 0, 'non-winner MUST NOT see PAYOUT_SELF after 12h');
  assert.equal(await page.locator('[data-proto-act="PAYOUT_EXECUTOR"]').count(), 1, 'non-winner should see 1 unified PAYOUT_EXECUTOR button after 12h');

  // 7d. Switch back to winner and claim all 2 shards in 1 single tx -> destroys Manager -> PAID terminal!
  await connectWallet(winnerSec);
  await page.waitForSelector('[data-proto-act="PAYOUT_SELF"]', {timeout: 15_000});
  await page.locator('[data-proto-act="PAYOUT_SELF"]').first().click();
  await confirmTxModal({expectText: /赢家自推派奖/});
  await page.waitForFunction(() => document.querySelector('.round-hero .badge')?.textContent?.trim() === '已派奖', {timeout: 15_000});

  // 8. Check Pixel map tab, Mine page, and English switch (0 Chinese leftovers)
  await page.click('[data-dtab="map"]');
  await page.waitForSelector('.shard-wall', {timeout: 5_000});
  await page.locator('.shard-card').first().click();
  await page.waitForSelector('.shard-detail .cell', {timeout: 5_000});

  await page.click('#menuBtn');
  await page.click('#menuDrawer [data-go="mine"]');
  await page.waitForSelector('.cols', {timeout: 5_000});

  // Switch to English via Settings modal and verify Create view has zero Chinese characters
  await page.click('#menuBtn');
  await page.click('#menuSettingsBtn');
  await page.waitForSelector('#modal[open] #languageBtn', {timeout: 10_000});
  await page.click('#languageBtn');
  await page.waitForFunction(() => document.documentElement.lang === 'en', {timeout: 5_000});
  await page.click('#modal [data-act="closeModal"]');
  await page.waitForFunction(() => !document.querySelector('#modal')?.open, {timeout: 5_000});
  await page.click('#menuBtn');
  await page.click('#menuDrawer [data-go="create"]');
  await page.waitForSelector('.create-shell', {timeout: 5_000});
  const enCreateText = await page.locator('#view').innerText();
  assert.doesNotMatch(enCreateText, /[\u4e00-\u9fff]/, `Chinese leftover in EN create view: ${enCreateText}`);

  assert.equal(unknownRpcCount, 0, 'must never send PR #1152/#1164 unknown RPCs to public node when KCI is connected');
  assert.deepEqual(mockErrors, [], `unexpected mock errors: ${mockErrors.join(' | ')}`);
  assert.deepEqual(pageErrors, [], `unexpected pageerror: ${pageErrors.join(' | ')}`);
  assert.deepEqual(consoleErrors, [], `unexpected console.error: ${consoleErrors.join(' | ')}`);
  } catch (err) {
    const snap = await page.evaluate(() => ({
      url: location.href,
      modalOpen: !!document.querySelector('#modal')?.open,
      modalText: document.querySelector('#modal')?.innerText?.slice(0, 600) ?? '',
      toasts: [...document.querySelectorAll('.toast')].map(el => el.textContent),
      viewText: document.querySelector('#view')?.innerText?.slice(0, 1200) ?? '',
    })).catch(e => ({evalErr: String(e)}));
    console.error('[E2E DIAGNOSTIC]', JSON.stringify({
      snap,
      kciRounds: kciRounds.size,
      rpcTrace: rpcTrace.slice(-20),
      fullTrace,
      mockErrors,
      pageErrors,
      consoleErrors,
    }, null, 2));
    throw err;
  }
});
