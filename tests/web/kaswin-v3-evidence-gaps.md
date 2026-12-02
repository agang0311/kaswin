# Kaswin v3 浏览器 TN10 独立节点验收辅助模块

状态：提供桥接辅助，实际节点及浏览器流程未验收 / NOT_RUN。见 [kaswin-v3-tn10-evidence.mjs](kaswin-v3-tn10-evidence.mjs) 和 [kaswin-v3-bridge-evidence.mjs](kaswin-v3-bridge-evidence.mjs)。本次未连接节点、运行代码或测试、读取密钥、签名或广播。

模块不创建连接。受信外层提供已连接的**单个** `JsonRpc` 实例，调用 `createV3Tn10Evidence({rpc, verifyChainAnchor})`（回调可省略）得到：

- `live(receipt)`：从节点一次 `getUtxosByAddresses` 查询所有输入，核对 outpoint、value、完整 SPK 和 covenant ID，返回节点读取的 UTXO 快照及由节点金额计算的费用。最多 64 个不同地址、5000 条返回；不支持的脚本、缺项或重复均抛错。此快照不是提交许可，不能保证调用返回后 UTXO 仍未花费。
- `accepted(receipt, {cursor})`：以 cursor 在节点选中链中有界搜索接受交易，再读取 accepting block 的 Full 记录，复算 txid，逐字段比较 v1 完整签名交易（包括全部 signatureScript、computeBudget、storageMass、输出和 covenant），从 Full 中所有已消费 UTXO 核对 value/SPK/covenant 并计算实际 fee，要求与 receipt 相符且不超过 50,000,000 sompi（0.5 TKAS）。接受深度以 Full 读取之前的节点 virtual DAA 计算，至少 100 DAA。返回的交易、UTXO、费用、mass、接受块和深度由节点结果构造，receipt 和 cursor 仅用于比较与定位。

两者要求节点声明 `testnet-10`、同步、启用 UTXO 索引、提供版本与 DAA；检查 DAG 网络及有效的 `pruningPointHash`，并查询固定 genesis `f896a3034873be1739fc4359236899fd3d65d2bc94f9780df0d0da3eb1cc4370`。连接需要支持 selected-chain 通知覆盖，整个读取期间检查物理连接、epoch、链修订及覆盖有效性；信息不足、断线、回滚和搜索范围不足均抛错。100 DAA 是项目复核策略，不是不可逆最终性。信任模型是调用方选择的单一节点，并非共识独立验证；查询 genesis 存在和网络声明也不能证明恶意节点诚实。

`verifyChainAnchor` 是可选的受信 async 回调，只在 `getBlock` 查询上述 genesis 返回 `RpcError`、其 `getBlock` 错误文本明确以 `cannot find header <固定 genesis>` 结尾时调用；错误可有 `: ` 分隔的前缀。其他 RPC 错误、响应缺失或不匹配直接失败，不尝试回调。回调收到 `{call, network, expectedGenesis, pruningPointHash}`：`call(method, params)` 是同一连接、同一链观察栅栏下的只读 RPC，限 server/DAG/block/sink、UTXO 和 acceptance 查询；回调必须对照独立可信的本地 profile、事先固定的 Factory CID 和 Factory 创世交易 txid，验证该节点提供的链锚及其关联，全部成功才返回字面值 `true`，否则抛错或返回其他值。锚资料必须来自可信固定配置，不能由待验交易、页面或未经认证的动态发现自授权。每次 `live` / `accepted` 都重新执行身份检查；回调前后也检查读取视图。证据层信任回调的实现，不能自行证明其检查已执行。

[kaswin-v3-tn10-chain-anchor.mjs](kaswin-v3-tn10-chain-anchor.mjs) 导出可复用的 `verifyV3Tn10ChainAnchor`。它读取本地 Factory artifact，重新计算模板哈希并匹配固定 profile `5f0e4e3e5070602d1166c01c9b0482b78f1f96c2d9ff8be1070b3068630eca1c`；按创世状态推导四个 P2SH 地址，通过传入的 fenced `call` 一次 `getUtxosByAddresses` 查询，至少一个原槽必须匹配 txid `4f0990f064e748dbbd673f4ae516f8325100cc48dfe3f2bef90e978e18d0886c`、索引 0–3、对应 P2SH、CID `fadca6dd09a23e5f559e89f754f4bdc702b730967fd868a62690360a362dd832` 和 400,000,000 sompi。无需 REST 或 KCI。原槽全部消耗、索引不可用、字段不匹配或返回格式不完整均失败；它不追踪后继谱系，因此后三轮如果原槽均已消耗也无法通过。空结果不能区分全部消耗与节点遗漏。它依赖调用方选定节点的诚实性及地址索引，不能独立证明共识或完整性。

