# Kaswin 未来版本合约（v3）预研备忘

> 状态：**预研定案封板（业务与架构决策已全部闭环；详细工程规格书见 [V3-UNIFIED-SPEC.md](V3-UNIFIED-SPEC.md)）**。不影响当前已冻结的 `rolling-v1` 与 `kusdt-v2` 合约与规格。编译、测试、VM 与网络验证均为 **NOT_RUN**。

## 1. 简化开奖随机数：直接采用目标锚点区块哈希 `thash`（2026-11-25 提出，2026-11-29 定案）

- **定案思路**：
  - 彻底去掉现版的两轮哈希（`seed` + `digest`）与多字段拼接，**也不再额外哈希 `covenantId` 或 `roundId`**（因 v3 全网轮次统一共享 `KASWIN_CID`，且 `roundId` 属合约内部状态、玩家在区块浏览器上无法直接一眼看到）；
  - 直接取 PASS-A 证明锁定的目标锚点区块哈希 **`thash`**（`daa >= d + 100` 的选中链区块哈希）的**前 7 字节（区块浏览器显示的 `thash` 前 14 位十六进制，按大端无符号整数解释）**，直接 **`% total`** 得到中奖票号；合约内将这 7 字节反转后追加 `0x00` 喂给小端 `OpBin2Num`。
- **可行性与随机性依据（`rusty-kaspa v2.1.0` `consensus/core/src/hashing/header.rs`）**：
  - Kaspa 的 PoW 难度目标约束的是 `kHeavyHash(PrePowHash, timestamp, nonce)`，而区块哈希 `thash`（`header.hash`）是对含 `nonce` 在内的全部区块头字段做域分离 BLAKE2b（`BlockHash`）的结果，**不存在类似比特币的前导零偏差**，256 位本身均匀分布。
  - **极简人工复验**：玩家打开任意 Kaspa 区块浏览器找到目标锚点块，直接复制公开可见的区块哈希 `thash` **前 14 位十六进制字符**，扔进任意计算器（Hex → Dec 再 `% total`）即可 100% 独立复验，零哈希工具与端序换算门槛，且大幅节省 `M_SEALED` 脚本体积与算力。
  - **重掷新鲜度**：触发 12 小时 `REROLL` 后，`d` 至少推进 `432,000 DAA`，新锚点自动落到全新区块 `thash'`，天然获得新鲜熵。
- **已知边界**：
  - **同块共享边界（可接受权衡）**：若两场不同轮次恰好在同一 DAA（0.1 秒窗口）封盘并命中同一个锚点块 `thash`，两者会得到相同的 `sample` 值（各自 `% total`、且买家名册彼此独立）。相比引入不可见内部字段换取的微小收益，优先保证普通用户极简直验。

## 2. `kusdt-v2` 静态安全审计转交的下一版优化项（2026-11-27，已按 v3 架构对齐）

> 来源：`kusdt-v2` 静态安全审计转交记录；用户已确认当前已冻结版本可接受/暂不改动，以下事项记录供下一版（v3）合约评估与收紧。另确认此前旧报告指出的 `M_OPEN` 缺失 `checkRoot` 与 `M_OPEN`/`S_REFUND` 票价上限不一致已在当前 `kusdt-v2` 合约中修复。

### 2.1 `[M-01]` 单片票数上限与全局 `runningTotal` 上限不对称（**已定案：分片维持 `u32`，管理汇总升 `u63`**）
- **现行位置**：`contracts/kusdt-v2/templates/s_open.sil.in`（L27-30）、`contracts/kusdt-v2/templates/m_open.sil.in`（L55、L183-185）。
- **现象与 v3 新背景**：现行 `kusdt-v2` 中单片与管理汇总均卡在 `2^31 - 1`（21.47 亿票）。原生 KAS 最大供应量约 287 亿（最低票价 1 KAS 下理论上限 287 亿票），任意标准 KCC-20 余额上限达 `2^63 - 1`（`price >= 1` 时理论总票数更高）；在 `1,024` 分片下若汇总仍用 `u32` 会引发封盘锁死，而若全链路放开到 `2^63` 又会破坏第 1 节 56 位 `thash % total` 的公平性（`2^56 ≈ 7.2 × 10^16`）。
- **v3 定案（方案 2）**：
  - **分片记录保持 `u32`（36B/条，零增重）**：单片仍限制 `newTickets <= 2^31 - 1`（21.47 亿票），且 `BUY`/`OPEN_SHARD` 校验 `shardTickets * price <= VALUE_LIMIT`（KCC-20 对应 `MAX_I63`）；
  - **管理汇总升为 `u63`（8B）**：`M_HEADER.totalTickets` 与分离式名册 `frozenMeta[].cumTickets` 统一升级为 8B `u63`；
  - **四重闭环**：`1,024` 片全满理论极值为 `2.2 万亿` 票（`< 2^41`），远小于 `u63`（数学上彻底消除 `COLLECT_BATCH` 溢出锁死）、为全网 KAS 供应上限的 76 倍、56 位 `thash % total` 极限偏差 `< 0.003%`（正常规模 `< 10^-8`），且 `BUY` 交易零额外字节成本。

