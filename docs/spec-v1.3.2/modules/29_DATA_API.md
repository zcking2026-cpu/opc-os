# 统一数据模型、API 与事件契约

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 统一标识与时间

实体用不透明全局 ID 加 company_id，禁止从 ID 猜权限。version 为聚合单调版本，content_hash 指不可变字节；request_id 是调用关联，idempotency_key 是业务去重，不混用。event/ingestion/valid/observed/processed/deadline 分别记录事实发生、接收、有效、观察、处理、截止时间；所有存储用带时区时间，展示 Asia/Shanghai，顺序依赖版本而非客户端时钟。

关系包括 organization parent、task dependency/parent/return、identity home_org、run manifest、step lease、action approval/reservation、artifact dependency、memory provenance；它们是不同图。每个表有 owner_module，其他模块通过契约写入，模块化单体也不随意跨表更新。

## API 约定

拟议内部 API 采用 /v1/tasks、/runs、/steps:claim、/actions:prepare、/actions:commit、/approvals、/budget:reserve、/artifacts、/capabilities:discover、/stops。变更提交 expected_version，冲突不自动覆盖；list 接口游标分页并按权限过滤。错误返回 code/retryable/detail_ref/current_version/correlation_id；重试前判断幂等与外部状态。

事件采用 [EventEnvelope 与订阅恢复协议](../specifications/EVENT_PROTOCOL.md)。Outbox 内部 `source_sequence` 与公开订阅 `stream_sequence` 分开。过滤规则变化时显式重建授权基线；可重建投影可用快照，Action、费用等事实逐笔对账后才可推进。DLQ 复投保留 event_id 与处理历史。

## 工程交付与依赖

建议阶段：A；责任角色：数据契约维护者（尚未指派）；逻辑依赖：kernel。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M29：乱序与重复事件不重复记费用；旧 schema Run 可读且不改变历史批准；跨模块直接写权威状态被代码边界检查发现。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [CORE_DATA_MODEL.md](../specifications/CORE_DATA_MODEL.md)
- [STATE_MACHINE.yaml](../specifications/STATE_MACHINE.yaml)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/README.md) 细化为准，禁止执行者自行解释冲突。

M1 的现行路径以 [OpenAPI](../engineering/OPENAPI.yaml) 为准。`result_ref` 查询和订阅基线恢复见 [读取与恢复](../engineering/READ_AND_RECOVER.md)。
