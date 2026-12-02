/** Independent, read-only TN10 evidence adapter. Importing this module does no I/O.
 * The caller supplies one already connected JsonRpc and public transaction material.
 * The optional Node-only bridge wiring is in kaswin-v3-bridge-evidence.mjs. */
import {JsonRpc, RpcError, parseSpk, txFromRpc} from '../../scripts/chain/nodes.mjs';
import {acceptedAt, searchAccepted} from '../../scripts/chain/chain.mjs';
import {queryContext, sameQueryContext} from '../../scripts/chain/operation.mjs';
import {spkToAddress} from '../../scripts/wallet/address.mjs';
import {referenceTxId, validateTransaction} from '../../scripts/core/lib/transaction.js';
import {stable} from '../../scripts/core.mjs';
import {uint} from '../../scripts/chain/json.mjs';

const NETWORK = 'testnet-10';
const GENESIS = 'f896a3034873be1739fc4359236899fd3d65d2bc94f9780df0d0da3eb1cc4370';
const MAX_FEE = 50_000_000n;
const need = (ok, code) => { if (!ok) throw new Error(code); };
const own = (o, k) => o != null && Object.hasOwn(o, k) && o[k] !== undefined;
const hash = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const bytes = x => typeof x === 'string' && /^(?:[0-9a-f]{2})*$/.test(x);
const point = p => `${p.transactionId}:${p.index}`;
const number = x => { need(typeof x === 'bigint' || typeof x === 'string' || (typeof x === 'number' && Number.isSafeInteger(x)), 'UNSAFE_INTEGER'); return uint(x); };
const cid = (o, k) => { need(own(o, k) && (o[k] === null || hash(o[k])), 'COVENANT_MISSING'); return o[k]; };
const spk = x => {
  const s = typeof x === 'string' ? parseSpk(x) : x;
  need(s && Number.isInteger(s.version) && s.version >= 0 && s.version <= 65535 && bytes(s.script), 'SPK_MISSING');
  return {version: s.version, script: s.script};
};
const outpoint = p => {
  need(p && hash(p.transactionId) && Number.isSafeInteger(p.index) && p.index >= 0 && p.index <= 0xffffffff, 'OUTPOINT');
  return {transactionId: p.transactionId, index: p.index};
};
function inputEntry(u, p) {
  need(u && own(u, 'amount') && own(u, 'scriptPublicKey') && own(u, 'blockDaaScore') && typeof u.isCoinbase === 'boolean', 'UTXO_FIELDS');
  return {outpoint: outpoint(p), value: number(u.amount), spk: spk(u.scriptPublicKey), daa: number(u.blockDaaScore), isCoinbase: u.isCoinbase, covenantId: cid(u, 'covenantId')};
}
function expectedInputs(inputs, tx) {
  need(Array.isArray(inputs) && inputs.length === tx.inputs.length && inputs.length > 0, 'INPUT_COUNT');
  const seen = new Set();
  return inputs.map((u, n) => {
    need(u && own(u, 'value') && own(u, 'spk'), 'EXPECTED_UTXO');
    const p = outpoint(u.outpoint), k = point(p);
    need(k === point(tx.inputs[n].previousOutpoint) && !seen.has(k), 'INPUT_ORDER_OR_DUPLICATE'); seen.add(k);
    return {outpoint: p, value: number(u.value), spk: spk(u.spk), covenantId: cid(u, 'covenantId')};
  });
}
function compareInputs(actual, expected) {
  need(actual.length === expected.length, 'INPUT_COUNT');
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i], e = expected[i];
    need(point(a.outpoint) === point(e.outpoint) && a.value === e.value && stable(a.spk) === stable(e.spk) && a.covenantId === e.covenantId, 'INPUT_MISMATCH');
  }
}
// Strict RPC-shaped transaction, version 1 only. Never let txFromRpc supply defaults.
function transaction(raw) {
  need(raw && raw.version === 1 && Array.isArray(raw.inputs) && raw.inputs.length > 0 && Array.isArray(raw.outputs) && raw.outputs.length > 0, 'TX_FIELDS');
  for (const k of ['lockTime', 'subnetworkId', 'gas', 'payload', 'storageMass']) need(own(raw, k) && raw[k] !== null, 'TX_FIELDS');
  need(bytes(raw.payload) && typeof raw.subnetworkId === 'string' && /^[0-9a-f]{40}$/.test(raw.subnetworkId), 'TX_FIELDS');
  number(raw.lockTime); number(raw.gas); number(raw.storageMass);
  for (const i of raw.inputs) {
    outpoint(i?.previousOutpoint);
    need(bytes(i.signatureScript) && own(i, 'sequence') && own(i, 'computeBudget') && i.computeBudget !== null, 'WITNESS_FIELDS');
    number(i.sequence); number(i.computeBudget);
  }
  for (const o of raw.outputs) {
    need(o && own(o, 'value') && own(o, 'scriptPublicKey') && own(o, 'covenant'), 'OUTPUT_FIELDS');
    number(o.value); spk(o.scriptPublicKey);
    if (o.covenant !== null) need(o.covenant && hash(o.covenant.covenantId) && Number.isInteger(o.covenant.authorizingInput), 'OUTPUT_COVENANT');
  }
  const tx = txFromRpc(raw); validateTransaction(tx); return tx;
}
function serialTx(tx) {
  return {...tx, lockTime: tx.lockTime.toString(), gas: tx.gas.toString(), storageMass: tx.storageMass.toString(),
    inputs: tx.inputs.map(i => ({...i, sequence: i.sequence.toString()})),
    outputs: tx.outputs.map(o => ({...o, value: o.value.toString()}))};
}
function serialInput(u) { return {...u, value: u.value.toString(), daa: u.daa.toString()}; }

