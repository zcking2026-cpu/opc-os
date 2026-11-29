# v1.3.2 工程基线候选

本目录是 M0 详细工程设计候选，不是产品实现。优先级：系统宪法和有效治理政策 > 已批准 ADR > 本轮明确修订的工程契约及机器可读规范 > 原模块概要。冲突须阻塞并登记，不得靠 Agent 自行选边。下述 DDL、API、Schema 与参考算法只覆盖 M0/M1 最小闭环；高级业务、RAG、组织等仍由原模块保留设计边界。未获冻结批准，未运行真实系统。

- [任务准入与独立验收](TASK_ADMISSION_AND_ACCEPTANCE.md)、[授权读取与恢复](READ_AND_RECOVER.md)、[组织控制](ORG_CONTROL_CASES.md)。
- [派发与恢复](DISPATCH_ATTEMPT_PROTOCOL.md)、[跨实体不变量](CROSS_ENTITY_INVARIANTS.yaml)
- [预算核算](BUDGET_ACCOUNTING_SPEC.md)、[晚到外部事实](FACT_INGESTION_PROTOCOL.md)、[权重算法](WEIGHT_SCORING_ALGORITHM.md)
- [数据库](CORE_SCHEMA.sql)、[事务锁序](TRANSACTIONS.md)、[接口](OPENAPI.yaml)、[Schemas](schemas/)
- [开发依赖](DEVELOPMENT_DAG.yaml)、[验收门禁](GATE_TESTS.md)、[专项扩展](P1_PROTOCOLS.md)
- `python -m unittest discover -s engineering/tests -v` 仅运行纯 Python 参考模型；生产集成测试另行实施。

[账单接收、分摊和冲正](BILL_ALLOCATION_PROTOCOL.md) 定义费用事实和财务归属的命令与数据约束。

**空库安装顺序**：核心 `CORE_SCHEMA.sql` → 财务 `BILLING_EXTENSION.sql` → 授权流 `EVENT_RECOVERY.sql`。不得在已有业务库直接重建。复核范围及证据分层见 [工程修订对照](ENGINEERING_REVIEW.md)。

[包级静态校验](tests/check_revision.py)核对五处需求、阻塞依赖、状态可达性、OpenAPI、镜像 JSON Schema 与活动文档链接。所有数据库夹具只用于独立空库。
