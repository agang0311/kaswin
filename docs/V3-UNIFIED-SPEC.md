# Kaswin v3 统一奖池工程规格书（状态布局、11 模板 `M_SETTLE` DAG、动作表与不变量）

> 状态：**Kaswin v3 11 模板 `M_SETTLE` 升级版已完成离线编译、静态安全审计与核心引擎真实 VM 验证（11/11 `silverc 1.0.1` 编译通过；`hydrogen查漏` 静态安全审计 0 Critical / 0 High；`tester` 真实 VM 引擎测试 5/5 + 适配器/页面单测 40/40 + Chromium E2E 1/1 通过；独立 VM 边界矩阵与红队对抗集同步复测中；Testnet 10 / 主网实链 11 模板部署为 `NOT_RUN`）**。
> 上游业务与架构定案见 [V3-RESEARCH-NOTES.md](V3-RESEARCH-NOTES.md)。
> 目标工具链：SilverScript `1.0.1` + `rusty-kaspa`（Toccata Covenants 激活环境；无自研 Indexer 节点直连需含 PR #1164 `getUtxosByCovenantIds` / `getTransactionsByAcceptingBlock`）+ Trestly 标准 `KCC20.sil`。

---

## 1. 固定协议常量

| 常量 | 值 | 说明 |
|---|---|---|
| `PROTOCOL_VERSION` | `0x03` | 状态偏移 `1` 的统一协议版本号 |
| `FACTORY_SLOTS` (`stride`) | `4` | 创世一次性派生 4 个并行工厂槽位，槽位 `i` 发号 `i, i+4, i+8...` |
| `FACTORY_DEPOSIT` | `400_000_000` sompi（`4 KAS`） | 每个工厂槽位永久锁定押金（4 槽合计 `16 KAS`，永不销毁） |
| `MANAGER_DEPOSIT` | `400_000_000` sompi（`4 KAS`） | 创建者出资，管理销毁时 100% 退还创建者 |
| `SHARD_KAS_DEPOSIT` | `200_000_000` sompi（`2 KAS`） | 原生 KAS 分片押金（票款直接累加在该分片原生 `value` 中） |
| `SHARD_LEDGER_DEPOSIT` | `200_000_000` sompi（`2 KAS`） | KCC-20 分片账本 UTXO 押金 |
| `SHARD_VAULT_DEPOSIT` | `200_000_000` sompi（`2 KAS`） | KCC-20 分片金库 UTXO 押金（销毁时合计 `4 KAS` 退还首购买家） |
| `SHARD_KCC20_TOTAL_DEPOSIT` | `400_000_000` sompi（`4 KAS`） | KCC-20 分片终局退还首购买家的押金总额 |
| `COLLECT_BASE_RESERVE` | `8_000_000` sompi（`0.08 KAS`） | 开片（`OPEN_SHARD_*`）时随分片原生 UTXO 预存的归集激励池基数；封盘后随 `COLLECT_BATCH` 立即全额释放给归集执行者，不扣首购买家 `2/4 KAS` 押金 |
| `COLLECT_PER_BUY_RESERVE` | `20_000` sompi（`0.0002 KAS`） | 后续每笔 `BUY_*` 追加到该分片原生 UTXO 的归集激励池增量（满片 `rc=1024` 累计 `0.08 + 1023×0.0002 = 0.2846 KAS`/片） |
| `WINNER_CARRIER_MIN` | `150_000_000` sompi（`1.5 KAS`） | KCC-20 派奖时发给赢家的新/合并 KCC-20 输出最低承载 KAS |
| `PRICE_MIN_KAS` | `100_000_000` sompi（`1 KAS`） | 原生 KAS 轮次单票最低票价 |
| `PRICE_MIN_KCC20` | `1`（最小正整数） | 任意标准 KCC-20 轮次单票最低票价 |
| `KCC20_EXT_TEMPLATE_HASH` | `734850b0af0aeef49f009167bf9ddd238fd8c5cdbe214234f97181ac6f5cc498` | 标准 `KCC20` 外部 6 字段视角 `blake3` 模板哈希（写死在合约内） |
| `KCC20_PREFIX` | `0x6b20` + `9703112ee6e3555107cd168858992b77d3b74f655205b2b463b1f9ec2ec73cf7`（34B） | `0x6b` + `0x20` + `gen__kcc20_template` |
| `KCC20_SUFFIX_LEN` | `3885` 字节 | 标准未修改 `KCC20` 模板尾长度 |
| `MAX_SHARDS` | `1024`（待原型 VM 实测校准） | 单轮最多可开分片数 |
| `MAX_RECORDS_PER_SHARD` | `1024`（待原型 VM 实测校准） | 单片最多购买记录条数（单笔可买 `1..N` 票，全轮最多 1,048,576 笔购买） |
| `MAX_SHARD_TICKETS` | `2_147_483_647`（`2^31 - 1`） | 单片票数硬上限（`u32` 区间）；1,024 片全满总票数 `< 2^41`，远小于 `u63` 且保住 56 位取模公平 |
| `MAX_BATCH` | `8` | `COLLECT_BATCH` / `M_SETTLE_KAS` 合约循环展开上限；满片归集时客户端按实际字节动态降批（如 `k = 2~4`） |
| `MAX_KCC20_BATCH` | `3` | `M_SETTLE_KCC20` 单批分片上限（严格匹配已部署主网 3,885B KCC-20 合约的 `MAX_DELEGATES = 2` 上限，`k + mergeCount <= 3`） |
| `MIN_DRAW_TICKETS` | `3` | 满 3 票开奖；1～2 票走买家自助 Pull 退款；0 票直接空轮结清 |
| `MAX_DURATION_DAA` | `315_360_000`（365 天 × 10 BPS = 1 年） | 工厂创轮链上硬校验的最大轮次持续时长 |
| `DRAW_DELAY_DAA` | `100` | `M_SEALED` 锁定后至少等待 100 DAA 取锚点块 `daa >= d + 100` |
| `REROLL_TIMEOUT_DAA` | `432_000`（≈ 12 小时，10 BPS） | 开奖前 `M_SEALED` 超时重掷阈值 |
| `SELF_CLAIM_WINDOW_DAA` | `432_000`（≈ 12 小时，10 BPS） | 开奖进入 `M_SETTLE` 后前 12 小时仅开放 0 激励 `PAYOUT_SELF`，满 12 小时解锁 `PAYOUT_EXECUTOR`（首次非末批锚定 `unlockDaa = inDaa + 432_000`） |
| `FEE_CAP` | `50_000_000` sompi（`0.5 KAS`） | 协议级防误操作手续费上限（待 VM 实测微调） |
| `VALUE_LIMIT` | `9_000_000_000_000_000`（`9e15` sompi） | 单输出原生 KAS 金额安全上限（与 `rolling-v1` / `kusdt-v2` 对齐） |
| `TOKEN_AMOUNT_LIMIT` | `1_000_000_000_000_000_000`（`1e18`） | 单输出 KCC-20 余额安全上限（严格 `< 2^63 - 1` 防算术溢出） |
| `DAA_LIMIT` | `500_000_000_000` | 合法绝对 DAA 上界（小于 `LOCK_TIME_THRESHOLD`） |
| `MAX_STATE_BYTES` | `73_842` | 最大状态长度（`M_SEALED` 极端 `k=1` 满载 1,024 批；常规批量 `k=3..8` 仅 `38–47 KB`）；超过 `65,535B` 自动启用 `OP_PUSHDATA4` |

> **关于 `KASWIN_CID`**：全局唯一 `KASWIN_CID` **不硬编码在合约字节码内**（否则构成循环哈希依赖），而是在 11 个模板编译完成并执行一次性 **Factory Genesis** 交易后由共识层派生生成，随后钉扎在官方前端、节点查询配置与历史归档 Profile 中。链上各管理模板与工厂均通过 `OpInputCovenantId(0)` 读取自身 `KASWIN_CID`。

