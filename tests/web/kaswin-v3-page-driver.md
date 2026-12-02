# V3 页面驱动（仅供 tester）

[kaswin-v3-page-driver.mjs](kaswin-v3-page-driver.mjs) 只导出工厂，导入不启动浏览器、不联网、不访问钱包或密钥。使用者传入已打开的 Playwright `page`；页面、钱包、网络隔离、身份和交易授权均由外层负责。此模块不是提交屏障或验收器，也不能证明传入回调已验证。

## API

`createV3PageDriver({page, barrier, review, accept, timeout?})` 返回：

- `create({price, minutes, execReward?})`：进入创建页，设置价格、分钟和可选执行奖励，点击一次确认。金额为十进制字符串，分钟为正整数字符串。页面默认资产由外层确认。
- `buy({quantity, shard})`：当前轮购票，数量为正整数字符串；`shard` 必须是 `new` 或具体的 64 位小写分片 CID。禁止 `auto`，避免页面自动切换分片。
- `close()`：一次封盘步骤，可对应 START_COLLECT 或 COLLECT_BATCH；`emptyClose()`：空轮 EMPTY_CLOSE。两者使用相同按钮，必须由屏障核实实际动作。
- `draw()`；`payoutSelf()`；`payoutExecutor()`；`refund()`：分别点击当前可用的开奖、统一赢家领奖、统一代派奖和统一退款按钮，不要求分片参数。每次只提交一笔，实际可结算多个分片或仅完成一批；屏障须独立核对整笔范围。当前页面退款按钮的 `data-proto-act` 为 `CLAIM_REFUND`，驱动向外部回调传递的动作是 `REFUND`。
- `inspect()`：读取当前页面 URL hash、标题、视图文本、轮次徽标和模态框打开状态；不导航、不点击、不把页面内容当作链上证据。页面自身仍可能后台联网，网络由调用方控制。
- `blocked`：本实例是否因任何交易流程异常而永久停止发送。每个发送方法最多点击一次确认，成功返回 `accept` 的证据；不会循环、自动重试或自动推进下一步。

交易方法要求页面已经处于适当轮次（`create` 除外）。tester 应先自行只读定位轮次、确认身份和状态，并在每一笔接受后等待页面更新，再显式调用下一笔；只读页面状态不能代替节点验收。

## 强制外部接口

这三项均由 tester 的**已验证**实现提供，必须在导航和任何可能发送的页面活动之前设置唯一受控出口、持久意图和跨实例协调。驱动只能检查接口与返回值，无法验证这些保证。

1. `await barrier.arm({page, action, details})`：在任何操作入口点击前启用并返回非空 `token`。屏障须阻止所有未授权出口和重发，独立限制该调用至恰好一笔授权交易，并绑定页面、网络、钱包、轮次、动作、输入、输出和费用。`BUY` 的 `new` 应绑定 OPEN_SHARD；指定 CID 应绑定 BUY；`CLOSE` 只允许授权的 START_COLLECT/COLLECT_BATCH；`REFUND` 应绑定实际的 CLAIM_REFUND 结算交易。空轮与其他动作也必须核对真实交易，不能仅信任标签。
2. `await review({action, details, text, token})`：核对确认框以及独立授权，明确返回 `true` 才继续；`text` 只是页面显示，不是交易验证。
3. `await barrier.beforeConfirm({page, action, details, token})`：立即确认屏障仍有效并明确返回 `true`，随后驱动只点击一次确认。屏障仍须在实际签名和提交时检查完整交易，拒绝任何额外提交或重发；此回调本身不是发送许可的替代品。
4. `await accept({action, details, token})`：从屏障取得本次实际提交的完整交易和提交前 cursor，独立查询节点并持久化逐笔验收；仅在该交易已被 selected chain 接受、完整交易与授权相符时返回 `{accepted: true, txid, ...}`，txid 为 64 位小写 hex。返回 RPC 成功、区块包含、页面状态或索引器提示均不够。需要记录实际 txid、accepted、mass 和 fee；适用时使用独立节点验收模块及其实验深度策略。

任一回调拒绝、超时、点击出错或验收缺失都会永久锁住该实例，视作未知并交外层对账；不得通过新建实例、刷新页面、切换分片或重复点击绕过未知意图。仅实例内锁不具备跨进程/重启持久性，外层必须持久阻止重复发送。验收回调必须自行确保 txid 和本次 token 的实际交易一一对应；驱动无法独立确认。

## 未完成 / NOT_RUN

当前仓库的透明提交屏障设计仍为 [BLOCKED](tn10-submission-barrier-blocked.md)：唯一出口、签名前持久化、免签交易、Factory 授权及谱系、预算和恢复等尚未闭合。现有 `SubmissionBarrier` 只是竞争发送同步器，不能用于满足上述接口；[节点验收辅助](kaswin-v3-evidence-gaps.md)也不是提交屏障。没有已验证外部实现前，不得使用发送方法进行真实实验。

本模块及选择器未执行语法、单元、浏览器、节点或链上验证。交由 tester 在获授权范围内检查所有按钮和中英文 UI、分片重绘、误选空轮、逐笔接受、并发、断线/超时、未知状态、重启以及额外出口与重发阻断；真实节点和钱包能力需另行验证。
