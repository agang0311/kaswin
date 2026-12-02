/** TN10 scenario A: one browser create. Explicit invocation only; never retries a submit.
 * Usage: node tests/web/tn10-create-browser.mjs <page-url> <json-wrpc-url>
 * The page must be a trusted TN10-enabled build. The persistent browser profile and
 * bridge ledger are retained for recovery; the ledger contains signed witnesses.
 */
import {chromium} from 'playwright';
import {readFile, mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {JsonRpc, nodeUrl, txFromRpc} from '../../scripts/chain/nodes.mjs';
import {parseJson} from '../../scripts/chain/json.mjs';
import {searchAccepted} from '../../scripts/chain/chain.mjs';
import {referenceTxId} from '../../scripts/core/lib/transaction.js';
import {openKaswareBridge} from './kasware-bridge.mjs';
import {createV3Tn10BridgeVerifiers} from './kaswin-v3-bridge-evidence.mjs';
import {verifyV3Tn10ChainAnchor} from './kaswin-v3-tn10-chain-anchor.mjs';

const need = (ok, code) => { if (!ok) throw new Error(code); };
const hash = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const timeout = 15_000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function feeSompi(text) {
  const m = /^(0|[1-9]\d*)(?:\.(\d{1,8}))?\s+TKAS$/.exec(text.trim());
  need(m, 'CREATE_MODAL_FEE_UNAVAILABLE');
  const fee = BigInt(m[1]) * 100_000_000n + BigInt((m[2] ?? '').padEnd(8, '0'));
  need(fee <= 50_000_000n, 'CREATE_MODAL_FEE_LIMIT');
  return String(fee);
}
async function one(page, selector) {
  const item = page.locator(selector);
  await item.first().waitFor({state: 'attached', timeout});
  if (await item.count() !== 1) {
    console.error(`CREATE_UI_SELECTOR ${selector}`);
    throw new Error('CREATE_UI_EXPECTED_ONE');
  }
  return item;
}
export async function prepareCreateUi(page) {
  await (await one(page, '#walletBtn')).click({timeout});
  await (await one(page, '#modal[open] [data-connect="kasware"]')).click({timeout});
  await page.waitForFunction(() => !document.querySelector('#modal')?.open && document.querySelector('#walletBtn')?.classList.contains('on'), {timeout});
  await (await one(page, '#menuBtn')).click({timeout});
  await (await one(page, '#menuDrawer [data-go="create"]')).click({timeout});
  await page.locator('.create-shell').waitFor({state: 'visible', timeout});
  await (await one(page, '[data-asset-mode="custom"]')).click({timeout});
  await (await one(page, '#cAssetCid')).fill('505c68aed6dd7be41689867f850c32028fe28d1aa9329034eb95bf5a00d48355', {timeout});
  await page.waitForFunction(() => document.querySelector('.create-shell')?.innerText.includes('tUSDT'), null, {timeout: 60000});
  await (await one(page, '#cPrice')).fill('1', {timeout});
  await (await one(page, '[data-dur="custom"]')).click({timeout});
  await (await one(page, '[data-durunit="m"]')).click({timeout});
  await (await one(page, '#cCustom')).fill('1', {timeout});
  await (await one(page, '[data-act="create"]')).click({timeout});
  await page.locator('#modal[open] [data-act="send"]').waitFor({state: 'visible', timeout});
  return {quotedFeeSompi: null};
}
export async function readPreSubmitCursor(rpc) {
  const info = await rpc.call('getServerInfo');
  need(info?.networkId === 'testnet-10' && info.isSynced === true && info.hasUtxoIndex === true, 'CREATE_NODE_IDENTITY');
  const result = await rpc.call('getSink');
  need(hash(result?.sink), 'CREATE_CURSOR_UNAVAILABLE');
  let cursor = result.sink;
  for (let i = 0; i < 30; i++) {
    const block = await rpc.call('getBlock', {hash: cursor, includeTransactions: false});
    cursor = block?.block?.verboseData?.selectedParentHash;
    need(hash(cursor), 'CREATE_CURSOR_UNAVAILABLE');
  }
  return cursor;
}
export function createVerifiers(rpc) {
  return createV3Tn10BridgeVerifiers({rpc, verifyChainAnchor: verifyV3Tn10ChainAnchor});
}

// Only the signed intent's metadata leaves this function; request/response remain private.
export async function intentMetadata(bridge, txid, role = 'creator') {
  const ledger = JSON.parse(await readFile(bridge.ledgerPath, 'utf8'));
  const matches = ledger.intents.filter(x => x.txid === txid && x.role === role);
  need(matches.length === 1, 'CREATE_INTENT_MISMATCH');
  const i = matches[0], a = i.acceptance;
  need((i.status === 'SIGNED' || i.status === 'ACCEPTED') && /^(0|[1-9]\d*)$/.test(i.fee), 'CREATE_INTENT_STATUS');
  return {txid: i.txid, status: i.status, feeSompi: i.fee,
    acceptance: a ? {accepted: a.accepted, feeSompi: a.feeSompi, computeMass: a.computeMass,
      storageMass: a.storageMass, acceptingBlock: a.acceptingBlock, acceptingDaa: a.acceptingDaa,
      virtualDaa: a.virtualDaa, depth: a.depth} : null};
}

/** Install before navigation. An unparseable outgoing frame is never forwarded. */
export async function observeSubmit(page, endpoint, getBridge, onBeforeSend, role = 'creator') {
  let armed = false, used = false, settled = false, stopped = false, expectedId = null, expectedTxid = null, expectedServer = null;
  let resolve, reject;
  const result = new Promise((yes, no) => { resolve = yes; reject = no; });
  // Attach a handler immediately, even if the UI fails before awaiting result.
  result.catch(() => {});
  const fail = code => { if (!settled) { settled = true; reject(new Error(code)); } };
  await page.routeWebSocket(/.*/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => {
      void (async () => {
        need(typeof message === 'string', 'CREATE_WS_ENCODING');
        const frame = parseJson(message);
        need(frame && typeof frame.method === 'string', 'CREATE_WS_REQUEST');
        const submit = frame.method === 'submitTransaction';
        need(frame.method !== 'submitTransactionReplacement', 'CREATE_REPLACEMENT_BLOCKED');
        if (!submit) { server.send(message); return; }
        need(armed && !used && nodeUrl(ws.url()) === endpoint, 'CREATE_SUBMIT_SCOPE');
        used = true;
        need((typeof frame.id === 'number' && Number.isSafeInteger(frame.id)) || typeof frame.id === 'string', 'CREATE_SUBMIT_ID');
        expectedId = String(frame.id); expectedServer = server;
        expectedTxid = referenceTxId(txFromRpc(frame.params?.transaction));
        need(hash(expectedTxid), 'CREATE_SUBMIT_TXID');
        const meta = await intentMetadata(getBridge(), expectedTxid, role);
        need(meta.status === 'SIGNED' && BigInt(meta.feeSompi) <= 50_000_000n, 'CREATE_SIGNED_INTENT_REQUIRED');
        await onBeforeSend(meta);
        need(!stopped, 'CREATE_OBSERVER_STOPPED');
        server.send(message);
      })().catch(() => { fail('CREATE_SUBMIT_OBSERVER_FAILED'); ws.close(); server.close(); });
    });
    server.onMessage(message => {
      try {
        need(typeof message === 'string', 'CREATE_WS_ENCODING');
        const frame = parseJson(message);
        if (server === expectedServer && expectedId !== null && frame?.id != null && String(frame.id) === expectedId) {
          need(!settled && !frame.error && hash(frame.params?.transactionId) && frame.params.transactionId === expectedTxid, 'CREATE_SUBMIT_REPLY');
          settled = true; resolve(frame.params.transactionId);
        }
        ws.send(message);
      } catch { fail('CREATE_SUBMIT_REPLY_INVALID'); ws.close(); server.close(); }
    });
    ws.onClose((code, reason) => { if (used && !settled) fail('CREATE_SUBMIT_CONNECTION_CLOSED'); server.close({code, reason}); });
    server.onClose((code, reason) => { if (used && !settled) fail('CREATE_SUBMIT_CONNECTION_CLOSED'); ws.close({code, reason}); });
  });
  return {arm() { need(!armed && !used, 'CREATE_OBSERVER_ARMED'); armed = true; }, stop() { stopped = true; }, result};
}

