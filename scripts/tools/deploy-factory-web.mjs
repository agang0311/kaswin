/** One-time Kaspa Mainnet Kaswin v3 Factory Genesis deployment page (Option A: user-wallet signing).
 * Zero server private key exposure. Reuses the exact pinned Kaswin v3 profile and transaction builder. */
import {protocolBundles} from '@kaswin/protocol-bundles';
import {blake2b256, check, hex, p2sh, referenceTxId, unhex} from '../core.mjs';
import {MAINNET} from '../chain/mainnet.mjs';
import {txToRpc} from '../chain/nodes.mjs';
import {commonUtxos, filterAssetUtxos, verifyInputsLive, searchAccepted, acceptedAt} from '../chain/chain.mjs';
import {connectNetwork, nodeFeeRate, mempoolSpentOutpoints} from '../round/network.mjs';
import {inflateProtocolBundles} from '../protocols/installed-v3.mjs';
import {loadKaswinV3Profile, redeemForState} from '../protocols/kaswin-v3/profile.mjs';
import {buildFactoryGenesisTx} from '../protocols/kaswin-v3/tx.mjs';
import {FACTORY_DEPOSIT, FACTORY_SLOTS, FACTORY_STRIDE, KASWIN_V3_VERSION, ROLE, ZERO32} from '../protocols/kaswin-v3/constants.mjs';
import {availableExtensionWallets, openExtensionWallet} from '../wallet/extension-wallet.mjs';
import {
  openKaspireWallet,
  renderPairingQrDataUrl,
  isMobileBrowser,
  isAndroidBrowser,
  triggerAppLink,
  wakeKaspire,
} from '../wallet/kaspire-wallet.mjs';
import {verifyOrdinarySignatures} from '../wallet/wallet.mjs';
import {spkToAddress} from '../wallet/address.mjs';

const EXPECTED_PROFILE_ID = '5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c';
const PUBLIC_MAINNET_NODES = [
  'wss://isla.kaspa.red/kaspa/mainnet/wrpc/json',
  'wss://lena.kaspa.blue/kaspa/mainnet/wrpc/json',
  'wss://vivi.kaspa.blue/kaspa/mainnet/wrpc/json',
  'wss://dina.kaspa.green/kaspa/mainnet/wrpc/json',
  'wss://kate.kaspa.red/kaspa/mainnet/wrpc/json',
  'wss://tess.kaspa.red/kaspa/mainnet/wrpc/json',
  'wss://eva.kaspa.green/kaspa/mainnet/wrpc/json',
];

const $ = id => document.getElementById(id);

function fmtKas(sompi) {
  const n = BigInt(sompi);
  const neg = n < 0n ? '-' : '';
  const abs = n < 0n ? -n : n;
  const whole = abs / 100_000_000n;
  const frac = (abs % 100_000_000n).toString().padStart(8, '0');
  return `${neg}${whole}.${frac} KAS`;
}

