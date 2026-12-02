/** TN10 Indexer-mode full E2E runner for Kaswin v3 (ordinary public TN10 node + KCI indexer, no PR #1152/#1164 needed).
 *
 * Explicitly invoked only (never runs on import). Uses only the three pre-existing TN10 test wallets
 * (`creator`, `buyer1`, `buyer2`) under the shared wallet lock, persists every signed intent before broadcast,
 * records real txid / acceptingBlock / acceptingDaa / mass / fee, and never fabricates acceptance.
 *
 * Usage:
 *   node tests/contracts/kaswin-v3-tn10-e2e.mjs --preflight [--node=<wss>] [--indexer=<url>]
 *   node tests/contracts/kaswin-v3-tn10-e2e.mjs --execute --suite=all [--kaswin-cid=<64hex>] [--node=<wss>] [--indexer=<url>]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {TN10} from '../../scripts/chain/tn10.mjs';
import {NodeLink} from '../../scripts/chain/nodes.mjs';
import {commonUtxos, getAssetUtxos} from '../../scripts/chain/chain.mjs';
import {createIndexerClient} from '../../scripts/round/indexer-client.mjs';
import {createCliSubmitPermit} from '../../scripts/release-safety.mjs';
import {loadInstalledProtocolBundles} from '../../build/protocol-bundles.mjs';
import {buildProtocolRegistryFromBundles} from '../../scripts/protocols/installed.mjs';
import {
  buildFactoryGenesisTx,
  DECISION,
  DRAW_DELAY_DAA,
  FACTORY_DEPOSIT,
  FACTORY_SLOTS,
  KASWIN_V3_PROTOCOL_ID,
  ROLE,
} from '../../scripts/protocols/kaswin-v3/index.mjs';
import {openTestSigner, publicWallets} from './test-signer.mjs';
import {acquireWalletLock} from '../web/lock.mjs';
import {check, hex} from '../../scripts/core.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OUT_BASE = path.join(ROOT, 'tests/output/kaswin-v3-tn10-e2e');
const HASH64 = /^[0-9a-f]{64}$/;
const DEFAULT_INDEXER = 'http://127.0.0.1:8788/tn10';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function jsonSafe(v) {
  return JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? hex(x) : x), 2) + '\n';
}

function parseArgs(argv) {
  const args = new Set(argv);
  const flag = k => argv.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? null;
  return {
    preflight: args.has('--preflight'),
    execute: args.has('--execute'),
    suite: flag('suite') ?? 'all',
    resumePayoutCid: flag('resume-payout')?.toLowerCase() ?? null,
    node: flag('node'),
    indexer: flag('indexer') ?? DEFAULT_INDEXER,
    kaswinCid: flag('kaswin-cid')?.toLowerCase() ?? null,
    closeOffsetDaa: Number(flag('close-offset-daa') ?? 120), // ~12s at 10 BPS
    priceSompi: BigInt(flag('price-sompi') ?? 100_000_000n), // 1 TKAS minimum
  };
}

async function connectPublicTn10(preferredUrl = null) {
  const urls = preferredUrl ? [preferredUrl, ...TN10.nodes] : [...TN10.nodes];
  const link = new NodeLink(urls, {net: TN10, verifyDag: true, timeoutMs: 25_000, stepMs: 25_000, readAttempts: 3, heartbeat: true});
  await link.connect();
  const rawCall = link.call.bind(link);
  link.supportsCovenantRpc = false;
  link.url = link.status().nodes[0]?.url ?? urls[0];
  link.call = (method, params = {}, timeoutMs = 25_000, opts = {}) => {
    if (method === 'submitTransaction') {
      return rawCall(method, params, timeoutMs, {...opts, submitPermit: createCliSubmitPermit(TN10, () => true)});
    }
    return rawCall(method, params, timeoutMs, opts);
  };
  return link;
}

async function waitForUtxoAcceptance(rpc, txid, outputs, prefix = 'kaspatest', timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  const {spkToAddress} = await import('../../scripts/wallet/address.mjs');
  const addrs = [];
  for (const out of (outputs ?? []).slice(0, 4)) {
    if (!out?.scriptPublicKey) continue;
    try {
      const a = spkToAddress(out.scriptPublicKey, prefix);
      if (!addrs.includes(a)) addrs.push(a);
    } catch {}
  }
  while (Date.now() < deadline) {
    for (const a of addrs) {
      try {
        const list = await commonUtxos(rpc, a);
        const hit = list.find(u => u.outpoint?.transactionId === txid);
        if (hit) return {accepted: true, acceptingDaa: BigInt(hit.daa ?? hit.utxoDaa ?? 0n), via: 'node-utxo'};
      } catch {}
    }
    try {
      const res = await fetch(`${TN10.rest}/transactions/${txid}?inputs=false&outputs=false`, {cache: 'no-store'});
      if (res.ok) {
        const j = await res.json();
        if (j?.is_accepted && HASH64.test(String(j.accepting_block_hash ?? '').toLowerCase())) {
          return {
            accepted: true,
            acceptingBlock: String(j.accepting_block_hash).toLowerCase(),
            acceptingDaa: BigInt(j.accepting_block_blue_score ?? 0),
            via: 'rest',
          };
        }
      }
    } catch {}
    await sleep(1500);
  }
  throw new Error(`ACCEPTANCE_TIMEOUT:${txid}`);
}

async function waitForDaa(rpc, targetDaa, label, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cur = await rpc.currentDaa();
    if (cur >= targetDaa) return cur;
    const rem = targetDaa - cur;
    console.log(`[wait] ${label}: currentDaa=${cur}, target=${targetDaa}, remaining=${rem}`);
    await sleep(Math.min(5000, Math.max(1500, Number(rem) * 110)));
  }
  throw new Error(`DAA_WAIT_TIMEOUT:${label}:${targetDaa}`);
}

async function waitForKciCondition(fn, label, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await sleep(2000);
  }
  throw new Error(`KCI_WAIT_TIMEOUT:${label}:${lastErr?.message ?? 'condition false'}`);
}

async function loadV3Adapter(kaswinCid = null) {
  const loaded = await loadInstalledProtocolBundles(ROOT, TN10);
  const bundles = loaded.protocolBundles.map(b => (
    b.id === KASWIN_V3_PROTOCOL_ID && kaswinCid
      ? {...b, pins: {...b.pins, kaswinCid}, networkPins: {...(b.networkPins ?? {}), tn10: {kaswinCid}}}
      : b
  ));
  const registry = buildProtocolRegistryFromBundles(bundles, {
    defaultCreateProfileId: loaded.defaultCreateProfileId,
    defaultUiCreateId: KASWIN_V3_PROTOCOL_ID,
  });
  return {registry, v3: registry.getById(KASWIN_V3_PROTOCOL_ID)};
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  check(opts.preflight || opts.execute, 'Specify --preflight or --execute');

  const {registry, v3} = await loadV3Adapter(opts.kaswinCid);
  const conn = await connectPublicTn10(opts.node);
  const indexer = createIndexerClient({
    baseUrl: opts.indexer,
    networkId: TN10.networkId,
    genesisHash: TN10.genesis,
    profileId: v3.profileId,
    profileIds: registry.profileIds(),
  });

  try {
    const [curDaa, kciInfo] = await Promise.all([conn.currentDaa(), indexer.info()]);
    const hasV3Profile = Array.isArray(kciInfo.profiles) && kciInfo.profiles.some(p => p.profileId === v3.profileId);
    const balances = {};
    for (const w of publicWallets()) {
      const utxos = await getAssetUtxos(conn, w.address, {kind: 'KAS', symbol: 'TKAS', decimals: 8, tokenCovenantId: null});
      const sum = utxos.reduce((s, u) => s + BigInt(u.value), 0n);
      balances[w.role] = {address: w.address, utxos: utxos.length, sompi: sum.toString(), tkas: (Number(sum) / 1e8).toFixed(4)};
    }
    const preflightReport = {
      mode: 'indexer-public-node',
      node: conn.url,
      currentDaa: curDaa.toString(),
      indexer: opts.indexer,
      kciProfiles: kciInfo.profiles ?? [],
      hasV3Profile,
      v3ProfileId: v3.profileId,
      balances,
    };
    console.log(jsonSafe(preflightReport));
    if (opts.preflight) return;

    check(hasV3Profile, `KCI_MISSING_KASWIN_V3_PROFILE:${v3.profileId}`);

    const runId = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = path.join(OUT_BASE, runId);
    await fs.mkdir(outDir, {recursive: true, mode: 0o700});
    const txs = [];
    let stepSeq = 0;

    const lockDir = path.join(ROOT, 'tests/output/rolling-runs');
    const walletLocks = ['creator', 'b1', 'b2'].map(role => acquireWalletLock(lockDir, role, `kaswin-v3-tn10-e2e ${role}`));
    const releaseLock = () => { for (const rel of walletLocks) rel(); };
    const creator = await openTestSigner('creator', TN10.networkId);
    const buyer1 = await openTestSigner('buyer1', TN10.networkId);
    const buyer2 = await openTestSigner('buyer2', TN10.networkId);
    const walletsByKey = new Map([
      [creator.key, creator],
      [buyer1.key, buyer1],
      [buyer2.key, buyer2],
    ]);

    const recordAndSubmit = async ({scenario, action, signer, prepared, adapter = v3}) => {
      stepSeq += 1;
      const intentFile = path.join(outDir, `${String(stepSeq).padStart(3, '0')}-${scenario}-${action}.json`);
      const signed = await adapter.signAndRecord({rpc: conn, wallet: signer, prepared});
      const intent = adapter.buildPreparedIntent({prepared, signed, wallet: signer, network: TN10.networkId});
      await fs.writeFile(intentFile, jsonSafe({scenario, action, txid: signed.txid, fee: prepared.fee, mass: prepared.mass ?? null, intent}), {mode: 0o600});
      await adapter.submitIntent(conn, intent, {network: TN10.networkId});
      const acc = await waitForUtxoAcceptance(conn, signed.txid, signed.transaction.outputs, TN10.addressPrefix);
      let acceptingBlock = acc.acceptingBlock ?? null;
      if (!acceptingBlock) {
        try {
          const r = await fetch(`${TN10.rest}/transactions/${signed.txid}?inputs=false&outputs=false`, {cache: 'no-store'});
          if (r.ok) {
            const j = await r.json();
            if (HASH64.test(String(j?.accepting_block_hash ?? '').toLowerCase())) acceptingBlock = String(j.accepting_block_hash).toLowerCase();
          }
        } catch {}
      }
      const entry = {
        step: stepSeq,
        scenario,
        action,
        txid: signed.txid,
        accepted: true,
        acceptingDaa: acc.acceptingDaa.toString(),
        acceptingBlock,
        feeSompi: String(prepared.fee ?? 0n),
        mass: prepared.mass ?? null,
        zeroFundingInputs: (prepared.authorizedInputIndices ?? []).length === 0,
      };
      txs.push(entry);
      console.log(`[ok] #${stepSeq} ${scenario}/${action} txid=${entry.txid} fee=${entry.feeSompi} daa=${entry.acceptingDaa}`);
      return {signed, acc, entry};
    };

    try {
      // 0) Ensure FACTORY_GENESIS exists and is indexed by KCI
      let kaswinCid = opts.kaswinCid;
      if (!kaswinCid) {
        const fundUtxos = (await getAssetUtxos(conn, creator.address, {kind: 'KAS', symbol: 'TKAS', decimals: 8, tokenCovenantId: null}))
          .sort((a, b) => (b.value > a.value ? 1 : -1));
        const feeEst = await conn.call('getFeeEstimate').catch(() => null);
        const feerate = String(Math.max(1, Math.ceil(Number(feeEst?.estimate?.normalBuckets?.[0]?.feerate ?? 1))));
        const fgPrep = v3.prepareOperation({
          action: 'FACTORY_GENESIS',
          fundingUtxos: fundUtxos,
          changeSpk: creator.spk,
          feerate,
          net: TN10,
        });
        const {signed} = await recordAndSubmit({scenario: 'factory', action: 'FACTORY_GENESIS', signer: creator, prepared: fgPrep});
        kaswinCid = fgPrep.kaswinCid;
        console.log(`[factory] Deployed TN10 Kaswin v3 Factory: kaswinCid=${kaswinCid} txid=${signed.txid}`);
      }

      const {v3: v3Bound} = await loadV3Adapter(kaswinCid);

      // Verify KCI indexes all 4 live factory slots via GET /covenants/{kaswinCid}
      const kciFactory = await waitForKciCondition(async () => {
        const res = await indexer.covenant(kaswinCid);
        const slots = res?.covenant?.factorySlots ?? [];
        return slots.length === FACTORY_SLOTS ? res.covenant : null;
      }, 'kci-factory-slots');
      console.log(`[kci] Verified ${kciFactory.factorySlots.length} live factory slots for kaswinCid=${kaswinCid}`);

      const getFeerate = async () => {
        const est = await conn.call('getFeeEstimate').catch(() => null);
        return String(Math.max(1, Math.ceil(Number(est?.estimate?.normalBuckets?.[0]?.feerate ?? 1))));
      };

      const syncViaKci = async (cid, prevRound = null, expectRole = null, expectTerminal = null) =>
        waitForKciCondition(async () => {
          const res = await v3Bound.syncRound({rpc: conn, indexer, round: prevRound, cid, net: TN10});
          const r = res.round;
          if (!r.v3?.nodeVerified) return null;
          if (expectTerminal != null) return r.terminal === expectTerminal ? r : null;
          if (expectRole != null) return r.v3?.role === expectRole ? r : null;
          return r;
        }, `sync:${cid}:${expectTerminal ?? expectRole ?? 'any'}`);

      const suiteParts = new Set(opts.suite === 'all' ? ['empty', 'refund', 'payout'] : opts.suite.split(',').map(s => s.trim()).filter(Boolean));
      const scenarios = {};

      // =====================================================================
      // Scenario A: EMPTY round (GENESIS -> closeDaa -> EMPTY_CLOSE)
      // =====================================================================
      if (suiteParts.has('empty')) {
        const nowDaa = await conn.currentDaa();
        const closeDaa = nowDaa + BigInt(opts.closeOffsetDaa);
        const prepGen = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          choice: {action: 'GENESIS', settings: {ticketPrice: opts.priceSompi, closeEligibleDaa: closeDaa}},
          wallet: creator,
          feerate: await getFeerate(),
          net: TN10,
        });
        await recordAndSubmit({scenario: 'empty', action: 'GENESIS', signer: creator, prepared: prepGen, adapter: v3Bound});
        const cid = prepGen.cid;
        const rOpen = await syncViaKci(cid, null, ROLE.M_OPEN);
        await waitForDaa(conn, closeDaa + 5n, 'empty:closeDaa');
        const prepEmpty = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: rOpen,
          choice: {action: 'CLOSE'},
          wallet: creator,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepEmpty.subAction === 'EMPTY_CLOSE', 'EXPECTED_EMPTY_CLOSE');
        await recordAndSubmit({scenario: 'empty', action: 'EMPTY_CLOSE', signer: creator, prepared: prepEmpty, adapter: v3Bound});
        const rDone = await syncViaKci(cid, rOpen, null, 'EMPTY');
        scenarios.empty = {cid, roundId: rDone.v3.roundId.toString(), terminal: rDone.terminal};
      }

      // =====================================================================
      // Scenario B: REFUND round (<3 tickets: OPEN_SHARD + BUY -> START_COLLECT -> 0-fund COLLECT_BATCH -> DISPATCH_BATCH -> CLAIM_REFUND x2)
      // =====================================================================
      if (suiteParts.has('refund')) {
        const nowDaa = await conn.currentDaa();
        const closeDaa = nowDaa + BigInt(Math.max(opts.closeOffsetDaa, 250));
        const prepGen = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          choice: {action: 'GENESIS', settings: {ticketPrice: opts.priceSompi, closeEligibleDaa: closeDaa}},
          wallet: creator,
          feerate: await getFeerate(),
          net: TN10,
        });
        await recordAndSubmit({scenario: 'refund', action: 'GENESIS', signer: creator, prepared: prepGen, adapter: v3Bound});
        const cid = prepGen.cid;
        let r = await syncViaKci(cid, null, ROLE.M_OPEN);

        // buyer1 opens shard (1 ticket)
        const prepOs = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'BUY', quantity: 1},
          wallet: buyer1,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepOs.subAction === 'OPEN_SHARD', 'EXPECTED_OPEN_SHARD');
        await recordAndSubmit({scenario: 'refund', action: 'OPEN_SHARD', signer: buyer1, prepared: prepOs, adapter: v3Bound});
        const shardCid = prepOs.shardCid;
        r = await waitForKciCondition(async () => {
          const s = (await v3Bound.syncRound({rpc: conn, indexer, round: r, cid, net: TN10})).round;
          return s.v3?.shards?.some(x => x.shardCid === shardCid && x.tickets === 1) ? s : null;
        }, 'refund:after-open-shard');

        // buyer2 buys into existing shard (1 ticket, total = 2 < 3)
        const prepBuy = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'BUY', quantity: 1, shardCid},
          wallet: buyer2,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepBuy.subAction === 'BUY', 'EXPECTED_BUY');
        await recordAndSubmit({scenario: 'refund', action: 'BUY', signer: buyer2, prepared: prepBuy, adapter: v3Bound});
        r = await waitForKciCondition(async () => {
          const s = (await v3Bound.syncRound({rpc: conn, indexer, round: r, cid, net: TN10})).round;
          return s.v3?.shards?.some(x => x.shardCid === shardCid && x.tickets === 2) ? s : null;
        }, 'refund:after-buy');

        await waitForDaa(conn, closeDaa + 5n, 'refund:closeDaa');

        // START_COLLECT
        const prepSc = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'CLOSE'},
          wallet: creator,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepSc.subAction === 'START_COLLECT', 'EXPECTED_START_COLLECT');
        await recordAndSubmit({scenario: 'refund', action: 'START_COLLECT', signer: creator, prepared: prepSc, adapter: v3Bound});
        r = await syncViaKci(cid, r, ROLE.M_COLLECT);

        // COLLECT_BATCH (buyer2 acts as permissionless executor: 0-funding under normal feerate, or 1-UTXO change-merge under high feerate)
        const prepCol = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'CLOSE'},
          wallet: buyer2,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepCol.subAction === 'COLLECT_BATCH', 'EXPECTED_COLLECT_BATCH');
        await recordAndSubmit({scenario: 'refund', action: 'COLLECT_BATCH', signer: buyer2, prepared: prepCol, adapter: v3Bound});
        r = await syncViaKci(cid, r, ROLE.M_SETTLE);
        check(r.v3.decision === DECISION.REFUND, 'EXPECTED_DECISION_REFUND');

        // Unified 1-tx REFUND_ALL (refunds all 1~2 buyers, returns shard deposit & destroys Manager)
        const prepRef = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'CLAIM_REFUND', shardCid, recIdx: 0},
          wallet: buyer1,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepRef.subAction === 'CLAIM_REFUND', 'EXPECTED_CLAIM_REFUND');
        await recordAndSubmit({scenario: 'refund', action: 'CLAIM_REFUND', signer: buyer1, prepared: prepRef, adapter: v3Bound});
        const rDone = await syncViaKci(cid, r, null, 'REFUNDED');
        scenarios.refund = {cid, roundId: rDone.v3.roundId.toString(), shardCid, terminal: rDone.terminal};
      }

      // =====================================================================
      // Scenario C (Resume): Finish an existing M_SETTLE payout round (PAYOUT_SELF batch -> PAID)
      // =====================================================================
      if (opts.resumePayoutCid && HASH64.test(opts.resumePayoutCid)) {
        const cid = opts.resumePayoutCid;
        let r = await syncViaKci(cid, null, ROLE.M_SETTLE);
        check(r.v3.decision === DECISION.PAYOUT && HASH64.test(r.v3.winnerPk ?? ''), 'EXPECTED_WINNER_SETTLE');
        const winnerWallet = walletsByKey.get(r.v3.winnerPk) ?? buyer1;
        const shList = [...(r.v3.shardCids ?? [])];
        check(shList.length >= 1, 'EXPECTED_SETTLE_SHARDS');

        let batchIdx = 0;
        while (!r.terminal && (r.v3?.remainingCount ?? 0) > 0) {
          const headCid = r.v3.shardCids?.[0] ?? shList[0];
          const prepPay = await v3Bound.prepareForController({
            rpc: conn,
            indexer,
            round: r,
            choice: {action: 'PAYOUT_SELF', shardCid: headCid},
            wallet: winnerWallet,
            feerate: await getFeerate(),
            net: TN10,
          });
          await recordAndSubmit({scenario: 'payout', action: `PAYOUT_SELF_${batchIdx++}`, signer: winnerWallet, prepared: prepPay, adapter: v3Bound});
          r = await syncViaKci(cid, r, null, null);
          if (r.terminal === 'PAID') break;
        }
        const rDone = r.terminal === 'PAID' ? r : await syncViaKci(cid, r, null, 'PAID');
        scenarios.payout = {
          cid,
          roundId: rDone.v3.roundId.toString(),
          shards: shList,
          winnerPk: rDone.v3.winnerPk,
          terminal: rDone.terminal,
        };
      }

      // =====================================================================
      // Scenario C: Multi-shard PAYOUT round (2 shards, 4 tickets -> START_COLLECT -> 0-fund COLLECT_BATCH -> wait 100 DAA -> DRAW -> unified M_SETTLE PAYOUT_SELF -> PAID)
      // =====================================================================
      if (!opts.resumePayoutCid && suiteParts.has('payout')) {
        const nowDaa = await conn.currentDaa();
        const closeDaa = nowDaa + BigInt(Math.max(opts.closeOffsetDaa, 300));
        const prepGen = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          choice: {action: 'GENESIS', settings: {ticketPrice: opts.priceSompi, closeEligibleDaa: closeDaa}},
          wallet: creator,
          feerate: await getFeerate(),
          net: TN10,
        });
        await recordAndSubmit({scenario: 'payout', action: 'GENESIS', signer: creator, prepared: prepGen, adapter: v3Bound});
        const cid = prepGen.cid;
        let r = await syncViaKci(cid, null, ROLE.M_OPEN);

        // Shard 0: buyer1 buys 2 tickets
        const prepOs0 = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'BUY', quantity: 2},
          wallet: buyer1,
          feerate: await getFeerate(),
          net: TN10,
        });
        await recordAndSubmit({scenario: 'payout', action: 'OPEN_SHARD_0', signer: buyer1, prepared: prepOs0, adapter: v3Bound});
        const sh0 = prepOs0.shardCid;
        r = await waitForKciCondition(async () => {
          const s = (await v3Bound.syncRound({rpc: conn, indexer, round: r, cid, net: TN10})).round;
          return s.v3?.openedCount >= 1 && s.v3?.shards?.some(x => x.shardCid === sh0) ? s : null;
        }, 'payout:after-os0');

        // Shard 1: buyer2 opens 2nd shard with 1 ticket
        const prepOs1 = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'BUY', quantity: 1},
          wallet: buyer2,
          feerate: await getFeerate(),
          net: TN10,
        });
        await recordAndSubmit({scenario: 'payout', action: 'OPEN_SHARD_1', signer: buyer2, prepared: prepOs1, adapter: v3Bound});
        const sh1 = prepOs1.shardCid;
        r = await waitForKciCondition(async () => {
          const s = (await v3Bound.syncRound({rpc: conn, indexer, round: r, cid, net: TN10})).round;
          return s.v3?.openedCount >= 2 && s.v3?.shards?.some(x => x.shardCid === sh1) ? s : null;
        }, 'payout:after-os1');

        // Shard 0: buyer2 appends 1 ticket (total 4 tickets across 2 shards)
        const prepBuy0 = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'BUY', quantity: 1, shardCid: sh0},
          wallet: buyer2,
          feerate: await getFeerate(),
          net: TN10,
        });
        await recordAndSubmit({scenario: 'payout', action: 'BUY_SHARD_0', signer: buyer2, prepared: prepBuy0, adapter: v3Bound});
        r = await waitForKciCondition(async () => {
          const s = (await v3Bound.syncRound({rpc: conn, indexer, round: r, cid, net: TN10})).round;
          return s.v3?.shards?.some(x => x.shardCid === sh0 && x.tickets === 3) ? s : null;
        }, 'payout:after-buy0');

        await waitForDaa(conn, closeDaa + 5n, 'payout:closeDaa');

        // START_COLLECT
        const prepSc = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'CLOSE'},
          wallet: creator,
          feerate: await getFeerate(),
          net: TN10,
        });
        await recordAndSubmit({scenario: 'payout', action: 'START_COLLECT', signer: creator, prepared: prepSc, adapter: v3Bound});
        r = await syncViaKci(cid, r, ROLE.M_COLLECT);

        // COLLECT_BATCH for both shards together (0-funding under normal feerate, or 1-UTXO change-merge under high feerate)
        const prepCol = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'CLOSE'},
          wallet: buyer1,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepCol.subAction === 'COLLECT_BATCH', 'EXPECTED_COLLECT_BATCH');
        await recordAndSubmit({scenario: 'payout', action: 'COLLECT_BATCH', signer: buyer1, prepared: prepCol, adapter: v3Bound});
        r = await waitForKciCondition(async () => {
          const s = (await v3Bound.syncRound({rpc: conn, indexer, round: r, cid, net: TN10})).round;
          return s.v3?.role === ROLE.M_SEALED && (s.v3?.collectBatches?.length ?? 0) >= 1 ? s : null;
        }, 'payout:m-sealed-with-collectBatches');

        // Wait for DRAW_DELAY_DAA (100 DAA) + 100 blue-score confirmations for PASS-A
        const sealedDaa = BigInt(r.manager.utxoDaa);
        await waitForDaa(conn, sealedDaa + DRAW_DELAY_DAA + 130n, 'payout:draw-passA-maturity', 300_000);

        const prepDraw = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'DRAW'},
          wallet: creator,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepDraw.subAction === 'DRAW', 'EXPECTED_DRAW');
        await recordAndSubmit({scenario: 'payout', action: 'DRAW', signer: creator, prepared: prepDraw, adapter: v3Bound});
        r = await syncViaKci(cid, r, ROLE.M_SETTLE);
        check(r.v3.decision === DECISION.PAYOUT && HASH64.test(r.v3.winnerPk ?? ''), 'EXPECTED_WINNER_SETTLE');
        const winnerWallet = walletsByKey.get(r.v3.winnerPk) ?? buyer1;

        // Unified M_SETTLE PAYOUT_SELF (settles both shards + destroys Manager in 1 tx!)
        const prepPay = await v3Bound.prepareForController({
          rpc: conn,
          indexer,
          round: r,
          choice: {action: 'PAYOUT_SELF', shardCid: sh0},
          wallet: winnerWallet,
          feerate: await getFeerate(),
          net: TN10,
        });
        check(prepPay.subAction === 'PAYOUT_SELF', 'EXPECTED_PAYOUT_SELF');
        await recordAndSubmit({scenario: 'payout', action: 'PAYOUT_SELF', signer: winnerWallet, prepared: prepPay, adapter: v3Bound});
        const rDone = await syncViaKci(cid, r, null, 'PAID');
        scenarios.payout = {
          cid,
          roundId: rDone.v3.roundId.toString(),
          shards: [sh0, sh1],
          winnerPk: rDone.v3.winnerPk,
          terminal: rDone.terminal,
        };
      }

      // Verify KCI /rounds lists all executed rounds
      const kciRounds = await indexer.rounds({protocol: KASWIN_V3_PROTOCOL_ID, limit: 100});
      const indexedCids = new Set((kciRounds.rounds ?? []).map(x => x.cid));
      const runCids = Object.values(scenarios).map(s => s?.cid).filter(Boolean);
      const allListed = runCids.length > 0 && runCids.every(c => indexedCids.has(c));

      const summary = {
        ok: true,
        network: TN10.networkId,
        mode: 'indexer-public-node',
        node: conn.url,
        indexer: opts.indexer,
        kaswinCid,
        v3ProfileId: v3.profileId,
        allListedInKciRounds: allListed,
        scenarios,
        unrunDueTo12hWindow: ['REROLL (432,000 DAA)', 'PAYOUT_EXECUTOR (432,000 DAA)'],
        txCount: txs.length,
        txs,
      };
      const summaryPath = path.join(outDir, 'summary.json');
      await fs.writeFile(summaryPath, jsonSafe(summary), {mode: 0o600});
      console.log(`\n=== E2E SUMMARY (${summaryPath}) ===\n${jsonSafe(summary)}`);
    } finally {
      creator.close();
      buyer1.close();
      buyer2.close();
      await releaseLock();
    }
  } finally {
    conn.close();
  }
}

main().catch(e => {
  console.error('E2E_FAILED:', e);
  process.exitCode = 1;
});
