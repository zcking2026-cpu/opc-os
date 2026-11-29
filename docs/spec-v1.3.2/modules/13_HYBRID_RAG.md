# Hybrid RAG 与知识生命周期

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 检索路径

query plan 解析 intent/entity/time/purpose，按 company 和 ACL 在数据源先过滤。多路关键词/向量为基础候选，图/SQL/API 按需；合并去重可用 RRF 候选算法，参数须评测，重排同时考察相关性、时效、证据等级、反例和来源多样性。检索返回 chunk_id、source/hash/version、有效时间、置信信息和访问范围，模型引用必须能回到原片段。

精确余额/授权/最新任务状态直接走权威 API/SQL，不通过语义相似度决定。二次检索只为明确证据缺口，在 round/token/time/cost 上限内追加；不足返回 RETRIEVAL_INSUFFICIENT 并说明缺口。跨语言和多模态建立独立基准，不能假设英文 embedding 在中文同样有效；PostgreSQL FTS 不默认等于 BM25。

## 采集与迁移

采集→解析→清洗→分类→切片→索引，保存原文权利、来源、解析器和 embedding 版本。双 embedding 迁移以独立 index_version 并行回填、采样核对、切换指针和退役；不能混合不兼容向量。删除须覆盖源副本、chunk、索引、cache 与受控备份生命周期，记录完成范围。

有效时间表示事实生效区间，记录时间表示系统知道它的时间；历史回放必须限定当时可知数据，避免未来泄漏。评测同时测 recall、证据精度、引用正确率、时效、ACL、中文效果、延迟和全成本，不能仅测向量相似度。

## 工程交付与依赖

建议阶段：A；责任角色：检索维护者（尚未指派）；逻辑依赖：memory,context,security。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M13：混入同词不同租户片段与未来资料，候选阶段不可泄漏；切换 embedding 后相同评测集与旧索引做对照。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [COGNITIVE_CONTRACT.md](../specifications/COGNITIVE_CONTRACT.md)
