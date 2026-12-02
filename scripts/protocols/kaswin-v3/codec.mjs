/** Byte-level state codecs for Kaswin v3 (factory, managers, shards, batch summaries, and KCC-20 vaults).
 * Mirrors contracts/kaswin-v3/templates/*.sil.in and docs/V3-UNIFIED-SPEC.md byte-for-byte. */
import {blake2b256, cat, check, fromLe, hex, le, unhex} from '../../core.mjs';
import {
  CLOSE_DAA_MAX,
  DAA_LIMIT,
  DECISION,
  FACTORY_STRIDE,
  KASWIN_V3_VERSION,
  MAX_BATCH,
  MAX_RECORDS_PER_SHARD,
  MAX_SHARDS,
  MAX_SHARD_TICKETS,
  MIN_DRAW_TICKETS,
  PRICE_MAX_KAS,
  PRICE_MAX_KCC20,
  PRICE_MIN_KAS,
  PRICE_MIN_KCC20,
  ROLE,
  TOKEN_AMOUNT_LIMIT,
  VALUE_LIMIT,
  ZERO32,
  isKasAssetCid,
} from './constants.mjs';

export {
  buildKcc20Witness,
  decodeKcc20State,
  encodeKcc20State,
  extractKcc20Suffix,
  kcc20RedeemAndSpk,
  verifyKcc20Suffix,
} from '../kcc20-core.mjs';

const U63_MAX = (1n << 63n) - 1n;

function u63(n, code = 'KASWIN_V3_U63') {
  const v = typeof n === 'bigint' ? n : BigInt(n);
  check(v >= 0n && v <= U63_MAX, code);
  return v;
}

function u16(n, code = 'KASWIN_V3_U16') {
  const v = Number(n);
  check(Number.isInteger(v) && v >= 0 && v <= 0xffff, code);
  return v;
}

function u32(n, code = 'KASWIN_V3_U32') {
  const v = Number(n);
  check(Number.isInteger(v) && v >= 0 && v <= 0xffffffff, code);
  return v;
}

// ---------- Factory (12 B) ----------

export function encodeFactoryState(s) {
  check((s.role ?? ROLE.FACTORY) === ROLE.FACTORY, 'KASWIN_V3_FACTORY_ROLE');
  check((s.version ?? KASWIN_V3_VERSION) === KASWIN_V3_VERSION, 'KASWIN_V3_VERSION');
  const nextRoundId = u63(s.nextRoundId, 'KASWIN_V3_ROUND_ID');
  check(nextRoundId <= VALUE_LIMIT, 'KASWIN_V3_ROUND_ID_LIMIT');
  const stride = u16(s.stride ?? FACTORY_STRIDE, 'KASWIN_V3_FACTORY_STRIDE');
  check(stride === FACTORY_STRIDE, 'KASWIN_V3_FACTORY_STRIDE');
  return cat(Uint8Array.of(ROLE.FACTORY, KASWIN_V3_VERSION), le(nextRoundId, 8), le(BigInt(stride), 2));
}

export function decodeFactoryState(raw) {
  check(raw instanceof Uint8Array && raw.length === 12, 'KASWIN_V3_FACTORY_LEN');
  check(raw[0] === ROLE.FACTORY && raw[1] === KASWIN_V3_VERSION, 'KASWIN_V3_FACTORY_HEADER');
  const nextRoundId = fromLe(raw.slice(2, 10));
  const stride = Number(fromLe(raw.slice(10, 12)));
  check(nextRoundId <= VALUE_LIMIT && stride === FACTORY_STRIDE, 'KASWIN_V3_FACTORY_FIELDS');
  return {role: ROLE.FACTORY, version: KASWIN_V3_VERSION, nextRoundId, stride};
}

// ---------- Manager common header (114 B) ----------

