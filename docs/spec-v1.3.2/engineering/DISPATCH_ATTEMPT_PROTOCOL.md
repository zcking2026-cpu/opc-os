# 外部业务意图与派发尝试（M0/M1）

## 权威记录与不变量
Action 仍是公共协议中的逻辑业务意图，内部名 ActionIntent。`(company, capability, business_intent_key)` 唯一，绑定参数摘要、目的、目标、固定版本及原 task/step。尝试不是业务意图。每个 DispatchAttempt 有 `(company,action,attempt_no)`、独立 attempt_id、provider_key、commit_sequence、审批消耗引用、lease_epoch、stop_epoch、发送标记、证据、时间。ExternalEffect 保存经验证的供应商事实（provider account + receipt key 唯一）；Reconciliation 为只读查证记录，允许多次但不可重复计费；Compensation 为独立 ActionIntent，绑定被补偿对象而非改写旧事实。

## 命令边界
1. Prepare 规范化参数（版本固定的 canonical JSON，拒绝 NaN/重复键），记录 hash。重复键同 hash 返回原意图；异参拒绝。生产散列规范需 M0 统一测试向量。
2. Authorize（`action.commit`）：与 Step 准入预留分开执行。获取公司守卫后重新读取当前目标/计划版本、Task/Step/Run、有效租约及 epoch、完整 Grant 委派链及撤权代际、策略、精确审批绑定（参数 hash、固定能力版本、目标、额度、次数、期限）和已有 Reservation。首次通过时，原子消耗一次批准资格、生成 attempt、将 Action 更新为 `DISPATCH_INTENT`，同时写入命令回执、审计和 Outbox。相同认证主体和命令键以相同规范化业务参数重放时，返回原资格和结果引用，且按当前读取权限限制披露。同键异参拒绝。更换命令键不会为仍在处理的同一意图创建第二个 attempt。
3. Handoff：唯一受控出口在公司守卫域重查上述派发资格（已消耗的原批准核对绑定、期限、撤销和消费记录，无需第二次扣数），并在同一事务中取得该 attempt 的唯一发送资格、持久化 `HANDOFF_MARKED` 与 `handoff_at`，写审计和 Outbox。事务提交后才允许持有该资格的 dispatcher 发一次请求。标记提交是本地线性化点；在其后提交的停止可尝试中止尚未发出的请求，但必须按可能已发送盘点。标记后崩溃、超时或回执丢失均不得接管同一 attempt 再发。
4. 停止与恢复：在守卫域枚举 `DISPATCH_INTENT`、`DISPATCHED`、`UNKNOWN`、`MANUAL_REVIEW` 以及未决外部费用。原子确认 attempt 未标记且发送资格未被取得时，可关闭为 `NOT_SENT`。业务意图仍有效且全部尝试均为 NOT_SENT/NO_EFFECT 时，由核实者将 DISPATCH_INTENT 转 RETRY_READY；业务撤回时才取消并释放可释放的预留；若停止先于标记提交，旧代不得取得发送资格。已有交接标记但缺少接受确证时，Action 与 attempt 进入 `UNKNOWN`；有接受确证但未完成时保留 `DISPATCHED`，最终效果无法确定时转 `UNKNOWN`。无可查询证据进入 `MANUAL_REVIEW` 并保留风险预留。
5. Reconcile：独立 Reconciler 按 [晚到外部事实契约](FACT_INGESTION_PROTOCOL.md) 只查询和记录事实。旧 lease、旧业务授权和过时观察版本不阻断当前有权主体入账。可信回执可以按合法状态边更新 Action；矛盾证据、部分效果和无法归属的事实保留待查。终态不重开，无权以核实执行新动作、披露给已撤权主体或自行补偿。
6. Retry：只有确认无效果且此前 attempt 已关闭，或提供者明确保证同一 provider account/幂等域/参数 hash/有效时间窗内重复不新增效果时，才允许在同一 Action 下创建新 attempt。新 attempt 重新检查当前 task/lease/stop、grant、审批适用次数/期限、风险及预算。首次审批使用次数代表一次逻辑派发授权；若原批准明确覆盖同意图安全重试则复用其记录，否则申请新批准。不可用新 provider key 规避 UNKNOWN。达到最大尝试次数或剩余安全时间不足转人工，不再发送。已有终态不可重开。
   创建新 attempt 前，在公司守卫内重新读取 Action、全部既有 attempt、`external_effect`、`provider_fact_inbox` 和核实记录（含按供应商稳定关联键匹配的待查事实）。重算安全重试依据；发现完整成功回执时停止创建并交有当前权限的 Reconciler 收敛。存在未决冲突、部分效果或可能相关的未归属回执时暂停派发，先核实。检查、扣数、建 attempt 同事务。若新 attempt 先提交，handoff 在同一锁域再查效果；前次成功已证实时关闭尚未交接的新 attempt 为 `NOT_SENT`，Action 由 Reconciler 按当前边收敛。已经标记的尝试逐一核实，保留风险。