### 2.2 `[M-02]` `closeDaa` 上界与封盘后购票窗口（**最大时长上限已定：1 年**）
- **现行位置**：`contracts/kusdt-v2/templates/m_open.sil.in`（L38、L49）、`contracts/kusdt-v2/templates/s_open.sil.in`（L25-64）。
- **v3 定案**：
  - **合约层最大轮次时长定为 1 年（`MAX_DURATION_DAA = 315,360,000`，365 天 × 10 BPS）**：工厂创轮时由调用方传入 `nowDaa`，链上强校验 `tx.daa >= nowDaa && closeDaa <= nowDaa + MAX_DURATION_DAA && closeDaa < DAA_LIMIT - REROLL_TIMEOUT_DAA`；超出普通节点裁剪窗口的长周期未动活 UTXO 可通过官方 REST API（或归档节点）按 `txid` 取回创建交易原文并在本地通过 `blake2b == scriptPublicKey` 硬校验防篡改（详见第 5 节）。
  - **封盘后购票争抢边界显式记录**：沿用封盘与购票可争抢约定（`OPEN_SHARD`/`BUY` 不强查 `tx.daa < closeDaa`），并在正式规格中明文说明在 `closeDaa` 后抢跑 `EMPTY_CLOSE` 开出 1 票将空轮转为 1 票退款流程的边界行为。

### 2.3 `[L-02]` `OPEN_SHARD` 未显式校验输出 1 的 `authorizing_input == 1`
- **现行位置**：`contracts/kusdt-v2/templates/m_open.sil.in`（L60-84，`OPEN_SHARD`）。
- **现状**：对当前已冻结合约无安全影响。`OPEN_SHARD` 已校验 `OpInputCovenantId(1) == zero` 与 `OpCovInputCount(shardCid) == 0`；在 `rusty-kaspa` 的 `CovenantsContext::from_tx` 语义下，只要 `OpCovInputCount(shardCid) == 0`，输出 1 无论将 `authorizing_input` 填为 `0/1/2` 都会走创世推导、不会计入输入 `0/2` 的 `OpAuthOutputCount`，不影响 `shardCid` 唯一性与安全性。
- **v3 收紧**：编写 v3 `M_OPEN` 时顺手补上 `require(OpOutputAuthorizingInput(1) == 1)`，使合约实现与规格严格一致。

### 2.4 `[L-03]` `REROLL` 12 小时后轻微延迟博弈与 32B 公钥合法性
- **现行位置**：`contracts/kusdt-v2/templates/m_sealed.sil.in`（L102-110）、`contracts/kusdt-v2/templates/m_open.sil.in`（L55）。
- **现状与 v3 记录**：不影响资金安全；超过 12 小时（`432,000 DAA`）保护期后，任何人可触发 `REROLL` 带来约 `100 DAA`（~10 秒）的轻微延迟；合约仅校验 `buyerPk != ZERO` / `creatorPk != ZERO` 而未校验 32B 曲线点合法性（填入无效公钥仅自损对应押金——管理 `4 KAS`、原生 KAS 分片 `2 KAS`、KCC-20 分片 `4 KAS`——或自身收益），在 v3 规格中明文标注该边界。

## 3. 唯一工厂（Factory / Root）Covenant UTXO 派生新轮次（2026-11-28）

