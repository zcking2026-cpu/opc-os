# 创始人控制台与实时干预

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 视图

主视图呈现目标/验收、关键路径和阻塞、责任人、费用预留/实际/未结算、审批、产物、能力版本、异常和客户承诺。九层仅作覆盖视图：治理、组织目标、任务协作、运行环境、智能调度、认知知识、执行能力、进化资产、经营基础设施；此映射是本次整理建议，不宣称恢复历史九层确切命名，不据此切分服务。

## 干预命令

inspect 是经认证及当前 scope 过滤的只读查询，不生成业务变更事件；敏感读取记访问审计。pause/redirect/reprioritize/reassign/budget/context/revoke/fork/abort 属变更，均需要认证、scope、expected_version、reason，返回 change_event。pause 在安全点暂停，不能悄悄取消外部动作；redirect 按 [计划修订协议](../engineering/P1_PROTOCOLS.md) 切换目标/Plan 版本，使受影响的旧 Task 按状态机进入 STALE，相关可取消 Step 进入 CANCELLING，阻断旧资格提交；已交接的 Action 由 Reconciler 核实。reassign 仅更换 Step 执行主体，先隔离旧租约，经安全恢复与正常 claim 签发更高 epoch 的新租约；若无法安全恢复则等待核实。Task 的 accountable_owner 保留，变更最终负责人须另走 TRANSFER/Handover；context 注入有来源与安全层级；fork 不继承批准；budget 更改只影响新准入，真实已发生费用仍对账。

审批界面展示具体动作、目标、hash、费用、次数、期限、可逆性和证据；变更摘要突出风险和未决。不要求创始人阅读所有聊天，attention router 聚合同因异常并保留逐项追溯。

## 每周汇总

系统每周给创始人一份汇总，包括：

- 本周第 1 级改动清单：改了什么、依据什么数据、效果怎样；
- 第 2 级试验的结果与对比，以及待创始人同意推广的项；
- 待审批的第 3 级提案；
- 经验的新成立、撤回及原因；
- 创始人本周实际花费的分钟数与每周上限的对比；连续超过上限时附系统的简化建议。

创始人在审批和审阅上花的时间由控制台计时统计，统计方法在 M0 登记，见 [M33](33_ORGANIZATION_OPERATIONS.md)。

## 工程交付与依赖

建议阶段：A（每周汇总与时间统计）/ B（其余）；责任角色：创始人体验维护者（尚未指派）；逻辑依赖：task,security,observability。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M27：控制台基于旧版本干预返回 DATA_CONFLICT；fork 不复用旧提交资格；停止视图显示在途未知动作。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [33_ORGANIZATION_OPERATIONS.md](../modules/33_ORGANIZATION_OPERATIONS.md)
