# API / Schema 范围与兼容规则
受控内部 [任务准入、提交与验收](TASK_ADMISSION_AND_ACCEPTANCE.md) 补足从根契约到交付签收的服务调用；不向 Worker 公开通用状态写入。

OpenAPI 3.1 描述 M1 的业务与事实命令、订阅开通及读取操作；精确操作集合取自同包 `OPENAPI.yaml`，路径为拟议内部规范；旧 API_SPECIFICATION 的资源式路径为概要，M1 实施仅采用本版路径。MCP 样例是 OPC 内部适配的候选工具描述，并非已注册服务或供应商实际接口。真实 MCP SDK/协议版本、outputSchema 兼容及服务鉴权须 M0 探测。所有 API 以认证 principal 和 company 为准，payload company 只能核对、不得自授权限。expected_version 对创建命令约定0；对有状态更新为目标实体当前版本；多实体资格在事务内额外校验。`ReconcileAction` 和 `SettleUsage` 属于事实命令，`expected_version` 可省略，提供时仅供审计；按 [晚到外部事实](FACT_INGESTION_PROTOCOL.md) 去重并在守卫内重读。返回200代表命令持久化/既有响应，不保证外部执行成功；result_ref 可查询（`GET /v1/results/{result_ref}` 按当前权限解析证据和明细引用），不得重发副作用。事件信封提供结构化引用，[读取与恢复契约](READ_AND_RECOVER.md) 定义订阅开通、授权基线分页、逐笔事实对账与接续游标；具体 event_type payload schema、跨组织路由/高级批准的完整对外接口和完整授权表尚待补齐，不能声称完整生产 API。错误码新增 RESOURCE_BUSY/INVALID_REQUEST/STALE_LEASE，不可仅因 retryable=true 盲目重发 Action。

费用收单、分摊和退款采用 [账单归属协议](BILL_ALLOCATION_PROTOCOL.md)。`AllocateUsage` 以应有的事实状态和分摊方案幂等约束保护，服务在公司守卫内重读。

`run.recover_lost` 属 Supervisor 内部受控命令，不新增 Worker 对外通用写入口。

`stop.release` 是持有恢复授权的控制面内部命令，不给 Worker 增加解除停机的 REST 入口；解除与灾备恢复的代际区分见[租约和停止协议](LEASE_RECOVERY.md)。`POST /v1/reservations:finalize` 是独立的预留完结命令，凭证、权限与重复处理语义见[账单协议](BILL_ALLOCATION_PROTOCOL.md)。

财务接口补充：`SettleUsage` 支持 `line`、`sealed_bucket` 和 `account_credit`；`FinalizeReservation` 独立于结算，须核实封账或免收证据，不因 `final` 标志自动释放。账户状态迁移及期间结转是受控内部财务事务，不在本轮开放写 API。

自动发布不修改 CommitAction 的请求形状。受控策略服务先调用 `publish.issue_ticket`，把具体 Action 的一次性 approval_id 交给执行方；grant-only 提交仍属非法。详见[签发与交接协议](DISPATCH_ATTEMPT_PROTOCOL.md)。
