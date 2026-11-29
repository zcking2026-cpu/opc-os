# 权限、隔离、凭证与不可信输入

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 有效权限

有效权限是 org/role/task/current_grant/完整委派链的限制性交集，再受数据返回范围、用途、地域和时间约束。服务方有读取权不代表请求方可获原始数据，返回时重新检查 source principal 与 return scope，防混淆代理。company_id 必须跨数据库行、对象、检索、缓存、日志、运行环境和评测一致。

Grant(grant_id,subject,capability,resource_scope,purpose,limits,expires_at,parent_grant,revocation_epoch)；方向发布授权是一种限定范围、次数与期限的长期 Grant，规则见 [M33](33_ORGANIZATION_OPERATIONS.md)；Approval 绑定版本/hash、动作、目标、额度、次数、有效期与批准主体，改参或改版本使旧批准不可复用。Read/Prepare/Execute/Validate/Commit/Publish/Revoke 分离。高能力、高 trust、高优先级从不授予 authority。

## 凭证、网络和恢复

凭证由 vault 引用与短期下发，rotation/redaction/revocation 有独立审计。撤权推送失效并在提交前读权威状态；独立应急身份和恢复通道不依赖正在故障的 Agent。sandbox 文件、进程、egress 和外部程序子调用受同样限制；能力不足的隔离不能标为安全完成。

## 输入与数据面

网页、邮件、MCP 描述、RAG、Skill 候选和代码都是不可信数据；与控制指令分通道，工具许可独立检查。模型、embedding、缓存、日志、回放和评测均检查授权与敏感性。外部入口先认证、签名/防重放、去重和准入。rights metadata 保存来源许可、目的、保留与删除要求；具体法律与平台要求进入接入 ADR 再查证。

## 工程交付与依赖

建议阶段：A；责任角色：治理与安全维护者（尚未指派）；逻辑依赖：kernel,organization。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M23：跨组织代理请求、跨公司缓存、恶意网页、凭证日志泄漏、审批改参逐项负测；看实际拦截证据而非模型自评。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 实时数据释放控制（SR-05）

模型上传、工具及其子调用、跨组织返回、缓存命中、流式转发和产物读取或导出均通过 [DataReleaseGate](../specifications/DATA_RELEASE_PROTOCOL.md)。实际释放前核对当前 Grant 与接收方政策，并权威解析全部原始来源及派生链。撤回、缺证、代际不符或权威状态无法查证时阻断受影响数据。异步通知负责清理和重验。


来源被撤回、来源授权到期或无法取得当前source_status/source_authorization_epoch时，涉及数据的出口fail-closed，不因grant仍有效或异步失效事件未到而放行。异步反向失效负责回收与重新验证，实时出口以权威源状态为准；流式输出按可控分块边界重查，已经发送部分记录为数据释放事实并按事故政策处置。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [THREAT_MODEL.md](../specifications/THREAT_MODEL.md)