---

## 2. 11 模板无环依赖拓扑（DAG）与编译顺序

整套协议拆为 **11 个单职责 P2SH 模板**（**3 个完全共用模板 + 4×2 个资产变体**，合并原 `M_DISPATCH` + `S_PAYOUT_*` / `S_REFUND_*` 为统一 `M_SETTLE_*` + 极简 264B 叶子 `S_FROZEN`），全部采用统一状态帧 `0x6b || pushState(stateBytes) || tail`（`tail` 首字节固定 `0x6c`）。

```text
Level 0（叶节点：无后继模板依赖）
  └── 1. S_FROZEN          （264B 极简冻结态叶子：>=3 票为 120B 紧凑态，1~2 票保留记录；0 参 spend() 协同 M_SETTLE_* 直接销毁）
              ▲
Level 1（统一结算管理，依赖 S_FROZEN_HASH）
  ├── 2. M_SETTLE_KAS      （原生 KAS 批量派奖 MAX_BATCH=8 / 1-tx 全额退款 + unlockDaa 12h 锚定 + 末批销毁退创建者 4 KAS）
  └── 3. M_SETTLE_KCC20    （KCC-20 批量派奖 MAX_KCC20_BATCH=3 / 赢家合并 / 1-tx 退款 + unlockDaa 12h 锚定 + 末批销毁）
              ▲
Level 2（依赖 Level 0 & Level 1）
  ├── 4. S_OPEN_KAS        （原生 KAS 售票分片，内置 S_FROZEN_HASH + 自延续；COLLECT 从输入 0 零拷贝取 nextTail）
  ├── 5. S_OPEN_KCC20      （KCC-20 售票分片，内置 S_FROZEN_HASH + 零拷贝 KCC-20 尾与 nextTail + 自延续）
  └── 6. M_SEALED          （共用，内置 M_SETTLE_KAS_HASH / M_SETTLE_KCC20_HASH；40B 批次摘要二次验证 + 直取 thash 前 7B 大端 % total）
              ▲
Level 3（归集专用，依赖 Level 0~2）
  ├── 7. M_COLLECT_KAS     （原生 KAS 批量归集，内置 S_OPEN_KAS / S_FROZEN / M_SEALED / M_SETTLE_KAS + 自延续）
  └── 8. M_COLLECT_KCC20   （KCC-20 批量归集，内置 S_OPEN_KCC20 / S_FROZEN / M_SEALED / M_SETTLE_KCC20 + 自延续）
              ▲
Level 4（轻量化售票管理，依赖 Level 2 & Level 3）
  ├── 9. M_OPEN_KAS        （仅 OPEN_SHARD_KAS / EMPTY_CLOSE / START_COLLECT，~2.8 KB）
  └── 10. M_OPEN_KCC20     （仅 OPEN_SHARD_KCC20[零拷贝 KCC-20 尾] / EMPTY_CLOSE / START_COLLECT，~3.3 KB）
              ▲
Level 5（根工厂，依赖 Level 4）
  └── 11. FACTORY          （共用，内置 M_OPEN_KAS_HASH / M_OPEN_KCC20_HASH + 自延续；创世 4 槽共享全局 KASWIN_CID）
```

- **严格有向无环图（DAG）**：按编号 `1 → 11` 依次编译并向下游注入实际 `templateHash`，**零循环依赖**。
- **官方 Profile 钉扎内容**：`KASWIN_CID` + 全部 11 个模板 `templateHash` 与 ABI `dispatch tag` + `KCC20_EXT_TEMPLATE_HASH`（机读清单见 `contracts/kaswin-v3/artifacts/template-pins.json`）。

---

## 3. 精确状态字节布局与脚本帧编码

### 3.1 通用编码规则（含 `OP_PUSHDATA4` 升级）
- **整数编码**：所有多字节整数采用 **小端序（LE）**；`u8` 为 1B、`u16` 为 2B、`u32` 为 4B、`u63` 为 8B 非负有符号整数（最高位固定 0，兼容 SilverScript `OpBin2Num` 64 位有符号算术）；公钥 `pk` 与 CID 均为 32B 原始字节。
- **规范状态推入编码 `pushState(b)`**（因 `M_SEALED` 满载 1,024 片极端 `k=1` 达 `73,842B > 65,535B`，须升级支持 `OP_PUSHDATA4`，已核对 `rusty-kaspa v2.1.0` `crypto/txscript/src/opcodes/mod.rs` 原生支持 `0x4e`）：
  - `1 <= n <= 75`：`u8(n) || b`
  - `76 <= n <= 255`：`0x4c || u8(n) || b`（`OP_PUSHDATA1`）
  - `256 <= n <= 65535`：`0x4d || u16le(n) || b`（`OP_PUSHDATA2`）
  - `65536 <= n <= MAX_STATE_BYTES`：`0x4e || u32le(n) || b`（`OP_PUSHDATA4`）
- **统一角色/阶段首字节 `state[0]`**：
  - 共享 `KASWIN_CID` 家族：`0x00`=`FACTORY`，`0x01`=`M_OPEN`，`0x04`=`M_COLLECT`，`0x02`=`M_SEALED`，`0x03`=`M_SETTLE`；
  - 独立 `shard_cid` 家族：`0x11`=`S_OPEN`，`0x12`=`S_FROZEN`。

---

### 3.2 工厂状态 `FACTORY`（固定 `12` 字节）

| 偏移 | 长度 | 字段 | 类型 | 说明 |
|---|---:|---|---|---|
| `0` | 1 | `role` | `u8` | 固定 `0x00`（`FACTORY`） |
| `1` | 1 | `version` | `u8` | 固定 `0x03` |
| `2` | 8 | `nextRoundId` | `u63` | 本槽位下一个发出的全局唯一轮次号（创世 4 槽初始为 `0, 1, 2, 3`） |
| `10` | 2 | `stride` | `u16` | 并行槽位步长，固定 `4`（`0x0400`），每次 `CREATE_ROUND` 后 `nextRoundId += stride` |

---

### 3.3 管理状态（`M_OPEN` / `M_COLLECT` / `M_SEALED` / `M_SETTLE`）

#### 公共管理头 `M_HEADER`（固定 `114` 字节）

| 偏移 | 长度 | 字段 | 类型 | 说明 |
|---|---:|---|---|---|
| `0` | 1 | `role` | `u8` | `0x01`=`M_OPEN`，`0x04`=`M_COLLECT`，`0x02`=`M_SEALED`，`0x03`=`M_SETTLE` |
| `1` | 1 | `version` | `u8` | 固定 `0x03` |
| `2` | 8 | `roundId` | `u63` | 工厂分配的全局唯一轮次编号 |
| `10` | 32 | `assetCid` | `byte[32]` | `0x00*32`=原生 KAS；非零=标准 KCC-20 的 `covenantId`（`!= KASWIN_CID`） |
| `42` | 32 | `creatorPk` | `byte[32]` | 创建者公钥（管理销毁时退还 `4 KAS`） |
| `74` | 8 | `price` | `u63` | 固定票价（KAS `>= 100_000_000`；KCC-20 `>= 1`） |
| `82` | 8 | `execReward` | `u63` | 创建者自定每片执行者激励（单位同本轮资产，`0 <= execReward <= limit`） |
| `90` | 8 | `closeDaa` | `u63` | 封盘 DAA 截止点（创轮校验 `<= nowDaa + MAX_DURATION_DAA`） |
| `98` | 2 | `openedCount` | `u16` | `M_OPEN`/`M_COLLECT`/`M_SEALED` 中为已创建分片数（`0..1024`）；`M_SETTLE` 中为 `remainingCount`（剩余待结算分片数） |
| `100` | 2 | `cursor` | `u16` | `M_COLLECT` 中为已归集分片数 `collectedCount`；其余阶段固定 `0` |
| `102` | 8 | `totalTickets` | `u63` | 已汇总全轮累计总票数（`u63` 消除 `[M-01]` 汇总溢出） |
| `110` | 1 | `decision` | `u8` | `0x00`=未定（`M_OPEN`/`M_COLLECT`/`M_SEALED`），`0x01`=`PAYOUT`，`0x02`=`REFUND` |
| `111` | 1 | `reserved` | `u8` | 保留位，固定 `0x00` |
| `112` | 2 | `batchCount` | `u16` | `M_COLLECT`/`M_SEALED` 中为批次摘要条数（`0..openedCount`）；`M_OPEN`/`M_SETTLE` 固定 `0` |

