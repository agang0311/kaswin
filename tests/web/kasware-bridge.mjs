/** Playwright KasWare-shaped TN10 test signer. Importing this module performs no I/O.
 * Only the trusted Node harness may call openKaswareBridge and switchRole. The page receives
 * signatures, never key material. The bridge cannot cover transactions needing no wallet
 * signature: the outer harness MUST intercept every submitTransaction and enforce the
 * experiment's network, fee, budget and intent policy before forwarding it.
 */
import {readFile, mkdir, open, rename, realpath} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {dirname, join, relative, isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {openTestSigner, leaderSignatureOffset} from '../contracts/test-signer.mjs';
import {acquireWalletLock} from './lock.mjs';
import {parseSpk} from '../../scripts/chain/nodes.mjs';
import {parseJson, uint} from '../../scripts/chain/json.mjs';
import {referenceTxId} from '../../scripts/core/lib/transaction.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../output/rolling-runs');
const ROLES = {creator: 'creator', buyer1: 'b1', buyer2: 'b2'};
const LIMIT = 50000000n, TOTAL = 200000000n;
const fail = code => { throw new Error(code); };
const check = (ok, code) => { if (!ok) fail(code); };
const hash = value => createHash('sha256').update(value).digest('hex');
const hex32 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const validAcceptance = (e, network, txid) => e && typeof e === 'object' && !Array.isArray(e) &&
  e.source === 'node' && e.network === network && e.txid === txid && e.accepted === true &&
  ((typeof e.depth === 'string' && /^(0|[1-9][0-9]*)$/.test(e.depth)) ||
    (typeof e.depth === 'number' && Number.isSafeInteger(e.depth) && e.depth >= 0)) && BigInt(e.depth) >= 100n;

async function durable(root, ledgerPath, value, phase, onPersistStep) {
  const step = stage => onPersistStep({stage, phase, ledgerPath});
  const tmp = `${ledgerPath}.${randomUUID()}.tmp`;
  await step('beforeOpen');
  const f = await open(tmp, 'wx', 0o600);
  try {
    await f.writeFile(JSON.stringify(value, null, 2) + '\n'); await step('afterWrite');
    await f.sync(); await step('afterFileSync');
  } finally { await f.close(); }
  await rename(tmp, ledgerPath); await step('afterRename');
  const dir = await open(root, 'r');
  try { await dir.sync(); await step('afterDirSync'); } finally { await dir.close(); }
}

function decodeRequest(text, options, signer) {
  check(typeof text === 'string' && text.length <= 8 * 1024 * 1024, 'BRIDGE_REQUEST');
  const p = parseJson(text);
  check(p && Array.isArray(p.inputs) && p.inputs.length > 0 && Array.isArray(p.outputs) && p.outputs.length > 0, 'BRIDGE_TRANSACTION');
  check(Array.isArray(options?.signInputs) && options.signInputs.length > 0, 'BRIDGE_INPUTS');
  const indices = options.signInputs.map(x => {
    check(x && Number.isSafeInteger(x.index) && x.index >= 0 && x.index < p.inputs.length && x.sighashType === 1, 'BRIDGE_INPUTS');
    return x.index;
  });
  check(new Set(indices).size === indices.length, 'BRIDGE_INPUTS');
  const points = new Set();
  const inputs = p.inputs.map(i => {
    check(i && hex32(i.transactionId) && Number.isSafeInteger(i.index) && i.index >= 0 && i.index <= 0xffffffff, 'BRIDGE_OUTPOINT');
    const point = `${i.transactionId}:${i.index}`;
    check(!points.has(point), 'BRIDGE_DUPLICATE_INPUT'); points.add(point);
    check(typeof i.signatureScript === 'string' && /^(?:[0-9a-f]{2})*$/.test(i.signatureScript), 'BRIDGE_SCRIPT');
    return {previousOutpoint: {transactionId: i.transactionId, index: i.index}, signatureScript: i.signatureScript,
      sequence: uint(i.sequence), computeBudget: i.computeBudget ?? 0};
  });
  const inputUtxos = p.inputs.map((i, n) => {
    const u = i.utxo;
    check(u && typeof u.scriptPublicKey === 'string', 'BRIDGE_UTXO');
    if (indices.includes(n)) {
      check(i.signatureScript === '' && (u.covenantId ? u.address === null : u.address === signer.address), 'BRIDGE_INPUT_SCOPE');
    }
    return {outpoint: inputs[n].previousOutpoint, value: uint(u.amount), spk: parseSpk(u.scriptPublicKey), covenantId: u.covenantId ?? null};
  });
  const transaction = {version: p.version, inputs, outputs: p.outputs.map(o => ({value: uint(o.value),
    scriptPublicKey: parseSpk(o.scriptPublicKey), covenant: o.covenant ?? null})),
    lockTime: uint(p.lockTime), subnetworkId: p.subnetworkId, gas: uint(p.gas),
    payload: p.payload ?? '', storageMass: uint(p.storageMass ?? 0)};
  const txid = referenceTxId(transaction);
  check(p.id === txid, 'BRIDGE_TXID');
  const fee = inputUtxos.reduce((a, u) => a + u.value, 0n) - transaction.outputs.reduce((a, o) => a + o.value, 0n);
  check(fee > 0n && fee <= LIMIT, 'BRIDGE_FEE');
  return {parsed: p, draft: {transaction, inputUtxos, authorizedInputIndices: indices, fee}, txid, points: [...points], fee};
}

