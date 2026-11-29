# Self-Evolving OPC OS v1.3.2-draft

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

本包是重新整理的中文工程设计候选基线，可直接用于 Git 管理及 Codex 任务拆分；不是源代码或运行系统。

**v1.3.2 三项修订：** [发布、退款和时间验收](REVISION_NOTES.md) · [本版验证结果](DOCUMENT_VERIFICATION.md)。

**v1.3.1 工程修订入口：** [问题处理对照表](engineering/ENGINEERING_REVIEW.md) · [局部验证记录](DOCUMENT_VERIFICATION.md)。v1.3 创始人决策不变；本包不是生产部署包。

1. [总体设计书](MASTER_DESIGN.md) — 项目愿景、总体架构、全链路和分期。
2. [统一阅读版](READING_EDITION.md) — v1.2 历史阅读快照，实施以现行分拆文件为准。
3. [核心状态机](specifications/STATE_MACHINE.md) / [YAML](specifications/STATE_MACHINE.yaml)、[核心数据](specifications/CORE_DATA_MODEL.md)、[递归预算](specifications/HIERARCHICAL_BUDGET.md)、[加权智能](specifications/WEIGHT_POLICY.md)、[威胁模型](specifications/THREAT_MODEL.md)、[认知契约](specifications/COGNITIVE_CONTRACT.md)。
4. [需求登记](specifications/REQUIREMENTS_REGISTRY.md)、[验收](specifications/ACCEPTANCE_MATRIX.md)、[追溯CSV](specifications/TRACEABILITY_MATRIX.csv)、[编号迁移](architecture/WGT_ID_MIGRATION.md)。
5. [ADR](architecture/ARCHITECTURE_DECISIONS.md)、[缺口](architecture/ARCHITECTURE_GAPS.md)、[路线](planning/ROADMAP.md)、[风险](architecture/RISK_REGISTER.md)、[未决问题](architecture/OPEN_QUESTIONS.md)。
6. [来源与审查限制](SOURCE_LEDGER.md)、[本版文档检查](DOCUMENT_VERIFICATION.md)。

原稿全部保存在 `sources/v1.0-original.zip`，历史来源和之前审查仍保留。当前规范以本包模块及 v1.2、v1.3 明确细化为准，编号只按迁移表理解。原审查不是本版实测。本包未实现产品或验证真实供应商接口；参考模型与候选数据库的局部验证另列于验证报告，尚未取得创始人冻结批准。建议M0先做详细契约、状态机原型与安全边界测试，再并行研发；Git提交、发布及许可证由用户决定。


## 全书审查入口

从 [全书审查与业务主线](SYSTEM_REVIEW.md) 开始阅读。

## v1.3 创始人决策修订

本版依据创始人 2026-11-27 确认的决策修订：第一版 MVP 改为运营反馈闭环（以自媒体为第一个验证业务），新增能力采购 Agent 与四级调整权限，独立性按风险分级，HR 动态派生与 Codex 自研推迟到第二阶段。各轮修订历史（含 v1.2 的派发、订阅、来源撤回、预算、返工、失租恢复等契约修订）统一见 [修订说明](REVISION_NOTES.md)。

## 工程入口
优先阅读 [工程规范](engineering/README.md)、[依赖复核](engineering/DEPENDENCY_REVIEW.md)、[门禁](engineering/GATE_TESTS.md)。完整原 v1.1 包存于 `sources/v1.1-original.zip`；原有概要未覆盖的高级部分仍有效，发生冲突必须依据明确的 v1.2/v1.3 修订与评审，不得自行解释。