- **核心构想**：以全网唯一的工厂（Factory / Root）Covenant UTXO 作为协议起点，通过消费工厂 UTXO 延续自身并同步派生新的轮次 UTXO（依据 `rusty-kaspa` `crypto/txscript/src/covenants.rs` 的同 CID 延续与创世派生规则）。
- **推荐形态（同 CID 分叉 + 独立分片 CID 的混合模型）**：
  - **工厂与轮次管理 UTXO 共享全局唯一 `KASWIN_CID`**：开新轮交易中，输入 `0` 为工厂 UTXO（`KASWIN_CID`），输出 `0` 延续工厂（`KASWIN_CID`, `auth_input = 0`），输出 `1` 生出新轮次管理 UTXO（同样带 `KASWIN_CID`, `auth_input = 0`），由工厂分配全局唯一递增 `roundId` 并强校验：
    - 正版后继模板哈希（按资产类型路由至 `M_OPEN_KAS` 或 `M_OPEN_KCC20`）；
    - `assetCid` 合法性（原生 KAS 为 `ZERO`；KCC-20 时 `assetCid != KASWIN_CID`）；
    - 最低票价（原生 KAS `>= 1 KAS`；任意 KCC-20 `>= 1`）与创建者自定 `execReward`（合约仅要求 `0 <= execReward <= VALUE_LIMIT`，不按 `price` 卡死上限）；
    - 最大轮次时长上限（`closeDaa <= nowDaa + 1 年`）与 `4 KAS` 管理押金。
  - **核心收益**：
    1. **免历史回溯的正版认证**：与 KCC-20 / kUSDT 原理一致，`KASWIN_CID` 只能从唯一创世工厂派生，验真只需核对当前 UTXO 的 `covenantId == KASWIN_CID`，无需回溯每轮创世交易；
    2. **原生全局轮次发现**：直接查节点 `utxoindex` 中 `covenantId == KASWIN_CID` 的未花费 UTXO 即可扫描全网所有进行中的正版轮次，消除外部发现索引器依赖；
    3. **协议级统一编号与参数门禁**：链上保证全局唯一 `roundId` 与统一规则。
  - **不推荐纯异 CID 派生**：若新轮次走创世分支拿各自独立 `round_cid` 且工厂不存历史名册，则无法仅凭 `covenantId` 验真和全局发现，丢失主要红利。
- **关键安全约束（进入 v3 规格前须逐条闭合）**：
  1. **防同 CID 跨轮次混花与 `role` 统一编号**：因工厂与所有轮次管理 UTXO 共享 `KASWIN_CID`，开轮及轮次内动作必须强制校验 `OpCovInputCount(KASWIN_CID) == 1`（防止单笔交易混花两场轮次或混花工厂与轮次），并在状态第 `0` 字节统一使用 1 字节 `role`（现行 `stage` 字段的统一扩展）区分角色与阶段：
     - `0x00` = `FACTORY`（工厂）；`0x01` = `M_OPEN`；`0x02` = `M_SEALED`；`0x03` = `M_DISPATCH`；
     - 作用：一是前端调 `getUtxosByCovenantIds([KASWIN_CID])` 拉回全部活 UTXO 后可按第 0 字节一键分离工厂与进行中轮次；二是作为各模板入口的双重域隔离校验。
     - **工厂自身状态极简固定（`12B`）**：`role(1B, 0x00) || version(1B) || nextRoundId(8B) || stride(2B)`，创世定为 **`4` 个并行工厂槽位**（`stride = 4`，槽位 `0..3` 分别发 `roundId = i, i+4, i+8...`，每槽永久锁定 `4 KAS`，合计 `16 KAS`）。
  2. **所有分片均保留独立 `shard_cid`（不可省去，兼顾安全与无 Indexer 发现）**：
     - **KCC-20 强安全刚需**：`KCC20.sil` 的 `OWNER_COVENANT_ID` 只校验 32B `covenantId`、不校验 `roundId` 或分片号；若多轮或同轮多分片共享同一 CID，攻击者可用低价轮次或同轮他片盗花/错换高额金库，因此每片必须走创世分支派生独立 `shard_cid` 一对一锁死各自金库（分片头绑定 `(KASWIN_CID, roundId)` 防假管理劫持）。
     - **纯 KAS 也必须保留独立 `shard_cid`**：一是保持 KAS 与 KCC-20 协议完全统一；二是**无 Indexer 模式下的两级精准查询刚需**——若将每轮上千个分片也挂在全局 `KASWIN_CID` 下，10 场热门轮次就会塞入上万条分片 UTXO，彻底污染首页 `getUtxosByCovenantIds([KASWIN_CID])` 扫描。保留每片独立 `shard_cid` 后，一级查询 `KASWIN_CID` 永远只返回极干净的「工厂 + 活轮次管理 UTXO」，点进单轮详情再按名册里的 `shardCid[]` 批量精准拉取本轮分片。
  3. **与第 1 节开奖随机数的关系**：因全网轮次共享 `KASWIN_CID` 且 `roundId` 为内部字段，第 1 节已定案直接采用目标锚点区块哈希 `thash`（不再哈希 `covenantId` 或 `roundId`），其同 DAA 共享边界见第 1 节说明。
