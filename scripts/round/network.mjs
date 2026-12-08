/** Protocol-agnostic network, feerate, mempool, wire-digest, and candidate-settlement helpers.
 * Pure ESM with zero dependency on legacy rolling-v1 or kusdt-v2 state machines. */
import {probeNode, RpcError, txToRpc} from '../chain/nodes.mjs';
import {TN10} from '../chain/tn10.mjs';
import {checkServerIdentity} from '../chain/node-identity.mjs';
import {parseFeeEstimate} from '../chain/feetiers.mjs';
import {jsonText} from '../chain/json.mjs';
import {sha256Hex} from '../contract/protocol.mjs';
import {check} from '../core.mjs';

export const wireDigestOf = tx => sha256Hex(jsonText(txToRpc(tx)));

/** Status to record after a failed send attempt. Unknown outcomes keep the intent and block replacement. */
export const statusAfterFailure = e => !e.submissionAttempted ? 'UNSENT' : e instanceof RpcError ? 'REJECTED' : 'UNKNOWN';

const NO_RETRY_METHODS = new Set(['subscribe', 'unsubscribe', 'getUtxosByCovenantIds', 'getTransactionsByAcceptingBlock']);
const RETRYABLE_DISCONNECT = new Set(['RPC_TIMEOUT', 'NODE_DISCONNECTED', 'NODE_CLOSED']);
const isRetryableRpcError = e => {
  const code = e?.code ?? e?.safeCode ?? (typeof e?.message === 'string' ? e.message : '');
  return RETRYABLE_DISCONNECT.has(code) || /^(连接超时|无法连接|连接已关闭)：/.test(String(e?.message ?? ''));
};

/** One Kaspa node matching `net`, synced and with UTXO index (probeNode verifies all three). */
export async function connectNetwork(urls, {net = TN10, ...opts} = {}) {
  const candidates = [...new Set((urls ?? []).map(u => String(u).trim()).filter(Boolean))];
  let rpc, last;
  for (const url of candidates) {
    try { rpc = await probeNode(url, {net, verifyDag: true, timeoutMs: 15000, ...opts}); break; }
    catch (e) { last = e; }
  }
  if (!rpc) throw last ?? new Error('NO_NODE');
  const call = rpc.call.bind(rpc);
  rpc.rawCall = call;
  let failoverPromise = null;
  const tryFailover = async failedUrl => {
    if (candidates.length <= 1) return false;
    if (failoverPromise) return failoverPromise;
    failoverPromise = (async () => {
      if (rpc.url !== failedUrl) return true;
      const curIdx = candidates.indexOf(failedUrl);
      const ordered = curIdx >= 0
        ? [...candidates.slice(curIdx + 1), ...candidates.slice(0, curIdx)]
        : candidates.filter(u => u !== failedUrl);
      for (const nextUrl of ordered) {
        let probed = null;
        try {
          probed = await probeNode(nextUrl, {net, verifyDag: true, timeoutMs: 8000, ...opts});
          const nextInfo = probed.info;
          probed.close();
          probed = null;
          rpc.close(Object.assign(new Error('NODE_DISCONNECTED'), {code: 'NODE_DISCONNECTED', safeCode: 'NODE_DISCONNECTED'}));
          rpc.url = nextUrl;
          rpc.info = nextInfo;
          delete rpc.supportsCovenantRpc;
          delete rpc.supportsTxByAccepting;
          rpc.notify?.('failover', {url: nextUrl, from: failedUrl});
          return true;
        } catch {
          try { probed?.close?.(); } catch {}
        }
      }
      return false;
    })().finally(() => { failoverPromise = null; });
    return failoverPromise;
  };
  rpc.call = async (method, ...args) => {
    const canRetry = !method.startsWith('submit') && !NO_RETRY_METHODS.has(method);
    for (let attempt = 0; ; attempt++) {
      const usedUrl = rpc.url;
      try { return await call(method, ...args); }
      catch (e) {
        if (!canRetry || attempt >= 2 || !isRetryableRpcError(e)) throw e;
        if (attempt === 1 && candidates.length > 1) {
          const switched = await tryFailover(usedUrl);
          if (switched) continue;
        }
        await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
      }
    }
  };
  let inflightDaa = null;
  rpc.currentDaa = async () => {
    if (inflightDaa) return inflightDaa;
    inflightDaa = (async () => {
      const i = await rpc.call('getServerInfo');
      checkServerIdentity(i, net.networkId);
      return BigInt(i.virtualDaaScore);
    })().finally(() => { inflightDaa = null; });
    return inflightDaa;
  };
  return rpc;
}

