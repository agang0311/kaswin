/** Shared standard Argent KCC-20 state codec, witness builder, and mainnet Kascov/Kasvio cell discovery.
 * Pure ESM — zero dependency on legacy kusdt-v2 or rolling-v1 protocol adapters. */
import {blake2b256, cat, check, hex, le, p2sh, pushBytes, same, scriptNumber, unhex} from '../core.mjs';
import {blake3} from '../core/lib/blake3.js';
import {commonUtxosByAddresses} from '../chain/chain.mjs';
import {mempoolSpentOutpoints} from '../round/network.mjs';
import {spkToAddress} from '../wallet/address.mjs';

const ZERO32 = '00'.repeat(32);
const HASH64 = /^[0-9a-f]{64}$/;
const KASCOV_MAINNET_BASE = 'https://kascov.io/data/mainnet';
const KASVIO_MAINNET_BASE = 'https://kasvio.network/api/kcc20/v4';
const KCC20_LEADER_TAG = unhex('79c71c23', 4);
const KCC20_DELEGATE_TAG = unhex('fd3ef14a', 4);

export const KCC20_EXT_TEMPLATE_HASH = '734850b0af0aeef49f009167bf9ddd238fd8c5cdbe214234f97181ac6f5cc498';
export const KCC20_PREFIX_HEX = '6b209703112ee6e3555107cd168858992b77d3b74f655205b2b463b1f9ec2ec73cf7';
export const KCC20_SUFFIX_LEN = 3885;
export const KCC20_OWNER_SCHEME = Object.freeze({
  P2PK_SCHNORR: 0x00,
  OWNER_COVENANT_ID: 0x04,
});

function u63(n) {
  const v = typeof n === 'bigint' ? n : BigInt(n);
  check(v >= 0n && v < (1n << 63n), 'KUSDT_V2_U63');
  return v;
}

function encodeOpNum2Bin8(n) {
  const v = u63(n);
  const b = le(v, 8);
  check((b[7] & 0x80) === 0, 'KUSDT_V2_KCC20_AMOUNT');
  return b;
}

export function encodeKcc20State({
  amount,
  owner,
  ownerScheme = KCC20_OWNER_SCHEME.P2PK_SCHNORR,
  borrowScheme = 0,
  borrowGuard = ZERO32,
  extensionCommitment = ZERO32,
}) {
  check(ownerScheme === KCC20_OWNER_SCHEME.P2PK_SCHNORR || ownerScheme === KCC20_OWNER_SCHEME.OWNER_COVENANT_ID, 'KUSDT_V2_OWNER_SCHEME');
  check(Number.isInteger(borrowScheme) && borrowScheme >= 0 && borrowScheme <= 3, 'KUSDT_V2_BORROW_SCHEME');
  return cat(
    Uint8Array.of(0x08),
    encodeOpNum2Bin8(amount),
    Uint8Array.of(0x20),
    unhex(owner, 32),
    Uint8Array.of(0x01, ownerScheme),
    Uint8Array.of(0x01, borrowScheme),
    Uint8Array.of(0x20),
    unhex(borrowGuard, 32),
    Uint8Array.of(0x20),
    unhex(extensionCommitment, 32),
  );
}

/** Build an Argent KCC-20 P2SH witness (leader transfer or delegate transfer_delegator).
 * When ownerScheme === P2PK_SCHNORR and sig65 is omitted, writes 65 zero bytes and returns sigOffset. */
