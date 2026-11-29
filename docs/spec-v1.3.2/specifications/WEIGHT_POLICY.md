# 加权智能分配与 Execution Profile 规范

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 画像和配置
| 对象 | 核心字段 |
|---|---|
| AgentCapabilityProfile | identity/manifest_ref, domain, capability_vector, reliability_interval, evidence_refs, n, evaluated_at |
| ModelCapabilityProfile | model/provider/version, modalities, tool/structured_output/context capabilities, task_family_scores, region/data_policy, price_ref, latency, probe_status |
| TaskAssessment | task_ref, complexity T0..T5, risk, urgency, value, uncertainty, reversibility, confidence, evidence_refs |
| WeightPolicy | scope, version, mode manual/hybrid/auto, allowed profiles, thresholds, fixed_weights, bounds, exploration_cap, cooldown, approval_ref |
| ExecutionProfile | manifest+model+skill+context+tool+workflow refs, resource request, quality/SLA bounds, cost estimate, evidence/confidence |
| SchedulingDecision | task/step, policy_version, candidate_ids, rejection_reasons, selected_profile, estimated_quality/cost/latency, tie_break, evidence_refs, time |

能力、trust、authority、resource_priority 与 affinity 互不等价。权重不授予权限。T0 确定性程序，T1 提取分类，T2 常规内容，T3 专业工作，T4 复杂规划，T5 高不确定认知；风险独立，简单付款也须严格授权。模型档不是厂商品牌或价格排名；画像需要业务评测。任务复杂度可按新证据改判，不能自动增加预算。

## 2. 调度算法（M1 可实现的首版）
```
assessment = classify(step)
candidates = compatible_profiles(step) UNION verified_deterministic_candidates(step)
eligible = hard_filter(candidates, assessment, current_policy, budget, deadline)
qualified = require_independent_quality_and_fit_threshold(eligible, fixed_policy_version)
economical = within_frozen_cost_band_of_cheapest(qualified)
ranked = sort_by_fit_then_cost_then_quality_margin_then_id(economical)
atomically_claim_or_recompute(ranked)
```
fit_min 为硬门槛。无同类证据先做有界离线验证；新工具须满足独立样本数和质量下界两道门。分量、成本容差、排序及 T0 取值见[静态评分契约](../engineering/WEIGHT_SCORING_ALGORITHM.md)。
M1 用预先评测的少量 profile 和确定性静态规则。T5 不必须先尝试低端模型。期望全成本 = 推理+检索+工具+验证+失败/返工+延迟+机会成本；评估不确定时保守处理而非虚构精确数字。成本/质量/时延估计采用相同业务口径，评分函数与版本记录，权重仅用于候选排名（非硬限制的加权抵消）。独立风险等级决定验收与审批；不可逆副作用不由 model router 决定。Scheduler 处理排队、资源和优先级，Router 选择认知配置，Kernel 裁决准入。

## 3. 模型/步骤动态调整
高级 Agent 负责复杂判断，提交可验证 Execution Package（输入/输出、规则、示例与反例、证据、异常、验收、版本及范围）；普通 Worker 按包执行，确定性验证加随机抽检，异常才升级。包不得改变许可；长期复用经 Skill 晋升。升级先诊断信息、知识、工具、权限、能力、上下文或资源问题。模型更换以结构化 checkpoint 迁移，不依赖隐藏状态；在同一预算内重新 claim。任务粒度以交接损失和端到端质量评估，禁止把简单动作全部分成 Agent 对话。

## 4. 反馈与稳定性
自动模式仅在创始人授权的低风险范围内试验；人工模式也受质量、安全与预算守卫。记录选择概率（若探索）和所有候选，区分已观察质量、未知质量、延迟经营反馈、业务结果及样本覆盖。M1 使用冻结的 Wilson 下界与最少独立样本数，阈值按领域验证；不得用三次成功覆盖千次稳定历史。新版本或分布漂移先降置信度、提高抽检、重新评测。评价者、holdout 与被评测配置分权。冷却、最小改善门槛、上下文亲和性、版本固定减少震荡。团队 affinity 只记录实际合作；贡献参与不等于因果收益。探索预算限额与应急储备独立。

## 5. 审核、预算与经济
质量预算不等于把子步骤通过率机械相乘；最终验证回到根契约及原始证据。低风险批量用规则+分层随机抽样，外部高风险操作使用独立授权。批处理只合并目的、数据、模型、版本及 SLA 兼容的任务，独立结果及费用。智能投资回报计算以合格产出、研发、维护、返工、人工、风险和实际业务量为基础。高性能模型创造可复用能力，不以调用次数考核；可评估难度迁移和转岗。具体分数、审核比例及配额待实测。

## 6. 经营决策的参考权重
决策意见权重是按领域的证据参考程度，不是授权或机械多数票；财务硬约束、治理否决独立，重大决策由有权主体批准。详见 [经营决策与组织](../modules/33_ORGANIZATION_OPERATIONS.md)。

## 7. 验收
WGT-001..012 原语义见需求表；在同一任务集比较全高性能、固定路由、加权路由，预先固定质量非劣界、延迟和风险限制；记录每种策略全成本、复核覆盖、失败和未知结果。测试权重100但无许可、T0高风险操作、无合格候选、低成本返工反而昂贵、模型版本漂移、根预算耗尽、相同任务多次交接丢证据。
