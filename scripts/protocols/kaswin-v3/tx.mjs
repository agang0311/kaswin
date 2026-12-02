/** Transaction and SilverScript 1.0.1 witness builders for Kaswin v3 (11-template unified M_SETTLE DAG).
 * All transactions use tx.version = 1 and mirror contracts/kaswin-v3/templates/*.sil.in byte-for-byte. */
import {
  blake2b256,
  cat,
  check,
  covenantId,
  hex,
  le,
  massOf,
  p2pk,
  p2sh,
  pushBytes,
  pushInt,
  referenceTxId,
  ResourceLimit,
  same,
  unhex,
} from '../../core.mjs';
import {schnorrSighash} from '../../wallet/sighash.mjs';
import {
  CLOSE_DAA_MAX,
  COLLECT_BASE_RESERVE,
  COLLECT_PER_BUY_RESERVE,
  DECISION,
  DRAW_DELAY_DAA,
  FACTORY_DEPOSIT,
  FACTORY_SLOTS,
  FACTORY_STRIDE,
  FEE_CAP,
  KASWIN_V3_VERSION,
  KCC20_CHANGE_CARRIER,
  KCC20_OWNER_SCHEME,
  MANAGER_DEPOSIT,
  MAX_BATCH,
  MAX_KCC20_BATCH,
  MAX_DURATION_DAA,
  MAX_RECORDS_PER_SHARD,
  MAX_SHARDS,
  MAX_SHARD_TICKETS,
  MIN_DRAW_TICKETS,
  PRICE_MAX_KAS,
  PRICE_MAX_KCC20,
  PRICE_MIN_KAS,
  PRICE_MIN_KCC20,
  REROLL_TIMEOUT_DAA,
  ROLE,
  SELF_CLAIM_WINDOW_DAA,
  SHARD_KAS_DEPOSIT,
  SHARD_KCC20_TOTAL_DEPOSIT,
  SHARD_LEDGER_DEPOSIT,
  SHARD_VAULT_DEPOSIT,
  TOKEN_AMOUNT_LIMIT,
  VALUE_LIMIT,
  WINNER_CARRIER_MIN,
  ZERO32,
  collectReserveForRecords,
  isKasAssetCid,
} from './constants.mjs';
import {
  buildKcc20Witness,
  computeBatchMeta,
  decodeFactoryState,
  decodeManagerCollectOrSealedState,
  decodeManagerSettleState,
  decodeManagerOpenState,
  decodeShardFrozenState,
  decodeShardOpenState,
  encodeShardOpenState,
  freezeShardOpenState,
  kcc20RedeemAndSpk,
} from './codec.mjs';
import {redeemForState, scriptPubKeyForState} from './profile.mjs';

const SUBNETWORK_NATIVE = '00'.repeat(20);
const FUNDING_INPUT_BUDGET = 10;
const KCC20_INPUT_BUDGET = 28;
const MAX_KCC20_INPUTS = 3;
const DUST_CHANGE_MIN = 2_500_000n; // 0.025 KAS avoids KIP-0009 storageMass spikes
const STEP_DOWN_CODES = new Set([
  'FEE_CAP',
  'KASWIN_V3_FEE_CAP',
  'COMPUTE_MASS_LIMIT',
  'TRANSIENT_MASS_LIMIT',
  'STORAGE_MASS_LIMIT',
  'KASWIN_V3_TOKEN_LIMIT',
  'KASWIN_V3_VALUE_LIMIT',
  'KASWIN_V3_EXEC_REWARD_DISABLED',
]);

// Compute budgets calibrated from real kaswin-rolling-vm (kaspa-txscript 2.1.0) v3 benchmarks.
const factoryBudget = () => 30;
const openShardManagerBudget = openedCount => Math.ceil(36 + 0.35 * openedCount);
const buyShardBudget = rc => Math.ceil(22 + 0.16 * rc);
const emptyCloseBudget = () => 30;
const startCollectBudget = openedCount => Math.ceil(35 + 0.12 * openedCount);
const collectShardBudget = rc => Math.ceil(12 + 0.12 * rc);
const collectManagerBudget = (openedCount, batchCount, k, totalBatchRc) =>
  Math.ceil(55 + 0.15 * openedCount + 0.15 * batchCount + 10 * k + 0.12 * totalBatchRc);
const drawManagerBudget = (openedCount, batchCount, k, shardRc) =>
  Math.ceil(65 + 0.15 * openedCount + 0.15 * batchCount + 2 * k + 0.12 * shardRc);
const rerollManagerBudget = (openedCount, batchCount) =>
  Math.ceil(35 + 0.12 * openedCount + 0.12 * batchCount);
const settleManagerBudget = (remainingCount, k, isKcc20 = false) =>
  Math.ceil((isKcc20 ? 75 : 50) + 0.15 * remainingCount + (isKcc20 ? 24 : 12) * k);
const settleShardBudget = () => 10;

function isResourceStepDownError(e) {
  return e instanceof ResourceLimit || STEP_DOWN_CODES.has(e?.code) || STEP_DOWN_CODES.has(e?.message);
}

