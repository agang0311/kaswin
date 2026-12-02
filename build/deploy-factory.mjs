/** Build the one-time Kaspa Mainnet Kaswin v3 Factory Genesis browser signing page (Option A).
 * Usage: node build/deploy-factory.mjs
 * Outputs dist/deploy-factory.html using the exact pinned Kaswin v3 templates & Kaspire WC SRI hash. */
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';
import {buildCore} from './core.mjs';
import {loadInstalledProtocolBundles} from './protocol-bundles.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256Hex = d => createHash('sha256').update(d).digest('hex');

async function main() {
  await buildCore();
  const {MAINNET} = await import('../scripts/chain/mainnet.mjs');
  const loaded = await loadInstalledProtocolBundles(root, MAINNET, {pack: true});

  // Compute exact SRI hash for kaspire-wc.js (matching dist/kaspire-wc.js)
  const wcPath = path.join(root, 'dist/kaspire-wc.js');
  let wcIntegrity = '';
  try {
    const wcBuf = await fs.readFile(wcPath);
    wcIntegrity = `sha256-${createHash('sha256').update(wcBuf).digest('base64')}`;
  } catch {
    const wcResult = await esbuild.build({
      absWorkingDir: root,
      entryPoints: ['scripts/wallet/kaspire-wc-entry.mjs'],
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      globalName: '__KASWIN_KASPIRE_WC__',
      target: ['es2022'],
      minify: true,
      legalComments: 'none',
      charset: 'utf8',
    });
    await fs.mkdir(path.join(root, 'dist'), {recursive: true});
    await fs.writeFile(wcPath, wcResult.outputFiles[0].text, 'utf8');
    wcIntegrity = `sha256-${createHash('sha256').update(wcResult.outputFiles[0].text).digest('base64')}`;
  }

  const virtualContents = `export const protocolBundles=${JSON.stringify(loaded.protocolBundles)};`;
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: ['scripts/tools/deploy-factory-web.mjs'],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
    charset: 'utf8',
    define: {
      __KASWIN_RELEASE_TRADING__: 'true',
      __KASWIN_MAINNET_TRADING__: 'true',
      __KASWIN_KASPIRE_WC_INTEGRITY__: JSON.stringify(wcIntegrity),
    },
    plugins: [
      {
        name: 'protocol-bundles',
        setup(build) {
          build.onResolve({filter: /^@kaswin\/protocol-bundles$/}, () => ({path: 'data', namespace: 'protocol-bundles'}));
          build.onLoad({filter: /.*/, namespace: 'protocol-bundles'}, () => ({loader: 'js', contents: virtualContents}));
        },
      },
    ],
  });

  const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  assert.ok(!/require\(["']node:|from["']node:/.test(js), 'OUTPUT_NODE_IMPORT');
  const scriptHash = createHash('sha256').update(js).digest('base64');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'sha256-${scriptHash}'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src wss: https:; base-uri 'none'; form-action 'none'">
<title>Kaswin v3 Mainnet Factory Genesis（一次性部署）</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --card:#161b22; --bd:#30363d; --fg:#e6edf3; --muted:#8b949e; --ok:#3fb950; --warn:#d29922; --err:#f85149; --acc:#58a6ff; }
  * { box-sizing: border-box; }
  body { margin:0; padding:20px; background:var(--bg); color:var(--fg); font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  .wrap { max-width:920px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
  .banner { background:#2d1619; border:1px solid #f85149; border-radius:10px; padding:14px 16px; }
  .banner h1 { margin:0 0 6px; font-size:18px; color:#ff7b72; }
  .card { background:var(--card); border:1px solid var(--bd); border-radius:10px; padding:16px; }
  .card-head { display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px; flex-wrap:wrap; }
  h2 { margin:0; font-size:15px; }
  h4 { margin:12px 0 6px; font-size:13px; color:var(--muted); }
  .badge { font-size:12px; padding:2px 8px; border-radius:999px; border:1px solid var(--bd); color:var(--muted); }
  .badge.ok { border-color:var(--ok); color:var(--ok); }
  .badge.warn { border-color:var(--warn); color:var(--warn); }
  .badge.err { border-color:var(--err); color:var(--err); }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:8px; }
  input[type="text"] { flex:1; min-width:260px; padding:8px 10px; border-radius:8px; border:1px solid var(--bd); background:#0d1117; color:var(--fg); font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  button { padding:8px 14px; border-radius:8px; border:1px solid var(--bd); background:#21262d; color:var(--fg); cursor:pointer; font-weight:600; font-size:13px; }
  button:hover:not(:disabled) { border-color:var(--acc); }
  button.primary { background:#1f6feb; border-color:#388bfd; color:#fff; }
  button.danger { background:#b62324; border-color:#f85149; color:#fff; }
  button:disabled { opacity:.45; cursor:not-allowed; }
  code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; word-break:break-all; background:#0d1117; padding:1px 5px; border-radius:4px; }
  code.hl { color:#79c0ff; font-weight:700; }
  .kv { display:grid; gap:6px; }
  .kv > div { display:flex; gap:10px; align-items:baseline; flex-wrap:wrap; }
  .kv span { min-width:140px; color:var(--muted); font-size:13px; }
  table { width:100%; border-collapse:collapse; margin-top:4px; font-size:12px; }
  th, td { border:1px solid var(--bd); padding:6px 8px; text-align:left; vertical-align:top; }
  th { background:#0d1117; color:var(--muted); }
  .confirm-line { display:flex; gap:8px; align-items:flex-start; margin:14px 0 10px; padding:10px 12px; border:1px solid #d29922; border-radius:8px; background:#231c0d; cursor:pointer; }
  .ok-text { color:var(--ok); margin-top:4px; }
  .warn-text { color:var(--warn); margin-top:4px; }
  pre { background:#0d1117; border:1px solid var(--bd); border-radius:8px; padding:12px; overflow:auto; font-size:12px; margin:10px 0; }
  a { color:var(--acc); word-break:break-all; }
  .log { max-height:220px; overflow:auto; background:#0d1117; border:1px solid var(--bd); border-radius:8px; padding:8px 10px; font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace; }
  .log-ok { color:var(--ok); }
  .log-warn { color:var(--warn); }
  .log-err { color:var(--err); }
  .qr-box { margin-top:10px; padding:12px; background:#0d1117; border:1px solid var(--bd); border-radius:8px; display:none; text-align:center; }
  .qr-box img { background:#fff; padding:8px; border-radius:8px; max-width:220px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="banner">
    <h1>Kaspa 主网一次性部署：Kaswin v3 Factory Genesis</h1>
    <div>本页面仅用于一次性生成主网 4 槽位 Factory（<code>FACTORY_GENESIS</code>）：永久锁仓 <b>4 × 4 = 16 KAS</b> + 极少量矿工费，找零退回你的同一主网地址。全程由你的钱包本地签名，服务端零私钥接触。</div>
  </div>

  <div class="card">
    <div class="card-head">
      <h2>0. 合约模板校验（Kaswin v3）</h2>
      <span id="profile-status" class="badge">校验中…</span>
    </div>
    <div><b>Profile ID：</b><code id="profile-id">-</code></div>
  </div>

  <div class="card">
    <div class="card-head">
      <h2>1. 主网 wRPC 节点（自动校验 mainnet + 同步 + UTXO 索引）</h2>
      <span id="node-status" class="badge">未连接</span>
    </div>
    <div class="row">
      <input id="custom-node" type="text" placeholder="留空自动连接公共主网 v2.1.0 节点，或填入自定义 wss://...">
      <button id="btn-connect-node">连接 / 重连节点</button>
    </div>
    <div id="node-info" style="margin-top:8px;"></div>
  </div>

  <div class="card">
    <div class="card-head">
      <h2>2. 连接主网钱包（请先切换至 Mainnet）</h2>
      <span id="wallet-status" class="badge">未连接</span>
    </div>
    <div class="row">
      <button id="btn-kasware" class="primary">连接 KasWare</button>
      <button id="btn-kastle" class="primary">连接 Kastle</button>
      <button id="btn-kaspire" class="primary">连接 Kaspire</button>
      <button id="btn-disconnect-wallet" disabled>断开钱包</button>
    </div>
    <div id="ext-hint" style="margin-top:6px;color:var(--muted);font-size:12px;"></div>
    <div id="kaspire-qr-box" class="qr-box">
      <div style="margin-bottom:8px;">请用 Kaspire（已切主网）扫描下方二维码配对：</div>
      <img id="kaspire-qr-img" alt="Kaspire QR">
      <div style="margin-top:8px;"><a id="kaspire-open-link" href="#" target="_blank" rel="noopener noreferrer">在 Kaspire 中打开</a></div>
    </div>
    <div id="wallet-info" style="margin-top:8px;"></div>
    <div id="utxo-summary" style="margin-top:6px;"></div>
  </div>

  <div class="card">
    <div class="card-head">
      <h2>3. 构造并核对主网 FACTORY_GENESIS 交易</h2>
      <button id="btn-build" class="primary" disabled>构造交易预览（不签名）</button>
    </div>
    <div id="preview-box" style="display:none;">
      <div id="preview-content"></div>
      <label class="confirm-line">
        <input id="chk-confirm" type="checkbox">
        <span>我已逐项核对以上 <b>Kaspa Mainnet</b> 参数、<b>16 KAS</b>（4 × 4 KAS）永久锁仓输出、我的找零地址与矿工费，确认签名并广播这 1 笔主网部署交易。</span>
      </label>
      <div class="row">
        <button id="btn-sign-send" class="danger" disabled>签名并广播主网 FACTORY_GENESIS</button>
      </div>
    </div>
  </div>

  <div id="result-box" class="card" style="display:none;">
    <div class="card-head">
      <h2>4. 主网部署回执与链上实证</h2>
      <span id="result-status" class="badge">处理中…</span>
    </div>
    <div style="margin-bottom:8px;">区块浏览器：<a id="result-link" href="#" target="_blank" rel="noopener noreferrer">-</a></div>
    <button id="btn-copy-result" class="primary" style="display:none;">复制部署回执 JSON</button>
    <pre id="result-json">等待结果…</pre>
  </div>

  <div class="card">
    <div class="card-head"><h2>执行日志</h2></div>
    <div id="log" class="log"></div>
  </div>
</div>
<script>${js}</script>
</body>
</html>
`;

  const outPath = path.join(root, 'dist/deploy-factory.html');
  await fs.mkdir(path.dirname(outPath), {recursive: true});
  await fs.writeFile(outPath, html, 'utf8');
  console.log(`Built ${outPath} (${Buffer.byteLength(html)} bytes, sha256=${sha256Hex(html)}, profile=${loaded.primaryProfileId}, wcIntegrity=${wcIntegrity})`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
