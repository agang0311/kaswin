/** Read-only TN10 chain anchor for the independently pinned V3 Factory deployment.
 * No network connection is created here; use only with the fenced call supplied by
 * createV3Tn10Evidence. Importing this module performs no I/O. */
import {readFile} from 'node:fs/promises';
import {parseKaswinV3Frame, scriptPubKeyForState, redeemForState} from '../../scripts/protocols/kaswin-v3/profile.mjs';
import {KASWIN_V3_TEMPLATE_ORDER, FROZEN_V3_TEMPLATE_HASHES} from '../../scripts/protocols/kaswin-v3/constants.mjs';
import {reconstructOutputFromCreatingTx} from '../../scripts/protocols/kaswin-v3/discovery.mjs';
import {hex, scriptPushes, unhex} from '../../scripts/core.mjs';
import {referenceTxId, validateTransaction} from '../../scripts/core/lib/transaction.js';
import {parseSpk, txFromRpc} from '../../scripts/chain/nodes.mjs';
import {uint} from '../../scripts/chain/json.mjs';
import {spkToAddress} from '../../scripts/wallet/address.mjs';

const GENESIS = 'f896a3034873be1739fc4359236899fd3d65d2bc94f9780df0d0da3eb1cc4370';
const FACTORY_TXID = '4f0990f064e748dbbd673f4ae516f8325100cc48dfe3f2bef90e978e18d0886c';
const FACTORY_CID = 'fadca6dd09a23e5f559e89f754f4bdc702b730967fd868a62690360a362dd832';
const FACTORY_PROFILE = '5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c';
const ARTIFACT = new URL('../../contracts/kaswin-v3/artifacts/factory.json', import.meta.url);
const need = (ok, code) => { if (!ok) throw new Error(code); };

/** Same-node anchor, not proof of genesis acceptance. First-generation successors
 * are bound directly to a pinned original outpoint; deeper lineage fails closed. */
