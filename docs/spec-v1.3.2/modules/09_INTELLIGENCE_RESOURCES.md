# 共享智能资源池与能力投资

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 池与配额

IntelligencePool 以 provider/model_family/region/hardware 为维度声明吞吐、并发、费用、能力与数据限制。Reservation 同时引用钱、模型请求、GPU 时间和外部运行槽；组织有 minimum_share、burst_limit、emergency_reserve，所有值待业务负载标定。高性能稀缺资源优先处理关键判断、瓶颈和未知任务，保底与应急不可被低价值批量任务耗尽。

## 批处理、缓存、硬件亲和性

BatchGroup 只聚合同 schema、模型配置、地域、敏感级和截止兼容的任务，保持每个子任务独立权限与成本。PrefixCacheKey 包含模型/提示/数据版本、company、授权摘要和目的；缓存失效不能由命中率目标否决。本地/云 affinity 同时考虑权重加载、KV/cache、数据传输和冷启动成本，不因本地便宜突破数据隔离。

## 投资口径

当期交付推理、检索和审核列内部 OPEX；开发工具/Skill/知识的费用可另列能力投资分析，但不自动形成法定会计资产。Financial/Intelligence/Knowledge/Automation 四资本是内部管理视角，互相转换通过可追溯事件，不铸造虚拟收益。

Intelligence ROI = (可归因的增量净价值−智能投资全成本)/智能投资全成本；投入为零报告不适用，价值尚未兑现分预计与实际。统一核心指标为单位可验证价值成本，价值不可统一货币化时分业务质量单位报告。硬件扩容与模型升级分别做对照，不能把扩容吞吐提升当推理质量提升。

## 工程交付与依赖

建议阶段：B；责任角色：资源与经营维护者（尚未指派）；逻辑依赖：scheduler,weights,economics。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M09：应急事件与批量分类同时进入，保底可用；跨地域批处理被拒；将预计资产收益与到账资金分别显示。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [WEIGHT_POLICY.md](../specifications/WEIGHT_POLICY.md)
- [HIERARCHICAL_BUDGET.md](../specifications/HIERARCHICAL_BUDGET.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/BUDGET_ACCOUNTING_SPEC.md) 细化为准，禁止执行者自行解释冲突。
