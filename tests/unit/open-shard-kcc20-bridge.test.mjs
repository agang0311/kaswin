/** Offline synthetic OPEN_SHARD resolver and KasWare bridge regressions.
 * The public pinned KCC20 template is fixture data; no wallet file or network is used.
 * Signatures below are deliberately fake and are never submitted or cryptographically verified.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {covenantId, p2pk} from '../../scripts/core.mjs';
import {extensionSafeJson} from '../../scripts/wallet/extension-wallet.mjs';
import {buildKcc20Witness, kcc20RedeemAndSpk} from '../../scripts/protocols/kaswin-v3/codec.mjs';
import {COLLECT_BASE_RESERVE, KCC20_CHANGE_CARRIER, KCC20_OWNER_SCHEME as SCHEME,
  SHARD_LEDGER_DEPOSIT, SHARD_VAULT_DEPOSIT} from '../../scripts/protocols/kaswin-v3/constants.mjs';
import {leaderSignatureOffset} from '../contracts/test-signer.mjs';
import {createOpenShardKcc20Resolver} from '../web/open-shard-kcc20-resolver.mjs';
import {createKaswareBridgeTestFactory} from '../web/kasware-bridge.mjs';

const KEY = '11'.repeat(32), OTHER = '22'.repeat(32), ASSET = '33'.repeat(32), MANAGER = '44'.repeat(32);
const SIGNATURE = 'ab'.repeat(64) + '01';
const suffixUrl = new URL('../../contracts/kusdt-v2/artifacts/kcc20-suffix.json', import.meta.url);
const point = byte => ({transactionId: byte.repeat(32), index: 0});
const binding = (covenantId, authorizingInput) => ({covenantId, authorizingInput});

async function fixture({exact = false, inputOwner = KEY} = {}) {
  const {suffixHex} = JSON.parse(await readFile(suffixUrl, 'utf8'));
  const suffix = Uint8Array.from(Buffer.from(suffixHex, 'hex'));
  const inputState = {amount: exact ? 6n : 10n, owner: inputOwner, ownerScheme: SCHEME.P2PK_SCHNORR};
  const input = kcc20RedeemAndSpk(inputState, suffix);
  const shardSpk = {version: 0, script: 'aa20' + '55'.repeat(32) + '87'};
  const shardValue = SHARD_LEDGER_DEPOSIT + COLLECT_BASE_RESERVE;
  const shardCid = covenantId(point('02'), [{index: 1, value: shardValue, spk: shardSpk}]);
  const states = [{amount: 6n, owner: shardCid, ownerScheme: SCHEME.OWNER_COVENANT_ID}];
  if (!exact) states.push({amount: 4n, owner: KEY, ownerScheme: SCHEME.P2PK_SCHNORR});
  const utxo = {outpoint: point('03'), value: 300_000_000n, stateBytes: input.redeem.slice(34, 146), redeemBytes: input.redeem};
  const outputs = [
    {value: 100_000_000n, scriptPublicKey: p2pk(KEY), covenant: binding(MANAGER, 0)},
    {value: shardValue, scriptPublicKey: shardSpk, covenant: binding(shardCid, 1)},
    ...states.map((s, i) => ({value: i ? KCC20_CHANGE_CARRIER : SHARD_VAULT_DEPOSIT,
      scriptPublicKey: kcc20RedeemAndSpk(s, suffix).scriptPubKey, covenant: binding(ASSET, 2)})),
  ];
  const outputTotal = outputs.reduce((n, o) => n + o.value, 0n);
  const draft = {transaction: {version: 1, inputs: [point('01'), point('02'), point('03')].map(previousOutpoint =>
    ({previousOutpoint, signatureScript: '', sequence: 0n, computeBudget: 0})), outputs,
    lockTime: 0n, subnetworkId: '00'.repeat(20), gas: 0n, payload: '', storageMass: 0n},
    inputUtxos: [
      {outpoint: point('01'), value: 100_000_000n, spk: p2pk(KEY), covenantId: MANAGER},
      {outpoint: point('02'), value: outputTotal - 400_000_000n + 1000n, spk: p2pk(KEY), covenantId: null},
      {outpoint: point('03'), value: utxo.value, spk: input.scriptPubKey, covenantId: ASSET},
    ], authorizedInputIndices: [1, 2], fee: 1000n};
  const config = {assetCid: ASSET, buyerPk: KEY, price: 3n, qty: 2n, utxo, expectedShardSpk: shardSpk};
  const witness = buildKcc20Witness({nextStates: states, redeemBytes: input.redeem, leader: true,
    ownerScheme: SCHEME.P2PK_SCHNORR}).scriptHex;
  return {config, draft, witness, suffix, shardCid};
}
const resolve = (resolver, draft) => resolver({networkId: 'testnet-10', txid: '99'.repeat(32), inputIndex: 2, draft});

test('OPEN_SHARD resolver builds the exact leader witness with and without token change', async () => {
  for (const exact of [false, true]) {
    const f = await fixture({exact});
    const resolver = createOpenShardKcc20Resolver(f.config);
    assert.equal(await resolve(resolver, f.draft), f.witness);
    assert.equal(f.draft.transaction.outputs.length, exact ? 3 : 4);
  }
});

test('OPEN_SHARD resolver rejects tampered vault, change and input owner', async () => {
  const f = await fixture();
  const resolver = createOpenShardKcc20Resolver(f.config);
  const badVault = structuredClone(f.draft);
  badVault.transaction.outputs[2].scriptPublicKey = kcc20RedeemAndSpk(
    {amount: 6n, owner: OTHER, ownerScheme: SCHEME.OWNER_COVENANT_ID}, f.suffix).scriptPubKey;
  await assert.rejects(() => resolve(resolver, badVault), /OPEN_SHARD_KCC20_OUTPUT/);
  const badChange = structuredClone(f.draft);
  badChange.transaction.outputs[3].scriptPublicKey = kcc20RedeemAndSpk(
    {amount: 4n, owner: OTHER, ownerScheme: SCHEME.P2PK_SCHNORR}, f.suffix).scriptPubKey;
  await assert.rejects(() => resolve(resolver, badChange), /OPEN_SHARD_KCC20_OUTPUT/);
  const badCarrier = structuredClone(f.draft);
  badCarrier.transaction.outputs[3].value += 1n;
  await assert.rejects(() => resolve(resolver, badCarrier), /OPEN_SHARD_KCC20_OUTPUT/);
  const wrongOwner = await fixture({inputOwner: OTHER});
  assert.throws(() => createOpenShardKcc20Resolver(wrongOwner.config), /OPEN_SHARD_KCC20_OWNER/);
  const wrongPoint = structuredClone(f.draft);
  wrongPoint.inputUtxos[2].outpoint = point('04');
  await assert.rejects(() => resolve(resolver, wrongPoint), /OPEN_SHARD_KCC20_INPUT_UTXO/);
});

function fakePage() {
  const frame = {url: () => 'http://127.0.0.1:9000/'};
  return {bindings: {}, mainFrame: () => frame, async exposeBinding(name, fn) { this.bindings[name] = fn; },
    async addInitScript() {}, async evaluate() {}};
}

async function bridgeFixture(t, {allowed = [ASSET], resolver = true} = {}) {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), 'kaswin-kcc20-unit-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const page = fakePage(), events = [];
  let calls = 0, resolverCalls = 0, seenDraft;
  const factory = await createKaswareBridgeTestFactory({ledgerRoot: root,
    acquireLock: () => () => {},
    onPersistStep: ({phase, stage}) => { if (stage === 'afterDirSync') events.push(phase); },
    openSigner: async () => ({address: 'synthetic-address', key: KEY, close() {}, async sign(draft) {
      calls++;
      const ledger = JSON.parse(await readFile(join(root, 'kasware-bridge-intents.json'), 'utf8'));
      assert.equal(ledger.intents[0].status, 'RESERVED');
      seenDraft = structuredClone(draft);
      for (const i of draft.authorizedInputIndices) draft.transaction.inputs[i].signatureScript = '41' + SIGNATURE;
      for (const s of draft.scriptInputs) {
        const offset = leaderSignatureOffset(s.prebuiltSignatureScript, draft.inputUtxos[s.inputIndex], KEY, new Set([ASSET])) * 2;
        draft.transaction.inputs[s.inputIndex].signatureScript = s.prebuiltSignatureScript.slice(0, offset) + SIGNATURE + s.prebuiltSignatureScript.slice(offset + 130);
      }
    }}),
  });
  const actualResolver = createOpenShardKcc20Resolver(f.config);
  const options = {page, role: 'buyer1', networkId: 'testnet-10', origin: 'http://127.0.0.1:9000',
    allowedKcc20CovenantIds: allowed, verifyUtxos: async () => true, verifyAccepted: async () => false,
    ...(resolver ? {resolveScriptInput: async context => { resolverCalls++; return actualResolver(context); }} : {})};
  const bridge = await factory.open(options);
  t.after(() => bridge.close());
  // extensionSafeJson marks only ordinary inputs as wallet-addressed. The script input
  // is separately requested in signInputs, with its UTXO address explicitly null.
  const wireDraft = structuredClone(f.draft);
  wireDraft.authorizedInputIndices = [1];
  const request = {txJsonString: extensionSafeJson(wireDraft, {address: 'synthetic-address'}),
    options: {signInputs: [1, 2].map(index => ({index, sighashType: 1}))}};
  const invoke = req => page.bindings.__kaswinTn10Sign({page, frame: page.mainFrame()}, req);
  return {f, factory, options, bridge, request, invoke, events, get calls() { return calls; },
    get resolverCalls() { return resolverCalls; }, get seenDraft() { return seenDraft; }};
}

test('bridge resolves null-address KCC20 signInputs and persists request and full signed witness before return', async t => {
  const e = await bridgeFixture(t);
  const original = JSON.parse(e.request.txJsonString);
  assert.equal(original.inputs[2].utxo.address, null);
  assert.equal(original.inputs[2].signatureScript, '');
  const response = await e.invoke(e.request);
  const returned = JSON.parse(response);
  assert.equal(returned.inputs[1].signatureScript, '41' + SIGNATURE);
  assert.equal(returned.inputs[2].signatureScript, '41' + SIGNATURE);
  assert.equal(e.calls, 1);
  assert.equal(e.resolverCalls, 1);
  assert.deepEqual(e.events, ['initial', 'reserved', 'signed']);
  assert.deepEqual(e.seenDraft.authorizedInputIndices, [1]);
  assert.deepEqual(e.seenDraft.scriptInputs, [{inputIndex: 2, prebuiltSignatureScript: e.f.witness}]);
  assert.equal(e.seenDraft.transaction.inputs[2].signatureScript, e.f.witness);
  const ledger = JSON.parse(await readFile(e.bridge.ledgerPath, 'utf8'));
  const intent = ledger.intents[0];
  assert.equal(intent.status, 'SIGNED');
  assert.equal(intent.request, e.request.txJsonString);
  assert.deepEqual(intent.options, e.request.options);
  assert.equal(intent.response, response);
  const full = JSON.parse(intent.signedTransaction).inputs[2].signatureScript;
  const offset = leaderSignatureOffset(e.f.witness, e.f.draft.inputUtxos[2], KEY, new Set([ASSET])) * 2;
  assert.equal(full, e.f.witness.slice(0, offset) + SIGNATURE + e.f.witness.slice(offset + 130));
  assert.equal(await e.invoke(e.request), response);
  assert.equal(e.calls, 1);
  assert.equal(e.resolverCalls, 1);
  await e.bridge.close();
  const page = fakePage();
  const reopened = await e.factory.open({...e.options, page});
  t.after(() => reopened.close());
  const replay = await page.bindings.__kaswinTn10Sign({page, frame: page.mainFrame()}, e.request);
  assert.equal(replay, response);
  assert.equal(e.calls, 1);
  assert.equal(e.resolverCalls, 1);
  const recovered = JSON.parse(await readFile(reopened.ledgerPath, 'utf8')).intents[0];
  assert.equal(recovered.request, e.request.txJsonString);
  assert.equal(recovered.signedTransaction, intent.signedTransaction);
});

test('bridge rejects script address and missing trusted KCC20 context before reservation', async t => {
  const e = await bridgeFixture(t, {resolver: false});
  const altered = JSON.parse(e.request.txJsonString);
  altered.inputs[2].utxo.address = 'synthetic-address';
  await assert.rejects(() => e.invoke({...e.request, txJsonString: JSON.stringify(altered)}), /BRIDGE_INPUT_SCOPE/);
  await assert.rejects(() => e.invoke(e.request), /BRIDGE_SCRIPT_CONTEXT_REQUIRED/);
  assert.equal(e.calls, 0);
  assert.deepEqual(JSON.parse(await readFile(e.bridge.ledgerPath, 'utf8')).intents, []);
});

test('bridge rejects a KCC20 covenant outside the allowlist before calling the resolver', async t => {
  const e = await bridgeFixture(t, {allowed: []});
  await assert.rejects(() => e.invoke(e.request), /BRIDGE_SCRIPT_CONTEXT_REQUIRED/);
  assert.equal(e.resolverCalls, 0);
  assert.equal(e.calls, 0);
  assert.deepEqual(JSON.parse(await readFile(e.bridge.ledgerPath, 'utf8')).intents, []);
});