/** Step batch size down from items.length..1 ONLY on resource/fee-cap limits. */
export function prepareBatchWithStepDown(items, buildForSlice) {
  check(Array.isArray(items) && items.length >= 1, 'KASWIN_V3_EMPTY_BATCH');
  let lastErr = null;
  for (let k = items.length; k >= 1; k--) {
    try {
      return {...buildForSlice(items.slice(0, k)), batchSize: k};
    } catch (e) {
      if (!isResourceStepDownError(e)) throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}

function normFundingUtxo(u, fallbackSpk) {
  const daa = BigInt(u.utxoDaa ?? u.daa ?? u.daaScore ?? 0n);
  return {
    ...u,
    outpoint: u.outpoint,
    value: BigInt(u.value),
    spk: u.spk ?? fallbackSpk,
    daa,
    utxoDaa: daa,
    covenantId: null,
  };
}

function normCovenantUtxo(u, {defaultValue, redeem, covenantId: cid}) {
  const daa = BigInt(u.utxoDaa ?? u.daa ?? u.daaScore ?? 0n);
  const rawRedeem = typeof redeem === 'string' ? unhex(redeem) : redeem;
  return {
    ...u,
    outpoint: u.outpoint,
    value: BigInt(u.value ?? defaultValue),
    spk: u.spk ?? p2sh(hex(blake2b256(rawRedeem))),
    daa,
    utxoDaa: daa,
    covenantId: u.covenantId ?? cid ?? null,
  };
}

function normKcc20Utxo(u, assetCid) {
  const daa = BigInt(u.utxoDaa ?? u.daa ?? u.daaScore ?? 0n);
  const rawRedeem = u.redeem ? (typeof u.redeem === 'string' ? unhex(u.redeem) : u.redeem) : null;
  return {
    ...u,
    outpoint: u.outpoint,
    value: BigInt(u.value ?? SHARD_VAULT_DEPOSIT),
    spk: u.spk ?? (rawRedeem ? p2sh(hex(blake2b256(rawRedeem))) : p2sh(ZERO32)),
    daa,
    utxoDaa: daa,
    covenantId: u.covenantId ?? assetCid,
  };
}

export function makeTx({inputs, outputs, lockTime = 0n, payload = '', storageMass = 0n}) {
  return {
    version: 1,
    inputs,
    outputs,
    lockTime,
    subnetworkId: SUBNETWORK_NATIVE,
    gas: 0n,
    payload,
    storageMass,
  };
}

export function buildWitnessBytes(args, frameName, redeemBytes, profile) {
  const frame = profile.frames[frameName];
  check(frame, `KASWIN_V3_FRAME:${frameName}`);
  const encodedArgs = args.map(v => (typeof v === 'bigint' ? pushInt(v) : pushBytes(v)));
  return cat(
    ...encodedArgs,
    pushBytes(unhex(frame.dispatchTag, 4)),
    pushBytes(redeemBytes),
  );
}

export function buildWitness(args, frameName, redeemBytes, profile) {
  return hex(buildWitnessBytes(args, frameName, redeemBytes, profile));
}

/** Compute exact byte offset of argument `argIndex` payload inside a SilverScript witness. */
function findArgPayloadSpan(args, argIndex) {
  let off = 0;
  for (let i = 0; i < argIndex; i++) {
    off += (typeof args[i] === 'bigint' ? pushInt(args[i]) : pushBytes(args[i])).length;
  }
  const target = args[argIndex];
  check(target instanceof Uint8Array, 'KASWIN_V3_ARG_NOT_BYTES');
  const pushed = pushBytes(target);
  const hdrLen = pushed.length - target.length;
  return {tailOff: off + hdrLen, tailLen: target.length};
}

function finalizeDraft(transaction, inputUtxos, authorizedInputIndices, minFee, rawScriptInputs = [], {checkFeeCap = true} = {}) {
  const utxos = inputUtxos.map(u => ({value: u.value, spk: u.spk}));
  const inSum = inputUtxos.reduce((s, u) => s + BigInt(u.value), 0n);
  const outSum = transaction.outputs.reduce((s, o) => s + BigInt(o.value), 0n);
  const actualFee = inSum - outSum;
  check(actualFee >= minFee && actualFee > 0n, 'KASWIN_V3_INSUFFICIENT_FEE');
  if (checkFeeCap) check(actualFee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  const scriptInputs = rawScriptInputs.map(si => {
    const ownerKey = si.ownerKey ?? si.ownerPk;
    const prebuiltSignatureScript = si.prebuiltSignatureScript ?? transaction.inputs[si.inputIndex]?.signatureScript ?? '';
    const signatureOffsets = Array.isArray(si.signatureOffsets)
      ? si.signatureOffsets
      : (Number.isInteger(si.sigOffset) ? [si.sigOffset] : []);
    check(Number.isInteger(si.inputIndex) && si.inputIndex >= 0 && si.inputIndex < transaction.inputs.length, 'KASWIN_V3_SCRIPT_INPUT_INDEX');
    check(typeof ownerKey === 'string' && /^[0-9a-f]{64}$/.test(ownerKey), 'KASWIN_V3_SCRIPT_INPUT_OWNER');
    check(
      typeof prebuiltSignatureScript === 'string'
      && prebuiltSignatureScript.length > 0
      && prebuiltSignatureScript === transaction.inputs[si.inputIndex].signatureScript,
      'KASWIN_V3_SCRIPT_INPUT_WITNESS',
    );
    check(signatureOffsets.length >= 1 && signatureOffsets.every(o => Number.isInteger(o) && o >= 0), 'KASWIN_V3_SCRIPT_INPUT_OFFSETS');
    return {
      inputIndex: si.inputIndex,
      prebuiltSignatureScript,
      signatureOffsets,
      ownerKey,
      signType: si.signType ?? 1,
      expectedSighash: hex(schnorrSighash(transaction, utxos, si.inputIndex)),
    };
  });
  const draft = {
    transaction,
    inputUtxos,
    authorizedInputIndices,
    fee: actualFee,
    ...(scriptInputs.length ? {scriptInputs} : {}),
  };
  const mass = massOf(draft);
  transaction.storageMass = mass.storageMass;
  return {
    draft,
    transaction,
    inputUtxos,
    authorizedInputIndices,
    scriptInputs,
    fee: actualFee,
    mass,
    txid: referenceTxId(transaction),
  };
}

function addKasFundingAndChange({
  fundingUtxos,
  neededSompi,
  changeSpk,
  baseInputs,
  baseInputUtxos = [],
  baseOutputs,
  fee,
  maxInputs = 9,
  allowZeroFunding = false,
}) {
  const inputs = [...baseInputs];
  const inputUtxos = [...baseInputUtxos];
  const authorizedInputIndices = [];
  const outputs = [...baseOutputs];
  let funded = 0n;

  for (const u of fundingUtxos ?? []) {
    const curChange = funded - neededSompi - fee;
    if ((allowZeroFunding || authorizedInputIndices.length >= 1) && funded >= neededSompi + fee && (curChange === 0n || curChange >= DUST_CHANGE_MIN)) break;
    if (inputs.length >= maxInputs) break;
    check(!u.covenantId, 'KASWIN_V3_FUNDING_COVENANT_UTXO');
    const idx = inputs.length;
    inputs.push({
      previousOutpoint: u.outpoint,
      signatureScript: '',
      sequence: 0n,
      computeBudget: FUNDING_INPUT_BUDGET,
    });
    inputUtxos.push(normFundingUtxo(u, changeSpk));
    authorizedInputIndices.push(idx);
    funded += BigInt(u.value);
  }
  if (!allowZeroFunding) check(authorizedInputIndices.length >= 1, 'KASWIN_V3_NO_FUNDING');
  check(funded >= neededSompi + fee, 'KASWIN_V3_INSUFFICIENT_KAS');

  const change = funded - neededSompi - fee;
  if (change >= DUST_CHANGE_MIN) {
    check(changeSpk, 'KASWIN_V3_CHANGE_SPK');
    outputs.push({value: change, scriptPublicKey: changeSpk, covenant: null});
  } else if (change > 0n && fee + change > FEE_CAP) {
    check(changeSpk, 'KASWIN_V3_CHANGE_SPK');
    outputs.push({value: change, scriptPublicKey: changeSpk, covenant: null});
  }
  return {inputs, inputUtxos, authorizedInputIndices, outputs};
}

function u16Le(n) { return le(BigInt(n), 2); }
function u32Le(n) { return le(BigInt(n), 4); }

// ============================================================================
// 1. FACTORY_GENESIS (one-time deployment creating 4 parallel FACTORY slots)
// ============================================================================

export function buildFactoryGenesisTx({fundingUtxos, changeSpk, fee = 20_000n, profile}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  check(Array.isArray(fundingUtxos) && fundingUtxos.length >= 1, 'KASWIN_V3_NO_FUNDING');
  const authOutpoint = fundingUtxos[0].outpoint;
  const slots = [];
  const genesisEntries = [];
  for (let i = 0; i < FACTORY_SLOTS; i++) {
    const st = {role: ROLE.FACTORY, version: KASWIN_V3_VERSION, nextRoundId: BigInt(i), stride: FACTORY_STRIDE};
    const redeem = redeemForState(st, profile);
    const spk = p2sh(hex(blake2b256(redeem)));
    slots.push({slotIndex: i, state: st, redeem, spk});
    genesisEntries.push({index: i, value: FACTORY_DEPOSIT, spk});
  }
  const kaswinCid = covenantId(authOutpoint, genesisEntries);
  const baseOutputs = slots.map(s => ({
    value: FACTORY_DEPOSIT,
    scriptPublicKey: s.spk,
    covenant: {covenantId: kaswinCid, authorizingInput: 0},
  }));
  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: FACTORY_DEPOSIT * BigInt(FACTORY_SLOTS),
    changeSpk,
    baseInputs: [],
    baseInputUtxos: [],
    baseOutputs,
    fee,
    maxInputs: 8,
  });
  const tx = makeTx({inputs, outputs});
  const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee, [], {checkFeeCap: false});
  return {
    ...built,
    kaswinCid,
    slots: slots.map(s => ({
      ...s,
      outpoint: {transactionId: built.txid, index: s.slotIndex},
      value: FACTORY_DEPOSIT,
      covenantId: kaswinCid,
    })),
  };
}

// ============================================================================
// 2. CREATE_ROUND (FACTORY -> FACTORY' + M_OPEN_KAS or M_OPEN_KCC20)
// ============================================================================

export function buildCreateRoundTx({
  factoryUtxo,
  factoryRedeem,
  kaswinCid,
  assetCid = ZERO32,
  creatorPk,
  price,
  execReward = 0n,
  closeDaa,
  nowDaa,
  fundingUtxos,
  changeSpk,
  fee = 20_000n,
  profile,
}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  const fRedeem = typeof factoryRedeem === 'string' ? unhex(factoryRedeem) : factoryRedeem;
  const fState = decodeFactoryState(
    // Verify factory redeem matches factory frame
    (() => {
      const fTail = profile.frames.factory.tail;
      check(fRedeem.length === 1 + 1 + 12 + fTail.length && same(fRedeem.slice(14), fTail), 'KASWIN_V3_FACTORY_REDEEM');
      return fRedeem.slice(2, 14);
    })(),
  );
  const assetHex = String(assetCid || ZERO32).toLowerCase();
  const isKas = isKasAssetCid(assetHex);
  const p = BigInt(price);
  const er = BigInt(execReward);
  const cDaa = BigInt(closeDaa);
  const nDaa = BigInt(nowDaa);
  check(nDaa > 0n && nDaa < CLOSE_DAA_MAX, 'KASWIN_V3_NOW_DAA');
  check(cDaa > nDaa && cDaa <= nDaa + MAX_DURATION_DAA && cDaa < CLOSE_DAA_MAX, 'KASWIN_V3_CLOSE_DAA');
  if (isKas) {
    check(p >= PRICE_MIN_KAS && p <= PRICE_MAX_KAS, 'KASWIN_V3_PRICE_KAS');
    check(er >= 0n && er <= VALUE_LIMIT, 'KASWIN_V3_EXEC_REWARD');
  } else {
    check(assetHex !== kaswinCid, 'KASWIN_V3_ASSET_EQ_KASWIN');
    check(p >= PRICE_MIN_KCC20 && p <= PRICE_MAX_KCC20, 'KASWIN_V3_PRICE_KCC20');
    check(er >= 0n && er <= TOKEN_AMOUNT_LIMIT, 'KASWIN_V3_EXEC_REWARD');
  }

  const nextFactoryState = {
    role: ROLE.FACTORY,
    version: KASWIN_V3_VERSION,
    nextRoundId: fState.nextRoundId + BigInt(fState.stride),
    stride: fState.stride,
  };
  const nextFactoryRedeem = redeemForState(nextFactoryState, profile);
  const nextFactorySpk = p2sh(hex(blake2b256(nextFactoryRedeem)));

  const mgrFrameName = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const mgrTail = profile.frames[mgrFrameName].tail;
  const initMgrState = {
    role: ROLE.M_OPEN,
    version: KASWIN_V3_VERSION,
    roundId: fState.nextRoundId,
    assetCid: assetHex,
    creatorPk: String(creatorPk).toLowerCase(),
    price: p,
    execReward: er,
    closeDaa: cDaa,
    openedCount: 0,
    cursor: 0,
    totalTickets: 0n,
    decision: DECISION.UNDECIDED,
    reserved: 0,
    batchCount: 0,
    shardCids: [],
  };
  const initMgrRedeem = redeemForState(initMgrState, profile);
  const initMgrSpk = p2sh(hex(blake2b256(initMgrRedeem)));

  const sig0 = buildWitness(
    [
      unhex(assetHex, 32),
      unhex(initMgrState.creatorPk, 32),
      p,
      er,
      cDaa,
      nDaa,
      BigInt(profile.frames.factory.tail.length),
      mgrTail,
    ],
    'factory',
    fRedeem,
    profile,
  );
  const baseInputs = [{
    previousOutpoint: factoryUtxo.outpoint,
    signatureScript: sig0,
    sequence: 0n,
    computeBudget: factoryBudget(),
  }];
  const baseInputUtxos = [normCovenantUtxo(factoryUtxo, {defaultValue: FACTORY_DEPOSIT, redeem: fRedeem, covenantId: kaswinCid})];
  const baseOutputs = [
    {value: FACTORY_DEPOSIT, scriptPublicKey: nextFactorySpk, covenant: {covenantId: kaswinCid, authorizingInput: 0}},
    {value: MANAGER_DEPOSIT, scriptPublicKey: initMgrSpk, covenant: {covenantId: kaswinCid, authorizingInput: 0}},
  ];
  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: MANAGER_DEPOSIT,
    changeSpk,
    baseInputs,
    baseInputUtxos,
    baseOutputs,
    fee,
    maxInputs: 9,
  });
  const tx = makeTx({inputs, outputs, lockTime: nDaa});
  const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
  return {
    ...built,
    roundId: initMgrState.roundId,
    nextFactoryState,
    nextFactoryRedeem,
    nextFactorySpk,
    initMgrState,
    initMgrRedeem,
    initMgrSpk,
  };
}

