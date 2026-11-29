# 同轮接替、失租与安全停止

Step 属于 `(company, task, round, logical_key)`。最近一份 lease 的 `run_id` 和 `epoch` 标识最后执行者；尚未领取的 Step 没有执行者。每个 Task 同时最多一个非终态 Run。公司守卫串行化下列内控命令，均检查主体、预期版本、固定目标与计划、当前轮和 DB 时钟，按命令键存原回执、审计及 Outbox。同键异参拒绝。

## 失租与同轮继任

1. `lease.fence_lost` 由 Supervisor 在守卫内重查续租、到期或明确撤销的依据。续租先提交且仍有效则结束误报；确认失租则撤销业务提交资格，以最后 lease 的身份登记失租。LEASED、RUNNING、WAITING、VERIFYING 均可到 LOST；已释放执行槽的等待或核验仍绑定最后一次 lease。终态 Step 和事实保留。单 Step 故障可保留健康 Run；整 Run 隔离须逐项撤销所有有效租约、处理并行 Step、外部作业及费用，然后 Run → LOST。没有租约的 READY Step 留待下一次正常领取。已获恢复决定但尚未领取的 Step 保留决定和同轮身份。
2. `run.admit` 在 READY 再准入时复用同轮 Step；`run.recover_lost` 在 ACTIVE 处理失租。若旧 Run 尚健康，后者只为原 Run 的单步失租作决定。若旧 Run 已终止，接替时重读实际最后 Run，只在旧租约全部隔离后登记新 Run 和 `run_successor`。同轮连续接替都留边，包括后续因完成、失败或取消而退出的中间 Run；禁止给终态 Task 接替。边的 `lost_run_id` 是历史列名，指直接前任。新尝试递增计数并继承期限、预算和固定配置。唯一前任、唯一后任和严格递增的尝试号排除分支、汇合和环。任务级取消优先，永不据此重新准入。
3. 每个 LOST Step 独立检查其最后 lease、epoch、已验证检查点、来源许可、剩余次数和效果盘点。安全恢复选择 `resume`，保存检查点引用；安全重跑选择 `retry`，保存可复核的起点和无重复效果依据。UNKNOWN、未归属回执、无效检查点或无法隔离的风险保持 LOST。到契约规定的核实期限，由独立核实者提交证据或升级 owner；截止仍无安全依据则按契约失败或取消本地工作，风险账和在途事实继续核实。
4. 在同一事务将证据写入不可变 `lost_lease_decision`，绑定原 lease 和经核实的 Run，Step → READY_TO_RESUME 或 RETRY_READY。已存在的决定按 lease 去重。同轮还存活的 ADMITTED、RUNNING、WAITING、CHECKPOINTED 均可登记决定。若第一继任者先终止，按连续继任链选当前可执行后代；若在作决定之后换代，领取时验证决定指定者到目标的完整链并重验安全证据、检查点和权限。没有合法后代且 Task 仍 ACTIVE 时 Supervisor 在同一守卫下接替最后一个终止 Run。取消中及终态 Run 均不可领取。

## 领取、并行等待和取消

`step.claim` 锁公司、Task 及 Step/Run，要求公司未停、Task ACTIVE、Run ADMITTED/RUNNING、Step READY/READY_TO_RESUME/RETRY_READY、依赖满足。先登记 epoch 精确等于 `step.epoch+1` 的租约，再在同一事务设置 Step.epoch 和 LEASED、办理新增资源/预算、写回执和事件。上个 lease 标记 lost 时，必须匹配该 lease 的恢复决定、模式与继任链，原 Run 的当前状态不能免除这项核验。过期、错误轮次、错误主体和旧代提交全部拒绝。

等待外部 Action 审批仅使该 Step WAITING，保存谓词、截止和游标。Run 仅在同轮没有 LEASED/RUNNING 或依赖已满足的可领取兄弟时停入 WAITING/CHECKPOINTED。唤醒在守卫下去重、验证唤醒事实、许可与预算：Run 已 RUNNING 时只领取该 Step；若 Run 停驻，先暂记 RUNNING 和新的 `resume_lease_id`，再登记匹配的新租约及资格。延迟约束在提交时校验。其他分支依赖刚满足同样可触发该协议。取消先提交为 CANCELLING 后，即使 Run 尚未收到通知也阻断 claim、authorize 和 handoff。反序则取消事务隔离已发资格并记录在途事实。

## 公司停止和解除

`scope.stop` 由有停止权的主体锁公司守卫，将 stopped 置真、stop_epoch 加一，立即阻断新业务。Supervisor 按该代盘点：未交接 attempt 关闭为 NOT_SENT，已标记未确证转 UNKNOWN，已接受的保留可查事实；撤销全公司有效租约，按上述路径隔离 Run 至 LOST。已在 CANCELLING 的 Run 完成本地取消；已终态的 Run 保持原终态。记录外部作业、未决费用、负责人、风险占用和核实截止。事实接收和只读核实保持可用。

`stop.release` 是创始人或持有显式公司恢复授权的控制主体使用的内部命令。输入公司、预期停止代、不可变盘点引用、理由和幂等键。先校验当前读取权限与历史回执，再锁守卫重读 stopped、代际和该代盘点签署；必须已隔离全部旧资格，所有在途风险已归属且保留预算。无法隔离的效果阻断解除。写盘点引用、stopped=false、stop_epoch 再加一、回执和 Outbox 同事务。并发第二次解除须重放原决定或报告版本冲突。恢复代际 `recovery_epoch` 专用于灾备隔离。解除后仍有权的 ACTIVE Task 走同轮接替；挂起任务先走相应 READY 路径。旧租约、旧批准消费、旧 attempt 及取消的 Task 均不复活。
