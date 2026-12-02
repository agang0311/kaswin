# Kaswin

**基于 Kaspa L1 的无需许可、无后台服务器的链上抽奖协议与纯静态应用。**

[English](README.md) | 中文 · [在线体验](https://win.kaspay.top) · [历史发布](https://github.com/agang0311/kaswin/releases) · [更新日志](CHANGELOG.md)

Kaswin 是开源的 Kaspa Layer-1 抽奖协议与单页网页应用，基于 [SilverScript](https://github.com/kaspanet/silverscript) Covenant 合约与 TypeScript/JavaScript 客户端构建。全部票款与奖金由链上合约直接托管——没有后台服务器、没有管理员私钥，也没有平台抽成。

## 核心特性

- **100% 链上合约托管**：票款保管、开奖、派奖与退款全部由 Kaspa L1 Covenant 强制执行，**0% 平台手续费**，仅需支付 Kaspa 网络矿工费。
- **统一多资产协议（`kaswin-v3`）**：单套 11 模板 `M_SETTLE` 合约 DAG 同时支持原生 **`KAS` / `TKAS`** 与任意标准 **KCC-20** 代币（内置主网 `kUSDT`，自定义代币自动从链上解析 **KCC-23** 名称与小数位）。单轮支持最多 **1,024 个并行分片 × 每片 1,024 笔购买**、不限总票数，并通过 4 槽 Factory 合约免登记费自动公开发现。
- **可独立验证的链上开奖**：封盘满 100 DAA 后，按选中链目标区块哈希前 7 字节大端序确定性计算中奖票号（`int(target_block_hash[:14], 16) % total_tickets + 1`）。已开奖轮次详情页内置本地复算，并可一键导出零依赖 Python 3 离线验证脚本。
- **零后端、双路径发现**：构建产物为自包含静态网页（`dist/index.html` + `dist/kaspire-wc.js`），浏览器直连 Kaspa 节点（wRPC），同时支持只读 KCI 索引与零信任节点直连发现（`getUtxosByCovenantIds` 与 `getTransactionsByAcceptingBlock`）。
- **无需许可的结算、自领保护期与全额退款**：任何人均可推进分片归集（由分片内置储备池支付即时归集激励）、开奖、12 小时开奖超时重掷或结算。开奖后赢家享有 **12 小时专属免激励自领期**，超时后他人可协助派奖并获得创建时设定的每片激励；到点售出不足 3 张时，票款与押金按原路全额退回。
- **多钱包支持**：支持 **KasWare**、**Kastle**、**Kaspire**（WalletConnect）及只读收款地址；主网禁用内存明文私钥，Testnet 10 保留测试内存私钥。

## 工作原理

1. **发起轮次**：选择原生 `KAS` / `TKAS`、已知 KCC-20 代币（如主网 `kUSDT`）或任意自定义 KCC-20 合约 CID，设置单张票价、开奖时间及可选超时派奖激励，并冻结 **4 KAS** 可退创建押金（通过 Factory 自动上广场，免登记费）。
2. **并行分片购票**：在开始归集前任何人均可购票；首购开新通道暂锁可退分片押金（原生币 **2 KAS**；KCC-20 为 **4 KAS**，含 2 KAS 账本 + 2 KAS 金库）及少量归集储备，结算后押金原路全额退回。
3. **归集封盘与开奖**：到达开奖时间后，任何人可将活动分片归集为紧凑冻结片（`S_FROZEN`）并封盘（空轮可直接结束、不足 3 张直接进入原路退款）。封盘满 100 DAA 后，任何人可凭目标区块哈希触发链上开奖。
4. **派奖或退款**：开奖后 12 小时内赢家免激励自领 100% 奖池；超时后他人可代推派奖获取激励。全部分片结清后，创建押金与各分片押金自动原路全额退回。

## 内置协议与合约 Profile

本构建将 `kaswin-v3` 11 模板 `M_SETTLE` 协议按确定性 64 位十六进制 Contract Profile ID（`factory` 固定模板哈希）锚定至构建产物：

| 协议 | 支持资产 | 支持网络 | 分片模型 | Contract Profile ID |
|---|---|---|---|---|
| `kaswin-v3` | `KAS` / `TKAS` 及任意 KCC-20 代币 | 主网、Testnet 10 | 最多 1,024 并行分片 × 每片 1,024 笔 | `5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c` |

已锚定的 4 槽 Factory Covenant ID（详见 [network-pins.json](contracts/kaswin-v3/artifacts/network-pins.json)）：

- **Kaspa 主网**：`c0cacc182193fc5e307ee9f1c7d38b35724095c8488ef6b3a11067fd4bfd6cbd`
- **Testnet 10**：`fadca6dd09a23e5f559e89f754f4bdc702b730967fd868a62690360a362dd832`

- **旧版 Profile 隔离**：`kaswin-v3` 前端不再兼容历史 `rolling-v1` 与 `kusdt-v2` 轮次；如需查看或操作旧 Profile 历史轮次，请使用 [Releases](https://github.com/agang0311/kaswin/releases) 中对应的历史构建产物。
- **节点直连与抗历史裁剪**：未结清的 `kaswin-v3` 轮次始终在 `kaswinCid` 下保有活 Manager UTXO，支持无索引直连节点发现与核验；节点裁剪历史块后，客户端仍可借助本地缓存、KCI 索引或 REST 回退恢复 `redeemScript` 原像并完成结算。

## 本地构建与自托管

需要 **Node.js 22 或更新版本**：

```sh
npm ci
npm run build        # 默认主网产物（可在设置中切换 Testnet 10）
# 或：
npm run build:tn10   # 默认 Testnet 10 产物
```

构建输出至 `dist/`：

```text
dist/
  index.html           # 自包含单页应用（内嵌固定 kaswin-v3 合约产物与 CSP 哈希）
  kaspire-wc.js        # 按需加载的 Kaspire WalletConnect 模块（SRI 校验）
  build-manifest.json  # 可复现的源码哈希、版本号与 compatibleProfiles 清单
  _headers             # 适用于静态托管（如 Cloudflare Pages）的安全响应头
```

将 `dist/` 部署到任意静态托管站点或本地打开即可运行。如需在构建期覆盖默认节点/索引地址，无需修改源码，直接传入 CLI 参数（`--mainnet-indexer`、`--tn10-indexer`、`--mainnet-node`、`--tn10-node`）或对应 `KASWIN_*` 环境变量即可。

## 安全模型与验证边界

- **以节点核验为准**：在 Kaspa L1 上，交易被区块包含不等于被接受（accepted）。索引器与 REST 仅用于只读发现，客户端会对照已连接的 Kaspa 节点与固定模板哈希独立核验 UTXO 状态与交易接受情况。
- **随机性边界**：开奖依赖封盘后 100 DAA 的链上未来目标区块哈希，平台与轮次发起人无法干预结果；但在超高额奖池下，恰好挖出目标块的矿工理论上存在放弃区块奖励以重掷结果的博弈动机。
- **密钥与金额精度**：主网禁用内存明文私钥，签名由钱包扩展或 Kaspire 移动端完成；所有金额均采用 `bigint` 或十进制字符串处理，避免浮点精度误差。
- **审计说明**：相关合约尚未经过第三方商业安全审计。参与主网资金交互前请先阅读合约规则并核对交易确认页明细。

## 仓库结构

```text
contracts/   SilverScript 合约源码、模板与固定产物（当前启用 kaswin-v3；rolling-v1 与 kusdt-v2 归档保留）
scripts/     核心编解码/密码学/mass（TS）、协议插件（kaswin-v3）、链连接、轮次控制器、钱包与索引器
web/         TypeScript 应用编排（app/）与视图、样式、多语言包（ui/）
build/       核心 TS 编译、协议插件打包、单页静态构建与部署工具
tests/       单元测试、合约/VM 校验、红队基线与浏览器离线回归测试
docs/        架构设计、开发指南与协议规范文档
```

## 进阶文档

- [架构说明](docs/ARCHITECTURE.md)
- [开发指南](docs/DEVELOPMENT.md)
- [Kaswin v3 合约说明（`kaswin-v3`）](contracts/kaswin-v3/README.md) · [Kaswin v3 统一协议规格](docs/V3-UNIFIED-SPEC.md)
- [归档历史合约（`rolling-v1`）](contracts/README.md) · [归档历史合约（`kusdt-v2`）](contracts/kusdt-v2/README.md)
- [运行时与协议脚本](scripts/README.md) · [网页客户端](web/README.md)
- [更新日志与 Profile 兼容策略](CHANGELOG.md)
