# 架构说明

Kaswin 当前主实现为 **`kaswin-v3`（11 模板 `M_SETTLE` 统一协议）**，同时支持原生 `KAS` / `TKAS` 与任意标准 `KCC-20` 代币，保留 `contracts/`、`scripts/`、`web/`、`build/`、`tests/`、`docs/` 的顶层分层。应用支持 **Kaspa 主网（默认）** 与 **Testnet 10** 切换；旧版 `rolling-v1` 与 `kusdt-v2` 合约源码与脚本仅留档保留，不再打包进网页前端。

## 模块

| 目录 / 入口 | 责任 |
|---|---|
| `contracts/kaswin-v3/` | 11 份 `kaswin-v3` 固定源码、模板（`templates/*.sil.in`）、编译产物（`artifacts/*.json`）、`template-pins.json` 与双网 4 槽 Factory 锚定（`network-pins.json`）；根目录与 `contracts/kusdt-v2/` 为历史归档 |
| `scripts/core/src/` | 通用基础能力（字节、BLAKE2b/BLAKE3 哈希、交易序列化、CID、mass、脚本编码等）与旧核心模块 |
| `scripts/core.mjs` | 统一协议基础入口，连接编译后的 `scripts/core/lib/` 与密码学/地址能力 |
| `scripts/protocols/` | 协议插件抽象与注册表（`registry.mjs`、`installed-v3.mjs`、`kcc20-core.mjs`、`receipts.mjs`）以及主实现 `kaswin-v3.mjs` / `kaswin-v3/*`（含编解码、交易构造、发现、开奖、轮次投影） |
| `scripts/chain/` | 网络上下文（主网 / TN10）、节点连接、PR #1164 读接口与 RPC/REST、费用和接受证据读取 |
| `scripts/round/` | `controller.mjs` / `controller-core.mjs` 轮次控制器、`indexer-http.mjs` / `indexer-client.mjs` 只读索引客户端、`network.mjs` 网络适配、开奖证明与确认检查 |
| `scripts/store/` | `codec.mjs` 持久化编码；`round-store.mjs` 轮次与意图存储 |
| `scripts/tracking/` | `intent.mjs` 提交意图与恢复；`conflict.mjs` 拒绝和冲突分类 |
| `scripts/wallet/` | 扩展钱包（KasWare / Kastle）、Kaspire（WalletConnect）、只读收款地址、TN10 测试内存钱包及 Schnorr 签名能力 |
| `scripts/indexer/` | 参考只读索引服务模块（服务端归档与扫描器不进入网页运行时） |
| `web/app/` | `app.ts` 应用入口、`bridge.ts` 协议无关运行时接线、`draw-verify.ts` 离线复算与 Python 验真脚本生成、类型、设置与分享 |
| `web/ui/` | 协议无关模板、样式、视图（`views.ts`，含动态 1,024 像素票墙）、交互、格式化与强类型多语言包（`locales/`） |
| `build/` | 统一核心编译（`core.mjs`）、纯 `kaswin-v3` 产物聚合（`protocol-bundles.mjs`）、单页构建（`build.mjs`，含 `web/` 协议解耦检查门）与 Factory 部署辅助工具 |
| `tests/` | 单测、真实 VM 校验（`kaswin-v3-vm-verify.mjs`）、红队基线（`kaswin-v3-redteam.mjs`）、浏览器离线 E2E（`kaswin-v3-browser.test.mjs`）与节点替身 |

核心不选择端点、不连接节点、不接触 DOM 或钱包。网页通过 `ProtocolAdapter` 与 `RoundInteractiveModel` 保持协议无关，构建门 `checkGraph` 禁止 `web/` 直接引用具体协议实现。

## 状态与资金（`kaswin-v3` 11 模板 `M_SETTLE` DAG）

每个网络部署一个 4 槽 `Factory` 合约（固定 `kaswinCid`），并发分配递增 `roundId` 且无需额外登记输出。每轮由 1 个挂在 `kaswinCid` 下的活 Manager UTXO 与最多 1,024 个并行分片 UTXO 组成（每片最多 1,024 笔购买，不限总票数）：