function encodeMHeader(h) {
  check(
    h.role === ROLE.M_OPEN || h.role === ROLE.M_COLLECT || h.role === ROLE.M_SEALED || h.role === ROLE.M_DISPATCH,
    'KASWIN_V3_M_ROLE',
  );
  check((h.version ?? KASWIN_V3_VERSION) === KASWIN_V3_VERSION, 'KASWIN_V3_VERSION');
  const roundId = u63(h.roundId, 'KASWIN_V3_ROUND_ID');
  const assetCidHex = String(h.assetCid ?? ZERO32).toLowerCase();
  const assetCid = unhex(assetCidHex, 32);
  const creatorPkHex = String(h.creatorPk).toLowerCase();
  check(creatorPkHex !== ZERO32, 'KASWIN_V3_CREATOR_PK');
  const creatorPk = unhex(creatorPkHex, 32);
  const isKas = isKasAssetCid(assetCidHex);
  const price = u63(h.price, 'KASWIN_V3_PRICE');
  const execReward = u63(h.execReward ?? 0n, 'KASWIN_V3_EXEC_REWARD');
  if (isKas) {
    check(price >= PRICE_MIN_KAS && price <= PRICE_MAX_KAS, 'KASWIN_V3_PRICE_KAS');
    check(execReward <= VALUE_LIMIT, 'KASWIN_V3_EXEC_REWARD_KAS');
  } else {
    check(price >= PRICE_MIN_KCC20 && price <= PRICE_MAX_KCC20, 'KASWIN_V3_PRICE_KCC20');
    check(execReward <= TOKEN_AMOUNT_LIMIT, 'KASWIN_V3_EXEC_REWARD_KCC20');
  }
  const closeDaa = u63(h.closeDaa, 'KASWIN_V3_CLOSE_DAA');
  check(closeDaa > 0n && closeDaa < CLOSE_DAA_MAX, 'KASWIN_V3_CLOSE_DAA');
  const openedCount = u16(h.openedCount ?? h.remainingCount ?? 0, 'KASWIN_V3_OPENED_COUNT');
  check(openedCount <= MAX_SHARDS, 'KASWIN_V3_OPENED_COUNT');
  const cursor = u16(h.cursor ?? 0, 'KASWIN_V3_CURSOR');
  check(cursor <= openedCount, 'KASWIN_V3_CURSOR');
  const totalTickets = u63(h.totalTickets ?? 0n, 'KASWIN_V3_TOTAL_TICKETS');
  const decision = h.decision ?? DECISION.UNDECIDED;
  check(decision === DECISION.UNDECIDED || decision === DECISION.PAYOUT || decision === DECISION.REFUND, 'KASWIN_V3_DECISION');
  const reserved = h.reserved ?? 0;
  check(reserved === 0, 'KASWIN_V3_RESERVED');
  const batchCount = u16(h.batchCount ?? 0, 'KASWIN_V3_BATCH_COUNT');
  return cat(
    Uint8Array.of(h.role, KASWIN_V3_VERSION),
    le(roundId, 8),
    assetCid,
    creatorPk,
    le(price, 8),
    le(execReward, 8),
    le(closeDaa, 8),
    le(BigInt(openedCount), 2),
    le(BigInt(cursor), 2),
    le(totalTickets, 8),
    Uint8Array.of(decision, reserved),
    le(BigInt(batchCount), 2),
  );
}

function decodeMHeader(raw) {
  check(raw instanceof Uint8Array && raw.length >= 114, 'KASWIN_V3_M_HEADER_LEN');
  check(raw[1] === KASWIN_V3_VERSION, 'KASWIN_V3_VERSION');
  check(raw[111] === 0, 'KASWIN_V3_RESERVED');
  return {
    role: raw[0],
    version: raw[1],
    roundId: fromLe(raw.slice(2, 10)),
    assetCid: hex(raw.slice(10, 42)),
    creatorPk: hex(raw.slice(42, 74)),
    price: fromLe(raw.slice(74, 82)),
    execReward: fromLe(raw.slice(82, 90)),
    closeDaa: fromLe(raw.slice(90, 98)),
    openedCount: Number(fromLe(raw.slice(98, 100))),
    cursor: Number(fromLe(raw.slice(100, 102))),
    totalTickets: fromLe(raw.slice(102, 110)),
    decision: raw[110],
    reserved: raw[111],
    batchCount: Number(fromLe(raw.slice(112, 114))),
  };
}