#### 分离式名册、批次摘要与出队截断布局

1. **`M_OPEN`（`role = 0x01`, `cursor = 0`, `batchCount = 0`）**：
   ```text
   M_HEADER (114B) || shardCid[0 .. openedCount-1] (32B * openedCount)
   ```
   - 长度公式：`114 + 32 * openedCount`（空轮 `114B`；满 1,024 片 `32,882B`）。
2. **`M_COLLECT`（`role = 0x04`）与 `M_SEALED`（`role = 0x02`, `cursor = 0`）**：
   ```text
   M_HEADER (114B) || shardCid[0 .. openedCount-1] (32B * openedCount) || batchMeta[0 .. batchCount-1] (40B * batchCount)
   ```
   - 每条 `batchMeta`（固定 **`40` 字节**，每批 `COLLECT_BATCH` 仅追加 1 条，大幅缩减状态）：
     - `[0..32)` `batchHash`（`byte[32]`）：`blake2b(batchRaw)`，其中 `batchRaw` 为本批 `k` 片拼接的 `40*k` 字节 `(blake2b(sOpenState) || u63le(cumTickets))`；
     - `[32..40)` `batchCumTickets`（`u63`, 8B LE）：截至本批的全轮累计总票数前缀和。
   - 长度公式：`114 + 32 * openedCount + 40 * batchCount`（`1,024` 片按 `k=4` 归集 256 批仅 `43,122B`，按 `k=8` 归集 128 批仅 `38,002B`；最极端 `k=1` 为 `73,842B` 仍由 `OP_PUSHDATA4` 兼容）。
   - `DRAW` 切至 `M_SETTLE` 时，仅需单次 O(1) 切片 `state.slice(114, 114 + 32 * openedCount)` 截出全部 `shardCid[]`。
3. **`M_SETTLE`（`role = 0x03`, `cursor = 0`, `batchCount = 0`, `decision ∈ {0x01, 0x02}`）**：
   ```text
   M_HEADER (114B) || winnerPk (32B) || unlockDaa (8B u63) || shardCid[0 .. remainingCount-1] (32B * remainingCount)
   ```
   - 长度公式：`154 + 32 * remainingCount`。每批直接结算队列头部前 `k` 个 `S_FROZEN` 分片并出队截断（`remainingCount -= k`），末批（`k == remainingCount`）或 1~2 票 1-tx 退款自动销毁 Manager 并退还 4 KAS 创建者押金。
   - `winnerPk`（偏移 `[114..146)`）：`decision == 0x01` 时非零，`decision == 0x02` 时固定 `0x00*32`。
   - `unlockDaa`（偏移 `[146..154)`）：`DRAW` / `COLLECT_BATCH(refund)` 初始写入 `0`；首次非末批派奖通过 witness `inDaa == OpTxInputDaaScore(0)` 一次性锚定 `nextUnlockDaa = inDaa + SELF_CLAIM_WINDOW_DAA` 并永久固化，后续批次原样沿用，既不重置 12h 窗口也保持节点直连恢复与 KCI 解析无状态。

---

### 3.4 分片账本状态（`S_OPEN` / `S_FROZEN`）

> 11 模板合并 `M_SETTLE` 后已移除 `S_PAYOUT` 与 `S_REFUND` 两个独立分片阶段；`S_FROZEN` 直接作为极简 264B 叶子由 `M_SETTLE_{KAS,KCC20}` 协同销毁并退还首购买家全额押金。

#### 购买记录条目 `RECORD`（固定 `36` 字节/条）

| 偏移 | 长度 | 字段 | 类型 | 说明 |
|---|---:|---|---|---|
| `0` | 4 | `cumTickets` | `u32` | 本片内截至本条记录的累计票数（严格递增，`rec[0].cumTickets >= 1`，末条 `<= 2^31 - 1`） |
| `4` | 32 | `buyerPk` | `byte[32]` | 该笔购票买家公钥 |

#### 1. `S_OPEN`（`0x11`）与 `S_FROZEN`（`0x12`）

| 偏移 | 长度 | 字段 | 类型 | 说明 |
|---|---:|---|---|---|
| `0` | 1 | `stage` | `u8` | `0x11`=`S_OPEN`，`0x12`=`S_FROZEN` |
| `1` | 1 | `version` | `u8` | 固定 `0x03` |
| `2` | 32 | `managerCid` | `byte[32]` | 所属管理 CID（即全局 `KASWIN_CID`） |
| `34` | 8 | `roundId` | `u63` | 所属轮次编号 |
| `42` | 32 | `assetCid` | `byte[32]` | `0x00*32`=原生 KAS；非零=KCC-20 `covenantId` |
| `74` | 32 | `firstBuyerPk` | `byte[32]` | 首购买家公钥（销毁时退押金：KAS `2 KAS` / KCC-20 `4 KAS`） |
| `106` | 8 | `price` | `u63` | 固定票价 |
| `114` | 2 | `recordCount` | `u16` | 当前记录数（`1..1024`） |
| `116` | `36 * N` | `records[]` | `RECORD[]` | 购买记录数组（总长 `116 + 36 * N`；1 条 `152B`，满载 1,024 条 `36,980B`） |

- **`S_OPEN → S_FROZEN` 紧凑化与即时归集激励池规则**：
  - `S_OPEN` 在售票期额外承载该片的归集激励池 `reserve = COLLECT_BASE_RESERVE (0.08 KAS) + (rc - 1) * COLLECT_PER_BUY_RESERVE (0.0002 KAS)`（开片时 `rc=1` 预存 `0.08 KAS`，每笔 `BUY_*` 追加 `0.0002 KAS`，满片 `rc=1024` 为 `0.2846 KAS`）；`COLLECT_BATCH` 在 `tx.daa >= closeDaa` 后**立即可无许可执行**，将该片全部 `reserve` 释放给归集执行者，`S_FROZEN` 保留 100% 完整押金（KAS `2 KAS + 票款` / KCC-20 `2 KAS` 账本 + `2 KAS` 金库），无需 `collectPaid` 状态位。
  - 当 `shardTickets >= 3`（整轮必开奖、绝不走退款）：丢弃 `records[]`，生成固定 **`120B`** 紧凑 `S_FROZEN`（偏移 `[0]=0x12`, `[1..114)` 原样复用, `[114..116)=0x0000` (`recordCount=0`), `[116..120)=u32le(shardTickets)`，帧前缀 `0x6b4c78`），大幅降低 `DISPATCH_BATCH` 费用；`S_FROZEN` 见 `recordCount == 0` 仅允许 `decision == 1`（`PAYOUT`）。
  - 当 `shardTickets ∈ {1, 2}`（可能走 `S_REFUND`）：保留 `1..2` 条 `records[]`（`152B` 或 `188B`），仅改首字节 `0x11 → 0x12`，允许 `decision ∈ {1, 2}`。
  - `DRAW` 开奖所需的 `records[]` 原文均保存在对应 `COLLECT_BATCH` 交易的 `input[i].signatureScript` 中，由 `batchMeta` 内 `blake2b(sOpenState)` 锚定，零数据可用性损失。

#### 2. `S_PAYOUT`（`0x13`，KAS 与 KCC-20 共用布局，固定 `158` 字节）

