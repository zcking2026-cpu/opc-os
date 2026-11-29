# Model Gateway、Router 与供应商适配

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 边界与拟议接口

Router 评估选择 Execution Profile；Gateway 执行已授权选择，不自行放宽数据策略。内部调用 invoke(request_id,profile_ref,input_refs,output_schema,token_limit,deadline,data_policy,reservation_ref) 返回 response_ref、usage、finish_reason、provider_request_id。stream 可分块，最终完整性和 Schema 校验失败返回 INVALID_OUTPUT，不能把部分响应标为正式产物。

ModelAdapter.describe 声明工具调用、结构输出、多模态、上下文、推理参数、地域、保留政策、取消与计量支持；不支持的选项不得静默模拟。凭证从 vault 取得短期引用，日志只记脱敏 request_id。每次调用附模型与适配器版本，供应商 model alias 变化作为漂移事件。

## 故障与计费

超时分类 MODEL_TIMEOUT；供应商限流触发退避和熔断，切换候选必须重新满足原权限/质量/预算/地域约束。流中断可能已计费，使用账单对账；usage 不可得保留估计与未结算标识。取消请求和停止计费分别确认。输出缓存仅限允许的数据、配置和用途，模型输出不缓存真实副作用。特定供应商接口、模型名与价格未在本设计中选定，接入前查官方资料并实测。

## 工程交付与依赖

建议阶段：A；责任角色：模型接入维护者（尚未指派）；逻辑依赖：security,economics。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M10：适配器不支持推理强度时拒绝该 profile；切换供应商不得泄漏受地域限制的数据；截断输出不成为已验证 Artifact。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [WEIGHT_POLICY.md](../specifications/WEIGHT_POLICY.md)
- [THREAT_MODEL.md](../specifications/THREAT_MODEL.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。