// ---------- M_OPEN (114 + 32*openedCount) ----------

export function encodeManagerOpenState(s) {
  check(s.role === ROLE.M_OPEN, 'KASWIN_V3_M_OPEN_ROLE');
  const shardCids = s.shardCids ?? [];
  const openedCount = s.openedCount ?? shardCids.length;
  check(shardCids.length === openedCount, 'KASWIN_V3_SHARD_CID_COUNT');
  check((s.cursor ?? 0) === 0 && BigInt(s.totalTickets ?? 0n) === 0n && (s.decision ?? 0) === 0 && (s.batchCount ?? 0) === 0, 'KASWIN_V3_M_OPEN_ZERO_FIELDS');
  const header = encodeMHeader({...s, openedCount, cursor: 0, totalTickets: 0n, decision: DECISION.UNDECIDED, reserved: 0, batchCount: 0});
  return cat(header, ...shardCids.map(c => unhex(String(c).toLowerCase(), 32)));
}

export function decodeManagerOpenState(raw) {
  const h = decodeMHeader(raw);
  check(h.role === ROLE.M_OPEN, 'KASWIN_V3_M_OPEN_ROLE');
  check(h.cursor === 0 && h.totalTickets === 0n && h.decision === DECISION.UNDECIDED && h.batchCount === 0, 'KASWIN_V3_M_OPEN_ZERO_FIELDS');
  check(h.openedCount <= MAX_SHARDS && raw.length === 114 + 32 * h.openedCount, 'KASWIN_V3_M_OPEN_LEN');
  const shardCids = [];
  for (let i = 0; i < h.openedCount; i++) {
    shardCids.push(hex(raw.slice(114 + 32 * i, 146 + 32 * i)));
  }
  return {...h, shardCids};
}

// ---------- M_COLLECT & M_SEALED (114 + 32*openedCount + 40*batchCount) ----------

export function encodeManagerCollectOrSealedState(s) {
  check(s.role === ROLE.M_COLLECT || s.role === ROLE.M_SEALED, 'KASWIN_V3_M_COLLECT_OR_SEALED_ROLE');
  const shardCids = s.shardCids ?? [];
  const batchMeta = s.batchMeta ?? [];
  const openedCount = s.openedCount ?? shardCids.length;
  const batchCount = s.batchCount ?? batchMeta.length;
  check(shardCids.length === openedCount && batchMeta.length === batchCount, 'KASWIN_V3_BATCH_META_COUNT');
  check(openedCount >= 1 && openedCount <= MAX_SHARDS, 'KASWIN_V3_OPENED_COUNT');
  const totalTickets = u63(s.totalTickets ?? 0n, 'KASWIN_V3_TOTAL_TICKETS');
  if (s.role === ROLE.M_COLLECT) {
    const cursor = u16(s.cursor ?? 0, 'KASWIN_V3_CURSOR');
    check(cursor < openedCount, 'KASWIN_V3_COLLECT_CURSOR');
    check(
      (cursor === 0 && batchCount === 0 && totalTickets === 0n)
      || (cursor > 0 && batchCount >= 1 && batchCount <= cursor && totalTickets >= BigInt(cursor)),
      'KASWIN_V3_COLLECT_META_INVARIANT',
    );
  } else {
    check((s.cursor ?? 0) === 0 && totalTickets >= BigInt(MIN_DRAW_TICKETS), 'KASWIN_V3_SEALED_INVARIANT');
    check(batchCount >= 1 && batchCount <= openedCount, 'KASWIN_V3_SEALED_BATCH_COUNT');
    check(u63(batchMeta[batchCount - 1].cumTickets) === totalTickets, 'KASWIN_V3_SEALED_LAST_CUM');
  }
  const header = encodeMHeader({
    ...s,
    openedCount,
    batchCount,
    totalTickets,
    decision: DECISION.UNDECIDED,
    reserved: 0,
  });
  const parts = [header, ...shardCids.map(c => unhex(String(c).toLowerCase(), 32))];
  let prevCum = 0n;
  for (const m of batchMeta) {
    const cum = u63(m.cumTickets, 'KASWIN_V3_BATCH_CUM');
    check(cum > prevCum, 'KASWIN_V3_BATCH_CUM_MONO');
    prevCum = cum;
    parts.push(unhex(String(m.batchHash).toLowerCase(), 32), le(cum, 8));
  }
  return cat(...parts);
}

