# TN10 手续费预算 / 意图守卫（测试辅助）

`tn10-intent-guard.mjs` 是独立、可注入依赖的策略模块；**不是完整网络屏障，也不保护生产环境**。它不联网、不读取密钥、不签名、不广播，亦未接入网页或现有提交路径。本次测试、语法/构建检查和网络实验均为 **NOT_RUN**。

## API

导入 `initialTn10GuardState(config)` 和 `createTn10IntentGuard({config, store, verifyNodeEvidence, verifySignedApproval})`。金额为无前导零的十进制 sompi 字符串；1 TKAS = 100,000,000 sompi。交易 ID、CID 和 SHA-256 使用小写 64 位十六进制字符串。调用方必须独立定义并核验 canonical unsigned 字节格式；这不是本模块定义的 Kaspa 共识序列化。

```js
const config = {
  network: 'testnet-10',
  allowedCids: [factoryOrManagerCid],
  approvals: [{ requestId: 'operation-1', txid: approvedTxid, unsignedHash: approvedUnsignedSha256 }],
};
const guard = createTn10IntentGuard({ config, store, verifyNodeEvidence, verifySignedApproval });
const request = {
  network: 'testnet-10', requestId: 'operation-1', cid: factoryOrManagerCid,
  unsignedBytes: approvedCanonicalUnsignedBytes, // Uint8Array
  transaction: {
    txid: approvedTxid,
    inputs: [{ txid: previousTxid, index: 0 }],
    outputs: [{ amount: '100000000' }],
  },
  utxos: [{ txid: previousTxid, index: 0, amount: '100001000' }],
  fee: '1000',
};
await guard.reserveBeforeSign(request); // 持久化 SIGN_RESERVED 后才可签名
// 调用方签名、独立核验并获得完整签后字节 hash 的外部批准
const signedRequest = { ...request, signedBytes: completeSignedTransactionBytes };
await guard.bindSigned(signedRequest);       // 核验签后批准并持久化 SIGNED
await guard.reserveBeforeSend(signedRequest); // 再核验签后 hash，持久化 SEND_UNKNOWN 后才可发送
await guard.confirm(signedRequest);           // 有独立节点 acceptance 证据后才确认
```

四个方法均返回 `{requestId, txid, unsignedHash, signedHash, status}`，拒绝时抛异常；签前 `signedHash` 为 `null`。它们不会执行签名或发送。`bindSigned` 必须得到独立批准回调对实际完整签后字节 hash 的批准，不能仅由待发送交易自己声明批准。`reserveBeforeSend` 和 `confirm` 将实际传入的完整签后字节重新计算 SHA-256，并与持久化的已批准 hash 比较；同 txid 不同 witness 因 hash 不同被拒绝。同一 request、txid 和输入也不能建立新预留。`confirm` 只接受 `SEND_UNKNOWN`，不因 RPC 提交成功、区块包含或超时而确认。

单笔准确 **fee** 上限 0.5 TKAS，所有历史预留 fee 合计上限 2 TKAS；准确费用必须等于全部输入之和减全部输出之和。输入总额或押金可超过 0.5 TKAS。未知结果及已确认记录均保留费用和输入占用，没有释放、替换或重发 API。此预算只限制手续费，**不限制押金、转账价值或其他资金暴露**；需要限制它们时须由调用方另设独立策略。

拒绝重复输入、UTXO 缺失或多余、未批准请求或 hash、错误网络、不允许的 CID、无效状态转换及超过手续费上限。免签交易也必须依次预留、绑定已批准的完整字节和发前预留。

## 注入契约和调用方责任

- 调用方必须独立核验 unsigned canonical 字节、完整签后字节与交易对象一一对应，确认签名只做获准的变化，并分别核验 txid、所有输入、所有输出及 witness；本模块只做 SHA-256 和字段比较，不解析 Kaspa 交易、不计算 txid、不验证签名，也不能证明 unsigned 与 signed 属于同一交易。签名前的 `approvals` 必须来自交易之外的事前授权。
- 调用方必须独立从可信节点核验**每个**真实输入 UTXO 的金额、脚本、CID、状态和有效性，并提供准确 fee。模块只检查传入 outpoint 和金额的一致性，不能鉴别伪造材料。
- `allowedCids` 必须独立事前授权。调用方必须独立保证节点身份、网络与连接绑定，以及 Factory/Manager 来源、角色、模板、状态和授权谱系；CID 相同不能证明 Factory 身份。这里的 `cid` 是调用方声明的标识，不证明交易实际包含它。
- `verifySignedApproval({request, intent, signedHash})` 是可信的异步批准适配器。它必须独立取得并核验对此请求、txid、unsigned hash 和完整 signed hash 的明确批准，失败时抛错。成功返回 `{approved:true, requestId, txid, unsignedHash, signedHash, approvalId}`，其中 `approvalId` 为非空字符串。不得把刚算出的 hash 自动当成已批准；回调必须独立验证签后交易与批准意图的对应关系。模块仅检查返回字段并保存批准引用，不提供批准来源或认证机制。
- `verifyNodeEvidence(phase, {request, intent, signedHash})` 是可信的异步证据适配器，`phase` 为 `sign`、`bind`、`send` 或 `confirm`。它必须独立验证相应阶段的节点生成证据，核验节点身份、网络、交易、输入与链视图，失败时抛错。成功返回 `{source:'node', network:'testnet-10', phase, requestId, txid, unsignedHash, signedHash, evidenceId}`；签前 `signedHash` 为 `null`，确认额外要求 `accepted:true`，且基于真实 selected-chain acceptance，而非区块包含。回调负责将节点生成证据与相关交易及字节绑定；节点不一定直接提供这些 hash。模块只检查返回字段，不能证明证据来源、有效性或完整性；适配器必须保存可审计原始证据并处理重组。状态中仅保存最近的 `evidenceId`。
- `store.transact(async state => newState)` 是可信持久存储适配器：跨进程独占串行读取已有账本、调用一次回调，只有回调成功才原子提交返回状态；文件及目录持久化完成后才 resolve。锁、读取、校验、提交或持久化失败以及提交结果不明均须 reject，并停止调用方；不得回退空账本。须有防损坏、防回滚和可靠锁的外部机制。模块没有实现存储或锁，也无法检测恶意篡改、回滚或被删除后重建的账本。
- `initialTn10GuardState(config)` 仅供确认是全新实验且没有历史账本时显式初始化并可靠持久化；正常操作中缺失账本即失败。账本绑定完整配置，改变配置会拒绝旧账本。新版格式为 version 2，不接受先前输入总额预算的 version 1 状态；已有账本不得通过重新初始化绕过历史预算，迁移须另行设计和核验。
- 签名器返回后、`bindSigned` 持久化前崩溃时仍保留 `SIGN_RESERVED`；必须保管和恢复原签后字节及批准，不能自动换交易。发前先持久化 `SEND_UNKNOWN`；之后崩溃、发送失败或结果不明也保持占用。调用方必须阻断不经过本模块的签名和发送，并确保实际操作的字节与核验快照一致。
- 此模块不拦截 WebSocket、HTTP、扩展、其他进程或 replacement，也不提供原子发送、链视图失效、acceptance 重组回退或跨机器锁。

待独立 tester 在获得相应授权后覆盖手续费限额边界、大额押金、签前与签后绑定、不同 witness、无效或伪造批准及证据、状态损坏/丢失/回滚、并发、每个崩溃点及连接/重组变化；离线测试不能替代节点证据和真实网络验证。
