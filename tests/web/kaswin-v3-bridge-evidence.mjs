/** Node-only bridge wiring. Importing this module performs no I/O. */
import {createV3Tn10Evidence} from './kaswin-v3-tn10-evidence.mjs';
import {parseSpk, spkText} from '../../scripts/chain/nodes.mjs';
import {parseJson} from '../../scripts/chain/json.mjs';

const need = (ok, code) => { if (!ok) throw new Error(code); };
const network = id => need(id === 'testnet-10', 'BRIDGE_EVIDENCE_NETWORK');
const jsonValue = value => JSON.parse(JSON.stringify(value, (_key, v) => typeof v === 'bigint' ? v.toString() : v));

// The evidence adapter expects the RPC transaction shape, not the extension's PSKT shape.
function rpcTransaction(tx) {
  return jsonValue({...tx, outputs: tx.outputs.map(o => ({...o, scriptPublicKey:
    typeof o.scriptPublicKey === 'string' ? o.scriptPublicKey : spkText(o.scriptPublicKey)}))});
}
function parseSignedTransaction(response) {
  const p = parseJson(response);
  need(p && Array.isArray(p.inputs) && Array.isArray(p.outputs), 'BRIDGE_EVIDENCE_RESPONSE');
  return {version: p.version, inputs: p.inputs.map(i => ({previousOutpoint: {transactionId: i.transactionId, index: i.index},
    signatureScript: i.signatureScript, sequence: i.sequence, computeBudget: i.computeBudget})),
    outputs: p.outputs, lockTime: p.lockTime, subnetworkId: p.subnetworkId, gas: p.gas,
    payload: p.payload, storageMass: p.storageMass};
}
function requestInputs(request) {
  const p = parseJson(request);
  need(p && Array.isArray(p.inputs), 'BRIDGE_EVIDENCE_REQUEST');
  return p.inputs.map(i => ({outpoint: {transactionId: i.transactionId, index: i.index},
    value: i.utxo.amount, spk: parseSpk(i.utxo.scriptPublicKey), covenantId: i.utxo.covenantId ?? null}));
}

/** Production wiring: rpc must be an already-connected direct JsonRpc. */
export function createV3Tn10BridgeVerifiers({rpc, verifyChainAnchor}) {
  return createV3Tn10BridgeVerifierTestFactory({evidence: createV3Tn10Evidence({rpc, verifyChainAnchor})});
}

/** Offline injection point for a synthetic evidence adapter; never use it as node proof. */
export function createV3Tn10BridgeVerifierTestFactory({evidence}) {
  need(evidence && typeof evidence.live === 'function' && typeof evidence.accepted === 'function', 'BRIDGE_EVIDENCE_ADAPTER');
  return Object.freeze({
    async verifyUtxos({networkId, txid, draft}) {
      network(networkId);
      const receipt = {txid, transaction: rpcTransaction(draft.transaction), inputs: draft.inputUtxos, feeSompi: draft.fee};
      await evidence.live(receipt);
      return true;
    },
    async verifyAccepted({networkId, txid, request, response, signedTransaction, feeSompi, evidence: hint}) {
      network(networkId);
      need(hint && typeof hint.cursor === 'string' && /^[0-9a-f]{64}$/.test(hint.cursor), 'BRIDGE_EVIDENCE_CURSOR');
      const receipt = {txid, transaction: parseSignedTransaction(signedTransaction ?? response), inputs: requestInputs(request), feeSompi};
      return evidence.accepted(receipt, {cursor: hint.cursor});
    },
  });
}
