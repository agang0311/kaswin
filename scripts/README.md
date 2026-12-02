# 运行时脚本

网页与工具调用的 Kaswin 协议、网络、钱包与交易处理模块。金额使用 `bigint` 或十进制字符串，运行时不依赖 WASM SDK。

- `core/src/`：统一 TypeScript 基础模块（字节、哈希、交易序列化、mass、CID 等）；`core/lib/` 由 `npm run build:core` 生成。
- `core.mjs` / `errors.mjs`：协议运行时门面与公共错误辅助。
- `protocols/`：协议注册表与适配器，核心启用 `kaswin-v3.mjs` / `kaswin-v3/*`、`kcc20-core.mjs` 与 `installed-v3.mjs`（旧版 `rolling-v1.mjs`、`kusdt-v2.mjs` 归档保留）。
- `chain/`：主网与 Testnet 10 显式网络配置（`mainnet.mjs`、`tn10.mjs`）、节点连接、PR #1164 读接口、RPC/REST、费用与接受证据读取。
- `round/`：轮次控制器（`controller.mjs`、`controller-core.mjs`）、网络封装（`network.mjs`）、只读 KCI 索引客户端（`indexer-http.mjs`、`indexer-client.mjs`）、开奖证明与确认检查。
- `store/`：轮次与意图持久化编码（`codec.mjs`）及 IndexedDB 存储（`round-store.mjs`）。
- `tracking/`：待决交易意图恢复（`intent.mjs`）与节点拒绝/冲突分类（`conflict.mjs`）。
- `wallet/`：KasWare/Kastle 扩展接入、Kaspire（WalletConnect）接入、只读地址、TN10 测试内存钱包及 Schnorr 签名辅助。
- `indexer/`：只读参考索引服务模块（服务端逻辑不进入浏览器产物）。
- `tools/`：一次性 Factory 部署页面入口与 TN10 KCC-20 测试代币部署工具。
- `release-safety.mjs`：编译模式对应的交易权限与发送权限检查。

网络必须显式传入。Indexer、REST、通知与本地缓存只提供发现线索，状态合法性与交易接受必须以连接节点的实际数据及固定模板哈希复核为准。

模块关系和不变量见[架构说明](../docs/ARCHITECTURE.md)。
