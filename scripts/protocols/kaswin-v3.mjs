/** Kaswin v3 (Unified 11-template M_SETTLE DAG, KAS + KCC-20, 1024 parallel shards, Indexer-Free PR #1164 Discovery)
 * ProtocolAdapter implementation. Pure ESM — runs in both Node.js and browser bundles. */
import {blake2b256, check, convergeFee, hex, massOf, p2sh, referenceTxId, scriptNumber, scriptPushes, unhex} from '../core.mjs';
import {verifyOrdinarySignatures} from '../wallet/wallet.mjs';
import {acceptedAt, acceptedAtFast, commonUtxos, commonUtxosByAddresses, fastSearchAccepted, getAssetUtxos, inputsState, matchesDraft, mempoolEntry, REORG_RECHECK_DAA, sameInput, searchAccepted, verifyInputsLive} from '../chain/chain.mjs';
import {jsonText} from '../chain/json.mjs';
import {parseSpk, txToRpc} from '../chain/nodes.mjs';
import {sha256Hex} from '../contract/protocol.mjs';
import {wireDigestOf, mempoolSpentOutpoints} from '../round/network.mjs';
import {acquirePassAProof} from '../round/draw-proof.mjs';
import {assertFreshDrawConfirmation, confirmDrawTargetWithRetry, drawTargetFromOpening} from '../round/draw-confirmations.mjs';
import {spkToAddress} from '../wallet/address.mjs';
import {formatAssetAmount, kasAsset} from './registry.mjs';
import {discoverOwnerKcc20Utxos, selectKcc20Cells} from './kcc20-core.mjs';
import {parallelShardBuyReceipt, parallelShardRefundReceipt, parallelShardRefundReceipts} from './receipts.mjs';
import {
  COLLECT_BASE_RESERVE,
  COLLECT_PER_BUY_RESERVE,
  DECISION,
  DRAW_DELAY_DAA,
  FACTORY_SLOTS,
  FACTORY_STRIDE,
  FEE_CAP,
  KASWIN_V3_PROTOCOL_ID,
  KASWIN_V3_VERSION,
  KCC20_CHANGE_CARRIER,
  KCC20_OWNER_SCHEME,
  MANAGER_DEPOSIT,
  MAX_BATCH,
  MAX_DURATION_DAA,
  MAX_RECORDS_PER_SHARD,
  MAX_SHARDS,
  MIN_DRAW_TICKETS,
  PRICE_MAX_KAS,
  PRICE_MAX_KCC20,
  PRICE_MIN_KAS,
  PRICE_MIN_KCC20,
  ROLE,
  SELF_CLAIM_WINDOW_DAA,
  SHARD_KAS_DEPOSIT,
  SHARD_KCC20_TOTAL_DEPOSIT,
  SHARD_LEDGER_DEPOSIT,
  SHARD_VAULT_DEPOSIT,
  TOKEN_AMOUNT_LIMIT,
  WINNER_CARRIER_MIN,
  ZERO32,
  collectReserveForRecords,
  isKasAssetCid,
} from './kaswin-v3/constants.mjs';
import {decodeBatchRaw, decodeShardOpenState, kcc20RedeemAndSpk} from './kaswin-v3/codec.mjs';
import {redeemForState, verifyKaswinV3Redeem} from './kaswin-v3/profile.mjs';
import {kaswinV3DrawSample, resolveKaswinV3DrawWinner, verifyKaswinV3DrawReceipt} from './kaswin-v3/draw.mjs';
import {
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
  prepareBatchWithStepDown,
} from './kaswin-v3/tx.mjs';
import {
  discoverKaswinV3Root,
  discoverKaswinV3RoundShards,
  fetchCreatingTransaction,
  getUtxosByCovenantIdsPaged,
  recoverCollectBatchPreimages,
  recoverKaswinV3RoundHistory,
} from './kaswin-v3/discovery.mjs';
import {
  discoverOwnerKcc20UtxosFromNode,
  resolveKcc20Metadata,
} from './kaswin-v3/kcc20.mjs';
import {
  MAX_ACTIVE_OPEN_SHARDS,
  availableKaswinV3Actions,
  describeKaswinV3Round,
  emptyKaswinV3Round,
  kaswinV3InteractiveModel,
  kaswinV3RoundFromText,
  kaswinV3RoundSummary,
  kaswinV3RoundToText,
  kaswinV3ShardCatalog,
  kaswinV3UiActions,
  kaswinV3WatchTargets,
  recommendCollectBatchSize,
  recommendDispatchBatchSize,
  resolveV3Asset,
  v3RoundKey,
  validateKaswinV3Round,
} from './kaswin-v3/round.mjs';

export {kaswinV3DrawSample, resolveKaswinV3DrawWinner, verifyKaswinV3DrawReceipt, v3RoundKey};

const HASH64 = /^[0-9a-f]{64}$/;
const DEFAULT_KAS_EXEC_REWARD = 50_000_000n; // 0.5 KAS after 12h self-claim window
const DEFAULT_KCC20_EXEC_REWARD = 500_000n; // 0.5 token (at 6 decimals) after 12h self-claim window
const covenantRpcSupport = new WeakMap();

/** Decide whether it is safe to send PR #1152/#1164 RPCs (`getUtxosByCovenantIds` / `getTransactionsByAcceptingBlock`).
 *  Public rusty-kaspa nodes without those PRs close the WebSocket on unknown RPC methods, so when an indexer is
 *  connected (or once a node failed the probe) we skip blind probing and use KCI + standard `getUtxosByAddresses`. */
function shouldTryCovenantRpc(rpc, indexer = null) {
  if (!rpc || typeof rpc.call !== 'function') return false;
  if (rpc.supportsCovenantRpc === false) return false;
  const cached = covenantRpcSupport.get(rpc);
  if (cached === false) return false;
  if (rpc.supportsCovenantRpc === true || cached === true) return true;
  return !indexer;
}

function normPk(pk) {
  return typeof pk === 'string' && HASH64.test(pk.toLowerCase()) && pk.toLowerCase() !== ZERO32 ? pk.toLowerCase() : null;
}

function restBaseOf(net) {
  const b = net?.rest ? String(net.rest).trim().replace(/\/+$/, '') : '';
  return b || null;
}

async function fetchAcceptingBlockViaRest(txid, net, fetcher = globalThis.fetch) {
  const base = restBaseOf(net);
  if (!base || !HASH64.test(String(txid ?? '').toLowerCase()) || typeof fetcher !== 'function') return null;
  try {
    const res = await fetcher(`${base}/transactions/${encodeURIComponent(txid.toLowerCase())}?inputs=false&outputs=false`, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const j = await res.json();
    const ab = String(j?.accepting_block_hash ?? '').toLowerCase();
    return HASH64.test(ab) ? ab : null;
  } catch {
    return null;
  }
}

async function fetchAcceptingBlock({txid, utxoDaa = 0n, rpc = null, indexer = null, net = null, fetcher = globalThis.fetch}) {
  const id = String(txid ?? '').toLowerCase();
  if (!HASH64.test(id)) return null;
  if (rpc?.supportsTxByAccepting !== false && shouldTryCovenantRpc(rpc, indexer) && BigInt(utxoDaa ?? 0n) > 0n) {
    try {
      const res = await rpc.call('getTransactionsByAcceptingBlock', {
        acceptingBlock: {daaScore: Number(utxoDaa)},
        transactionIds: [id],
      });
      covenantRpcSupport.set(rpc, true);
      const list = Array.isArray(res?.transactions) ? res.transactions : (res?.transaction ? [res.transaction] : []);
      const hit = list.find(t => String(t?.verboseData?.transactionId ?? t?.verboseData?.hash ?? t?.transactionId ?? '').toLowerCase() === id) ?? list[0] ?? null;
      const ab = String(res?.acceptingBlockHash ?? res?.blockHash ?? hit?.verboseData?.blockHash ?? hit?.acceptingBlockHash ?? '').toLowerCase();
      if (HASH64.test(ab)) return ab;
    } catch {
      covenantRpcSupport.set(rpc, false);
    }
  }
  return fetchAcceptingBlockViaRest(id, net, fetcher);
}

async function fetchTxById({txid, utxoDaa = 0n, rpc, indexer = null, net, fetcher = globalThis.fetch}) {
  const id = String(txid ?? '').toLowerCase();
  check(HASH64.test(id), 'KASWIN_V3_TXID');
  const fetched = await fetchCreatingTransaction({
    utxo: {outpoint: {transactionId: id, index: 0}, daa: utxoDaa, utxoDaa},
    rpc,
    restBase: restBaseOf(net),
    fetcher,
    allowNodeTxRpc: shouldTryCovenantRpc(rpc, indexer) && rpc?.supportsTxByAccepting !== false,
  });
  return fetched.tx;
}

/** Walk backward along manager input[0] from M_SEALED tx to collect the `batchCount` COLLECT_BATCH txs (no indexer). */
async function fetchCollectBatchTxsForSealed({sealedTxid, sealedDaa = 0n, batchCount, knownDaaByTxid = null, rpc, indexer = null, net, fetcher = globalThis.fetch}) {
  const count = Number(batchCount);
  check(Number.isInteger(count) && count >= 1 && count <= MAX_SHARDS, 'KASWIN_V3_BATCH_COUNT');
  const reversed = [];
  let curTxid = String(sealedTxid ?? '').toLowerCase();
  let curDaa = BigInt(sealedDaa ?? 0n);
  for (let hop = 0; hop < count; hop++) {
    check(HASH64.test(curTxid), 'KASWIN_V3_COLLECT_CHAIN_BROKEN');
    if (curDaa === 0n && knownDaaByTxid instanceof Map && knownDaaByTxid.has(curTxid)) {
      curDaa = BigInt(knownDaaByTxid.get(curTxid));
    }
    const tx = await fetchTxById({txid: curTxid, utxoDaa: curDaa, rpc, indexer, net, fetcher});
    reversed.push(tx);
    const prev = tx.inputs?.[0]?.previousOutpoint?.transactionId;
    curTxid = typeof prev === 'string' ? prev.toLowerCase() : '';
    curDaa = 0n;
  }
  return reversed.reverse();
}

function shardEntryFromDiscovered(shardCid, s, prev = null) {
  const st = s.state;
  const stRecs = Array.isArray(st?.records) && st.records.length > 0 ? st.records : null;
  const records = stRecs ?? (prev?.records?.length ? prev.records : (prev?.frozenRecords?.length ? prev.frozenRecords : null));
  const frozenRecords = st?.role === ROLE.S_OPEN && stRecs
    ? stRecs
    : (prev?.frozenRecords?.length ? prev.frozenRecords : (prev?.records?.length ? prev.records : null));
  return {
    shardCid,
    role: st?.role ?? prev?.role ?? ROLE.S_OPEN,
    state: st ?? prev?.state ?? null,
    redeem: s.redeem ?? prev?.redeem ?? null,
    spk: s.scriptPubKey ?? s.utxo?.spk ?? prev?.spk ?? null,
    outpoint: s.utxo?.outpoint ?? prev?.outpoint ?? null,
    value: s.utxo?.value != null ? BigInt(s.utxo.value) : (prev?.value ?? SHARD_KAS_DEPOSIT),
    daaScore: s.utxo?.daa != null ? BigInt(s.utxo.daa) : (prev?.daaScore ?? 0n),
    utxoDaa: s.utxo?.daa != null ? BigInt(s.utxo.daa) : (prev?.utxoDaa ?? 0n),
    tickets: Number(st?.shardTickets ?? st?.tickets ?? prev?.tickets ?? 0),
    recordCount: Number(st?.recordCount || records?.length || prev?.recordCount || 0),
    records,
    frozenRecords,
    claimedMask: Number(st?.claimedMask ?? prev?.claimedMask ?? 0),
    firstBuyerPk: st?.firstBuyerPk ?? prev?.firstBuyerPk ?? null,
    winnerPk: normPk(st?.winnerPk ?? prev?.winnerPk ?? null),
    vaultAmount: st?.vaultAmount != null ? BigInt(st.vaultAmount) : (prev?.vaultAmount ?? 0n),
    execReward: st?.execReward != null ? BigInt(st.execReward) : (prev?.execReward ?? 0n),
    vaultUtxo: s.vaultUtxo ?? prev?.vaultUtxo ?? null,
    terminal: false,
  };
}

function hasPositiveFee(v) {
  if (v == null || v === '') return false;
  try { return BigInt(String(v)) > 0n; } catch { return false; }
}

function mergeReceipts(existing = [], added = [], {pendingTxids = null, excludeTxid = null} = {}) {
  const byKey = new Map();
  const put = (r, isExternal) => {
    if (!r || typeof r.txid !== 'string' || !HASH64.test(r.txid)) return;
    if (isExternal && excludeTxid && r.txid === excludeTxid) return;
    const key = `${r.txid}:${r.action}:${r.shardCid ?? ''}:${r.recIdx ?? ''}`;
    const prev = byKey.get(key);
    const isPending = !!(pendingTxids && pendingTxids.has(r.txid));
    if (isPending) {
      const merged = prev ? {...r, ...prev} : {...r};
      if (!hasPositiveFee(merged.feeSompi) && hasPositiveFee(r.feeSompi)) merged.feeSompi = String(r.feeSompi);
      merged.finalized = false;
      merged.candidate = true;
      merged.accepted = false;
      byKey.set(key, merged);
      return;
    }
    if (!prev) {
      byKey.set(key, r);
      return;
    }
    const feeSompi = hasPositiveFee(prev.feeSompi)
      ? String(prev.feeSompi)
      : (hasPositiveFee(r.feeSompi) ? String(r.feeSompi) : (prev.feeSompi ?? r.feeSompi ?? null));
    const acceptingBlock = prev.acceptingBlock ?? r.acceptingBlock;
    const acceptingDaa = prev.acceptingDaa ?? r.acceptingDaa;
    byKey.set(key, {
      ...prev,
      ...r,
      feeSompi,
      ...(acceptingBlock ? {acceptingBlock} : {}),
      ...(acceptingDaa ? {acceptingDaa} : {}),
      finalized: prev.finalized === true || r.finalized === true,
    });
  };
  for (const r of existing) put(r, false);
  for (const r of added) put(r, true);
  return [...byKey.values()];
}

const TRANSIENT_ACCEPTANCE_CODES = new Set(['NOT_CHAIN', 'REORG', 'CURSOR_REORG', 'NOT_ACCEPTED', 'SINK_BEHIND', 'RPC_TIMEOUT', 'READ_VIEW_CHANGED']);
const TRANSIENT_RECHECK_CODES = new Set(['RPC_TIMEOUT', 'SINK_BEHIND', 'READ_VIEW_CHANGED']);
const RECHECK_LIMBO_MS = 180_000;
const errCodeOf = e => e?.code ?? e?.safeCode ?? e?.message;

async function v3ChainCursor(rpc, hash = null, depth = 0) {
  let at = hash ?? (await rpc.call('getSink')).sink;
  let lastGood = null;
  for (let n = 0; n < 512; n++) {
    let b;
    try {
      b = (await rpc.call('getBlock', {hash: at, includeTransactions: false})).block;
    } catch (e) {
      if (lastGood && depth > 0) return lastGood;
      throw e;
    }
    check(b?.header?.hash === at, 'CURSOR_BLOCK');
    if (b.verboseData?.isChainBlock === true) {
      lastGood = at;
      if (depth-- <= 0) return at;
    }
    const parent = b.verboseData?.selectedParentHash;
    if (!parent || parent === ZERO32) {
      if (lastGood) return lastGood;
      throw new Error('CURSOR_RECOVERY_BOUND');
    }
    unhex(parent, 32);
    at = parent;
  }
  if (lastGood && depth > 0) return lastGood;
  throw new Error('CURSOR_RECOVERY_BOUND');
}

async function searchV3Accepted(rpc, txid, cursor) {
  try {
    return await fastSearchAccepted(rpc, txid, cursor, {pages: 4});
  } catch (e) {
    if (errCodeOf(e) === 'CURSOR_REORG') {
      return fastSearchAccepted(rpc, txid, await v3ChainCursor(rpc, cursor, 0), {pages: 4});
    }
    try {
      return await searchAccepted(rpc, txid, cursor, {pages: 4});
    } catch (e2) {
      if (errCodeOf(e2) !== 'CURSOR_REORG') throw e2;
      return searchAccepted(rpc, txid, await v3ChainCursor(rpc, cursor, 0), {pages: 4});
    }
  }
}

async function someV3InputLive(rpc, intent) {
  const probe = (intent.draft?.inputUtxos ?? []).map(u => ({...u, daa: u.utxoDaa ?? u.daa ?? 0n}));
  if (!probe.length) return false;
  const states = await inputsState(rpc, probe);
  return states.some(({utxo: u}, n) => u && sameInput(u, probe[n], {allowDaaDrift: true}));
}

async function readCurrentDaa(rpc) {
  if (typeof rpc.currentDaa === 'function') return BigInt(await rpc.currentDaa());
  const info = await rpc.call('getBlockDagInfo');
  return BigInt(info.virtualDaaScore);
}

function parseIndexerSpk(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return parseSpk(raw); } catch { return null; }
  }
  if (typeof raw === 'object') {
    const script = String(raw.scriptPublicKey ?? raw.script ?? '').toLowerCase();
    const version = Number(raw.version ?? 0);
    if (script.length > 0 && Number.isInteger(version) && version >= 0) return {version, script};
  }
  return null;
}

function normalizeIndexerReceipt(rc) {
  if (!rc || typeof rc !== 'object') return null;
  const txid = String(rc.txid ?? '').toLowerCase();
  const action = String(rc.action ?? '');
  if (!HASH64.test(txid) || !action) return null;
  const out = {
    action,
    txid,
    feeSompi: hasPositiveFee(rc.feeSompi) ? String(rc.feeSompi) : null,
    finalized: rc.finalized !== false,
  };
  if (typeof rc.shardCid === 'string' && HASH64.test(rc.shardCid.toLowerCase())) out.shardCid = rc.shardCid.toLowerCase();
  if (Number.isInteger(rc.recordIndex) && rc.recordIndex >= 0) out.recordIndex = rc.recordIndex;
  if (Number.isInteger(rc.recIdx) && rc.recIdx >= 0) out.recIdx = rc.recIdx;
  const abRaw = rc.acceptingBlock ?? rc.accepting;
  if (typeof abRaw === 'string' && HASH64.test(abRaw.toLowerCase())) out.acceptingBlock = abRaw.toLowerCase();
  if (rc.acceptingDaa != null && /^[0-9]+$/.test(String(rc.acceptingDaa))) out.acceptingDaa = String(rc.acceptingDaa);
  return out;
}

/** Read-only display fallback for post-draw rounds (M_DISPATCH / S_PAYOUT / PAID) whose M_SEALED.batchMeta is gone.
 *  Strictly validates canonical S_OPEN decoding and roundId ownership; NEVER used for DRAW proof construction. */
function parseDisplayCollectBatches(rawList, expectedRoundId) {
  if (!Array.isArray(rawList) || !rawList.length || expectedRoundId == null) return [];
  const rid = BigInt(expectedRoundId);
  const sorted = [...rawList]
    .filter(b => b && Array.isArray(b.sOpenStatesHex) && b.sOpenStatesHex.length > 0)
    .sort((a, b) => Number(a.batchIndex ?? 0) - Number(b.batchIndex ?? 0));
  const out = [];
  for (let idx = 0; idx < sorted.length; idx++) {
    const item = sorted[idx];
    if (item.batchIndex != null && Number(item.batchIndex) !== idx) return [];
    const sOpenStatesHex = [];
    for (const h of item.sOpenStatesHex) {
      if (typeof h !== 'string' || h.length < 304) return [];
      try {
        const st = decodeShardOpenState(unhex(h));
        if (BigInt(st.roundId) !== rid) return [];
        sOpenStatesHex.push(h.toLowerCase());
      } catch {
        return [];
      }
    }
    out.push({
      batchIndex: idx,
      k: sOpenStatesHex.length,
      batchRawHex: typeof item.batchRawHex === 'string' ? item.batchRawHex.toLowerCase() : '',
      sOpenStatesHex,
    });
  }
  return out;
}

/** Parse and cryptographically verify KCI `collectBatches` against `M_SEALED.batchMeta[]` (zero trust):
 *  requires non-empty `batchMeta`, verifies every `batchHash`, `cumTickets`, `batchRaw` entries,
 *  and every `sOpenStates[j]` against `entries[j].ledgerHash` + canonical `decodeShardOpenState`. */
