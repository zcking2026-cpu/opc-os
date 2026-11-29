# M0/M1 PostgreSQL 事务与迁移契约

采用 PostgreSQL 作为唯一权威业务状态的候选决定（ADR-0016），先模块化单体。Temporal 后续可编排，不能成为第二任务/预算/授权权威。`CORE_SCHEMA.sql` 是首个最小结构候选，本版 DDL 验证见 [文档验证报告](../DOCUMENT_VERIFICATION.md)，候选只覆盖单公司逻辑隔离、根预算、Step、lease、action、审批、事实、usage、artifact、命令及 outbox。高级目标/组织/知识/调度画像和子账户完整表由后续迁移扩展，不能宣称完整生产 DDL。所有业务写必须经受控命令服务；SQL 约束不是完整授权机制。

## 锁与事务
M1 为正确性优先，在每个 company 的守卫行 `company_guard` 上 `SELECT ... FOR UPDATE` 串行化全部核心写命令；随后按类型及 UUID 字节序锁定 account→funding envelope（祖先到叶）→task→step/run/lease→approval→action/attempt→reservation→provider fact/usage。任何需要跨公司事务的操作在 M1 拒绝。短事务 READ COMMITTED，获取守卫后重新读所有资格，CAS expected_version、DB clock 和 lease epoch，所有更新/审计/outbox 一次提交；死锁/序列化错误有界重试，仅限无网络副作用事务。后续细粒度锁是独立 ADR 和并发压测，不在第一版绕开。读需同租户及当前 grant，RLS 作为附加防御。每次事务设置 app.company_id（经验证服务身份；连接池 checkout/rollback/reset）；禁止模型拿 DB 凭证。生产服务角色非 owner/无 BYPASSRLS，管理员和恢复单独审计。

受控内部准入与完成命令见 [单任务事务边界](TASK_ADMISSION_AND_ACCEPTANCE.md)。

## 命令
- `step.claim`: 校验所属 Task ACTIVE、根契约有效、deps、manifest、profile、policy/data、stop、epoch、预算；新 lease/预留/状态/事件同事务。失败全部回滚。等待释放推理槽，外部仍占资源直到确认。数据库约束不代替祖先额度/环检测；递归修改由守卫域命令检查。
- `action.commit`: 在已完成 Step 预留的前提下，按 [派发尝试协议](DISPATCH_ATTEMPT_PROTOCOL.md) 原子复查现有资格、消耗批准、登记 attempt、命令回执、审计和 Outbox。受控出口在同一守卫域持久化唯一发送资格，事务外才允许发请求。
- `usage.settle` 与 `action.reconcile`: 按 [晚到事实契约](FACT_INGESTION_PROTOCOL.md) 在公司守卫内重读、双层去重、保留事实并应用合法投影。过时观察版本、业务停止和旧 lease 不拒收可信事实。额度覆盖、超额和未归属费用分别按 [资金线规则](BUDGET_ACCOUNTING_SPEC.md) 处理。
- `scope.stop`: 在同一公司守卫域递增 stop epoch，阻断旧代取得发送资格，记录可能在途的 attempt、Action 与费用。按是否已取得发送资格分类，后续核实保留历史。M1 支持公司级 stop。
- `outbox`: 守卫行内递增的公司 `source_sequence` 仅供服务端读取。经权限及过滤后的订阅保存独立的稳定 `stream_sequence` 和游标映射，公开 API 不披露源序号。Inbox 去重、消费结果、逐笔事实和游标推进同事务提交。订阅映射持久化与保留期须在 M0 定型，详见 [事件协议](../specifications/EVENT_PROTOCOL.md)。

## 迁移
先 PostgreSQL 版本/扩展实测；M0 以临时实例 apply DDL、回滚重建测试；所有版本化迁移 expand/backfill/validate/switch/contract，禁止覆盖历史事实。备份恢复须隔离旧现场、重放撤权与账单、独立恢复 epoch。恢复前禁止外部写。所有 API 输入按 schema 验证，server 计算 hash 与版本，从独立凭证提取已核实金额并计算内部预算分摊，禁止信任模型提交的估计或权限字段。DDL/API 验证通过才进入 M1。

费用归属以公司守卫串行，账单头、全部分摊、冲正余额占用、预算投影、审计和 Outbox 一次提交。独立收单成功后，归属失败保留待分配事实。见 [账单事务](BILL_ALLOCATION_PROTOCOL.md)。

`rework.amend_scope` 与 `service.match_or_create` 均在公司守卫内读取当前版本。前者追加顺序决定记录；后者在同一事务匹配工作键、建独立根（仅未命中）、登记订阅和首次启动 Outbox。详见 [事务与竞态用例](SCOPE_AND_SERVICE_ADMISSION.md)。

`run.recover_lost` 在公司守卫下按旧 Run/失租事件判重，原子登记继任、Step 恢复决定及 Outbox。命令不领取租约、不新发网请求，详见 [恢复事务](LEASE_RECOVERY.md)。

领取活动租约和取消 Run 同取公司守卫；插入前锁 Run 并实行 [当前状态白名单及唤醒事务](LEASE_RECOVERY.md)。同一领取事务内的资源、epoch、审计成功事件及 Outbox 不可部分提交。

`lease.fence_lost`、`run.admit`、`run.recover_lost`、`action.retry_ready`、`stop.release` 均是受控服务命令。取消与业务领取及派发取同一公司守卫；stop 和 release 各递增一次 stop_epoch，禁止普通写服务直接翻转 stopped。盘点签署、主体授权、当前范围、回执和事件由命令服务负责。详见 [租约和停止协议](LEASE_RECOVERY.md)。

从 v1.3.0 迁移时先暂停签发，盘点同一 Task 的并行活动 Run、历史 lease 和每步最后 epoch；无法证明正常释放的最新租约记 lost、保持阻断并要求核实。补齐同轮连续继任关系和不可变证据后再启用唯一活动 Run 与领取守卫。初始夹具先建守卫、ACTIVE Task、READY/epoch=0 的 Step，再插入新 lease 并更新 Step；历史状态快照仅在隔离迁移中导入。正轮范围记录保持原键和版本，第 0 轮走 task 外键。旧客户端继续使用同一逻辑业务键。
