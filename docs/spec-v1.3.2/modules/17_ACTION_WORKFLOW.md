# Action Ledger、幂等与 Saga

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 状态与提交权

Action: PROPOSED→PREPARED→AUTHORIZED→DISPATCH_INTENT→DISPATCHED→SUCCEEDED/FAILED/UNKNOWN；UNKNOWN 经核实变为 SUCCEEDED/FAILED 或 MANUAL_REVIEW。补偿是新 Action，关联 compensates_action_id，其结果可为 COMPENSATED/COMPENSATION_FAILED 的聚合视图。每动作保存业务意图、参数 hash、外部幂等键、许可和预算引用、epoch、外部句柄、回执、核实证据。

Read/Prepare/Execute/Validate/Commit/Publish/Revoke 是不同能力；Prepare 可创建候选，Commit 绑定唯一提交者，Publish 涉及外部公开面需额外许可。审批与精确 hash、目标、动作、额度、次数、时限绑定；准备后参数变更使批准失效。

## 幂等和 UNKNOWN

幂等域为 company+capability+business_intent_id，不随网络重试或 Run 改变；同键异参返回冲突。外部支持幂等则传同键；不支持时串行提交和状态查询只能降低风险，不能保证 exactly-once。超时不等于失败，先查询外部真实状态；无查询能力则人工核实，禁止自动再次发布/付款。

## Saga

Workflow 保存 steps/deps/retry/compensation/commit_barrier。部分成功从失败位置恢复，可逆操作按已授补偿权限逆序执行；补偿同样要预算和审计。不可逆或补偿失败形成事故和升级，不把数据库回滚等同撤销已发布内容。代码回滚不等于数据迁移回滚，更不等于外部事实回滚。

## 工程交付与依赖

建议阶段：A；责任角色：副作用控制维护者（尚未指派）；逻辑依赖：kernel,mcp_gateway。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M17：外部实际发布成功但断开回执：进入 UNKNOWN，查询后成功且外部计数为一；无查询则 MANUAL_REVIEW。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 派发中间态与核实盘点

`DISPATCH_INTENT` 表示已取得派发资格，`DISPATCHED` 表示提供方接受已有确证。发送标记属于 DispatchAttempt：`handoff_at` 为空且发送资格未取得时可取消，或经当前授权继续原 attempt。标记后出现不确定性时转 `UNKNOWN` 并核实，禁止再次发送该 attempt。停止和恢复覆盖 `DISPATCH_INTENT`、`DISPATCHED`、`UNKNOWN` 与 `MANUAL_REVIEW`。详见 [派发尝试协议](../engineering/DISPATCH_ATTEMPT_PROTOCOL.md)。

Step准入的预算/联合资源预留是较早独立事务；Action派发资格事务再次检查 current grant/policy/goal/plan、lease/stop、hash和reservation，原子消耗批准次数/登记派发意图，二者不得描述为跨网络的一次原子事务。

重复commit以(company_id,action_id,dispatch_attempt_id)查询原提交资格，返回同一状态/句柄，不再次消费批准次数或重复派发；参数hash不同返回DATA_CONFLICT，UNKNOWN不能用新attempt或新幂等键掩盖。提供者幂等有效窗口已过且远端未核实时，保持人工核实。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](../specifications/STATE_MACHINE.md)
- [THREAT_MODEL.md](../specifications/THREAT_MODEL.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/DISPATCH_ATTEMPT_PROTOCOL.md) 细化为准，禁止执行者自行解释冲突。

交接前关闭为 NOT_SENT 或独立证据证明 NO_EFFECT 时，全部尝试均已排除效果的 DISPATCH_INTENT 可在原键转 RETRY_READY。新 attempt 再次消费适用授权并核对最新事实。幂等窗口内的 UNKNOWN 只按协议明确的 SUPERSEDED 路径处理，保留旧尝试及风险。
