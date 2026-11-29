# 统一数据契约与核心实体

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 通用规则

所有标识 string，不透明；所有实体必有 company_id、id、schema_version、version、created_at、updated_at；引用使用 {id,version,hash?}。权威版本为正整数，变更提交 expected_version；金额以整数最小货币单位和 currency 表示，资源数值带 unit，禁止混算。时间为 RFC3339 带时区，内部统一 UTC，展示按租户时区；顺序由版本和因果引用表达。

## Task Envelope v1（拟议）

```json
{
  "schema_version": 1, "company_id": "co_example", "task_id": "task_example",
  "type": "REQUEST", "root_task_id": "task_root", "parent_task_id": "task_parent",
  "source": {"org_id": "org_media", "identity_id": "id_requester"},
  "target": {"org_id": "org_engineering", "service_ref": {"id":"svc_dedup","version":1}},
  "accountable_owner": "id_owner", "return_to": {"org_id":"org_media","mailbox_id":"mb_request"},
  "goal_ref": {"id":"goal_example","version":1}, "plan_ref": {"id":"plan_example","version":1},
  "contract_ref": {"id":"contract_example","version":1},
  "dependencies": [], "route": [{"org_id":"org_media","org_version":1,"reason":"local_gap"}],
  "budget_ref": {"id":"budget_example","version":1}, "grant_refs": [],
  "hop_count": 0, "max_hops": 8, "depth": 0, "max_depth": 4,
  "deadline": "2026-12-01T00:00:00Z", "idempotency_key": "intent_example",
  "version": 1, "correlation_id": "trace_example"
}
```

例中 max_hops/depth/deadline 为样例，不是生产默认值。root 自身允许 parent_task_id=null；target/return 不能都为空，事件型消息 return 可空。TRANSFER 另带 transfer_id、from_owner、to_owner、acceptance_signature；RESULT 另带 deliverable_refs、verification_refs、unresolved_actions。契约引用须可解析且权限范围内，缺少验收/预算/目标版本的可执行任务不得 READY。

## 实体表与索引

| 实体/权威 owner | 特有字段 | 唯一/关系约束 |
|---|---|---|
| Organization / Organization | parent_id,org_version,mandate,owner,policy_ref | company 内树无环，parent 同 company |
| Goal/Objective/Plan / Goal Engine | parent_goal,success_criteria,plan_version,status,invalidates | 版本不可回改；Task 引用固定版本 |
| Task / Task Engine | envelope,contract,status,acceptance_ref | 业务幂等键唯一；依赖无环 |
| Identity/Role / Kernel | home_org,role_refs,status,credential_ref | 身份与实例分离 |
| Manifest / Compiler | blueprint_ref,hash,skills,tools,model_profile,allowed_ops | 内容 hash 不可变，依赖固定版本 |
| Instance/Run / Runtime | identity,manifest,external_handle,state,checkpoint_ref | 同次尝试 run_id 固定，重试新 Run |
| Step/Lease / Scheduler | task/run,deps,resource_request,lease_id,epoch,expires_at | (step_id,epoch) 唯一；当前代才可提交 |
| Action / Action Ledger | intent,params_hash,approval,reservation,external_id,result,status | (company,capability,intent) 唯一；同键异参拒绝 |
| Grant/Approval / Kernel | scope,purpose,limits,hash,expires,revoked_epoch | 消耗次数原子更新，不可负值 |
| Budget/Reservation/Usage / Economics | currency,amount,status,provider_bill_ref | reserve_key 与结算凭据唯一 |
| Artifact/Dependency / Artifact | type,hash,owner,rights,storage,verification | 版本不可覆盖，引用同 company 或公开许可 |
| Memory/Source / Knowledge | claim,type,valid_time,recorded_time,evidence,status | provenance 可反向查询 |
| Event/Outbox/Inbox / Kernel | aggregate/version,consumer,event_id,delivery_state | (consumer,event_id) 去重 |
| Experiment/Evaluation / Evaluation | dataset,holdout,profile,metrics,sample_n,interval | 数据/评分版本固定，候选无写权限 |
| Commitment / Business | customer,authority,owner,deadline,fulfillment | 对外承诺必须有有效授权 |

## Checkpoint v1

必有 checkpoint_id、run_id、schema_version、manifest_hash、goal/plan/policy_refs、step_cursor、completed_step_refs、artifact/evidence_refs、pending_action_refs、external_handles、dependency_refs、budget_ledger_cursor、mailbox_cursor、next_intent、checksum。可含外显进展摘要；不得把摘要当全部状态，不含明文凭证和模型隐状态。恢复对当前权限、stop_epoch、版本、费用和远端状态重新核对。