// ============================================================================
// 3. OPEN_SHARD_KAS & OPEN_SHARD_KCC20 (first buy + 0.08 KAS collect reserve)
// ============================================================================

export function buildOpenShardTx({
  managerUtxo,
  managerRedeem,
  kaswinCid,
  qty,
  buyerPk,
  fundingUtxos,
  buyerKcc20Utxos = [],
  changeSpk,
  kcc20Suffix = null,
  fee = 100_000n,
  profile,
}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  const mRedeem = typeof managerRedeem === 'string' ? unhex(managerRedeem) : managerRedeem;
  const mState = decodeManagerOpenState(extractStateBytesFromRedeem(mRedeem, profile));
  check(mState.openedCount < MAX_SHARDS, 'KASWIN_V3_MAX_SHARDS');
  const q = Number(qty);
  check(Number.isInteger(q) && q >= 1 && q <= MAX_SHARD_TICKETS, 'KASWIN_V3_QTY');
  const bPk = String(buyerPk).toLowerCase();
  check(bPk !== ZERO32, 'KASWIN_V3_BUYER_PK');
  check(Array.isArray(fundingUtxos) && fundingUtxos.length >= 1, 'KASWIN_V3_NO_FUNDING');

  const isKas = isKasAssetCid(mState.assetCid);
  const mgrFrameName = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const shardFrameName = isKas ? 's_open_kas' : 's_open_kcc20';
  const shardTail = profile.frames[shardFrameName].tail;

  const initShardState = {
    role: ROLE.S_OPEN,
    stage: ROLE.S_OPEN,
    version: KASWIN_V3_VERSION,
    managerCid: kaswinCid,
    roundId: mState.roundId,
    assetCid: mState.assetCid,
    firstBuyerPk: bPk,
    price: mState.price,
    recordCount: 1,
    records: [{cumTickets: q, buyerPk: bPk}],
    shardTickets: q,
  };
  const initShardRedeem = redeemForState(initShardState, profile);
  const initShardSpk = p2sh(hex(blake2b256(initShardRedeem)));

  const shardOutVal = isKas
    ? SHARD_KAS_DEPOSIT + COLLECT_BASE_RESERVE + BigInt(q) * mState.price
    : SHARD_LEDGER_DEPOSIT + COLLECT_BASE_RESERVE;
  if (isKas) {
    check(mState.price <= (VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE) / BigInt(q), 'KASWIN_V3_VALUE_LIMIT');
  } else {
    check(mState.price <= TOKEN_AMOUNT_LIMIT / BigInt(q), 'KASWIN_V3_TOKEN_LIMIT');
  }

  // Input 1 is always the shard genesis authorizing input (checkShardGenesis1).
  const genesisAuthInput = fundingUtxos[0];
  check(!genesisAuthInput.covenantId, 'KASWIN_V3_GENESIS_AUTH_COVENANT');
  const shardCid = covenantId(genesisAuthInput.outpoint, [{index: 1, value: shardOutVal, spk: initShardSpk}]);

  const nextMgrState = {
    ...mState,
    openedCount: mState.openedCount + 1,
    shardCids: [...mState.shardCids, shardCid],
  };
  const nextMgrRedeem = redeemForState(nextMgrState, profile);
  const nextMgrSpk = p2sh(hex(blake2b256(nextMgrRedeem)));

  const data = cat(u32Le(q), unhex(bPk, 32));
  const sig0 = buildWitness(
    [1n, BigInt(profile.frames[mgrFrameName].tail.length), shardTail, data],
    mgrFrameName,
    mRedeem,
    profile,
  );

  if (isKas) {
    const baseInputs = [{
      previousOutpoint: managerUtxo.outpoint,
      signatureScript: sig0,
      sequence: 0n,
      computeBudget: openShardManagerBudget(mState.openedCount),
    }];
    const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
    const baseOutputs = [
      {value: MANAGER_DEPOSIT, scriptPublicKey: nextMgrSpk, covenant: {covenantId: kaswinCid, authorizingInput: 0}},
      {value: shardOutVal, scriptPublicKey: initShardSpk, covenant: {covenantId: shardCid, authorizingInput: 1}},
    ];
    const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
      fundingUtxos,
      neededSompi: shardOutVal,
      changeSpk,
      baseInputs,
      baseInputUtxos,
      baseOutputs,
      fee,
      maxInputs: 9,
    });
    const tx = makeTx({inputs, outputs});
    const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
    return {
      ...built,
      shardCid,
      nextMgrState,
      nextMgrRedeem,
      initShardState,
      initShardRedeem,
      initShardSpk,
      shardOutVal,
    };
  }

  // KCC-20 path: input 0 = manager, input 1 = buyer ordinary KAS (genesis auth), inputs 2.. = buyer KCC-20 + optional extra KAS.
  check(kcc20Suffix instanceof Uint8Array, 'KASWIN_V3_KCC20_SUFFIX');
  check(Array.isArray(buyerKcc20Utxos) && buyerKcc20Utxos.length >= 1 && buyerKcc20Utxos.length <= MAX_KCC20_INPUTS, 'KASWIN_V3_KCC20_INPUTS');
  const cost = BigInt(q) * mState.price;
  const kccInSum = buyerKcc20Utxos.reduce((s, u) => s + BigInt(u.amount), 0n);
  check(kccInSum >= cost, 'KASWIN_V3_INSUFFICIENT_KCC20');
  const kccChangeAmt = kccInSum - cost;

  const vaultState = {amount: cost, owner: shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID};
  const {redeem: vaultRedeem, scriptPubKey: vaultSpk} = kcc20RedeemAndSpk(vaultState, kcc20Suffix);
  const kccNextStates = [vaultState];
  const baseOutputs = [
    {value: MANAGER_DEPOSIT, scriptPublicKey: nextMgrSpk, covenant: {covenantId: kaswinCid, authorizingInput: 0}},
    {value: shardOutVal, scriptPublicKey: initShardSpk, covenant: {covenantId: shardCid, authorizingInput: 1}},
    {value: SHARD_VAULT_DEPOSIT, scriptPublicKey: vaultSpk, covenant: {covenantId: mState.assetCid, authorizingInput: 2}},
  ];
  let kccChangeCarrier = 0n;
  let kccChangeRedeem = null;
  if (kccChangeAmt > 0n) {
    const chState = {amount: kccChangeAmt, owner: bPk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR};
    const {redeem: chRedeem, scriptPubKey: chSpk} = kcc20RedeemAndSpk(chState, kcc20Suffix);
    kccNextStates.push(chState);
    kccChangeCarrier = KCC20_CHANGE_CARRIER;
    kccChangeRedeem = chRedeem;
    baseOutputs.push({value: kccChangeCarrier, scriptPublicKey: chSpk, covenant: {covenantId: mState.assetCid, authorizingInput: 2}});
  }

  // Input 0 (manager), Input 1 (genesis auth KAS), Inputs 2..2+m-1 (buyer KCC-20)
  const inputs = [
    {previousOutpoint: managerUtxo.outpoint, signatureScript: sig0, sequence: 0n, computeBudget: openShardManagerBudget(mState.openedCount)},
    {previousOutpoint: genesisAuthInput.outpoint, signatureScript: '', sequence: 0n, computeBudget: FUNDING_INPUT_BUDGET},
  ];
  const inputUtxos = [
    normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid}),
    normFundingUtxo(genesisAuthInput, changeSpk),
  ];
  const authorizedInputIndices = [1];
  const rawScriptInputs = [];
  let kccCarrierIn = 0n;

  for (let idx = 0; idx < buyerKcc20Utxos.length; idx++) {
    const ku = buyerKcc20Utxos[idx];
    const inIndex = inputs.length;
    const w = buildKcc20Witness({
      nextStates: idx === 0 ? kccNextStates : [],
      redeemBytes: ku.redeem,
      leader: idx === 0,
      ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR,
      sig65: ku.sig65 ?? null,
    });
    inputs.push({previousOutpoint: ku.outpoint, signatureScript: w.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET});
    inputUtxos.push(normKcc20Utxo(ku, mState.assetCid));
    kccCarrierIn += BigInt(ku.value);
    if (!ku.sig65 && w.sigOffset !== null) {
      rawScriptInputs.push({
        inputIndex: inIndex,
        prebuiltSignatureScript: w.scriptHex,
        signatureOffsets: [w.sigOffset],
        ownerKey: bPk,
        signType: 1,
      });
    }
  }

  // Add remaining ordinary KAS funding if genesisAuthInput + kccCarrierIn is insufficient.
  const kasNeededTotal = shardOutVal + SHARD_VAULT_DEPOSIT + kccChangeCarrier;
  let kasProvided = BigInt(genesisAuthInput.value) + kccCarrierIn;
  for (let fi = 1; fi < fundingUtxos.length; fi++) {
    const curChange = kasProvided - kasNeededTotal - fee;
    if (kasProvided >= kasNeededTotal + fee && (curChange === 0n || curChange >= DUST_CHANGE_MIN)) break;
    if (inputs.length >= 8) break;
    const fu = fundingUtxos[fi];
    check(!fu.covenantId, 'KASWIN_V3_FUNDING_COVENANT_UTXO');
    const inIndex = inputs.length;
    inputs.push({previousOutpoint: fu.outpoint, signatureScript: '', sequence: 0n, computeBudget: FUNDING_INPUT_BUDGET});
    inputUtxos.push(normFundingUtxo(fu, changeSpk));
    authorizedInputIndices.push(inIndex);
    kasProvided += BigInt(fu.value);
  }
  check(kasProvided >= kasNeededTotal + fee, 'KASWIN_V3_INSUFFICIENT_KAS');
  const kasChange = kasProvided - kasNeededTotal - fee;
  const outputs = [...baseOutputs];
  if (kasChange >= DUST_CHANGE_MIN || (kasChange > 0n && fee + kasChange > FEE_CAP)) {
    check(changeSpk, 'KASWIN_V3_CHANGE_SPK');
    outputs.push({value: kasChange, scriptPublicKey: changeSpk, covenant: null});
  }

  const tx = makeTx({inputs, outputs});
  const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee, rawScriptInputs);
  return {
    ...built,
    shardCid,
    nextMgrState,
    nextMgrRedeem,
    initShardState,
    initShardRedeem,
    initShardSpk,
    vaultRedeem,
    vaultSpk,
    kccChangeRedeem,
    shardOutVal,
  };
}