function requiredFee(mass, rate = '100') {
  check(typeof rate === 'string' && /^(0|[1-9][0-9]*)(\.[0-9]{1,12})?$/.test(rate), 'FEE_RATE');
  const [a, b = ''] = rate.split('.');
  const den = 10n ** BigInt(b.length);
  const num = BigInt(a + b);
  const fee = (mass.orderingMass * num + den - 1n) / den;
  return fee > mass.relayFloor ? fee : mass.relayFloor;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function log(msg, level = 'info') {
  const el = $('log');
  if (!el) return;
  const t = new Date().toLocaleTimeString();
  const row = document.createElement('div');
  row.className = `log-row log-${level}`;
  row.textContent = `[${t}] ${msg}`;
  el.prepend(row);
}

async function chainCursor(rpc, depth = 20) {
  let at = (await rpc.call('getSink')).sink;
  let lastGood = null;
  for (let n = 0; n < 256; n++) {
    let b;
    try {
      b = (await rpc.call('getBlock', {hash: at, includeTransactions: false})).block;
    } catch (e) {
      if (lastGood && depth > 0) return lastGood;
      throw e;
    }
    check(b?.header?.hash === at, 'CURSOR_BLOCK');
    if (b.verboseData?.isChainBlock === true) {
      lastGood = at;
      if (depth-- <= 0) return at;
    }
    const parent = b.verboseData?.selectedParentHash;
    if (!parent || parent === ZERO32) {
      if (lastGood) return lastGood;
      throw new Error('CURSOR_RECOVERY_BOUND');
    }
    unhex(parent, 32);
    at = parent;
  }
  if (lastGood) return lastGood;
  throw new Error('CURSOR_RECOVERY_BOUND');
}

const state = {
  profile: null,
  rpc: null,
  nodeUrl: '',
  serverInfo: null,
  feeRate: '100',
  wallet: null,
  utxos: [],
  built: null,
  submitted: false,
};

function updateUi() {
  $('btn-build').disabled = !(state.profile && state.rpc && state.wallet) || state.submitted;
  const confirmed = $('chk-confirm').checked;
  $('btn-sign-send').disabled = !(state.built && confirmed && !state.submitted);
  $('btn-disconnect-wallet').disabled = !state.wallet;
}

async function initProfile() {
  const inflated = await inflateProtocolBundles(protocolBundles);
  const b = inflated.find(x => x.id === 'kaswin-v3');
  check(b, 'KASWIN_V3_BUNDLE_MISSING');
  const profile = loadKaswinV3Profile(b.artifacts, {expectedHashes: b.pins.templates});
  check(profile.id === EXPECTED_PROFILE_ID, `PROFILE_ID_MISMATCH:${profile.id}`);
  state.profile = profile;
  $('profile-id').textContent = profile.id;
  $('profile-status').textContent = 'BLAKE3 11/11 模板校验通过';
  $('profile-status').className = 'badge ok';
  log(`Kaswin v3 合约模板校验通过：profileId = ${profile.id}`, 'ok');
}

async function connectMainnet() {
  const custom = $('custom-node').value.trim();
  const urls = custom ? [custom, ...PUBLIC_MAINNET_NODES] : PUBLIC_MAINNET_NODES;
  $('node-status').textContent = '连接中…';
  $('node-status').className = 'badge warn';
  $('btn-connect-node').disabled = true;
  try {
    if (state.rpc) {
      try { await state.rpc.close(); } catch {}
      state.rpc = null;
    }
    log(`正在连接主网 wRPC 节点（共 ${urls.length} 个候选）…`);
    const rpc = await connectNetwork(urls, {net: MAINNET, timeoutMs: 12000});
    const info = await rpc.call('getServerInfo');
    const rate = await nodeFeeRate(rpc, {force: true});
    state.rpc = rpc;
    state.nodeUrl = rpc.url || urls[0];
    state.serverInfo = info;
    state.feeRate = rate;
    $('node-status').textContent = `已连接 (${info.serverVersion || 'unknown'})`;
    $('node-status').className = 'badge ok';
    $('node-info').innerHTML = [
      `<div><b>节点：</b><code>${esc(state.nodeUrl)}</code></div>`,
      `<div><b>网络：</b><code>${esc(info.networkId)}</code> · <b>DAA：</b><code>${esc(info.virtualDaaScore)}</code> · <b>费率：</b><code>${esc(rate)} sompi/mass</code></div>`,
    ].join('');
    log(`主网节点就绪：${state.nodeUrl} (v${info.serverVersion}, DAA=${info.virtualDaaScore}, feerate=${rate})`, 'ok');
    if (state.wallet) await refreshWalletUtxos();
  } catch (e) {
    $('node-status').textContent = '连接失败';
    $('node-status').className = 'badge err';
    log(`连接主网节点失败：${e?.message || e}`, 'err');
  } finally {
    $('btn-connect-node').disabled = false;
    updateUi();
  }
}

async function refreshWalletUtxos() {
  if (!state.rpc || !state.wallet) return;
  $('utxo-summary').textContent = '正在读取主网 UTXO…';
  const [raw, spent] = await Promise.all([
    commonUtxos(state.rpc, state.wallet.address),
    mempoolSpentOutpoints(state.rpc, state.wallet.address),
  ]);
  const kasUtxos = filterAssetUtxos(raw, {kind: 'KAS', tokenCovenantId: null}, {
    spkScript: state.wallet.spk.script,
    excludeOutpoints: spent,
  }).sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));
  state.utxos = kasUtxos;
  const total = kasUtxos.reduce((s, u) => s + u.value, 0n);
  const needMin = FACTORY_DEPOSIT * BigInt(FACTORY_SLOTS) + 100_000n;
  $('utxo-summary').innerHTML = [
    `<div><b>可用普通 KAS 余额：</b><code>${esc(fmtKas(total))}</code>（${kasUtxos.length} 个普通 UTXO，已排除合约/币基/内存池在途）</div>`,
    total < needMin
      ? `<div class="warn-text">余额不足：至少需要约 16.01 KAS（4 × 4 KAS 永久锁仓 + 矿工费）。</div>`
      : `<div class="ok-text">余额充足（最大单个 UTXO：<code>${esc(fmtKas(kasUtxos[0].value))}</code>）。</div>`,
  ].join('');
  log(`已读取主网普通 KAS UTXO：${kasUtxos.length} 笔，合计 ${fmtKas(total)}`);
}

