/** Kaswin v3 DRAW randomness sampling, 2-step batchMeta->batchRaw->sOpen winner resolution, and receipt verification.
 * Mirrors contracts/kaswin-v3/templates/m_sealed.sil.in byte-for-byte. */
import {blake2b256, cat, check, DAA_LIMIT, fromLe, hex, scriptNumber, scriptPushes, unhex} from '../../core.mjs';
import {domainHash} from '../../core/lib/blake3.js';
import {acceptedAt} from '../../chain/chain.mjs';
import {DRAW_DELAY_DAA, MAX_BATCH, MIN_DRAW_TICKETS, REROLL_TIMEOUT_DAA, ROLE, ZERO32} from './constants.mjs';
import {decodeBatchRaw, decodeShardOpenState} from './codec.mjs';
import {verifyKaswinV3Redeem} from './profile.mjs';

const HASH64 = /^[0-9a-f]{64}$/;

function openingInt(proof, offset) {
  const n = fromLe(proof.slice(offset, offset + 8));
  check(n < (1n << 63n), 'KASWIN_V3_PROOF_INT');
  return n;
}

function openSeq(proof, base, parent) {
  const branch = (a, b) => domainHash('SeqCommitmentMerkleBranchHash', cat(a, b));
  return branch(
    parent,
    branch(
      proof.slice(base, base + 32),
      branch(domainHash('SeqCommitMergesetContext', proof.slice(base + 64, base + 88)), proof.slice(base + 32, base + 64)),
    ),
  );
}

/** Direct big-endian first 7 bytes (14 hex chars) of target block hash -> u56 integer. */
export function sampleFromTargetHash(targetHashBytes) {
  const th = typeof targetHashBytes === 'string' ? unhex(targetHashBytes, 32) : targetHashBytes;
  check(th instanceof Uint8Array && th.length === 32, 'KASWIN_V3_TARGET_HASH');
  let sample = 0n;
  for (let i = 0; i < 7; i++) {
    sample = (sample << 8n) | BigInt(th[i]);
  }
  return sample;
}

/** Verify 240B PASS-A proof against chain accessor and compute 0-based winning ticket index in [0, totalTickets). */
export function kaswinV3DrawSample({utxoDaa, currentDaa, totalTickets, proof, accessor}) {
  check(proof instanceof Uint8Array && proof.length === 240 && accessor, 'KASWIN_V3_DRAW_PROOF');
  const total = BigInt(totalTickets);
  check(total >= BigInt(MIN_DRAW_TICKETS), 'KASWIN_V3_DRAW_MIN_TICKETS');
  const d = BigInt(utxoDaa);
  const cur = BigInt(currentDaa);
  check(d >= 0n && d < DAA_LIMIT - REROLL_TIMEOUT_DAA && cur >= d + DRAW_DELAY_DAA, 'KASWIN_V3_DRAW_MATURITY');
  const boundary = d + DRAW_DELAY_DAA;
  const parentDaa = openingInt(proof, 224);
  const targetDaa = openingInt(proof, 104);
  check(parentDaa < boundary && targetDaa >= boundary && targetDaa < DAA_LIMIT, 'KASWIN_V3_FIRST_CROSSING');
  check(openingInt(proof, 112) > openingInt(proof, 232), 'KASWIN_V3_BLUE_ORDER');
  openingInt(proof, 96);
  openingInt(proof, 216);

  const pseq = openSeq(proof, 152, proof.slice(120, 152));
  const tseq = openSeq(proof, 32, pseq);
  const targetHash = hex(proof.slice(0, 32));
  check(accessor.blockHash === targetHash && accessor.sequenceCommitment === hex(tseq), 'KASWIN_V3_CHAIN_ACCESSOR');

  const sample = sampleFromTargetHash(proof.slice(0, 32));
  const ticket = sample % total;
  return {
    ticket,
    sample,
    sampleHex14: targetHash.slice(0, 14),
    sealedDaa: d,
    boundaryDaa: boundary,
    parentBlockDaa: parentDaa,
    targetBlockDaa: targetDaa,
    proof,
    targetHash,
    sequenceCommitment: hex(tseq),
  };
}

/** Resolve winning (b, k, j, i, batchRaw, sOpenBytes, winnerPk) against M_SEALED batchMeta[].
 * `batches` is an array indexed by batchIndex `b`, each having `{batchRaw: Uint8Array, sOpenStates: Uint8Array[]}`. */