// ============================================================================
// 4. BUY_KAS & BUY_KCC20 (parallel shard purchase + 0.0002 KAS collect reserve)
// ============================================================================

export function buildBuyTx({
  shardUtxo,
  shardRedeem,
  shardCid,
  qty,
  buyerPk,
  fundingUtxos,
  vaultUtxo = null,
  vaultRedeem = null,
  buyerKcc20Utxos = [],
  changeSpk,
  kcc20Suffix = null,
  fee = 100_000n,
  profile,
}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  const sRedeem = typeof shardRedeem === 'string' ? unhex(shardRedeem) : shardRedeem;
  const sState = decodeShardOpenState(extractStateBytesFromRedeem(sRedeem, profile));
  check(sState.recordCount < MAX_RECORDS_PER_SHARD, 'KASWIN_V3_SHARD_FULL');
  const q = Number(qty);
  check(Number.isInteger(q) && q >= 1 && q <= MAX_SHARD_TICKETS - sState.shardTickets, 'KASWIN_V3_QTY');
  const bPk = String(buyerPk).toLowerCase();
  check(bPk !== ZERO32, 'KASWIN_V3_BUYER_PK');

  const isKas = isKasAssetCid(sState.assetCid);
  const shardFrameName = isKas ? 's_open_kas' : 's_open_kcc20';
  const newTickets = sState.shardTickets + q;
  const oldReserve = collectReserveForRecords(sState.recordCount);
  const nextReserve = collectReserveForRecords(sState.recordCount + 1);
  if (isKas) {
    check(sState.price <= (VALUE_LIMIT - SHARD_KAS_DEPOSIT - nextReserve) / BigInt(newTickets), 'KASWIN_V3_VALUE_LIMIT');
  } else {
    check(sState.price <= TOKEN_AMOUNT_LIMIT / BigInt(newTickets), 'KASWIN_V3_TOKEN_LIMIT');
  }

  const nextShardState = {
    ...sState,
    recordCount: sState.recordCount + 1,
    records: [...sState.records, {cumTickets: newTickets, buyerPk: bPk}],
    shardTickets: newTickets,
  };
  const nextShardRedeem = redeemForState(nextShardState, profile);
  const nextShardSpk = p2sh(hex(blake2b256(nextShardRedeem)));

  const sig0 = buildWitness(
    [1n, BigInt(q), unhex(bPk, 32), BigInt(profile.frames[shardFrameName].tail.length), 0n, 0n],
    shardFrameName,
    sRedeem,
    profile,
  );

  if (isKas) {
    const oldVal = SHARD_KAS_DEPOSIT + oldReserve + BigInt(sState.shardTickets) * sState.price;
    const newVal = SHARD_KAS_DEPOSIT + nextReserve + BigInt(newTickets) * sState.price;
    const baseInputs = [{
      previousOutpoint: shardUtxo.outpoint,
      signatureScript: sig0,
      sequence: 0n,
      computeBudget: buyShardBudget(sState.recordCount),
    }];
    const baseInputUtxos = [normCovenantUtxo(shardUtxo, {defaultValue: oldVal, redeem: sRedeem, covenantId: shardCid})];
    const baseOutputs = [{
      value: newVal,
      scriptPublicKey: nextShardSpk,
      covenant: {covenantId: shardCid, authorizingInput: 0},
    }];
    const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
      fundingUtxos,
      neededSompi: newVal - oldVal,
      changeSpk,
      baseInputs,
      baseInputUtxos,
      baseOutputs,
      fee,
      maxInputs: 9,
    });
    const tx = makeTx({inputs, outputs});
    const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
    return {...built, nextShardState, nextShardRedeem, nextShardSpk, shardOutVal: newVal};
  }

  // KCC-20 path: input 0 = S_OPEN_KCC20, input 1 = shard vault (leader), inputs 2.. = buyer KCC-20 (delegate) + KAS.
  check(vaultUtxo && vaultRedeem && kcc20Suffix instanceof Uint8Array, 'KASWIN_V3_KCC20_VAULT');
  check(Array.isArray(buyerKcc20Utxos) && buyerKcc20Utxos.length >= 1 && buyerKcc20Utxos.length <= MAX_KCC20_INPUTS - 1, 'KASWIN_V3_KCC20_INPUTS');
  const oldVaultAmt = BigInt(sState.shardTickets) * sState.price;
  const newVaultAmt = BigInt(newTickets) * sState.price;
  const cost = newVaultAmt - oldVaultAmt;
  const kccInSum = buyerKcc20Utxos.reduce((s, u) => s + BigInt(u.amount), 0n);
  check(kccInSum >= cost, 'KASWIN_V3_INSUFFICIENT_KCC20');
  const kccChangeAmt = kccInSum - cost;

  const newVaultState = {amount: newVaultAmt, owner: shardCid, ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID};
  const {redeem: newVaultRedeem, scriptPubKey: newVaultSpk} = kcc20RedeemAndSpk(newVaultState, kcc20Suffix);
  const kccNextStates = [newVaultState];
  const oldLedgerVal = SHARD_LEDGER_DEPOSIT + oldReserve;
  const newLedgerVal = SHARD_LEDGER_DEPOSIT + nextReserve;

  const baseOutputs = [
    {value: newLedgerVal, scriptPublicKey: nextShardSpk, covenant: {covenantId: shardCid, authorizingInput: 0}},
    {value: SHARD_VAULT_DEPOSIT, scriptPublicKey: newVaultSpk, covenant: {covenantId: sState.assetCid, authorizingInput: 1}},
  ];
  let kccChangeCarrier = 0n;
  let kccChangeRedeem = null;
  if (kccChangeAmt > 0n) {
    const chState = {amount: kccChangeAmt, owner: bPk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR};
    const {redeem: chRedeem, scriptPubKey: chSpk} = kcc20RedeemAndSpk(chState, kcc20Suffix);
    kccNextStates.push(chState);
    kccChangeCarrier = KCC20_CHANGE_CARRIER;
    kccChangeRedeem = chRedeem;
    baseOutputs.push({value: kccChangeCarrier, scriptPublicKey: chSpk, covenant: {covenantId: sState.assetCid, authorizingInput: 1}});
  }

  const vaultWitness = buildKcc20Witness({
    nextStates: kccNextStates,
    redeemBytes: vaultRedeem,
    leader: true,
    ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID,
  });

  const baseInputs = [
    {previousOutpoint: shardUtxo.outpoint, signatureScript: sig0, sequence: 0n, computeBudget: buyShardBudget(sState.recordCount)},
    {previousOutpoint: vaultUtxo.outpoint, signatureScript: vaultWitness.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET},
  ];
  const baseInputUtxos = [
    normCovenantUtxo(shardUtxo, {defaultValue: oldLedgerVal, redeem: sRedeem, covenantId: shardCid}),
    normKcc20Utxo({...vaultUtxo, redeem: vaultRedeem}, sState.assetCid),
  ];
  const rawScriptInputs = [];
  let kccCarrierIn = 0n;

  for (const ku of buyerKcc20Utxos) {
    const inIndex = baseInputs.length;
    const w = buildKcc20Witness({
      nextStates: [],
      redeemBytes: ku.redeem,
      leader: false,
      ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR,
      sig65: ku.sig65 ?? null,
    });
    baseInputs.push({previousOutpoint: ku.outpoint, signatureScript: w.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET});
    baseInputUtxos.push(normKcc20Utxo(ku, sState.assetCid));
    kccCarrierIn += BigInt(ku.value);
    if (!ku.sig65 && w.sigOffset !== null) {
      rawScriptInputs.push({
        inputIndex: inIndex,
        prebuiltSignatureScript: w.scriptHex,
        signatureOffsets: [w.sigOffset],
        ownerKey: bPk,
        signType: 1,
      });
    }
  }

  const netKasNeeded = COLLECT_PER_BUY_RESERVE + kccChangeCarrier - kccCarrierIn;
  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: netKasNeeded,
    changeSpk,
    baseInputs,
    baseInputUtxos,
    baseOutputs,
    fee,
    maxInputs: 8,
    allowZeroFunding: netKasNeeded + fee <= 0n,
  });
  const tx = makeTx({inputs, outputs});
  const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee, rawScriptInputs);
  return {...built, nextShardState, nextShardRedeem, nextShardSpk, newVaultRedeem, newVaultSpk, kccChangeRedeem, shardOutVal: newLedgerVal};
}

