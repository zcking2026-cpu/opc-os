# 分层记忆、信念与来源反向影响

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 数据与生命周期

MemoryEntry(type,claim,source_refs,evidence_grade,valid_time,recorded_time,scope,owner,version,status,conflicts_with) 区分工作、情景、语义、程序、关系记忆。预算、授权、任务与客户当前履约状态来自业务权威表，不能由“记得曾批准”代替。

候选→独立验证→晋升→使用→冲突修正→失效/归档/删除。证据等级按场景制定：财务以结算事实为准，市场假设需要真实验证，技术能力需官方和探测；引用数量不能代替可靠性。冲突保留双方来源和时间，决策解释为何采用哪一版本。

## 运营经验记录（第一版最小部分）

运营经验 ExperienceEntry 是 MemoryEntry 的一种，第一版只实现以下最小字段：

| 字段 | 内容 |
|---|---|
| claim | 经验结论，如“中午发布阅读量更高” |
| scope | 适用范围：业务、账号、内容类型、平台 |
| evidence_refs | 支持该结论的数据引用、样本数和对比基线 |
| status | 待观察 / 已成立 / 已撤回 |
| established_at / reason | 成立时间与依据（满足创始人设定的阈值） |
| revoked_at / reason | 撤回时间与原因（效果变差的数据） |
| usage_refs | 每次被任务使用的记录，用于从交付反查 |
| threshold_version | 判定时所用阈值的版本 |

状态与英文标识对应：待观察 = OBSERVING，已成立 = ESTABLISHED，已撤回 = REVOKED。上文 MemoryEntry 的通用生命周期（候选→…→删除）不适用于运营经验：运营经验只有这三个状态，不能删除。若平台条款或个人信息法规要求删除其中的原始数据，只删除或脱敏被引用的原始数据，经验记录保留结论、状态与“证据已依法删除”的标记；这一处置须创始人批准并留审计。该冲突的具体处理登记为未决项 Q-17。

规则：证据不足时只能是“待观察”；“已成立”的经验后续效果变差时转为“已撤回”，并通知创始人；任何状态的经验记录都不能被删除（第 4 级），撤回只改状态并保留历史。

## 信念类型

Fact 是被合适证据支持的陈述；Observation 是观察记录；Hypothesis 是待检验解释；Belief 是当前判断；Prediction 有期限、概率/区间与结果；Decision 保存当时选择；Policy 只有合法授权才可生效。禁止候选内容自动晋升 Policy。预测登记后不能回改概率来美化校准；到期比较结果，报告样本和校准误差。

## 反向失效

SourceDependency 记录 claim→source 与 artifact→claim。撤回来源生成 impact event，使衍生摘要、索引、cache、Execution Package 和在途任务标为 needs_revalidation；高风险在途提交阻塞，其余提示并受策略控制。删除涉及保留义务时保留允许的最小 tombstone 和审计理由，不能用归档冒充物理删除。失败库区分已证根因和推测根因。

## 工程交付与依赖

建议阶段：A（运营经验最小存储）/ B（其余）；责任角色：知识治理者（尚未指派）；逻辑依赖：artifact,security。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M12：证据不足的经验只能为待观察；已撤回经验保留历史且不被后续任务使用；撤回核心来源后列出全部下游对象，旧缓存不可命中；Observation 不能因多次引用成为 Fact 或授权。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [COGNITIVE_CONTRACT.md](../specifications/COGNITIVE_CONTRACT.md)