```js
import {verifyV3Tn10ChainAnchor} from './kaswin-v3-tn10-chain-anchor.mjs';
import {createV3Tn10BridgeVerifiers} from './kaswin-v3-bridge-evidence.mjs';
const verifiers = createV3Tn10BridgeVerifiers({rpc, verifyChainAnchor: verifyV3Tn10ChainAnchor});
```

结果中的 `source: 'node'` 表示交易/UTXO 证据来源；`identitySource: 'actual-genesis'` 表示节点直接返回匹配 header，此时 `genesis` 为该哈希；`identitySource: 'chain-anchor-verification'` 表示节点未提供 genesis header 且调用方回调成功，此时 `genesis: null`，不声称实际验证了 genesis。两条路径均返回节点报告的 `pruningPointHash`，它只是观察值，不是裁剪原因或链身份的独立证明。节点可能通过该错误隐藏其他问题，恶意节点及错误的回调仍可伪造锚；这不是独立共识证明，也不会恢复被裁剪的 acceptance 历史。桥工厂接受可选 `verifyChainAnchor` 并原样传入证据层。

`receipt` 是外层保存的公开比较材料：

```js
{
  txid,                     // 64 位小写 hex
  transaction,              // RPC 形状的完整已签名 v1 交易，包括每个输入的 signatureScript、sequence、computeBudget；
                            // 每个输出的 value、RPC 字符串 scriptPublicKey、显式 covenant（null 或 binding）；
                            // 以及 version、lockTime、subnetworkId、gas、payload、storageMass
  inputs: [{outpoint: {transactionId, index}, value, spk: {version, script}, covenantId}],
  feeSompi
}
```

金额和 u64 使用 bigint 或十进制字符串；安全整数也被接受。所有 covenantId 必须显式给出 32 字节小写 hex 或 null。输入必须与交易按顺序一一对应且无重复。`cursor` 是提交之前的选中链块哈希；搜索未找到或超出预算不代表交易未接受。`computeMass` 来自节点 Full 的非上下文计算，`storageMass` 是交易承诺字段，不把 transient mass 估算当成节点测量。

可行性与未闭合边界：

1. 固定 rusty-kaspa v2.1.0 的 Full RPC 模型包含交易字段、输入 UTXO、covenant ID 和 compute mass；实际节点可能裁剪 acceptance 所需历史数据或不支持 Full，模块仍将失败。genesis header 不可用仅在上述明确错误及可信链锚回调成功时可继续。JSON 的可空字段必须存在：null 表示无 covenant，缺失不推断为 null。节点版本及真实返回内容尚未实测。
2. 受信外层可在已连接的单一 `JsonRpc` 上调用 `createV3Tn10BridgeVerifiers({rpc, verifyChainAnchor})`（回调可省略），将返回的 `verifyUtxos` 和 `verifyAccepted` 传给桥；调用 `markAccepted(txid, {cursor})`，cursor 必须是提交前的选中链块哈希。桥从 verifier 返回值检查节点来源、network、txid、accepted 和至少 100 DAA，并通过现有原子替换和 fsync 保存返回对象，调用方提示不作为证据保存。独立模块逐字段比较签后 witness 和输入，并自行计算费用。账本中不满足新证据格式的旧 ACCEPTED 记录会阻止打开；格式检查不能证明历史记录的来源，旧账本仍须单独审查。测试工厂允许注入合成 adapter，其结果不能宣称为真实节点证据。
3. Full 请求及普通地址索引足以表达预期查询，但不构成跨 RPC 原子快照。模块使用同连接和连续链通知栅栏，任何已观察的链修订或覆盖缺口均拒绝；它不是提交屏障，也不保证返回后链不会重组。仅对可转 TN10 地址的脚本提供 live 查询。
4. 桥保存的是 `signPskt` 返回时的签名交易；如果页面随后拼接合约 witness，最终交易可能不同，验收会拒绝，不能由此推断浏览器端到端已接通。还需外层实际创建连接、记录提交前 cursor 并接入提交屏障；节点 Full 字段、历史可用性和通知能力均未实测。需由 tester 离线回归正常路径、裁剪错误与其他 RPC 错误、锚回调成功/失败及期间连接视图变化、pruning point 缺失、错误网络/genesis、字段缺失、covenant 不一致、同 txid 不同 witness、费用上下限、重组/断线、持久化故障及 99/100 DAA 边界；真实节点能力和历史输入可用性仍须另行授权实测。
