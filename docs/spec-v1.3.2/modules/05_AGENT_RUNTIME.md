# Agent 身份、AEE、Harness 与 Supervisor

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 对象解耦

Role 定义职责；Identity 是认证主体；ConfigManifest 是不可变配置；Instance 是配置的一次实例化；Run/Step/Action 是任务执行轨迹。一个身份可更换配置但旧 Run 固定版本；实例销毁不删除企业资产。持久型承接长期连续性，无状态型按契约重建，临时型有 TTL 和受限授权；它们共享治理约束。

## AEE 十个逻辑空间

identity 保存主体和归属；context 保存工作集；memory 保存授权引用；workspace 保存临时文件和分支；capability 保存可用能力；communication 保存 mailbox/blackboard 范围；resource 保存额度句柄；state 保存 checkpoint；credential 保存短期凭证引用；network 保存 egress 策略。空间是隔离契约，不意味着每 Agent 部署十套服务。

## Harness 与监督

Harness 循环 observe/context→plan→policy/budget→act→observe→checkpoint/evaluate→wait/escalate/stop。每一步记录可外显的目标、输入输出、证据和行动理由摘要，不依赖隐藏思维。指令集 RETRIEVE/LOAD_SKILL/DISCOVER/CALL/PLAN/DELEGATE/SPAWN/ESCALATE/REQUEST/WAIT/CHECKPOINT/VERIFY/PROPOSE/COMMIT/ABORT/COMPLETE；每项先检查当前 Step 的允许操作及政策，SPAWN 只能申请已有派生许可，COMPLETE 只是提交验收候选。

Supervisor 使用确定性超时、心跳、租约、步骤/重试/无进展阈值监督；模型可提供诊断建议，不能取代资格裁决。异常先分信息不足、能力不足、工具错误和权限问题，再决定检索、实验、换模型或上报。恢复失联实例前先回收旧资格并核实 Action。

## Checkpoint 与调试

Checkpoint 保存契约/配置/策略版本、完成步骤、证据与产物引用、未决动作句柄、依赖、预算账本游标、mailbox 游标和下一步，不保存不可移植模型隐状态。恢复后重新校验租约、授权、有效目标和外部状态。Debugger 可在行动前或检查点断点；回放使用工具替身且无生产凭证。

## 工程交付与依赖

建议阶段：A；责任角色：运行时维护者（尚未指派）；逻辑依赖：kernel,task,context。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M05：在外部动作成功、checkpoint 未保存时崩溃；恢复先对账。迁移模型只加载结构化状态，并重新验证权限。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 操作守卫（SR-01）

交接称17项，已列 RETRIEVE/LOAD_SKILL/DISCOVER/CALL/PLAN/DELEGATE/SPAWN/ESCALATE/REQUEST/WAIT/CHECKPOINT/VERIFY/PROPOSE/COMMIT/ABORT/COMPLETE 共16项；第17项待来源核对。以下为每项最小执行契约，均在有效lease/goal/plan下操作，WAIT/ABORT的清理例外也受审计。

| 操作 | 输入→输出 | 主要拒绝/异常 |
|---|---|---|
| RETRIEVE | query/purpose→证据引用 | ACL/时效先过滤，缺证返回明确缺口 |
| LOAD_SKILL | 固定skill_ref→已校验能力上下文 | 过期/不兼容/越权不加载可执行部分 |
| DISCOVER | 需求Schema→授权候选 | 未获许可的能力不泄漏详情 |
| CALL | action_intent/params→结果句柄 | 副作用必须走网关账本，超时UNKNOWN |
| PLAN | 根契约/证据→候选Plan版本 | 无权改根验收，旧计划显式失效 |
| DELEGATE | 子契约/限额→子任务引用 | 不能扩大委派权限与预算 |
| SPAWN | 已批准Blueprint/Manifest→实例 | 无派生额度或HR流程拒绝 |
| ESCALATE | 原因/证据/返回地址→升级单 | 无上级则明确BLOCKED |
| REQUEST | 服务契约→服务任务引用 | 遵守共同上级路由与返回范围 |
| WAIT | reason/wake/deadline→持久wait_id | 不允许无截止/无唤醒的无限占用 |
| CHECKPOINT | 结构化版本/游标/未决→hash引用 | Schema/完整性失败不替换最后有效快照 |
| VERIFY | 根验收/产物hash→独立报告请求 | 自评不替代有权验收 |
| PROPOSE | 候选变更/基线→提案 | 不直接授予生效权 |
| COMMIT | 不可变action/approval→提交意图 | 当前stop/撤权/epoch/次数原子守卫 |
| ABORT | scope/reason→取消/未决清单 | 不伪称外部动作已撤销 |
| COMPLETE | 产物+证据→VERIFYING | 最终Task完成由验收权主体裁决 |


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](../specifications/STATE_MACHINE.md)
- [COGNITIVE_CONTRACT.md](../specifications/COGNITIVE_CONTRACT.md)

Supervisor 同轮接替沿用原 Step，不触发根验收返工；[恢复命令](../engineering/LEASE_RECOVERY.md) 区分失租隔离、独立核实、继任 Run 与重新领取。