```text
Factory slot → CREATE_ROUND → M_OPEN_{KAS,KCC20}（锁定 4 KAS 创建押金）
M_OPEN → OPEN_SHARD / BUY → 并行 S_OPEN_{KAS,KCC20}（开片锁定可退分片押金 + 归集储备）
M_OPEN → EMPTY_CLOSE → EMPTY（退还 4 KAS 创建押金）
M_OPEN → START_COLLECT → M_COLLECT_{KAS,KCC20}
M_COLLECT + S_OPEN → COLLECT_BATCH → S_FROZEN（264B 紧凑叶子，释放即时归集激励）
M_COLLECT（≥ 3 票）→ M_SEALED → (+100 DAA) DRAW → M_SETTLE_{KAS,KCC20}（12h 自领期后可代推）
M_SEALED（+12h 未开奖）→ REROLL → 延后重选目标区块
M_COLLECT（1–2 票）→ M_SETTLE_{KAS,KCC20}（全额原路退款）
M_SETTLE + S_FROZEN → 分批派奖 / 退款 → PAID / REFUNDED（全额退还创建与分片押金）
```

具体输入输出、单批上限（`MAX_BATCH = 8` for KAS、`MAX_KCC20_BATCH = 3` for KCC-20，匹配主网 3,885B KCC-20 合约 `MAX_DELEGATES = 2`）、12 小时自包含 `unlockDaa` 锚定与安全边界见 [contracts/kaswin-v3/README.md](../contracts/kaswin-v3/README.md) 与 [V3-UNIFIED-SPEC.md](V3-UNIFIED-SPEC.md)。

金额在内存中使用 sompi / 最小单位 `bigint`，对外数据使用十进制字符串。押金、票款、储备激励、执行者激励与网络费分别计算。

## 网络、钱包与核验

主网与 TN10 默认节点分别位于 `scripts/chain/mainnet.mjs` 与 `scripts/chain/tn10.mjs`，默认 KCI 只读索引分别为 `https://indexer.kaspay.top/mainnet` 与 `https://indexer.kaspay.top/tn10`（主网与 TN10 均通过 `protocol=kaswin-v3` 过滤）。

- **双路径零信任发现**：KCI 索引仅提供只读列表与历史摘要线索；客户端同时支持通过 PR #1164 RPC（`getUtxosByCovenantIds`、`getTransactionsByAcceptingBlock`）直接向节点读取 `kaswinCid` 下活跃 UTXO 并校验 `p2sh(blake2b256(redeemScript)) === utxo.spk`。
- **开奖验真与随机性边界**：开奖取 `sealedDaa + 100` 跨越块哈希前 7 字节大端序对总票数取模，前端内置本地复算与零依赖 Python 3 验证脚本。区块包含不等于接受，接受状态以节点选中链复核为准；在超高额奖池下，挖出目标块的矿工存在放弃区块奖励以重掷的理论博弈边界。
- **钱包层**：支持 KasWare、Kastle、Kaspire（WalletConnect，按需加载 `dist/kaspire-wc.js`）、只读收款地址及 TN10 测试内存签名（主网已禁用内存明文私钥）。交易需逐笔确认预览、核对网络/账户与签名，待决提交保留意图并通过链上接受证据恢复。

## 构建与产物

`build/core.mjs` 编译 `scripts/core/src/` 到 `scripts/core/lib/`；`build/protocol-bundles.mjs` 仅打包固定 `kaswin-v3` 11 模板产物、`network-pins.json` 与共享 `kcc20-suffix.json`；`build/build.mjs` 以 `web/app/app.ts` 为入口生成自包含 `dist/index.html`、`dist/kaspire-wc.js`、`dist/build-manifest.json` 与 `dist/_headers`（默认主网模式，`--mode=tn10` 生成默认 TN10 产物）。
