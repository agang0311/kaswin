/** Read-only HTTP indexer client (protocol-agnostic).
 * REST supplies discovery candidates only; all state transitions are authenticated against the user's node. */
import {check} from '../core.mjs';
import {parseJson} from '../chain/json.mjs';
import {TN10_NETWORK_ID, TN10_GENESIS, TN10_PROFILE_ID} from '../contract/protocol.mjs';

const HASH = /^[0-9a-f]{64}$/;

export function isPrunedHistoryError(e) {
  const m = String(e?.message ?? '').toLowerCase();
  return m.includes('cannot find header') || m.includes('retention root') || m.includes('pruned') || m.includes('pruning');
}

export function indexerBase(text) {
  let u;
  try { u = new URL(String(text).trim()); }
  catch { throw new Error('INDEXER_URL'); }
  check(['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash, 'INDEXER_URL');
  return u.href.replace(/\/+$/, '');
}

export function scope(value, {networkId = TN10_NETWORK_ID, genesisHash = TN10_GENESIS, profileId = TN10_PROFILE_ID, profileIds = null, requireProfile = true} = {}) {
  const allowed = profileIds ? new Set(profileIds) : new Set([profileId]);
  const profilesMatch = Array.isArray(value?.profiles) && value.profiles.some(p => p && typeof p.profileId === 'string' && allowed.has(p.profileId));
  const profileOk = requireProfile ? ((typeof value?.profileId === 'string' && allowed.has(value.profileId)) || profilesMatch) : true;
  check(value && value.schema === 1 && value.network === networkId && value.genesisHash === genesisHash && profileOk, 'INDEXER_SCOPE');
  check(value.stale !== true, 'INDEXER_STALE');
  return value;
}

function checkOptionalSummaryExtensions(entry) {
  if (!entry || typeof entry !== 'object') return;
  if (entry.protocolId != null) check(typeof entry.protocolId === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.protocolId), 'INDEXER_RESPONSE_INVALID');
  if (entry.profileId != null) check(typeof entry.profileId === 'string' && HASH.test(entry.profileId), 'INDEXER_RESPONSE_INVALID');
  if (entry.asset != null) {
    const a = entry.asset;
    check(
      typeof a === 'object' && ['KAS', 'KCC20'].includes(a.kind)
      && typeof a.symbol === 'string' && a.symbol.length >= 1 && a.symbol.length <= 16
      && Number.isInteger(a.decimals) && a.decimals >= 0 && a.decimals <= 18,
      'INDEXER_RESPONSE_INVALID',
    );
    if (a.kind === 'KCC20') {
      const tid = typeof a.tokenCovenantId === 'string' ? a.tokenCovenantId : (typeof a.assetCid === 'string' ? a.assetCid : null);
      check(typeof tid === 'string' && HASH.test(tid), 'INDEXER_RESPONSE_INVALID');
      if (a.tokenCovenantId == null) a.tokenCovenantId = tid;
    }
  }
  if (entry.settlementProgress != null) {
    const p = entry.settlementProgress;
    check(typeof p === 'object' && Number.isSafeInteger(p.done) && p.done >= 0 && Number.isSafeInteger(p.total) && p.total >= p.done, 'INDEXER_RESPONSE_INVALID');
  }
  if (entry.protocolData != null) check(typeof entry.protocolData === 'object' && !Array.isArray(entry.protocolData), 'INDEXER_RESPONSE_INVALID');
}

export function createIndexerClient({baseUrl, fetchImpl = globalThis.fetch, timeoutMs = 12000, networkId = TN10_NETWORK_ID, genesisHash = TN10_GENESIS, profileId = TN10_PROFILE_ID, profileIds = null}) {
  const base = indexerBase(baseUrl);
  const allowedProfiles = profileIds ? [...new Set([profileId, ...profileIds])] : [profileId];
  async function get(path, {maxBytes = 16_000_000, reqTimeoutMs = timeoutMs, requireProfile = true} = {}) {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), reqTimeoutMs);
    try {
      const response = await fetchImpl(base + path, {method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: abort.signal});
      if (response.status === 404) throw new Error('INDEXER_NOT_FOUND');
      check(response.ok, 'INDEXER_UNAVAILABLE');
      const length = response.headers?.get('content-length');
      check(!length || (/^[0-9]+$/.test(length) && BigInt(length) <= BigInt(maxBytes)), 'INDEXER_RESPONSE_SIZE');
      const reader = response.body?.getReader();
      let text;
      if (reader) {
        let size = 0, finished = false;
        const chunks = [], decoder = new TextDecoder();
        try {
          for (;;) {
            const {done, value} = await reader.read();
            if (done) { finished = true; break; }
            size += value.byteLength;
            check(size <= maxBytes, 'INDEXER_RESPONSE_SIZE');
            chunks.push(decoder.decode(value, {stream: true}));
          }
          text = chunks.join('') + decoder.decode();
        } finally {
          if (!finished) await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      } else {
        text = await response.text();
        check(new TextEncoder().encode(text).length <= maxBytes, 'INDEXER_RESPONSE_SIZE');
      }
      let value;
      try { value = parseJson(text); }
      catch { throw new Error('INDEXER_RESPONSE_INVALID'); }
      return scope(value, {networkId, genesisHash, profileId, profileIds: allowedProfiles, requireProfile});
    } catch (e) {
      if (abort.signal.aborted) throw new Error('INDEXER_TIMEOUT');
      if (e?.message?.startsWith('INDEXER_')) throw e;
      throw new Error('INDEXER_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
    }
  }
  const inflightExports = new Map(), recentExports = new Map();
  return Object.freeze({
    base,
    async info() {
      const value = await get('/info');
      check(value.readOnly === true, 'INDEXER_SCOPE');
      if (value.profiles != null) {
        check(Array.isArray(value.profiles), 'INDEXER_RESPONSE_INVALID');
        for (const p of value.profiles) {
          check(
            p && typeof p === 'object'
            && typeof p.protocolId === 'string' && p.protocolId.length >= 1 && p.protocolId.length <= 64
            && typeof p.profileId === 'string' && HASH.test(p.profileId),
            'INDEXER_RESPONSE_INVALID',
          );
        }
      }
      return value;
    },
    async rounds({cursor = null, limit = 30, protocol = null} = {}) {
      check(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'INDEXER_PAGE_LIMIT');
      const query = new URLSearchParams({limit: String(limit)});
      if (cursor !== null) { check(typeof cursor === 'string' && cursor.length <= 2048, 'INDEXER_CURSOR'); query.set('cursor', cursor); }
      if (protocol !== null) { check(typeof protocol === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(protocol), 'INDEXER_PROTOCOL'); query.set('protocol', protocol); }
      const value = await get('/rounds?' + query, {requireProfile: !protocol});
      check(Array.isArray(value.rounds) && value.rounds.length <= limit, 'INDEXER_RESPONSE_INVALID');
      value.rounds.forEach(r => { check(r && HASH.test(r.cid), 'INDEXER_RESPONSE_INVALID'); checkOptionalSummaryExtensions(r); });
      check(value.nextCursor == null || (typeof value.nextCursor === 'string' && value.nextCursor.length <= 2048), 'INDEXER_RESPONSE_INVALID');
      return {...value, nextCursor: value.nextCursor ?? null};
    },
    async roundDetail(cid) {
      check(HASH.test(cid), 'INDEXER_CID');
      const value = await get(`/rounds/${cid}`, {requireProfile: false});
      check(value.cid === cid && value.summary && typeof value.summary === 'object', 'INDEXER_RESPONSE_INVALID');
      checkOptionalSummaryExtensions(value.summary);
      if (value.protocolData != null) check(typeof value.protocolData === 'object' && !Array.isArray(value.protocolData), 'INDEXER_RESPONSE_INVALID');
      if (value.receipts != null) check(Array.isArray(value.receipts), 'INDEXER_RESPONSE_INVALID');
      return value;
    },
    async roundHistory(cid, {cursor = null, limit = 200} = {}) {
      check(HASH.test(cid), 'INDEXER_CID');
      check(Number.isInteger(limit) && limit >= 1 && limit <= 200, 'INDEXER_PAGE_LIMIT');
      const q = new URLSearchParams({limit: String(limit)});
      if (cursor !== null) { check(typeof cursor === 'string' && cursor.length <= 2048, 'INDEXER_CURSOR'); q.set('cursor', cursor); }
      const value = await get(`/rounds/${cid}/history?${q}`, {requireProfile: false});
      check(value.cid === cid && Array.isArray(value.events), 'INDEXER_RESPONSE_INVALID');
      return {...value, nextCursor: value.nextCursor ?? value.next ?? null};
    },
    exportRound(cid, {sinceTxid = null, sinceStep = null} = {}) {
      check(HASH.test(cid), 'INDEXER_CID');
      const hasSince = sinceTxid != null && HASH.test(sinceTxid);
      const q = new URLSearchParams();
      if (hasSince) {
        q.set('sinceTxid', sinceTxid);
        if (Number.isSafeInteger(sinceStep) && sinceStep >= 0) q.set('sinceStep', String(sinceStep));
      }
      const key = hasSince ? `${cid}:${sinceTxid}:${sinceStep ?? ''}` : cid;
      const hit = inflightExports.get(key);
      if (hit) return hit;
      if (!hasSince) {
        const cached = recentExports.get(cid);
        if (cached && Date.now() - cached.at < 20000) return Promise.resolve(cached.value);
      }
      const path = `/rounds/${cid}/export` + (hasSince ? `?${q}` : '');
      const p = get(path, {maxBytes: 64_000_000, reqTimeoutMs: Math.max(timeoutMs, 45000)}).then(value => {
        const mode = value.mode ?? 'full';
        check(value.cid === cid && HASH.test(value.head?.txid) && HASH.test(value.head?.acceptingBlock), 'INDEXER_RESPONSE_INVALID');
        if (mode === 'unchanged' || mode === 'ahead') {
          // lightweight confirmation without transferring snapshot
        } else if (mode === 'delta') {
          check(value.delta && typeof value.delta === 'object' && HASH.test(value.base?.txid) && Number.isSafeInteger(value.base?.step), 'INDEXER_RESPONSE_INVALID');
        } else if (mode === 'full') {
          check(typeof value.roundText === 'string', 'INDEXER_RESPONSE_INVALID');
          if (!hasSince) {
            if (recentExports.size >= 8) recentExports.delete(recentExports.keys().next().value);
            recentExports.set(cid, {at: Date.now(), value});
          }
        } else throw new Error('INDEXER_RESPONSE_INVALID');
        return value;
      }).finally(() => { inflightExports.delete(key); });
      inflightExports.set(key, p);
      return p;
    },
    async resolveTxid(txid) {
      check(HASH.test(txid), 'INDEXER_TXID');
      const value = await get(`/txid/${txid}`, {requireProfile: false});
      check(HASH.test(value.cid), 'INDEXER_RESPONSE_INVALID');
      return value.cid;
    },
    async walletActivity(pk, {profileId: filterProfileId = null} = {}) {
      check(HASH.test(pk), 'INDEXER_PK');
      const q = new URLSearchParams();
      if (filterProfileId) { check(HASH.test(filterProfileId), 'INDEXER_PROFILE_ID'); q.set('profileId', filterProfileId); }
      const value = await get(`/wallets/${pk}/activity` + (q.size ? `?${q}` : ''), {requireProfile: false});
      check(value && Array.isArray(value.activities), 'INDEXER_RESPONSE_INVALID');
      value.activities.forEach(a => { check(a && HASH.test(a.cid), 'INDEXER_RESPONSE_INVALID'); checkOptionalSummaryExtensions(a); });
      return value;
    },
    async covenant(cid) {
      check(HASH.test(cid), 'INDEXER_CID');
      const value = await get(`/covenants/${cid}`, {requireProfile: false});
      check(value && value.covenant && typeof value.covenant === 'object', 'INDEXER_RESPONSE_INVALID');
      return value;
    },
  });
}
