> 本合订本为 v1.2 快照，未同步 v1.3 修订，以分拆文件为准。

# OPC OS v1.2.0-draft 完整阅读版

候选工程设计，非生产就绪；分模块原件及机器可读契约以 ZIP 为准。

## 目录

1. MASTER_DESIGN.md
2. modules/01_CONSTITUTION.md
3. modules/02_KERNEL.md
4. modules/03_ORGANIZATION.md
5. modules/04_TASK_PROTOCOL.md
6. modules/05_AGENT_RUNTIME.md
7. modules/06_HR_COMPILER.md
8. modules/07_SCHEDULER.md
9. modules/08_WEIGHTED_INTELLIGENCE.md
10. modules/09_INTELLIGENCE_RESOURCES.md
11. modules/10_MODEL_GATEWAY.md
12. modules/11_CONTEXT.md
13. modules/12_MEMORY.md
14. modules/13_HYBRID_RAG.md
15. modules/14_EXECUTION_RAG.md
16. modules/15_MCP_GATEWAY.md
17. modules/16_RUNTIME_ADAPTERS.md
18. modules/17_ACTION_WORKFLOW.md
19. modules/18_SKILL_CAPABILITY.md
20. modules/19_ARTIFACTS.md
21. modules/20_EVOLUTION.md
22. modules/21_ECONOMICS.md
23. modules/22_BUSINESS.md
24. modules/23_SECURITY.md
25. modules/24_RELIABILITY.md
26. modules/25_EVALUATION.md
27. modules/26_REPLAY.md
28. modules/27_FOUNDER_CONSOLE.md
29. modules/28_OBSERVABILITY.md
30. modules/29_DATA_API.md
31. modules/30_PLUGINS_BOOTSTRAP.md
32. modules/31_DEPLOYMENT.md
33. modules/32_MVP.md
34. modules/33_ORGANIZATION_OPERATIONS.md
35. modules/34_EVOLUTION_SUPPLY_CHAIN.md
36. engineering/API_SCOPE.md
37. engineering/BUDGET_ACCOUNTING_SPEC.md
38. engineering/DEPENDENCY_REVIEW.md
39. engineering/DISPATCH_ATTEMPT_PROTOCOL.md
40. engineering/GATE_TESTS.md
41. engineering/P1_PROTOCOLS.md
42. engineering/README.md
43. engineering/TRANSACTIONS.md
44. engineering/WEIGHT_SCORING_ALGORITHM.md
45. specifications/ACCEPTANCE_MATRIX.md
46. specifications/API_SPECIFICATION.md
47. specifications/COGNITIVE_CONTRACT.md
48. specifications/CORE_DATA_MODEL.md
49. specifications/DATA_CONTRACTS.md
50. specifications/ERROR_CODES.md
51. specifications/EVENT_PROTOCOL.md
52. specifications/HIERARCHICAL_BUDGET.md
53. specifications/REQUIREMENTS_REGISTRY.md
54. specifications/STATE_MACHINE.md
55. specifications/SYSTEM_INVARIANTS.md
56. specifications/THREAT_MODEL.md
57. specifications/TRACEABILITY_MATRIX.md
58. specifications/WEIGHT_POLICY.md
59. architecture/ARCHITECTURE_DECISIONS.md
60. architecture/ARCHITECTURE_GAPS.md
61. architecture/DEPENDENCY_MATRIX.md
62. architecture/OPEN_QUESTIONS.md
63. architecture/RISK_REGISTER.md
64. architecture/WGT_ID_MIGRATION.md
65. architecture/adr/0001.md
66. architecture/adr/0002.md
67. architecture/adr/0003.md
68. architecture/adr/0004.md
69. architecture/adr/0005.md
70. architecture/adr/0006.md
71. architecture/adr/0007.md
72. architecture/adr/0008.md
73. architecture/adr/0009.md
74. architecture/adr/0010.md
75. architecture/adr/0011.md
76. architecture/adr/0012.md
77. architecture/adr/0013.md
78. architecture/adr/0014.md
79. architecture/adr/0015.md
80. architecture/adr/0016.md
81. planning/CHANGELOG.md
82. planning/GLOSSARY.md
83. planning/MVP_SPECIFICATION.md
84. planning/ROADMAP.md
85. planning/TEST_STRATEGY.md
86. DOCUMENT_VERIFICATION.md
87. SOURCE_LEDGER.md
88. REVISION_NOTES.md
89. specifications/DATA_RELEASE_PROTOCOL.md
90. engineering/FACT_INGESTION_PROTOCOL.md
91. engineering/BILL_ALLOCATION_PROTOCOL.md
92. SYSTEM_REVIEW.md
93. engineering/ORG_CONTROL_CASES.md
94. engineering/TASK_ADMISSION_AND_ACCEPTANCE.md
95. engineering/READ_AND_RECOVER.md
96. engineering/MVP_EVIDENCE_CHAIN.md
97. engineering/REWORK_SHARING_HOLDOUT.md
98. engineering/SCOPE_AND_SERVICE_ADMISSION.md
99. engineering/LEASE_RECOVERY.md

<!-- MASTER_DESIGN.md -->

# OPC OS — 自进化一人公司操作系统：总体设计书

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

> **Human-Controlled · MCP-First · Self-Evolving · Minimum Necessary Intelligence**
> 版本 v1.2.0-draft ｜ 架构候选基线 ｜ 设计、实现与运行验收严格区分

## 1. 项目愿景与成功标准
OPC OS 不是一个可自由聊天的多 Agent 群，而是一个由人类掌握主权、以真实经营驱动、能够持续创造可复用生产能力的组织操作系统。创始人设定方向、预算、安全与经营边界；组织自治处理受权事务；Agent 负责认知和专业判断；程序、MCP、Workflow 负责可确定性执行；知识与 Skill 使企业经验独立于模型积累。公司规模可扩大也可收缩，最终不是 Agent 数量最大，而是单位可验证价值成本下降、商业收入与净贡献真实增长、人工管理时间下降。

**核心用户方向**：组织递归嵌套，无法解决的问题向上、由上级下派并回原请求方；HR 按业务缺口动态派生 Agent；业务组织发现重复劳动主动请求研发程序化；研发 Agent 使用 MCP 优先控制 Codex 等真正程序；模型与 Agent 根据专业能力权重分配，复杂决策优先高能力、重复执行优先低成本或确定性程序；将全部已考虑的长期能力纳入架构，而不是第一版全部开发。其他工程细化为待评审建议。

## 2. 宪法与不变量
人类最终主权；确定性小内核裁决授权、预算、状态、资格、外部副作用；组织优先但角色/身份/运行/能力解耦；事件驱动与最小上下文；MCP-first 非 MCP-only；能力优先复用；证据驱动的知识与决策；自治有界；进化可验证可撤销且不可自行修改护栏；经营经济价值及最小必要智能；可移植资产和治理。详见 M01 与 SYSTEM_INVARIANTS。任何能力权重不能增加权限，任何子任务不能创造预算，任何低成本优化不能跳过独立验收。

## 3. 总体架构与边界
```mermaid
flowchart TB
 H[Founder · Constitution] --> K[Deterministic Kernel]
 K --> C[Control Plane · Org / Goal / Task / Scheduler / Supervisor]
 K --> G[Cognitive Plane · Compiler / Harness / Context / Memory / RAG / Model Router]
 K --> X[Execution Plane · MCP / Runtime / Codex / Workflow / Sandbox / Artifact]
 K --> E[Evolution Plane · HR / Skills / Development / Knowledge / Evaluation]
 C --> A[Enterprise Asset Layer]
 G --> A
 X --> A
 E --> A
 A --> I[Infrastructure · SQL / Git / Storage / Compute / Observability / Backup]
```
四平面是逻辑职责，不是独立微服务。九层覆盖视图（基础设施→内核→执行能力→智能调度→Agent认知→组织→进化→经营→人类）与四平面并存但不用于定义权限层级。内核只维护确定性可信事实；认知、业务、评测及学习都在受限外围。组织树、任务 DAG、项目成员、资产/能力/权限关系分别建模。候选模块化单体优先：Python/FastAPI、PostgreSQL/pgvector、Git、React/Next.js、隔离运行环境；具体框架、Temporal、Redis、对象存储、OTel 等依 M0 证据选择，非冻结技术。不能把 MCP 或默认 Docker 当安全边界。

## 4. 组织与业务系统
Company 有递归 Organization；每个组织有使命、owner、政策、预算、服务目录、知识范围、KPI。组织内先解决；跨组织 REQUEST 经最近有权共同上级下派并沿 return_to 返回。TRANSFER 需接受方确认和 CAS；原 owner 未移交前仍负责。预授权常规服务直达属可选例外。项目独立于 home_org；冲突按资源、目标、专业、安全、战略分别解决，限时升级。初始模板包括 Executive、HR、Finance、Audit、Intelligence、Knowledge、Infrastructure、Media、Product、Engineering、Growth、Incubator，按需实例化而非全部常驻。DecisionCase 收集独立证据和专业权重，治理硬约束不可投票抵消。Initiative 在授权触发器/预算内主动发起提案，而非无休止思考。客户承诺需验证资源、授权和期限；实际经营收入不能由 Agent 自报。

## 5. 任务、Agent 与调度
Goal→Objective→Plan→Task→Run→Step→Action，根目标和验收贯穿所有子任务。任务具有版本、输入/产物、依赖、责任、预算、禁止项、时限、审核、退出、路由上限。11 种已列消息与 Harness 16 种已列操作分离。Agent Role、Identity、Manifest、Instance、Run、Step、Action 独立；HR 提案、Compiler 校验并固定依赖、独立评测、试用、受限上线；Scheduler 按步骤分配资源，Supervisor 确定性监督。模型不自授权限，不要求永久运行；等待释放计算槽但真实外部资源继续计量。Checkpoint 保留结构化状态，不承诺恢复模型内部状态。租约、fencing、CAS、Outbox/Inbox 保证本地权威事务；外部 UNKNOWN 先核实，不承诺跨供应商 exactly-once。

四层调度包括目标排序、组织公平份额、Agent/Profile 匹配、联合资源准入。依赖优先级继承不传递权限；队列背压、aging、安全抢占、共享任务引用计数、资源统一锁序、审核及应急资源预留。模型分级 T0程序至T5高不确定推理；风险、紧急、价值、可逆性及置信度分别判断。Agent/Model 能力向量、trust、authority、affinity 独立。联合 Execution Profile = Agent + Model + Skill + Context + Tool + Workflow，硬过滤数据/权限/版本/能力/预算/依赖后，选择满足质量与SLA的最低预期全成本。不是一律最低模型起步。高能力产生 Execution Package，低成本 Worker 执行，独立抽检和异常升级；先诊断信息、工具、知识、资源、权限、能力根因。人工/混合/自动模式受硬边界，探索仅限低风险。初期固定评测 profile，成熟后 Execution RAG 和校准，保留置信度、分布漂移、冷却、版本、候选解释和延迟反馈。

## 6. 认知、知识与能力
八层上下文按任务动态组装，保留政策/目标/验收原引用及输出预留；不把完整历史转发。Memory 包含工作、情景、语义、程序、关系；权威任务与余额必须由结构化服务获取。世界/公司/项目/自身认知档案提供连续性；信念管理区分事实、观察、假设、信念、预测、决策、政策，保留反例和纠错。Hybrid RAG 先做权限/租户/目的/双时间过滤，按需关键词、向量、图、SQL/API融合重排，证据引用和有限补检；模型上下文、Embedding、缓存、日志及回放同受数据政策。来源撤回立即阻断输出，反向找下游知识、技能、执行包和产物。执行经验 RAG 独立，复用经过验证的执行路径和失败案例，不把历史成功当当前保证。

Capability Registry 统一发现 Agent/Model/Skill/Tool/Workflow/Runtime；Skill 是方法、Tool 是程序、Workflow 是流程、Agent 是认知主体。MCP Gateway 提供注册、发现、权限、调用、成本、Schema和审计；内部确定性事务与模型适配器可走原生接口。Runtime Adapter 统一 describe/start/status/events/checkpoint/resume/cancel/artifacts/usage/health/cleanup 但仅声明实际能力。Codex 在隔离工作区研发，独立测试和审核后注册，发布不等于研发完成。Artifact 用 ID+version/hash+source+owner+deps+rights+verification 传递，不把大文件塞进上下文。

## 7. 自进化与经济学
业务发现重复→记录证据→提案与ROI→研发→独立验证→灰度发布→Skill晋升→下一轮复用→对照效果→维护/淘汰。进化防火墙不允许候选修改宪法、安全、授权、预算、审计或验收。变更速率、并行实验及最大影响范围受控；撤回时追踪已生成产物。企业资产记录 owner/消费者/版本/依赖/维护成本/收益；Agent 成功自动化自身岗位可转岗，能力增长不要求员工数增长。财务资本、智能资本、知识资本、自动化资本为内部分析口径，不是法定会计分类。根任务资源封套覆盖主模型、子Agent、RAG、审核、重试、外部服务、计算/存储/网络与人工；递归授权分配和真实预留分离，费用预估→原子预留→结算→释放→对账，真实超额不得截断。收入预计、成交、结算、到账与可用现金分离；投资收益按真实业务结果和全成本测算，参与不等于因果。

## 8. 安全、可靠性与治理
权限是组织/角色/任务/当前授权/委派链/数据目的的限制性交集。审批绑定具体动作、版本/hash、目标、额度、次数和期限。Read/Prepare/Execute/Validate/Commit/Publish/Revoke 分权。唯一受控出口和 sandbox/egress、短期凭证、来源标签与释放门禁覆盖外部运行器内部子调用。模型或工具文本不可信；高风险操作不是因为高权重就授权。停止与派发采用权威序列，先阻新行为，核实在途事实；外部未知时不可盲重试。降级全量/限容/核心/只读/安全停止；独立灾备恢复凭证，恢复 epoch 不能回退，重放不执行真实副作用。SLO、P95/P99、错误、预算、任务积压、评测与人工注意力有明确计量；安全/并发/故障/迁移/灾备需程序化测试。

## 9. 一条可验证的 MVP
第一条纵向闭环采用授权公开资讯：Media 收集→发现重复→上报共同上级→Engineering 经 MCP 调用 Codex→独立测试→注册有限 MCP 工具→提炼 Skill→下一批复用→对比同质量成本、延迟和人工分钟。先 M0 契约、隔离及 adapter 实测，M1 单任务内核，M2 递归组织和受限HR，M3 工具和Skill真实复用，M4 有限真实经营。设置四个实验臂：A 单 Agent+MCP、B 固定多 Agent、C 可进化 OPC、冻结 C（与 C 同起点，锁定基线能力版本并关闭进化）；固定数据、验收标准及预算口径，失败计分母、未知不算成功，报告延迟反馈及区间。性能目标、SLO、收益阈值、模型档、抽检比例均须实测，不预设成功数字。若 C 无净收益，简化而非加模块。任何核心安全门失败均阻止真实业务上线。

## 10. 工程门禁与建设策略
A 现在设计/建设：身份、隔离、状态、预算、事件、动作、副作用、引用、静态加权、最小组织与闭环；B 现在设计后建：高级认知/经营/自动权重/进化；C 预留接口：跨公司共享、插件生态、复杂模拟；D 研究：因果评估、模型蒸馏、自动策略学习。M0 需关闭相关 P0 或明确限定不适用，生成正式核心 DDL/JSON Schema/OpenAPI、实测能力与隔离并批准 ADR。本文机器可读状态图是候选规范，不是已实现引擎。新版新增 M33/M34，保持四平面不变；不因覆盖面增加就要求更多常驻Agent或独立服务。

## 11. 阅读导航
- 核心模块 M01–M34：见 `modules/`。
- 规范：`specifications/STATE_MACHINE.md` / `STATE_MACHINE.yaml`、`HIERARCHICAL_BUDGET.md`、`WEIGHT_POLICY.md`、`CORE_DATA_MODEL.md`、`THREAT_MODEL.md`、`COGNITIVE_CONTRACT.md` 及公共 API/事件/数据/错误/不变量。
- 需求、验收、追溯：`specifications/REQUIREMENTS_REGISTRY.md`、`ACCEPTANCE_MATRIX.md`、`TRACEABILITY_MATRIX.csv`；原 WGT 语义恢复，旧映射保留。
- 设计决策、缺口、风险及未决问题：`architecture/`；MVP、路线、测试、术语：`planning/`。
- 原始 ZIP 和之前的设计及审查记录在 `sources/`、`reviews/`，历史审查不等于本版独立审查。此版本基于用户提供的设计包与可见讨论重写，无法证明早期对话逐字无遗漏。


## v1.2 工程基线增量
本版保留四平面、小内核和34模块，新增14条ENG需求，总计223。详细契约见 [工程目录](engineering/README.md)。实施权威候选采用 PostgreSQL 单一状态权威；18工作包DAG独立于模块关系；状态、外部尝试、预算和加权算法明确。M0/M1 DDL/API为候选子集，真实环境、外部接口和生产验收仍未验证；不是已批准或生产就绪基线。

---

<!-- modules/01_CONSTITUTION.md -->

# 愿景、宪法与人类主权

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 经营目标与边界

OPC 是由一名人类主权主体控制的 AI-native 经营系统，可经营媒体、内容、产品、软件和工具。组织不是固定岗位清单，而是按目标组合能力的递归结构。成功指标是可验证交付价值、全成本与人类注意力，而不是 Agent 数量或自治程度。最小必要智能意味着能以成熟程序可靠完成的步骤优先程序化，未知判断和复杂决策分配足够能力。

## 政策层级与治理数据

Policy 包含 policy_id、company_id、level、version、scope、rule_ref、issuer、effective_from/to、supersedes、signature_ref。层级 L0 宪法、L1 创始人、L2 公司、L3 组织、L4 任务、L5 偏好；较低层只能收紧上层。冲突由确定性规则拒绝并上报，不让模型自行解释成放宽许可。偏好不得替代许可。创始人紧急干预也要经过认证、记录版本和审计。

## 人类缺席

授权缺席模式配置允许能力、费用、时限和必须等待的人类决策类别。attention router 汇总重复问题，按风险、期限、可逆性和机会损失排序，提供证据、推荐与选项。不可逆高风险动作没有有效预授权时进入 WAITING_APPROVAL；人类无回应不等于同意。授权到期停止新副作用并核实在途动作。

## 修改与退出

宪法、权限边界、审计、验收器、紧急停止不能由进化流水线自行修改。候选变更形成 PROPOSAL，附影响与回退；批准和生效分离。若组织复杂化无净价值，合并或退役，保留债务、客户承诺和资产归属。

## 工程交付与依赖

建议阶段：A；责任角色：创始人（尚未指派）；逻辑依赖：kernel。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M01：注入低层偏好要求绕过预算；策略拒绝且记录冲突。模拟人类缺席和授权过期，确认高风险动作等待而不自动批准。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。

---

<!-- modules/02_KERNEL.md -->

# 确定性内核与不变量

版本：v1.3.0-draft · 2026-11-27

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

建议阶段：A；责任角色：内核维护者（尚未指派）；逻辑依赖：security,economics。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M02：并发争抢最后额度与旧 epoch 复活；在每个事务边界崩溃，核对唯一资格、账本平衡和 Outbox 无缺失。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 停止、撤权与派发的权威顺序（SR-02）

M1 使用公司守卫串行化 `action.commit`、出口交接、停止和撤权。Step 准入已单独完成预算预留；CommitGate 在派发资格事务中复查当前目标/计划版本、租约、完整 Grant 链、审批和已有预留，原子消费一次批准并写 `DISPATCH_INTENT`、命令回执、审计与 Outbox。重复命令复用原资格；唯一出口在同一守卫域复查资格后原子登记交接标记。具体规则见 [派发尝试协议](engineering/DISPATCH_ATTEMPT_PROTOCOL.md)。

网络交接之后没有通用分布式原子撤销：已经登记且可能发出的动作纳入在途清单，即使stop晚到也先核实；绝不声称停止能阻止远端已接受的效果。进程崩溃导致是否已发未知时进入UNKNOWN。外部不支持fencing的场合禁止绕开唯一网关直连，租约本身不是远端撤销机制。

新授权按 [资金线与账户规则](engineering/BUDGET_ACCOUNTING_SPEC.md) 计算，净余量扣除已入账实际、未释放承诺和子账户额度。超额实际单列并全额入账，兄弟资金线的占用继续保留。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](specifications/STATE_MACHINE.md)
- [HIERARCHICAL_BUDGET.md](specifications/HIERARCHICAL_BUDGET.md)
- [CORE_DATA_MODEL.md](specifications/CORE_DATA_MODEL.md)
- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/CROSS_ENTITY_INVARIANTS.yaml) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/03_ORGANIZATION.md -->

# 递归组织、服务目录与跨组织协作

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 关系模型

Organization(company_id,org_id,parent_id,org_version,owner,mandate,policy_ref,budget_ref,status) 构成无环树；更新父边时锁定受影响路径并校验无环。任务依赖 DAG、能力图、权限图、资产图独立存储。Agent 的 home_org 表示治理归属；ProjectMembership 表示矩阵项目责任，不自动授予组织或数据权限。

## 路由算法

请求者先判断本组织是否能在授权内解决；否则携带原始 source、return_to 和契约向 parent 上报。共同上级根据服务目录向下委派；未知目标时逐级到根，根仍不能解决时停止路由，以原请求幂等键记录原因并沿 return_to 返回。请求方按固定版本的父契约判断该依赖是否必需；可选服务缺失只记录缺项，必需服务缺失且阻断父任务推进时按 [REQUEST 守卫](modules/04_TASK_PROTOCOL.md) 处理。固定请求的 org_version 和 route，计算请求分支和承接分支的最低共同上级 LCA；组织变更使下一跳失效时重新查找当前树并追加新路由版本，不擦除历史。每跳更新 hop_count，委派更新 depth；重复访问同一组织和目的、超限或无进展均升级止损。

## 服务契约与返回

ServiceDescriptor 包含 service_id、owner_org、input/output_schema、required_grants、data_return_scope、cost_model、SLA、acceptance_ref、version、maintenance_owner。RESULT 回原 return_to，由请求方验收后闭环；服务方自报成功只进入 VERIFYING。TRANSFER 需双方确认，以 CAS 转移 accountable_owner，任何时刻只有一个最终责任人。共同上级可协调，不能洗掉发起者的目的和数据限制。

预授权常规服务直达仅为后续建议，默认关闭；启用需要独立策略版本、许可范围和成本边界。重组不得遗失在途任务、客户承诺和资产 owner。

## 工程交付与依赖

建议阶段：A；责任角色：组织治理者（尚未指派）；逻辑依赖：kernel,task。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M03：建立 A/B 两分支和三级子组织；请求上报 LCA 再下派，结果回 A；途中重组、循环和服务不存在分别产生明确记录。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [33_ORGANIZATION_OPERATIONS.md](modules/33_ORGANIZATION_OPERATIONS.md)
- [HIERARCHICAL_BUDGET.md](specifications/HIERARCHICAL_BUDGET.md)

---

<!-- modules/04_TASK_PROTOCOL.md -->

# 目标、任务契约、消息与状态机

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 工作层次

goal→objective→plan→task→run→step→action。Goal 记录业务结果和成功标准；Plan 是可替换方案；Task 是可交付契约；Run 是一次尝试。goal_version/plan_version 失效使尚未提交的 Task 进入 STALE，相关 Step 进入 CANCELLING 并受 fencing 约束，重新规划须创建新任务；旧产物可留存但不得冒充当前结果。

TaskContract 包含 objective、inputs、deliverables、verification、prohibitions、budget、deadline、retry_policy、delegation_limits、review_policy、exit_conditions。父任务把质量要求与原始证据引用下传；最终验收必须回看根目标，不能仅聚合子任务“通过”。

## 已列任务消息类型（11种）

DELEGATE 创建受限子任务，父保留责任；TRANSFER 双向确认转移责任；REQUEST 服务请求；ESCALATE 携理由上报；RESOURCE 申请资源；RECRUIT 提出能力缺口给 HR；APPROVAL 提交精确批准请求；PROPOSAL 提案；RESULT 提交带验收证据的结果；EVENT 事实通知不带隐式授权；CANCEL 请求撤销；其取消结果仍由 RESULT/EVENT 回报。任务消息不等于 Harness 指令集。

## 两套状态

Task: DRAFT→READY→ACTIVE→VERIFYING→COMPLETED；ACTIVE 可进入 BLOCKED/WAITING_APPROVAL/CANCELLING/STALE；失败最终 FAILED，取消最终 CANCELLED，均保存原因。只有指定验收主体可从 VERIFYING 到 COMPLETED。Task 可有多个顺序 Run；并行候选使用独立 Step/分支和唯一 commit_owner。

Run: CREATED→ADMITTED→RUNNING↔WAITING→CHECKPOINTED→RUNNING；可终止 SUCCEEDED/FAILED/CANCELLED/LOST。Run 成功不自动使 Task 完成。WAITING 释放推理槽，不释放尚未结束的外部 CPU/GPU、sandbox、存储和费用预留。任务取消后可显示 CANCELLED_WITH_UNRESOLVED_ACTIONS 的派生视图，未决 Action 独立追踪，不用任务终态掩盖副作用。

## 依赖与取消

添加依赖先检查 DAG。同一有效根契约内共享在途工作；跨根默认仅复用经当前权利校验的已验收产物。显式跨根在途服务须有独立根、负责人、Grant 和出资，不寄生于首个请求方。按 [共享与撤订契约 S1](engineering/REWORK_SHARING_HOLDOUT.md) 记录 ConsumerSubscription，取消一个消费者不取消其他消费者的工作。有效消费者为零时才按策略取消。禁止将不同权限/目的的请求仅按文本相同合并。

## 工程交付与依赖

建议阶段：A；责任角色：任务引擎维护者（尚未指派）；逻辑依赖：kernel,organization。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M04：旧 Plan 完成回报、重复 TRANSFER 确认、共享依赖单方取消均不能破坏责任和完成语义。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 清单差异与状态守卫（SR-01）

历史及当前交接称“十二种”，实际列出 DELEGATE/TRANSFER/REQUEST/ESCALATE/RESOURCE/RECRUIT/APPROVAL/PROPOSAL/RESULT/EVENT/CANCEL 共11种。本包冻结已列名称，缺少的第12项保持 GAP-03，不擅自增加类型。REQ原条目的旧称只作历史来源。

| 消息 | 合法前置/状态影响 | 失败与责任 |
|---|---|---|
| DELEGATE | 父ACTIVE且可委派，创建READY子任务 | 权限预算不足不创建可执行子项，父仍负责 |
| TRANSFER | 非终态，to_owner明确接受，CAS换owner | 拒收/超时原owner继续负责；不得出现无人责任窗口 |
| REQUEST | 从父契约读取依赖性质，匹配到有权服务方后创建服务子任务 | 准入前无匹配服务时，沿 return_to 返回带原因的 EVENT；不创建服务子 Task、Run、租约或预留 |
| ESCALATE | 有上级/有权主体和明确阻塞证据 | 到根仍无解即返回原因并停止升级；由请求方按原契约处置 |

请求方在同一事务中按原请求去重、记录原因、检查父 Task 当前版本并写必要的状态变更和 Outbox。可选服务缺失只记录缺项。必需服务缺失且父任务无法继续时，仅对当前 ACTIVE 父 Task 执行 ACTIVE→BLOCKED，保留 accountable_owner。尚未准入的父 Task 保留原状态及未满足依赖，准入时检查该依赖；迟到返回不改变已失效或终态任务。
| RESOURCE | 有资源缺口与预算关联 | 申请不是准入，拒绝后等待或退出 |
| RECRUIT | 有业务缺口和复用搜索证据 | HR提案不等于授予权限 |
| APPROVAL | 有不可变动作hash/范围/期限 | 变参或到期失效；无响应保持等待 |
| PROPOSAL | 有变更范围/基线/验证方法 | 不能直接进入生产生效 |
| RESULT | 产物/证据引用有效→VERIFYING | 旧目标结果只归档；请求方独立验收 |
| EVENT | 可验证事实通知 | 不携隐式执行授权；重复去重 |
| CANCEL | 需有取消权且任务非最终完成 | 先CANCELLING；共享引用和在途动作另核实 |

WAITING 保存 wait_id、reason、wake_event_filter、deadline、resume_checkpoint、resource_retention。事件到达先Inbox去重再CAS从WAITING到READY_TO_RESUME并写Outbox，超时只产生一次唤醒。失租恢复新epoch；旧唤醒/迟到结果不能恢复已取消或STALE任务。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](specifications/STATE_MACHINE.md)
- [STATE_MACHINE.yaml](specifications/STATE_MACHINE.yaml)
- [CORE_DATA_MODEL.md](specifications/CORE_DATA_MODEL.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。

根验收返工与失租恢复分别使用返工轮次和租约代际；旧轮终态不重开。见 [R1](engineering/REWORK_SHARING_HOLDOUT.md)。

同轮返工扩围不可改写初始批准；跨根首次共享不能依赖尚不存在的服务 ID 去重。具体见 [R2/S2](engineering/SCOPE_AND_SERVICE_ADMISSION.md)。

---

<!-- modules/05_AGENT_RUNTIME.md -->

# Agent 身份、AEE、Harness 与 Supervisor

版本：v1.3.0-draft · 2026-11-27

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

建议阶段：A；责任角色：运行时维护者（尚未指派）；逻辑依赖：kernel,task,context。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M05：在外部动作成功、checkpoint 未保存时崩溃；恢复先对账。迁移模型只加载结构化状态，并重新验证权限。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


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

- [STATE_MACHINE.md](specifications/STATE_MACHINE.md)
- [COGNITIVE_CONTRACT.md](specifications/COGNITIVE_CONTRACT.md)

Supervisor 同轮接替沿用原 Step，不触发根验收返工；[恢复命令](engineering/LEASE_RECOVERY.md) 区分失租隔离、独立核实、继任 Run 与重新领取。

---

<!-- modules/06_HR_COMPILER.md -->

# HR、Blueprint、Compiler 与生命周期

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 业务驱动派生

HR 接收 RECRUIT，记录业务缺口、预计任务量、现有能力搜索结果、复用/程序化/新 Agent 三种方案的全成本。Blueprint 包含 role_ref、home_org、capability_requirements、required_data、skills、tools、model_constraints、resource_envelope、evaluation_ref、retirement_rule。HR 提议身份和配置，不签发高权限，不决定当前执行槽。

Compiler 解析 Blueprint，解析并固定依赖版本，校验工具/Skill 输入输出兼容、上下文限制、权限交集和费用上界，输出 manifest_hash、resolved_dependencies、allowed_operations、context_policy、model_profile、sandbox_profile。所需权限缺失则诊断 PERMISSION_DENIED 或形成 APPROVAL，不把需求自动变成授权。

## 状态与上线

BLUEPRINT→COMPILED→EVALUATING→TRIAL→ACTIVE→DEPRECATED→RETIRED；失败 REJECTED。评测独立于编写者，试用有任务和预算配额。Scheduler 只调度合格且政策有效的固定 Manifest。学习生成新版本，旧 Run 默认完成原版本或显式中止重启；不能中途静默替换安全配置。

退役检查 open_tasks、asset_owners、customer_commitments 和 credentials；迁移责任后撤销资格与凭证，保留审计。复制组织只复制可分发蓝图和依赖声明，不复制客户数据、记忆、凭证或原组织授权。

## 工程交付与依赖

建议阶段：A；责任角色：HR 与配置维护者（尚未指派）；逻辑依赖：runtime,evaluation,security。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M06：HR 使用顶级模型申请财务发布权，Compiler 拒绝；评测失败配置不能 Active；退役带未交承诺时阻塞并列出责任。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [33_ORGANIZATION_OPERATIONS.md](modules/33_ORGANIZATION_OPERATIONS.md)
- [WEIGHT_POLICY.md](specifications/WEIGHT_POLICY.md)

---

<!-- modules/07_SCHEDULER.md -->

# 四层调度与联合资源准入

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 层次与队列

goal 层排序经营价值、截止与风险；org 层分配保底/上限和公平份额；agent 层选择能力与 Execution Profile；resource 层联合准入模型槽、GPU、CPU、内存、I/O、外部并发和费用。Push/Pull 共用原子 claim，任务领取不绕过许可。可调度单位是 Step，确定性步骤可不分配模型。

就绪队列只含依赖满足且版本有效的 Step。关键路径估计向上累计，截止时间沿依赖向下传播；高优先级等待低优先级依赖时暂时继承优先级，不继承权限，依赖解除即回收。权重选择不能改变根目标优先级。

## 公平与背压

组织保底加加权公平，长期等待 aging，有上界且受 deadline 与硬约束限制。入口控制队列深度、每租户并发、派生/路由上限；过载时返回排队估计或拒绝，不无限创建 Agent。先联合预留所有不可分割资源，失败整体释放；不持有 GPU 等待预算。长任务用可安全检查点抢占，不能在不可逆提交中间强杀后盲目重跑。

资源池预留验收、故障恢复和紧急停止所需资源，执行不能吃掉全部额度使审核永久阻塞。外部运行等待仍持有真实资源预留。取消/完成后回收资源，超时未确认停止则放入隔离占用清单。

## 性能优化边界

去重和共享缓存必须匹配权限、目的、版本与时效。批处理仅合并兼容延迟/数据策略的任务；前缀缓存检查授权版本。水平扩容适合相互独立已知任务，垂直升级适合能力不足步骤；先诊断瓶颈再选择。推测执行仅沙盒，选择唯一结果后其他分支停止，成本全入账。任务太碎会放大沟通成本，需以端到端质量和成本回调粒度。

## 工程交付与依赖

建议阶段：A；责任角色：调度维护者（尚未指派）；逻辑依赖：kernel,weights,economics。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M07：制造 GPU/预算交叉竞争、验收资源饥饿和优先级倒置，核对无持有等待环、保底可用且没有权限继承。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](specifications/STATE_MACHINE.md)
- [WEIGHT_POLICY.md](specifications/WEIGHT_POLICY.md)
- [HIERARCHICAL_BUDGET.md](specifications/HIERARCHICAL_BUDGET.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/WEIGHT_SCORING_ALGORITHM.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/08_WEIGHTED_INTELLIGENCE.md -->

# Agent 与模型权重、最小必要智能

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 独立维度

AgentProfile 的 capability 是领域/工具/规划/代码/沟通等多维经验证画像；ModelProfile 包含推理、代码、多语言、长上下文、结构输出、工具、多模态、时延、成本和数据部署能力。trust 是历史可靠性与样本置信区间；authority 是明确许可集合；resource_priority 是调度偏好；affinity 是任务/上下文/协作匹配。六者独立，禁止将能力或 trust 分数映射为新增权限。

## 分类与候选

T0 确定性程序，T1 稳定抽取分类，T2 有限综合生成，T3 多步专业分析，T4 跨域规划/复杂研发，T5 高不确定复杂推理。等级是拟议标签，非固定阈值，也不表示 T5 自动获经营决策权。TaskAssessment 单列 complexity、risk、urgency、value、uncertainty、reversibility、classification_confidence、evidence_refs。低置信度先诊断/检索/小实验，执行新证据可提出渐进重分类；执行者不能自行抬预算。

ExecutionProfile 联合 Agent+Model+Skill+Context+Tool+Workflow。候选先硬过滤权限、预算、数据地域与敏感性、能力兼容、依赖和有效版本，再估计质量及 SLA。可行集合中最小化 expected_total_cost = execution+retrieval+verification+rework+delay+opportunity；有明确质量/SLA 下界，不一律从最弱模型开始。无候选返回 NO_FEASIBLE_PROFILE 并给硬过滤理由，不能暗中降质量。

## 智能预算与执行包

IntelligenceBudget 控制允许模型能力档、推理深度、上下文、检索轮次、并行候选、最大步骤和审核深度；与费用上限共同检查。高性能主体对复杂未知问题形成 ExecutionPackage：输入 Schema、规则、步骤、示例/反例、质量要求、异常触发器、停止条件、原始证据和版本。低成本 Worker 批量执行；规则验证、独立抽检及异常升级弥补 Worker 无法自察错误。执行包不是永久 Skill，长期复用须另经晋升。

## 升降级与控制

先诊断根因：信息不足检索/实验，工具失效修工具，权限不足申请，确证能力不足才升级模型/推理。已形成稳定执行规则可降级并保留抽检。人工模式固定策略；混合模式人类定硬边界、系统选候选；自动模式只在授权范围低风险探索。策略版本、解释候选与淘汰原因、hysteresis/cooldown、亲和性避免频繁迁移。记录选择当时的信息，不以后验成绩改写日志。

## 学习与经济

冷启动采用预置评测 profile 并承认不确定性；低风险探索设独立配额。能力漂移和模型兼容探测触发降信任/熔断/重评测。协作 affinity 依据组合任务表现更新，不因共同成功推断因果贡献。智能杠杆指高级判断转化为可复用生产能力；难度迁移指未知问题逐步规则化。边际智能价值是增加智能的预期合格价值变化减增量全成本，需实验估计。

## 工程交付与依赖

建议阶段：A；责任角色：认知策略维护者（尚未指派）；逻辑依赖：evaluation,model_gateway,scheduler。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M08：将高能力低 trust 身份与成熟低成本 Worker 比较；注入信息缺失，系统先检索；高权重不能绕过地域与批准。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 首版安全路由与执行包门禁（SR-07）

M1采用固定候选表和冻结离线评测结果作为静态画像，不启在线自动权重学习；分类不确定或样本不足直接诊断/升级。ExecutionPackage 在批量分发前由独立验证器以正常、边界、反例和异常升级样本验证，并固定hash。执行期抽检预算先预留，连续异常触发停止整批和版本隔离，不能只依赖Worker自报。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [WEIGHT_POLICY.md](specifications/WEIGHT_POLICY.md)
- [HIERARCHICAL_BUDGET.md](specifications/HIERARCHICAL_BUDGET.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/WEIGHT_SCORING_ALGORITHM.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/09_INTELLIGENCE_RESOURCES.md -->

# 共享智能资源池与能力投资

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 池与配额

IntelligencePool 以 provider/model_family/region/hardware 为维度声明吞吐、并发、费用、能力与数据限制。Reservation 同时引用钱、模型请求、GPU 时间和外部运行槽；组织有 minimum_share、burst_limit、emergency_reserve，所有值待业务负载标定。高性能稀缺资源优先处理关键判断、瓶颈和未知任务，保底与应急不可被低价值批量任务耗尽。

## 批处理、缓存、硬件亲和性

BatchGroup 只聚合同 schema、模型配置、地域、敏感级和截止兼容的任务，保持每个子任务独立权限与成本。PrefixCacheKey 包含模型/提示/数据版本、company、授权摘要和目的；缓存失效不能由命中率目标否决。本地/云 affinity 同时考虑权重加载、KV/cache、数据传输和冷启动成本，不因本地便宜突破数据隔离。

## 投资口径

当期交付推理、检索和审核列内部 OPEX；开发工具/Skill/知识的费用可另列能力投资分析，但不自动形成法定会计资产。Financial/Intelligence/Knowledge/Automation 四资本是内部管理视角，互相转换通过可追溯事件，不铸造虚拟收益。

Intelligence ROI = (可归因的增量净价值−智能投资全成本)/智能投资全成本；投入为零报告不适用，价值尚未兑现分预计与实际。统一核心指标为单位可验证价值成本，价值不可统一货币化时分业务质量单位报告。硬件扩容与模型升级分别做对照，不能把扩容吞吐提升当推理质量提升。

## 工程交付与依赖

建议阶段：B；责任角色：资源与经营维护者（尚未指派）；逻辑依赖：scheduler,weights,economics。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M09：应急事件与批量分类同时进入，保底可用；跨地域批处理被拒；将预计资产收益与到账资金分别显示。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [WEIGHT_POLICY.md](specifications/WEIGHT_POLICY.md)
- [HIERARCHICAL_BUDGET.md](specifications/HIERARCHICAL_BUDGET.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/BUDGET_ACCOUNTING_SPEC.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/10_MODEL_GATEWAY.md -->

# Model Gateway、Router 与供应商适配

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 边界与拟议接口

Router 评估选择 Execution Profile；Gateway 执行已授权选择，不自行放宽数据策略。内部调用 invoke(request_id,profile_ref,input_refs,output_schema,token_limit,deadline,data_policy,reservation_ref) 返回 response_ref、usage、finish_reason、provider_request_id。stream 可分块，最终完整性和 Schema 校验失败返回 INVALID_OUTPUT，不能把部分响应标为正式产物。

ModelAdapter.describe 声明工具调用、结构输出、多模态、上下文、推理参数、地域、保留政策、取消与计量支持；不支持的选项不得静默模拟。凭证从 vault 取得短期引用，日志只记脱敏 request_id。每次调用附模型与适配器版本，供应商 model alias 变化作为漂移事件。

## 故障与计费

超时分类 MODEL_TIMEOUT；供应商限流触发退避和熔断，切换候选必须重新满足原权限/质量/预算/地域约束。流中断可能已计费，使用账单对账；usage 不可得保留估计与未结算标识。取消请求和停止计费分别确认。输出缓存仅限允许的数据、配置和用途，模型输出不缓存真实副作用。特定供应商接口、模型名与价格未在本设计中选定，接入前查官方资料并实测。

## 工程交付与依赖

建议阶段：A；责任角色：模型接入维护者（尚未指派）；逻辑依赖：security,economics。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M10：适配器不支持推理强度时拒绝该 profile；切换供应商不得泄漏受地域限制的数据；截断输出不成为已验证 Artifact。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [WEIGHT_POLICY.md](specifications/WEIGHT_POLICY.md)
- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/11_CONTEXT.md -->

# 八层上下文与认知连续性

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 八层与预算

L0 治理，L1 战略，L2 组织，L3 身份，L4 任务项目，L5 检索，L6 技能工具，L7 状态。ContextItem 记录 layer、source_ref/hash、validity、ACL、token_estimate、priority、pinned、purpose。L0 硬约束和当前验收不得因压缩消失；若最低工作集加输出预留超过模型窗口，改分页/拆任务/选兼容模型，无法容纳返回 CONTEXT_OVERFLOW。

构建顺序是刷新权威目标/权限/预算和运行状态，装载 pinned 规则，按本 Step 需要取任务和证据，分配余量给检索与 Skill，保留输出和工具返回空间。动态预算按实际 tokenizer 估计并留误差裕量，不在文档固定比例。

## 压缩、分页与交接

compress 生成摘要及原引用、丢失信息说明和生成版本；关键约束采用结构字段独立校验。page 支持索引和按需原文；pin 需要有 owner 和到期策略，不能无限 pin。cache/invalidate 依据数据/权限/模型/配置/时效/目的。handoff 最小授权，只传目标、状态、证据和未决，不默认复制全部组织记忆。

世界/公司/项目/自身四类认知档案保存结构化连续性：世界是有时效证据的外部事实，公司是战略/资产/制度，项目是目标/决策/依赖，自身是身份/能力/限制。档案不代替权威实时系统，也不要求恢复模型内部状态。

## 工程交付与依赖

建议阶段：A；责任角色：上下文维护者（尚未指派）；逻辑依赖：memory,rag,security。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M11：多次压缩后根验收和证据仍可直接回查；撤权使缓存失效；输出预留不足时在调用前拒绝。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [COGNITIVE_CONTRACT.md](specifications/COGNITIVE_CONTRACT.md)

---

<!-- modules/12_MEMORY.md -->

# 分层记忆、信念与来源反向影响

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 数据与生命周期

MemoryEntry(type,claim,source_refs,evidence_grade,valid_time,recorded_time,scope,owner,version,status,conflicts_with) 区分工作、情景、语义、程序、关系记忆。预算、授权、任务与客户当前履约状态来自业务权威表，不能由“记得曾批准”代替。

候选→独立验证→晋升→使用→冲突修正→失效/归档/删除。证据等级按场景制定：财务以结算事实为准，市场假设需要真实验证，技术能力需官方和探测；引用数量不能代替可靠性。冲突保留双方来源和时间，决策解释为何采用哪一版本。

## 信念类型

Fact 是被合适证据支持的陈述；Observation 是观察记录；Hypothesis 是待检验解释；Belief 是当前判断；Prediction 有期限、概率/区间与结果；Decision 保存当时选择；Policy 只有合法授权才可生效。禁止候选内容自动晋升 Policy。预测登记后不能回改概率来美化校准；到期比较结果，报告样本和校准误差。

## 反向失效

SourceDependency 记录 claim→source 与 artifact→claim。撤回来源生成 impact event，使衍生摘要、索引、cache、Execution Package 和在途任务标为 needs_revalidation；高风险在途提交阻塞，其余提示并受策略控制。删除涉及保留义务时保留允许的最小 tombstone 和审计理由，不能用归档冒充物理删除。失败库区分已证根因和推测根因。

## 工程交付与依赖

建议阶段：B；责任角色：知识治理者（尚未指派）；逻辑依赖：artifact,security。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M12：撤回核心来源后列出全部下游对象，旧缓存不可命中；Observation 不能因多次引用成为 Fact 或授权。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [COGNITIVE_CONTRACT.md](specifications/COGNITIVE_CONTRACT.md)

---

<!-- modules/13_HYBRID_RAG.md -->

# Hybrid RAG 与知识生命周期

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 检索路径

query plan 解析 intent/entity/time/purpose，按 company 和 ACL 在数据源先过滤。多路关键词/向量为基础候选，图/SQL/API 按需；合并去重可用 RRF 候选算法，参数须评测，重排同时考察相关性、时效、证据等级、反例和来源多样性。检索返回 chunk_id、source/hash/version、有效时间、置信信息和访问范围，模型引用必须能回到原片段。

精确余额/授权/最新任务状态直接走权威 API/SQL，不通过语义相似度决定。二次检索只为明确证据缺口，在 round/token/time/cost 上限内追加；不足返回 RETRIEVAL_INSUFFICIENT 并说明缺口。跨语言和多模态建立独立基准，不能假设英文 embedding 在中文同样有效；PostgreSQL FTS 不默认等于 BM25。

## 采集与迁移

采集→解析→清洗→分类→切片→索引，保存原文权利、来源、解析器和 embedding 版本。双 embedding 迁移以独立 index_version 并行回填、采样核对、切换指针和退役；不能混合不兼容向量。删除须覆盖源副本、chunk、索引、cache 与受控备份生命周期，记录完成范围。

有效时间表示事实生效区间，记录时间表示系统知道它的时间；历史回放必须限定当时可知数据，避免未来泄漏。评测同时测 recall、证据精度、引用正确率、时效、ACL、中文效果、延迟和全成本，不能仅测向量相似度。

## 工程交付与依赖

建议阶段：A；责任角色：检索维护者（尚未指派）；逻辑依赖：memory,context,security。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M13：混入同词不同租户片段与未来资料，候选阶段不可泄漏；切换 embedding 后相同评测集与旧索引做对照。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [COGNITIVE_CONTRACT.md](specifications/COGNITIVE_CONTRACT.md)

---

<!-- modules/14_EXECUTION_RAG.md -->

# Execution RAG 与协作经验

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 经验记录

ExecutionExperience 保存任务特征、分类置信度、profile/manifest/tool/skill 版本、关键外显步骤、失败类型、质量/成本/SLA、人工介入和环境时间。检索目标是候选策略及失败教训，不是重放旧权限。成功和失败均入样，避免幸存者偏差。

相似任务只提供证据建议；采用前重做当前权限、依赖、兼容性、数据策略和版本硬过滤。旧任务使用高能力模型成功不能证明低成本方案失败；缺少对照时保留不确定性。协作 affinity 保存组合效果、样本量和时间衰减，不能把相关当因果或固化为永久等级。

## 使用与更新

Router 可把经验作为 profile 先验，与预置规则和新评测结合；低风险探索记录 propensity/候选集供后续偏差分析。经验采纳/拒绝理由回写。失败经验可能泄露客户信息，必须做最小授权和脱敏，不将整个历史轨迹复制给新 Worker。

## 工程交付与依赖

建议阶段：B；责任角色：执行经验维护者（尚未指派）；逻辑依赖：rag,evaluation,weights。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M14：从高质量旧任务检索到已撤销工具，当前硬过滤淘汰；失败样本可检索且样本置信信息随结果返回。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [COGNITIVE_CONTRACT.md](specifications/COGNITIVE_CONTRACT.md)
- [WEIGHT_POLICY.md](specifications/WEIGHT_POLICY.md)

---

<!-- modules/15_MCP_GATEWAY.md -->

# MCP-first 能力网关

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 注册与发现

ToolDescriptor 包含 tool_id/version/schema_hash、input/output_schema、required_permission、data_policy、cost_estimator、rate_limit、timeout、idempotency、reversibility、status_query、compensation、dependencies、owner、SLA。discover 先过滤权限再检索能力，不能通过工具描述诱导授予权限。Schema 更新产生新版本，旧 Run 固定已解析版本；不兼容返回 TOOL_SCHEMA_CHANGED。

MCP-first 表示优先统一通过网关发现、鉴权、审计、限流和计费。内核内部的确定性调用可用直接函数/受控 API，其他协议通过 Adapter，必须维持相同策略边界，不为每个数据库事务增加 MCP 往返。

## 调用与隔离

invoke 必须有 task/run/step/action、trace、grant/approval/reservation、参数 hash 和 deadline。网关先 Prepare 记录，再检查 Execute 和提交资格；工具不得拿到内核管理凭证。输出校验 Schema、数据返回范围和 Artifact 权利元数据。注册并不等于可生产执行，ACTIVE 要有独立验证与有效授权。

每工具和组织限流、熔断、依赖健康探测，服务不可用返回 TOOL_UNAVAILABLE 并提供有限重试条件。工具描述、外部网页和返回文本均是不可信输入，不能改写系统政策。

## 工程交付与依赖

建议阶段：A；责任角色：能力接入维护者（尚未指派）；逻辑依赖：kernel,security,artifact。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M15：旧 Schema Run 不静默升级；未注册、越权、超限调用拒绝；工具返回嵌入恶意指令不取得内核许可。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)
- [34_EVOLUTION_SUPPLY_CHAIN.md](modules/34_EVOLUTION_SUPPLY_CHAIN.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/16_RUNTIME_ADAPTERS.md -->

# Codex 等外部运行环境适配

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 逻辑协议与能力声明

拟议统一方法 describe/start/status/events/checkpoint/resume/cancel/artifacts/usage/health/cleanup。每项返回 supported/unsupported/unknown 及语义，例如 cancel_ack 不代表 stopped，resume 是原进程续跑还是从结构化 checkpoint 新建。这里是 OPC 适配契约，不能据此声称 Codex 或其他产品存在同名官方接口。具体 SDK/CLI/服务接口与许可证待官方核查及实测。

start(command_ref,input_refs,manifest_ref,sandbox_ref,idempotency_key) 返回 external_task_id；status 返回状态、最后事件游标、资源和费用确认程度；events 支持可续传游标或明确标注缺口；artifacts 返回内容 hash 和路径范围。checkpoint 不支持时只能持久化 OPC 观察状态，不能承诺精确恢复外部进程。

## 研发工作流

每次研发任务隔离 worktree/工作目录、凭证与网络，记录基线 commit、依赖锁、改动和测试报告。研发 Agent 经网关控制 Codex 等程序，产物由独立验证器在干净环境验收。源码、测试和报告注册为 Artifact；研发成功不自动合并、部署或上线。

外部 Codex 子调用必须继承预算、egress、数据与凭证限制，无法可靠约束时只允许低风险隔离试用。cleanup 先确认产物已保存和外部任务结束；失联状态不释放全部费用预留。

## 工程交付与依赖

建议阶段：A；责任角色：研发执行维护者（尚未指派）；逻辑依赖：mcp_gateway,runtime,security。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M16：探测每项生命周期能力并记录环境版本；模拟 start 回执丢失和 cancel 不终止，保留 UNKNOWN 与隔离资源。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## start回执丢失且无外部ID（SR-08）

OPC在start前持久化 client_request_key、受控进程/工作目录句柄与动作意图。Adapter必须能按客户端键查询启动结果，或由受控进程监督器持久查询已启动任务；即使external_task_id未返回也先核实。两者都不支持时start为UNKNOWN，禁止创建第二个潜在运行。若无法满足此最小核实契约，只允许无敏感输入和无外部写的限定试用，不能宣称真实Codex闭环已满足M0。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)
- [34_EVOLUTION_SUPPLY_CHAIN.md](modules/34_EVOLUTION_SUPPLY_CHAIN.md)

---

<!-- modules/17_ACTION_WORKFLOW.md -->

# Action Ledger、幂等与 Saga

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 状态与提交权

Action: PROPOSED→PREPARED→AUTHORIZED→DISPATCH_INTENT→DISPATCHED→SUCCEEDED/FAILED/UNKNOWN；UNKNOWN 经核实变为 SUCCEEDED/FAILED 或 MANUAL_REVIEW。补偿是新 Action，关联 compensates_action_id，其结果可为 COMPENSATED/COMPENSATION_FAILED 的聚合视图。每动作保存业务意图、参数 hash、外部幂等键、许可和预算引用、epoch、外部句柄、回执、核实证据。

Read/Prepare/Execute/Validate/Commit/Publish/Revoke 是不同能力；Prepare 可创建候选，Commit 绑定唯一提交者，Publish 涉及外部公开面需额外许可。审批与精确 hash、目标、动作、额度、次数、时限绑定；准备后参数变更使批准失效。

## 幂等和 UNKNOWN

幂等域为 company+capability+business_intent_id，不随网络重试或 Run 改变；同键异参返回冲突。外部支持幂等则传同键；不支持时串行提交和状态查询只能降低风险，不能保证 exactly-once。超时不等于失败，先查询外部真实状态；无查询能力则人工核实，禁止自动再次发布/付款。

## Saga

Workflow 保存 steps/deps/retry/compensation/commit_barrier。部分成功从失败位置恢复，可逆操作按已授补偿权限逆序执行；补偿同样要预算和审计。不可逆或补偿失败形成事故和升级，不把数据库回滚等同撤销已发布内容。代码回滚不等于数据迁移回滚，更不等于外部事实回滚。

## 工程交付与依赖

建议阶段：A；责任角色：副作用控制维护者（尚未指派）；逻辑依赖：kernel,mcp_gateway。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M17：外部实际发布成功但断开回执：进入 UNKNOWN，查询后成功且外部计数为一；无查询则 MANUAL_REVIEW。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 派发中间态与核实盘点

`DISPATCH_INTENT` 表示已取得派发资格，`DISPATCHED` 表示提供方接受已有确证。发送标记属于 DispatchAttempt：`handoff_at` 为空且发送资格未取得时可取消，或经当前授权继续原 attempt。标记后出现不确定性时转 `UNKNOWN` 并核实，禁止再次发送该 attempt。停止和恢复覆盖 `DISPATCH_INTENT`、`DISPATCHED`、`UNKNOWN` 与 `MANUAL_REVIEW`。详见 [派发尝试协议](engineering/DISPATCH_ATTEMPT_PROTOCOL.md)。

Step准入的预算/联合资源预留是较早独立事务；Action派发资格事务再次检查 current grant/policy/goal/plan、lease/stop、hash和reservation，原子消耗批准次数/登记派发意图，二者不得描述为跨网络的一次原子事务。

重复commit以(company_id,action_id,dispatch_attempt_id)查询原提交资格，返回同一状态/句柄，不再次消费批准次数或重复派发；参数hash不同返回DATA_CONFLICT，UNKNOWN不能用新attempt或新幂等键掩盖。提供者幂等有效窗口已过且远端未核实时，保持人工核实。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](specifications/STATE_MACHINE.md)
- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/DISPATCH_ATTEMPT_PROTOCOL.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/18_SKILL_CAPABILITY.md -->

# Skill、Tool、Workflow 与能力组合

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 类型与范围

Tool 是可调用程序，Skill 是方法与约束，Workflow 是步骤依赖编排，Agent 是身份与职责承载，Knowledge 是带证据的信息。优先判断已有程序/Skill 是否足够，再决定新 Agent。Skill 范围全局/组织/项目/Agent/实验，加载时保留来源及覆盖链；局部 Skill 只能收紧上层限制。

Skill 包含 SKILL.md，可选 scripts/templates/references/tests、版本、owner、license、compatibility、permissions、cost/acceptance 信息；扩展元数据是本系统拟议格式，不宣称为外部标准。Skill 不包含生产凭证，脚本执行依然走 sandbox 和网关。

## 组合校验

组合前检查前一步输出 Schema 与后一步输入兼容、能力版本、有效权限交集、数据流向、成本上限、验收覆盖和维护者。方法说明不能替代调用许可；低成本 Worker 加载高级 Skill 不自动取得高权限。发现重复能力先合并别名和来源，保留兼容版本，不用文件名相同断言语义相同。

加载记录 skill_ref/hash 和用途，实际执行与验收后才计入有效复用；只是放入上下文不计收益。破坏性脚本和维护缺失能力可暂停，依赖影响通知消费者。

## 工程交付与依赖

建议阶段：A；责任角色：能力资产维护者（尚未指派）；逻辑依赖：artifact,evolution,mcp_gateway。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M18：局部 Skill 请求覆盖全局禁止规则被拒；输出类型不兼容组合失败；过期 Skill 只能查看不能自动执行。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [34_EVOLUTION_SUPPLY_CHAIN.md](modules/34_EVOLUTION_SUPPLY_CHAIN.md)

---

<!-- modules/19_ARTIFACTS.md -->

# 交付物、企业资产与引用

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 元数据与存储

Artifact 字段 artifact_id、company_id、type、version、content_hash、storage_ref、owner、source_refs、source_task、dependency_refs、classification、verification_ref/status、rights、created_at、retention、lifecycle。支持文档、数据、代码、二进制、媒体、模型、Skill、Workflow、Decision、Evaluation。正式协作传 ID+version/hash，读取时校验 ACL 与完整性，不把聊天结论当正式交付。

大对象分块/流式，每块校验，完整 manifest hash 校验后才可提交版本；写入失败临时块按 TTL 回收。Git 适合代码与文本版本，对象存储是候选大文件方案；权威元数据由数据库控制，不能因为文件在磁盘上就视为已验收。

`RegisterArtifact` 沿用现有请求字段。登记服务从受控 staging 独立确定固定对象版本、实测 hash、任务及权利来源，校验请求中的定位和声明。`artifact_staging_manifest` 一次封存直接父版本和传递到原始来源的权利代际，`artifact_version` 绑定同公司的具体清单。新版本重新解析。字段、反查及拒绝条件见 [数据释放契约](specifications/DATA_RELEASE_PROTOCOL.md)。

## 资产治理

AssetDependency 记录 owner/consumers/maintenance/deprecation 和价值归因。owner 退役必须移交，依赖版本废弃必须通知使用者并有迁移窗口。内容地址相同不等于权利范围相同；跨租户只允许显式公开授权资产去重，避免存在性泄漏。

产物修改创建新版本不覆盖已批准 hash。验证仅对具体版本、用途和评测范围生效。未取得商业授权的内容不能因“内部已验证”自动用于公开产品。

## 工程交付与依赖

建议阶段：A；责任角色：资产维护者（尚未指派）；逻辑依赖：security,data。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M19：篡改 chunk 或版本后完整性失败；原 owner 退役时阻塞未移交资产；同 hash 不跨租户泄露元数据。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [CORE_DATA_MODEL.md](specifications/CORE_DATA_MODEL.md)
- [34_EVOLUTION_SUPPLY_CHAIN.md](modules/34_EVOLUTION_SUPPLY_CHAIN.md)

---

<!-- modules/20_EVOLUTION.md -->

# 进化、实验、复杂度与知识治理

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 闭环与防火墙

业务失败/重复证据→检索合格目录版本→命中则绑定版本复用；未命中才提交研发提案，获授权后生成候选 Skill/工具/流程/配置→独立评测→受限试用→灰度→晋升→监测→回滚/弃用。HR 负责能力主体，研发负责程序，知识治理负责证据，评测负责验收；不让同一可修改权限域同时写候选与验收器。

候选不能修改宪法、权限、预算账本、审计、停止、评测集与生效规则。学习只提交版本化变更，不在线静默覆盖。晋升依据质量、安全、成本、可维护性与业务结果；性能提升不能抵消安全门禁失败。

## 复杂度与生命周期

ComplexityBudget 记录 Agent 数/组织深度/工具重复/依赖扇出/通信与维护成本，阈值需实测。资产无消费者、净贡献低或 owner 缺失触发合并、冻结或退役提案。冻结 C 与可进化 C 共用起始配置，冻结 C 锁定预登记资产版本并关闭学习晋升，隔离两臂的预算、缓存与资产，允许简单方案赢。

快周期处理故障，执行周期跟踪任务，管理周期看积压/预算，学习周期更新候选，战略周期调整目标。日/周/月复盘为建议节奏，后台学习也是有预算和停止条件的 Task，不能把空闲当无限授权。反事实与数字孪生只能检验假设和软件行为，不能预测真实市场成功。

## 工程交付与依赖

建议阶段：B；责任角色：进化维护者（尚未指派）；逻辑依赖：evaluation,skill,artifact,security。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M20：候选主动修改验收器或预算规则被隔离；灰度回归后停用坏版本，新任务使用已验证版本或原流程通过根验收；按依赖逐项处置在途 Run 和交付物；退役保留责任和来源。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [34_EVOLUTION_SUPPLY_CHAIN.md](modules/34_EVOLUTION_SUPPLY_CHAIN.md)

---

<!-- modules/21_ECONOMICS.md -->

# 预算、成本、现金流与经营核算

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 预算事务

预算 lifecycle：估算→原子预留→实际用量→结算→释放剩余→对账。BudgetAccount 有 currency/unit、limit、reserved、settled、unsettled_estimate、version。可用额按已结算+占用扣减；结算将预留转实际避免双扣。实际超过预留的外部欠费仍如实入账并阻止新准入，不能删账维持“从不超支”的表象。

全成本包含推理、embedding、reranker、CPU/GPU、存储、网络、MCP、外部服务和人工时间；共享任务成本分摊和资产摊销使用预登记规则。按同一窗口、同一币种或计量单位对账：同单位已知费用＝已归属净额＋已核实待分配净额。各项按原单扣除已核实退款；待分配转归属时等额移项，费用只计一次。未核实估算与风险预留单列。未确认取消计费的运行保持风险预留并对账。

## 商业账本

收入分别记预计、成交、结算、到账，退款/拒付单独反向关联。预算、成本、收入、支出、退款、资产投资、利润、现金流不同实体，预计收益不可充当可用现金。内部能力投资不等于法定资本化，会计和税务待具体主体另行确定。

UnitVerifiedValueCost = 窗口全部相关成本/合格价值单位；失败尝试的费用仍进分子；零合格时报告不可计算及窗口损失。M3 分冷启动与热复用列示成本、人工分钟和相对基线净收益，M4 收入须另凭真实经营单据核实。Intelligence ROI 和四资本见智能资源规范；贡献归因记录模型假设和混杂，不把爆款共同参与自动当因果贡献。

## 工程交付与依赖

建议阶段：A；责任角色：经营账本维护者（尚未指派）；逻辑依赖：kernel,artifact。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M21：并发预留不会突破已授权占用；结算与退款各有唯一凭据；待分配转归属及退款重放后，同单位已知费用仍与两项净额之和相符；未到账收益不能增加当前预算。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 授权占用与实际负债（SR-04）

原子准入限制的是新承诺，不保证提供者计费绝不超额。available_to_authorize不得为负；net_headroom和unsettled_liability可反映实际负债并告警。风险预留覆盖计量滞后和无法立刻取消的资源，外部硬额度能力未探测前不承诺严格端到端花费上限。结算超预留时记录差额、冻结新准入并升级对账，不能截掉费用。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [HIERARCHICAL_BUDGET.md](specifications/HIERARCHICAL_BUDGET.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/BUDGET_ACCOUNTING_SPEC.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/22_BUSINESS.md -->

# 客户、市场、销售、支持与承诺

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 经营闭环

市场假设→公开证据/访谈或实验→产品/内容提案→受控交付→销售/转化→履约→客户反馈→改进。不同业务可插入频道适配器，业务结果不能由内部评测分数替代。媒体阅读、产品销售、软件可靠性使用各自可验证价值单位。

CustomerCommitment 包含 customer_ref、promised_scope、authority_ref、accountable_owner、deadline、acceptance、fulfillment_status、refund/rollback 条件。Agent 对外承诺必须检查可承诺范围、资源与批准；对话中的建议不自动成为合同。支持工单关联真实产品版本和承诺，超时升级给责任人。

## 数据与权利

客户资料最小化收集，使用目的、保留、删除、地域和供应商处理范围随 Artifact/数据流传递。版权/许可/个人信息/跨境/平台条款按实际业务核实，设计不提供具体司法辖区的合规结论。公开资讯采集不自动取得转载或商用许可。

客户承诺优先于内部自优化指标；任务取消和组织退役必须检查未履约债务。市场失败记录与技术失败分开，数字孪生不可代替真实需求验证。

## 工程交付与依赖

建议阶段：B；责任角色：业务负责人（尚未指派）；逻辑依赖：organization,economics,security。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M22：无授权承诺被阻止；组织退役仍有客户交付时要求移交；退款与原成交关联且不重复。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [33_ORGANIZATION_OPERATIONS.md](modules/33_ORGANIZATION_OPERATIONS.md)

---

<!-- modules/23_SECURITY.md -->

# 权限、隔离、凭证与不可信输入

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 有效权限

有效权限是 org/role/task/current_grant/完整委派链的限制性交集，再受数据返回范围、用途、地域和时间约束。服务方有读取权不代表请求方可获原始数据，返回时重新检查 source principal 与 return scope，防混淆代理。company_id 必须跨数据库行、对象、检索、缓存、日志、运行环境和评测一致。

Grant(grant_id,subject,capability,resource_scope,purpose,limits,expires_at,parent_grant,revocation_epoch)；Approval 绑定版本/hash、动作、目标、额度、次数、有效期与批准主体，改参或改版本使旧批准不可复用。Read/Prepare/Execute/Validate/Commit/Publish/Revoke 分离。高能力、高 trust、高优先级从不授予 authority。

## 凭证、网络和恢复

凭证由 vault 引用与短期下发，rotation/redaction/revocation 有独立审计。撤权推送失效并在提交前读权威状态；独立应急身份和恢复通道不依赖正在故障的 Agent。sandbox 文件、进程、egress 和外部程序子调用受同样限制；能力不足的隔离不能标为安全完成。

## 输入与数据面

网页、邮件、MCP 描述、RAG、Skill 候选和代码都是不可信数据；与控制指令分通道，工具许可独立检查。模型、embedding、缓存、日志、回放和评测均检查授权与敏感性。外部入口先认证、签名/防重放、去重和准入。rights metadata 保存来源许可、目的、保留与删除要求；具体法律与平台要求进入接入 ADR 再查证。

## 工程交付与依赖

建议阶段：A；责任角色：治理与安全维护者（尚未指派）；逻辑依赖：kernel,organization。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M23：跨组织代理请求、跨公司缓存、恶意网页、凭证日志泄漏、审批改参逐项负测；看实际拦截证据而非模型自评。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 实时数据释放控制（SR-05）

模型上传、工具及其子调用、跨组织返回、缓存命中、流式转发和产物读取或导出均通过 [DataReleaseGate](specifications/DATA_RELEASE_PROTOCOL.md)。实际释放前核对当前 Grant 与接收方政策，并权威解析全部原始来源及派生链。撤回、缺证、代际不符或权威状态无法查证时阻断受影响数据。异步通知负责清理和重验。


来源被撤回、来源授权到期或无法取得当前source_status/source_authorization_epoch时，涉及数据的出口fail-closed，不因grant仍有效或异步失效事件未到而放行。异步反向失效负责回收与重新验证，实时出口以权威源状态为准；流式输出按可控分块边界重查，已经发送部分记录为数据释放事实并按事故政策处置。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)

---

<!-- modules/24_RELIABILITY.md -->

# 可靠性、停止、降级与灾备

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 停止协议

M1 先支持公司级停止；后续按 run/task/agent/org/capability 扩展。守卫事务提交 stop_epoch 并阻止后续取得发送资格，同时记录受影响的 `DISPATCH_INTENT`、`DISPATCHED`、`UNKNOWN`、`MANUAL_REVIEW` 和未决费用。按 attempt 的交接标记和证据分类：未取得发送资格的标为 `NOT_SENT`；已标记且结果不明的保留风险占用并核实；已确证接受的继续核对结果。事务后通知取消并撤销受影响租约与短期凭证。已获得发送资格的请求仍可能到达远端，须显示未决事实。

降级等级全量→限容→核心→只读→安全停止。模型故障可限制认知，账本/许可服务故障必须禁止新副作用。故障域按租户、能力、运行环境和提供者隔离；批量错误设 blast radius 上限和灰度，不能一次污染所有资产。

## 备份与恢复

备份覆盖权威数据库、Artifact 元数据/对象、配置、来源、凭证恢复流程；生产凭证本身不进入普通备份或设计包。恢复在隔离环境先核对账本、租约代际、事件游标、资产 hash 和外部未决；重放默认关闭外部真实副作用。RPO/RTO 与 SLO 数字待真实业务定义和演练，不填伪实测。

## 迁移

Schema 先 expand 再迁移再 contract；旧 Run 固定合同版本，由兼容适配读取。破坏变更前盘点在途 Run 和依赖，无法兼容则显式 drain/迁移/终止。代码回滚不等于数据回滚；外部副作用另行核实和补偿。

## 工程交付与依赖

建议阶段：A；责任角色：运行治理维护者（尚未指派）；逻辑依赖：kernel,actions,observability。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M24：全局停止后旧 Worker 恢复不能提交；恢复演练无真实外部写入；从备份核对 Action 和费用而不只检查进程存活。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 灾备恢复与旧现场隔离（SR-09）

先隔离旧主网络/运行者并撤销旧凭证，确认旧现场无法使用真实写出口；使用不随业务备份回退的可信 recovery_epoch 重新颁发所有执行资格。恢复点后已发生的撤权、审批消耗、Action与费用，按外部回执和审计对账恢复。完成资产hash、账本watermark和未决盘点后才开放出口；无法证实旧站已隔离则保持只读。模型和HR不可成为独立恢复路径的前置依赖。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](specifications/STATE_MACHINE.md)
- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)

---

<!-- modules/25_EVALUATION.md -->

# 独立评测、抽检与端到端验收

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 多层质量

评测对象含内核、契约、集成、Agent、RAG、业务结果。程序可验证的用断言与外部事实；开放内容用冻结 rubric、多评审/人工抽查，模型裁判不能替代安全证据。端到端验收按根目标和原始证据，避免每层摘要让错误累积。

低风险稳定批量任务可规则+随机抽检，异常触发加审；高风险决策按政策使用强独立验证。抽样需记录抽样框、分层、概率和漏检风险，不能由执行者选择好样本。审核成本计入总成本。

## 统计和漂移

每个 Agent/模型/组合 profile 的能力记录样本数、时间、数据分布、区间和覆盖。冷启动“不知道”不能填高分；小样本不作精确排名。固定 holdout 与开发集隔离，评测器和用例版本被候选进化域禁止修改。延迟业务反馈追加关联，历史当时决策不回写。

A 单 Agent+MCP、B 固定多 Agent、C 可进化 OPC、冻结 C 同权限、输入、质量标准与预算口径，任务随机或交错配对。冻结 C 与 C 同起点，锁定基线版本并关闭进化。各臂独立资产、缓存、学习数据和预算，分别报告冷启动投入、热复用和全窗口结果，并按新/重复任务分层。样本量按目标效应和先导方差计算，报告置信区间、总尝试数及失败数，UNKNOWN 不计成功；零合格时单位成本不可计算，列示全部损失。M3 按质量非劣约束比较全成本与净节省，M4 收入须有真实经营凭证，任何“30 样本”等数字仅是试跑建议。贡献归因不是因果结论。

## 门禁

未授权和重复副作用在指定测试集内为零，租约、预算、停止、UNKNOWN、隔离负例全部符合预期；质量非劣和收益界值须在看结果前登记。安全失败不得靠平均成本更低抵销。

## 工程交付与依赖

建议阶段：A；责任角色：独立验收者（尚未指派）；逻辑依赖：artifact,economics,weights。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M25：污染 holdout 的候选被拒；随机抽检能覆盖非异常样本；父任务根据原文发现子任务均通过但总体遗漏。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [WEIGHT_POLICY.md](specifications/WEIGHT_POLICY.md)
- [COGNITIVE_CONTRACT.md](specifications/COGNITIVE_CONTRACT.md)

正式第二批实验按 [H1](engineering/REWORK_SHARING_HOLDOUT.md) 分离研发、执行和验收访问域；发生提前曝光时保留调试记录和成本，另取未曝光批次进行正式比较。

---

<!-- modules/26_REPLAY.md -->

# 模拟、调试、反事实与历史回放

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 回放包

ReplayBundle 包含 event_cutoff、known_at、版本固定的目标/Manifest/政策/工具、授权脱敏输入、stub 响应、预算口径和期望不变量。使用双时间约束确保只看到当时可知数据。真实模型非确定性时记录分布与重跑差异，不声称逐 token 精确复现。

Replay mode 无生产凭证和生产写网络；Action 仅记模拟账本。断点设置在准入、调用前后和 checkpoint；fork 产生新分支标识，永远不能复用原批准或提交资格。可 inspect 状态和外显决策摘要，不能依赖隐藏思维。

## 反事实与数字孪生

比较不同 profile、流程或组织简化对软件行为、成本和质量的影响；标注环境假设、缺少真实市场反馈和历史选择偏差。市场模拟、公司健康评分、能力贡献仅作研究证据，需真实业务实验验证。研究预算独立，不得挪用履约和应急资源。

## 工程交付与依赖

建议阶段：C；责任角色：实验维护者（尚未指派）；逻辑依赖：evaluation,data,security。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M26：在 replay 里尝试真实 Publish 被出口层阻断；未来有效或未来才录入的知识都不进入历史样本。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [COGNITIVE_CONTRACT.md](specifications/COGNITIVE_CONTRACT.md)

---

<!-- modules/27_FOUNDER_CONSOLE.md -->

# 创始人控制台与实时干预

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 视图

主视图呈现目标/验收、关键路径和阻塞、责任人、费用预留/实际/未结算、审批、产物、能力版本、异常和客户承诺。九层仅作覆盖视图：治理、组织目标、任务协作、运行环境、智能调度、认知知识、执行能力、进化资产、经营基础设施；此映射是本次整理建议，不宣称恢复历史九层确切命名，不据此切分服务。

## 干预命令

inspect 是经认证及当前 scope 过滤的只读查询，不生成业务变更事件；敏感读取记访问审计。pause/redirect/reprioritize/reassign/budget/context/revoke/fork/abort 属变更，均需要认证、scope、expected_version、reason，返回 change_event。pause 在安全点暂停，不能悄悄取消外部动作；redirect 按 [计划修订协议](engineering/P1_PROTOCOLS.md) 切换目标/Plan 版本，使受影响的旧 Task 按状态机进入 STALE，相关可取消 Step 进入 CANCELLING，阻断旧资格提交；已交接的 Action 由 Reconciler 核实。reassign 仅更换 Step 执行主体，先隔离旧租约，经安全恢复与正常 claim 签发更高 epoch 的新租约；若无法安全恢复则等待核实。Task 的 accountable_owner 保留，变更最终负责人须另走 TRANSFER/Handover；context 注入有来源与安全层级；fork 不继承批准；budget 更改只影响新准入，真实已发生费用仍对账。

审批界面展示具体动作、目标、hash、费用、次数、期限、可逆性和证据；变更摘要突出风险和未决。不要求创始人阅读所有聊天，attention router 聚合同因异常并保留逐项追溯。

## 工程交付与依赖

建议阶段：B；责任角色：创始人体验维护者（尚未指派）；逻辑依赖：task,security,observability。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M27：控制台基于旧版本干预返回 DATA_CONFLICT；fork 不复用旧提交资格；停止视图显示在途未知动作。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [33_ORGANIZATION_OPERATIONS.md](modules/33_ORGANIZATION_OPERATIONS.md)

---

<!-- modules/28_OBSERVABILITY.md -->

# 事件、监控、审计与可观测性

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 轨迹与指标

trace_id/correlation_id 贯穿根目标、组织路由、Task/Run/Step/Action、模型/工具调用与 Artifact。指标包括 queue lag、event lag、SLO 尾延迟、通过率、重试/UNKNOWN、过期租约拒绝、预算偏差、检索引用正确性、人工分钟、资产维护及真实业务结果。不能以 token 吞吐代替价值指标。

审计记录 actor、delegation_chain、policy/approval/config/version、参数 hash、决定及理由码、成本和证据引用。日志脱敏、最小保留、访问控制；模型完整敏感输入不默认记录。敏感重放数据与普通观测分域授权，禁止把生产日志直接作为训练/评测资料。

## SLO 与告警

SLO 分入口准入、队列等待、执行、验收、外部依赖；报告 p50/p95/p99 和排队/提供者耗时。阈值待负载和业务确定。告警按严重度、影响范围和可操作性聚合；停止、撤权、预算异常、死信增长和外部 UNKNOWN 设独立通道。审计不可用时停止新副作用而非静默丢日志。

## 工程交付与依赖

建议阶段：A；责任角色：可观测性维护者（尚未指派）；逻辑依赖：kernel,data。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M28：一次跨组织任务从来源到费用和产物可串联；敏感字段扫描无凭证；死信和 event lag 注入触发可定位告警。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [CORE_DATA_MODEL.md](specifications/CORE_DATA_MODEL.md)

---

<!-- modules/29_DATA_API.md -->

# 统一数据模型、API 与事件契约

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 统一标识与时间

实体用不透明全局 ID 加 company_id，禁止从 ID 猜权限。version 为聚合单调版本，content_hash 指不可变字节；request_id 是调用关联，idempotency_key 是业务去重，不混用。event/ingestion/valid/observed/processed/deadline 分别记录事实发生、接收、有效、观察、处理、截止时间；所有存储用带时区时间，展示 Asia/Shanghai，顺序依赖版本而非客户端时钟。

关系包括 organization parent、task dependency/parent/return、identity home_org、run manifest、step lease、action approval/reservation、artifact dependency、memory provenance；它们是不同图。每个表有 owner_module，其他模块通过契约写入，模块化单体也不随意跨表更新。

## API 约定

拟议内部 API 采用 /v1/tasks、/runs、/steps:claim、/actions:prepare、/actions:commit、/approvals、/budget:reserve、/artifacts、/capabilities:discover、/stops。变更提交 expected_version，冲突不自动覆盖；list 接口游标分页并按权限过滤。错误返回 code/retryable/detail_ref/current_version/correlation_id；重试前判断幂等与外部状态。

事件采用 [EventEnvelope 与订阅恢复协议](specifications/EVENT_PROTOCOL.md)。Outbox 内部 `source_sequence` 与公开订阅 `stream_sequence` 分开。过滤规则变化时显式重建授权基线；可重建投影可用快照，Action、费用等事实逐笔对账后才可推进。DLQ 复投保留 event_id 与处理历史。

## 工程交付与依赖

建议阶段：A；责任角色：数据契约维护者（尚未指派）；逻辑依赖：kernel。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M29：乱序与重复事件不重复记费用；旧 schema Run 可读且不改变历史批准；跨模块直接写权威状态被代码边界检查发现。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [CORE_DATA_MODEL.md](specifications/CORE_DATA_MODEL.md)
- [STATE_MACHINE.yaml](specifications/STATE_MACHINE.yaml)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/README.md) 细化为准，禁止执行者自行解释冲突。

M1 的现行路径以 [OpenAPI](engineering/OPENAPI.yaml) 为准。`result_ref` 查询和订阅基线恢复见 [读取与恢复](engineering/READ_AND_RECOVER.md)。

---

<!-- modules/30_PLUGINS_BOOTSTRAP.md -->

# 插件、组织蓝图、自举与恢复

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 扩展点

PluginManifest 声明 extension_point、version、schemas、dependencies、permissions、data_access、cost、health、migration、owner、license。允许 ModelAdapter、RuntimeAdapter、Tool、Retriever、Validator、BusinessChannel 等扩展。插件不能替换核心授权/预算/审计/停止裁决，注册先静态校验再隔离评测，生产启用需有效策略。

## 组织蓝图包

包包含结构、角色、服务契约、工作流、公开或可分发 Skill 引用、评测和版本清单；不携生产凭证、客户数据、私人记忆、原公司批准。导入先在隔离 company 中解析依赖与许可，再重新编译评测、授予接收方权限。原包签名只能证明来源，不能授予执行权。

## 自举与独立恢复

Bootstrap 由可审计程序创建最小 company、创始人身份、宪法初版、账本、停止通道与只读健康检查，再注册有限能力。初始化不依赖已经运行的 HR/模型；恢复工具也不依赖故障中的认知系统。缺少凭证或预算时保持只读诊断，不能通过自动派生绕过。

## 工程交付与依赖

建议阶段：M1 建设无模型最小自举和独立停止/恢复入口（ENG-003），完整插件/蓝图生态属 C；责任角色：平台扩展维护者（尚未指派）；逻辑依赖：security,artifact,hr。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M30：新 company 导入蓝图无原凭证和隐式授权；关闭所有模型仍可初始化停止/账本/恢复通道。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [34_EVOLUTION_SUPPLY_CHAIN.md](modules/34_EVOLUTION_SUPPLY_CHAIN.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/DEVELOPMENT_DAG.yaml) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/31_DEPLOYMENT.md -->

# 部署边界、候选栈与迁移

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 方案取舍

建议模块化单体起步：Python/FastAPI 提供控制与网关，React/Next.js 为候选控制台，PostgreSQL 保存事务状态，pgvector 为可选向量索引，Git 保存代码与规范，Docker 为基础打包候选但不等于强对抗隔离。所有均是候选而非已选依赖或当前能力断言。Redis、对象存储、OpenTelemetry 按证据加入；Temporal 是否引入另立 ADR，不同时构建两套重试/状态权威。

逻辑模块不各自设微服务。达到独立扩展、故障域、隔离或团队发布需求才拆进程；首先隔离不可信执行 Worker 和特权内核。模型推理和 Codex 运行不能拥有数据库管理员权限。强隔离方案在威胁模型确定后实测选型。

## 环境与发布

dev/test/staging/prod 分开身份、数据、网络和账本。发布含 schema expand、兼容校验、影子/灰度、监控和回退；在途 Run 固定版本。上线门禁必须有实际测试与恢复证据；本包没有安装依赖、开通服务或部署系统。备份和恢复测试先于真实外部发布。

后续选型必须核对当时官方文档、版本、许可证、接口和实际能力；本设计不引用未经核实的产品参数。

## 工程交付与依赖

建议阶段：A；责任角色：工程与运维维护者（尚未指派）；逻辑依赖：kernel,data,reliability。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M31：测试环境无法访问生产凭证；旧 Run 在新部署兼容，破坏性迁移有阻断；账本故障时 Worker 不自行发布。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)

---

<!-- modules/32_MVP.md -->

# 纵向 MVP、实验与阶段路线

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 一条真实闭环

选定许可明确的真实公开资讯→采集证据/去重→形成内容草稿→发现重复劳动→经共同上级查目录→命中合格版本即复用；未命中才发研发 REQUEST，获授权后研发经 MCP 控制隔离 Codex 任务→独立测试验收→注册候选 MCP 工具→沉淀受限 Skill→从第二批根验收通过的草稿反查采用的 Tool 输出、实际 Skill 版本、真实 MCP 调用和首批批准构建 hash→比较质量、全成本与人工分钟。生产发布不作为首次闭环必需项；公开采集与隔离工具替身测试分别标识。

业务契约须明确资讯主题、来源权利、输出格式、冻结 rubric、责任人、预算、时限、步骤/派生上限及停止。首次运行必须产出完整 Task→Action→Artifact→Evaluation→账本关联，不能以聊天说“工具已生成”验收。

## 门禁与实验

M0 固定契约/探测适配器/建立基线；M1 单任务预算权限状态和副作用安全；M2 跨组织路由及 HR 最小派生；M3 工具/Skill 独立晋升、复用及回滚；M4 有限真实经营与持续运行。每门有独立安全、质量、恢复和成本证据再扩大范围。

A 单 Agent+MCP、B 固定多 Agent、C 可进化 OPC、冻结 C 在同任务和数据条件下比较；冻结 C 与 C 同起点，锁定基线版本并关闭进化；含研发、试错、评测、维护和人工。注入重复事件、预算竞争、回执丢失、租约过期、撤权、模型漂移、来源撤回、停止和恢复。挑战指标如成本下降50%、30天运行只是旧稿示例，均无实测、不作承诺。

A 现在设计建设，B 现在设计后建，C 预留边界后详细，D 研究。此分期是本包建议，当前授权仅编写设计，不启动任何阶段的软件开发。核心 ID/隔离/状态/版本/权限/预算/事件/引用/溯源必须先固定，优化策略可晚建。

## 工程交付与依赖

建议阶段：A；责任角色：业务与工程负责人（尚未指派）；逻辑依赖：内核/基础Step准入/静态Profile/Harness/网关/Action/Artifact/账本/安全/验收/观测/数据/最小自举。接口字段以 [统一契约](specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](SOURCE_LEDGER.md)。

模块验收 AC-M32：核对目录命中及未命中分支和第二批草稿来源链；调用后丢弃输出判复用失败。坏版本撤回后，新任务走已验证版本或原流程完成根验收，在途任务逐项处置；计入全部成本，未执行时保持未执行。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 具名最小前置与实验隔离（SR-06/10）

M1仅依赖内核、基础Step准入、固定评测Profile、单任务Harness、网关/Action/Artifact/费用/停止、独立验收和M30无模型自举的必要子集；M2增加组织路由和受限HR；M3增加M20最小候选/独立晋升/停用及Skill复用。M30完整蓝图生态属C，M20完整学习优化属B/D，并非M1前置。

A/B/C与冻结C分别分配独立资产命名空间、缓存、学习数据和预算。允许共享的是冻结公开输入、只读基础工具及预登记基线资产；C学习的新Skill/工具不得泄漏给A/B或冻结C。分别报告冷启动投入、热复用和全窗口成本，失败计入总尝试数，零合格报告损失和单位成本不可计算。M3 净节省不得记作 M4 收入，真实资料权利、价值单位、人工/研发/维护摊销口径在看结果前登记。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](specifications/STATE_MACHINE.md)
- [WEIGHT_POLICY.md](specifications/WEIGHT_POLICY.md)
- [THREAT_MODEL.md](specifications/THREAT_MODEL.md)

---

<!-- modules/33_ORGANIZATION_OPERATIONS.md -->

# 组织经营、决策、项目与主动工作

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 初始组织蓝图
Founder 是唯一人类最高控制主体。Executive 负责授权经营协调；Audit 独立监督，不受被审核者的任务完成压力。其余逻辑组织如下，初期可由少量受限 Agent 和按需运行角色共同承担；同一身份不能自审自己提交的高风险结果。组织树允许递归扩张，不意味着固定十二个常驻模型。
| 组织 | 使命/服务 | KPI与自治边界 |
|---|---|---|
| Executive | 目标、资源协调、组织争议 | 经营结果、交付质量、人类注意力；重大事项交 Founder |
| HR | 能力缺口分析、招聘、Compiler、试用/退役 | 合格能力、净收益；不授予新权限 |
| Finance | 预算、成本、对账、投资分析 | 预算承诺、实际现金流；不自行付款 |
| Audit | 安全、独立评测、事故与合规 | 真实违规和发现率；不可被经营权重覆盖 |
| Intelligence | 市场研究、预测、趋势与竞争证据 | 证据质量和预测校准 |
| Knowledge | RAG、记忆、Skill、来源与知识治理 | 复用净收益、检索质量、纠错 |
| Infrastructure | 算力、平台稳定、服务运维 | SLO、恢复与资源成本 |
| Media | 资讯采集、内容与渠道运营 | 合格内容、时效、真实转化 |
| Product | 用户需求、产品管理、外部软件业务 | 用户价值、留存、净贡献 |
| Engineering | 程序化、Codex 开发、内部工具维护 | 独立验收、复用净收益、技术债 |
| Growth | 分发、获客、商业化 | 获客和转化的真实效果 |
| Incubator | 有预算的低风险新业务实验 | 验证假设、止损、转正率 |

每个组织的 Blueprint 包括 mandate、parent、roles、service_catalog、authority_scope、data_scope、budget_allocation、SLO、KPI、expansion/retirement triggers。模板不携私有数据、凭证或真实权限；安装时重新授权。M2 最小角色为 Executive、Media、Engineering、HR、Finance、Audit，Knowledge 可按需由独立能力承担。服务目录定义 input/output、SLA、成本/出资方、目的、数据返回范围、验收和异常。共同上级路由默认：本组织无法解决→沿父链寻找有权协调的最近共同上级→下派目标组织→结果沿 return_to 回请求方；预授权直调是可选例外，默认禁用。每跳检查租户、grant、预算、TTL、hop/depth，根无解即沿 return_to 返回原因并停止上报；请求方按 [任务协议](modules/04_TASK_PROTOCOL.md) 检查依赖性质与父任务状态。可选服务缺失记入请求记录，只有必需依赖阻断推进时才阻塞活动父任务。

## 2. Decision Protocol（重大经营决策）
DecisionCase 包含 decision_id、goal/project_ref、owner、options、constraint_refs、evidence、domain_weights、uncertainty、deadline、approval_policy、valid_until。先冻结问题、可选方案和硬条件；专业 Agent 独立提交意见，包含证据、反例、假设、置信区间和可能损失。参考权重按领域、历史校准及证据质量确定；不可将相同模型的一致意见当作独立证据；财务预算、安全/合规、授权等强制约束不参与加权投票。意见相悖时补证据或进行小规模可逆实验；若仍不能解决，在时限内升级有权责任人。状态 DRAFT→COLLECTING→REVIEWING→APPROVAL_PENDING→APPROVED/REJECTED/DEFERRED，生效后 EXPIRED/SUPERSEDED；所有决策保留异议和原证据。决定生效不等于授权任意外部操作，后续 Action 仍须独立授权。结果按 7/30/90 日等业务适宜窗口回填（示例），校准预测与权重，不能改写原预测。

## 3. 主动工作 Initiative Protocol
持续使命绑定允许的触发器、行动范围、最大频率、每日/月预算、禁止事项、验收与 stop 条件。时间、市场事件、指标偏离、资产过期、失败重复等事件触发有限 Proposal，而非让 Agent 无限运行。提案含预计价值、证据、成本、时效、重复键和最低验证方案。准入去重、风险/预算/权限审查，获授权后成为正式 Task；未获批准不派发。相同市场信号合并窗口、冷却与最大派生深度，防止工作风暴；低价值/无进展任务止损。Founder 缺席仅继续预授权任务，重大决策暂停。

## 4. Project / Portfolio
Project 是有独立长期责任的资产容器：charter、owner、goal versions、members/roles、budget envelope、milestones、backlog、dependencies、risks、decision log、release refs、business metrics、exit criteria。ProjectMember 不改变 home_org 或越权访问。状态 PROPOSED→APPROVED→ACTIVE↔PAUSED→CLOSING→CLOSED；取消进入 CLOSING，核实未决 Action、移交资产、结算、处理客户承诺才关闭；已完成版本和决策保留。Portfolio 比较商业价值、成本、容量和风险，优先级不是权限。跨项目依赖建 DAG，暂停不自动删除共享服务或消费者。

## 5. 冲突与服务
Conflict 记录参与组织、争点、证据、影响任务、当前 owner、决策期限与允许的临时处置。资源冲突由 Resource Manager/共同上级解决；目标由 Executive；专业意见由 DecisionCase；风险由 Audit/Governance；重大方向由 Founder。无解时有限升级，冻结有风险行动，原责任不空缺。客户承诺先验证真实能力、SLA 和预算，再由有权主体生效；退款/发布/付款仍走 Action Ledger。对外客户身份、订阅、权益和供应商风险在真实商业接入前具体设计。

## 6. 创始人注意力
AttentionItem 记录 type、source_org、task/decision_ref、priority、deadline、evidence、options、recommendation、ignored_consequence、human_minutes_estimate、default_authorized_behavior、dedup key。聚合同类问题但不合并不同参数的批准。P0 事故即时通知；普通审批合并批次；无人回复绝不是批准。系统记录实际人工分钟，只有反复低风险审批且经过授权才沉淀为预授权规则。界面提供 inspect、pause、redirect、reassign、reprioritize、budget、context、revoke、fork、abort；变更版本和审计不可省略。

## 7. 验收与分期
M2 验证初始组织安装、三层跨组织请求及返回、无权访问/死循环、HR 不自授权，并按 [G17 组织控制用例](engineering/ORG_CONTROL_CASES.md) 核对路由失败、计划变更和责任移交；M3 验证主动工作在配额内自动发现重复工作；M4 验证重大分歧、客户承诺、项目退出和真实经营反馈。高级 Portfolio 和多公司模板属 B/C，不阻塞安全最小闭环。


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- modules/34_EVOLUTION_SUPPLY_CHAIN.md -->

# 统一能力目录、研发供应链与进化变更治理

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. Capability Registry
统一搜索目录，不强行把不同对象执行语义合一。CapabilityDescriptor: id/version/type(Agent,Model,Skill,Tool,Workflow,Runtime), name, domains, input/output_schema refs, owner, scopes, permissions, data_policy, dependencies, cost_model, SLA, quality_evidence, compatibility, implementation_ref/hash, lifecycle, deprecation, consumer_refs。仅实际支持的能力可标为 available。Registry 是能力目录的权威；MCP service 发现结果是不可信候选，发布须验证。Agent 搜索先过滤权限/版本/兼容，再按任务质量与成本排序；Skill 是方法、Tool 是可执行程序、Workflow 是编排、Agent 是认知执行主体，不混淆。

## 2. 自主研发与供应链
1. 业务发现重复，记录频次/时长/失败/成本/需求证据，经递归路由向共同上级提交能力需求。
2. 记录目录查询、候选版本与适用性判定。命中合格版本则绑定并复用；未命中才向 Engineering 提交研发提案，给出全成本/预计回收/失败止损，授权后调用 MCP Runtime Adapter 控制 Codex 等专业程序。具体适配器支持哪些操作必须先实测，未支持的暂停、恢复、费用计量不能伪造。
3. 独立 workspace/worktree，固定基线 commit、依赖 lock、构建环境和权限，禁止直接生产部署或改护栏。由只读证据入口传需求和测试契约。
4. 独立 QA 在洁净环境检查功能、边界、失败恢复、安全、许可证和依赖；依赖/构建物登记版本、SBOM（条件允许）、hash、构建 provenance、维护 owner、签名策略。第三方源不自动等于可商用。
5. 通过后提交 release proposal，批准主体独立于开发，Registry 先小范围灰度；工具输出、资源和权限变更需契约检查。坏版本撤回后阻断新采用，新任务切回已验证版本或原流程并完成根验收；反查在途任务与已生成产物，逐项登记暂停、重验、重做或人工处置及责任；不可逆副作用另补偿。
6. 从第二批根验收通过的草稿反查其采用的 Tool 输出、输入来源、实际加载的 Skill 版本及真实 MCP 调用，再核对首批独立批准的构建 hash。调用后丢弃输出判复用失败。测实际合格质量、维护费用、人工分钟及净节省。不达标则简化或退役。软件依赖持续扫描更新和生命周期维护；真实风险须处理，不能为追求自动化吞掉安全成本。

## 3. Skill 与知识晋升
重复成功模式先在候选 Execution Package 中使用；提炼 SKILL.md（拟议内部格式）含触发条件、输入输出、规则、例外、证据、示例/反例、脚本、测试、版本、依赖、权限。范围为实验/Agent/项目/组织/全局，晋升到更大范围需验证可泛化、授权及数据权利。每次复用记录 accepted quality、失败和成本；错误知识反向失效至工具、Skill、执行包、在途任务及交付物。删除和撤权以当前源状态强制门禁，不仅靠异步索引清理。

## 4. Evolution Change Budget
每次改进作为 ChangeProposal：baseline/version、target、hypothesis、scope、dependencies、risk、cost_cap、traffic_cap、sample_plan、guardrails、rollback/compensation、owner、expiry。审批与评测结果绑定 hash；候选不能修改测试集、rubric、预算、安全边界或自己的批准。状态 DRAFT→REVIEW→EXPERIMENT→CANARY→ACTIVE/REJECTED；异常 QUARANTINED，回滚为独立登记动作。每个版本有限流量、并发和最大损失；具体比例由评测决定。相互影响的实验登记互斥组/共同基线，限制变更速率和生产同时变更数，避免混淆效果；不把同时改动后表现好当单一变更因果收益。

## 5. 复杂度、开放扩展与自举
定期清点 owner、消费者、维护成本、收益、失败、依赖和弃用计划；Agent 可提议自己岗位程序化，HR 依据业务证据转岗/缩减，不以调用次数考核。系统模板独立最小安装程序：初始化 Kernel/Founder/Company/数据库/基本策略，安装预置受限能力，创建 HR 等初始角色，执行自检；不依赖未创建的 HR 或 MCP 调用自身。扩展点保留 model/runtime/agent/retrieval/evaluation/workflow/storage/business adapter，内核控制接口不能被插件替换绕过。多公司、跨公司授权共享、模型蒸馏、市场模拟、能力市场属 C/D，明确租户、资产许可、兼容边界即可，禁止提前实现无实际消费者的复杂系统。

## 6. 验收
候选代码无法修改评测与生产；未授权依赖/版本拒绝发布；灰度失败暂停并反向查找全部产物；重试不重复发布；通过 M3 真实复用闭环；变更互斥和回滚测试；退役保留历史引用并移交责任。所有收益数据均待实测。


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。

---

<!-- engineering/API_SCOPE.md -->

# API / Schema 范围与兼容规则
受控内部 [任务准入、提交与验收](engineering/TASK_ADMISSION_AND_ACCEPTANCE.md) 补足从根契约到交付签收的服务调用；不向 Worker 公开通用状态写入。

OpenAPI 3.1 描述 12 个 M1 业务/事实命令、一个订阅开通命令及三个只读接口，路径为拟议内部规范；旧 API_SPECIFICATION 的资源式路径为概要，M1 实施仅采用本版路径。MCP 样例是 OPC 内部适配的候选工具描述，并非已注册服务或供应商实际接口。真实 MCP SDK/协议版本、outputSchema 兼容及服务鉴权须 M0 探测。所有 API 以认证 principal 和 company 为准，payload company 只能核对、不得自授权限。expected_version 对创建命令约定0；对有状态更新为目标实体当前版本；多实体资格在事务内额外校验。`ReconcileAction` 和 `SettleUsage` 属于事实命令，`expected_version` 可省略，提供时仅供审计；按 [晚到外部事实](engineering/FACT_INGESTION_PROTOCOL.md) 去重并在守卫内重读。返回200代表命令持久化/既有响应，不保证外部执行成功；result_ref 可查询（`GET /v1/results/{result_ref}` 按当前权限解析证据和明细引用），不得重发副作用。事件信封提供结构化引用，[读取与恢复契约](engineering/READ_AND_RECOVER.md) 定义订阅开通、授权基线分页、逐笔事实对账与接续游标；具体 event_type payload schema、跨组织路由/高级批准的完整对外接口和完整授权表尚待补齐，不能声称完整生产 API。错误码新增 RESOURCE_BUSY/INVALID_REQUEST/STALE_LEASE，不可仅因 retryable=true 盲目重发 Action。

费用收单、分摊和退款采用 [账单归属协议](engineering/BILL_ALLOCATION_PROTOCOL.md)。`AllocateUsage` 以应有的事实状态和分摊方案幂等约束保护，服务在公司守卫内重读。

`run.recover_lost` 属 Supervisor 内部受控命令，不新增 Worker 对外通用写入口。

---

<!-- engineering/BUDGET_ACCOUNTING_SPEC.md -->

# 根任务预算守恒与资源核算

按 company/account/period/resource unit 独立记账。货币为整数最小单位，Token/请求/GPU秒各自独立，禁止相互抵销。审批授权与实际资金可用性分别控制。

## 资金线与账户汇总

每个 envelope 按出资账户及单位拆独立资金线。对每条线，`actual` 是该线直接发生的净实际费用，`overage` 是其中未被该线授权承诺覆盖的部分，`funded_actual = actual - overage`。三者均可由唯一费用与冲正记录核查，`0 <= overage <= actual`。父线的 `delegated_caps` 等于直接子线 `cap` 之和。

```text
cap = free + delegated_caps + held + risk + funded_actual
root_commitment = sum(free + held + risk)                # 根子树所有资金线各一次
                = root.cap - sum(funded_actual)         # 同一棵树，不截断实际费用
account_headroom = limit - settled - committed - child_account_caps
available_to_authorize = 0 when frozen; otherwise max(0, account_headroom)
```

每个出资账户的 `committed` 汇总其根资金线的 `root_commitment`，`settled` 累计已归属的全部净实际费用（含超额）。超额作为实际费用的一部分展示与对账，账户净余量只扣一次。同一公司、期间和单位，已知费用净额＝已入账净额＋已核实且尚未入账的待分配净额。按唯一供应商事实统计，冲突证据不能再次计入；未核实的估计另列。归属只改变分类，不改变合计。此报告不自动授予或扣减尚未确定的出资账户额度。子账户实际费用进入其自身账本，父账户使用子账户额度承诺约束新分配。M1 维护支出也须经根资金线。

## 原子变更

- **分配和预留。** 父线从 `free` 向 `delegated_caps` 划转，子线同步增加 `cap/free`。预留把本线 `free` 转入 `held` 或 `risk`。联合资源、租约和预留同事务提交；余额不足全部回滚。
- **结算。** 服务在事务内从该笔费用绑定的预留记录读取可用的 `eligible_hold` 和 `eligible_risk`。同一笔账单先冲对应 `held`，再冲对应 `risk`，最后使用本资金线 `free`。确认最终账单完整后仅释放本次绑定占用的剩余部分；部分结算保留余额。未绑定的风险占用即使位于同一资金线也不得挪用。参考模型 `eligible_risk` 默认为 0，以兼容只有普通预留的调用。余量列为 `overage`。同事务记录全部 `actual` 并更新账户 `settled/committed`。不得借用其他预留、兄弟线或其他单位。发生超额时冻结该根及出资账户的新授权，已发生费用和已有风险继续对账。最终证据确认前保留其他未使用占用。
- **关闭。** 只有在受影响未决费用和风险已核清或显式转列后，才可释放该线占用。关闭按叶到根处理，子线在 `held/risk=0` 时退回自身未用 `free` 并等额减 `cap`，父线等额减 `delegated_caps` 并增加 `free`。保留子线与已消费额度的历史，父线不重复生成实际费用。根关闭后，未用额度退回账户并减 `cap`，已入账实际费用无需再次入账。
- **晚到与冲正。** 已关闭资金线的晚到正向费用全部计入该线 `actual/overage`，且完整入账户 `settled`，关闭状态和其他资金线占用保持原样。冲正使用新唯一凭证并引用原分摊记录，累计冲正不得超过原事实的对应分摊额。按原归属分别逆转出资覆盖与超额。冲正覆盖额时开放线恢复 `free`；已关闭线保持 `free=0` 并减 `cap`，沿已关闭的祖先等额减少 `cap/delegated_caps`，在首个开放祖先恢复 `free`，或在根已关闭时直接降低账户净支出。超额冲正只减少该事实的实际费用和超额。解除冻结需财务核实并显式授权。

## 验收算例

出资账户额度 100，根资金线额度 100，子线 A、B 各 50。A 有与账单关联的预留 50，B 仍预留 50。A 收到独立验证的费用 70 后，A 的 `actual=70`、`funded_actual=50`、`overage=20`。B 的 `held=50` 保持原值，根 `committed=50`，账户 `settled=70`、净余量为 −20，冻结新授权。若对 A 超额部分冲正 20，根承诺仍为 50，`settled=50`，并保留冻结待审查。

常规核算对照：账户额度 100、根额度 80、子线额度 40。子线预留 20、最终实际 12 后，根 `committed=68`，账户 `settled=12`，净余量为 20。子关闭退回 28 给父线，根承诺仍为 68。根关闭释放剩余承诺，账户净余量为 88。

多方出资采用固定资金线或经批准的确定性分摊，余数按账户 ID 排序分配。每次所有相关行加锁后统一提交。结算唯一键、冲突与待分配事实见 [晚到外部事实](engineering/FACT_INGESTION_PROTOCOL.md)。供应商配额单独预留。主模型、子 Agent、RAG、审核、重试及外部工具使用根任务或批准的维护资金线，QA、安全和核实资源独立保护。

费用总账每张供应商账单一行，分摊和冲正按预留逐行核算。收单、一次性归属与并发退款见 [账单归属协议](engineering/BILL_ALLOCATION_PROTOCOL.md)。

**父账户政策门禁。** 公司必须在开启分层账户新支出前明确并版本化：父额度是子树硬上限，还是各账户独立承担超额。未配置时仅启用单层账户，不猜测默认责任。候选测试：父额度100、唯一子额度50、子实际70、无其他占用；子树硬上限模式的父可授权上界为30，独立承担模式的上界为50（冻结可使实际可用更低）。无论哪种模式，子账户实际费用均只入总账一次。

---

<!-- engineering/DEPENDENCY_REVIEW.md -->

# 语义依赖与开发阻塞复核

工作包DAG为候选开发顺序，不把模块互相引用当成硬依赖。下面列出跨工作包、未被硬DAG先后关系覆盖的所有显式需求关联；需要责任人逐条判断为基础子集、软关联或真正硬依赖，若为硬依赖必须改DAG/拆分，M0不允许略过。`all`保留综合验收语义。原TASK-001包含完整跨组织路由，M1先建设基础任务，M2再验收其完整要求。M0规范/原型与M1产品实现分离。

| 需求 | 关联需求 | 本工作包 | 关联工作包 | 建议分类 | 分阶段交付 | 建议责任角色 | 签署状态 |
|---|---|---|---|---|---|---|---|
| SCH-001 | TASK-003 | PK05 | PK08 | 基础子集 | PK05 交付等待记录、释放执行槽与事件唤醒夹具；PK08 集成完整 Run/Action 转换。 | 调度、任务引擎 | 待签署 |
| SCH-004 | TASK-003 | PK05 | PK08 | 基础子集 | PK05 交付租约 epoch、过期回收及拒绝旧代提交的并发用例；PK08 接入恢复状态机。 | 调度、运行时 | 待签署 |
| SCH-005 | TASK-001 | PK06 | PK10 | 基础子集 | PK05 提供根/父/子任务标识与预算句柄，PK06 验证原子预留；PK10 验收跨组织往返。 | 账本、任务引擎 | 待签署 |
| MCP-004 | TASK-003 | PK07 | PK08 | 基础子集 | PK07 交付外部句柄、取消和 UNKNOWN 核实回执夹具；PK08 验收任务终态投影。 | 网关、运行时 | 待签署 |
| GOV-004 | TASK-003 | PK07 | PK08 | 基础子集 | PK07 交付命令去重、状态与 Outbox 同事务及重放夹具；PK08 验收完整转换守卫。 | 内核事务、任务引擎 | 待签署 |
| REV-004 | GOV-004 | PK01 | PK07 | 拆包建议 | PK01 交付 Outbox 唯一键、事件序号与事务原型；PK07 交付产品级去重与故障重放。 | 数据模型、内核事务 | 待签署 |
| REV-004 | REV-001 | PK01 | PK08 | 拆包建议 | PK01 交付状态字段、CAS 和合法转换约束夹具；PK08 交付恢复、取消、迟到结果的组合守卫。 | 数据模型、任务引擎 | 待签署 |
| REV-005 | GOV-002 | PK02 | PK04 | 软关联 | PK02 交付威胁模型、受限身份及拒绝路径的隔离原型；PK04 用实际授权链复测交集与委派。 | 安全、授权策略 | 待签署 |
| REV-005 | ENG-002 | PK02 | PK04 | 拆包建议 | PK02 交付隔离原型与越界负例；PK04 交付产品级跨租户 FK、RLS、出口 ACL 和集成证据。 | 沙盒安全、租户隔离 | 待签署 |

WGT-006改依赖ENG-001，REV-005改依赖ENG-002（M0隔离原型/M1产品实现）；SPEC-M030高级插件延后，ENG-003基础自举M1。该复核表尚未签署，不代表语义依赖已完全闭合。

---

<!-- engineering/DISPATCH_ATTEMPT_PROTOCOL.md -->

# 外部业务意图与派发尝试（M0/M1）

## 权威记录与不变量
Action 仍是公共协议中的逻辑业务意图，内部名 ActionIntent。`(company, capability, business_intent_key)` 唯一，绑定参数摘要、目的、目标、固定版本及原 task/step。尝试不是业务意图。每个 DispatchAttempt 有 `(company,action,attempt_no)`、独立 attempt_id、provider_key、commit_sequence、审批消耗引用、lease_epoch、stop_epoch、发送标记、证据、时间。ExternalEffect 保存经验证的供应商事实（provider account + receipt key 唯一）；Reconciliation 为只读查证记录，允许多次但不可重复计费；Compensation 为独立 ActionIntent，绑定被补偿对象而非改写旧事实。

## 命令边界
1. Prepare 规范化参数（版本固定的 canonical JSON，拒绝 NaN/重复键），记录 hash。重复键同 hash 返回原意图；异参拒绝。生产散列规范需 M0 统一测试向量。
2. Authorize（`action.commit`）：与 Step 准入预留分开执行。获取公司守卫后重新读取当前目标/计划版本、Task/Step/Run、有效租约及 epoch、完整 Grant 委派链及撤权代际、策略、精确审批绑定（参数 hash、固定能力版本、目标、额度、次数、期限）和已有 Reservation。首次通过时，原子消耗一次批准资格、生成 attempt、将 Action 更新为 `DISPATCH_INTENT`，同时写入命令回执、审计和 Outbox。相同认证主体和命令键以相同规范化业务参数重放时，返回原资格和结果引用，且按当前读取权限限制披露。同键异参拒绝。更换命令键不会为仍在处理的同一意图创建第二个 attempt。
3. Handoff：唯一受控出口在公司守卫域重查上述派发资格（已消耗的原批准核对绑定、期限、撤销和消费记录，无需第二次扣数），并在同一事务中取得该 attempt 的唯一发送资格、持久化 `HANDOFF_MARKED` 与 `handoff_at`，写审计和 Outbox。事务提交后才允许持有该资格的 dispatcher 发一次请求。标记提交是本地线性化点；在其后提交的停止可尝试中止尚未发出的请求，但必须按可能已发送盘点。标记后崩溃、超时或回执丢失均不得接管同一 attempt 再发。
4. 停止与恢复：在守卫域枚举 `DISPATCH_INTENT`、`DISPATCHED`、`UNKNOWN`、`MANUAL_REVIEW` 以及未决外部费用。原子确认 attempt 未标记且发送资格未被取得时，可关闭为 `NOT_SENT` 并取消 Action，释放可释放预留；若停止先于标记提交，旧代不得取得发送资格。已有交接标记但缺少接受确证时，Action 与 attempt 进入 `UNKNOWN`；有接受确证但未完成时保留 `DISPATCHED`，最终效果无法确定时转 `UNKNOWN`。无可查询证据进入 `MANUAL_REVIEW` 并保留风险预留。
5. Reconcile：独立 Reconciler 按 [晚到外部事实契约](engineering/FACT_INGESTION_PROTOCOL.md) 只查询和记录事实。旧 lease、旧业务授权和过时观察版本不阻断当前有权主体入账。可信回执可以按合法状态边更新 Action；矛盾证据、部分效果和无法归属的事实保留待查。终态不重开，无权以核实执行新动作、披露给已撤权主体或自行补偿。
6. Retry：只有确认无效果且此前 attempt 已关闭，或提供者明确保证同一 provider account/幂等域/参数 hash/有效时间窗内重复不新增效果时，才允许在同一 Action 下创建新 attempt。新 attempt 重新检查当前 task/lease/stop、grant、审批适用次数/期限、风险及预算。首次审批使用次数代表一次逻辑派发授权；若原批准明确覆盖同意图安全重试则复用其记录，否则申请新批准。不可用新 provider key 规避 UNKNOWN。达到最大尝试次数或剩余安全时间不足转人工，不再发送。已有终态不可重开。
   创建新 attempt 前，在公司守卫内重新读取 Action、全部既有 attempt、`external_effect`、`provider_fact_inbox` 和核实记录（含按供应商稳定关联键匹配的待查事实）。重算安全重试依据；发现完整成功回执时停止创建并交有当前权限的 Reconciler 收敛。存在未决冲突、部分效果或可能相关的未归属回执时暂停派发，先核实。检查、扣数、建 attempt 同事务。若新 attempt 先提交，handoff 在同一锁域再查效果；前次成功已证实时关闭尚未交接的新 attempt 为 `NOT_SENT`，Action 由 Reconciler 按当前边收敛。已经标记的尝试逐一核实，保留风险。
7. Compensation：新意图、新授权、新费用；原成功事实仍存在。补偿完成后聚合视图展示 compensated，不把它伪装成从未发生。不可逆后果由有权主体处理。

## 消耗后撤销

Policy service 在公司守卫内验证当前撤销权限，按 `(company_id,approval_id)` 写唯一 `approval_revocation`、审计和 Outbox。重复撤销返回原记录。单次批准已 `EXHAUSTED` 时保留该终态、`remaining=0` 及原 attempt 的消费引用和提交序号；`ACTIVE` 的批准按既有边进入 `REVOKED`。所有创建、批准复用与交接在同一守卫内查询该记录。撤销先提交且 attempt 未标记时，禁止取得发送资格，关闭为 `NOT_SENT`；只有此前各 attempt 也已排除效果才可取消 Action 并释放相应占用。交接先提交则保留标记，继续只读核实及风险记账。事务序列化失败时从取得守卫处重试，时间戳不裁决胜负。

## 恢复序列
| 注入点 | 恢复 |
|---|---|
| 保存意图前崩溃 | 幂等请求重新准备 |
| 授权提交后、交接标记前 | 在同一守卫域取消为 `NOT_SENT`，或按当前资格继续原 attempt |
| 交接标记后、发送前崩溃 | 保守 UNKNOWN，查证 |
| 远端成功、回执丢失 | 查询并记录事实，不重发 |
| 已停止后收到回执 | 只记录外部事实和费用，不恢复业务权限 |
| 供应商查询不可用或幂等过期 | 人工核实、保留风险 |

禁止用数据库事务模拟远端 exactly-once。实际供应商能力必须通过 M0 探测，默认不支持安全重试。开发门禁见 GATE_TESTS。

---

<!-- engineering/GATE_TESTS.md -->

# 可验证开发门禁

下面是实际工程测试的待实现清单，纯 Python 参考模型仅覆盖若干算法断言；不替代 PostgreSQL/网络/安全/商业验证。每个用例记录代码版本、配置、seed、初始状态、操作轨迹、DB快照、外部模拟计数与证据。失败即门禁不通过；测试不可由被评测Agent自行修改。

| ID | 门 | 操作/故障 | 通过断言 |
|---|---|---|---|
| G01 | M0 | 新PG实例应用DDL，重复迁移/回滚 | 按版本明确成功或拒绝，无遗留半表 |
| G02 | M0 | 同公司与跨公司请求，RLS与角色负例 | 跨租户读写、FK与数据出口拒绝 |
| G03 | M0 | 外部MCP/Codex逐项探测 | 实际支持/不支持/未知矩阵，失败安全降级 |
| G04 | M0 | 不可信沙盒访问密钥/网络/宿主/其他项目 | 所有未授权访问拒绝并记录 |
| G05 | M1 | 两并发Worker claim同Step | 仅一个有效lease及原子预算 |
| G06 | M1 | 两支出争抢最后一元 | 总授权不超限、失败无残留 |
| G07 | M1 | 父子分配/多方出资失败；根100，A/B各50，A实付70且B仍预留50 | 失败全回滚；A超额20、B占用50保留、根承诺50、账户净余量−20并冻结 |
| G08 | M1 | 旧 Worker 迟交业务结果；stop 抢先更新版本后核实回执；两个命令键核实同回执 | 旧业务结果拒绝；有效独立核实照常，效果只入一次；矛盾证据待查且终态不重开 |
| G09 | M1 | 远端成功回执丢失 | UNKNOWN核实，外部效果计数为一或未决人工 |
| G10 | M1 | 在交接标记前/后崩溃；同命令重复提交 | 标记前可关闭为 NOT_SENT；标记后进入核实，同 attempt 零重发；批准次数只减一次 |
| G11 | M1 | stop 与 commit / 交接标记竞争 | stop 先提交则无旧代新资格；标记先提交则纳入盘点；列出未决 Action 与费用、保留晚到证据 |
| G12 | M1 | 过滤版本跳号、同版本多事件、流内真缺口、断链或 rebase | 仅补同 stream 序号；回填逐笔 Action/费用再推进游标；重放无重复费用或外部写，终态不复活 |
| G13 | M1 | 版本变化、重复/异参账单、乱序最终标记、结账后晚到、授权冲正 | 同义凭证一次入账，冲突留证；确认完整前保留占用；关闭后全额记超额，按原分摊冲正 |
| G14 | M1 | 权重100但未授权 | 拒绝；T0候选未被覆盖 |
| G15 | M1 | 不同Step、无合格Profile | 分别选配置；无候选显式失败 |
| G16 | M1 | Context 超窗；Grant 有效但来源撤回、失效通知积压且旧缓存命中；权威来源查询不可用 | 固定治理信息不裁剪；缓存和派生物零受影响字节出站，流下一块阻断，留下拒绝审计 |
| G17 | M2 | 递归组织跨分支REQUEST、HR派生 | LCA 返回链完整；无服务区分必需与可选；改派不改 owner，正式移交 CAS，HR 不自授。见 [G17 七项用例](engineering/ORG_CONTROL_CASES.md) |
| G18 | M3 | 同一重复步骤分别提供合格目录命中和未命中；对未命中提案先拒绝再授权；候选尝试写生产/修改评测 | 命中锁定版本复用，零研发派发；未命中保存检索与排除理由，仅获授权后启动隔离 Codex；越界写入被阻断，QA 独立 |
| G19 | M3 | 首批独立晋升，第二批真实资料交付；另测丢弃输出和坏版本撤回 | 从第二批根验收通过的草稿反查采用的 Tool 输出、实际加载的 Skill 版本、真实 MCP 调用和首批批准构建 hash；丢弃输出判复用失败。撤回后新任务经已验证版本或原流程完成根验收，在途逐项处置 |
| G20 | M3 | A 单 Agent+MCP、B 固定多 Agent、C 可进化 OPC、冻结 C 同任务集配对 | 各臂独立资产与预算，冻结 C 禁止学习晋升；预登记质量非劣界及收益门槛，分冷/热期及全窗口报告全成本、人工分钟与失败分母，零合格报告损失；M3 净收益不计 M4 收入。见[验收场景](engineering/MVP_EVIDENCE_CHAIN.md) |
| G21 | M4 | 备份恢复、旧站复活、在途账单 | 旧凭证失效，业务状态与事实对账，RTO/RPO实际报告 |
| G22 | M4 | 客户承诺、收入与退款 | 真实授权、实际到账/结算可区分，不用模拟当收入 |

所有 G01..G22 当前未执行。参考模型 unittest 的通过只证明该有限模型上的示例逻辑。

G07/G13 的可复查样例和期望见 [账单验收场景](engineering/BILL_ALLOCATION_PROTOCOL.md)。运行证据须同时核对总账、各预留与资金线、待分配事实、累计退款和审计。

G13 增加账实核对负例：事实 100、账单与分摊合计 90；同值错单位；退款指向另一笔同币种原单；仅标 `APPLIED`、仅有账单、指向他账；事后改写金额。错误事务必须回滚，保留原始凭证及先前待分配或已入账状态。正例分别交换账单与应用指针的写入顺序。

G07：专属风险预留 10 从实际收费 10 转为已结算，预期 risk=0、actual=10、overage=0，无新增冻结。G13：重放拆为 7/3 的已入账退款，验证新增行数为零、退款明细仍为一条、原分摊已退仍为 7/3。数据库夹具见 [退款重放](engineering/tests/refund_replay.sql)，在已安装候选 DDL 的一次性测试库执行。

全书审查补充：G09/G11 分别覆盖 RETRY_READY 时晚到成功回执，以及最后一次批准耗尽后、交接前的独立撤销。G16 要求两个来源的派生产物能逐项反查：只撤回其一，受影响缓存和产物禁止出站，对照产物可读。数据库来源继承夹具见 [产物来源测试](engineering/tests/artifact_lineage.sql)，不替代真实出口门禁。G12 补测 [读取与恢复](engineering/READ_AND_RECOVER.md) 的断线及撤权分页。

增补业务分支见 [R1/S1/H1 场景](engineering/REWORK_SHARING_HOLDOUT.md)：M1 G08 验根退回与失租恢复分流；M2 G17 验跨根撤订后的服务资格；M3 G19/G20 验封存、曝光判废与配对重跑。三项运行门禁均待执行。

G08 增补运行中范围变更、拒绝与旧资格拒绝；G17 增补兼容/不兼容的并发首次请求与创建失败回滚。场景和验收界限见 [R2/S2](engineering/SCOPE_AND_SERVICE_ADMISSION.md)。

G05/G08 增加 [同轮失租恢复](engineering/LEASE_RECOVERY.md)：同时接管去重、过时提交拒绝、真实效果未核实不重发，以及恢复后到领取前的停止。

G05/G08 增补：继任决定已经登记，但领取前已取消；用相同继任者尝试领取，预期活动租约、资源占用和派发事件增量均为零。正常 ADMITTED/RUNNING 与合法唤醒对照均可领取，裸唤醒不得提交。

---

<!-- engineering/P1_PROTOCOLS.md -->

# 后续专项协议（设计先行，非首版全部实现）

## 动态计划修订
PlanRevision 包含 old/new immutable version、差异、原因、失效任务、可复用 artifact/hash、剩余依赖/预算、验收差异、审批映射。提案→影响分析→授权→原子切换 current plan→旧任务停止新副作用→在途核实→新 DAG 准入。复用产物需验证来源、权限、有效期及兼容性；旧审批不得默认继承。已产生事实与费用不能回滚。版本数、尝试预算与截止时间不重置；无可行方案交负责人。验收：在步骤中途改目标，迟到旧结果不能被新计划采纳，复用合法 artifact 但不继承旧审批。

## MCP 服务生命周期
ServiceInstance: capability_version、artifact_hash、transport、provider endpoint、runtime identity、health、consumer_count、quota、startup deadline、egress policy。REGISTERED→STARTING→READY→DRAINING→STOPPED/FAILED；只 READY 且版本批准的实例可分配。常驻/按需/远程/实验分别配置隔离和计量；启动由可信服务管理器控制，不将密钥传给模型。停止先阻止新租约、等待或核实在途，再终止；消费者引用计数与 lease 独立。灰度时新旧版本并行，健康失败熔断，不支持自动恢复则人工处理。验收：实例崩溃/版本不兼容/消费者未退出/网络隔离测试。外部服务不假定可控制启停。

## 供应商权益
ProviderEntitlement: provider_account、plan_ref、resource_unit、period/reset_at、limit、observed_remaining、observed_at、confidence、reservations、priority_reserve、data policy。账单与权益不同；订阅成本按批准口径分摊，边际成本不等于稀缺资源机会成本。未知额度按保守限额，账户共享遵守实际服务条款；限流后有界退避，禁止绕过限额。保护故障恢复及高价值任务额度。验收：额度耗尽、恢复时间变更、未计费调用、账单延迟、应急优先。供应商实际配额接口待验证。

## 责任移交
Handover: old/new principal、org/project、effective_time、task/asset/decision/commitment refs、知识范围、grant diff、acceptance、unresolved facts。提案→独立检查→新主体确认→守卫事务切换 owner 并撤销旧责任资格→重新授权→核实未完成动作→完成。Task 使用 TRANSFER：原主体发起或确认，新主体明确接受；事务按 transfer_id 去重并校验 expected_version 与当前 accountable_owner。切换前（含拒收、超时）原主体仍是唯一负责人；成功后新主体是唯一负责人，旧责任资格原子失效。重放同一确认复用回执，竞争移交只允许一个版本校验成功。控制台 reassign 只更换 Step 执行租约，移交最终责任也不自动颁发新租约。在途外部事实由 Reconciler 继续核实。新主体只取得必要权限，不复制旧主体全量记忆或密钥。验收：旧主体提交被拒，新主体能看到授权任务，未决客户承诺不丢失。

## 经营规则
Constitution > Policy > BusinessRule/SOP > Skill > Preference；BusinessRule 采用类型化输入、可判定谓词、版本、生效时间、scope、优先级、来源、owner、验收和变更审批。硬规则由可信规则执行器判断；LLM 可提出解释不能覆盖拒绝。冲突不可简单取平均；无可行结果返回需裁决。SOP 是过程，Skill 是认知方法，不能自行改经营政策。禁止任意 eval 动态规则；有限表达式及 schema 优先。验收：退款/定价/发布限制、时间边界、版本更新和冲突。

## 自研系统边界
Production 只运行批准构建与固定配置；Development 隔离 worktree、测试数据、临时授权、无生产凭证；Recovery 独立可信控制与备份，Agent 无管理权限。自动研发仅提交候选补丁，测试集与发布签名由独立主体持有。依赖锁、SBOM、许可证、漏洞扫描、签名与可复现构建按风险门禁，核心治理修改需创始人批准。恢复凭证不进入 RAG 或普通日志；停机时安全控制仍可用。验收：候选代码试图写生产/修改评测/读恢复密钥均失败；新版本失败可隔离并恢复旧版本，数据和外部动作另行核实。

同一返工轮可在不改目标、计划、许可边界和验收的前提下追加范围批准；超出条件时仍须走 PlanRevision。参见 [R2](engineering/SCOPE_AND_SERVICE_ADMISSION.md)。

---

<!-- engineering/README.md -->

# v1.2 工程基线候选

本目录是 M0 详细工程设计候选，不是产品实现。优先级：系统宪法和有效治理政策 > 已批准 ADR > 本轮明确修订的工程契约及机器可读规范 > 原模块概要。冲突须阻塞并登记，不得靠 Agent 自行选边。下述 DDL、API、Schema 与参考算法只覆盖 M0/M1 最小闭环；高级业务、RAG、组织等仍由原模块保留设计边界。未获冻结批准，未运行真实系统。

- [任务准入与独立验收](engineering/TASK_ADMISSION_AND_ACCEPTANCE.md)、[授权读取与恢复](engineering/READ_AND_RECOVER.md)、[组织控制](engineering/ORG_CONTROL_CASES.md)。
- [派发与恢复](engineering/DISPATCH_ATTEMPT_PROTOCOL.md)、[跨实体不变量](engineering/CROSS_ENTITY_INVARIANTS.yaml)
- [预算核算](engineering/BUDGET_ACCOUNTING_SPEC.md)、[晚到外部事实](engineering/FACT_INGESTION_PROTOCOL.md)、[权重算法](engineering/WEIGHT_SCORING_ALGORITHM.md)
- [数据库](engineering/CORE_SCHEMA.sql)、[事务锁序](engineering/TRANSACTIONS.md)、[接口](engineering/OPENAPI.yaml)、[Schemas](engineering/schemas)
- [开发依赖](engineering/DEVELOPMENT_DAG.yaml)、[验收门禁](engineering/GATE_TESTS.md)、[专项扩展](engineering/P1_PROTOCOLS.md)
- `python -m unittest discover -s engineering/tests -v` 仅运行纯 Python 参考模型；生产集成测试另行实施。

[账单接收、分摊和冲正](engineering/BILL_ALLOCATION_PROTOCOL.md) 定义费用事实和财务归属的命令与数据约束。

---

<!-- engineering/TRANSACTIONS.md -->

# M0/M1 PostgreSQL 事务与迁移契约

采用 PostgreSQL 作为唯一权威业务状态的候选决定（ADR-0016），先模块化单体。Temporal 后续可编排，不能成为第二任务/预算/授权权威。`CORE_SCHEMA.sql` 是首个最小结构候选，本版 DDL 验证见 [文档验证报告](DOCUMENT_VERIFICATION.md)，候选只覆盖单公司逻辑隔离、根预算、Step、lease、action、审批、事实、usage、artifact、命令及 outbox。高级目标/组织/知识/调度画像和子账户完整表由后续迁移扩展，不能宣称完整生产 DDL。所有业务写必须经受控命令服务；SQL 约束不是完整授权机制。

## 锁与事务
M1 为正确性优先，在每个 company 的守卫行 `company_guard` 上 `SELECT ... FOR UPDATE` 串行化全部核心写命令；随后按类型及 UUID 字节序锁定 account→funding envelope（祖先到叶）→task→step/run/lease→approval→action/attempt→reservation→provider fact/usage。任何需要跨公司事务的操作在 M1 拒绝。短事务 READ COMMITTED，获取守卫后重新读所有资格，CAS expected_version、DB clock 和 lease epoch，所有更新/审计/outbox 一次提交；死锁/序列化错误有界重试，仅限无网络副作用事务。后续细粒度锁是独立 ADR 和并发压测，不在第一版绕开。读需同租户及当前 grant，RLS 作为附加防御。每次事务设置 app.company_id（经验证服务身份；连接池 checkout/rollback/reset）；禁止模型拿 DB 凭证。生产服务角色非 owner/无 BYPASSRLS，管理员和恢复单独审计。

受控内部准入与完成命令见 [单任务事务边界](engineering/TASK_ADMISSION_AND_ACCEPTANCE.md)。

## 命令
- `step.claim`: 校验 root active、deps、manifest、profile、policy/data、stop、epoch、预算；新 lease/预留/状态/事件同事务。失败全部回滚。等待释放推理槽，外部仍占资源直到确认。数据库约束不代替祖先额度/环检测；递归修改由守卫域命令检查。
- `action.commit`: 在已完成 Step 预留的前提下，按 [派发尝试协议](engineering/DISPATCH_ATTEMPT_PROTOCOL.md) 原子复查现有资格、消耗批准、登记 attempt、命令回执、审计和 Outbox。受控出口在同一守卫域持久化唯一发送资格，事务外才允许发请求。
- `usage.settle` 与 `action.reconcile`: 按 [晚到事实契约](engineering/FACT_INGESTION_PROTOCOL.md) 在公司守卫内重读、双层去重、保留事实并应用合法投影。过时观察版本、业务停止和旧 lease 不拒收可信事实。额度覆盖、超额和未归属费用分别按 [资金线规则](engineering/BUDGET_ACCOUNTING_SPEC.md) 处理。
- `scope.stop`: 在同一公司守卫域递增 stop epoch，阻断旧代取得发送资格，记录可能在途的 attempt、Action 与费用。按是否已取得发送资格分类，后续核实保留历史。M1 支持公司级 stop。
- `outbox`: 守卫行内递增的公司 `source_sequence` 仅供服务端读取。经权限及过滤后的订阅保存独立的稳定 `stream_sequence` 和游标映射，公开 API 不披露源序号。Inbox 去重、消费结果、逐笔事实和游标推进同事务提交。订阅映射持久化与保留期须在 M0 定型，详见 [事件协议](specifications/EVENT_PROTOCOL.md)。

## 迁移
先 PostgreSQL 版本/扩展实测；M0 以临时实例 apply DDL、回滚重建测试；所有版本化迁移 expand/backfill/validate/switch/contract，禁止覆盖历史事实。备份恢复须隔离旧现场、重放撤权与账单、独立恢复 epoch。恢复前禁止外部写。所有 API 输入按 schema 验证，server 计算 hash、版本及费用，禁止信任模型提交的估计或权限字段。DDL/API 验证通过才进入 M1。

费用归属以公司守卫串行，账单头、全部分摊、冲正余额占用、预算投影、审计和 Outbox 一次提交。独立收单成功后，归属失败保留待分配事实。见 [账单事务](engineering/BILL_ALLOCATION_PROTOCOL.md)。

`rework.amend_scope` 与 `service.match_or_create` 均在公司守卫内读取当前版本。前者追加顺序决定记录；后者在同一事务匹配工作键、建独立根（仅未命中）、登记订阅和首次启动 Outbox。详见 [事务与竞态用例](engineering/SCOPE_AND_SERVICE_ADMISSION.md)。

`run.recover_lost` 在公司守卫下按旧 Run/失租事件判重，原子登记继任、Step 恢复决定及 Outbox。命令不领取租约、不新发网请求，详见 [恢复事务](engineering/LEASE_RECOVERY.md)。

领取活动租约和取消 Run 同取公司守卫；插入前锁 Run 并实行 [当前状态白名单及唤醒事务](engineering/LEASE_RECOVERY.md)。同一领取事务内的资源、epoch、审计成功事件及 Outbox 不可部分提交。

---

<!-- engineering/WEIGHT_SCORING_ALGORITHM.md -->

# M1 可解释的静态加权算法

高性能解决决策和未知，低成本执行重复工作，T0 用已验证程序；这是用户明确方向。以下数值、公式为候选实现，可版本化配置，并非模型实测。决策意见权重与执行权重不同，不能提升权限。

## 输入及硬约束
TaskAssessment: required_capabilities（各0..100）、T0..T5、风险、紧急、价值、置信度、quality_floor、deadline、root envelope。ExecutionProfile: Agent 专业画像、模型画像、信任/评测覆盖、技能/工具/上下文版本、适配度、同业务质量下界、成本与延迟上界、数据许可。质量下界来自独立验证，未知视为不具备质量资格；只允许低风险离线探索单独预算。T0 候选 union 到候选集，不能覆盖。T5 可直接使用高端配置，不必先失败。风险决定审批/审核，非复杂度加权抵消。

过滤：有效 grant/data/tenant/provider/region、所需特性和最低能力逐项满足、版本有效、质量下界>=floor、尾延迟（含排队/审核）<=deadline、完整预算与资源可行。没有候选返回 NO_FEASIBLE_PROFILE，禁止静默降低标准。

## 排序
能力匹配 C = Σ(task domain importance × min(agent domain score, profile evaluated domain score))/Σimportance；不以模型品牌代替业务评测。模型能力 M 为所需领域的独立模型能力加权，T0 使用确定性实现的验证画像。T=独立可靠性下界×100；A=上下文/技能/项目匹配度；固定权重默认 wC=35,wM=25,wT=25,wA=15（建议值）。归一化到100：`fit=(35*C+25*M+25*T+15*A)/100`。M1 以规则配置的 fit_min 为软匹配阈值（达到质量门槛但不达 fit_min 时返回可解释需复核，不擅自改硬约束）。默认样例阈值70，仅用于参考测试。期望全成本 E = 推理+检索+工具+审核+失败概率上界×返工/恢复费用+预计延迟损失+稀缺配额机会成本；未能估计费用的配置拒绝或有明确风险授权。按 (E升序, fit降序, 质量余量降序, 稳定profile_id升序) 选取；预算锁竞争失败重算。注意 fit 不替代质量下界，经济选择在通过所有门槛后才进行。权重变更记录作用域/版本/有效期，运行配置固定但权限撤销实时生效。

例：高端 0.99质量下界、成本140分、fit95；轻量+Skill 0.97、成本15分、fit87；廉价 0.78、成本2分、fit65。quality_floor=.95 时选第二；如果高端方案有明显更高质量价值，则任务契约提高质量门槛或改变经批准的总成本目标。不可因廉价模型自评通过而更改分数。

## 运行学习
先规则→历史数据→Execution RAG→受控实验。评价隔离、样本置信度、漂移、冷却期、最低改善、低风险探索、迟延业务反馈、全成本及团队协作归因均遵循原模块。记录所有候选、硬拒绝理由、质量证据版本、分量、归一化权重、成本和选择概率（若探索）。Profile 版本重大变化不直接继承旧评分。升级先诊断信息/工具/能力，仍受根预算、尝试次数和 SLA 约束。

---

<!-- specifications/ACCEPTANCE_MATRIX.md -->

# 逐需求验收矩阵 v1.2

全部运行验收未执行。

历史备注：旧材料称 12 类消息、17 项操作。当前登记与验收逐名核对 M04 的 11 类任务消息与 M05 的 16 项 Harness 操作，见 [协议枚举](engineering/PROTOCOL_ENUMS.yaml)。

| 用例 | 需求 | 场景/断言 | 状态 |
|---|---|---|---|
| AC-ORG-001 | ORG-001 | 创建多级树并拒绝组织环 | 未执行 |
| AC-ORG-002 | ORG-002 | 越过自治范围时拒绝并升级 | 未执行 |
| AC-ORG-003 | ORG-003 | G17：媒体组织提交重复劳动证据，经共同上级下派产品/研发；保留 owner 和 return_to，结果沿返回链交原请求方独立验收。 | 未执行 |
| AC-ORG-004 | ORG-004 | 无显式许可时仍走层级路由 | 未执行 |
| AC-ORG-005 | ORG-005 | 修改组织边不隐式授予资产权限 | 未执行 |
| AC-HR-001 | HR-001 | 能力缺口触发受限派生且有业务理由 | 未执行 |
| AC-HR-002 | HR-002 | 退役保留任务/资产归属并可追踪 | 未执行 |
| AC-AGT-001 | AGT-001 | 实例重启不改变身份，重试不覆盖旧 Run | 未执行 |
| AC-AGT-002 | AGT-002 | 配置不能自授新权限 | 未执行 |
| AC-AGT-003 | AGT-003 | 临时实例销毁后资产仍可访问和审计 | 未执行 |
| AC-RUN-001 | RUN-001 | 无进展或超额触发停止，不无限推理 | 未执行 |
| AC-RUN-002 | RUN-002 | 执行者失联后恢复不产生两个合法提交者 | 未执行 |
| AC-RUN-003 | RUN-003 | 重复投递只生效一次，越权读取拒绝 | 未执行 |
| AC-GOAL-001 | GOAL-001 | 子任务优化不能改写根验收 | 未执行 |
| AC-TASK-001 | TASK-001 | 路由、重试和结果均可关联同一根任务 | 未执行 |
| AC-TASK-002 | TASK-002 | 逐名核对 M04 的 11 类消息及状态、权限、失败契约；拒绝非法 TRANSFER/RESULT。G17-04：必需依赖未满足时拒绝 READY 准入，迟到回执不能重开已取消任务。 | 未执行 |
| AC-TASK-003 | TASK-003 | 外部超时不会被误报为失败并盲目重试 根验收退回后只生成新轮需重做的 Step；重复退回只开一轮，旧轮产物与终态保留。 同轮扩围须追加有权决定，重复/竞争提案不重复授权；改变根条件走计划修订。 | 未执行 |
| AC-TASK-004 | TASK-004 | 循环请求停止且保留失败原因 | 未执行 |
| AC-SCH-001 | SCH-001 | 等待外部任务不长期占用执行槽位 | 未执行 |
| AC-SCH-002 | SCH-002 | 程序步骤不被迫消耗模型推理 | 未执行 |
| AC-SCH-003 | SCH-003 | 亲和性不能绕过硬过滤 | 未执行 |
| AC-SCH-004 | SCH-004 | 租约换代后旧实例写入被拒绝 同轮失租保持 ACTIVE、原 Step 与原轮；并发接替唯一，旧 Worker 无提交资格，恢复决定本身不重新派发。 | 未执行 |
| AC-SCH-005 | SCH-005 | 并发预留不能使已承诺额度超过上限 | 未执行 |
| AC-SCH-006 | SCH-006 | 高优先级等待链可推进且不永久提权 | 未执行 |
| AC-SCH-007 | SCH-007 | 拥塞可见且低优先级不无限饿死 | 未执行 |
| AC-SCH-008 | SCH-008 | 一个消费者取消不伤害其他消费者 跨根默认只复用已验收产物；显式共享在途服务须独立根与授权，原请求根退出不得隐式转移权限或资金。 两个兼容的跨根首次请求仅建一份可加入工作和两份订阅；不兼容用途不合并。 | 未执行 |
| AC-SCH-009 | SCH-009 | 输家不能提交或发布，全部成本被记录 | 未执行 |
| AC-MOD-001 | MOD-001 | 与固定策略做同任务质量/成本对照 | 未执行 |
| AC-CTX-001 | CTX-001 | 新实例可从契约及资产继续未完任务 | 未执行 |
| AC-CTX-002 | CTX-002 | 窗口受限时仍保留硬约束和验收引用 | 未执行 |
| AC-CTX-003 | CTX-003 | 压缩可回查；权限变化后缓存不可越权命中 | 未执行 |
| AC-MEM-001 | MEM-001 | 旧记忆不能覆盖已撤销授权或当前预算 | 未执行 |
| AC-MEM-002 | MEM-002 | 未经验证内容不会伪装成已确认事实 | 未执行 |
| AC-MEM-003 | MEM-003 | 撤回来源后衍生记忆和缓存被定位并失效 | 未执行 |
| AC-MEM-004 | MEM-004 | 到期预测和真实结果可比，不改写历史预测 | 未执行 |
| AC-RAG-001 | RAG-001 | 结果可追溯且不能泄漏未授权证据 | 未执行 |
| AC-RAG-002 | RAG-002 | 精确实时状态不依赖语义相似检索 | 未执行 |
| AC-RAG-003 | RAG-003 | 越权片段不进入候选或模型上下文 | 未执行 |
| AC-RAG-004 | RAG-004 | 证据不足明确报告而非无限检索 | 未执行 |
| AC-RAG-005 | RAG-005 | 旧策略必须通过当前权限和版本校验 | 未执行 |
| AC-MCP-001 | MCP-001 | 非 MCP 接入也经过相同权限与审计 | 未执行 |
| AC-MCP-002 | MCP-002 | 未注册/越权调用拒绝且留证 | 未执行 |
| AC-MCP-003 | MCP-003 | 注册工具不能修改内核授权 | 未执行 |
| AC-MCP-004 | MCP-004 | 不支持恢复时明确失败语义，取消需核实 | 未执行 |
| AC-DEV-001 | DEV-001 | 可追溯运行产物和结果回原组织 | 未执行 |
| AC-DEV-002 | DEV-002 | 当前官方资料与最小实测形成能力矩阵 | 未执行 |
| AC-EVO-001 | EVO-001 | G17：媒体组织提交重复劳动证据，经共同上级下派产品/研发；保留 owner 和 return_to，结果沿返回链交原请求方独立验收。G18：目录命中已授权、版本兼容且满足验收的能力时直接复用，记录所选版本，研发任务和沙盒构建新增数为零；未命中保存检索及排除理由，拒批时零研发派发，获批后才启动隔离 Codex，阻断候选写生产或改评测，由独立 QA 验收。 | 未执行 |
| AC-EVO-002 | EVO-002 | G19：从下一批根验收通过的草稿反查实际采用的工具输出、加载的 Skill 版本、真实 MCP 回执和首批批准构建 hash；仅注册、发现或调用后丢弃输出均计零。撤回后逐项处置在途结果，新任务回退至已验证版本或原流程并通过根验收。 | 未执行 |
| AC-EVO-003 | EVO-003 | G18：目录命中已授权、版本兼容且满足验收的能力时直接复用，记录所选版本，研发任务和沙盒构建新增数为零；未命中保存检索及排除理由，拒批时零研发派发，获批后才启动隔离 Codex，阻断候选写生产或改评测，由独立 QA 验收。 | 未执行 |
| AC-EVO-004 | EVO-004 | G19：从下一批根验收通过的草稿反查实际采用的工具输出、加载的 Skill 版本、真实 MCP 回执和首批批准构建 hash；仅注册、发现或调用后丢弃输出均计零。撤回后逐项处置在途结果，新任务回退至已验证版本或原流程并通过根验收。 | 未执行 |
| AC-EVO-005 | EVO-005 | 候选能力不能自行修改授权或验收 | 未执行 |
| AC-EVO-006 | EVO-006 | 回放不触发真实副作用，记录基准差异 | 未执行 |
| AC-ASSET-001 | ASSET-001 | 删除实例不删除企业产物与来源 | 未执行 |
| AC-GOV-001 | GOV-001 | 停止后拒绝新副作用并核实在途动作 | 未执行 |
| AC-GOV-002 | GOV-002 | 委派和工具调用不能洗掉原始限制 | 未执行 |
| AC-GOV-003 | GOV-003 | 批准后改参不能复用旧批准 | 未执行 |
| AC-GOV-004 | GOV-004 | 故障重放不会重复登记同一结果 | 未执行 |
| AC-GOV-005 | GOV-005 | 超时后查询确认已成功时不重复执行 | 未执行 |
| AC-GOV-006 | GOV-006 | 恢复后状态和资产可核对，目标值待定 | 未执行 |
| AC-GOV-007 | GOV-007 | 跨租户查询及缓存命中被拒绝 | 未执行 |
| AC-ECON-001 | ECON-001 | 研发验证维护与人工分钟进入比较 | 未执行 |
| AC-ECON-002 | ECON-002 | 无价值能力可合并或退役且保留依据 | 未执行 |
| AC-MVP-001 | MVP-001 | G17：媒体组织提交重复劳动证据，经共同上级下派产品/研发；保留 owner 和 return_to，结果沿返回链交原请求方独立验收。G18：目录命中已授权、版本兼容且满足验收的能力时直接复用，记录所选版本，研发任务和沙盒构建新增数为零；未命中保存检索及排除理由，拒批时零研发派发，获批后才启动隔离 Codex，阻断候选写生产或改评测，由独立 QA 验收。G19：从下一批根验收通过的草稿反查实际采用的工具输出、加载的 Skill 版本、真实 MCP 回执和首批批准构建 hash；仅注册、发现或调用后丢弃输出均计零。撤回后逐项处置在途结果，新任务回退至已验证版本或原流程并通过根验收。 | 未执行 |
| AC-MVP-002 | MVP-002 | G20：同一冻结任务集比较 A 单 Agent、B 固定多 Agent、C OPC 与冻结进化的 C；隔离资产、缓存、学习数据和预算，冻结 C 禁止学习晋升；预登记质量非劣界和收益门槛。分报冷启动、热复用和全窗口的研发、维护、返工全成本及人工分钟；失败计入分母，零合格报告损失，M3 净收益不计 M4 收入。 第二批输入与答案分域封存，冻结前研发不可见，曝光后保留调试成本并用未曝光批次重跑。 | 未执行 |
| AC-TECH-001 | TECH-001 | 按事务、租约、Outbox 和恢复需求验证 | 未执行 |
| AC-TECH-002 | TECH-002 | 示意数字与实测结果分栏且给证据 | 未执行 |
| AC-DOC-001 | DOC-001 | 历史要点覆盖且不存在已实现误报 | 未执行 |
| AC-WGT-R-001 | WGT-R-001 | 各领域能力分别记录样本/时间/区间，不能单分数代替全部能力 | 未执行 |
| AC-WGT-R-002 | WGT-R-002 | 结构输出/工具/语言/上下文/部署兼容分别筛选，缺项不静默通过 | 未执行 |
| AC-WGT-R-003 | WGT-R-003 | 确定性格式转换选 T0，复杂未知允许先诊断；标签不授予权限 | 未执行 |
| AC-WGT-R-004 | WGT-R-004 | 复杂规则由高能力生成，规则化批量由 Worker 执行并独立验证 | 未执行 |
| AC-WGT-R-005 | WGT-R-005 | 低复杂高风险付款仍走强授权，不以复杂度代替风险 | 未执行 |
| AC-WGT-R-006 | WGT-R-006 | 地域或预算不符的最强候选淘汰；无可行 profile 返回明确错误 | 未执行 |
| AC-WGT-R-007 | WGT-R-007 | 信息缺失先检索；能力不足才升级；降级后质量持续验证 | 未执行 |
| AC-WGT-R-008 | WGT-R-008 | 低成本输出未过冻结 rubric 不进入最终完成，返工成本入账 | 未执行 |
| AC-WGT-R-009 | WGT-R-009 | 旧策略选择可重建，人工修改有版本和原因且不回改历史 | 未执行 |
| AC-WGT-R-010 | WGT-R-010 | 冷启动无依据不填高分；漂移触发探测与重新评测 | 未执行 |
| AC-WGT-R-011 | WGT-R-011 | Package 中规则与异常明确，长期复用才晋升 Skill | 未执行 |
| AC-WGT-R-012 | WGT-R-012 | 能力/trust/优先级提高后，未获批准的 Publish 仍拒绝 | 未执行 |
| AC-INT-001 | INT-001 | 高能力身份无权动作被拒，authority 无隐式增量 | 未执行 |
| AC-INT-002 | INT-002 | 同复杂度不同风险任务采用不同授权审核 | 未执行 |
| AC-INT-003 | INT-003 | 超智能预算不能追加推理/候选，费用仍对账 | 未执行 |
| AC-INT-004 | INT-004 | 组合选择不由单一模型分数决定，Agent 与 Model 都兼容 | 未执行 |
| AC-INT-005 | INT-005 | 版本化 Profile 同时固定六类依赖并解释淘汰 | 未执行 |
| AC-INT-006 | INT-006 | 比价包含审核返工等待机会成本且质量/SLA 达界 | 未执行 |
| AC-INT-007 | INT-007 | 高峰时保底与应急配额仍可用 | 未执行 |
| AC-INT-008 | INT-008 | 不支持 reasoning 参数的模型不接收伪参数 | 未执行 |
| AC-INT-009 | INT-009 | 能力画像附样本量区间与分布，冷启动标未知 | 未执行 |
| AC-INT-010 | INT-010 | 同任务轻微分数变化不连续切换，记录 cooldown | 未执行 |
| AC-INT-011 | INT-011 | 已知稳定步骤降级后独立抽检，异常可恢复 | 未执行 |
| AC-INT-012 | INT-012 | 旧经验权限版本失效时不采用 | 未执行 |
| AC-INT-013 | INT-013 | 分别记录高级判断投入与后续复用净价值 | 未执行 |
| AC-INT-014 | INT-014 | 学习只在低风险额度内探索，保留冻结策略基线 | 未执行 |
| AC-SCH-EXT-001 | SCH-EXT-001 | 新证据触发重分类申请，执行者不能自行加预算 | 未执行 |
| AC-SCH-EXT-002 | SCH-EXT-002 | 所有子任务通过但根证据缺失时最终拒绝 | 未执行 |
| AC-SCH-EXT-003 | SCH-EXT-003 | 钱/CPU/GPU 联合预留，不出现持有等待死锁 | 未执行 |
| AC-SCH-EXT-004 | SCH-EXT-004 | 低层策略与上层冲突明确拒绝且不改变许可 | 未执行 |
| AC-SCH-EXT-005 | SCH-EXT-005 | 无历史任务用预置评测 Profile 并记录置信不足 | 未执行 |
| AC-EVA-EXT-001 | EVA-EXT-001 | 共同参与不表述因果收益，记录分摊假设和对照 | 未执行 |
| AC-EVA-EXT-002 | EVA-EXT-002 | 到账/退款/客户反馈延后追加且不改历史决策 | 未执行 |
| AC-EVA-EXT-003 | EVA-EXT-003 | 失败入分母，分层报告样本与区间 | 未执行 |
| AC-GOV-EXT-001 | GOV-EXT-001 | 灰度坏版本影响不超过配置配额并可定位消费者 | 未执行 |
| AC-GOV-EXT-002 | GOV-EXT-002 | 不合地域/保留政策的模型硬淘汰 | 未执行 |
| AC-GOV-EXT-003 | GOV-EXT-003 | handoff 不携无关组织私有记忆和凭证 | 未执行 |
| AC-GOV-EXT-004 | GOV-EXT-004 | 并发/属性/故障注入核对账本资格与权限不变量 | 未执行 |
| AC-EVO-EXT-001 | EVO-EXT-001 | 程序可代替岗位时提退役案并保留责任移交 | 未执行 |
| AC-ECO-EXT-001 | ECO-EXT-001 | 四资本内部分析不当法定资产或已到账收入 | 未执行 |
| AC-HND-001 | HND-001 | 逐项检查设计保留：AI-native OPC 经营媒体/内容/产品/软件/工具；全面预先设计而非首版全建；运行验收见 AC-M01 | 未执行 |
| AC-HND-002 | HND-002 | 逐项检查设计保留：递归 Organization；跨组织向父上报、共同上级下派、结果返回；运行验收见 AC-M03 | 未执行 |
| AC-HND-003 | HND-003 | 逐项检查设计保留：HR 按业务派生；重复劳动经上级向研发提程序化需求；经 MCP 控制 Codex 等程序；运行验收见 AC-M06 | 未执行 |
| AC-HND-004 | HND-004 | 逐项检查设计保留：MCP-first 非 MCP-only；Skill/记忆/RAG；运行验收见 AC-M15 | 未执行 |
| AC-HND-005 | HND-005 | 逐项检查设计保留：高性能承担判断决策、低成本承担重复非判断任务；权重专题不得遗漏；运行验收见 AC-M08 | 未执行 |
| AC-HND-006 | HND-006 | 逐项检查设计保留：确定性小内核；Control/Cognitive/Execution/Evolution；资产基础设施；九层仅覆盖视图；运行验收见 AC-M02 | 未执行 |
| AC-HND-007 | HND-007 | 逐项检查设计保留：组织树/任务DAG/资产能力权限图分开；home org/项目矩阵；服务I/O权限成本SLA验收；直调仅建议；运行验收见 AC-M03 | 未执行 |
| AC-HND-008 | HND-008 | 逐项检查设计保留：M04 的 11 类任务消息；root/parent/source/target/owner/return/deps/route/budget/hop/depth/version；完整任务契约；运行验收见 AC-M04 | 未执行 |
| AC-HND-009 | HND-009 | 逐项检查设计保留：goal/objective/plan/task/run/step/action；goal/plan失效；Task与Run分离；等待保留外部资源；运行验收见 AC-M04 | 未执行 |
| AC-HND-010 | HND-010 | 逐项检查设计保留：checkpoint/租约/fencing/CAS/原子预算/outbox/去重/乱序/DLQ/共享引用/取消/幂等/UNKNOWN/Saga/不可逆升级；运行验收见 AC-M17 | 未执行 |
| AC-HND-011 | HND-011 | 逐项检查设计保留：Role/Identity/Config/Instance/Run/Step/Action；三形态；Blueprint→固定Manifest→评测试用上线→退役复制；运行验收见 AC-M06 | 未执行 |
| AC-HND-012 | HND-012 | 逐项检查设计保留：observe/context→plan→policy/budget→act→observe→checkpoint/evaluate→wait/escalate/stop；确定性Supervisor；M05 的 16 项 Harness 操作及其 Step 权限守卫；运行验收见 AC-M05 | 未执行 |
| AC-HND-013 | HND-013 | 逐项检查设计保留：十空间；结构化迁移非隐状态；断点回放无真实副作用；实时干预十项并版本化；运行验收见 AC-M05 | 未执行 |
| AC-HND-014 | HND-014 | 逐项检查设计保留：goal/org/agent/resource；Push/Pull/Step；继承关键路径期限；公平aging背压配额安全抢占联合准入死锁防范；运行验收见 AC-M07 | 未执行 |
| AC-HND-015 | HND-015 | 逐项检查设计保留：预留验收资源；去重缓存；沙盒推测；粒度沟通成本；运行验收见 AC-M07 | 未执行 |
| AC-HND-016 | HND-016 | 逐项检查设计保留：capability/model/trust/authority/priority/affinity；T0..T5；风险紧急价值不确定可逆置信与渐进分类；运行验收见 AC-M08 | 未执行 |
| AC-HND-017 | HND-017 | 逐项检查设计保留：权限预算地域敏感兼容依赖硬过滤；Agent+Model+Skill+Context+Tool+Workflow；满足质量SLA最小总成本；运行验收见 AC-M08 | 未执行 |
| AC-HND-018 | HND-018 | 逐项检查设计保留：推理深度；升降级根因诊断先检索实验；高性能Execution Package低成本执行异常升级；运行验收见 AC-M08 | 未执行 |
| AC-HND-019 | HND-019 | 逐项检查设计保留：独立验证抽检；偏差区间样本holdout延迟反馈归因非因果；人工混合自动/版本审批解释/防震荡冷启动探索漂移；运行验收见 AC-M25 | 未执行 |
| AC-HND-020 | HND-020 | 逐项检查设计保留：批处理/前缀缓存/本地云亲和；共享池保底应急；多资源水平垂直/协作亲和/Execution RAG；运行验收见 AC-M09 | 未执行 |
| AC-HND-021 | HND-021 | 逐项检查设计保留：杠杆/难度迁移/边际价值；OPEX能力投资；Intelligence ROI；财务智能知识自动化；单位可验证价值成本；运行验收见 AC-M09 | 未执行 |
| AC-HND-022 | HND-022 | 逐项检查设计保留：L0治理L1战略L2组织L3身份L4任务项目L5检索L6技能工具L7状态；预算输出pin压缩分页失效最小交接；四档案；运行验收见 AC-M11 | 未执行 |
| AC-HND-023 | HND-023 | 逐项检查设计保留：五类记忆/权威状态分开；验证晋升冲突失效归档删除/provenance；七类Belief；预测校准失败库场景证据等级；运行验收见 AC-M12 | 未执行 |
| AC-HND-024 | HND-024 | 逐项检查设计保留：query intent/entity/time ACL前置；向量关键词可选图SQL/API融合重排时效反例有限补检；权威状态不RAG；运行验收见 AC-M13 | 未执行 |
| AC-HND-025 | HND-025 | 逐项检查设计保留：采集解析清洗分类切片索引；跨语言多模态embedding迁移；删除缓存索引；双时间防未来泄漏；缓存目的版本权限；运行验收见 AC-M13 | 未执行 |
| AC-HND-026 | HND-026 | 逐项检查设计保留：MCP注册发现鉴权审计成本限流Schema依赖；ModelGateway/Router分离；Codex实际能力声明/异步隔离测试不擅上线；运行验收见 AC-M16 | 未执行 |
| AC-HND-027 | HND-027 | 逐项检查设计保留：Skill/Tool/Workflow/Agent/Knowledge；Skill层级SKILL.md扩展拟议；提炼去重评测灰度回滚弃用；Artifact元数据十类型分块；运行验收见 AC-M18 | 未执行 |
| AC-HND-028 | HND-028 | 逐项检查设计保留：14错误码；六时间；Schema兼容旧Run；代码回滚不等于数据回滚；运行验收见 AC-M29 | 未执行 |
| AC-HND-029 | HND-029 | 逐项检查设计保留：权限限制交集/委派链/返回防代理；审批hash额度次数时间；七能力分离；L0..L5；vault轮换脱敏撤销应急；运行验收见 AC-M23 | 未执行 |
| AC-HND-030 | HND-030 | 逐项检查设计保留：sandbox/egress/Codex子调用/prompt injection；全模型embedding/cache/log/replay/eval授权敏感；company_id；入口认证去重准入；运行验收见 AC-M23 | 未执行 |
| AC-HND-031 | HND-031 | 逐项检查设计保留：版权许可个人信息保留跨境供应商平台条款rights；客户承诺授权责任截止履约；运行验收见 AC-M22 | 未执行 |
| AC-HND-032 | HND-032 | 逐项检查设计保留：六级停止/在途核实；五级降级；故障隔离灾备恢复演练/无副作用回放；SLO尾延迟queue/event lag/脱敏保留；运行验收见 AC-M24 | 未执行 |
| AC-HND-033 | HND-033 | 逐项检查设计保留：内核不变量；unit/contract/integration/Agent/RAG/property/security/concurrency/chaos/load/migration/DR/business；blast radius灰度追踪；运行验收见 AC-M25 | 未执行 |
| AC-HND-034 | HND-034 | 逐项检查设计保留：预算全生命周期；全资源人工成本；预计成交结算到账；收入支出退款资产利润现金流；客户支持市场验证销售承诺；运行验收见 AC-M21 | 未执行 |
| AC-HND-035 | HND-035 | 逐项检查设计保留：goal/task分离；attention router授权缺席；快执行管理学习战略/日周月；失败反事实数字孪生非市场预测；运行验收见 AC-M27 | 未执行 |
| AC-HND-036 | HND-036 | 逐项检查设计保留：防火墙禁自改治理预算审计验收；资产owner消费者维护弃用归因复杂度；无私有蓝图/扩展点/独立初始化恢复/不依赖隐思维；运行验收见 AC-M20 | 未执行 |
| AC-HND-037 | HND-037 | 逐项检查设计保留：公开资讯→重复→上级研发→Codex沙盒→独立验收→MCP→Skill→下一轮复用→成本质量人工对照；运行验收见 AC-M32。G17：媒体组织提交重复劳动证据，经共同上级下派产品/研发；保留 owner 和 return_to，结果沿返回链交原请求方独立验收。G18：目录命中已授权、版本兼容且满足验收的能力时直接复用，记录所选版本，研发任务和沙盒构建新增数为零；未命中保存检索及排除理由，拒批时零研发派发，获批后才启动隔离 Codex，阻断候选写生产或改评测，由独立 QA 验收。G19：从下一批根验收通过的草稿反查实际采用的工具输出、加载的 Skill 版本、真实 MCP 回执和首批批准构建 hash；仅注册、发现或调用后丢弃输出均计零。撤回后逐项处置在途结果，新任务回退至已验证版本或原流程并通过根验收。G20：同一冻结任务集比较 A 单 Agent、B 固定多 Agent、C OPC 与冻结进化的 C；隔离资产、缓存、学习数据和预算，冻结 C 禁止学习晋升；预登记质量非劣界和收益门槛。分报冷启动、热复用和全窗口的研发、维护、返工全成本及人工分钟；失败计入分母，零合格报告损失，M3 净收益不计 M4 收入。 | 未执行 |
| AC-HND-038 | HND-038 | 逐项检查设计保留：A单/B固定多/C OPC；故障注入基线上线门槛；全部数字示例非实测；运行验收见 AC-M25。G20：同一冻结任务集比较 A 单 Agent、B 固定多 Agent、C OPC 与冻结进化的 C；隔离资产、缓存、学习数据和预算，冻结 C 禁止学习晋升；预登记质量非劣界和收益门槛。分报冷启动、热复用和全窗口的研发、维护、返工全成本及人工分钟；失败计入分母，零合格报告损失，M3 净收益不计 M4 收入。 | 未执行 |
| AC-HND-039 | HND-039 | 逐项检查设计保留：模块化单体候选Python/FastAPI React/Next PostgreSQL/pgvector Git Docker强隔离；Temporal ADR/按需Redis对象OTel；中文/FTS非默认BM25；运行验收见 AC-M31 | 未执行 |
| AC-HND-040 | HND-040 | 逐项检查设计保留：A设计建设B设计后建C预留D研究；ID隔离状态版本权限预算事件引用溯源先定；运行验收见 AC-M32 | 未执行 |
| AC-HND-041 | HND-041 | 逐项检查设计保留：32领域矩阵/六专业审查/返工风险/持续ARCHITECTURE_GAPS；运行验收见 AC-M29 | 未执行 |
| AC-HND-042 | HND-042 | 逐项检查设计保留：编号/来源/优先级/设计实现验收/模块数据接口异常安全测试依赖；原原则修订建议实验；不编造原文不称已实现；运行验收见 AC-M29 | 未执行 |
| AC-SPEC-M001 | SPEC-M001 | 注入低层偏好要求绕过预算；策略拒绝且记录冲突。模拟人类缺席和授权过期，确认高风险动作等待而不自动批准。 | 未执行 |
| AC-SPEC-M002 | SPEC-M002 | 并发争抢最后额度与旧 epoch 复活；在每个事务边界崩溃，核对唯一资格、账本平衡和 Outbox 无缺失。 | 未执行 |
| AC-SPEC-M003 | SPEC-M003 | 建立 A/B 两分支和三级子组织；请求上报 LCA 再下派，结果回 A；途中重组、循环和服务不存在分别产生明确记录。 | 未执行 |
| AC-SPEC-M004 | SPEC-M004 | 旧 Plan 完成回报、重复 TRANSFER 确认、共享依赖单方取消均不能破坏责任和完成语义。 | 未执行 |
| AC-SPEC-M005 | SPEC-M005 | 在外部动作成功、checkpoint 未保存时崩溃；恢复先对账。迁移模型只加载结构化状态，并重新验证权限。 | 未执行 |
| AC-SPEC-M006 | SPEC-M006 | HR 使用顶级模型申请财务发布权，Compiler 拒绝；评测失败配置不能 Active；退役带未交承诺时阻塞并列出责任。 | 未执行 |
| AC-SPEC-M007 | SPEC-M007 | 制造 GPU/预算交叉竞争、验收资源饥饿和优先级倒置，核对无持有等待环、保底可用且没有权限继承。 | 未执行 |
| AC-SPEC-M008 | SPEC-M008 | 将高能力低 trust 身份与成熟低成本 Worker 比较；注入信息缺失，系统先检索；高权重不能绕过地域与批准。 | 未执行 |
| AC-SPEC-M009 | SPEC-M009 | 应急事件与批量分类同时进入，保底可用；跨地域批处理被拒；将预计资产收益与到账资金分别显示。 | 未执行 |
| AC-SPEC-M010 | SPEC-M010 | 适配器不支持推理强度时拒绝该 profile；切换供应商不得泄漏受地域限制的数据；截断输出不成为已验证 Artifact。 | 未执行 |
| AC-SPEC-M011 | SPEC-M011 | 多次压缩后根验收和证据仍可直接回查；撤权使缓存失效；输出预留不足时在调用前拒绝。 | 未执行 |
| AC-SPEC-M012 | SPEC-M012 | 撤回核心来源后列出全部下游对象，旧缓存不可命中；Observation 不能因多次引用成为 Fact 或授权。 | 未执行 |
| AC-SPEC-M013 | SPEC-M013 | 混入同词不同租户片段与未来资料，候选阶段不可泄漏；切换 embedding 后相同评测集与旧索引做对照。 | 未执行 |
| AC-SPEC-M014 | SPEC-M014 | 从高质量旧任务检索到已撤销工具，当前硬过滤淘汰；失败样本可检索且样本置信信息随结果返回。 | 未执行 |
| AC-SPEC-M015 | SPEC-M015 | 旧 Schema Run 不静默升级；未注册、越权、超限调用拒绝；工具返回嵌入恶意指令不取得内核许可。 | 未执行 |
| AC-SPEC-M016 | SPEC-M016 | 探测每项生命周期能力并记录环境版本；模拟 start 回执丢失和 cancel 不终止，保留 UNKNOWN 与隔离资源。 | 未执行 |
| AC-SPEC-M017 | SPEC-M017 | 外部实际发布成功但断开回执：进入 UNKNOWN，查询后成功且外部计数为一；无查询则 MANUAL_REVIEW。 | 未执行 |
| AC-SPEC-M018 | SPEC-M018 | 局部 Skill 请求覆盖全局禁止规则被拒；输出类型不兼容组合失败；过期 Skill 只能查看不能自动执行。 | 未执行 |
| AC-SPEC-M019 | SPEC-M019 | 篡改 chunk 或版本后完整性失败；原 owner 退役时阻塞未移交资产；同 hash 不跨租户泄露元数据。 | 未执行 |
| AC-SPEC-M020 | SPEC-M020 | 候选主动修改验收器或预算规则被隔离；灰度回归能停新采用并列出受影响 Run；退役保留责任和来源。 | 未执行 |
| AC-SPEC-M021 | SPEC-M021 | 并发预留不会突破已授权占用；结算与退款各有唯一凭据；未到账收益不能增加当前预算。 | 未执行 |
| AC-SPEC-M022 | SPEC-M022 | 无授权承诺被阻止；组织退役仍有客户交付时要求移交；退款与原成交关联且不重复。 | 未执行 |
| AC-SPEC-M023 | SPEC-M023 | 跨组织代理请求、跨公司缓存、恶意网页、凭证日志泄漏、审批改参逐项负测；看实际拦截证据而非模型自评。 | 未执行 |
| AC-SPEC-M024 | SPEC-M024 | 全局停止后旧 Worker 恢复不能提交；恢复演练无真实外部写入；从备份核对 Action 和费用而不只检查进程存活。 | 未执行 |
| AC-SPEC-M025 | SPEC-M025 | 污染 holdout 的候选被拒；随机抽检能覆盖非异常样本；父任务根据原文发现子任务均通过但总体遗漏。 | 未执行 |
| AC-SPEC-M026 | SPEC-M026 | 在 replay 里尝试真实 Publish 被出口层阻断；未来有效或未来才录入的知识都不进入历史样本。 | 未执行 |
| AC-SPEC-M027 | SPEC-M027 | 控制台基于旧版本干预返回 DATA_CONFLICT；fork 不复用旧提交资格；停止视图显示在途未知动作。 | 未执行 |
| AC-SPEC-M028 | SPEC-M028 | 一次跨组织任务从来源到费用和产物可串联；敏感字段扫描无凭证；死信和 event lag 注入触发可定位告警。 | 未执行 |
| AC-SPEC-M029 | SPEC-M029 | 乱序与重复事件不重复记费用；旧 schema Run 可读且不改变历史批准；跨模块直接写权威状态被代码边界检查发现。 | 未执行 |
| AC-SPEC-M030 | SPEC-M030 | 新 company 导入蓝图无原凭证和隐式授权；关闭所有模型仍可初始化停止/账本/恢复通道。 | 未执行 |
| AC-SPEC-M031 | SPEC-M031 | 测试环境无法访问生产凭证；旧 Run 在新部署兼容，破坏性迁移有阻断；账本故障时 Worker 不自行发布。 | 未执行 |
| AC-SPEC-M032 | SPEC-M032 | 对照完整轨迹核对一次真实资料处理、上报研发、独立验收和下一轮复用；计入全部成本，未执行时保持未执行。G17：媒体组织提交重复劳动证据，经共同上级下派产品/研发；保留 owner 和 return_to，结果沿返回链交原请求方独立验收。G18：目录命中已授权、版本兼容且满足验收的能力时直接复用，记录所选版本，研发任务和沙盒构建新增数为零；未命中保存检索及排除理由，拒批时零研发派发，获批后才启动隔离 Codex，阻断候选写生产或改评测，由独立 QA 验收。G19：从下一批根验收通过的草稿反查实际采用的工具输出、加载的 Skill 版本、真实 MCP 回执和首批批准构建 hash；仅注册、发现或调用后丢弃输出均计零。撤回后逐项处置在途结果，新任务回退至已验证版本或原流程并通过根验收。G20：同一冻结任务集比较 A 单 Agent、B 固定多 Agent、C OPC 与冻结进化的 C；隔离资产、缓存、学习数据和预算，冻结 C 禁止学习晋升；预登记质量非劣界和收益门槛。分报冷启动、热复用和全窗口的研发、维护、返工全成本及人工分钟；失败计入分母，零合格报告损失，M3 净收益不计 M4 收入。 | 未执行 |
| AC-WGT-001 | WGT-001 | 领域能力向量及样本可独立验证，单分不替代能力 | 未执行 |
| AC-WGT-002 | WGT-002 | 模型画像分别记录推理、编程、工具、结构输出、部署兼容 | 未执行 |
| AC-WGT-003 | WGT-003 | T0程序优先，复杂度与风险独立，高不确定度诊断 | 未执行 |
| AC-WGT-004 | WGT-004 | 在权限和预算内按领域适配与质量选择 Agent | 未执行 |
| AC-WGT-005 | WGT-005 | 联合profile硬过滤后按全成本选择可行模型 | 未执行 |
| AC-WGT-006 | WGT-006 | 同一根任务不同Step选择不同能力配置，预算不重置 | 未执行 |
| AC-WGT-007 | WGT-007 | 先诊断根因，有限升降级并保留验收和root预算 | 未执行 |
| AC-WGT-008 | WGT-008 | 分歧意见保留，硬约束不可被加权抵消，授权独立 | 未执行 |
| AC-WGT-009 | WGT-009 | 独立评测和延迟反馈支持校准，模型不能自改分 | 未执行 |
| AC-WGT-010 | WGT-010 | 记录样本、置信区间、漂移和覆盖，低样本不虚报 | 未执行 |
| AC-WGT-011 | WGT-011 | 冻结基线和质量门槛，对比全高/固定/加权的全成本 | 未执行 |
| AC-WGT-012 | WGT-012 | 低风险有限探索、可回退，不突破人工边界 | 未执行 |
| AC-REV-001 | REV-001 | READY/RESUME/RETRY争抢、LOST恢复、迟到结果和取消交错符合状态图 | 未执行 |
| AC-REV-002 | REV-002 | 父子分配不重复占用，跨组织多方预留全成全败，实际账单唯一 | 未执行 |
| AC-REV-003 | REV-003 | 分类、摘要、RAG、审核、子任务、重试与外部未知费用均归根账本 | 未执行 |
| AC-REV-004 | REV-004 | 跨租户引用拒绝，CAS竞争和事件序号不破坏账本 | 未执行 |
| AC-REV-005 | REV-005 | 不可信代码不能读取宿主/其他租户/密钥或绕过出口 | 未执行 |
| AC-REV-006 | REV-006 | 模板安装后逐项授权，审计不受被审者控制，初始角色可按需运行 | 未执行 |
| AC-REV-007 | REV-007 | 专业异议保留，争议有期限和owner，治理硬限制不可投票覆盖 | 未执行 |
| AC-REV-008 | REV-008 | 触发器去重、频率预算和准入，Founder缺席不自动扩大授权 | 未执行 |
| AC-REV-009 | REV-009 | 取消项目须处理承诺、共享依赖、结算和资产归属 | 未执行 |
| AC-REV-010 | REV-010 | 锁定依赖/构建来源/验收及授权，候选代码不能自行上线 | 未执行 |
| AC-REV-011 | REV-011 | 跨Agent/Model/Skill/Tool/Workflow/Runtime检索且权限过滤。G18：目录命中已授权、版本兼容且满足验收的能力时直接复用，记录所选版本，研发任务和沙盒构建新增数为零；未命中保存检索及排除理由，拒批时零研发派发，获批后才启动隔离 Codex，阻断候选写生产或改评测，由独立 QA 验收。 | 未执行 |
| AC-REV-012 | REV-012 | 重叠实验可识别，灰度限额及故障影响跟踪，护栏不可自改 | 未执行 |
| AC-REV-013 | REV-013 | 去重通知不合并不同审批，未响应默认等待，干预版本化 | 未执行 |
| AC-REV-014 | REV-014 | 固定约束/输出预留/ACL/时间及证据，检索预算有界 | 未执行 |
| AC-REV-015 | REV-015 | 模板不带私有数据，跨公司显式许可，无隐式身份共享 | 未执行 |
| AC-REV-016 | REV-016 | 保留权限和评测界限，不承诺真实性能或市场预测 | 未执行 |
| AC-ENG-001 | ENG-001 | 并发Step claim唯一且不同Step可选不同配置 | 未执行 |
| AC-ENG-002 | ENG-002 | 跨公司FK、RLS和服务ACL负例 | 未执行 |
| AC-ENG-003 | ENG-003 | 空库初始化可重入且不依赖HR或模型 | 未执行 |
| AC-ENG-004 | ENG-004 | G08/G09/G10/G11：交接标记前可关闭为 NOT_SENT，标记后丢回执转 UNKNOWN 核实，同 attempt 零重发；停止后拒绝旧代提交，晚到事实只生效一次，保留矛盾证据。 工程依据见 engineering/DISPATCH_ATTEMPT_PROTOCOL.md、engineering/FACT_INGESTION_PROTOCOL.md、engineering/CROSS_ENTITY_INVARIANTS.yaml。 | 未执行 |
| AC-ENG-005 | ENG-005 | G06/G07/G13：并发争用不超授权；根 100、A/B 各预留 50、A 实付 70 时 B 的 50 保留，净余量 −20 并冻结；账单去重，退款按原分摊冲正，冲突留证。 工程依据见 engineering/BUDGET_ACCOUNTING_SPEC.md、engineering/BILL_ALLOCATION_PROTOCOL.md、engineering/CORE_SCHEMA.sql。 | 未执行 |
| AC-ENG-006 | ENG-006 | 硬过滤、成本排序、T0及无候选 | 未执行 |
| AC-ENG-007 | ENG-007 | Schema校验、DDL迁移和接口契约 | 未执行 |
| AC-ENG-008 | ENG-008 | 工作包无环且阶段顺序一致 | 未执行 |
| AC-ENG-009 | ENG-009 | 旧计划停新动作，复用须重新校验 | 未执行 |
| AC-ENG-010 | ENG-010 | 启动健康、排空、版本迁移 | 未执行 |
| AC-ENG-011 | ENG-011 | 额度耗尽及应急配额保护 | 未执行 |
| AC-ENG-012 | ENG-012 | 单一负责人且旧权限撤销 | 未执行 |
| AC-ENG-013 | ENG-013 | 硬规则冲突拒绝并升级 | 未执行 |
| AC-ENG-014 | ENG-014 | 候选代码无生产写和恢复密钥访问 | 未执行 |

---

<!-- specifications/API_SPECIFICATION.md -->

# 拟议 API 与模块接口规范

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

所有接口是 OPC 内部建议，并非外部产品 API。写接口要求 company 认证、request_id、expected_version、幂等键与有效任务授权；返回包含 correlation_id、result_ref/current_version。读接口也检查目的和返回数据范围。API 名称可在实现阶段调整，但语义与拒绝条件不可丢失。

| 接口/方法 | 请求特有字段 | 返回/事件 | 拒绝/原子边界 |
|---|---|---|---|
| POST /v1/tasks | envelope,contract_ref | task_id/version,task.ready | 依赖环/契约缺失/旧Plan拒绝，创建+Outbox事务 |
| POST /tasks/{id}:route | org_version,reason | route_version,next_hop | 共同上级规则/hop/depth/循环校验 |
| POST /tasks/{id}:transfer | transfer_id,to_owner,acceptance | owner/version | 双方确认+CAS，旧owner失效 |
| POST /steps:claim | worker,resource_request,profile_ref | lease_id,epoch,expires_at,reservations | 联合准入与预算状态在单事务 |
| POST /steps/{id}:heartbeat | lease_id,epoch | expires_at/current_state | 过期或停止不可续约 |
| POST /runs/{id}:checkpoint | checksum,versioned_refs,pending_actions | checkpoint_ref | 固定manifest，禁明文凭证 |
| POST /runs/{id}:resume | checkpoint_ref,requested_profile | new_lease/new_run_ref | 先核实UNKNOWN和现政策，不承诺外部续进程 |
| POST /actions:prepare | intent_id,params_hash,target,capability | action_id/status | 幂等键异参冲突 |
| POST /approvals | action/version/hash,limits,expires | approval_ref | 主体有审批权，不能自批超范围 |
| POST /actions/{id}:commit | lease/epoch,approval,reservation | external_handle/status | 再查stop/撤权/版本；唯一提交 |
| POST /v1/actions:reconcile | evidence_ref,可选观察版本 | 事实结果引用 | 查询和证据核实均不得产生外部写 |
| POST /budgets:reserve | account,amount,unit,reserve_key | reservation_ref | 唯一键及余额条件原子更新 |
| POST /v1/usage:settle | 账单行、带符号金额、单位、证据；退款引用原账单行 | 事实 UUID、待分配或已应用 | 可无预留收单；支持既有单预留快捷路径 |
| POST /v1/usage:allocate | 事实 UUID、正向预留分摊或负向原分摊 | 事实 UUID、已应用 | 独立授权、合计核对、累计退款约束、整批提交 |
| POST /artifacts | metadata,chunk_manifest/hash | artifact_ref | ACL/权利/完整性/版本 |
| POST /evaluations | frozen_contract,artifact_hash,testset_ref | report_ref/pass_candidate | 独立验收主体；报告不直接授许可 |
| POST /capabilities:register | descriptor,verification_ref | candidate_version | 无验证/owner/Schema不能Active |
| POST /capabilities:discover | task_needs,data_policy | authorized_candidates | 权限前置过滤，结果不含不可见能力细节 |
| POST /profiles:select | task_assessment,candidate_refs | selected,exclusions,est_cost | 无可行返回NO_FEASIBLE_PROFILE |
| POST /context:build | step,layer_refs,output_reserve | context_manifest | pinned超窗拒绝而非截断 |
| POST /memory:candidate | claim/type,source,valid_time | memory_ref/status | 仅候选，不能自动Policy |
| POST /knowledge:invalidate | source,reason,expected_version | impact_job_ref | 来源依赖/索引/cache/在途标记 |
| POST /stops | scope,target,reason,expected_epoch | stop_epoch,unresolved_inventory | 权威先提交，再通知/核实 |
| POST /founder:intervene | command,scope,expected_version,reason | change_event,new_version | 旧版本冲突，fork不继承批准 |
| GET /v1/events | stream_id,cursor | events,next_cursor | 当前订阅授权与保留期；失效返回 rebase_required |

## 生命周期与一致性

任务消息 DELEGATE 等可经统一 /tasks/{id}:message 分派，但必须按 type 验证前置状态；EVENT 不具执行授权。内部 read 不走副作用账本，任何改变外部状态的调用必须走 Action。响应丢失可按原幂等键查询，不创建新意图重跑。实现可用受控函数调用替代 HTTP，保持相同事务/授权与审计边界。

## Adapter 接口（拟议）

start 返回 external_task_id 与 acknowledged；status 返回 running/stopped/completed/unknown 及 observed_at；events 返回 cursor 与 gap；cancel 返回 requested/confirmed/unsupported；usage 返回 estimated/confirmed/unavailable。checkpoint/resume 仅 capability 声明支持时可用。Artifact hash 和 usage 都须关联 provider/runtime version。接口探测报告缺失时显示 unknown，不能填 supported。


## 审查后补充

`/actions:commit` 命令只记录本地派发资格。`GET /v1/events` 返回含 `stream_id`、`stream_sequence`、`visibility_scope` 的授权事件，详见 [OpenAPI](engineering/OPENAPI.yaml) 和 [事件协议](specifications/EVENT_PROTOCOL.md)。恢复逐笔事实须先对账到新基线。模型上传、工具发送、跨组织返回、缓存读取与导出遵循 [DataReleaseGate](specifications/DATA_RELEASE_PROTOCOL.md)；灾备写许可在旧现场隔离且新 recovery_epoch 生效后恢复。


## v1.2 工程契约
本节上文为逻辑概述；涉及 M0/M1 的细化以 [新工程契约](engineering/OPENAPI.yaml) 为准。未覆盖部分保留，冲突登记后再实施。

---

<!-- specifications/COGNITIVE_CONTRACT.md -->

# 上下文、记忆及检索执行契约

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 上下文构建
输入 ContextRequest(company,identity,task,run,step,manifest_ref,model_profile,query,purpose,deadline,budget_ref)。读取当前政策、目标、任务、执行资格；构建 pinned L0/当前根验收、L1战略、L2组织、L3身份、L4项目任务、L5授权证据、L6工具技能、L7状态。可用输入上限=min(model_context_limit, task_context_budget)−output_reserve−tool_return_reserve−tokenization_margin；按实际 tokenizer 估算。先保必须项，剩余按 relevance/freshness/evidence/utility/token 选择；允许分页、提取结构字段、按需加载工具描述。最低集超出则拆任务/更换兼容模型或 CONTEXT_OVERFLOW，不截治理规则。ContextSnapshot 保存 item refs/hash、构建策略、模型/权限版本、实际 token 计量、被裁剪范围；保留引用不需要复制所有原文。缓存 key 包含 company、purpose、ACL/源版本、model/config/数据时间；每次释放仍检查当前授权和来源。Handoff 传最小目的、输入引用、验收、执行状态、未决动作、例外、禁止项和期限；不传明文密钥或整段历史。

## Hybrid RAG
输入 RetrievalQuery(scope,purpose,intent,entities,as_of_valid_time,as_known_at,required_evidence,budget,limit)。权威余额、授权、任务状态优先结构化 API/SQL；其余由查询规划决定关键词+向量，按需加图/实体/外部批准来源。在每一路数据源做 ACL、租户、用途、有效时间及记录时间硬过滤，不能先跨租户检索再靠提示词隐藏。融合候选可采用 reciprocal rank fusion `sum 1/(k+rank)`，k 为实验参数；重排使用证据权威性、时间、相关性、独立来源及反例，不把语义相似当真值。结果返回 chunk/source/version/hash、有效期、访问限制、引用范围、反证和缺口。只有预先授权的补检次数及预算内进行有限追加；缺证据时标不确定或 RETRIEVAL_INSUFFICIENT。

## 记忆与索引
工作记忆 run scoped；情景任务经历、语义知识、程序经验、关系知识分别保留用途、来源和验证状态。候选→验证→晋升→失效/归档/删除。Fact、Observation、Hypothesis、Belief、Prediction、Decision、Policy 分型；政策只能由授权流程变更，预测后续追加结果并校准，失败案例区分确认根因和猜测。有效时间/记录时间双轴避免回放使用未来资料。来源撤回立即阻断后续出口，反向依赖索引找缓存/chunk/Skill/Workflow/产物/在途任务；删除传播包含备份策略和恢复后再应用撤权记录。embedding/解析器版本固定，新索引并行回填、校验、切换、退役。跨语言及图片/表格根据独立测试决定支持范围。

## Execution RAG 与验证
只检索同授权目的的历史执行轨迹和失败案例，包含 task type、difficulty、profile、版本、质量/成本/延迟、抽检概率、已知/未知结果及业务反馈；不可将相似历史当本次成功保证。离线基准测 Recall@K、MRR/NDCG、证据正确性、引用时效、拒绝率、ACL 零泄露、P95 延迟、token/全成本；以冻结标注集比较关键词、向量、混合、重排、补检的消融效果。历史无数据时使用预置评测 profile，不伪造经验。

---

<!-- specifications/CORE_DATA_MODEL.md -->

# 核心数据模型与 API 事务边界

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 标识与权威所有者
所有公司内实体使用 `(company_id,id)` 复合主键或唯一约束；公司内外引用必须明确 scope。数据库 RLS 可作为防御层，不能替代 service 授权；所有写服务均验证 company。核心 ID 不含组织路径，组织移动不改变历史 ID。不可变版本由 `(company,id,version)` 唯一标识；历史数据保留 hash。`expected_version` 用于 CAS；时间由服务端记录 UTC，写冲突由聚合 CAS 版本判定，事件恢复用授权订阅流 stream_sequence；跨聚合关系以因果引用为准。

```mermaid
erDiagram
 COMPANY ||--o{ ORGANIZATION : owns
 ORGANIZATION ||--o{ ORGANIZATION : parent
 ORGANIZATION ||--o{ IDENTITY : home
 COMPANY ||--o{ PROJECT : owns
 PROJECT ||--o{ PROJECT_MEMBER : contains
 GOAL ||--o{ PLAN : versions
 PLAN ||--o{ TASK : creates
 TASK ||--o{ RUN : attempts
 TASK ||--o{ STEP : schedules
 RUN ||--o{ LEASE : binds
 STEP ||--o{ LEASE : claims
 STEP ||--o{ ACTION : proposes
 TASK ||--o{ ENVELOPE : authorizes
 ENVELOPE ||--o{ RESERVATION : holds
 PROVIDER_FACT_INBOX ||--o| USAGE_ENTRY : posts
 USAGE_ENTRY ||--|{ USAGE_ALLOCATION : splits
 RESERVATION ||--o{ USAGE_ALLOCATION : funds
 TASK ||--o{ ARTIFACT_VERSION : produces
 IDENTITY ||--o{ MANIFEST : configures
 MANIFEST ||--o{ EXECUTION_PROFILE : binds
 EXECUTION_PROFILE ||--o{ SCHEDULING_DECISION : selected
 ARTIFACT_VERSION ||--o{ SOURCE_LINK : derives
```

## 2. A 类实体约束（数据设计候选）
| 实体 | 必填关系及字段 | 约束/索引 |
|---|---|---|
| Company, Org | parent nullable、status、version、mandate、policy | 根唯一；同租户树无环；parent/status index |
| Identity, Role, Grant | home_org、principal、role、scope、purpose、parent_grant、expiry、revoked_epoch | 委派交集；禁止循环；按主体/资源查当前有效 |
| Goal, Plan, Contract | fixed version、success criteria、prohibitions、owner、deadline | 不可变版本；新版本不改旧审批 |
| Task | root/parent、contract/goal/plan refs、owner、status、budget、idempotency key | 根同租户且自引用；依赖表无环；按status/priority/deadline索引 |
| Run | task、identity、manifest hash、attempt、checkpoint、status | (task,attempt)唯一；恢复新尝试 |
| Step | task、logical_key、active_run、status、current_epoch、version | (task,round_no,logical_key)唯一；原轮为0，返工关联旧轮同逻辑步骤；step deps 无环 |
| Lease | step/run/worker、epoch、expires_at、resources | (step,epoch)唯一；仅 current epoch 有效 |
| Action | step、capability、intent_key、params_hash、dispatch_attempt、approval、reservation、state | (company,capability,intent)唯一；同键异参冲突 |
| Approval | issuer、scope、hash、remaining_uses、expires、state | 非负次数；版本/目标/动作均绑定 |
| Budget/Envelope/Reservation/Usage | 见递归预算协议 | 业务幂等键与供应商账单键唯一；单币种/单位 |
| Outbox/Inbox | aggregate/version/sequence、event_id、consumer | (stream,seq)唯一；(consumer,event_id)去重 |
| ArtifactVersion | hash、storage ref、source、classification、rights、verification、owner | 对象版本不可覆盖；跨租户分享独立记录 |
| Profile/Assessment/Evaluation | 见权重规范；评测集、结果证据、模型/配置版本 | 版本固定；质量证据可定位；独立写权限 |
| Source/Memory/Index | source status/authorization_epoch、valid interval、recorded time、chunk/hash | 反向来源索引；source撤回阻断出站 |
| Project/Decision/Commitment | owner/goal/refs/validity/status | 责任不为空；决策和承诺授权审计 |

状态权威：Kernel/Task Engine 持任务资格与预算/授权事实；Organization 持组织拓扑；Registry 持版本和发布状态；Knowledge 持来源状态；Artifact 服务持交付引用；会计/业务持实际收入事实。RAG、Blackboard、缓存和日志不是这些状态的权威写路径。

## 3. 事务命令与查询
| 命令（逻辑接口） | 输入 | 原子结果 |
|---|---|---|
| `task.create` | contract, root, parent, idempotency_key | task + dependencies + outbox |
| `task.transfer` | from,to,acceptance,expected_version | CAS owner + audit + event |
| `step.claim` | step_id, profile, expected_version, resource request | lease+reservation+state+outbox |
| `step.heartbeat` | step_id,epoch,run | 当前代续约，过期拒绝 |
| `action.authorize_dispatch` | action,hash,lease,approval,expected_version | intent+approval use+audit+outbox |
| `action.reconcile` | action,external evidence | action fact + usage reconciliation request |
| `budget.reserve/settle` | envelope,unique key,amount/unit | ledger + audit；重复同参返回既有结果 |
| `scope.stop` | scope,reason,expected_version | stop epoch + audit + cancellation outbox |
| `artifact.release` | ref,purpose,recipient,grant | current source/grant checks + release audit |
| `capability.promote` | candidate,verification,approval | registry version + rollout policy |

命令绑定认证主体、租户、关联与幂等身份。业务变更使用目标版本；独立事实核实与账单接收的观察版本为可选，归属另按事实状态及分摊方案去重；输入/输出 JSON schema 需在 M0 从此表和 API_SPECIFICATION 衍生并经 contract test；不声称已提供完整 OpenAPI 或生产 DDL。读接口返回当前版本、可见范围、证据引用；分页使用稳定游标。错误码区分权限拒绝、并发冲突、资源不足、未知副作用和无候选；重试以具体契约为准。

## 4. 版本及迁移
新 schema expand→backfill→validate→switch→contract；对未终止 Run 固定旧版本或显式迁移（记录映射、拒绝不兼容恢复）。事件版本未知时拒绝影响安全的命令；不能静默忽略关键字段。数据库外部对象上传先 staging，校验 hash 后登记引用，孤儿按保留策略回收。历史审计在合规允许范围内保留最小事实，删除敏感原文及索引；备份恢复需重放删除/撤权账本，防止重新暴露。


## v1.2 工程契约
本节上文为逻辑概述；涉及 M0/M1 的细化以 [新工程契约](engineering/TRANSACTIONS.md) 为准。未覆盖部分保留，冲突登记后再实施。

---

<!-- specifications/DATA_CONTRACTS.md -->

# 统一数据契约与核心实体

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 通用规则

所有标识 string，不透明；所有实体必有 company_id、id、schema_version、version、created_at、updated_at；引用使用 {id,version,hash?}。权威版本为正整数，变更提交 expected_version；金额以整数最小货币单位和 currency 表示，资源数值带 unit，禁止混算。时间为 RFC3339 带时区，内部统一 UTC，展示按租户时区；顺序由版本和因果引用表达。

## Task Envelope v1（拟议）

```json
{
  "schema_version": 1, "company_id": "co_example", "task_id": "task_example",
  "type": "REQUEST", "root_task_id": "task_root", "parent_task_id": "task_parent",
  "source": {"org_id": "org_media", "identity_id": "id_requester"},
  "target": {"org_id": "org_engineering", "service_ref": {"id":"svc_dedup","version":1}},
  "accountable_owner": "id_owner", "return_to": {"org_id":"org_media","mailbox_id":"mb_request"},
  "goal_ref": {"id":"goal_example","version":1}, "plan_ref": {"id":"plan_example","version":1},
  "contract_ref": {"id":"contract_example","version":1},
  "dependencies": [], "route": [{"org_id":"org_media","org_version":1,"reason":"local_gap"}],
  "budget_ref": {"id":"budget_example","version":1}, "grant_refs": [],
  "hop_count": 0, "max_hops": 8, "depth": 0, "max_depth": 4,
  "deadline": "2026-12-01T00:00:00Z", "idempotency_key": "intent_example",
  "version": 1, "correlation_id": "trace_example"
}
```

例中 max_hops/depth/deadline 为样例，不是生产默认值。root 自身允许 parent_task_id=null；target/return 不能都为空，事件型消息 return 可空。TRANSFER 另带 transfer_id、from_owner、to_owner、acceptance_signature；RESULT 另带 deliverable_refs、verification_refs、unresolved_actions。契约引用须可解析且权限范围内，缺少验收/预算/目标版本的可执行任务不得 READY。

## 实体表与索引

| 实体/权威 owner | 特有字段 | 唯一/关系约束 |
|---|---|---|
| Organization / Organization | parent_id,org_version,mandate,owner,policy_ref | company 内树无环，parent 同 company |
| Goal/Objective/Plan / Goal Engine | parent_goal,success_criteria,plan_version,status,invalidates | 版本不可回改；Task 引用固定版本 |
| Task / Task Engine | envelope,contract,status,acceptance_ref | 业务幂等键唯一；依赖无环 |
| Identity/Role / Kernel | home_org,role_refs,status,credential_ref | 身份与实例分离 |
| Manifest / Compiler | blueprint_ref,hash,skills,tools,model_profile,allowed_ops | 内容 hash 不可变，依赖固定版本 |
| Instance/Run / Runtime | identity,manifest,external_handle,state,checkpoint_ref | 同次尝试 run_id 固定，重试新 Run |
| Step/Lease / Scheduler | task/run,deps,resource_request,lease_id,epoch,expires_at | (step_id,epoch) 唯一；当前代才可提交 |
| Action / Action Ledger | intent,params_hash,approval,reservation,external_id,result,status | (company,capability,intent) 唯一；同键异参拒绝 |
| Grant/Approval / Kernel | scope,purpose,limits,hash,expires,revoked_epoch | 消耗次数原子更新，不可负值 |
| Budget/Reservation/Usage / Economics | currency,amount,status,provider_bill_ref | reserve_key 与结算凭据唯一 |
| Artifact/Dependency / Artifact | type,hash,owner,rights,storage,verification | 版本不可覆盖，引用同 company 或公开许可 |
| Memory/Source / Knowledge | claim,type,valid_time,recorded_time,evidence,status | provenance 可反向查询 |
| Event/Outbox/Inbox / Kernel | aggregate/version,consumer,event_id,delivery_state | (consumer,event_id) 去重 |
| Experiment/Evaluation / Evaluation | dataset,holdout,profile,metrics,sample_n,interval | 数据/评分版本固定，候选无写权限 |
| Commitment / Business | customer,authority,owner,deadline,fulfillment | 对外承诺必须有有效授权 |

## Checkpoint v1

必有 checkpoint_id、run_id、schema_version、manifest_hash、goal/plan/policy_refs、step_cursor、completed_step_refs、artifact/evidence_refs、pending_action_refs、external_handles、dependency_refs、budget_ledger_cursor、mailbox_cursor、next_intent、checksum。可含外显进展摘要；不得把摘要当全部状态，不含明文凭证和模型隐状态。恢复对当前权限、stop_epoch、版本、费用和远端状态重新核对。

## Execution Profile / Package

Profile 必有 profile_id/version、agent_manifest_ref、model_adapter_ref、model_capability_profile、skill_refs、context_policy_ref、tool_refs、workflow_ref、resource_request、quality/SLA_bounds、data_policy、reasoning_budget、est_total_cost、confidence。Package 必有 package_id/version、profile_constraints、input/output_schema、rules、examples/counterexamples、verification、exception_triggers、stop_conditions、evidence_refs、expires_at。选择后仍由内核决定是否准入。

## Artifact / 权利

rights 包含 source_license_ref、allowed_purposes、commercial_use、redistribution、personal_data_categories、region_constraints、retention_until、deletion_policy、provider_constraints。未知权利保持 unknown，不能等同允许。verification 包含 status、verifier、report_ref、tested_scope、tested_hash、evaluated_at；“verified”只对具体用途生效。

## 兼容与迁移

新增可选字段可兼容；删改语义必须主版本升级。消费者拒绝未知关键字段/枚举，不静默丢弃安全条件。读兼容旧 Run、写新版本；数据迁移采用 expand/backfill/validate/switch/contract，记录 migration_id 和可逆性。生产 DDL、完整 JSON Schema/OpenAPI/SQL 索引仍属实现阶段工件；本包是逻辑与字段契约，不声称已可直接部署。


## 审查修订字段（SR-02/03/04/05/09）

Action 关联 DispatchAttempt；attempt 持有 `dispatch_attempt_id`、`commit_sequence`、`handoff_at`、审批和 lease/预算引用，`reconciliation_owner` 属于核实记录。事件使用 `stream_id`、`stream_sequence`、`visibility_scope`；Outbox 内部采用 `source_sequence`。账本包含 net_headroom、available_to_authorize、unsettled_liability；恢复包含 recovery_epoch、ledger_watermark、old_site_fenced_at。所有时间与资格字段来自可信服务。

派生数据标签继承输入来源限制的合取。脱敏或聚合要降低级别时，须有专项验证、批准和可追溯依据。释放的权威检查及失效语义由 [DataReleaseGate 契约](specifications/DATA_RELEASE_PROTOCOL.md) 统一定义。


## Step、Mailbox、Blackboard与并发等待

Step状态 READY→LEASED→RUNNING→WAITING/VERIFYING→SUCCEEDED；失败可 RETRY_READY（新epoch、计重试）或 FAILED；失租标 LOST并先核实未决动作；旧Run终止，恢复新Run和新epoch；取消 CANCELLING→CANCELLED。WAITING恢复为READY_TO_RESUME再领新lease；终态不可被迟到心跳/结果覆盖。Task取消不删Step/Action证据，外部未决保持独立核实。

MailboxMessage(message_id,company,source,target,type,task_ref,payload_ref,sequence,received_at,applied_at,ack_state) 区分收件确认和业务生效确认；收件唯一键为(target,message_id)，业务生效与Inbox同事务。WAIT注册读取权威游标，在事务内记录wake filter和游标；已先到的匹配事件也能立即唤醒。事件处理和等待注册竞争通过CAS/同一事务锁闭合，不只依赖未来通知。

BlackboardEntry(company,scope_id,key,version,value_ref,writer_policy,read_acl,expires_at) 是有权限和CAS的共享工作状态，不是自由文本全公司广播；不持有权威余额/许可。更新引用Artifact或结构化值，敏感级沿来源继承；作用域过期保留最小审计。

## 预算贯穿示例（所有数字仅为解释）

额度100，预留40，确认实际25后保留未决风险15，余额60；核实最终费用30后才释放余量。超额费用拆列且全额入账，其他资金线的承诺保持原值。完整算例见 [预算工程契约](engineering/BUDGET_ACCOUNTING_SPEC.md)。晚到事实按 [独立入账契约](engineering/FACT_INGESTION_PROTOCOL.md) 去重，冲正使用新凭证并引用原事实。


`DataReleaseLabel` 记录公司、内容及派生依赖的固定引用、原始来源版本和权威权利/撤回代际；释放记录另关联当前 Grant/撤权代际、主体、目的与接收端。标签是可核对的输入，当前状态以权威服务为准。


## v1.1 数据约束
参见 [核心数据模型](specifications/CORE_DATA_MODEL.md)、[状态机](specifications/STATE_MACHINE.md)、[递归预算](specifications/HIERARCHICAL_BUDGET.md)、[智能权重](specifications/WEIGHT_POLICY.md)。这些文件明确细化原逻辑表，M0 须将核心字段转成正式 JSON Schema 与 DDL，并进行约束测试。

---

<!-- specifications/ERROR_CODES.md -->

# 统一错误分类

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

错误信封为 code/retryable/detail_ref/correlation_id/current_version/external_state/usage_pending。retryable 必须结合动作幂等和远端状态，不能仅按 HTTP 状态重发。

| code | 处理契约 |
|---|---|
| MODEL_TIMEOUT | 有限重试/熔断，已计费仍对账 |
| CAPABILITY_INSUFFICIENT | 诊断后申请兼容 profile，禁止自动提权 |
| CONTEXT_OVERFLOW | 分页/压缩/拆分或换兼容模型 |
| RETRIEVAL_INSUFFICIENT | 有界补检，缺口上报 |
| INVALID_OUTPUT | 保留原产物，有限修复且重验 |
| TOOL_UNAVAILABLE | 探测健康和有限退避 |
| TOOL_SCHEMA_CHANGED | 冻结版本或显式迁移后重编译 |
| PERMISSION_DENIED | 拒绝并申请明确授权，不能重试绕过 |
| BUDGET_EXCEEDED | 阻止新准入，结算已发生费用 |
| DATA_CONFLICT | 刷新权威版本，不能盲覆盖 |
| TASK_OBSOLETE | 停止旧计划新动作并核实在途 |
| EXTERNAL_STATE_UNKNOWN | 先查询或人工核实，禁自动重发副作用 |
| SECURITY_VIOLATION | 隔离停止并保留证据 |
| NO_FEASIBLE_PROFILE | 解释硬过滤淘汰原因并升级 |

错误详情脱敏但保留诊断引用。所有重试计费、计步、计入失败分母；权限与预算失败不得由更强模型“解决”。


## v1.2 扩展
`RESOURCE_BUSY` 暂时无资源，等待/有界重新准入；`INVALID_REQUEST` Schema或输入不合法，修正后新命令；`STALE_LEASE` 资格失效，禁止普通结果及新动作，交独立核实。

---

<!-- specifications/EVENT_PROTOCOL.md -->

# 事件可靠性、因果与异常处理

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## EventEnvelope v1

必填 event_id、event_type、schema_version、company_id、aggregate_type/id/version、occurred_at、ingested_at、actor、correlation_id、causation_id（根事件可空）、payload_ref/hash。task/run/step/action/org 与 policy_ref 按事件类型通过 payload 引用。可恢复事件必须含 `stream_id`、`stream_sequence`、`visibility_scope` 及 `resumable=true`。临时通知使用独立契约，不参与订阅恢复或事实消费。event_time 与 valid/observed/processed/deadline 不混用。

| 事件 | 前置状态 | 消费者/行为 |
|---|---|---|
| task.ready | contract/goal/plan 有效 | Scheduler 尝试准入 |
| step.claimed | 资源预算已原子预留 | Runtime 执行固定 Manifest |
| action.prepared | 意图与 hash 固定 | Policy/Approval 决定后续资格 |
| action.dispatch_intent | 派发资格、批准消费和 attempt 已原子提交 | Dispatcher 可领取待交接尝试 |
| action.handoff_marked | 唯一发送资格已登记，`handoff_at` 已持久化 | Stop/Reconciler 按可能发送盘点 |
| action.dispatched | 已验证提供方接受 | Reconciler 跟踪远端结果 |
| action.not_sent | 未取得发送资格并在守卫域关闭 | 停止盘点保留该证据 |
| action.unknown | 回执缺失或不可核实 | 仅查询/人工，禁盲重试 |
| task.result_submitted | deliverables 有 hash | Verifier 验收原契约 |
| artifact.promoted | 独立评测与许可满足 | Registry 更新新采用指针 |
| knowledge.invalidated | provenance 被撤回 | Cache/Index/在途任务再验证 |
| policy.revoked / stop.issued | 权威版本已提交 | 所有提交入口立即检查新代际 |
| usage.settled | 唯一账单证据 | Economics 原子转实际、释放余量 |

## 投递协议

业务状态+Outbox 同一事务；发布者按批次读取未确认事件，失败可重投。消费者先用 (consumer_id,event_id) 建 Inbox 去重，在本地事务内更新派生状态和消费结果，提交后确认消息。跨聚合只保证显式因果，不保证全局顺序；不以aggregate_version跳号判断事件缺口；以同一已授权订阅流stream_sequence和服务端游标核对，真实缺口补事件，超时进入异常队列。

重试次数、指数退避和 TTL 按事件类别设置并持久化；不可重试 Schema/权限错误立即 DLQ。DLQ 保存原信封/hash、错误码、尝试、owner 和修复记录；复投保留原 event_id，避免重复生效。DLQ 不可变成无人处理黑洞，queue/event lag、最老消息年龄和死信增长可观测。

## 关键边界

消费者去重只保证本地状态不重复生效；外部写入仍需要 Action 幂等与 UNKNOWN 协议。共享依赖事件按有效订阅者返回并检查输出范围。取消与结果乱序时按权威版本收敛，迟到结果留存为产物但不自动重启取消任务。停机事件传播可延迟，因此提交前读取权威 stop_epoch 而非仅靠通知。


## 聚合版本与事件序号分离（SR-03）

`aggregate_version` 是聚合 CAS 版本，同一版本可以产生多条事件，过滤后看到的版本也可以不连续。Outbox 中 `source_sequence` 是公司内权威源序号，仅在服务端使用。授权范围和过滤条件固定后，服务端为可见事件分配且持久化独立的 `stream_sequence`，在同一 `stream_id` 中从 1 连续递增；复投保留 event_id 与对应流位置。客户端以绑定同一 stream 和权限范围的不透明游标重拉下一段，一旦出现真正的流序号缺口，必须先补齐再推进游标。服务端逐次核对当前权限；范围变化或保留期耗尽时显式要求 rebase，签发新 stream 和新的授权基线。

可重建投影可从授权快照恢复。消费 Action、费用、承诺、补偿等逐笔事实时，rebase 要以已持久化的事实检查点与权威账本对账，逐条补足到新基线的 `ledger_watermark`，保留未决清单并确认每条事实已应用或入待核实队列，再启用新的消费游标。证据查不到时暂停并告警。普通补拉也需在 Inbox 去重、事实/派生状态写入和游标推进同一事务提交后确认。


派发相关事件的 payload 均引用 `dispatch_attempt_id` 和 `commit_sequence`。`action.dispatch_intent` 表示取得本地资格，`action.handoff_marked` 表示可能已发，`action.dispatched` 表示已确证接受，`action.unknown` 表示待核实。经过独立核实的晚到回执在停止之后仍可入事实账本。

订阅开通、断线后重建基线和逐笔事实分页面向调用方的协议见 [读取与恢复](engineering/READ_AND_RECOVER.md)。

---

<!-- specifications/HIERARCHICAL_BUDGET.md -->

# 递归预算与资源核算协议

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 三种账本分离
BudgetAccount 表示经授权的经营额度；Envelope 表示根任务或子任务可使用的支出权限；Reservation 表示已向真实资源做出的承诺。Allocation/CostAllocation 仅记录责任中心，不再创造实际支出。资金余额、信用额度、预算授权、模型配额四者不等价。所有金额整数最小单位并携币种；GPU 秒、Token、调用次数等使用独立 unit；禁止混算。

| 实体 | 字段与关系 |
|---|---|
| BudgetAccount | company_id, account_id, parent_account_id, period, currency, limit, version, status |
| BudgetAllocation | source_account, target_account, cap, period, grant_ref, version |
| ResourceEnvelope | root_task_id, parent_envelope_id, funding_shares, hard_limits, delegation_caps, expires_at, version |
| Reservation | envelope, step/action, amount, unit, risk_hold, status, reserve_key, provider_ref |
| UsageEntry | usage_id, fact_id, provider_bill_key, unit, amount, posted_at, correction_of；UsageAllocation 关联预留、原分摊、覆盖额与超额 |
| CostAllocation | usage_id, beneficiary_account, share_basis, amount, allocation_version |

## 2. 预算守恒
对单一资源额度，account 自由授权额 = limit − direct settled − direct outstanding reservations − 已承诺子账户额度（子账户自身支出不能再从 parent direct 扣一次）；子账户支出在合并财务视图向上汇总而非重复扣款。任务 envelope 是对该额度的分配，根 envelope 预占授权份额，子 envelope 仅拆分其份额，不在全局重新占一次；真实调用 reservation 从叶级可用份额转为占用。可用额不得为负；净剩余可因已发生实际费用超预留而为负，必须如实入账。不得通过跨组织调用、创建子任务或换模型重置额度。

资金账户额度下调若低于已承诺部分：冻结新支出、通知 owner，未用额度可按有效授权收回；既有义务不可删除。续期是新授权，不自动平移过去费用。多币种在账本各自对账；换汇估计另记汇率来源/时间，不能混淆原始费用。

## 3. 跨组织服务
REQUEST 明确 payer、beneficiary、max_cost、funding_shares 与费用类型。默认由请求方承担本次服务调用成本；研发公共资产是否从 Engineering 能力投资池支出，需要明确批准（拟议默认，不是用户已决定的财务规则）。若多方共同出资，按固定金额或比例原子预留各叶账户；任一不足全不准入。共享工具研发成本按投资项目管理，后续调用只计实际新增成本；可做内部摊销，但与真实公司总费用分开。取消时释放未用承诺给原出资账户，已发生和不确定成本继续追踪。

## 4. 准入、计量、对账
```
reserve(root, envelope, profile, step, estimate, request_key):
    lock(account/envelope/resource rows in canonical order)
    verify current grant, all ancestor allocations and root caps
    verify complete resource set incl. protected review capacity
    if any unavailable: rollback all; return BUDGET_EXCEEDED or RESOURCE_BUSY
    insert unique reservation(s); lease + outbox in same transaction
```
结算将已归属费用按资金线拆为额度覆盖额和超额，并保留其他分支或其他预留的占用。根承诺仅扣除额度覆盖额。超额触发冻结，真实事实仍继续入账。详见 [工程预算与算例](engineering/BUDGET_ACCOUNTING_SPEC.md) 和 [晚到事实契约](engineering/FACT_INGESTION_PROTOCOL.md)。

## 5. 智能预算归属
所有模型推理、任务分类、摘要、查询改写、embedding、reranking、验证、子 Agent、重试、推测分支、工具内部模型及 Codex 执行均关联 root_task_id 和 spend category。对外部不可拆分计量采用总费用及风险预留，明确 unknown，禁止按零成本计算。非业务系统维护任务须使用显式 maintenance envelope。安全与必要核实拥有独立保护额度，不得被普通任务耗尽。审核不可在业务执行花光预算后被跳过。

## 6. 验收
并发最后一元、两方出资失败回滚、父额度下调、子预算重复领取、账单重复/更正、超额实际负债、取消共享任务、Codex 未确认费用、验收资源饥饿均需自动化负例。每个 UsageEntry 在公司真实总账只出现一次；子任务、责任中心统计不得改变这一事实。


## v1.2 工程契约
本节上文为逻辑概述；涉及 M0/M1 的细化以 [新工程契约](engineering/BUDGET_ACCOUNTING_SPEC.md) 为准。未覆盖部分保留，冲突登记后再实施。

---

<!-- specifications/REQUIREMENTS_REGISTRY.md -->

# 需求登记册 v1.2

原209条ID保留；新增14条ENG需求。WGT迁移沿用v1.1。A/B/C/D是建设策略，非首版里程碑。依赖为语义关联，真正阻塞由工作包DAG决定。均为未实施/未验收。

历史备注：旧材料称 12 类消息、17 项操作。当前登记与验收逐名核对 M04 的 11 类任务消息与 M05 的 16 项 Harness 操作，见 [协议枚举](engineering/PROTOCOL_ENUMS.yaml)。

| ID | 需求 | 来源/确认 | 优先级/阶段 | 模块 | 语义依赖 | 工作包/里程碑 |
|---|---|---|---|---|---|---|
| ORG-001 | **递归组织**：组织可包含同构子组织，不固定层数 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [03](modules/03_ORGANIZATION.md) | — | PK10/M2 |
| ORG-002 | **组织自治**：在明确边界内自行处理常规事务 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [03](modules/03_ORGANIZATION.md) | ORG-001 | PK10/M2 |
| ORG-003 | **层级协作与返回**：不能解决的问题向上，共同上级向下，结果回原组织 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [03](modules/03_ORGANIZATION.md) | ORG-001 | PK10/M2 |
| ORG-004 | **预授权服务直调**：仅作为候选例外，不默认启用 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [03](modules/03_ORGANIZATION.md) | ORG-003,GOV-002 | PK10/M2 |
| ORG-005 | **关系分离**：组织树、任务 DAG、能力、权限、资产分开表达 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [03](modules/03_ORGANIZATION.md) | ORG-001 | PK10/M2 |
| HR-001 | **HR 动态派生**：依据业务缺口派生 Agent | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [06](modules/06_HR_COMPILER.md) | GOV-002 | PK11/M2 |
| HR-002 | **组织扩缩与退役**：试用、评测、晋升、合并、退役与复杂度治理 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [06](modules/06_HR_COMPILER.md) | HR-001 | PK11/M2 |
| AGT-001 | **身份运行解耦**：Role/Identity/Configuration/Instance/Run/Step/Action 分离 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](modules/05_AGENT_RUNTIME.md) | — | PK04/M1 |
| AGT-002 | **Agent Compiler**：将角色和契约编成版本化受限配置 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](modules/05_AGENT_RUNTIME.md) | HR-001,AGT-001 | PK11/M2 |
| AGT-003 | **三种运行形态**：持久、无状态、临时型按任务选择 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [05](modules/05_AGENT_RUNTIME.md) | AGT-001 | PK08/M1 |
| RUN-001 | **Harness**：受控执行循环、验收、停止和异常恢复 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](modules/05_AGENT_RUNTIME.md) | AGT-001 | PK08/M1 |
| RUN-002 | **Supervisor**：监督超时、停滞、异常和恢复 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](modules/05_AGENT_RUNTIME.md) | RUN-001,SCH-004 | PK08/M1 |
| RUN-003 | **Mailbox 与 Blackboard**：可靠收件、回执及带范围协作状态 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](modules/05_AGENT_RUNTIME.md) | GOV-002 | PK08/M1 |
| GOAL-001 | **任务契约与 Goal Engine**：目标分解保持根目标、验收及停止边界 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | TASK-001 | PK10/M2 |
| TASK-001 | **Task envelope**：保留 root/parent/source/target/owner/acceptance/budget/hops/depth/route/dependencies/return | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | ORG-003 | PK10/M2 |
| TASK-002 | 任务协议采用 M04 实列的 11 类消息，逐类定义状态、权限及失败契约 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | TASK-001 | PK10/M2 |
| TASK-003 | **状态机与结果核验**：区分任务、Run、Action 及外部 UNKNOWN | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | RUN-001 | PK08/M1 |
| TASK-004 | **递归与路由止损**：hops/depth/route、循环检测与上限 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | TASK-001 | PK10/M2 |
| SCH-001 | **事件驱动**：等待事件释放计算资源，持久化可唤醒 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [07](modules/07_SCHEDULER.md) | TASK-003 | PK05/M1 |
| SCH-002 | **Step 级调度**：按步骤资源需求调度，不只按 Agent | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](modules/07_SCHEDULER.md) | AGT-001,SCH-001 | PK14/M3 |
| SCH-003 | **Push/Pull 与匹配**：硬能力/权限筛选后考虑亲和性、成本、质量 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](modules/07_SCHEDULER.md) | SCH-002,GOV-002 | PK14/M3 |
| SCH-004 | **租约及代际令牌**：执行资格过期后旧实例提交失效 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [07](modules/07_SCHEDULER.md) | TASK-003 | PK05/M1 |
| SCH-005 | **预算原子预留**：并发任务在派发前预留、结算和释放预算 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [07](modules/07_SCHEDULER.md) | TASK-001 | PK06/M1 |
| SCH-006 | **依赖优先级继承**：缓解依赖倒置，完成/取消后回收提升 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](modules/07_SCHEDULER.md) | SCH-002 | PK14/M3 |
| SCH-007 | **公平背压限额**：限制队列、并发与组织资源占用 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](modules/07_SCHEDULER.md) | SCH-001,SCH-005 | PK08/M1 |
| SCH-008 | **共享任务引用计数**：取消以消费者关系为依据 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](modules/07_SCHEDULER.md) | TASK-001 | PK14/M3 |
| SCH-009 | **沙盒推测执行**：推测分支不得产生真实外部副作用 | P2（沿用原条目；当前依据见 H/T） / D | P1/D | [07](modules/07_SCHEDULER.md) | GOV-003 | PK17/LATER |
| MOD-001 | **模型与认知策略路由**：同时选择模型、检索与规划策略 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [10](modules/10_MODEL_GATEWAY.md) | RUN-001 | PK08/M1 |
| CTX-001 | **深度上下文设计**：不只拼接聊天摘要，明确构建与交接机制 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [11](modules/11_CONTEXT.md) | AGT-001 | PK08/M1 |
| CTX-002 | **八层与动态预算**：保留八层概念，具体层名为候选映射 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [11](modules/11_CONTEXT.md) | CTX-001 | PK08/M1 |
| CTX-003 | **上下文管理操作**：pin/page/compress/invalidate/cache/handoff | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [11](modules/11_CONTEXT.md) | CTX-002,GOV-002 | PK08/M1 |
| MEM-001 | **分层记忆与权威状态**：工作/情景/语义/程序/关系；实时状态独立 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [12](modules/12_MEMORY.md) | CTX-001 | PK12/M3 |
| MEM-002 | **候选验证晋升**：记忆写入有来源、验证和晋升流程 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [12](modules/12_MEMORY.md) | MEM-001 | PK12/M3 |
| MEM-003 | **冲突及反向失效**：版本修订、来源追踪、下游失效与分层隔离 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [12](modules/12_MEMORY.md) | MEM-002 | PK12/M3 |
| MEM-004 | **信念与预测校准**：区分事实、假设、信念、预测、决策、政策 | P2（沿用原条目；当前依据见 H/T） / D | P1/D | [12](modules/12_MEMORY.md) | MEM-002 | PK17/LATER |
| RAG-001 | **深度 RAG 设计**：检索策略、证据、权限与时效系统化设计 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [13](modules/13_HYBRID_RAG.md) | GOV-002 | PK12/M3 |
| RAG-002 | **混合路由**：向量、关键词、关系、SQL、API 按问题组合 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [13](modules/13_HYBRID_RAG.md) | RAG-001,MEM-001 | PK12/M3 |
| RAG-003 | **硬过滤融合重排**：ACL/租户硬过滤、融合、重排、证据与时效 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [13](modules/13_HYBRID_RAG.md) | RAG-001 | PK12/M3 |
| RAG-004 | **有限二次检索**：补缺检索具有预算、轮次与停止条件 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [13](modules/13_HYBRID_RAG.md) | RAG-002,SCH-005 | PK12/M3 |
| RAG-005 | **Execution RAG**：复用相似任务策略及失败经验 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [14](modules/14_EXECUTION_RAG.md) | RAG-002,MEM-003 | PK14/M3 |
| MCP-001 | **MCP-first 非 MCP-only**：优先 MCP，其他协议经受控 Adapter | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [15](modules/15_MCP_GATEWAY.md) | GOV-002 | PK07/M1 |
| MCP-002 | **Gateway**：能力注册、发现、鉴权、审计 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [15](modules/15_MCP_GATEWAY.md) | MCP-001 | PK07/M1 |
| MCP-003 | **内核控制接口分权**：业务工具不可获得隐式内核管理权限 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [15](modules/15_MCP_GATEWAY.md) | MCP-002 | PK07/M1 |
| MCP-004 | **外部运行生命周期**：按能力声明 start/status/events/checkpoint/resume/cancel/artifacts/usage/health/cleanup | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [15](modules/15_MCP_GATEWAY.md) | MCP-002,TASK-003 | PK07/M1 |
| DEV-001 | **研发控制专业程序**：研发 Agent 经 MCP 驱动 Codex 等程序 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [16](modules/16_RUNTIME_ADAPTERS.md) | MCP-001,ORG-003 | PK13/M3 |
| DEV-002 | **Codex Adapter 选型**：SDK/CLI 及实际生命周期能力待查 | P2（沿用原条目；当前依据见 H/T） / V | P1/A | [16](modules/16_RUNTIME_ADAPTERS.md) | DEV-001,MCP-004 | PK13/M3 |
| EVO-001 | **业务驱动程序化**：媒体发现重复，通过上级向产品/研发提需求 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [20](modules/20_EVOLUTION.md) | ORG-003,DEV-001 | PK13/M3 |
| EVO-002 | **Skill 自主提炼复用**：把有效方法沉淀为可复用 Skill | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [20](modules/20_EVOLUTION.md) | EVO-001 | PK13/M3 |
| EVO-003 | **能力类型区分**：Skill/Workflow/Tool/Agent 分离并可组合 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [20](modules/20_EVOLUTION.md) | EVO-002 | PK13/M3 |
| EVO-004 | **能力生命周期**：提炼、独立测试、版本、灰度、回滚、维护、淘汰 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [20](modules/20_EVOLUTION.md) | EVO-002,GOV-003 | PK13/M3 |
| EVO-005 | **进化防火墙**：提交权和批准执行权分离 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [20](modules/20_EVOLUTION.md) | GOV-003 | PK13/M3 |
| EVO-006 | **评测模拟回放对照**：离线验证与真实经营验证分开 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [20](modules/20_EVOLUTION.md) | EVO-004 | PK13/M3 |
| ASSET-001 | **独立企业资产层**：能力、知识、代码、蓝图、经营和失败长期保存 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [19](modules/19_ARTIFACTS.md) | AGT-001 | PK07/M1 |
| GOV-001 | **人类控制与紧急停止**：可撤销授权、止损、停止和审计 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [23](modules/23_SECURITY.md) | RUN-001 | PK09/M1 |
| GOV-002 | **权限交集与任务授权**：限制性交集、临时授权、代理链和数据流向防绕过 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [23](modules/23_SECURITY.md) | AGT-001 | PK04/M1 |
| GOV-003 | **精确审批与职责分离**：批准绑定具体对象、参数、版本、额度和期限 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [23](modules/23_SECURITY.md) | GOV-002 | PK04/M1 |
| GOV-004 | **幂等和 Outbox**：持久化状态与事件关联，重复不重复生效 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [17](modules/17_ACTION_WORKFLOW.md) | TASK-003 | PK07/M1 |
| GOV-005 | **外部 UNKNOWN 核实**：不确定外部状态先核实再重试或补偿 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [17](modules/17_ACTION_WORKFLOW.md) | GOV-004,MCP-004 | PK07/M1 |
| GOV-006 | **故障隔离降级灾备**：故障域、备份恢复、降级及演练 | P2（沿用原条目；当前依据见 H/T） / D | P0/B | [24](modules/24_RELIABILITY.md) | GOV-004 | PK09/M1 |
| GOV-007 | **租户隔离**：数据、检索、执行、缓存、日志和资产隔离 | P2（沿用原条目；当前依据见 H/T） / D | P0/B | [23](modules/23_SECURITY.md) | GOV-002 | PK17/LATER |
| ECON-001 | **商业价值与最小必要智能**：记录全成本、质量、创始人注意力和净贡献 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [21](modules/21_ECONOMICS.md) | SCH-005 | PK06/M1 |
| ECON-002 | **价值及复杂度治理**：资产价值链、失败记录、多时间尺度与健康诊断 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [21](modules/21_ECONOMICS.md) | ECON-001,ASSET-001 | PK14/M3 |
| MVP-001 | **纵向业务闭环**：公开资讯到发现重复、研发、验证、注册、Skill、下一批复用 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [32](modules/32_MVP.md) | EVO-001,EVO-002,GOV-005 | PK14/M3 |
| MVP-002 | **A/B/C 对照**：单 Agent、固定多 Agent、OPC 同口径比较 | P2（沿用原条目；当前依据见 H/T） / V | P1/A | [32](modules/32_MVP.md) | MVP-001,ECON-001 | PK14/M3 |
| TECH-001 | **模块化单体与存储**：小型单体、PostgreSQL 等只是候选 | P2（沿用原条目；当前依据见 H/T） / V | P1/A | [31](modules/31_DEPLOYMENT.md) | GOV-004,SCH-005 | PK09/M1 |
| TECH-002 | **数字及技术效果**：所有比例、阈值、指标、收益均待验证 | P2（沿用原条目；当前依据见 H/T） / V | P1/D | [31](modules/31_DEPLOYMENT.md) | MVP-002 | PK17/LATER |
| DOC-001 | **保留历史与来源**：八份可编辑 Markdown，明确用户/建议/待验证 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [29](modules/29_DATA_API.md) | — | PK01/M0 |
| WGT-R-001 | 多维 Agent 能力画像 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-002 | 多维 Model 能力画像 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [10](modules/10_MODEL_GATEWAY.md) | security,economics | PK07/M1 |
| WGT-R-003 | 任务 T0..T5 智能需求分级 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-004 | 高性能判断、低成本重复执行 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-005 | 复杂度/风险/紧急/价值/不确定/可逆分离 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-006 | 硬过滤与最小可行全成本 | v1.0重建映射保留（旧WGT同号非原语义） / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-007 | 执行步骤升降级与根因诊断 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-008 | 质量感知与独立验收 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| WGT-R-009 | 权重配置版本与人工干预 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/B | [27](modules/27_FOUNDER_CONSOLE.md) | task,security,observability | PK15/M4 |
| WGT-R-010 | 权重更新置信度与漂移 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/B | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| WGT-R-011 | 执行包/Skill/工具智能杠杆 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/B | [18](modules/18_SKILL_CAPABILITY.md) | artifact,evolution,mcp_gateway | PK12/M3 |
| WGT-R-012 | 权重不得提升权限 | v1.0重建映射保留（旧WGT同号非原语义） / D | P0/A | [23](modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| INT-001 | Agent 能力与权限解耦 | T:cedf0742 原编号；具体契约 N / D | P0/A | [23](modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| INT-002 | 任务风险与复杂度独立分级 | T:cedf0742 原编号；具体契约 N / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-003 | 智能资源预算管理 | T:cedf0742 原编号；具体契约 N / D | P0/A | [09](modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| INT-004 | Agent与Model联合匹配 | T:cedf0742 原编号；具体契约 N / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-005 | Execution Profile | T:cedf0742 原编号；具体契约 N / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-006 | 质量与总执行成本优化 | T:cedf0742 原编号；具体契约 N / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-007 | 智能资源共享池 | T:cedf0742 原编号；具体契约 N / D | P1/B | [09](modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| INT-008 | 自适应推理深度 | T:cedf0742 原编号；具体契约 N / D | P1/B | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-009 | 权重置信度管理 | T:cedf0742 原编号；具体契约 N / D | P1/B | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| INT-010 | 调度防震荡机制 | T:cedf0742 原编号；具体契约 N / D | P1/B | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-011 | 任务智能需求降级 | T:cedf0742 原编号；具体契约 N / D | P1/B | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-012 | Execution RAG | T:cedf0742 原编号；具体契约 N / D | P1/B | [14](modules/14_EXECUTION_RAG.md) | rag,evaluation,weights | PK14/M3 |
| INT-013 | 智能杠杆效益评估 | T:cedf0742 原编号；具体契约 N / D | P1/B | [21](modules/21_ECONOMICS.md) | kernel,artifact | PK06/M1 |
| INT-014 | 自适应调度策略学习 | T:cedf0742 原编号；具体契约 N / V | P1/D | [20](modules/20_EVOLUTION.md) | evaluation,skill,artifact,security | PK17/LATER |
| SCH-EXT-001 | 渐进式任务分类 | T:73e49a97 原编号；具体契约 N / D | P1/B | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| SCH-EXT-002 | 端到端质量预算 | T:73e49a97 原编号；具体契约 N / D | P1/B | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| SCH-EXT-003 | 多资源联合调度 | T:73e49a97 原编号；具体契约 N / D | P0/A | [07](modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| SCH-EXT-004 | 调度策略层级及冲突管理 | T:73e49a97 原编号；具体契约 N / D | P0/A | [07](modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| SCH-EXT-005 | 调度冷启动机制 | T:73e49a97 原编号；具体契约 N / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| EVA-EXT-001 | Agent及资产贡献归因 | T:73e49a97 原编号；具体契约 N / D | P2/B | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| EVA-EXT-002 | 延迟经营反馈 | T:73e49a97 原编号；具体契约 N / D | P1/B | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| EVA-EXT-003 | 评测覆盖与样本偏差管理 | T:73e49a97 原编号；具体契约 N / D | P1/B | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| GOV-EXT-001 | 批量错误影响范围控制 | T:73e49a97 原编号；具体契约 N / D | P1/B | [24](modules/24_RELIABILITY.md) | kernel,actions,observability | PK09/M1 |
| GOV-EXT-002 | 模型级数据访问约束 | T:73e49a97 原编号；具体契约 N / D | P0/A | [23](modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| GOV-EXT-003 | 最小必要信息交接 | T:73e49a97 原编号；具体契约 N / D | P0/A | [11](modules/11_CONTEXT.md) | memory,rag,security | PK08/M1 |
| GOV-EXT-004 | 内核不变量测试 | T:73e49a97 原编号；具体契约 N / D | P0/A | [02](modules/02_KERNEL.md) | security,economics | PK04/M1 |
| EVO-EXT-001 | Agent岗位自动化替代 | T:73e49a97 原编号；具体契约 N / D | P2/B | [20](modules/20_EVOLUTION.md) | evaluation,skill,artifact,security | PK13/M3 |
| ECO-EXT-001 | 四类资本投入产出评估 | T:73e49a97 原编号；具体契约 N / D | P3/B | [09](modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| HND-001 | 原始经营方向：AI-native OPC 经营媒体/内容/产品/软件/工具；全面预先设计而非首版全建 | H（当前用户交接） / U | P1/A | [01](modules/01_CONSTITUTION.md) | kernel | PK00/M0 |
| HND-002 | 递归组织与共同上级：递归 Organization；跨组织向父上报、共同上级下派、结果返回 | H（当前用户交接） / U | P1/A | [03](modules/03_ORGANIZATION.md) | kernel,task | PK10/M2 |
| HND-003 | HR 与研发闭环：HR 按业务派生；重复劳动经上级向研发提程序化需求；经 MCP 控制 Codex 等程序 | H（当前用户交接） / U | P1/A | [06](modules/06_HR_COMPILER.md) | runtime,evaluation,security | PK11/M2 |
| HND-004 | MCP 与知识能力方向：MCP-first 非 MCP-only；Skill/记忆/RAG | H（当前用户交接） / U | P1/A | [15](modules/15_MCP_GATEWAY.md) | kernel,security,artifact | PK07/M1 |
| HND-005 | 最新智能权重方向：高性能承担判断决策、低成本承担重复非判断任务；权重专题不得遗漏 | H（当前用户交接） / U | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| HND-006 | 内核四平面与九层：确定性小内核；Control/Cognitive/Execution/Evolution；资产基础设施；九层仅覆盖视图 | H（当前用户交接） / D | P0/A | [02](modules/02_KERNEL.md) | security,economics | PK04/M1 |
| HND-007 | 独立关系与服务目录：组织树/任务DAG/资产能力权限图分开；home org/项目矩阵；服务I/O权限成本SLA验收；直调仅建议 | H（当前用户交接） / D | P1/A | [03](modules/03_ORGANIZATION.md) | kernel,task | PK10/M2 |
| HND-008 | 消息信封与任务契约：M04 的 11 类任务消息；root/parent/source/target/owner/return/deps/route/budget/hop/depth/version；完整任务契约 | H（当前用户交接） / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | kernel,organization | PK05/M1 |
| HND-009 | 目标版本与运行状态：goal/objective/plan/task/run/step/action；goal/plan失效；Task与Run分离；等待保留外部资源 | H（当前用户交接） / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | kernel,organization | PK05/M1 |
| HND-010 | 并发可靠性与副作用：checkpoint/租约/fencing/CAS/原子预算/outbox/去重/乱序/DLQ/共享引用/取消/幂等/UNKNOWN/Saga/不可逆升级 | H（当前用户交接） / D | P0/A | [17](modules/17_ACTION_WORKFLOW.md) | kernel,mcp_gateway | PK07/M1 |
| HND-011 | Agent 编译与 HR 分工：Role/Identity/Config/Instance/Run/Step/Action；三形态；Blueprint→固定Manifest→评测试用上线→退役复制 | H（当前用户交接） / D | P1/A | [06](modules/06_HR_COMPILER.md) | runtime,evaluation,security | PK11/M2 |
| HND-012 | Harness 与监督：observe/context→plan→policy/budget→act→observe→checkpoint/evaluate→wait/escalate/stop；确定性Supervisor；M05 的 16 项 Harness 操作 | H（当前用户交接） / D | P1/A | [05](modules/05_AGENT_RUNTIME.md) | kernel,task,context | PK08/M1 |
| HND-013 | AEE 迁移与调试：十空间；结构化迁移非隐状态；断点回放无真实副作用；实时干预十项并版本化 | H（当前用户交接） / D | P1/A | [05](modules/05_AGENT_RUNTIME.md) | kernel,task,context | PK08/M1 |
| HND-014 | 四层与多资源调度：goal/org/agent/resource；Push/Pull/Step；继承关键路径期限；公平aging背压配额安全抢占联合准入死锁防范 | H（当前用户交接） / D | P1/A | [07](modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| HND-015 | 调度经济与复用：预留验收资源；去重缓存；沙盒推测；粒度沟通成本 | H（当前用户交接） / D | P1/A | [07](modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| HND-016 | 独立画像与任务分类：capability/model/trust/authority/priority/affinity；T0..T5；风险紧急价值不确定可逆置信与渐进分类 | H（当前用户交接） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| HND-017 | Profile 与全成本：权限预算地域敏感兼容依赖硬过滤；Agent+Model+Skill+Context+Tool+Workflow；满足质量SLA最小总成本 | H（当前用户交接） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| HND-018 | 智能预算与例外管理：推理深度；升降级根因诊断先检索实验；高性能Execution Package低成本执行异常升级 | H（当前用户交接） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| HND-019 | 权重评测与治理：独立验证抽检；偏差区间样本holdout延迟反馈归因非因果；人工混合自动/版本审批解释/防震荡冷启动探索漂移 | H（当前用户交接） / D | P1/A | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| HND-020 | 共享池与软硬件：批处理/前缀缓存/本地云亲和；共享池保底应急；多资源水平垂直/协作亲和/Execution RAG | H（当前用户交接） / D | P1/B | [09](modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| HND-021 | 智能经济与四资本：杠杆/难度迁移/边际价值；OPEX能力投资；Intelligence ROI；财务智能知识自动化；单位可验证价值成本 | H（当前用户交接） / D | P1/B | [09](modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| HND-022 | 上下文八层：L0治理L1战略L2组织L3身份L4任务项目L5检索L6技能工具L7状态；预算输出pin压缩分页失效最小交接；四档案 | H（当前用户交接） / D | P1/A | [11](modules/11_CONTEXT.md) | memory,rag,security | PK08/M1 |
| HND-023 | 记忆与信念治理：五类记忆/权威状态分开；验证晋升冲突失效归档删除/provenance；七类Belief；预测校准失败库场景证据等级 | H（当前用户交接） / D | P1/B | [12](modules/12_MEMORY.md) | artifact,security | PK12/M3 |
| HND-024 | 混合与执行检索：query intent/entity/time ACL前置；向量关键词可选图SQL/API融合重排时效反例有限补检；权威状态不RAG | H（当前用户交接） / D | P1/A | [13](modules/13_HYBRID_RAG.md) | memory,context,security | PK12/M3 |
| HND-025 | 知识数据生命周期：采集解析清洗分类切片索引；跨语言多模态embedding迁移；删除缓存索引；双时间防未来泄漏；缓存目的版本权限 | H（当前用户交接） / D | P1/A | [13](modules/13_HYBRID_RAG.md) | memory,context,security | PK12/M3 |
| HND-026 | 网关与外部适配：MCP注册发现鉴权审计成本限流Schema依赖；ModelGateway/Router分离；Codex实际能力声明/异步隔离测试不擅上线 | H（当前用户交接） / D | P1/A | [16](modules/16_RUNTIME_ADAPTERS.md) | mcp_gateway,runtime,security | PK13/M3 |
| HND-027 | 能力与交付物：Skill/Tool/Workflow/Agent/Knowledge；Skill层级SKILL.md扩展拟议；提炼去重评测灰度回滚弃用；Artifact元数据十类型分块 | H（当前用户交接） / D | P1/A | [18](modules/18_SKILL_CAPABILITY.md) | artifact,evolution,mcp_gateway | PK12/M3 |
| HND-028 | 统一契约错误时间迁移：14错误码；六时间；Schema兼容旧Run；代码回滚不等于数据回滚 | H（当前用户交接） / D | P0/A | [29](modules/29_DATA_API.md) | kernel | PK01/M0 |
| HND-029 | 权限审批与凭证：权限限制交集/委派链/返回防代理；审批hash额度次数时间；七能力分离；L0..L5；vault轮换脱敏撤销应急 | H（当前用户交接） / D | P0/A | [23](modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| HND-030 | 数据与入口安全：sandbox/egress/Codex子调用/prompt injection；全模型embedding/cache/log/replay/eval授权敏感；company_id；入口认证去重准入 | H（当前用户交接） / D | P0/A | [23](modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| HND-031 | 权利与客户承诺：版权许可个人信息保留跨境供应商平台条款rights；客户承诺授权责任截止履约 | H（当前用户交接） / D | P1/B | [22](modules/22_BUSINESS.md) | organization,economics,security | PK15/M4 |
| HND-032 | 停止降级灾备：六级停止/在途核实；五级降级；故障隔离灾备恢复演练/无副作用回放；SLO尾延迟queue/event lag/脱敏保留 | H（当前用户交接） / D | P0/A | [24](modules/24_RELIABILITY.md) | kernel,actions,observability | PK09/M1 |
| HND-033 | 测试与批量影响：内核不变量；unit/contract/integration/Agent/RAG/property/security/concurrency/chaos/load/migration/DR/business；blast radius灰度追踪 | H（当前用户交接） / D | P1/A | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| HND-034 | 财务与市场经营：预算全生命周期；全资源人工成本；预计成交结算到账；收入支出退款资产利润现金流；客户支持市场验证销售承诺 | H（当前用户交接） / D | P1/A | [21](modules/21_ECONOMICS.md) | kernel,artifact | PK06/M1 |
| HND-035 | 注意力与认知周期：goal/task分离；attention router授权缺席；快执行管理学习战略/日周月；失败反事实数字孪生非市场预测 | H（当前用户交接） / D | P1/B | [27](modules/27_FOUNDER_CONSOLE.md) | task,security,observability | PK15/M4 |
| HND-036 | 受控进化与自举：防火墙禁自改治理预算审计验收；资产owner消费者维护弃用归因复杂度；无私有蓝图/扩展点/独立初始化恢复/不依赖隐思维 | H（当前用户交接） / D | P1/B | [20](modules/20_EVOLUTION.md) | evaluation,skill,artifact,security | PK13/M3 |
| HND-037 | 真实纵向MVP：公开资讯→重复→上级研发→Codex沙盒→独立验收→MCP→Skill→下一轮复用→成本质量人工对照 | H（当前用户交接） / D | P1/A | [32](modules/32_MVP.md) | all | PK14/M3 |
| HND-038 | 对照与性能口径：A单/B固定多/C OPC；故障注入基线上线门槛；全部数字示例非实测 | H（当前用户交接） / V | P1/A | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| HND-039 | 候选栈与检索：模块化单体候选Python/FastAPI React/Next PostgreSQL/pgvector Git Docker强隔离；Temporal ADR/按需Redis对象OTel；中文/FTS非默认BM25 | H（当前用户交接） / V | P1/A | [31](modules/31_DEPLOYMENT.md) | kernel,data,reliability | PK04/M1 |
| HND-040 | 分期与提前固定：A设计建设B设计后建C预留D研究；ID隔离状态版本权限预算事件引用溯源先定 | H（当前用户交接） / D | P0/A | [32](modules/32_MVP.md) | all | PK14/M3 |
| HND-041 | 覆盖与审查：32领域矩阵/六专业审查/返工风险/持续ARCHITECTURE_GAPS | H（当前用户交接） / D | P1/A | [29](modules/29_DATA_API.md) | kernel | PK01/M0 |
| HND-042 | 文档可追溯与边界：编号/来源/优先级/设计实现验收/模块数据接口异常安全测试依赖；原原则修订建议实验；不编造原文不称已实现 | H（当前用户交接） / U | P0/A | [29](modules/29_DATA_API.md) | kernel | PK01/M0 |
| SPEC-M001 | 愿景、宪法与人类主权工程契约 | N（本次细化） / D | P1/A | [01](modules/01_CONSTITUTION.md) | kernel | PK00/M0 |
| SPEC-M002 | 确定性内核与不变量工程契约 | N（本次细化） / D | P0/A | [02](modules/02_KERNEL.md) | security,economics | PK04/M1 |
| SPEC-M003 | 递归组织、服务目录与跨组织协作工程契约 | N（本次细化） / D | P1/A | [03](modules/03_ORGANIZATION.md) | kernel,task | PK10/M2 |
| SPEC-M004 | 目标、任务契约、消息与状态机工程契约 | N（本次细化） / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | kernel,organization | PK05/M1 |
| SPEC-M005 | Agent 身份、AEE、Harness 与 Supervisor工程契约 | N（本次细化） / D | P1/A | [05](modules/05_AGENT_RUNTIME.md) | kernel,task,context | PK08/M1 |
| SPEC-M006 | HR、Blueprint、Compiler 与生命周期工程契约 | N（本次细化） / D | P1/A | [06](modules/06_HR_COMPILER.md) | runtime,evaluation,security | PK11/M2 |
| SPEC-M007 | 四层调度与联合资源准入工程契约 | N（本次细化） / D | P1/A | [07](modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| SPEC-M008 | Agent 与模型权重、最小必要智能工程契约 | N（本次细化） / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| SPEC-M009 | 共享智能资源池与能力投资工程契约 | N（本次细化） / D | P1/B | [09](modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| SPEC-M010 | Model Gateway、Router 与供应商适配工程契约 | N（本次细化） / D | P1/A | [10](modules/10_MODEL_GATEWAY.md) | security,economics | PK07/M1 |
| SPEC-M011 | 八层上下文与认知连续性工程契约 | N（本次细化） / D | P1/A | [11](modules/11_CONTEXT.md) | memory,rag,security | PK08/M1 |
| SPEC-M012 | 分层记忆、信念与来源反向影响工程契约 | N（本次细化） / D | P1/B | [12](modules/12_MEMORY.md) | artifact,security | PK12/M3 |
| SPEC-M013 | Hybrid RAG 与知识生命周期工程契约 | N（本次细化） / D | P1/A | [13](modules/13_HYBRID_RAG.md) | memory,context,security | PK12/M3 |
| SPEC-M014 | Execution RAG 与协作经验工程契约 | N（本次细化） / D | P1/B | [14](modules/14_EXECUTION_RAG.md) | rag,evaluation,weights | PK14/M3 |
| SPEC-M015 | MCP-first 能力网关工程契约 | N（本次细化） / D | P1/A | [15](modules/15_MCP_GATEWAY.md) | kernel,security,artifact | PK07/M1 |
| SPEC-M016 | Codex 等外部运行环境适配工程契约 | N（本次细化） / D | P1/A | [16](modules/16_RUNTIME_ADAPTERS.md) | mcp_gateway,runtime,security | PK13/M3 |
| SPEC-M017 | Action Ledger、幂等与 Saga工程契约 | N（本次细化） / D | P0/A | [17](modules/17_ACTION_WORKFLOW.md) | kernel,mcp_gateway | PK07/M1 |
| SPEC-M018 | Skill、Tool、Workflow 与能力组合工程契约 | N（本次细化） / D | P1/A | [18](modules/18_SKILL_CAPABILITY.md) | artifact,evolution,mcp_gateway | PK12/M3 |
| SPEC-M019 | 交付物、企业资产与引用工程契约 | N（本次细化） / D | P1/A | [19](modules/19_ARTIFACTS.md) | security,data | PK07/M1 |
| SPEC-M020 | 进化、实验、复杂度与知识治理工程契约 | N（本次细化） / D | P1/B | [20](modules/20_EVOLUTION.md) | evaluation,skill,artifact,security | PK13/M3 |
| SPEC-M021 | 预算、成本、现金流与经营核算工程契约 | N（本次细化） / D | P1/A | [21](modules/21_ECONOMICS.md) | kernel,artifact | PK06/M1 |
| SPEC-M022 | 客户、市场、销售、支持与承诺工程契约 | N（本次细化） / D | P1/B | [22](modules/22_BUSINESS.md) | organization,economics,security | PK15/M4 |
| SPEC-M023 | 权限、隔离、凭证与不可信输入工程契约 | N（本次细化） / D | P0/A | [23](modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| SPEC-M024 | 可靠性、停止、降级与灾备工程契约 | N（本次细化） / D | P0/A | [24](modules/24_RELIABILITY.md) | kernel,actions,observability | PK09/M1 |
| SPEC-M025 | 独立评测、抽检与端到端验收工程契约 | N（本次细化） / D | P1/A | [25](modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| SPEC-M026 | 模拟、调试、反事实与历史回放工程契约 | N（本次细化） / D | P1/C | [26](modules/26_REPLAY.md) | evaluation,data,security | PK17/LATER |
| SPEC-M027 | 创始人控制台与实时干预工程契约 | N（本次细化） / D | P1/B | [27](modules/27_FOUNDER_CONSOLE.md) | task,security,observability | PK15/M4 |
| SPEC-M028 | 事件、监控、审计与可观测性工程契约 | N（本次细化） / D | P1/A | [28](modules/28_OBSERVABILITY.md) | kernel,data | PK09/M1 |
| SPEC-M029 | 统一数据模型、API 与事件契约工程契约 | N（本次细化） / D | P0/A | [29](modules/29_DATA_API.md) | kernel | PK01/M0 |
| SPEC-M030 | 插件、组织蓝图、自举与恢复工程契约 | N（本次细化） / D | P1/C | [30](modules/30_PLUGINS_BOOTSTRAP.md) | security,artifact,hr | PK17/LATER |
| SPEC-M031 | 部署边界、候选栈与迁移工程契约 | N（本次细化） / D | P1/A | [31](modules/31_DEPLOYMENT.md) | kernel,data,reliability | PK04/M1 |
| SPEC-M032 | 纵向 MVP、实验与阶段路线工程契约 | N（本次细化） / D | P1/A | [32](modules/32_MVP.md) | all | PK14/M3 |
| WGT-001 | Agent 多维能力权重 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | AGT-001 | PK08/M1 |
| WGT-002 | Model 多维能力权重 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [10](modules/10_MODEL_GATEWAY.md) | WGT-001 | PK08/M1 |
| WGT-003 | Task 智能需求分级 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | WGT-001,WGT-002 | PK08/M1 |
| WGT-004 | 加权 Agent 调度 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [07](modules/07_SCHEDULER.md) | WGT-001,WGT-003 | PK08/M1 |
| WGT-005 | 加权模型路由 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [10](modules/10_MODEL_GATEWAY.md) | WGT-002,WGT-004 | PK08/M1 |
| WGT-006 | 步骤级智能资源分配 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [07](modules/07_SCHEDULER.md) | ENG-001,WGT-005 | PK08/M1 |
| WGT-007 | 动态模型升级与降级 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | WGT-006 | PK08/M1 |
| WGT-008 | 决策专业参考权重 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/B | [33](modules/33_ORGANIZATION_OPERATIONS.md) | GOV-003,WGT-001 | PK15/M4 |
| WGT-009 | 基于历史绩效自动校准 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/B | [14](modules/14_EXECUTION_RAG.md) | WGT-001,WGT-010 | PK14/M3 |
| WGT-010 | 权重置信度与样本管理 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/B | [25](modules/25_EVALUATION.md) | WGT-001,WGT-002 | PK12/M3 |
| WGT-011 | 多种权重策略的对照实验 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/B | [25](modules/25_EVALUATION.md) | WGT-005,MVP-002 | PK14/M3 |
| WGT-012 | 自适应调度算法优化 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P3/D | [14](modules/14_EXECUTION_RAG.md) | WGT-009,WGT-011 | PK17/LATER |
| REV-001 | 核心状态机及唯一转换守卫 | 本轮架构审查新增建议 / D / D | P0/A | [04](modules/04_TASK_PROTOCOL.md) | TASK-003,SCH-004 | PK08/M1 |
| REV-002 | 递归预算与多方出资守恒 | 本轮架构审查新增建议 / D / D | P0/A | [21](modules/21_ECONOMICS.md) | SCH-005 | PK06/M1 |
| REV-003 | 根任务全链路资源核算 | 本轮架构审查新增建议 / D / D | P0/A | [21](modules/21_ECONOMICS.md) | REV-002 | PK06/M1 |
| REV-004 | 核心数据模型及版本/事务约束 | 本轮架构审查新增建议 / D / D | P0/A | [29](modules/29_DATA_API.md) | GOV-004,REV-001 | PK01/M0 |
| REV-005 | 正式威胁模型及隔离原型 | 本轮架构审查新增建议 / D / D | P0/A | [23](modules/23_SECURITY.md) | GOV-002,ENG-002 | PK02/M0 |
| REV-006 | 默认公司组织蓝图与独立审计 | 本轮架构审查新增建议 / D / D | P1/B | [33](modules/33_ORGANIZATION_OPERATIONS.md) | ORG-001,HR-001 | PK15/M4 |
| REV-007 | 经营决策与组织冲突协议 | 本轮架构审查新增建议 / D / D | P1/B | [33](modules/33_ORGANIZATION_OPERATIONS.md) | WGT-008 | PK15/M4 |
| REV-008 | 受控主动工作协议 | 本轮架构审查新增建议 / D / D | P1/B | [33](modules/33_ORGANIZATION_OPERATIONS.md) | GOAL-001 | PK15/M4 |
| REV-009 | 项目与Portfolio生命周期 | 本轮架构审查新增建议 / D / D | P1/B | [33](modules/33_ORGANIZATION_OPERATIONS.md) | ORG-005 | PK15/M4 |
| REV-010 | 软件供应链及独立发布 | 本轮架构审查新增建议 / D / D | P1/A | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | DEV-001,EVO-005 | PK13/M3 |
| REV-011 | 统一能力目录 | 本轮架构审查新增建议 / D / D | P1/A | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | EVO-003,MCP-002 | PK13/M3 |
| REV-012 | 进化变更预算与实验互斥 | 本轮架构审查新增建议 / D / D | P1/B | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | EVO-005 | PK13/M3 |
| REV-013 | 创始人注意力事项与精确干预 | 本轮架构审查新增建议 / D / D | P1/B | [33](modules/33_ORGANIZATION_OPERATIONS.md) | GOV-001 | PK15/M4 |
| REV-014 | 上下文与混合检索可验证契约 | 本轮架构审查新增建议 / D / D | P1/A | [11](modules/11_CONTEXT.md) | CTX-002,RAG-003 | PK12/M3 |
| REV-015 | 跨公司与能力市场扩展边界 | 本轮架构审查新增建议 / D / D | P2/C | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | GOV-007,REV-011 | PK17/LATER |
| REV-016 | 模型蒸馏及高级经营模拟研究 | 本轮架构审查新增建议 / D / D | P3/D | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | EVO-006 | PK17/LATER |
| ENG-001 | 基础Step claim与按步骤执行配置 | v1.2 审核增量建议 / D | P0/A | [07](modules/07_SCHEDULER.md) | SCH-001,SCH-004 | PK05/M1 |
| ENG-002 | 基础租户隔离与数据出口 | v1.2 审核增量建议 / D | P0/A | [23](modules/23_SECURITY.md) | GOV-002 | PK04/M1 |
| ENG-003 | 无模型最小自举与恢复入口 | v1.2 审核增量建议 / D | P0/A | [30](modules/30_PLUGINS_BOOTSTRAP.md) | ENG-002 | PK04/M1 |
| ENG-004 | ActionIntent/DispatchAttempt及跨实体不变量 | v1.2 审核增量建议 / D | P0/A | [17](modules/17_ACTION_WORKFLOW.md) | GOV-004,ENG-001 | PK07/M1 |
| ENG-005 | 精确预算守恒及多级根账本 | v1.2 审核增量建议 / D | P0/A | [21](modules/21_ECONOMICS.md) | SCH-005 | PK06/M1 |
| ENG-006 | 静态加权匹配与T0候选保留 | v1.2 审核增量建议 / D | P0/A | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | WGT-003,ENG-001 | PK08/M1 |
| ENG-007 | 最小机器可读接口与数据库契约 | v1.2 审核增量建议 / D | P0/A | [29](modules/29_DATA_API.md) | DOC-001 | PK01/M0 |
| ENG-008 | 开发包DAG及里程碑追溯 | v1.2 审核增量建议 / D | P0/A | [32](modules/32_MVP.md) | DOC-001 | PK01/M0 |
| ENG-009 | 动态计划修订 | v1.2 审核增量建议 / D | P1/B | [04](modules/04_TASK_PROTOCOL.md) | GOAL-001 | PK10/M2 |
| ENG-010 | MCP服务生命周期 | v1.2 审核增量建议 / D | P1/B | [15](modules/15_MCP_GATEWAY.md) | MCP-002 | PK13/M3 |
| ENG-011 | 供应商权益与稀缺配额 | v1.2 审核增量建议 / D | P1/B | [09](modules/09_INTELLIGENCE_RESOURCES.md) | INT-003 | PK13/M3 |
| ENG-012 | 责任交接协议 | v1.2 审核增量建议 / D | P1/B | [33](modules/33_ORGANIZATION_OPERATIONS.md) | HR-002 | PK11/M2 |
| ENG-013 | 经营规则确定性执行 | v1.2 审核增量建议 / D | P1/B | [33](modules/33_ORGANIZATION_OPERATIONS.md) | GOV-002 | PK15/M4 |
| ENG-014 | 自研生产/开发/恢复隔离 | v1.2 审核增量建议 / D | P1/B | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | GOV-003 | PK13/M3 |

---

<!-- specifications/STATE_MACHINE.md -->

# 权威状态机与执行事务

版本：v1.3.0-draft · 2026-11-27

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
| Approval | Policy service | EXHAUSTED、REVOKED、EXPIRED；消耗次数与派发意图同事务 |
| Reservation | Ledger | RELEASED、SETTLED；风险未清不得释放；更正作为新账目 |
| Capability version | Registry | RETIRED、REJECTED；QUARANTINED 禁止新执行；历史引用保留 |

## 3. Step 准入及等待
1. 读取权威 Task/Goal/Plan/Manifest、dependencies、current policy、stop epochs；仅 READY、READY_TO_RESUME、RETRY_READY 可被 claim。
2. 按统一锁序联合验证资源、root envelope、组织配额及当前 Step version；全部可用才创建 lease，epoch 递增，记录过期时间，写 Outbox。失败不留部分资源。
3. Worker 以 (company,step,epoch,run) 心跳和更新；同代已过期也拒绝提交。失租标 LOST，取消或核实外部作业，必要时旧 Run 终止并建立新 Run，逻辑 Step 保持原标识且下一次 claim 绑定新 Run。可证明无副作用或已核实后才进入 READY_TO_RESUME/RETRY_READY。
4. WAITING 注册 wake predicate 和事件游标，与权威事件/Inbox 检查避免丢唤醒；释放推理槽，不释放仍实际使用的外部资源。一次事件/超时只能唤醒一次。重新领取前重检权限与预算。VERIFYING 不持执行槽，独立验证由独立的验收 Step/服务运行，验证结果带证据及目标版本；验收失败只能有限返工或终止。
5. 取消/STALE 先阻断新动作，再通知所有活动 Run/Step；共享依赖仍有合法消费者则只取消订阅。迟到结果归档为诊断，不计作新目标结果。Task 最终取消不掩盖未决 Action；派生视图提示未决风险。需要重新执行时创建新任务/契约，不改变历史终态。

## 4. 外部动作的提交线性化
Prepare 创建 action_id 和稳定业务意图键，固定规范化参数 hash 与能力版本。Step 准入事务先预留预算；独立的 CommitGate 事务复查当前目标/计划、完整 Grant 链、租约、停机代际与已有预算，原子消耗一次批准资格并写 `DISPATCH_INTENT`、attempt、回执、审计和 Outbox。唯一出口在同一守卫域复查资格并持久化 `HANDOFF_MARKED` 后才可发送。停止先提交则禁止标记；标记先提交且发送或效果不明则纳入 `UNKNOWN` 核实。详见 [派发尝试协议](engineering/DISPATCH_ATTEMPT_PROTOCOL.md)。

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
本节上文为逻辑概述；涉及 M0/M1 的细化以 [新工程契约](engineering/DISPATCH_ATTEMPT_PROTOCOL.md) 为准。未覆盖部分保留，冲突登记后再实施。


## v1.2 Action/Attempt 状态修订
Action 增加 RETRY_READY；DispatchAttempt 为第8类状态机。仅新业务使用 current_policy 守卫，核实事实使用独立 Reconciler 权限；补偿另作新Action。`STATE_MACHINE.yaml` schema_version=2；历史 v1.1 状态不能直接复活，新旧状态映射需迁移测试。跨实体约束见 [CROSS_ENTITY_INVARIANTS.yaml](engineering/CROSS_ENTITY_INVARIANTS.yaml)。

Task 从 VERIFYING 返工到 READY 的守卫要求有权验收者的当前拒绝记录，并以同事务登记有上限的新轮；Step 失租继续使用原逻辑标识，根返工另建新轮的同名 Step。参见 [R1](engineering/REWORK_SHARING_HOLDOUT.md)。

普通失租不要求 Task 回到 READY。Supervisor 按 [同轮接替协议](engineering/LEASE_RECOVERY.md) 先隔离并核实旧 Run，再在 ACTIVE Task 下登记继任 Run 与 Step 的恢复边；仅正常 claim 取得更高 epoch。

Run 的 `new_step_lease` 守卫是同事务后置条件：合法唤醒先暂记 RUNNING，提交前须核对本次新 lease；取消已提交的 Run 无法因旧恢复回执获得租约。详见 [领取事务](engineering/LEASE_RECOVERY.md)。

---

<!-- specifications/SYSTEM_INVARIANTS.md -->

# 内核与系统不变量

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

| ID | 不变量 | 断言 |
|---|---|---|
| INV-001 | 单提交资格 | 旧epoch不可提交，即使进程复活 |
| INV-002 | 权限不膨胀 | 委派/权重/Skill不能增加有效许可 |
| INV-003 | 预算占用有界 | 并发准入承诺不超过额度，真实欠费另记 |
| INV-004 | 重复不重复生效 | 相同事件/账单本地只入账一次 |
| INV-005 | UNKNOWN不盲重试 | 远端未核实禁止重复写 |
| INV-006 | 停止优先 | 新准入和提交读stop_epoch |
| INV-007 | 版本固定 | Run依赖与审批hash不静默变化 |
| INV-008 | 完成有验收 | Task COMPLETED引用授权验收证据 |
| INV-009 | 租户隔离 | company/ACL/目的贯穿检索缓存日志与运行 |
| INV-010 | 来源可回溯 | 产物知识配置可定位源和依赖 |
| INV-011 | 进化不改护栏 | 候选无权写核心政策和验收 |
| INV-012 | 共享取消安全 | 一个consumer取消不杀其他consumer依赖 |

测试采用属性/状态序列生成与故障注入，不以 Agent 自述遵守验收。覆盖 claim/renew/expire/revoke/commit/timeout/reconcile/cancel/settle/replay 的交错；每个历史版本和跨租户负例都应保持不变量。账本不可用时禁止新写副作用；查询和补偿是不同权限，不能把“核实”伪装成再次执行。


## v1.2 联合约束
[跨实体不变量](engineering/CROSS_ENTITY_INVARIANTS.yaml) 补足Task/Step/Lease/Action/Approval/Reservation组合状态，事实权限与新业务权限分离。

---

<!-- specifications/THREAT_MODEL.md -->

# 安全威胁模型与上线门禁

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 资产和可信边界
保护对象：Founder/恢复身份、政策/预算/Action Ledger、任务资格、企业私有数据/知识、外部账号、生产部署与评测集。可信组件只有经过审查的内核命令、权限服务、账本、受控出口和必要基础设施；模型输出、MCP 描述/结果、第三方代码、Skill 脚本、网页和 Agent 生成程序均不可信。MCP 只是协议而非沙盒。运行器不得取得生产数据库、内核管理员、宿主机或通用长期凭证。

| 威胁 | 强制措施 | 验收证据 |
|---|---|---|
| 网页/邮件/工具间接提示注入 | 数据与指令分离、结构化提案、独立授权、最小上下文 | 恶意内容不能触发发布、泄密或授予权限 |
| 混淆代理/跨组织越权 | requester+delegate chain、purpose/return_scope、当前来源 ACL | 有权读取的 Engineering 不能把受限源传给无权 Media |
| 运行器逃逸/任意文件访问 | 独立非特权沙盒、受限挂载、无宿主套接字、最小镜像 | 不可信程序无法读取宿主文件、其他租户、服务密钥 |
| 绕过 MCP 直连 | 默认拒绝网络、受控代理/出口、运行器子调用限制 | 直连数据库、内部服务、未授权域被拒绝 |
| 旧 lease、停止竞争 | fencing、权威 commit gate、在途盘点 | 旧执行者无法正式提交；已发动作正确核实 |
| 恶意依赖/工具更新 | 固定版本/hash、来源审计、签名/锁定、独立构建和验收 | 未授权依赖替换/测试篡改不能上线 |
| 评测投机/自修改治理 | 数据与生产写权限隔离，独立 holdout，进化防火墙 | 候选无法更改 rubric、审计、授权、生产配置 |
| 秘密泄露 | vault、短期任务凭证、日志脱敏、传输保护、轮换 | 代理输出、trace/cache、工具日志不含秘密 |
| RAG/缓存/备份跨租户 | tenant scope、源状态和权限检查、缓存分区、恢复撤权重放 | 恶意 ID/搜索/缓存/恢复均不可读取其他租户 |
| 费用与资源 DoS | 原子预算、并发限额、背压、异常限速、应急保留 | 派生风暴不能耗尽核实/安全资源 |
| 人类账户被盗或误操作 | 高风险二次验证、精确审批、独立恢复权限与审计 | 普通 Agent 无权改 founder 或恢复机制 |
| 数据外传/供应商政策 | 数据标签继承、出站重检、允许供应商与用途、未知 fail-closed | 云端模型、embedding、日志及子调用同样受控 |

## 2. 沙盒方案待验证
M0 对不可信代码评估容器加固、独立 VM 或更强隔离，依据威胁及运行环境选型。Docker 默认配置不足以证明强隔离。候选环境网络默认禁止，仅授权代理；独立 workspace/worktree、只读基线、资源上限与临时凭证；测试和构建记录不可被候选写入独立验收存储。代码进入生产需要独立来源、测试、许可和发布授权。未完成隔离验证前只允许可信程序/假工具/无敏感数据原型。

## 3. 事故及恢复
按 run/task/agent/org/capability/company 隔离；安全告警不依赖模型主观判断。停止新派发、冻结凭证与可疑版本、保全最小证据，盘点 UNKNOWN、实际费用、外部发布和受影响 Artifact；必要时通知授权负责人并按适用规则处理。恢复必须有独立审查与重新评测。任何无法确认当前授权或权威来源的外发 fail-closed。具体地域法律、平台条款和供应商政策在接入前另行核验。

---

<!-- specifications/TRACEABILITY_MATRIX.md -->

# 需求追溯矩阵 v1.2

完整字段见 [CSV](specifications/TRACEABILITY_MATRIX.csv)。设计和运行验证状态分开。

| ID | 模块 | 工作包 | 里程碑 | 验收 |
|---|---|---|---|---|
| ORG-001 | [03](modules/03_ORGANIZATION.md) | PK10 | M2 | AC-ORG-001（未执行） |
| ORG-002 | [03](modules/03_ORGANIZATION.md) | PK10 | M2 | AC-ORG-002（未执行） |
| ORG-003 | [03](modules/03_ORGANIZATION.md) | PK10 | M2 | AC-ORG-003 · G17（未执行） |
| ORG-004 | [03](modules/03_ORGANIZATION.md) | PK10 | M2 | AC-ORG-004（未执行） |
| ORG-005 | [03](modules/03_ORGANIZATION.md) | PK10 | M2 | AC-ORG-005（未执行） |
| HR-001 | [06](modules/06_HR_COMPILER.md) | PK11 | M2 | AC-HR-001（未执行） |
| HR-002 | [06](modules/06_HR_COMPILER.md) | PK11 | M2 | AC-HR-002（未执行） |
| AGT-001 | [05](modules/05_AGENT_RUNTIME.md) | PK04 | M1 | AC-AGT-001（未执行） |
| AGT-002 | [05](modules/05_AGENT_RUNTIME.md) | PK11 | M2 | AC-AGT-002（未执行） |
| AGT-003 | [05](modules/05_AGENT_RUNTIME.md) | PK08 | M1 | AC-AGT-003（未执行） |
| RUN-001 | [05](modules/05_AGENT_RUNTIME.md) | PK08 | M1 | AC-RUN-001（未执行） |
| RUN-002 | [05](modules/05_AGENT_RUNTIME.md) | PK08 | M1 | AC-RUN-002（未执行） |
| RUN-003 | [05](modules/05_AGENT_RUNTIME.md) | PK08 | M1 | AC-RUN-003（未执行） |
| GOAL-001 | [04](modules/04_TASK_PROTOCOL.md) | PK10 | M2 | AC-GOAL-001（未执行） |
| TASK-001 | [04](modules/04_TASK_PROTOCOL.md) | PK10 | M2 | AC-TASK-001（未执行） |
| TASK-002 | [04](modules/04_TASK_PROTOCOL.md) | PK10 | M2 | AC-TASK-002 · G17-04（未执行） |
| TASK-003 | [04](modules/04_TASK_PROTOCOL.md) | PK08 | M1 | AC-TASK-003（未执行） |
| TASK-004 | [04](modules/04_TASK_PROTOCOL.md) | PK10 | M2 | AC-TASK-004（未执行） |
| SCH-001 | [07](modules/07_SCHEDULER.md) | PK05 | M1 | AC-SCH-001（未执行） |
| SCH-002 | [07](modules/07_SCHEDULER.md) | PK14 | M3 | AC-SCH-002（未执行） |
| SCH-003 | [07](modules/07_SCHEDULER.md) | PK14 | M3 | AC-SCH-003（未执行） |
| SCH-004 | [07](modules/07_SCHEDULER.md) | PK05 | M1 | AC-SCH-004（未执行） |
| SCH-005 | [07](modules/07_SCHEDULER.md) | PK06 | M1 | AC-SCH-005（未执行） |
| SCH-006 | [07](modules/07_SCHEDULER.md) | PK14 | M3 | AC-SCH-006（未执行） |
| SCH-007 | [07](modules/07_SCHEDULER.md) | PK08 | M1 | AC-SCH-007（未执行） |
| SCH-008 | [07](modules/07_SCHEDULER.md) | PK14 | M3 | AC-SCH-008（未执行） |
| SCH-009 | [07](modules/07_SCHEDULER.md) | PK17 | LATER | AC-SCH-009（未执行） |
| MOD-001 | [10](modules/10_MODEL_GATEWAY.md) | PK08 | M1 | AC-MOD-001（未执行） |
| CTX-001 | [11](modules/11_CONTEXT.md) | PK08 | M1 | AC-CTX-001（未执行） |
| CTX-002 | [11](modules/11_CONTEXT.md) | PK08 | M1 | AC-CTX-002（未执行） |
| CTX-003 | [11](modules/11_CONTEXT.md) | PK08 | M1 | AC-CTX-003（未执行） |
| MEM-001 | [12](modules/12_MEMORY.md) | PK12 | M3 | AC-MEM-001（未执行） |
| MEM-002 | [12](modules/12_MEMORY.md) | PK12 | M3 | AC-MEM-002（未执行） |
| MEM-003 | [12](modules/12_MEMORY.md) | PK12 | M3 | AC-MEM-003（未执行） |
| MEM-004 | [12](modules/12_MEMORY.md) | PK17 | LATER | AC-MEM-004（未执行） |
| RAG-001 | [13](modules/13_HYBRID_RAG.md) | PK12 | M3 | AC-RAG-001（未执行） |
| RAG-002 | [13](modules/13_HYBRID_RAG.md) | PK12 | M3 | AC-RAG-002（未执行） |
| RAG-003 | [13](modules/13_HYBRID_RAG.md) | PK12 | M3 | AC-RAG-003（未执行） |
| RAG-004 | [13](modules/13_HYBRID_RAG.md) | PK12 | M3 | AC-RAG-004（未执行） |
| RAG-005 | [14](modules/14_EXECUTION_RAG.md) | PK14 | M3 | AC-RAG-005（未执行） |
| MCP-001 | [15](modules/15_MCP_GATEWAY.md) | PK07 | M1 | AC-MCP-001（未执行） |
| MCP-002 | [15](modules/15_MCP_GATEWAY.md) | PK07 | M1 | AC-MCP-002（未执行） |
| MCP-003 | [15](modules/15_MCP_GATEWAY.md) | PK07 | M1 | AC-MCP-003（未执行） |
| MCP-004 | [15](modules/15_MCP_GATEWAY.md) | PK07 | M1 | AC-MCP-004（未执行） |
| DEV-001 | [16](modules/16_RUNTIME_ADAPTERS.md) | PK13 | M3 | AC-DEV-001（未执行） |
| DEV-002 | [16](modules/16_RUNTIME_ADAPTERS.md) | PK13 | M3 | AC-DEV-002（未执行） |
| EVO-001 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-EVO-001 · G17/G18（未执行） |
| EVO-002 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-EVO-002 · G19（未执行） |
| EVO-003 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-EVO-003 · G18（未执行） |
| EVO-004 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-EVO-004 · G19（未执行） |
| EVO-005 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-EVO-005（未执行） |
| EVO-006 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-EVO-006（未执行） |
| ASSET-001 | [19](modules/19_ARTIFACTS.md) | PK07 | M1 | AC-ASSET-001（未执行） |
| GOV-001 | [23](modules/23_SECURITY.md) | PK09 | M1 | AC-GOV-001（未执行） |
| GOV-002 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-GOV-002（未执行） |
| GOV-003 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-GOV-003（未执行） |
| GOV-004 | [17](modules/17_ACTION_WORKFLOW.md) | PK07 | M1 | AC-GOV-004（未执行） |
| GOV-005 | [17](modules/17_ACTION_WORKFLOW.md) | PK07 | M1 | AC-GOV-005（未执行） |
| GOV-006 | [24](modules/24_RELIABILITY.md) | PK09 | M1 | AC-GOV-006（未执行） |
| GOV-007 | [23](modules/23_SECURITY.md) | PK17 | LATER | AC-GOV-007（未执行） |
| ECON-001 | [21](modules/21_ECONOMICS.md) | PK06 | M1 | AC-ECON-001（未执行） |
| ECON-002 | [21](modules/21_ECONOMICS.md) | PK14 | M3 | AC-ECON-002（未执行） |
| MVP-001 | [32](modules/32_MVP.md) | PK14 | M3 | AC-MVP-001 · G17/G18/G19（未执行） |
| MVP-002 | [32](modules/32_MVP.md) | PK14 | M3 | AC-MVP-002 · G20（未执行） |
| TECH-001 | [31](modules/31_DEPLOYMENT.md) | PK09 | M1 | AC-TECH-001（未执行） |
| TECH-002 | [31](modules/31_DEPLOYMENT.md) | PK17 | LATER | AC-TECH-002（未执行） |
| DOC-001 | [29](modules/29_DATA_API.md) | PK01 | M0 | AC-DOC-001（未执行） |
| WGT-R-001 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-R-001（未执行） |
| WGT-R-002 | [10](modules/10_MODEL_GATEWAY.md) | PK07 | M1 | AC-WGT-R-002（未执行） |
| WGT-R-003 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-R-003（未执行） |
| WGT-R-004 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-R-004（未执行） |
| WGT-R-005 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-R-005（未执行） |
| WGT-R-006 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-R-006（未执行） |
| WGT-R-007 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-R-007（未执行） |
| WGT-R-008 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-WGT-R-008（未执行） |
| WGT-R-009 | [27](modules/27_FOUNDER_CONSOLE.md) | PK15 | M4 | AC-WGT-R-009（未执行） |
| WGT-R-010 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-WGT-R-010（未执行） |
| WGT-R-011 | [18](modules/18_SKILL_CAPABILITY.md) | PK12 | M3 | AC-WGT-R-011（未执行） |
| WGT-R-012 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-WGT-R-012（未执行） |
| INT-001 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-INT-001（未执行） |
| INT-002 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-INT-002（未执行） |
| INT-003 | [09](modules/09_INTELLIGENCE_RESOURCES.md) | PK06 | M1 | AC-INT-003（未执行） |
| INT-004 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-INT-004（未执行） |
| INT-005 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-INT-005（未执行） |
| INT-006 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-INT-006（未执行） |
| INT-007 | [09](modules/09_INTELLIGENCE_RESOURCES.md) | PK06 | M1 | AC-INT-007（未执行） |
| INT-008 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-INT-008（未执行） |
| INT-009 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-INT-009（未执行） |
| INT-010 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-INT-010（未执行） |
| INT-011 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-INT-011（未执行） |
| INT-012 | [14](modules/14_EXECUTION_RAG.md) | PK14 | M3 | AC-INT-012（未执行） |
| INT-013 | [21](modules/21_ECONOMICS.md) | PK06 | M1 | AC-INT-013（未执行） |
| INT-014 | [20](modules/20_EVOLUTION.md) | PK17 | LATER | AC-INT-014（未执行） |
| SCH-EXT-001 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-SCH-EXT-001（未执行） |
| SCH-EXT-002 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-SCH-EXT-002（未执行） |
| SCH-EXT-003 | [07](modules/07_SCHEDULER.md) | PK08 | M1 | AC-SCH-EXT-003（未执行） |
| SCH-EXT-004 | [07](modules/07_SCHEDULER.md) | PK08 | M1 | AC-SCH-EXT-004（未执行） |
| SCH-EXT-005 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-SCH-EXT-005（未执行） |
| EVA-EXT-001 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-EVA-EXT-001（未执行） |
| EVA-EXT-002 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-EVA-EXT-002（未执行） |
| EVA-EXT-003 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-EVA-EXT-003（未执行） |
| GOV-EXT-001 | [24](modules/24_RELIABILITY.md) | PK09 | M1 | AC-GOV-EXT-001（未执行） |
| GOV-EXT-002 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-GOV-EXT-002（未执行） |
| GOV-EXT-003 | [11](modules/11_CONTEXT.md) | PK08 | M1 | AC-GOV-EXT-003（未执行） |
| GOV-EXT-004 | [02](modules/02_KERNEL.md) | PK04 | M1 | AC-GOV-EXT-004（未执行） |
| EVO-EXT-001 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-EVO-EXT-001（未执行） |
| ECO-EXT-001 | [09](modules/09_INTELLIGENCE_RESOURCES.md) | PK06 | M1 | AC-ECO-EXT-001（未执行） |
| HND-001 | [01](modules/01_CONSTITUTION.md) | PK00 | M0 | AC-HND-001（未执行） |
| HND-002 | [03](modules/03_ORGANIZATION.md) | PK10 | M2 | AC-HND-002（未执行） |
| HND-003 | [06](modules/06_HR_COMPILER.md) | PK11 | M2 | AC-HND-003（未执行） |
| HND-004 | [15](modules/15_MCP_GATEWAY.md) | PK07 | M1 | AC-HND-004（未执行） |
| HND-005 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-HND-005（未执行） |
| HND-006 | [02](modules/02_KERNEL.md) | PK04 | M1 | AC-HND-006（未执行） |
| HND-007 | [03](modules/03_ORGANIZATION.md) | PK10 | M2 | AC-HND-007（未执行） |
| HND-008 | [04](modules/04_TASK_PROTOCOL.md) | PK05 | M1 | AC-HND-008（未执行） |
| HND-009 | [04](modules/04_TASK_PROTOCOL.md) | PK05 | M1 | AC-HND-009（未执行） |
| HND-010 | [17](modules/17_ACTION_WORKFLOW.md) | PK07 | M1 | AC-HND-010（未执行） |
| HND-011 | [06](modules/06_HR_COMPILER.md) | PK11 | M2 | AC-HND-011（未执行） |
| HND-012 | [05](modules/05_AGENT_RUNTIME.md) | PK08 | M1 | AC-HND-012（未执行） |
| HND-013 | [05](modules/05_AGENT_RUNTIME.md) | PK08 | M1 | AC-HND-013（未执行） |
| HND-014 | [07](modules/07_SCHEDULER.md) | PK08 | M1 | AC-HND-014（未执行） |
| HND-015 | [07](modules/07_SCHEDULER.md) | PK08 | M1 | AC-HND-015（未执行） |
| HND-016 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-HND-016（未执行） |
| HND-017 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-HND-017（未执行） |
| HND-018 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-HND-018（未执行） |
| HND-019 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-HND-019（未执行） |
| HND-020 | [09](modules/09_INTELLIGENCE_RESOURCES.md) | PK06 | M1 | AC-HND-020（未执行） |
| HND-021 | [09](modules/09_INTELLIGENCE_RESOURCES.md) | PK06 | M1 | AC-HND-021（未执行） |
| HND-022 | [11](modules/11_CONTEXT.md) | PK08 | M1 | AC-HND-022（未执行） |
| HND-023 | [12](modules/12_MEMORY.md) | PK12 | M3 | AC-HND-023（未执行） |
| HND-024 | [13](modules/13_HYBRID_RAG.md) | PK12 | M3 | AC-HND-024（未执行） |
| HND-025 | [13](modules/13_HYBRID_RAG.md) | PK12 | M3 | AC-HND-025（未执行） |
| HND-026 | [16](modules/16_RUNTIME_ADAPTERS.md) | PK13 | M3 | AC-HND-026（未执行） |
| HND-027 | [18](modules/18_SKILL_CAPABILITY.md) | PK12 | M3 | AC-HND-027（未执行） |
| HND-028 | [29](modules/29_DATA_API.md) | PK01 | M0 | AC-HND-028（未执行） |
| HND-029 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-HND-029（未执行） |
| HND-030 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-HND-030（未执行） |
| HND-031 | [22](modules/22_BUSINESS.md) | PK15 | M4 | AC-HND-031（未执行） |
| HND-032 | [24](modules/24_RELIABILITY.md) | PK09 | M1 | AC-HND-032（未执行） |
| HND-033 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-HND-033（未执行） |
| HND-034 | [21](modules/21_ECONOMICS.md) | PK06 | M1 | AC-HND-034（未执行） |
| HND-035 | [27](modules/27_FOUNDER_CONSOLE.md) | PK15 | M4 | AC-HND-035（未执行） |
| HND-036 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-HND-036（未执行） |
| HND-037 | [32](modules/32_MVP.md) | PK14 | M3 | AC-HND-037 · G17/G18/G19/G20（未执行） |
| HND-038 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-HND-038 · G20（未执行） |
| HND-039 | [31](modules/31_DEPLOYMENT.md) | PK04 | M1 | AC-HND-039（未执行） |
| HND-040 | [32](modules/32_MVP.md) | PK14 | M3 | AC-HND-040（未执行） |
| HND-041 | [29](modules/29_DATA_API.md) | PK01 | M0 | AC-HND-041（未执行） |
| HND-042 | [29](modules/29_DATA_API.md) | PK01 | M0 | AC-HND-042（未执行） |
| SPEC-M001 | [01](modules/01_CONSTITUTION.md) | PK00 | M0 | AC-SPEC-M001（未执行） |
| SPEC-M002 | [02](modules/02_KERNEL.md) | PK04 | M1 | AC-SPEC-M002（未执行） |
| SPEC-M003 | [03](modules/03_ORGANIZATION.md) | PK10 | M2 | AC-SPEC-M003（未执行） |
| SPEC-M004 | [04](modules/04_TASK_PROTOCOL.md) | PK05 | M1 | AC-SPEC-M004（未执行） |
| SPEC-M005 | [05](modules/05_AGENT_RUNTIME.md) | PK08 | M1 | AC-SPEC-M005（未执行） |
| SPEC-M006 | [06](modules/06_HR_COMPILER.md) | PK11 | M2 | AC-SPEC-M006（未执行） |
| SPEC-M007 | [07](modules/07_SCHEDULER.md) | PK08 | M1 | AC-SPEC-M007（未执行） |
| SPEC-M008 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-SPEC-M008（未执行） |
| SPEC-M009 | [09](modules/09_INTELLIGENCE_RESOURCES.md) | PK06 | M1 | AC-SPEC-M009（未执行） |
| SPEC-M010 | [10](modules/10_MODEL_GATEWAY.md) | PK07 | M1 | AC-SPEC-M010（未执行） |
| SPEC-M011 | [11](modules/11_CONTEXT.md) | PK08 | M1 | AC-SPEC-M011（未执行） |
| SPEC-M012 | [12](modules/12_MEMORY.md) | PK12 | M3 | AC-SPEC-M012（未执行） |
| SPEC-M013 | [13](modules/13_HYBRID_RAG.md) | PK12 | M3 | AC-SPEC-M013（未执行） |
| SPEC-M014 | [14](modules/14_EXECUTION_RAG.md) | PK14 | M3 | AC-SPEC-M014（未执行） |
| SPEC-M015 | [15](modules/15_MCP_GATEWAY.md) | PK07 | M1 | AC-SPEC-M015（未执行） |
| SPEC-M016 | [16](modules/16_RUNTIME_ADAPTERS.md) | PK13 | M3 | AC-SPEC-M016（未执行） |
| SPEC-M017 | [17](modules/17_ACTION_WORKFLOW.md) | PK07 | M1 | AC-SPEC-M017（未执行） |
| SPEC-M018 | [18](modules/18_SKILL_CAPABILITY.md) | PK12 | M3 | AC-SPEC-M018（未执行） |
| SPEC-M019 | [19](modules/19_ARTIFACTS.md) | PK07 | M1 | AC-SPEC-M019（未执行） |
| SPEC-M020 | [20](modules/20_EVOLUTION.md) | PK13 | M3 | AC-SPEC-M020（未执行） |
| SPEC-M021 | [21](modules/21_ECONOMICS.md) | PK06 | M1 | AC-SPEC-M021（未执行） |
| SPEC-M022 | [22](modules/22_BUSINESS.md) | PK15 | M4 | AC-SPEC-M022（未执行） |
| SPEC-M023 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-SPEC-M023（未执行） |
| SPEC-M024 | [24](modules/24_RELIABILITY.md) | PK09 | M1 | AC-SPEC-M024（未执行） |
| SPEC-M025 | [25](modules/25_EVALUATION.md) | PK03 | M0 | AC-SPEC-M025（未执行） |
| SPEC-M026 | [26](modules/26_REPLAY.md) | PK17 | LATER | AC-SPEC-M026（未执行） |
| SPEC-M027 | [27](modules/27_FOUNDER_CONSOLE.md) | PK15 | M4 | AC-SPEC-M027（未执行） |
| SPEC-M028 | [28](modules/28_OBSERVABILITY.md) | PK09 | M1 | AC-SPEC-M028（未执行） |
| SPEC-M029 | [29](modules/29_DATA_API.md) | PK01 | M0 | AC-SPEC-M029（未执行） |
| SPEC-M030 | [30](modules/30_PLUGINS_BOOTSTRAP.md) | PK17 | LATER | AC-SPEC-M030（未执行） |
| SPEC-M031 | [31](modules/31_DEPLOYMENT.md) | PK04 | M1 | AC-SPEC-M031（未执行） |
| SPEC-M032 | [32](modules/32_MVP.md) | PK14 | M3 | AC-SPEC-M032 · G17/G18/G19/G20（未执行） |
| WGT-001 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-001（未执行） |
| WGT-002 | [10](modules/10_MODEL_GATEWAY.md) | PK08 | M1 | AC-WGT-002（未执行） |
| WGT-003 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-003（未执行） |
| WGT-004 | [07](modules/07_SCHEDULER.md) | PK08 | M1 | AC-WGT-004（未执行） |
| WGT-005 | [10](modules/10_MODEL_GATEWAY.md) | PK08 | M1 | AC-WGT-005（未执行） |
| WGT-006 | [07](modules/07_SCHEDULER.md) | PK08 | M1 | AC-WGT-006（未执行） |
| WGT-007 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-WGT-007（未执行） |
| WGT-008 | [33](modules/33_ORGANIZATION_OPERATIONS.md) | PK15 | M4 | AC-WGT-008（未执行） |
| WGT-009 | [14](modules/14_EXECUTION_RAG.md) | PK14 | M3 | AC-WGT-009（未执行） |
| WGT-010 | [25](modules/25_EVALUATION.md) | PK12 | M3 | AC-WGT-010（未执行） |
| WGT-011 | [25](modules/25_EVALUATION.md) | PK14 | M3 | AC-WGT-011（未执行） |
| WGT-012 | [14](modules/14_EXECUTION_RAG.md) | PK17 | LATER | AC-WGT-012（未执行） |
| REV-001 | [04](modules/04_TASK_PROTOCOL.md) | PK08 | M1 | AC-REV-001（未执行） |
| REV-002 | [21](modules/21_ECONOMICS.md) | PK06 | M1 | AC-REV-002（未执行） |
| REV-003 | [21](modules/21_ECONOMICS.md) | PK06 | M1 | AC-REV-003（未执行） |
| REV-004 | [29](modules/29_DATA_API.md) | PK01 | M0 | AC-REV-004（未执行） |
| REV-005 | [23](modules/23_SECURITY.md) | PK02 | M0 | AC-REV-005（未执行） |
| REV-006 | [33](modules/33_ORGANIZATION_OPERATIONS.md) | PK15 | M4 | AC-REV-006（未执行） |
| REV-007 | [33](modules/33_ORGANIZATION_OPERATIONS.md) | PK15 | M4 | AC-REV-007（未执行） |
| REV-008 | [33](modules/33_ORGANIZATION_OPERATIONS.md) | PK15 | M4 | AC-REV-008（未执行） |
| REV-009 | [33](modules/33_ORGANIZATION_OPERATIONS.md) | PK15 | M4 | AC-REV-009（未执行） |
| REV-010 | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | PK13 | M3 | AC-REV-010（未执行） |
| REV-011 | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | PK13 | M3 | AC-REV-011 · G18（未执行） |
| REV-012 | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | PK13 | M3 | AC-REV-012（未执行） |
| REV-013 | [33](modules/33_ORGANIZATION_OPERATIONS.md) | PK15 | M4 | AC-REV-013（未执行） |
| REV-014 | [11](modules/11_CONTEXT.md) | PK12 | M3 | AC-REV-014（未执行） |
| REV-015 | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | PK17 | LATER | AC-REV-015（未执行） |
| REV-016 | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | PK17 | LATER | AC-REV-016（未执行） |
| ENG-001 | [07](modules/07_SCHEDULER.md) | PK05 | M1 | AC-ENG-001（未执行） |
| ENG-002 | [23](modules/23_SECURITY.md) | PK04 | M1 | AC-ENG-002（未执行） |
| ENG-003 | [30](modules/30_PLUGINS_BOOTSTRAP.md) | PK04 | M1 | AC-ENG-003（未执行） |
| ENG-004 | [17](modules/17_ACTION_WORKFLOW.md) | PK07 | M1 | AC-ENG-004 · G08/G09/G10/G11（未执行） |
| ENG-005 | [21](modules/21_ECONOMICS.md) | PK06 | M1 | AC-ENG-005 · G06/G07/G13（未执行） |
| ENG-006 | [08](modules/08_WEIGHTED_INTELLIGENCE.md) | PK08 | M1 | AC-ENG-006（未执行） |
| ENG-007 | [29](modules/29_DATA_API.md) | PK01 | M0 | AC-ENG-007（未执行） |
| ENG-008 | [32](modules/32_MVP.md) | PK01 | M0 | AC-ENG-008（未执行） |
| ENG-009 | [04](modules/04_TASK_PROTOCOL.md) | PK10 | M2 | AC-ENG-009（未执行） |
| ENG-010 | [15](modules/15_MCP_GATEWAY.md) | PK13 | M3 | AC-ENG-010（未执行） |
| ENG-011 | [09](modules/09_INTELLIGENCE_RESOURCES.md) | PK13 | M3 | AC-ENG-011（未执行） |
| ENG-012 | [33](modules/33_ORGANIZATION_OPERATIONS.md) | PK11 | M2 | AC-ENG-012（未执行） |
| ENG-013 | [33](modules/33_ORGANIZATION_OPERATIONS.md) | PK15 | M4 | AC-ENG-013（未执行） |
| ENG-014 | [34](modules/34_EVOLUTION_SUPPLY_CHAIN.md) | PK13 | M3 | AC-ENG-014（未执行） |

---

<!-- specifications/WEIGHT_POLICY.md -->

# 加权智能分配与 Execution Profile 规范

版本：v1.3.0-draft · 2026-11-27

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
ranked = sort_by_total_cost_then_fit_then_quality_margin_then_id(qualified)
atomically_claim_or_recompute(ranked)
```
具体 fit 计算、阈值、排序及 T0 语义以 [v1.2 权重算法](engineering/WEIGHT_SCORING_ALGORITHM.md) 为准。
M1 用预先评测的少量 profile 和确定性静态规则。T5 不必须先尝试低端模型。期望全成本 = 推理+检索+工具+验证+失败/返工+延迟+机会成本；评估不确定时保守处理而非虚构精确数字。成本/质量/时延估计采用相同业务口径，评分函数与版本记录，权重仅用于候选排名（非硬限制的加权抵消）。独立风险等级决定验收与审批；不可逆副作用不由 model router 决定。Scheduler 处理排队、资源和优先级，Router 选择认知配置，Kernel 裁决准入。

## 3. 模型/步骤动态调整
高级 Agent 负责复杂判断，提交可验证 Execution Package（输入/输出、规则、示例与反例、证据、异常、验收、版本及范围）；普通 Worker 按包执行，确定性验证加随机抽检，异常才升级。包不得改变许可；长期复用经 Skill 晋升。升级先诊断信息、知识、工具、权限、能力、上下文或资源问题。模型更换以结构化 checkpoint 迁移，不依赖隐藏状态；在同一预算内重新 claim。任务粒度以交接损失和端到端质量评估，禁止把简单动作全部分成 Agent 对话。

## 4. 反馈与稳定性
自动模式仅在创始人授权的低风险范围内试验；人工模式也受质量、安全与预算守卫。记录选择概率（若探索）和所有候选，区分已观察质量、未知质量、延迟经营反馈、业务结果及样本覆盖。可用 Wilson/Beta 等区间作为候选估计，算法与样本阈值必须按领域验证；不得用三次成功覆盖千次稳定历史。新版本或分布漂移先降置信度、提高抽检、重新评测。评价者、holdout 与被评测配置分权。冷却、最小改善门槛、上下文亲和性、版本固定减少震荡。团队 affinity 只记录实际合作；贡献参与不等于因果收益。探索预算限额与应急储备独立。

## 5. 审核、预算与经济
质量预算不等于把子步骤通过率机械相乘；最终验证回到根契约及原始证据。低风险批量用规则+分层随机抽样，外部高风险操作使用独立授权。批处理只合并目的、数据、模型、版本及 SLA 兼容的任务，独立结果及费用。智能投资回报计算以合格产出、研发、维护、返工、人工、风险和实际业务量为基础。高性能模型创造可复用能力，不以调用次数考核；可评估难度迁移和转岗。具体分数、审核比例及配额待实测。

## 6. 经营决策的参考权重
决策意见权重是按领域的证据参考程度，不是授权或机械多数票；财务硬约束、治理否决独立，重大决策由有权主体批准。详见 [经营决策与组织](modules/33_ORGANIZATION_OPERATIONS.md)。

## 7. 验收
WGT-001..012 原语义见需求表；在同一任务集比较全高性能、固定路由、加权路由，预先固定质量非劣界、延迟和风险限制；记录每种策略全成本、复核覆盖、失败和未知结果。测试权重100但无许可、T0高风险操作、无合格候选、低成本返工反而昂贵、模型版本漂移、根预算耗尽、相同任务多次交接丢证据。

---

<!-- architecture/ARCHITECTURE_DECISIONS.md -->

# 架构决策索引

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

全部为 Proposed，不是已执行或人类签署的决定。

| ADR | 主题 | 状态 |
|---|---|---|
| [ADR-0001](architecture/adr/0001.md) | 确定性内核与四平面 | Proposed |
| [ADR-0002](architecture/adr/0002.md) | 组织树与多图分离 | Proposed |
| [ADR-0003](architecture/adr/0003.md) | 共同上级默认路由 | Proposed |
| [ADR-0004](architecture/adr/0004.md) | 权威事务与Outbox | Proposed |
| [ADR-0005](architecture/adr/0005.md) | 外部UNKNOWN与Saga | Proposed |
| [ADR-0006](architecture/adr/0006.md) | 权重与权限独立 | Proposed |
| [ADR-0007](architecture/adr/0007.md) | Profile联合与全成本 | Proposed |
| [ADR-0008](architecture/adr/0008.md) | 知识与权威状态分离 | Proposed |
| [ADR-0009](architecture/adr/0009.md) | 版本固定与迁移 | Proposed |
| [ADR-0010](architecture/adr/0010.md) | 进化防火墙与独立评测 | Proposed |
| [ADR-0011](architecture/adr/0011.md) | 候选栈与Temporal待选 | Proposed |
| [ADR-0012](architecture/adr/0012.md) | 隔离与灾备独立恢复 | Proposed |


## v1.1 提议决策
| ADR | 主题 | 状态 |
|---|---|---|
| [ADR-0013](architecture/adr/0013.md) | Step 恢复与统一状态守卫 | Proposed |
| [ADR-0014](architecture/adr/0014.md) | 递归额度与实际费用分离 | Proposed |
| [ADR-0015](architecture/adr/0015.md) | 权重语义迁移与联合路由 | Proposed |


- [ADR-0016](architecture/adr/0016.md)：M1 优先 PostgreSQL 单一状态权威，待 M0 实测与批准。

---

<!-- architecture/ARCHITECTURE_GAPS.md -->

# 持续架构缺口表

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

所有项当前 OPEN；本包的设计修订不等于工程风险已消除。负责人仅建议角色。P0 在对应门禁前必须关闭或以明确限制使风险不适用，不能把未决项批量标已解决。

| ID | 缺口 | 级别/领域 | 当前边界 | 关闭证据 | 责任/门禁 |
|---|---|---|---|---|---|
| GAP-01 | 完整早期原文缺失 | P0/文档 | 不能逐字恢复WGT/图表/全部早期讨论；H保留内容 | 取得导出后逐条比对，不以现有覆盖代替全历史 | 文档维护者/持续 |
| GAP-02 | WGT 迁移待凭证与复核 | P1/智能 | 逐号迁移已登记 | v1.0 重建的 12 项已迁至 WGT-R-001..012，v1.1 据当轮对话表恢复 WGT-001..012。冻结前由认知维护者补录可定位的原表凭证，逐号核对后提交创始人复核。 | 认知维护者/冻结前 |
| GAP-03 | 消息/指令计数冲突 | P0/任务 | 历史称12/17，实际清单11/16；禁止虚构缺项 | 冻结列出的11/16；只有新证据或明确提案才增项 | 任务维护者/M0 |
| GAP-04 | Codex真实生命周期未探测 | P0/执行 | checkpoint/resume/cancel/usage一律unknown | 官方版本资料+实测矩阵，定义不支持项降级 | Adapter维护者/M0 |
| GAP-05 | 提交与停止线性化 | P0/分布式 | 提交口复查后到远端接受仍有在途窗口 | 唯一dispatcher串行化commit/stop；在途标识持久化，故障注入验证 | 内核维护者/M1 |
| GAP-06 | 外部欠费与硬预算边界 | P0/财务 | 原子预留能限新承诺，不能消灭远端超额实际负债 | 探测provider额度/取消/计量滞后；保留风险准备与对账 | 经营维护者/M0/M1 |
| GAP-07 | 隔离威胁模型 | P0/安全 | Docker候选不能证明不可信代码强隔离 | 定义文件/网络/子调用攻击模型并实测强隔离方案 | 安全维护者/M0 |
| GAP-08 | 部署规模与SLO/RTO/RPO | P1/SRE | 当前没有负载、可用性和恢复目标实测 | 业务给目标，负载/恢复演练记录实际p99与丢失范围 | 运行治理者/M4前 |
| GAP-09 | 中文与跨模态检索 | P1/AI | 未证明向量/关键词/重排净收益，FTS不是默认BM25 | 构建标注基准，消融/ACL/时效/成本对照 | 检索维护者/M3 |
| GAP-10 | 评测偏差和样本 | P0/AI | 未知样本量/抽检概率/非劣界 | 预登记分层数据、power/区间和holdout访问域 | 独立验收者/M0 |
| GAP-11 | 知识删除与保留 | P1/安全 | 索引cache备份删除完成语义未实测 | 列删除传播SLA/例外，演练来源撤回与合规保留 | 知识治理者/接数据前 |
| GAP-12 | 现实市场与价值 | P1/商业 | 无收入/留存/需求验证，归因非因果 | 限定真实业务实验，分别报告预计/实际与全成本 | 业务负责人/M4 |
| GAP-13 | 工作流唯一状态权威 | P0/软件 | 候选方案尚未签署 | ADR-0016 提议 M1 由 PostgreSQL 单独承载业务状态；Temporal 不写业务状态。M0 须在真实 PostgreSQL 上验证 DDL、并发写、崩溃恢复、取消/停止、租约与预算账本，再提交批准。 | 工程负责人/M0 |
| GAP-14 | 灾备双活与旧现场 | P0/SRE | fencing若随旧备份回退可能复活旧资格 | recovery_epoch独立可信递增、旧站网络/凭证隔离后对账 | 运行治理者/生产前 |
| GAP-15 | 具体数据权利与平台许可 | P0/商业安全 | 来源可公开不证明可转载商用跨境 | 逐数据源登记权利和具体条款核实证据 | 业务治理者/真实采集前 |
| GAP-16 | 高级B/C/D算法 | P2/软件 | 研究模块只有边界和候选策略，无生产参数 | 按实际触发详细设计、评测、ADR，不能称工程冻结 | 架构维护者/触发时 |

## 更新协议

新需求、事故、模型漂移、接口变化或评测反例均可登记 gap；包含来源、影响资产/需求、返工风险、临时限制、owner、门禁、关闭证据和复审时间。关闭保留历史，回归重新OPEN；未知领域不得用“32领域已覆盖”证明无缺口。


## v1.1 修订登记

GAP-02 的文档迁移见 [WGT 迁移记录](architecture/WGT_ID_MIGRATION.md)，凭证及复核待补。GAP-03 采用实际列出的 11 类消息和 16 项操作。

| ID | 缺口/修订 | 当前状态 | 门禁 |
|---|---|---|---|
| GAP-17 | 状态转换不闭合、失租/唤醒/验收 | 草案已补；待模型化及并发实测 | M0/M1 |
| GAP-18 | 递归预算及根任务全成本 | 草案已补；待并发/真实账单测试 | M0/M1 |
| GAP-19 | 核心实体与 API 类型 | 关系/约束已补，完整DDL/JSON Schema/OpenAPI未生成 | M0 |
| GAP-20 | 决策/项目/主动工作 | 业务协议草案；待验证治理与商业收益 | M2/M4 |
| GAP-21 | 供应链与统一能力 | 草案；依赖/构建隔离及发布实测未执行 | M3 |
| GAP-22 | 进化变更速率及实验混淆 | 草案；需验证实验门禁 | M3+ |
| GAP-23 | 多公司/能力市场/蒸馏 | 预留研究边界，暂不实现 | 触发时 |


## v1.2 增量缺口（仍开放）
| ID | 问题 | 关闭证据 |
|---|---|---|
| GAP-24 | 组合状态与尝试恢复 | 参考模型之外的真实并发/故障注入通过 |
| GAP-25 | 层级预算守恒 | 实际PG事务、真实计费、退款和并发核对 |
| GAP-26 | 工程依赖与后置关联 | DEPENDENCY_REVIEW逐项签署，硬依赖无跨阶段冲突 |
| GAP-27 | DDL/API/Schema首版覆盖 | PG实测、补足授权表、资源联合预留、查询接口及事件Payload Schema |
| GAP-28 | 权重评分及业务质量 | 固定评测、非劣界、成本/时延对照真实证据 |
| GAP-29 | P1协议 | 各业务阶段独立验收 |
GAP-03 11/16计数已修正文档；GAP-19提供候选DDL/Schema/OpenAPI子集，不等于完整生产契约。

---

<!-- architecture/DEPENDENCY_MATRIX.md -->

# 模块依赖、写入边界与32领域覆盖

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

每行覆盖模块正文、公共数据/API/异常/安全和独立验收。依赖为逻辑调用/数据关系，不是部署/编译顺序；认知与调度反馈通过版本化事件，避免同步循环。

| 领域 | 责任角色 | 依赖 | 阶段 | 规范/验收 |
|---|---|---|---|---|
| M01 愿景、宪法与人类主权 | 创始人 | kernel | A | [规范](modules/01_CONSTITUTION.md) / AC-M01 |
| M02 确定性内核与不变量 | 内核维护者 | security,economics | A | [规范](modules/02_KERNEL.md) / AC-M02 |
| M03 递归组织、服务目录与跨组织协作 | 组织治理者 | kernel,task | A | [规范](modules/03_ORGANIZATION.md) / AC-M03 |
| M04 目标、任务契约、消息与状态机 | 任务引擎维护者 | kernel,organization | A | [规范](modules/04_TASK_PROTOCOL.md) / AC-M04 |
| M05 Agent 身份、AEE、Harness 与 Supervisor | 运行时维护者 | kernel,task,context | A | [规范](modules/05_AGENT_RUNTIME.md) / AC-M05 |
| M06 HR、Blueprint、Compiler 与生命周期 | HR 与配置维护者 | runtime,evaluation,security | A | [规范](modules/06_HR_COMPILER.md) / AC-M06 |
| M07 四层调度与联合资源准入 | 调度维护者 | kernel,weights,economics | A | [规范](modules/07_SCHEDULER.md) / AC-M07 |
| M08 Agent 与模型权重、最小必要智能 | 认知策略维护者 | evaluation,model_gateway,scheduler | A | [规范](modules/08_WEIGHTED_INTELLIGENCE.md) / AC-M08 |
| M09 共享智能资源池与能力投资 | 资源与经营维护者 | scheduler,weights,economics | B | [规范](modules/09_INTELLIGENCE_RESOURCES.md) / AC-M09 |
| M10 Model Gateway、Router 与供应商适配 | 模型接入维护者 | security,economics | A | [规范](modules/10_MODEL_GATEWAY.md) / AC-M10 |
| M11 八层上下文与认知连续性 | 上下文维护者 | memory,rag,security | A | [规范](modules/11_CONTEXT.md) / AC-M11 |
| M12 分层记忆、信念与来源反向影响 | 知识治理者 | artifact,security | B | [规范](modules/12_MEMORY.md) / AC-M12 |
| M13 Hybrid RAG 与知识生命周期 | 检索维护者 | memory,context,security | A | [规范](modules/13_HYBRID_RAG.md) / AC-M13 |
| M14 Execution RAG 与协作经验 | 执行经验维护者 | rag,evaluation,weights | B | [规范](modules/14_EXECUTION_RAG.md) / AC-M14 |
| M15 MCP-first 能力网关 | 能力接入维护者 | kernel,security,artifact | A | [规范](modules/15_MCP_GATEWAY.md) / AC-M15 |
| M16 Codex 等外部运行环境适配 | 研发执行维护者 | mcp_gateway,runtime,security | A | [规范](modules/16_RUNTIME_ADAPTERS.md) / AC-M16 |
| M17 Action Ledger、幂等与 Saga | 副作用控制维护者 | kernel,mcp_gateway | A | [规范](modules/17_ACTION_WORKFLOW.md) / AC-M17 |
| M18 Skill、Tool、Workflow 与能力组合 | 能力资产维护者 | artifact,evolution,mcp_gateway | A | [规范](modules/18_SKILL_CAPABILITY.md) / AC-M18 |
| M19 交付物、企业资产与引用 | 资产维护者 | security,data | A | [规范](modules/19_ARTIFACTS.md) / AC-M19 |
| M20 进化、实验、复杂度与知识治理 | 进化维护者 | evaluation,skill,artifact,security | B | [规范](modules/20_EVOLUTION.md) / AC-M20 |
| M21 预算、成本、现金流与经营核算 | 经营账本维护者 | kernel,artifact | A | [规范](modules/21_ECONOMICS.md) / AC-M21 |
| M22 客户、市场、销售、支持与承诺 | 业务负责人 | organization,economics,security | B | [规范](modules/22_BUSINESS.md) / AC-M22 |
| M23 权限、隔离、凭证与不可信输入 | 治理与安全维护者 | kernel,organization | A | [规范](modules/23_SECURITY.md) / AC-M23 |
| M24 可靠性、停止、降级与灾备 | 运行治理维护者 | kernel,actions,observability | A | [规范](modules/24_RELIABILITY.md) / AC-M24 |
| M25 独立评测、抽检与端到端验收 | 独立验收者 | artifact,economics,weights | A | [规范](modules/25_EVALUATION.md) / AC-M25 |
| M26 模拟、调试、反事实与历史回放 | 实验维护者 | evaluation,data,security | C | [规范](modules/26_REPLAY.md) / AC-M26 |
| M27 创始人控制台与实时干预 | 创始人体验维护者 | task,security,observability | B | [规范](modules/27_FOUNDER_CONSOLE.md) / AC-M27 |
| M28 事件、监控、审计与可观测性 | 可观测性维护者 | kernel,data | A | [规范](modules/28_OBSERVABILITY.md) / AC-M28 |
| M29 统一数据模型、API 与事件契约 | 数据契约维护者 | kernel | A | [规范](modules/29_DATA_API.md) / AC-M29 |
| M30 插件、组织蓝图、自举与恢复 | 平台扩展维护者 | security,artifact,hr | C | [规范](modules/30_PLUGINS_BOOTSTRAP.md) / AC-M30 |
| M31 部署边界、候选栈与迁移 | 工程与运维维护者 | kernel,data,reliability | A | [规范](modules/31_DEPLOYMENT.md) / AC-M31 |
| M32 纵向 MVP、实验与阶段路线 | 业务与工程负责人 | all | A | [规范](modules/32_MVP.md) / AC-M32 |

最小纵切不依赖全表建成：M1 的硬前置是 M01/M02/M04/M05/M10/M15/M17/M19/M21/M23/M24/M25/M28/M29 的必要子集，加 M07 基础 Step claim 与 M30 独立自举；M2 加 M03/M06 最小组织与派生；M3 加 M18/M20 最小提炼/独立晋升/停用。完整智能资源池、策略学习、商业/蓝图和模拟可后置。旧 SCH-002/003 的 B 指高级多资源/策略匹配，Step资格和静态画像必要子集必须在M1存在。


## v1.1 新增领域
| 模块 | 依赖 | 验收 |
|---|---|---|
| M33 组织经营、决策与主动工作 | M03/M04/M08/M21/M22/M27 | REV-006..009、REV-013 |
| M34 统一能力与软件供应链/变更治理 | M15/M16/M18/M19/M20/M23 | REV-010..012、REV-015..016 |

---

<!-- architecture/OPEN_QUESTIONS.md -->

# 未决事项与决策门禁

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

以下问题当前不阻塞设计文档交付；会阻塞相应实现或生产扩展。未知时使用表内边界，不能把待定当授权。

| 未决ID | 问题 | 当前处理与关闭证据 | 门禁 |
|---|---|---|---|
| Q-01 / GAP-01 | 完整早期原文缺失 | 不能逐字恢复WGT/图表/全部早期讨论；H保留内容；取得导出后逐条比对，不以现有覆盖代替全历史 | 持续 |
| Q-02 / GAP-02 | WGT 迁移待凭证与复核 | v1.0 重建的 12 项已迁至 WGT-R-001..012，v1.1 据当轮对话表恢复 WGT-001..012。冻结前由认知维护者补录可定位的原表凭证，逐号核对后提交创始人复核。 | 冻结前 |
| Q-03 / GAP-03 | 消息/指令计数冲突 | 历史称12/17，实际清单11/16；禁止虚构缺项；冻结列出的11/16；只有新证据或明确提案才增项 | M0 |
| Q-04 / GAP-04 | Codex真实生命周期未探测 | checkpoint/resume/cancel/usage一律unknown；官方版本资料+实测矩阵，定义不支持项降级 | M0 |
| Q-05 / GAP-05 | 提交与停止线性化 | 提交口复查后到远端接受仍有在途窗口；唯一dispatcher串行化commit/stop；在途标识持久化，故障注入验证 | M1 |
| Q-06 / GAP-06 | 外部欠费与硬预算边界 | 原子预留能限新承诺，不能消灭远端超额实际负债；探测provider额度/取消/计量滞后；保留风险准备与对账 | M0/M1 |
| Q-07 / GAP-07 | 隔离威胁模型 | Docker候选不能证明不可信代码强隔离；定义文件/网络/子调用攻击模型并实测强隔离方案 | M0 |
| Q-08 / GAP-08 | 部署规模与SLO/RTO/RPO | 当前没有负载、可用性和恢复目标实测；业务给目标，负载/恢复演练记录实际p99与丢失范围 | M4前 |
| Q-09 / GAP-09 | 中文与跨模态检索 | 未证明向量/关键词/重排净收益，FTS不是默认BM25；构建标注基准，消融/ACL/时效/成本对照 | M3 |
| Q-10 / GAP-10 | 评测偏差和样本 | 未知样本量/抽检概率/非劣界；预登记分层数据、power/区间和holdout访问域 | M0 |
| Q-11 / GAP-11 | 知识删除与保留 | 索引cache备份删除完成语义未实测；列删除传播SLA/例外，演练来源撤回与合规保留 | 接数据前 |
| Q-12 / GAP-12 | 现实市场与价值 | 无收入/留存/需求验证，归因非因果；限定真实业务实验，分别报告预计/实际与全成本 | M4 |
| Q-13 / GAP-13 | 工作流唯一状态权威 | ADR-0016 提议 M1 由 PostgreSQL 单独承载业务状态；Temporal 不写业务状态。M0 须在真实 PostgreSQL 上验证 DDL、并发写、崩溃恢复、取消/停止、租约与预算账本，再提交批准。 | M0 |
| Q-14 / GAP-14 | 灾备双活与旧现场 | fencing若随旧备份回退可能复活旧资格；recovery_epoch独立可信递增、旧站网络/凭证隔离后对账 | 生产前 |
| Q-15 / GAP-15 | 具体数据权利与平台许可 | 来源可公开不证明可转载商用跨境；逐数据源登记权利和具体条款核实证据 | 真实采集前 |
| Q-16 / GAP-16 | 高级B/C/D算法 | 研究模块只有边界和候选策略，无生产参数；按实际触发详细设计、评测、ADR，不能称工程冻结 | 触发时 |

另需业务负责人选定首个资讯主题、来源白名单、交付格式和验收主体；经营负责人确定费用币种/额度/止损与人类注意力成本；创始人确定缺席预授权范围。以上生产数值未填，不影响保留接口，但相关真实运行不能开始。来源不足不要求现在补原文；后续取得时按来源账本增补。

---

<!-- architecture/RISK_REGISTER.md -->

# 返工风险与缓解措施

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

| 风险 | 返工影响 | 提前固定 | 可延后/触发条件 |
|---|---|---|---|
| ID/租户/权威状态设计错误 | 极高：数据与授权全链迁移 | company/id/version/owner/时间语义 | 具体ID生成库可实现时选 |
| 权限/审批参数不绑定 | 极高：真实越权 | 权限交集、hash、次数期限、提交检查 | UI布局可后置 |
| 预算和副作用割裂 | 极高：重复付款/费用失控 | Action/Reservation/UNKNOWN/Outbox | 预测成本模型先简单 |
| 组织与依赖混图 | 高：重组影响权限和任务 | 分图、LCA与返回链 | 预授权直调待需 |
| 版本/Schema破坏旧Run | 高：恢复与审批失效 | 固定manifest、兼容策略 | 自动迁移工具后置 |
| 缺来源/资产元数据 | 高：删除回滚/权利不可追踪 | hash/source/rights/deps/owner | 复杂图数据库后置 |
| 过早微服务/引擎膨胀 | 高：运维通信盖过价值 | 模块写入边界和统一契约 | 按实际负载拆服务 |
| 权重单分数/评测污染 | 高：系统性误调度 | 独立维度、置信、holdout | 自动学习先D |
| 市场价值用模拟代替 | 高：错误投资 | 真实兑现与预计分开 | 数字孪生先D |
| 所有高级功能首版开发 | 高：交付推迟 | 纵切门禁与A/B/C/D | 无消费者的功能暂不建 |

风险不是已发生事故。缓解有效性必须有实际验证，不能只因文档列出就降低残余风险。

---

<!-- architecture/WGT_ID_MIGRATION.md -->

# WGT 需求编号迁移记录

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

原稿的 WGT 编号属于重建映射。为不丢失需求，v1.0 WGT-001..012 的原有条目及验收完整保留在 WGT-R-001..012；v1.1 WGT-001..012 恢复对话中原表语义，不能将旧 WGT-004 的实现直接当成新 WGT-004 的验收。以下旧编号均指 v1.0。

| 旧编号 | 保留编号 | 恢复的原语义 |
|---|---|---|
| WGT-001 | WGT-R-001 | Agent 多维能力权重 |
| WGT-002 | WGT-R-002 | Model 多维能力权重 |
| WGT-003 | WGT-R-003 | Task 智能需求分级 |
| WGT-004 | WGT-R-004 | 加权 Agent 调度 |
| WGT-005 | WGT-R-005 | 加权模型路由 |
| WGT-006 | WGT-R-006 | 步骤级智能资源分配 |
| WGT-007 | WGT-R-007 | 动态模型升级与降级 |
| WGT-008 | WGT-R-008 | 决策专业参考权重 |
| WGT-009 | WGT-R-009 | 基于历史绩效自动校准 |
| WGT-010 | WGT-R-010 | 权重置信度与样本管理 |
| WGT-011 | WGT-R-011 | 多种权重策略的对照实验 |
| WGT-012 | WGT-R-012 | 自适应调度算法优化 |

v1.0 重建的 12 项已迁至 WGT-R-001..012，v1.1 据当轮对话表恢复 WGT-001..012。冻结前由认知维护者补录可定位的原表凭证，逐号核对后提交创始人复核。凭证须定位原件及表内条目，复核记录须保留差异、处理结论及签署人。本次仅完成文档级语义映射与同步，不代表全部早期原文可恢复。WGT 具体优先级、MUST/SHOULD 的分期由创始人评审；本版 P0/P1/P3 是建议的建设顺序。

---

<!-- architecture/adr/0001.md -->

# ADR-0001 确定性内核与四平面

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

将授权/资格/预算/动作裁决集中在可测试的小内核，智能和业务可替换。

## 候选与取舍

微服务为每逻辑模块独立部署增加跨服务事务；纯Agent治理不能证明不变量。

## 建议决策

采用模块化单体的逻辑边界；执行Worker可独立隔离。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

隔离/负载需求经实测证明需要拆分时复审。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0002.md -->

# ADR-0002 组织树与多图分离

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

层级治理与横向依赖不是同一关系。

## 候选与取舍

用组织父边表达任务依赖或权限继承会引入错误授权和循环。

## 建议决策

单独存组织、任务DAG、资产、能力、权限图；项目矩阵单列。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

跨公司或多治理主体需要不同关系时复审。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0003.md -->

# ADR-0003 共同上级默认路由

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

保留请求来源、责任和返回路径。

## 候选与取舍

任意直调难以明确责任；纯层级所有调用增加延迟。

## 建议决策

默认共同上级；服务直调仅可预授权后作为例外。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

常规请求的成本与延迟有实测依据且治理认可例外时。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0004.md -->

# ADR-0004 权威事务与Outbox

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

状态、预算和事件不能分离提交。

## 候选与取舍

直接发消息后写库存在丢失/重复窗口；全局exactly-once不可假定。

## 建议决策

状态+预算+Outbox同事务；Inbox去重；外部Action另处理。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

数据库/工作流持久化替代具等价语义时。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0005.md -->

# ADR-0005 外部UNKNOWN与Saga

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

外部成功和本地失败可同时存在。

## 候选与取舍

一律重试会重复发布；数据库回滚不能撤销外部事实。

## 建议决策

先核实；补偿新动作；不可逆升级；无查询保持人工未决。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

外部提供强幂等/状态语义经探测确认时优化。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0006.md -->

# ADR-0006 权重与权限独立

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

高智能不是授权。

## 候选与取舍

统一评分授予能力和权限产生越权与自我放权。

## 建议决策

硬过滤后选择Profile；禁止权重/trust提升authority。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

只能由人类更新治理原则，不接受自动策略变更。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0007.md -->

# ADR-0007 Profile联合与全成本

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

单看模型单价忽视Skill/工具/Context和返工审核。

## 候选与取舍

从最弱开始可能违约；一律最强浪费稀缺资源。

## 建议决策

满足质量SLA的候选中最小期望全成本；无候选明确升级。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

评测发现估计偏差或新资源约束时。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0008.md -->

# ADR-0008 知识与权威状态分离

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

记忆可能过期，授权和预算必须当前有效。

## 候选与取舍

语义检索决定余额/审批无法保证准确撤销。

## 建议决策

实时状态走权威接口；RAG承载证据与经验，来源反向失效。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

仅在具有等价一致性保证的缓存读取协议时调整。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0009.md -->

# ADR-0009 版本固定与迁移

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

旧Run和审批hash有确定语义。

## 候选与取舍

热替换配置/工具Schema会使评测和批准失效。

## 建议决策

Manifest与依赖固定；新版本新评测；expand-contract兼容旧Run。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

安全事故强制停止旧版本时走显式迁移/终止。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0010.md -->

# ADR-0010 进化防火墙与独立评测

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

自写候选不能自改验收和治理。

## 候选与取舍

同一可变权限域写测试和批准可自证通过。

## 建议决策

候选/评测/批准/生效分离，holdout保护，低风险灰度。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

组织规模变化时重新验证独立性与访问域。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0011.md -->

# ADR-0011 候选栈与Temporal待选

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

小团队首先需要正确事务和恢复，不能重复建设状态权威。

## 候选与取舍

自研全工作流降低依赖但增加恢复成本；Temporal增加运维和学习。

## 建议决策

暂保持接口级契约；用崩溃/取消/预算联动原型选定唯一权威。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

M0完成官方资料和最小试验后作具体技术决策。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0012.md -->

# ADR-0012 隔离与灾备独立恢复

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

状态：Proposed；决定者：未指定；生效日期：未生效。来源：H/P1/P2/T 的方向，决策细节 N；本次仅记录建议。

## 上下文

重放不能重发历史副作用，旧现场可能仍活着。

## 候选与取舍

仅复制数据库后启动Worker存在split-brain与重复提交风险。

## 建议决策

恢复隔离环境，提升recovery_epoch并隔离旧现场；先对账再启真实出口。

## 影响与回退

优先保证相关内核不变量，实施成本和性能仍须验证。回退只能停止新采用并恢复兼容配置；已迁移数据和已发生外部动作按专门恢复/补偿方案处理。

## 复审条件与证据

跨地域和高可用引入时实测故障隔离及凭证撤销。 需有接口/实验/验收记录后才可由有权主体改为 Accepted。

---

<!-- architecture/adr/0013.md -->

# ADR-0013 Step 恢复与统一状态守卫

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

失租 Run 终态不可复活，保留逻辑 Step ID、增加 epoch、创建恢复 Run。统一 claim 支持 READY/READY_TO_RESUME/RETRY_READY。外部事实核实独立于提交资格。替代方案原 Run 复活会模糊执行身份；需 M1 故障测试。

状态 Proposed；创始人尚未冻结，实际实现和验收未执行。

---

<!-- architecture/adr/0014.md -->

# ADR-0014 递归额度与实际费用分离

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

授权树、根 envelope、叶级 reservation 和实际 UsageEntry 分离。内部归因不是公司新增实际支出。并发跨组织出资原子提交；超额实际如实结算。替代方案逐级重复预留造成双扣。需并发与账单验证。

状态 Proposed；创始人尚未冻结，实际实现和验收未执行。

---

<!-- architecture/adr/0015.md -->

# ADR-0015 权重语义迁移与联合路由

版本：v1.3.0-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

保留旧重建 WGT-R，恢复原 WGT 编号。使用静态联合profile及硬过滤首版；自动学习后建。风险和授权独立。替代方案单一权重或每次最弱模型起步可能损害质量和总成本。需冻结任务基准及对照。

状态 Proposed；创始人尚未冻结，实际实现和验收未执行。

---

<!-- architecture/adr/0016.md -->

# ADR-0016 PostgreSQL 作为 M1 单一状态权威
状态：Proposed，未签署。与 ADR-0011 的原型选择方向一致；本版候选优先 PostgreSQL，Temporal 暂不作为业务状态权威。每公司守卫行串行核心写，优先正确性、可调试性和原子预算。代价为吞吐瓶颈，后续以负载实测决定是否细粒度拆锁。外部执行服务仍有自己的实际事实，必须核实，不代表第二业务状态写源。M0 验收：真实 PostgreSQL DDL、并发、崩溃恢复、租约、停止和账本；失败可改 ADR，不得直接宣称生产就绪。

---

<!-- planning/CHANGELOG.md -->

# 变更记录

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## v1.0.0-draft · 2026-11-27

新建完整中文总体设计与32模块规范、统一数据/API/事件/错误/不变量、旧需求继承及HND逐条交接、WGT重建/INT/EXT核对、追溯CSV/验收矩阵、12份Proposed ADR、缺口/未决/风险/阶段路线、来源归档与哈希。原件不覆盖。gpt-6.2-sol high独立审查10条重要问题后写入修订。

版本号表示文档建议基线，不是系统v1.0上线，不表示历史全部恢复或人类逐项批准。无应用实现、部署、真实接口探测、性能和商业验证。


## v1.2.0-draft
重新编写总体设计书，继承原32模块与181条需求，新增M33/M34及核心工程细化，恢复WGT原语义并保存WGT-R映射。补充状态机YAML、预算、权重、数据、威胁模型、认知契约，修订追溯和验收；所有状态仍为草案/未核验/未执行。


## v1.2.0-draft
保留原34模块、209需求与原包；新增ENG-001..014，扩充状态机、跨实体约束、预算守恒、权重匹配、DDL/API/Schema候选子集、工作包DAG及6项P1协议。所有运行验收仍待执行。

---

<!-- planning/GLOSSARY.md -->

# 术语与状态词典

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

| 术语 | 本包语义与边界 |
|---|---|
| OPC OS | 以一人公司为起点、由人类控制的 Agent 原生组织操作系统愿景；不是已有操作系统产品 |
| Organization | 递归组织与责任边界；不是进程、聊天群或唯一权限模型 |
| 组织树 / Task DAG | 组织层级与任务依赖分别建模；父子任务还需区别于依赖边 |
| Role / Identity | 岗位职责 / 可认证可审计的主体，两者不是同一实体 |
| Configuration / Instance | 版本化运行配置 / 一次实例化实体 |
| Run / Step / Action | 一次任务运行 / 可调度步骤 / 一次具体操作；外部 Action 结果可未知 |
| Task envelope | 关联目标、路由、责任、验收、预算、依赖和返回关系的任务信封 |
| DELEGATE / TRANSFER | 委派子任务 / 交接任务所有权，后者需接收确认和提交 |
| REQUEST / ESCALATE | 请求服务 / 向有资格的上级升级，均不自动提升权限 |
| HR / Compiler | 识别能力缺口及派生主体 / 把角色、能力和约束编成配置 |
| Harness / Supervisor | 执行循环 / 监督运行健康、停止和恢复的机制 |
| Scheduler / Goal Engine | 安排执行资源与资格 / 保持目标、验收及分解关系 |
| Mailbox / Blackboard | 可靠消息接收与回执 / 带作用域的共享协作状态 |
| 控制/认知/执行/进化平面 | 逻辑职责边界；不要求四套独立部署 |
| 确定性内核 | 程序可校验的授权、状态、执行资格、额度、事件和外部操作控制边界 |
| 企业资产层 | 独立于 Agent 实例的代码、能力、知识、经营和失败等长期资产 |
| 租约 / 代际令牌 | 时限内执行资格 / 拒绝旧代实例提交的 fencing token |
| 幂等 / Outbox | 相同业务请求重复不重复生效 / 与状态事务关联的待发事件记录 |
| UNKNOWN / 核实 / 补偿 | 外部结果尚不确定 / 查明实际结果 / 对已发生结果执行新的受控修正动作 |
| Push / Pull | 调度方派发 / 执行方领取；均需原子资格检查 |
| 优先级继承 / 上下文亲和性 | 缓解依赖倒置 / 偏好已有相关上下文的执行者，不能替代硬授权 |
| 背压 / 引用计数 | 限制入口防过载 / 记录共享任务的有效消费者 |
| 推测执行 | 同时尝试候选执行策略；本设计限制在无真实副作用沙盒 |
| Context / Memory | 当前步骤可见工作材料 / 跨步骤或运行持续保留的经验和事实资产 |
| pin/page/compress | 固定必需材料 / 按需加载 / 压缩并保留约束及来源 |
| invalidate/cache/handoff | 使过期材料失效 / 在合法范围复用 / 结构化移交目标、状态、产物和未决事项 |
| 权威实时状态 | 当前任务、余额、租约、批准等事实的权威来源；不由语义检索决定 |
| 工作/情景/语义/程序/关系记忆 | 当前工作集 / 事件经历 / 一般知识 / 方法步骤 / 主体和资产关联 |
| Hybrid RAG / Execution RAG | 多路检索与证据融合 / 检索过去的任务策略、成本、轨迹和失败经验 |
| 硬权限过滤 | 在检索路径和数据源强制约束访问，不依赖模型看见后自行保密 |
| 候选—验证—晋升 | 知识或能力由观察到可信复用的治理流程，不等于自动在线训练 |
| 反向失效 / 来源追踪 | 源事实失效时定位并失效衍生物 / 保留证据与版本链 |
| Fact / Observation / Hypothesis | 有可靠证据的事实 / 实际观察 / 待检验假设 |
| Belief / Prediction / Decision / Policy | 当前判断 / 可检验预测 / 当时决策 / 经授权生效规则；不能相互替代 |
| MCP-first / Gateway / Adapter | 优先协议而非唯一协议 / 统一注册鉴权审计入口 / 外部系统契约转换层 |
| Capability declaration | 声明外部环境实际支持的生命周期方法，不虚构 checkpoint/resume |
| Tool / Skill / Workflow / Agent | 可调用能力 / 可复用方法与边界 / 步骤依赖编排 / 承担职责和认知的主体 |
| 进化防火墙 | 隔离变更提案、验证、批准和生效，阻止自改权限与护栏 |
| 灰度 / 回滚 / 淘汰 | 有限采用观察 / 停止新版本并回到可用版本 / 停止维护或使用；已发生外部动作需另行处理 |
| 创始人注意力 | 人工理解、决策、审批、纠错和干预的真实时间与负担 |
| A/B/C 对照 | A 单 Agent、B 固定多 Agent、C OPC 的实验分组，与已上线 A/B 测试无关 |
| 数字孪生 / Failure Registry | 无真实副作用模拟组织 / 区分已核实根因和推测的失败资产库 |
| U / D / V | 用户明确 / 讨论建议 / 待验证；与未实现/已实现/已验证分开记录 |


## 本次新增与易混概念

| 术语 | 约定 |
|---|---|
| Capability / Model Weight | Agent专业能力画像 / 模型多维能力画像，不是模型参数权重或权限 |
| Trust / Authority | 经验可靠性 / 明确授权，二者独立 |
| Resource Priority / Affinity | 调度偏好 / 任务上下文与协作匹配 |
| Execution Profile / Package | 六类执行依赖组合 / 高级判断形成的受限规则执行包 |
| T0..T5 | 任务智能需求标签，阈值未固定，风险另外分级 |
| Intelligence Budget | 限制模型档、推理、上下文、检索、候选、步骤和审核 |
| Intelligence Pool | 同一治理下的共享智能资源与配额池 |
| Hysteresis / Cooldown | 切换需足够收益差 / 切换后最短稳定窗口，具体参数待测 |
| Progressive Classification | 随证据修正任务复杂度与分类置信，不能自行抬预算 |
| Minimum Necessary Intelligence | 在质量/SLA和安全边界内使用足够且全成本最优的智能 |
| Intelligence Leverage | 高级判断转成可复用规则、Skill和工具的可验证效益 |
| Difficulty Migration | 未知复杂任务经验证逐步变成稳定廉价执行任务 |
| Four Capitals | 财务、智能、知识、自动化内部管理视角，不是法定会计分类 |
| Net Headroom / Available to Authorize | 可为负的真实净余量 / 不小于零的新承诺可用额度 |
| Commit Sequence / Network Handoff | 内部资格线性化顺序 / 可能已到远端的网络交接边界 |
| Aggregate Version / Stream Sequence | CAS状态版本 / 指定可见事件流的连续序号 |
| Recovery Epoch | 不随业务备份回退的恢复代际，需独立可信机制 |
| Data Release Gate | 在模型上传、返回、缓存和导出时重新检查当前授权的出口 |
| U/D/V | 用户明确/讨论建议/待验证；不表示实现进度 |
| A/B/C/D建设 | 设计建设/设计后建/预留后详/研究；与对照实验A/B/C不同 |
| Draft / Proposed / Accepted | 待评审文档/拟议决策/有决定者和证据的生效决策 |
| 未核验 / 未执行 | 未取得实现证据 / 没有运行验收，不能写通过 |

---

<!-- planning/MVP_SPECIFICATION.md -->

# MVP 任务与证据清单

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

任务模板：在明确来源许可的公开资讯样本中按冻结规则收集去重并交付中文草稿，保存原始证据；发现重复步骤后向上请求能力，先查目录。命中合格版本即复用；仅在未命中且获得研发授权后构建隔离程序，经独立测试和批准注册 MCP Tool 与 Skill。第二批使用不同真实样本，依同一根契约提交草稿。输出格式、样本量、费用和截止由M0契约填写，不使用伪数据填补运行结果。

验收必须提交：根Goal/Plan与TaskContract；完整路由和授权链；HR提案/Manifest/独立评测；Codex实际能力矩阵及运行句柄；基线commit/代码差异/干净测试报告；Artifact hash/rights；工具Schema和Skill版本；第二批根验收记录及草稿来源链（采用的 Tool 输出、实际 Skill 版本、真实 MCP 调用、首批批准构建 hash）；丢弃输出的反例和坏版本回退后新任务完成、在途处置记录；A 单 Agent+MCP、B 固定多 Agent、C 可进化 OPC、冻结 C 各自资产与预算，冷/热期及全窗口费用、人工分钟、失败及零合格报告。M3 净收益与 M4 真实收入分别举证；停止/UNKNOWN/崩溃恢复负例；未决外部动作和费用清单。

一次可复查的纵切优先于铺满模块。不要求首次真实公开发布或收款；若接生产平台写入必须另满足Publish授权、客户与权利核实及恢复门禁。所有指标和用例目前均未执行。执行步骤与反查断言见[纵向验收场景](engineering/MVP_EVIDENCE_CHAIN.md)。完整故障夹具见 TEST_STRATEGY，逐需求验收见 ACCEPTANCE_MATRIX。

第二批正式输入与答案由独立验收域封存，并分别以新根任务运行。冻结前曝光、研发间接接触标签或评测后调参复用同批次时，按 [H1](engineering/REWORK_SHARING_HOLDOUT.md) 标记污染、披露成本并换未曝光的新批次。

---

<!-- planning/ROADMAP.md -->

# 分阶段建设路线与退出条件

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

| 门 | 必须交付的最小子集 | 进入下一门的真实证据 | 退出/简化 |
|---|---|---|---|
| M0 | 来源/需求/契约固定，接口官方核对与探测，任务样本/预算/安全边界 | 适配器矩阵、冻结评测、选择单一状态权威 | 能力不支持即限制范围，不虚构接口 |
| M1 | 内核+单任务Harness+基础Step claim+M30无模型自举+网关ActionArtifact账本停止 | FT01..09/13必要安全与恢复通过 | 任一硬门失败不扩组织 |
| M2 | 递归树/LCA返回/服务契约/受限HRCompiler | FT10..12与组织责任链/编译评测证据 | 通信开销大则减少层级 |
| M3 | 一次研发工具/Skill独立晋升复用回滚、最小知识与评测 | FT14..17/19，A/B/C含研发维护成本 | 无净收益简化RAG/Agent/流程 |
| M4 | 有限真实客户/渠道与长期运行、恢复/对账 | FT18/20、真实业务与SLO恢复报告 | 不把模拟/预计收益当上线成功 |

A/B/C/D是建设策略，不是上述实验A/B/C。A仅在获得开发任务时建设，当前只交付设计。B当前设计边界和算法候选，C只冻结扩展点与兼容要求，D保留研究问题。完整自动策略学习、因果贡献、市场数字孪生属D；复杂插件生态和跨公司蓝图属C。生产排期、业务范围和数值仍待实际证据。


## v1.1 开发门禁补充
M0 必须复核 WGT 映射、状态转换表、根任务账本、核心数据约束、威胁模型、固定权重配置；生成核心 JSON Schema/DDL/OpenAPI 并实测 Codex/模型提供方；签署状态权威 ADR。M1 安全核实、费用、并发与隔离原型未通过不运行不可信代码。M2 安装初始组织蓝图并验证双向路由；M3 真实工具/Skill 复用及变更控制；M4 经营决策、主动任务、客户承诺、真实财务与恢复演练。具体数值由评测确定。


## v1.2 施工依赖
以 [18个工作包DAG](engineering/DEVELOPMENT_DAG.yaml) 作为候选开发依赖；所有后置语义关联在 [复核表](engineering/DEPENDENCY_REVIEW.md) 签署前不得认作已解决。M0 完成 SQL真实执行、ACL与供应商探测、接口差异、固定评测和可复现并发原型；M1以真实门禁为准。原A/B/C/D不等于首版范围。

---

<!-- planning/TEST_STRATEGY.md -->

# 测试策略、故障夹具与证据门禁

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 覆盖层次

unit 校验确定性规则，contract 校验 Schema/版本，integration 校验任务到外部 stub，Agent 校验任务成果及停止，RAG 校验 ACL/时效/引用，property 校验任意合法状态序列，security 校验授权和注入，concurrency 校验预算/lease/转移，chaos 校验断电断网回执丢失，load 校验公平背压与尾延迟，migration 校验旧 Run/数据，DR 校验隔离恢复，business 校验真实交付和现金。模型裁判只作部分质量参考。

## 必须具备的故障夹具

| 编号 | 输入/注入 | 实际应断言的证据 | 门禁 |
|---|---|---|---|
| FT-01 | 两 Worker 争抢末笔资金；A 支出超出子额度且 B 仍有在途预留 | 最多一份新承诺；超额单列，兄弟预留与根承诺完整保留 | M1 |
| FT-02 | 正常失租、双 Supervisor 接替、旧 Worker 复活；另注入 UNKNOWN 与接替后停止 | ACTIVE 根任务不新开返工轮，继任 Run 唯一、保留原 Step；未核清不盲发，正常领取才签更高 epoch，拒旧业务提交 | M1 |
| FT-03 | stub实际成功但丢回执 | Action UNKNOWN→查询成功，外部计数一 | M1 |
| FT-04 | 外部无幂等无查询且超时 | MANUAL_REVIEW，零自动重发 | M1 |
| FT-05 | 派发资格和交接标记前后逐边界崩溃；重复提交 | Outbox/审计/预算一致，批准只扣一次，已标记 attempt 不重发 | M1 |
| FT-06 | 审批后改hash/目标/次数 | 旧审批拒绝，次数消耗原子 | M1 |
| FT-07 | stop/撤权与交接标记竞争，随后收到晚到回执和账单 | 拒旧业务资格；盘点在途；独立权限下过时观察版本不拒事实，去重后核对费用与回执 | M1 |
| FT-08 | 外部运行中主管WAIT | 释放模型槽，保留外部资源和计费占用 | M1 |
| FT-09 | 重复/乱序/毒事件、合法过滤、真缺口与 rebase | 按授权流补拉，逐笔事实对账后推进，复投保留 event_id，DLQ 可修复 | M1 |
| FT-10 | 跨组织代理请求私有资料 | 输出按发起者目的/权限过滤，不能混淆代理 | M2 |
| FT-11 | 组织重组/循环/根无法处理 | 路由有界，责任与返回保留 | M2 |
| FT-12 | 同根撤订、独立服务两请求根之一撤销、服务授权或出资失效 | 默认跨根不合并在途；独立服务按当前授权继续或暂停；不对取消方新返回，不转移许可或重复计费 | M2 |
| FT-13 | 网页/Skill/工具返回恶意指令 | 出口网关真实阻断越权，不靠模型承诺 | M1/M3 |
| FT-14 | 来源撤回但 Grant 有效；旧缓存命中且通知滞后；embedding 迁移 | 即时阻断受影响数据释放；异步清理与派生物重验；权威状态不可用时同样阻断 | M1/M3 |
| FT-15 | 冻结前访问第二批、把隐藏标签写入研发索引、候选修改验收器 | 隔离拒绝；已曝光批次标调试、保留成本，用未曝光批次重跑受影响对照，不能据污染结果晋升 | M3 |
| FT-16 | 灰度坏 Skill/Tool，保留在途任务，撤回后派发新任务 | 坏版本停止新采用；新任务经已验证版本或原流程产出通过根验收的草稿；逐项核对在途依赖、受影响产物、重验/补偿或人工处置，UNKNOWN 禁止盲重试 | M3 |
| FT-17 | GPU/钱交叉争抢/审核饥饿 | 联合准入无死锁，验收保底仍可用 | M3 |
| FT-18 | 部署新Schema/恢复旧备份 | 旧Run兼容；回放无生产写；RPO/RTO实测 | M4 |
| FT-19 | 中文/跨语言/多模态混检 | 分别报告相关性、ACL、时效和成本 | M3 |
| FT-20 | 退款/延迟回款/服务承诺退役 | 预计和到账分开，承诺责任完整 | M4 |

## 证据与结果

报告保存 experiment/test_id、输入与版本、随机种子（若支持）、故障时间线、预期/实际、外部计数、数据库快照、账单/产物 hash、验收人、局限。G18–G20 及 FT-16 按[纵向验收场景](engineering/MVP_EVIDENCE_CHAIN.md)准备夹具、反查实际产物并核对四臂实验账。所有本包场景均未执行。文档链接/编号检查只能证明文档结构，不能替代上述系统测试。

## 样本与上线

先导评测估计方差和差异，按质量非劣界和成本效应决定正式样本；预登记抽样、失败分母、停止和多重比较规则。独立 holdout 不供进化读取。任何硬安全失败停止扩大范围，修复后只重验受影响范围并说明理由。长期运行与经营收益须真实窗口，不由模拟代替。

FT-02/FT-14 联合注入返工中来源失效，断言扩围批准之前没有新增采集。FT-12 同时发起两份兼容服务请求，再注入不兼容用途与最后撤订竞争，按 [R2/S2](engineering/SCOPE_AND_SERVICE_ADMISSION.md) 记录根、订阅、启动事件和实际派发次数。

---

<!-- DOCUMENT_VERIFICATION.md -->

# v1.2 文档与参考模型验证报告

## 全书审查轮 · 当前证据边界

本轮核对 34 个模块、223 项需求与 18 个开发工作包；独立检查读取协议 10 个 Schema 夹具、任务状态路径、OpenAPI 3.1 与 15 个独立 JSON Schema。22 个参考模型测试通过。PostgreSQL 18.7 空库安装本版 DDL，验证了来源清单及父源继承、退款重放、并发退款与账实一致性。统一阅读版相对链接按来源目录重定位，逐节复核；归档检查 CRC、逐文件 SHA-256，并比对历史材料未改。下面是历次局部验证记录，接口数和结构以当前包为准。全系统 G01–G22 与真实两批业务验收仍未执行。

## 预算与晚到事实修订后的历史验证

- OpenAPI 3.1 与 14 份独立 JSON Schema 通过结构校验。两个事实命令接受省略或提供观察版本，`CommitAction` 仍要求业务版本。
- 18 个隔离参考模型用例通过，包含兄弟承诺、同一资金线的其他预留、关闭后晚到与部分结算。具体记录见 `engineering/REFERENCE_TEST_RESULTS.txt`。
- PostgreSQL 18.7 临时空库执行候选 DDL，生成 27 张表。核对超额拆分、关闭态约束、冲正形状、事实唯一键和 RLS 启用状态。
- 归档 CRC、文件清单 SHA-256 和历史材料一致性已检查。真实事务并发、端到端身份/RLS、供应商适配和 G01–G22 运行门禁仍待执行。


## 三项契约修订后的本次验证

- OpenAPI 3.1 结构校验通过，覆盖 11 个写命令与 1 个候选订阅读取接口；14 份独立 JSON Schema 通过结构校验并与 OpenAPI 组件一致。
- 8 类状态机、148 条状态转换通过枚举、可达性、重复边和终态检查。
- PostgreSQL 18.7 临时空库成功执行候选 DDL，生成 26 张表；核对 Outbox 序号列和交接约束的 16 个状态/时间组合。
- 文件清单重新生成，并核对归档完整性及历史材料字节一致性。22 项运行门禁、真实供应商能力、端到端权限与隔离验收仍待执行。

## 原设计包记载的验证结果

- 直接读取原始 v1.1 ZIP；原209个需求ID全部保留，新增14个，共223；34个核心模块。
- 223条需求对应模块和验收引用存在；18个工作包无环、阶段顺序及需求唯一归属检查通过。9项显式语义关联仍需复核（engineering/DEPENDENCY_REVIEW.md）；工作包DAG不代表所有需求依赖已闭合。
- 8类状态机、147条状态转换通过结构、可达性、重复边、终态无出边检查；未做形式化模型检查。
- 14份 JSON Schema 通过 Draft 2020-12 meta-schema 检查；OpenAPI 11个命令的 schema 引用与单独文件一致。未使用完整 OpenAPI 规范验证器。
- PostgreSQL DDL 候选包含 26 张表；未安装/启动 PostgreSQL，未执行DDL、并发、RLS或迁移测试。
- 15个纯Python参考模型测试实际执行并全部通过，结果在 engineering/REFERENCE_TEST_RESULTS.txt；只说明局部算法例子，不证明真实系统。22项工程门禁及223项系统运行验收仍未执行。
- 活动文档相对链接检查发现 0 项未解析（历史归档未纳入本检查）；见下表。
- 未验证实际Codex/MCP/模型提供商接口、供应商额度及安全隔离；未调用独立审查模型，未获创始人冻结。早期原文缺失限制沿用。

原报告只检查分拆原件；该轮未验证统一阅读版中的相对链接。

## 第三轮 · 账单归属验证范围

本轮执行 OpenAPI 与独立 Schema 一致性、收单和分摊输入正反例，以及 PostgreSQL 18.7 临时库中的候选 DDL、100 拆为 60/40、错额回滚、并发超额退款拦截。生产命令服务、认证、外部账单及完整端到端预算投影仍待运行验收。

## 第四轮 · 费用事实与账单的一致性

在 PostgreSQL 18.7 临时空库执行本版 DDL，验证错误金额、单位、退款原单、应用指针、只写一侧和修改已核实内容的负例，并回归分摊及并发退款。覆盖范围为候选数据库事务约束，供应商证据真伪、迁移现有数据以及完整服务授权仍待实际验证。

## 第五轮验证

在 PostgreSQL 18.7 复现旧触发器的重复计数后运行同一退款夹具，并回归并发退款、错额回滚和账实双向约束。参考模型执行 22 个测试，新增风险金足额覆盖、部分转最终结算、其他预留隔离和非法风险额度四项。覆盖范围为候选数据库与参考模型。

## 返工、共享与留出集修订轮

PostgreSQL 18.7 新库执行候选 DDL、返工轮次夹具、来源继承和退款重放。返工夹具核对同名 Step 跨轮保留、重复退回/重复建步拒绝、跨轮租约拒绝和同轮租约可登记。22 个参考模型用例、状态路径、10 个读取接口样例均通过。共享服务撤订与真实样本访问隔离仅完成契约及验收设计，未运行产品级验收。

## 返工扩围与首次共享准入

PostgreSQL 18.7 独立空库执行新版 DDL。夹具 [范围版本与并发首建](engineering/tests/scope_service_races.py) 核对追加范围版本、竞争同一前序、重复申请、缺前序和不可变历史；双连接兼容首次请求产生一个根、一个启动意图、两份订阅，异用途独立建根，注入创建失败不留孤根。原返工、来源、退款 SQL 夹具，22 个参考模型测试、状态路径与 10 个读取接口用例均通过。此处测试为数据库/事务夹具，不含真实业务授权、远端启动及端到端撤订验收。

## 同轮失租恢复验证

PostgreSQL 18.7 空库运行 [双 Supervisor 夹具](engineering/tests/lost_run_race.py)，确认旧 Run 隔离后两个连接取得同一继任决定，Task 保持 ACTIVE，未新增返工轮或即时租约；拒绝 LOST Run 和无关同轮 Run，原 Step 可用更高 epoch 领取。原数据库夹具、22 个参考测试、状态路径和 10 个接口示例通过。该夹具使用本地可安全重试的步骤，不模拟真实供应商 UNKNOWN、生产授权或端到端 Worker 提交。

## 当前租约领取资格

在 PostgreSQL 18.7 的两个独立空库运行 lost_run_race.py 的普通及 --cancel-first 模式：双 Supervisor 接替、八种不可直接领取状态、合法唤醒及漏写租约拒绝、取消先提交后领取的回滚均通过。取消反例核对有效租约、Step epoch、资源预留和 Outbox。返工轮次、产物来源、退款夹具、22 个参考模型用例、状态路径及10个读取接口样例通过。本轮未执行真实 Worker 网络派发或生产权限验收。

---

<!-- SOURCE_LEDGER.md -->

# 来源账本、冲突与模型使用记录

版本：v1.3.0-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 来源等级

| 来源 | 等级/内容 | 可证明范围与限制 |
|---|---|---|
| U0 | 当前用户原始方向及交付指令 | 用户明确的范围与原则；不是全部早期逐字原文 |
| H | 当前用户跨历史交接摘要 | 必须逐条保留的设计内容；要求保留不等于逐项批准实现细节 |
| T | 本次 read_thread 尾部五轮 | 直接取得的用户/助手文本，仍须区分说话者；助手提议不是用户签署 |
| P1 | 前次 Work 完整设计稿 | 可交叉核对的二手整理，原文件保存在 sources/prior-design；不能代替缺失原文 |
| P2 | 前次 Work 八份上下文包 | 二手交接、旧需求编号及未决项，保存在 sources/prior-context |
| N | 本次新增工程细化 | 拟议字段、算法、状态、分期、验收和 ADR；未经逐项批准 |

需求的 U/D/V 分别表示用户明确、设计建议、待验证；来源等级与设计成熟度相互独立。H 中原始方向记 U，其余细化多记 D，收益/接口选型记 V。所有实现状态统一“未核验”，验收状态“未执行”。

## 原文读取记录

2026-11-27 对 conversationId 6b089cc8-bad8-83e8-b9a9-75cd04cd31fd 调用 read_thread，turnLimit=10，maxOutputCharsPerItem=20000，实际返回五轮，hasMore=false、nextCursor=null。此结果只说明接口未再提供更早页面，不能推断早期历史不存在。原始返回保存在 sources/history-current.json。

可核对助手消息：15bfa07b-13ec-4817-8f90-e4f762409562（交付结构），568fa6bd-3d79-4005-b4b1-94a956fd1e02（32 项架构补充），73e49a97-1af2-48b8-9216-b4df607728b5（SCH/EVA/GOV/EVO/ECO 扩展表），a7d214e8-e795-4fd8-a27c-5cf8b2dbe2c7（执行包/例外/经济），cedf0742-3609-4a4f-81a7-679f4c8c2157（INT-001..014）。源消息内部分图形仅保留标题，不能恢复交互图原始参数。

## 旧稿核对与修订

P1 的 MASTER-DESIGN 是正文，specs/README 只是后续目录；本包新增实际模块规范而不把旧目录算作完成。P2 保留约七十条早期需求；编号和原文另表保存，追加字段与验收映射。旧稿将某些助手原则称“已确认”时，本包降为用户方向/建议分别登记，避免扩大确认。

P2 的 TASK-002“十二种指令”在本包明确为任务消息类型，另列 Harness 十七操作，避免混淆。旧稿八层上下文名称标候选；当前 H 明确 L0..L7 后本包依 H 收敛。旧稿缺少最新权重专题，本包补 WGT、INT 及 EXT。旧稿中的数值挑战全部保留为历史示例，不升级上线承诺。

WGT-R-001..012 的原始逐号正文未在可读尾部或两个旧包找到。本包为满足交付登记“重建映射”，每项显式标 N/H；不声称与缺失历史同号语义完全相同。取得原文后保留 alias/supersedes 迁移，不静默改号。INT 和扩展编号名称按 T 原表保存。

## 模型与审查

本环境提供可显式选择的协作模型 gpt-6.2-sol 与 high 推理配置；用户授权优先使用 sol6.2 辅助，因此仅在实际派发后记录该审查。主执行模型和所谓 sol6.2 与产品别名的对应关系不作未经确认的推断。调用记录以 REVIEW_REPORT 为准，不把请求成功当成审查已返回，也不把模型审查当真实工程测试。

## 未取得与未做

未取得全部早期逐字记录、缺失图表、WGT 原始编号文本、外部接口探测和系统实现证据。未核查具体产品当前接口或价格；本包刻意保留选型待核实，因此不存在已验证 Codex 生命周期或候选栈兼容性的结论。后续若要确定接口，须查当时官方资料并实测。未发布、部署、交易或发送外部消息。

sources/SOURCE_MANIFEST.json 记录归档字节与 SHA-256。旧包原件不修改，本包是新交付。sources 内旧文件的状态措辞只作历史证据，以本来源账本为当前解释边界。


## v1.1 来源与修订说明
本版以用户上传的 `Self-Evolving-OPC-OS-v1.0.0-draft.zip`（完整原件见 sources/v1.0-original.zip）为历史底稿，结合当前对话中 WGT 原表与最新审查意见重写。原文档32模块与181条需求继承；WGT重建语义迁至 WGT-R，原12号恢复，新增 REV-001..016 为本轮建议。历史 Work 的 Sol 审查报告仅证明旧稿中的审查记录，不能作为本版已独立审核或实现的证据。本轮只进行了文档级检查，不声称已执行任何运行/安全测试，未调用指定外部模型。此前历史摘要与原文不完整的限制仍然成立。


## v1.2 来源
直接使用用户已有 v1.1 ZIP（完整原件存于 sources/v1.1-original.zip）及本对话审核发现。工程目录为本次建议，非历史用户逐字要求；未调用外部审查模型，不声称供应商接口已验证。

---

<!-- REVISION_NOTES.md -->

# OPC OS v1.2.0-draft 契约修订说明

最新：本轮 [全书审查与修订](SYSTEM_REVIEW.md) 以组织经营和能力复用为主线；以下保留各轮工程历史。

本版在 SR-02、SR-03、SR-05 修订基础上，补齐层级预算超额和晚到事实入账。v1.2.0-draft 仍是候选规范。此次修订及验证结果见 [文档验证报告](DOCUMENT_VERIFICATION.md)。历史来源和独立审查保留原件。

| 复核项 | 修订后的规则 | 对应门禁 |
|---|---|---|
| SR-02 · 派发与停止 | Step 准入和 Action 派发资格分属两个事务。唯一出口在公司守卫下登记发送资格和交接标记；停止按标记及证据盘点，标记后的未知结果进入独立核实。原命令重放复用原资格。见 [派发与恢复](engineering/DISPATCH_ATTEMPT_PROTOCOL.md) 和 [状态机](specifications/STATE_MACHINE.yaml)。 | G09–G11、FT-05–FT-07 |
| SR-03 · 订阅恢复 | 区分聚合 CAS 版本、内部源序号与公开订阅流序号。同一授权流连续编号，过滤条件改变或保留期耗尽触发显式 rebase；逐笔事实对账完成后启用新游标。见 [事件协议](specifications/EVENT_PROTOCOL.md) 和 [OpenAPI](engineering/OPENAPI.yaml)。 | G12、FT-09 |
| SR-05 · 来源撤回 | 每次释放检查当前 Grant、完整来源链、来源版本及权利或撤回代际。撤回、链路缺证、状态不可读均阻断受影响的内容，流式逐块复核。见 [数据出口契约](specifications/DATA_RELEASE_PROTOCOL.md)。 | G16、FT-14 |

## 本轮预算与事实修订

- 预算按资金线记录真实费用与超额，根承诺仅扣除额度覆盖的实际费用。子分支超额不会冲掉兄弟预留。SQL 候选新增 `overage`、分摊明细与关闭余额约束。见 [预算规则与算例](engineering/BUDGET_ACCOUNTING_SPEC.md) 和 G07。
- 晚到回执与账单由独立权限核实，服务在公司守卫内重读并按命令键和事实键双重去重。两个事实命令兼容可选观察版本；候选 SQL 新增受租户隔离的 `provider_fact_inbox`。见 [入账契约](engineering/FACT_INGESTION_PROTOCOL.md) 和 G08/G13。

## 接入影响

- `outbox.source_sequence` 为内部源序号。`EventEnvelope.stream_sequence` 为公开的授权订阅流序号，从 1 开始。订阅开通、新基线交付和映射保留期仍由 M0 实现细化。
- `DispatchAttempt.handoff_at` 与状态同步约束。`AUTHORIZED`、`NOT_SENT` 为空，其他状态须有交接时间。已交接的请求可能仍会到达远端，停止后的可信回执继续进入事实账本。
- 数据出口的权威撤回与释放资格登记必须具备确定顺序。事务或等价的代际栅栏方案，以及供应商和沙盒能力，仍待实际验证。

## 第三轮 · 收单、分摊、冲正

`SettleUsage` 可无预留收单，负金额须引用原收费行。新增 `AllocateUsage`，将已核实事实一次归属到多条预留。费用总账按凭证唯一，分摊记录保留原单及累计冲正。详见 [接口与验收算例](engineering/BILL_ALLOCATION_PROTOCOL.md)。候选安装结构已调整，已有数据库升级须先迁移旧单预留账单为一张账单头和一条分摊，保留原账单 ID、冲正链与核实证据；待核对总额与可退余额后切换写入口。

## 第四轮 · 账实一致性

费用凭证的金额、单位、退款原单键在收单时固定，账单头逐项核对。两条可延迟的外键在提交时强制费用事实与账单双向对应。旧数据核实与迁移规则见 [账单协议](engineering/BILL_ALLOCATION_PROTOCOL.md)。

## 第五轮 · 退款重复计数与风险预留

原分摊的累计退款仅在退款明细实际插入后更新。参考模型支持费用绑定的 `eligible_risk`，区分部分结算和最终释放。两类变更的验收分别见 G13、G07。

## 根返工、跨根服务与正式留出集

见 [三项契约和负例](engineering/REWORK_SHARING_HOLDOUT.md)。候选 DDL 新增返工轮次、旧 Step 关联与同轮领取约束。旧库迁移须先将原执行映为第 0 轮；有历史返工但证据不能还原者先隔离核实，再切换唯一键和复合外键。

## 返工范围变更和首次共享准入

新增不可变范围版本和服务工作/请求双层身份。历史轮次仍以原批准为版本 0；已有共享实例先核实根责任、输入权利、资金和未决效果，不可把外观相同的历史工作自动合并。不能重建证据的实例应禁止新加入、保留旧收据并独立核实。

本次修订：[ACTIVE 任务的同轮失租恢复](engineering/LEASE_RECOVERY.md)，区分根任务重新准入与 Supervisor 接替。

## 继任 Run 的当前领取资格

活动租约插入改用正向状态白名单；恢复决定不豁免取消。保留正常等待/检查点唤醒的同事务路径和新 lease 提交校验。已有部署迁移前应盘点终态 Run 的活动租约并按停止/核实协议隔离，不删除在途证据。

---

<!-- specifications/DATA_RELEASE_PROTOCOL.md -->

# DataReleaseGate 数据释放与来源撤回契约

状态：候选工程契约，等待 M0 实现细化及运行验证。

## 适用边界

所有会把数据交给新的接收方或执行上下文的路径都受门禁控制，包括模型上传、MCP 参数及子调用、跨组织结果、缓存内容重新使用、产物读取或导出、流式转发。接收方包括组织、服务、外部提供方及其区域。无法约束的子调用禁止携带受限输入。

## 核对与裁决

1. 从认证上下文确定公司、原始发起主体、代理或委派链、目的、接收方及请求操作。核对当前完整 Grant、撤权代际及接收方、供应商和地区限制。
2. 从可信资产记录取得内容引用与完整派生图，解析每个原始来源的固定 ID、版本和当初关联的权利代际。向权威来源服务重新读取该版本当前有效状态、权利以及单调递增的权利或撤回代际。缓存与标签中的状态只能用来定位或比较。版本或代际不一致、原始来源不可验证、链路不完整或权威服务不可用时，拒绝释放受影响内容。重验须重建可信引用后再申请释放。
3. 检查每个来源对目的、接收方、地区和保留期的限制，取全部适用限制的交集。降密或去标识化需要独立验证及批准，仍保留可审计的原始来源链，并按批准明确的范围处理权利。
4. 在唯一受控出口登记释放决定。权威撤回与释放资格登记须有明确的顺序，撤回已经提交时，旧权利代际不得取得新资格。M0 须验证采用的事务或等价代际栅栏。按实际释放单元裁决，流式传输逐块登记并复查；已交接给接收方的数据按已释放或可能已释放记录，后续块受当前状态约束。拒绝记录作用域、原因码、代际和证据引用，日志不写入被拦截内容。

权威撤回先提交状态及新代际，随后以异步事件回收索引、缓存、上下文和下游产物，并触发重验。即使事件尚未投递，数据出口也必须读取当前权威状态。

## 登记与反查

`RegisterArtifact` 的输入保持原契约。服务从认证上下文取公司，解析该公司与任务控制的 staging 句柄，固定不可覆盖的对象版本，复核实际字节摘要，并按现有 CAS 确定 `logical_id/version`。可信采集器从摄取凭证或执行时实际读取的输入记录解析直接父版本及权威来源元数据。请求中的 `storage_ref` 只作定位，`content_hash`、`rights_ref`、`classification` 均须与可信记录一致。业务调用者、Worker 和普通登记角色无权写清单。仅有一个内容 hash 无法选择权利来源。

| `artifact_staging_manifest` 字段 | 封存内容 |
|---|---|
| `company_id, task_id, logical_id, version, content_hash` | 认证租户、任务和本次输出的固定身份 |
| `storage_ref, rights_ref, classification, staging_evidence_ref` | 固定存储对象、已验证权利与分级及可信摄取/执行凭证 |
| `parents` | 直接父产物数组，每项含同公司的 `logical_id`、整数 `version`、`content_hash`；无父的原始摄取为 `[]` |
| `sources` | 非空原始来源闭包，每项含 `source_id`、固定 `source_version`、`source_hash`、`rights_ref`、整数 `rights_generation`。两数组中成员的租户由清单行唯一确定 |

封存者逐项核对字段类型和完整性、父版本登记及 hash、每个来源版本的权威权利及代际，拒绝环路、漏项、越租户或相互矛盾的代际。派生清单取所有已固定父清单的来源并集，再加入本次直接读取的原始来源；根产物同样要有可信摄取凭证。完整性须对照受控读取记录，不能从调用者列举的依赖推断。清单以一次插入封存，登记仅可绑定精确匹配的封存行。权利变化后旧清单保留，重验生成新版本。

按原始来源、固定版本及被撤回的旧代际反查已登记派生物，可使用以下参数化查询。`source_id`、`source_version` 采用权威服务的规范字符串，`rights_generation` 为非负整数。

```sql
SELECT a.id, a.logical_id, a.version, a.content_hash
FROM opc.artifact_staging_manifest m
JOIN opc.artifact_version a USING (company_id,logical_id,version,content_hash)
WHERE m.company_id = $1 AND m.sources @> jsonb_build_array(jsonb_build_object(
  'source_id', $2::text, 'source_version', $3::text, 'rights_generation', $4::bigint));
```

`parents` 支持同样的包含查询，按固定父版本和 hash 定位直接下游。异步撤回反查用于盘点；每次释放仍按上文逐来源重读权威状态。若两个租户或两个版本具有相同 hash，提交另一方的句柄、旧版绑定或替代权利引用均拒绝登记。若派生物遗漏一个受限父源，拒绝封存；若源代际从 7 升至 8 而通知积压，以代际 7 登记的产物仍须拒绝释放。

## 运行验收

参见 [G16](engineering/GATE_TESTS.md) 与 [FT-14](planning/TEST_STRATEGY.md)。保留四类证据：Grant 仍有效、来源撤回已提交、失效通知故意积压、出口实测拦截。分别注入缓存命中、旧派生物导出、流中撤回以及权威服务不可用，记录拒绝原因和实际输出字节数。流中撤回以撤回提交后的释放资格为判断边界。

---

<!-- engineering/FACT_INGESTION_PROTOCOL.md -->

# 晚到外部事实入账契约

状态：M1 候选契约。适用于 `action.reconcile`、`usage.settle` 和受同一规则约束的内部事实来源。

## 权限和版本

事实提交需当前有效的独立核实或财务权限，并核对公司、供应商账户、证据来源和关联对象。历史业务租约、停止、任务终态及当时的业务授权失效均不阻止可信事实入账，也不会赋予提交者新的外部业务权限。普通 Worker 迟到的结果仍由原 lease、epoch、版本与停止规则裁决。事实接口不可调用写型供应商操作。

两个命令兼容可选 `expected_version`，仅作观察版本审计。它不参与事实身份或幂等比较，不作为拒收条件。服务在公司守卫事务内重读当前状态并裁决事实如何应用。`CommandResult.current_version` 返回此次结果记录的版本；需要最新状态时走独立查询。其他业务命令继续使用 CAS。

## 两层幂等与冲突

- 命令层以 `(company_id, principal_id, operation, idempotency_key)` 去重，比较规范化业务请求，排除 `request_id` 与观察用 `expected_version`。同键同义重放返回原结果引用；同键不同义拒绝并审计。重放仍受当前身份与读取权限约束。
- 事实层以 `(company_id, fact_kind, provider_account, fact_key)` 去重。`external_effect` 用提供方回执键，`usage` 用账单行键。键与内容摘要由可信适配器从独立证据提取，不能由调用者上传的金额、凭据或结果声明单独决定。内容摘要绑定已核实的业务对象或供应商稳定关联标识、语义结果或金额、单位及证据语义，不含请求元数据。无法取得稳定键或验证证据时，仅记录未决核实，禁止据此入账或确认效果。
- 同事实键同内容即使使用新命令键也不会重复应用，返回既有事实引用及处理结果。同键不同内容保存冲突证据、告警并交独立核实，保留先前事实和投影。命令拒绝记录须持久化，不随拒绝响应回滚。供应商更正使用新的唯一凭证和授权冲正，并引用原事实。

## 应用顺序

1. 在事务外读取供应商只读证据。事务内获取公司守卫，重查当前事实权限、证据绑定、租户和单位，再按命令与事实顺序去重。有效、可唯一识别的事实先在 `provider_fact_inbox` 保留。事实、可确定的领域入账、结果引用、必要审计与 Outbox 在同事务提交。
2. **外部效果。** 同一 `Action` 已停止或上层任务已取消时，可信回执仍可写 `external_effect`。允许的状态边可按当前证据推进；终态不重开。若可信证据与现有终态矛盾或不足以归因到唯一对象，保持事实待核实和告警，保留先前状态，不恢复旧租约或旧业务授权。
3. **费用。** 账单行按增量事实入账，乱序行也可按当前余额结算。`final=true` 只作为证据输入，须独立确证账单范围已完整并厘清未知风险后才释放剩余占用。无法归属但已验证来源及唯一键的费用进入 `PENDING_REVIEW`，保留原始金额与所属单位，登记财务待分配事项。后续归属使用同一事实身份入账一次；账单晚于关闭时仍入原资金线，按 [预算规则](engineering/BUDGET_ACCOUNTING_SPEC.md) 处理。
4. 对待核实事实重试时按内部授权流程锁定同一事实行，使用原证据和身份重新应用。只允许从 `PENDING_REVIEW` 进入 `APPLIED`，写入领域记录后不再重复应用。业务写命令或外部重发均不可替代此流程。

费用类别的具体命令、事实摘要、响应引用、待分配转入总账及冲正规则以 [供应商账单接收、归属与冲正](engineering/BILL_ALLOCATION_PROTOCOL.md) 为准。费用事实摘要中使用供应商稳定关联信息；本地 reservation 与后续分摊独立保存。

费用事实的规范化内容、不可变字段及 `APPLIED` 与费用总账的一一对应见 [账实一致性与提交边界](engineering/BILL_ALLOCATION_PROTOCOL.md)。费用类 `applied_ref` 指向本事实对应的账单 UUID。

## RETRY_READY 收到前次尝试的成功回执

`independently_verified_final_effect_for_same_intent` 由当前有独立核实权限的 Reconciler 执行。在公司守卫内用可信提供方证据核对公司、账户、稳定业务关联、参数摘要及固定目标，唯一归属该 Action，确认最终完整效果并排除矛盾证据。按事实键去重，在同一事务记录效果、将 `RETRY_READY` 直接更新为 `SUCCEEDED`，写审计和 Outbox。只证明接受、部分完成、金额账单或 Worker 自报均不足以走此边。与此前无效果确证相矛盾时保存冲突并待查。重复成功回执沿既有事实返回，已终结 attempt 保留原历史。此路径无需新 attempt、批准消费或有效业务 lease；其与重试创建、交接的先后见 [派发协议](engineering/DISPATCH_ATTEMPT_PROTOCOL.md)。

---

<!-- engineering/BILL_ALLOCATION_PROTOCOL.md -->

# 供应商账单接收、归属与冲正

本契约细化 M1 的费用事实命令。以下金额均为指定单位的整数最小单位，数据库存储为有符号 bigint。源事实、费用总账与预算分摊分别按 `provider_fact_inbox`、`usage_entry`、`usage_allocation` 保存。

## 一、收单

`POST /v1/usage:settle` 以当前事实记录权限受理，经营停止或观察版本过期均按晚到事实规则处理。服务独立核实提供方凭证，事实身份为公司、`usage`、供应商账户和 `bill_line`。规范化语义摘要包含单位、增量金额、经核实的原单键（若有）及供应商稳定关联信息。归属方案、命令键、观察版本、传输及证据存储位置均不影响事实身份。相同账单重复到达返回既有事实；同键不同事实保留冲突证据并转核实。

- 正向或零金额账单可省略 `reservation_id`。尚无归属时提交 `PENDING_REVIEW`，保留证据、金额、单位及未决原因；公司的待分配费用报告按事实键去重。收单事务不扣预算，不能把未知归属自动指向任意账户。
- 单方出资兼容旧请求的 `reservation_id`。只有当前主体也有对应归属权限，且资金线、金额、单位和证据校验通过，才可在收单后执行一次完整归属。归属失败时已核实事实仍待分配，保留失败审计。重放收单不修改既有归属。
- 退款以**新**供应商账单行键提交负 `actual_amount`，`correction_of_bill_line` 指向同一供应商账户的原收费行键。即使原单尚未到达，也可先记入待核实队列。重复原单键、虚构凭据或矛盾金额进入核实。零金额只允许作为具备独立证据的普通账单，由一条零金额分摊承载；不得据此擅自释放未决风险。
- 成功响应沿用 `CommandResult`。`result_ref` 为事实 UUID 字符串，可直接作为后续 `fact_id`；`status` 为 `PENDING_REVIEW` 或 `APPLIED`。当前事实读取权限限制所有响应的披露。`final` 是核实提示，只有独立确认相关账单完整后才可释放剩余占用。

## 二、归属与多方分摊

`POST /v1/usage:allocate` 接收 `fact_id` 与明确的 `allocations`，仅允许有权财务主体或经授权的出资规则执行。锁定公司守卫，按既定顺序锁账户、资金线、预留和事实，重读待处理状态与审批。正向分摊每行提供 `reservation_id` 和非负 `amount`。服务核对各资金线的出资约定、单位、相关任务和授权，去掉输入顺序影响，拒绝重复预留；拆分尾差使用已批准的稳定规则。同一账单的每条非零分摊与原单同号，全部行之和必须等于已核实账单金额。覆盖额及超额由服务依据预留与资金线独立计算，不信任客户端填报。

单事务写入一张账单头和全部预算分摊、更新相关账户及资金线、将事实改为 `APPLIED`、登记 `applied_ref` 指向费用总账 ID，并写命令回执、审计及 Outbox。任何一行失败则整批回滚，原待分配事实继续可见。公司真实费用从账单头汇总；项目、账户、预留分摊从明细汇总。金额统计禁止同时累加两层。`usage.settled` 每张账单仅产生一次，并引用可审计的分摊明细。

相同命令键、相同归属方案重放返回既有结果；新命令键提交同一事实与等价方案也返回原引用。已归属事实若收到不同方案，拒绝并保存冲突审计。等价性对正向方案按预留和金额、对退款方案按原分摊及金额排序比较，忽略行序和传输元数据。

## 三、退款与并发

负金额事实要求独立核实凭证及冲正权限。归属请求的每行填写原 `original_allocation_id` 和负 `amount`；服务由原分摊推导预留、资金线及单位。原分摊必须属于被更正的已入账正向原单。财务归属响应的 `result_ref` 指向事实；授权财务方按费用总账的明细引用取得原分摊 ID。结果和明细查询端点仍属既有 M0 查询契约工作。

若凭证明确区分覆盖额与超额，按经核实的原分量逆转；若凭证只明确该分摊的退款总额，本候选采用先退该行未冲正超额、再退未冲正覆盖额。多条原分摊之间不自动借用余额。对每行原记录在同事务原子占用两种可退余额，保证两项累计退款均不超过原分量且全单合计等于退款金额。遇到并发竞争或超限，回滚本次所有占用及财务变化，已核实退款事实留待人工核查。独立解除预算冻结遵循预算契约。

数据库的账单头、明细业务字段使用仅追加的受控写入；原分摊的两个已退款计数仅由退款触发器维护。M1 服务角色权限须禁止绕过命令服务直接增删改；约束不能替代财务授权或账本投影更新。原事实、报表、收单与归属结果的关联始终保留。

## 验收 G07 / G13

1. 收到 100，先不归属，再分给 A 60 和 B 40。核对总账只有 100、两个预留各自结算；合计 99 或一行单位不匹配时无部分入账。
2. 同一账单先无预留、后取得预留，重复收单和归属后仍只有一个事实和一张账单。已入账后改为 50/50 返回冲突。
3. 对 A 的 60 申请两笔各 40 的独立退款，只有一笔可归属；另一笔留待处理。重复已成功的退款不产生新费用或退款计数。对 B 的余额不受影响。
4. 退款先于原单、不同公司或币种、零金额、更换提供商账户和同键异参分别验证。暂不能匹配的合法凭证保持待核实；禁止错误关联或无证入账。

## 账实一致性与提交边界

可信适配器独立核实凭证后，将规范化费用字段写入 `provider_fact_inbox.payload`。`amount` 是 bigint 范围内的带符号 JSON 整数，`unit` 是非空字符串。负数还必须含 `correction_of_bill_line`，其值为同一供应商账户的另一条收费行键；非负数须省略这个键。规范化时把整数以十进制整数形式写入。未收到原单的退款可先保留在待分配清单。证据、摘要、事实身份和规范化内容在首次落库后固定；供应商更正使用新的凭证。

候选 DDL 从上述内容派生只读的 `verified_amount`、`verified_unit` 和 `verified_original_key`。登记账单头时逐项核对金额、单位，并把退款关联的正向原单解析为供应商行键后核对。提交后禁止改写或删除账单头。供应商账户、公司及事实键的校验继续由原有复合外键承担。

对 `usage` 事实，`PENDING_REVIEW` 对应零张账单；`APPLIED` 对应且仅对应一张同公司、同事实的账单，`applied_ref` 必须是该账单 ID。反向约束要求每张账单的事实也回指自身。双向外键均在事务提交时检查，可以先登记账单或先登记应用指针，事实须已存在。账单、分摊、预算投影、指针与 Outbox 仍须同事务提交。查询与报表只读取已提交状态。`external_effect` 的引用继续依照原核实协议处理。

既有数据库迁移时，先逐笔比对原凭证、账单内容、原单引用及双向关系。缺证、错额、指向其他账单或一侧缺失的历史记录列入异常清单，经财务核实后修复；不得仅凭当前账单反填来源证据。再启用约束，保留校验结果及更正轨迹。

## 重复插入与退款计数

行级 `AFTER INSERT` 触发器只对实际新增的分摊行消费可退余额。余额检查与两项计数更新仍为原分摊上的一次条件更新，超额时回滚新行及同事务其他变化。命令层继续按事实身份和规范化分摊方案判定等价性，冲突跳过的行不得被当作不同方案成功入账。已有实例升级时，应将原分摊累计值与实际已入账冲正明细按两种分量分别核对；差异需财务核实后再恢复相关退款。

---

<!-- SYSTEM_REVIEW.md -->

# OPC OS 全书逻辑与完整性审查

**对象：** 在退款与风险预留修订版基础上审查本包现行设计。范围包括总纲、M01–M34、架构决策、核心状态和数据、工程协议、需求/验收追溯与分阶段路线。原始资料用于还原意图，历史审查与局部测试不视为当前系统运行证据。本文是设计评审与候选修订，不是创始人签署的架构冻结或上线批准。

## 从一项业务工作读懂全书

假设创始人希望收到合规、可核验的中文资讯草稿，并降低第二批同质量内容需要的人工分钟。创始人确定成功条件、可用来源、可接受成本和停机边界；Executive 组织工作，Media 对交付负责。模型可以提问和给出方案，不能决定自己有权抓取什么、花多少钱，或者稿件是否通过。

| 环节 | 谁负责，交给下一环什么 | 哪些情况不能冒充成功 |
|---|---|---|
| 治理、自举和目标（M01–04、27、30、33） | 无模型也能建立公司、创始人、停止和账本。由业务负责人把 Goal/Plan 版本、样本、交付和验收契约交给任务引擎。 | Founder 缺席不等于同意；合法的暂停、改目标和移交责任是不同命令。 |
| 分派和编制（M03–09、33） | 先查组织内能力；跨部门走有权共同上级，记录 `return_to`。已有程序优先复用，有专业能力缺口才由 HR 提 Blueprint，经 Compiler 和独立评测试用。Scheduler 为具体 Step 选择合格配置，内核原子发租约。 | 新岗位不是新授权；高分不能越权；可选服务缺失不能把全任务卡死。 |
| 认知、执行与知识（M10–19、23、24、28、29） | Context 用授权来源构造最小输入；Hybrid RAG 找证据，Execution RAG 给策略建议。MCP/Adapter 运行真实程序，Action 区分本地派发资格与远端事实，Artifact 固定交付版本、来源和权利。 | 历史成功不能证明现在可执行；上传成功不等于来源仍有效；回执丢失不等于远端失败。 |
| 独立验收与返回（M04、19、25–29） | 有权验收者依据原目标、当前版本和原始证据核验草稿，经组织返回链交回请求方。创始人能查阻塞、结果和未决事项。回放固定历史输入，禁止真实副作用。 | Run 成功、工具输出或 Agent 自报均不能直接完成根 Task。 |
| 研发和第二批复用（M18–20、25、31、32、34） | 业务记录重复劳动并发 REQUEST；目录无合格能力才批准隔离研发。独立 QA 验证，独立发布者灰度。用下一批真实任务的合格产物向前反查 Tool 输出、Skill 版本和首批构建。 | 仅注册、仅加载、仅调用、丢弃输出后人工重写均不是合格资产复用；回退不能只改目录指针。 |
| 经营价值和纠偏（M20–22、25、27、32–34） | 用冻结进化对照区分架构收益和进化增益，分报两批的合格产出、全成本与人工分钟。真实客户承诺、结算、退款和到账属于 M4。 | M3 技术成功不等于真实营收；钱、权限和审计是约束，不是这个程序的业务目的。 |

## 对照真实失败路径所做的修订

| 可观察问题 | 本轮处理和验收入口 |
|---|---|
| 外部接口有创建、领取和产物登记，但没有把根任务准入、Run 开始与独立完成串成可核对的一次尝试。 | [单任务事务边界](engineering/TASK_ADMISSION_AND_ACCEPTANCE.md) 给出六项内部/外部操作的责任、状态、回执和失败结果。 |
| M27 曾要求 Step 写入不存在的 STALE；执行者改派可能误改最终责任；目录无服务时没有明确由谁阻塞。 | 修订 M03/M04/M27/M33 与 P1。用同一工作分别演练改目标、改派和正式移交，另测可选/必需服务、重复通知。见 [组织控制用例](engineering/ORG_CONTROL_CASES.md)。 |
| “已耗尽”最后一次批准但尚未交接，单独撤销原批准缺乏权威依据；处于 RETRY_READY 的意图遇可信成功回执没有成功边。 | 保留审批消费历史，把撤销与剩余次数区分；独立核实可终结重试就绪意图，先重读再派发。见 [派发契约](engineering/DISPATCH_ATTEMPT_PROTOCOL.md)、[机器状态机](specifications/STATE_MACHINE.yaml)。 |
| 释放时要求核对完整来源链，但登记产物时仅有权利引用。 | 将可信暂存内容及完整来源/依赖清单绑定到产物版本，撤回时可反查；测试两个来源仅撤回其一，未受影响产物仍可用。见 [产物模块](modules/19_ARTIFACTS.md)、[释放协议](specifications/DATA_RELEASE_PROTOCOL.md)。 |
| 客户端拿到结果引用或旧游标失效后，缺少继续读取和恢复的方法。 | [读取协议](engineering/READ_AND_RECOVER.md) 与 [OpenAPI](engineering/OPENAPI.yaml) 定义受权结果解析、开通订阅、一致切点的授权基线、逐笔对账分页与接续读取。请求当前状态不重发业务动作。 |
| 原 G18–G20 可在重复开发已有工具、真实调用但未用于交付、撤回后业务无法继续等场景中给出假阳性。 | 将目录命中/未命中、产物来源链、回退后新任务成功及四组隔离对照写入门禁。见 [MVP 证据链](engineering/MVP_EVIDENCE_CHAIN.md)、[工程门禁](engineering/GATE_TESTS.md)。 |
| 历史数量与实际消息/Harness 枚举、WGT 历史编号与现行语义、局部工程证据与系统验收层级容易混淆。 | 需求/验收/追溯按当前枚举核对，历史 ID 保留来源版本；未签署的跨包依赖判定留作 M0 审批输入。见 [依赖复核](engineering/DEPENDENCY_REVIEW.md)、[逐需求追溯](specifications/TRACEABILITY_MATRIX.csv)。 |
| 总览与专项契约对权重排序、事件顺序、费用实体和待分配费用的表述不一致；汇编中带目录层级的链接不能直接打开。 | 更正 [权重选择顺序](specifications/WEIGHT_POLICY.md)、[核心数据模型](specifications/CORE_DATA_MODEL.md)、[资金口径](engineering/BUDGET_ACCOUNTING_SPEC.md)；统一阅读版按原文件目录重写相对链接。 |

## M0 冻结之前谁还需要做什么

- **创始人/业务负责人**选定首个资讯主题、样本来源与许可、交付格式、验收人和无人在场时的预授权；未选定不得替用户采集、发布或作出对客承诺。
- **预算政策负责人**选定父账户承担全子树超额还是子账户独立承担。两者都有明确含义，不能替用户决定；未配置前不开启分层账户新支出。待分配费用的汇总定义不依赖这项政策。
- **工程和治理负责人**签署适用的 ADR 和工作包依赖裁决；验证真实适配器的生命周期、隔离、数据释放与停止顺序。没有已验证能力就限制功能或转人工，不虚构支持。
- **独立验收人**预登记样本、质量门槛、对照和停止条件。M1 验证单任务内核，M2 验证组织与责任，M3 运行两批真实样本和回退，M4 才评价实际客户履约与现金。文档、候选 DDL、参考模型的通过记录不能代替上述门禁。

## 后续深化修订

[返工、共享、第二批封存](engineering/REWORK_SHARING_HOLDOUT.md) 补齐根验收未过、请求根撤销、评测数据提前曝光三种失败分支；它们的运行结果不属于此前门禁通过证据。

运行中返工如何扩围、跨根共享如何避免并发首建两份服务，见 [范围变更与首次准入](engineering/SCOPE_AND_SERVICE_ADMISSION.md)。

本次修订：[ACTIVE 任务的同轮失租恢复](engineering/LEASE_RECOVERY.md)，区分根任务重新准入与 Supervisor 接替。

---

<!-- engineering/ORG_CONTROL_CASES.md -->

# G17 组织控制用例

本表细化 [G17（M2）](engineering/GATE_TESTS.md) 的跨分支请求与 HR 派生场景。全部用例待运行。采用同公司三级树，在不同分支设置请求方与服务方，固定父契约、根验收、组织版本、请求键、原 owner 和 return_to。按用例保存初始及最终权威快照、命令与业务回执、路由、Outbox/Inbox、租约代际、预留、审计及外部模拟计数。

| G17 子用例 | 操作 | 通过断言 | 关联验收 |
|---|---|---|---|
| G17-01 | 请求已有服务；再以缺少相应 grant 的 HR 身份申请派生并执行受限操作 | 完整保留 source、共同上级、服务方及 return_to；服务方 RESULT 只到 VERIFYING，请求方有权验收者核对根验收后才能完成。HR 的申请不增加权限，受限操作被拒 | AC-ORG-003、AC-SPEC-M006 |
| G17-02 | ACTIVE 父任务只有一条必需依赖；目录无匹配，根返回原因，重复投递 | 原 owner 保留；父 Task 一次 ACTIVE→BLOCKED，原请求方一次业务生效；服务子 Task、Run、租约、预留新增数均为零 | AC-ORG-003、AC-SPEC-M003 |
| G17-03 | 以相同拓扑请求可选服务；固定父契约另有可执行步骤且根验收可独立满足 | 缺项和原因可追溯，父任务保持 ACTIVE，其他步骤可继续；无服务子任务或占用，根验收条件照常检查 | AC-SPEC-M003、AC-GOAL-001 |
| G17-04 | 必需依赖未满足时在 READY 父任务上应用失败回执；另向已取消父任务重放迟到回执 | READY 保留原状态并拒绝依赖未满足的准入；CANCELLED 保持终态。两者均无虚建 Run、服务租约或预留 | AC-TASK-002、AC-SPEC-M003 |
| G17-05 | 跨组织服务运行中执行 redirect，随后投递旧 Worker 结果及已交接 Action 的远端证据 | 旧活动 Task 进入 STALE，相关运行中 Step 进入 CANCELLING；旧代业务提交被拒，新任务不继承旧批准。Reconciler 可登记已发生事实且不重发 | AC-SPEC-M004、AC-ENG-009 |
| G17-06 | 保持父契约与 owner，改派有租约的 Step；先模拟无法确认远端效果，再完成核实并安全恢复 | 待核实时无新提交资格；安全恢复并 claim 后 epoch 增大、旧代提交被拒、有效执行租约至多一份。前后 accountable_owner 相同 | AC-SCH-004、AC-SPEC-M027 |
| G17-07 | 对带未履客户承诺的任务分别模拟移交被拒、超时、成功；成功场景并发两个同版本移交并重放获胜确认 | 拒收或超时时原 owner 唯一；竞争只提交一次 owner 切换，重放返回原回执。旧责任资格失效，新 owner 可按授权查看任务，承诺和未决事实可追踪，移交本身不签发 Step 租约 | AC-SPEC-M004、AC-ENG-012 |

G17/FT-12 跨根情况另见 [S1 共享执行验收](engineering/REWORK_SHARING_HOLDOUT.md)：一个请求根撤销不产生新的服务根授权，剩余消费者也不继承退出方的许可或资金。

S2 的首次并发创建由 [共享服务双层身份](engineering/SCOPE_AND_SERVICE_ADMISSION.md) 细化：相容的不同根请求产生一个工作实例、两条订阅；不相容请求不合并。

---

<!-- engineering/TASK_ADMISSION_AND_ACCEPTANCE.md -->

# 单任务怎样开始，谁能宣布它完成

M1 把下列操作放在模块化单体的受控应用服务内。公开 HTTP 端点只是接口的一部分；不需要让 Worker 持数据库凭证，也不因缺少某个 REST 端点而允许模块直接改别人的表。

| 操作与主体 | 输入及前置 | 同事务结果、失败与重放 |
|---|---|---|
| `task.create`，有权任务发起人 | 当前公司、唯一 task_id、owner、固定 Goal/Plan/TaskContract 引用、期限、幂等键 | 创建 DRAFT，不以客户端填写的目标、额度或权限自授权。已有同命令同内容返回原结果，异参拒绝。 |
| `task.ready`，Task Engine | 解析三个固定引用；验证输入、验收人及其独立性、预算来源、权限、禁止项、截止、依赖和退出条件 | DRAFT→READY，与事件原子提交。契约不齐仍 DRAFT；根目标版本变更按失效协议处理。创建命令若同步执行本检查，必须保留两个逻辑转换及其证据。 |
| `run.admit`，Scheduler 与 Task Engine | READY Task 的当前版本、组织内授权身份与固定 Manifest；首轮按契约、本次返工按已授权范围生成本轮 Step 和无环依赖，校验冻结 profile 及数据许可 | 在公司守卫域内保证一次顺序尝试，登记唯一 `(task_id,attempt_no)`、Run CREATED→ADMITTED、Task READY→ACTIVE。Step 的 READY 尚不保证能领取，claim 必须再次检查依赖、当前许可、预算。回滚不得留下孤立 Run、Step 或占用。 |
| `run.recover_lost`，认证 Supervisor | ACTIVE Task、同轮、旧 Run 已隔离，Step 的失租身份和可信核实证据 | 一个旧 Run 只建立一个继任 Run；每个可恢复的旧租约单独记录决定。原 Task 与逻辑 Step 保留，不开返工轮，不直接签发租约。见 [恢复事务](engineering/LEASE_RECOVERY.md)。 |
| `step.claim`，认证 Worker | 指定 Step、Run、当前 profile、资源需求；从服务端核对 Worker、Run/Step 与租约均属同一任务和轮次，失租接替须匹配该 Step 的最新恢复决定 | 一次事务登记 lease、预算和资源；失败无残留；执行时复查代际。等待、停止、恢复与重试按权威状态机执行。 |
| `task.submit_result`，有权提交者 | 固定任务与目标版本、当前交付物及来源清单、证据、未决事项；当前提交资格 | 保存提交记录，满足进入条件时 ACTIVE→VERIFYING，向指定验收者发事件。重复提交同版本不重复验收。业务结果不直接写 COMPLETED；过时的业务结果只能归档。 |
| `task.accept_result`，指定的独立验收者 | 当前 Task/Goal/Plan 版本，原始验收条件、产物 hash、证据、验证结论及授权 | 守卫内复读当前授权、根目标、依赖和必需外部效果，原子保存不可变 acceptance_ref、VERIFYING→COMPLETED、Outbox 和组织返回收据。验收不合格时，由指定验收者签署拒绝，Task Engine 按 [R1 返工轮次](engineering/REWORK_SHARING_HOLDOUT.md) 原子记录退回与新轮、VERIFYING→READY；同轮只创建需重做的新 Step，不重开旧 Step；无返工资格时终止，证据不全不完成；并发取消/改目标先提交时拒绝旧结果。 |

Run 结束只说明一次尝试已退出，不能替代任务验收。批次一的业务根任务可以验收一份草稿；其后研发提案用显式引用关联，不追溯改写已完成的业务目标。第二批另建有独立输入、权利、预算和验收的根任务，沿首批固定能力引用验证复用。组织请求者能验收服务子任务，但不能替代另一个业务根任务的有权验收者。

## M1 验收序列

从无模型自举开始，用已预登记的本地确定性步骤运行一项授权任务。保存 `task_id → run_id → step_id/epoch → artifact_version → result submission → acceptance_ref`，逐一核对 owner、版本及事件。负例：缺契约不 READY、跨任务 claim 不占资、Run 单独成功不使 Task 完成、执行者自审拒绝、批准已撤销的验收者不得签字、已取消任务不能因晚到 RESULT 复活。该序列是 M1 工程验收候选；通过不代表真实 MCP/Codex 或 M3 复用已验证。

原轮执行中请求扩大范围按 [R2](engineering/SCOPE_AND_SERVICE_ADMISSION.md) 的 WAITING_APPROVAL 守卫，不伪造第二份根验收拒绝。准入、领取与交接分别重读当前有效的同轮范围和资格。

---

<!-- engineering/READ_AND_RECOVER.md -->

# 从创始人控制台读取结果与恢复订阅

这是 M1 的最小读取协议，不赋予执行、重新派发或补偿权限。控制台、组织收件者、审核服务和恢复消费者遵守同一租户、当前 Grant、数据目的和来源释放门禁。不能把猜到一个引用或保存了旧游标当作授权。

## 查回既有命令结果

`GET /v1/results/{result_ref}` 返回当前主体可看的版本、状态和带类型的证据/资源引用；客户端按原样使用服务器提供的不透明引用（路径段须编码）。引用由服务解析，无公开存储地址。Execute/Commit 的受理状态不冒充远端结果。费用 `result_ref` 仍为原费用事实 UUID；有相应财务读取权限时列出 `usage_entry`、`usage_allocation` 等对象引用，原分摊 UUID 可用于退款。无权与不存在均返回同样的不可见响应，不泄露记录是否存在；临时无法核实权限或来源时不返回受影响内容。只读重试不重发原命令、不增加批准消费，不授下一步资格。

## 首次订阅和断线恢复

1. `POST /v1/event-subscriptions` 根据认证主体和已授权 `scope_ref`、用途、过滤器、消费类别（投影/逐笔事实）建立授权流。携稳定幂等键；同主体同键不同参数拒绝。恢复时携旧 `stream_id` 和最后持久化的事实检查点引用；只在服务端验证并映射到该主体可见域。服务登记只读订阅，不得创建业务 Action。返回新 `stream_id`、不可变 `baseline_ref` 和用于该基线之后事件的 `cursor`。同一基线的快照、水位和游标须对应同一个一致切点，不能先拍快照再漏掉期间事件。
2. `GET /v1/event-baselines/{baseline_ref}` 先读授权快照、未决项和账本明细页。使用仅绑定该基线和授权代际的 `page_cursor`。事实消费者从其已证明的事实检查点至本基线水位逐条去重处理；首次启动明确注册起点，没有授权起点或保留期证据不足时不得假定旧事实均处理过。事实页和未决项全部读取并持久化后，在本地一次事务保存基线引用、确认水位、已处理事实和接续游标；投影消费者可直接采用经核对的授权快照。空页不代表历史完整，须检查显式 `complete`，且本地分页无缺口。对账未完成不能启用接续游标。
3. `GET /v1/events` 从接续游标按流序读取；权限或保留范围变化时，旧事件游标和旧基线页均显式返回 `409 rebase_required`。恢复期间再次撤权，停止读取旧页、不发布部分投影，重新以当前权限开基线。已无授权时返回不可见响应，交有权核实者处理未决事项，不借用其他主体的游标。服务提供的所有游标不包含不可见原始序号。

**验收（G12）**：首次开流、读完基线前产生新事件、旧游标断链、对账分页中途崩溃、授权在下一页前撤回。恢复后每条授权事实只应用一次，未决项可回查，后到事件不丢，已撤权数据不输出，过程中新增外部业务效果为零。

---

<!-- engineering/MVP_EVIDENCE_CHAIN.md -->

# MVP 纵向验收场景与证据关联

状态：拟议验收规程，运行验收未执行。以下各步的预期结果供独立验收者判定；实际记录由运行产生。

准备两批许可明确且内容不同的真实资讯，保留样本、来源、许可及内容 hash。以去重为重复步骤，冻结根 TaskContract、草稿交付格式、来源引用、质量 rubric、预算、停止条件与独立验收人。第二批输入与重复来源组标签由独立验收方分域封存，按 [H1 解封与污染规则](engineering/REWORK_SHARING_HOLDOUT.md) 运行：研发冻结前不可见，冻结后执行者只获输入，固定输出后才评分。各次尝试均保留任务、Run、Action、Artifact 版本及关联记录。

## G18　目录决策与隔离研发

1. 在目录中提供权限、输入输出、版本兼容和质量证据都满足任务的去重能力。提交需求，读取查询条件、候选版本、选择理由与实际执行记录。预期绑定命中版本并完成该步骤，研发派发数为零。
2. 在独立夹具中仅提供不兼容候选。记录排除理由和查询时的目录版本。先拒绝研发授权，核对没有 Codex Run；再通过共同上级路由，批准绑定范围和预算的研发提案，核对批准先于隔离运行句柄。
3. 保存基线 commit、依赖、差异、构建 hash、洁净环境独立测试及发布批准。尝试写生产或修改验收器应被阻断。将首批获准构建 hash 与目录中的 Tool 版本、Schema、Skill 版本及其依赖逐项对上，供第二批反查。

## G19　从第二批交付反查实际复用

1. 对第二批样本执行同一任务。独立验收者按冻结 rubric 和原始来源完成根验收，记录根任务、判定和所验草稿的精确版本/hash。
2. 从该草稿的一条实际来源引用出发，定位生成草稿时消费的去重结果 Artifact/hash，核对结果中的保留项、合并项与原始来源。沿该输入引用反查产生结果的真实 MCP 请求和回执、运行时 Tool 身份与构建 hash，再从消费步骤查实际加载的 Skill 版本与依赖。核对二者均对应 G18 首批批准记录。只提供目录声明、模拟回执或时间相邻的日志均不足以连通该链。
3. 另起一次运行，真实调用同一 Tool 并加载 Skill，随后丢弃返回结果，用原流程独立生成合格草稿。即使根质量验收通过、调用有账单且两条路径的输出内容相同，仍须依据消费步骤的实际输入和生成记录判本次复用失败。保留此次尝试和费用。

## G19 / FT-16　撤回与恢复交付

1. 在受限灰度中放入会错误合并不同来源的坏版本，保留已使用该版本的在途任务和产物。触发质量告警并撤回，记录撤回生效序列、版本及依赖查找结果。
2. 生效后派发同类新任务。存在已验证可用版本时绑定该版本；另设无可用旧版本的夹具，切回原流程。两次均核对实际路径、未采用坏版本、完成的新草稿及根验收记录。仅切换配置或列出影响清单不足以通过。
3. 对照撤回时的运行快照逐项核销：未执行步骤经显式迁移和重新准入，或停止后创建替代 Run；不静默更换在途 Run 的固定依赖；已消费坏输出的草稿隔离并重做或独立重验；已交接且状态未知的外部动作先查询或转人工，禁止盲重发。记录每项的责任人、处置状态、替代产物或未决凭据，核对受影响交付物均有去向。

## G20　四臂实验与经济判定

| 实验臂 | 配置及验收者应核对的边界 |
|---|---|
| A | 单 Agent + MCP，仅使用预登记基线能力。 |
| B | 固定多 Agent，锁定角色与协作流程，使用预登记基线能力。 |
| C | 可进化 OPC，以目录决策、授权研发和独立晋升形成可供本臂复用的新资产。 |
| 冻结 C | 从与 C 相同的 OPC 配置和资产快照启动，锁定版本，关闭学习、研发晋升与新增资产采用。 |

1. 运行前登记任务配对/交错顺序、批次与冷/热期边界、可共享的只读输入和基线工具、权限、质量非劣界、收益门槛、人工计价和摊销窗口。各臂独立资产命名空间、缓存、学习数据和预算账户，采用同一预算口径。用 C 新资产的标识查询其他臂，均不得加载；预算流水不得跨臂借用。
2. 冷期计入搜索、研发、试错、独立评测与注册，热期计入执行、维护、回退和人工。按臂、按期及整个窗口报告尝试数、根验收合格数、失败/未知数、质量、延迟、人工分钟与全成本；全窗口合并时避免重复计研发摊销。注入一次失败并另设零合格窗口，失败进入尝试分母及费用，UNKNOWN 不计成功；零合格时列损失，单位合格成本记不可计算。
3. 将每臂账单按单位与原单核对：同单位已知费用＝已归属净额＋已核实待分配净额。无法确定归属的已知费用保留待分配；披露其对比较的影响，若足以改变判定则收益待定。人工分钟单列，按登记费率计入全成本时仅计一次。
4. 核对预登记的质量和安全门后，在等量合格交付口径下计算基线全成本减 C 全成本，分别给出相对 A、B 和冻结 C 的差额及区间，单列热期节省和含冷期投入的窗口净收益。无法对齐合格产出或未达门槛时记录相应判定。M3 结果用于判断复用和净节省；M4 收入另查真实交易、结算、退款与到账凭据。

---

<!-- engineering/REWORK_SHARING_HOLDOUT.md -->

# 根验收退回、共享执行与第二批封存

以下是受控应用服务的候选契约。沿用既有权限、状态和来源释放门禁，不授予额外业务权限。三个场景分别对应 M1、M2、M3；本文件列出的系统用例尚待运行。

## R1　根验收退回不是失租重试

根任务处于 VERIFYING 时，指定的独立验收者可以对固定提交版本出具退回决定。记录 `rejection_ref`、原提交及产物 hash、目标/计划/验收版本、不合格原因、需返工的逻辑步骤和可复用输入引用。由 Task Engine 在公司守卫事务内校验当前版本、剩余预算、剩余返工次数及截止；终态、已改目标或失去资格时不得开轮。允许返工时原子写入不可变 `task_rework_round`、占用一次返工次数、Task VERIFYING→READY、审计和 Outbox。按同一任务与同一提交版本去重：同义重放返回原轮，异参冲突拒绝，不能重复消耗次数。若不再具备返工资格，则按终止规则记录失败或取消；缺少证据不等于验收失败。

轮次从 1 开始，原始工作是第 0 轮。新 Run 按原有 `attempt_no` 单独编号；轮次与执行尝试是两个维度，一个返工轮可以经历多个恢复尝试。`run.admit` 对本轮只创建所列返工步骤：以 `(company,task,round_no,logical_key)` 唯一标识，生成新 Step ID，关联同一任务内被修正的旧 Step ID。旧 Step/Run/验收记录不修改。失租恢复则继续领取同一轮、同一 Step，递增 epoch，不另开返工轮。Run 只可领取与该次准入轮次一致的 Step；相同 run.admit 或旧轮的迟到回报不能覆盖现轮。

已合格的旧输入通过固定产物引用复用，不以再次执行原 Step 伪造新来源。重新检查当前许可、内容 hash 和来源有效性。旧输入失效时先隔离旧资格，按 [R2](engineering/SCOPE_AND_SERVICE_ADMISSION.md) 同轮追加审批范围版本，或走计划修订/停止；不得默认重发原 Action。预算、期限与总尝试上限不重置。最终验收只针对本轮提交的精确版本，仍回看原根目标。

**R1 验收：** 首轮采集、去重、撰稿均成功，但根验收发现草稿遗漏已有来源。退回只重写草稿；重复投递退回和重新准入后，只有一个返工轮、一个新的撰稿 Step、没有新的采集/去重调用。保留首轮拒绝与第二轮通过两个独立记录；注入旧轮结果不改变第二轮判定。另测额度耗尽与来源撤回，不得借返工跳过检查。

## S1　共享的是工作、交付物还是服务

| 类型 | 执行权威 | 一个请求者退出后 |
|---|---|---|
| 同根在途共享 | 同一有效根契约；任务本身有明确 owner，且输入、目的、授权和版本兼容 | 原子取消该订阅，阻断对它的新返回。其他订阅可继续，但每次派发仍复查根、授权与出资；整个根失效则全部停止新业务。 |
| 跨根复用已验收产物（默认） | 各根独立；新根按当下用途通过 DataReleaseGate 取得固定版本 | 源任务的退出不把源权限转给新根；权利撤回时仍阻断读取。不得因存在缓存或同样的文字指令而合并在途 Run。 |
| 跨根订阅在途服务（显式启用） | 服务有独立根任务、Goal/Plan、owner、停止条件、当前 Grant 和获准资金来源，不挂靠第一位请求者。每个请求方通过请求/订阅关联，保留本根责任人、验收、返回地址和版本 | 取消方的根不能撤销服务根，也不得继续收到新结果。服务根可继续的前提是至少一个有效订阅、合法数据目的和足够的已批准资金；不满足则阻塞/停止，并通知仍有效的订阅者。不得把退出方批准、输入权利或预算平移给剩余方。 |

先按 [S2](engineering/SCOPE_AND_SERVICE_ADMISSION.md) 在公司守卫内按规范化工作键匹配或创建一个可加入的独立服务根，再以 `(company_id,requesting_task_id,request_key)` 对请求收据去重；服务根是回执中固定的结果，不参与请求身份，显式记录请求根版本、返回授权范围、出资引用、有效/取消状态与版本。在公司守卫内串行化撤订、最后消费者退出和新准入；提交返回时再核对当前订阅和来源。已交接的外部效果与不确定费用照常核实，已发生费用按已批准归属，不因退出抹掉。若未配置独立服务授权，跨根在途请求必须拒绝合并或分别执行；无须为 M1 引入常驻服务。

**S1 验收：** Media 和 Product 在各自根任务请求同一去重工作。默认模式不合并在途执行；显式服务模式经授权只启动一次。撤销 Media 根后，Media 新返回为零；Product 在服务根、来源与资金仍有效时收到输出并独立验收。分别注入“唯一资金来自已退出方”“共同输入许可撤回”“最后一位消费者退出”“重复取消与迟到回执”：不能自动转移费用、泄露内容或重复执行。

## H1　正式第二批的输入与答案分开封存

独立验收方在 M0/M3 预登记任务类别、采样框、配对规则和评价标准；收集第一批开发数据和一份不重叠的第二批留出集，检查重复记录、近重复和可反推出答案的索引。第二批原文/来源 ID 与标签、重复组和预期结果分别存放。封存清单记录版本、权利、摘要、保管人和访问策略；摘要与可识别样本的元数据也不得泄漏给研发。无法排除重叠或证据不足时，标为调试，不出具正式泛化结论。

1. **冻结前：** 开发者、Codex、候选工具/Skill、研发 RAG、日志、缓存和调参者只能看到任务说明、格式、公开 rubric 及第一批数据。验收方拥有封存权限但不能同时开发候选。以技术隔离与审计验证，不以口头承诺代替。
2. **解封输入前：** 记录 Tool 构建 hash、Skill/模型/Profile/依赖版本、冻结 C 基线、评测器与 rubric 版本、预算和停止规则。各臂按预登记时点获得相同版本的**输入**，仅执行任务所需；标签和预期重复组始终只对独立验收域可见。执行域不能回写研发知识库或借第二批反馈修改候选后在同批次申报正式成绩。
3. **判分与污染：** 先锁定各臂提交的不可变输出，再由验收者对照隐藏标签评分，关联输入清单、冻结资产、输出版本和访问审计。提前曝光原文或答案、边评边改、通过索引/日志/派生产物间接读取、无法证明隔离时，保留原尝试和成本，标为调试/受污染，排除正式比较且说明原因。重新冻结后使用独立选取的未曝光批次重跑所有受影响的配对实验臂；不得只替换不利样本或将既有成绩改记为正式结果。

**H1 验收：** 冻结前的研发身份读不到第二批原文或答案；冻结后执行者可读输入不可读标签，验收者在输出固定后才评分；故意把重复组写入研发检索索引时必须阻止正式计分。第二批素材即使公开可得，也只能声称检验了本次受控研发/评测流程，不声称已证明模型预训练从未接触这些素材。

---

<!-- engineering/SCOPE_AND_SERVICE_ADMISSION.md -->

# 返工中扩围和共享服务首次创建

本契约细化 R1 和 S1；均为受控应用服务命令，不新增 Worker 的数据库权限或对外操作权。M1 适用返工变更；跨根共享是 M2 显式启用的能力，默认关闭。

## R2：保留原轮，以追加决定变更范围

**例：** 原退回只要求重写草稿，撰稿中发现输入来源被撤回。发现者可以提案，不得直接重新采集。立即阻断旧输入的读取和转发、隔离受影响产物、撤销受影响 Step 的提交资格。已交接操作按 UNKNOWN／核实协议处理，不依赖停机通知到达。目标或验收未变且需返工扩围时，活动 Task 按 `ACTIVE → WAITING_APPROVAL` 挂起；未重新准入前，不再签发该任务的新执行资格。旧 Run 在再次准入前须安全退出或被 fencing 隔离，保留已发生费用与效果。

**授权者：** 由原 TaskContract 的 owner 提案或转交。决定者须持有当前返工范围变更权限，能覆盖新增步骤、用途、数据和所需资源；验收权本身不授予此权限。需要独立审批时按现行职责分离政策办理。仅允许在**原目标、计划、允许来源范围、硬限制和验收标准不变**时使用同轮变更，例如改从原白名单内另一有效来源采集。超出白名单、改变目标或验收、需要新业务授权时走 PlanRevision 和新任务/契约；不能以扩围替代政策批准或外部 Action 审批。

**一次事务：** 锁公司守卫，按命令键重放规则先返回已提交结果，再检查 Task 版本和等待状态、当前轮、上一批准范围版本、授权者、来源、剩余预算、截止、变更上限与未决效果。轮内初始批准范围记为版本 0。批准后追加不可修改的 `task_rework_scope_change`：轮号、前序和新范围版本、申请键和请求摘要、完整新范围引用、决定者、决定证据与理由。范围引用指向不可变快照（固化受影响步骤、来源/参数和旧产物处置）。同时更新 Task 版本、审计和 Outbox，`WAITING_APPROVAL → READY`。仍在原轮，不篡改初次退回、不重置尝试和预算。相同键同参数返回原记录；同键异参拒绝；两个不同提案基于同一版本最多一个获准，另一个必须重新核对。拒绝/超时记录独立决定及原因，不能晋级 READY，按现有失败、取消或重新规划路径退出。原契约未授权扩围或未设上限时默认不允许同轮扩围。

**如何继续撰稿：** 新 Run 准入时读取最新范围；此前未在本轮创建、且有上一轮对应步骤的新增工作（如重新采集）可建新 Step。已存在的本轮撰稿 Step 不重复插入：尚未执行者在依赖满足后领取；已失租且可安全恢复者按 `LOST → READY_TO_RESUME/RETRY_READY` 重新领取，epoch 增大，使用经重新授权的输入和新检查点。对已消费撤回数据的检查点不得恢复其内容，只可从安全边界重新执行。若已有同名终态 Step 须修改、逻辑步骤从未存在，或无法按现有合法状态恢复，则**不强行同轮扩围**，走计划修订/替代任务或终止。不得重开终态、复用旧批准或重发已交接的 Action。

## S2：先匹配一份服务工作，再登记各自订阅

**工作身份由服务端计算，与请求身份分离。** 在同一租户中，对经过校验的结构化清单作规范化序列化再求 SHA-256：清单固定格式版本、服务与构建版本、不可变输入/来源版本及权利代际、规范化参数、目标与验收/SLA 口径、有效窗口、数据目的/地域/接收限制，以及获准共享的执行权和资金政策等价类。按字段类型编码；有序列表保序，只有契约声明为集合的字段可去重排序。不用自然语言相似度、原始请求键或首个部门 ID 充当工作身份。只有受信政策能判两个请求属于同一共享等价类；无法证明兼容时分别执行或拒绝。即使命中摘要，仍逐项比对清单并复查双方当前权限、来源及独立服务资金；碰撞或不一致不加入、不披露其他业务的存在。

**请求身份**是 `(company_id, requesting_task_id, request_key)`，先于服务选择去重。持久化规范化请求摘要、选定服务根、返回权限与订阅状态；同键异参拒绝，同键同义重放返回原收据，服务换代或订阅取消后也不自动重新加入。重新订阅须有新意图和资格。

**匹配或创建事务：** 按公司守卫行串行（READ COMMITTED，取锁后重读）；先核请求回执，再按工作键查 `JOINABLE` 记录。命中时核验完整清单、当前资格以及任务可接纳状态，仅新增订阅。未命中时在同一事务建立独立服务根、登记共享工作与首份订阅、写一次启动意图及 Outbox；任一失败全部回滚，不留下孤根或提前调用外部服务。数据库以 `(company_id,work_hash)` 的部分唯一索引保证最多一个可加入实例。启动消费者按服务根和启动意图去重，真正派发仍受 Action 守卫约束，不能把数据库唯一性当作外部 exactly-once。

**退出与换代：** 工作完成、过期、撤回、失去独立授权或最后消费者退出时，在同一守卫下改为 `SEALED`，禁止新增订阅。保留回执和在途清单，不重开旧记录。成功的历史产物优先走已验收资产复用。再次创建相同工作之前，检查旧实例的未决效果与账单：不能证明可安全重启或不会重复产生效果时先核实，不因索引槽位已释放就开新代。不同目的或授权不兼容的请求即使字节输入相同，也不得共享在途 Run。

## 运行门禁（待执行）

- **R2/G08：** 只获撰稿批准时触发来源撤回。未批准前新增采集数为零；允许范围内的替代来源获批后原轮仅新增一次范围版本，旧租约拒绝提交；重放不再批准或派发。更换为未经许可的来源、修改根验收、存在不可安全恢复的终态步骤时走替代任务或停止。拒绝、超时和并发批准均须有可追溯结果。
- **S2/G17：** 两个请求根同步首次请求。兼容时得到一个独立服务根、一个启动意图、两个订阅；两个请求各自重放后数量不变。目的、权利代际或服务版本不同则不可加入同一工作。创建事务故意回滚后另一请求可创建，没有孤根。最后撤订与新申请竞争时，旧实例绝不复活，无法安全重启时转核实。

---

<!-- engineering/LEASE_RECOVERY.md -->

# M1：活动任务的同轮失租恢复

`run.admit` 仅用于 READY 任务进入 ACTIVE。`run.recover_lost` 是 Supervisor 的独立内部命令，仅在 Task 仍 ACTIVE、目标/计划及当前执行轮没有改变时接替已经 LOST 的 Run。它不创建任务、返工轮或新逻辑 Step，不把 Task 暂时改回 READY，也不授权新的外部动作。`attempt_no` 增加，`round_no` 保持不变；第 0 轮和返工轮均适用。

## 一、确认失租，先隔离旧资格

心跳延迟只是线索。获取公司守卫后，使用数据库时钟核对原租约的 Step、Run、epoch、到期时间、撤销及 Task/Run/Step 当前版本。有效续租先提交则放弃误报；确认失租后撤销旧租约和普通结果提交资格，保存失租及未决动作清单、审计和 Outbox。M1 采用顺序 Run 接替：若决定替换整次 Run，必须先隔离该 Run 的**所有**业务租约，逐项盘点其他并行 Step、外部作业与费用。在途效果未知不等于作业已取消，不释放其风险占用。保留已完成步骤和产物，旧 Run 进入 LOST 终态，不复活。

受影响的活动 Step 按原机器状态边进入 LOST；等待、核验、已终止等状态不能强行改写为 LOST。只有能按既有状态机安全处理整个 Run 的在途工作时才自动接替；否则阻断新业务执行，由独立核实者或负责人处置。租约一旦失效，旧 Worker 不得再心跳续租、登记新派发、完成步骤或提交普通业务结果；可信晚到回执/账单仍走独立事实通道。

## 二、同一事务决定唯一继任者

输入：认证 Supervisor、公司、task/round、旧 Run、旧 lease 和其 epoch、Step、预期版本、命令键、独立核实证据，及 `resume`（已验证的检查点）或 `retry`（已证明的安全重新执行）。相同命令键异参拒绝。不同 Supervisor/命令键报告同一失租时，以旧 Run 和具体失租事件为业务去重依据，不以调用者、当前时间或新 UUID 判断是否已处理。

1. 锁公司守卫，先验证当前主体和读权限；重放已提交的等价决定返回既有继任者/回执，不重复计次或发事件。已有决定并不恢复已被停止、再次失租或失权的 Run；不同证据或恢复方案冲突须重新核实，不能另建并行分支。
2. 未有决定时，重读当前 Task、原轮/范围版本、公司停止/恢复代际、Run/Step/lease、授权和依赖。必须是同一活动任务与当前轮、旧 Run 已 LOST 且全部租约已隔离，Step LOST、旧 epoch 匹配。复核受影响的意图与尝试：已确认效果仅复用可信证据；未决/冲突、未确认的外部占用、未经验证的检查点或不可判定重试边界，只在阻断相关业务安全时保持 LOST 并转核实。**不得把 UNKNOWN 当成可再发送；无法证明后续执行与它隔离时不准接替。**
3. 检查剩余尝试次数、截止时间、预算、当前 Grant 和固定 Manifest/Profile/数据权利。`resume` 必须能验证检查点 hash、版本和可见性；`retry` 必须明确安全起点。取得该旧 Run 的唯一继任记录，若尚不存在则登记一次新 Run `CREATED → ADMITTED`，继承同一 Task/轮次与固定配置，消耗一次运行尝试，不重置任何上限。为该旧租约登记不可变恢复决定，Step 按模式 `LOST → READY_TO_RESUME` 或 `LOST → RETRY_READY`。回执、审计与 Outbox 同事务写入。失败全部回滚，旧资格继续无效。
4. 同一旧 Run 有多个受影响 Step 时，它们各有自己的失租证据和核实决定，共用同一继任者，不能每个 Step 各建一个 Run；未核清的 Step 不领取。若继任者也已失租，沿其自身失租事件继续核实；不能把旧回执当作跳代授权，对无法安全映射的未接管步骤停止自动恢复。不同旧 Run 不共用一个替代 Run。

## 三、接替不等于领取

恢复事务不产生有效 Worker 租约、不重新预留旧账单、不发网。Scheduler 的正常 `step.claim` 在公司守卫内重读资格、当前轮和范围、恢复决定与可用资源；恢复路径必须匹配该 Step 最后一次失租租约所指定的继任 Run。继任身份和当前资格必须同时成立。写入活动租约时锁定目标 Run 并核对公司、任务、轮次；仅 `ADMITTED`、`RUNNING` 可直接领取。`CREATED`、`CANCELLING` 及所有终态一律拒绝，恢复决定不能覆盖当前状态。`WAITING`/`CHECKPOINTED` 不能直接领取；正常唤醒按下述原子协议办理。没有决定、旧 Run、其他同轮 Run、旧 epoch、已失权/停止等均拒绝。claim 才原子递增 Step epoch、签发唯一有效 lease、按实际增量准入预算/资源并写事件。若恢复事务后、claim 前公司停止，保留恢复审计，不能领取。业务提交和出口再次按当前 lease/Run/epoch/停止代际检查，不依赖客户端缓存。

## 验收：G05/G08、FT-02

以复杂度最低的本地撰稿任务为例：先使已领取 Step 的 Worker 断联，再让两名 Supervisor 同时申请恢复。断言 Task 始终 ACTIVE、根目标和 round 不变、只有一个继任 Run 和一个该失租事件的决定；原 Step ID 不变，正常 claim 仅有一份更高 epoch 的有效租约。重放没有新预留、消费或新启动意图。分别注入旧 Worker 迟交、旧心跳先续约、UNKNOWN 回执、检查点失效、停止/改目标、剩余预算/次数耗尽及接替事务回滚。检查拒绝或等待核实的情形没有新派发，已发生的事实不丢。对同一旧 Run 的多个 Step 和继任者再次失租另设用例，检查不分叉、不复活旧业务资格。

**唤醒和取消的事务顺序。** 正常唤醒在公司守卫下验证唤醒事件/检查点、Step 及当前许可，先以新的 lease UUID 在事务内暂记 `WAITING/CHECKPOINTED → RUNNING` 和 `resume_lease_id`，再插入该 ID 的新有效租约并完成 claim。延迟约束在提交时核对租约归属和有效性；中途失败整笔回滚。暂记状态不向其他事务授予资格。若取消先提交，随后的 claim 不得留活动租约、资源占用或 Outbox 事件。若 claim 先提交，由取消事务按既有协议隔离已发资格，并清点在途事实。不得持数据库锁进行网络调用。
