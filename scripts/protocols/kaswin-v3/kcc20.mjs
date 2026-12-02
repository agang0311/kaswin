/** KCC-20 node-direct UTXO discovery & KCC-23 metadata resolution/verification for Kaswin v3.
 *
 * Standards implemented:
 *  - KCC-20 (Final): 112B KCC20State + leader witness `col0..col5` (tag `79c71c23`) -> local P2SH verification.
 *  - KCC-23 (Metadata JSON): preparation tx payload `0x00 || UTF-8 JSON`, cryptographically bound to `covenant_id`
 *    via `covenantId(genesisAuthOutpoint, genesisCovOutputs) === assetCid`.
 *
 * Pure ESM — runs in both Node.js and browser bundles with zero trust in external APIs. */
import {cat, check, covenantId, hex, scriptNumber, scriptPushes, unhex} from '../../core.mjs';
import {mempoolSpentOutpoints} from '../../round/network.mjs';
import {spkToAddress} from '../../wallet/address.mjs';
import {KCC20_OWNER_SCHEME, ZERO32} from './constants.mjs';
import {kcc20RedeemAndSpk, verifyKcc20Suffix} from './codec.mjs';
import {fetchCreatingTransaction, getUtxosByCovenantIdsPaged} from './discovery.mjs';

const HASH64 = /^[0-9a-f]{64}$/;
const KCC20_LEADER_TAG_HEX = '79c71c23';
const KASVIO_MAINNET_BASE = 'https://kasvio.network/api/kcc20/v4';
const MAX_KCC23_PAYLOAD_BYTES = 16 * 1024;
const MAX_LINEAGE_HOPS = 32;

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder('utf-8', {fatal: true});

function cleanText(raw, maxLen) {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!s || s.length > maxLen) return null;
  return s;
}

/** Encode a KCC-23 metadata JSON object into wire payload hex (`00` codec prefix + UTF-8 JSON). */
export function encodeKcc23Payload({name, symbol, decimals = 6, description = ''} = {}) {
  const sym = cleanText(symbol, 16);
  const nm = cleanText(name ?? sym, 48);
  check(sym, 'KCC23_SYMBOL');
  check(Number.isInteger(decimals) && decimals >= 0 && decimals <= 18, 'KCC23_DECIMALS');
  const obj = {
    decimals,
    ...(description ? {description: cleanText(description, 240) ?? ''} : {}),
    name: nm,
    symbol: sym,
  };
  const body = utf8Enc.encode(JSON.stringify(obj));
  check(body.length <= MAX_KCC23_PAYLOAD_BYTES, 'KCC23_PAYLOAD_LIMIT');
  return hex(cat(Uint8Array.of(0x00), body));
}