// ============================================================================
// 5. EMPTY_CLOSE (0-ticket round settlement after closeDaa)
// ============================================================================

export function buildEmptyCloseTx({managerUtxo, managerRedeem, kaswinCid, fundingUtxos, changeSpk, fee = 15_000n, profile}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  const mRedeem = typeof managerRedeem === 'string' ? unhex(managerRedeem) : managerRedeem;
  const mState = decodeManagerOpenState(extractStateBytesFromRedeem(mRedeem, profile));
  check(mState.openedCount === 0, 'KASWIN_V3_NOT_EMPTY');
  const isKas = isKasAssetCid(mState.assetCid);
  const mgrFrameName = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const sig0 = buildWitness([2n, 0n, new Uint8Array(0), new Uint8Array(0)], mgrFrameName, mRedeem, profile);

  const baseInputs = [{
    previousOutpoint: managerUtxo.outpoint,
    signatureScript: sig0,
    sequence: 0n,
    computeBudget: emptyCloseBudget(),
  }];
  const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
  const baseOutputs = [{value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(mState.creatorPk), covenant: null}];
  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: 0n,
    changeSpk,
    baseInputs,
    baseInputUtxos,
    baseOutputs,
    fee,
    maxInputs: isKas ? 9 : 8,
  });
  const tx = makeTx({inputs, outputs, lockTime: mState.closeDaa});
  return finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
}

// ============================================================================
// 6. START_COLLECT (M_OPEN_* -> M_COLLECT_* after closeDaa when openedCount > 0)
// ============================================================================

export function buildStartCollectTx({managerUtxo, managerRedeem, kaswinCid, fundingUtxos, changeSpk, fee = 100_000n, profile}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  const mRedeem = typeof managerRedeem === 'string' ? unhex(managerRedeem) : managerRedeem;
  const mState = decodeManagerOpenState(extractStateBytesFromRedeem(mRedeem, profile));
  check(mState.openedCount > 0, 'KASWIN_V3_EMPTY_ROUND');
  const isKas = isKasAssetCid(mState.assetCid);
  const openFrameName = isKas ? 'm_open_kas' : 'm_open_kcc20';
  const collectFrameName = isKas ? 'm_collect_kas' : 'm_collect_kcc20';
  const collectTail = profile.frames[collectFrameName].tail;

  const nextMgrState = {
    ...mState,
    role: ROLE.M_COLLECT,
    cursor: 0,
    totalTickets: 0n,
    decision: DECISION.UNDECIDED,
    batchCount: 0,
    batchMeta: [],
  };
  const nextMgrRedeem = redeemForState(nextMgrState, profile);
  const nextMgrSpk = p2sh(hex(blake2b256(nextMgrRedeem)));

  const sig0 = buildWitness([3n, 0n, collectTail, new Uint8Array(0)], openFrameName, mRedeem, profile);
  const baseInputs = [{
    previousOutpoint: managerUtxo.outpoint,
    signatureScript: sig0,
    sequence: 0n,
    computeBudget: startCollectBudget(mState.openedCount),
  }];
  const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
  const baseOutputs = [{
    value: MANAGER_DEPOSIT,
    scriptPublicKey: nextMgrSpk,
    covenant: {covenantId: kaswinCid, authorizingInput: 0},
  }];
  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: 0n,
    changeSpk,
    baseInputs,
    baseInputUtxos,
    baseOutputs,
    fee,
    maxInputs: isKas ? 9 : 8,
  });
  const tx = makeTx({inputs, outputs, lockTime: mState.closeDaa});
  const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
  return {...built, nextMgrState, nextMgrRedeem, nextMgrSpk};
}

// ============================================================================
// 7. COLLECT_BATCH (M_COLLECT_* + k S_OPEN_* -> immediate collect reserve release)
// ============================================================================

export function buildCollectBatchTx({
  managerUtxo,
  managerRedeem,
  kaswinCid,
  shards,
  fundingUtxos = [],
  changeSpk = null,
  fee = 200_000n,
  allowZeroFunding = null,
  profile,
}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  const mRedeem = typeof managerRedeem === 'string' ? unhex(managerRedeem) : managerRedeem;
  const mState = decodeManagerCollectOrSealedState(extractStateBytesFromRedeem(mRedeem, profile));
  check(mState.role === ROLE.M_COLLECT, 'KASWIN_V3_NOT_M_COLLECT');
  const k = shards.length;
  check(k >= 1 && k <= MAX_BATCH && mState.cursor + k <= mState.openedCount, 'KASWIN_V3_COLLECT_K');

  const isKas = isKasAssetCid(mState.assetCid);
  const collectFrameName = isKas ? 'm_collect_kas' : 'm_collect_kcc20';
  const sOpenFrameName = isKas ? 's_open_kas' : 's_open_kcc20';
  const sOpenTailLen = profile.frames[sOpenFrameName].tail.length;
  const sFrozenTail = profile.frames.s_frozen.tail;

  let runningTotal = BigInt(mState.totalTickets);
  let totalBatchRc = 0;
  let totalReserve = 0n;
  const batchEntries = [];
  const sOpenStatesBytes = [];
  const preparedShards = [];
  const rLens = [];

  for (let j = 0; j < k; j++) {
    const sh = shards[j];
    const expectedCid = mState.shardCids[mState.cursor + j];
    check(sh.shardCid === expectedCid, 'KASWIN_V3_COLLECT_SHARD_ORDER');
    const sRedeem = typeof sh.redeem === 'string' ? unhex(sh.redeem) : sh.redeem;
    const sOpenState = decodeShardOpenState(extractStateBytesFromRedeem(sRedeem, profile));
    const sOpenBytes = encodeShardOpenState(sOpenState);
    const reserve = collectReserveForRecords(sOpenState.recordCount);
    const frozenVal = isKas ? SHARD_KAS_DEPOSIT + BigInt(sOpenState.shardTickets) * sOpenState.price : SHARD_LEDGER_DEPOSIT;
    const inVal = frozenVal + reserve;

    const frozenState = freezeShardOpenState(sOpenState);
    const frozenRedeem = redeemForState(frozenState, profile);
    const frozenSpk = p2sh(hex(blake2b256(frozenRedeem)));

    runningTotal += BigInt(sOpenState.shardTickets);
    totalBatchRc += sOpenState.recordCount;
    totalReserve += reserve;
    batchEntries.push({ledgerHash: hex(blake2b256(sOpenBytes)), cumTickets: runningTotal});
    sOpenStatesBytes.push(sOpenBytes);
    rLens.push(sRedeem.length);
    preparedShards.push({
      shardCid: expectedCid,
      utxo: sh.utxo,
      sRedeem,
      sOpenState,
      sOpenBytes,
      frozenState,
      frozenRedeem,
      frozenSpk,
      inVal,
      frozenVal,
      reserve,
    });
  }

  const batchSummary = computeBatchMeta(batchEntries);
  const newCursor = mState.cursor + k;
  const newBatchCount = mState.batchCount + 1;
  const newBatchMeta = [...mState.batchMeta, {batchHash: batchSummary.batchHash, cumTickets: batchSummary.cumTickets}];

  let nextMgrState;
  let ownTailBytes = 0n;
  let extraBytes = new Uint8Array(0);
  if (newCursor < mState.openedCount) {
    ownTailBytes = BigInt(profile.frames[collectFrameName].tail.length);
    nextMgrState = {
      ...mState,
      role: ROLE.M_COLLECT,
      cursor: newCursor,
      totalTickets: runningTotal,
      batchCount: newBatchCount,
      batchMeta: newBatchMeta,
    };
  } else if (runningTotal >= BigInt(MIN_DRAW_TICKETS)) {
    extraBytes = profile.frames.m_sealed.tail;
    nextMgrState = {
      ...mState,
      role: ROLE.M_SEALED,
      cursor: 0,
      totalTickets: runningTotal,
      batchCount: newBatchCount,
      batchMeta: newBatchMeta,
    };
  } else {
    extraBytes = profile.frames[isKas ? 'm_settle_kas' : 'm_settle_kcc20'].tail;
    nextMgrState = {
      ...mState,
      role: ROLE.M_SETTLE,
      remainingCount: mState.openedCount,
      openedCount: mState.openedCount,
      cursor: 0,
      totalTickets: runningTotal,
      decision: DECISION.REFUND,
      batchCount: 0,
      winnerPk: ZERO32,
      unlockDaa: 0n,
      shardCids: [...mState.shardCids],
    };
  }
  const nextMgrRedeem = redeemForState(nextMgrState, profile);
  const nextMgrSpk = p2sh(hex(blake2b256(nextMgrRedeem)));

  const data = cat(u16Le(k), u32Le(sOpenTailLen), ...rLens.map(u32Le));
  const mgrArgs = [ownTailBytes, sFrozenTail, extraBytes, data];
  const sig0Bytes = buildWitnessBytes(mgrArgs, collectFrameName, mRedeem, profile);
  const {tailOff, tailLen} = findArgPayloadSpan(mgrArgs, 1);
  check(same(sig0Bytes.slice(tailOff, tailOff + tailLen), sFrozenTail), 'KASWIN_V3_COLLECT_TAIL_SPAN');

  const baseInputs = [{
    previousOutpoint: managerUtxo.outpoint,
    signatureScript: hex(sig0Bytes),
    sequence: 0n,
    computeBudget: collectManagerBudget(mState.openedCount, mState.batchCount, k, totalBatchRc),
  }];
  const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
  const baseOutputs = [{
    value: MANAGER_DEPOSIT,
    scriptPublicKey: nextMgrSpk,
    covenant: {covenantId: kaswinCid, authorizingInput: 0},
  }];

  for (let j = 0; j < k; j++) {
    const ps = preparedShards[j];
    const sigI = buildWitness(
      [2n, 0n, new Uint8Array(32), 0n, BigInt(tailOff), BigInt(tailLen)],
      sOpenFrameName,
      ps.sRedeem,
      profile,
    );
    baseInputs.push({
      previousOutpoint: ps.utxo.outpoint,
      signatureScript: sigI,
      sequence: 0n,
      computeBudget: collectShardBudget(ps.sOpenState.recordCount),
    });
    baseInputUtxos.push(normCovenantUtxo(ps.utxo, {defaultValue: ps.inVal, redeem: ps.sRedeem, covenantId: ps.shardCid}));
    baseOutputs.push({
      value: ps.frozenVal,
      scriptPublicKey: ps.frozenSpk,
      covenant: {covenantId: ps.shardCid, authorizingInput: j + 1},
    });
  }

  // Reserve pool released automatically; 0 extra funding inputs allowed when totalReserve >= fee (unless caller requests funding merge to eliminate small-change storageMass under high feerates).
  const netNeeded = -totalReserve;
  const zeroFundAllowed = allowZeroFunding === null ? totalReserve >= fee : Boolean(allowZeroFunding);
  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: netNeeded,
    changeSpk,
    baseInputs,
    baseInputUtxos,
    baseOutputs,
    fee,
    maxInputs: 9 + k,
    allowZeroFunding: zeroFundAllowed,
  });

  const tx = makeTx({inputs, outputs, lockTime: mState.closeDaa});
  const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
  return {
    ...built,
    nextMgrState,
    nextMgrRedeem,
    nextMgrSpk,
    batchSummary,
    sOpenStatesBytes,
    totalReserve,
    frozenShards: preparedShards.map((ps, j) => ({
      shardCid: ps.shardCid,
      state: ps.frozenState,
      redeem: ps.frozenRedeem,
      spk: ps.frozenSpk,
      value: ps.frozenVal,
      outpoint: {transactionId: built.txid, index: j + 1},
    })),
  };
}

