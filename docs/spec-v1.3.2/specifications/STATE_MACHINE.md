# 权威状态机与执行事务

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 统一语义
Task 是业务契约，Run 是一次执行尝试，Step 是可调度单元，Action 是外部副作用意图。每个实体有独立状态、版本、owner。状态变更只由可信命令服务通过 compare-and-swap（CAS）发生；模型只能提出命令。所有状态写入、必要账本与 Outbox 同事务；网络请求永远在事务外。`STATE_MACHINE.yaml` 定义首版核心状态转换的机器可读候选；它不是已经运行的工作流。未列转换默认拒绝。合法转换仍需满足当前权限、版本及相关资源约束。业务终态不可被迟到事件覆盖；Action 核实仍可独立完成。

## 2. 各状态的责任
| 对象 | 谁可改变 | 终态及边界 |
|---|---|---|
| Task | Task Engine / 有授权的验收者 | COMPLETED、FAILED、CANCELLED；STALE 是失效待处置，不是成功 |
| Run | Runtime Supervisor | SUCCEEDED、FAILED、CANCELLED、LOST；LOST 的 Run 不复活，创建恢复 Run |
| Step | Scheduler/Runtime/Verifier | SUCCEEDED、FAILED、CANCELLED；LOST 待核实，恢复时换 epoch |
| Action | CommitGate/Dispatcher/Reconciler | SUCCEEDED、FAILED、CANCELLED；MANUAL_REVIEW 非已解决 |
| Approval | Policy service | EXHAUSTED、REVOKED、EXPIRED、REJECTED；消耗次数与派发意图同事务 |
| DispatchAttempt | CommitGate/Dispatcher/Reconciler | NOT_SENT、NO_EFFECT、EFFECT_CONFIRMED、SUPERSEDED；标记一次后不能重新取得发送资格 |
| Reservation | Ledger | RELEASED、SETTLED；风险未清不得释放；更正作为新账目 |
| Capability version | Registry | RETIRED、REJECTED；QUARANTINED 禁止新执行；历史引用保留 |

## 3. Step 准入及等待
1. 读取权威 Task/Goal/Plan/Manifest、dependencies、current policy、stop epochs；仅 READY、READY_TO_RESUME、RETRY_READY 可被 claim。
2. 按统一锁序联合验证资源、root envelope、组织配额及当前 Step version；全部可用才创建 lease，epoch 递增，记录过期时间，写 Outbox。失败不留部分资源。
3. Worker 以 (company,step,epoch,run) 心跳和更新；同代已过期也拒绝提交。失租标 LOST，取消或核实外部作业，必要时旧 Run 终止并建立新 Run，逻辑 Step 保持原标识且下一次 claim 绑定新 Run。可证明无副作用或已核实后才进入 READY_TO_RESUME/RETRY_READY。
4. WAITING 注册 wake predicate 和事件游标，与权威事件/Inbox 检查避免丢唤醒；释放推理槽，不释放仍实际使用的外部资源。一次事件/超时只能唤醒一次。重新领取前重检权限与预算。VERIFYING 不持执行槽，独立验证由独立的验收 Step/服务运行，验证结果带证据及目标版本；验收失败只能有限返工或终止。
5. 取消/STALE 先阻断新动作，再通知所有活动 Run/Step；共享依赖仍有合法消费者则只取消订阅。迟到结果归档为诊断，不计作新目标结果。Task 最终取消不掩盖未决 Action；派生视图提示未决风险。需要重新执行时创建新任务/契约，不改变历史终态。

## 4. 外部动作的提交线性化
Prepare 创建 action_id 和稳定业务意图键，固定规范化参数 hash 与能力版本。Step 准入事务先预留预算；独立的 CommitGate 事务复查当前目标/计划、完整 Grant 链、租约、停机代际与已有预算，原子消耗一次批准资格并写 `DISPATCH_INTENT`、attempt、回执、审计和 Outbox。唯一出口在同一守卫域复查资格并持久化 `HANDOFF_MARKED` 后才可发送。停止先提交则禁止标记；标记先提交且发送或效果不明则纳入 `UNKNOWN` 核实。详见 [派发尝试协议](../engineering/DISPATCH_ATTEMPT_PROTOCOL.md)。

只有证明未执行，或提供方明确支持且同一幂等键仍在有效窗口，才可依据有效授权恢复派发；UNKNOWN 不直接重新执行，先核实。外部成功回执由 Reconciler 验证并记事实，哪怕原 lease 失效也允许记录事实，但不授予原执行者提交权。补偿必须是新 Action，有独立授权、预算、验收。安全停止应阻新业务动作，保留只读核实和明确预授权的补偿范围；不宣称能撤销在途行为。