export const connectTN10 = (urls, opts = {}) => connectNetwork(urls, {net: TN10, ...opts});

const ZERO32 = '00'.repeat(32);

/** Probe whether a Kaspa wRPC node supports indexer-free Kaswin v3 discovery:
 *  - covenantIndex (PR #1152 getUtxosByCovenantIds / --covenant-index): required for indexer-free discovery.
 *  - txByAccepting (PR #1164 getTransactionsByAcceptingBlock): optional direct history lookup.
 *  IMPORTANT: Call ONLY on a dedicated/disposable RPC connection — nodes without PR #1152 close the WebSocket. */
export async function probeNodeIndexerFreeSupport(rpc, {daa = null, timeoutMs = 5000} = {}) {
  const invoke = typeof rpc?.rawCall === 'function' ? rpc.rawCall : rpc.call.bind(rpc);
  let covenantIndex = false;
  let txByAccepting = false;
  let reason = '';
  try {
    const r1 = await invoke('getUtxosByCovenantIds', {covenantIds: [ZERO32], scriptPublicKeys: []}, timeoutMs);
    covenantIndex = !!r1 && Array.isArray(r1.entries);
    if (!covenantIndex) reason = 'INVALID_RESPONSE';
  } catch (e) {
    reason = e?.code ?? e?.safeCode ?? e?.message ?? 'UNSUPPORTED';
  }
  if (covenantIndex) {
    try {
      const score = daa != null ? Number(daa) : Number(await rpc.currentDaa());
      if (Number.isSafeInteger(score) && score > 0) {
        const r2 = await invoke('getTransactionsByAcceptingBlock', {
          acceptingBlock: {daaScore: score},
          transactionIds: [ZERO32],
        }, timeoutMs);
        txByAccepting = !!r2;
      }
    } catch (e) {
      const msg = String(e?.message ?? '').toLowerCase();
      if (msg.includes('not found') || msg.includes('utxo inquirer')) txByAccepting = true;
    }
  }
  return {covenantIndex, txByAccepting, reason};
}

/** Probe a node URL for indexer-free support on a disposable socket so the live connection is never closed. */
export async function probeUrlIndexerFreeSupport(url, {net = TN10, daa = null, timeoutMs = 6000} = {}) {
  const rpc = await probeNode(url, {net, verifyDag: false, timeoutMs: Math.min(timeoutMs, 8000)});
  try {
    return await probeNodeIndexerFreeSupport(rpc, {daa, timeoutMs});
  } finally {
    rpc.close?.();
  }
}

const inflightFeeRate = new WeakMap();
const cachedFeeRate = new WeakMap();
const FEE_RATE_CACHE_MS = 30_000;

export async function nodeFeeRate(rpc, {force = false} = {}) {
  if (rpc && typeof rpc === 'object') {
    if (!force) {
      const cached = cachedFeeRate.get(rpc);
      if (cached && Date.now() - cached.at < FEE_RATE_CACHE_MS) return cached.rate;
    }
    const hit = inflightFeeRate.get(rpc);
    if (hit) return hit;
    const p = (async () => {
      const rate = String(Math.max(1, Math.ceil(parseFeeEstimate(await rpc.call('getFeeEstimate')).normal.feerate)));
      cachedFeeRate.set(rpc, {rate, at: Date.now()});
      return rate;
    })().finally(() => { inflightFeeRate.delete(rpc); });
    inflightFeeRate.set(rpc, p);
    return p;
  }
  return String(Math.max(1, Math.ceil(parseFeeEstimate(await rpc.call('getFeeEstimate')).normal.feerate)));
}

/** Outpoints that transactions already waiting in the node's mempool spend from `address` (its `sending` set).
 * Fail-open on purpose: if the node cannot answer, selection proceeds and the node's own rejection is the backstop. */
