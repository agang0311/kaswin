/** Indexer-free node-direct discovery & self-verifying state recovery for Kaswin v3.
 *
 * Implements docs/V3-UNIFIED-SPEC.md §6:
 *  1. Two-level PR #1164 RPC discovery (`getUtxosByCovenantIds` op 155):
 *     - Level 1: `[KASWIN_CID]` -> all 4 FACTORY slots + all active round managers
 *     - Level 2: `shardCids[]` -> all live shard UTXOs + KCC-20 vaults for a single round
 *  2. Zero-trust creating-tx state reconstruction:
 *     - Primary: PR #1164 `getTransactionsByAcceptingBlock` (op 156)
 *     - Fallback (for up to 1-year rounds outside node retention window): REST API `/transactions/{txid}`,
 *       ALWAYS authenticated locally via mandatory `p2sh(blake2b256(redeemScript)) === utxo.spk`!
 *  3. Pruning-proof local recovery for 12B FACTORY slots.
 *  4. Indexer-free DRAW preimage recovery (`batchRaw` + original `sOpen`) from historical COLLECT_BATCH txs. */
import {blake2b256, check, covenantId, fromLe, hex, p2sh, scriptNumber, scriptPushes, unhex} from '../../core.mjs';
import {parseSpk, spkText} from '../../chain/nodes.mjs';
import {restAddressTransactions} from '../../chain/rest.mjs';
import {spkToAddress} from '../../wallet/address.mjs';
import {
  DECISION,
  FACTORY_SLOTS,
  FACTORY_STRIDE,
  KASWIN_V3_VERSION,
  MAX_BATCH,
  MAX_SHARDS,
  MIN_DRAW_TICKETS,
  ROLE,
  SELF_CLAIM_WINDOW_DAA,
  ZERO32,
  isKasAssetCid,
} from './constants.mjs';
import {
  computeBatchMeta,
  decodeShardOpenState,
  encodeShardOpenState,
  freezeShardOpenState,
} from './codec.mjs';
import {redeemForState, scriptPubKeyForState, verifyKaswinV3Redeem} from './profile.mjs';

const HASH64 = /^[0-9a-f]{64}$/;
const MAX_COVENANT_IDS_PER_CALL = 4096;
const MAX_UTXOS_PER_PAGE = 5000;

/** Parse either JSON-wRPC wire scriptPublicKey string ("0000" + scriptHex), REST script_public_key string (raw scriptHex), or {version, script} object. */
function normalizeSpk(rawSpk, {restFormat = false, restVersion = 0} = {}) {
  if (typeof rawSpk === 'string') {
    if (restFormat) return {version: Number(restVersion ?? 0), script: rawSpk.toLowerCase()};
    return parseSpk(rawSpk);
  }
  if (rawSpk && typeof rawSpk === 'object') {
    const script = String(rawSpk.scriptPublicKey ?? rawSpk.script ?? '').toLowerCase();
    const version = Number(rawSpk.version ?? 0);
    return {version, script};
  }
  return {version: 0, script: ''};
}

/** Normalize a raw UTXO entry from either PR #1152 `getUtxosByCovenantIds` or standard Kaspa RPC. */
export function normalizeCovenantUtxo(entry) {
  const op = entry?.outpoint ?? entry?.previousOutpoint;
  const ue = entry?.utxoEntry ?? entry;
  const txid = String(op?.transactionId ?? '').toLowerCase();
  const index = Number(op?.index);
  check(HASH64.test(txid) && Number.isInteger(index) && index >= 0, 'KASWIN_V3_UTXO_OUTPOINT');
  const spkRaw = ue?.scriptPublicKey ?? entry?.spk;
  const spk = normalizeSpk(spkRaw);
  check(spk.script.length > 0, 'KASWIN_V3_UTXO_SPK');
  const cid = (ue?.covenantId ?? entry?.covenantId ?? null);
  return {
    outpoint: {transactionId: txid, index},
    value: BigInt(ue?.amount ?? ue?.value ?? 0n),
    spk,
    daa: BigInt(ue?.blockDaaScore ?? ue?.daa ?? ue?.utxoDaa ?? 0n),
    utxoDaa: BigInt(ue?.blockDaaScore ?? ue?.daa ?? ue?.utxoDaa ?? 0n),
    isCoinbase: ue?.isCoinbase === true,
    covenantId: cid ? String(cid).toLowerCase() : null,
  };
}

/** Level-1/2 bounded paginated query for PR #1152 `getUtxosByCovenantIds` (op 155).
 *  Note: `scriptPublicKeys` is REQUIRED by rusty-kaspa JSON-wRPC (pass [] when unfiltered),
 *  and pages may return `entries: []` with a non-null `nextCursor` (must keep paginating until `nextCursor == null`). */