export function buildKcc20Witness({
  nextStates = [],
  redeemBytes,
  leader = true,
  ownerScheme = KCC20_OWNER_SCHEME.P2PK_SCHNORR,
  sig65 = null,
}) {
  const redeem = typeof redeemBytes === 'string' ? unhex(redeemBytes) : redeemBytes;
  check(redeem instanceof Uint8Array && redeem.length === 34 + 112 + KCC20_SUFFIX_LEN, 'KUSDT_V2_KCC20_REDEEM_LEN');
  if (leader) {
    check(Array.isArray(nextStates) && nextStates.length >= 1 && nextStates.length <= 3, 'KUSDT_V2_KCC20_NEXT_STATES');
    const col0 = cat(...nextStates.map(s => encodeOpNum2Bin8(s.amount)));
    const col1 = cat(...nextStates.map(s => unhex(s.owner, 32)));
    const col2 = cat(...nextStates.map(s => Uint8Array.of(s.ownerScheme ?? KCC20_OWNER_SCHEME.P2PK_SCHNORR)));
    const col3 = cat(...nextStates.map(s => Uint8Array.of(s.borrowScheme ?? 0)));
    const col4 = cat(...nextStates.map(s => unhex(s.borrowGuard ?? ZERO32, 32)));
    const col5 = cat(...nextStates.map(s => unhex(s.extensionCommitment ?? ZERO32, 32)));
    const prefix = cat(pushBytes(col0), pushBytes(col1), pushBytes(col2), pushBytes(col3), pushBytes(col4), pushBytes(col5));
    let witnessArg;
    let sigOffset = null;
    if (ownerScheme === KCC20_OWNER_SCHEME.OWNER_COVENANT_ID) {
      witnessArg = Uint8Array.of(0x00);
    } else if (ownerScheme === KCC20_OWNER_SCHEME.P2PK_SCHNORR) {
      const sigBytes = sig65 ? (typeof sig65 === 'string' ? unhex(sig65, 65) : sig65) : new Uint8Array(65);
      check(sigBytes.length === 65, 'KUSDT_V2_KCC20_SIG_LEN');
      witnessArg = cat(Uint8Array.of(0x00), sigBytes);
      sigOffset = prefix.length + 2; // 1B push opcode (0x42 for 66B) + 1B PATH_NORMAL (0x00)
    } else {
      throw new Error('KUSDT_V2_OWNER_SCHEME');
    }
    const full = cat(prefix, pushBytes(witnessArg), pushBytes(KCC20_LEADER_TAG), pushBytes(redeem));
    return {scriptHex: hex(full), sigOffset};
  }
  let witnessArg;
  let sigOffset = null;
  if (ownerScheme === KCC20_OWNER_SCHEME.OWNER_COVENANT_ID) {
    witnessArg = new Uint8Array(0);
  } else if (ownerScheme === KCC20_OWNER_SCHEME.P2PK_SCHNORR) {
    const sigBytes = sig65 ? (typeof sig65 === 'string' ? unhex(sig65, 65) : sig65) : new Uint8Array(65);
    check(sigBytes.length === 65, 'KUSDT_V2_KCC20_SIG_LEN');
    witnessArg = sigBytes;
    sigOffset = 1; // 1B push opcode (0x41 for 65B)
  } else {
    throw new Error('KUSDT_V2_OWNER_SCHEME');
  }
  const full = cat(pushBytes(witnessArg), pushBytes(KCC20_DELEGATE_TAG), pushBytes(redeem));
  return {scriptHex: hex(full), sigOffset};
}

export function decodeKcc20State(raw) {
  check(raw.length === 112, 'KUSDT_V2_KCC20_STATE_LEN');
  check(raw[0] === 0x08 && raw[9] === 0x20 && raw[42] === 0x01 && raw[44] === 0x01 && raw[46] === 0x20 && raw[79] === 0x20, 'KUSDT_V2_KCC20_STATE_LAYOUT');
  return {
    amount: scriptNumber(raw.slice(1, 9)),
    owner: hex(raw.slice(10, 42)),
    ownerScheme: raw[43],
    borrowScheme: raw[45],
    borrowGuard: hex(raw.slice(47, 79)),
    extensionCommitment: hex(raw.slice(80, 112)),
  };
}

export function verifyKcc20Suffix(suffix) {
  check(suffix instanceof Uint8Array && suffix.length === KCC20_SUFFIX_LEN, 'KUSDT_V2_KCC20_SUFFIX_LEN');
  const prefix = unhex(KCC20_PREFIX_HEX);
  const h = hex(blake3(cat(le(BigInt(prefix.length), 8), prefix, le(BigInt(suffix.length), 8), suffix)));
  check(h === KCC20_EXT_TEMPLATE_HASH, 'KUSDT_V2_KCC20_TEMPLATE_HASH');
  return suffix;
}