| 偏移 | 长度 | 字段 | 类型 | 说明 |
|---|---:|---|---|---|
| `0` | 1 | `stage` | `u8` | 固定 `0x13` |
| `1` | 1 | `version` | `u8` | 固定 `0x03` |
| `2` | 8 | `roundId` | `u63` | 所属轮次编号（审计保留） |
| `10` | 32 | `assetCid` | `byte[32]` | `0x00*32`=原生 KAS；非零=KCC-20 `covenantId` |
| `42` | 32 | `firstBuyerPk` | `byte[32]` | 退还全额押金目标公钥（KAS `2 KAS` / KCC-20 `4 KAS`） |
| `74` | 32 | `winnerPk` | `byte[32]` | 中奖赢家公钥（来自 `M_DISPATCH`） |
| `106` | 8 | `vaultAmount` | `u63` | 本片奖池总额（`= shardTickets * price`，由 `S_FROZEN` 算定） |
| `114` | 8 | `execReward` | `u63` | 每片执行者激励（来自 `M_DISPATCH`） |
| `122` | 32 | `managerCid` | `byte[32]` | 全局 `KASWIN_CID`（审计保留） |
| `154` | 4 | `shardTickets` | `u32` | 本片总票数 |

- 规范帧前缀固定为 `0x6b 4c 9e`（`OP_PUSHDATA1` `158`）。

#### 3. `S_REFUND`（`0x14`，仅 1～2 票轮次，总长 `120` 或 `156` 字节）

| 偏移 | 长度 | 字段 | 类型 | 说明 |
|---|---:|---|---|---|
| `0` | 1 | `stage` | `u8` | 固定 `0x14` |
| `1` | 1 | `version` | `u8` | 固定 `0x03` |
| `2` | 8 | `roundId` | `u63` | 所属轮次编号 |
| `10` | 32 | `assetCid` | `byte[32]` | `0x00*32`=原生 KAS；非零=KCC-20 `covenantId` |
| `42` | 32 | `firstBuyerPk` | `byte[32]` | 末笔退完时退还全额押金目标公钥（KAS `2 KAS` / KCC-20 `4 KAS`） |
| `74` | 8 | `price` | `u63` | 固定票价 |
| `82` | 1 | `recordCount` | `u8` | `1` 或 `2` |
| `83` | 1 | `claimedMask` | `u8` | 已领退款位图（初始 `0x00`；第 `0` 条置 `0x01`，第 `1` 条置 `0x02`） |
| `84` | `36 * N` | `records[]` | `RECORD[]` | 原购买记录（`N=1` 总长 `120B` 前缀 `0x6b4c78`；`N=2` 总长 `156B` 前缀 `0x6b4c9c`） |

---

### 3.5 标准 KCC-20 外部只读校验基准（动态 `assetCid`）

与已验证的 `kusdt-v2` 相同，仅将固定 `KUSDT_CID` 替换为状态头中的动态 32B `assetCid`：

```text
encoded_kcc20_state (112B) =
  0x08 || OpNum2Bin(amount, 8)   // 9B  : 小端 8B 有符号正整数
  0x20 || owner[32]              // 33B : 32B owner（shardCid 或 P2PK 公钥）
  0x01 || owner_scheme[1]        // 2B  : 0x00=P2PK_SCHNORR, 0x04=OWNER_COVENANT_ID
  0x01 || 0x00                   // 2B  : borrow_scheme = BORROW_DISABLED
  0x20 || 0x00*32                // 33B : borrow_guard = ZERO
  0x20 || 0x00*32                // 33B : extension_commitment = ZERO

redeemScript (4031B) = KCC20_PREFIX (34B) || encoded_kcc20_state (112B) || kcc20Suffix (3885B)
scriptPubKey (35B)   = 0xaa || 0x20 || blake2b(redeemScript)[32] || 0x87
```

每次校验均验证：① `OpInput/OutputCovenantId(idx) == assetCid`；② `templateHash(KCC20_PREFIX, kcc20Suffix) == KCC20_EXT_TEMPLATE_HASH`；③ 重构 35B `scriptPubKey` 逐字节相等。

---

## 4. 完整动作输入/输出表与链上不变量

> 通用约束：所有交易均为 `tx.version == 1`；除 `FACTORY_GENESIS` 外均强制 `0 < sum(inputs) - sum(outputs) <= FEE_CAP`；所有非协约输入/输出须 `covenantId == ZERO`。

### 4.1 工厂部署与开轮阶段

| 动作 | 执行模板 | 输入列表 | 输出列表 | 核心链上不变量 |
|---|---|---|---|---|
| **FACTORY_GENESIS**（全协议一次性部署） | 无（创世交易） | `0`: 部署者普通 KAS（`>= 16 KAS + fee`） | `0..3`: 4 个 `FACTORY` 槽位（各 `4 KAS`, `authInput = 0`, 共享创世派生 `KASWIN_CID`, `nextRoundId = 0..3`, `stride = 4`）<br>`[4]`: 找零 | 全网唯一执行一次；派生出的 `KASWIN_CID` 与 14 模板哈希一并写入官方 Profile；此后无需再对单轮做 `checkRoot` |
| **CREATE_ROUND**（任意人开新轮） | `FACTORY`（输入 0） | `0`: 任一 `FACTORY` 槽位（`4 KAS`, `KASWIN_CID`）<br>`1..m`: 创建者普通 KAS（`>= 4 KAS + fee`, `cid == ZERO`, 总输入 `<= 9`） | `0`: 延续 `FACTORY`（`4 KAS`, `KASWIN_CID`, `authInput = 0`, `nextRoundId + stride`）<br>`1`: 新 `M_OPEN_KAS` 或 `M_OPEN_KCC20`（`4 KAS`, `KASWIN_CID`, `authInput = 0`, `roundId = oldNextRoundId`）<br>`[2]`: 可选普通找零 | 1. `OpCovInputCount(KASWIN_CID) == 1 && OpAuthOutputCount(0) == 2 && OpCovOutputCount(KASWIN_CID) == 2`<br>2. `state[0..2] == 0x0003 && stride == 4 && creatorPk != ZERO`<br>3. 时长硬上限：`tx.daa >= nowDaa && closeDaa > nowDaa && closeDaa <= nowDaa + MAX_DURATION_DAA && closeDaa < DAA_LIMIT - REROLL_TIMEOUT_DAA`<br>4. 若 `assetCid == ZERO`：验 `M_OPEN_KAS_HASH`、`price >= 1 KAS`、`price <= (VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE - COLLECT_PER_BUY_RESERVE) / 2`、`0 <= execReward <= VALUE_LIMIT`<br>5. 若 `assetCid != ZERO`：验 `assetCid != KASWIN_CID`、`M_OPEN_KCC20_HASH`、`price >= 1`、`price <= TOKEN_AMOUNT_LIMIT / 2`、`0 <= execReward <= TOKEN_AMOUNT_LIMIT`<br>6. 亲手组装 114B `M_OPEN` 初始状态（`openedCount=0, cursor=0, totalTickets=0, decision=0, reserved=0, batchCount=0`）并校验输出 1 |

### 4.2 售票阶段（开新片与已有分片并行买票）

