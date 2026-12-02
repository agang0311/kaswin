/** Frozen protocol constants for Kaswin v3 unified raffle protocol (11-template DAG, Tier A).
 * Values match docs/V3-UNIFIED-SPEC.md, contracts/kaswin-v3/templates/common.sil.inc, and
 * contracts/kaswin-v3/artifacts/template-pins.json. */
export const KASWIN_V3_PROTOCOL_ID = 'kaswin-v3';
export const KASWIN_V3_VERSION = 0x03;

export const ZERO32 = '00'.repeat(32);

export const KCC20_EXT_TEMPLATE_HASH = '734850b0af0aeef49f009167bf9ddd238fd8c5cdbe214234f97181ac6f5cc498';
export const KCC20_PREFIX_HEX = '6b209703112ee6e3555107cd168858992b77d3b74f655205b2b463b1f9ec2ec73cf7';
export const KCC20_SUFFIX_LEN = 3885;

export const FACTORY_SLOTS = 4;
export const FACTORY_STRIDE = 4;
export const FACTORY_DEPOSIT = 400_000_000n;
export const MANAGER_DEPOSIT = 400_000_000n;
export const SHARD_KAS_DEPOSIT = 200_000_000n;
export const SHARD_LEDGER_DEPOSIT = 200_000_000n;
export const SHARD_VAULT_DEPOSIT = 200_000_000n;
export const SHARD_KCC20_TOTAL_DEPOSIT = 400_000_000n;
export const COLLECT_BASE_RESERVE = 8_000_000n;
export const COLLECT_PER_BUY_RESERVE = 20_000n;
export const WINNER_CARRIER_MIN = 150_000_000n;
export const KCC20_CHANGE_CARRIER = 100_000_000n;

export const VALUE_LIMIT = 9_000_000_000_000_000n;
export const TOKEN_AMOUNT_LIMIT = 1_000_000_000_000_000_000n;
export const DAA_LIMIT = 500_000_000_000n;

export const PRICE_MIN_KAS = 100_000_000n;
export const PRICE_MIN_KCC20 = 1n;
export const PRICE_MAX_KAS = (VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE - COLLECT_PER_BUY_RESERVE) / 2n;
export const PRICE_MAX_KCC20 = TOKEN_AMOUNT_LIMIT / 2n;

export const MAX_SHARDS = 1024;
export const MAX_RECORDS_PER_SHARD = 1024;
export const MAX_SHARD_TICKETS = 2_147_483_647;
export const MAX_BATCH = 8;
export const MAX_KCC20_BATCH = 3;
export const MIN_DRAW_TICKETS = 3;
export const MAX_DURATION_DAA = 315_360_000n;
export const DRAW_DELAY_DAA = 100n;
export const REROLL_TIMEOUT_DAA = 432_000n;
export const SELF_CLAIM_WINDOW_DAA = 432_000n;
export const CLOSE_DAA_MAX = DAA_LIMIT - REROLL_TIMEOUT_DAA;
export const FEE_CAP = 50_000_000n;
export const MAX_STATE_BYTES = 73_842;

export const ROLE = Object.freeze({
  FACTORY: 0x00,
  M_OPEN: 0x01,
  M_SEALED: 0x02,
  M_DISPATCH: 0x03,
  M_SETTLE: 0x03,
  M_COLLECT: 0x04,
  S_OPEN: 0x11,
  S_FROZEN: 0x12,
});

export const DECISION = Object.freeze({
  UNDECIDED: 0x00,
  PAYOUT: 0x01,
  REFUND: 0x02,
});

export const KCC20_OWNER_SCHEME = Object.freeze({
  P2PK_SCHNORR: 0x00,
  OWNER_COVENANT_ID: 0x04,
});

export const KASWIN_V3_TEMPLATE_ORDER = Object.freeze([
  's_frozen',
  'm_settle_kas',
  'm_settle_kcc20',
  's_open_kas',
  's_open_kcc20',
  'm_sealed',
  'm_collect_kas',
  'm_collect_kcc20',
  'm_open_kas',
  'm_open_kcc20',
  'factory',
]);

export const FROZEN_V3_TEMPLATE_HASHES = Object.freeze({
  s_frozen: 'f9f8c36011b645851556b0c0bc0600706b32335b648f0df2484de23671408770',
  m_settle_kas: '4817b29b6931c378d761147cba62a8507609776b9f0debe7c315885632f966a4',
  m_settle_kcc20: 'a4089b5105ceab5e062f6eee08285cf16c16c7ccad2313d0b2bdf760b91e3edc',
  s_open_kas: '47006a1776ce64fe2d199711d8398c550f7bb7919ad297183e5cbf34667e3bad',
  s_open_kcc20: 'fc7adef380aae03024a64b9859a9b82986c9e8cf9cb9fc0cdbc93fdcf0ce333f',
  m_sealed: '4a458aea4cfc558056757f782372920567aa9da61d0d30b5f96a3df4665e1dcd',
  m_collect_kas: '6cb79711cd66af24264eac77f475bf32f0272de58b4f972b4d0f80080cc976d3',
  m_collect_kcc20: 'a9fc3f6336347210d6ecf703739dae6e5fda4fb1abea13315ac628c164d13e1a',
  m_open_kas: 'adfa379c782eefede796489b389ec963764a42ecdc674d8fa4a769de48fd1650',
  m_open_kcc20: '46e6c730a72dd0dd887be5c20f7566e3c5ddc25beb7685f6f0ccf4d127b88458',
  factory: '5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c',
});

export function isKasAssetCid(assetCid) {
  return !assetCid || String(assetCid).toLowerCase() === ZERO32;
}

/** Collect incentive reserve held inside S_OPEN for a shard with `recordCount` records (1..1024). */
export function collectReserveForRecords(recordCount) {
  const rc = Number(recordCount);
  if (!Number.isInteger(rc) || rc < 1 || rc > MAX_RECORDS_PER_SHARD) {
    throw new Error(`KASWIN_V3_RECORD_COUNT:${recordCount}`);
  }
  return COLLECT_BASE_RESERVE + BigInt(rc - 1) * COLLECT_PER_BUY_RESERVE;
}

export function v3AssetDescriptor(assetCid = ZERO32, {symbol = null, decimals = null, net = null} = {}) {
  const cid = String(assetCid ?? ZERO32).toLowerCase();
  if (cid === ZERO32) {
    return Object.freeze({kind: 'KAS', symbol: symbol ?? net?.unit ?? 'KAS', decimals: 8, tokenCovenantId: null});
  }
  return Object.freeze({
    kind: 'KCC20',
    symbol: symbol ?? `KCC20-${cid.slice(0, 6)}`,
    decimals: Number.isInteger(decimals) ? decimals : 6,
    tokenCovenantId: cid,
  });
}
