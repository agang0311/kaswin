/** Offline regression: pass unmodified Kaswin v3 KCC-20 builder drafts to both wallets.
 * All keys, outpoints and UTXOs are synthetic; no provider, network or real wallet is used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {blake2b256, hex, p2pk, p2sh, unhex} from '../../scripts/core.mjs';
import {parseJson} from '../../scripts/chain/json.mjs';
import {openMemoryWallet} from '../../scripts/wallet/wallet.mjs';
import {openExtensionWallet} from '../../scripts/wallet/extension-wallet.mjs';
import {schnorrSign, schnorrVerify} from '../../scripts/wallet/schnorr.mjs';
import {schnorrSighash} from '../../scripts/wallet/sighash.mjs';
import {KCC20_OWNER_SCHEME, MAINNET_KUSDT_CID} from '../../scripts/protocols/kusdt-v2/constants.mjs';
import {kcc20RedeemAndSpk} from '../../scripts/protocols/kusdt-v2/codec.mjs';
import {
  COLLECT_BASE_RESERVE, DECISION, KASWIN_V3_TEMPLATE_ORDER, MANAGER_DEPOSIT, ROLE,
  SHARD_LEDGER_DEPOSIT, SHARD_VAULT_DEPOSIT, buildBuyTx, buildOpenShardTx,
  buildSettleBatchTx, loadKaswinV3Profile, redeemForState,
} from '../../scripts/protocols/kaswin-v3/index.mjs';

const SECRET = '11'.repeat(32); // Public, unfunded test vector, never a real key.
const OTHER_SECRET = '22'.repeat(32);
const CID = 'aa'.repeat(32);
const SHARD_CID = 'bb'.repeat(32);
const ASSET = MAINNET_KUSDT_CID;
const DAA = 700_000_000n;
const PRICE = 1_000_000n;
const readJson = url => JSON.parse(readFileSync(url, 'utf8'));
const profile = loadKaswinV3Profile(Object.fromEntries(KASWIN_V3_TEMPLATE_ORDER.map(name => [
  name, readJson(new URL(`../../contracts/kaswin-v3/artifacts/${name}.json`, import.meta.url)),
])));
const suffix = Uint8Array.from(Buffer.from(readJson(new URL('../../contracts/kusdt-v2/artifacts/kcc20-suffix.json', import.meta.url)).suffixHex, 'hex'));
const outpoint = label => ({transactionId: createHash('sha256').update(`offline-v3-wallet:${label}`).digest('hex'), index: 0});
const spkFor = redeem => p2sh(hex(blake2b256(redeem)));
const covUtxo = (label, value, redeem, covenantId) => ({outpoint: outpoint(label), value, spk: spkFor(redeem), daa: DAA, covenantId});
const fund = wallet => ({outpoint: outpoint('fund'), value: 2_000_000_000n, spk: p2pk(wallet.key), daa: DAA, covenantId: null});
function token(label, amount, owner, scheme = KCC20_OWNER_SCHEME.P2PK_SCHNORR) {
  const {redeem, scriptPubKey} = kcc20RedeemAndSpk({amount, owner, ownerScheme: scheme}, suffix);
  return {outpoint: outpoint(label), value: scheme === KCC20_OWNER_SCHEME.OWNER_COVENANT_ID ? SHARD_VAULT_DEPOSIT : 50_000_000n, amount, owner, ownerKey: owner,
    spk: scriptPubKey, redeem, daa: DAA, covenantId: ASSET};
}

function makeDraft(action, wallet) {
  const common = {roundId: 1n, assetCid: ASSET, creatorPk: wallet.key, price: PRICE, execReward: 100_000n, closeDaa: DAA + 5_000n};
  const openState = {...common, role: ROLE.M_OPEN, shardCids: []};
  const managerRedeem = redeemForState(openState, profile);
  const managerUtxo = covUtxo('manager-open', MANAGER_DEPOSIT, managerRedeem, CID);
  const shardState = {role: ROLE.S_OPEN, managerCid: CID, roundId: 1n, assetCid: ASSET,
    firstBuyerPk: wallet.key, price: PRICE, records: [{cumTickets: 3, buyerPk: wallet.key}]};
  const shardRedeem = redeemForState(shardState, profile);
  const vault = token('vault', 3n * PRICE, SHARD_CID, KCC20_OWNER_SCHEME.OWNER_COVENANT_ID);
  const base = {fundingUtxos: [fund(wallet)], changeSpk: p2pk(wallet.key), kcc20Suffix: suffix, profile};
  if (action === 'open') return buildOpenShardTx({...base, managerUtxo, managerRedeem, kaswinCid: CID,
    qty: 1, buyerPk: wallet.key, buyerKcc20Utxos: [token('open-token', 2n * PRICE, wallet.key)]}).draft;
  if (action === 'buy') return buildBuyTx({...base, shardUtxo: covUtxo('shard-open', SHARD_LEDGER_DEPOSIT + COLLECT_BASE_RESERVE, shardRedeem, SHARD_CID),
    shardRedeem, shardCid: SHARD_CID, qty: 1, buyerPk: wallet.key,
    vaultUtxo: vault, vaultRedeem: vault.redeem, buyerKcc20Utxos: [token('buy-token', 2n * PRICE, wallet.key)]}).draft;
  const settleState = {...common, role: ROLE.M_SETTLE, decision: DECISION.PAYOUT, totalTickets: 3n,
    winnerPk: wallet.key, remainingCount: 1, shardCids: [SHARD_CID]};
  const settleRedeem = redeemForState(settleState, profile);
  const frozenRedeem = redeemForState({...shardState, role: ROLE.S_FROZEN, recordCount: 0, records: [], shardTickets: 3}, profile);
  return buildSettleBatchTx({...base, mode: 'self', kaswinCid: CID,
    managerUtxo: covUtxo('manager-settle', MANAGER_DEPOSIT, settleRedeem, CID), managerRedeem: settleRedeem,
    shards: [{shardCid: SHARD_CID, utxo: covUtxo('frozen', SHARD_LEDGER_DEPOSIT, frozenRedeem, SHARD_CID),
      redeem: frozenRedeem, vaultUtxo: vault, vaultRedeem: vault.redeem}],
    winnerMergeKcc20Utxos: [token('merge-a', PRICE, wallet.key), token('merge-b', PRICE, wallet.key)]}).draft;
}

// Read metadata for assertions only; the object passed to sign() is never transformed.
function signingSlots(draft, key, count) {
  assert.equal(draft.scriptInputs?.length, count);
  return draft.scriptInputs.map(si => {
    assert.equal(si.ownerKey ?? si.ownerPk, key);
    const offsets = si.signatureOffsets ?? [si.sigOffset];
    assert.equal(offsets.length, 1);
    const offset = offsets[0];
    const before = draft.transaction.inputs[si.inputIndex].signatureScript;
    assert.ok(Number.isInteger(offset) && offset >= 0 && (offset + 65) * 2 <= before.length);
    assert.equal(before.slice(offset * 2, (offset + 65) * 2), '00'.repeat(65));
    if (si.prebuiltSignatureScript !== undefined) assert.equal(si.prebuiltSignatureScript, before);
    return {index: si.inputIndex, offset, before};
  });
}
async function assertSigned(draft, wallet, slots, before) {
  const utxos = draft.inputUtxos.map(u => ({value: u.value, spk: u.spk}));
  const signedIndices = new Set([...draft.authorizedInputIndices, ...slots.map(s => s.index)]);
  for (let i = 0; i < before.length; i++) {
    if (!signedIndices.has(i)) assert.equal(draft.transaction.inputs[i].signatureScript, before[i], `input ${i} changed`);
  }
  for (const i of draft.authorizedInputIndices) {
    const witness = draft.transaction.inputs[i].signatureScript;
    assert.match(witness, /^41[0-9a-f]{128}01$/);
    assert.ok(await schnorrVerify(unhex(wallet.key), schnorrSighash(draft.transaction, utxos, i), unhex(witness.slice(2, 130))));
  }
  for (const {index, offset, before: original} of slots) {
    const witness = draft.transaction.inputs[index].signatureScript;
    const start = offset * 2, end = start + 130;
    assert.equal(witness.slice(0, start), original.slice(0, start));
    assert.equal(witness.slice(end), original.slice(end));
    const sig = witness.slice(start, end);
    assert.match(sig, /^[0-9a-f]{128}01$/);
    assert.ok(await schnorrVerify(unhex(wallet.key), schnorrSighash(draft.transaction, utxos, index), unhex(sig.slice(0, 128))));
  }
}

// The mock behaves like an extension: it returns raw signatures for requested indices.
// It signs the original transaction hash directly; it does not rewrite scriptInputs.
function kaswareMock(wallet, draft, slots) {
  let calls = 0;
  const provider = {
    async requestAccounts() { return [wallet.address]; },
    async getAccounts() { return [wallet.address]; },
    async getNetwork() { return 'kaspa_testnet_10'; },
    async getPublicKey() { return wallet.key; },
    async signPskt({txJsonString, options}) {
      calls++;
      const indices = [...draft.authorizedInputIndices, ...slots.map(s => s.index)];
      assert.deepEqual(options.signInputs.map(s => s.index), indices);
      const response = parseJson(txJsonString);
      const utxos = draft.inputUtxos.map(u => ({value: u.value, spk: u.spk}));
      for (const i of indices) {
        const hash = schnorrSighash(draft.transaction, utxos, i);
        response.inputs[i].signatureScript = '41' + hex(schnorrSign(unhex(SECRET), hash, new Uint8Array(32))) + '01';
      }
      return JSON.stringify(response);
    },
  };
  return {provider, get calls() { return calls; }};
}

for (const action of ['open', 'buy', 'settle']) {
  for (const kind of ['memory', 'extension']) {
    test(`v3 KCC-20 ${action}: ${kind} signs the builder's original draft`, async () => {
      const memory = openMemoryWallet(SECRET);
      const draft = makeDraft(action, memory);
      const slots = signingSlots(draft, memory.key, action === 'settle' ? 2 : 1);
      const before = draft.transaction.inputs.map(i => i.signatureScript);
      const originalTx = structuredClone(draft.transaction);
      let extension;
      try {
        if (kind === 'memory') await memory.sign(draft);
        else {
          const mock = kaswareMock(memory, draft, slots);
          extension = await openExtensionWallet('kasware', {globals: {kasware: mock.provider}});
          await extension.sign(draft);
          assert.equal(mock.calls, 1);
        }
        await assertSigned(draft, memory, slots, before);
        const after = structuredClone(draft.transaction);
        after.inputs.forEach((input, i) => { input.signatureScript = originalTx.inputs[i].signatureScript; });
        assert.deepEqual(after, originalTx);
      } finally { extension?.close(); memory.close(); }
    });
  }
  test(`v3 KCC-20 ${action}: wrong wallet cannot sign the original draft`, async () => {
    const owner = openMemoryWallet(SECRET);
    const wrong = openMemoryWallet(OTHER_SECRET);
    try {
      const draft = makeDraft(action, owner);
      const before = structuredClone(draft.transaction);
      await assert.rejects(() => wrong.sign(draft), /SIGNER_INPUT_SCOPE/);
      assert.deepEqual(draft.transaction, before);
    } finally { owner.close(); wrong.close(); }
  });
}
