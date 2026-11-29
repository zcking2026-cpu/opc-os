# Codex 等外部运行环境适配

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 逻辑协议与能力声明

**定位。** Codex 是能力库中的一个 MCP，按 [M34](34_EVOLUTION_SUPPLY_CHAIN.md) 的能力采购流程接入（沙盒试跑、候选登记、创始人批准）。第一版只登记，用它做自主研发属于第二阶段。本模块的适配契约同样适用于其他外部运行环境。

拟议统一方法 describe/start/status/events/checkpoint/resume/cancel/artifacts/usage/health/cleanup。每项返回 supported/unsupported/unknown 及语义，例如 cancel_ack 不代表 stopped，resume 是原进程续跑还是从结构化 checkpoint 新建。这里是 OPC 适配契约，不能据此声称 Codex 或其他产品存在同名官方接口。具体 SDK/CLI/服务接口与许可证待官方核查及实测。

start(command_ref,input_refs,manifest_ref,sandbox_ref,idempotency_key) 返回 external_task_id；status 返回状态、最后事件游标、资源和费用确认程度；events 支持可续传游标或明确标注缺口；artifacts 返回内容 hash 和路径范围。checkpoint 不支持时只能持久化 OPC 观察状态，不能承诺精确恢复外部进程。

## 研发工作流

每次研发任务隔离 worktree/工作目录、凭证与网络，记录基线 commit、依赖锁、改动和测试报告。研发 Agent 经网关控制 Codex 等程序，产物由独立验证器在干净环境验收。源码、测试和报告注册为 Artifact；研发成功不自动合并、部署或上线。

外部 Codex 子调用必须继承预算、egress、数据与凭证限制，无法可靠约束时只允许低风险隔离试用。cleanup 先确认产物已保存和外部任务结束；失联状态不释放全部费用预留。

## 工程交付与依赖

建议阶段：A；责任角色：研发执行维护者（尚未指派）；逻辑依赖：mcp_gateway,runtime,security。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M16：探测每项生命周期能力并记录环境版本；模拟 start 回执丢失和 cancel 不终止，保留 UNKNOWN 与隔离资源。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## start回执丢失且无外部ID（SR-08）

OPC在start前持久化 client_request_key、受控进程/工作目录句柄与动作意图。Adapter必须能按客户端键查询启动结果，或由受控进程监督器持久查询已启动任务；即使external_task_id未返回也先核实。两者都不支持时start为UNKNOWN，禁止创建第二个潜在运行。若无法满足此最小核实契约，只允许无敏感输入和无外部写的限定试用，不能宣称真实Codex闭环已满足M0。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [THREAT_MODEL.md](../specifications/THREAT_MODEL.md)
- [34_EVOLUTION_SUPPLY_CHAIN.md](../modules/34_EVOLUTION_SUPPLY_CHAIN.md)