function parseAndVerifyCollectBatches(rawList, batchMeta) {
  if (!Array.isArray(batchMeta) || !batchMeta.length) return [];
  if (!Array.isArray(rawList) || rawList.length !== batchMeta.length) return [];
  const sorted = [...rawList]
    .filter(b => b && typeof b.batchRawHex === 'string' && Array.isArray(b.sOpenStatesHex))
    .sort((a, b) => Number(a.batchIndex ?? 0) - Number(b.batchIndex ?? 0));
  if (sorted.length !== batchMeta.length) return [];
  const out = [];
  for (let idx = 0; idx < sorted.length; idx++) {
    const item = sorted[idx];
    if (item.batchIndex != null && Number(item.batchIndex) !== idx) return [];
    try {
      const batchRaw = unhex(item.batchRawHex);
      if (hex(blake2b256(batchRaw)) !== batchMeta[idx].batchHash) return [];
      const entries = decodeBatchRaw(batchRaw);
      if (entries.length < 1 || entries.length > MAX_BATCH) return [];
      if (entries[entries.length - 1].cumTickets !== BigInt(batchMeta[idx].cumTickets)) return [];
      if (item.sOpenStatesHex.length !== entries.length) return [];
      const sOpenStates = [];
      for (let j = 0; j < entries.length; j++) {
        const sBytes = unhex(item.sOpenStatesHex[j]);
        if (sBytes.length < 152 || hex(blake2b256(sBytes)) !== entries[j].ledgerHash) return [];
        const decoded = decodeShardOpenState(sBytes);
        const prevCum = j === 0 ? (idx === 0 ? 0n : BigInt(batchMeta[idx - 1].cumTickets)) : entries[j - 1].cumTickets;
        if (BigInt(decoded.shardTickets) !== entries[j].cumTickets - prevCum) return [];
        sOpenStates.push(sBytes);
      }
      out.push({
        batchIndex: idx,
        txid: typeof item.txid === 'string' ? item.txid.toLowerCase() : null,
        acceptingBlock: typeof item.acceptingBlock === 'string' ? item.acceptingBlock.toLowerCase() : null,
        acceptingDaa: item.acceptingDaa != null ? String(item.acceptingDaa) : null,
        batchRawHex: hex(batchRaw),
        sOpenStatesHex: sOpenStates.map(s => hex(s)),
        batchRaw,
        sOpenStates,
      });
    } catch {
      return [];
    }
  }
  return out;
}

function serializeCollectBatches(batches = []) {
  return (batches ?? []).map((b, idx) => ({
    batchIndex: Number(b.batchIndex ?? idx),
    ...(b.txid ? {txid: b.txid} : {}),
    ...(b.acceptingBlock ? {acceptingBlock: b.acceptingBlock} : {}),
    ...(b.acceptingDaa ? {acceptingDaa: b.acceptingDaa} : {}),
    batchRawHex: b.batchRawHex ?? (b.batchRaw instanceof Uint8Array ? hex(b.batchRaw) : ''),
    sOpenStatesHex: Array.isArray(b.sOpenStatesHex)
      ? b.sOpenStatesHex
      : (Array.isArray(b.sOpenStates) ? b.sOpenStates.map(s => (s instanceof Uint8Array ? hex(s) : String(s))) : []),
  })).filter(b => b.batchRawHex.length > 0 && b.sOpenStatesHex.length > 0);
}

function parseIndexerManagerCandidate(m, kCid, profile, expectedTargetCid = null) {
  if (!m || typeof m !== 'object' || !m.redeemHex || !m.outpoint) return null;
  const txid = String(m.outpoint.transactionId ?? '').toLowerCase();
  const index = Number(m.outpoint.index);
  if (!HASH64.test(txid) || !Number.isInteger(index) || index < 0) return null;
  try {
    const redeem = unhex(m.redeemHex);
    const verified = verifyKaswinV3Redeem(redeem, profile, 'manager');
    if (expectedTargetCid && v3RoundKey(kCid, verified.state.roundId) !== expectedTargetCid) return null;
    const spk = parseIndexerSpk(m.spk) ?? verified.scriptPubKey;
    if (spk.script !== verified.scriptPubKey.script) return null;
    const daa = BigInt(m.daaScore ?? m.utxoDaa ?? 0n);
    return {
      state: verified.state,
      redeem,
      scriptPubKey: verified.scriptPubKey,
      utxo: {
        outpoint: {transactionId: txid, index},
        value: BigInt(m.value ?? MANAGER_DEPOSIT),
        spk: verified.scriptPubKey,
        daa,
        utxoDaa: daa,
        covenantId: kCid,
      },
    };
  } catch {
    return null;
  }
}

function shardBelongsToRound(state, {kaswinCid = null, roundId = null, targetCid = null, assetCid = null, price = null} = {}) {
  if (!state) return false;
  // All Kaswin v3 shard states (S_OPEN, S_FROZEN) embed managerCid === kaswinCid.
  if (kaswinCid && state.managerCid !== kaswinCid) return false;
  if (roundId != null && BigInt(state.roundId) !== BigInt(roundId)) return false;
  if (roundId == null && targetCid && kaswinCid && v3RoundKey(kaswinCid, state.roundId) !== targetCid) return false;
  if (assetCid != null && state.assetCid && String(state.assetCid).toLowerCase() !== String(assetCid).toLowerCase()) return false;
  if (price != null && state.price != null && BigInt(state.price) !== BigInt(price)) return false;
  return true;
}

function parseIndexerShardCandidate(shardCid, raw, profile, roundGuard = null) {
  if (!raw || typeof raw !== 'object' || !HASH64.test(shardCid)) return null;
  const redeemHex = raw.redeemHex ?? raw.frozenRedeemHex ?? null;
  let verified = null;
  let redeem = null;
  if (typeof redeemHex === 'string' && redeemHex.length > 0) {
    try {
      redeem = unhex(redeemHex);
      verified = verifyKaswinV3Redeem(redeem, profile, 'shard');
      if (roundGuard && !shardBelongsToRound(verified.state, roundGuard)) return null;
    } catch {
      return null;
    }
  }
  const spk = parseIndexerSpk(raw.spk) ?? verified?.scriptPubKey ?? null;
  if (verified && spk && spk.script !== verified.scriptPubKey.script) return null;
  let frozenRecords = Array.isArray(raw.records) && raw.records.length > 0 ? raw.records : null;
  if (!frozenRecords && typeof raw.frozenRedeemHex === 'string' && raw.frozenRedeemHex.length > 0) {
    try {
      const fSt = verifyKaswinV3Redeem(unhex(raw.frozenRedeemHex), profile, 'shard').state;
      if ((!roundGuard || shardBelongsToRound(fSt, roundGuard)) && Array.isArray(fSt.records) && fSt.records.length > 0) {
        frozenRecords = fSt.records;
      }
    } catch {}
  }
  const opTxid = String(raw.outpoint?.transactionId ?? '').toLowerCase();
  const opIdx = Number(raw.outpoint?.index);
  const outpoint = HASH64.test(opTxid) && Number.isInteger(opIdx) && opIdx >= 0
    ? {transactionId: opTxid, index: opIdx}
    : null;
  const daa = BigInt(raw.daaScore ?? raw.utxoDaa ?? 0n);
  const vRecs = Array.isArray(verified?.state?.records) && verified.state.records.length > 0 ? verified.state.records : null;
  return {
    shardCid,
    state: verified?.state ?? null,
    redeem,
    scriptPubKey: verified?.scriptPubKey ?? spk,
    utxo: outpoint && spk
      ? {outpoint, value: BigInt(raw.value ?? SHARD_KAS_DEPOSIT), spk, daa, utxoDaa: daa, covenantId: shardCid}
      : null,
    terminal: Boolean(raw.terminal),
    role: verified?.state?.role ?? (raw.role != null ? Number(raw.role) : ROLE.S_OPEN),
    tickets: Number(verified?.state?.shardTickets ?? raw.tickets ?? 0),
    recordCount: Number(verified?.state?.recordCount || raw.recordCount || vRecs?.length || frozenRecords?.length || 0),
    records: vRecs ?? frozenRecords,
    frozenRecords,
    claimedMask: Number(verified?.state?.claimedMask ?? raw.claimedMask ?? 0),
    firstBuyerPk: verified?.state?.firstBuyerPk ?? raw.firstBuyerPk ?? null,
    winnerPk: normPk(verified?.state?.winnerPk ?? raw.winnerPk ?? null),
    vaultAmount: verified?.state?.vaultAmount != null ? BigInt(verified.state.vaultAmount) : BigInt(raw.vaultAmount ?? 0n),
    execReward: verified?.state?.execReward != null ? BigInt(verified.state.execReward) : BigInt(raw.execReward ?? 0n),
  };
}

/** Batch-probe candidate covenant UTXOs against any standard Kaspa node (`getUtxosByAddresses`, no PR #1152 required). */
async function probeCandidatesOnNode(rpc, candidates, prefix) {
  const valid = (candidates ?? []).filter(c => c?.key && c?.spk?.script && HASH64.test(String(c?.covenantId ?? '')));
  if (!valid.length || !rpc) return new Map();
  const addrToCands = new Map();
  for (const c of valid) {
    try {
      const addr = spkToAddress(c.spk, prefix);
      const list = addrToCands.get(addr);
      if (list) list.push(c);
      else addrToCands.set(addr, [c]);
    } catch {}
  }
  const addrs = [...addrToCands.keys()];
  if (!addrs.length) return new Map();
  const utxos = await commonUtxosByAddresses(rpc, addrs, {chunkSize: 64});
  const liveByKey = new Map();
  for (const c of valid) {
    const exact = c.outpoint?.transactionId
      ? utxos.find(u =>
          !u.isCoinbase
          && u.covenantId === c.covenantId
          && u.spk?.script === c.spk.script
          && u.outpoint?.transactionId === c.outpoint.transactionId
          && u.outpoint?.index === c.outpoint.index
        )
      : null;
    const hit = exact ?? utxos.find(u =>
      !u.isCoinbase
      && u.covenantId === c.covenantId
      && u.spk?.script === c.spk.script
      && u.outpoint
    );
    if (hit) liveByKey.set(c.key, hit);
  }
  return liveByKey;
}

/** Fallback factory-slot discovery for standard public nodes (no PR #1152 `getUtxosByCovenantIds`):
 *  uses KCI `GET /covenants/{kaswinCid}` candidates + deterministic initial 4 slots, ALWAYS verified live on node. */
async function discoverFactorySlotsFallback({rpc, indexer = null, kaswinCid, profile, prefix}) {
  const candidates = [];
  const seenSpk = new Set();
  const addCandidate = (redeemBytes, outpoint = null) => {
    try {
      const verified = verifyKaswinV3Redeem(redeemBytes, profile, 'factory');
      const spk = verified.scriptPubKey;
      const dedup = `${spk.script}:${outpoint ? `${outpoint.transactionId}:${outpoint.index}` : ''}`;
      if (seenSpk.has(dedup)) return;
      seenSpk.add(dedup);
      candidates.push({
        key: dedup,
        covenantId: kaswinCid,
        spk,
        outpoint,
        redeem: redeemBytes,
        state: verified.state,
      });
    } catch {}
  };

  if (indexer && typeof indexer.covenant === 'function') {
    try {
      const res = await indexer.covenant(kaswinCid);
      const slots = Array.isArray(res?.covenant?.factorySlots) ? res.covenant.factorySlots : [];
      for (const s of slots) {
        if (typeof s?.redeemHex === 'string' && s.redeemHex.length > 0) {
          addCandidate(unhex(s.redeemHex), s.outpoint ?? null);
        }
      }
    } catch {}
  }

  // Deterministic initial 4 slots (nextRoundId = 0..3, stride = 4) work even with zero indexer!
  for (let slot = 0; slot < FACTORY_SLOTS; slot++) {
    const st = {role: ROLE.FACTORY, version: KASWIN_V3_VERSION, nextRoundId: BigInt(slot), stride: FACTORY_STRIDE};
    addCandidate(redeemForState(st, profile), null);
  }

  const liveMap = await probeCandidatesOnNode(rpc, candidates, prefix);
  const out = [];
  const seenOutpoint = new Set();
  for (const c of candidates) {
    const hit = liveMap.get(c.key);
    if (!hit) continue;
    const opKey = `${hit.outpoint.transactionId}:${hit.outpoint.index}`;
    if (seenOutpoint.has(opKey)) continue;
    seenOutpoint.add(opKey);
    const d = hit.daa ?? hit.utxoDaa ?? 0n;
    out.push({
      state: c.state,
      redeem: c.redeem,
      scriptPubKey: c.spk,
      utxo: {outpoint: hit.outpoint, value: hit.value, spk: hit.spk ?? c.spk, daa: d, utxoDaa: d, covenantId: kaswinCid},
    });
  }
  out.sort((a, b) => (a.state.nextRoundId < b.state.nextRoundId ? -1 : 1));
  return out;
}

/** Fallback shard live-UTXO resolution for standard public nodes (no PR #1152 `getUtxosByCovenantIds`):
 *  probes BOTH local and KCI candidates (after verifying round ownership) so stale local SPKs upgrade cleanly. */
async function probeShardsFallback({rpc, indexer = null, roundCid, shardCids, existingShards = [], profile, prefix, roundGuard = null}) {
  const localByCid = new Map();
  for (const s of (existingShards ?? [])) {
    if (s?.shardCid && s.redeem && s.spk) localByCid.set(s.shardCid, s);
  }
  const makeProbeItem = (tag, scid, entry) => {
    if (!entry?.redeem || !entry?.spk) return null;
    try {
      const verified = verifyKaswinV3Redeem(entry.redeem, profile, 'shard');
      if (verified.scriptPubKey.script !== entry.spk.script) return null;
      if (roundGuard && !shardBelongsToRound(verified.state, roundGuard)) return null;
      return {
        key: `${tag}:${scid}`,
        shardCid: scid,
        covenantId: scid,
        spk: verified.scriptPubKey,
        outpoint: entry.outpoint ?? null,
        redeem: entry.redeem,
        state: verified.state,
      };
    } catch {
      return null;
    }
  };
  const toResolved = (scid, item, hit) => {
    const d = hit.daa ?? hit.utxoDaa ?? 0n;
    return {
      state: item.state,
      redeem: item.redeem,
      scriptPubKey: item.spk,
      utxo: {outpoint: hit.outpoint, value: hit.value, spk: hit.spk ?? item.spk, daa: d, utxoDaa: d, covenantId: scid},
    };
  };

  // Fast path: if local synced state already has every requested shard, verify them directly on the node
  // in 1 batched RPC without waiting for an extra indexer HTTP round-trip; only fall back to KCI for misses.
  const localItems = shardCids.map(scid => makeProbeItem('local', scid, localByCid.get(scid))).filter(Boolean);
  const resolved = new Map();
  if (localItems.length === shardCids.length && localItems.length > 0) {
    const localLive = await probeCandidatesOnNode(rpc, localItems, prefix);
    for (const item of localItems) {
      const hit = localLive.get(item.key);
      if (hit) resolved.set(item.shardCid, toResolved(item.shardCid, item, hit));
    }
    if (resolved.size === shardCids.length) return resolved;
  }

  const missingCids = shardCids.filter(scid => !resolved.has(scid));
  const kciByCid = new Map();
  if (indexer && typeof indexer.roundDetail === 'function') {
    try {
      const det = await indexer.roundDetail(roundCid);
      const detShards = det?.shards && typeof det.shards === 'object' ? det.shards : {};
      for (const scid of missingCids) {
        const raw = Array.isArray(detShards) ? detShards.find(x => x?.shardCid === scid) : detShards[scid];
        const parsed = parseIndexerShardCandidate(scid, raw, profile, roundGuard);
        if (parsed?.redeem && parsed?.scriptPubKey) {
          kciByCid.set(scid, {
            shardCid: scid,
            redeem: parsed.redeem,
            spk: parsed.scriptPubKey,
            outpoint: parsed.utxo?.outpoint ?? null,
          });
        }
      }
    } catch {}
  }

  const probeList = [];
  for (const scid of missingCids) {
    if (localItems.length !== shardCids.length) {
      const li = makeProbeItem('local', scid, localByCid.get(scid));
      if (li) probeList.push(li);
    }
    const ki = makeProbeItem('kci', scid, kciByCid.get(scid));
    if (ki) probeList.push(ki);
  }
  const liveMap = await probeCandidatesOnNode(rpc, probeList, prefix);
  for (const scid of missingCids) {
    const localHit = liveMap.get(`local:${scid}`);
    const kciHit = liveMap.get(`kci:${scid}`);
    const item = localHit
      ? probeList.find(c => c.key === `local:${scid}`)
      : (kciHit ? probeList.find(c => c.key === `kci:${scid}`) : null);
    const hit = localHit ?? kciHit ?? null;
    if (!item || !hit) continue;
    resolved.set(scid, toResolved(scid, item, hit));
  }
  return resolved;
}

function readRuntimeCidOverride(netKey) {
  if (!netKey || netKey === 'mainnet') return null;
  try {
    if (typeof globalThis.location?.search === 'string') {
      const q = new URLSearchParams(globalThis.location.search).get('v3cid');
      if (q && HASH64.test(q.toLowerCase())) {
        try { globalThis.localStorage?.setItem(`kaswin-v3:cid:${netKey}`, q.toLowerCase()); } catch {}
        return q.toLowerCase();
      }
    }
    const saved = globalThis.localStorage?.getItem(`kaswin-v3:cid:${netKey}`);
    if (saved && HASH64.test(saved.toLowerCase())) return saved.toLowerCase();
  } catch {}
  return null;
}

export function buildKaswinV3AssetDeltas({
  action,
  isKas = true,
  asset = null,
  qty = 0,
  price = 0n,
  recordCount = 1,
  collectReserveReleased = 0n,
  vaultAmount = 0n,
  execReward = 0n,
  refundAmount = 0n,
  fee = 0n,
  net = null,
}) {
  const kas = kasAsset(net);
  const ticketAsset = asset ?? kas;
  const deltas = [];
  if (action === 'CREATE_ROUND' || action === 'GENESIS') {
    deltas.push({asset: kas, amount: -MANAGER_DEPOSIT, role: 'REFUNDABLE_DEPOSIT'});
  } else if (action === 'OPEN_SHARD') {
    const cost = BigInt(qty) * BigInt(price);
    deltas.push({asset: ticketAsset, amount: -cost, role: 'NET'});
    deltas.push({asset: kas, amount: -(isKas ? SHARD_KAS_DEPOSIT : SHARD_KCC20_TOTAL_DEPOSIT), role: 'REFUNDABLE_DEPOSIT'});
    deltas.push({asset: kas, amount: -COLLECT_BASE_RESERVE, role: 'COLLECT_RESERVE'});
  } else if (action === 'BUY') {
    const cost = BigInt(qty) * BigInt(price);
    deltas.push({asset: ticketAsset, amount: -cost, role: 'NET'});
    deltas.push({asset: kas, amount: -COLLECT_PER_BUY_RESERVE, role: 'COLLECT_RESERVE'});
  } else if (action === 'COLLECT_BATCH') {
    const netReward = BigInt(collectReserveReleased) - BigInt(fee);
    if (netReward > 0n) deltas.push({asset: kas, amount: netReward, role: 'NET'});
  } else if (action === 'PAYOUT_EXECUTOR') {
    if (isKas) {
      const netReward = BigInt(execReward) - BigInt(fee);
      if (netReward > 0n) deltas.push({asset: kas, amount: netReward, role: 'NET'});
    } else {
      deltas.push({asset: ticketAsset, amount: BigInt(execReward), role: 'NET'});
      deltas.push({asset: kas, amount: -(WINNER_CARRIER_MIN + KCC20_CHANGE_CARRIER), role: 'CARRIER'});
    }
  } else if (action === 'PAYOUT_SELF') {
    if (!isKas) {
      deltas.push({asset: ticketAsset, amount: BigInt(vaultAmount), role: 'NET'});
      deltas.push({asset: kas, amount: -WINNER_CARRIER_MIN, role: 'CARRIER'});
    }
  } else if (action === 'CLAIM_REFUND') {
    if (!isKas) {
      deltas.push({asset: ticketAsset, amount: BigInt(refundAmount), role: 'NET'});
      deltas.push({asset: kas, amount: -WINNER_CARRIER_MIN, role: 'CARRIER'});
    }
  }
  if (fee > 0n && action !== 'COLLECT_BATCH' && !(action === 'PAYOUT_EXECUTOR' && isKas)) {
    deltas.push({asset: kas, amount: -BigInt(fee), role: 'FEE'});
  }
  return deltas;
}