export async function mempoolSpentOutpoints(rpc, address) {
  const spent = new Set();
  const addrs = Array.isArray(address)
    ? [...new Set(address.filter(a => typeof a === 'string' && a.length > 0))]
    : (typeof address === 'string' && address.length > 0 ? [address] : []);
  if (!addrs.length) return spent;
  let r;
  try {
    r = await rpc.call('getMempoolEntriesByAddresses', {addresses: addrs, includeOrphanPool: true, filterTransactionPool: false});
  } catch {
    return spent;
  }
  for (const g of Array.isArray(r?.entries) ? r.entries : []) {
    for (const e of Array.isArray(g?.sending) ? g.sending : []) {
      for (const i of Array.isArray(e?.transaction?.inputs) ? e.transaction.inputs : []) {
        const o = i?.previousOutpoint;
        if (o && typeof o.transactionId === 'string' && Number.isInteger(Number(o.index))) {
          spent.add(`${o.transactionId}:${Number(o.index)}`);
        }
      }
    }
  }
  return spent;
}

function cloneRoundShell(r) {
  return {
    ...r,
    manager: r.manager ? {...r.manager} : null,
    frozen: Array.isArray(r.frozen) ? r.frozen.map(f => ({...f})) : [],
    v3: r.v3 && typeof r.v3 === 'object'
      ? {...r.v3, shards: Array.isArray(r.v3.shards) ? r.v3.shards.map(s => (s ? {...s} : s)) : r.v3.shards}
      : r.v3,
    receipts: Array.isArray(r.receipts) ? r.receipts.slice() : [],
    pending: Array.isArray(r.pending) ? r.pending.map(p => ({...p})) : [],
  };
}

/** Promote a CANDIDATE after recheckCandidate returned FINAL (accepting block >=100 DAA deep, still on the selected chain, draft unchanged). */
export function settleCandidate(round, txid, {depth}) {
  const r = cloneRoundShell(round);
  const rcIdx = r.receipts.findIndex(x => x.txid === txid);
  const rc = rcIdx >= 0 ? {...r.receipts[rcIdx]} : null;
  check(rc && rc.finalized === false && (r.pending ?? []).some(p => p.txid === txid), 'NOT_A_CANDIDATE');
  Object.assign(rc, {accepted: true, candidate: false, finalized: true, finalDepth: depth.toString()});
  r.receipts[rcIdx] = rc;
  r.pending = r.pending.filter(p => p.txid !== txid);
  return r;
}

/** A shallow reorg displaced the accepting block and the SAME signed bytes were accepted again elsewhere. */
export function moveCandidate(round, txid, {acceptingBlock, acceptingDaa}) {
  const r = cloneRoundShell(round);
  const rcIdx = r.receipts.findIndex(x => x.txid === txid);
  const rc = rcIdx >= 0 ? {...r.receipts[rcIdx], reaccepted: [...(r.receipts[rcIdx].reaccepted ?? [])]} : null;
  const p = (r.pending ?? []).find(x => x.txid === txid);
  check(rc && rc.finalized === false && p, 'NOT_A_CANDIDATE');
  r.receipts[rcIdx] = rc;
  rc.reaccepted.push({acceptingBlock: rc.acceptingBlock, acceptingDaa: rc.acceptingDaa});
  if (r.accepting === rc.acceptingBlock) r.accepting = acceptingBlock;
  if (r.manager?.outpoint.transactionId === txid) Object.assign(r.manager, {utxoDaa: acceptingDaa, daa: acceptingDaa, daaScore: acceptingDaa});
  for (const f of r.frozen) if (f.outpoint.transactionId === txid) Object.assign(f, {utxoDaa: acceptingDaa, daa: acceptingDaa});
  if (Array.isArray(r.v3?.shards)) for (const s of r.v3.shards) if (s?.outpoint?.transactionId === txid) Object.assign(s, {utxoDaa: acceptingDaa, daa: acceptingDaa});
  rc.acceptingBlock = p.acceptingBlock = acceptingBlock;
  rc.acceptingDaa = p.acceptingDaa = acceptingDaa.toString();
  delete p.limboSince;
  return r;
}
