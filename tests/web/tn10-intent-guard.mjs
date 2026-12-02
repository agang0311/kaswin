// Test-only intent and fee policy. This is not a transport or production security barrier.
import { createHash } from 'node:crypto';

const SINGLE_FEE = 50_000_000n;
const TOTAL_FEE = 200_000_000n;
const HEX = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const fail = (code) => { throw new Error(`TN10_GUARD_${code}`); };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hex = (value) => { if (typeof value !== 'string' || !HEX.test(value)) fail('HEX'); return value; };
const id = (value) => { if (typeof value !== 'string' || !ID.test(value)) fail('ID'); return value; };
const amount = (value) => {
  if (typeof value !== 'string' || !DECIMAL.test(value)) fail('AMOUNT');
  return BigInt(value);
};
const outpoint = (value) => {
  if (!value || typeof value !== 'object') fail('OUTPOINT');
  const txid = hex(value.txid);
  if (!Number.isSafeInteger(value.index) || value.index < 0 || value.index > 0xffffffff) fail('OUTPOINT');
  return `${txid}:${value.index}`;
};
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const bytesHash = (bytes) => {
  if (!(bytes instanceof Uint8Array) || !bytes.length) fail('BYTES');
  return hash(bytes);
};

function policy(config) {
  if (!object(config) || config.network !== 'testnet-10' || !Array.isArray(config.allowedCids) ||
      !config.allowedCids.length || !Array.isArray(config.approvals) || !config.approvals.length) fail('POLICY');
  const cids = config.allowedCids.map(hex).sort();
  if (new Set(cids).size !== cids.length) fail('POLICY');
  const approvals = config.approvals.map((a) => {
    if (!object(a)) fail('POLICY');
    return { requestId: id(a.requestId), txid: hex(a.txid), unsignedHash: hex(a.unsignedHash) };
  }).sort((a, b) => a.requestId.localeCompare(b.requestId));
  if (new Set(approvals.map((a) => a.requestId)).size !== approvals.length) fail('POLICY');
  const normalized = { network: 'testnet-10', allowedCids: cids, approvals };
  return { ...normalized, policyHash: hash(JSON.stringify(normalized)) };
}

// Explicit initialization only: an absent ledger is always an error in guard operations.
// Version 2 is intentionally incompatible with the earlier input-value ledger.
export function initialTn10GuardState(config) {
  return { version: 2, policyHash: policy(config).policyHash, entries: [] };
}

function checkState(state, p) {
  if (!object(state) || state.version !== 2 || state.policyHash !== p.policyHash || !Array.isArray(state.entries)) fail('STATE');
  const requests = new Set(), txids = new Set(), inputs = new Set();
  let total = 0n;
  for (const e of state.entries) {
    if (!object(e) || !['SIGN_RESERVED', 'SIGNED', 'SEND_UNKNOWN', 'CONFIRMED'].includes(e.status)) fail('STATE');
    const requestId = id(e.requestId), txid = hex(e.txid), unsignedHash = hex(e.unsignedHash), cid = hex(e.cid);
    if (!p.allowedCids.includes(cid) || !p.approvals.some((a) => a.requestId === requestId && a.txid === txid && a.unsignedHash === unsignedHash) ||
        requests.has(requestId) || txids.has(txid) || !Array.isArray(e.inputs) || !e.inputs.length ||
        typeof e.evidenceId !== 'string' || !e.evidenceId.length) fail('STATE');
    if (e.status === 'SIGN_RESERVED') {
      if (e.signedHash !== null) fail('STATE');
    } else {
      hex(e.signedHash);
      if (typeof e.approvalId !== 'string' || !e.approvalId.length) fail('STATE');
    }
    requests.add(requestId); txids.add(txid);
    let sum = 0n;
    for (const input of e.inputs) {
      if (!object(input)) fail('STATE');
      const key = outpoint(input);
      if (inputs.has(key)) fail('STATE');
      inputs.add(key); sum += amount(input.amount);
    }
    const fee = amount(e.fee);
    if (fee > sum || fee > SINGLE_FEE) fail('STATE');
    total += fee;
  }
  if (total > TOTAL_FEE) fail('STATE');
  return { requests, txids, inputs, total };
}

function candidate(request, p) {
  if (!object(request) || request.network !== 'testnet-10' || !object(request.transaction) ||
      !Array.isArray(request.utxos) || !request.utxos.length) fail('REQUEST');
  const requestId = id(request.requestId), tx = request.transaction;
  const txid = hex(tx.txid), cid = hex(request.cid), unsignedHash = bytesHash(request.unsignedBytes);
  if (!p.allowedCids.includes(cid)) fail('CID');
  if (!p.approvals.some((a) => a.requestId === requestId && a.txid === txid && a.unsignedHash === unsignedHash)) fail('UNAPPROVED');
  if (!Array.isArray(tx.inputs) || !tx.inputs.length || !Array.isArray(tx.outputs) || !tx.outputs.length) fail('TRANSACTION');
  const txInputs = tx.inputs.map(outpoint);
  if (new Set(txInputs).size !== txInputs.length) fail('DUPLICATE_INPUT');
  const byKey = new Map();
  for (const u of request.utxos) {
    if (!object(u)) fail('UTXO');
    const key = outpoint(u);
    if (byKey.has(key)) fail('DUPLICATE_INPUT');
    byKey.set(key, { txid: u.txid, index: u.index, amount: amount(u.amount).toString() });
  }
  if (byKey.size !== txInputs.length || txInputs.some((key) => !byKey.has(key))) fail('UTXO_COVERAGE');
  const inputs = txInputs.map((key) => byKey.get(key));
  const inputTotal = inputs.reduce((n, u) => n + BigInt(u.amount), 0n);
  const outputTotal = tx.outputs.reduce((n, o) => {
    if (!object(o)) fail('TRANSACTION');
    return n + amount(o.amount);
  }, 0n);
  const fee = amount(request.fee);
  if (outputTotal > inputTotal || inputTotal - outputTotal !== fee) fail('FEE');
  if (fee > SINGLE_FEE) fail('SINGLE_FEE_LIMIT');
  return { requestId, txid, unsignedHash, cid, inputs, fee: fee.toString() };
}

