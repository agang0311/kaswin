/** Round state model, validation, serialization, action planner, UI projection, and dynamic batch sizing for Kaswin v3. */
import {blake2b256, cat, check, hex, unhex} from '../../core.mjs';
import {spkToAddress} from '../../wallet/address.mjs';
import {formatAssetAmount} from '../registry.mjs';
import {
  CLOSE_DAA_MAX,
  DECISION,
  DRAW_DELAY_DAA,
  KASWIN_V3_PROTOCOL_ID,
  MAX_BATCH,
  MAX_KCC20_BATCH,
  MAX_RECORDS_PER_SHARD,
  MAX_SHARDS,
  MIN_DRAW_TICKETS,
  PRICE_MAX_KAS,
  PRICE_MAX_KCC20,
  PRICE_MIN_KAS,
  PRICE_MIN_KCC20,
  REROLL_TIMEOUT_DAA,
  ROLE,
  SELF_CLAIM_WINDOW_DAA,
  ZERO32,
  isKasAssetCid,
  v3AssetDescriptor,
} from './constants.mjs';
import {decodeShardOpenState} from './codec.mjs';
import {verifyKaswinV3Redeem} from './profile.mjs';

const HASH64 = /^[0-9a-f]{64}$/;
const ROUND_KEY_TAG = new TextEncoder().encode('KASWIN_V3_ROUND_V1');
export const MAX_ACTIVE_OPEN_SHARDS = 16;