export function decodeManagerCollectOrSealedState(raw) {
  const h = decodeMHeader(raw);
  check(h.role === ROLE.M_COLLECT || h.role === ROLE.M_SEALED, 'KASWIN_V3_M_COLLECT_OR_SEALED_ROLE');
  check(h.decision === DECISION.UNDECIDED && h.openedCount >= 1 && h.openedCount <= MAX_SHARDS, 'KASWIN_V3_M_COLLECT_OR_SEALED_FIELDS');
  check(raw.length === 114 + 32 * h.openedCount + 40 * h.batchCount, 'KASWIN_V3_M_COLLECT_OR_SEALED_LEN');
  const shardCids = [];
  for (let i = 0; i < h.openedCount; i++) {
    shardCids.push(hex(raw.slice(114 + 32 * i, 146 + 32 * i)));
  }
  const metaBase = 114 + 32 * h.openedCount;
  const batchMeta = [];
  let prevCum = 0n;
  for (let b = 0; b < h.batchCount; b++) {
    const off = metaBase + 40 * b;
    const cumTickets = fromLe(raw.slice(off + 32, off + 40));
    check(cumTickets > prevCum, 'KASWIN_V3_BATCH_CUM_MONO');
    prevCum = cumTickets;
    batchMeta.push({
      batchHash: hex(raw.slice(off, off + 32)),
      cumTickets,
    });
  }
  if (h.role === ROLE.M_SEALED) {
    check(h.cursor === 0 && h.batchCount >= 1 && h.batchCount <= h.openedCount && h.totalTickets >= BigInt(MIN_DRAW_TICKETS), 'KASWIN_V3_SEALED_INVARIANT');
    check(batchMeta[h.batchCount - 1].cumTickets === h.totalTickets, 'KASWIN_V3_SEALED_LAST_CUM');
  } else {
    check(h.cursor < h.openedCount, 'KASWIN_V3_COLLECT_CURSOR');
    check(
      (h.cursor === 0 && h.batchCount === 0 && h.totalTickets === 0n)
      || (h.cursor > 0 && h.batchCount >= 1 && h.batchCount <= h.cursor && h.totalTickets >= BigInt(h.cursor)),
      'KASWIN_V3_COLLECT_META_INVARIANT',
    );
  }
  return {...h, shardCids, batchMeta};
}

// ---------- M_SETTLE (role=0x03, 154 + 32*remainingCount; alias M_DISPATCH) ----------

