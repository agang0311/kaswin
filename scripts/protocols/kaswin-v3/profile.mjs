/** Profile loader and script-frame helpers for Kaswin v3 (11-template acyclic DAG). */
import {blake2b256, check, hex, p2sh, same, scriptFor, scriptPushes, templateHash, unhex} from '../../core.mjs';
import {
  decodeAnyV3State,
  encodeFactoryState,
  encodeManagerCollectOrSealedState,
  encodeManagerSettleState,
  encodeManagerOpenState,
  encodeShardFrozenState,
  encodeShardOpenState,
} from './codec.mjs';
import {
  FROZEN_V3_TEMPLATE_HASHES,
  KASWIN_V3_TEMPLATE_ORDER,
  ROLE,
  isKasAssetCid,
} from './constants.mjs';

export const TEMPLATE_CONTRACT_NAMES = Object.freeze({
  s_frozen: 'KaswinV3ShardFrozen',
  m_settle_kas: 'KaswinV3ManagerSettleKas',
  m_settle_kcc20: 'KaswinV3ManagerSettleKcc20',
  s_open_kas: 'KaswinV3ShardOpenKas',
  s_open_kcc20: 'KaswinV3ShardOpenKcc20',
  m_sealed: 'KaswinV3ManagerSealed',
  m_collect_kas: 'KaswinV3ManagerCollectKas',
  m_collect_kcc20: 'KaswinV3ManagerCollectKcc20',
  m_open_kas: 'KaswinV3ManagerOpenKas',
  m_open_kcc20: 'KaswinV3ManagerOpenKcc20',
  factory: 'KaswinV3Factory',
});

export function parseKaswinV3Frame(name, artifactJson, expectedHash = null) {
  const doc = typeof artifactJson === 'string' ? JSON.parse(artifactJson) : artifactJson;
  const contractName = TEMPLATE_CONTRACT_NAMES[name];
  check(contractName, `KASWIN_V3_UNKNOWN_TEMPLATE:${name}`);
  let tail;
  let dispatchTag;
  if (doc && (doc.tail instanceof Uint8Array || typeof doc.tailHex === 'string') && typeof doc.dispatchTag === 'string') {
    tail = doc.tail instanceof Uint8Array ? doc.tail : unhex(doc.tailHex);
    dispatchTag = doc.dispatchTag;
  } else {
    const c = doc?.contracts?.[contractName];
    check(c && c.compiled && Array.isArray(c.compiled.bytecode), `KASWIN_V3_ARTIFACT:${name}`);
    const span = c.compiled.state_span;
    check(span && Number.isInteger(span.offset) && Number.isInteger(span.len), `KASWIN_V3_SPAN:${name}`);
    const tailStart = span.offset + span.len;
    const bytecode = Uint8Array.from(c.compiled.bytecode);
    tail = bytecode.slice(tailStart);
    const spend = c.entries?.spend;
    check(spend && typeof spend.dispatch_tag === 'string', `KASWIN_V3_DISPATCH_TAG:${name}`);
    dispatchTag = spend.dispatch_tag;
  }
  check(tail.length > 0 && tail[0] === 0x6c, `KASWIN_V3_TAIL_BOUNDARY:${name}`);
  const hash = templateHash(tail);
  if (expectedHash) check(hash === expectedHash, `KASWIN_V3_HASH_MISMATCH:${name}`);
  unhex(dispatchTag, 4);
  return Object.freeze({
    name,
    contractName,
    tail,
    templateHash: hash,
    dispatchTag,
  });
}

export function loadKaswinV3Profile(
  artifacts,
  {kaswinCid = null, expectedHashes = FROZEN_V3_TEMPLATE_HASHES, status = 'UNVALIDATED'} = {},
) {
  if (kaswinCid !== null) {
    check(typeof kaswinCid === 'string' && /^[0-9a-f]{64}$/.test(kaswinCid), 'KASWIN_V3_CID');
  }
  const frames = {};
  for (const name of KASWIN_V3_TEMPLATE_ORDER) {
    check(artifacts && artifacts[name] != null, `KASWIN_V3_MISSING_ARTIFACT:${name}`);
    frames[name] = parseKaswinV3Frame(name, artifacts[name], expectedHashes?.[name] ?? null);
  }
  return Object.freeze({
    id: frames.factory.templateHash,
    protocol: 'kaswin-v3',
    kaswinCid,
    status,
    frames: Object.freeze(frames),
  });
}