/** rpc MUST be a connected direct JsonRpc (no failover). receipt contains public data:
 * {txid, transaction: RPC-shaped signed v1 transaction, inputs: [{outpoint,value,spk,covenantId}], feeSompi}.
 * verifyChainAnchor, if supplied, is a trusted async verifier: it must independently check the
 * local profile, pinned factory CID and pinned genesis transaction ID against this node's chain.
 * It receives {call, network, expectedGenesis, pruningPointHash} and must return exactly true.
 * accepted(receipt,{cursor}) returns node-derived evidence; live(receipt) returns a node-derived snapshot.
 * Each operation throws on missing data, reorg, connection change, or mismatch. */
export function createV3Tn10Evidence({rpc, verifyChainAnchor}) {
  need(rpc instanceof JsonRpc && rpc.ws?.readyState === 1, 'DIRECT_CONNECTED_RPC_REQUIRED');
  need(verifyChainAnchor === undefined || typeof verifyChainAnchor === 'function', 'CHAIN_ANCHOR_VERIFIER');
  async function run(task) {
    const coverage = await rpc.holdChainObservation();
    const context = queryContext(rpc);
    const fence = () => need(rpc.chainObservationCurrent(coverage) && sameQueryContext(context, queryContext(rpc)), 'READ_VIEW_CHANGED');
    const call = async (method, params = {}) => { fence(); const r = await rpc.call(method, params); fence(); return r; };
    const info = await call('getServerInfo');
    need(info?.networkId === NETWORK && info.isSynced === true && info.hasUtxoIndex === true && typeof info.serverVersion === 'string' && info.serverVersion.length > 0 && own(info, 'virtualDaaScore'), 'NODE_IDENTITY');
    const virtualDaa = number(info.virtualDaaScore);
    const dag = await call('getBlockDagInfo');
    need(dag?.network === NETWORK && own(dag, 'virtualDaaScore') && hash(dag.pruningPointHash), 'NODE_DAG'); number(dag.virtualDaaScore);
    let genesis, identitySource;
    try {
      genesis = await call('getBlock', {hash: GENESIS, includeTransactions: false});
    } catch (err) {
      fence();
      const message = typeof err?.rpc === 'string' ? err.rpc : err?.rpc?.message;
      if (!(err instanceof RpcError && err.method === 'getBlock' && typeof message === 'string' &&
        new RegExp(`(?:^|: )cannot find header ${GENESIS}$`).test(message) && verifyChainAnchor)) throw err;
      const allowed = new Set(['getServerInfo', 'getBlockDagInfo', 'getBlock', 'getSink', 'getSinkBlueScore',
        'getUtxosByAddresses', 'getUtxosByCovenantIds', 'getTransactionsByAcceptingBlock',
        'getVirtualChainFromBlock', 'getVirtualChainFromBlockV2']);
      const anchorCall = (method, params = {}) => { need(allowed.has(method), 'CHAIN_ANCHOR_RPC_METHOD'); return call(method, params); };
      const verified = await verifyChainAnchor(Object.freeze({call: anchorCall, network: NETWORK, expectedGenesis: GENESIS, pruningPointHash: dag.pruningPointHash}));
      fence(); need(verified === true, 'CHAIN_ANCHOR_VERIFICATION');
      identitySource = 'chain-anchor-verification';
    }
    if (identitySource === undefined) {
      need(genesis?.block?.header?.hash === GENESIS, 'NODE_GENESIS');
      identitySource = 'actual-genesis';
    }
    const identity = {genesis: identitySource === 'actual-genesis' ? GENESIS : null, identitySource, pruningPointHash: dag.pruningPointHash};
    const result = await task({call, virtualDaa, info, fence, identity});
    const end = await call('getServerInfo');
    need(end?.networkId === NETWORK && end.isSynced === true && end.hasUtxoIndex === true && end.serverVersion === info.serverVersion && own(end, 'virtualDaaScore') && number(end.virtualDaaScore) >= virtualDaa, 'NODE_IDENTITY_CHANGED');
    fence(); return result;
  }
  function receiptData(receipt) {
    need(receipt && hash(receipt.txid) && own(receipt, 'feeSompi'), 'RECEIPT');
    const tx = transaction(receipt.transaction), inputs = expectedInputs(receipt.inputs, tx);
    need(referenceTxId(tx) === receipt.txid, 'RECEIPT_TXID');
    const fee = number(receipt.feeSompi);
    need(fee <= MAX_FEE, 'FEE_LIMIT');
    return {tx, inputs, fee, txid: receipt.txid};
  }
  return Object.freeze({
    async live(receipt) {
      const expected = receiptData(receipt);
      return run(async ({call, virtualDaa, info, identity}) => {
        const addresses = [...new Set(expected.inputs.map(u => spkToAddress(u.spk, 'kaspatest')))];
        need(addresses.length > 0 && addresses.length <= 64 && addresses.every(a => typeof a === 'string' && a.startsWith('kaspatest:')), 'ADDRESS_SCOPE');
        const r = await call('getUtxosByAddresses', {addresses});
        need(Array.isArray(r?.entries) && r.entries.length <= 5000, 'UTXO_RESPONSE');
        const found = new Map(), wanted = new Set(expected.inputs.map(u => point(u.outpoint)));
        for (const entry of r.entries) {
          const p = outpoint(entry?.outpoint), k = point(p);
          if (!wanted.has(k)) continue;
          need(!found.has(k), 'DUPLICATE_UTXO'); found.set(k, inputEntry(entry.utxoEntry, p));
        }
        const inputs = expected.inputs.map(u => { const x = found.get(point(u.outpoint)); need(x, 'UTXO_MISSING'); return x; });
        compareInputs(inputs, expected.inputs);
        const fee = inputs.reduce((a, u) => a + u.value, 0n) - expected.tx.outputs.reduce((a, o) => a + o.value, 0n);
        need(fee >= 0n && fee === expected.fee && fee <= MAX_FEE, 'ACTUAL_FEE');
        return {source: 'node', network: NETWORK, ...identity, serverVersion: info.serverVersion, virtualDaa: virtualDaa.toString(), txid: expected.txid, feeSompi: fee.toString(), inputs: inputs.map(serialInput)};
      });
    },
    async accepted(receipt, {cursor} = {}) {
      const expected = receiptData(receipt); need(hash(cursor), 'CURSOR_REQUIRED');
      return run(async ({call, virtualDaa, info, fence, identity}) => {
        const view = {call};
        const found = await searchAccepted(view, expected.txid, cursor);
        need(found.accepting && found.complete === true, 'ACCEPTANCE_NOT_FOUND');
        let raw;
        const capture = {call: async (method, params) => {
          const r = await call(method, params);
          if (method === 'getVirtualChainFromBlockV2') {
            const n = r?.addedChainBlockHashes?.indexOf(found.accepting);
            const row = n >= 0 ? r.chainBlockAcceptedTransactions?.[n] : null;
            const hits = row?.acceptedTransactions?.filter(t => t.verboseData?.transactionId === expected.txid);
            need(Array.isArray(hits) && hits.length === 1, 'FULL_TRANSACTION_MISSING'); raw = hits[0];
          }
          return r;
        }};
        const ev = await acceptedAt(capture, expected.txid, found.accepting);
        need(raw && own(raw.verboseData, 'computeMass') && raw.verboseData.computeMass !== null, 'COMPUTE_MASS_MISSING');
        const actual = transaction(raw);
        need(referenceTxId(actual) === expected.txid && stable(actual) === stable(expected.tx), 'ACCEPTED_TRANSACTION_MISMATCH');
        const inputs = raw.inputs.map(i => inputEntry(i.verboseData?.utxoEntry, i.previousOutpoint));
        compareInputs(inputs, expected.inputs);
        const fee = inputs.reduce((a, u) => a + u.value, 0n) - actual.outputs.reduce((a, o) => a + o.value, 0n);
        need(fee >= 0n && fee === expected.fee && fee <= MAX_FEE, 'ACTUAL_FEE');
        need(virtualDaa >= ev.acceptingDaa && virtualDaa - ev.acceptingDaa >= 100n, 'ACCEPTANCE_DEPTH');
        fence();
        return {source: 'node', network: NETWORK, ...identity, serverVersion: info.serverVersion,
          txid: referenceTxId(actual), accepted: true, acceptingBlock: ev.accepting, acceptingDaa: ev.acceptingDaa.toString(),
          virtualDaa: virtualDaa.toString(), depth: (virtualDaa - ev.acceptingDaa).toString(), feeSompi: fee.toString(),
          computeMass: number(raw.verboseData.computeMass).toString(), storageMass: actual.storageMass.toString(),
          transaction: serialTx(actual), inputs: inputs.map(serialInput)};
      });
    },
  });
}