- **工程定案与边界**：
  - **无主永生与零膨胀**：4 个并行工厂槽位均免签名（anyone-can-call）、自带 `4 KAS` 押金永不销毁且不可被扣，仅存极简固定 `12B` 状态（`role(1B) || version(1B) || nextRoundId(8B) || stride(2B)`），调用者自付矿工费与新轮 `4 KAS` 押金；同时提供 4 倍开轮并发并大幅提高恶意单 UTXO 抢占阻塞成本。
  - **大版本升级**：旧工厂脚本写死合法模板哈希以保证去中心化不可篡改；未来协议升级大版本时，重新部署新创世工厂（新 `CID`）即可。

## 4. 原生 KAS 与任意标准 KCC-20 统一奖池架构（2026-11-28）

- **总体路线**：
  - **全面放弃 `rolling-v1` 串行架构**，v3 统一采用并行分片架构（由原 `kusdt-v2` 演进而来，目标扩容至 `1,024 × 1,024` ≈ 104 万笔购买，具体上限待原型 VM 实测校准，详见第 5 节），并与第 3 节的**唯一工厂 `KASWIN_CID`** 融合，使原生 KAS、kUSDT 及任意标准 KCC-20 代币运行在同一套状态机与协议体系下。
  - **统一业务规则**：仅按 `closeDaa` 到期封盘（取消 `ticketCap` 提前封盘与 `minTickets` 大规模退款）、0 抽成、0 票空结、1～2 票买家自助 Pull 退款、≥3 票必开奖（直接取锚点 `thash` 无拒绝取模，见第 1 节 + 开奖前 12 小时 `REROLL`）。
- **资产抽象与分片承载（`assetCid` 驱动）**：
  - 在管理头与分片头引入 32 字节 `assetCid`：
    - **`assetCid == 0x00*32`（原生 KAS）**：最低票价 `1 KAS`（`100_000_000` sompi）；管理押金 `4 KAS`；分片押金 **`2 KAS`**；票款直接累加在分片 UTXO 自身的原生 `value` 中（每片仅 1 个 UTXO，无外部金库、无需携带 `3,885B` `kcc20Suffix`、派奖/退款无需 `1.5 KAS` 承载金）。
    - **`assetCid != 0x00*32`（任意标准 KCC-20，含 kUSDT）**：最低票价 `>= 1`（最小正整数）；管理押金 `4 KAS`；分片押金 **`2 + 2 = 4 KAS`**（账本 `2 KAS` + 金库 `2 KAS`）；**`KCC20_EXT_TEMPLATE_HASH`（`734850b0…c498`）与 `KCC20_PREFIX` 写死在合约常量中**（一次钉死、过滤非标/带后门代币），**`assetCid` 由前端页面在建轮时传入**（支持内置白名单、读取用户钱包 UTXO 自动识别或手动粘贴）并锁入管理头与分片头，后续新增任何标准 KCC-20 只需改页面配置、无需改合约或重部署工厂。
    - **安全防碰撞约束**：工厂创建 KCC-20 轮次时必须强制校验 `assetCid != KASWIN_CID`，`OPEN_SHARD` 必须强制校验 `shardCid != assetCid && shardCid != KASWIN_CID`，防止恶意传入全局工厂 CID 或碰撞分片 CID。
  - **前端防仿冒分工**：协议层对任意标准 KCC-20 免许可开放，资产按 `(assetCid, shard_cid)` 严格隔离；前端区分「官方认证资产（KAS / kUSDT 等白名单）」与「自定义 KCC-20（强制展示完整 `assetCid` 防同名仿冒）」。