function disconnectWallet() {
  if (state.wallet) {
    try { state.wallet.close?.(); } catch {}
  }
  state.wallet = null;
  state.utxos = [];
  state.built = null;
  $('wallet-status').textContent = '未连接';
  $('wallet-status').className = 'badge';
  $('wallet-info').textContent = '';
  $('utxo-summary').textContent = '';
  $('kaspire-qr-box').style.display = 'none';
  $('preview-box').style.display = 'none';
  $('chk-confirm').checked = false;
  updateUi();
}

async function connectExtension(id) {
  disconnectWallet();
  $('wallet-status').textContent = `连接 ${id} 中…`;
  $('wallet-status').className = 'badge warn';
  try {
    const w = await openExtensionWallet(id, {
      net: MAINNET,
      onInvalidate: () => {
        log('钱包账户或网络发生变化，已断开会话。', 'warn');
        disconnectWallet();
      },
    });
    state.wallet = w;
    $('wallet-status').textContent = `已连接 (${w.name})`;
    $('wallet-status').className = 'badge ok';
    $('wallet-info').innerHTML = `<div><b>主网地址：</b><code>${esc(w.address)}</code></div>`;
    log(`已连接主网钱包 ${w.name}：${w.address}`, 'ok');
    if (state.rpc) await refreshWalletUtxos();
  } catch (e) {
    $('wallet-status').textContent = '连接失败';
    $('wallet-status').className = 'badge err';
    const msg = e?.message === 'WALLET_NETWORK_MISMATCH'
      ? '钱包当前不是主网（Mainnet），请先在钱包中切换到 Kaspa Mainnet 再连接。'
      : e?.message === 'WALLET_NOT_INSTALLED'
        ? `当前页面未检测到 ${id} 插件注入，请点右上角插件图标解锁/启用后刷新页面重试。`
        : (e?.message || String(e));
    log(`连接钱包失败：${msg}`, 'err');
  } finally {
    updateUi();
  }
}

async function connectKaspire() {
  disconnectWallet();
  $('wallet-status').textContent = '等待 Kaspire 配对…';
  $('wallet-status').className = 'badge warn';
  try {
    const w = await openKaspireWallet({
      net: MAINNET,
      onLog: m => log(m),
      onInvalidate: () => {
        log('Kaspire 会话已断开。', 'warn');
        disconnectWallet();
      },
      onPairingUri: async ({wcUri, schemeUri, appLink, intentUri}) => {
        const box = $('kaspire-qr-box');
        box.style.display = 'block';
        try {
          const qr = await renderPairingQrDataUrl(wcUri);
          $('kaspire-qr-img').src = qr;
        } catch {}
        $('kaspire-open-link').href = isAndroidBrowser() ? intentUri : (isMobileBrowser() ? schemeUri : appLink);
        if (isMobileBrowser()) triggerAppLink(isAndroidBrowser() ? intentUri : schemeUri);
      },
    });
    $('kaspire-qr-box').style.display = 'none';
    state.wallet = w;
    $('wallet-status').textContent = '已连接 (Kaspire)';
    $('wallet-status').className = 'badge ok';
    $('wallet-info').innerHTML = `<div><b>主网地址：</b><code>${esc(w.address)}</code></div>`;
    log(`已连接主网 Kaspire：${w.address}`, 'ok');
    if (state.rpc) await refreshWalletUtxos();
  } catch (e) {
    $('kaspire-qr-box').style.display = 'none';
    $('wallet-status').textContent = '连接失败';
    $('wallet-status').className = 'badge err';
    log(`连接 Kaspire 失败：${e?.message || e}`, 'err');
  } finally {
    updateUi();
  }
}

