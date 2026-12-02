# Kaswin v3 Unified Raffle Contracts (11-Template `M_SETTLE` DAG, Tier A + Immediate Collect Incentive Pool)

> 状态：**Kaswin v3 11 模板 `M_SETTLE` 升级版全流程闭环通过（11/11 `silverc 1.0.1` 编译通过；`hydrogen查漏` 静态审计 + 复查 0 Critical / 0 High；`redteam` 真实 VM 140/140 全拦截、0 攻破；`tester` 六项全量复测全通过：真实 VM 引擎 5/5 + 边界矩阵 109/109 + 红队复验 140/140 + `tsc` 0 + 单测 72/72 + Chromium E2E 1/1；Rust KCI 已同步并部署）**。
> 实链状态：
> - **Kaspa 主网 11 模板 4 槽 Factory 已部署**（`kaswinCid = c0cacc182193fc5e307ee9f1c7d38b35724095c8488ef6b3a11067fd4bfd6cbd`，`factoryGenesisTxid = a9836283e1b0c21e62ad9c8b76e555e26dc31cbd1dfc675fc5417544ca08b699`，DAA `607633887`，已由生产 `indexer.kaspay.top` 实时索引全部 4 槽位及主网轮次）；
> - **TN10 11 模板 4 槽 Factory 已部署**（`kaswinCid = fadca6dd09a23e5f559e89f754f4bdc702b730967fd868a62690360a362dd832`，`factoryGenesisTxid = 4f0990f064e748dbbd673f4ae516f8325100cc48dfe3f2bef90e978e18d0886c`，DAA `636870459`，已由 KCI 实时索引全部 4 槽位）；
> - 双网锚定信息均记录于 [artifacts/network-pins.json](artifacts/network-pins.json)。
> 上游规格：[V3-RESEARCH-NOTES.md](../../docs/V3-RESEARCH-NOTES.md)、[V3-UNIFIED-SPEC.md](../../docs/V3-UNIFIED-SPEC.md)。

## 6 项核心架构与降费设计（保留 `1,024 × 1,024` 档位 A 容量）
1. **合并 `M_SETTLE` 统一结算（14 → 11 模板）**：取消 `M_DISPATCH` / `S_PAYOUT_*` / `S_REFUND_*` 中间阶段，`M_SEALED`（`DRAW`）与 `M_COLLECT_*`（`1~2` 票退款）直接转入 `M_SETTLE_KAS` / `M_SETTLE_KCC20`；所有未结清轮次（售票、归集、封盘、派奖、退款）始终保有 1 个挂在 `kaswinCid` 下的活 Manager UTXO，实现**零 Indexer 隐私模式广场直连发现**，并将结算交易笔数与手续费降低约 50%–70%。
2. **极简 264B `S_FROZEN` 叶子**：分片 `shardTickets >= 3` 冻结时丢弃 `records[]`（`120B` 紧凑态、`recordCount=0`），`1..2` 票微片保留 `1..2` 条记录（`152B`/`188B`）；`s_frozen` 仅提供 0 参 `spend()` 叶子（tail `141B`），由 `M_SETTLE_*` 协同直接销毁并退还各片全额押金（KAS `2 KAS` / KCC-20 `4 KAS`）。
3. **12 小时专属自领期自包含锚定（`unlockDaa`）**：`M_SETTLE` 在 `[146..154)` 携带 8B `unlockDaa`（初始 `0`）。首次非末批结算通过 witness `inDaa == OpTxInputDaaScore(0)` 一次性锁定 `unlockDaa = inDaa + 432000` 并永久固化，既防多批结算重置 12h 计时，也保持节点直连恢复与 KCI 解析 100% 无状态。
4. **严格匹配主网 3,885B KCC-20 上限**：`m_settle_kas` 单批上限 `MAX_BATCH = 8`；`m_settle_kcc20` 单批上限 `MAX_KCC20_BATCH = 3`（精确匹配已部署主网 3,885B KCC-20 合约 `MAX_DELEGATES = 2`），同时支持赢家合并自有 KCC-20 UTXO（`k + mergeCount <= 3`）；1~2 票退款单笔全额退完并同时销毁 Manager 退还创建者 4 KAS。
5. **零拷贝复用 + 拆分 `M_COLLECT_*`**：KCC-20 合约从 KCC-20 输入末尾零拷贝读取 `3,885 B` `kcc20Suffix`；`M_OPEN_*` 仅 `2.8–3.3 KB`。
6. **即时无许可归集激励池**：开片预存 `COLLECT_BASE_RESERVE = 0.08 KAS`，每笔 `BUY_*` 追加 `COLLECT_PER_BUY_RESERVE = 0.0002 KAS`（满片 `1,024` 笔共 `0.2846 KAS`）。封盘 `tx.daa >= closeDaa` 后立即无许可释放全额激励池给 `COLLECT_BATCH` 执行者，`S_FROZEN` 保留 100% 完整押金。