export function createKaswinV3Adapter({
  profile,
  kaswinCid = null,
  networkPins = null,
  knownAssets = null,
  kcc20Suffix = null,
  canCreate = true,
} = {}) {
  check(profile && typeof profile.id === 'string' && profile.frames?.factory, 'KASWIN_V3_PROFILE');
  const profileId = profile.id;
  const defaultSuffix = kcc20Suffix instanceof Uint8Array
    ? kcc20Suffix
    : (typeof kcc20Suffix === 'string' && kcc20Suffix.length > 0 ? unhex(kcc20Suffix) : null);
  const netPins = networkPins && typeof networkPins === 'object' ? networkPins : {};
  const assetTable = knownAssets && typeof knownAssets === 'object' ? {...knownAssets} : {};
  const staticAssetCids = new Set(Object.keys(assetTable).map(k => String(k).toLowerCase()));
  // Short-lived cache of discovered root managers and roundId hints by round key so deep links sync cleanly.
  const discoveredHintByCid = new Map();
  const roundIdHintByCid = new Map();
  // Immutable PASS-A proof cache keyed by `${sealedTxid}:${acceptingBlock}` (bounded to 16 entries).
  const passAProofCache = new Map();
  const cachePassAProof = (key, proofObj) => {
    passAProofCache.delete(key);
    passAProofCache.set(key, proofObj);
    if (passAProofCache.size > 16) passAProofCache.delete(passAProofCache.keys().next().value);
  };

  function resolveRoundIdForTargetCid(kCid, targetCid, factorySlots = []) {
    const direct = roundIdHintByCid.get(targetCid) ?? discoveredHintByCid.get(targetCid)?.roundId ?? null;
    if (direct != null) {
      try {
        const rid = BigInt(direct);
        if (v3RoundKey(kCid, rid) === targetCid) return rid;
      } catch {}
    }
    const maxNext = (factorySlots ?? []).reduce((m, f) => {
      const n = BigInt(f?.state?.nextRoundId ?? 0n);
      return n > m ? n : m;
    }, 0n);
    const limit = maxNext > 20_000n ? 20_000n : maxNext;
    for (let r = 0n; r < limit; r++) {
      if (v3RoundKey(kCid, r) === targetCid) {
        roundIdHintByCid.set(targetCid, r);
        return r;
      }
    }
    return null;
  }

  function resolveKaswinCid(net = null) {
    if (typeof kaswinCid === 'string' && HASH64.test(kaswinCid.toLowerCase())) return kaswinCid.toLowerCase();
    const key = net?.key ?? 'tn10';
    const pinned = netPins?.[key]?.kaswinCid ?? netPins?.[key] ?? null;
    if (typeof pinned === 'string' && HASH64.test(pinned.toLowerCase())) return pinned.toLowerCase();
    return readRuntimeCidOverride(key);
  }

  async function selectKasFunding(rpc, wallet, reserved = new Set()) {
    const kasDesc = {kind: 'KAS', symbol: 'KAS', decimals: 8, tokenCovenantId: null};
    const [raw, inPool] = await Promise.all([
      getAssetUtxos(rpc, wallet.address, kasDesc),
      mempoolSpentOutpoints(rpc, wallet.address).catch(() => new Set()),
    ]);
    const live = raw
      .filter(u => {
        if (!u?.outpoint) return false;
        const k = `${u.outpoint.transactionId}:${u.outpoint.index}`;
        return !inPool.has(k) && !reserved.has(k);
      })
      .sort((a, b) => (a.value > b.value ? -1 : a.value < b.value ? 1 : 0))
      .map(u => ({...u, utxoDaa: u.utxoDaa ?? u.daa ?? 0n}));
    if (!live.length && raw.length && (inPool.size || reserved.size)) {
      throw Object.assign(new Error('WALLET_FUNDS_PENDING'), {code: 'WALLET_FUNDS_PENDING'});
    }
    return live;
  }

  function buildReviewOutputs({action, outputs, wallet, kaswinCid: kCid, isKas, asset, batchCount = 1}) {
    const k = Math.max(1, Number(batchCount || 1));
    return (outputs ?? []).map((o, idx) => {
      const covId = o.covenant?.covenantId ?? o.covenantId ?? null;
      const script = o.scriptPublicKey?.script ?? '';
      let isMine = !covId && wallet?.spk?.script && script === wallet.spk.script;
      let role = 'CHANGE';
      let rollover = false;
      let note = '';
      let extraToken = null;
      if (covId === kCid) {
        role = 'MANAGER';
        rollover = action !== 'GENESIS' && action !== 'CREATE_ROUND';
        if (action === 'GENESIS' || action === 'CREATE_ROUND') {
          note = idx === 0
            ? 'Factory 槽位续存（4 KAS 押金滚存，非你支出）'
            : '你垫付的轮次总管 4 KAS 押金（结算完成后全额退还）';
          if (idx === 0) rollover = true;
        } else {
          note = '轮次总管 4 KAS 押金滚存（创建者押金，非你支出）';
        }
      } else if (covId) {
        if (action === 'COLLECT_BATCH') {
          role = 'FROZEN';
          rollover = true;
          note = '分片已封存（押金与票款滚存至冻结分片，非你支出）';
        } else if (action === 'OPEN_SHARD') {
          if (!isKas && idx === 3) {
            role = 'TOKEN_CHANGE';
            isMine = true;
            rollover = false;
            extraToken = asset ? {tokenSymbol: asset.symbol, tokenDecimals: asset.decimals} : null;
            note = `退回你钱包的 ${asset?.symbol ?? 'KCC-20'} 找零（含 1 KAS 代币载体，仍归你所有）`;
          } else {
            role = isKas || idx === 1 ? 'SHARD_DEPOSIT' : 'VAULT_DEPOSIT';
            note = isKas
              ? '新分片账本（2 KAS 可退押金 + 0.08 KAS 封盘激励池 + 票款）'
              : (idx === 1 ? '新分片账本（2 KAS 可退押金 + 0.08 KAS 封盘激励池）' : '新分片 KCC-20 金库（2 KAS 可退押金 + 代币票款）');
          }
        } else if (action === 'BUY' && !isKas && idx === 1) {
          role = 'VAULT_DEPOSIT';
          rollover = false;
          note = '存入已有分片 KCC-20 金库（票款累加）';
        } else if (action === 'BUY' && !isKas && idx === 2) {
          role = 'TOKEN_CHANGE';
          isMine = true;
          rollover = false;
          extraToken = asset ? {tokenSymbol: asset.symbol, tokenDecimals: asset.decimals} : null;
          note = `退回你钱包的 ${asset?.symbol ?? 'KCC-20'} 找零（含 1 KAS 代币载体，仍归你所有）`;
        } else if (['PAYOUT_SELF', 'PAYOUT_EXECUTOR'].includes(action) && idx === 1 + k) {
          role = 'WINNER';
          rollover = true;
          note = '派发给中奖者的 KCC-20 奖金';
        } else if (action === 'PAYOUT_EXECUTOR' && idx === 2 + k) {
          role = 'EXECUTOR';
          note = '代推派奖执行激励';
        } else if (action === 'CLAIM_REFUND' && idx >= 1 + k) {
          role = 'BUYER_REFUND';
          rollover = true;
          note = '退回买家的 KCC-20 票款';
        } else {
          role = 'SHARD_DEPOSIT';
          rollover = true;
          note = '分片合约状态更新（押金滚存，非你支出）';
        }
      } else if (idx === 0 && ['EMPTY_CLOSE', 'PAYOUT_SELF', 'PAYOUT_EXECUTOR', 'CLAIM_REFUND'].includes(action)) {
        role = 'CREATOR';
        rollover = true;
        note = isMine ? '合约退回你的 4 KAS 创建者押金' : '合约退回创建者的 4 KAS 押金';
      } else if (idx >= 1 && idx <= k && ['PAYOUT_SELF', 'PAYOUT_EXECUTOR', 'CLAIM_REFUND'].includes(action)) {
        role = 'SHARD_DEPOSIT';
        rollover = true;
        note = isMine ? `合约退回你的 ${isKas ? 2 : 4} KAS 分片押金` : `合约退回首购者的 ${isKas ? 2 : 4} KAS 分片押金`;
      } else if (idx === 1 + k && ['PAYOUT_SELF', 'PAYOUT_EXECUTOR'].includes(action) && isKas) {
        role = 'WINNER';
        rollover = true;
        note = isMine ? '你的中奖奖金' : '派发给中奖者的奖金';
      } else if (action === 'CLAIM_REFUND' && isKas && idx >= 1 + k && !isMine) {
        role = 'BUYER_REFUND';
        rollover = true;
        note = '退回买家的票款';
      } else if (action === 'COLLECT_BATCH' && isMine) {
        role = 'EXECUTOR';
        note = '封盘激励池净收益（扣除网络费后归执行者）';
      } else if (action === 'PAYOUT_EXECUTOR' && isKas && isMine) {
        role = 'EXECUTOR';
        note = '代推派奖执行激励（扣除网络费后归执行者）';
      } else if (isMine) {
        role = 'CHANGE';
        note = '退回你钱包的普通 KAS 找零';
      }
      return {
        role,
        script,
        value: BigInt(o.value ?? 0n),
        covenant: !!covId,
        mine: isMine,
        rollover,
        ...(extraToken ?? {}),
        ...(note ? {note} : {}),
      };
    });
  }

  return Object.freeze({
    id: KASWIN_V3_PROTOCOL_ID,
    name: 'Kaswin v3',
    profileId,
    profile,
    supportsNetwork(net = null) {
      return !!resolveKaswinCid(net);
    },
    kaswinCidFor(net = null) {
      return resolveKaswinCid(net);
    },
    roundCidForId(roundId, net = null) {
      const kCid = resolveKaswinCid(net);
      if (!kCid) return null;
      const s = String(roundId ?? '').trim().replace(/^#/, '');
      if (!/^[0-9]{1,20}$/.test(s)) return null;
      try {
        const rid = BigInt(s);
        const cid = v3RoundKey(kCid, rid);
        roundIdHintByCid.set(cid, rid);
        return cid;
      } catch {
        return null;
      }
    },
    displayName(net = null) {
      return `${kasAsset(net).symbol} (Kaswin v3)`;
    },
    capabilities: Object.freeze({
      canCreate: !!canCreate,
      multiShardSelect: true,
      pullRefund: true,
      supportsExecIncentive: true,
      supportsBudgetCalculator: false,
      supportsBatchSettlement: true,
      supportsIntentResend: true,
      freeActions: Object.freeze([]),
      customRoundSync: true,
      customLifecycle: true,
      nodeDirectDiscovery: true,
    }),
    assetFor(net = null) {
      return kasAsset(net);
    },
    assetForRound(round, net = null) {
      return resolveV3Asset(round, {net, knownAssets: assetTable});
    },
    resolveCreateAsset(choice = null, net = null) {
      const assetCid = String(choice?.assetCid ?? ZERO32).toLowerCase();
      if (isKasAssetCid(assetCid)) return kasAsset(net);
      return resolveV3Asset(assetCid, {net, knownAssets: assetTable});
    },
    registerTokenMetadata(assetCid, meta) {
      const cid = String(assetCid ?? '').toLowerCase();
      if (!HASH64.test(cid) || cid === ZERO32 || !meta || typeof meta !== 'object') return;
      const sym = typeof meta.symbol === 'string' ? meta.symbol.trim().slice(0, 16) : '';
      const dec = Number.isInteger(meta.decimals) && meta.decimals >= 0 && meta.decimals <= 18 ? meta.decimals : 6;
      if (!sym) return;
      if (staticAssetCids.has(cid)) return;
      assetTable[cid] = {
        symbol: sym,
        name: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim().slice(0, 48) : sym,
        decimals: dec,
        ...(meta.network ? {network: String(meta.network)} : {}),
        ...(meta.verified != null ? {verified: !!meta.verified} : {}),
        ...(meta.source ? {source: String(meta.source)} : {}),
      };
    },
    async resolveTokenMetadata(assetCid, {rpc = null, indexer = null, net = null, fetcher = globalThis.fetch} = {}) {
      const cid = String(assetCid ?? '').toLowerCase();
      if (!HASH64.test(cid) || cid === ZERO32) return null;
      const safeRpc = shouldTryCovenantRpc(rpc, indexer) ? rpc : null;
      const res = await resolveKcc20Metadata({assetCid: cid, rpc: safeRpc, net, knownAssets: assetTable, fetcher});
      if (res && res.symbol && (res.verified || res.source === 'kasvio' || res.source === 'kcc23-chain')) {
        this.registerTokenMetadata(cid, {...res, network: net?.key ?? undefined});
      }
      return res;
    },
    async discoverWalletTokenBalance(assetCid, {rpc = null, indexer = null, ownerPk, net = null, fetcher = globalThis.fetch} = {}) {
      const cid = String(assetCid ?? '').toLowerCase();
      const pk = String(ownerPk ?? '').toLowerCase();
      if (!HASH64.test(cid) || cid === ZERO32 || !HASH64.test(pk) || !defaultSuffix) {
        return {balance: 0n, cellCount: 0, source: null};
      }
      const prefix = net?.addressPrefix ?? 'kaspatest';
      const restBase = restBaseOf(net);
      let disc = {cells: [], source: null};
      if (rpc && shouldTryCovenantRpc(rpc, indexer)) {
        try {
          disc = await discoverOwnerKcc20UtxosFromNode({
            rpc,
            assetCid: cid,
            ownerPk: pk,
            kcc20Suffix: defaultSuffix,
            restBase,
            prefix,
            fetcher,
          });
          covenantRpcSupport.set(rpc, true);
        } catch {
          covenantRpcSupport.set(rpc, false);
        }
      }
      if (!disc.cells.length && net?.key === 'mainnet' && rpc) {
        try {
          disc = await discoverOwnerKcc20Utxos({
            rpc,
            ownerPk: pk,
            kusdtCid: cid,
            kcc20Suffix: defaultSuffix,
            net,
            fetcher,
          });
        } catch {}
      }
      const balance = (disc.cells ?? []).reduce((s, c) => s + BigInt(c.amount ?? 0n), 0n);
      return {balance, cellCount: (disc.cells ?? []).length, source: disc.source ?? null};
    },
    matchesRound(r) {
      if (!r || typeof r !== 'object') return false;
      if (r.profileId) return r.profileId === profileId;
      return !!r.v3 || r.protocol === KASWIN_V3_PROTOCOL_ID || r.protocolId === KASWIN_V3_PROTOCOL_ID;
    },
    viewMeta(net = null) {
      const a = kasAsset(net);
      return Object.freeze({
        protocolId: KASWIN_V3_PROTOCOL_ID,
        profileId,
        displayName: `${a.symbol} (Kaswin v3)`,
        shardModel: 'parallel',
        shardSize: MAX_RECORDS_PER_SHARD,
        maxShards: MAX_SHARDS,
        supportsBatchSettlement: true,
        supportsIntentResend: true,
        freeActions: Object.freeze([]),
        actionStyle: 'parallel_dispatch',
      });
    },
    createSpec(net = null) {
      const a = kasAsset(net);
      const kCid = resolveKaswinCid(net);
      const netKey = net?.key ?? null;
      const knownList = Object.entries(assetTable)
        .filter(([cid, meta]) => {
          const norm = String(cid ?? '').toLowerCase();
          if (!staticAssetCids.has(norm)) return false;
          if (!HASH64.test(norm) || norm === ZERO32 || norm === kCid) return false;
          if (meta?.network && netKey && meta.network !== netKey) return false;
          return true;
        })
        .map(([cid, meta]) => Object.freeze({
          assetCid: cid.toLowerCase(),
          symbol: String(meta?.symbol || `KCC20-${cid.slice(0, 6)}`),
          decimals: Number.isInteger(meta?.decimals) ? meta.decimals : 6,
          ...(meta?.network ? {network: meta.network} : {}),
        }));
      return Object.freeze({
        protocolId: KASWIN_V3_PROTOCOL_ID,
        profileId,
        name: 'Kaswin v3',
        displayName: `${a.symbol} (Kaswin v3)`,
        layout: 'parallel_fixed_shards',
        supportedOnNet: !!kCid,
        asset: a,
        priceMin: PRICE_MIN_KAS,
        priceMax: PRICE_MAX_KAS,
        fixedTicketCap: MAX_SHARDS * MAX_RECORDS_PER_SHARD,
        minTicketCap: MIN_DRAW_TICKETS,
        maxTicketCap: MAX_SHARDS * MAX_RECORDS_PER_SHARD,
        fixedMinTickets: MIN_DRAW_TICKETS,
        minTicketsFloor: MIN_DRAW_TICKETS,
        shardSize: MAX_RECORDS_PER_SHARD,
        maxShards: MAX_SHARDS,
        creatorDepositSompi: MANAGER_DEPOSIT,
        shardDepositSompi: SHARD_KAS_DEPOSIT,
        minCloseMinutes: 1,
        maxCloseMinutes: 525_600,
        supportsRegistry: false,
        supportsExecReward: true,
        defaultExecReward: DEFAULT_KAS_EXEC_REWARD,
        maxExecReward: PRICE_MAX_KAS,
        knownAssets: Object.freeze(knownList),
        supportsCustomTokenAsset: true,
        tokenAssetSpec: Object.freeze({
          priceMin: PRICE_MIN_KCC20,
          priceMax: PRICE_MAX_KCC20,
          shardDepositSompi: SHARD_KCC20_TOTAL_DEPOSIT,
          defaultExecReward: DEFAULT_KCC20_EXEC_REWARD,
          maxExecReward: TOKEN_AMOUNT_LIMIT,
          defaultDecimals: 6,
          forbiddenAssetCids: Object.freeze(kCid ? [kCid] : []),
        }),
      });
    },
    roundFingerprint(r) {
      if (!r) return '';
      const v = r.v3;
      const a = resolveV3Asset(r, {knownAssets: assetTable});
      const shKey = (v?.shards ?? []).map(s => `${s.shardCid}:${s.outpoint?.transactionId ?? ''}:${s.outpoint?.index ?? ''}:${s.role ?? 0}:${s.tickets ?? 0}:${s.terminal ? 1 : 0}:${s.claimedMask ?? 0}:${s.recordCount ?? 0}`).join(',');
      const rcKey = (r.receipts ?? []).map(t => `${t.txid}:${t.action}:${t.finalized === false ? 0 : 1}`).join(';');
      return `${r.terminal ?? ''}|${a.symbol}:${a.decimals}|${r.manager?.outpoint?.transactionId ?? ''}:${r.manager?.outpoint?.index ?? ''}|${r.accepting ?? ''}|${v?.role ?? ''}|${v?.openedCount ?? 0}|${v?.cursor ?? 0}|${v?.remainingCount ?? 0}|${v?.totalTickets ?? 0}|${v?.decision ?? 0}|${!!v?.nodeVerified}|${rcKey}|${shKey}`;
    },
    isNodeVerified(r) {
      return !!r?.terminal || !!r?.v3?.nodeVerified;
    },
    isTerminalImmutable() {
      return false;
    },
    lockedSompi(r) {
      const mgrVal = r?.manager ? BigInt(r.manager.value ?? 0n) : 0n;
      const shVal = (r?.v3?.shards ?? []).reduce((s, sh) => s + (sh && !sh.terminal ? BigInt(sh.value ?? 0n) : 0n), 0n);
      return mgrVal + shVal;
    },
    holdingsOf(r, facts, shards, walletKey) {
      if (!walletKey || r?.terminal || !shards || !['sales', 'sealed', 'win', 'refund'].includes(facts?.module ?? '')) return null;
      let mine = 0;
      let total = 0;
      for (const s of shards) { mine += s.mineCount; total += s.tickets; }
      return {tickets: mine, total};
    },
    interactiveModel(r, opts = {}) {
      return kaswinV3InteractiveModel(r, {...opts, knownAssets: assetTable});
    },
    matchBuyReceipt(sh, rec, r, shards) { return parallelShardBuyReceipt(sh, rec, r, shards); },
    matchRefundReceipt(sh, rec, r, shards) { return parallelShardRefundReceipt(sh, rec, r, shards); },
    shardRefundReceipts(sh, r, shards) { return parallelShardRefundReceipts(sh, r, shards); },
    isPurchaseReceipt(t) { return t?.action === 'BUY' || t?.action === 'OPEN_SHARD'; },
    isRefundReceipt(t) { return t?.action === 'CLAIM_REFUND' || t?.action === 'REFUND_ALL'; },
    async verifyDrawReceipt(r, rpc, {net = null, fetcher = globalThis.fetch} = {}) {
      const drawRc = (r?.receipts ?? []).find(t => t.action === 'DRAW' && HASH64.test(t.txid ?? ''));
      let drawTxid = drawRc?.txid?.toLowerCase()
        ?? (typeof r?.draw?.txid === 'string' && HASH64.test(r.draw.txid.toLowerCase()) ? r.draw.txid.toLowerCase() : null);
      let acceptingBlock = null;
      const rcAb = String(drawRc?.acceptingBlock ?? drawRc?.accepting ?? '').toLowerCase();
      const drAb = String(r?.draw?.acceptingBlock ?? r?.draw?.accepting ?? '').toLowerCase();
      if (HASH64.test(rcAb)) acceptingBlock = rcAb;
      else if (HASH64.test(drAb)) acceptingBlock = drAb;
      let drawUtxoDaa = BigInt(drawRc?.acceptingDaa ?? r?.draw?.acceptingDaa ?? 0n);

      // Node-direct / no-Indexer fallback 1: walk backward from live M_SETTLE manager txid (0 hops before first payout batch!)
      // until finding the M_SEALED DRAW (action=1) transaction.
      if (!drawTxid && r?.v3?.winnerPk && r?.manager?.outpoint?.transactionId) {
        let curTxid = String(r.manager.outpoint.transactionId).toLowerCase();
        let curDaa = BigInt(r.manager.utxoDaa ?? r.manager.daa ?? 0n);
        for (let hop = 0; hop < 16 && HASH64.test(curTxid); hop++) {
          try {
            const tx = await fetchTxById({txid: curTxid, utxoDaa: curDaa, rpc, net, fetcher});
            const sig0 = String(tx?.inputs?.[0]?.signatureScript ?? '').toLowerCase();
            if (!sig0) break;
            const pushes = scriptPushes(unhex(sig0));
            const redeem0 = pushes[pushes.length - 1];
            const verified0 = redeem0 ? verifyKaswinV3Redeem(redeem0, profile, 'manager') : null;
            if (verified0?.state?.role === ROLE.M_SEALED && pushes.length >= 5 && scriptNumber(pushes[0]) === 1n) {
              drawTxid = curTxid;
              const txAb = String(tx.acceptingBlock ?? tx.acceptingBlockHash ?? '').toLowerCase();
              if (HASH64.test(txAb)) acceptingBlock = txAb;
              if (curDaa > 0n) drawUtxoDaa = curDaa;
              break;
            }
            if (verified0?.state?.role !== ROLE.M_SETTLE) break;
            const prevTxid = String(tx?.inputs?.[0]?.previousOutpoint?.transactionId ?? '').toLowerCase();
            if (!HASH64.test(prevTxid) || prevTxid === curTxid) break;
            curTxid = prevTxid;
            curDaa = 0n;
          } catch {
            break;
          }
        }
      }

      // Node-direct / no-Indexer fallback 2: terminal PAID round (e.g. cached in IndexedDB without draw/receipts)
      // recovers DRAW txid & acceptingBlock directly from on-chain factory-slot history via kaswinCid + roundId.
      if (!drawTxid && r?.v3?.winnerPk) {
        const kCid = r.v3?.kaswinCid ?? resolveKaswinCid(net);
        const rid = r.v3?.roundId;
        if (kCid && HASH64.test(String(kCid).toLowerCase()) && rid != null) {
          try {
            const hist = await recoverKaswinV3RoundHistory({
              kaswinCid: String(kCid).toLowerCase(),
              roundId: BigInt(rid),
              factorySlots: [],
              profile,
              net,
              fetcher,
            });
            const hDraw = hist?.draw ?? null;
            const hRc = (hist?.receipts ?? []).find(x => x?.action === 'DRAW' && HASH64.test(String(x.txid ?? '').toLowerCase()));
            const hTxid = String(hDraw?.txid ?? hRc?.txid ?? '').toLowerCase();
            if (HASH64.test(hTxid)) {
              drawTxid = hTxid;
              const hAb = String(hDraw?.acceptingBlock ?? hRc?.acceptingBlock ?? '').toLowerCase();
              if (HASH64.test(hAb)) acceptingBlock = hAb;
              const hDaa = hDraw?.acceptingDaa ?? hRc?.acceptingDaa ?? null;
              if (hDaa != null && /^[0-9]+$/.test(String(hDaa))) drawUtxoDaa = BigInt(hDaa);
            }
          } catch {}
        }
      }

      if (!drawTxid) return null;
      if (!acceptingBlock && drawTxid === r?.manager?.outpoint?.transactionId && HASH64.test(String(r?.accepting ?? '').toLowerCase())) {
        acceptingBlock = String(r.accepting).toLowerCase();
      }
      if (!acceptingBlock) {
        acceptingBlock = await fetchAcceptingBlock({txid: drawTxid, utxoDaa: drawUtxoDaa, rpc, indexer: null, net, fetcher});
      }
      if (!acceptingBlock) return null;
      return verifyKaswinV3DrawReceipt({txid: drawTxid, acceptingBlock, rpc, profile, cid: r.cid});
    },
    emptyRound(args) {
      return emptyKaswinV3Round({...args, profileId});
    },
    validateRound(r, opts = {}) {
      return validateKaswinV3Round(r, profile, {...opts, profileId});
    },
    roundFromText(text, opts = {}) {
      return kaswinV3RoundFromText(text, profile, {...opts, profileId});
    },
    roundToText(r) {
      return kaswinV3RoundToText(r);
    },
    availableActions(r, currentDaa = 0n) {
      return availableKaswinV3Actions({
        managerState: r?.v3 ? {...r.v3} : null,
        managerUtxoDaa: r?.manager?.utxoDaa ?? 0n,
        shards: r?.v3?.shards ?? [],
        currentDaa,
      });
    },
    describeRound(r, currentDaa = null) {
      return describeKaswinV3Round(r, currentDaa);
    },
    uiActions(r, currentDaa = null) {
      return kaswinV3UiActions(r, currentDaa);
    },
    shardCatalog(r, walletKey = null) {
      return kaswinV3ShardCatalog(r, walletKey);
    },
    watchTargets(r, prefix) {
      return kaswinV3WatchTargets(r, prefix);
    },
    toRoundSummary(r, {net = null, currentDaa = 0n} = {}) {
      return kaswinV3RoundSummary(r, {profile, net, knownAssets: assetTable, currentDaa});
    },
    /** Indexer-free node-direct plaza discovery using PR #1152 `getUtxosByCovenantIds([KASWIN_CID])`. */
    async discoverFromNode({rpc, indexer = null, net = null, fetcher = globalThis.fetch} = {}) {
      const kCid = resolveKaswinCid(net);
      if (!kCid || !shouldTryCovenantRpc(rpc, indexer)) return [];
      const currentDaa = typeof rpc.currentDaa === 'function' ? await rpc.currentDaa().catch(() => 0n) : 0n;
      let root;
      try {
        root = await discoverKaswinV3Root({
          rpc,
          kaswinCid: kCid,
          profile,
          restBase: restBaseOf(net),
          fetcher,
        });
        covenantRpcSupport.set(rpc, true);
      } catch {
        covenantRpcSupport.set(rpc, false);
        return [];
      }
      const out = [];
      for (const m of (root.activeRounds ?? [])) {
        const st = m.state;
        const roundCid = v3RoundKey(kCid, st.roundId);
        discoveredHintByCid.set(roundCid, {kaswinCid: kCid, roundId: st.roundId, manager: m});
        const asset = resolveV3Asset(st.assetCid, {net, knownAssets: assetTable});
        const tickets = Number(st.totalTickets ?? 0n);
        const phase = st.role === ROLE.M_OPEN
          ? (currentDaa >= BigInt(st.closeDaa) ? 'CLOSING' : 'OPEN')
          : st.role === ROLE.M_COLLECT
            ? 'CLOSING'
            : st.role === ROLE.M_SEALED
              ? 'SEALED'
              : (st.decision === DECISION.REFUND ? 'REFUNDING' : 'SETTLING');
        const subPhase = st.role === ROLE.M_OPEN
          ? 'm_open'
          : st.role === ROLE.M_COLLECT
            ? 'm_collect'
            : st.role === ROLE.M_SEALED
              ? 'm_sealed'
              : (st.decision === DECISION.REFUND ? 'm_dispatch_refund' : 'm_dispatch_payout');
        out.push({
          cid: roundCid,
          protocolId: KASWIN_V3_PROTOCOL_ID,
          profileId,
          phase,
          subPhase,
          module: phase === 'OPEN' || phase === 'CLOSING' ? 'sales' : phase === 'SEALED' ? 'sealed' : phase === 'REFUNDING' ? 'refund' : 'win',
          terminal: null,
          tickets,
          ticketsSold: tickets,
          ticketCap: MAX_SHARDS * MAX_RECORDS_PER_SHARD,
          ticketPrice: String(st.price),
          shards: Number(st.openedCount ?? 0),
          managerValue: String(m.utxo.value),
          poolValue: String(BigInt(tickets) * BigInt(st.price)),
          acceptingDaa: String(m.utxo.daa ?? 0n),
          updatedAt: Date.now(),
          source: 'node',
          asset,
          protocolData: {
            kaswinCid: kCid,
            roundId: String(st.roundId),
            assetCid: st.assetCid,
            role: st.role,
            openedCount: Number(st.openedCount ?? 0),
            cursor: Number(st.cursor ?? 0),
            remainingCount: Number(st.remainingCount ?? 0),
            closeDaa: String(st.closeDaa),
            unlockDaa: String(st.unlockDaa ?? 0n),
            creatorPk: st.creatorPk,
            winnerPk: normPk(st.winnerPk),
            execReward: String(st.execReward ?? 0n),
          },
        });
      }
      return out;
    },
    prepareOperation(args) {
      const {action, net = null, feerate = null} = args;
      const defaultFee = action === 'FACTORY_GENESIS' || action === 'CREATE_ROUND' || action === 'EMPTY_CLOSE'
        ? 20_000n
        : action === 'START_COLLECT' || action === 'REROLL' || action === 'OPEN_SHARD' || action === 'BUY'
          ? 100_000n
          : action === 'COLLECT_BATCH' || action === 'DRAW'
            ? 200_000n
            : 120_000n;
      const buildWithFee = f => {
        if (action === 'FACTORY_GENESIS') return buildFactoryGenesisTx({...args, fee: f, profile});
        if (action === 'CREATE_ROUND') return buildCreateRoundTx({...args, fee: f, profile});
        if (action === 'OPEN_SHARD') return buildOpenShardTx({...args, fee: f, profile});
        if (action === 'BUY') return buildBuyTx({...args, fee: f, profile});
        if (action === 'EMPTY_CLOSE') return buildEmptyCloseTx({...args, fee: f, profile});
        if (action === 'START_COLLECT') return buildStartCollectTx({...args, fee: f, profile});
        if (action === 'COLLECT_BATCH') return buildCollectBatchTx({...args, fee: f, profile});
        if (action === 'DRAW') return buildDrawTx({...args, fee: f, profile});
        if (action === 'REROLL') return buildRerollTx({...args, fee: f, profile});
        if (action === 'PAYOUT_SELF' || action === 'PAYOUT_EXECUTOR') {
          return buildSettleBatchTx({...args, mode: action === 'PAYOUT_EXECUTOR' ? 'executor' : 'self', fee: f, profile});
        }
        if (action === 'CLAIM_REFUND' || action === 'REFUND_ALL') {
          return buildSettleBatchTx({...args, mode: 'refund', fee: f, profile});
        }
        throw new Error(`KASWIN_V3_UNKNOWN_ACTION:${action}`);
      };
      let built;
      let fee;
      if (args.fee != null) {
        fee = BigInt(args.fee);
        built = buildWithFee(fee);
      } else if (feerate != null) {
        let lastBuilt = null;
        const converged = convergeFee(f => {
          lastBuilt = buildWithFee(f);
          return lastBuilt.draft;
        }, String(feerate), {cap: FEE_CAP});
        built = {...lastBuilt, mass: converged.quote, fee: converged.fee, txid: referenceTxId(lastBuilt.transaction)};
        fee = converged.fee;
      } else {
        fee = defaultFee;
        built = buildWithFee(fee);
      }
      const isKas = args.assetCid ? isKasAssetCid(args.assetCid) : true;
      const asset = resolveV3Asset(args.assetCid ?? ZERO32, {net, knownAssets: assetTable});
      const assetDeltas = buildKaswinV3AssetDeltas({
        action,
        isKas,
        asset,
        qty: args.qty ?? 0,
        price: args.price ?? 0n,
        collectReserveReleased: built.totalReserve ?? 0n,
        vaultAmount: args.vaultAmount ?? 0n,
        execReward: args.execReward ?? 0n,
        refundAmount: args.refundAmount ?? 0n,
        fee,
        net,
      });
      return {
        ...built,
        fee,
        feerate: feerate != null ? String(feerate) : null,
        assetDeltas,
        review: {
          txid: built.txid ?? referenceTxId(built.transaction),
          fee,
          assetDeltas,
        },
      };
    },
    async signAndRecord({rpc = null, wallet, prepared, submit = null, signal = null, onSigned = null}) {
      const draft = prepared?.draft ?? prepared;
      check(draft && draft.transaction && Array.isArray(draft.inputUtxos) && Array.isArray(draft.authorizedInputIndices), 'KASWIN_V3_DRAFT');
      const presetCursor = typeof prepared?.cursor === 'string' && HASH64.test(prepared.cursor) ? prepared.cursor : null;
      const liveSinkP = (!presetCursor && rpc && typeof rpc.call === 'function')
        ? Promise.resolve().then(() => rpc.call('getSink')).then(r => (typeof r?.sink === 'string' && HASH64.test(r.sink) ? r.sink : null)).catch(() => null)
        : Promise.resolve(presetCursor);
      const needsSigning = draft.authorizedInputIndices.length > 0 || (draft.scriptInputs?.length ?? 0) > 0;
      if (needsSigning) {
        check(wallet && typeof wallet.sign === 'function', 'KASWIN_V3_WALLET');
        await wallet.sign(draft, {signal});
        await verifyOrdinarySignatures(draft);
      }
      if (typeof onSigned === 'function') onSigned();
      const txid = submit ? await submit(draft.transaction) : referenceTxId(draft.transaction);
      const wireDigest = wireDigestOf(draft.transaction);
      const mass = massOf(draft);
      check(mass.storageMass === BigInt(draft.transaction.storageMass ?? 0n), 'INTENT_STORAGE_MASS');
      const prefetched = await liveSinkP;
      const cursor = prefetched ?? (rpc ? await v3ChainCursor(rpc, null, 0) : null);
      return {txid, transaction: draft.transaction, draft, cursor, wireDigest, mass};
    },
    async authenticateIntent(intent, {network = null} = {}) {
      check(intent && typeof intent === 'object' && HASH64.test(String(intent.txid ?? '')) && typeof intent.action === 'string', 'KASWIN_V3_INTENT');
      check(intent.profileId === profileId, 'KASWIN_V3_PROFILE_MISMATCH');
      if (network != null) check(intent.network === network, 'INTENT_SCOPE');
      const d = intent.draft;
      const tx = d?.transaction;
      check(d && tx && Array.isArray(tx.inputs) && Array.isArray(d.inputUtxos) && Array.isArray(d.authorizedInputIndices), 'INTENT_DRAFT_MISSING');
      check(referenceTxId(tx) === intent.txid, 'INTENT_TXID');
      const wire = txToRpc(tx);
      check(typeof intent.wireDigest === 'string' && HASH64.test(intent.wireDigest) && sha256Hex(jsonText(wire)) === intent.wireDigest, 'INTENT_CONTENT_CHANGED');
      const mass = massOf(d);
      check(mass.storageMass === BigInt(tx.storageMass ?? 0n), 'INTENT_STORAGE_MASS');
      check(d.inputUtxos.length === tx.inputs.length, 'INTENT_INPUT_COUNT');
      tx.inputs.forEach((inp, n) => {
        const u = d.inputUtxos[n];
        check(u?.outpoint?.transactionId === inp.previousOutpoint.transactionId && u.outpoint.index === inp.previousOutpoint.index, 'INTENT_OUTPOINT');
      });
      const inSum = d.inputUtxos.reduce((s, u) => s + BigInt(u.value), 0n);
      const outSum = tx.outputs.reduce((s, o) => s + BigInt(o.value), 0n);
      check(inSum - outSum === BigInt(d.fee), 'INTENT_FEE');
      await verifyOrdinarySignatures(d);
      return {wire, mass};
    },
    verifyIndexedSnapshot(doc) {
      check(doc && typeof doc === 'object' && doc.cid, 'KASWIN_V3_INDEXED_DOC');
      if (doc.profileId) check(doc.profileId === profileId, 'KASWIN_V3_PROFILE_MISMATCH');
      return doc;
    },
    materializeIndexedDocument(doc) {
      check(doc && typeof doc === 'object' && doc.cid, 'KASWIN_V3_INDEXED_DOC');
      if (doc.round) validateKaswinV3Round(doc.round, profile, {profileId});
      return doc.round ?? emptyKaswinV3Round({cid: doc.cid, settings: doc.settings, profileId});
    },
    buildPreparedIntent({prepared: p, signed, wallet = null, network = null, now = Date.now}) {
      const act = p.subAction ?? p.op?.action ?? 'UNKNOWN';
      const draft = signed.draft;
      return {
        status: 'PREPARED',
        action: act,
        txid: signed.txid,
        profileId,
        network: network ?? p.network ?? null,
        walletAddress: wallet?.address ?? p.walletAddress ?? null,
        wireDigest: signed.wireDigest ?? wireDigestOf(draft.transaction),
        cursor: signed.cursor ?? null,
        mass: signed.mass ?? p.mass ?? massOf(draft),
        draft,
        createdAtMs: typeof now === 'function' ? now() : now,
        kaswinCid: p.kaswinCid ?? null,
        roundId: p.roundId != null ? BigInt(p.roundId) : null,
        nextMgrState: p.nextMgrState ?? p.initMgrState ?? null,
        nextMgrRedeem: p.nextMgrRedeem ?? p.initMgrRedeem ?? null,
        nextShardState: p.nextShardState ?? p.initShardState ?? null,
        nextShardRedeem: p.nextShardRedeem ?? p.initShardRedeem ?? null,
        frozenShards: Array.isArray(p.frozenShards) ? p.frozenShards : null,
        dispatchedShards: Array.isArray(p.dispatchedShards) ? p.dispatchedShards : null,
        shardCid: p.shardCid ?? p.op?.shardCid ?? null,
        recIdx: act === 'CLAIM_REFUND' && p.op?.recIdx != null ? Number(p.op.recIdx) : null,
        proof: p.passAProof ?? null,
        drawResult: p.drawResult ?? null,
      };
    },
    createGenesisRound({prepared: p, signed, intent, wallet}) {
      const mgrOutIdx = 1; // CREATE_ROUND: out[0]=FACTORY', out[1]=M_OPEN
      const mgrSpk = p.transaction?.outputs?.[mgrOutIdx]?.scriptPublicKey ?? p.initMgrSpk ?? null;
      const initSt = p.initMgrState;
      const st = p.settings ?? p.op?.settings ?? {};
      const ticketPrice = BigInt(st.ticketPrice ?? initSt?.price ?? PRICE_MIN_KAS);
      const closeEligibleDaa = BigInt(st.closeEligibleDaa ?? st.closeDaa ?? initSt?.closeDaa ?? 0n);
      const assetCid = initSt?.assetCid ?? st.assetCid ?? ZERO32;
      const roundId = initSt?.roundId ?? p.roundId ?? 0n;
      return {
        protocol: KASWIN_V3_PROTOCOL_ID,
        cid: p.cid,
        profileId,
        source: 'created',
        terminal: null,
        halted: null,
        intent,
        manager: p.initMgrRedeem && mgrSpk ? {
          outpoint: {transactionId: signed.txid, index: mgrOutIdx},
          value: MANAGER_DEPOSIT,
          spk: mgrSpk,
          utxoDaa: 0n,
          daaScore: 0n,
          covenantId: p.kaswinCid,
          redeemScript: p.initMgrRedeem,
        } : null,
        frozen: [],
        receipts: [],
        pending: [],
        fees: 0n,
        settings: {
          ticketPrice,
          ticketCap: MAX_SHARDS * MAX_RECORDS_PER_SHARD,
          minTickets: MIN_DRAW_TICKETS,
          closeEligibleDaa,
          closeDaa: closeEligibleDaa,
          creatorPk: wallet.key,
          assetCid,
          execReward: initSt?.execReward ?? 0n,
        },
        bought: 0,
        step: 0,
        v3: {
          kaswinCid: p.kaswinCid,
          roundId: BigInt(roundId),
          assetCid,
          role: ROLE.M_OPEN,
          price: ticketPrice,
          execReward: initSt?.execReward ?? 0n,
          closeDaa: closeEligibleDaa,
          openedCount: 0,
          cursor: 0,
          remainingCount: 0,
          totalTickets: 0,
          decision: DECISION.UNDECIDED,
          creatorPk: wallet.key,
          winnerPk: null,
          shardCids: [],
          batchMeta: [],
          nodeVerified: false,
          shards: [],
        },
      };
    },
    canAttachIntent(round, intent) {
      return !round.intent && (!!round.manager || ['PAYOUT_EXECUTOR', 'PAYOUT_SELF', 'CLAIM_REFUND'].includes(intent.action));
    },
    shouldRemoveOnGenesisDiscard(round, intent) {
      return !round?.v3?.nodeVerified && !(round?.receipts?.length) && !(round?.pending?.length) && intent?.action === 'GENESIS';
    },
    /** Dual-mode sync for a single Kaswin v3 round:
     *  1) Primary: PR #1152/`getUtxosByCovenantIds` node-direct discovery (indexer-free).
     *  2) Fallback for standard public nodes (no PR #1152 yet): KCI `roundDetail` candidates
     *     authenticated locally via `verifyKaswinV3Redeem` + live `getUtxosByAddresses` on user's node (zero trust). */
    async syncRound({rpc = null, indexer = null, round = null, cid = null, net = null, fetcher = globalThis.fetch, expectPendingGenesis = false, skipIndexer = false} = {}) {
      const targetCid = cid ?? round?.cid;
      if (!rpc && round) {
        validateKaswinV3Round(round, profile, {profileId});
        return {round, changed: false, source: 'local'};
      }
      check(typeof targetCid === 'string' && HASH64.test(targetCid), 'KASWIN_V3_CID');
      const prefix = net?.addressPrefix ?? 'kaspatest';
      const restBase = restBaseOf(net);

      let det = null;
      let detFetched = false;
      const loadIndexerDetail = async () => {
        if (skipIndexer || detFetched || !indexer || typeof indexer.roundDetail !== 'function') return det;
        detFetched = true;
        try {
          const d = await indexer.roundDetail(targetCid);
          if (d?.profileId && d.profileId !== profileId) {
            throw Object.assign(new Error('UNSUPPORTED_PROFILE'), {code: 'UNSUPPORTED_PROFILE'});
          }
          det = d;
        } catch (e) {
          if (e?.code === 'UNSUPPORTED_PROFILE' || e?.message === 'UNSUPPORTED_PROFILE') throw e;
        }
        return det;
      };

      let kCid = round?.v3?.kaswinCid ?? discoveredHintByCid.get(targetCid)?.kaswinCid ?? resolveKaswinCid(net);
      const pinnedLocalKcid = !!kCid;
      if (!kCid) {
        await loadIndexerDetail();
        const detKcid = String(det?.protocolData?.kaswinCid ?? det?.summary?.protocolData?.kaswinCid ?? '').toLowerCase();
        if (HASH64.test(detKcid)) kCid = detKcid;
      }
      check(kCid && HASH64.test(kCid), 'KASWIN_V3_FACTORY_CID_REQUIRED');

      const prevV = round?.v3 ?? {};
      const prevShardMap = new Map();
      for (const s of (Array.isArray(prevV.shards) ? prevV.shards : [])) {
        if (s?.shardCid) prevShardMap.set(s.shardCid, s);
      }

      // Mode 1: use PR #1152 node-direct discovery when supported (or when no indexer is configured);
      // otherwise use Mode 2 (KCI candidates + standard `getUtxosByAddresses`) without probing unknown RPCs.
      let root = null;
      let nodeDirectOk = false;
      if (shouldTryCovenantRpc(rpc, indexer)) {
        try {
          root = await discoverKaswinV3Root({rpc, kaswinCid: kCid, profile, restBase, fetcher});
          covenantRpcSupport.set(rpc, true);
          nodeDirectOk = true;
        } catch {
          covenantRpcSupport.set(rpc, false);
          nodeDirectOk = false;
        }
      }

      let manager = null;
      let mgrState = null;
      let shards = [];
      let terminal = round?.terminal ?? null;
      let nodeVerified = false;
      let partial = false;
      let accepting = round?.accepting ?? null;
      let allShardCids = [];
      let syncSource = 'node';
      let kciReceipts = [];
      let kciCollectBatches = Array.isArray(prevV.collectBatches) ? prevV.collectBatches : [];
      let detDraw = round?.draw ?? null;
      let histState = null;

      if (nodeDirectOk) {
        const failedRoot = Array.isArray(root.failedUtxos) && root.failedUtxos.length > 0;
        const liveMgr = (root.activeRounds ?? []).find(m => v3RoundKey(kCid, m.state.roundId) === targetCid) ?? null;

        if (liveMgr) {
          mgrState = liveMgr.state;
          const d = BigInt(liveMgr.utxo.daa ?? liveMgr.utxo.utxoDaa ?? 0n);
          manager = {
            outpoint: liveMgr.utxo.outpoint,
            value: BigInt(liveMgr.utxo.value),
            spk: liveMgr.scriptPubKey ?? liveMgr.utxo.spk,
            utxoDaa: d,
            daaScore: d,
            daa: d,
            covenantId: kCid,
            redeemScript: liveMgr.redeem,
          };
          nodeVerified = true;
          terminal = null;
          // Preserve full shard roster across M_DISPATCH batches (where mgrState.shardCids pops dispatched heads).
          // If locally empty during M_DISPATCH and indexer is connected, opportunistically merge KCI's roster too.
          let kciRoster = [];
          if (mgrState.role === ROLE.M_DISPATCH && indexer && typeof indexer.roundDetail === 'function' && prevShardMap.size === 0) {
            try {
              await loadIndexerDetail();
              const dPd = det?.protocolData ?? det?.summary?.protocolData ?? {};
              if (Array.isArray(dPd.shardCids)) kciRoster.push(...dPd.shardCids);
              if (det?.shards && typeof det.shards === 'object') {
                kciRoster.push(...(Array.isArray(det.shards) ? det.shards.map(s => s?.shardCid) : Object.keys(det.shards)));
              }
            } catch {}
          }
          const rosterSet = new Set([
            ...(Array.isArray(prevV.shardCids) ? prevV.shardCids : []),
            ...prevShardMap.keys(),
            ...(Array.isArray(mgrState.shardCids) ? mgrState.shardCids : []),
            ...kciRoster.filter(c => HASH64.test(String(c ?? '').toLowerCase())).map(c => String(c).toLowerCase()),
          ]);
          allShardCids = [...rosterSet];
          if (allShardCids.length > 0) {
            const discovered = await discoverKaswinV3RoundShards({
              rpc,
              shardCids: allShardCids,
              assetCid: mgrState.assetCid,
              profile,
              restBase,
              fetcher,
            });
            const liveByCid = discovered.shards ?? new Map();
            const failedShardSet = new Set((discovered.failedShards ?? []).map(f => f?.utxo?.covenantId).filter(Boolean));
            const roundGuard = {kaswinCid: kCid, roundId: mgrState.roundId, assetCid: mgrState.assetCid, price: mgrState.price};
            if (failedShardSet.size > 0) {
              nodeVerified = false;
              partial = true;
            }
            shards = allShardCids.map(scid => {
              const hit = liveByCid.get(scid);
              const prev = prevShardMap.get(scid) ?? null;
              if (hit && shardBelongsToRound(hit.state, roundGuard)) return shardEntryFromDiscovered(scid, hit, prev);
              if (failedShardSet.has(scid)) {
                return prev ? {...prev, terminal: false} : {shardCid: scid, role: ROLE.S_OPEN, terminal: false, tickets: 0, recordCount: 0};
              }
              return prev ? {...prev, terminal: true} : {shardCid: scid, role: ROLE.S_FROZEN, terminal: true, tickets: 0, recordCount: 0};
            });
          } else {
            shards = [];
          }
          if (mgrState.role === ROLE.M_SEALED && (!accepting || round?.manager?.outpoint?.transactionId !== manager.outpoint.transactionId)) {
            accepting = await fetchAcceptingBlock({txid: manager.outpoint.transactionId, utxoDaa: d, rpc, net, fetcher});
          }
        } else {
          // Manager no longer live on node: NEVER guess PAID/REFUNDED/EMPTY from stale local prevV!
          // Always reconcile true final state via KCI or zero-trust chain history replay (FACTORY -> Manager chain).
          const isPendingGenesis = expectPendingGenesis || (round?.intent?.action === 'GENESIS' && !prevV.nodeVerified);
          if (failedRoot || isPendingGenesis) {
            nodeVerified = false;
            partial = failedRoot;
            manager = round?.manager ?? null;
            terminal = round?.terminal ?? null;
          } else {
            await loadIndexerDetail();
            if (det) {
              nodeDirectOk = false;
            } else {
              const hintedRid = prevV.roundId != null
                ? BigInt(prevV.roundId)
                : resolveRoundIdForTargetCid(kCid, targetCid, root?.factorySlots);
              const hist = hintedRid != null
                ? await recoverKaswinV3RoundHistory({
                    kaswinCid: kCid,
                    roundId: hintedRid,
                    factorySlots: root?.factorySlots ?? [],
                    profile,
                    net,
                    fetcher,
                  }).catch(() => null)
                : null;
              if (hist) {
                syncSource = 'node+rest';
                histState = hist.lastManager.state;
                kciReceipts = hist.receipts ?? [];
                if (Array.isArray(hist.collectBatches) && hist.collectBatches.length > 0) kciCollectBatches = hist.collectBatches;
                if (hist.draw) detDraw = {...(detDraw ?? {}), ...hist.draw};
                allShardCids = hist.shardCids ?? [];

                if (hist.emptyClosed && allShardCids.length === 0) {
                  terminal = 'EMPTY';
                  nodeVerified = true;
                  partial = false;
                } else if (allShardCids.length > 0 && hist.managerDispatchedAll) {
                  shards = allShardCids.map(scid => {
                    const sOpen = hist.sOpenByShardCid?.get(scid) ?? null;
                    return sOpen
                      ? {
                          shardCid: scid,
                          role: ROLE.S_FROZEN,
                          terminal: true,
                          tickets: Number(sOpen.shardTickets ?? 0),
                          recordCount: Number(sOpen.recordCount ?? sOpen.records?.length ?? 0),
                          records: sOpen.records ?? [],
                          frozenRecords: sOpen.records ?? [],
                        }
                      : {shardCid: scid, role: ROLE.S_FROZEN, terminal: true, tickets: 0, recordCount: 0};
                  });
                  terminal = histState.decision === DECISION.REFUND ? 'REFUNDED' : 'PAID';
                  nodeVerified = true;
                  partial = false;
                } else {
                  nodeVerified = false;
                  partial = true;
                }
              } else if (!round) {
                throw Object.assign(new Error('ROUND_NOT_FOUND'), {code: 'ROUND_NOT_FOUND'});
              } else {
                // Offline/no-REST fallback when local round already exists: probe known shards and ONLY declare terminal
                // if decision was already known (REFUND/PAYOUT) or round had 0 opened shards (EMPTY).
                const rosterSet = new Set([
                  ...(Array.isArray(prevV.shardCids) ? prevV.shardCids : []),
                  ...prevShardMap.keys(),
                ]);
                allShardCids = [...rosterSet];
                if (allShardCids.length > 0) {
                  const discovered = await discoverKaswinV3RoundShards({
                    rpc,
                    shardCids: allShardCids,
                    assetCid: prevV.assetCid ?? ZERO32,
                    profile,
                    restBase,
                    fetcher,
                  });
                  const liveByCid = discovered.shards ?? new Map();
                  const failedShardSet = new Set((discovered.failedShards ?? []).map(f => f?.utxo?.covenantId).filter(Boolean));
                  const hasFailedShards = failedShardSet.size > 0;
                  shards = allShardCids.map(scid => {
                    const hit = liveByCid.get(scid);
                    const prev = prevShardMap.get(scid) ?? null;
                    if (hit) return shardEntryFromDiscovered(scid, hit, prev);
                    if (failedShardSet.has(scid)) {
                      return prev ? {...prev, terminal: false} : {shardCid: scid, role: ROLE.S_FROZEN, terminal: false, tickets: 0, recordCount: 0};
                    }
                    return prev ? {...prev, terminal: true} : {shardCid: scid, role: ROLE.S_FROZEN, terminal: true, tickets: 0, recordCount: 0};
                  });
                  const anyLive = shards.some(s => !s.terminal);
                  const knownDecision = prevV.decision === DECISION.REFUND || prevV.decision === DECISION.PAYOUT || !!normPk(prevV.winnerPk);
                  if (hasFailedShards || anyLive || !knownDecision) {
                    nodeVerified = false;
                    partial = true;
                    manager = round?.manager ?? null;
                    terminal = round?.terminal ?? null;
                  } else {
                    nodeVerified = true;
                    terminal = prevV.decision === DECISION.REFUND ? 'REFUNDED' : 'PAID';
                  }
                } else if (prevV.openedCount === 0 && prevV.role === ROLE.M_OPEN) {
                  terminal = 'EMPTY';
                  nodeVerified = true;
                } else {
                  nodeVerified = false;
                  partial = true;
                  manager = round?.manager ?? null;
                  terminal = round?.terminal ?? null;
                }
              }
            }
          }
        }
      }

      // Mode 2: standard public node (`getUtxosByAddresses`) + KCI `roundDetail` (or indexer-free REST history) candidates (zero trust).
      if (!nodeDirectOk) {
        syncSource = 'indexer+node';
        await loadIndexerDetail();
        let restHist = null;
        if (!det) {
          let localMgrStillLive = false;
          if (round && !round.terminal && round.manager?.outpoint && round.manager?.spk) {
            try {
              const utxos = await commonUtxos(rpc, spkToAddress(round.manager.spk, prefix));
              localMgrStillLive = utxos.some(u =>
                u.outpoint?.transactionId === round.manager.outpoint.transactionId
                && u.outpoint?.index === round.manager.outpoint.index
              );
            } catch {}
          }
          if (!round || round.terminal || !localMgrStillLive) {
            const hintedRid = prevV.roundId != null
              ? BigInt(prevV.roundId)
              : resolveRoundIdForTargetCid(kCid, targetCid, []);
            if (hintedRid != null) {
              restHist = await recoverKaswinV3RoundHistory({
                kaswinCid: kCid,
                roundId: hintedRid,
                factorySlots: [],
                profile,
                net,
                fetcher,
              }).catch(() => null);
            }
            if (!restHist && !round) throw Object.assign(new Error('ROUND_NOT_FOUND'), {code: 'ROUND_NOT_FOUND'});
            if (restHist) {
              syncSource = 'node+rest';
              histState = restHist.lastManager.state;
              kciReceipts = restHist.receipts ?? [];
              if (Array.isArray(restHist.collectBatches) && restHist.collectBatches.length > 0) kciCollectBatches = restHist.collectBatches;
              if (restHist.draw) detDraw = {...(detDraw ?? {}), ...restHist.draw};
            }
          }
        }

        const detPd = det?.protocolData ?? det?.summary?.protocolData ?? {};
        // Never allow KCI to override an already-resolved local/configured kaswinCid.
        if (!pinnedLocalKcid) {
          const detKcid = String(detPd.kaswinCid ?? '').toLowerCase();
          if (HASH64.test(detKcid)) kCid = detKcid;
        }

        if (Array.isArray(det?.receipts)) {
          for (const rc of det.receipts) {
            const norm = normalizeIndexerReceipt(rc);
            if (norm) kciReceipts.push(norm);
          }
        }
        if (det?.draw && typeof det.draw === 'object' && HASH64.test(String(det.draw.txid ?? '').toLowerCase())) {
          const drawAb = String(det.draw.acceptingBlock ?? det.draw.accepting ?? '').toLowerCase();
          detDraw = {
            ...detDraw,
            txid: String(det.draw.txid).toLowerCase(),
            shard: Number(det.draw.shard ?? 0),
            record: Number(det.draw.record ?? 0),
            ticket: Number(det.draw.ticket ?? 0),
            ...(HASH64.test(drawAb) ? {acceptingBlock: drawAb} : {}),
          };
        }

        // Gather manager candidates (local + KCI + optional REST history), enforce v3RoundKey(kCid, state.roundId) === targetCid, then probe live on node.
        const mgrCandidates = [];
        let localMgrState = null;
        if (round?.manager?.redeemScript && round?.manager?.spk) {
          try {
            const vLocal = verifyKaswinV3Redeem(round.manager.redeemScript, profile, 'manager');
            if (vLocal.scriptPubKey.script === round.manager.spk.script && v3RoundKey(kCid, vLocal.state.roundId) === targetCid) {
              localMgrState = vLocal.state;
              mgrCandidates.push({
                key: 'mgr:local',
                covenantId: kCid,
                spk: vLocal.scriptPubKey,
                outpoint: round.manager.outpoint ?? null,
                redeem: round.manager.redeemScript,
                state: vLocal.state,
              });
            }
          } catch {}
        }
        const detMgr = parseIndexerManagerCandidate(det?.manager, kCid, profile, targetCid);
        if (detMgr) {
          mgrCandidates.push({
            key: 'mgr:kci',
            covenantId: kCid,
            spk: detMgr.scriptPubKey,
            outpoint: detMgr.utxo.outpoint,
            redeem: detMgr.redeem,
            state: detMgr.state,
          });
        } else if (restHist?.lastManager) {
          mgrCandidates.push({
            key: 'mgr:kci',
            covenantId: kCid,
            spk: restHist.lastManager.scriptPubKey,
            outpoint: restHist.lastManager.outpoint,
            redeem: restHist.lastManager.redeem,
            state: restHist.lastManager.state,
          });
        }

        // Resolve canonical expectedRoundId authenticated against targetCid (prevents cross-round shard injection).
        let expectedRoundId = localMgrState?.roundId ?? detMgr?.state?.roundId ?? restHist?.roundId ?? null;
        if (expectedRoundId == null && prevV.roundId != null && v3RoundKey(kCid, prevV.roundId) === targetCid) {
          expectedRoundId = BigInt(prevV.roundId);
        }
        if (expectedRoundId == null && discoveredHintByCid.get(targetCid)?.roundId != null) {
          const hRid = BigInt(discoveredHintByCid.get(targetCid).roundId);
          if (v3RoundKey(kCid, hRid) === targetCid) expectedRoundId = hRid;
        }
        if (expectedRoundId == null && detPd.roundId != null) {
          try {
            const dRid = BigInt(detPd.roundId);
            if (v3RoundKey(kCid, dRid) === targetCid) expectedRoundId = dRid;
          } catch {}
        }
        const roundGuard = {
          kaswinCid: kCid,
          roundId: expectedRoundId,
          targetCid,
          assetCid: localMgrState?.assetCid ?? detMgr?.state?.assetCid ?? prevV.assetCid ?? null,
          price: localMgrState?.price ?? detMgr?.state?.price ?? prevV.price ?? null,
        };

        // Gather shard candidates from local store + KCI `det.shards`, filtering every candidate by round ownership.
        const detShardRawMap = new Map();
        if (Array.isArray(det?.shards)) {
          for (const s of det.shards) {
            if (s?.shardCid && HASH64.test(String(s.shardCid).toLowerCase())) detShardRawMap.set(String(s.shardCid).toLowerCase(), s);
          }
        } else if (det?.shards && typeof det.shards === 'object') {
          for (const [scid, s] of Object.entries(det.shards)) {
            if (HASH64.test(scid.toLowerCase())) detShardRawMap.set(scid.toLowerCase(), s);
          }
        }

        const parsedKciShards = new Map();
        for (const [scid, rawSh] of detShardRawMap.entries()) {
          const kciParsed = parseIndexerShardCandidate(scid, rawSh, profile, roundGuard);
          if (kciParsed) parsedKciShards.set(scid, kciParsed);
        }
        if (restHist?.dispatchedShards) {
          for (const [scid, disp] of restHist.dispatchedShards.entries()) {
            if (!parsedKciShards.has(scid)) {
              parsedKciShards.set(scid, {
                ...disp,
                records: disp.state?.records ?? restHist.sOpenByShardCid?.get(scid)?.records ?? [],
                tickets: Number(disp.state?.shardTickets ?? restHist.sOpenByShardCid?.get(scid)?.shardTickets ?? 0),
                recordCount: Number(disp.state?.recordCount ?? restHist.sOpenByShardCid?.get(scid)?.recordCount ?? 0),
                role: disp.state?.role,
              });
            }
          }
        }

        const rosterSet = new Set([
          ...(Array.isArray(prevV.shardCids) ? prevV.shardCids : []),
          ...prevShardMap.keys(),
          ...(Array.isArray(localMgrState?.shardCids) ? localMgrState.shardCids : []),
          ...(Array.isArray(detMgr?.state?.shardCids) ? detMgr.state.shardCids : []),
          ...(Array.isArray(restHist?.shardCids) ? restHist.shardCids : []),
          // Only admit detPd.shardCids or KCI shard keys when verified to belong to this round or already in local/manager roster.
          ...[...parsedKciShards.keys()].filter(scid => parsedKciShards.get(scid)?.state != null),
        ]);
        allShardCids = [...rosterSet].filter(c => HASH64.test(String(c ?? '').toLowerCase())).map(c => c.toLowerCase());

        const shardProbeList = [];
        for (const scid of allShardCids) {
          const prev = prevShardMap.get(scid) ?? null;
          const kciParsed = parsedKciShards.get(scid) ?? null;

          if (prev?.redeem && prev?.spk) {
            try {
              const vPrev = verifyKaswinV3Redeem(prev.redeem, profile, 'shard');
              if (vPrev.scriptPubKey.script === prev.spk.script && shardBelongsToRound(vPrev.state, roundGuard)) {
                shardProbeList.push({
                  key: `sh:local:${scid}`,
                  shardCid: scid,
                  covenantId: scid,
                  spk: vPrev.scriptPubKey,
                  outpoint: prev.outpoint ?? null,
                  redeem: prev.redeem,
                  state: vPrev.state,
                });
              }
            } catch {}
          }
          if (kciParsed?.redeem && kciParsed?.scriptPubKey && kciParsed?.state) {
            shardProbeList.push({
              key: `sh:kci:${scid}`,
              shardCid: scid,
              covenantId: scid,
              spk: kciParsed.scriptPubKey,
              outpoint: kciParsed.utxo?.outpoint ?? null,
              redeem: kciParsed.redeem,
              state: kciParsed.state,
            });
          }
        }

        const liveMap = await probeCandidatesOnNode(rpc, [...mgrCandidates, ...shardProbeList], prefix);

        // Pick live manager (prefer local if still live to prevent lagging-indexer rollback; else KCI live hit).
        const localMgrHit = liveMap.get('mgr:local');
        const kciMgrHit = liveMap.get('mgr:kci');
        const chosenMgrCand = localMgrHit
          ? mgrCandidates.find(c => c.key === 'mgr:local')
          : (kciMgrHit ? mgrCandidates.find(c => c.key === 'mgr:kci') : null);
        const chosenMgrHit = localMgrHit ?? kciMgrHit ?? null;

        if (chosenMgrCand && chosenMgrHit) {
          mgrState = chosenMgrCand.state;
          const d = BigInt(chosenMgrHit.daa ?? chosenMgrHit.utxoDaa ?? 0n);
          manager = {
            outpoint: chosenMgrHit.outpoint,
            value: BigInt(chosenMgrHit.value),
            spk: chosenMgrHit.spk ?? chosenMgrCand.spk,
            utxoDaa: d,
            daaScore: d,
            daa: d,
            covenantId: kCid,
            redeemScript: chosenMgrCand.redeem,
          };
          terminal = null;
          nodeVerified = true;
        }

        const detTerminalRaw = det?.terminal ?? det?.summary?.terminal ?? null;
        const detTerminal = detTerminalRaw === 'EMPTY_CLOSED'
          ? 'EMPTY'
          : detTerminalRaw === 'SETTLED'
            ? 'PAID'
            : (['EMPTY', 'PAID', 'REFUNDED'].includes(detTerminalRaw) ? detTerminalRaw : null);
        const kciConfirmedSettled = !manager
          && (detTerminal === 'PAID' || detTerminal === 'REFUNDED')
          && kciReceipts.some(rc => ['PAYOUT_SELF', 'PAYOUT_EXECUTOR', 'CLAIM_REFUND', 'REFUND_ALL'].includes(rc.action));

        // Reconcile each shard independently against live node hits (zero trust on unprobed KCI `terminal`).
        let unprobedShard = false;
        shards = allShardCids.map(scid => {
          const prev = prevShardMap.get(scid) ?? null;
          const kciSh = parsedKciShards.get(scid) ?? null;
          const localHit = liveMap.get(`sh:local:${scid}`);
          const kciHit = liveMap.get(`sh:kci:${scid}`);
          const chosenCand = localHit
            ? shardProbeList.find(c => c.key === `sh:local:${scid}`)
            : (kciHit ? shardProbeList.find(c => c.key === `sh:kci:${scid}`) : null);
          const chosenHit = localHit ?? kciHit ?? null;
          if (chosenCand && chosenHit) {
            const d = BigInt(chosenHit.daa ?? chosenHit.utxoDaa ?? 0n);
            return shardEntryFromDiscovered(
              scid,
              {
                state: chosenCand.state,
                redeem: chosenCand.redeem,
                scriptPubKey: chosenCand.spk,
                utxo: {outpoint: chosenHit.outpoint, value: chosenHit.value, spk: chosenHit.spk ?? chosenCand.spk, daa: d, utxoDaa: d, covenantId: scid},
              },
              prev ?? kciSh,
            );
          }

          // No live hit on node: confirmed terminal if already terminal, OR popped from live M_SETTLE queue,
          // OR probed S_FROZEN while M_SETTLE itself was also probed spent (or KCI/restHist confirmed settled all).
          const probedCands = shardProbeList.filter(c => c.shardCid === scid);
          const poppedFromLiveSettle = mgrState?.role === ROLE.M_SETTLE && !(mgrState.shardCids ?? []).includes(scid);
          const probedSettleMgrSpent = !manager && mgrCandidates.some(c => c.state?.role === ROLE.M_SETTLE);
          const probedFrozenSpent = probedCands.some(c => c.state?.role === ROLE.S_FROZEN);
          const alreadyConfirmedTerminal = prev?.terminal === true;
          const isConfirmedTerminal = alreadyConfirmedTerminal
            || poppedFromLiveSettle
            || (probedSettleMgrSpent && probedFrozenSpent)
            || (kciConfirmedSettled && probedFrozenSpent)
            || restHist?.managerDispatchedAll === true;
          if (!isConfirmedTerminal) unprobedShard = true;

          const base = prev ?? kciSh;
          return base
            ? {
                ...base,
                spk: base.spk ?? base.scriptPubKey ?? null,
                outpoint: base.outpoint ?? base.utxo?.outpoint ?? null,
                terminal: isConfirmedTerminal,
              }
            : {shardCid: scid, role: ROLE.S_FROZEN, terminal: isConfirmedTerminal, tickets: 0, recordCount: 0};
        });

        const expectedOpenedCount = Math.max(
          Number(mgrState?.openedCount ?? 0),
          Number(localMgrState?.openedCount ?? 0),
          Number(prevV.openedCount ?? 0),
          Number(detPd.openedCount ?? 0),
          Number(restHist?.shardCids?.length ?? 0),
        );
        if (allShardCids.length < expectedOpenedCount) unprobedShard = true;

        const anyShardLive = shards.some(s => !s.terminal);
        const isPendingGenesis = expectPendingGenesis || (round?.intent?.action === 'GENESIS' && !prevV.nodeVerified);
        const localEmptyCloseReceipt = (round?.receipts ?? []).some(
          rc => rc?.action === 'EMPTY_CLOSE' && (rc.accepted === true || rc.candidate === true),
        );
        const hasEmptyCloseEvidence = (detTerminal === 'EMPTY' || restHist?.emptyClosed === true || localEmptyCloseReceipt)
          && expectedOpenedCount === 0
          && (mgrCandidates.some(c => c.state?.role === ROLE.M_OPEN) || kciReceipts.some(rc => rc.action === 'EMPTY_CLOSE') || localEmptyCloseReceipt);

        if (!manager) {
          if (anyShardLive) {
            // In 11-template M_SETTLE DAG, live S_OPEN / S_FROZEN ALWAYS implies a live manager (KCI is lagging).
            manager = round?.manager ?? null;
            terminal = null;
            nodeVerified = false;
            partial = true;
          } else if (isPendingGenesis || unprobedShard) {
            manager = round?.manager ?? null;
            terminal = round?.terminal ?? null;
            nodeVerified = false;
            partial = unprobedShard;
          } else if (expectedOpenedCount > 0 && allShardCids.length >= expectedOpenedCount && shards.every(s => s.terminal === true)) {
            const effectiveDecision = Number(histState?.decision ?? detPd.decision ?? prevV.decision ?? 0);
            const isRef = effectiveDecision === DECISION.REFUND || detTerminal === 'REFUNDED';
            const isPaid = effectiveDecision === DECISION.PAYOUT || detTerminal === 'PAID' || !!normPk(histState?.winnerPk ?? detPd.winnerPk ?? prevV.winnerPk ?? null);
            if (isRef) {
              terminal = 'REFUNDED';
              nodeVerified = true;
            } else if (isPaid) {
              terminal = 'PAID';
              nodeVerified = true;
            } else {
              manager = round?.manager ?? null;
              terminal = round?.terminal ?? null;
              nodeVerified = false;
              partial = true;
            }
          } else if (hasEmptyCloseEvidence) {
            terminal = 'EMPTY';
            nodeVerified = true;
          } else if (round?.terminal) {
            terminal = round.terminal;
            nodeVerified = true;
          } else {
            manager = round?.manager ?? null;
            terminal = round?.terminal ?? null;
            nodeVerified = false;
            partial = true;
          }
        } else if (unprobedShard) {
          nodeVerified = false;
          partial = true;
        }

        if (mgrState?.role === ROLE.M_SEALED && (!accepting || round?.manager?.outpoint?.transactionId !== manager?.outpoint?.transactionId)) {
          const headAb = String(det?.head?.acceptingBlock ?? '').toLowerCase();
          const rcAb = kciReceipts.find(rc => rc.txid === manager.outpoint.transactionId && rc.acceptingBlock)?.acceptingBlock ?? null;
          accepting = (det?.head?.txid?.toLowerCase() === manager.outpoint.transactionId && HASH64.test(headAb))
            ? headAb
            : (rcAb ?? await fetchAcceptingBlock({txid: manager.outpoint.transactionId, utxoDaa: manager.utxoDaa, rpc, indexer, net, fetcher}));
        }

        const verifiedBatches = mgrState?.batchMeta?.length
          ? parseAndVerifyCollectBatches(det?.collectBatches, mgrState.batchMeta)
          : [];
        const displayBatches = !mgrState?.batchMeta?.length
          ? parseDisplayCollectBatches(det?.collectBatches, expectedRoundId)
          : [];
        kciCollectBatches = verifiedBatches.length > 0
          ? serializeCollectBatches(verifiedBatches)
          : (mgrState?.batchMeta?.length
            ? serializeCollectBatches(parseAndVerifyCollectBatches(prevV.collectBatches, mgrState.batchMeta))
            : (displayBatches.length > 0
              ? displayBatches
              : (Array.isArray(prevV.collectBatches) && prevV.collectBatches.length > 0 ? prevV.collectBatches : [])));
      } else if (indexer && typeof indexer.roundDetail === 'function') {
        // Opportunistic read-only enrichment (receipts & cryptographically verified collectBatches) alongside PR #1152 node.
        try {
          await loadIndexerDetail();
          if (Array.isArray(det?.receipts)) {
            for (const rc of det.receipts) {
              const norm = normalizeIndexerReceipt(rc);
              if (norm) kciReceipts.push(norm);
            }
          }
          if (det?.draw && typeof det.draw === 'object' && HASH64.test(String(det.draw.txid ?? '').toLowerCase())) {
            const drawAb = String(det.draw.acceptingBlock ?? det.draw.accepting ?? '').toLowerCase();
            detDraw = {
              ...detDraw,
              txid: String(det.draw.txid).toLowerCase(),
              shard: Number(det.draw.shard ?? 0),
              record: Number(det.draw.record ?? 0),
              ticket: Number(det.draw.ticket ?? 0),
              ...(HASH64.test(drawAb) ? {acceptingBlock: drawAb} : {}),
            };
          }
          const verifiedBatches = mgrState?.batchMeta?.length
            ? parseAndVerifyCollectBatches(det?.collectBatches, mgrState.batchMeta)
            : [];
          if (verifiedBatches.length > 0) kciCollectBatches = serializeCollectBatches(verifiedBatches);
          if (!accepting && mgrState?.role === ROLE.M_SEALED && manager?.outpoint?.transactionId) {
            const headAb = String(det?.head?.acceptingBlock ?? '').toLowerCase();
            if (det?.head?.txid?.toLowerCase() === manager.outpoint.transactionId && HASH64.test(headAb)) accepting = headAb;
          }
        } catch {}
      }

      const detPd = det?.protocolData ?? det?.summary?.protocolData ?? {};
      const role = mgrState?.role ?? (terminal ? null : (prevV.role ?? (detPd.role != null ? Number(detPd.role) : (histState?.role ?? null))));
      const assetCid = String(mgrState?.assetCid ?? histState?.assetCid ?? prevV.assetCid ?? detPd.assetCid ?? ZERO32).toLowerCase();
      const price = BigInt(mgrState?.price ?? histState?.price ?? prevV.price ?? det?.summary?.ticketPrice ?? round?.settings?.ticketPrice ?? PRICE_MIN_KAS);
      const execReward = BigInt(mgrState?.execReward ?? histState?.execReward ?? prevV.execReward ?? detPd.execReward ?? 0n);
      const closeDaa = BigInt(mgrState?.closeDaa ?? histState?.closeDaa ?? prevV.closeDaa ?? detPd.closeDaa ?? round?.settings?.closeDaa ?? 0n);
      const unlockDaa = BigInt(mgrState?.unlockDaa ?? histState?.unlockDaa ?? prevV.unlockDaa ?? detPd.unlockDaa ?? 0n);
      const creatorPk = mgrState?.creatorPk ?? histState?.creatorPk ?? prevV.creatorPk ?? detPd.creatorPk ?? round?.settings?.creatorPk ?? ZERO32;
      const winnerPk = normPk(mgrState?.winnerPk ?? histState?.winnerPk ?? detPd.winnerPk ?? prevV.winnerPk ?? null);
      const decision = Number(mgrState?.decision ?? (histState?.decision ?? detPd.decision ?? prevV.decision ?? 0));
      const openedCount = Number(Math.max(Number(mgrState?.openedCount ?? 0), Number(histState?.openedCount ?? 0), Number(prevV.openedCount ?? 0), Number(detPd.openedCount ?? 0), allShardCids.length, shards.length));
      const cursor = Number(mgrState?.cursor ?? detPd.cursor ?? prevV.cursor ?? 0);
      const remainingCount = mgrState ? Number(mgrState.remainingCount ?? 0) : 0;
      const shardTicketSum = shards.reduce((sum, s) => sum + Number(s?.tickets ?? 0), 0);
      const totalTickets = Math.max(Number(mgrState?.totalTickets ?? 0n), Number(histState?.totalTickets ?? 0n), shardTicketSum, Number(det?.summary?.ticketsSold ?? 0), Number(prevV.totalTickets ?? 0));
      const shardCids = mgrState?.role === ROLE.M_SETTLE
        ? [...(mgrState.shardCids ?? [])]
        : (allShardCids.length > 0 ? allShardCids : (mgrState?.shardCids ? [...mgrState.shardCids] : (prevV.shardCids ?? [])));
      const roundId = mgrState?.roundId ?? histState?.roundId ?? prevV.roundId ?? (detPd.roundId != null ? BigInt(detPd.roundId) : (discoveredHintByCid.get(targetCid)?.roundId ?? roundIdHintByCid.get(targetCid) ?? 0n));

      const pendingList = Array.isArray(round?.pending) ? round.pending : [];
      const pendingTxids = new Set(pendingList.map(p => p?.txid).filter(Boolean));
      const prevReceipts = Array.isArray(round?.receipts) ? round.receipts : [];
      const mergedReceipts = mergeReceipts(prevReceipts, kciReceipts, {
        pendingTxids,
        excludeTxid: round?.intent?.txid ?? null,
      });
      const nextStep = (expectPendingGenesis || round?.intent?.action === 'GENESIS') && !nodeVerified && !terminal
        ? 0
        : Math.max(1, Number(round?.step ?? 0), mergedReceipts.length);

      const nextRound = {
        protocol: KASWIN_V3_PROTOCOL_ID,
        cid: targetCid,
        profileId,
        source: round?.source ?? syncSource,
        terminal,
        halted: round?.halted ?? null,
        intent: round?.intent ?? null,
        manager,
        frozen: [],
        receipts: mergedReceipts,
        pending: pendingList,
        fees: BigInt(round?.fees ?? 0n),
        accepting,
        ...(detDraw ? {draw: detDraw} : {}),
        settings: {
          ticketPrice: price,
          ticketCap: MAX_SHARDS * MAX_RECORDS_PER_SHARD,
          minTickets: MIN_DRAW_TICKETS,
          closeEligibleDaa: closeDaa,
          closeDaa,
          creatorPk,
          assetCid,
          execReward,
        },
        bought: totalTickets,
        step: nextStep,
        v3: {
          kaswinCid: kCid,
          roundId: BigInt(roundId),
          assetCid,
          role,
          price,
          execReward,
          closeDaa,
          unlockDaa,
          openedCount,
          cursor,
          remainingCount,
          totalTickets,
          decision,
          creatorPk,
          winnerPk,
          shardCids,
          batchMeta: mgrState?.batchMeta ?? prevV.batchMeta ?? [],
          ...(kciCollectBatches.length > 0 ? {collectBatches: kciCollectBatches} : {}),
          nodeVerified,
          shards,
        },
      };
      return {round: nextRound, changed: true, partial, source: syncSource};
    },
    /** Controller-facing transaction preparation with live UTXO verification & review metadata. */
    async prepareForController({rpc, indexer = null, round = null, choice, wallet, feerate, reserved = new Set(), net = null, fetcher = globalThis.fetch}) {
      const prefix = net?.addressPrefix ?? 'kaspatest';
      const uiAction = choice.action;
      const restBase = restBaseOf(net);
      const preparedCursorP = rpc && typeof rpc.call === 'function'
        ? Promise.resolve().then(() => rpc.call('getSink')).then(r => (typeof r?.sink === 'string' && HASH64.test(r.sink) ? r.sink : null)).catch(() => null)
        : Promise.resolve(null);

      if (uiAction === 'GENESIS') {
        const kCid = resolveKaswinCid(net);
        check(kCid && HASH64.test(kCid), 'KASWIN_V3_FACTORY_CID_REQUIRED');
        const st = choice.settings;
        const [factorySlots, kasUtxos, nowDaa] = await Promise.all([
          (async () => {
            if (shouldTryCovenantRpc(rpc, indexer)) {
              try {
                const root = await discoverKaswinV3Root({rpc, kaswinCid: kCid, profile, restBase, fetcher});
                covenantRpcSupport.set(rpc, true);
                if (Array.isArray(root.factorySlots) && root.factorySlots.length > 0) return root.factorySlots;
              } catch {
                covenantRpcSupport.set(rpc, false);
              }
            }
            return discoverFactorySlotsFallback({rpc, indexer, kaswinCid: kCid, profile, prefix});
          })(),
          selectKasFunding(rpc, wallet, reserved),
          st?.nowDaa != null ? Promise.resolve(BigInt(st.nowDaa)) : rpc.currentDaa(),
        ]);
        const liveSlot = (factorySlots ?? [])
          .filter(f => !reserved.has(`${f.utxo.outpoint.transactionId}:${f.utxo.outpoint.index}`))
          .sort((a, b) => (a.state.nextRoundId < b.state.nextRoundId ? -1 : 1))[0];
        check(liveSlot, 'KASWIN_V3_NO_FACTORY_SLOT');
        const assetCid = String(choice.assetCid ?? ZERO32).toLowerCase();
        check(HASH64.test(assetCid), 'KASWIN_V3_ASSET_CID');
        const isKas = isKasAssetCid(assetCid);
        if (!isKas) check(assetCid !== kCid, 'KASWIN_V3_ASSET_EQ_KASWIN');
        const price = BigInt(st.ticketPrice);
        const execReward = choice.execReward != null
          ? BigInt(choice.execReward)
          : (isKas ? (price >= PRICE_MIN_KAS ? DEFAULT_KAS_EXEC_REWARD : 0n) : DEFAULT_KCC20_EXEC_REWARD);
        const safeNowDaa = nowDaa > 10n ? nowDaa - 10n : (nowDaa > 1n ? nowDaa - 1n : nowDaa);
        const rawCloseDaa = BigInt(st.closeEligibleDaa);
        const maxCloseDaa = safeNowDaa + MAX_DURATION_DAA;
        const safeCloseDaa = rawCloseDaa > maxCloseDaa ? maxCloseDaa : rawCloseDaa;
        const prepared = this.prepareOperation({
          action: 'CREATE_ROUND',
          factoryUtxo: liveSlot.utxo,
          factoryRedeem: liveSlot.redeem,
          kaswinCid: kCid,
          assetCid,
          creatorPk: wallet.key,
          price,
          execReward,
          closeDaa: safeCloseDaa,
          nowDaa: safeNowDaa,
          fundingUtxos: kasUtxos,
          changeSpk: wallet.spk,
          feerate,
          net,
        });
        const roundCid = v3RoundKey(kCid, liveSlot.state.nextRoundId);
        const auth = new Set(prepared.authorizedInputIndices ?? []);
        const asset = resolveV3Asset(assetCid, {net, knownAssets: assetTable});
        const cursor = await preparedCursorP;
        return {
          ...prepared,
          ...(cursor ? {cursor} : {}),
          cid: roundCid,
          roundCid,
          kaswinCid: kCid,
          roundId: liveSlot.state.nextRoundId,
          asset,
          network: net?.networkId ?? null,
          feerate: String(feerate),
          op: choice,
          settings: st,
          targetCount: 0,
          subAction: 'GENESIS',
          review: {
            txid: prepared.txid,
            fee: prepared.fee,
            assetDeltas: prepared.assetDeltas,
            inputs: (prepared.inputUtxos ?? []).map((u, idx) => ({
              index: idx,
              value: BigInt(u.value ?? 0n),
              kind: auth.has(idx) ? '需签名（你的钱包）' : '合约 UTXO',
            })),
            outputs: buildReviewOutputs({action: 'GENESIS', outputs: prepared.transaction?.outputs, wallet, kaswinCid: kCid, isKas, asset}),
          },
        };
      }

      check(round && round.v3, 'ROUND_NOT_FOUND');
      check(!round.terminal, 'ROUND_TERMINAL');
      const v = round.v3;
      const kCid = v.kaswinCid ?? resolveKaswinCid(net);
      check(kCid && HASH64.test(kCid), 'KASWIN_V3_FACTORY_CID_REQUIRED');
      const assetCid = v.assetCid ?? ZERO32;
      const isKas = isKasAssetCid(assetCid);
      const asset = resolveV3Asset(assetCid, {net, knownAssets: assetTable});
      const shards = Array.isArray(v.shards) ? v.shards : [];

      const loadLiveManager = async () => {
        check(round.manager?.outpoint && round.manager?.spk && round.manager?.redeemScript, 'STALE_INPUT');
        const verified = verifyKaswinV3Redeem(round.manager.redeemScript, profile, 'manager');
        check(verified.scriptPubKey.script === round.manager.spk.script, 'KASWIN_V3_SPK_MISMATCH');
        const utxos = await commonUtxos(rpc, spkToAddress(round.manager.spk, prefix));
        const hit = utxos.find(u =>
          u.covenantId === kCid
          && u.outpoint?.transactionId === round.manager.outpoint.transactionId
          && u.outpoint?.index === round.manager.outpoint.index
        );
        check(hit, 'STALE_INPUT');
        const d = hit.daa ?? hit.utxoDaa ?? round.manager.utxoDaa ?? 0n;
        return {
          utxo: {outpoint: hit.outpoint, value: hit.value, spk: hit.spk ?? round.manager.spk, daa: d, utxoDaa: d, covenantId: kCid},
          redeem: round.manager.redeemScript,
          state: verified.state,
        };
      };

      let subAction = uiAction;
      let prepared;
      let targetCount = 0;

      if (uiAction === 'BUY') {
        const qty = Number(choice.quantity);
        check(Number.isInteger(qty) && qty >= 1, 'QUANTITY');
        const targetShardCid = choice.shardCid || null;
        const loadKcc20Owner = async () => {
          if (isKas) return [];
          check(defaultSuffix, 'KASWIN_V3_KCC20_SUFFIX_REQUIRED');
          const cost = BigInt(qty) * BigInt(v.price);
          const maxKccInputs = targetShardCid ? 2 : 3;
          let disc = {cells: [], source: null};
          if (shouldTryCovenantRpc(rpc, indexer)) {
            try {
              disc = await discoverOwnerKcc20UtxosFromNode({
                rpc,
                assetCid,
                ownerPk: wallet.key,
                kcc20Suffix: defaultSuffix,
                restBase,
                prefix,
                fetcher,
              });
              covenantRpcSupport.set(rpc, true);
            } catch {
              covenantRpcSupport.set(rpc, false);
            }
          }
          if (!disc.cells?.length && net?.key === 'mainnet') {
            disc = await discoverOwnerKcc20Utxos({
              rpc,
              ownerPk: wallet.key,
              kusdtCid: assetCid,
              kcc20Suffix: defaultSuffix,
              net,
              fetcher,
            });
          }
          const avail = (disc.cells ?? []).filter(c => !reserved.has(`${c.outpoint.transactionId}:${c.outpoint.index}`));
          const picked = selectKcc20Cells(avail, cost, maxKccInputs);
          if (!picked.selected.length) {
            if (!disc.source && !avail.length) {
              throw Object.assign(
                new Error(`当前节点不支持合约直连发现且未配置 ${asset.symbol}（${assetCid.slice(0, 10)}…）的代币 UTXO 发现源，无法自动选取该 KCC-20 票款输入。`),
                {code: 'USER'},
              );
            }
            if (picked.totalBalance < cost) {
              throw Object.assign(
                new Error(`当前钱包可用 ${asset.symbol} 余额不足：余额 ${formatAssetAmount(picked.totalBalance, asset)} ${asset.symbol}，本次需要 ${formatAssetAmount(cost, asset)} ${asset.symbol}。`),
                {code: 'USER'},
              );
            }
            throw Object.assign(
              new Error(`当前钱包 ${asset.symbol} 分散在过多小额 UTXO 中（单笔最多合并 ${maxKccInputs} 个输入，最多凑出 ${formatAssetAmount(picked.maxReachable, asset)} ${asset.symbol}），请先合并一笔后再试。`),
              {code: 'USER'},
            );
          }
          return picked.selected;
        };
        if (!targetShardCid) {
          const openShards = shards.filter(s => !s.terminal && s.role === ROLE.S_OPEN && Number(s.recordCount ?? 0) < MAX_RECORDS_PER_SHARD);
          if (openShards.length >= MAX_ACTIVE_OPEN_SHARDS) {
            throw Object.assign(
              new Error(`当前已有 ${openShards.length} 个未满活动分片（上限 ${MAX_ACTIVE_OPEN_SHARDS} 个），请从已有分片购票（免 ${isKas ? 2 : 4} KAS 押金）。`),
              {code: 'USER', safeCode: 'MAX_ACTIVE_SHARDS'},
            );
          }
          const [mgr, kasUtxos, buyerKcc20Utxos] = await Promise.all([loadLiveManager(), selectKasFunding(rpc, wallet, reserved), loadKcc20Owner()]);
          subAction = 'OPEN_SHARD';
          prepared = this.prepareOperation({
            action: 'OPEN_SHARD',
            managerUtxo: mgr.utxo,
            managerRedeem: mgr.redeem,
            kaswinCid: kCid,
            assetCid,
            price: v.price,
            qty,
            buyerPk: wallet.key,
            fundingUtxos: kasUtxos,
            ...(!isKas ? {buyerKcc20Utxos, kcc20Suffix: defaultSuffix} : {}),
            changeSpk: wallet.spk,
            feerate,
            net,
          });
        } else {
          const sh = shards.find(s => s.shardCid === targetShardCid);
          check(sh?.outpoint && sh?.redeem && sh?.spk, 'STALE_INPUT');
          const vaultAmt = !isKas ? BigInt(sh.tickets) * BigInt(v.price) : 0n;
          const ev = !isKas ? kcc20RedeemAndSpk({amount: vaultAmt, owner: sh.shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID}, defaultSuffix) : null;
          const [shUtxos, kasUtxos, buyerKcc20Utxos, vUtxos] = await Promise.all([
            commonUtxos(rpc, spkToAddress(sh.spk, prefix)),
            selectKasFunding(rpc, wallet, reserved),
            loadKcc20Owner(),
            ev ? commonUtxos(rpc, spkToAddress(ev.scriptPubKey, prefix)) : Promise.resolve(null),
          ]);
          const shHit = shUtxos.find(u => u.outpoint?.transactionId === sh.outpoint.transactionId && u.outpoint?.index === sh.outpoint.index);
          check(shHit, 'STALE_INPUT');
          let vaultUtxo = null;
          let vaultRedeem = null;
          if (!isKas && ev) {
            const vHit = vUtxos.find(u => !u.isCoinbase && u.covenantId === assetCid && u.spk?.script === ev.scriptPubKey.script && u.value === SHARD_VAULT_DEPOSIT);
            check(vHit, 'STALE_INPUT');
            vaultUtxo = {...vHit, amount: vaultAmt, redeem: ev.redeem};
            vaultRedeem = ev.redeem;
          }
          subAction = 'BUY';
          prepared = this.prepareOperation({
            action: 'BUY',
            shardUtxo: {outpoint: shHit.outpoint, value: shHit.value, spk: shHit.spk ?? sh.spk, daa: shHit.daa ?? 0n, covenantId: sh.shardCid},
            shardRedeem: sh.redeem,
            shardCid: sh.shardCid,
            assetCid,
            price: v.price,
            qty,
            buyerPk: wallet.key,
            fundingUtxos: kasUtxos,
            ...(!isKas ? {vaultUtxo, vaultRedeem, buyerKcc20Utxos, kcc20Suffix: defaultSuffix} : {}),
            changeSpk: wallet.spk,
            feerate,
            net,
          });
        }
      } else if (uiAction === 'CLOSE') {
        const preKasP = v.role === ROLE.M_OPEN
          ? selectKasFunding(rpc, wallet, reserved).then(value => ({ok: true, value}), err => ({ok: false, err}))
          : null;
        const unwrapPreKas = async () => {
          if (!preKasP) return selectKasFunding(rpc, wallet, reserved);
          const r = await preKasP;
          if (!r.ok) throw r.err;
          return r.value;
        };
        const preCollectCids = (v.role === ROLE.M_COLLECT && Array.isArray(v.shardCids) && !shouldTryCovenantRpc(rpc, indexer))
          ? v.shardCids.slice(Number(v.cursor ?? 0), Number(v.cursor ?? 0) + 8)
          : null;
        const preCollectGuard = preCollectCids?.length
          ? {kaswinCid: kCid, roundId: BigInt(v.roundId ?? 0n), assetCid, price: BigInt(v.price ?? 0n)}
          : null;
        const preCollectFbP = preCollectCids?.length
          ? probeShardsFallback({rpc, indexer, roundCid: round.cid, shardCids: preCollectCids, existingShards: shards, profile, prefix, roundGuard: preCollectGuard}).catch(() => null)
          : null;
        const mgr = await loadLiveManager();
        if (mgr.state.role === ROLE.M_OPEN && mgr.state.openedCount === 0) {
          const kasUtxos = await unwrapPreKas();
          subAction = 'EMPTY_CLOSE';
          prepared = this.prepareOperation({
            action: 'EMPTY_CLOSE',
            managerUtxo: mgr.utxo,
            managerRedeem: mgr.redeem,
            kaswinCid: kCid,
            assetCid,
            fundingUtxos: kasUtxos,
            changeSpk: wallet.spk,
            feerate,
            net,
          });
        } else if (mgr.state.role === ROLE.M_OPEN) {
          const kasUtxos = await unwrapPreKas();
          subAction = 'START_COLLECT';
          prepared = this.prepareOperation({
            action: 'START_COLLECT',
            managerUtxo: mgr.utxo,
            managerRedeem: mgr.redeem,
            kaswinCid: kCid,
            assetCid,
            fundingUtxos: kasUtxos,
            changeSpk: wallet.spk,
            feerate,
            net,
          });
        } else if (mgr.state.role === ROLE.M_COLLECT) {
          subAction = 'COLLECT_BATCH';
          const remCids = mgr.state.shardCids.slice(mgr.state.cursor, mgr.state.cursor + 8);
          check(remCids.length > 0, 'STALE_INPUT');
          const roundGuard = {kaswinCid: kCid, roundId: mgr.state.roundId, assetCid, price: mgr.state.price};
          let byCid = new Map();
          let needFallback = !shouldTryCovenantRpc(rpc, indexer);
          if (!needFallback) {
            try {
              const discovered = await discoverKaswinV3RoundShards({
                rpc,
                shardCids: remCids,
                assetCid,
                profile,
                restBase,
                fetcher,
              });
              covenantRpcSupport.set(rpc, true);
              byCid = discovered.shards ?? new Map();
              if ((discovered.failedShards?.length ?? 0) > 0 || remCids.some(sc => !byCid.has(sc))) needFallback = true;
            } catch {
              covenantRpcSupport.set(rpc, false);
              needFallback = true;
            }
          }
          if (needFallback) {
            const samePrefetch = preCollectFbP && preCollectCids
              && preCollectCids.length === remCids.length
              && preCollectCids.every((sc, idx) => sc === remCids[idx]);
            const fb = (samePrefetch ? await preCollectFbP : null)
              ?? await probeShardsFallback({rpc, indexer, roundCid: round.cid, shardCids: remCids, existingShards: shards, profile, prefix, roundGuard});
            for (const [k, val] of fb.entries()) if (!byCid.has(k)) byCid.set(k, val);
          }
          const contiguous = [];
          for (const scid of remCids) {
            const hit = byCid.get(scid);
            if (!hit || hit.state?.role !== ROLE.S_OPEN || !shardBelongsToRound(hit.state, roundGuard)) break;
            contiguous.push({shardCid: scid, utxo: hit.utxo, redeem: hit.redeem, state: hit.state});
          }
          check(contiguous.length > 0, 'STALE_INPUT');
          const maxK = recommendCollectBatchSize(contiguous.map(s => s.state.recordCount));
          const sliceCandidates = contiguous.slice(0, maxK);
          // Prefer 0-funding-input COLLECT_BATCH (reserve pool pays fee + net profit without signing).
          // Under high network feerates where small reserve change spikes KIP-0009 storageMass above totalReserve,
          // automatically merge 1 ordinary wallet UTXO (zeroing storageMass while keeping net executor profit!).
          const buildCollect = (fundList, allowZero = null) => prepareBatchWithStepDown(sliceCandidates, slice =>
            this.prepareOperation({
              action: 'COLLECT_BATCH',
              managerUtxo: mgr.utxo,
              managerRedeem: mgr.redeem,
              kaswinCid: kCid,
              assetCid,
              shards: slice,
              fundingUtxos: fundList,
              ...(allowZero !== null ? {allowZeroFunding: allowZero} : {}),
              changeSpk: wallet.spk,
              feerate,
              net,
            }),
          );
          try {
            prepared = buildCollect([]);
          } catch (zeroFundErr) {
            const code = String(zeroFundErr?.code ?? zeroFundErr?.message ?? '');
            const massOrFundErr = /NO_FUNDING|INSUFFICIENT_KAS|STORAGE_MASS_LIMIT|FEE_CAP/.test(code);
            if (!massOrFundErr) throw zeroFundErr;
            const kasUtxos = await selectKasFunding(rpc, wallet, reserved).catch(() => []);
            if (!kasUtxos.length) throw zeroFundErr;
            prepared = buildCollect(kasUtxos, false);
          }
          targetCount = prepared.batchSize ?? sliceCandidates.length;
        } else {
          throw new Error('STALE_INPUT');
        }
      } else if (uiAction === 'DRAW') {
        const [mgr, kasUtxos, currentDaa] = await Promise.all([
          loadLiveManager(),
          selectKasFunding(rpc, wallet, reserved),
          rpc.currentDaa(),
        ]);
        check(mgr.state.role === ROLE.M_SEALED, 'STALE_INPUT');
        const mgrTxid = mgr.utxo.outpoint.transactionId.toLowerCase();
        let detForDraw = null;
        const loadDetForDraw = async () => {
          if (detForDraw || !indexer || typeof indexer.roundDetail !== 'function') return detForDraw;
          try { detForDraw = await indexer.roundDetail(round.cid); } catch {}
          return detForDraw;
        };

        let accepting = (round.manager?.outpoint?.transactionId?.toLowerCase() === mgrTxid && HASH64.test(String(round.accepting ?? '')))
          ? round.accepting
          : (round.receipts ?? []).find(rc => rc?.txid === mgrTxid && HASH64.test(String(rc.acceptingBlock ?? '')))?.acceptingBlock ?? null;
        if (!accepting && indexer) {
          const d = await loadDetForDraw();
          const headAb = String(d?.head?.acceptingBlock ?? '').toLowerCase();
          if (d?.head?.txid?.toLowerCase() === mgrTxid && HASH64.test(headAb)) accepting = headAb;
          else accepting = (d?.receipts ?? []).find(rc => String(rc?.txid ?? '').toLowerCase() === mgrTxid && HASH64.test(String(rc?.acceptingBlock ?? '').toLowerCase()))?.acceptingBlock?.toLowerCase() ?? null;
        }
        if (!accepting) accepting = await fetchAcceptingBlock({txid: mgrTxid, utxoDaa: mgr.utxo.daa, rpc, indexer, net, fetcher});
        check(accepting && HASH64.test(accepting), 'ACCEPTING_BLOCK_REQUIRED');

        const knownDaaByTxid = new Map();
        for (const rc of (round.receipts ?? [])) {
          if (rc?.txid && rc.acceptingDaa != null) knownDaaByTxid.set(String(rc.txid).toLowerCase(), BigInt(rc.acceptingDaa));
        }

        // Resolve DRAW preimages (`batchRaw` + `sOpenStates`):
        // 1) Try locally cached or KCI `collectBatches` (ALWAYS hash-verified against `M_SEALED.batchMeta[]` — zero trust);
        // 2) Fallback to PR #1164 `getTransactionsByAcceptingBlock` / REST backward walk.
        const loadBatches = async () => {
          let verified = parseAndVerifyCollectBatches(v.collectBatches, mgr.state.batchMeta);
          if (verified.length === mgr.state.batchCount) return verified;
          if (indexer) {
            const d = await loadDetForDraw();
            verified = parseAndVerifyCollectBatches(d?.collectBatches, mgr.state.batchMeta);
            if (verified.length === mgr.state.batchCount) return verified;
          }
          const collectTxs = await fetchCollectBatchTxsForSealed({
            sealedTxid: mgrTxid,
            sealedDaa: mgr.utxo.daa,
            batchCount: mgr.state.batchCount,
            knownDaaByTxid,
            rpc,
            indexer,
            net,
            fetcher,
          });
          return recoverCollectBatchPreimages({managerState: mgr.state, collectTxs, profile});
        };

        const acquireProofWithFallback = async () => {
          const cacheKey = `${mgrTxid}:${accepting}`;
          const cached = passAProofCache.get(cacheKey);
          if (cached?.opening) {
            try {
              const confirmation = await confirmDrawTargetWithRetry(rpc, drawTargetFromOpening(cached.opening));
              return {...cached, confirmation};
            } catch {
              passAProofCache.delete(cacheKey);
            }
          }
          const mgrCtx = {outpoint: mgr.utxo.outpoint, value: mgr.utxo.value, cid: kCid, spk: mgr.utxo.spk, utxoDaa: BigInt(mgr.utxo.daa), currentDaa};
          try {
            const p = await acquirePassAProof(rpc, mgrCtx, accepting);
            cachePassAProof(cacheKey, p);
            return p;
          } catch (firstErr) {
            const freshAb = await fetchAcceptingBlock({txid: mgrTxid, utxoDaa: mgr.utxo.daa, rpc, indexer, net, fetcher});
            if (freshAb && freshAb !== accepting) {
              const p = await acquirePassAProof(rpc, mgrCtx, freshAb);
              cachePassAProof(`${mgrTxid}:${freshAb}`, p);
              return p;
            }
            throw firstErr;
          }
        };

        const [proofObj, batches] = await Promise.all([
          acquireProofWithFallback(),
          loadBatches(),
        ]);
        const sample = kaswinV3DrawSample({
          utxoDaa: mgr.utxo.daa,
          currentDaa,
          totalTickets: mgr.state.totalTickets,
          proof: proofObj.opening,
          accessor: proofObj.accessor,
        });
        const resolvedWinner = resolveKaswinV3DrawWinner(mgr.state, batches, sample.ticket);
        subAction = 'DRAW';
        prepared = this.prepareOperation({
          action: 'DRAW',
          managerUtxo: mgr.utxo,
          managerRedeem: mgr.redeem,
          kaswinCid: kCid,
          assetCid,
          proof: proofObj.opening,
          resolvedWinner,
          fundingUtxos: kasUtxos,
          changeSpk: wallet.spk,
          feerate,
          net,
        });
        prepared.drawConfirmation = proofObj.confirmation;
        prepared.passAProof = proofObj.opening;
        prepared.drawResult = {
          txid: prepared.txid,
          shard: resolvedWinner.globalShardIndex,
          record: resolvedWinner.i,
          ticket: Number(sample.ticket),
          proof: {
            scheme: 'kaswin-v3',
            cid: round.cid,
            sealedTxid: mgrTxid,
            sealedIndex: Number(mgr.utxo.outpoint.index),
            sealedDaa: String(sample.sealedDaa),
            boundaryDaa: String(sample.boundaryDaa),
            targetBlockHash: sample.targetHash,
            targetBlockDaa: String(sample.targetBlockDaa),
            parentBlockDaa: String(sample.parentBlockDaa),
            sequenceCommitment: sample.sequenceCommitment,
            sampleHex14: sample.sampleHex14,
            sample: String(sample.sample),
            totalTickets: Number(mgr.state.totalTickets),
            winningTicket: Number(sample.ticket) + 1,
            rejectionSampled: false,
          },
        };
      } else if (uiAction === 'TIMEOUT') {
        const [mgr, kasUtxos] = await Promise.all([loadLiveManager(), selectKasFunding(rpc, wallet, reserved)]);
        subAction = 'REROLL';
        prepared = this.prepareOperation({
          action: 'REROLL',
          managerUtxo: mgr.utxo,
          managerRedeem: mgr.redeem,
          kaswinCid: kCid,
          assetCid,
          fundingUtxos: kasUtxos,
          changeSpk: wallet.spk,
          feerate,
          net,
        });
      } else if (uiAction === 'PAYOUT_SELF' || uiAction === 'PAYOUT_EXECUTOR' || uiAction === 'CLAIM_REFUND' || uiAction === 'PAY_OLD' || uiAction === 'REFUND_OLD') {
        const isRefundAction = uiAction === 'CLAIM_REFUND' || uiAction === 'REFUND_OLD';
        const isExecAction = uiAction === 'PAYOUT_EXECUTOR';
        const preSkipKas = isExecAction && isKas && BigInt(v.execReward ?? 0n) >= FEE_CAP;
        const preKasP = preSkipKas
          ? Promise.resolve({ok: true, value: []})
          : selectKasFunding(rpc, wallet, reserved).then(
              value => ({ok: true, value}),
              err => (isExecAction && isKas && BigInt(v.execReward ?? 0n) > 0n ? {ok: true, value: []} : {ok: false, err}),
            );
        const preMaxK = v.role === ROLE.M_SETTLE && Number(v.remainingCount ?? 0) > 0
          ? recommendDispatchBatchSize(Number(v.remainingCount), isRefundAction ? DECISION.REFUND : DECISION.PAYOUT, isKas)
          : 0;
        const preHeadCids = (preMaxK > 0 && Array.isArray(v.shardCids) && !shouldTryCovenantRpc(rpc, indexer))
          ? v.shardCids.slice(0, preMaxK)
          : null;
        const preSettleGuard = preHeadCids?.length
          ? {kaswinCid: kCid, roundId: BigInt(v.roundId ?? 0n), assetCid, price: BigInt(v.price ?? 0n)}
          : null;
        const preSettleFbP = preHeadCids?.length
          ? probeShardsFallback({rpc, indexer, roundCid: round.cid, shardCids: preHeadCids, existingShards: shards, profile, prefix, roundGuard: preSettleGuard}).catch(() => null)
          : null;

        const mgr = await loadLiveManager();
        check(mgr.state.role === ROLE.M_SETTLE && mgr.state.remainingCount > 0, 'STALE_INPUT');
        if (isRefundAction) check(mgr.state.decision === DECISION.REFUND, 'STALE_INPUT');
        else check(mgr.state.decision === DECISION.PAYOUT, 'STALE_INPUT');

        subAction = isRefundAction ? 'CLAIM_REFUND' : (isExecAction ? 'PAYOUT_EXECUTOR' : 'PAYOUT_SELF');
        const maxK = recommendDispatchBatchSize(mgr.state.remainingCount, mgr.state.decision, isKas);
        const headCids = mgr.state.shardCids.slice(0, maxK);
        const roundGuard = {kaswinCid: kCid, roundId: mgr.state.roundId, assetCid, price: mgr.state.price};
        let byCid = new Map();
        let needFallback = !shouldTryCovenantRpc(rpc, indexer);
        if (!needFallback) {
          try {
            const discovered = await discoverKaswinV3RoundShards({
              rpc,
              shardCids: headCids,
              assetCid,
              profile,
              restBase,
              fetcher,
            });
            covenantRpcSupport.set(rpc, true);
            byCid = discovered.shards ?? new Map();
            if ((discovered.failedShards?.length ?? 0) > 0 || headCids.some(sc => !byCid.has(sc))) needFallback = true;
          } catch {
            covenantRpcSupport.set(rpc, false);
            needFallback = true;
          }
        }
        if (needFallback) {
          const samePrefetch = preSettleFbP && preHeadCids
            && preHeadCids.length === headCids.length
            && preHeadCids.every((sc, idx) => sc === headCids[idx]);
          const fb = (samePrefetch ? await preSettleFbP : null)
            ?? await probeShardsFallback({rpc, indexer, roundCid: round.cid, shardCids: headCids, existingShards: shards, profile, prefix, roundGuard});
          for (const [k, val] of fb.entries()) if (!byCid.has(k)) byCid.set(k, val);
        }
        const rawHits = [];
        for (const scid of headCids) {
          const hit = byCid.get(scid);
          if (!hit || hit.state?.role !== ROLE.S_FROZEN || !shardBelongsToRound(hit.state, roundGuard)) break;
          rawHits.push({scid, hit});
        }
        let vaultByScript = new Map();
        const vaultPlan = [];
        if (!isKas && rawHits.length > 0) {
          check(defaultSuffix, 'KASWIN_V3_KCC20_SUFFIX_REQUIRED');
          const vaultAddrs = [];
          for (const {scid, hit} of rawHits) {
            const vaultAmt = BigInt(hit.state.shardTickets) * hit.state.price;
            const ev = kcc20RedeemAndSpk({amount: vaultAmt, owner: scid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID}, defaultSuffix);
            vaultPlan.push({scid, vaultAmt, ev});
            vaultAddrs.push(spkToAddress(ev.scriptPubKey, prefix));
          }
          const allVaultUtxos = await commonUtxosByAddresses(rpc, vaultAddrs, {chunkSize: 64});
          for (const u of allVaultUtxos) {
            if (!u.isCoinbase && u.covenantId === assetCid && u.value === SHARD_VAULT_DEPOSIT && u.spk?.script) {
              vaultByScript.set(u.spk.script, u);
            }
          }
        }
        const contiguous = [];
        for (let idx = 0; idx < rawHits.length; idx++) {
          const {scid, hit} = rawHits[idx];
          let vaultUtxo = null;
          let vaultRedeem = null;
          if (!isKas) {
            const {vaultAmt, ev} = vaultPlan[idx];
            const vHit = vaultByScript.get(ev.scriptPubKey.script);
            check(vHit, 'STALE_INPUT');
            vaultUtxo = {...vHit, amount: vaultAmt, redeem: ev.redeem};
            vaultRedeem = ev.redeem;
          }
          contiguous.push({shardCid: scid, utxo: hit.utxo, redeem: hit.redeem, state: hit.state, vaultUtxo, vaultRedeem});
        }
        check(contiguous.length > 0, 'STALE_INPUT');
        if (isRefundAction) check(contiguous.length === mgr.state.remainingCount, 'STALE_INPUT');

        const kasUtxos = await (async () => {
          if (isExecAction && isKas && mgr.state.execReward >= FEE_CAP) return [];
          const r = await preKasP;
          if (!r.ok) {
            if (isExecAction && isKas && mgr.state.execReward > 0n) return [];
            throw r.err;
          }
          return r.value;
        })();

        const buildSlice = slice => {
          const slicePrize = slice.reduce((acc, s) => acc + BigInt(s.state.shardTickets) * s.state.price, 0n);
          return this.prepareOperation({
            action: subAction,
            managerUtxo: mgr.utxo,
            managerRedeem: mgr.redeem,
            kaswinCid: kCid,
            assetCid,
            shards: slice,
            vaultAmount: slicePrize,
            refundAmount: isRefundAction ? slicePrize : 0n,
            execReward: isExecAction ? mgr.state.execReward * BigInt(slice.length) : 0n,
            executorPk: isExecAction ? wallet.key : null,
            fundingUtxos: kasUtxos,
            changeSpk: wallet.spk,
            kcc20Suffix: defaultSuffix,
            feerate,
            net,
          });
        };
        prepared = isRefundAction ? buildSlice(contiguous) : prepareBatchWithStepDown(contiguous, buildSlice);
        targetCount = prepared.batchSize ?? contiguous.length;
      } else {
        throw new Error(`KASWIN_V3_UNKNOWN_ACTION:${uiAction}`);
      }

      const auth = new Set(prepared.authorizedInputIndices ?? []);
      const scriptIdx = new Set((prepared.scriptInputs ?? []).map(si => si.inputIndex));
      const cursor = await preparedCursorP;
      return {
        ...prepared,
        ...(cursor ? {cursor} : {}),
        network: net?.networkId ?? null,
        feerate: String(feerate),
        op: choice,
        targetCount,
        roundCid: round.cid,
        kaswinCid: kCid,
        roundId: v.roundId,
        asset,
        subAction,
        review: {
          txid: prepared.txid,
          fee: prepared.fee,
          assetDeltas: prepared.assetDeltas,
          inputs: (prepared.inputUtxos ?? []).map((u, idx) => ({
            index: idx,
            value: BigInt(u.value ?? 0n),
            kind: auth.has(idx) ? '需签名（你的钱包）' : (scriptIdx.has(idx) ? '需签名（KCC-20）' : '合约 UTXO'),
          })),
          outputs: buildReviewOutputs({action: subAction, outputs: prepared.transaction?.outputs, wallet, kaswinCid: kCid, isKas, asset, batchCount: targetCount}),
        },
      };
    },
    async submitIntent(rpc, intent, {beforeSend = () => {}, network = null} = {}) {
      let sent = false;
      try {
        const {wire, mass} = await this.authenticateIntent(intent, {network: network ?? null});
        const probe = intent.draft.inputUtxos.map(u => ({...u, daa: u.utxoDaa ?? u.daa ?? 0n}));
        const tx = intent.draft.transaction;
        const needsNow = BigInt(tx.lockTime ?? 0n) > 0n || tx.inputs.some(inp => BigInt(inp.sequence ?? 0n) > 0n);
        const [, now] = await Promise.all([
          verifyInputsLive(rpc, probe, {allowDaaDrift: true}),
          needsNow ? readCurrentDaa(rpc) : Promise.resolve(null),
        ]);
        if (needsNow) {
          check(BigInt(tx.lockTime ?? 0n) === 0n || BigInt(tx.lockTime) < now, 'SUBMIT_LOCK_MATURITY');
          tx.inputs.forEach((inp, n) => {
            const seq = BigInt(inp.sequence ?? 0n);
            if (seq > 0n) {
              const inDaa = BigInt(intent.draft.inputUtxos[n].utxoDaa ?? intent.draft.inputUtxos[n].daa ?? 0n);
              check(now >= inDaa + seq, 'SUBMIT_SEQUENCE_MATURITY');
            }
          });
        }
        let confirmation = null;
        if (intent.action === 'DRAW') {
          const proofBytes = intent.proof instanceof Uint8Array
            ? intent.proof
            : (typeof intent.proof === 'string' && intent.proof.length > 0 ? unhex(intent.proof) : null);
          check(proofBytes instanceof Uint8Array, 'DRAW_PROOF_MISSING');
          confirmation = await confirmDrawTargetWithRetry(rpc, drawTargetFromOpening(proofBytes));
        }
        const digest = intent.wireDigest;
        const result = await rpc.call('submitTransaction', {transaction: wire, allowOrphan: false}, 30000, {
          beforeSend: () => {
            check(sha256Hex(jsonText(wire)) === digest, 'SUBMIT_CONTENT_CHANGED');
            if (confirmation) assertFreshDrawConfirmation(confirmation, confirmation, Date.now(), rpc);
            beforeSend();
            sent = true;
          },
        });
        const resTxid = typeof result === 'string'
          ? result
          : (typeof result?.transactionId === 'string' ? result.transactionId : null);
        check(resTxid === intent.txid, 'SUBMIT_TXID');
        return {result, mass};
      } catch (e) {
        if (e && typeof e === 'object') e.submissionAttempted = sent;
        throw e;
      }
    },
    async checkIntentAcceptance({rpc, intent, recover = false, net = null, checkpoint = async () => {}} = {}) {
      const network = net?.networkId ?? null;
      await this.authenticateIntent(intent, {network});
      check(typeof intent.cursor === 'string' && HASH64.test(intent.cursor), 'INTENT_CURSOR_MISSING');
      let found;
      try {
        found = await searchV3Accepted(rpc, intent.txid, intent.cursor);
      } catch (e) {
        const k = errCodeOf(e);
        if (TRANSIENT_ACCEPTANCE_CODES.has(k)) {
          return {accepted: false, candidate: false, complete: false, transient: k};
        }
        if (k === 'SEARCH_RANGE' && await someV3InputLive(rpc, intent)) {
          found = {accepting: null, complete: true, cursor: intent.cursor};
        } else {
          throw e;
        }
      }
      const prevCursor = intent.cursor;
      intent.cursor = found.cursor;
      if (found.cursor !== prevCursor) await checkpoint(intent);
      let resubmitted = false;
      let conflict = false;
      if (recover && !found.accepting && found.complete) {
        check(intent.status !== 'REJECTED', 'RECORDED_REJECTION_REQUIRES_REVIEW');
        const inPool = await mempoolEntry(rpc, intent.txid);
        if (!inPool) {
          try {
            await this.submitIntent(rpc, intent, {network});
            resubmitted = true;
          } catch (e) {
            if (errCodeOf(e) === 'STALE_INPUT') conflict = true;
            else throw e;
          }
        }
      }
      if (!found.accepting) {
        return {accepted: false, candidate: false, complete: found.complete, resubmitted, inputsGone: conflict};
      }
      const [virtualDaa, ev] = await Promise.all([readCurrentDaa(rpc), acceptedAtFast(rpc, intent.txid, found.accepting, found.parentHash ?? null)]);
      const actualFee = matchesDraft(ev, intent.draft);
      const depth = virtualDaa > ev.acceptingDaa ? virtualDaa - ev.acceptingDaa : 0n;
      const quotedMass = intent.mass ?? massOf(intent.draft);
      const base = {
        complete: true,
        depth,
        txid: intent.txid,
        acceptingBlock: ev.accepting,
        acceptingDaa: ev.acceptingDaa,
        observedVirtualDaa: virtualDaa,
        nodeEndpoint: rpc.url ?? '',
        nodeComputeMass: ev.computeMass,
        storageMass: ev.tx.storageMass,
        quotedMass,
        actualFee,
        tx: ev.tx,
        inputs: ev.inputs,
      };
      if (virtualDaa < ev.acceptingDaa + REORG_RECHECK_DAA) {
        return {accepted: false, candidate: true, ...base};
      }
      return {accepted: true, candidate: false, ...base};
    },
    async recheckCandidate({rpc, entry, now = Date.now(), net = null} = {}) {
      const intent = entry?.intent;
      const network = net?.networkId ?? null;
      await this.authenticateIntent(intent, {network});
      check(intent.txid === entry.txid, 'CANDIDATE_INTENT');
      const virtualDaa = await readCurrentDaa(rpc);
      const depth = virtualDaa > BigInt(entry.acceptingDaa) ? virtualDaa - BigInt(entry.acceptingDaa) : 0n;
      try {
        const f = await acceptedAt(rpc, entry.txid, entry.acceptingBlock);
        matchesDraft(f, intent.draft);
        check(f.acceptingDaa.toString() === entry.acceptingDaa, 'ACCEPTANCE_MOVED');
        return depth < REORG_RECHECK_DAA
          ? {status: 'WAIT', depth}
          : {status: 'FINAL', depth, observedVirtualDaa: virtualDaa};
      } catch (e) {
        const k = errCodeOf(e);
        if (TRANSIENT_RECHECK_CODES.has(k)) return {status: 'WAIT', depth, transient: k};
        if (k !== 'NOT_CHAIN' && k !== 'REORG') throw e;
      }
      let found;
      try {
        check(typeof intent.cursor === 'string' && HASH64.test(intent.cursor), 'INTENT_CURSOR_MISSING');
        found = await searchV3Accepted(rpc, entry.txid, intent.cursor);
      } catch (e) {
        if (TRANSIENT_RECHECK_CODES.has(errCodeOf(e))) return {status: 'WAIT', depth};
        throw e;
      }
      if (found.accepting) {
        const ev = await acceptedAt(rpc, entry.txid, found.accepting);
        matchesDraft(ev, intent.draft);
        return {status: 'REACCEPTED', acceptingBlock: ev.accepting, acceptingDaa: ev.acceptingDaa};
      }
      if (!found.complete) return {status: 'WAIT', depth};
      const since = entry.limboSince ?? now;
      if (await mempoolEntry(rpc, entry.txid) && now - since < RECHECK_LIMBO_MS) {
        return {status: 'LIMBO', limboSince: since};
      }
      throw Object.assign(new Error('CANDIDATE_DROPPED'), {code: 'CANDIDATE_DROPPED'});
    },
    async trackRoundIntent({rpc, indexer = null, round, recover = false, net = null, fetcher = globalThis.fetch, checkpoint = async () => {}}) {
      const intent = round?.intent;
      if (!intent) return {accepted: false, candidate: false, round};
      const clonedIntent = structuredClone(intent);
      const res = await this.checkIntentAcceptance({rpc, intent: clonedIntent, recover, net, checkpoint});
      if (!res.accepted && !res.candidate) {
        const nextIntent = res.resubmitted
          ? {...intent, cursor: clonedIntent.cursor, status: 'SUBMITTED'}
          : (clonedIntent.cursor !== intent.cursor ? {...intent, cursor: clonedIntent.cursor} : intent);
        return {
          accepted: false,
          candidate: false,
          complete: !!res.complete,
          ...(res.transient ? {transient: res.transient} : {}),
          resubmitted: !!res.resubmitted,
          inputsGone: !!res.inputsGone,
          round: nextIntent === intent ? round : {...round, intent: nextIntent},
        };
      }

      const txid = res.txid;
      const cand = res.candidate === true;
      const nextReceipt = {
        action: intent.action,
        txid,
        accepted: !cand,
        candidate: cand,
        finalized: !cand,
        acceptingBlock: res.acceptingBlock,
        acceptingDaa: res.acceptingDaa.toString(),
        feeSompi: res.actualFee.toString(),
        computeMass: res.nodeComputeMass?.toString() ?? null,
        storageMass: res.storageMass.toString(),
        transientMass: res.quotedMass.transientMass.toString(),
        ...(intent.shardCid ? {shardCid: intent.shardCid} : {}),
        ...(intent.recIdx != null ? {recIdx: intent.recIdx} : {}),
      };
      const nextPending = Array.isArray(round.pending) ? round.pending.slice() : [];
      if (cand && !nextPending.some(p => p?.txid === txid)) {
        nextPending.push({
          txid,
          acceptingBlock: res.acceptingBlock,
          acceptingDaa: res.acceptingDaa.toString(),
          intent: structuredClone(clonedIntent),
        });
      }
      const pendingTxids = new Set(nextPending.map(p => p?.txid).filter(Boolean));

      // Advance local manager & shard outpoints/redeems from the NODE-SERVED accepted transaction (`res.tx.outputs`)
      // before syncRound so Mode 2 (`getUtxosByAddresses`) probes newly created UTXOs even if KCI lags.
      const accDaaBig = res.acceptingDaa;
      let optManager = round.manager;
      const optShardMap = new Map((round.v3?.shards ?? []).filter(s => s?.shardCid).map(s => [s.shardCid, s]));
      const optShardCids = new Set(round.v3?.shardCids ?? []);
      const txOuts = res.tx.outputs ?? [];
      if (intent.nextMgrRedeem && txOuts.length > 0) {
        try {
          const vMgr = verifyKaswinV3Redeem(intent.nextMgrRedeem, profile, 'manager');
          const outIdx = txOuts.findIndex(o => o?.scriptPublicKey?.script === vMgr.scriptPubKey.script);
          if (outIdx >= 0) {
            optManager = {
              outpoint: {transactionId: txid, index: outIdx},
              value: BigInt(txOuts[outIdx].value ?? MANAGER_DEPOSIT),
              spk: vMgr.scriptPubKey,
              utxoDaa: accDaaBig,
              daaScore: accDaaBig,
              daa: accDaaBig,
              covenantId: intent.kaswinCid ?? round.v3?.kaswinCid ?? null,
              redeemScript: intent.nextMgrRedeem,
            };
            for (const sc of (vMgr.state.shardCids ?? [])) optShardCids.add(sc);
          }
        } catch {}
      }
      const applyOptShard = (scid, redeemBytes, outIdxHint = -1) => {
        if (!scid || !redeemBytes) return;
        try {
          const vSh = verifyKaswinV3Redeem(redeemBytes, profile, 'shard');
          const outIdx = outIdxHint >= 0 && txOuts[outIdxHint]?.scriptPublicKey?.script === vSh.scriptPubKey.script
            ? outIdxHint
            : txOuts.findIndex(o => o?.scriptPublicKey?.script === vSh.scriptPubKey.script);
          if (outIdx < 0) return;
          optShardCids.add(scid);
          optShardMap.set(scid, shardEntryFromDiscovered(
            scid,
            {
              state: vSh.state,
              redeem: redeemBytes,
              scriptPubKey: vSh.scriptPubKey,
              utxo: {outpoint: {transactionId: txid, index: outIdx}, value: BigInt(txOuts[outIdx].value ?? SHARD_KAS_DEPOSIT), spk: vSh.scriptPubKey, daa: accDaaBig, utxoDaa: accDaaBig, covenantId: scid},
            },
            optShardMap.get(scid) ?? null,
          ));
        } catch {}
      };
      if (intent.nextShardRedeem && intent.shardCid) applyOptShard(intent.shardCid, intent.nextShardRedeem);
      for (const fs of (intent.frozenShards ?? [])) applyOptShard(fs?.shardCid, fs?.redeem, fs?.outpoint?.index ?? -1);
      for (const ds of (intent.dispatchedShards ?? [])) applyOptShard(ds?.shardCid, ds?.redeem, ds?.outpoint?.index ?? -1);

      const preReceipts = mergeReceipts(round.receipts ?? [], [nextReceipt], {pendingTxids});
      const isEmptyCloseAccepted = intent.action === 'EMPTY_CLOSE';
      const isSettleAction = intent.action === 'PAYOUT_SELF' || intent.action === 'PAYOUT_EXECUTOR' || intent.action === 'CLAIM_REFUND';
      const isFinalSettle = isSettleAction && !intent.nextMgrRedeem;
      const verifiedOptMgr = optManager?.redeemScript
        ? (() => { try { return verifyKaswinV3Redeem(optManager.redeemScript, profile, 'manager').state; } catch { return null; } })()
        : null;
      if (isSettleAction) {
        const stillOpen = new Set(verifiedOptMgr?.shardCids ?? []);
        for (const [scid, sh] of optShardMap.entries()) {
          if (isFinalSettle || !stillOpen.has(scid)) {
            optShardMap.set(scid, {...sh, terminal: true, role: ROLE.S_FROZEN});
          }
        }
      }
      const nextShards = [...optShardMap.values()];
      const nextTerminal = isEmptyCloseAccepted
        ? 'EMPTY'
        : (isFinalSettle ? (intent.action === 'CLAIM_REFUND' ? 'REFUNDED' : 'PAID') : null);

      // Fast synchronous advance directly from the node-served, draft-verified accepted tx (`res.tx`):
      // saves 1-2 extra RPC RTTs right after acceptance while background sync reconciles concurrent activity.
      if (round.v3 && (isEmptyCloseAccepted || isFinalSettle || verifiedOptMgr || intent.action === 'BUY')) {
        const pv = round.v3;
        const st = verifiedOptMgr;
        const shardTicketSum = nextShards.reduce((sum, s) => sum + Number(s?.tickets ?? 0), 0);
        const totalTickets = Math.max(Number(st?.totalTickets ?? 0n), shardTicketSum, Number(pv.totalTickets ?? 0));
        const openedCount = Math.max(Number(st?.openedCount ?? 0), Number(pv.openedCount ?? 0), optShardCids.size, nextShards.length);
        const shardCids = st?.role === ROLE.M_SETTLE
          ? [...(st.shardCids ?? [])]
          : (optShardCids.size > 0 ? [...optShardCids] : (st?.shardCids ? [...st.shardCids] : (pv.shardCids ?? [])));
        const price = BigInt(st?.price ?? pv.price ?? round.settings?.ticketPrice ?? PRICE_MIN_KAS);
        const execReward = BigInt(st?.execReward ?? pv.execReward ?? round.settings?.execReward ?? 0n);
        const closeDaa = BigInt(st?.closeDaa ?? pv.closeDaa ?? round.settings?.closeDaa ?? 0n);
        const unlockDaa = BigInt(st?.unlockDaa ?? pv.unlockDaa ?? 0n);
        const fastRound = {
          ...round,
          intent: null,
          terminal: nextTerminal,
          manager: nextTerminal ? null : optManager,
          accepting: res.acceptingBlock,
          fees: BigInt(round.fees ?? 0n) + res.actualFee,
          bought: totalTickets,
          step: Math.max(1, Number(round.step ?? 0) + 1, preReceipts.length),
          receipts: preReceipts,
          pending: nextPending,
          ...(intent.action === 'DRAW' && intent.drawResult ? {draw: intent.drawResult} : {}),
          settings: {
            ...(round.settings ?? {}),
            ticketPrice: price,
            closeEligibleDaa: closeDaa,
            closeDaa,
            execReward,
          },
          v3: {
            ...pv,
            role: nextTerminal ? null : (st?.role ?? pv.role),
            price,
            execReward,
            closeDaa,
            unlockDaa,
            openedCount,
            cursor: st ? Number(st.cursor ?? 0) : Number(pv.cursor ?? 0),
            remainingCount: nextTerminal ? 0 : (st ? Number(st.remainingCount ?? 0) : Number(pv.remainingCount ?? 0)),
            totalTickets,
            decision: st ? Number(st.decision ?? pv.decision ?? 0) : Number(pv.decision ?? 0),
            winnerPk: st ? (normPk(st.winnerPk) ?? pv.winnerPk ?? null) : (pv.winnerPk ?? null),
            shardCids,
            batchMeta: st?.batchMeta ?? pv.batchMeta ?? [],
            nodeVerified: true,
            shards: nextShards,
          },
        };
        return {
          accepted: !cand,
          candidate: cand,
          depth: res.depth,
          receipt: res,
          round: fastRound,
        };
      }

      const preSync = {
        ...round,
        intent: null,
        manager: nextTerminal ? null : optManager,
        ...(nextTerminal ? {terminal: nextTerminal} : {}),
        accepting: res.acceptingBlock,
        fees: BigInt(round.fees ?? 0n) + res.actualFee,
        step: Math.max(1, Number(round.step ?? 0) + 1),
        receipts: preReceipts,
        pending: nextPending,
        ...(intent.action === 'DRAW' && intent.drawResult ? {draw: intent.drawResult} : {}),
        ...(round.v3 ? {v3: {...round.v3, shardCids: [...optShardCids], shards: nextShards}} : {}),
      };
      try {
        const synced = await this.syncRound({
          rpc,
          indexer,
          round: preSync,
          cid: round.cid,
          net,
          fetcher,
          expectPendingGenesis: intent.action === 'GENESIS',
          skipIndexer: true,
        });
        const mergedReceipts = mergeReceipts(preReceipts, synced.round.receipts ?? [], {pendingTxids});
        return {
          accepted: !cand,
          candidate: cand,
          depth: res.depth,
          receipt: res,
          round: {
            ...synced.round,
            intent: null,
            accepting: synced.round.accepting ?? res.acceptingBlock,
            fees: preSync.fees,
            pending: nextPending,
            receipts: mergedReceipts,
            step: Math.max(preSync.step, Number(synced.round.step ?? 0), mergedReceipts.length),
            ...(preSync.draw ? {draw: preSync.draw} : {}),
          },
        };
      } catch {
        return {accepted: !cand, candidate: cand, depth: res.depth, receipt: res, round: preSync};
      }
    },
  });
}