async function buildPreview() {
  if (!state.profile || !state.rpc || !state.wallet) return;
  $('chk-confirm').checked = false;
  state.built = null;
  updateUi();
  try {
    await refreshWalletUtxos();
    check(state.utxos.length >= 1, '没有可用的普通 KAS UTXO');
    const rate = await nodeFeeRate(state.rpc, {force: true});
    state.feeRate = rate;

    // Converge exact fee with fixed-point iteration
    let fee = 20_000n;
    let built = null;
    for (let iter = 0; iter < 8; iter++) {
      built = buildFactoryGenesisTx({
        fundingUtxos: state.utxos,
        changeSpk: state.wallet.spk,
        fee,
        profile: state.profile,
      });
      const req = requiredFee(built.mass, rate);
      if (built.fee >= req) break;
      fee = req;
    }
    check(built, 'BUILD_FAILED');
    const reqFinal = requiredFee(built.mass, rate);
    check(built.fee >= reqFinal, `FEE_TOO_LOW:${built.fee}<${reqFinal}`);
    check(built.fee <= MAINNET.maxFeePerTx, `FEE_ABOVE_MAX:${built.fee}`);

    // Independent invariant verification of every output
    const tx = built.transaction;
    check(tx.version === 1, 'TX_VERSION_NOT_1');
    check(tx.outputs.length === FACTORY_SLOTS || tx.outputs.length === FACTORY_SLOTS + 1, 'OUTPUT_COUNT');
    for (let i = 0; i < FACTORY_SLOTS; i++) {
      const o = tx.outputs[i];
      const expectedRedeem = redeemForState(
        {role: ROLE.FACTORY, version: KASWIN_V3_VERSION, nextRoundId: BigInt(i), stride: FACTORY_STRIDE},
        state.profile,
      );
      const expectedSpk = p2sh(hex(blake2b256(expectedRedeem)));
      check(o.value === FACTORY_DEPOSIT, `SLOT_VALUE_${i}`);
      check(o.scriptPublicKey.version === expectedSpk.version && o.scriptPublicKey.script === expectedSpk.script, `SLOT_SPK_${i}`);
      check(o.covenant?.covenantId === built.kaswinCid && o.covenant?.authorizingInput === 0, `SLOT_COV_${i}`);
    }
    if (tx.outputs.length === FACTORY_SLOTS + 1) {
      const ch = tx.outputs[FACTORY_SLOTS];
      check(ch.scriptPublicKey.version === state.wallet.spk.version && ch.scriptPublicKey.script === state.wallet.spk.script, 'CHANGE_SPK_MISMATCH');
      check(ch.covenant === null, 'CHANGE_HAS_COVENANT');
    }
    const inSum = built.inputUtxos.reduce((s, u) => s + BigInt(u.value), 0n);
    const outSum = tx.outputs.reduce((s, o) => s + BigInt(o.value), 0n);
    check(inSum - outSum === built.fee, 'CONSERVATION_MISMATCH');

    state.built = built;
    renderPreview(built, rate);
    log(`FACTORY_GENESIS 交易构造并自检通过：kaswinCid=${built.kaswinCid}, txid=${built.txid}, fee=${fmtKas(built.fee)}`, 'ok');
  } catch (e) {
    log(`构造交易失败：${e?.message || e}`, 'err');
  } finally {
    updateUi();
  }
}