| 动作 | 执行模板 | 输入列表 | 输出列表 | 核心链上不变量 |
|---|---|---|---|---|
| **OPEN_SHARD_KAS**（原生 KAS 单笔建片 + 首购） | `M_OPEN_KAS`（输入 0） | `0`: `M_OPEN_KAS`（`4 KAS`, `KASWIN_CID`）<br>`1`: 首购买家普通 KAS（`>= 2.08 KAS + qty*price + fee`, `cid == ZERO`，作新片创世授权输入）<br>`[2..m]`: 可选额外普通 KAS（总输入 `<= 9`） | `0`: 新 `M_OPEN_KAS`（`4 KAS`, `KASWIN_CID`, `openedCount+1`, 末尾追加 32B `shardCid`）<br>`1`: 新 `S_OPEN_KAS`（`2.08 KAS + qty*price` [含 `0.08 KAS` 归集激励基数], genesis `shardCid`, `authInput = 1`）<br>`[2]`: 可选普通找零 | 1. `assetCid == ZERO && cursor == 0 && totalTickets == 0 && openedCount < MAX_SHARDS`<br>2. `qty ∈ [1, MAX_SHARD_TICKETS]`, `qty * price <= VALUE_LIMIT - SHARD_KAS_DEPOSIT - COLLECT_BASE_RESERVE`, `buyerPk != ZERO`<br>3. 亲手拼 152B `S_OPEN_KAS` 初始状态（`recordCount=1, records=[(qty, buyerPk)]`）并验 `S_OPEN_KAS_HASH`<br>4. `shardCid = OpOutputCovenantId(1)` 满足 `!= ZERO && != KASWIN_CID`、`OpCovInputCount(shardCid) == 0` 且通过 `checkShardGenesis1()` 按共识 `CovenantID` 公式证明输出 `1` 为输入 `1` 唯一创世授权输出（闭合 `[L-02]`）<br>5. `OpCovInputCount(KASWIN_CID) == 1 && OpAuthOutputCount(0) == 1 && OpCovOutputCount(KASWIN_CID) == 1` |
| **OPEN_SHARD_KCC20**（KCC-20 单笔建片 + 首购） | `M_OPEN_KCC20`（输入 0）+ 买家 `KCC20` | `0`: `M_OPEN_KCC20`（`4 KAS`, `KASWIN_CID`）<br>`1`: 首购买家普通 KAS（`>= 4.08 KAS + fee`, `cid == ZERO`，创世授权输入）<br>`2..a`: 首购买家 `KCC20`（`assetCid`）<br>`[a+1..b]`: 可选普通 KAS（总输入 `<= 8`） | `0`: 新 `M_OPEN_KCC20`（`4 KAS`, `KASWIN_CID`, `openedCount+1`, 末尾追加 32B `shardCid`）<br>`1`: 新 `S_OPEN_KCC20`（`2.08 KAS` [含 `0.08 KAS` 归集激励基数], genesis `shardCid`, `authInput = 1`）<br>`2`: 新金库 `KCC20`（`2 KAS`, `assetCid`, `owner=CID(shardCid)`, `amount=qty*price`）<br>`[3]`: 可选 `KCC20` 找零<br>`[4]`: 可选普通 KAS 找零 | 1. `assetCid != ZERO && assetCid != KASWIN_CID && cursor == 0 && totalTickets == 0 && openedCount < MAX_SHARDS`<br>2. `qty ∈ [1, MAX_SHARD_TICKETS]`, `qty * price <= TOKEN_AMOUNT_LIMIT`, `buyerPk != ZERO`<br>3. 亲手拼 152B `S_OPEN_KCC20` 初始状态并验 `S_OPEN_KCC20_HASH`；通过 `checkShardGenesis1()` 按共识 `CovenantID` 公式证明输出 `1` 为输入 `1` 唯一创世授权输出、`OpCovInputCount(shardCid) == 0`、`shardCid ∉ {ZERO, KASWIN_CID, assetCid}`<br>4. 校验 `kcc20Suffix` 并只读校验输出 `2` 为正版 `KCC20(owner=CID(shardCid), amount=qty*price, value=2 KAS)`，`OpCovOutputCount(assetCid) ∈ {1, 2}`<br>5. `OpCovInputCount(KASWIN_CID) == 1 && OpAuthOutputCount(0) == 1 && OpCovOutputCount(KASWIN_CID) == 1` |
| **BUY_KAS**（原生 KAS 已有分片并行买票） | `S_OPEN_KAS`（输入 0） | `0`: `S_OPEN_KAS`（`2 KAS + reserve + oldTickets*price`, `shardCid`）<br>`1..m`: 买家普通 KAS（总输入 `<= 9`） | `0`: 新 `S_OPEN_KAS`（`2 KAS + reserve + 0.0002 KAS + newTickets*price`, 延续 `shardCid`, `recordCount+1`, 追加 `(newTickets, buyerPk)`）<br>`[1]`: 可选普通找零 | 1. `assetCid == ZERO && recordCount < MAX_RECORDS_PER_SHARD && qty >= 1`<br>2. `newTickets = oldTickets + qty <= MAX_SHARD_TICKETS` 且 `newTickets * price <= VALUE_LIMIT - SHARD_KAS_DEPOSIT - nextReserve`（`nextReserve = 0.08 + rc * 0.0002 KAS`）<br>3. `OpCovInputCount(shardCid) == 1 && OpAuthOutputCount(0) == 1 && OpCovOutputCount(shardCid) == 1`；输入/输出原生 `value` 精确守恒 |
| **BUY_KCC20**（KCC-20 已有分片并行买票） | `S_OPEN_KCC20`（输入 0）+ 金库/买家 `KCC20` | `0`: `S_OPEN_KCC20`（`2 KAS + reserve`, `shardCid`）<br>`1`: 旧金库 `KCC20`（`2 KAS`, `assetCid`, `owner=CID(shardCid)`, `oldAmt`）<br>`2..a`: 买家 `KCC20`（`assetCid`）<br>`[a+1..b]`: 买家普通 KAS（总输入 `<= 8`） | `0`: 新 `S_OPEN_KCC20`（`2 KAS + reserve + 0.0002 KAS`, 延续 `shardCid`, `recordCount+1`, 追加 `(newTickets, buyerPk)`）<br>`1`: 新金库 `KCC20`（`2 KAS`, `assetCid`, `owner=CID(shardCid)`, `newAmt`）<br>`[2]`: 可选 `KCC20` 找零<br>`[3]`: 可选普通 KAS 找零 | 1. `assetCid != ZERO && recordCount < MAX_RECORDS_PER_SHARD && qty >= 1`<br>2. `newTickets = oldTickets + qty <= MAX_SHARD_TICKETS` 且 `newTickets * price <= TOKEN_AMOUNT_LIMIT`<br>3. 校验输入 1 与输出 1 均为正版 `KCC20(assetCid, owner=CID(shardCid), value=2 KAS)`，且 `oldAmt == oldTickets*price`、`newAmt == newTickets*price`<br>4. `OpCovInputCount(shardCid) == 1 && OpAuthOutputCount(0) == 1 && OpCovOutputCount(shardCid) == 1` |

### 4.3 封盘汇总、开奖、重掷与终局下发阶段

