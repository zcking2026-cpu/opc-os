# 事件可靠性、因果与异常处理

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## EventEnvelope v1

必填 event_id、event_type、schema_version、company_id、aggregate_type/id/version、occurred_at、ingested_at、actor、correlation_id、causation_id（根事件可空）、payload_ref/hash。task/run/step/action/org 与 policy_ref 按事件类型通过 payload 引用。可恢复事件必须含 `stream_id`、`stream_sequence`、`visibility_scope` 及 `resumable=true`。临时通知使用独立契约，不参与订阅恢复或事实消费。event_time 与 valid/observed/processed/deadline 不混用。

| 事件 | 前置状态 | 消费者/行为 |
|---|---|---|
| task.ready | contract/goal/plan 有效 | Scheduler 尝试准入 |
| step.claimed | 资源预算已原子预留 | Runtime 执行固定 Manifest |
| action.prepared | 意图与 hash 固定 | Policy/Approval 决定后续资格 |
| action.dispatch_intent | 派发资格、批准消费和 attempt 已原子提交 | Dispatcher 可领取待交接尝试 |
| action.handoff_marked | 唯一发送资格已登记，`handoff_at` 已持久化 | Stop/Reconciler 按可能发送盘点 |
| action.dispatched | 已验证提供方接受 | Reconciler 跟踪远端结果 |
| action.not_sent | 未取得发送资格并在守卫域关闭 | 停止盘点保留该证据 |
| action.unknown | 回执缺失或不可核实 | 仅查询/人工，禁盲重试 |
| task.result_submitted | deliverables 有 hash | Verifier 验收原契约 |
| artifact.promoted | 独立评测与许可满足 | Registry 更新新采用指针 |
| knowledge.invalidated | provenance 被撤回 | Cache/Index/在途任务再验证 |
| policy.revoked / stop.issued | 权威版本已提交 | 所有提交入口立即检查新代际 |
| usage.settled | 唯一账单证据 | Economics 原子转实际、释放余量 |

## 投递协议

业务状态+Outbox 同一事务；发布者按批次读取未确认事件，失败可重投。消费者先用 (consumer_id,event_id) 建 Inbox 去重，在本地事务内更新派生状态和消费结果，提交后确认消息。跨聚合只保证显式因果，不保证全局顺序；不以aggregate_version跳号判断事件缺口；以同一已授权订阅流stream_sequence和服务端游标核对，真实缺口补事件，超时进入异常队列。

重试次数、指数退避和 TTL 按事件类别设置并持久化；不可重试 Schema/权限错误立即 DLQ。DLQ 保存原信封/hash、错误码、尝试、owner 和修复记录；复投保留原 event_id，避免重复生效。DLQ 不可变成无人处理黑洞，queue/event lag、最老消息年龄和死信增长可观测。

## 关键边界

消费者去重只保证本地状态不重复生效；外部写入仍需要 Action 幂等与 UNKNOWN 协议。共享依赖事件按有效订阅者返回并检查输出范围。取消与结果乱序时按权威版本收敛，迟到结果留存为产物但不自动重启取消任务。停机事件传播可延迟，因此提交前读取权威 stop_epoch 而非仅靠通知。


## 聚合版本与事件序号分离（SR-03）

`aggregate_version` 是聚合 CAS 版本，同一版本可以产生多条事件，过滤后看到的版本也可以不连续。Outbox 中 `source_sequence` 是公司内权威源序号，仅在服务端使用。授权范围和过滤条件固定后，服务端为可见事件分配且持久化独立的 `stream_sequence`，在同一 `stream_id` 中从 1 连续递增；复投保留 event_id 与对应流位置。客户端以绑定同一 stream 和权限范围的不透明游标重拉下一段，一旦出现真正的流序号缺口，必须先补齐再推进游标。服务端逐次核对当前权限；范围变化或保留期耗尽时显式要求 rebase，签发新 stream 和新的授权基线。

可重建投影可从授权快照恢复。消费 Action、费用、承诺、补偿等逐笔事实时，rebase 要以已持久化的事实检查点与权威账本对账，逐条补足到新基线的 `ledger_watermark`，保留未决清单并确认每条事实已应用或入待核实队列，再启用新的消费游标。证据查不到时暂停并告警。普通补拉也需在 Inbox 去重、事实/派生状态写入和游标推进同一事务提交后确认。


派发相关事件的 payload 均引用 `dispatch_attempt_id` 和 `commit_sequence`。`action.dispatch_intent` 表示取得本地资格，`action.handoff_marked` 表示可能已发，`action.dispatched` 表示已确证接受，`action.unknown` 表示待核实。经过独立核实的晚到回执在停止之后仍可入事实账本。

订阅开通、断线后重建基线和逐笔事实分页面向调用方的协议见 [读取与恢复](../engineering/READ_AND_RECOVER.md)。

服务端的基线清单、页、游标和可见流序号映射见[授权流存储与事务契约](../engineering/READ_AND_RECOVER.md)；数据库增量见 [EVENT_RECOVERY.sql](../engineering/EVENT_RECOVERY.sql)。