export function extractKcc20Suffix(redeemBytes) {
  check(redeemBytes instanceof Uint8Array && redeemBytes.length === 34 + 112 + KCC20_SUFFIX_LEN, 'KUSDT_V2_KCC20_REDEEM_LEN');
  return verifyKcc20Suffix(redeemBytes.slice(34 + 112));
}

export function kcc20RedeemAndSpk(state, suffix) {
  verifyKcc20Suffix(suffix);
  const prefix = unhex(KCC20_PREFIX_HEX);
  const encoded = encodeKcc20State(state);
  const redeem = cat(prefix, encoded, suffix);
  return {redeem, scriptPubKey: p2sh(hex(blake2b256(redeem)))};
}

async function fetchJsonBounded(fetcher, url, timeoutMs = 10_000) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetcher(url, {method: 'GET', credentials: 'omit', cache: 'no-store', signal: abort.signal});
    if (!res.ok) throw new Error(`HTTP_${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Discover a P2PK owner's KCC-20 cells via Kascov (primary) / Kasvio (fallback),
 * then verify every cell's pinned template hash, state layout, P2SH hash, AND live unspent state on the user's own Kaspa node. */
const KCC20_CAND_CACHE_MS = 15_000;
const kcc20CandCacheByFetcher = new WeakMap();
const kcc20CandInflightByFetcher = new WeakMap();

function kcc20CacheMap(store, fetcher) {
  let m = store.get(fetcher);
  if (!m) {
    m = new Map();
    store.set(fetcher, m);
  }
  return m;
}

export function invalidateOwnerKcc20Cache(ownerPk, fetcher = globalThis.fetch) {
  if (typeof fetcher !== 'function') return;
  const cache = kcc20CandCacheByFetcher.get(fetcher);
  if (!cache) return;
  if (!ownerPk) {
    cache.clear();
    return;
  }
  const suffix = `:${ownerPk}`;
  for (const k of [...cache.keys()]) {
    if (k.endsWith(suffix)) cache.delete(k);
  }
}

async function fetchOwnerKcc20Candidates({ownerPk, kusdtCid, kcc20Suffix, net = null, fetcher = globalThis.fetch, bypassCache = false}) {
  if (net?.key !== 'mainnet' || typeof fetcher !== 'function') {
    return {candidates: [], source: null, discoveryError: null, fromCache: false};
  }
  const cacheKey = `${net.key}:${kusdtCid}:${ownerPk}`;
  const cache = kcc20CacheMap(kcc20CandCacheByFetcher, fetcher);
  if (!bypassCache) {
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < KCC20_CAND_CACHE_MS) {
      return {candidates: hit.candidates, source: hit.source, discoveryError: null, fromCache: true};
    }
  }
  const inflight = kcc20CacheMap(kcc20CandInflightByFetcher, fetcher);
  if (!bypassCache && inflight.has(cacheKey)) {
    return await inflight.get(cacheKey);
  }
  const task = (async () => {
    const prefixBytes = unhex(KCC20_PREFIX_HEX);
    const candidates = [];
    let source = null;
    let discoveryError = null;
    try {
      const data = await fetchJsonBounded(fetcher, `${KASCOV_MAINNET_BASE}/token/${kusdtCid}/cells?owner=00${ownerPk}&limit=1000`);
      check(data?.network === 'mainnet' && data?.token_id === kusdtCid && data?.owner === `00${ownerPk}` && Array.isArray(data.cells), 'KASCOV_RESPONSE');
      for (const cell of data.cells) {
        if (!cell || cell.is_minter !== false) continue;
        const parts = String(cell.outpoint ?? '').split(':');
        if (parts.length !== 2 || !HASH64.test(parts[0]) || !/^\d+$/.test(parts[1])) continue;
        const index = Number(parts[1]);
        if (!Number.isSafeInteger(index) || index < 0) continue;
        const rawHex = String(cell.program_hex ?? '').toLowerCase();
        if (rawHex.length !== (34 + 112 + KCC20_SUFFIX_LEN) * 2) continue;
        let redeem;
        try { redeem = unhex(rawHex); } catch { continue; }
        if (!same(redeem.slice(0, 34), prefixBytes) || !same(redeem.slice(34 + 112), kcc20Suffix)) continue;
        let st;
        try { st = decodeKcc20State(redeem.slice(34, 146)); } catch { continue; }
        if (st.owner !== ownerPk || st.ownerScheme !== KCC20_OWNER_SCHEME.P2PK_SCHNORR) continue;
        if (st.borrowScheme < 0 || st.borrowScheme > 3 || st.extensionCommitment !== ZERO32 || st.amount <= 0n) continue;
        if (cell.amount_str != null && String(cell.amount_str) !== st.amount.toString()) continue;
        const spk = p2sh(hex(blake2b256(redeem)));
        if (cell.script_hex && spk.script !== String(cell.script_hex).toLowerCase()) continue;
        candidates.push({outpoint: {transactionId: parts[0], index}, amount: st.amount, redeem, spk});
      }
      source = 'kascov';
    } catch (e) {
      discoveryError = e;
      try {
        const resp = await fetchJsonBounded(fetcher, `${KASVIO_MAINNET_BASE}/tokens/${kusdtCid}/balance?owner=${ownerPk}&scheme=00`);
        const d = resp?.data;
        check(resp?.meta?.network === 'mainnet' && d?.covenant_id === kusdtCid && d?.owner_value === ownerPk && d?.owner_scheme === 0 && Array.isArray(d.outputs), 'KASVIO_RESPONSE');
        for (const o of d.outputs) {
          if (!o || !HASH64.test(String(o.txid ?? '')) || !Number.isSafeInteger(Number(o.output_index))) continue;
          let amt;
          try { amt = BigInt(String(o.balance_raw ?? '0')); } catch { continue; }
          if (amt <= 0n) continue;
          const outpoint = {transactionId: String(o.txid).toLowerCase(), index: Number(o.output_index)};
          for (const borrowScheme of [0, 1]) {
            const {redeem, scriptPubKey: spk} = kcc20RedeemAndSpk(
              {amount: amt, owner: ownerPk, ownerScheme: KCC20_OWNER_SCHEME.P2PK_SCHNORR, borrowScheme},
              kcc20Suffix,
            );
            candidates.push({outpoint, amount: amt, redeem, spk});
          }
        }
        source = 'kasvio';
        discoveryError = null;
      } catch (e2) {
        discoveryError = e2;
      }
    }
    if (!discoveryError && source) {
      cache.set(cacheKey, {candidates, source, at: Date.now()});
    }
    return {candidates, source, discoveryError, fromCache: false};
  })().finally(() => {
    if (inflight.get(cacheKey) === task) inflight.delete(cacheKey);
  });
  if (!bypassCache) inflight.set(cacheKey, task);
  return await task;
}

export async function prefetchOwnerKcc20Candidates({ownerPk, kusdtCid, kcc20Suffix, net = null, fetcher = globalThis.fetch}) {
  if (typeof ownerPk !== 'string' || !HASH64.test(ownerPk) || typeof kusdtCid !== 'string' || !HASH64.test(kusdtCid) || !kcc20Suffix) return;
  try {
    verifyKcc20Suffix(kcc20Suffix);
    await fetchOwnerKcc20Candidates({ownerPk, kusdtCid, kcc20Suffix, net, fetcher});
  } catch {}
}

async function verifyKcc20CandidatesOnNode({rpc, candidates, kusdtCid, prefix}) {
  if (!candidates.length) return [];
  const byAddr = new Map();
  for (const cand of candidates) {
    const addr = spkToAddress(cand.spk, prefix);
    const list = byAddr.get(addr);
    if (list) list.push(cand);
    else byAddr.set(addr, [cand]);
  }
  const addrs = [...byAddr.keys()];
  const liveCells = [];
  const seen = new Set();
  for (let i = 0; i < addrs.length; i += 64) {
    const batch = addrs.slice(i, i + 64);
    try {
      const [utxos, spent] = await Promise.all([
        commonUtxosByAddresses(rpc, batch, {chunkSize: 64}),
        mempoolSpentOutpoints(rpc, batch).catch(() => new Set()),
      ]);
      const utxoByOutpoint = new Map();
      for (const u of utxos) {
        if (!u?.outpoint || u.isCoinbase || u.covenantId !== kusdtCid) continue;
        utxoByOutpoint.set(`${u.outpoint.transactionId}:${u.outpoint.index}`, u);
      }
      for (const addr of batch) {
        for (const cand of byAddr.get(addr) ?? []) {
          const key = `${cand.outpoint.transactionId}:${cand.outpoint.index}`;
          if (seen.has(key) || spent.has(key)) continue;
          const hit = utxoByOutpoint.get(key);
          if (!hit || hit.spk?.script !== cand.spk.script) continue;
          seen.add(key);
          const d = hit.daa ?? hit.utxoDaa ?? 0n;
          liveCells.push({
            outpoint: hit.outpoint,
            value: hit.value,
            spk: hit.spk ?? cand.spk,
            daa: d,
            utxoDaa: d,
            covenantId: kusdtCid,
            amount: cand.amount,
            redeem: cand.redeem,
          });
        }
      }
    } catch {}
  }
  return liveCells;
}

export async function discoverOwnerKcc20Utxos({rpc, ownerPk, kusdtCid, kcc20Suffix, net = null, fetcher = globalThis.fetch, bypassCache = false}) {
  check(typeof ownerPk === 'string' && HASH64.test(ownerPk), 'KUSDT_V2_OWNER_PK');
  check(typeof kusdtCid === 'string' && HASH64.test(kusdtCid), 'KUSDT_V2_CID');
  verifyKcc20Suffix(kcc20Suffix);
  const prefix = net?.addressPrefix ?? 'kaspa';
  let fetched = await fetchOwnerKcc20Candidates({ownerPk, kusdtCid, kcc20Suffix, net, fetcher, bypassCache});
  let liveCells = await verifyKcc20CandidatesOnNode({rpc, candidates: fetched.candidates, kusdtCid, prefix});
  if (fetched.fromCache && !liveCells.length) {
    fetched = await fetchOwnerKcc20Candidates({ownerPk, kusdtCid, kcc20Suffix, net, fetcher, bypassCache: true});
    liveCells = await verifyKcc20CandidatesOnNode({rpc, candidates: fetched.candidates, kusdtCid, prefix});
  }
  return {cells: liveCells, source: fetched.source, discoveryError: fetched.discoveryError};
}

/** Select the cleanest subset of KCC-20 cells within maxInputs (prefer single smallest cell >= cost; else largest-first). */
export function selectKcc20Cells(cells, cost, maxInputs = 3) {
  const totalBalance = cells.reduce((s, c) => s + BigInt(c.amount), 0n);
  const single = cells
    .filter(c => BigInt(c.amount) >= cost)
    .sort((a, b) => (BigInt(a.amount) < BigInt(b.amount) ? -1 : BigInt(a.amount) > BigInt(b.amount) ? 1 : 0));
  if (single.length) return {selected: [single[0]], totalBalance, maxReachable: totalBalance};
  const desc = [...cells].sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : BigInt(b.amount) < BigInt(a.amount) ? -1 : 0));
  const selected = [];
  let sum = 0n;
  for (const c of desc) {
    if (selected.length >= maxInputs) break;
    selected.push(c);
    sum += BigInt(c.amount);
    if (sum >= cost) break;
  }
  const maxReachable = desc.slice(0, maxInputs).reduce((s, c) => s + BigInt(c.amount), 0n);
  return {selected: sum >= cost ? selected : [], totalBalance, maxReachable};
}
