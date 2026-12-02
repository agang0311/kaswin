import test from 'node:test';
import assert from 'node:assert/strict';
import {createKaswinV3Adapter, v3RoundKey} from '../../scripts/protocols/kaswin-v3.mjs';
import {MemoryStore, RoundStore} from '../../scripts/store/round-store.mjs';

const hash = n => n.toString(16).padStart(64, '0');
const cursor = hash(1), txid = hash(2), oldBlock = hash(3);

// Isolate the acceptance state machine: authentication is tested elsewhere and these
// cases deliberately use no wallet, signatures, network, artifacts or REST service.
function adapter() {
  const a = createKaswinV3Adapter({profile: {id: hash(9), frames: {factory: {}}}});
  return {...a, authenticateIntent: async () => {}};
}
function intent() {
  return {txid, cursor, status: 'UNKNOWN', action: 'GENESIS', draft: {inputUtxos: []},
    checkedAt: 123, restWitness: {source: 'https://example.invalid', txid, fields: {ok: true}, acceptingBlockHash: hash(88)},
    restCheck: {txid, nodeCheckedAt: 123, hint: {acceptingBlockHash: hash(88)}, node: {result: 'UNAVAILABLE'}}};
}
function node({pages = [], poolError = null, displaced = false} = {}) {
  const calls = [];
  let page = 0;
  return {calls, async currentDaa() { return 1000n; }, async call(method, params) {
    calls.push([method, params]);
    if (method === 'getBlock') {
      if (displaced && params.hash === oldBlock) return {block: {header: {hash: oldBlock}, verboseData: {isChainBlock: false}}};
      return {block: {header: {hash: params.hash, blueScore: '10'}, verboseData: {isChainBlock: true, selectedParentHash: hash(4)}}};
    }
    if (method === 'getSinkBlueScore') return {blueScore: '10'};
    if (method === 'getVirtualChainFromBlock') return pages[page++] ?? {removedChainBlockHashes: [], addedChainBlockHashes: [], acceptedTransactionIds: []};
    if (method === 'getVirtualChainFromBlockV2') return {removedChainBlockHashes: [], addedChainBlockHashes: [oldBlock], chainBlockAcceptedTransactions: [{chainBlockHeader: {hash: oldBlock}, acceptedTransactions: []}]};
    if (method === 'getMempoolEntry') {
      if (poolError) throw poolError;
      return {mempoolEntry: {transaction: {}, fee: '1'}};
    }
    throw new Error(`unexpected RPC: ${method}`);
  }};
}
const page = (blocks = [], rows = [], removed = []) => ({removedChainBlockHashes: removed, addedChainBlockHashes: blocks, acceptedTransactionIds: rows});

test('v3 UNKNOWN is preserved when REST claims acceptance but the node finds none', async () => {
  const a = adapter(), rpc = node(), i = intent();
  const round = {intent: i, receipts: [], pending: []};
  let restCalls = 0;
  const result = await a.trackRoundIntent({rpc, round, net: {rest: 'https://example.invalid'}, fetcher: async () => { restCalls++; throw new Error('unexpected REST'); }});
  assert.equal(result.accepted, false);
  assert.equal(result.candidate, false);
  assert.equal(result.complete, true);
  assert.equal(result.round.intent.status, 'UNKNOWN');
  assert.deepEqual(result.round.receipts, []);
  assert.deepEqual(result.round.pending, []);
  assert.equal(restCalls, 0);
});

test('v3 accepted-id hint cannot replace full node acceptance evidence', async () => {
  const rpc = node({pages: [page([oldBlock], [{acceptingBlockHash: oldBlock, acceptedTransactionIds: [txid]}])]});
  await assert.rejects(adapter().checkIntentAcceptance({rpc, intent: intent()}), e => e.code === 'NOT_ACCEPTED');
});

test('v3 recover propagates mempool failure without resubmitting an UNKNOWN intent', async () => {
  const a = adapter(), failure = new Error('mempool unavailable'), rpc = node({poolError: failure});
  let submissions = 0;
  a.submitIntent = async () => { submissions++; };
  const i = intent();
  await assert.rejects(a.checkIntentAcceptance({rpc, intent: i, recover: true}), e => e === failure);
  assert.equal(i.status, 'UNKNOWN');
  assert.equal(submissions, 0);
});

test('v3 incomplete four-page search checkpoints progress but cannot trigger recovery', async () => {
  const blocks = [11, 12, 13, 14].map(hash);
  const rpc = node({pages: blocks.map(b => page([b]))}), a = adapter(), i = intent();
  const checkpoints = [];
  a.submitIntent = async () => { throw new Error('unexpected submission'); };
  const result = await a.checkIntentAcceptance({rpc, intent: i, recover: true, checkpoint: async x => checkpoints.push(x.cursor)});
  assert.equal(result.complete, false);
  assert.equal(result.accepted, false);
  assert.equal(i.cursor, blocks.at(-1));
  assert.deepEqual(checkpoints, [blocks.at(-1)]);
  assert.equal(rpc.calls.some(([method]) => method === 'getMempoolEntry'), false);
});

test('v3 reorg with incomplete search waits; mempool failure after complete search is not a drop', async () => {
  const a = adapter(), entry = {txid, acceptingBlock: oldBlock, acceptingDaa: '900', intent: intent()};
  const incomplete = node({displaced: true, pages: [21, 22, 23, 24].map(n => page([hash(n)]))});
  assert.equal((await a.recheckCandidate({rpc: incomplete, entry, now: 500000})).status, 'WAIT');
  assert.equal(incomplete.calls.some(([method]) => method === 'getMempoolEntry'), false);
  const failure = new Error('mempool offline'), complete = node({displaced: true, poolError: failure});
  await assert.rejects(a.recheckCandidate({rpc: complete, entry, now: 500000}), e => e === failure);
});

test('v3 cursor reorg during acceptance search remains unresolved', async () => {
  const rpc = node({pages: [page([], [], [hash(30)]), page([], [], [hash(31)])]});
  const result = await adapter().checkIntentAcceptance({rpc, intent: intent(), recover: true});
  assert.equal(result.accepted, false);
  assert.equal(result.complete, false);
  assert.equal(result.transient, 'CURSOR_REORG');
  assert.equal(rpc.calls.some(([method]) => method === 'getMempoolEntry'), false);
});

test('atomic store blocks unresolved v3 GENESIS across distinct factory slots even without shared inputs', async () => {
  const store = new RoundStore(new MemoryStore());
  const root = hash(40);
  const make = (slot, status) => ({cid: v3RoundKey(root, BigInt(slot)), protocol: 'kaswin-v3', v3: {kaswinCid: root, roundId: BigInt(slot)},
    intent: {action: 'GENESIS', status, draft: {transaction: {inputs: [{previousOutpoint: {transactionId: hash(50 + slot), index: slot}}]}}}});
  for (const status of ['PREPARED', 'SUBMITTED', 'UNKNOWN', 'REJECTED']) {
    const first = make(0, status), second = make(1, 'PREPARED');
    await store.create(first);
    await assert.rejects(store.create(second), /INTENT_UNRESOLVED_REPLACEMENT_BLOCKED/);
    assert.equal(await store.get(second.cid), null);
    const saved = await store.get(first.cid);
    await store.remove(first.cid, saved.revision);
  }
  // Once the first intent is resolved, a different slot is allowed.
  await store.create(make(0, 'ACCEPTED'));
  await store.create(make(1, 'PREPARED'));
  assert.ok(await store.get(make(1, 'PREPARED').cid));
});
