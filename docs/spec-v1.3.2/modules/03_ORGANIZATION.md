# 递归组织、服务目录与跨组织协作

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 关系模型

Organization(company_id,org_id,parent_id,org_version,owner,mandate,policy_ref,budget_ref,status) 构成无环树；更新父边时锁定受影响路径并校验无环。任务依赖 DAG、能力图、权限图、资产图独立存储。Agent 的 home_org 表示治理归属；ProjectMembership 表示矩阵项目责任，不自动授予组织或数据权限。

## 路由算法

请求者先判断本组织是否能在授权内解决；否则携带原始 source、return_to 和契约向 parent 上报。共同上级根据服务目录向下委派；未知目标时逐级到根，根仍不能解决时停止路由，以原请求幂等键记录原因并沿 return_to 返回。请求方按固定版本的父契约判断该依赖是否必需；可选服务缺失只记录缺项，必需服务缺失且阻断父任务推进时按 [REQUEST 守卫](04_TASK_PROTOCOL.md) 处理。固定请求的 org_version 和 route，计算请求分支和承接分支的最低共同上级 LCA；组织变更使下一跳失效时重新查找当前树并追加新路由版本，不擦除历史。每跳更新 hop_count，委派更新 depth；重复访问同一组织和目的、超限或无进展均升级止损。

## 服务契约与返回

ServiceDescriptor 包含 service_id、owner_org、input/output_schema、required_grants、data_return_scope、cost_model、SLA、acceptance_ref、version、maintenance_owner。RESULT 回原 return_to，由请求方验收后闭环；服务方自报成功只进入 VERIFYING。TRANSFER 需双方确认，以 CAS 转移 accountable_owner，任何时刻只有一个最终责任人。共同上级可协调，不能洗掉发起者的目的和数据限制。

预授权常规服务直达仅为后续建议，默认关闭；启用需要独立策略版本、许可范围和成本边界。重组不得遗失在途任务、客户承诺和资产 owner。

## 工程交付与依赖

建议阶段：A；责任角色：组织治理者（尚未指派）；逻辑依赖：kernel,task。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M03：建立 A/B 两分支和三级子组织；请求上报 LCA 再下派，结果回 A；途中重组、循环和服务不存在分别产生明确记录。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [33_ORGANIZATION_OPERATIONS.md](../modules/33_ORGANIZATION_OPERATIONS.md)
- [HIERARCHICAL_BUDGET.md](../specifications/HIERARCHICAL_BUDGET.md)