function renderPreview(built, rate) {
  const tx = built.transaction;
  const inRows = built.inputUtxos.map((u, idx) =>
    `<tr><td>#${idx}</td><td><code>${esc(u.outpoint.transactionId)}:${u.outpoint.index}</code></td><td>${esc(fmtKas(u.value))}</td><td>普通 P2PK（本钱包）</td></tr>`
  ).join('');
  const outRows = tx.outputs.map((o, idx) => {
    const addr = spkToAddress(o.scriptPublicKey, MAINNET.addressPrefix);
    const role = idx < FACTORY_SLOTS
      ? `Factory Slot #${idx}（永久锁仓，authInput=${o.covenant.authorizingInput}）`
      : '找零（退回本钱包地址）';
    return `<tr><td>#${idx}</td><td><code>${esc(addr)}</code></td><td>${esc(fmtKas(o.value))}</td><td>${esc(role)}</td></tr>`;
  }).join('');

  $('preview-content').innerHTML = `
    <div class="kv">
      <div><span>网络</span><code>Kaspa Mainnet (genesis ${esc(MAINNET.genesis.slice(0, 12))}…)</code></div>
      <div><span>Profile ID</span><code>${esc(state.profile.id)}</code></div>
      <div><span>将生成的 kaswinCid</span><code class="hl">${esc(built.kaswinCid)}</code></div>
      <div><span>交易 txid（预计算）</span><code>${esc(built.txid)}</code></div>
      <div><span>锁仓总额</span><code>${esc(fmtKas(FACTORY_DEPOSIT * BigInt(FACTORY_SLOTS)))}</code>（4 个槽位 × 4 KAS）</div>
      <div><span>矿工费</span><code>${esc(fmtKas(built.fee))}</code>（${esc(built.fee.toString())} sompi，feerate=${esc(rate)}）</div>
      <div><span>Mass</span><code>compute=${esc(built.mass.computeMass)} / storage=${esc(built.mass.storageMass)} / transient=${esc(built.mass.transientMass)}</code></div>
    </div>
    <h4>输入（${built.inputUtxos.length} 笔）</h4>
    <table><thead><tr><th>#</th><th>Outpoint</th><th>金额</th><th>说明</th></tr></thead><tbody>${inRows}</tbody></table>
    <h4>输出（${tx.outputs.length} 笔）</h4>
    <table><thead><tr><th>#</th><th>地址</th><th>金额</th><th>说明</th></tr></thead><tbody>${outRows}</tbody></table>
  `;
  $('preview-box').style.display = 'block';
}

async function signAndBroadcast() {
  if (!state.built || !state.rpc || !state.wallet || state.submitted) return;
  if (!$('chk-confirm').checked) return;

  const built = state.built;
  $('btn-sign-send').disabled = true;
  $('btn-build').disabled = true;
  $('result-box').style.display = 'block';
  $('result-status').textContent = '1/4 复查输入 UTXO 实时状态…';
  $('result-status').className = 'badge warn';

  try {
    await verifyInputsLive(state.rpc, built.inputUtxos, {allowDaaDrift: true});
    const cursor = await chainCursor(state.rpc, 20);
    log(`已锁定主网对账游标：${cursor.slice(0, 16)}…`);

    $('result-status').textContent = '2/4 等待钱包签名…';
    if (state.wallet.id === 'kaspire') wakeKaspire();
    log('请在钱包弹窗中核对明细并签名…');
    await state.wallet.sign(built.draft);

    // Double-check txid & ordinary signatures locally before broadcasting
    check(referenceTxId(built.draft.transaction) === built.txid, 'SIGNED_TXID_MISMATCH');
    await verifyOrdinarySignatures(built.draft);
    log('钱包签名完成且本地 Schnorr 验签通过，准备广播到主网…', 'ok');

    state.submitted = true;
    updateUi();
    $('result-status').textContent = '3/4 正在广播到主网节点…';
    const res = await state.rpc.call('submitTransaction', {
      transaction: txToRpc(built.draft.transaction),
      allowOrphan: false,
    });
    const submittedTxid = String(res?.transactionId || built.txid).toLowerCase();
    check(submittedTxid === built.txid, `SUBMIT_TXID_MISMATCH:${submittedTxid}`);
    log(`主网广播已受理：txid = ${submittedTxid}（等待选中链接受确认…）`, 'ok');

    $('result-status').textContent = '4/4 等待主网选中链 Accepted 确认…';
    let accepted = null;
    let atCursor = cursor;
    for (let attempt = 0; attempt < 90; attempt++) {
      await new Promise(r => setTimeout(r, 1500));
      try {
        const found = await searchAccepted(state.rpc, built.txid, atCursor, {pages: 10});
        if (found.cursor) atCursor = found.cursor;
        if (found.accepting) {
          accepted = await acceptedAt(state.rpc, built.txid, found.accepting);
          break;
        }
      } catch (e) {
        log(`轮询确认中（#${attempt + 1}）：${e?.code || e?.message}`, 'warn');
      }
    }

    // Verify all 4 Factory slot UTXOs exist live in the UTXO set
    let liveSlots = 0;
    for (const s of built.slots) {
      const slotAddr = spkToAddress(s.spk, MAINNET.addressPrefix);
      const list = await commonUtxos(state.rpc, slotAddr);
      if (list.some(u => u.outpoint.transactionId === built.txid && u.outpoint.index === s.slotIndex && u.covenantId === built.kaswinCid && u.value === FACTORY_DEPOSIT)) {
        liveSlots++;
      }
    }

    const summary = {
      network: 'mainnet',
      protocol: 'kaswin-v3',
      profileId: state.profile.id,
      kaswinCid: built.kaswinCid,
      factoryGenesisTxid: built.txid,
      acceptingBlock: accepted?.accepting ?? null,
      acceptingDaa: accepted?.acceptingDaa?.toString() ?? null,
      acceptingBlueScore: accepted?.acceptingBlueScore?.toString() ?? null,
      liveFactorySlotsVerified: `${liveSlots}/${FACTORY_SLOTS}`,
      feeSompi: built.fee.toString(),
      mass: {
        computeMass: built.mass.computeMass.toString(),
        storageMass: built.mass.storageMass.toString(),
        transientMass: built.mass.transientMass.toString(),
      },
      nodeUrl: state.nodeUrl,
      explorerUrl: `${MAINNET.explorer}/transactions/${built.txid}`,
    };

    $('result-json').textContent = JSON.stringify(summary, null, 2);
    $('result-link').href = summary.explorerUrl;
    $('result-link').textContent = summary.explorerUrl;
    $('btn-copy-result').style.display = 'inline-block';

    if (accepted && liveSlots === FACTORY_SLOTS) {
      $('result-status').textContent = '主网部署成功（已 Accepted 且 4/4 Factory 槽位实证在线）';
      $('result-status').className = 'badge ok';
      log(`主网 FACTORY_GENESIS 已确认 Accepted！acceptingDaa=${summary.acceptingDaa}, liveSlots=${liveSlots}/4`, 'ok');
    } else {
      $('result-status').textContent = '已广播（请点击浏览器链接核对确认状态）';
      $('result-status').className = 'badge warn';
      log('交易已广播，但在轮询窗口内未拿到完整确认，请通过区块浏览器核对。', 'warn');
    }
  } catch (e) {
    const msg = e?.message || String(e);
    $('result-status').textContent = state.submitted ? '广播/确认异常（请先核对链上状态再决定）' : '未广播（已取消或失败）';
    $('result-status').className = 'badge err';
    log(`操作中止：${msg}`, 'err');
    if (!state.submitted) {
      // Safe to re-enable if never submitted
      updateUi();
    }
  }
}

