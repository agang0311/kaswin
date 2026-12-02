/** Node-only Kaswin v3 OPEN_SHARD KCC20 witness resolver. No I/O or keys.
 *
 * The caller supplies independently verified TN10 UTXO data:
 *   utxo: {outpoint: {transactionId, index}, value, stateBytes, redeemBytes}
 * stateBytes/redeemBytes are raw Uint8Array or lowercase hex. value, price and
 * qty are bigint or canonical decimal strings. buyerPk and assetCid are 32-byte
 * lowercase hex. expectedShardSpk is {version, script}, independently derived
 * from the trusted manager state, pinned v3 profile, buyerPk, price and qty.
 * Snapshot all of these before constructing the resolver; never source them
 * from the page. The bridge's independent verifyUtxos remains mandatory.
 *
 * This validates the KCC20 transition and the expected shard genesis. It is
 * not an approval of the complete transaction, manager transition, fee, or
 * KAS recipients; an independent submission/intent barrier is still required.
 */
import {covenantId, hex, unhex} from '../../scripts/core.mjs';
import {buildKcc20Witness, decodeKcc20State, extractKcc20Suffix, kcc20RedeemAndSpk} from '../../scripts/protocols/kaswin-v3/codec.mjs';
import {COLLECT_BASE_RESERVE, KCC20_CHANGE_CARRIER, KCC20_OWNER_SCHEME, MAX_SHARD_TICKETS,
  SHARD_LEDGER_DEPOSIT, SHARD_VAULT_DEPOSIT, TOKEN_AMOUNT_LIMIT, ZERO32} from '../../scripts/protocols/kaswin-v3/constants.mjs';

const check = (ok, code) => { if (!ok) throw new Error(`OPEN_SHARD_KCC20_${code}`); };
const hash32 = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const bytes = x => {
  if (x instanceof Uint8Array) return Uint8Array.from(x);
  check(typeof x === 'string' && /^(?:[0-9a-f]{2})+$/.test(x), 'BYTES');
  return unhex(x);
};
const amount = x => {
  check(typeof x === 'bigint' || (typeof x === 'string' && /^(0|[1-9][0-9]*)$/.test(x)), 'AMOUNT');
  const n = BigInt(x);
  check(n >= 0n, 'AMOUNT');
  return n;
};
const sameSpk = (a, b) => a && b && a.version === b.version && a.script === b.script;
const samePoint = (a, b) => a && b && a.transactionId === b.transactionId && a.index === b.index;

export function createOpenShardKcc20Resolver({assetCid, buyerPk, price, qty, utxo, expectedShardSpk}) {
  check(hash32(assetCid) && assetCid !== ZERO32 && hash32(buyerPk) && buyerPk !== ZERO32, 'CONFIG');
  check(utxo && utxo.outpoint && hash32(utxo.outpoint.transactionId) &&
    Number.isSafeInteger(utxo.outpoint.index) && utxo.outpoint.index >= 0 && utxo.outpoint.index <= 0xffffffff, 'OUTPOINT');
  check(expectedShardSpk && expectedShardSpk.version === 0 &&
    typeof expectedShardSpk.script === 'string' && /^aa20[0-9a-f]{64}87$/.test(expectedShardSpk.script), 'SHARD_SPK');
  const point = {...utxo.outpoint}, carrier = amount(utxo.value);
  const shardSpk = {...expectedShardSpk};
  const rawState = bytes(utxo.stateBytes), redeem = bytes(utxo.redeemBytes);
  const suffix = extractKcc20Suffix(redeem);
  check(rawState.length === 112 && hex(rawState) === hex(redeem.slice(34, 146)), 'STATE_REDEEM');
  const state = decodeKcc20State(rawState);
  check(state.owner === buyerPk && state.ownerScheme === KCC20_OWNER_SCHEME.P2PK_SCHNORR && state.amount > 0n, 'OWNER');
  const inputSpk = kcc20RedeemAndSpk(state, suffix);
  check(hex(inputSpk.redeem) === hex(redeem), 'REDEEM');
  const ticketPrice = amount(price), tickets = amount(qty), cost = ticketPrice * tickets;
  check(ticketPrice > 0n && tickets > 0n && tickets <= BigInt(MAX_SHARD_TICKETS) &&
    cost <= TOKEN_AMOUNT_LIMIT && state.amount <= TOKEN_AMOUNT_LIMIT && state.amount >= cost, 'COST');
  const change = state.amount - cost;

  return async ({networkId, txid, inputIndex, draft}) => {
    check(networkId === 'testnet-10' && hash32(txid) && inputIndex === 2, 'SCOPE');
    const tx = draft?.transaction, inputs = tx?.inputs, outputs = tx?.outputs, utxos = draft?.inputUtxos;
    check(Array.isArray(inputs) && Array.isArray(utxos) && inputs.length === utxos.length && inputs.length >= 3 &&
      Array.isArray(outputs) && outputs.length >= 3 && Array.isArray(draft.authorizedInputIndices) &&
      draft.authorizedInputIndices.includes(2), 'DRAFT');
    check(utxos[0]?.covenantId && utxos[0].covenantId !== assetCid && !utxos[1]?.covenantId &&
      utxos[2]?.covenantId === assetCid && utxos.slice(3).every(u => u && !u.covenantId), 'INPUTS');
    check(samePoint(inputs[2]?.previousOutpoint, point) && samePoint(utxos[2]?.outpoint, point) &&
      utxos[2].value === carrier && sameSpk(utxos[2].spk, inputSpk.scriptPubKey), 'INPUT_UTXO');
    const shard = outputs[1], binding = shard?.covenant;
    check(binding && hash32(binding.covenantId) && binding.covenantId !== assetCid &&
      binding.authorizingInput === 1 && shard.value === SHARD_LEDGER_DEPOSIT + COLLECT_BASE_RESERVE &&
      sameSpk(shard.scriptPublicKey, shardSpk), 'SHARD');
    // A genesis input must authorize exactly this output, as required by KIP-20.
    check(outputs.every((o, i) => i === 1 || o?.covenant?.authorizingInput !== 1), 'SHARD_AUTH');
    check(covenantId(inputs[1].previousOutpoint, [{index: 1, value: shard.value, spk: shardSpk}]) === binding.covenantId, 'SHARD_CID');
    check(outputs[0]?.covenant?.covenantId === utxos[0].covenantId && outputs[0].covenant.authorizingInput === 0, 'MANAGER');
    const nextStates = [{amount: cost, owner: binding.covenantId, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID}];
    if (change > 0n) nextStates.push({amount: change, owner: buyerPk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR});
    const expectedIndices = nextStates.map((_, i) => i + 2);
    for (const [i, s] of nextStates.entries()) {
      const o = outputs[i + 2], expected = kcc20RedeemAndSpk(s, suffix).scriptPubKey;
      check(o && sameSpk(o.scriptPublicKey, expected) && o.value === (i === 0 ? SHARD_VAULT_DEPOSIT : KCC20_CHANGE_CARRIER) &&
        o.covenant?.covenantId === assetCid && o.covenant.authorizingInput === 2, 'OUTPUT');
    }
    check(outputs.every((o, i) => expectedIndices.includes(i) ||
      (o?.covenant?.covenantId !== assetCid && o?.covenant?.authorizingInput !== 2)), 'EXTRA_OUTPUT');
    return buildKcc20Witness({nextStates, redeemBytes: redeem, leader: true,
      ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR}).scriptHex;
  };
}