- **执行者奖励与派奖/退款机制**：
  - **创建者自定 `execReward`（合约不按 `price` 卡死上限）**：建轮时由创建者在管理头自由设定每片执行者激励（单位同本轮资产，合约仅要求 `0 <= execReward <= VALUE_LIMIT`，以兼容 `price = 1` 的低单价任意 KCC-20）；`PAYOUT_EXECUTOR` 校验 `vaultAmount > execReward`（不足时自动回退至 0 激励 `PAYOUT_SELF`），前端对偏高比例激励做显著风险警告。
  - **开奖前 / 开奖后两个 12 小时计时器分工清晰**：
    1. **开奖前（`M_SEALED`）**：满 `100 DAA` 可 `DRAW`；超过 **12 小时（`432,000 DAA`）**无人开奖则开放 `REROLL` 重掷随机锚点。
    2. **开奖分发后（`S_PAYOUT`）**：不再存在超时重掷。
       - **`0 ~ 12 小时`（`this.ageDaa < 432,000`）**：**仅开放 0 激励 `PAYOUT_SELF`**，保障赢家有完整 12 小时可 100% 免费自领全额奖池、不被第三方机器人抢扣激励；
       - **`12 小时之后`（`this.ageDaa >= 432,000` 起永久开放）**：解锁 **`PAYOUT_EXECUTOR`** 允许第三方赚取 `execReward` 推进派奖并释放首购买家押金，同时 `PAYOUT_SELF` 依然永久保留。
  - **`PAYOUT_SELF` 免签与 KCC-20 合并优化**：`PAYOUT_SELF` 保持免签名（100% 奖池归赢家、100% 押金归首购买家，允许 0 激励代推）；在 KCC-20 模式下通过 `OpCovOutputCount(assetCid) == 1 && output.owner == winnerPk`（由 `KCC20.sil` 自身总量守恒防漏币），同时支持赢家附带自己已有的 KCC-20 UTXO 合并收奖，全轮多片全程只需 1 份 `1.5 KAS` 承载金。
  - **小额正常退款（1～2 票）统一走买家自助 Pull**：原生 KAS 与 KCC-20 均由买家本人发起退款领回 100% 原额票款（自付矿工费），末笔退清销毁账本时全额退还首购买家状态押金（原生 KAS `2 KAS`，KCC-20 `4 KAS`）。
- **合约模板组织方向（待原型阶段 VM 实测敲定）**：
  - 优先采用 **12 模板轻量化方案**（4 个共用 + 4×2 资产变体），保证原生 KAS 零冗余字节与最简审计面；原型阶段可顺手对比 8 模板运行时分支的体积与 mass：
    - **4 个完全共用模板**：`FACTORY`（内置 `M_OPEN_KAS` / `M_OPEN_KCC20` 哈希，按 `assetCid == ZERO` 路由）、`M_SEALED`、`M_DISPATCH` 与 `S_FROZEN`（后两者各内置 4 个叶模板哈希：`S_PAYOUT_KAS` / `S_PAYOUT_KCC20` / `S_REFUND_KAS` / `S_REFUND_KCC20`，按 `assetCid == ZERO` 路由校验）；
    - **4×2 个碰钱模板变体**：`M_OPEN`、`S_OPEN`、`S_PAYOUT`、`S_REFUND` 由同源码按原生 KAS 与 KCC-20 分别编译。

## 5. 容量扩容（路线 1 + 分离式名册）与去 Indexer 节点直连边界（2026-11-28）

> 节点 RPC 能力依据 `kaspa dapp通用知识` 核对结果（涵盖官方 `rusty-kaspa v2.1.0`、本地 `.201` 补丁版及上游 master / PR #1164）。

- **扩容定案（路线 1：扁平数组自包含 + 分离式名册）**：
  - **为什么选路线 1 而非增量 Merkle 树**：为了实现**彻底去掉外部自研 Indexer**，分片必须保持**单活 UTXO 自包含全量买家记录**——只需拉取每个活 UTXO 的最新一笔创建交易即可重建完整状态，不需要回放全轮历史 `BUY` 交易流。
  - **管理名册改为分离式布局**：将 `M_OPEN` / `M_SEALED` 从 68B 交错条目改为 `M_HEADER || shardCid[0..N-1] (32B*N) || frozenMeta[0..N-1] (40B*N)`（`frozenMeta` 每片为 `32B ledgerHash + 8B u63 cumTickets`）：
    - `OPEN_SHARD` 仅追加 `32B` `shardCid`（零全零占位，体积减半）；
    - `COLLECT_BATCH` 仅在末尾追加 `k * 40B` 冻结元数据；
    - `DRAW` 切至 `M_DISPATCH` 时用单次 `state.slice(...)` 直接截出 `shardCid[]`，彻底消除原 `m_sealed` 的循环拼接瓶颈（合约体积与 `DRAW` 算力 O(1) 化）。
  - **目标容量参数**：拟从 `256 × 256`（6.5 万笔）扩大至 **`1,024 × 1,024`（104 万笔购买）**（待原型 VM 实测 `COLLECT_BATCH` 批大小 `k` 与 `250 KB` 交易上限余量后最终敲定，可视需要进一步评估 `2,048 × 1,024`）。
