# 确定性内核与不变量

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 可信边界

内核只裁决身份与有效权限、权威状态、任务执行资格、资源额度、可靠事件、副作用提交、审计和停止。目标分解、模型判断、检索排序不进入内核。控制面的组织、调度和监督调用内核；它们不能直接改余额、授予权限或跳过 Action Ledger。

## 原子准入

一次准入事务读取 task/goal/plan/policy 版本与停止代际，验证依赖及有效 grant，原子预留预算和联合资源，再以 CAS 更新 Step READY / READY_TO_RESUME / RETRY_READY→LEASED 并写 Outbox。租约使用服务端时间 expires_at；epoch 单调递增。只有最新 epoch 可更新权威结果。外部提供者不支持 fencing 时，通过唯一提交网关阻挡旧提交；已经离开网关的动作仍须核实，不宣称租约能撤销远端事实。

## 不变量

同一逻辑提交只有一个有效资格；所有预算占用有唯一 reservation；可用额度不得为负；任何副作用有动作账本与许可引用；同一幂等键参数哈希不可变化；任务完成必须引用验收；停止/撤权优先于新派发；资产引用带版本且检索不能更改权威状态；company_id 全链一致；迁移不能隐式修改历史批准。

## 事务与恢复

状态写入、预算变动、Outbox 在同一权威事务。消费者用 (consumer_id,event_id) 唯一键去重。审计写入失败时禁止新外部写入，可继续有限只读诊断。外部网络调用不持有数据库长事务；先持久化意图，再调用，结果回写或 UNKNOWN。Supervisor 恢复必须先核对未决动作和费用。


## 工程交付与依赖

建议阶段：A；责任角色：内核维护者（尚未指派）；逻辑依赖：security,economics。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M02：并发争抢最后额度与旧 epoch 复活；在每个事务边界崩溃，核对唯一资格、账本平衡和 Outbox 无缺失。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 停止、撤权与派发的权威顺序（SR-02）

M1 使用公司守卫串行化 `action.commit`、出口交接、停止和撤权。Step 准入已单独完成预算预留；CommitGate 在派发资格事务中复查当前目标/计划版本、租约、完整 Grant 链、审批和已有预留，原子消费一次批准并写 `DISPATCH_INTENT`、命令回执、审计与 Outbox。重复命令复用原资格；唯一出口在同一守卫域复查资格后原子登记交接标记。具体规则见 [派发尝试协议](../engineering/DISPATCH_ATTEMPT_PROTOCOL.md)。

网络交接之后没有通用分布式原子撤销：已经登记且可能发出的动作纳入在途清单，即使stop晚到也先核实；绝不声称停止能阻止远端已接受的效果。进程崩溃导致是否已发未知时进入UNKNOWN。外部不支持fencing的场合禁止绕开唯一网关直连，租约本身不是远端撤销机制。

新授权按 [资金线与账户规则](../engineering/BUDGET_ACCOUNTING_SPEC.md) 计算，净余量扣除已入账实际、未释放承诺和子账户额度。超额实际单列并全额入账，兄弟资金线的占用继续保留。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](../specifications/STATE_MACHINE.md)
- [HIERARCHICAL_BUDGET.md](../specifications/HIERARCHICAL_BUDGET.md)
- [CORE_DATA_MODEL.md](../specifications/CORE_DATA_MODEL.md)
- [THREAT_MODEL.md](../specifications/THREAT_MODEL.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/CROSS_ENTITY_INVARIANTS.yaml) 细化为准，禁止执行者自行解释冲突。