/** Canonical deterministic 64-hex round key (cid) for a Kaswin v3 round identified by (kaswinCid, roundId). */
export function v3RoundKey(kaswinCid, roundId) {
  const cid = String(kaswinCid ?? '').toLowerCase();
  check(HASH64.test(cid), 'KASWIN_V3_CID');
  const rid = BigInt(roundId);
  check(rid >= 0n && rid <= 0xffff_ffff_ffff_ffffn, 'KASWIN_V3_ROUND_ID');
  const buf = new Uint8Array(8);
  let x = rid;
  for (let i = 0; i < 8; i++) {
    buf[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return hex(blake2b256(cat(ROUND_KEY_TAG, unhex(cid, 32), buf)));
}

/** Recommend safe COLLECT_BATCH size `k` (1..MAX_BATCH) based on next shard record counts to stay well under 1M transientMass. */
export function recommendCollectBatchSize(nextShardRecordCounts, {maxTransientBytes = 220_000, managerStateBytes = 44_000} = {}) {
  if (!Array.isArray(nextShardRecordCounts) || !nextShardRecordCounts.length) return 0;
  let bytes = managerStateBytes + 12_000; // manager redeem + tail + S_FROZEN tail + tx framing
  let k = 0;
  for (const rc of nextShardRecordCounts.slice(0, MAX_BATCH)) {
    const shardBytes = 116 + 36 * Number(rc) + 2_800; // S_OPEN state + tail + witness
    if (k > 0 && bytes + shardBytes > maxTransientBytes) break;
    bytes += shardBytes;
    k++;
  }
  return Math.max(1, k);
}

/** Recommend safe settle batch size `k` (1..MAX_BATCH for KAS, 1..MAX_KCC20_BATCH=3 for KCC-20, 1..2 for refund). */
export function recommendDispatchBatchSize(remainingCount, decision = DECISION.PAYOUT, isKas = true) {
  const rem = Number(remainingCount);
  if (!Number.isInteger(rem) || rem <= 0) return 0;
  const cap = decision === DECISION.REFUND ? 2 : (isKas ? MAX_BATCH : MAX_KCC20_BATCH);
  return Math.min(rem, cap);
}

/** Derive universal UI phase & actionable transitions for a hydrated Kaswin v3 round. */
export function availableKaswinV3Actions({managerState, managerUtxoDaa = 0n, shards = [], currentDaa = 0n}) {
  const daa = BigInt(currentDaa ?? 0n);
  const actions = [];
  if (managerState) {
    if (managerState.role === ROLE.M_OPEN) {
      if (managerState.openedCount < MAX_SHARDS) {
        actions.push('OPEN_SHARD');
      }
      if (daa >= BigInt(managerState.closeDaa)) {
        actions.push(managerState.openedCount === 0 ? 'EMPTY_CLOSE' : 'START_COLLECT');
      }
    } else if (managerState.role === ROLE.M_COLLECT) {
      if (daa >= BigInt(managerState.closeDaa) && managerState.cursor < managerState.openedCount) {
        actions.push('COLLECT_BATCH');
      }
    } else if (managerState.role === ROLE.M_SEALED) {
      const d = BigInt(managerUtxoDaa ?? 0n);
      if (daa >= d + DRAW_DELAY_DAA) actions.push('DRAW');
      if (daa >= d + REROLL_TIMEOUT_DAA) actions.push('REROLL');
    } else if (managerState.role === ROLE.M_SETTLE) {
      if (managerState.remainingCount > 0) {
        if (managerState.decision === DECISION.PAYOUT) {
          actions.push('PAYOUT_SELF');
          const storedUnlock = BigInt(managerState.unlockDaa ?? 0n);
          const unlockDaa = storedUnlock > 0n ? storedUnlock : (BigInt(managerUtxoDaa ?? 0n) + SELF_CLAIM_WINDOW_DAA);
          const execMature = storedUnlock > 0n ? daa > unlockDaa : daa >= unlockDaa;
          if (BigInt(managerState.execReward ?? 0n) > 0n && unlockDaa > 0n && execMature) {
            actions.push('PAYOUT_EXECUTOR');
          }
        } else if (managerState.decision === DECISION.REFUND) {
          actions.push('CLAIM_REFUND');
        }
      }
    }
  }

  let hasOpenBuyable = false;
  for (const sh of shards) {
    const st = sh?.state;
    if (!st) continue;
    if (st.role === ROLE.S_OPEN && st.recordCount < MAX_RECORDS_PER_SHARD && (!managerState || managerState.role === ROLE.M_OPEN)) {
      hasOpenBuyable = true;
    }
  }
  if (hasOpenBuyable) actions.push('BUY');
  return actions;
}

export function kaswinV3Phase(managerState, shards = []) {
  void shards;
  if (managerState) {
    if (managerState.role === ROLE.M_OPEN) return 'OPEN';
    if (managerState.role === ROLE.M_COLLECT) return 'CLOSING';
    if (managerState.role === ROLE.M_SEALED) return 'SEALED';
    if (managerState.role === ROLE.M_SETTLE) {
      return managerState.decision === DECISION.REFUND ? 'REFUNDING' : 'SETTLING';
    }
  }
  return 'DONE';
}

export function kaswinV3Summary({kaswinCid, managerState, shards = [], net = null, assetMeta = null}) {
  const assetCid = managerState?.assetCid ?? shards[0]?.state?.assetCid ?? ZERO32;
  const asset = v3AssetDescriptor(assetCid, {
    symbol: assetMeta?.symbol ?? null,
    decimals: assetMeta?.decimals ?? null,
    net,
  });
  const totalTickets = managerState
    ? (managerState.role === ROLE.M_OPEN
      ? shards.reduce((s, sh) => s + BigInt(sh?.state?.shardTickets ?? 0), 0n)
      : BigInt(managerState.totalTickets ?? 0n))
    : shards.reduce((s, sh) => s + BigInt(sh?.state?.shardTickets ?? 0), 0n);

  return {
    protocol: KASWIN_V3_PROTOCOL_ID,
    kaswinCid,
    roundId: managerState?.roundId ?? shards[0]?.state?.roundId ?? null,
    phase: kaswinV3Phase(managerState, shards),
    asset,
    isKas: isKasAssetCid(assetCid),
    price: managerState?.price ?? shards[0]?.state?.price ?? 0n,
    execReward: managerState?.execReward ?? 0n,
    closeDaa: managerState?.closeDaa ?? null,
    openedCount: managerState?.openedCount ?? shards.length,
    totalTickets,
    winnerPk: managerState?.winnerPk && managerState.winnerPk !== ZERO32
      ? managerState.winnerPk
      : null,
    liveShardCount: shards.length,
  };
}

export function validateKaswinV3RoundSnapshot(snapshot, profile) {
  check(snapshot && typeof snapshot === 'object', 'KASWIN_V3_SNAPSHOT');
  check(typeof snapshot.kaswinCid === 'string' && HASH64.test(snapshot.kaswinCid), 'KASWIN_V3_CID');
  let mgr = null;
  if (snapshot.managerRedeem) {
    mgr = verifyKaswinV3Redeem(snapshot.managerRedeem, profile, 'manager');
  }
  const verifiedShards = [];
  for (const sh of snapshot.shards ?? []) {
    const v = verifyKaswinV3Redeem(sh.redeem, profile, 'shard');
    if (mgr && v.state.roundId !== mgr.state.roundId) throw new Error('KASWIN_V3_SHARD_ROUND_MISMATCH');
    verifiedShards.push({...sh, ...v});
  }
  return {manager: mgr, shards: verifiedShards};
}

export function kaswinV3SnapshotToText(snapshot) {
  return JSON.stringify(snapshot, (_, v) => {
    if (typeof v === 'bigint') return v.toString();
    if (v instanceof Uint8Array) return hex(v);
    return v;
  });
}

export function kaswinV3SnapshotFromText(text, profile) {
  const parsed = JSON.parse(text);
  const hydrated = {
    ...parsed,
    managerRedeem: typeof parsed.managerRedeem === 'string' ? unhex(parsed.managerRedeem) : parsed.managerRedeem ?? null,
    shards: (parsed.shards ?? []).map(s => ({
      ...s,
      redeem: typeof s.redeem === 'string' ? unhex(s.redeem) : s.redeem,
    })),
  };
  validateKaswinV3RoundSnapshot(hydrated, profile);
  return hydrated;
}

/* ============================================================================
 * ProtocolAdapter Round Record & UI Projection Helpers (Phase 3)
 * ============================================================================ */

function normPk(pk) {
  return typeof pk === 'string' && HASH64.test(pk.toLowerCase()) && pk.toLowerCase() !== ZERO32 ? pk.toLowerCase() : null;
}

export function resolveV3Asset(roundOrAssetCid, {net = null, knownAssets = null} = {}) {
  const cid = typeof roundOrAssetCid === 'string'
    ? roundOrAssetCid.toLowerCase()
    : String(roundOrAssetCid?.v3?.assetCid ?? roundOrAssetCid?.settings?.assetCid ?? ZERO32).toLowerCase();
  const meta = knownAssets && cid !== ZERO32 ? knownAssets[cid] ?? null : null;
  return v3AssetDescriptor(cid, {symbol: meta?.symbol ?? null, decimals: meta?.decimals ?? null, net});
}

export function emptyKaswinV3Round({cid, kaswinCid, roundId = 0n, settings, profileId = null} = {}) {
  check(typeof cid === 'string' && HASH64.test(cid), 'KASWIN_V3_CID');
  check(settings && typeof settings === 'object', 'KASWIN_V3_SETTINGS');
  const assetCid = String(settings.assetCid ?? ZERO32).toLowerCase();
  const isKas = isKasAssetCid(assetCid);
  const ticketPrice = BigInt(settings.ticketPrice);
  const closeDaa = BigInt(settings.closeDaa ?? settings.closeEligibleDaa ?? 0n);
  const execReward = BigInt(settings.execReward ?? 0n);
  check(ticketPrice >= (isKas ? PRICE_MIN_KAS : PRICE_MIN_KCC20) && ticketPrice <= (isKas ? PRICE_MAX_KAS : PRICE_MAX_KCC20), 'KASWIN_V3_PRICE_RANGE');
  check(closeDaa > 0n && closeDaa < CLOSE_DAA_MAX, 'KASWIN_V3_CLOSE_DAA');
  const creatorPk = String(settings.creatorPk ?? '').toLowerCase();
  check(HASH64.test(creatorPk), 'KASWIN_V3_CREATOR_PK');
  return {
    protocol: KASWIN_V3_PROTOCOL_ID,
    profileId,
    cid,
    source: 'local',
    terminal: null,
    halted: null,
    intent: null,
    manager: null,
    frozen: [],
    receipts: [],
    pending: [],
    fees: 0n,
    settings: {
      ticketPrice,
      ticketCap: MAX_SHARDS * MAX_RECORDS_PER_SHARD,
      minTickets: MIN_DRAW_TICKETS,
      closeEligibleDaa: closeDaa,
      closeDaa,
      creatorPk,
      assetCid,
      execReward,
    },
    bought: 0,
    step: 0,
    v3: {
      kaswinCid: kaswinCid ? String(kaswinCid).toLowerCase() : null,
      roundId: BigInt(roundId),
      assetCid,
      role: ROLE.M_OPEN,
      price: ticketPrice,
      execReward,
      closeDaa,
      openedCount: 0,
      cursor: 0,
      remainingCount: 0,
      totalTickets: 0,
      decision: DECISION.UNDECIDED,
      creatorPk,
      winnerPk: null,
      shardCids: [],
      batchMeta: [],
      collectTxs: [],
      nodeVerified: false,
      shards: [],
    },
  };
}

export function validateKaswinV3Round(round, profile, {profileId = null} = {}) {
  check(round && typeof round === 'object', 'KASWIN_V3_ROUND');
  check(typeof round.cid === 'string' && HASH64.test(round.cid), 'KASWIN_V3_CID');
  if (profileId && round.profileId) check(round.profileId === profileId, 'KASWIN_V3_PROFILE_MISMATCH');
  check(round.settings && typeof round.settings === 'object', 'KASWIN_V3_SETTINGS');
  const assetCid = String(round.v3?.assetCid ?? round.settings?.assetCid ?? ZERO32).toLowerCase();
  const isKas = isKasAssetCid(assetCid);
  const price = BigInt(round.settings.ticketPrice);
  const closeDaa = BigInt(round.settings.closeDaa ?? round.settings.closeEligibleDaa ?? round.v3?.closeDaa ?? 0n);
  check(price >= (isKas ? PRICE_MIN_KAS : PRICE_MIN_KCC20) && price <= (isKas ? PRICE_MAX_KAS : PRICE_MAX_KCC20), 'KASWIN_V3_PRICE_RANGE');
  check(closeDaa > 0n && closeDaa < CLOSE_DAA_MAX, 'KASWIN_V3_CLOSE_DAA');

  let mgr = null;
  if (round.manager && (round.manager.redeem || round.manager.redeemScript)) {
    const raw = round.manager.redeemScript ?? round.manager.redeem;
    mgr = verifyKaswinV3Redeem(typeof raw === 'string' ? unhex(raw) : raw, profile, 'manager');
  }
  const shards = Array.isArray(round.v3?.shards) ? round.v3.shards : [];
  for (const sh of shards) {
    if (sh?.redeem) {
      verifyKaswinV3Redeem(typeof sh.redeem === 'string' ? unhex(sh.redeem) : sh.redeem, profile, 'shard');
    }
  }
  return {manager: mgr};
}

function serializeV3Value(v) {
  if (typeof v === 'bigint') return {__v3_bigint: v.toString()};
  if (v instanceof Uint8Array) return {__v3_hex: hex(v)};
  if (Array.isArray(v)) return v.map(serializeV3Value);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = serializeV3Value(val);
    return out;
  }
  return v;
}

function deserializeV3Value(v) {
  if (Array.isArray(v)) return v.map(deserializeV3Value);
  if (v && typeof v === 'object') {
    if (typeof v.__v3_bigint === 'string') return BigInt(v.__v3_bigint);
    if (typeof v.__v3_hex === 'string') return unhex(v.__v3_hex);
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = deserializeV3Value(val);
    return out;
  }
  return v;
}

export function kaswinV3RoundToText(round) {
  return JSON.stringify({schema: 'KASWIN_V3_ROUND_TEXT_1', round: serializeV3Value(round)});
}

export function kaswinV3RoundFromText(text, profile, {profileId = null} = {}) {
  const parsed = JSON.parse(text);
  const raw = parsed?.schema === 'KASWIN_V3_ROUND_TEXT_1' ? deserializeV3Value(parsed.round) : deserializeV3Value(parsed);
  validateKaswinV3Round(raw, profile, {profileId});
  return raw;
}

export function describeKaswinV3Round(round, currentDaa = null) {
  const v = round?.v3 ?? {};
  const role = v.role ?? (round?.manager ? ROLE.M_OPEN : null);
  const shardsList = Array.isArray(v.shards) ? v.shards : [];
  const mod = round?.terminal
    ? null
    : (role === ROLE.M_OPEN || role === ROLE.M_COLLECT)
      ? 'sales'
      : role === ROLE.M_SEALED
        ? 'sealed'
        : role === ROLE.M_SETTLE
          ? (v.decision === DECISION.REFUND ? 'refund' : (v.decision === DECISION.PAYOUT ? 'win' : 'sales'))
          : 'sales';
  const ticketPrice = BigInt(v.price ?? round?.settings?.ticketPrice ?? PRICE_MIN_KAS);
  const closeEligibleDaa = BigInt(v.closeDaa ?? round?.settings?.closeEligibleDaa ?? round?.settings?.closeDaa ?? 0n);
  const tickets = Number(v.totalTickets ?? round?.bought ?? 0);
  const opened = Number(v.openedCount ?? shardsList.length ?? 0);
  const cursor = role === ROLE.M_SETTLE
    ? Math.max(0, opened - Number(v.remainingCount ?? 0))
    : Number(v.cursor ?? 0);
  const winnerKey = normPk(v.winnerPk ?? round?.winnerPk ?? null);
  return {
    module: mod,
    ticketPrice,
    ticketCap: MAX_SHARDS * MAX_RECORDS_PER_SHARD,
    minTickets: MIN_DRAW_TICKETS,
    closeEligibleDaa,
    tickets,
    shards: opened,
    localRecords: 0,
    owner: v.creatorPk ?? round?.settings?.creatorPk ?? null,
    winnerKey,
    payCursor: cursor,
    refundShard: cursor,
    currentDaa,
  };
}

export function kaswinV3ShardCatalog(round, walletKey = null) {
  const rawShards = round?.v3?.shards ?? [];
  const isRefundRound = round?.terminal === 'REFUNDED' || round?.v3?.decision === DECISION.REFUND;
  // Recover per-shard S_OPEN records from verified collectBatches (compact S_FROZEN omits inline records on-chain).
  const batchRecordsByIndex = [];
  const rawBatches = Array.isArray(round?.v3?.collectBatches) ? round.v3.collectBatches : [];
  if (rawBatches.length > 0) {
    const sortedBatches = [...rawBatches].sort((a, b) => Number(a?.batchIndex ?? 0) - Number(b?.batchIndex ?? 0));
    for (const b of sortedBatches) {
      const states = Array.isArray(b?.sOpenStatesHex) ? b.sOpenStatesHex : (Array.isArray(b?.sOpenStates) ? b.sOpenStates : []);
      for (const raw of states) {
        try {
          const bytes = raw instanceof Uint8Array ? raw : (typeof raw === 'string' && raw.length >= 304 ? unhex(raw) : null);
          const st = bytes ? decodeShardOpenState(bytes) : null;
          batchRecordsByIndex.push(Array.isArray(st?.records) && st.records.length > 0 ? st.records : null);
        } catch {
          batchRecordsByIndex.push(null);
        }
      }
    }
  }
  let startTicket = 1;
  return rawShards.map((s, idx) => {
    let prev = 0;
    let mineCount = 0;
    let refundedRecords = 0;
    const tickets = Number(s.tickets ?? s.shardTickets ?? 0);
    const batchRecs = Array.isArray(batchRecordsByIndex[idx]) && batchRecordsByIndex[idx].length > 0
      && (tickets === 0 || Number(batchRecordsByIndex[idx][batchRecordsByIndex[idx].length - 1]?.cumTickets ?? 0) === tickets)
      ? batchRecordsByIndex[idx]
      : null;
    const rawRecs = Array.isArray(s.records) && s.records.length > 0
      ? s.records
      : (Array.isArray(s.frozenRecords) && s.frozenRecords.length > 0 ? s.frozenRecords : batchRecs);
    const records = Array.isArray(rawRecs)
      ? rawRecs.map((rec, ri) => {
          const c = Number(rec.cumTickets) - prev;
          const st = startTicket + prev;
          prev = Number(rec.cumTickets);
          const mine = !!walletKey && rec.buyerPk === walletKey;
          if (mine) mineCount += c;
          const refunded = !!s.terminal && isRefundRound ? true : !!((s.claimedMask ?? 0) & (1 << ri));
          if (refunded) refundedRecords++;
          return {
            index: ri,
            startTicket: st,
            endTicket: st + c - 1,
            count: c,
            key: rec.buyerPk,
            mine,
            refunded,
          };
        })
      : null;
    const endTicket = startTicket + Math.max(0, tickets) - 1;
    startTicket += Math.max(0, tickets);
    const status = s.terminal
      ? (isRefundRound ? 'refunded' : 'settled')
      : (isRefundRound && s.role === ROLE.S_FROZEN)
        ? 'refunding'
        : s.role === ROLE.S_FROZEN
          ? 'frozen'
          : 'active';
    return {
      index: idx,
      kind: s.role === ROLE.S_OPEN ? 'active' : 'frozen',
      status,
      startTicket: tickets > 0 ? endTicket - tickets + 1 : startTicket,
      endTicket,
      tickets,
      recordCount: Number(s.recordCount ?? (records ? records.length : 0)),
      records,
      hash: s.shardCid,
      refundedRecords,
      mineCount,
    };
  });
}

export function kaswinV3UiActions(round, currentDaa = null) {
  const f = describeKaswinV3Round(round, currentDaa);
  const v = round?.v3 ?? {};
  const role = v.role ?? (round?.manager ? ROLE.M_OPEN : null);
  const opened = Number(v.openedCount ?? 0);
  const cursor = Number(v.cursor ?? 0);
  const remaining = Number(v.remainingCount ?? 0);
  const closeDaa = f.closeEligibleDaa;
  const mgr = round?.manager ?? null;
  const daa = currentDaa != null ? BigInt(currentDaa) : null;
  const daaReached = daa != null && closeDaa > 0n && daa >= closeDaa;
  const openShards = (v.shards ?? []).filter(s => !s.terminal && s.role === ROLE.S_OPEN && Number(s.recordCount ?? 0) < MAX_RECORDS_PER_SHARD);
  if (round?.terminal || round?.halted || !mgr) {
    return {
      BUY: {ok: false, reason: '当前不可购买'},
      CLOSE: {ok: false, reason: '当前不可封盘'},
      DRAW: {ok: false, reason: '当前不可开奖'},
      TIMEOUT: {ok: false, reason: '不适用'},
      PAY_OLD: {ok: false, reason: '不适用'},
      PAY_SELF: {ok: false, reason: '不适用'},
      REFUND_OLD: {ok: false, reason: '不适用'},
      REFUND_SELF: {ok: false, reason: '不适用'},
    };
  }
  const canBuy = role === ROLE.M_OPEN && (opened < MAX_SHARDS || openShards.length > 0);
  const canClose = (role === ROLE.M_OPEN && daaReached) || (role === ROLE.M_COLLECT && cursor < opened);
  return {
    BUY: canBuy
      ? {ok: true, maxQuantity: MAX_SHARDS * MAX_RECORDS_PER_SHARD}
      : {ok: false, reason: role === ROLE.M_COLLECT ? '已进入封盘汇总阶段' : '当前不可购买'},
    CLOSE: canClose
      ? {ok: true}
      : {ok: false, reason: closeDaa > 0n && daa != null && daa < closeDaa ? `尚未到可封盘 DAA，还差 ${(closeDaa - daa).toString()}` : '尚未满足封盘条件'},
    DRAW: role === ROLE.M_SEALED && daa != null && daa >= BigInt(mgr.utxoDaa ?? 0n) + DRAW_DELAY_DAA
      ? {ok: true}
      : {ok: false, reason: '封盘满 100 DAA 后可开奖'},
    TIMEOUT: role === ROLE.M_SEALED && daa != null && daa >= BigInt(mgr.utxoDaa ?? 0n) + REROLL_TIMEOUT_DAA
      ? {ok: true}
      : {ok: false, reason: '封盘逾 12 小时未开奖可重掷'},
    PAY_OLD: {ok: false, reason: '不适用'},
    PAY_SELF: {ok: false, reason: '不适用'},
    REFUND_OLD: {ok: false, reason: '不适用'},
    REFUND_SELF: {ok: false, reason: '不适用'},
  };
}

export function kaswinV3InteractiveModel(round, {isWinner = false, currentDaa = null, net = null, knownAssets = null} = {}) {
  const v = round?.v3;
  if (!v) return null;
  const asset = resolveV3Asset(v.assetCid, {net, knownAssets});
  const isKas = asset.kind === 'KAS';
  const depositKas = isKas ? '2' : '4';
  const shards = Array.isArray(v.shards) ? v.shards : [];
  const openShards = shards.filter(sh => !sh.terminal && sh.role === ROLE.S_OPEN && Number(sh.recordCount ?? 0) < MAX_RECORDS_PER_SHARD);
  const openedTotal = Number(v.openedCount ?? 0);
  const buyShardSelector = v.role === ROLE.M_OPEN
    ? {
        canOpenNew: openShards.length < MAX_ACTIVE_OPEN_SHARDS && openedTotal < MAX_SHARDS,
        activeOpenCount: openShards.length,
        maxActiveOpen: MAX_ACTIVE_OPEN_SHARDS,
        depositKas,
        options: openShards.map(sh => ({
          shardId: sh.shardCid,
          tickets: Number(sh.tickets ?? sh.shardTickets ?? 0),
          recordCount: Number(sh.recordCount ?? 0),
          maxRecords: MAX_RECORDS_PER_SHARD,
        })),
      }
    : null;
  const price = BigInt(v.price ?? round?.settings?.ticketPrice ?? PRICE_MIN_KAS);
  const execReward = BigInt(v.execReward ?? 0n);
  const daa = currentDaa != null ? BigInt(currentDaa) : null;
  const liveFrozen = shards.filter(s => !s.terminal && s.role === ROLE.S_FROZEN);
  const remaining = Number(v.remainingCount ?? liveFrozen.length ?? 0);
  let shardSettlement = null;
  if (!round?.terminal && round?.manager && v.role === ROLE.M_SETTLE && remaining > 0) {
    const byCid = new Map(liveFrozen.map(s => [s.shardCid, s]));
    const orderedIds = Array.isArray(v.shardCids) && v.shardCids.length > 0
      ? v.shardCids.filter(c => byCid.has(c))
      : liveFrozen.map(s => s.shardCid);
    const ordered = orderedIds.map(c => byCid.get(c)).filter(Boolean);
    const headBatch = ordered.slice(0, isKas ? MAX_BATCH : MAX_KCC20_BATCH);
    const headCid = headBatch[0]?.shardCid ?? (Array.isArray(v.shardCids) ? v.shardCids[0] : null);
    if (headCid) {
      if (v.decision === DECISION.REFUND) {
        const allClaims = [];
        let totalRefTk = 0;
        for (const s of ordered) {
          const recs = Array.isArray(s.records) && s.records.length > 0 ? s.records : (Array.isArray(s.frozenRecords) ? s.frozenRecords : []);
          recs.forEach((rec, idx) => {
            const prev = idx === 0 ? 0 : recs[idx - 1].cumTickets;
            const qty = rec.cumTickets - prev;
            totalRefTk += qty;
            allClaims.push({buyerKey: rec.buyerPk, tickets: qty});
          });
        }
        const totalTk = totalRefTk > 0 ? totalRefTk : Number(v.totalTickets ?? 1);
        shardSettlement = {
          mode: 'refund',
          depositKas,
          execRewardFormatted: formatAssetAmount(0n, asset),
          groups: [{
            shardId: headCid,
            mode: 'refund',
            claims: [{
              recordIndex: 0,
              buyerKey: allClaims[0]?.buyerKey ?? v.creatorPk ?? ZERO32,
              tickets: totalTk,
              amount: BigInt(totalTk) * price,
              claimed: false,
              op: {action: 'CLAIM_REFUND', shardCid: headCid, recIdx: 0},
            }],
          }],
        };
      } else if (v.decision === DECISION.PAYOUT) {
        const batchCount = Math.max(1, headBatch.length);
        const batchTickets = headBatch.reduce((sum, s) => sum + Number(s.tickets ?? s.shardTickets ?? 0), 0);
        const batchPrize = batchTickets > 0 ? BigInt(batchTickets) * price : BigInt(Number(v.totalTickets ?? 0)) * price;
        const batchExecRew = execReward * BigInt(batchCount);
        const storedUnlock = BigInt(v.unlockDaa ?? 0n);
        const mgrDaa = BigInt(round.manager.utxoDaa ?? round.manager.daa ?? 0n);
        const unlockDaa = storedUnlock > 0n ? storedUnlock : (mgrDaa > 0n ? mgrDaa + SELF_CLAIM_WINDOW_DAA : 0n);
        const effectiveUnlockDaa = storedUnlock > 0n ? unlockDaa + 1n : unlockDaa;
        const hasExecWindow = execReward > 0n && batchPrize > batchExecRew;
        const execMature = hasExecWindow && daa != null && unlockDaa > 0n && daa >= effectiveUnlockDaa;
        const execWaitDaa = hasExecWindow && daa != null && unlockDaa > 0n && daa < effectiveUnlockDaa
          ? (effectiveUnlockDaa - daa)
          : 0n;
        shardSettlement = {
          mode: 'payout',
          depositKas,
          execRewardFormatted: formatAssetAmount(batchExecRew, asset),
          groups: [{
            shardId: headCid,
            mode: 'payout',
            amount: batchPrize,
            execWaitDaa: !isWinner ? execWaitDaa : 0n,
            selfPayoutOp: isWinner ? {action: 'PAYOUT_SELF', shardCid: headCid} : null,
            execPayoutOp: !isWinner && execMature ? {action: 'PAYOUT_EXECUTOR', shardCid: headCid} : null,
          }],
        };
      }
    }
  }
  let closeFlow = null;
  if (!round?.terminal && round?.manager) {
    if (v.role === ROLE.M_OPEN) {
      if (openedTotal === 0) {
        closeFlow = {stage: 'empty_close', openedShards: 0, collectedShards: 0, nextBatchShards: 0, totalSteps: 1, currentStep: 1};
      } else {
        const collectBatches = Math.max(1, Math.ceil(openedTotal / MAX_BATCH));
        closeFlow = {
          stage: 'start_collect',
          openedShards: openedTotal,
          collectedShards: 0,
          nextBatchShards: Math.min(openedTotal, MAX_BATCH),
          totalSteps: 1 + collectBatches,
          currentStep: 1,
        };
      }
    } else if (v.role === ROLE.M_COLLECT) {
      const collected = Math.min(openedTotal, Math.max(0, Number(v.cursor ?? 0)));
      const remain = Math.max(0, openedTotal - collected);
      if (remain > 0) {
        const doneBatches = Number(v.batchCount ?? (collected > 0 ? Math.ceil(collected / MAX_BATCH) : 0));
        const remBatches = Math.max(1, Math.ceil(remain / MAX_BATCH));
        closeFlow = {
          stage: 'collect_batch',
          openedShards: openedTotal,
          collectedShards: collected,
          nextBatchShards: Math.min(remain, MAX_BATCH),
          totalSteps: 1 + doneBatches + remBatches,
          currentStep: 1 + doneBatches + 1,
        };
      }
    }
  }
  return {buyShardSelector, shardSettlement, closeFlow};
}

export function kaswinV3RoundSummary(round, {profile, net = null, knownAssets = null, currentDaa = 0n} = {}) {
  const v = round?.v3 ?? {};
  const asset = resolveV3Asset(v.assetCid, {net, knownAssets});
  const shards = Array.isArray(v.shards) ? v.shards : [];
  const liveShards = shards.filter(s => s && !s.terminal);
  const settledShards = shards.filter(s => s && s.terminal).length;
  const role = v.role ?? null;
  const openedCount = Number(v.openedCount ?? shards.length ?? 0);
  const cursor = Number(v.cursor ?? 0);
  const remainingCount = Number(v.remainingCount ?? 0);
  const totalTickets = Number(v.totalTickets ?? round?.bought ?? 0);
  const daa = BigInt(currentDaa ?? 0n);
  const closeDaa = BigInt(v.closeDaa ?? round?.settings?.closeDaa ?? 0n);

  let phase = 'OPEN';
  let subPhase = 'm_open';
  let settlementProgress = null;
  if (round?.terminal) {
    phase = 'DONE';
    subPhase = round.terminal;
  } else if (role === ROLE.M_OPEN) {
    if (closeDaa > 0n && daa >= closeDaa) {
      phase = 'CLOSING';
      subPhase = 'm_open_closing';
      settlementProgress = {done: 0, total: Math.max(1, openedCount), labelKey: 'COLLECT'};
    } else {
      phase = 'OPEN';
      subPhase = 'm_open';
    }
  } else if (role === ROLE.M_COLLECT) {
    phase = 'CLOSING';
    subPhase = 'm_collect';
    settlementProgress = {done: cursor, total: Math.max(1, openedCount), labelKey: 'COLLECT'};
  } else if (role === ROLE.M_SEALED) {
    phase = 'SEALED';
    subPhase = 'm_sealed';
  } else if (role === ROLE.M_SETTLE) {
    const isRef = v.decision === DECISION.REFUND;
    phase = isRef ? 'REFUNDING' : 'SETTLING';
    subPhase = isRef ? 'm_settle_refund' : 'm_settle_payout';
    const total = Math.max(openedCount, settledShards + remainingCount);
    const done = Math.max(settledShards, total - remainingCount);
    settlementProgress = {done, total: Math.max(1, total), labelKey: isRef ? 'REFUND' : 'PAYOUT'};
  }

  return {
    protocolId: KASWIN_V3_PROTOCOL_ID,
    profileId: round?.profileId ?? profile?.id,
    roundId: round?.cid,
    asset,
    phase,
    subPhase,
    terminal: round?.terminal ?? null,
    ticketsSold: totalTickets,
    ticketCap: MAX_SHARDS * MAX_RECORDS_PER_SHARD,
    ticketPrice: BigInt(v.price ?? round?.settings?.ticketPrice ?? 0n),
    settlementProgress,
    protocolData: {
      kaswinCid: v.kaswinCid ?? null,
      roundId: v.roundId != null ? String(v.roundId) : null,
      assetCid: v.assetCid ?? ZERO32,
      role,
      openedCount,
      cursor,
      remainingCount,
      maxBatch: MAX_BATCH,
      minDrawTickets: MIN_DRAW_TICKETS,
      closeDaa: String(closeDaa),
      creatorPk: v.creatorPk ?? round?.settings?.creatorPk ?? null,
      winnerPk: normPk(v.winnerPk ?? null),
      execReward: String(v.execReward ?? 0n),
    },
  };
}

export function kaswinV3WatchTargets(round, prefix = 'kaspatest') {
  if (!round || round.terminal || round.halted) return null;
  const addresses = [];
  const tipKeys = [];
  const add = (spk, op) => {
    if (!spk?.script) return;
    try {
      const addr = spkToAddress(spk, prefix);
      if (!addresses.includes(addr)) addresses.push(addr);
      if (op?.transactionId) tipKeys.push(`${op.transactionId}:${op.index}`);
    } catch {}
  };
  if (round.manager?.spk) add(round.manager.spk, round.manager.outpoint);
  for (const sh of (round.v3?.shards ?? [])) {
    if (sh && !sh.terminal && sh.spk) add(sh.spk, sh.outpoint);
    if (addresses.length >= 256) break;
  }
  if (!addresses.length) return null;
  const mode = round.intent?.action === 'GENESIS' && !round.v3?.nodeVerified ? 'genesis' : 'manager';
  return {mode, addresses, tipKeys};
}