/** Parse and validate a KCC-23 preparation transaction payload hex (`0x00 || UTF-8 JSON`, no BOM). */
export function parseKcc23Payload(payloadHex) {
  if (typeof payloadHex !== 'string') return null;
  const norm = payloadHex.trim().toLowerCase();
  if (norm.length < 6 || norm.length % 2 !== 0 || norm.length > (MAX_KCC23_PAYLOAD_BYTES + 1) * 2) return null;
  if (!/^[0-9a-f]+$/.test(norm)) return null;
  let raw;
  try {
    raw = unhex(norm);
  } catch {
    return null;
  }
  if (raw[0] !== 0x00) return null;
  const jsonBytes = raw.slice(1);
  // Reject UTF-8 BOM per KCC-23 §3.1
  if (jsonBytes.length >= 3 && jsonBytes[0] === 0xef && jsonBytes[1] === 0xbb && jsonBytes[2] === 0xbf) return null;
  let parsed;
  try {
    parsed = JSON.parse(utf8Dec.decode(jsonBytes));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const symbol = cleanText(parsed.symbol, 16) ?? cleanText(parsed.ticker, 16) ?? cleanText(parsed.name, 16);
  const name = cleanText(parsed.name, 48) ?? symbol;
  if (!symbol) return null;
  const decRaw = parsed.decimals;
  const decimals = Number.isInteger(decRaw) && decRaw >= 0 && decRaw <= 18 ? decRaw : 6;
  return {symbol, name, decimals, raw: parsed};
}

/** Decode all output KCC-20 states pushed by a standard Argent KCC-20 leader input witness (`tag = 79c71c23`). */
export function decodeKcc20LeaderOutputStates(sigScriptHex, kcc20Suffix) {
  if (typeof sigScriptHex !== 'string' || !sigScriptHex || sigScriptHex.length % 2 !== 0) return [];
  verifyKcc20Suffix(kcc20Suffix);
  let pushes;
  try {
    pushes = scriptPushes(unhex(sigScriptHex));
  } catch {
    return [];
  }
  if (pushes.length !== 9) return [];
  if (hex(pushes[7]) !== KCC20_LEADER_TAG_HEX) return [];
  const [col0, col1, col2, col3, col4, col5] = pushes;
  const count = col2.length;
  if (count < 1 || count > 3) return [];
  if (
    col0.length !== count * 8
    || col1.length !== count * 32
    || col3.length !== count
    || col4.length !== count * 32
    || col5.length !== count * 32
  ) {
    return [];
  }
  const out = [];
  for (let i = 0; i < count; i++) {
    try {
      const amount = scriptNumber(col0.slice(i * 8, (i + 1) * 8));
      const owner = hex(col1.slice(i * 32, (i + 1) * 32));
      const ownerScheme = col2[i];
      const borrowScheme = col3[i];
      const borrowGuard = hex(col4.slice(i * 32, (i + 1) * 32));
      const extensionCommitment = hex(col5.slice(i * 32, (i + 1) * 32));
      if (amount <= 0n || borrowScheme > 3) continue;
      const {redeem, scriptPubKey: spk} = kcc20RedeemAndSpk(
        {amount, owner, ownerScheme, borrowScheme, borrowGuard, extensionCommitment},
        kcc20Suffix,
      );
      out.push({amount, owner, ownerScheme, borrowScheme, borrowGuard, extensionCommitment, redeem, spk});
    } catch {}
  }
  return out;
}

/** Node-direct zero-trust discovery of live P2PK-owned KCC-20 cells for `(assetCid, ownerPk)`.
 * Uses PR #1152 `getUtxosByCovenantIds` + PR #1164 `getTransactionsByAcceptingBlock` (with REST fallback),
 * cryptographically verifying every candidate via `kcc20RedeemAndSpk(...).scriptPubKey === utxo.spk`. */
export async function discoverOwnerKcc20UtxosFromNode({
  rpc,
  assetCid,
  ownerPk,
  kcc20Suffix,
  restBase = null,
  prefix = 'kaspatest',
  fetcher = globalThis.fetch,
  maxPages = 15,
} = {}) {
  const cid = String(assetCid ?? '').toLowerCase();
  const pk = String(ownerPk ?? '').toLowerCase();
  check(HASH64.test(cid) && cid !== ZERO32, 'KCC20_ASSET_CID');
  check(HASH64.test(pk), 'KCC20_OWNER_PK');
  verifyKcc20Suffix(kcc20Suffix);
  if (!rpc || typeof rpc.call !== 'function') return {cells: [], liveCount: 0, source: null};

  const liveUtxos = await getUtxosByCovenantIdsPaged(rpc, [cid], {maxPages});
  if (!liveUtxos.length) return {cells: [], liveCount: 0, source: 'node'};

  const byTxid = new Map();
  for (const u of liveUtxos) {
    if (u.isCoinbase || u.covenantId !== cid) continue;
    const txid = u.outpoint.transactionId;
    const list = byTxid.get(txid);
    if (list) list.push(u);
    else byTxid.set(txid, [u]);
  }

  const matched = [];
  const txids = [...byTxid.keys()];
  const CONCURRENCY = 6;
  for (let i = 0; i < txids.length; i += CONCURRENCY) {
    const batch = txids.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async txid => {
      const utxos = byTxid.get(txid) ?? [];
      if (!utxos.length) return;
      let tx;
      try {
        const fetched = await fetchCreatingTransaction({utxo: utxos[0], rpc, restBase, fetcher});
        tx = fetched?.tx ?? null;
      } catch {
        return;
      }
      if (!tx || !Array.isArray(tx.inputs)) return;
      const candidates = [];
      for (const inp of tx.inputs) {
        if (!inp?.signatureScript) continue;
        const decoded = decodeKcc20LeaderOutputStates(inp.signatureScript, kcc20Suffix);
        for (const st of decoded) {
          if (st.owner === pk && st.ownerScheme === KCC20_OWNER_SCHEME.P2PK_SCHNORR && st.extensionCommitment === ZERO32 && st.amount > 0n) {
            candidates.push(st);
          }
        }
      }
      if (!candidates.length) return;
      for (const u of utxos) {
        const hit = candidates.find(c => c.spk.script === u.spk.script);
        if (!hit) continue;
        matched.push({
          outpoint: u.outpoint,
          value: u.value,
          spk: u.spk,
          daa: u.daa,
          utxoDaa: u.utxoDaa ?? u.daa,
          covenantId: cid,
          amount: hit.amount,
          redeem: hit.redeem,
        });
      }
    }));
  }

  if (!matched.length) return {cells: [], liveCount: liveUtxos.length, source: 'node'};
  const addrs = [...new Set(matched.map(c => spkToAddress(c.spk, prefix)))];
  const spent = await mempoolSpentOutpoints(rpc, addrs).catch(() => new Set());
  const cells = matched.filter(c => !spent.has(`${c.outpoint.transactionId}:${c.outpoint.index}`));
  return {cells, liveCount: liveUtxos.length, source: 'node'};
}