export async function verifyV3Tn10ChainAnchor({call, network, expectedGenesis, pruningPointHash}) {
  need(typeof call === 'function' && network === 'testnet-10' && expectedGenesis === GENESIS &&
    typeof pruningPointHash === 'string' && /^[0-9a-f]{64}$/.test(pruningPointHash), 'CHAIN_ANCHOR_CONTEXT');
  const artifact = await readFile(ARTIFACT, 'utf8');
  const frame = parseKaswinV3Frame('factory', artifact, FACTORY_PROFILE);
  const profile = {frames: {factory: frame}};
  const slots = Array.from({length: 4}, (_, index) => {
    const spk = scriptPubKeyForState({role: 0, version: 3, nextRoundId: BigInt(index), stride: 4}, profile);
    const address = spkToAddress(spk, 'kaspatest');
    need(typeof address === 'string' && address.startsWith('kaspatest:'), 'CHAIN_ANCHOR_ADDRESS');
    return {spk, address};
  });
  need(new Set(slots.map(s => s.address)).size === 4, 'CHAIN_ANCHOR_ADDRESSES');
  const response = await call('getUtxosByAddresses', {addresses: slots.map(s => s.address)});
  need(Array.isArray(response?.entries) && response.entries.length <= 5000, 'CHAIN_ANCHOR_UTXO_RESPONSE');
  const seen = new Set();
  for (const entry of response.entries) {
    const p = entry?.outpoint;
    need(p && typeof p.transactionId === 'string' && /^[0-9a-f]{64}$/.test(p.transactionId) &&
      Number.isSafeInteger(p.index) && p.index >= 0 && p.index <= 0xffffffff, 'CHAIN_ANCHOR_OUTPOINT');
    if (p.transactionId !== FACTORY_TXID || p.index >= slots.length) continue;
    need(!seen.has(p.index), 'CHAIN_ANCHOR_DUPLICATE');
    seen.add(p.index);
    const u = entry.utxoEntry;
    need(u && Object.hasOwn(u, 'amount') && Object.hasOwn(u, 'scriptPublicKey') &&
      Object.hasOwn(u, 'covenantId'), 'CHAIN_ANCHOR_UTXO_FIELDS');
    const actual = typeof u.scriptPublicKey === 'string' ? parseSpk(u.scriptPublicKey) : u.scriptPublicKey;
    const expected = slots[p.index].spk;
    need(uint(u.amount) === 400_000_000n && u.covenantId === FACTORY_CID &&
      actual?.version === expected.version && actual.script === expected.script, 'CHAIN_ANCHOR_UTXO_MISMATCH');
  }
  if (seen.size > 0) return true;

  // Load the complete pinned profile: the shared reconstruction helper checks each
  // frame before reaching Factory. No REST, local-scan fallback, or callback verdict.
  for (const name of KASWIN_V3_TEMPLATE_ORDER) {
    if (name === 'factory') continue;
    const json = await readFile(new URL(`../../contracts/kaswin-v3/artifacts/${name}.json`, import.meta.url), 'utf8');
    profile.frames[name] = parseKaswinV3Frame(name, json, FROZEN_V3_TEMPLATE_HASHES[name]);
  }
  let cursor = null;
  const cursors = new Set(), outpoints = new Set();
  for (let page = 0; page < 50; page++) {
    const params = {covenantIds: [FACTORY_CID], scriptPublicKeys: []};
    if (cursor !== null) params.cursor = cursor;
    const res = await call('getUtxosByCovenantIds', params);
    need(Array.isArray(res?.entries) && res.entries.length <= 5000 && Object.hasOwn(res, 'nextCursor'), 'CHAIN_ANCHOR_CID_RESPONSE');
    for (const entry of res.entries) {
      const p = entry?.outpoint, u = entry?.utxoEntry;
      need(p && typeof p.transactionId === 'string' && /^[0-9a-f]{64}$/.test(p.transactionId) &&
        Number.isSafeInteger(p.index) && p.index >= 0 && p.index <= 0xffffffff, 'CHAIN_ANCHOR_OUTPOINT');
      const key = `${p.transactionId}:${p.index}`;
      need(!outpoints.has(key), 'CHAIN_ANCHOR_DUPLICATE'); outpoints.add(key);
      need(u && u.covenantId === FACTORY_CID && Object.hasOwn(u, 'amount') &&
        Object.hasOwn(u, 'scriptPublicKey') && Object.hasOwn(u, 'blockDaaScore'), 'CHAIN_ANCHOR_UTXO_FIELDS');
      if (p.index !== 0 || uint(u.amount) !== 400_000_000n) continue;
      const actual = typeof u.scriptPublicKey === 'string' ? parseSpk(u.scriptPublicKey) : u.scriptPublicKey;
      const daa = uint(u.blockDaaScore);
      need(daa > 0n && daa <= BigInt(Number.MAX_SAFE_INTEGER), 'CHAIN_ANCHOR_DAA');
      const found = await call('getTransactionsByAcceptingBlock', {acceptingBlock: {daaScore: Number(daa)}, transactionIds: [p.transactionId]});
      need(Array.isArray(found?.transactions) && found.transactions.length === 1, 'CHAIN_ANCHOR_CREATING_TX');
      const raw = found.transactions[0];
      need(raw?.verboseData?.transactionId === p.transactionId && raw.version === 1 &&
        Array.isArray(raw.inputs) && raw.inputs.length > 0 && Array.isArray(raw.outputs) && raw.outputs.length > 0 &&
        ['lockTime', 'subnetworkId', 'gas', 'payload', 'storageMass'].every(k => Object.hasOwn(raw, k) && raw[k] != null) &&
        raw.inputs.every(i => i?.previousOutpoint && typeof i.signatureScript === 'string' && Object.hasOwn(i, 'sequence') && Object.hasOwn(i, 'computeBudget')) &&
        raw.outputs.every(o => o && Object.hasOwn(o, 'value') && Object.hasOwn(o, 'scriptPublicKey') && Object.hasOwn(o, 'covenant')), 'CHAIN_ANCHOR_TX_FIELDS');
      const tx = txFromRpc(raw); validateTransaction(tx);
      need(referenceTxId(tx) === p.transactionId, 'CHAIN_ANCHOR_TXID');
      const prev = tx.inputs[0].previousOutpoint;
      if (prev.transactionId !== FACTORY_TXID || prev.index >= slots.length) continue;
      const output = tx.outputs[0];
      need(output.value === 400_000_000n && output.covenant?.covenantId === FACTORY_CID && output.covenant.authorizingInput === 0 &&
        actual?.version === output.scriptPublicKey.version && actual.script === output.scriptPublicKey.script, 'CHAIN_ANCHOR_OUTPUT');
      const pushes = scriptPushes(unhex(tx.inputs[0].signatureScript));
      const initial = {role: 0, version: 3, nextRoundId: BigInt(prev.index), stride: 4};
      need(pushes.length >= 2 && hex(pushes[pushes.length - 1]) === hex(redeemForState(initial, profile)), 'CHAIN_ANCHOR_INPUT_REDEEM');
      const normalized = {inputs: tx.inputs, outputs: tx.outputs.map(o => ({value: o.value, spk: o.scriptPublicKey,
        covenantId: o.covenant?.covenantId ?? null, authorizingInput: o.covenant?.authorizingInput ?? null}))};
      const recovered = reconstructOutputFromCreatingTx({tx: normalized, outputIndex: 0, expectedSpk: actual, profile, expectedKind: 'factory'});
      need(recovered.state.role === 0 && recovered.state.version === 3 && recovered.state.stride === 4 &&
        recovered.state.nextRoundId === BigInt(prev.index) + 4n && recovered.scriptPubKey.version === actual.version &&
        recovered.scriptPubKey.script === actual.script, 'CHAIN_ANCHOR_FACTORY_STATE');
      return true;
    }
    if (res.nextCursor === null) throw new Error('CHAIN_ANCHOR_NO_AUTHENTICATED_FACTORY');
    need(typeof res.nextCursor === 'string' && res.nextCursor.length > 0 && !cursors.has(res.nextCursor), 'CHAIN_ANCHOR_CURSOR');
    cursors.add(res.nextCursor); cursor = res.nextCursor;
  }
  throw new Error('CHAIN_ANCHOR_PAGE_LIMIT');
}