单次批准耗尽后仍可由 Policy service 在公司守卫内登记独立撤销事实。`EXHAUSTED` 和原消费保留，未交接 attempt 因撤销失去发送资格。`RETRY_READY → SUCCEEDED` 仅由独立 Reconciler 凭可唯一归属的最终完整回执推动；重试创建及交接均在公司守卫内重查最新事实。

## 5. 关键验收序列
| 用例 | 注入故障 | 必须满足 |
|---|---|---|
| SM-01 | 两 worker 同时 claim | 一条有效 lease；第二个无预留 |
| SM-02 | 唤醒先于 wait 注册 | 不丢唤醒；只生效一次 |
| SM-03 | lease 到期后旧 worker 回写 | 拒绝业务提交；保留外部核实证据 |
| SM-04 | 外部写成功但回执丢失 | UNKNOWN 后核实，不重复发送 |
| SM-05 | 停止与提交竞争 | 以权威序列确定新意图；在途标记可盘点 |
| SM-06 | 目标失效、共享订阅取消 | 不复活旧目标；其他消费者继续 |
| SM-07 | 验收人角色被撤销 | 不完成；等待授权新验收 |
| SM-08 | 重复结算、迟到事件、旧备份恢复 | 唯一事实入账；旧资格不得生效 |

M0 需用状态序列生成器和并发原型测试核心转换，不允许仅人工阅读通过。高级实体状态在对应模块进一步细化；表内边界为建议，待 ADR 批准。


## v1.2 工程契约
本节上文为逻辑概述；涉及 M0/M1 的细化以 [新工程契约](../engineering/DISPATCH_ATTEMPT_PROTOCOL.md) 为准。未覆盖部分保留，冲突登记后再实施。


## v1.2 Action/Attempt 状态修订
Action 增加 RETRY_READY；DispatchAttempt 为第8类状态机。仅新业务使用 current_policy 守卫，核实事实使用独立 Reconciler 权限；补偿另作新Action。`STATE_MACHINE.yaml` schema_version=2；历史 v1.1 状态不能直接复活，新旧状态映射需迁移测试。跨实体约束见 [CROSS_ENTITY_INVARIANTS.yaml](../engineering/CROSS_ENTITY_INVARIANTS.yaml)。

Task 从 VERIFYING 返工到 READY 的守卫要求有权验收者的当前拒绝记录，并以同事务登记有上限的新轮；Step 失租继续使用原逻辑标识，根返工另建新轮的同名 Step。参见 [R1](../engineering/REWORK_SHARING_HOLDOUT.md)。

普通失租不要求 Task 回到 READY。Supervisor 按 [同轮接替协议](../engineering/LEASE_RECOVERY.md) 先隔离并核实旧 Run，再在 ACTIVE Task 下登记继任 Run 与 Step 的恢复边；仅正常 claim 取得更高 epoch。

Run 的 `new_step_lease` 守卫是同事务后置条件：合法唤醒先暂记 RUNNING，提交前须核对本次新 lease；取消已提交的 Run 无法因旧恢复回执获得租约。详见 [领取事务](../engineering/LEASE_RECOVERY.md)。

## 同轮执行验收

- B1/B2：第 0 轮分别经 BLOCKED 解阻和 WAITING_APPROVAL 扩围回 READY；再准入仅增加一次尝试，保留原 Step 身份，扩围新增范围版 1，返工行数为零。重放和并发重复申请只返回原决定。
- B3/R2/R3：WAITING 与 VERIFYING 分别失租；无逐租约证据时即使原 Run 健康也不得 claim。第一继任者停驻期间可补决定；已终止时经同轮连续链登记或兑现决定。epoch 跳号、模式不符、未登记的同轮 Run 均拒绝。
- R1/R4：NOT_SENT 与 NO_EFFECT 支持同意图重新批准；有未决尝试时拒绝。尝试回退、修改 stop_epoch、重复交接、终态 Run 复活全部回滚。
- R5/R6/R7：取消先于 claim 或 handoff 时资源和事件无增量；反序则盘点已发资格。stop 后先试未完成盘点的 release，再签署盘点解除；只允许新代准入。一个等待 Step 和一个独立 READY 兄弟并存时 Run 保持 RUNNING，兄弟可以领取。

Run 和 DispatchAttempt 的 SQL 转换对逐项比对 YAML。应用层还须在每次转换时检查 YAML 对应守卫。PostgreSQL 验收输入见 [并发恢复夹具](../engineering/tests/lost_run_race.py) 和 [边界事务夹具](../engineering/tests/execution_boundaries.sql)。