## Execution Profile / Package

Profile 必有 profile_id/version、agent_manifest_ref、model_adapter_ref、model_capability_profile、skill_refs、context_policy_ref、tool_refs、workflow_ref、resource_request、quality/SLA_bounds、data_policy、reasoning_budget、est_total_cost、confidence。Package 必有 package_id/version、profile_constraints、input/output_schema、rules、examples/counterexamples、verification、exception_triggers、stop_conditions、evidence_refs、expires_at。选择后仍由内核决定是否准入。

## Artifact / 权利

rights 包含 source_license_ref、allowed_purposes、commercial_use、redistribution、personal_data_categories、region_constraints、retention_until、deletion_policy、provider_constraints。未知权利保持 unknown，不能等同允许。verification 包含 status、verifier、report_ref、tested_scope、tested_hash、evaluated_at；“verified”只对具体用途生效。

## 兼容与迁移

新增可选字段可兼容；删改语义必须主版本升级。消费者拒绝未知关键字段/枚举，不静默丢弃安全条件。读兼容旧 Run、写新版本；数据迁移采用 expand/backfill/validate/switch/contract，记录 migration_id 和可逆性。生产 DDL、完整 JSON Schema/OpenAPI/SQL 索引仍属实现阶段工件；本包是逻辑与字段契约，不声称已可直接部署。


## 审查修订字段（SR-02/03/04/05/09）

Action 关联 DispatchAttempt；attempt 持有 `dispatch_attempt_id`、`commit_sequence`、`handoff_at`、审批和 lease/预算引用，`reconciliation_owner` 属于核实记录。事件使用 `stream_id`、`stream_sequence`、`visibility_scope`；Outbox 内部采用 `source_sequence`。账本包含 net_headroom、available_to_authorize、unsettled_liability；恢复包含 recovery_epoch、ledger_watermark、old_site_fenced_at。所有时间与资格字段来自可信服务。

派生数据标签继承输入来源限制的合取。脱敏或聚合要降低级别时，须有专项验证、批准和可追溯依据。释放的权威检查及失效语义由 [DataReleaseGate 契约](DATA_RELEASE_PROTOCOL.md) 统一定义。


## Step、Mailbox、Blackboard与并发等待

Step状态 READY→LEASED→RUNNING→WAITING/VERIFYING→SUCCEEDED；失败可 RETRY_READY（新epoch、计重试）或 FAILED；失租标 LOST并先核实未决动作；旧Run终止，恢复新Run和新epoch；取消 CANCELLING→CANCELLED。WAITING恢复为READY_TO_RESUME再领新lease；终态不可被迟到心跳/结果覆盖。Task取消不删Step/Action证据，外部未决保持独立核实。

MailboxMessage(message_id,company,source,target,type,task_ref,payload_ref,sequence,received_at,applied_at,ack_state) 区分收件确认和业务生效确认；收件唯一键为(target,message_id)，业务生效与Inbox同事务。WAIT注册读取权威游标，在事务内记录wake filter和游标；已先到的匹配事件也能立即唤醒。事件处理和等待注册竞争通过CAS/同一事务锁闭合，不只依赖未来通知。

BlackboardEntry(company,scope_id,key,version,value_ref,writer_policy,read_acl,expires_at) 是有权限和CAS的共享工作状态，不是自由文本全公司广播；不持有权威余额/许可。更新引用Artifact或结构化值，敏感级沿来源继承；作用域过期保留最小审计。

## 预算贯穿示例（所有数字仅为解释）

额度100，预留40，确认实际25后保留未决风险15，余额60；核实最终费用30后才释放余量。超额费用拆列且全额入账，其他资金线的承诺保持原值。完整算例见 [预算工程契约](../engineering/BUDGET_ACCOUNTING_SPEC.md)。晚到事实按 [独立入账契约](../engineering/FACT_INGESTION_PROTOCOL.md) 去重，冲正使用新凭证并引用原事实。


`DataReleaseLabel` 记录公司、内容及派生依赖的固定引用、原始来源版本和权威权利/撤回代际；释放记录另关联当前 Grant/撤权代际、主体、目的与接收端。标签是可核对的输入，当前状态以权威服务为准。


## v1.1 数据约束
参见 [核心数据模型](CORE_DATA_MODEL.md)、[状态机](STATE_MACHINE.md)、[递归预算](HIERARCHICAL_BUDGET.md)、[智能权重](WEIGHT_POLICY.md)。这些文件明确细化原逻辑表，M0 须将核心字段转成正式 JSON Schema 与 DDL，并进行约束测试。