7. Compensation：新意图、新授权、新费用；原成功事实仍存在。补偿完成后聚合视图展示 compensated，不把它伪装成从未发生。不可逆后果由有权主体处理。

## 消耗后撤销

Policy service 在公司守卫内验证当前撤销权限，按 `(company_id,approval_id)` 写唯一 `approval_revocation`、审计和 Outbox。重复撤销返回原记录。单次批准已 `EXHAUSTED` 时保留该终态、`remaining=0` 及原 attempt 的消费引用和提交序号；`ACTIVE` 的批准按既有边进入 `REVOKED`。所有创建、批准复用与交接在同一守卫内查询该记录。撤销先提交且 attempt 未标记时，禁止取得发送资格，关闭为 `NOT_SENT`；只有此前各 attempt 也已排除效果才可取消 Action 并释放相应占用。交接先提交则保留标记，继续只读核实及风险记账。事务序列化失败时从取得守卫处重试，时间戳不裁决胜负。

## 恢复序列
| 注入点 | 恢复 |
|---|---|
| 保存意图前崩溃 | 幂等请求重新准备 |
| 授权提交后、交接标记前 | 在同一守卫域取消为 `NOT_SENT`，或按当前资格继续原 attempt |
| 交接标记后、发送前崩溃 | 保守 UNKNOWN，查证 |
| 远端成功、回执丢失 | 查询并记录事实，不重发 |
| 已停止后收到回执 | 只记录外部事实和费用，不恢复业务权限 |
| 供应商查询不可用或幂等过期 | 人工核实、保留风险 |

禁止用数据库事务模拟远端 exactly-once。实际供应商能力必须通过 M0 探测，默认不支持安全重试。开发门禁见 GATE_TESTS。

`action.retry_ready` 是 Reconciler 的内控命令。在公司守卫下锁意图、核对同键同 hash、全部尝试及最新效果证据。从 DISPATCH_INTENT 进入 RETRY_READY 要求至少一条尝试且每条为 NOT_SENT 或 NO_EFFECT；任一未明或有反证即保留核实。达到次数或期限且无未决效果时可记 FAILED，有剩余风险时转 MANUAL_REVIEW。新授权和交接均要求所属 Task ACTIVE、Step 和 Run RUNNING、原 lease 当前有效、stop_epoch 匹配。旧 attempt 身份、提供方键及已写入的交接时间冻结。晚到证据仍按事实通道处理。

## 方向授权如何衔接逐篇提交

Grant 是创始人批准的上限，不是 Worker 的派发凭据。人工逐篇批准与内部签发共用同一 `approval` 表和 `CommitAction.approval_id`。新增内控操作 `publish.issue_ticket(company, action_id, direction_id, expected_action_version, idem_key)`；仅策略服务可调用，返回 `{approval_id, action_id, expires_at}`，不增加面向 Worker 的公共写入口。

1. 公司守卫内认证、校验当前公司未停和发布主体 Grant 链，解析不可变 policy_ref（平台、账号、方向、风格版本、字数等上限），核实独立验收、来源权利和非敏感判定。任一不匹配、不确定、新平台或敏感内容退回逐篇人工，不签票。方向 Grant 仅由创始人授权，scope 不原地扩大。Worker 无这两张表的直接写权限。
2. 从权威暂存对象计算绑定内容版本/hash、目标和固定能力版本的参数摘要。查命令回执和已有 Action 票据；等参重放返回原票（不延寿），异参冲突。锁 Grant 后核对期限及配额，签发 remaining=1 的 Approval，issuer 为策略服务，留存父 Grant、验收及签发审计。按 UTC 周一起的自然周计数，签票占一篇，撤销或未发送不自动返还；票据最迟在父授权或本周到期时失效。替换授权不得叠加同一账号的既有周配额；服务按公司守卫盘点旧票并收紧新限额，否则须人工。
3. 调用原 `action.commit` 消耗票据；建 attempt 和网络交接前均复查父 Grant、撤权代际、当前范围、内容摘要及审批期限。交接前撤销阻断；交接后撤销不能宣称远端未发。每张派生票最多一个 attempt；回执不明先核实，确认无效果后如须重试则另走逐篇人工审批。父 Grant ID 不能代替 approval_id。数据库覆盖父记录绑定、周限额、不可变票据、一次 attempt 和交接前复查；真实身份、内容归类与政策替换属于服务验收。