export function encodeManagerDispatchState(s) {
  check(s.role === ROLE.M_SETTLE, 'KASWIN_V3_M_SETTLE_ROLE');
  const shardCids = s.shardCids ?? [];
  const remainingCount = s.remainingCount ?? s.openedCount ?? shardCids.length;
  check(remainingCount >= 1 && remainingCount <= MAX_SHARDS && shardCids.length === remainingCount, 'KASWIN_V3_REMAINING_COUNT');
  check((s.cursor ?? 0) === 0 && (s.batchCount ?? 0) === 0, 'KASWIN_V3_SETTLE_ZERO_FIELDS');
  const winnerPkHex = String(s.winnerPk ?? ZERO32).toLowerCase();
  const unlockDaa = u63(s.unlockDaa ?? 0n, 'KASWIN_V3_UNLOCK_DAA');
  if (s.decision === DECISION.PAYOUT) {
    check(BigInt(s.totalTickets) >= BigInt(MIN_DRAW_TICKETS) && winnerPkHex !== ZERO32, 'KASWIN_V3_SETTLE_PAYOUT_FIELDS');
    check(unlockDaa < DAA_LIMIT, 'KASWIN_V3_UNLOCK_DAA');
  } else if (s.decision === DECISION.REFUND) {
    check(BigInt(s.totalTickets) >= 1n && BigInt(s.totalTickets) < BigInt(MIN_DRAW_TICKETS) && remainingCount <= 2 && winnerPkHex === ZERO32 && unlockDaa === 0n, 'KASWIN_V3_SETTLE_REFUND_FIELDS');
  } else {
    throw new Error('KASWIN_V3_SETTLE_DECISION');
  }
  const header = encodeMHeader({...s, openedCount: remainingCount, cursor: 0, reserved: 0, batchCount: 0});
  return cat(header, unhex(winnerPkHex, 32), le(unlockDaa, 8), ...shardCids.map(c => unhex(String(c).toLowerCase(), 32)));
}

export function decodeManagerDispatchState(raw) {
  const h = decodeMHeader(raw);
  check(h.role === ROLE.M_SETTLE, 'KASWIN_V3_M_SETTLE_ROLE');
  check(h.cursor === 0 && h.batchCount === 0, 'KASWIN_V3_SETTLE_ZERO_FIELDS');
  const remainingCount = h.openedCount;
  check(remainingCount >= 1 && remainingCount <= MAX_SHARDS && raw.length === 154 + 32 * remainingCount, 'KASWIN_V3_M_SETTLE_LEN');
  const winnerPk = hex(raw.slice(114, 146));
  const unlockDaa = fromLe(raw.slice(146, 154));
  check(unlockDaa < DAA_LIMIT, 'KASWIN_V3_UNLOCK_DAA');
  if (h.decision === DECISION.REFUND) check(unlockDaa === 0n && winnerPk === ZERO32 && remainingCount <= 2, 'KASWIN_V3_SETTLE_REFUND_FIELDS');
  else if (h.decision === DECISION.PAYOUT) check(winnerPk !== ZERO32, 'KASWIN_V3_SETTLE_PAYOUT_FIELDS');
  else throw new Error('KASWIN_V3_SETTLE_DECISION');
  const shardCids = [];
  for (let i = 0; i < remainingCount; i++) {
    shardCids.push(hex(raw.slice(154 + 32 * i, 186 + 32 * i)));
  }
  return {...h, remainingCount, winnerPk, unlockDaa, shardCids};
}

export const encodeManagerSettleState = encodeManagerDispatchState;
export const decodeManagerSettleState = decodeManagerDispatchState;

export function decodeManagerOrFactoryState(raw) {
  check(raw instanceof Uint8Array && raw.length >= 12, 'KASWIN_V3_STATE_LEN');
  switch (raw[0]) {
    case ROLE.FACTORY: return decodeFactoryState(raw);
    case ROLE.M_OPEN: return decodeManagerOpenState(raw);
    case ROLE.M_COLLECT:
    case ROLE.M_SEALED: return decodeManagerCollectOrSealedState(raw);
    case ROLE.M_DISPATCH: return decodeManagerDispatchState(raw);
    default: throw new Error(`KASWIN_V3_UNKNOWN_MANAGER_ROLE:${raw[0]}`);
  }
}

// ---------- Batch raw summary (40*k B) ----------

