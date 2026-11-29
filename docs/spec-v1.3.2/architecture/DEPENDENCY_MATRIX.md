# 模块依赖、写入边界与32领域覆盖

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

每行覆盖模块正文、公共数据/API/异常/安全和独立验收。依赖为逻辑调用/数据关系，不是部署/编译顺序；认知与调度反馈通过版本化事件，避免同步循环。

| 领域 | 责任角色 | 依赖 | 阶段 | 规范/验收 |
|---|---|---|---|---|
| M01 愿景、宪法与人类主权 | 创始人 | kernel | A | [规范](../modules/01_CONSTITUTION.md) / AC-M01 |
| M02 确定性内核与不变量 | 内核维护者 | security,economics | A | [规范](../modules/02_KERNEL.md) / AC-M02 |
| M03 递归组织、服务目录与跨组织协作 | 组织治理者 | kernel,task | A | [规范](../modules/03_ORGANIZATION.md) / AC-M03 |
| M04 目标、任务契约、消息与状态机 | 任务引擎维护者 | kernel,organization | A | [规范](../modules/04_TASK_PROTOCOL.md) / AC-M04 |
| M05 Agent 身份、AEE、Harness 与 Supervisor | 运行时维护者 | kernel,task,context | A | [规范](../modules/05_AGENT_RUNTIME.md) / AC-M05 |
| M06 HR、Blueprint、Compiler 与生命周期 | HR 与配置维护者 | runtime,evaluation,security | A | [规范](../modules/06_HR_COMPILER.md) / AC-M06 |
| M07 四层调度与联合资源准入 | 调度维护者 | kernel,weights,economics | A | [规范](../modules/07_SCHEDULER.md) / AC-M07 |
| M08 Agent 与模型权重、最小必要智能 | 认知策略维护者 | evaluation,model_gateway,scheduler | A | [规范](../modules/08_WEIGHTED_INTELLIGENCE.md) / AC-M08 |
| M09 共享智能资源池与能力投资 | 资源与经营维护者 | scheduler,weights,economics | B | [规范](../modules/09_INTELLIGENCE_RESOURCES.md) / AC-M09 |
| M10 Model Gateway、Router 与供应商适配 | 模型接入维护者 | security,economics | A | [规范](../modules/10_MODEL_GATEWAY.md) / AC-M10 |
| M11 八层上下文与认知连续性 | 上下文维护者 | memory,rag,security | A | [规范](../modules/11_CONTEXT.md) / AC-M11 |
| M12 分层记忆、信念与来源反向影响 | 知识治理者 | artifact,security | B | [规范](../modules/12_MEMORY.md) / AC-M12 |
| M13 Hybrid RAG 与知识生命周期 | 检索维护者 | memory,context,security | A | [规范](../modules/13_HYBRID_RAG.md) / AC-M13 |
| M14 Execution RAG 与协作经验 | 执行经验维护者 | rag,evaluation,weights | B | [规范](../modules/14_EXECUTION_RAG.md) / AC-M14 |
| M15 MCP-first 能力网关 | 能力接入维护者 | kernel,security,artifact | A | [规范](../modules/15_MCP_GATEWAY.md) / AC-M15 |
| M16 Codex 等外部运行环境适配 | 研发执行维护者 | mcp_gateway,runtime,security | A | [规范](../modules/16_RUNTIME_ADAPTERS.md) / AC-M16 |
| M17 Action Ledger、幂等与 Saga | 副作用控制维护者 | kernel,mcp_gateway | A | [规范](../modules/17_ACTION_WORKFLOW.md) / AC-M17 |
| M18 Skill、Tool、Workflow 与能力组合 | 能力资产维护者 | artifact,evolution,mcp_gateway | A | [规范](../modules/18_SKILL_CAPABILITY.md) / AC-M18 |
| M19 交付物、企业资产与引用 | 资产维护者 | security,data | A | [规范](../modules/19_ARTIFACTS.md) / AC-M19 |
| M20 进化、实验、复杂度与知识治理 | 进化维护者 | evaluation,skill,artifact,security | B | [规范](../modules/20_EVOLUTION.md) / AC-M20 |
| M21 预算、成本、现金流与经营核算 | 经营账本维护者 | kernel,artifact | A | [规范](../modules/21_ECONOMICS.md) / AC-M21 |
| M22 客户、市场、销售、支持与承诺 | 业务负责人 | organization,economics,security | B | [规范](../modules/22_BUSINESS.md) / AC-M22 |
| M23 权限、隔离、凭证与不可信输入 | 治理与安全维护者 | kernel,organization | A | [规范](../modules/23_SECURITY.md) / AC-M23 |
| M24 可靠性、停止、降级与灾备 | 运行治理维护者 | kernel,actions,observability | A | [规范](../modules/24_RELIABILITY.md) / AC-M24 |
| M25 独立评测、抽检与端到端验收 | 独立验收者 | artifact,economics,weights | A | [规范](../modules/25_EVALUATION.md) / AC-M25 |
| M26 模拟、调试、反事实与历史回放 | 实验维护者 | evaluation,data,security | C | [规范](../modules/26_REPLAY.md) / AC-M26 |
| M27 创始人控制台与实时干预 | 创始人体验维护者 | task,security,observability | B | [规范](../modules/27_FOUNDER_CONSOLE.md) / AC-M27 |
| M28 事件、监控、审计与可观测性 | 可观测性维护者 | kernel,data | A | [规范](../modules/28_OBSERVABILITY.md) / AC-M28 |
| M29 统一数据模型、API 与事件契约 | 数据契约维护者 | kernel | A | [规范](../modules/29_DATA_API.md) / AC-M29 |
| M30 插件、组织蓝图、自举与恢复 | 平台扩展维护者 | security,artifact,hr | C | [规范](../modules/30_PLUGINS_BOOTSTRAP.md) / AC-M30 |
| M31 部署边界、候选栈与迁移 | 工程与运维维护者 | kernel,data,reliability | A | [规范](../modules/31_DEPLOYMENT.md) / AC-M31 |
| M32 纵向 MVP、实验与阶段路线 | 业务与工程负责人 | all | A | [规范](../modules/32_MVP.md) / AC-M32 |

最小纵切不依赖全表建成：M1 的硬前置是 M01/M02/M04/M05/M10/M15/M17/M19/M21/M23/M24/M25/M28/M29 的必要子集，加 M07 基础 Step claim 与 M30 独立自举；M2 加 M03/M06 最小组织与派生；M3 加 M18/M20 最小提炼/独立晋升/停用。完整智能资源池、策略学习、商业/蓝图和模拟可后置。旧 SCH-002/003 的 B 指高级多资源/策略匹配，Step资格和静态画像必要子集必须在M1存在。


## v1.1 新增领域
| 模块 | 依赖 | 验收 |
|---|---|---|
| M33 组织经营、决策与主动工作 | M03/M04/M08/M21/M22/M27 | REV-006..009、REV-013 |
| M34 统一能力与软件供应链/变更治理 | M15/M16/M18/M19/M20/M23 | REV-010..012、REV-015..016 |