export function templateNameForState(state) {
  const role = state?.role ?? state?.stage;
  const isKas = isKasAssetCid(state?.assetCid);
  switch (role) {
    case ROLE.FACTORY: return 'factory';
    case ROLE.M_OPEN: return isKas ? 'm_open_kas' : 'm_open_kcc20';
    case ROLE.M_COLLECT: return isKas ? 'm_collect_kas' : 'm_collect_kcc20';
    case ROLE.M_SEALED: return 'm_sealed';
    case ROLE.M_SETTLE: return isKas ? 'm_settle_kas' : 'm_settle_kcc20';
    case ROLE.S_OPEN: return isKas ? 's_open_kas' : 's_open_kcc20';
    case ROLE.S_FROZEN: return 's_frozen';
    default: throw new Error(`KASWIN_V3_UNKNOWN_ROLE:${role}`);
  }
}

export function encodeKaswinV3State(state) {
  const role = state?.role ?? state?.stage;
  switch (role) {
    case ROLE.FACTORY: return encodeFactoryState(state);
    case ROLE.M_OPEN: return encodeManagerOpenState(state);
    case ROLE.M_COLLECT:
    case ROLE.M_SEALED: return encodeManagerCollectOrSealedState(state);
    case ROLE.M_SETTLE: return encodeManagerSettleState(state);
    case ROLE.S_OPEN: return encodeShardOpenState(state);
    case ROLE.S_FROZEN: return encodeShardFrozenState(state);
    default: throw new Error(`KASWIN_V3_UNKNOWN_ROLE:${role}`);
  }
}

export function redeemForState(state, profile) {
  const name = templateNameForState(state);
  const frame = profile.frames[name];
  check(frame, `KASWIN_V3_FRAME:${name}`);
  return scriptFor(encodeKaswinV3State(state), frame.tail);
}

export function scriptPubKeyForState(state, profile) {
  return p2sh(hex(blake2b256(redeemForState(state, profile))));
}

/** Verify a raw P2SH redeemScript against the 14 Kaswin v3 templates and decode its canonical state.
 * expectedKind: null | 'factory' | 'manager' | 'root' (factory or manager) | 'shard'. */
export function verifyKaswinV3Redeem(raw, profile, expectedKind = null) {
  const bytes = typeof raw === 'string' ? unhex(raw) : raw;
  check(bytes instanceof Uint8Array && bytes.length >= 2 && bytes[0] === 0x6b, 'KASWIN_V3_REDEEM_PREFIX');
  for (const name of KASWIN_V3_TEMPLATE_ORDER) {
    const frame = profile.frames[name];
    if (bytes.length <= frame.tail.length + 1) continue;
    const tailOffset = bytes.length - frame.tail.length;
    if (!same(bytes.slice(tailOffset), frame.tail)) continue;
    const statePushes = scriptPushes(bytes.slice(1, tailOffset));
    if (statePushes.length !== 1) continue;
    const stateBytes = statePushes[0];
    const isFactory = name === 'factory';
    const isManager = name.startsWith('m_');
    const isShard = name.startsWith('s_');
    if (expectedKind === 'factory' && !isFactory) throw new Error('KASWIN_V3_EXPECTED_FACTORY');
    if (expectedKind === 'manager' && !isManager) throw new Error('KASWIN_V3_EXPECTED_MANAGER');
    if (expectedKind === 'root' && !(isFactory || isManager)) throw new Error('KASWIN_V3_EXPECTED_ROOT');
    if (expectedKind === 'shard' && !isShard) throw new Error('KASWIN_V3_EXPECTED_SHARD');
    const state = decodeAnyV3State(stateBytes);
    check(templateNameForState(state) === name, 'KASWIN_V3_ROLE_TEMPLATE_MISMATCH');
    check(same(redeemForState(state, profile), bytes), 'KASWIN_V3_NONCANONICAL_REDEEM');
    return {name, state, stateBytes, redeem: bytes, scriptPubKey: p2sh(hex(blake2b256(bytes)))};
  }
  throw new Error('KASWIN_V3_UNRECOGNIZED_REDEEM');
}