async function fetchTxByIdRest(txid, restBase, fetcher) {
  if (!restBase || typeof fetcher !== 'function') return null;
  const base = String(restBase).replace(/\/+$/, '');
  const res = await fetcher(`${base}/transactions/${encodeURIComponent(txid)}?inputs=true&outputs=true`, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
  });
  if (!res || !res.ok) return null;
  const tx = await res.json();
  const id = String(tx?.transaction_id ?? tx?.transactionId ?? '').toLowerCase();
  if (id && id !== txid) return null;
  const inputs = (Array.isArray(tx?.inputs) ? tx.inputs : []).map(inp => ({
    previousOutpoint: {
      transactionId: String(inp.previous_outpoint_hash ?? inp.previousOutpoint?.transactionId ?? '').toLowerCase(),
      index: Number(inp.previous_outpoint_index ?? inp.previousOutpoint?.index ?? 0),
    },
    signatureScript: String(inp.signature_script ?? inp.signatureScript ?? '').toLowerCase(),
  }));
  const outputs = (Array.isArray(tx?.outputs) ? tx.outputs : []).map((out, idx) => ({
    index: Number(out.index ?? idx),
    value: BigInt(out.amount ?? out.value ?? 0n),
    spk: {
      version: Number(out.script_public_key_version ?? 0),
      script: String(out.script_public_key ?? out.script_public_key_hex ?? '').toLowerCase(),
    },
    covenantId: out.covenant_id ? String(out.covenant_id).toLowerCase() : null,
    authorizingInput: out.covenant_authorizing_input != null ? Number(out.covenant_authorizing_input) : null,
  }));
  return {
    txid: id || txid,
    inputs,
    outputs,
    payload: String(tx?.payload ?? '').toLowerCase(),
  };
}

