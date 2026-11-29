# Agent 与模型权重、最小必要智能

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 独立维度

AgentProfile 的 capability 是领域/工具/规划/代码/沟通等多维经验证画像；ModelProfile 包含推理、代码、多语言、长上下文、结构输出、工具、多模态、时延、成本和数据部署能力。trust 是历史可靠性与样本置信区间；authority 是明确许可集合；resource_priority 是调度偏好；affinity 是任务/上下文/协作匹配。六者独立，禁止将能力或 trust 分数映射为新增权限。

## 分类与候选

T0 确定性程序，T1 稳定抽取分类，T2 有限综合生成，T3 多步专业分析，T4 跨域规划/复杂研发，T5 高不确定复杂推理。等级是拟议标签，非固定阈值，也不表示 T5 自动获经营决策权。TaskAssessment 单列 complexity、risk、urgency、value、uncertainty、reversibility、classification_confidence、evidence_refs。低置信度先诊断/检索/小实验，执行新证据可提出渐进重分类；执行者不能自行抬预算。

ExecutionProfile 联合 Agent+Model+Skill+Context+Tool+Workflow。候选先硬过滤权限、预算、数据地域与敏感性、能力兼容、依赖和有效版本，再估计质量及 SLA。合格配置在最低成本的冻结容差内优先选择专业 fit 最高者。成本口径 expected_total_cost = execution+retrieval+verification+rework+delay+opportunity；有明确质量/SLA 下界，不一律从最弱模型开始。无候选返回 NO_FEASIBLE_PROFILE 并给硬过滤理由，不能暗中降质量。

## 智能预算与执行包

IntelligenceBudget 控制允许模型能力档、推理深度、上下文、检索轮次、并行候选、最大步骤和审核深度；与费用上限共同检查。高性能主体对复杂未知问题形成 ExecutionPackage：输入 Schema、规则、步骤、示例/反例、质量要求、异常触发器、停止条件、原始证据和版本。低成本 Worker 批量执行；规则验证、独立抽检及异常升级弥补 Worker 无法自察错误。执行包不是永久 Skill，长期复用须另经晋升。

## 升降级与控制

先诊断根因：信息不足检索/实验，工具失效修工具，权限不足申请，确证能力不足才升级模型/推理。已形成稳定执行规则可降级并保留抽检。人工模式固定策略；混合模式人类定硬边界、系统选候选；自动模式只在授权范围低风险探索。策略版本、解释候选与淘汰原因、hysteresis/cooldown、亲和性避免频繁迁移。记录选择当时的信息，不以后验成绩改写日志。

## 学习与经济

冷启动采用预置评测 profile 并承认不确定性；低风险探索设独立配额。能力漂移和模型兼容探测触发降信任/熔断/重评测。协作 affinity 依据组合任务表现更新，不因共同成功推断因果贡献。智能杠杆指高级判断转化为可复用生产能力；难度迁移指未知问题逐步规则化。边际智能价值是增加智能的预期合格价值变化减增量全成本，需实验估计。

## 工程交付与依赖

建议阶段：A；责任角色：认知策略维护者（尚未指派）；逻辑依赖：evaluation,model_gateway,scheduler。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M08：将高能力低 trust 身份与成熟低成本 Worker 比较；注入信息缺失，系统先检索；高权重不能绕过地域与批准。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 首版安全路由与执行包门禁（SR-07）

M1采用固定候选表和冻结离线评测结果作为静态画像，不启在线自动权重学习；分类不确定或样本不足直接诊断/升级。ExecutionPackage 在批量分发前由独立验证器以正常、边界、反例和异常升级样本验证，并固定hash。执行期抽检预算先预留，连续异常触发停止整批和版本隔离，不能只依赖Worker自报。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [WEIGHT_POLICY.md](../specifications/WEIGHT_POLICY.md)
- [HIERARCHICAL_BUDGET.md](../specifications/HIERARCHICAL_BUDGET.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/WEIGHT_SCORING_ALGORITHM.md) 细化为准，禁止执行者自行解释冲突。
