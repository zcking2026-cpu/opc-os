# 拟议 API 与模块接口规范

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

已定义的 HTTP 路径、请求与响应以 [OpenAPI](../engineering/OPENAPI.yaml) 为准。下表同时列出后续设计的逻辑操作；只有 OpenAPI 收录的路径可作为实现与验收目标。业务写命令校验认证租户、请求身份、幂等键、版本及当前授权。事实命令按各自 Schema 校验。读接口检查目的和返回数据范围。

| 接口/方法 | 请求特有字段 | 返回/事件 | 拒绝/原子边界 |
|---|---|---|---|
| POST /v1/tasks | envelope,contract_ref | task_id/version,task.ready | 依赖环/契约缺失/旧Plan拒绝，创建+Outbox事务 |
| POST /tasks/{id}:route | org_version,reason | route_version,next_hop | 共同上级规则/hop/depth/循环校验 |
| POST /tasks/{id}:transfer | transfer_id,to_owner,acceptance | owner/version | 双方确认+CAS，旧owner失效 |
| POST /v1/steps:claim | worker,resource_request,profile_ref | lease_id,epoch,expires_at,reservations | 联合准入与预算状态在单事务 |
| POST /v1/steps:heartbeat | lease_id,epoch | expires_at/current_state | 过期或停止不可续约 |
| POST /v1/runs:checkpoint | checksum,versioned_refs,pending_actions | checkpoint_ref | 固定manifest，禁明文凭证 |
| POST /runs/{id}:resume | checkpoint_ref,requested_profile | new_lease/new_run_ref | 先核实UNKNOWN和现政策，不承诺外部续进程 |
| POST /v1/actions:prepare | intent_id,params_hash,target,capability | action_id/status | 幂等键异参冲突 |
| POST /v1/approvals | action/version/hash,limits,expires | approval_ref | 主体有审批权，不能自批超范围 |
| POST /v1/actions:commit | lease/epoch,approval,reservation | external_handle/status | 再查stop/撤权/版本；唯一提交 |
| POST /v1/actions:reconcile | evidence_ref,可选观察版本 | 事实结果引用 | 查询和证据核实均不得产生外部写 |
| POST /budgets:reserve | account,amount,unit,reserve_key | reservation_ref | 唯一键及余额条件原子更新 |
| POST /v1/usage:settle | 账单行、带符号金额、单位、证据；退款引用原账单行 | 事实 UUID、待分配或已应用 | 可无预留收单；支持既有单预留快捷路径 |
| POST /v1/usage:allocate | 事实 UUID、正向预留分摊或负向原分摊 | 事实 UUID、已应用 | 独立授权、合计核对、累计退款约束、整批提交 |
| POST /v1/artifacts | RegisterArtifact：task_id、logical_id、固定 storage_ref、content_hash、rights_ref、classification 与命令信封 | CommandResult 含 result_ref、current_version | 内部 SealStagedArtifact 核实来源，CAS 同事务绑定清单和产物版本，见[暂存契约](DATA_RELEASE_PROTOCOL.md) |
| POST /evaluations | frozen_contract,artifact_hash,testset_ref | report_ref/pass_candidate | 独立验收主体；报告不直接授许可 |
| POST /capabilities:register | descriptor,verification_ref | candidate_version | 无验证/owner/Schema不能Active |
| POST /capabilities:discover | task_needs,data_policy | authorized_candidates | 权限前置过滤，结果不含不可见能力细节 |
| POST /profiles:select | task_assessment,candidate_refs | selected,exclusions,est_cost | 无可行返回NO_FEASIBLE_PROFILE |
| POST /context:build | step,layer_refs,output_reserve | context_manifest | pinned超窗拒绝而非截断 |
| POST /memory:candidate | claim/type,source,valid_time | memory_ref/status | 仅候选，不能自动Policy |
| POST /knowledge:invalidate | source,reason,expected_version | impact_job_ref | 来源依赖/索引/cache/在途标记 |
| POST /v1/stops | scope,target,reason,expected_epoch | stop_epoch,unresolved_inventory | 权威先提交，再通知/核实 |
| POST /founder:intervene | command,scope,expected_version,reason | change_event,new_version | 旧版本冲突，fork不继承批准 |
| GET /v1/events | stream_id,cursor | events,next_cursor | 当前订阅授权与保留期；失效返回 rebase_required |

## 生命周期与一致性

任务消息 DELEGATE 等可经统一 /tasks/{id}:message 分派，但必须按 type 验证前置状态；EVENT 不具执行授权。内部 read 不走副作用账本，任何改变外部状态的调用必须走 Action。响应丢失可按原幂等键查询，不创建新意图重跑。实现可用受控函数调用替代 HTTP，保持相同事务/授权与审计边界。

## Adapter 接口（拟议）

start 返回 external_task_id 与 acknowledged；status 返回 running/stopped/completed/unknown 及 observed_at；events 返回 cursor 与 gap；cancel 返回 requested/confirmed/unsupported；usage 返回 estimated/confirmed/unavailable。checkpoint/resume 仅 capability 声明支持时可用。Artifact hash 和 usage 都须关联 provider/runtime version。接口探测报告缺失时显示 unknown，不能填 supported。


## 审查后补充

`/v1/actions:commit` 命令只记录本地派发资格。`GET /v1/events` 返回含 `stream_id`、`stream_sequence`、`visibility_scope` 的授权事件，详见 [OpenAPI](../engineering/OPENAPI.yaml) 和 [事件协议](EVENT_PROTOCOL.md)。恢复逐笔事实须先对账到新基线。模型上传、工具发送、跨组织返回、缓存读取与导出遵循 [DataReleaseGate](DATA_RELEASE_PROTOCOL.md)；灾备写许可在旧现场隔离且新 recovery_epoch 生效后恢复。


## v1.2 工程契约
本节上文为逻辑概述；涉及 M0/M1 的细化以 [新工程契约](../engineering/OPENAPI.yaml) 为准。未覆盖部分保留，冲突登记后再实施。
