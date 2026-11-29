# 单任务怎样开始，谁能宣布它完成

M1 把下列操作放在模块化单体的受控应用服务内。公开 HTTP 端点只是接口的一部分；不需要让 Worker 持数据库凭证，也不因缺少某个 REST 端点而允许模块直接改别人的表。

| 操作与主体 | 输入及前置 | 同事务结果、失败与重放 |
|---|---|---|
| `task.create`，有权任务发起人 | 当前公司、唯一 task_id、owner、固定 Goal/Plan/TaskContract 引用、期限、幂等键 | 创建 DRAFT，不以客户端填写的目标、额度或权限自授权。已有同命令同内容返回原结果，异参拒绝。 |
| `task.ready`，Task Engine | 解析三个固定引用；验证输入、验收人及其独立性（按 [M33 独立性最低判定条件](../modules/33_ORGANIZATION_OPERATIONS.md)）、预算来源、权限、禁止项、截止、依赖和退出条件 | DRAFT→READY，与事件原子提交。契约不齐仍 DRAFT；根目标版本变更按失效协议处理。创建命令若同步执行本检查，必须保留两个逻辑转换及其证据。 |
| `run.admit`，Scheduler 与 Task Engine | READY Task 的当前版本、组织内授权身份与固定 Manifest；按当前轮的有效范围查找逻辑 Step 与无环依赖，执行下述同轮规则，校验冻结 profile 及数据许可 | 在公司守卫域内保证一次顺序尝试，登记唯一 `(task_id,attempt_no)`、Run CREATED→ADMITTED、Task READY→ACTIVE。Step 的 READY 尚不保证能领取，claim 必须再次检查依赖、当前许可、预算。回滚不得留下孤立 Run、Step 或占用。 |
| `run.recover_lost`，认证 Supervisor | ACTIVE Task、同轮、受影响租约已隔离，Step 的失租身份和可信核实证据 | 单 Step 可在原健康 Run 恢复；替换整 Run 时只登记一个直接继任者；每个可恢复的旧租约单独记录决定。原 Task 与逻辑 Step 保留，不开返工轮，不直接签发租约。见 [恢复事务](LEASE_RECOVERY.md)。 |
| `step.claim`，认证 Worker | 指定 Step、Run、当前 profile、资源需求；从服务端核对 Worker、Run/Step 与租约均属同一任务和轮次，失租接替须匹配该 Step 的最新恢复决定 | 一次事务登记 lease、预算和资源；失败无残留；执行时复查代际。等待、停止、恢复与重试按权威状态机执行。 |
| `task.submit_result`，有权提交者 | 固定任务与目标版本、当前交付物及来源清单、证据、未决事项；当前提交资格 | 保存提交记录，满足进入条件时 ACTIVE→VERIFYING，向指定验收者发事件。重复提交同版本不重复验收。业务结果不直接写 COMPLETED；过时的业务结果只能归档。 |
| `task.accept_result`，指定的验收者（满足 M33 独立性条件） | 当前 Task/Goal/Plan 版本，原始验收条件、产物 hash、证据、验证结论及授权 | 守卫内复读当前授权、根目标、依赖和必需外部效果，原子保存不可变 acceptance_ref、VERIFYING→COMPLETED、Outbox 和组织返回收据。验收不合格时，由指定验收者签署拒绝，Task Engine 按 [R1 返工轮次](REWORK_SHARING_HOLDOUT.md) 原子记录退回与新轮、VERIFYING→READY；同轮只创建需重做的新 Step，不重开旧 Step；无返工资格时终止，证据不全不完成；并发取消/改目标先提交时拒绝旧结果。 |

Run 结束只说明一次尝试已退出，不能替代任务验收。业务根任务可以先行验收完成；它触发的能力研发是一个**独立的能力研发根任务**，由创始人立项、单独批准预算、本人验收，与触发它的业务任务之间只用引用关联，不挂在业务任务下面，也不追溯改写已完成的业务目标，见 [M04](../modules/04_TASK_PROTOCOL.md)。组织请求者能验收服务子任务，但不能替代另一个根任务的有权验收者。

## M1 验收序列

从无模型自举开始，用已预登记的本地确定性步骤运行一项授权任务。保存 `task_id → run_id → step_id/epoch → artifact_version → result submission → acceptance_ref`，逐一核对 owner、版本及事件。负例：缺契约不 READY、跨任务 claim 不占资、Run 单独成功不使 Task 完成、执行者自审拒绝、批准已撤销的验收者不得签字、已取消任务不能因晚到 RESULT 复活。该序列是 M1 工程验收候选；通过不代表真实 MCP/Codex 或 M3 复用已验证。

原轮执行中请求扩大范围按 [R2](SCOPE_AND_SERVICE_ADMISSION.md) 的 WAITING_APPROVAL 守卫，不伪造第二份根验收拒绝。准入、领取与交接分别重读当前有效的同轮范围和资格。

## READY 的四种来源

DRAFT 首次准入以契约作第 0 轮版本 0。VERIFYING 的有界拒绝原子创建下一返工轮，在新轮为获准重做的工作建 Step。BLOCKED 解除和 WAITING_APPROVAL 的扩围批准均回原轮。`run.admit` 在公司守卫内检查旧 Run 已终态、其租约已隔离、最新范围和剩余授权；按逻辑键逐项比对已有 Step，复用身份、依赖、证据和终态，补齐本轮获准且缺失的工作。已有同名 Step 的固定语义冲突时拒绝整笔准入。登记新 Run、同轮直接继任边、READY→ACTIVE 及事件同事务，随后逐个 LOST Step 按失租决定接管。非 ACTIVE 期间只隔离和收事实，不提前领取。拒绝、重复准入和并发准入均不得多建 Step、轮、Run 或消耗。任务取消先设置 CANCELLING 并阻断新执行，再清点旧资格和在途效果，完成本地隔离后才提交 CANCELLED。