| 动作 | 执行模板 | 输入列表 | 输出列表 | 核心链上不变量 |
|---|---|---|---|---|
| **EMPTY_CLOSE**（0 票空轮结清） | `M_OPEN_KAS` 或 `M_OPEN_KCC20`（输入 0） | `0`: `M_OPEN_*`（`4 KAS`, `KASWIN_CID`）<br>`1..m`: 调用方普通 KAS（总输入 `<= 9` / KCC-20 `<= 8`） | `0`: 退创建者 `P2PK(creatorPk)`（`4 KAS`, `cid == ZERO`）<br>`[1]`: 可选普通找零 | `tx.daa >= closeDaa && openedCount == 0 && OpCovInputCount(KASWIN_CID) == 1 && OpAuthOutputCount(0) == 0 && OpCovOutputCount(KASWIN_CID) == 0` |
| **START_COLLECT**（封盘切入归集态） | `M_OPEN_KAS` 或 `M_OPEN_KCC20`（输入 0） | `0`: `M_OPEN_*`（`4 KAS`, `KASWIN_CID`）<br>`1..m`: 调用方普通 KAS（`cid == ZERO`） | `0`: `M_COLLECT_*`（`4 KAS`, `KASWIN_CID`, `role 0x01→0x04`）<br>`[1]`: 可选普通找零 | `tx.daa >= closeDaa && openedCount > 0 && OpCovInputCount(KASWIN_CID) == 1 && OpAuthOutputCount(0) == 1 && OpCovOutputCount(KASWIN_CID) == 1`；强制 `ii >= 1` 均为 `ZERO`；验 `M_COLLECT_*_HASH` |
| **COLLECT_BATCH**（游标分批封盘冻结，`1 <= k <= MAX_BATCH`，封盘即释归集激励池） | `M_COLLECT_*`（输入 0）+ `k` 个 `S_OPEN_*`（输入 `1..k`） | `0`: `M_COLLECT_*`（`4 KAS`, `KASWIN_CID`）<br>`1..k`: 按名册 `cursor .. cursor+k-1` 顺序的 `S_OPEN_*`（KAS 为 `2 KAS + reserve + 票款`；KCC-20 为 `2 KAS + reserve`，其中 `reserve = 0.08 + 0.0002*(rc-1) KAS`）<br>`[k+1..m]`: 可选调用方普通 KAS（通常 0 额外输入直接用释放的 `sum(reserve)` 支付矿工费并取盈余；总输入 `<= 9 + k`） | `0`: 后继管理 UTXO（`4 KAS`, `KASWIN_CID`, `authInput = 0`）：<br>· 非末批：延续 `M_COLLECT_*`（`cursor += k`, `batchCount += 1`, 末尾追加 1 条 `40B` `batchMeta`）<br>· 末批且 `total ∈ {1, 2}`：切 **`M_DISPATCH`**（`decision=2`, `winnerPk=ZERO`, `batchCount=0`, 丢弃 `batchMeta`）<br>· 末批且 `total >= 3`：切 **`M_SEALED`**（`cursor=0`, `batchCount += 1`）<br>`1..k`: 对应 `S_FROZEN`（`>=3` 票为 `120B` 紧凑态、`1..2` 票为 `152B/188B` 微片；`value` 保留完整 `2 KAS + 票款` / `2 KAS` 押金）<br>`[k+1]`: 可选普通找零/执行者收益输出（`cid == ZERO`） | 1. **管理侧**：`tx.daa >= closeDaa && OpCovInputCount(KASWIN_CID) == 1`；逐片从输入 `i` 的 `scriptSig` 提取 `S_OPEN_*` 原文并认证 P2SH + `S_OPEN_*_HASH` + `(managerCid, roundId, assetCid, price)` 一致；计算 `reserve = 0.08 + 0.0002*(rc-1)`，验 `inputs[i].value == frozenVal + reserve && outputs[i].value == frozenVal`；累加 `u63 runningTotal += shardTickets`；拼 `batchRaw`（`40*k` B），末尾追加 1 条 `40B` `batchMeta`；验输出 `i` 为 `S_FROZEN_HASH`（`>=3` 票强制 120B 紧凑态）<br>2. **分片侧（`S_OPEN_*` `action=2`）**：`own ∈ [1, MAX_BATCH]`、`OpInputCovenantId(0) == managerCid`、从输入 `0` 零拷贝取 `nextTail` 并验 `S_FROZEN_HASH`、输出对应 `120B/152B/188B` `S_FROZEN` 并释放精确 `reserve` |
| **DRAW**（PASS-A 直取 `thash` + 批次摘要二次验证开奖） | `M_SEALED`（输入 0） | `0`: `M_SEALED`（`4 KAS`, `KASWIN_CID`）<br>`1..m`: 调用方普通 KAS（总输入 `<= 9`） | `0`: `M_DISPATCH`（`4 KAS`, `KASWIN_CID`, `decision=1`, `remainingCount=openedCount`, `cursor=0`, `batchCount=0`, `winnerPk`, `shardCid[0..N-1]`）<br>`[1]`: 可选普通找零 | 1. `this.ageDaa >= 100`；PASS-A 240B 证明 `P.daa < d + 100 <= T.daa` 且 `tseq == OpChainblockSeqCommit(thash)`<br>2. **直取 `thash` 前 7 字节（大端无符号）**：反转补 `0x00` 转 `u56` 得 `sample`，中奖票号 `t = sample % totalTickets`<br>3. 定位中奖批次 `b`（`batchMeta[b-1].cum <= t < batchMeta[b].cum`），验见证 `batchRaw`（`40*k` B）满足 `blake2b(batchRaw) == batchMeta[b].batchHash` 且末条 `== batchEnd`；在 `batchRaw` 中定位分片 `j` 并验见证原 `sOpen (0x1103)` 满足 `blake2b(sOpen) == ledgerHash`，在 `records[i]` 内抽出 `winnerPk != ZERO`<br>4. **O(1) 切片压缩名册**：`cids = state.slice(114, 114 + 32 * openedCount)`，拼出 `M_DISPATCH` 并验 `M_DISPATCH_HASH` |
| **REROLL**（12 小时超时重掷锚点） | `M_SEALED`（输入 0） | `0`: `M_SEALED`（`4 KAS`, `KASWIN_CID`）<br>`1..m`: 调用方普通 KAS（总输入 `<= 9`） | `0`: 延续 `M_SEALED`（`4 KAS`, `KASWIN_CID`, **状态字节与 `scriptPubKey` 100% 不变**）<br>`[1]`: 可选普通找零 | `this.ageDaa >= REROLL_TIMEOUT_DAA (432_000)`、`d < DAA_LIMIT - REROLL_TIMEOUT_DAA`、`OpCovInputCount(KASWIN_CID) == 1 && OpAuthOutputCount(0) == 1 && OpCovOutputCount(KASWIN_CID) == 1`、`tx.outputs[0].scriptPubKey == tx.inputs[0].scriptPubKey` |
| **DISPATCH_BATCH**（队列头部出队分批下发终局，`1 <= k <= MAX_BATCH`） | `M_DISPATCH`（输入 0）+ `k` 个 `S_FROZEN`（输入 `1..k`） | `0`: `M_DISPATCH`（`4 KAS`, `KASWIN_CID`）<br>`1..k`: 队列头部 `shardCid[0 .. k-1]` 对应的 `S_FROZEN`（120B 紧凑态或 152B/188B 微片）<br>`k+1..m`: 调用方普通 KAS（总输入 `<= 9 + k`） | `0`: 非末批延续 `M_DISPATCH`（`remainingCount -= k`，**直接截断已下发的头部 `32*k` 字节**）；**末批销毁管理**，输出 `0` 为 `P2PK(creatorPk)`（`4 KAS`, `cid == ZERO`）<br>`1..k`: 对应 `S_PAYOUT_{KAS,KCC20}` 或 `S_REFUND_{KAS,KCC20}`（各自 `shardCid`, `authInput = i`, 原额 `value` 不变）<br>`[k+1]`: 可选普通找零 | 1. **管理侧（共用 `M_DISPATCH`）**：按 `assetCid == ZERO` 路由校验叶哈希；消费队列头部 `shardCid[0..k-1]`，非末批出队截断队列；末批销毁管理并退还 `4 KAS`<br>2. **分片侧（共用 `S_FROZEN`）**：从输入 `0` 的 `scriptSig` 按 `(tailOff, tailLen)` 零拷贝取 `nextTail`；`rc == 0`（120B 紧凑态）仅允许 `decision=1 (PAYOUT)`，`rc ∈ {1, 2}` 允许 `decision ∈ {1, 2}`；与 `M_DISPATCH` 形成双向零信任耦合 |

### 4.4 派奖与小额退款阶段（各片完全并行）