async function waitForDepth(rpc, txid, cursor, deadline) {
  while (Date.now() < deadline) {
    const found = await searchAccepted(rpc, txid, cursor);
    need(found.complete, 'CREATE_ACCEPTANCE_SEARCH_INCOMPLETE');
    if (found.accepting) {
      const block = await rpc.call('getBlock', {hash: found.accepting, includeTransactions: false});
      const info = await rpc.call('getServerInfo');
      const daa = block?.block?.header?.daaScore, current = info?.virtualDaaScore;
      need(daa != null && current != null && /^\d+$/.test(String(daa)) && /^\d+$/.test(String(current)), 'CREATE_DAA_UNAVAILABLE');
      if (BigInt(current) >= BigInt(daa) + 100n) return;
    }
    await wait(2000);
  }
  throw new Error('CREATE_ACCEPTANCE_TIMEOUT');
}

export async function runTn10CreateBrowser({pageUrl, rpcUrl}) {
  const url = new URL(pageUrl), endpoint = nodeUrl(rpcUrl);
  need((url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) && !url.username && !url.password, 'CREATE_PAGE_URL');
  url.searchParams.set('net', 'tn10');
  const dir = await mkdtemp(join(tmpdir(), 'kaswin-tn10-create-'));
  const output = join(dir, 'result.json');
  const state = {scenario: 'KCC20_PAYOUT', action: 'create', network: 'testnet-10', status: 'STARTED', profileDir: join(dir, 'profile'), txid: null, roundId: null};
  const save = () => writeFile(output, JSON.stringify(state, null, 2) + '\n', {mode: 0o600});
  let context, bridge, rpc, observer;
  try {
    await save();
    rpc = new JsonRpc(endpoint);
    await rpc.connect();
    const cursor = await readPreSubmitCursor(rpc);
    state.cursor = cursor; await save();
    context = await chromium.launchPersistentContext(state.profileDir, {viewport: {width: 390, height: 844}, locale: 'zh-CN'});
    const page = context.pages()[0] ?? await context.newPage();
    observer = await observeSubmit(page, endpoint, () => bridge, async meta => {
      state.txid = meta.txid; state.feeSompi = meta.feeSompi; state.status = 'SUBMIT_UNKNOWN'; await save();
    });
    bridge = await openKaswareBridge({page, role: 'creator', networkId: 'testnet-10', origin: url.origin, ...createVerifiers(rpc)});
    await page.addInitScript(node => localStorage.setItem('kaswin-rolling-tn10:nodes', JSON.stringify(node)), endpoint);
    await page.goto(url.href, {waitUntil: 'domcontentloaded', timeout});
    const quote = await prepareCreateUi(page);
    state.quotedFeeSompi = quote.quotedFeeSompi; state.status = 'PREPARED'; await save();
    observer.arm();
    await (await one(page, '#modal[open] [data-act="send"]')).click({timeout});
    let timer;
    try {
      state.txid = await Promise.race([observer.result, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('CREATE_SUBMIT_TIMEOUT')), 60_000); })]);
    } finally { clearTimeout(timer); }
    state.status = 'SUBMITTED'; await save();
    // onSigned navigates to #/round/<numeric roundId>; do not guess from another card.
    try {
      await page.waitForFunction(() => /^#\/round\/\d+$/.test(location.hash), {timeout});
      state.roundId = await page.evaluate(() => location.hash.slice('#/round/'.length));
    } catch { state.roundId = null; }
    await save();
    await waitForDepth(rpc, state.txid, cursor, Date.now() + 240_000);
    await bridge.markAccepted(state.txid, {cursor});
    const meta = await intentMetadata(bridge, state.txid);
    need(meta.status === 'ACCEPTED' && meta.acceptance?.accepted === true, 'CREATE_ACCEPTANCE_UNAVAILABLE');
    Object.assign(state, {status: 'ACCEPTED', feeSompi: meta.feeSompi, acceptance: meta.acceptance});
    if (!state.roundId) state.limitation = 'ROUND_ID_UNAVAILABLE';
    await save();
    return {output, ...state};
  } catch (e) {
    // Preserve only our fixed diagnostic codes, never arbitrary RPC, page or wallet errors.
    state.error = typeof e?.message === 'string' && /^CREATE_[A-Z_]+$/.test(e.message) ? e.message : 'CREATE_STOPPED';
    await save().catch(() => {});
    throw Object.assign(new Error(state.error), {output, status: state.status, txid: state.txid});
  } finally {
    observer?.stop();
    await context?.close().catch(() => {});
    await bridge?.close().catch(() => {});
    rpc?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , pageUrl, rpcUrl] = process.argv;
  if (!pageUrl || !rpcUrl || process.argv.length !== 4) {
    console.error('Usage: node tests/web/tn10-create-browser.mjs <page-url> <json-wrpc-url>');
    process.exitCode = 1;
  } else {
    try { console.log(JSON.stringify(await runTn10CreateBrowser({pageUrl, rpcUrl}))); }
    catch (e) { console.error(JSON.stringify({error: e.message, output: e.output ?? null, status: e.status ?? null, txid: e.txid ?? null})); process.exitCode = 1; }
  }
}
