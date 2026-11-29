# 交接摘要逐项覆盖与旧稿交叉核对

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

本表按当前用户交接拆为 42 项，细项完整保存在 HND 需求正文。T/P1/P2 栏仅报告指定关键词的字面命中，用于定位候选段落，不能证明全部子功能已在旧稿覆盖，更不是用户批准证据。每项以 H 为保留依据，以新模块与验收为设计落点。早期原文无游标时不虚构恢复。

（v1.3 说明：本表是对原交接的历史覆盖核对。HND-037、HND-038 已按创始人决策改写，现行内容以需求登记册为准。）

| HND | 交接主题 | 检索词 | T/P1/P2 字面命中 | 本包设计落点 |
|---|---|---|---|---|
| HND-001 | 原始经营方向 | OPC | 是/是/是 | [M01](modules/01_CONSTITUTION.md) |
| HND-002 | 递归组织与共同上级 | 共同上级 | 未命中/未命中/是 | [M03](modules/03_ORGANIZATION.md) |
| HND-003 | HR 与研发闭环 | HR | 是/是/是 | [M06](modules/06_HR_COMPILER.md) |
| HND-004 | MCP 与知识能力方向 | MCP-first | 是/是/是 | [M15](modules/15_MCP_GATEWAY.md) |
| HND-005 | 最新智能权重方向 | 权重 | 是/未命中/未命中 | [M08](modules/08_WEIGHTED_INTELLIGENCE.md) |
| HND-006 | 内核四平面与九层 | 内核 | 是/是/是 | [M02](modules/02_KERNEL.md) |
| HND-007 | 独立关系与服务目录 | 服务 | 是/是/是 | [M03](modules/03_ORGANIZATION.md) |
| HND-008 | 消息信封与任务契约 | envelope | 未命中/未命中/是 | [M04](modules/04_TASK_PROTOCOL.md) |
| HND-009 | 目标版本与运行状态 | Run | 是/是/是 | [M04](modules/04_TASK_PROTOCOL.md) |
| HND-010 | 并发可靠性与副作用 | UNKNOWN | 是/是/是 | [M17](modules/17_ACTION_WORKFLOW.md) |
| HND-011 | Agent 编译与 HR 分工 | Compiler | 是/是/是 | [M06](modules/06_HR_COMPILER.md) |
| HND-012 | Harness 与监督 | Harness | 是/是/是 | [M05](modules/05_AGENT_RUNTIME.md) |
| HND-013 | AEE 迁移与调试 | AEE | 是/未命中/未命中 | [M05](modules/05_AGENT_RUNTIME.md) |
| HND-014 | 四层与多资源调度 | 调度 | 是/是/是 | [M07](modules/07_SCHEDULER.md) |
| HND-015 | 调度经济与复用 | 成本 | 是/是/是 | [M07](modules/07_SCHEDULER.md) |
| HND-016 | 独立画像与任务分类 | 置信 | 是/是/是 | [M08](modules/08_WEIGHTED_INTELLIGENCE.md) |
| HND-017 | Profile 与全成本 | Execution Profile | 是/未命中/未命中 | [M08](modules/08_WEIGHTED_INTELLIGENCE.md) |
| HND-018 | 智能预算与例外管理 | Execution Package | 是/未命中/未命中 | [M08](modules/08_WEIGHTED_INTELLIGENCE.md) |
| HND-019 | 权重评测与治理 | 评测 | 是/是/是 | [M25](modules/25_EVALUATION.md) |
| HND-020 | 共享池与软硬件 | 资源 | 是/是/是 | [M09](modules/09_INTELLIGENCE_RESOURCES.md) |
| HND-021 | 智能经济与四资本 | 资本 | 是/未命中/未命中 | [M09](modules/09_INTELLIGENCE_RESOURCES.md) |
| HND-022 | 上下文八层 | 上下文 | 是/是/是 | [M11](modules/11_CONTEXT.md) |
| HND-023 | 记忆与信念治理 | 记忆 | 是/是/是 | [M12](modules/12_MEMORY.md) |
| HND-024 | 混合与执行检索 | RAG | 是/是/是 | [M13](modules/13_HYBRID_RAG.md) |
| HND-025 | 知识数据生命周期 | 知识 | 是/是/是 | [M13](modules/13_HYBRID_RAG.md) |
| HND-026 | 网关与外部适配 | Adapter | 是/是/是 | [M16](modules/16_RUNTIME_ADAPTERS.md) |
| HND-027 | 能力与交付物 | Skill | 是/是/是 | [M18](modules/18_SKILL_CAPABILITY.md) |
| HND-028 | 统一契约错误时间迁移 | schema | 是/是/是 | [M29](modules/29_DATA_API.md) |
| HND-029 | 权限审批与凭证 | 权限 | 是/是/是 | [M23](modules/23_SECURITY.md) |
| HND-030 | 数据与入口安全 | 隔离 | 是/是/是 | [M23](modules/23_SECURITY.md) |
| HND-031 | 权利与客户承诺 | 客户 | 是/是/未命中 | [M22](modules/22_BUSINESS.md) |
| HND-032 | 停止降级灾备 | 停止 | 是/是/是 | [M24](modules/24_RELIABILITY.md) |
| HND-033 | 测试与批量影响 | 测试 | 是/是/是 | [M25](modules/25_EVALUATION.md) |
| HND-034 | 财务与市场经营 | 预算 | 是/是/是 | [M21](modules/21_ECONOMICS.md) |
| HND-035 | 注意力与认知周期 | 创始人 | 是/未命中/是 | [M27](modules/27_FOUNDER_CONSOLE.md) |
| HND-036 | 受控进化与自举 | 进化 | 是/是/是 | [M20](modules/20_EVOLUTION.md) |
| HND-037 | 真实纵向MVP | MVP | 是/是/是 | [M32](modules/32_MVP.md) |
| HND-038 | 对照与性能口径 | A/B/C | 未命中/是/是 | [M25](modules/25_EVALUATION.md) |
| HND-039 | 候选栈与检索 | PostgreSQL | 未命中/是/是 | [M31](modules/31_DEPLOYMENT.md) |
| HND-040 | 分期与提前固定 | 阶段 | 是/是/是 | [M32](modules/32_MVP.md) |
| HND-041 | 覆盖与审查 | 架构 | 是/是/是 | [M29](modules/29_DATA_API.md) |
| HND-042 | 文档可追溯与边界 | 来源 | 是/是/是 | [M29](modules/29_DATA_API.md) |

## 人工核对结论

P1/P2 确认已有内核、四平面、递归、任务、HR、Context/RAG、MCP 和安全方向；本包不把其二手表述提升为原文。T 可直接核对 INT-001..014 与 SCH/EVA/GOV/EVO/ECO-EXT 表，新权重和 32 项架构缺口比 P2 更完整。v1.0 重建的 12 项已迁至 WGT-R-001..012，v1.1 据当轮对话表恢复 WGT-001..012。冻结前由认知维护者补录可定位的原表凭证，逐号核对后提交创始人复核。见 [迁移记录](architecture/WGT_ID_MIGRATION.md)。H 优先保留当前用户指定内容：八层名称、AEE 十空间、全部错误码与时间、财务和权利约束已补入模块/数据契约。九层原名不全，采用本包覆盖映射且标 N。

“交接已登记”只表示本次给定内容已映射，不能保证未知历史或未来需求零遗漏。新源码、完整早期导出、实际接口、负载、威胁模型、市场/客户合同仍可能产生新需求。持续更新 ARCHITECTURE_GAPS，禁止用本表宣称系统已建成。