export function encodeBatchRaw(entries) {
  check(Array.isArray(entries) && entries.length >= 1 && entries.length <= MAX_BATCH, 'KASWIN_V3_BATCH_RAW_LEN');
  const parts = [];
  let prev = 0n;
  for (const e of entries) {
    const cum = u63(e.cumTickets, 'KASWIN_V3_BATCH_RAW_CUM');
    check(cum > prev, 'KASWIN_V3_BATCH_RAW_MONO');
    prev = cum;
    parts.push(unhex(String(e.ledgerHash).toLowerCase(), 32), le(cum, 8));
  }
  return cat(...parts);
}

export function decodeBatchRaw(raw) {
  check(raw instanceof Uint8Array && raw.length >= 40 && raw.length % 40 === 0, 'KASWIN_V3_BATCH_RAW_LEN');
  const k = raw.length / 40;
  check(k >= 1 && k <= MAX_BATCH, 'KASWIN_V3_BATCH_RAW_K');
  const entries = [];
  for (let j = 0; j < k; j++) {
    const off = 40 * j;
    entries.push({
      ledgerHash: hex(raw.slice(off, off + 32)),
      cumTickets: fromLe(raw.slice(off + 32, off + 40)),
    });
  }
  return entries;
}

export function computeBatchMeta(entries) {
  const batchRaw = encodeBatchRaw(entries);
  const lastCum = u63(entries[entries.length - 1].cumTickets);
  return {
    batchRaw,
    batchHash: hex(blake2b256(batchRaw)),
    cumTickets: lastCum,
  };
}

// ---------- Records (36 B each) ----------

function encodeRecords(records, maxRecords = MAX_RECORDS_PER_SHARD) {
  check(Array.isArray(records) && records.length >= 1 && records.length <= maxRecords, 'KASWIN_V3_RECORDS_COUNT');
  const parts = [];
  let prev = 0;
  for (const r of records) {
    const cum = u32(r.cumTickets, 'KASWIN_V3_RECORD_CUM');
    check(cum > prev && cum <= MAX_SHARD_TICKETS, 'KASWIN_V3_RECORD_CUM');
    prev = cum;
    const pkHex = String(r.buyerPk).toLowerCase();
    check(pkHex !== ZERO32, 'KASWIN_V3_RECORD_BUYER_PK');
    parts.push(le(BigInt(cum), 4), unhex(pkHex, 32));
  }
  return cat(...parts);
}

function decodeRecords(raw, offset, count) {
  const out = [];
  let prev = 0;
  for (let i = 0; i < count; i++) {
    const off = offset + 36 * i;
    const cumTickets = Number(fromLe(raw.slice(off, off + 4)));
    const buyerPk = hex(raw.slice(off + 4, off + 36));
    check(cumTickets > prev && cumTickets <= MAX_SHARD_TICKETS && buyerPk !== ZERO32, 'KASWIN_V3_RECORD_INVALID');
    prev = cumTickets;
    out.push({cumTickets, buyerPk});
  }
  return out;
}

// ---------- S_OPEN (116 + 36*rc) ----------

export function encodeShardOpenState(s) {
  check((s.role ?? s.stage ?? ROLE.S_OPEN) === ROLE.S_OPEN, 'KASWIN_V3_S_OPEN_ROLE');
  check((s.version ?? KASWIN_V3_VERSION) === KASWIN_V3_VERSION, 'KASWIN_V3_VERSION');
  const managerCid = unhex(String(s.managerCid).toLowerCase(), 32);
  const roundId = u63(s.roundId, 'KASWIN_V3_ROUND_ID');
  const assetCid = unhex(String(s.assetCid ?? ZERO32).toLowerCase(), 32);
  const firstBuyerPk = unhex(String(s.firstBuyerPk).toLowerCase(), 32);
  const price = u63(s.price, 'KASWIN_V3_PRICE');
  const records = s.records ?? [];
  const rc = u16(s.recordCount ?? records.length, 'KASWIN_V3_RECORD_COUNT');
  check(rc >= 1 && rc <= MAX_RECORDS_PER_SHARD && records.length === rc, 'KASWIN_V3_RECORD_COUNT');
  return cat(
    Uint8Array.of(ROLE.S_OPEN, KASWIN_V3_VERSION),
    managerCid,
    le(roundId, 8),
    assetCid,
    firstBuyerPk,
    le(price, 8),
    le(BigInt(rc), 2),
    encodeRecords(records, MAX_RECORDS_PER_SHARD),
  );
}

