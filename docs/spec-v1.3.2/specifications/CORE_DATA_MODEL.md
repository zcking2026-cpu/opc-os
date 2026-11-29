# 核心数据模型与 API 事务边界

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 标识与权威所有者
所有公司内实体使用 `(company_id,id)` 复合主键或唯一约束；公司内外引用必须明确 scope。数据库 RLS 可作为防御层，不能替代 service 授权；所有写服务均验证 company。核心 ID 不含组织路径，组织移动不改变历史 ID。不可变版本由 `(company,id,version)` 唯一标识；历史数据保留 hash。`expected_version` 用于 CAS；时间由服务端记录 UTC，写冲突由聚合 CAS 版本判定，事件恢复用授权订阅流 stream_sequence；跨聚合关系以因果引用为准。

```mermaid
erDiagram
 COMPANY ||--o{ ORGANIZATION : owns
 ORGANIZATION ||--o{ ORGANIZATION : parent
 ORGANIZATION ||--o{ IDENTITY : home
 COMPANY ||--o{ PROJECT : owns
 PROJECT ||--o{ PROJECT_MEMBER : contains
 GOAL ||--o{ PLAN : versions
 PLAN ||--o{ TASK : creates
 TASK ||--o{ RUN : attempts
 TASK ||--o{ STEP : schedules
 RUN ||--o{ LEASE : binds
 STEP ||--o{ LEASE : claims
 STEP ||--o{ ACTION : proposes
 TASK ||--o{ ENVELOPE : authorizes
 ENVELOPE ||--o{ RESERVATION : holds
 PROVIDER_FACT_INBOX ||--o| USAGE_ENTRY : posts
 USAGE_ENTRY ||--|{ USAGE_ALLOCATION : splits
 RESERVATION ||--o{ USAGE_ALLOCATION : funds
 TASK ||--o{ ARTIFACT_VERSION : produces
 IDENTITY ||--o{ MANIFEST : configures
 MANIFEST ||--o{ EXECUTION_PROFILE : binds
 EXECUTION_PROFILE ||--o{ SCHEDULING_DECISION : selected
 ARTIFACT_VERSION ||--o{ SOURCE_LINK : derives
```

## 2. A 类实体约束（数据设计候选）
| 实体 | 必填关系及字段 | 约束/索引 |
|---|---|---|
| Company, Org | parent nullable、status、version、mandate、policy | 根唯一；同租户树无环；parent/status index |
| Identity, Role, Grant | home_org、principal、role、scope、purpose、parent_grant、expiry、revoked_epoch | 委派交集；禁止循环；按主体/资源查当前有效 |
| Goal, Plan, Contract | fixed version、success criteria、prohibitions、owner、deadline | 不可变版本；新版本不改旧审批 |
| Task | root/parent、contract/goal/plan refs、owner、status、budget、idempotency key | 根同租户且自引用；依赖表无环；按status/priority/deadline索引 |
| Run | task、identity、manifest hash、attempt、checkpoint、status | (task,attempt)唯一；恢复新尝试 |
| Step | task、logical_key、active_run、status、current_epoch、version | (task,round_no,logical_key)唯一；原轮为0，返工关联旧轮同逻辑步骤；step deps 无环 |
| Lease | step/run/worker、epoch、expires_at、resources | (step,epoch)唯一；仅 current epoch 有效 |
| Action | step、capability、intent_key、params_hash、dispatch_attempt、approval、reservation、state | (company,capability,intent)唯一；同键异参冲突 |
| Approval | issuer、scope、hash、remaining_uses、expires、state | 非负次数；版本/目标/动作均绑定 |
| Budget/Envelope/Reservation/Usage | 见递归预算协议 | 业务幂等键与供应商账单键唯一；单币种/单位 |
| Outbox/Inbox | aggregate/version/sequence、event_id、consumer | (stream,seq)唯一；(consumer,event_id)去重 |
| ArtifactVersion | hash、storage ref、source、classification、rights、verification、owner | 对象版本不可覆盖；跨租户分享独立记录 |
| Profile/Assessment/Evaluation | 见权重规范；评测集、结果证据、模型/配置版本 | 版本固定；质量证据可定位；独立写权限 |
| Source/Memory/Index | source status/authorization_epoch、valid interval、recorded time、chunk/hash | 反向来源索引；source撤回阻断出站 |
| Project/Decision/Commitment | owner/goal/refs/validity/status | 责任不为空；决策和承诺授权审计 |

状态权威：Kernel/Task Engine 持任务资格与预算/授权事实；Organization 持组织拓扑；Registry 持版本和发布状态；Knowledge 持来源状态；Artifact 服务持交付引用；会计/业务持实际收入事实。RAG、Blackboard、缓存和日志不是这些状态的权威写路径。

## 3. 事务命令与查询
| 命令（逻辑接口） | 输入 | 原子结果 |
|---|---|---|
| `task.create` | contract, root, parent, idempotency_key | task + dependencies + outbox |
| `task.transfer` | from,to,acceptance,expected_version | CAS owner + audit + event |
| `step.claim` | step_id, profile, expected_version, resource request | lease+reservation+state+outbox |
| `step.heartbeat` | step_id,epoch,run | 当前代续约，过期拒绝 |
| `action.authorize_dispatch` | action,hash,lease,approval,expected_version | intent+approval use+audit+outbox |
| `action.reconcile` | action,external evidence | action fact + usage reconciliation request |
| `budget.reserve/settle` | envelope,unique key,amount/unit | ledger + audit；重复同参返回既有结果 |
| `scope.stop` | scope,reason,expected_version | stop epoch + audit + cancellation outbox |
| `artifact.release` | ref,purpose,recipient,grant | current source/grant checks + release audit |
| `capability.promote` | candidate,verification,approval | registry version + rollout policy |

命令绑定认证主体、租户、关联与幂等身份。业务变更使用目标版本；独立事实核实与账单接收的观察版本为可选，归属另按事实状态及分摊方案去重；输入/输出 JSON schema 需在 M0 从此表和 API_SPECIFICATION 衍生并经 contract test；不声称已提供完整 OpenAPI 或生产 DDL。读接口返回当前版本、可见范围、证据引用；分页使用稳定游标。错误码区分权限拒绝、并发冲突、资源不足、未知副作用和无候选；重试以具体契约为准。

## 4. 版本及迁移
新 schema expand→backfill→validate→switch→contract；对未终止 Run 固定旧版本或显式迁移（记录映射、拒绝不兼容恢复）。事件版本未知时拒绝影响安全的命令；不能静默忽略关键字段。数据库外部对象上传先 staging，校验 hash 后登记引用，孤儿按保留策略回收。历史审计在合规允许范围内保留最小事实，删除敏感原文及索引；备份恢复需重放删除/撤权账本，防止重新暴露。


## v1.2 工程契约
本节上文为逻辑概述；涉及 M0/M1 的细化以 [新工程契约](../engineering/TRANSACTIONS.md) 为准。未覆盖部分保留，冲突登记后再实施。