/**
 * openKaswareBridge({page, role, networkId, origin, verifyUtxos, verifyAccepted,
 *   allowedKcc20CovenantIds, resolveScriptInput})
 *
 * For KCC20, allowedKcc20CovenantIds is a Node-configured list of authorized TN10
 * asset IDs. resolveScriptInput({networkId, txid, inputIndex, draft}) returns the
 * original unsigned leader witness hex from trusted harness context. The page's
 * signPskt request clears that witness; it cannot reconstruct it from the SPK.
 * Missing configuration or witness fails closed. Both are optional for P2PK-only use.
 *
 * page is a fresh Playwright Page before navigation. origin is its exact trusted origin.
 * verifyUtxos({networkId, txid, draft}) MUST independently verify every outpoint,
 * amount, SPK and covenantId against a live TN10 node and return true. verifyAccepted
 * ({networkId, txid, request, response, signedTransaction, evidence}) MUST independently verify selected-chain
 * acceptance of the exact signed transaction, including witness and fee, and return its
 * node evidence object. signedTransaction contains full witnesses; response is the exact
 * signPskt return value. The second markAccepted argument is only a verifier query hint
 * (for the TN10 adapter, {cursor}); it is never saved as evidence.
 * Both callbacks execute only in the trusted Node process. Failure or uncertainty stops work.
 *
 * Returns {address, key, role, ledgerPath, switchRole(role), markAccepted(txid, evidence), close()}.
 * One session owns the three locks and one page binding for its lifetime. switchRole closes
 * the previous signer and emits accountsChanged; the page must reconnect after invalidation.
 * markAccepted is the only way to permit a new intent; no unresolved intent is discarded.
 */
export async function openKaswareBridge(options) {
  return openBridge(options, {root: ROOT, openSigner: openTestSigner, acquireLock: acquireWalletLock, onPersistStep: () => {}});
}

/** Node-only offline test factory. ledgerRoot must be an existing private directory
 * beneath the OS temporary directory. Both injected functions are mandatory, so this
 * factory never opens the real wallets or obtains real wallet locks by default.
 * onPersistStep({phase, stage, ledgerPath}) may throw to simulate a write failure;
 * phases: initial, reserved, signed, accepted. Stages: beforeOpen, afterWrite,
 * afterFileSync, afterRename, afterDirSync. The normal filesystem protocol still runs.
 * Returns {open(options)} with the same session API as openKaswareBridge.
 */
export async function createKaswareBridgeTestFactory({ledgerRoot, openSigner, acquireLock, onPersistStep = () => {}}) {
  check(typeof ledgerRoot === 'string' && isAbsolute(ledgerRoot), 'BRIDGE_TEST_ROOT');
  check(typeof openSigner === 'function' && typeof acquireLock === 'function' && typeof onPersistStep === 'function', 'BRIDGE_TEST_DEPENDENCIES');
  const root = await realpath(ledgerRoot), temp = await realpath(tmpdir());
  const rel = relative(temp, root);
  check(rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel), 'BRIDGE_TEST_ROOT');
  return Object.freeze({open: options => openBridge(options, {root, openSigner, acquireLock, onPersistStep})});
}