export function resolveKaswinV3DrawWinner(mgrState, batches, ticket) {
  check(mgrState?.role === ROLE.M_SEALED && Array.isArray(mgrState.batchMeta) && mgrState.batchMeta.length > 0, 'KASWIN_V3_NOT_SEALED');
  const t = BigInt(ticket);
  const total = BigInt(mgrState.totalTickets);
  check(t >= 0n && t < total, 'KASWIN_V3_DRAW_TICKET_RANGE');

  const b = mgrState.batchMeta.findIndex(m => t < BigInt(m.cumTickets));
  check(b >= 0, 'KASWIN_V3_DRAW_BATCH_INDEX');
  const batchStart = b === 0 ? 0n : BigInt(mgrState.batchMeta[b - 1].cumTickets);
  const batchEnd = BigInt(mgrState.batchMeta[b].cumTickets);
  check(batchEnd > batchStart && batchStart <= t && t < batchEnd, 'KASWIN_V3_DRAW_BATCH_RANGE');

  const batch = Array.isArray(batches) ? batches[b] : null;
  check(batch && batch.batchRaw instanceof Uint8Array, 'KASWIN_V3_DRAW_BATCH_PREIMAGE_MISSING');
  check(hex(blake2b256(batch.batchRaw)) === mgrState.batchMeta[b].batchHash, 'KASWIN_V3_DRAW_BATCH_HASH');

  const entries = decodeBatchRaw(batch.batchRaw);
  const k = entries.length;
  check(k >= 1 && k <= MAX_BATCH, 'KASWIN_V3_DRAW_K');
  check(entries[k - 1].cumTickets === batchEnd, 'KASWIN_V3_DRAW_BATCH_END');

  const j = entries.findIndex(e => t < e.cumTickets);
  check(j >= 0, 'KASWIN_V3_DRAW_SHARD_INDEX');
  const shardStart = j === 0 ? batchStart : entries[j - 1].cumTickets;
  const shardEnd = entries[j].cumTickets;
  check(shardEnd > shardStart && shardStart <= t && t < shardEnd, 'KASWIN_V3_DRAW_SHARD_RANGE');

  const sOpenBytes = batch.sOpenStates?.[j];
  check(sOpenBytes instanceof Uint8Array && sOpenBytes.length >= 152, 'KASWIN_V3_DRAW_SOPEN_MISSING');
  check(hex(blake2b256(sOpenBytes)) === entries[j].ledgerHash, 'KASWIN_V3_DRAW_SOPEN_HASH');

  const sOpenState = decodeShardOpenState(sOpenBytes);
  const shardTickets = BigInt(sOpenState.shardTickets);
  check(shardTickets === shardEnd - shardStart, 'KASWIN_V3_DRAW_SHARD_TICKETS');

  const localT = Number(t - shardStart);
  const i = sOpenState.records.findIndex(r => localT < r.cumTickets);
  check(i >= 0, 'KASWIN_V3_DRAW_RECORD_INDEX');
  const before = i === 0 ? 0 : sOpenState.records[i - 1].cumTickets;
  const after = sOpenState.records[i].cumTickets;
  check(before <= localT && localT < after && after <= sOpenState.shardTickets, 'KASWIN_V3_DRAW_RECORD_RANGE');
  const winnerPk = sOpenState.records[i].buyerPk;
  check(winnerPk !== ZERO32, 'KASWIN_V3_DRAW_WINNER_PK');

  // Compute global shard index across batches 0..b-1 to look up shardCid in mgrState.shardCids.
  let globalShardIndex = j;
  for (let prevB = 0; prevB < b; prevB++) {
    const prevRaw = batches[prevB]?.batchRaw;
    if (prevRaw instanceof Uint8Array) globalShardIndex += prevRaw.length / 40;
  }
  const shardCid = mgrState.shardCids?.[globalShardIndex] ?? null;

  return {
    b,
    k,
    j,
    i,
    globalShardIndex,
    batchStart,
    batchEnd,
    shardStart,
    shardEnd,
    localT,
    batchRaw: batch.batchRaw,
    sOpenBytes,
    sOpenState,
    shardCid,
    winnerPk,
  };
}

