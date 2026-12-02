import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {verifyV3Tn10ChainAnchor} from '../web/kaswin-v3-tn10-chain-anchor.mjs';
import {parseKaswinV3Frame, redeemForState, scriptPubKeyForState} from '../../scripts/protocols/kaswin-v3/profile.mjs';
import {cat, hex, pushBytes} from '../../scripts/core.mjs';
import {referenceTxId} from '../../scripts/core/lib/transaction.js';
import {spkText, txToRpc} from '../../scripts/chain/nodes.mjs';

const GENESIS = 'f896a3034873be1739fc4359236899fd3d65d2bc94f9780df0d0da3eb1cc4370';
const FACTORY_TXID = '4f0990f064e748dbbd673f4ae516f8325100cc48dfe3f2bef90e978e18d0886c';
const CID = 'fadca6dd09a23e5f559e89f754f4bdc702b730967fd868a62690360a362dd832';
const HASH = '5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c';
const context = call => ({call, network: 'testnet-10', expectedGenesis: GENESIS, pruningPointHash: GENESIS});

async function sample() {
  const artifact = await readFile(new URL('../../contracts/kaswin-v3/artifacts/factory.json', import.meta.url), 'utf8');
  const profile = {frames: {factory: parseKaswinV3Frame('factory', artifact, HASH)}};
  const state = n => ({role: 0, version: 3, nextRoundId: BigInt(n), stride: 4});
  const witness = hex(cat(pushBytes(new Uint8Array([1])), pushBytes(redeemForState(state(3), profile))));
  const tx = {version: 1, inputs: [{previousOutpoint: {transactionId: FACTORY_TXID, index: 3}, signatureScript: witness, sequence: 0n, computeBudget: 10}],
    outputs: [{value: 400_000_000n, scriptPublicKey: scriptPubKeyForState(state(7), profile), covenant: {covenantId: CID, authorizingInput: 0}}],
    lockTime: 0n, subnetworkId: '00'.repeat(20), gas: 0n, payload: '', storageMass: 0n};
  const id = referenceTxId(tx), raw = txToRpc(tx);
  raw.verboseData = {transactionId: id};
  const entry = {outpoint: {transactionId: id, index: 0}, utxoEntry: {amount: '400000000', scriptPublicKey: spkText(tx.outputs[0].scriptPublicKey), covenantId: CID, blockDaaScore: '123'}};
  return {tx, raw, entry};
}
function rpc({raw, entry}, options = {}) {
  return async (method, params) => {
    if (method === 'getUtxosByAddresses') return {entries: []};
    if (method === 'getUtxosByCovenantIds') {
      assert.deepEqual(params.covenantIds, [CID]);
      return options.page ?? {entries: [entry], nextCursor: null};
    }
    if (method === 'getTransactionsByAcceptingBlock') return {transactions: [raw]};
    throw Error(`unexpected ${method}`);
  };
}

test('first successor is anchored to the fixed genesis outpoint and live CID', async () => {
  assert.equal(await verifyV3Tn10ChainAnchor(context(rpc(await sample()))), true);
});

test('successor rejects wrong CID, txid, output binding, witness and incomplete pagination', async () => {
  for (const mutate of [
    s => { s.entry.utxoEntry.covenantId = '00'.repeat(32); },
    s => { s.raw.outputs[0].value = 1n; },
    s => { s.raw.inputs[0].signatureScript = '0101'; },
    s => { s.entry.utxoEntry.scriptPublicKey = '000051'; },
  ]) {
    const s = await sample(); mutate(s);
    await assert.rejects(() => verifyV3Tn10ChainAnchor(context(rpc(s))));
  }
  const s = await sample();
  await assert.rejects(() => verifyV3Tn10ChainAnchor(context(rpc(s, {page: {entries: []}}))), /CID_RESPONSE/);
});

test('a deeper successor and a changed authorizing input fail closed', async () => {
  const deeper = await sample();
  deeper.tx.inputs[0].previousOutpoint.transactionId = '11'.repeat(32);
  deeper.raw = txToRpc(deeper.tx); deeper.entry.outpoint.transactionId = referenceTxId(deeper.tx);
  deeper.raw.verboseData = {transactionId: deeper.entry.outpoint.transactionId};
  await assert.rejects(() => verifyV3Tn10ChainAnchor(context(rpc(deeper))), /NO_AUTHENTICATED_FACTORY/);
  const wrongSlot = await sample(); wrongSlot.tx.inputs[0].previousOutpoint.index = 2;
  wrongSlot.raw = txToRpc(wrongSlot.tx); wrongSlot.entry.outpoint.transactionId = referenceTxId(wrongSlot.tx);
  wrongSlot.raw.verboseData = {transactionId: wrongSlot.entry.outpoint.transactionId};
  await assert.rejects(() => verifyV3Tn10ChainAnchor(context(rpc(wrongSlot))), /INPUT_REDEEM/);
  const bad = await sample();
  bad.tx.inputs.push({previousOutpoint: {transactionId: '33'.repeat(32), index: 0}, signatureScript: '', sequence: 0n, computeBudget: 0});
  bad.tx.outputs[0].covenant.authorizingInput = 1;
  bad.raw = txToRpc(bad.tx); bad.entry.outpoint.transactionId = referenceTxId(bad.tx);
  bad.raw.verboseData = {transactionId: bad.entry.outpoint.transactionId};
  await assert.rejects(() => verifyV3Tn10ChainAnchor(context(rpc(bad))), /CHAIN_ANCHOR_OUTPUT/);
});