async function openBridge({page, role, networkId, origin, verifyUtxos, verifyAccepted, allowedKcc20CovenantIds = [], resolveScriptInput}, {root, openSigner, acquireLock, onPersistStep}) {
  check(Array.isArray(allowedKcc20CovenantIds) && allowedKcc20CovenantIds.every(hex32), 'BRIDGE_COVENANT_CONFIG');
  check(resolveScriptInput === undefined || typeof resolveScriptInput === 'function', 'BRIDGE_SCRIPT_RESOLVER');
  const allowedCids = new Set(allowedKcc20CovenantIds);
  check(networkId === 'testnet-10' && Object.hasOwn(ROLES, role), 'BRIDGE_SCOPE');
  check(typeof verifyUtxos === 'function' && typeof verifyAccepted === 'function', 'BRIDGE_VERIFIERS_REQUIRED');
  const url = new URL(origin);
  check(url.origin === origin && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))), 'BRIDGE_ORIGIN');
  await mkdir(root, {recursive: true, mode: 0o700});
  const ledgerPath = join(root, 'kasware-bridge-intents.json');
  const releases = []; let signer, closed = false, poisoned = false, queue = Promise.resolve();
  const persist = async (value, phase) => { try { await durable(root, ledgerPath, value, phase, onPersistStep); } catch (e) { poisoned = true; throw e; } };
  const serial = fn => { const next = queue.then(fn); queue = next.catch(() => {}); return next; };
  try {
    // Hold all three: the ledger and total fee allowance are shared across roles and runs.
    for (const name of ['creator', 'b1', 'b2']) {
      const release = acquireLock(root, name, 'TN10 KasWare bridge');
      check(typeof release === 'function', 'BRIDGE_LOCK');
      releases.push(release);
    }
    let ledger;
    try { ledger = JSON.parse(await readFile(ledgerPath, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; ledger = {version: 1, network: networkId, intents: []}; await persist(ledger, 'initial'); }
    check(ledger.version === 1 && ledger.network === networkId && Array.isArray(ledger.intents), 'BRIDGE_LEDGER');
    check(ledger.intents.every(x => x.status !== 'ACCEPTED' || validAcceptance(x.acceptance, networkId, x.txid)), 'BRIDGE_LEDGER_ACCEPTANCE');
    signer = await openSigner(role, networkId, {allowedKcc20CovenantIds: [...allowedCids]});
    const assertOpen = () => { check(!closed, 'BRIDGE_CLOSED'); check(!poisoned, 'BRIDGE_LEDGER_WRITE_FAILED'); };
    const assertSource = source => {
      assertOpen();
      check(source.page === page && source.frame === page.mainFrame() && new URL(source.frame.url()).origin === origin, 'BRIDGE_PAGE_SCOPE');
    };
    await page.exposeBinding('__kaswinTn10Identity', source => serial(() => {
      assertSource(source);
      return signer ? {address: signer.address, key: signer.key} : null;
    }));
    await page.exposeBinding('__kaswinTn10Sign', (source, request) => serial(async () => {
      assertSource(source);
      check(signer, 'BRIDGE_NO_SIGNER');
      const {txJsonString, options} = request ?? {};
      const decoded = decodeRequest(txJsonString, options, signer);
      const requestHash = hash(JSON.stringify({role, txJsonString, options}));
      const old = ledger.intents.find(x => x.requestHash === requestHash);
      if (old) { check(old.status === 'SIGNED' || old.status === 'ACCEPTED', 'BRIDGE_INTENT_UNKNOWN'); return old.response; }
      check(!ledger.intents.some(x => x.status !== 'ACCEPTED'), 'BRIDGE_PENDING_INTENT');
      const spent = new Set(ledger.intents.flatMap(x => x.points));
      check(decoded.points.every(x => !spent.has(x)), 'BRIDGE_INPUT_RESERVED');
      const reserved = ledger.intents.reduce((n, x) => n + uint(x.fee), 0n);
      check(reserved + decoded.fee <= TOTAL, 'BRIDGE_TOTAL_FEE');
      check(await verifyUtxos({networkId, txid: decoded.txid, draft: structuredClone(decoded.draft)}) === true, 'BRIDGE_UTXO_UNVERIFIED');
      const scriptPlans = [];
      for (const i of decoded.draft.authorizedInputIndices) {
        const u = decoded.draft.inputUtxos[i];
        if (!u.covenantId) continue;
        check(allowedCids.has(u.covenantId) && typeof resolveScriptInput === 'function', 'BRIDGE_SCRIPT_CONTEXT_REQUIRED');
        const prebuilt = await resolveScriptInput({networkId, txid: decoded.txid, inputIndex: i, draft: structuredClone(decoded.draft)});
        const offset = leaderSignatureOffset(prebuilt, u, signer.key, allowedCids);
        scriptPlans.push({inputIndex: i, prebuiltSignatureScript: prebuilt, offset});
      }
      decoded.draft.authorizedInputIndices = decoded.draft.authorizedInputIndices.filter(i => !scriptPlans.some(s => s.inputIndex === i));
      decoded.draft.scriptInputs = scriptPlans.map(({inputIndex, prebuiltSignatureScript}) => ({inputIndex, prebuiltSignatureScript}));
      for (const s of scriptPlans) decoded.draft.transaction.inputs[s.inputIndex].signatureScript = s.prebuiltSignatureScript;
      assertOpen();
      const intent = {role, network: networkId, txid: decoded.txid, requestHash, request: txJsonString,
        options, points: decoded.points, fee: String(decoded.fee), status: 'RESERVED', createdAt: new Date().toISOString()};
      ledger.intents.push(intent);
      await persist(ledger, 'reserved'); // Crash after this point remains UNKNOWN and blocks replacement.
      await signer.sign(decoded.draft);
      for (const i of decoded.draft.authorizedInputIndices) decoded.parsed.inputs[i].signatureScript = decoded.draft.transaction.inputs[i].signatureScript;
      for (const s of scriptPlans) {
        const signed = decoded.draft.transaction.inputs[s.inputIndex].signatureScript;
        const start = s.offset * 2, sig = signed.slice(start, start + 130);
        check(/^[0-9a-f]{128}01$/.test(sig) && signed.slice(0, start) + '00'.repeat(65) + signed.slice(start + 130) === s.prebuiltSignatureScript, 'BRIDGE_SCRIPT_SIGNATURE');
        // KasWare returns a raw P2PK-shaped signature; the extension wallet splices it
        // into its own original witness and verifies it before submitting.
        decoded.parsed.inputs[s.inputIndex].signatureScript = '41' + sig;
      }
      intent.response = JSON.stringify(decoded.parsed);
      if (scriptPlans.length) {
        const signedTransaction = structuredClone(decoded.parsed);
        for (const s of scriptPlans) signedTransaction.inputs[s.inputIndex].signatureScript = decoded.draft.transaction.inputs[s.inputIndex].signatureScript;
        intent.signedTransaction = JSON.stringify(signedTransaction);
      }
      intent.status = 'SIGNED';
      await persist(ledger, 'signed'); // Persist exact witness before it can reach the page.
      assertOpen();
      return intent.response;
    }));
    await page.addInitScript(() => {
      const listeners = new Map();
      window.__kaswinTn10AccountsChanged = accounts => {
        for (const fn of listeners.get('accountsChanged') ?? []) fn(accounts);
      };
      window.kasware = {
        async requestAccounts() { const owner = await window.__kaswinTn10Identity(); return owner ? [owner.address] : []; },
        async getAccounts() { const owner = await window.__kaswinTn10Identity(); return owner ? [owner.address] : []; },
        async getPublicKey() { const owner = await window.__kaswinTn10Identity(); return owner?.key ?? ''; },
        async getNetwork() { return 'kaspa_testnet_10'; },
        on(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); },
        removeListener(event, fn) { listeners.get(event)?.delete(fn); },
        async signPskt(request) { return window.__kaswinTn10Sign(request); },
      };
    });
    const emitAccounts = async accounts => {
      check(new URL(page.mainFrame().url()).origin === origin, 'BRIDGE_PAGE_SCOPE');
      await page.evaluate(value => {
        if (typeof window.__kaswinTn10AccountsChanged !== 'function') throw new Error('BRIDGE_PROVIDER_UNAVAILABLE');
        window.__kaswinTn10AccountsChanged(value);
      }, accounts);
    };
    return Object.freeze({get address() { return signer?.address ?? null; }, get key() { return signer?.key ?? null; },
      get role() { return signer ? role : null; }, ledgerPath,
      async switchRole(nextRole) { return serial(async () => {
        assertOpen();
        check(Object.hasOwn(ROLES, nextRole), 'BRIDGE_SCOPE');
        if (signer && role === nextRole) return {role, address: signer.address, key: signer.key};
        signer?.close(); signer = null;
        await emitAccounts([]);
        const next = await openSigner(nextRole, networkId, {allowedKcc20CovenantIds: [...allowedCids]});
        signer = next; role = nextRole;
        try { await emitAccounts([next.address]); }
        catch (e) { next.close(); signer = null; throw e; }
        return {role, address: next.address, key: next.key};
      }); },
      async markAccepted(txid, evidence) { return serial(async () => {
        assertOpen();
        const intent = ledger.intents.find(x => x.txid === txid && x.status === 'SIGNED');
        check(intent, 'BRIDGE_INTENT_NOT_SIGNED');
        const verified = await verifyAccepted({networkId, txid, request: intent.request, response: intent.response, signedTransaction: intent.signedTransaction ?? intent.response, feeSompi: intent.fee, evidence});
        const acceptance = structuredClone(verified);
        check(validAcceptance(acceptance, networkId, txid), 'BRIDGE_ACCEPTANCE_UNVERIFIED');
        assertOpen(); intent.status = 'ACCEPTED'; intent.acceptance = acceptance; intent.acceptedAt = new Date().toISOString();
        await persist(ledger, 'accepted');
      }); },
      async close() { await serial(async () => { if (closed) return; closed = true; signer?.close(); signer = null; for (const release of releases.reverse()) release(); }); },
    });
  } catch (e) { signer?.close(); for (const release of releases.reverse()) release(); throw e; }
}
