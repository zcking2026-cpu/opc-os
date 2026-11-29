# MCP-first 能力网关

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 注册与发现

ToolDescriptor 包含 tool_id/version/schema_hash、input/output_schema、required_permission、data_policy、cost_estimator、rate_limit、timeout、idempotency、reversibility、status_query、compensation、dependencies、owner、SLA。discover 先过滤权限再检索能力，不能通过工具描述诱导授予权限。Schema 更新产生新版本，旧 Run 固定已解析版本；不兼容返回 TOOL_SCHEMA_CHANGED。

MCP-first 表示优先统一通过网关发现、鉴权、审计、限流和计费。内核内部的确定性调用可用直接函数/受控 API，其他协议通过 Adapter，必须维持相同策略边界，不为每个数据库事务增加 MCP 往返。

## 调用与隔离

invoke 必须有 task/run/step/action、trace、grant/approval/reservation、参数 hash 和 deadline。网关先 Prepare 记录，再检查 Execute 和提交资格；工具不得拿到内核管理凭证。输出校验 Schema、数据返回范围和 Artifact 权利元数据。注册并不等于可生产执行，ACTIVE 要有独立验证与有效授权。由能力采购 Agent 从外部接入的 MCP，登记后状态为“候选”：候选不能被业务任务调用，网关对候选的 invoke 一律拒绝；只有创始人看完评估报告批准后，才转为可用并发放限定范围的凭证，见 [M34](34_EVOLUTION_SUPPLY_CHAIN.md)。

每工具和组织限流、熔断、依赖健康探测，服务不可用返回 TOOL_UNAVAILABLE 并提供有限重试条件。工具描述、外部网页和返回文本均是不可信输入，不能改写系统政策。

## 工程交付与依赖

建议阶段：A；责任角色：能力接入维护者（尚未指派）；逻辑依赖：kernel,security,artifact。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M15：旧 Schema Run 不静默升级；未注册、越权、超限调用拒绝；工具返回嵌入恶意指令不取得内核许可。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [THREAT_MODEL.md](../specifications/THREAT_MODEL.md)
- [34_EVOLUTION_SUPPLY_CHAIN.md](../modules/34_EVOLUTION_SUPPLY_CHAIN.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。
