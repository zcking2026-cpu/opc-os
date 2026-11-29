# 统一错误分类

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

错误信封为 code/retryable/detail_ref/correlation_id/current_version/external_state/usage_pending。retryable 必须结合动作幂等和远端状态，不能仅按 HTTP 状态重发。

| code | 处理契约 |
|---|---|
| MODEL_TIMEOUT | 有限重试/熔断，已计费仍对账 |
| CAPABILITY_INSUFFICIENT | 诊断后申请兼容 profile，禁止自动提权 |
| CONTEXT_OVERFLOW | 分页/压缩/拆分或换兼容模型 |
| RETRIEVAL_INSUFFICIENT | 有界补检，缺口上报 |
| INVALID_OUTPUT | 保留原产物，有限修复且重验 |
| TOOL_UNAVAILABLE | 探测健康和有限退避 |
| TOOL_SCHEMA_CHANGED | 冻结版本或显式迁移后重编译 |
| PERMISSION_DENIED | 拒绝并申请明确授权，不能重试绕过 |
| BUDGET_EXCEEDED | 阻止新准入，结算已发生费用 |
| DATA_CONFLICT | 刷新权威版本，不能盲覆盖 |
| TASK_OBSOLETE | 停止旧计划新动作并核实在途 |
| EXTERNAL_STATE_UNKNOWN | 先查询或人工核实，禁自动重发副作用 |
| SECURITY_VIOLATION | 隔离停止并保留证据 |
| NO_FEASIBLE_PROFILE | 解释硬过滤淘汰原因并升级 |

错误详情脱敏但保留诊断引用。所有重试计费、计步、计入失败分母；权限与预算失败不得由更强模型“解决”。


## v1.2 扩展
`RESOURCE_BUSY` 暂时无资源，等待/有界重新准入；`INVALID_REQUEST` Schema或输入不合法，修正后新命令；`STALE_LEASE` 资格失效，禁止普通结果及新动作，交独立核实。