function sameIntent(a, b) {
  return a.requestId === b.requestId && a.txid === b.txid && a.unsignedHash === b.unsignedHash &&
    a.cid === b.cid && a.fee === b.fee && JSON.stringify(a.inputs) === JSON.stringify(b.inputs);
}

// store.transact(fn): under an exclusive cross-process lock, load existing state,
// await fn(state), atomically and durably commit its returned state, then resolve.
// A failure or ambiguous commit must reject and keep the caller stopped.
// Both verification callbacks are independently trusted, fail-closed adapters.
export function createTn10IntentGuard({ config, store, verifyNodeEvidence, verifySignedApproval }) {
  const p = policy(config);
  if (!store || typeof store.transact !== 'function' || typeof verifyNodeEvidence !== 'function' ||
      typeof verifySignedApproval !== 'function') fail('ADAPTER');

  async function transition(phase, supplied) {
    // Snapshot before the first await so callers cannot change data during verification.
    const request = structuredClone(supplied);
    const intent = candidate(request, p);
    const signedHash = phase === 'sign' ? null : bytesHash(request.signedBytes);
    await store.transact(async (loaded) => {
      const state = structuredClone(loaded);
      const seen = checkState(state, p);
      const previous = state.entries.find((e) => e.requestId === intent.requestId);
      if (phase === 'sign') {
        if (seen.requests.has(intent.requestId)) fail('REQUEST_EXISTS');
        if (seen.txids.has(intent.txid)) fail('TXID_EXISTS');
        if (intent.inputs.some((u) => seen.inputs.has(outpoint(u)))) fail('INPUT_RESERVED');
        if (seen.total + BigInt(intent.fee) > TOTAL_FEE) fail('TOTAL_FEE_LIMIT');
      } else {
        if (!previous || !sameIntent(previous, intent)) fail('UNKNOWN_OR_CHANGED_INTENT');
        if (phase === 'bind' && previous.status !== 'SIGN_RESERVED') fail('STATE_TRANSITION');
        if (phase === 'send' && previous.status !== 'SIGNED') fail('STATE_TRANSITION');
        if (phase === 'confirm' && previous.status !== 'SEND_UNKNOWN') fail('STATE_TRANSITION');
        if (phase !== 'bind' && previous.signedHash !== signedHash) fail('SIGNED_HASH_CHANGED');
      }
      // The approval must come from an independent authority, not the transaction itself.
      if (phase === 'bind') {
        const approval = await verifySignedApproval(structuredClone({ request, intent, signedHash }));
        if (!object(approval) || approval.approved !== true || approval.requestId !== intent.requestId ||
            approval.txid !== intent.txid || approval.unsignedHash !== intent.unsignedHash ||
            approval.signedHash !== signedHash || typeof approval.approvalId !== 'string' || !approval.approvalId.length) fail('SIGNED_APPROVAL');
        previous.approvalId = approval.approvalId;
      }
      const evidence = await verifyNodeEvidence(phase, structuredClone({ request, intent, signedHash }));
      if (!object(evidence) || evidence.source !== 'node' || evidence.network !== 'testnet-10' ||
          evidence.phase !== phase || evidence.requestId !== intent.requestId || evidence.txid !== intent.txid ||
          evidence.unsignedHash !== intent.unsignedHash || evidence.signedHash !== signedHash ||
          typeof evidence.evidenceId !== 'string' || !evidence.evidenceId.length ||
          (phase === 'confirm' && evidence.accepted !== true)) fail('NODE_EVIDENCE');
      if (phase === 'sign') state.entries.push({ ...intent, signedHash: null, status: 'SIGN_RESERVED', evidenceId: evidence.evidenceId });
      else {
        if (phase === 'bind') previous.signedHash = signedHash;
        previous.status = phase === 'bind' ? 'SIGNED' : phase === 'send' ? 'SEND_UNKNOWN' : 'CONFIRMED';
        previous.evidenceId = evidence.evidenceId;
      }
      checkState(state, p);
      return state;
    });
    return { requestId: intent.requestId, txid: intent.txid, unsignedHash: intent.unsignedHash, signedHash,
      status: phase === 'sign' ? 'SIGN_RESERVED' : phase === 'bind' ? 'SIGNED' : phase === 'send' ? 'SEND_UNKNOWN' : 'CONFIRMED' };
  }
  return Object.freeze({
    reserveBeforeSign: (request) => transition('sign', request),
    bindSigned: (request) => transition('bind', request),
    reserveBeforeSend: (request) => transition('send', request),
    confirm: (request) => transition('confirm', request),
  });
}