// ============================================================================
// 8. DRAW (M_SEALED -> M_SETTLE_*(PAYOUT))
// ============================================================================

export function buildDrawTx({
  managerUtxo,
  managerRedeem,
  kaswinCid,
  proof,
  resolvedWinner,
  fundingUtxos,
  changeSpk,
  fee = 200_000n,
  profile,
}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  check(proof instanceof Uint8Array && proof.length === 240, 'KASWIN_V3_DRAW_PROOF');
  const mRedeem = typeof managerRedeem === 'string' ? unhex(managerRedeem) : managerRedeem;
  const mState = decodeManagerCollectOrSealedState(extractStateBytesFromRedeem(mRedeem, profile));
  check(mState.role === ROLE.M_SEALED, 'KASWIN_V3_NOT_M_SEALED');

  const isKas = isKasAssetCid(mState.assetCid);
  const {b, k, j, i, batchRaw, sOpenBytes, sOpenState, winnerPk} = resolvedWinner;
  const nextMgrState = {
    ...mState,
    role: ROLE.M_SETTLE,
    remainingCount: mState.openedCount,
    openedCount: mState.openedCount,
    cursor: 0,
    decision: DECISION.PAYOUT,
    batchCount: 0,
    winnerPk,
    unlockDaa: 0n,
    shardCids: [...mState.shardCids],
  };
  const nextMgrRedeem = redeemForState(nextMgrState, profile);
  const nextMgrSpk = p2sh(hex(blake2b256(nextMgrRedeem)));

  const settleFrameName = isKas ? 'm_settle_kas' : 'm_settle_kcc20';
  const data = cat(proof, u16Le(b), u16Le(k), u16Le(j), u16Le(i), batchRaw, sOpenBytes);
  const sig0 = buildWitness([1n, profile.frames[settleFrameName].tail, data], 'm_sealed', mRedeem, profile);

  const baseInputs = [{
    previousOutpoint: managerUtxo.outpoint,
    signatureScript: sig0,
    sequence: DRAW_DELAY_DAA,
    computeBudget: drawManagerBudget(mState.openedCount, mState.batchCount, k, sOpenState.recordCount),
  }];
  const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
  const baseOutputs = [{
    value: MANAGER_DEPOSIT,
    scriptPublicKey: nextMgrSpk,
    covenant: {covenantId: kaswinCid, authorizingInput: 0},
  }];
  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: 0n,
    changeSpk,
    baseInputs,
    baseInputUtxos,
    baseOutputs,
    fee,
    maxInputs: 9,
  });
  const tx = makeTx({inputs, outputs});
  const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
  return {...built, nextMgrState, nextMgrRedeem, nextMgrSpk, winnerPk};
}

// ============================================================================
// 9. REROLL (M_SEALED -> identical scriptPubKey refresh after 12h)
// ============================================================================

export function buildRerollTx({managerUtxo, managerRedeem, kaswinCid, fundingUtxos, changeSpk, fee = 100_000n, profile}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  const mRedeem = typeof managerRedeem === 'string' ? unhex(managerRedeem) : managerRedeem;
  const mState = decodeManagerCollectOrSealedState(extractStateBytesFromRedeem(mRedeem, profile));
  check(mState.role === ROLE.M_SEALED, 'KASWIN_V3_NOT_M_SEALED');
  const mgrSpk = p2sh(hex(blake2b256(mRedeem)));
  const sig0 = buildWitness([2n, new Uint8Array(0), new Uint8Array(0)], 'm_sealed', mRedeem, profile);

  const baseInputs = [{
    previousOutpoint: managerUtxo.outpoint,
    signatureScript: sig0,
    sequence: REROLL_TIMEOUT_DAA,
    computeBudget: rerollManagerBudget(mState.openedCount, mState.batchCount),
  }];
  const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
  const baseOutputs = [{
    value: MANAGER_DEPOSIT,
    scriptPublicKey: mgrSpk,
    covenant: {covenantId: kaswinCid, authorizingInput: 0},
  }];
  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: 0n,
    changeSpk,
    baseInputs,
    baseInputUtxos,
    baseOutputs,
    fee,
    maxInputs: 9,
  });
  const tx = makeTx({inputs, outputs});
  return finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
}

// ============================================================================
// 10. SETTLE_BATCH (M_SETTLE_* + k S_FROZEN -> PAYOUT_SELF / PAYOUT_EXECUTOR / REFUND_ALL)
//     Final batch destroys M_SETTLE_* and refunds 4 KAS MANAGER_DEPOSIT to creatorPk.
// ============================================================================