| 动作 | 执行模板 | 输入列表 | 输出列表 | 核心链上不变量 |
|---|---|---|---|---|
| **PAYOUT_EXECUTOR_KAS**（原生 KAS 12h 后第三方激励派奖） | `S_PAYOUT_KAS`（输入 0） | `0`: `S_PAYOUT_KAS`（`2 KAS + vaultAmount`, `shardCid`）<br>`[1..m]`: 可选执行者普通 KAS（总输入 `<= 8`；`execReward > fee` 时可 0 额外输入直接从激励净扣矿工费） | `0`: `P2PK(firstBuyerPk)`（`2 KAS`, `ZERO`）<br>`1`: `P2PK(winnerPk)`（`vaultAmount - execReward`, `ZERO`）<br>`2`: 执行者普通输出（`ZERO`, `value > 0`） | 1. **`this.ageDaa >= SELF_CLAIM_WINDOW_DAA (432_000)`**（满 12 小时解锁）<br>2. `execReward > 0 && vaultAmount > execReward`<br>3. `OpCovInputCount(shardCid) == 1 && OpAuthOutputCount(0) == 0 && OpCovOutputCount(shardCid) == 0` |
| **PAYOUT_SELF_KAS**（原生 KAS 0 激励自领/代推） | `S_PAYOUT_KAS`（输入 0） | `0`: `S_PAYOUT_KAS`（`2 KAS + vaultAmount`, `shardCid`）<br>`1..m`: 调用方普通 KAS（付 fee, 总输入 `<= 8`） | `0`: `P2PK(firstBuyerPk)`（`2 KAS`, `ZERO`）<br>`1`: `P2PK(winnerPk)`（`vaultAmount`, `ZERO`）<br>`[2]`: 可选普通找零 | 1. **`ageDaa >= 0` 立即可用**（前 12h 唯一派奖入口，12h 后永久保留）<br>2. 无需额外验签；100% `vaultAmount` 归赢家、100% `2 KAS` 归首购买家；销毁 `shardCid` |
| **PAYOUT_EXECUTOR_KCC20**（KCC-20 12h 后第三方激励派奖） | `S_PAYOUT_KCC20`（输入 0）+ 金库 `KCC20`（输入 1） | `0`: `S_PAYOUT_KCC20`（`2 KAS`, `shardCid`）<br>`1`: 金库 `KCC20`（`2 KAS`, `assetCid`, `owner=CID(shardCid)`, `vaultAmount`）<br>`2..m`: 执行者普通 KAS（总输入 `<= 8`） | `0`: `P2PK(firstBuyerPk)`（`4 KAS`, `ZERO`）<br>`1`: 赢家 `KCC20`（`>= 1.5 KAS`, `assetCid`, `owner=P2PK(winnerPk)`, `vaultAmount - execReward`）<br>`2`: 执行者 `KCC20`（`assetCid`, `value > 0`；由 `KCC20` 守恒保证金额 `== execReward`）<br>`[3]`: 可选普通找零 | 1. **`this.ageDaa >= SELF_CLAIM_WINDOW_DAA (432_000)`**（满 12 小时解锁）<br>2. `execReward > 0 && vaultAmount > execReward`<br>3. `OpCovInputCount(assetCid) == 1 && OpCovInputIdx(assetCid, 0) == 1 && OpCovOutputCount(assetCid) == 2`<br>4. 销毁 `shardCid`；校验输入 1 与输出 1 正版 `KCC20` 模板 |
| **PAYOUT_SELF_KCC20**（KCC-20 0 激励自领/代推 + **合并省承载金优化**） | `S_PAYOUT_KCC20`（输入 0）+ 金库 `KCC20`（输入 1）+ `[可选赢家 KCC20]` | `0`: `S_PAYOUT_KCC20`（`2 KAS`, `shardCid`）<br>`1`: 金库 `KCC20`（`2 KAS`, `assetCid`, `owner=CID(shardCid)`, `vaultAmount`）<br>`2..m`: 赢家/资助人普通 KAS，**且允许附带 1～2 个赢家自有 `KCC20`（`assetCid`）输入**（总输入 `<= 8`, `OpCovInputCount(assetCid) <= 3`） | `0`: `P2PK(firstBuyerPk)`（`4 KAS`, `ZERO`）<br>`1`: 赢家 `KCC20`（`>= 1.5 KAS`, `assetCid`, `owner=P2PK(winnerPk)`, **`mergedOutAmt >= vaultAmount`**）<br>`[2]`: 可选普通找零 | 1. **`ageDaa >= 0` 立即可用**（前 12h 唯一派奖入口，12h 后永久保留）<br>2. **`OpCovOutputCount(assetCid) == 1 && OpCovOutputIdx(assetCid, 0) == 1`**（由 `KCC20.sil` 总量守恒保证全部代币 100% 汇入赢家唯一输出，杜绝分流/盗币）<br>3. 无附带输入时 `mergedOutAmt == vaultAmount`（免签代推/首次收奖）；附带赢家既有 `KCC20` 输入时直接合并入账，**全轮多片全程仅需 1 份 `1.5 KAS` 承载金** |
| **CLAIM_REFUND_KAS**（原生 KAS 1～2 票小额退款，Pull） | `S_REFUND_KAS`（输入 0） | `0`: `S_REFUND_KAS`（`2 KAS + remAmt`, `shardCid`）<br>`1..m`: 买家普通 KAS（付 fee, 总输入 `<= 8`） | **非末笔**（2 条剩 1 条）：<br>`0`: 新 `S_REFUND_KAS`（`2 KAS + remAfter`, 更新 `claimedMask`）<br>`1`: `P2PK(buyerPk)`（`refundAmt`, `ZERO`）<br>`[2]`: 可选普通找零<br>**末笔清空**：<br>`0`: `P2PK(firstBuyerPk)`（`2 KAS`, `ZERO`）<br>`1`: `P2PK(buyerPk)`（`refundAmt`, `ZERO`）<br>`[2]`: 可选普通找零 | 1. `assetCid == ZERO && recIdx ∈ [0, recordCount)` 未领（`claimedMask` 对应位为 0）<br>2. `refundAmt == qty_i * price`；非末笔延续 `shardCid` 且精准扣减 `value`；末笔销毁 `shardCid` 并退还首购买家 `2 KAS` |
| **CLAIM_REFUND_KCC20**（KCC-20 1～2 票小额退款，Pull） | `S_REFUND_KCC20`（输入 0）+ 金库 `KCC20`（输入 1） | `0`: `S_REFUND_KCC20`（`2 KAS`, `shardCid`）<br>`1`: 金库 `KCC20`（`2 KAS`, `assetCid`, `owner=CID(shardCid)`, `remAmt`）<br>`2..m`: 买家普通 KAS（自垫新 KCC-20 承载金 + fee, 总输入 `<= 8`） | **非末笔**：<br>`0`: 新 `S_REFUND_KCC20`（`2 KAS`, 更新 `claimedMask`）<br>`1`: 新金库 `KCC20`（`2 KAS`, `remAfter`）<br>`2`: 买家 `KCC20`（`owner=P2PK(buyerPk)`, `refundAmt`）<br>`[3]`: 可选找零<br>**末笔清空**：<br>`0`: `P2PK(firstBuyerPk)`（`4 KAS`, `ZERO`）<br>`1`: 买家 `KCC20`（`owner=P2PK(buyerPk)`, `refundAmt`）<br>`[2]`: 可选找零 | 1. `assetCid != ZERO && recIdx ∈ [0, recordCount)` 未领<br>2. 校验输入 1 与买家输出均为正版 `KCC20(assetCid)`，`amount == qty_i * price`、`owner == P2PK(buyerPk)`<br>3. 非末笔 `OpCovOutputCount(assetCid) == 2` 且金库仍锁给 `shardCid`；末笔 `OpCovOutputCount(shardCid) == 0 && OpCovOutputCount(assetCid) == 1` 并退还首购买家 `4 KAS` |

---

## 5. 跨合约身份隔离与安全证明

### 5.1 共享 `KASWIN_CID` 与跨模板混花隔离（6 场景穷举）

因 `FACTORY`、`M_OPEN_*`、`M_SEALED`、`M_DISPATCH` 共享全局唯一 `KASWIN_CID`，必须证明任意分片 `S_OPEN_*` 或 `S_FROZEN`（携带独立 `selfCid`）**绝不可能被错误角色、错误动作或其他轮次的管理 UTXO 劫持共花**：

