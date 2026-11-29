# 需求登记册 v1.3

原209条ID保留；v1.2 新增14条ENG需求，v1.3 新增7条FND需求（创始人决策），共230条。WGT迁移沿用v1.1。A/B/C/D是建设策略，非首版里程碑。依赖为语义关联，真正阻塞由工作包DAG决定。均为未实施/未验收。

历史备注：旧材料称 12 类消息、17 项操作。当前登记与验收逐名核对 M04 的 11 类任务消息与 M05 的 16 项 Harness 操作，见 [协议枚举](../engineering/PROTOCOL_ENUMS.yaml)。

| ID | 需求 | 来源/确认 | 优先级/阶段 | 模块 | 语义依赖 | 工作包/里程碑 |
|---|---|---|---|---|---|---|
| ORG-001 | **递归组织**：组织可包含同构子组织，不固定层数 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [03](../modules/03_ORGANIZATION.md) | — | PK10/M2 |
| ORG-002 | **组织自治**：在明确边界内自行处理常规事务 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [03](../modules/03_ORGANIZATION.md) | ORG-001 | PK10/M2 |
| ORG-003 | **层级协作与返回**：不能解决的问题向上，共同上级向下，结果回原组织 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [03](../modules/03_ORGANIZATION.md) | ORG-001 | PK10/M2 |
| ORG-004 | **预授权服务直调**：仅作为候选例外，不默认启用 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [03](../modules/03_ORGANIZATION.md) | ORG-003,GOV-002 | PK10/M2 |
| ORG-005 | **关系分离**：组织树、任务 DAG、能力、权限、资产分开表达 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [03](../modules/03_ORGANIZATION.md) | ORG-001 | PK10/M2 |
| HR-001 | **HR 动态派生**：依据业务缺口派生 Agent | P2（沿用原条目；当前依据见 H/T） / U | P1/B | [06](../modules/06_HR_COMPILER.md) | GOV-002 | PK11/M4 |
| HR-002 | **组织扩缩与退役**：试用、评测、晋升、合并、退役与复杂度治理 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [06](../modules/06_HR_COMPILER.md) | HR-001 | PK11/M4 |
| AGT-001 | **身份运行解耦**：Role/Identity/Configuration/Instance/Run/Step/Action 分离 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](../modules/05_AGENT_RUNTIME.md) | — | PK04/M1 |
| AGT-002 | **Agent Compiler**：将角色和契约编成版本化受限配置 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](../modules/05_AGENT_RUNTIME.md) | AGT-001 | PK10/M2 |
| AGT-003 | **三种运行形态**：持久、无状态、临时型按任务选择 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [05](../modules/05_AGENT_RUNTIME.md) | AGT-001 | PK08/M1 |
| RUN-001 | **Harness**：受控执行循环、验收、停止和异常恢复 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](../modules/05_AGENT_RUNTIME.md) | AGT-001 | PK08/M1 |
| RUN-002 | **Supervisor**：监督超时、停滞、异常和恢复 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](../modules/05_AGENT_RUNTIME.md) | RUN-001,SCH-004 | PK08/M1 |
| RUN-003 | **Mailbox 与 Blackboard**：可靠收件、回执及带范围协作状态 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [05](../modules/05_AGENT_RUNTIME.md) | GOV-002 | PK08/M1 |
| GOAL-001 | **任务契约与 Goal Engine**：目标分解保持根目标、验收及停止边界 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | TASK-001 | PK10/M2 |
| TASK-001 | **Task envelope**：保留 root/parent/source/target/owner/acceptance/budget/hops/depth/route/dependencies/return | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | ORG-003 | PK10/M2 |
| TASK-002 | 任务协议采用 M04 实列的 11 类消息，逐类定义状态、权限及失败契约 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | TASK-001 | PK10/M2 |
| TASK-003 | **状态机与结果核验**：区分任务、Run、Action 及外部 UNKNOWN | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | RUN-001 | PK08/M1 |
| TASK-004 | **递归与路由止损**：hops/depth/route、循环检测与上限 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | TASK-001 | PK10/M2 |
| SCH-001 | **事件驱动**：等待事件释放计算资源，持久化可唤醒 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [07](../modules/07_SCHEDULER.md) | TASK-003 | PK05/M1 |
| SCH-002 | **Step 级调度**：按步骤资源需求调度，不只按 Agent | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](../modules/07_SCHEDULER.md) | AGT-001,SCH-001 | PK14/M3 |
| SCH-003 | **Push/Pull 与匹配**：硬能力/权限筛选后考虑亲和性、成本、质量 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](../modules/07_SCHEDULER.md) | SCH-002,GOV-002 | PK14/M3 |
| SCH-004 | **租约及代际令牌**：执行资格过期后旧实例提交失效 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [07](../modules/07_SCHEDULER.md) | TASK-003 | PK05/M1 |
| SCH-005 | **预算原子预留**：并发任务在派发前预留、结算和释放预算 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [07](../modules/07_SCHEDULER.md) | TASK-001 | PK06/M1 |
| SCH-006 | **依赖优先级继承**：缓解依赖倒置，完成/取消后回收提升 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](../modules/07_SCHEDULER.md) | SCH-002 | PK14/M3 |
| SCH-007 | **公平背压限额**：限制队列、并发与组织资源占用 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](../modules/07_SCHEDULER.md) | SCH-001,SCH-005 | PK08/M1 |
| SCH-008 | **共享任务引用计数**：取消以消费者关系为依据 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [07](../modules/07_SCHEDULER.md) | TASK-001 | PK14/M3 |
| SCH-009 | **沙盒推测执行**：推测分支不得产生真实外部副作用 | P2（沿用原条目；当前依据见 H/T） / D | P1/D | [07](../modules/07_SCHEDULER.md) | GOV-003 | PK17/LATER |
| MOD-001 | **模型与认知策略路由**：同时选择模型、检索与规划策略 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [10](../modules/10_MODEL_GATEWAY.md) | RUN-001 | PK08/M1 |
| CTX-001 | **深度上下文设计**：不只拼接聊天摘要，明确构建与交接机制 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [11](../modules/11_CONTEXT.md) | AGT-001 | PK08/M1 |
| CTX-002 | **八层与动态预算**：保留八层概念，具体层名为候选映射 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [11](../modules/11_CONTEXT.md) | CTX-001 | PK08/M1 |
| CTX-003 | **上下文管理操作**：pin/page/compress/invalidate/cache/handoff | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [11](../modules/11_CONTEXT.md) | CTX-002,GOV-002 | PK08/M1 |
| MEM-001 | **分层记忆与权威状态**：工作/情景/语义/程序/关系；实时状态独立 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [12](../modules/12_MEMORY.md) | CTX-001 | PK12/M3 |
| MEM-002 | **候选验证晋升**：记忆写入有来源、验证和晋升流程 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [12](../modules/12_MEMORY.md) | MEM-001 | PK12/M3 |
| MEM-003 | **冲突及反向失效**：版本修订、来源追踪、下游失效与分层隔离 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [12](../modules/12_MEMORY.md) | MEM-002 | PK12/M3 |
| MEM-004 | **信念与预测校准**：区分事实、假设、信念、预测、决策、政策 | P2（沿用原条目；当前依据见 H/T） / D | P1/D | [12](../modules/12_MEMORY.md) | MEM-002 | PK17/LATER |
| RAG-001 | **深度 RAG 设计**：检索策略、证据、权限与时效系统化设计 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [13](../modules/13_HYBRID_RAG.md) | GOV-002 | PK12/M3 |
| RAG-002 | **混合路由**：向量、关键词、关系、SQL、API 按问题组合 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [13](../modules/13_HYBRID_RAG.md) | RAG-001,MEM-001 | PK12/M3 |
| RAG-003 | **硬过滤融合重排**：ACL/租户硬过滤、融合、重排、证据与时效 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [13](../modules/13_HYBRID_RAG.md) | RAG-001 | PK12/M3 |
| RAG-004 | **有限二次检索**：补缺检索具有预算、轮次与停止条件 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [13](../modules/13_HYBRID_RAG.md) | RAG-002,SCH-005 | PK12/M3 |
| RAG-005 | **Execution RAG**：复用相似任务策略及失败经验 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [14](../modules/14_EXECUTION_RAG.md) | RAG-002,MEM-003 | PK14/M3 |
| MCP-001 | **MCP-first 非 MCP-only**：优先 MCP，其他协议经受控 Adapter | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [15](../modules/15_MCP_GATEWAY.md) | GOV-002 | PK07/M1 |
| MCP-002 | **Gateway**：能力注册、发现、鉴权、审计 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [15](../modules/15_MCP_GATEWAY.md) | MCP-001 | PK07/M1 |
| MCP-003 | **内核控制接口分权**：业务工具不可获得隐式内核管理权限 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [15](../modules/15_MCP_GATEWAY.md) | MCP-002 | PK07/M1 |
| MCP-004 | **外部运行生命周期**：按能力声明 start/status/events/checkpoint/resume/cancel/artifacts/usage/health/cleanup | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [15](../modules/15_MCP_GATEWAY.md) | MCP-002,TASK-003 | PK07/M1 |
| DEV-001 | **研发控制专业程序**：研发 Agent 经 MCP 驱动 Codex 等程序 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [16](../modules/16_RUNTIME_ADAPTERS.md) | MCP-001,ORG-003 | PK13/M4 |
| DEV-002 | **Codex Adapter 选型**：SDK/CLI 及实际生命周期能力待查 | P2（沿用原条目；当前依据见 H/T） / V | P1/A | [16](../modules/16_RUNTIME_ADAPTERS.md) | DEV-001,MCP-004 | PK13/M4 |
| EVO-001 | **业务驱动能力获取**：业务发现重复或缺口，先查能力库，再由能力采购找外部MCP；自研属第二阶段 | P2（沿用原条目；当前依据见 H/T） / U；v1.3 创始人决策修订（决策记录 D6） | P1/A | [20](../modules/20_EVOLUTION.md) | ORG-003,REV-011 | PK14/M3 |
| EVO-002 | **Skill 自主提炼复用**：把有效方法沉淀为可复用 Skill | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [20](../modules/20_EVOLUTION.md) | EVO-001 | PK13/M4 |
| EVO-003 | **能力类型区分**：Skill/Workflow/Tool/Agent 分离并可组合 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [20](../modules/20_EVOLUTION.md) | REV-011 | PK14/M3 |
| EVO-004 | **能力生命周期**：提炼、独立测试、版本、灰度、回滚、维护、淘汰 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [20](../modules/20_EVOLUTION.md) | REV-011,GOV-003 | PK14/M3 |
| EVO-005 | **进化防火墙**：提交权和批准执行权分离 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [20](../modules/20_EVOLUTION.md) | GOV-003 | PK14/M3 |
| EVO-006 | **评测模拟回放对照**：离线验证与真实经营验证分开 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [20](../modules/20_EVOLUTION.md) | EVO-004 | PK14/M3 |
| ASSET-001 | **独立企业资产层**：能力、知识、代码、蓝图、经营和失败长期保存 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [19](../modules/19_ARTIFACTS.md) | AGT-001 | PK07/M1 |
| GOV-001 | **人类控制与紧急停止**：可撤销授权、止损、停止和审计 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [23](../modules/23_SECURITY.md) | RUN-001 | PK09/M1 |
| GOV-002 | **权限交集与任务授权**：限制性交集、临时授权、代理链和数据流向防绕过 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [23](../modules/23_SECURITY.md) | AGT-001 | PK04/M1 |
| GOV-003 | **精确审批与职责分离**：批准绑定具体对象、参数、版本、额度和期限 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [23](../modules/23_SECURITY.md) | GOV-002 | PK04/M1 |
| GOV-004 | **幂等和 Outbox**：持久化状态与事件关联，重复不重复生效 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [17](../modules/17_ACTION_WORKFLOW.md) | TASK-003 | PK07/M1 |
| GOV-005 | **外部 UNKNOWN 核实**：不确定外部状态先核实再重试或补偿 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [17](../modules/17_ACTION_WORKFLOW.md) | GOV-004,MCP-004 | PK07/M1 |
| GOV-006 | **故障隔离降级灾备**：故障域、备份恢复、降级及演练 | P2（沿用原条目；当前依据见 H/T） / D | P0/B | [24](../modules/24_RELIABILITY.md) | GOV-004 | PK09/M1 |
| GOV-007 | **租户隔离**：数据、检索、执行、缓存、日志和资产隔离 | P2（沿用原条目；当前依据见 H/T） / D | P0/A | [23](../modules/23_SECURITY.md) | GOV-002 | PK02/M0 |
| ECON-001 | **商业价值与最小必要智能**：记录全成本、质量、创始人注意力和净贡献 | P2（沿用原条目；当前依据见 H/T） / D | P1/A | [21](../modules/21_ECONOMICS.md) | SCH-005 | PK06/M1 |
| ECON-002 | **价值及复杂度治理**：资产价值链、失败记录、多时间尺度与健康诊断 | P2（沿用原条目；当前依据见 H/T） / D | P1/B | [21](../modules/21_ECONOMICS.md) | ECON-001,ASSET-001 | PK14/M3 |
| MVP-001 | **纵向业务闭环**（v1.3）：自媒体运营→运营数据→带证据的经验→下一轮使用→效果验证与撤回 | P2（沿用原条目；当前依据见 H/T） / D；v1.3 创始人决策修订（决策记录 D3） | P1/A | [32](../modules/32_MVP.md) | EVO-001,FND-006,GOV-005 | PK14/M3 |
| MVP-002 | **前后对比**（v1.3）：同一账号基线期与闭环期同口径比较；四臂对照移为D阶段研究项 | P2（沿用原条目；当前依据见 H/T） / V；v1.3 创始人决策修订（决策记录 D3） | P1/A | [32](../modules/32_MVP.md) | MVP-001,ECON-001 | PK14/M3 |
| TECH-001 | **模块化单体与存储**：小型单体、PostgreSQL 等只是候选 | P2（沿用原条目；当前依据见 H/T） / V | P1/A | [31](../modules/31_DEPLOYMENT.md) | GOV-004,SCH-005 | PK09/M1 |
| TECH-002 | **数字及技术效果**：所有比例、阈值、指标、收益均待验证 | P2（沿用原条目；当前依据见 H/T） / V | P1/D | [31](../modules/31_DEPLOYMENT.md) | MVP-002 | PK17/LATER |
| DOC-001 | **保留历史与来源**：八份可编辑 Markdown，明确用户/建议/待验证 | P2（沿用原条目；当前依据见 H/T） / U | P1/A | [29](../modules/29_DATA_API.md) | — | PK01/M0 |
| WGT-R-001 | 多维 Agent 能力画像 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-002 | 多维 Model 能力画像 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [10](../modules/10_MODEL_GATEWAY.md) | security,economics | PK07/M1 |
| WGT-R-003 | 任务 T0..T5 智能需求分级 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-004 | 高性能判断、低成本重复执行 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-005 | 复杂度/风险/紧急/价值/不确定/可逆分离 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-006 | 硬过滤与最低可行全成本的冻结容差 | v1.0重建映射保留（旧WGT同号非原语义） / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-007 | 执行步骤升降级与根因诊断 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| WGT-R-008 | 质量感知与独立验收 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/A | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| WGT-R-009 | 权重配置版本与人工干预 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/B | [27](../modules/27_FOUNDER_CONSOLE.md) | task,security,observability | PK15/M4 |
| WGT-R-010 | 权重更新置信度与漂移 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/B | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| WGT-R-011 | 执行包/Skill/工具智能杠杆 | v1.0重建映射保留（旧WGT同号非原语义） / D | P1/B | [18](../modules/18_SKILL_CAPABILITY.md) | artifact,evolution,mcp_gateway | PK12/M3 |
| WGT-R-012 | 权重不得提升权限 | v1.0重建映射保留（旧WGT同号非原语义） / D | P0/A | [23](../modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| INT-001 | Agent 能力与权限解耦 | T:cedf0742 原编号；具体契约 N / D | P0/A | [23](../modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| INT-002 | 任务风险与复杂度独立分级 | T:cedf0742 原编号；具体契约 N / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-003 | 智能资源预算管理 | T:cedf0742 原编号；具体契约 N / D | P0/A | [09](../modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| INT-004 | Agent与Model联合匹配 | T:cedf0742 原编号；具体契约 N / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-005 | Execution Profile | T:cedf0742 原编号；具体契约 N / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-006 | 质量与总执行成本优化 | T:cedf0742 原编号；具体契约 N / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-007 | 智能资源共享池 | T:cedf0742 原编号；具体契约 N / D | P1/B | [09](../modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| INT-008 | 自适应推理深度 | T:cedf0742 原编号；具体契约 N / D | P1/B | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-009 | 权重置信度管理 | T:cedf0742 原编号；具体契约 N / D | P1/B | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| INT-010 | 调度防震荡机制 | T:cedf0742 原编号；具体契约 N / D | P1/B | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-011 | 任务智能需求降级 | T:cedf0742 原编号；具体契约 N / D | P1/B | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| INT-012 | Execution RAG | T:cedf0742 原编号；具体契约 N / D | P1/B | [14](../modules/14_EXECUTION_RAG.md) | rag,evaluation,weights | PK14/M3 |
| INT-013 | 智能杠杆效益评估 | T:cedf0742 原编号；具体契约 N / D | P1/B | [21](../modules/21_ECONOMICS.md) | kernel,artifact | PK06/M1 |
| INT-014 | 自适应调度策略学习 | T:cedf0742 原编号；具体契约 N / V | P1/D | [20](../modules/20_EVOLUTION.md) | evaluation,skill,artifact,security | PK17/LATER |
| SCH-EXT-001 | 渐进式任务分类 | T:73e49a97 原编号；具体契约 N / D | P1/B | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| SCH-EXT-002 | 端到端质量预算 | T:73e49a97 原编号；具体契约 N / D | P1/B | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| SCH-EXT-003 | 多资源联合调度 | T:73e49a97 原编号；具体契约 N / D | P0/A | [07](../modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| SCH-EXT-004 | 调度策略层级及冲突管理 | T:73e49a97 原编号；具体契约 N / D | P0/A | [07](../modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| SCH-EXT-005 | 调度冷启动机制 | T:73e49a97 原编号；具体契约 N / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| EVA-EXT-001 | Agent及资产贡献归因 | T:73e49a97 原编号；具体契约 N / D | P2/B | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| EVA-EXT-002 | 延迟经营反馈 | T:73e49a97 原编号；具体契约 N / D | P1/B | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| EVA-EXT-003 | 评测覆盖与样本偏差管理 | T:73e49a97 原编号；具体契约 N / D | P1/B | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| GOV-EXT-001 | 批量错误影响范围控制 | T:73e49a97 原编号；具体契约 N / D | P1/B | [24](../modules/24_RELIABILITY.md) | kernel,actions,observability | PK09/M1 |
| GOV-EXT-002 | 模型级数据访问约束 | T:73e49a97 原编号；具体契约 N / D | P0/A | [23](../modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| GOV-EXT-003 | 最小必要信息交接 | T:73e49a97 原编号；具体契约 N / D | P0/A | [11](../modules/11_CONTEXT.md) | memory,rag,security | PK08/M1 |
| GOV-EXT-004 | 内核不变量测试 | T:73e49a97 原编号；具体契约 N / D | P0/A | [02](../modules/02_KERNEL.md) | security,economics | PK04/M1 |
| EVO-EXT-001 | Agent岗位自动化替代 | T:73e49a97 原编号；具体契约 N / D | P2/B | [20](../modules/20_EVOLUTION.md) | evaluation,skill,artifact,security | PK13/M4 |
| ECO-EXT-001 | 四类资本投入产出评估 | T:73e49a97 原编号；具体契约 N / D | P3/B | [09](../modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| HND-001 | 原始经营方向：AI-native OPC 经营媒体/内容/产品/软件/工具；全面预先设计而非首版全建 | H（当前用户交接） / U | P1/A | [01](../modules/01_CONSTITUTION.md) | kernel | PK00/M0 |
| HND-002 | 递归组织与共同上级：递归 Organization；跨组织向父上报、共同上级下派、结果返回 | H（当前用户交接） / U | P1/A | [03](../modules/03_ORGANIZATION.md) | kernel,task | PK10/M2 |
| HND-003 | HR 与研发闭环：HR 按业务派生；重复劳动经上级向研发提程序化需求；经 MCP 控制 Codex 等程序 | H（当前用户交接） / U | P1/B | [06](../modules/06_HR_COMPILER.md) | runtime,evaluation,security | PK11/M4 |
| HND-004 | MCP 与知识能力方向：MCP-first 非 MCP-only；Skill/记忆/RAG | H（当前用户交接） / U | P1/A | [15](../modules/15_MCP_GATEWAY.md) | kernel,security,artifact | PK07/M1 |
| HND-005 | 最新智能权重方向：高性能承担判断决策、低成本承担重复非判断任务；权重专题不得遗漏 | H（当前用户交接） / U | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| HND-006 | 内核四平面与九层：确定性小内核；Control/Cognitive/Execution/Evolution；资产基础设施；九层仅覆盖视图 | H（当前用户交接） / D | P0/A | [02](../modules/02_KERNEL.md) | security,economics | PK04/M1 |
| HND-007 | 独立关系与服务目录：组织树/任务DAG/资产能力权限图分开；home org/项目矩阵；服务I/O权限成本SLA验收；直调仅建议 | H（当前用户交接） / D | P1/A | [03](../modules/03_ORGANIZATION.md) | kernel,task | PK10/M2 |
| HND-008 | 消息信封与任务契约：M04 的 11 类任务消息；root/parent/source/target/owner/return/deps/route/budget/hop/depth/version；完整任务契约 | H（当前用户交接） / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | kernel,organization | PK05/M1 |
| HND-009 | 目标版本与运行状态：goal/objective/plan/task/run/step/action；goal/plan失效；Task与Run分离；等待保留外部资源 | H（当前用户交接） / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | kernel,organization | PK05/M1 |
| HND-010 | 并发可靠性与副作用：checkpoint/租约/fencing/CAS/原子预算/outbox/去重/乱序/DLQ/共享引用/取消/幂等/UNKNOWN/Saga/不可逆升级 | H（当前用户交接） / D | P0/A | [17](../modules/17_ACTION_WORKFLOW.md) | kernel,mcp_gateway | PK07/M1 |
| HND-011 | Agent 编译与 HR 分工：Role/Identity/Config/Instance/Run/Step/Action；三形态；Blueprint→固定Manifest→评测试用上线→退役复制 | H（当前用户交接） / D | P1/B | [06](../modules/06_HR_COMPILER.md) | runtime,evaluation,security | PK11/M4 |
| HND-012 | Harness 与监督：observe/context→plan→policy/budget→act→observe→checkpoint/evaluate→wait/escalate/stop；确定性Supervisor；M05 的 16 项 Harness 操作 | H（当前用户交接） / D | P1/A | [05](../modules/05_AGENT_RUNTIME.md) | kernel,task,context | PK08/M1 |
| HND-013 | AEE 迁移与调试：十空间；结构化迁移非隐状态；断点回放无真实副作用；实时干预十项并版本化 | H（当前用户交接） / D | P1/A | [05](../modules/05_AGENT_RUNTIME.md) | kernel,task,context | PK08/M1 |
| HND-014 | 四层与多资源调度：goal/org/agent/resource；Push/Pull/Step；继承关键路径期限；公平aging背压配额安全抢占联合准入死锁防范 | H（当前用户交接） / D | P1/A | [07](../modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| HND-015 | 调度经济与复用：预留验收资源；去重缓存；沙盒推测；粒度沟通成本 | H（当前用户交接） / D | P1/A | [07](../modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| HND-016 | 独立画像与任务分类：capability/model/trust/authority/priority/affinity；T0..T5；风险紧急价值不确定可逆置信与渐进分类 | H（当前用户交接） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| HND-017 | Profile 与全成本：权限预算地域敏感兼容依赖硬过滤；Agent+Model+Skill+Context+Tool+Workflow；满足质量、SLA 和 fit 硬门后在最低全成本的冻结容差内优选专业匹配 | H（当前用户交接） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| HND-018 | 智能预算与例外管理：推理深度；升降级根因诊断先检索实验；高性能Execution Package低成本执行异常升级 | H（当前用户交接） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| HND-019 | 权重评测与治理：独立验证抽检；偏差区间样本holdout延迟反馈归因非因果；人工混合自动/版本审批解释/防震荡冷启动探索漂移 | H（当前用户交接） / D | P1/A | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| HND-020 | 共享池与软硬件：批处理/前缀缓存/本地云亲和；共享池保底应急；多资源水平垂直/协作亲和/Execution RAG | H（当前用户交接） / D | P1/B | [09](../modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| HND-021 | 智能经济与四资本：杠杆/难度迁移/边际价值；OPEX能力投资；Intelligence ROI；财务智能知识自动化；单位可验证价值成本 | H（当前用户交接） / D | P1/B | [09](../modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| HND-022 | 上下文八层：L0治理L1战略L2组织L3身份L4任务项目L5检索L6技能工具L7状态；预算输出pin压缩分页失效最小交接；四档案 | H（当前用户交接） / D | P1/A | [11](../modules/11_CONTEXT.md) | memory,rag,security | PK08/M1 |
| HND-023 | 记忆与信念治理：五类记忆/权威状态分开；验证晋升冲突失效归档删除/provenance；七类Belief；预测校准失败库场景证据等级 | H（当前用户交接） / D | P1/B | [12](../modules/12_MEMORY.md) | artifact,security | PK12/M3 |
| HND-024 | 混合与执行检索：query intent/entity/time ACL前置；向量关键词可选图SQL/API融合重排时效反例有限补检；权威状态不RAG | H（当前用户交接） / D | P1/A | [13](../modules/13_HYBRID_RAG.md) | memory,context,security | PK12/M3 |
| HND-025 | 知识数据生命周期：采集解析清洗分类切片索引；跨语言多模态embedding迁移；删除缓存索引；双时间防未来泄漏；缓存目的版本权限 | H（当前用户交接） / D | P1/A | [13](../modules/13_HYBRID_RAG.md) | memory,context,security | PK12/M3 |
| HND-026 | 网关与外部适配：MCP注册发现鉴权审计成本限流Schema依赖；ModelGateway/Router分离；Codex实际能力声明/异步隔离测试不擅上线 | H（当前用户交接） / D | P1/A | [16](../modules/16_RUNTIME_ADAPTERS.md) | mcp_gateway,runtime,security | PK14/M3 |
| HND-027 | 能力与交付物：Skill/Tool/Workflow/Agent/Knowledge；Skill层级SKILL.md扩展拟议；提炼去重评测灰度回滚弃用；Artifact元数据十类型分块 | H（当前用户交接） / D | P1/A | [18](../modules/18_SKILL_CAPABILITY.md) | artifact,evolution,mcp_gateway | PK12/M3 |
| HND-028 | 统一契约错误时间迁移：14错误码；六时间；Schema兼容旧Run；代码回滚不等于数据回滚 | H（当前用户交接） / D | P0/A | [29](../modules/29_DATA_API.md) | kernel | PK01/M0 |
| HND-029 | 权限审批与凭证：权限限制交集/委派链/返回防代理；审批hash额度次数时间；七能力分离；L0..L5；vault轮换脱敏撤销应急 | H（当前用户交接） / D | P0/A | [23](../modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| HND-030 | 数据与入口安全：sandbox/egress/Codex子调用/prompt injection；全模型embedding/cache/log/replay/eval授权敏感；company_id；入口认证去重准入 | H（当前用户交接） / D | P0/A | [23](../modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| HND-031 | 权利与客户承诺：版权许可个人信息保留跨境供应商平台条款rights；客户承诺授权责任截止履约 | H（当前用户交接） / D | P1/B | [22](../modules/22_BUSINESS.md) | organization,economics,security | PK15/M4 |
| HND-032 | 停止降级灾备：六级停止/在途核实；五级降级；故障隔离灾备恢复演练/无副作用回放；SLO尾延迟queue/event lag/脱敏保留 | H（当前用户交接） / D | P0/A | [24](../modules/24_RELIABILITY.md) | kernel,actions,observability | PK09/M1 |
| HND-033 | 测试与批量影响：内核不变量；unit/contract/integration/Agent/RAG/property/security/concurrency/chaos/load/migration/DR/business；blast radius灰度追踪 | H（当前用户交接） / D | P1/A | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| HND-034 | 财务与市场经营：预算全生命周期；全资源人工成本；预计成交结算到账；收入支出退款资产利润现金流；客户支持市场验证销售承诺 | H（当前用户交接） / D | P1/A | [21](../modules/21_ECONOMICS.md) | kernel,artifact | PK06/M1 |
| HND-035 | 注意力与认知周期：goal/task分离；attention router授权缺席；快执行管理学习战略/日周月；失败反事实数字孪生非市场预测 | H（当前用户交接） / D | P1/B | [27](../modules/27_FOUNDER_CONSOLE.md) | task,security,observability | PK15/M4 |
| HND-036 | 受控进化与自举：防火墙禁自改治理预算审计验收；资产owner消费者维护弃用归因复杂度；无私有蓝图/扩展点/独立初始化恢复/不依赖隐思维 | H（当前用户交接） / D | P1/B | [20](../modules/20_EVOLUTION.md) | evaluation,skill,artifact,security | PK14/M3 |
| HND-037 | 真实纵向MVP（v1.3）：自媒体运营→运营数据→带证据的经验→下一轮使用→效果验证与撤回；能力先查能力库再找外部MCP；Codex自研移到第二阶段 | H（当前用户交接） / D；v1.3 创始人决策修订（决策记录 D3、D6、D7） | P1/A | [32](../modules/32_MVP.md) | all | PK14/M3 |
| HND-038 | 对照与性能口径（v1.3）：同一账号前后对比，基线期冻结自动调整；创始人分钟数与业务指标分开报告；四臂对照移为D阶段研究项；全部数字示例非实测 | H（当前用户交接） / V；v1.3 创始人决策修订（决策记录 D3） | P1/A | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| HND-039 | 候选栈与检索：模块化单体候选Python/FastAPI React/Next PostgreSQL/pgvector Git Docker强隔离；Temporal ADR/按需Redis对象OTel；中文/FTS非默认BM25 | H（当前用户交接） / V | P1/A | [31](../modules/31_DEPLOYMENT.md) | kernel,data,reliability | PK04/M1 |
| HND-040 | 分期与提前固定：A设计建设B设计后建C预留D研究；ID隔离状态版本权限预算事件引用溯源先定 | H（当前用户交接） / D | P0/A | [32](../modules/32_MVP.md) | all | PK00/M0 |
| HND-041 | 覆盖与审查：32领域矩阵/六专业审查/返工风险/持续ARCHITECTURE_GAPS | H（当前用户交接） / D | P1/A | [29](../modules/29_DATA_API.md) | kernel | PK01/M0 |
| HND-042 | 文档可追溯与边界：编号/来源/优先级/设计实现验收/模块数据接口异常安全测试依赖；原原则修订建议实验；不编造原文不称已实现 | H（当前用户交接） / U | P0/A | [29](../modules/29_DATA_API.md) | kernel | PK01/M0 |
| SPEC-M001 | 愿景、宪法与人类主权工程契约 | N（本次细化） / D | P1/A | [01](../modules/01_CONSTITUTION.md) | kernel | PK00/M0 |
| SPEC-M002 | 确定性内核与不变量工程契约 | N（本次细化） / D | P0/A | [02](../modules/02_KERNEL.md) | security,economics | PK04/M1 |
| SPEC-M003 | 递归组织、服务目录与跨组织协作工程契约 | N（本次细化） / D | P1/A | [03](../modules/03_ORGANIZATION.md) | kernel,task | PK10/M2 |
| SPEC-M004 | 目标、任务契约、消息与状态机工程契约 | N（本次细化） / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | kernel,organization | PK05/M1 |
| SPEC-M005 | Agent 身份、AEE、Harness 与 Supervisor工程契约 | N（本次细化） / D | P1/A | [05](../modules/05_AGENT_RUNTIME.md) | kernel,task,context | PK08/M1 |
| SPEC-M006 | HR、Blueprint、Compiler 与生命周期工程契约 | N（本次细化） / D | P1/B | [06](../modules/06_HR_COMPILER.md) | runtime,evaluation,security | PK11/M4 |
| SPEC-M007 | 四层调度与联合资源准入工程契约 | N（本次细化） / D | P1/A | [07](../modules/07_SCHEDULER.md) | kernel,weights,economics | PK08/M1 |
| SPEC-M008 | Agent 与模型权重、最小必要智能工程契约 | N（本次细化） / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | evaluation,model_gateway,scheduler | PK08/M1 |
| SPEC-M009 | 共享智能资源池与能力投资工程契约 | N（本次细化） / D | P1/B | [09](../modules/09_INTELLIGENCE_RESOURCES.md) | scheduler,weights,economics | PK06/M1 |
| SPEC-M010 | Model Gateway、Router 与供应商适配工程契约 | N（本次细化） / D | P1/A | [10](../modules/10_MODEL_GATEWAY.md) | security,economics | PK07/M1 |
| SPEC-M011 | 八层上下文与认知连续性工程契约 | N（本次细化） / D | P1/A | [11](../modules/11_CONTEXT.md) | memory,rag,security | PK08/M1 |
| SPEC-M012 | 分层记忆、信念与来源反向影响工程契约 | N（本次细化） / D | P1/B | [12](../modules/12_MEMORY.md) | artifact,security | PK12/M3 |
| SPEC-M013 | Hybrid RAG 与知识生命周期工程契约 | N（本次细化） / D | P1/A | [13](../modules/13_HYBRID_RAG.md) | memory,context,security | PK12/M3 |
| SPEC-M014 | Execution RAG 与协作经验工程契约 | N（本次细化） / D | P1/B | [14](../modules/14_EXECUTION_RAG.md) | rag,evaluation,weights | PK14/M3 |
| SPEC-M015 | MCP-first 能力网关工程契约 | N（本次细化） / D | P1/A | [15](../modules/15_MCP_GATEWAY.md) | kernel,security,artifact | PK07/M1 |
| SPEC-M016 | Codex 等外部运行环境适配工程契约 | N（本次细化） / D | P1/A | [16](../modules/16_RUNTIME_ADAPTERS.md) | mcp_gateway,runtime,security | PK13/M4 |
| SPEC-M017 | Action Ledger、幂等与 Saga工程契约 | N（本次细化） / D | P0/A | [17](../modules/17_ACTION_WORKFLOW.md) | kernel,mcp_gateway | PK07/M1 |
| SPEC-M018 | Skill、Tool、Workflow 与能力组合工程契约 | N（本次细化） / D | P1/A | [18](../modules/18_SKILL_CAPABILITY.md) | artifact,evolution,mcp_gateway | PK12/M3 |
| SPEC-M019 | 交付物、企业资产与引用工程契约 | N（本次细化） / D | P1/A | [19](../modules/19_ARTIFACTS.md) | security,data | PK07/M1 |
| SPEC-M020 | 进化、实验、复杂度与知识治理工程契约 | N（本次细化） / D | P1/B | [20](../modules/20_EVOLUTION.md) | evaluation,skill,artifact,security | PK14/M3 |
| SPEC-M021 | 预算、成本、现金流与经营核算工程契约 | N（本次细化） / D | P1/A | [21](../modules/21_ECONOMICS.md) | kernel,artifact | PK06/M1 |
| SPEC-M022 | 客户、市场、销售、支持与承诺工程契约 | N（本次细化） / D | P1/B | [22](../modules/22_BUSINESS.md) | organization,economics,security | PK15/M4 |
| SPEC-M023 | 权限、隔离、凭证与不可信输入工程契约 | N（本次细化） / D | P0/A | [23](../modules/23_SECURITY.md) | kernel,organization | PK04/M1 |
| SPEC-M024 | 可靠性、停止、降级与灾备工程契约 | N（本次细化） / D | P0/A | [24](../modules/24_RELIABILITY.md) | kernel,actions,observability | PK09/M1 |
| SPEC-M025 | 独立评测、抽检与端到端验收工程契约 | N（本次细化） / D | P1/A | [25](../modules/25_EVALUATION.md) | artifact,economics,weights | PK03/M0 |
| SPEC-M026 | 模拟、调试、反事实与历史回放工程契约 | N（本次细化） / D | P1/C | [26](../modules/26_REPLAY.md) | evaluation,data,security | PK17/LATER |
| SPEC-M027 | 创始人控制台与实时干预工程契约 | N（本次细化） / D | P1/B | [27](../modules/27_FOUNDER_CONSOLE.md) | task,security,observability | PK15/M4 |
| SPEC-M028 | 事件、监控、审计与可观测性工程契约 | N（本次细化） / D | P1/A | [28](../modules/28_OBSERVABILITY.md) | kernel,data | PK09/M1 |
| SPEC-M029 | 统一数据模型、API 与事件契约工程契约 | N（本次细化） / D | P0/A | [29](../modules/29_DATA_API.md) | kernel | PK01/M0 |
| SPEC-M030 | 插件、组织蓝图、自举与恢复工程契约 | N（本次细化） / D | P1/C | [30](../modules/30_PLUGINS_BOOTSTRAP.md) | security,artifact,hr | PK17/LATER |
| SPEC-M031 | 部署边界、候选栈与迁移工程契约 | N（本次细化） / D | P1/A | [31](../modules/31_DEPLOYMENT.md) | kernel,data,reliability | PK04/M1 |
| SPEC-M032 | 纵向 MVP、实验与阶段路线工程契约 | N（本次细化） / D | P1/A | [32](../modules/32_MVP.md) | all | PK14/M3 |
| WGT-001 | Agent 多维能力权重 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | AGT-001 | PK08/M1 |
| WGT-002 | Model 多维能力权重 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [10](../modules/10_MODEL_GATEWAY.md) | WGT-001 | PK08/M1 |
| WGT-003 | Task 智能需求分级 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | WGT-001,WGT-002 | PK08/M1 |
| WGT-004 | 加权 Agent 调度 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [07](../modules/07_SCHEDULER.md) | WGT-001,WGT-003 | PK08/M1 |
| WGT-005 | 加权模型路由 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [10](../modules/10_MODEL_GATEWAY.md) | WGT-002,WGT-004 | PK08/M1 |
| WGT-006 | 步骤级智能资源分配 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P0/A | [07](../modules/07_SCHEDULER.md) | ENG-001,WGT-005 | PK08/M1 |
| WGT-007 | 动态模型升级与降级 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | WGT-006 | PK08/M1 |
| WGT-008 | 决策专业参考权重 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/B | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | GOV-003,WGT-001 | PK15/M4 |
| WGT-009 | 基于历史绩效自动校准 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/B | [14](../modules/14_EXECUTION_RAG.md) | WGT-001,WGT-010 | PK14/M3 |
| WGT-010 | 权重置信度与样本管理 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/B | [25](../modules/25_EVALUATION.md) | WGT-001,WGT-002 | PK12/M3 |
| WGT-011 | 多种权重策略的对照实验 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P1/B | [25](../modules/25_EVALUATION.md) | WGT-005,MVP-002 | PK14/M3 |
| WGT-012 | 自适应调度算法优化 | v1.1 据当轮对话表迁移，逐号原表凭证待补 / D | P3/D | [14](../modules/14_EXECUTION_RAG.md) | WGT-009,WGT-011 | PK17/LATER |
| REV-001 | 核心状态机及唯一转换守卫 | 本轮架构审查新增建议 / D / D | P0/A | [04](../modules/04_TASK_PROTOCOL.md) | TASK-003,SCH-004 | PK08/M1 |
| REV-002 | 递归预算与多方出资守恒 | 本轮架构审查新增建议 / D / D | P0/A | [21](../modules/21_ECONOMICS.md) | SCH-005 | PK06/M1 |
| REV-003 | 根任务全链路资源核算 | 本轮架构审查新增建议 / D / D | P0/A | [21](../modules/21_ECONOMICS.md) | REV-002 | PK06/M1 |
| REV-004 | 核心数据模型及版本/事务约束 | 本轮架构审查新增建议 / D / D | P0/A | [29](../modules/29_DATA_API.md) | GOV-004,REV-001 | PK01/M0 |
| REV-005 | 正式威胁模型及隔离原型 | 本轮架构审查新增建议 / D / D | P0/A | [23](../modules/23_SECURITY.md) | GOV-002,ENG-002 | PK02/M0 |
| REV-006 | 默认公司组织蓝图与独立审计 | 本轮架构审查新增建议 / D / D | P1/B | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | ORG-001,HR-001 | PK15/M4 |
| REV-007 | 经营决策与组织冲突协议 | 本轮架构审查新增建议 / D / D | P1/B | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | WGT-008 | PK15/M4 |
| REV-008 | 受控主动工作协议 | 本轮架构审查新增建议 / D / D | P1/B | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | GOAL-001 | PK15/M4 |
| REV-009 | 项目与Portfolio生命周期 | 本轮架构审查新增建议 / D / D | P1/B | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | ORG-005 | PK15/M4 |
| REV-010 | 软件供应链及独立发布 | 本轮架构审查新增建议 / D / D | P1/A | [34](../modules/34_EVOLUTION_SUPPLY_CHAIN.md) | DEV-001,EVO-005 | PK13/M4 |
| REV-011 | 统一能力目录 | 本轮架构审查新增建议 / D / D | P1/A | [34](../modules/34_EVOLUTION_SUPPLY_CHAIN.md) | EVO-003,MCP-002 | PK14/M3 |
| REV-012 | 进化变更预算与实验互斥 | 本轮架构审查新增建议 / D / D | P1/B | [34](../modules/34_EVOLUTION_SUPPLY_CHAIN.md) | EVO-005 | PK14/M3 |
| REV-013 | 创始人注意力事项与精确干预 | 本轮架构审查新增建议 / D / D | P1/B | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | GOV-001 | PK15/M4 |
| REV-014 | 上下文与混合检索可验证契约 | 本轮架构审查新增建议 / D / D | P1/A | [11](../modules/11_CONTEXT.md) | CTX-002,RAG-003 | PK12/M3 |
| REV-015 | 跨公司与能力市场扩展边界 | 本轮架构审查新增建议 / D / D | P2/C | [34](../modules/34_EVOLUTION_SUPPLY_CHAIN.md) | GOV-007,REV-011 | PK17/LATER |
| REV-016 | 模型蒸馏及高级经营模拟研究 | 本轮架构审查新增建议 / D / D | P3/D | [34](../modules/34_EVOLUTION_SUPPLY_CHAIN.md) | EVO-006 | PK17/LATER |
| ENG-001 | 基础Step claim与按步骤执行配置 | v1.2 审核增量建议 / D | P0/A | [07](../modules/07_SCHEDULER.md) | SCH-001,SCH-004 | PK05/M1 |
| ENG-002 | 基础租户隔离与数据出口 | v1.2 审核增量建议 / D | P0/A | [23](../modules/23_SECURITY.md) | GOV-002 | PK04/M1 |
| ENG-003 | 无模型最小自举与恢复入口 | v1.2 审核增量建议 / D | P0/A | [30](../modules/30_PLUGINS_BOOTSTRAP.md) | ENG-002 | PK04/M1 |
| ENG-004 | ActionIntent/DispatchAttempt及跨实体不变量 | v1.2 审核增量建议 / D | P0/A | [17](../modules/17_ACTION_WORKFLOW.md) | GOV-004,ENG-001 | PK07/M1 |
| ENG-005 | 精确预算守恒及多级根账本 | v1.2 审核增量建议 / D | P0/A | [21](../modules/21_ECONOMICS.md) | SCH-005 | PK06/M1 |
| ENG-006 | 静态加权匹配与T0候选保留 | v1.2 审核增量建议 / D | P0/A | [08](../modules/08_WEIGHTED_INTELLIGENCE.md) | WGT-003,ENG-001 | PK08/M1 |
| ENG-007 | 最小机器可读接口与数据库契约 | v1.2 审核增量建议 / D | P0/A | [29](../modules/29_DATA_API.md) | DOC-001 | PK01/M0 |
| ENG-008 | 开发包DAG及里程碑追溯 | v1.2 审核增量建议 / D | P0/A | [32](../modules/32_MVP.md) | DOC-001 | PK01/M0 |
| ENG-009 | 动态计划修订 | v1.2 审核增量建议 / D | P1/B | [04](../modules/04_TASK_PROTOCOL.md) | GOAL-001 | PK10/M2 |
| ENG-010 | MCP服务生命周期 | v1.2 审核增量建议 / D | P1/B | [15](../modules/15_MCP_GATEWAY.md) | MCP-002 | PK14/M3 |
| ENG-011 | 供应商权益与稀缺配额 | v1.2 审核增量建议 / D | P1/B | [09](../modules/09_INTELLIGENCE_RESOURCES.md) | INT-003 | PK14/M3 |
| ENG-012 | 责任交接协议 | v1.2 审核增量建议 / D | P1/B | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | ORG-003 | PK10/M2 |
| ENG-013 | 经营规则确定性执行 | v1.2 审核增量建议 / D | P1/B | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | GOV-002 | PK15/M4 |
| ENG-014 | 自研生产/开发/恢复隔离 | v1.2 审核增量建议 / D | P1/B | [34](../modules/34_EVOLUTION_SUPPLY_CHAIN.md) | GOV-003 | PK13/M4 |
| FND-001 | 独立性按风险分级：创始人终审高风险与发布规则，日常验收由不同模型/供应商的验收 Agent，独立性最低判定条件 | v1.3 创始人决策（决策记录 D1） / U | P0/A | [33](../modules/33_ORGANIZATION_OPERATIONS.md) | — | PK10/M2 |
| FND-002 | 能力研发为独立根任务：创始人立项、单独批预算、本人验收，与业务任务只用引用关联 | v1.3 创始人决策（决策记录 D2） / U | P1/A | [04](../modules/04_TASK_PROTOCOL.md) | — | PK10/M2 |
| FND-003 | 运营反馈闭环 MVP：同账号前后对比，闭环可追溯且创始人分钟数下降两条为通过 | v1.3 创始人决策（决策记录 D3） / U | P0/A | [32](../modules/32_MVP.md) | FND-005,FND-006,FND-004 | PK14/M3 |
| FND-004 | 创始人每周分钟上限：计时统计、每周汇总对比、超限提出简化方案 | v1.3 创始人决策（决策记录 D4） / U | P0/A | [27](../modules/27_FOUNDER_CONSOLE.md) | — | PK09/M1 |
| FND-005 | 四级调整权限：升降级、阈值由创始人锁定、试探性改动走第 2 级 | v1.3 创始人决策（决策记录 D5、D8） / U | P0/A | [20](../modules/20_EVOLUTION.md) | FND-006 | PK12/M3 |
| FND-006 | 运营经验记录：证据、状态（待观察/已成立/已撤回）、使用记录、不可删除 | v1.3 创始人决策（决策记录 D5） / U | P0/A | [12](../modules/12_MEMORY.md) | — | PK12/M3 |
| FND-007 | 能力采购 Agent：搜索、沙盒试跑、候选登记、创始人批准、启用 | v1.3 创始人决策（决策记录 D6） / U | P0/A | [34](../modules/34_EVOLUTION_SUPPLY_CHAIN.md) | REV-011,ENG-010 | PK14/M3 |