function refreshExtensionButtons() {
  const exts = availableExtensionWallets();
  const names = exts.map(x => x.name);
  $('btn-kasware').style.display = 'inline-block';
  $('btn-kastle').style.display = 'inline-block';
  $('ext-hint').textContent = names.length
    ? `已检测到浏览器插件：${names.join(' / ')}`
    : '若使用 KasWare / Kastle 插件，请先点浏览器右上角插件图标确认已授权当前页面，或直接点「连接 KasWare」重试（也可改用 Kaspire）。';
}

async function boot() {
  refreshExtensionButtons();
  window.addEventListener('load', refreshExtensionButtons);
  window.addEventListener('focus', refreshExtensionButtons);
  document.addEventListener('visibilitychange', refreshExtensionButtons);
  let polls = 0;
  const pollTimer = setInterval(() => {
    refreshExtensionButtons();
    if (++polls >= 20 || availableExtensionWallets().length > 0) clearInterval(pollTimer);
  }, 250);

  $('btn-connect-node').addEventListener('click', connectMainnet);
  $('btn-kasware').addEventListener('click', () => connectExtension('kasware'));
  $('btn-kastle').addEventListener('click', () => connectExtension('kastle'));
  $('btn-kaspire').addEventListener('click', connectKaspire);
  $('btn-disconnect-wallet').addEventListener('click', disconnectWallet);
  $('btn-build').addEventListener('click', buildPreview);
  $('chk-confirm').addEventListener('change', updateUi);
  $('btn-sign-send').addEventListener('click', signAndBroadcast);
  $('btn-copy-result').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('result-json').textContent || '');
      log('已复制部署回执 JSON，可直接发回给我写入 network-pins.json。', 'ok');
    } catch {
      log('剪贴板复制失败，请手动全选下方 JSON。', 'warn');
    }
  });

  await initProfile();
  await connectMainnet();
  updateUi();
}

boot().catch(e => log(`初始化失败：${e?.message || e}`, 'err'));