1. **所有 `KASWIN_CID` 动作均强校验 `OpCovInputCount(KASWIN_CID) == 1`**：单笔交易最多出现 1 个 `KASWIN_CID` 输入（固定位于输入 `0`），彻底杜绝混花两场轮次或混花工厂与轮次；同时 `OpCovOutputCount(KASWIN_CID) == OpAuthOutputCount(0)` 封死同家族幽灵输出。
2. **穷举输入 `0`（`KASWIN_CID`）的全部 6 种可能动作与任意分片 `selfCid`（输入 `own ∈ [1, MAX_BATCH]`）的共花关系**：
   - `FACTORY.CREATE_ROUND`：强制所有 `ii >= 1` 的 `OpInputCovenantId(ii) == ZERO` → 拒绝任意分片。
   - `M_SEALED.{DRAW, REROLL}`：强制所有 `ii >= 1` 的 `OpInputCovenantId(ii) == ZERO` → 拒绝任意分片。
   - `M_OPEN_*.{EMPTY_CLOSE, START_COLLECT}` 与 `M_OPEN_KAS.OPEN_SHARD_KAS`：强制所有 `ii >= 1` 的 `OpInputCovenantId(ii) == ZERO` → 拒绝任意分片。
   - `M_OPEN_KCC20.OPEN_SHARD_KCC20`（防范恶意创建 `assetCid = 某分片 selfCid` 假轮次的交叉攻击）：
     - 要求输入 `1` 为 `ZERO`，输入 `2..m` 仅允许 `ZERO` 或 `assetCid`，且从 `OpCovInputIdx(assetCid, 0)`（`>= 2`）末尾零拷贝提取并校验正版 `KCC20` 模板尾，输出 `2` 必须满足 `OpOutputCovenantId(2) == assetCid` 且 `scriptPubKey == P2SH(KCC20)`；
     - 若攻击者把分片塞在输入 `own = 2`：分片强约束输出 `2` 为 `S_FROZEN`/`S_PAYOUT`/`S_REFUND`，与 `KCC20` 哈希矛盾，拒绝；
     - 若攻击者把分片塞在输入 `own >= 3`：则 `assetCid == selfCid`，导致输出 `2` 和输出 `own` 同时携带 `selfCid`，即 `OpCovOutputCount(selfCid) >= 2`，违反分片强约束 `OpCovOutputCount(selfCid) == 1`，拒绝。
   - `M_COLLECT_*.COLLECT_BATCH`：强制输入 `own` 匹配本轮名册 `shardCid[cursor+j]` 且验证输入 `own` 原文匹配 `S_OPEN_*_HASH`、`stage == 0x11` 与 `(managerCid, roundId, assetCid, price)`；因 `selfCid` 为唯一创世 CID，仅本轮 `M_COLLECT_*` 名册含 `selfCid`，且天然拒绝 `S_FROZEN`。
   - `M_SETTLE_*.{PAYOUT_EXECUTOR, PAYOUT_SELF, REFUND_ALL}`：强制输入 `own ∈ [1, k]` 匹配队列头部 `shardCid[j]`、验证输入 `own` 模板哈希 `S_FROZEN_HASH` 及 `(managerCid, roundId, assetCid, price)`，并与 `S_FROZEN` 的 `OpAuthOutputCount(own) == 0 && OpCovOutputCount(selfCid) == 0` 协同直接销毁分片；仅本轮 `M_SETTLE_*` 含 `selfCid`，且天然拒绝输出非零分片状态的 `S_OPEN_*`。

### 5.2 自身模板、跨模板与 KCC-20 校验规则
- **自延续校验**：通过 `OpTxInputScriptSigSubstr(active, len - tailLen, len)` 截取自身 `tail`，先认证 `P2SH(0x6b || pushState(state) || tail) == tx.inputs[active].scriptPubKey`，再原样复用；
- **跨模板跃迁**：`templateHash(byte[](0x6b), nextTail) == EXPECTED_NEXT_HASH`；
- **KCC-20 金库防串片**：所有 KCC-20 金库 `owner_scheme == 0x04`、`owner == shardCid`、`borrow_scheme == 0x00`、`borrow_guard == ZERO`、`extension_commitment == ZERO`，任意其他分片或管理 UTXO 均无法动用本片金库。

---

## 6. 无自研 Indexer 节点直连与数据恢复契约

1. **两级精准发现（基于 `getUtxosByCovenantIds`，PR #1164 op `155`）**：
   - **一级（全网活跃轮次与工厂）**：查 `getUtxosByCovenantIds([KASWIN_CID])`（游标分页），按状态首字节 `0x00` 分离 4 个工厂槽位、按 `0x01`/`0x04`/`0x02`/`0x03` 列出全网所有活跃轮次管理 UTXO；
   - **二级（单轮全部分片）**：从管理名册取出 `shardCid[0..openedCount-1]`（≤ 1,024 个，远低于单次 5,000 过滤上限），一次调用 `getUtxosByCovenantIds(shardCids)` 精准拉取本轮所有活分片与（KCC-20 时）对应金库 UTXO。
2. **状态明文还原与超裁剪窗口自验回退**：
   - 保留窗口内（如自建节点 `--utxoindex --covenant-index --retention-period-days 30`）：用 `(utxoEntry.blockDaaScore, outpoint.txid)` 调 `getTransactionsByAcceptingBlock`（op `156`）拉取创建交易原文，结合旧状态与见证一步推出新 `redeemScript`；
   - 超裁剪窗口（支持最长 1 年轮次）：按 `outpoint.txid` 降级回退至官方 REST API（或归档节点）拉取创建交易原文，重建新 `redeemScript` 后**强制本地校验 `blake2b(redeemScript) == utxo.scriptPublicKey`**，消除对 REST 诚实性的信任假设；
   - 工厂槽位状态仅 `12B`，即便超过任何保留期未动，也可由最后已知 `nextRoundId` 本地递增匹配 `scriptPublicKey` 瞬间恢复。
3. **历史展示分工（方案 B）**：所有活跃轮次、购票、开奖、派奖与退款 100% 依赖上述节点（+ REST 哈希自验）链路；极简只读历史归档仅用于展示已销毁的历史轮次记录，宕机不影响任何链上功能。

---

## 7. 工程边界校准基准（档位 A：11 模板 `M_SETTLE`、`1,024 × 1,024`）

以下边界均交由 `tester` 通过真实 `kaswin-rolling-vm` 矩阵校准并输出费用对比：

1. **`MAX_SHARDS = 1024` / `MAX_RECORDS_PER_SHARD = 1024` 满载边界**：
   - `M_SEALED` 常规批量归集后仅 `38–47 KB`（极端每批 `k=1` 为 `73,842B`，仍由 `OP_PUSHDATA4` 兼容），`S_FROZEN` 在 `>=3` 票时压缩至固定 `120B`；
   - 客户端按单笔 `txSize <= 250 KB`（`transientMass <= 1M`）动态选择 `COLLECT_BATCH`（`1 <= k <= MAX_BATCH`），`M_SETTLE_KAS` 支持满批 `MAX_BATCH = 8`，`M_SETTLE_KCC20` 严格遵循已部署 3,885B KCC-20 的 `MAX_KCC20_BATCH = 3`（`k + mergeCount <= 3`）。
2. **11 模板合并收益**：保留 `M_COLLECT_*` 拆分瘦身 `M_OPEN_*`（`2.8–3.3 KB`）的同时，将原 `M_DISPATCH` + `S_PAYOUT_*` / `S_REFUND_*` 合并为统一 `M_SETTLE_*`，消除中间派发交易、使全生命周期未结清轮次均保留 `kaswinCid` 活 Manager（零 Indexer 广场直连可见）并显著降低结算总费用。
3. **`thash` 7 字节大端反转与批次摘要二次验证开销**：实测 `M_SEALED` 中 7B 反转 + `blake2b(batchRaw)` + `blake2b(sOpen)` 的 `computeMass` 与栈深余量。
4. **全动作 `computeBudget` 公式与 `FEE_CAP`**：通过全边界 VM 矩阵拟合每动作 `computeBudget` 并按 `mass.js` 口径测算优化前后真实费用。