## 11 模板编译清单（`MAX_BATCH=8`, `MAX_KCC20_BATCH=3`, `MAX_SHARDS=1024`, `MAX_RECORDS=1024`, `MAX_STATE_BYTES=73842`）

完整机读清单见 [artifacts/template-pins.json](artifacts/template-pins.json)：

| 编译顺序 | 模板 | 合约名 | Bytecode | Tail | `templateHash` |
|---:|---|---|---:|---:|---|
| 1 | `s_frozen` | `KaswinV3ShardFrozen` | 264 B | 141 B | `f9f8c36011b645851556b0c0bc0600706b32335b648f0df2484de23671408770` |
| 2 | `m_settle_kas` | `KaswinV3ManagerSettleKas` | 8,390 B | 8,201 B | `4817b29b6931c378d761147cba62a8507609776b9f0debe7c315885632f966a4` |
| 3 | `m_settle_kcc20` | `KaswinV3ManagerSettleKcc20` | 8,539 B | 8,350 B | `a4089b5105ceab5e062f6eee08285cf16c16c7ccad2313d0b2bdf760b91e3edc` |
| 4 | `s_open_kas` | `KaswinV3ShardOpenKas` | 2,031 B | 1,876 B | `47006a1776ce64fe2d199711d8398c550f7bb7919ad297183e5cbf34667e3bad` |
| 5 | `s_open_kcc20` | `KaswinV3ShardOpenKcc20` | 2,830 B | 2,675 B | `fc7adef380aae03024a64b9859a9b82986c9e8cf9cb9fc0cdbc93fdcf0ce333f` |
| 6 | `m_sealed` | `KaswinV3ManagerSealed` | 2,872 B | 2,683 B | `4a458aea4cfc558056757f782372920567aa9da61d0d30b5f96a3df4665e1dcd` |
| 7 | `m_collect_kas` | `KaswinV3ManagerCollectKas` | 8,488 B | 8,339 B | `6cb79711cd66af24264eac77f475bf32f0272de58b4f972b4d0f80080cc976d3` |
| 8 | `m_collect_kcc20` | `KaswinV3ManagerCollectKcc20` | 8,326 B | 8,177 B | `a9fc3f6336347210d6ecf703739dae6e5fda4fb1abea13315ac628c164d13e1a` |
| 9 | `m_open_kas` | `KaswinV3ManagerOpenKas` | 2,830 B | 2,713 B | `adfa379c782eefede796489b389ec963764a42ecdc674d8fa4a769de48fd1650` |
| 10 | `m_open_kcc20` | `KaswinV3ManagerOpenKcc20` | 3,370 B | 3,253 B | `46e6c730a72dd0dd887be5c20f7566e3c5ddc25beb7685f6f0ccf4d127b88458` |
| 11 | `factory` | `KaswinV3Factory` | 1,791 B | 1,777 B | `5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c` |

## 离线编译命令（不跑测试 / VM / 节点）

```bash
node ./contracts/kaswin-v3/compile-contracts.mjs
```
