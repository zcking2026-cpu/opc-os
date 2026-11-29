# OPC OS — 自进化一人公司操作系统：总体设计书

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

> **Human-Controlled · MCP-First · Self-Evolving · Minimum Necessary Intelligence**
> 版本 v1.3.2-draft ｜ 架构候选基线 ｜ 设计、实现与运行验收严格区分

## 1. 项目愿景与成功标准
OPC OS 不是一个可自由聊天的多 Agent 群，而是一个由人类掌握主权、以真实经营驱动、能够持续创造可复用生产能力的组织操作系统。创始人设定方向、预算、安全与经营边界；组织自治处理受权事务；Agent 负责认知和专业判断；程序、MCP、Workflow 负责可确定性执行；知识与 Skill 使企业经验独立于模型积累。公司规模可扩大也可收缩，最终不是 Agent 数量最大，而是单位可验证价值成本下降、商业收入与净贡献真实增长、人工管理时间下降。

**核心用户方向**：组织递归嵌套，无法解决的问题向上、由上级下派并回原请求方；HR 按业务缺口动态派生 Agent；业务组织发现重复劳动主动请求研发程序化；研发 Agent 使用 MCP 优先控制 Codex 等真正程序（v1.3 起推迟到第二阶段：第一版先从外部接入现成 MCP，能力库和外部都找不到时才自研）；模型与 Agent 根据专业能力权重分配，复杂决策优先高能力、重复执行优先低成本或确定性程序；将全部已考虑的长期能力纳入架构，而不是第一版全部开发。其他工程细化为待评审建议。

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
OPC OS 是通用底座：创始人下达指令，公司按指令分化出组织和岗位去完成。“通用”指系统能根据运营信息自我调整并不断总结经验。第一个验证业务是自媒体运营：系统生产发布内容→收集运营数据→归纳带证据的经验→下一轮使用“已成立”的经验→效果变差则撤回并通知创始人。需要新能力时先查能力库，再由能力采购 Agent 从外部接入现成 MCP（沙盒试跑、候选登记、创始人批准）；Codex 自主研发属于第二阶段。调整权限分四级（自己改/小范围试/先问/永不），见 M20；独立性按风险分级，见 M33。

验证采用同一账号前后对比：基线期冻结自动调整，闭环期启用经验闭环，同口径记录单篇成本与创始人每周分钟数。通过须同时满足：闭环完整可追溯；创始人每周分钟数呈下降趋势。业务指标单独报告，不作为通过条件。四臂对照（A 单 Agent+MCP、B 固定多 Agent、C 可进化 OPC、冻结 C）移为 D 阶段研究项。性能目标、SLO、阈值、模型档、抽检比例均须实测，不预设成功数字。若闭环无效果，简化而非加模块。任何核心安全门失败均阻止真实业务上线。

## 10. 工程门禁与建设策略
A 现在设计/建设：身份、隔离、状态、预算、事件、动作、副作用、引用、静态加权、预置静态组织、经验闭环最小部分（M12/M14/M20 子集）、能力采购与创始人时间统计；B 现在设计后建：高级认知/经营/自动权重/其余进化；C 预留接口：跨公司共享、插件生态、复杂模拟；D 研究：因果评估、模型蒸馏、自动策略学习、多臂对照。第二阶段：HR 动态派生与 Codex 自主研发。M0 需关闭相关 P0 或明确限定不适用，生成正式核心 DDL/JSON Schema/OpenAPI、实测能力与隔离并批准 ADR。本文机器可读状态图是候选规范，不是已实现引擎。保持四平面不变；不因覆盖面增加就要求更多常驻Agent或独立服务。

## 11. 阅读导航
- 核心模块 M01–M34：见 `modules/`。
- 规范：`specifications/STATE_MACHINE.md` / `STATE_MACHINE.yaml`、`HIERARCHICAL_BUDGET.md`、`WEIGHT_POLICY.md`、`CORE_DATA_MODEL.md`、`THREAT_MODEL.md`、`COGNITIVE_CONTRACT.md` 及公共 API/事件/数据/错误/不变量。
- 需求、验收、追溯：`specifications/REQUIREMENTS_REGISTRY.md`、`ACCEPTANCE_MATRIX.md`、`TRACEABILITY_MATRIX.csv`；原 WGT 语义恢复，旧映射保留。
- 设计决策、缺口、风险及未决问题：`architecture/`；MVP、路线、测试、术语：`planning/`。
- 原始 ZIP 和之前的设计及审查记录在 `sources/`、`reviews/`，历史审查不等于本版独立审查。此版本基于用户提供的设计包与可见讨论重写，无法证明早期对话逐字无遗漏。


## 工程基线
本版保留四平面、小内核和34模块。v1.2 新增14条ENG需求，v1.3 新增7条FND需求（创始人决策），总计230。详细契约见 [工程目录](engineering/README.md)。实施权威候选采用 PostgreSQL 单一状态权威；18工作包DAG独立于模块关系；状态、外部尝试、预算和加权算法明确。M0/M1 DDL/API为候选子集，真实环境、外部接口和生产验收仍未验证；不是已批准或生产就绪基线。