/** Verify a confirmed DRAW transaction directly against the Kaspa node (no indexer trust). */
export async function verifyKaswinV3DrawReceipt({txid, acceptingBlock, rpc, profile, cid = null}) {
  check(typeof txid === 'string' && HASH64.test(txid), 'KASWIN_V3_DRAW_TXID');
  check(typeof acceptingBlock === 'string' && HASH64.test(acceptingBlock), 'KASWIN_V3_DRAW_BLOCK');
  const ev = await acceptedAt(rpc, txid, acceptingBlock);
  const tx = ev.tx;
  const pushes = scriptPushes(unhex(String(tx.inputs[0].signatureScript ?? '').toLowerCase()));
  check(pushes.length >= 5, 'KASWIN_V3_DRAW_WITNESS');
  check(scriptNumber(pushes[0]) === 1n, 'KASWIN_V3_DRAW_ACTION');
  const mgrRedeem = pushes[pushes.length - 1];
  const mgrState = verifyKaswinV3Redeem(mgrRedeem, profile, 'manager').state;
  check(mgrState.role === ROLE.M_SEALED, 'KASWIN_V3_NOT_SEALED');

  const data = pushes[2];
  check(data instanceof Uint8Array && data.length >= 440, 'KASWIN_V3_DRAW_DATA_LEN');
  const proof = data.slice(0, 240);
  const b = Number(fromLe(data.slice(240, 242)));
  const k = Number(fromLe(data.slice(242, 244)));
  const j = Number(fromLe(data.slice(244, 246)));
  const i = Number(fromLe(data.slice(246, 248)));
  check(b < mgrState.batchMeta.length && k >= 1 && k <= MAX_BATCH && j < k, 'KASWIN_V3_DRAW_INDICES');
  const sOpenOff = 248 + 40 * k;
  check(data.length >= sOpenOff + 152, 'KASWIN_V3_DRAW_SOPEN_OFF');
  const batchRaw = data.slice(248, sOpenOff);
  const sOpenBytes = data.slice(sOpenOff);

  const targetHash = hex(proof.slice(0, 32));
  const tb = (await rpc.call('getBlock', {hash: targetHash, includeTransactions: false}))?.block;
  check(tb?.header?.hash === targetHash && tb.verboseData?.isChainBlock === true, 'KASWIN_V3_DRAW_TARGET_NOT_CHAIN');

  const sample = kaswinV3DrawSample({
    utxoDaa: ev.inputs[0].daa,
    currentDaa: ev.acceptingDaa,
    totalTickets: mgrState.totalTickets,
    proof,
    accessor: {blockHash: targetHash, sequenceCommitment: tb.header.acceptedIdMerkleRoot},
  });

  const sparseBatches = [];
  sparseBatches[b] = {batchRaw, sOpenStates: Object.assign([], {[j]: sOpenBytes})};
  const resolved = resolveKaswinV3DrawWinner(mgrState, sparseBatches, sample.ticket);
  check(resolved.b === b && resolved.k === k && resolved.j === j && resolved.i === i, 'KASWIN_V3_DRAW_INDEX_MISMATCH');

  const sealedOutpoint = tx.inputs?.[0]?.previousOutpoint ?? {};
  const sealedTxid = String(sealedOutpoint.transactionId ?? '').toLowerCase();
  const sealedIndex = Number(sealedOutpoint.index ?? 0);
  const ticketNum = Number(sample.ticket);
  const totalNum = Number(mgrState.totalTickets);
  const shardIdx = resolved.globalShardIndex;
  const proofObj = {
    scheme: 'kaswin-v3',
    cid: cid ?? ZERO32,
    sealedTxid,
    sealedIndex,
    sealedDaa: String(sample.sealedDaa),
    boundaryDaa: String(sample.boundaryDaa),
    targetBlockHash: targetHash,
    targetBlockDaa: String(sample.targetBlockDaa),
    parentBlockDaa: String(sample.parentBlockDaa),
    sequenceCommitment: sample.sequenceCommitment,
    sampleHex14: sample.sampleHex14,
    sample: String(sample.sample),
    totalTickets: totalNum,
    winningTicket: ticketNum + 1,
    rejectionSampled: false,
  };

  return {
    txid,
    acceptingBlock,
    roundId: mgrState.roundId,
    shard: shardIdx,
    record: i,
    ticket: ticketNum,
    winningTicketOneBased: sample.ticket + 1n,
    b,
    k,
    j,
    i,
    winnerPk: resolved.winnerPk,
    targetBlockHash: targetHash,
    targetBlockDaa: sample.targetBlockDaa,
    sampleHex14: sample.sampleHex14,
    sample: sample.sample,
    totalTickets: mgrState.totalTickets,
    proof: proofObj,
  };
}
