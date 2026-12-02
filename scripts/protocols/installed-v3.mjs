/** Slim browser-only protocol factory registry (Kaswin v3 only).
 * Avoids pulling legacy rolling-v1 and kusdt-v2 adapters into the single-file web bundle while
 * scripts/protocols/installed.mjs remains intact for multi-protocol unit tests. */
import {check, unhex} from '../core.mjs';
import {createProtocolRegistry} from './registry.mjs';
import {loadKaswinV3Profile} from './kaswin-v3/profile.mjs';
import {createKaswinV3Adapter} from './kaswin-v3.mjs';

function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function inflateDeflateRaw(compressed) {
  check(typeof DecompressionStream === 'function', 'DECOMPRESSION_STREAM_UNAVAILABLE');
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writeP = writer.write(compressed).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writeP;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Inflate any build-time deflate-raw packed contract blobs inside `bundles` before registry creation.
 * Every inflated template tail & KCC-20 suffix is still cryptographically hash-verified by loadKaswinV3Profile / verifyKcc20Suffix. */
export async function inflateProtocolBundles(bundles) {
  return Promise.all(bundles.map(async b => {
    if (!b?.packed?.b64) return b;
    const raw = await inflateDeflateRaw(decodeBase64(b.packed.b64));
    let off = 0;
    const artifacts = {};
    for (const [name, len, dispatchTag] of b.packed.frames) {
      check(off + len <= raw.length, `PACKED_FRAME_BOUNDS:${name}`);
      artifacts[name] = {tail: raw.slice(off, off + len), dispatchTag};
      off += len;
    }
    const suffixLen = Number(b.packed.kcc20SuffixLen ?? 0);
    let kcc20SuffixBytes = null;
    if (suffixLen > 0) {
      check(off + suffixLen === raw.length, 'PACKED_SUFFIX_BOUNDS');
      kcc20SuffixBytes = raw.slice(off, off + suffixLen);
    } else {
      check(off === raw.length, 'PACKED_TRAILING_BYTES');
    }
    return {...b, artifacts, kcc20SuffixBytes};
  }));
}

export function buildProtocolRegistryFromBundles(bundles, opts = {}) {
  const adapters = bundles.map(b => {
    if (b.id !== 'kaswin-v3') throw new Error(`UNKNOWN_PROTOCOL_BUNDLE:${b.id}`);
    const profile = loadKaswinV3Profile(b.artifacts, {
      expectedHashes: b.pins.templates,
    });
    if (b.expectedProfileId && profile.id !== b.expectedProfileId) throw new Error('PROFILE_ID');
    const kcc20Suffix = b.kcc20SuffixBytes
      ? b.kcc20SuffixBytes
      : (b.kcc20SuffixHex ? unhex(b.kcc20SuffixHex) : null);
    return createKaswinV3Adapter({
      profile,
      kaswinCid: b.pins?.kaswinCid ?? null,
      networkPins: b.networkPins ?? null,
      knownAssets: b.knownAssets ?? null,
      kcc20Suffix,
    });
  });
  return createProtocolRegistry(adapters, opts);
}