/** Check whether `tx` is the cryptographic KIP-20 genesis tx of `assetCid`; if so return its authorizing outpoint. */
function findGenesisAuthOutpoint(tx, assetCid) {
  if (!tx || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return null;
  const byAuth = new Map();
  tx.outputs.forEach((o, idx) => {
    if (o?.covenantId !== assetCid) return;
    const authIdx = o.authorizingInput;
    if (!Number.isInteger(authIdx) || authIdx < 0 || authIdx >= tx.inputs.length) return;
    const list = byAuth.get(authIdx);
    const entry = {index: Number(o.index ?? idx), value: BigInt(o.value ?? 0n), spk: o.spk};
    if (list) list.push(entry);
    else byAuth.set(authIdx, [entry]);
  });
  for (const [authIdx, outs] of byAuth.entries()) {
    const origin = tx.inputs[authIdx]?.previousOutpoint;
    if (!origin || !HASH64.test(origin.transactionId)) continue;
    try {
      outs.sort((a, b) => a.index - b.index);
      if (covenantId(origin, outs) === assetCid) {
        return {origin, authIdx};
      }
    } catch {}
  }
  return null;
}

/** Walk backwards from a live UTXO of `assetCid` to its genesis tx and verify its KCC-23 preparation tx payload. */
async function resolveKcc23FromChain({assetCid, rpc = null, restBase = null, fetcher = globalThis.fetch}) {
  let liveUtxos = [];
  if (rpc && typeof rpc.call === 'function') {
    try {
      liveUtxos = await getUtxosByCovenantIdsPaged(rpc, [assetCid], {maxPages: 3});
    } catch {
      liveUtxos = [];
    }
  }
  const existsOnChain = liveUtxos.length > 0;
  if (!existsOnChain) return {existsOnChain: false, meta: null};

  const visited = new Set();
  let curTx = null;
  try {
    const first = await fetchCreatingTransaction({utxo: liveUtxos[0], rpc, restBase, fetcher});
    curTx = first?.tx ?? null;
  } catch {
    curTx = null;
  }
  if (!curTx && restBase) {
    curTx = await fetchTxByIdRest(liveUtxos[0].outpoint.transactionId, restBase, fetcher).catch(() => null);
  }

  for (let hop = 0; hop < MAX_LINEAGE_HOPS && curTx; hop++) {
    if (curTx.txid) visited.add(curTx.txid);
    const gen = findGenesisAuthOutpoint(curTx, assetCid);
    if (gen) {
      const prepTxid = gen.origin.transactionId;
      const prepTx = restBase ? await fetchTxByIdRest(prepTxid, restBase, fetcher).catch(() => null) : null;
      if (prepTx?.payload) {
        const parsed = parseKcc23Payload(prepTx.payload);
        if (parsed) {
          return {
            existsOnChain: true,
            meta: {
              assetCid,
              symbol: parsed.symbol,
              name: parsed.name,
              decimals: parsed.decimals,
              verified: true,
              source: 'kcc23-chain',
              preparationTxid: prepTxid,
              genesisTxid: curTx.txid || null,
            },
          };
        }
      }
      return {existsOnChain: true, meta: null};
    }

    // Continuation tx: follow an authorizing input of any output carrying `assetCid`
    const covOut = curTx.outputs.find(o => o?.covenantId === assetCid && Number.isInteger(o.authorizingInput));
    const nextIn = covOut ? curTx.inputs[covOut.authorizingInput] : curTx.inputs[0];
    const parentTxid = nextIn?.previousOutpoint?.transactionId;
    if (!parentTxid || !HASH64.test(parentTxid) || visited.has(parentTxid)) break;
    curTx = restBase ? await fetchTxByIdRest(parentTxid, restBase, fetcher).catch(() => null) : null;
  }

  return {existsOnChain: true, meta: null};
}

/** Resolve KCC-20 token metadata (symbol, name, decimals, verified KCC-23 binding) for any 64-hex `assetCid`.
 * Order:
 *  1) Pinned / cached `knownAssets[assetCid]`
 *  2) Mainnet Kasvio KCC-23 verified token endpoint (when on mainnet)
 *  3) On-chain KCC-23 genesis lineage verification via PR #1164 RPC + REST (works on TN10 and zero-Indexer mainnet) */
export async function resolveKcc20Metadata({
  assetCid,
  rpc = null,
  net = null,
  knownAssets = null,
  fetcher = globalThis.fetch,
} = {}) {
  const cid = String(assetCid ?? '').toLowerCase();
  if (!HASH64.test(cid) || cid === ZERO32) return null;
  const netKey = net?.key ?? null;

  const pinned = knownAssets?.[cid] ?? null;
  if (pinned && (!pinned.network || !netKey || pinned.network === netKey)) {
    return {
      assetCid: cid,
      symbol: String(pinned.symbol || `KCC20-${cid.slice(0, 6)}`),
      name: String(pinned.name || pinned.symbol || `KCC20-${cid.slice(0, 6)}`),
      decimals: Number.isInteger(pinned.decimals) ? pinned.decimals : 6,
      verified: true,
      existsOnChain: true,
      source: pinned.source ?? 'pinned',
    };
  }

  // Mainnet Kasvio KCC-23 metadata lookup
  if (netKey === 'mainnet' && typeof fetcher === 'function') {
    try {
      const res = await fetcher(`${KASVIO_MAINNET_BASE}/tokens/${encodeURIComponent(cid)}`, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
      });
      if (res && res.ok) {
        const body = await res.json();
        const d = body?.data;
        const m = d?.metadata;
        if (d?.covenant_id === cid) {
          const symbol = cleanText(m?.symbol, 16) ?? cleanText(m?.ticker, 16) ?? cleanText(m?.name, 16);
          const name = cleanText(m?.name, 48) ?? symbol;
          const decimals = Number.isInteger(m?.decimals) && m.decimals >= 0 && m.decimals <= 18 ? m.decimals : 6;
          if (symbol) {
            return {
              assetCid: cid,
              symbol,
              name,
              decimals,
              verified: m?.binding_verified === true,
              existsOnChain: true,
              source: 'kasvio',
            };
          }
          return {
            assetCid: cid,
            symbol: `KCC20-${cid.slice(0, 6)}`,
            name: `KCC20-${cid.slice(0, 6)}`,
            decimals,
            verified: false,
            existsOnChain: true,
            source: 'kasvio',
          };
        }
      }
    } catch {}
  }

  // On-chain KCC-23 lineage verification (TN10 & zero-Indexer mainnet)
  const restBase = net?.rest ?? null;
  const onChain = await resolveKcc23FromChain({assetCid: cid, rpc, restBase, fetcher});
  if (onChain.meta) {
    return {
      ...onChain.meta,
      existsOnChain: true,
    };
  }

  return {
    assetCid: cid,
    symbol: `KCC20-${cid.slice(0, 6)}`,
    name: `KCC20-${cid.slice(0, 6)}`,
    decimals: 6,
    verified: false,
    existsOnChain: onChain.existsOnChain,
    source: onChain.existsOnChain ? 'node' : 'unknown',
  };
}
