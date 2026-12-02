/** Build-time loader for installed covenant protocol artifacts (Kaswin v3 only, v0.1.4+). */
import fs from 'node:fs/promises';
import path from 'node:path';
import {deflateRawSync} from 'node:zlib';

export async function loadInstalledProtocolBundles(root, defaultNet, {pack = false} = {}) {
  const {verifyKcc20Suffix} = await import('../scripts/protocols/kcc20-core.mjs');
  const {loadKaswinV3Profile} = await import('../scripts/protocols/kaswin-v3/profile.mjs');
  const {unhex} = await import('../scripts/core.mjs');

  const kcc20SuffixRaw = JSON.parse(await fs.readFile(path.join(root, 'contracts/kusdt-v2/artifacts/kcc20-suffix.json'), 'utf8'));
  const kcc20SuffixBytes = verifyKcc20Suffix(unhex(kcc20SuffixRaw.suffixHex));

  // Kaswin v3 (unified 11-template M_SETTLE DAG, KAS + KCC-20, 1024 parallel shards, 4-slot Factory)
  const v3PinsRaw = JSON.parse(await fs.readFile(path.join(root, 'contracts/kaswin-v3/artifacts/template-pins.json'), 'utf8'));
  const v3NetPinsRaw = JSON.parse(await fs.readFile(path.join(root, 'contracts/kaswin-v3/artifacts/network-pins.json'), 'utf8'));
  const v3Artifacts = {};
  const v3ExpectedHashes = {};
  for (const name of v3PinsRaw.order) {
    v3Artifacts[name] = JSON.parse(await fs.readFile(path.join(root, `contracts/kaswin-v3/artifacts/${name}.json`), 'utf8'));
    v3ExpectedHashes[name] = v3PinsRaw.templates[name].templateHash;
  }
  const v3Profile = loadKaswinV3Profile(v3Artifacts, {
    expectedHashes: v3ExpectedHashes,
  });

  let v3Bundle;
  if (pack) {
    // Pack the 11 verified template tails + KCC-20 suffix into one deflate-raw blob (~9.8 KB b64 vs ~185 KB JSON).
    // Browser startup inflates and still re-verifies every templateHash & BLAKE3 suffix hash before use.
    const frames = [];
    const chunks = [];
    for (const name of v3PinsRaw.order) {
      const fr = v3Profile.frames[name];
      frames.push([name, fr.tail.length, fr.dispatchTag]);
      chunks.push(Buffer.from(fr.tail));
    }
    chunks.push(Buffer.from(kcc20SuffixBytes));
    const b64 = deflateRawSync(Buffer.concat(chunks), {level: 9}).toString('base64');
    v3Bundle = {
      id: 'kaswin-v3',
      expectedProfileId: v3Profile.id,
      packed: {frames, kcc20SuffixLen: kcc20SuffixBytes.length, b64},
      pins: {templates: v3ExpectedHashes},
      networkPins: v3NetPinsRaw.networks ?? {},
      knownAssets: v3NetPinsRaw.knownAssets ?? {},
    };
  } else {
    v3Bundle = {
      id: 'kaswin-v3',
      expectedProfileId: v3Profile.id,
      artifacts: v3Artifacts,
      pins: {templates: v3ExpectedHashes},
      networkPins: v3NetPinsRaw.networks ?? {},
      knownAssets: v3NetPinsRaw.knownAssets ?? {},
      kcc20SuffixHex: kcc20SuffixRaw.suffixHex,
    };
  }

  const protocolBundles = [v3Bundle];

  const contractInputPaths = [
    'build/protocol-bundles.mjs',
    'contracts/kusdt-v2/artifacts/kcc20-suffix.json',
    'contracts/kaswin-v3/artifacts/template-pins.json',
    'contracts/kaswin-v3/artifacts/network-pins.json',
    ...v3PinsRaw.order.flatMap(n => [`contracts/kaswin-v3/artifacts/${n}.json`, `contracts/kaswin-v3/${n}.sil`]),
  ];

  const compatibleProfiles = [
    {protocolId: 'kaswin-v3', name: `${defaultNet.unit} (Kaswin v3)`, asset: defaultNet.unit, profileId: v3Profile.id},
  ];

  return {
    protocolBundles,
    defaultCreateProfileId: v3Profile.id,
    defaultUiCreateId: 'kaswin-v3',
    primaryProfileId: v3Profile.id,
    primaryVersion: 'Kaswin v3',
    evidence: 'TN10_VERIFIED_UNAUDITED',
    compatibleProfiles,
    contractInputPaths,
  };
}