export async function getUtxosByCovenantIdsPaged(
  rpc,
  covenantIds,
  {scriptPublicKeys = [], maxPages = 50, chunkSize = MAX_COVENANT_IDS_PER_CALL} = {},
) {
  const uniq = [...new Set((covenantIds ?? []).map(c => String(c).toLowerCase()).filter(c => HASH64.test(c)))];
  if (!uniq.length) return [];
  const spks = Array.isArray(scriptPublicKeys)
    ? scriptPublicKeys.map(s => (typeof s === 'string' ? s.toLowerCase() : spkText(s)))
    : [];
  const out = [];
  const seen = new Set();
  const step = Math.max(1, Math.min(MAX_COVENANT_IDS_PER_CALL, Number(chunkSize) || MAX_COVENANT_IDS_PER_CALL));

  for (let i = 0; i < uniq.length; i += step) {
    const chunk = uniq.slice(i, i + step);
    let cursor = null;
    for (let page = 0; page < maxPages; page++) {
      const params = cursor
        ? {covenantIds: chunk, scriptPublicKeys: spks, cursor}
        : {covenantIds: chunk, scriptPublicKeys: spks};
      const res = await rpc.call('getUtxosByCovenantIds', params);
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      check(entries.length <= MAX_UTXOS_PER_PAGE, 'KASWIN_V3_UTXO_PAGE_LIMIT');
      for (const raw of entries) {
        const u = normalizeCovenantUtxo(raw);
        const key = `${u.outpoint.transactionId}:${u.outpoint.index}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push(u);
        }
      }
      const nextCursor = res?.nextCursor ?? res?.cursor ?? null;
      if (!nextCursor) break;
      cursor = nextCursor;
    }
  }
  return out;
}

/** Normalize a transaction object from PR #1164 RPC or Kaspa REST API into a uniform shape. */
function normalizeRawTx(tx) {
  check(tx && typeof tx === 'object', 'KASWIN_V3_RAW_TX');
  const txid = String(tx.verboseData?.transactionId ?? tx.transaction_id ?? tx.transactionId ?? '').toLowerCase();
  const rawInputs = Array.isArray(tx.inputs) ? [...tx.inputs] : [];
  if (rawInputs.length > 1 && rawInputs.every(inp => inp?.index != null)) {
    rawInputs.sort((a, b) => Number(a.index) - Number(b.index));
  }
  const inputs = rawInputs.map(inp => ({
    previousOutpoint: {
      transactionId: String(inp.previousOutpoint?.transactionId ?? inp.previous_outpoint_hash ?? '').toLowerCase(),
      index: Number(inp.previousOutpoint?.index ?? inp.previous_outpoint_index ?? 0),
    },
    signatureScript: String(inp.signatureScript ?? inp.signature_script ?? '').toLowerCase(),
  }));
  const rawOutputs = Array.isArray(tx.outputs) ? [...tx.outputs] : [];
  if (rawOutputs.length > 1 && rawOutputs.every(out => out?.index != null)) {
    rawOutputs.sort((a, b) => Number(a.index) - Number(b.index));
  }
  const outputs = rawOutputs.map(out => {
    const spk = out.scriptPublicKey !== undefined
      ? normalizeSpk(out.scriptPublicKey, {restFormat: false})
      : normalizeSpk(out.script_public_key ?? out.script_public_key_hex, {
          restFormat: true,
          restVersion: out.script_public_key_version ?? 0,
        });
    const cov = out.covenant ?? null;
    const covenantId = cov?.covenantId
      ?? cov?.covenant_id
      ?? out.covenant_id
      ?? out.verboseData?.covenantId
      ?? null;
    const authRaw = cov?.authorizingInput
      ?? cov?.authorizing_input
      ?? out.covenant_authorizing_input
      ?? null;
    const authorizingInput = authRaw != null && Number.isInteger(Number(authRaw)) ? Number(authRaw) : null;
    return {
      value: BigInt(out.amount ?? out.value ?? 0n),
      spk,
      covenantId: covenantId ? String(covenantId).toLowerCase() : null,
      authorizingInput,
    };
  });
  const abRaw = String(tx.accepting_block_hash ?? tx.verboseData?.blockHash ?? '').toLowerCase();
  const acceptingBlock = HASH64.test(abRaw) ? abRaw : null;
  const daaRaw = tx.accepting_block_daa_score ?? tx.block_daa_score ?? null;
  const acceptingDaa = daaRaw != null && /^[0-9]+$/.test(String(daaRaw)) ? String(daaRaw) : null;
  const isAccepted = typeof tx.is_accepted === 'boolean' ? tx.is_accepted : true;
  const payload = String(tx.payload ?? '').toLowerCase();
  return {txid, inputs, outputs, isAccepted, acceptingBlock, acceptingDaa, payload};
}

/** Fetch the creating transaction for a UTXO:
 *  1) Primary: PR #1164 `getTransactionsByAcceptingBlock` (op 156) using `{acceptingBlock: {hash | daaScore}, transactionIds: [txid]}`
 *  2) Out-of-retention fallback: official REST API `/transactions/{txid}` (untrusted source; caller MUST verify hash!). */
export async function fetchCreatingTransaction({utxo, acceptingBlockHash = null, rpc, restBase = null, fetcher = globalThis.fetch, allowNodeTxRpc = true}) {
  const txid = String(utxo?.outpoint?.transactionId ?? '').toLowerCase();
  check(HASH64.test(txid), 'KASWIN_V3_TXID');

  // 1) Primary: direct node RPC (PR #1164 getTransactionsByAcceptingBlock)
  const blockHash = typeof acceptingBlockHash === 'string' && HASH64.test(acceptingBlockHash.toLowerCase())
    ? acceptingBlockHash.toLowerCase()
    : null;
  const daaNum = Number(utxo?.daa ?? utxo?.utxoDaa ?? 0n);
  const canUseNodeTx = allowNodeTxRpc !== false
    && rpc?.supportsTxByAccepting !== false
    && rpc?.supportsCovenantRpc !== false;
  if (canUseNodeTx && rpc && typeof rpc.call === 'function' && (blockHash || (Number.isSafeInteger(daaNum) && daaNum > 0))) {
    try {
      const acceptingBlock = blockHash ? {hash: blockHash} : {daaScore: daaNum};
      const res = await rpc.call('getTransactionsByAcceptingBlock', {
        acceptingBlock,
        transactionIds: [txid],
      });
      const list = Array.isArray(res?.transactions) ? res.transactions : (res?.transaction ? [res.transaction] : []);
      const hit = list.find(t => {
        const id = String(t?.verboseData?.transactionId ?? t?.verboseData?.hash ?? t?.transactionId ?? '').toLowerCase();
        return id === txid;
      }) ?? (list.length === 1 ? list[0] : null);
      if (hit) return {tx: normalizeRawTx(hit), source: 'node'};
    } catch {
      // Fall through to REST fallback when UTXO is outside node retention window or method unavailable.
    }
  }

  // 2) Out-of-retention fallback: REST API (zero trust — output redeemScript will be hash-verified against utxo.spk!)
  if (restBase && typeof fetcher === 'function') {
    const base = String(restBase).replace(/\/+$/, '');
    const url = `${base}/transactions/${encodeURIComponent(txid)}?inputs=true&outputs=true`;
    const res = await fetcher(url, {method: 'GET', credentials: 'omit', cache: 'no-store'});
    if (res && res.ok) {
      const json = await res.json();
      const normalized = normalizeRawTx(json);
      if (normalized.txid) check(normalized.txid === txid, 'KASWIN_V3_REST_TXID_MISMATCH');
      return {tx: normalized, source: 'rest'};
    }
  }

  throw new Error(`KASWIN_V3_CREATING_TX_NOT_FOUND:${txid}`);
}

/** Reconstruct & cryptographically authenticate the Kaswin v3 state of `tx.outputs[outputIndex]`.
 * Zero trust in the source of `tx`: MUST match `p2sh(blake2b256(reconstructedRedeem)) === expectedSpk`! */
export function reconstructOutputFromCreatingTx({tx, outputIndex, expectedSpk, profile, expectedKind = null, fallbackManagerCid = null}) {
  check(tx && Array.isArray(tx.inputs) && Array.isArray(tx.outputs), 'KASWIN_V3_TX_SHAPE');
  check(Number.isInteger(outputIndex) && outputIndex >= 0 && outputIndex < tx.outputs.length, 'KASWIN_V3_OUT_INDEX');
  const targetSpkScript = String(expectedSpk?.script ?? tx.outputs[outputIndex]?.spk?.script ?? '').toLowerCase();
  check(targetSpkScript.length > 0, 'KASWIN_V3_EXPECTED_SPK');

  const verifyCandidate = state => {
    const redeem = redeemForState(state, profile);
    const spk = p2sh(hex(blake2b256(redeem)));
    check(spk.script === targetSpkScript, 'KASWIN_V3_SPK_MISMATCH');
    const verified = verifyKaswinV3Redeem(redeem, profile, expectedKind);
    return verified;
  };

  // Case 0: FACTORY_GENESIS (no covenant input 0; outputs 0..3 are initial FACTORY slots 0..3)
  if (outputIndex < FACTORY_SLOTS) {
    const cand = {role: ROLE.FACTORY, version: KASWIN_V3_VERSION, nextRoundId: BigInt(outputIndex), stride: FACTORY_STRIDE};
    if (scriptPubKeyForState(cand, profile).script === targetSpkScript) {
      return verifyCandidate(cand);
    }
  }

  // Parse input 0 witness to identify the driving Kaswin v3 transition.
  const sig0Hex = tx.inputs[0]?.signatureScript ?? '';
  check(sig0Hex.length > 0, 'KASWIN_V3_EMPTY_SIG0');
  const p0 = scriptPushes(unhex(sig0Hex));
  check(p0.length >= 2, 'KASWIN_V3_SIG0_PUSHES');
  const in0Verified = verifyKaswinV3Redeem(p0[p0.length - 1], profile);
  const in0 = in0Verified.state;

  // A) FACTORY -> CREATE_ROUND (output 0 = next FACTORY, output 1 = new M_OPEN_*)
  if (in0.role === ROLE.FACTORY) {
    if (outputIndex === 0) {
      return verifyCandidate({
        role: ROLE.FACTORY,
        version: KASWIN_V3_VERSION,
        nextRoundId: in0.nextRoundId + BigInt(in0.stride),
        stride: in0.stride,
      });
    }
    if (outputIndex === 1) {
      // spend(assetCid, creatorPk, price, execReward, closeDaa, nowDaa, ownTailBytes, mgrTail)
      check(p0.length >= 10, 'KASWIN_V3_CREATE_WITNESS');
      const assetCid = hex(p0[0]);
      const creatorPk = hex(p0[1]);
      const price = scriptNumber(p0[2]);
      const execReward = scriptNumber(p0[3]);
      const closeDaa = scriptNumber(p0[4]);
      return verifyCandidate({
        role: ROLE.M_OPEN,
        version: KASWIN_V3_VERSION,
        roundId: in0.nextRoundId,
        assetCid,
        creatorPk,
        price,
        execReward,
        closeDaa,
        openedCount: 0,
        cursor: 0,
        totalTickets: 0n,
        decision: DECISION.UNDECIDED,
        reserved: 0,
        batchCount: 0,
        shardCids: [],
      });
    }
  }

  // B) M_OPEN_* -> action 1 (OPEN_SHARD_*) or action 3 (START_COLLECT)
  if (in0.role === ROLE.M_OPEN) {
    const action = Number(scriptNumber(p0[0]));
    if (action === 1) {
      // spend(action=1, ownTailBytes, nextTail, data = qty(u32) || buyerPk(32B))
      const data = p0[3];
      check(data && data.length === 36, 'KASWIN_V3_OPEN_SHARD_DATA');
      const qty = Number(fromLe(data.slice(0, 4)));
      const buyerPk = hex(data.slice(4, 36));
      if (outputIndex === 0) {
        let shardCid = tx.outputs[1]?.covenantId ?? null;
        if (!shardCid && tx.inputs[1]?.previousOutpoint && tx.outputs[1]?.spk?.script) {
          shardCid = covenantId(tx.inputs[1].previousOutpoint, [{
            index: 1,
            value: tx.outputs[1].value,
            spk: tx.outputs[1].spk,
          }]);
        }
        check(shardCid && HASH64.test(shardCid), 'KASWIN_V3_OPEN_SHARD_CID');
        return verifyCandidate({
          ...in0,
          openedCount: in0.openedCount + 1,
          shardCids: [...in0.shardCids, shardCid],
        });
      }
      if (outputIndex === 1) {
        const managerCid = tx.outputs[0]?.covenantId ?? fallbackManagerCid;
        check(managerCid && HASH64.test(managerCid), 'KASWIN_V3_MANAGER_CID');
        return verifyCandidate({
          role: ROLE.S_OPEN,
          stage: ROLE.S_OPEN,
          version: KASWIN_V3_VERSION,
          managerCid,
          roundId: in0.roundId,
          assetCid: in0.assetCid,
          firstBuyerPk: buyerPk,
          price: in0.price,
          recordCount: 1,
          records: [{cumTickets: qty, buyerPk}],
          shardTickets: qty,
        });
      }
    } else if (action === 3 && outputIndex === 0) {
      return verifyCandidate({
        ...in0,
        role: ROLE.M_COLLECT,
        cursor: 0,
        totalTickets: 0n,
        decision: DECISION.UNDECIDED,
        batchCount: 0,
        batchMeta: [],
      });
    }
  }

  // C) S_OPEN_* -> action 1 (BUY_*)
  if (in0.role === ROLE.S_OPEN && outputIndex === 0) {
    const action = Number(scriptNumber(p0[0]));
    check(action === 1, 'KASWIN_V3_S_OPEN_ACTION');
    const qty = Number(scriptNumber(p0[1]));
    const buyerPk = hex(p0[2]);
    const newTickets = in0.shardTickets + qty;
    return verifyCandidate({
      ...in0,
      recordCount: in0.recordCount + 1,
      records: [...in0.records, {cumTickets: newTickets, buyerPk}],
      shardTickets: newTickets,
    });
  }

  // D) M_COLLECT_* -> COLLECT_BATCH (output 0 = M_COLLECT'/M_SEALED/M_DISPATCH, outputs 1..k = S_FROZEN)
  if (in0.role === ROLE.M_COLLECT) {
    const data = p0[3];
    check(data && data.length >= 6, 'KASWIN_V3_COLLECT_DATA');
    const k = Number(fromLe(data.slice(0, 2)));
    check(k >= 1 && tx.inputs.length >= 1 + k, 'KASWIN_V3_COLLECT_K');
    if (outputIndex >= 1 && outputIndex <= k) {
      const pi = scriptPushes(unhex(tx.inputs[outputIndex].signatureScript));
      const sOpen = verifyKaswinV3Redeem(pi[pi.length - 1], profile, 'shard').state;
      return verifyCandidate(freezeShardOpenState(sOpen));
    }
    if (outputIndex === 0) {
      let runningTotal = BigInt(in0.totalTickets);
      const batchEntries = [];
      for (let j = 0; j < k; j++) {
        const pi = scriptPushes(unhex(tx.inputs[j + 1].signatureScript));
        const sOpenVerified = verifyKaswinV3Redeem(pi[pi.length - 1], profile, 'shard');
        const sOpen = sOpenVerified.state;
        runningTotal += BigInt(sOpen.shardTickets);
        batchEntries.push({ledgerHash: hex(blake2b256(sOpenVerified.stateBytes)), cumTickets: runningTotal});
      }
      const bm = computeBatchMeta(batchEntries);
      const newCursor = in0.cursor + k;
      const newBatchMeta = [...in0.batchMeta, {batchHash: bm.batchHash, cumTickets: bm.cumTickets}];
      if (newCursor < in0.openedCount) {
        return verifyCandidate({
          ...in0,
          role: ROLE.M_COLLECT,
          cursor: newCursor,
          totalTickets: runningTotal,
          batchCount: in0.batchCount + 1,
          batchMeta: newBatchMeta,
        });
      }
      if (runningTotal >= BigInt(MIN_DRAW_TICKETS)) {
        return verifyCandidate({
          ...in0,
          role: ROLE.M_SEALED,
          cursor: 0,
          totalTickets: runningTotal,
          batchCount: in0.batchCount + 1,
          batchMeta: newBatchMeta,
        });
      }
      return verifyCandidate({
        ...in0,
        role: ROLE.M_SETTLE,
        remainingCount: in0.openedCount,
        openedCount: in0.openedCount,
        cursor: 0,
        totalTickets: runningTotal,
        decision: DECISION.REFUND,
        batchCount: 0,
        winnerPk: ZERO32,
        unlockDaa: 0n,
        shardCids: [...in0.shardCids],
      });
    }
  }

  // E) M_SEALED -> action 1 (DRAW) or action 2 (REROLL)
  if (in0.role === ROLE.M_SEALED && outputIndex === 0) {
    const action = Number(scriptNumber(p0[0]));
    if (action === 2) {
      return verifyCandidate(in0);
    }
    if (action === 1) {
      const data = p0[2];
      const k = Number(fromLe(data.slice(242, 244)));
      const i = Number(fromLe(data.slice(246, 248)));
      const sOpenBytes = data.slice(248 + 40 * k);
      const sOpen = decodeShardOpenState(sOpenBytes);
      const winnerPk = sOpen.records[i].buyerPk;
      return verifyCandidate({
        ...in0,
        role: ROLE.M_SETTLE,
        remainingCount: in0.openedCount,
        openedCount: in0.openedCount,
        cursor: 0,
        decision: DECISION.PAYOUT,
        batchCount: 0,
        winnerPk,
        unlockDaa: 0n,
        shardCids: [...in0.shardCids],
      });
    }
  }

  // F) M_SETTLE_* -> non-final SETTLE_BATCH (output 0 = M_SETTLE_* with popped k shardCids & anchored unlockDaa)
  if (in0.role === ROLE.M_SETTLE && outputIndex === 0) {
    const isKas = isKasAssetCid(in0.assetCid);
    const k = Number(scriptNumber(p0[1]));
    const inDaa = scriptNumber(p0[isKas ? 3 : 4]);
    if (k >= 1 && k < in0.remainingCount) {
      const nextUnlockDaa = BigInt(in0.unlockDaa ?? 0n) > 0n
        ? BigInt(in0.unlockDaa)
        : (inDaa + SELF_CLAIM_WINDOW_DAA);
      return verifyCandidate({
        ...in0,
        remainingCount: in0.remainingCount - k,
        openedCount: in0.remainingCount - k,
        unlockDaa: nextUnlockDaa,
        shardCids: in0.shardCids.slice(k),
      });
    }
  }

  throw new Error(`KASWIN_V3_UNRECONSTRUCTABLE_OUTPUT:${in0.role}:${outputIndex}`);
}

/** Pruning-proof local recovery for 12B FACTORY slots when creating tx is outside retention & REST unavailable. */
export function recoverFactorySlotLocally({utxo, profile, startRoundIds = [0n, 1n, 2n, 3n], maxStepsPerSlot = 10_000}) {
  const target = String(utxo?.spk?.script ?? '').toLowerCase();
  check(target.length > 0, 'KASWIN_V3_FACTORY_TARGET_SPK');
  for (const base of startRoundIds) {
    const start = BigInt(base);
    for (let step = 0; step < maxStepsPerSlot; step++) {
      const st = {
        role: ROLE.FACTORY,
        version: KASWIN_V3_VERSION,
        nextRoundId: start + BigInt(step) * BigInt(FACTORY_STRIDE),
        stride: FACTORY_STRIDE,
      };
      const redeem = redeemForState(st, profile);
      const spk = p2sh(hex(blake2b256(redeem)));
      if (spk.script === target) {
        return {name: 'factory', state: st, redeem, scriptPubKey: spk, source: 'local-scan'};
      }
    }
  }
  return null;
}

/** Recover and hash-verify one live covenant UTXO (node primary -> REST fallback -> FACTORY local scan). */
export async function recoverCovenantUtxoState({
  utxo,
  rpc,
  profile,
  expectedKind = null,
  restBase = null,
  fetcher = globalThis.fetch,
  factoryHints = [0n, 1n, 2n, 3n],
}) {
  try {
    const {tx, source} = await fetchCreatingTransaction({utxo, rpc, restBase, fetcher});
    const verified = reconstructOutputFromCreatingTx({
      tx,
      outputIndex: utxo.outpoint.index,
      expectedSpk: utxo.spk,
      profile,
      expectedKind,
    });
    return {...verified, utxo, source, creatingTx: tx};
  } catch (err) {
    if (expectedKind === 'factory' || expectedKind === 'root' || expectedKind === null) {
      const local = recoverFactorySlotLocally({utxo, profile, startRoundIds: factoryHints});
      if (local) return {...local, utxo, creatingTx: null};
    }
    throw err;
  }
}

/** Level-1 discovery: query `[KASWIN_CID]` and separate 4 FACTORY slots from all active round managers. */
export async function discoverKaswinV3Root({
  rpc,
  kaswinCid,
  profile,
  restBase = null,
  fetcher = globalThis.fetch,
  factoryHints = [0n, 1n, 2n, 3n],
}) {
  const utxos = await getUtxosByCovenantIdsPaged(rpc, [kaswinCid]);
  const factorySlots = [];
  const activeRounds = [];
  const failedUtxos = [];

  for (const utxo of utxos) {
    try {
      const rec = await recoverCovenantUtxoState({
        utxo,
        rpc,
        profile,
        expectedKind: 'root',
        restBase,
        fetcher,
        factoryHints,
      });
      if (rec.state.role === ROLE.FACTORY) {
        factorySlots.push(rec);
      } else {
        activeRounds.push(rec);
      }
    } catch (error) {
      failedUtxos.push({utxo, error});
    }
  }

  factorySlots.sort((a, b) => (a.state.nextRoundId < b.state.nextRoundId ? -1 : 1));
  activeRounds.sort((a, b) => (a.state.roundId < b.state.roundId ? -1 : 1));
  return {factorySlots, activeRounds, failedUtxos};
}

/** Level-2 discovery: query all live shards (and KCC-20 vaults) belonging to one active round. */
export async function discoverKaswinV3RoundShards({
  rpc,
  shardCids,
  assetCid = ZERO32,
  profile,
  restBase = null,
  fetcher = globalThis.fetch,
}) {
  const ids = [...new Set((shardCids ?? []).map(c => String(c).toLowerCase()))];
  const isKas = isKasAssetCid(assetCid);
  const shardUtxos = await getUtxosByCovenantIdsPaged(rpc, ids);
  const shards = new Map();
  const failedShards = [];

  for (const utxo of shardUtxos) {
    if (!utxo.covenantId) continue;
    try {
      const rec = await recoverCovenantUtxoState({
        utxo,
        rpc,
        profile,
        expectedKind: 'shard',
        restBase,
        fetcher,
      });
      shards.set(utxo.covenantId, rec);
    } catch (error) {
      failedShards.push({utxo, error});
    }
  }

  const missingShardCids = ids.filter(cid => !shards.has(cid));
  return {shards, missingShardCids, failedShards, isKas};
}

/** Walk backward along manager input[0] from M_SEALED tx to collect the `batchCount` COLLECT_BATCH txs (no indexer).
 *  Skips any leading M_SEALED REROLL (action=2) self-refresh txs before reaching the M_COLLECT -> M_SEALED chain. */
export async function fetchCollectBatchTxsForSealed({
  sealedTxid,
  sealedDaa = 0n,
  batchCount,
  knownDaaByTxid = null,
  rpc = null,
  restBase = null,
  fetcher = globalThis.fetch,
  allowNodeTxRpc = true,
  profile,
  maxRerollHops = 64,
}) {
  const count = Number(batchCount);
  check(Number.isInteger(count) && count >= 1 && count <= MAX_SHARDS, 'KASWIN_V3_BATCH_COUNT');
  check(profile && typeof profile === 'object', 'KASWIN_V3_PROFILE_REQUIRED');
  const maxRerolls = Number.isInteger(maxRerollHops) && maxRerollHops >= 0 ? maxRerollHops : 64;
  const reversed = [];
  const visited = new Set();
  let curTxid = String(sealedTxid ?? '').toLowerCase();
  let curDaa = BigInt(sealedDaa ?? 0n);
  let rerollsSkipped = 0;

  while (reversed.length < count) {
    check(HASH64.test(curTxid) && !visited.has(curTxid), 'KASWIN_V3_COLLECT_CHAIN_BROKEN');
    visited.add(curTxid);
    if (curDaa === 0n && knownDaaByTxid instanceof Map && knownDaaByTxid.has(curTxid)) {
      curDaa = BigInt(knownDaaByTxid.get(curTxid));
    }
    const fetched = await fetchCreatingTransaction({
      utxo: {outpoint: {transactionId: curTxid, index: 0}, daa: curDaa, utxoDaa: curDaa},
      rpc,
      restBase,
      fetcher,
      allowNodeTxRpc,
    });
    const tx = fetched.tx;
    const sig0 = String(tx?.inputs?.[0]?.signatureScript ?? '').toLowerCase();
    check(sig0.length > 0, 'KASWIN_V3_COLLECT_CHAIN_BROKEN');
    const p0 = scriptPushes(unhex(sig0));
    check(p0.length >= 2, 'KASWIN_V3_COLLECT_CHAIN_BROKEN');
    const in0 = verifyKaswinV3Redeem(p0[p0.length - 1], profile, 'manager');
    if (in0.state.role === ROLE.M_SEALED) {
      const sameOut0 = !tx?.outputs?.[0]?.spk?.script || tx.outputs[0].spk.script === in0.scriptPubKey.script;
      const isReroll = reversed.length === 0
        && sameOut0
        && p0.length >= 4
        && scriptNumber(p0[0]) === 2n
        && p0[1].length === 0
        && p0[2].length === 0;
      check(isReroll && rerollsSkipped < maxRerolls, 'KASWIN_V3_COLLECT_CHAIN_BROKEN');
      rerollsSkipped++;
    } else if (in0.state.role === ROLE.M_COLLECT) {
      reversed.push(tx);
    } else {
      check(false, 'KASWIN_V3_COLLECT_CHAIN_BROKEN');
    }
    if (reversed.length < count) {
      const prev = tx.inputs?.[0]?.previousOutpoint?.transactionId;
      curTxid = typeof prev === 'string' ? prev.toLowerCase() : '';
      curDaa = 0n;
    }
  }
  return reversed.reverse();
}

/** Indexer-free DRAW preimage recovery: extracts `batchRaw` and `sOpen (0x1103)` states directly from the
 * historical COLLECT_BATCH transactions' `inputs[1..k].signatureScript` and verifies against `M_SEALED.batchMeta[]`. */
export function recoverCollectBatchPreimages({managerState, collectTxs, profile}) {
  check(managerState?.role === ROLE.M_SEALED || managerState?.role === ROLE.M_COLLECT, 'KASWIN_V3_PREIMAGE_ROLE');
  const expectedCount = managerState.batchMeta.length;
  check(Array.isArray(collectTxs) && collectTxs.length === expectedCount, 'KASWIN_V3_COLLECT_TX_COUNT');

  const batches = [];
  let runningTotal = 0n;
  for (let b = 0; b < expectedCount; b++) {
    const rawTx = normalizeRawTx(collectTxs[b]);
    check(rawTx.inputs.length >= 2 && rawTx.inputs[0].signatureScript.length > 0, 'KASWIN_V3_COLLECT_TX_WITNESS');
    const p0 = scriptPushes(unhex(rawTx.inputs[0].signatureScript));
    check(p0.length >= 4 && p0[3] && p0[3].length >= 2, 'KASWIN_V3_COLLECT_TX_WITNESS');
    const data = p0[3];
    const k = Number(fromLe(data.slice(0, 2)));
    check(k >= 1 && rawTx.inputs.length >= 1 + k, 'KASWIN_V3_COLLECT_TX_K');

    const entries = [];
    const sOpenStates = [];
    for (let j = 0; j < k; j++) {
      const pi = scriptPushes(unhex(rawTx.inputs[j + 1].signatureScript));
      const sOpenVerified = verifyKaswinV3Redeem(pi[pi.length - 1], profile, 'shard');
      check(sOpenVerified.state.role === ROLE.S_OPEN, 'KASWIN_V3_PREIMAGE_NOT_S_OPEN');
      const sOpenBytes = encodeShardOpenState(sOpenVerified.state);
      runningTotal += BigInt(sOpenVerified.state.shardTickets);
      entries.push({ledgerHash: hex(blake2b256(sOpenBytes)), cumTickets: runningTotal});
      sOpenStates.push(sOpenBytes);
    }

    const summary = computeBatchMeta(entries);
    check(summary.batchHash === managerState.batchMeta[b].batchHash, `KASWIN_V3_BATCH_HASH_MISMATCH:${b}`);
    check(summary.cumTickets === BigInt(managerState.batchMeta[b].cumTickets), `KASWIN_V3_BATCH_CUM_MISMATCH:${b}`);
    batches.push({batchIndex: b, k, batchRaw: summary.batchRaw, sOpenStates});
  }
  return batches;
}

/** Zero-trust indexer-free round history recovery by `roundId`:
 *  1) Locates the round's `CREATE_ROUND` tx via either the live FACTORY slot's `creatingTx` (0 REST calls for latest per slot)
 *     or a single O(1) REST query on the deterministic historical `FACTORY(nextRoundId = roundId)` P2SH address.
 *  2) Walks forward along the Manager state machine (`M_OPEN` -> `OPEN_SHARD` -> `EMPTY_CLOSE` | `START_COLLECT` ->
 *     `COLLECT_BATCH` -> `REROLL`/`DRAW` -> `DISPATCH_BATCH`), cryptographically authenticating every step via
 *     `p2sh(blake2b256(redeem)) === output.spk`.
 *  Caller still probes live node UTXOs for the recovered manager/shards; REST is treated purely as an untrusted hint! */
export async function recoverKaswinV3RoundHistory({
  kaswinCid,
  roundId,
  factorySlots = [],
  profile,
  net,
  fetcher = globalThis.fetch,
  maxSteps = 256,
}) {
  const kCid = String(kaswinCid ?? '').toLowerCase();
  if (!HASH64.test(kCid) || roundId == null || !net?.rest || typeof fetcher !== 'function') return null;
  const rid = BigInt(roundId);
  if (rid < 0n) return null;
  const prefix = net.addressPrefix ?? 'kaspatest';

  // Fast negative check against live FACTORY slot from node: if roundId >= slot.nextRoundId, round was never created.
  const slotMod = rid % BigInt(FACTORY_STRIDE);
  const liveSlot = (factorySlots ?? []).find(f => f?.state?.role === ROLE.FACTORY && (BigInt(f.state.nextRoundId) % BigInt(FACTORY_STRIDE)) === slotMod) ?? null;
  if (liveSlot && rid >= BigInt(liveSlot.state.nextRoundId)) return null;

  const factoryState = {
    role: ROLE.FACTORY,
    version: KASWIN_V3_VERSION,
    nextRoundId: rid,
    stride: FACTORY_STRIDE,
  };
  const factorySpk = scriptPubKeyForState(factoryState, profile);

  const tryParseGenesisTx = rawTx => {
    try {
      const tx = rawTx?.inputs && rawTx?.outputs && typeof rawTx.txid === 'string' && !('transaction_id' in rawTx)
        ? rawTx
        : normalizeRawTx(rawTx);
      if (tx.isAccepted === false || !HASH64.test(tx.txid) || tx.inputs.length < 1 || tx.outputs.length < 2) return null;
      const sig0 = tx.inputs[0]?.signatureScript ?? '';
      if (!sig0) return null;
      const p0 = scriptPushes(unhex(sig0));
      if (p0.length < 10) return null;
      const in0 = verifyKaswinV3Redeem(p0[p0.length - 1], profile, 'factory');
      if (in0.scriptPubKey.script !== factorySpk.script || BigInt(in0.state.nextRoundId) !== rid) return null;
      const out1 = tx.outputs[1];
      if (out1.covenantId && out1.covenantId !== kCid) return null;
      const mOpen = reconstructOutputFromCreatingTx({
        tx,
        outputIndex: 1,
        expectedSpk: out1.spk,
        profile,
        expectedKind: 'manager',
        fallbackManagerCid: kCid,
      });
      if (mOpen.state.role !== ROLE.M_OPEN || BigInt(mOpen.state.roundId) !== rid) return null;
      return {tx, mOpen};
    } catch {
      return null;
    }
  };

  let genesis = null;
  if (liveSlot && BigInt(liveSlot.state.nextRoundId) === rid + BigInt(FACTORY_STRIDE) && liveSlot.creatingTx) {
    genesis = tryParseGenesisTx(liveSlot.creatingTx);
  }
  if (!genesis) {
    const fAddr = spkToAddress(factorySpk, prefix);
    try {
      let offset = 0;
      for (let page = 0; page < 3 && !genesis; page++) {
        const res = await restAddressTransactions(fAddr, {offset, limit: 25, net, fetcher});
        for (const raw of (res.items ?? [])) {
          const hit = tryParseGenesisTx(raw);
          if (hit) { genesis = hit; break; }
        }
        if (res.nextOffset == null) break;
        offset = res.nextOffset;
      }
    } catch {
      return null;
    }
  }
  if (!genesis) return null;

  const makeReceipt = (action, tx, extra = {}) => ({
    action,
    txid: tx.txid,
    feeSompi: '0',
    finalized: true,
    ...(tx.acceptingBlock ? {acceptingBlock: tx.acceptingBlock} : {}),
    ...(tx.acceptingDaa ? {acceptingDaa: tx.acceptingDaa} : {}),
    ...extra,
  });

  const receipts = [makeReceipt('GENESIS', genesis.tx)];
  const shardCids = [];
  const shardCidSet = new Set();
  const pushShardCid = scid => {
    const s = String(scid ?? '').toLowerCase();
    if (HASH64.test(s) && !shardCidSet.has(s)) {
      shardCidSet.add(s);
      shardCids.push(s);
    }
  };

  const collectBatches = [];
  const sOpenByShardCid = new Map();
  const dispatchedShards = new Map();
  let draw = null;
  let emptyClosed = false;
  let managerDispatchedAll = false;

  let curOutpoint = {transactionId: genesis.tx.txid, index: 1};
  let curValue = genesis.tx.outputs[1].value;
  let curState = genesis.mOpen.state;
  let curRedeem = genesis.mOpen.redeem;
  let curSpk = genesis.mOpen.scriptPubKey;
  let curAcceptingBlock = genesis.tx.acceptingBlock ?? null;

  const findSpendingTx = async (spk, outpoint) => {
    const addr = spkToAddress(spk, prefix);
    let offset = 0;
    for (let page = 0; page < 4; page++) {
      const res = await restAddressTransactions(addr, {offset, limit: 50, net, fetcher});
      for (const raw of (res.items ?? [])) {
        try {
          const tx = normalizeRawTx(raw);
          if (tx.isAccepted === false || !HASH64.test(tx.txid)) continue;
          const in0 = tx.inputs[0]?.previousOutpoint;
          if (in0 && in0.transactionId === outpoint.transactionId && in0.index === outpoint.index) {
            return tx;
          }
        } catch {}
      }
      if (res.nextOffset == null) break;
      offset = res.nextOffset;
    }
    return null;
  };

  for (let step = 0; step < maxSteps; step++) {
    let spendTx = null;
    try {
      spendTx = await findSpendingTx(curSpk, curOutpoint);
    } catch {
      break;
    }
    if (!spendTx) break;

    const sig0 = spendTx.inputs[0]?.signatureScript ?? '';
    if (!sig0) break;
    let p0;
    let in0Verified;
    try {
      p0 = scriptPushes(unhex(sig0));
      if (p0.length < 2) break;
      in0Verified = verifyKaswinV3Redeem(p0[p0.length - 1], profile, 'manager');
      if (in0Verified.scriptPubKey.script !== curSpk.script) break;
    } catch {
      break;
    }

    if (curState.role === ROLE.M_OPEN) {
      const action = Number(scriptNumber(p0[0]));
      if (action === 2) {
        if (Number(curState.openedCount ?? 0) !== 0) break;
        receipts.push(makeReceipt('EMPTY_CLOSE', spendTx));
        emptyClosed = true;
        break;
      }
      if (action === 1) {
        try {
          const nextMgr = reconstructOutputFromCreatingTx({
            tx: spendTx,
            outputIndex: 0,
            expectedSpk: spendTx.outputs[0].spk,
            profile,
            expectedKind: 'manager',
            fallbackManagerCid: kCid,
          });
          const newShardCid = nextMgr.state.shardCids[nextMgr.state.shardCids.length - 1];
          pushShardCid(newShardCid);
          receipts.push(makeReceipt('OPEN_SHARD', spendTx, HASH64.test(newShardCid ?? '') ? {shardCid: newShardCid, recordIndex: 0} : {}));
          curOutpoint = {transactionId: spendTx.txid, index: 0};
          curValue = spendTx.outputs[0].value;
          curState = nextMgr.state;
          curRedeem = nextMgr.redeem;
          curSpk = nextMgr.scriptPubKey;
          curAcceptingBlock = spendTx.acceptingBlock ?? null;
          continue;
        } catch {
          break;
        }
      }
      if (action === 3) {
        try {
          const nextMgr = reconstructOutputFromCreatingTx({
            tx: spendTx,
            outputIndex: 0,
            expectedSpk: spendTx.outputs[0].spk,
            profile,
            expectedKind: 'manager',
            fallbackManagerCid: kCid,
          });
          receipts.push(makeReceipt('START_COLLECT', spendTx));
          curOutpoint = {transactionId: spendTx.txid, index: 0};
          curValue = spendTx.outputs[0].value;
          curState = nextMgr.state;
          curRedeem = nextMgr.redeem;
          curSpk = nextMgr.scriptPubKey;
          curAcceptingBlock = spendTx.acceptingBlock ?? null;
          continue;
        } catch {
          break;
        }
      }
      break;
    }

    if (curState.role === ROLE.M_COLLECT) {
      try {
        const data = p0[3];
        check(data && data.length >= 6, 'KASWIN_V3_COLLECT_DATA');
        const k = Number(fromLe(data.slice(0, 2)));
        check(k >= 1 && k <= MAX_BATCH && spendTx.inputs.length >= 1 + k, 'KASWIN_V3_COLLECT_K');
        const nextMgr = reconstructOutputFromCreatingTx({
          tx: spendTx,
          outputIndex: 0,
          expectedSpk: spendTx.outputs[0].spk,
          profile,
          expectedKind: 'manager',
          fallbackManagerCid: kCid,
        });
        let runningTotal = BigInt(curState.totalTickets ?? 0n);
        const entries = [];
        const sOpenStatesHex = [];
        const batchIdx = Number(curState.batchCount ?? collectBatches.length);
        for (let j = 0; j < k; j++) {
          const pi = scriptPushes(unhex(spendTx.inputs[j + 1].signatureScript));
          const sOpenVerified = verifyKaswinV3Redeem(pi[pi.length - 1], profile, 'shard');
          const sOpenBytes = encodeShardOpenState(sOpenVerified.state);
          runningTotal += BigInt(sOpenVerified.state.shardTickets);
          entries.push({ledgerHash: hex(blake2b256(sOpenBytes)), cumTickets: runningTotal});
          sOpenStatesHex.push(hex(sOpenBytes));
          const scid = curState.shardCids[Number(curState.cursor ?? 0) + j];
          if (scid) {
            pushShardCid(scid);
            sOpenByShardCid.set(scid, sOpenVerified.state);
          }
        }
        const bm = computeBatchMeta(entries);
        collectBatches.push({batchIndex: batchIdx, k, batchRawHex: hex(bm.batchRaw), sOpenStatesHex});
        receipts.push(makeReceipt('COLLECT_BATCH', spendTx));
        curOutpoint = {transactionId: spendTx.txid, index: 0};
        curValue = spendTx.outputs[0].value;
        curState = nextMgr.state;
        curRedeem = nextMgr.redeem;
        curSpk = nextMgr.scriptPubKey;
        curAcceptingBlock = spendTx.acceptingBlock ?? null;
        continue;
      } catch {
        break;
      }
    }

    if (curState.role === ROLE.M_SEALED) {
      const action = Number(scriptNumber(p0[0]));
      if (action === 2) {
        try {
          const nextMgr = reconstructOutputFromCreatingTx({
            tx: spendTx,
            outputIndex: 0,
            expectedSpk: spendTx.outputs[0].spk,
            profile,
            expectedKind: 'manager',
            fallbackManagerCid: kCid,
          });
          receipts.push(makeReceipt('REROLL', spendTx));
          curOutpoint = {transactionId: spendTx.txid, index: 0};
          curValue = spendTx.outputs[0].value;
          curState = nextMgr.state;
          curRedeem = nextMgr.redeem;
          curSpk = nextMgr.scriptPubKey;
          curAcceptingBlock = spendTx.acceptingBlock ?? null;
          continue;
        } catch {
          break;
        }
      }
      if (action === 1) {
        try {
          const nextMgr = reconstructOutputFromCreatingTx({
            tx: spendTx,
            outputIndex: 0,
            expectedSpk: spendTx.outputs[0].spk,
            profile,
            expectedKind: 'manager',
            fallbackManagerCid: kCid,
          });
          const data = p0[2];
          const b = Number(fromLe(data.slice(240, 242)));
          const j = Number(fromLe(data.slice(244, 246)));
          const i = Number(fromLe(data.slice(246, 248)));
          let globalShard = 0;
          for (let bi = 0; bi < b; bi++) globalShard += Number(collectBatches[bi]?.k ?? 0);
          globalShard += j;
          let sample = 0n;
          for (let bi = 0; bi < 7; bi++) sample = (sample << 8n) | BigInt(data[bi]);
          const ticket = Number(sample % BigInt(curState.totalTickets));
          draw = {
            txid: spendTx.txid,
            shard: globalShard,
            record: i,
            ticket,
            ...(spendTx.acceptingBlock ? {acceptingBlock: spendTx.acceptingBlock} : {}),
          };
          receipts.push(makeReceipt('DRAW', spendTx));
          curOutpoint = {transactionId: spendTx.txid, index: 0};
          curValue = spendTx.outputs[0].value;
          curState = nextMgr.state;
          curRedeem = nextMgr.redeem;
          curSpk = nextMgr.scriptPubKey;
          curAcceptingBlock = spendTx.acceptingBlock ?? null;
          continue;
        } catch {
          break;
        }
      }
      break;
    }

    if (curState.role === ROLE.M_SETTLE) {
      try {
        const action = Number(scriptNumber(p0[0]));
        const k = Number(scriptNumber(p0[1]));
        check(k >= 1 && k <= Number(curState.remainingCount ?? 0), 'KASWIN_V3_SETTLE_K');
        const batchCids = curState.shardCids.slice(0, k);
        for (const scid of batchCids) pushShardCid(scid);
        const rcAction = action === 1 ? 'PAYOUT_EXECUTOR' : action === 2 ? 'PAYOUT_SELF' : 'CLAIM_REFUND';
        receipts.push(makeReceipt(rcAction, spendTx));
        if (k < Number(curState.remainingCount)) {
          const nextMgr = reconstructOutputFromCreatingTx({
            tx: spendTx,
            outputIndex: 0,
            expectedSpk: spendTx.outputs[0].spk,
            profile,
            expectedKind: 'manager',
            fallbackManagerCid: kCid,
          });
          curOutpoint = {transactionId: spendTx.txid, index: 0};
          curValue = spendTx.outputs[0].value;
          curState = nextMgr.state;
          curRedeem = nextMgr.redeem;
          curSpk = nextMgr.scriptPubKey;
          curAcceptingBlock = spendTx.acceptingBlock ?? null;
          continue;
        }
        managerDispatchedAll = true;
        break;
      } catch {
        break;
      }
    }

    break;
  }

  for (const scid of (curState.shardCids ?? [])) pushShardCid(scid);
  return {
    roundId: rid,
    kaswinCid: kCid,
    lastManager: {
      state: curState,
      redeem: curRedeem,
      scriptPubKey: curSpk,
      outpoint: curOutpoint,
      value: curValue,
      acceptingBlock: curAcceptingBlock,
    },
    managerDispatchedAll,
    emptyClosed,
    shardCids,
    dispatchedShards,
    sOpenByShardCid,
    collectBatches,
    receipts,
    draw,
  };
}