export function decodeShardOpenState(raw) {
  check(raw instanceof Uint8Array && raw.length >= 152, 'KASWIN_V3_S_OPEN_LEN');
  check(raw[0] === ROLE.S_OPEN && raw[1] === KASWIN_V3_VERSION, 'KASWIN_V3_S_OPEN_HEADER');
  const recordCount = Number(fromLe(raw.slice(114, 116)));
  check(recordCount >= 1 && recordCount <= MAX_RECORDS_PER_SHARD && raw.length === 116 + 36 * recordCount, 'KASWIN_V3_S_OPEN_LEN');
  const records = decodeRecords(raw, 116, recordCount);
  const shardTickets = records[recordCount - 1].cumTickets;
  return {
    role: ROLE.S_OPEN,
    stage: ROLE.S_OPEN,
    version: KASWIN_V3_VERSION,
    managerCid: hex(raw.slice(2, 34)),
    roundId: fromLe(raw.slice(34, 42)),
    assetCid: hex(raw.slice(42, 74)),
    firstBuyerPk: hex(raw.slice(74, 106)),
    price: fromLe(raw.slice(106, 114)),
    recordCount,
    records,
    shardTickets,
  };
}

// ---------- S_FROZEN (120B compact rc=0 when shardTickets>=3; 152B/188B when shardTickets<=2) ----------

export function encodeShardFrozenState(s) {
  check((s.role ?? s.stage ?? ROLE.S_FROZEN) === ROLE.S_FROZEN, 'KASWIN_V3_S_FROZEN_ROLE');
  check((s.version ?? KASWIN_V3_VERSION) === KASWIN_V3_VERSION, 'KASWIN_V3_VERSION');
  const managerCid = unhex(String(s.managerCid).toLowerCase(), 32);
  const roundId = u63(s.roundId, 'KASWIN_V3_ROUND_ID');
  const assetCid = unhex(String(s.assetCid ?? ZERO32).toLowerCase(), 32);
  const firstBuyerPk = unhex(String(s.firstBuyerPk).toLowerCase(), 32);
  const price = u63(s.price, 'KASWIN_V3_PRICE');
  const prefix = cat(
    Uint8Array.of(ROLE.S_FROZEN, KASWIN_V3_VERSION),
    managerCid,
    le(roundId, 8),
    assetCid,
    firstBuyerPk,
    le(price, 8),
  );
  const rc = u16(s.recordCount ?? (Array.isArray(s.records) ? s.records.length : 0), 'KASWIN_V3_FROZEN_RC');
  if (rc === 0) {
    const tickets = u32(s.shardTickets, 'KASWIN_V3_FROZEN_TICKETS');
    check(tickets >= MIN_DRAW_TICKETS && tickets <= MAX_SHARD_TICKETS, 'KASWIN_V3_FROZEN_COMPACT_TICKETS');
    return cat(prefix, Uint8Array.of(0, 0), le(BigInt(tickets), 4));
  }
  check((rc === 1 || rc === 2) && Array.isArray(s.records) && s.records.length === rc, 'KASWIN_V3_FROZEN_MICRO_RC');
  const tickets = s.records[rc - 1].cumTickets;
  check(tickets >= 1 && tickets <= 2, 'KASWIN_V3_FROZEN_MICRO_TICKETS');
  return cat(prefix, le(BigInt(rc), 2), encodeRecords(s.records, 2));
}