export function buildSettleBatchTx({
  mode = 'self', // 'self' (action=2) | 'executor' (action=1, after 12h) | 'refund' (action=3, 1..2 tickets all-in-1)
  managerUtxo,
  managerRedeem,
  kaswinCid,
  shards, // [{shardCid, utxo, redeem, vaultUtxo?, vaultRedeem?}]
  winnerMergeKcc20Utxos = [],
  executorPk = null,
  executorCarrierSompi = KCC20_CHANGE_CARRIER,
  winnerCarrierSompi = WINNER_CARRIER_MIN,
  buyerCarrierSompi = WINNER_CARRIER_MIN,
  fundingUtxos = [],
  changeSpk = null,
  kcc20Suffix = null,
  fee = 120_000n,
  profile,
}) {
  check(fee > 0n && fee <= FEE_CAP, 'KASWIN_V3_FEE_CAP');
  check(mode === 'self' || mode === 'executor' || mode === 'refund', 'KASWIN_V3_SETTLE_MODE');
  const mRedeem = typeof managerRedeem === 'string' ? unhex(managerRedeem) : managerRedeem;
  const mState = decodeManagerSettleState(extractStateBytesFromRedeem(mRedeem, profile));
  const isKas = isKasAssetCid(mState.assetCid);
  const k = shards.length;
  const maxBatchK = isKas ? MAX_BATCH : MAX_KCC20_BATCH;
  check(k >= 1 && k <= maxBatchK && k <= mState.remainingCount, 'KASWIN_V3_SETTLE_K');
  const settleFrameName = isKas ? 'm_settle_kas' : 'm_settle_kcc20';
  const sFrozenTailLen = profile.frames.s_frozen.tail.length;
  const isFinalBatch = k === mState.remainingCount;
  const ownTailBytes = isFinalBatch ? 0n : BigInt(profile.frames[settleFrameName].tail.length);

  const preparedShards = [];
  const rLens = [];
  let totalPrize = 0n;
  for (let j = 0; j < k; j++) {
    const sh = shards[j];
    const expectedCid = mState.shardCids[j];
    check(sh.shardCid === expectedCid, 'KASWIN_V3_SETTLE_SHARD_ORDER');
    const fRedeem = typeof sh.redeem === 'string' ? unhex(sh.redeem) : sh.redeem;
    const fState = decodeShardFrozenState(extractStateBytesFromRedeem(fRedeem, profile));
    const shardPrize = BigInt(fState.shardTickets) * fState.price;
    const shardVal = isKas ? SHARD_KAS_DEPOSIT + shardPrize : SHARD_LEDGER_DEPOSIT;
    totalPrize += shardPrize;
    rLens.push(fRedeem.length);
    preparedShards.push({
      shardCid: expectedCid,
      utxo: sh.utxo,
      fRedeem,
      fState,
      shardPrize,
      shardVal,
      vaultUtxo: sh.vaultUtxo ?? null,
      vaultRedeem: sh.vaultRedeem ? (typeof sh.vaultRedeem === 'string' ? unhex(sh.vaultRedeem) : sh.vaultRedeem) : null,
    });
  }

  const data = cat(u32Le(sFrozenTailLen), ...rLens.map(u32Le));

  // ---------- Branch A: PAYOUT (decision == 1, mode 'self' | 'executor') ----------
  if (mode === 'self' || mode === 'executor') {
    check(mState.decision === DECISION.PAYOUT, 'KASWIN_V3_NOT_PAYOUT');
    const isExec = mode === 'executor';
    const action = isExec ? 1n : 2n;
    const totalReward = mState.execReward * BigInt(k);
    if (isExec) {
      check(mState.execReward > 0n && totalPrize > totalReward, 'KASWIN_V3_EXEC_REWARD_DISABLED');
    }
    const mgrUtxoDaa = BigInt(managerUtxo.utxoDaa ?? managerUtxo.daa ?? 0n);
    let inDaaArg = 0n;
    let nextUnlockDaa = mState.unlockDaa;
    if (mState.unlockDaa === 0n && !isFinalBatch) {
      check(mgrUtxoDaa > 0n, 'KASWIN_V3_MGR_UTXO_DAA_REQUIRED');
      inDaaArg = mgrUtxoDaa;
      nextUnlockDaa = mgrUtxoDaa + SELF_CLAIM_WINDOW_DAA;
    }
    const sequence = isExec && mState.unlockDaa === 0n ? SELF_CLAIM_WINDOW_DAA : 0n;
    const lockTime = isExec && mState.unlockDaa > 0n ? mState.unlockDaa : 0n;

    let nextMgrState = null;
    let nextMgrRedeem = null;
    let out0;
    if (!isFinalBatch) {
      nextMgrState = {
        ...mState,
        remainingCount: mState.remainingCount - k,
        openedCount: mState.remainingCount - k,
        unlockDaa: nextUnlockDaa,
        shardCids: mState.shardCids.slice(k),
      };
      nextMgrRedeem = redeemForState(nextMgrState, profile);
      out0 = {
        value: MANAGER_DEPOSIT,
        scriptPublicKey: p2sh(hex(blake2b256(nextMgrRedeem))),
        covenant: {covenantId: kaswinCid, authorizingInput: 0},
      };
    } else {
      out0 = {
        value: MANAGER_DEPOSIT,
        scriptPublicKey: p2pk(mState.creatorPk),
        covenant: null,
      };
    }

    if (isKas) {
      check(totalPrize <= VALUE_LIMIT, 'KASWIN_V3_VALUE_LIMIT');
      const sig0 = buildWitness([action, BigInt(k), ownTailBytes, inDaaArg, data], 'm_settle_kas', mRedeem, profile);
      const baseInputs = [{
        previousOutpoint: managerUtxo.outpoint,
        signatureScript: sig0,
        sequence,
        computeBudget: settleManagerBudget(mState.remainingCount, k, false),
      }];
      const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
      const baseOutputs = [out0];

      for (const ps of preparedShards) {
        baseInputs.push({
          previousOutpoint: ps.utxo.outpoint,
          signatureScript: buildWitness([], 's_frozen', ps.fRedeem, profile),
          sequence: 0n,
          computeBudget: settleShardBudget(),
        });
        baseInputUtxos.push(normCovenantUtxo(ps.utxo, {defaultValue: ps.shardVal, redeem: ps.fRedeem, covenantId: ps.shardCid}));
        baseOutputs.push({value: SHARD_KAS_DEPOSIT, scriptPublicKey: p2pk(ps.fState.firstBuyerPk), covenant: null});
      }

      const winnerVal = isExec ? totalPrize - totalReward : totalPrize;
      baseOutputs.push({value: winnerVal, scriptPublicKey: p2pk(mState.winnerPk), covenant: null});

      const neededSompi = isExec ? -totalReward : 0n;
      const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
        fundingUtxos,
        neededSompi,
        changeSpk: changeSpk ?? (executorPk ? p2pk(executorPk) : null),
        baseInputs,
        baseInputUtxos,
        baseOutputs,
        fee,
        maxInputs: 9 + k,
        allowZeroFunding: isExec && totalReward >= fee,
      });
      const tx = makeTx({inputs, outputs, lockTime});
      const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
      return {
        ...built,
        managerDestroyed: isFinalBatch,
        nextMgrState,
        nextMgrRedeem,
        settledShardCids: preparedShards.map(ps => ps.shardCid),
        totalPrize,
        winnerAmt: winnerVal,
        batchSize: k,
      };
    }

    // KCC-20 PAYOUT
    check(totalPrize <= TOKEN_AMOUNT_LIMIT, 'KASWIN_V3_TOKEN_LIMIT');
    check(kcc20Suffix instanceof Uint8Array, 'KASWIN_V3_KCC20_SUFFIX');
    const winnerCarrier = BigInt(winnerCarrierSompi);
    check(winnerCarrier >= WINNER_CARRIER_MIN && winnerCarrier <= VALUE_LIMIT, 'KASWIN_V3_WINNER_CARRIER');

    const baseInputs = [{
      previousOutpoint: managerUtxo.outpoint,
      signatureScript: '',
      sequence,
      computeBudget: settleManagerBudget(mState.remainingCount, k, true),
    }];
    const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
    const baseOutputs = [out0];

    for (const ps of preparedShards) {
      check(ps.vaultUtxo && ps.vaultRedeem, 'KASWIN_V3_KCC20_VAULT');
      baseInputs.push({
        previousOutpoint: ps.utxo.outpoint,
        signatureScript: buildWitness([], 's_frozen', ps.fRedeem, profile),
        sequence: 0n,
        computeBudget: settleShardBudget(),
      });
      baseInputUtxos.push(normCovenantUtxo(ps.utxo, {defaultValue: SHARD_LEDGER_DEPOSIT, redeem: ps.fRedeem, covenantId: ps.shardCid}));
      baseOutputs.push({value: SHARD_KCC20_TOTAL_DEPOSIT, scriptPublicKey: p2pk(ps.fState.firstBuyerPk), covenant: null});
    }

    if (isExec) {
      check(typeof executorPk === 'string' && executorPk.length === 64, 'KASWIN_V3_EXECUTOR_PK');
      const execCarrier = BigInt(executorCarrierSompi);
      check(execCarrier > 0n && execCarrier <= VALUE_LIMIT, 'KASWIN_V3_EXEC_CARRIER');
      const winnerState = {amount: totalPrize - totalReward, owner: mState.winnerPk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR};
      const execState = {amount: totalReward, owner: executorPk.toLowerCase(), ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR};
      const {redeem: winnerRedeem, scriptPubKey: winnerSpk} = kcc20RedeemAndSpk(winnerState, kcc20Suffix);
      const {redeem: execRedeem, scriptPubKey: execSpk} = kcc20RedeemAndSpk(execState, kcc20Suffix);

      baseInputs[0].signatureScript = buildWitness([1n, BigInt(k), ownTailBytes, 0n, inDaaArg, data], 'm_settle_kcc20', mRedeem, profile);
      for (let j = 0; j < k; j++) {
        const ps = preparedShards[j];
        const vw = buildKcc20Witness({
          nextStates: j === 0 ? [winnerState, execState] : [],
          redeemBytes: ps.vaultRedeem,
          leader: j === 0,
          ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID,
        });
        baseInputs.push({previousOutpoint: ps.vaultUtxo.outpoint, signatureScript: vw.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET});
        baseInputUtxos.push(normKcc20Utxo({...ps.vaultUtxo, redeem: ps.vaultRedeem}, mState.assetCid));
      }
      baseOutputs.push(
        {value: winnerCarrier, scriptPublicKey: winnerSpk, covenant: {covenantId: mState.assetCid, authorizingInput: 1 + k}},
        {value: execCarrier, scriptPublicKey: execSpk, covenant: {covenantId: mState.assetCid, authorizingInput: 1 + k}},
      );
      const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
        fundingUtxos,
        neededSompi: winnerCarrier + execCarrier,
        changeSpk: changeSpk ?? p2pk(executorPk),
        baseInputs,
        baseInputUtxos,
        baseOutputs,
        fee,
        maxInputs: 7 + 2 * k,
      });
      const tx = makeTx({inputs, outputs, lockTime});
      const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
      return {
        ...built,
        managerDestroyed: isFinalBatch,
        nextMgrState,
        nextMgrRedeem,
        settledShardCids: preparedShards.map(ps => ps.shardCid),
        totalPrize,
        winnerAmt: totalPrize - totalReward,
        winnerRedeem,
        execRedeem,
        batchSize: k,
      };
    }

    // PAYOUT_SELF_KCC20 (with optional 0..2 winner KCC-20 merge inputs, total KCC-20 inputs <= MAX_KCC20_BATCH=3 per deployed 3,885B KCC-20)
    check(Array.isArray(winnerMergeKcc20Utxos) && winnerMergeKcc20Utxos.length <= 2 && k + winnerMergeKcc20Utxos.length <= MAX_KCC20_BATCH, 'KASWIN_V3_MERGE_LIMIT');
    const mergeAmt = winnerMergeKcc20Utxos.reduce((s, u) => s + BigInt(u.amount), 0n);
    const mergedOutAmt = totalPrize + mergeAmt;
    check(mergedOutAmt <= TOKEN_AMOUNT_LIMIT, 'KASWIN_V3_TOKEN_LIMIT');

    const winnerState = {amount: mergedOutAmt, owner: mState.winnerPk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR};
    const {redeem: winnerRedeem, scriptPubKey: winnerSpk} = kcc20RedeemAndSpk(winnerState, kcc20Suffix);
    baseInputs[0].signatureScript = buildWitness([2n, BigInt(k), ownTailBytes, mergedOutAmt, inDaaArg, data], 'm_settle_kcc20', mRedeem, profile);

    for (let j = 0; j < k; j++) {
      const ps = preparedShards[j];
      const vw = buildKcc20Witness({
        nextStates: j === 0 ? [winnerState] : [],
        redeemBytes: ps.vaultRedeem,
        leader: j === 0,
        ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID,
      });
      baseInputs.push({previousOutpoint: ps.vaultUtxo.outpoint, signatureScript: vw.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET});
      baseInputUtxos.push(normKcc20Utxo({...ps.vaultUtxo, redeem: ps.vaultRedeem}, mState.assetCid));
    }

    const rawScriptInputs = [];
    let mergeCarrierIn = 0n;
    for (const mu of winnerMergeKcc20Utxos) {
      const inIndex = baseInputs.length;
      const w = buildKcc20Witness({
        nextStates: [],
        redeemBytes: mu.redeem,
        leader: false,
        ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR,
        sig65: mu.sig65 ?? null,
      });
      baseInputs.push({previousOutpoint: mu.outpoint, signatureScript: w.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET});
      baseInputUtxos.push(normKcc20Utxo(mu, mState.assetCid));
      mergeCarrierIn += BigInt(mu.value);
      if (!mu.sig65 && w.sigOffset !== null) {
        rawScriptInputs.push({
          inputIndex: inIndex,
          prebuiltSignatureScript: w.scriptHex,
          signatureOffsets: [w.sigOffset],
          ownerKey: mState.winnerPk,
          signType: 1,
        });
      }
    }

    baseOutputs.push({value: winnerCarrier, scriptPublicKey: winnerSpk, covenant: {covenantId: mState.assetCid, authorizingInput: 1 + k}});
    const netNeeded = winnerCarrier - mergeCarrierIn;
    const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
      fundingUtxos,
      neededSompi: netNeeded,
      changeSpk,
      baseInputs,
      baseInputUtxos,
      baseOutputs,
      fee,
      maxInputs: 7 + 2 * k,
      allowZeroFunding: netNeeded + fee <= 0n,
    });
    const tx = makeTx({inputs, outputs, lockTime});
    const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee, rawScriptInputs);
    return {
      ...built,
      managerDestroyed: isFinalBatch,
      nextMgrState,
      nextMgrRedeem,
      settledShardCids: preparedShards.map(ps => ps.shardCid),
      totalPrize,
      winnerAmt: totalPrize,
      winnerRedeem,
      mergedOutAmt,
      batchSize: k,
    };
  }

  // ---------- Branch B: REFUND_ALL (decision == 2, 1..2 tickets, settles all + destroys Manager in 1 tx) ----------
  check(mState.decision === DECISION.REFUND && isFinalBatch && (k === 1 || k === 2), 'KASWIN_V3_REFUND_SHAPE');
  const buyerRefunds = [];
  for (const ps of preparedShards) {
    check(!ps.fState.compact && (ps.fState.recordCount === 1 || ps.fState.recordCount === 2), 'KASWIN_V3_REFUND_COMPACT');
    const recs = ps.fState.records;
    for (let idx = 0; idx < recs.length; idx++) {
      const prev = idx === 0 ? 0 : recs[idx - 1].cumTickets;
      const qty = recs[idx].cumTickets - prev;
      buyerRefunds.push({buyerPk: recs[idx].buyerPk, qty, amount: BigInt(qty) * mState.price});
    }
  }
  check(buyerRefunds.length >= 1 && buyerRefunds.length <= 2, 'KASWIN_V3_REFUND_RECS');

  const out0 = {value: MANAGER_DEPOSIT, scriptPublicKey: p2pk(mState.creatorPk), covenant: null};

  if (isKas) {
    const sig0 = buildWitness([3n, BigInt(k), 0n, 0n, data], 'm_settle_kas', mRedeem, profile);
    const baseInputs = [{
      previousOutpoint: managerUtxo.outpoint,
      signatureScript: sig0,
      sequence: 0n,
      computeBudget: settleManagerBudget(mState.remainingCount, k, false),
    }];
    const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
    const baseOutputs = [out0];
    for (const ps of preparedShards) {
      baseInputs.push({
        previousOutpoint: ps.utxo.outpoint,
        signatureScript: buildWitness([], 's_frozen', ps.fRedeem, profile),
        sequence: 0n,
        computeBudget: settleShardBudget(),
      });
      baseInputUtxos.push(normCovenantUtxo(ps.utxo, {defaultValue: ps.shardVal, redeem: ps.fRedeem, covenantId: ps.shardCid}));
      baseOutputs.push({value: SHARD_KAS_DEPOSIT, scriptPublicKey: p2pk(ps.fState.firstBuyerPk), covenant: null});
    }
    for (const br of buyerRefunds) {
      baseOutputs.push({value: br.amount, scriptPublicKey: p2pk(br.buyerPk), covenant: null});
    }
    const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
      fundingUtxos,
      neededSompi: 0n,
      changeSpk,
      baseInputs,
      baseInputUtxos,
      baseOutputs,
      fee,
      maxInputs: 9 + k,
    });
    const tx = makeTx({inputs, outputs});
    const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
    return {
      ...built,
      managerDestroyed: true,
      nextMgrState: null,
      nextMgrRedeem: null,
      settledShardCids: preparedShards.map(ps => ps.shardCid),
      buyerRefunds,
      batchSize: k,
    };
  }

  // KCC-20 REFUND_ALL
  check(kcc20Suffix instanceof Uint8Array, 'KASWIN_V3_KCC20_SUFFIX');
  const buyerCarrier = BigInt(buyerCarrierSompi);
  check(buyerCarrier >= WINNER_CARRIER_MIN && buyerCarrier <= VALUE_LIMIT, 'KASWIN_V3_BUYER_CARRIER');

  const kccNextStates = [];
  const refundRedeems = [];
  const kccOutEntries = [];
  for (const br of buyerRefunds) {
    const st = {amount: br.amount, owner: br.buyerPk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR};
    const {redeem: brRedeem, scriptPubKey: brSpk} = kcc20RedeemAndSpk(st, kcc20Suffix);
    kccNextStates.push(st);
    refundRedeems.push(brRedeem);
    kccOutEntries.push({value: buyerCarrier, scriptPublicKey: brSpk, covenant: {covenantId: mState.assetCid, authorizingInput: 1 + k}});
  }

  const sig0 = buildWitness([3n, BigInt(k), 0n, 0n, 0n, data], 'm_settle_kcc20', mRedeem, profile);
  const baseInputs = [{
    previousOutpoint: managerUtxo.outpoint,
    signatureScript: sig0,
    sequence: 0n,
    computeBudget: settleManagerBudget(mState.remainingCount, k, true),
  }];
  const baseInputUtxos = [normCovenantUtxo(managerUtxo, {defaultValue: MANAGER_DEPOSIT, redeem: mRedeem, covenantId: kaswinCid})];
  const baseOutputs = [out0];

  for (const ps of preparedShards) {
    check(ps.vaultUtxo && ps.vaultRedeem, 'KASWIN_V3_KCC20_VAULT');
    baseInputs.push({
      previousOutpoint: ps.utxo.outpoint,
      signatureScript: buildWitness([], 's_frozen', ps.fRedeem, profile),
      sequence: 0n,
      computeBudget: settleShardBudget(),
    });
    baseInputUtxos.push(normCovenantUtxo(ps.utxo, {defaultValue: SHARD_LEDGER_DEPOSIT, redeem: ps.fRedeem, covenantId: ps.shardCid}));
    baseOutputs.push({value: SHARD_KCC20_TOTAL_DEPOSIT, scriptPublicKey: p2pk(ps.fState.firstBuyerPk), covenant: null});
  }
  for (let j = 0; j < k; j++) {
    const ps = preparedShards[j];
    const vw = buildKcc20Witness({
      nextStates: j === 0 ? kccNextStates : [],
      redeemBytes: ps.vaultRedeem,
      leader: j === 0,
      ownerScheme: KCC20_OWNER_SCHEME.OWNER_COVENANT_ID,
    });
    baseInputs.push({previousOutpoint: ps.vaultUtxo.outpoint, signatureScript: vw.scriptHex, sequence: 0n, computeBudget: KCC20_INPUT_BUDGET});
    baseInputUtxos.push(normKcc20Utxo({...ps.vaultUtxo, redeem: ps.vaultRedeem}, mState.assetCid));
  }
  baseOutputs.push(...kccOutEntries);

  const {inputs, inputUtxos, authorizedInputIndices, outputs} = addKasFundingAndChange({
    fundingUtxos,
    neededSompi: buyerCarrier * BigInt(buyerRefunds.length),
    changeSpk,
    baseInputs,
    baseInputUtxos,
    baseOutputs,
    fee,
    maxInputs: 7 + 2 * k,
  });
  const tx = makeTx({inputs, outputs});
  const built = finalizeDraft(tx, inputUtxos, authorizedInputIndices, fee);
  return {
    ...built,
    managerDestroyed: true,
    nextMgrState: null,
    nextMgrRedeem: null,
    settledShardCids: preparedShards.map(ps => ps.shardCid),
    buyerRefunds,
    refundRedeems,
    batchSize: k,
  };
}

/** Extract canonical state bytes from a Kaswin v3 P2SH redeemScript (0x6b || pushState || tail). */
function extractStateBytesFromRedeem(redeem, profile) {
  check(redeem instanceof Uint8Array && redeem.length >= 2 && redeem[0] === 0x6b, 'KASWIN_V3_REDEEM_PREFIX');
  const tag = redeem[1];
  let off = 2;
  let len = tag;
  if (tag === 0x4c) {
    off = 3;
    len = redeem[2];
  } else if (tag === 0x4d) {
    off = 4;
    len = redeem[2] | (redeem[3] << 8);
  } else if (tag === 0x4e) {
    off = 6;
    len = (redeem[2] | (redeem[3] << 8) | (redeem[4] << 16) | (redeem[5] << 24)) >>> 0;
  } else {
    check(tag >= 1 && tag <= 75, 'KASWIN_V3_REDEEM_PUSH');
  }
  check(off + len < redeem.length && redeem[off + len] === 0x6c, 'KASWIN_V3_REDEEM_FRAME');
  void profile;
  return redeem.slice(off, off + len);
}
