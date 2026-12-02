# 开发说明

当前开发与发布对象为 **`kaswin-v3` 统一多资产协议**（原生 `KAS` / `TKAS` + 任意 `KCC-20` 代币），支持 **Kaspa 主网（默认）** 与 **Testnet 10** 切换。

## 工具链与主构建

Node.js 要求 ≥ 22，代码使用 ESM；TypeScript 5.8.3 编译核心和页面，esbuild 0.28.2 打包浏览器程序。正常 HTML 构建直接使用固定合约产物，无需运行 SilverScript 编译器。

| 入口 | 用途 |
|---|---|
| `npm run build` | 默认主网单页构建（页面可在设置中切换 TN10） |
| `npm run build:tn10` | 默认 TN10 单页构建（`--mode=tn10`） |
| `npm run build:core` | 由 `build/core.mjs` 编译 `scripts/core/src/` |
| `npm run check:core` | 比较核心源码与生成物一致性 |
| `build/build.mjs` / `buildKaswin` | 主构建脚本与导出函数（含 `tsc` 类型检查与 `checkGraph` 依赖检查门） |
| `contracts/kaswin-v3/prepare-sources.mjs` | 显式展开 `kaswin-v3` 合约模板源码 |
| `contracts/kaswin-v3/compile-contracts.mjs` | 显式重新编译 `kaswin-v3` 11 模板固定合约 |

主构建流程为：

1. 编译 `scripts/core/src/` 到 `scripts/core/lib/`。
2. 由 `build/protocol-bundles.mjs` 校验并加载 `contracts/kaswin-v3/artifacts/` 固定 11 模板产物、`network-pins.json` 及共享 `kcc20-suffix.json`，设置主 Profile ID（`5f0e4e3e...30eca1c`）。
3. 以 `web/app/app.ts` 为入口，合入 `web/ui/` 模板、样式、视图和强类型多语言包，并按需打包 Kaspire WalletConnect 模块（带 SRI 校验）。
4. 输出自包含 `dist/index.html`、`dist/kaspire-wc.js`、`dist/build-manifest.json` 与 `dist/_headers`。

manifest 记录版本、模式、兼容 Profile 清单与源码/产物哈希，本身不代表业务验收或部署批准。

## 修改源码

- **核心基础**：修改 `scripts/core/src/`，不手改生成的 `scripts/core/lib/`；运行时统一经 `scripts/core.mjs` 引入。
- **Kaswin v3 协议与轮次层**：
  - 协议实现在 `scripts/protocols/kaswin-v3.mjs` 与 `scripts/protocols/kaswin-v3/{constants,codec,profile,tx,draw,round,discovery,index}.mjs`，经 `scripts/protocols/installed-v3.mjs` 注入协议注册表；
  - 共享 KCC-20 / KCC-23 编解码在 `scripts/protocols/kcc20-core.mjs`；
  - 轮次控制、索引客户端、网络管理在 `scripts/round/{controller,controller-core,indexer-http,indexer-client,network}.mjs`；
  - 意图、冲突分类、本地存储与钱包层在 `scripts/tracking/`、`scripts/store/`、`scripts/wallet/`。
- **网页层**：
  - 编排与状态同步在 `web/app/{app,bridge,draw-verify,types,settings,share}.ts`；
  - 视图、样式、交互与语言包在 `web/ui/{views,styles.css,interaction,draw-readiness,index.template.html}` 与 `web/ui/locales/{schema,zh-cn,en,index}.ts`；
  - 构建门 `checkGraph` 强制禁止 `web/` 直接引用具体协议实现，保持视图与协议解耦。
- **合约模板与锚定**：
  - `contracts/kaswin-v3/templates/*.sil.in` 与 `common.sil.inc` 为源文件；编译产物、哈希与双网 4 槽 Factory 锚定保存在 `contracts/kaswin-v3/artifacts/{template-pins,network-pins}.json`。
  - 修改模板或 Profile 身份属于破坏性兼容变更，必须更新 `CHANGELOG.md` 的 `Contract Profile Changes` 节（`release.yml` 会在发版时自动校验）。

## 网络与索引配置

主网与 TN10 默认节点来自 `scripts/chain/mainnet.mjs` 与 `scripts/chain/tn10.mjs`，默认 KCI 索引分别为 `https://indexer.kaspay.top/mainnet` 与 `https://indexer.kaspay.top/tn10`。构建时可通过 CLI 参数（`--mainnet-indexer`、`--tn10-indexer`、`--mainnet-node`、`--tn10-node`）或对应 `KASWIN_*` 环境变量覆盖。

## 测试与验证分层

| 路径 | 内容 |
|---|---|
| `tests/unit/` | 视图、索引客户端、控制器、钱包、存储与 `kaswin-v3` 适配器/引擎/KCC-23 单元测试 |
| `tests/contracts/` | `kaswin-v3` 真实 VM 边界校验（`kaswin-v3-vm-verify.mjs`）及历史归档基线 |
| `tests/redteam/` | `kaswin-v3` 红队真实 VM 攻击拦截套件（`kaswin-v3-redteam.mjs`）与历史基线 |
| `tests/web/` | Mock Chromium 全流程浏览器 E2E（`kaswin-v3-browser.test.mjs`）、外部钱包桥接与场景辅助 |
| `tests/helpers/fake-node.mjs` | 共享节点替身 |

离线单测、真实 VM、红队拦截、Mock Chromium 浏览器 E2E、TN10 实链与主网实链证据须严格分层记录，不混写成“全验证”。`node_modules/`、`scripts/core/lib/`、`dist/`、本地测试钱包私钥与运行输出均被 `.gitignore` 忽略。