export function decodeShardFrozenState(raw) {
  check(raw instanceof Uint8Array && raw.length >= 120, 'KASWIN_V3_S_FROZEN_LEN');
  check(raw[0] === ROLE.S_FROZEN && raw[1] === KASWIN_V3_VERSION, 'KASWIN_V3_S_FROZEN_HEADER');
  const recordCount = Number(fromLe(raw.slice(114, 116)));
  const base = {
    role: ROLE.S_FROZEN,
    stage: ROLE.S_FROZEN,
    version: KASWIN_V3_VERSION,
    managerCid: hex(raw.slice(2, 34)),
    roundId: fromLe(raw.slice(34, 42)),
    assetCid: hex(raw.slice(42, 74)),
    firstBuyerPk: hex(raw.slice(74, 106)),
    price: fromLe(raw.slice(106, 114)),
    recordCount,
  };
  if (recordCount === 0) {
    check(raw.length === 120, 'KASWIN_V3_S_FROZEN_COMPACT_LEN');
    const shardTickets = Number(fromLe(raw.slice(116, 120)));
    check(shardTickets >= MIN_DRAW_TICKETS && shardTickets <= MAX_SHARD_TICKETS, 'KASWIN_V3_FROZEN_COMPACT_TICKETS');
    return {...base, compact: true, records: [], shardTickets};
  }
  check((recordCount === 1 || recordCount === 2) && raw.length === 116 + 36 * recordCount, 'KASWIN_V3_S_FROZEN_MICRO_LEN');
  const records = decodeRecords(raw, 116, recordCount);
  const shardTickets = records[recordCount - 1].cumTickets;
  check(shardTickets >= 1 && shardTickets <= 2, 'KASWIN_V3_FROZEN_MICRO_TICKETS');
  return {...base, compact: false, records, shardTickets};
}

/** Deterministic S_OPEN -> S_FROZEN transition (120B compact if tickets>=3, else 152B/188B micro-shard). */
export function freezeShardOpenState(openState) {
  const shardTickets = openState.records[openState.records.length - 1].cumTickets;
  if (shardTickets >= MIN_DRAW_TICKETS) {
    return {
      role: ROLE.S_FROZEN,
      stage: ROLE.S_FROZEN,
      version: KASWIN_V3_VERSION,
      managerCid: openState.managerCid,
      roundId: openState.roundId,
      assetCid: openState.assetCid,
      firstBuyerPk: openState.firstBuyerPk,
      price: openState.price,
      recordCount: 0,
      compact: true,
      records: [],
      shardTickets,
    };
  }
  return {
    role: ROLE.S_FROZEN,
    stage: ROLE.S_FROZEN,
    version: KASWIN_V3_VERSION,
    managerCid: openState.managerCid,
    roundId: openState.roundId,
    assetCid: openState.assetCid,
    firstBuyerPk: openState.firstBuyerPk,
    price: openState.price,
    recordCount: openState.records.length,
    compact: false,
    records: openState.records,
    shardTickets,
  };
}

export function decodeShardState(raw) {
  check(raw instanceof Uint8Array && raw.length >= 120, 'KASWIN_V3_SHARD_LEN');
  switch (raw[0]) {
    case ROLE.S_OPEN: return decodeShardOpenState(raw);
    case ROLE.S_FROZEN: return decodeShardFrozenState(raw);
    default: throw new Error(`KASWIN_V3_UNKNOWN_SHARD_ROLE:${raw[0]}`);
  }
}

export function decodeAnyV3State(raw) {
  check(raw instanceof Uint8Array && raw.length >= 12, 'KASWIN_V3_STATE_LEN');
  if (raw[0] <= ROLE.M_COLLECT) return decodeManagerOrFactoryState(raw);
  return decodeShardState(raw);
}