- **直连节点去 Indexer 的 RPC 能力现状与前提**：
  1. **上游 PR #1164 两项核心新接口（未进 v2.1.0 正式 release，须基于上游新版本部署节点）**：
     - `getUtxosByCovenantIds`（op `155`，需 `--utxoindex --covenant-index`）：支持多 CID 批量查询（过滤数组上限 `5,000`，单次即可查全 `1,024` 个分片 CID）、`cursor` 游标分页（默认 `budget=1,000`，安全上限 `5,000`）与 `scriptPublicKeys` / `[fromDaaScore, toDaaScore]` 过滤；返回 `address`、`outpoint.{txid, index}`、`utxoEntry.{amount, scriptPublicKey, blockDaaScore, isCoinbase, covenantId}`（不含交易原文）。
     - `getTransactionsByAcceptingBlock`（op `156`）：用上一步拿到的 `(utxoEntry.blockDaaScore, outpoint.txid)` 直接拉取创建该活 UTXO 的完整交易（含 `inputs[].signatureScript`、`outputs`、`payload`）；前端用 `inputs[0].signatureScript` 中的旧状态 + 本次动作见证参数一步推算出新输出 `redeemScript` 并核对 `blake2b == scriptPublicKey` 即可拿到状态明文。
     - 注：节点无“按 CID 查最新交易”或“按 CID 推送通知”接口，实时刷新仍靠 `notifyUtxosChanged`（按地址/SPK）或轮询 `getUtxosByCovenantIds`。
  2. **长周期（最长 1 年）超裁剪窗口的数据恢复与历史归档分工**：
     - `utxoindex` 永久保留活 UTXO，但只存 35B `scriptPublicKey` 哈希、不存 `redeemScript` 原文；`getTransactionsByAcceptingBlock` 要求交易仍在节点保留历史内（普通节点默认 `PRUNING_DURATION = 30 小时`）。
     - **活跃状态分层获取（去自研状态 Indexer 闭环）**：
       - **首选直连节点**：保留窗口内的活轮次与分片直接通过 `getUtxosByCovenantIds` + `getTransactionsByAcceptingBlock`（自建节点建议开启 `--utxoindex --covenant-index --retention-period-days 30` 或 `--archival`）读取并还原状态；
       - **超裁剪窗口降级回退官方 REST API**：因为最大轮次时长定为 **1 年**，若某长周期活 UTXO 超过当前节点保留期，客户端按 `outpoint.txid` 回退至官方 REST API（或归档节点）拉取创建该活 UTXO 的交易原文，重建新 `redeemScript` 后**必须在本地校验 `blake2b(redeemScript) == utxo.scriptPublicKey`**——凭链上哈希硬校验消除对 REST 诚实性的信任假设（仅作可用性回退源）；
       - **工厂本身抗裁剪**：`FACTORY` 状态极简固定（`12B`：`role(1B) || version(1B) || nextRoundId(8B) || stride(2B)`），即便长期无人建轮超过保留期，也可由最后已知序号 + `scriptPubKey` 哈希瞬间本地恢复，不怕裁剪。
     - **已销毁历史轮次展示（方案 B：活跃靠节点 + 极简只读历史归档）**：
       - 轮次全部派奖/退清销毁后不再存在于 `utxoindex`；所有活跃状态、交易构建、开奖与派奖/退款 **100% 依赖节点（+ 超窗 REST 自验回退）**；
       - 另附一个极简只读历史归档服务，仅用于展示已结束历史轮次结果与记录，即便该归档服务停机也完全不影响全网任何读写、购票、开奖、派奖与退款功能。
  3. **PASS-A（`d + 100`）直连节点 RPC**：
     - `rusty-kaspa v2.1.0` 已原生具备 `getVirtualChainFromBlockV2` + `getBlock(includeTransactions: true)` + `getSeqCommitLaneProof` 完整链路；
     - 链上 `OpChainblockSeqCommit` 窗口为 `FINALITY_DURATION = 12 小时`（与 `REROLL` 12 小时一致）；因 `M_SEALED` 在封盘时新生成，1 年轮次时长不影响封盘后的 12 小时开奖与重掷窗口。`getSeqCommitLaneProof` 要求目标块在节点 `pruning_point` 之后（默认 30 小时内），正向扫虚链起点也须在节点保留窗口内。
