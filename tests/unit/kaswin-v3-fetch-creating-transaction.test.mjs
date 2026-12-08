import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchCreatingTransaction} from '../../scripts/protocols/kaswin-v3/discovery.mjs';

// Synthetic offline transaction in the REST response shape; no chain acceptance is implied.
const txid = 'ab'.repeat(32);
const previousTxid = 'cd'.repeat(32);
const utxo = {outpoint: {transactionId: txid, index: 0}, daa: 123n};
const restTx = {
  transaction_id: txid,
  inputs: [{previous_outpoint_hash: previousTxid, previous_outpoint_index: 1, signature_script: '0101'}],
  outputs: [{amount: '123456789', script_public_key: '51', script_public_key_version: 0}],
  is_accepted: true,
  payload: '',
};
const nodeTx = {
  verboseData: {transactionId: txid},
  inputs: [{previousOutpoint: {transactionId: previousTxid, index: 1}, signatureScript: '0101'}],
  outputs: [{value: '123456789', scriptPublicKey: {version: 0, script: '51'}}],
};

for (const {name, rpcOptions, fetchOptions} of [
  {name: 'allowNodeTxRpc is false', rpcOptions: {supportsTxByAccepting: true}, fetchOptions: {allowNodeTxRpc: false}},
  {name: 'supportsTxByAccepting is false', rpcOptions: {supportsTxByAccepting: false}, fetchOptions: {allowNodeTxRpc: true}},
]) {
  test(`${name}: skips node transaction RPC and falls back to REST`, async () => {
    const rpcCalls = [];
    const restCalls = [];
    const rpc = {
      supportsCovenantRpc: true,
      ...rpcOptions,
      async call(method, params) {
        rpcCalls.push({method, params});
        return {transactions: [nodeTx]};
      },
    };
    const fetcher = async (url, options) => {
      restCalls.push({url, options});
      return {ok: true, async json() { return restTx; }};
    };

    const result = await fetchCreatingTransaction({
      utxo, rpc, restBase: 'https://offline.invalid/', fetcher, ...fetchOptions,
    });

    assert.deepEqual(rpcCalls, []);
    assert.deepEqual(restCalls, [{
      url: `https://offline.invalid/transactions/${txid}?inputs=true&outputs=true`,
      options: {method: 'GET', credentials: 'omit', cache: 'no-store'},
    }]);
    assert.equal(result.source, 'rest');
    assert.equal(result.tx.txid, txid);
    assert.deepEqual(result.tx.inputs, [{
      previousOutpoint: {transactionId: previousTxid, index: 1}, signatureScript: '0101',
    }]);
    assert.deepEqual(result.tx.outputs, [{
      value: 123456789n, spk: {version: 0, script: '51'}, covenantId: null, authorizingInput: null,
    }]);
  });
}

test('enabled transaction RPC uses the accepting DAA and avoids REST', async () => {
  const rpcCalls = [];
  const restCalls = [];
  const rpc = {
    supportsCovenantRpc: true,
    supportsTxByAccepting: true,
    async call(method, params) {
      rpcCalls.push({method, params});
      return {transactions: [nodeTx]};
    },
  };
  const fetcher = async (...args) => {
    restCalls.push(args);
    return {ok: true, async json() { return restTx; }};
  };

  const result = await fetchCreatingTransaction({
    utxo, rpc, allowNodeTxRpc: true, restBase: 'https://offline.invalid', fetcher,
  });

  assert.deepEqual(rpcCalls, [{
    method: 'getTransactionsByAcceptingBlock',
    params: {acceptingBlock: {daaScore: 123}, transactionIds: [txid]},
  }]);
  assert.deepEqual(restCalls, []);
  assert.equal(result.source, 'node');
  assert.equal(result.tx.txid, txid);
  assert.equal(result.tx.outputs[0].value, 123456789n);
});
