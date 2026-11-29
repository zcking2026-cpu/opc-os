# 目标、任务契约、消息与状态机

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 工作层次

goal→objective→plan→task→run→step→action。Goal 记录业务结果和成功标准；Plan 是可替换方案；Task 是可交付契约；Run 是一次尝试。goal_version/plan_version 失效使尚未提交的 Task 进入 STALE，相关 Step 进入 CANCELLING 并受 fencing 约束，重新规划须创建新任务；旧产物可留存但不得冒充当前结果。

TaskContract 包含 objective、inputs、deliverables、verification、prohibitions、budget、deadline、retry_policy、delegation_limits、review_policy、exit_conditions。父任务把质量要求与原始证据引用下传；最终验收必须回看根目标，不能仅聚合子任务“通过”。

## 能力研发根任务

能力研发是独立的根任务，不挂在触发它的业务任务下面。发起方为创始人，预算由创始人单独批准，验收人为创始人。它与触发它的业务任务之间只用显式引用关联：业务任务可以先结束，不等待研发完成；研发结果登记到能力库后，由后续任务按正常的能力获取顺序复用。

## 已列任务消息类型（11种）

DELEGATE 创建受限子任务，父保留责任；TRANSFER 双向确认转移责任；REQUEST 服务请求；ESCALATE 携理由上报；RESOURCE 申请资源；RECRUIT 提出能力缺口给 HR；APPROVAL 提交精确批准请求；PROPOSAL 提案；RESULT 提交带验收证据的结果；EVENT 事实通知不带隐式授权；CANCEL 请求撤销；其取消结果仍由 RESULT/EVENT 回报。任务消息不等于 Harness 指令集。

## 两套状态

Task: DRAFT→READY→ACTIVE→VERIFYING→COMPLETED；ACTIVE 可进入 BLOCKED/WAITING_APPROVAL/CANCELLING/STALE；失败最终 FAILED，取消最终 CANCELLED，均保存原因。只有指定验收主体可从 VERIFYING 到 COMPLETED。Task 可有多个顺序 Run；并行候选使用独立 Step/分支和唯一 commit_owner。

Run: CREATED→ADMITTED→RUNNING↔WAITING→CHECKPOINTED→RUNNING；可终止 SUCCEEDED/FAILED/CANCELLED/LOST。Run 成功不自动使 Task 完成。WAITING 释放推理槽，不释放尚未结束的外部 CPU/GPU、sandbox、存储和费用预留。任务取消后可显示 CANCELLED_WITH_UNRESOLVED_ACTIONS 的派生视图，未决 Action 独立追踪，不用任务终态掩盖副作用。

## 依赖与取消

添加依赖先检查 DAG。同一有效根契约内共享在途工作；跨根默认仅复用经当前权利校验的已验收产物。显式跨根在途服务须有独立根、负责人、Grant 和出资，不寄生于首个请求方。按 [共享与撤订契约 S1](../engineering/REWORK_SHARING_HOLDOUT.md) 记录 ConsumerSubscription，取消一个消费者不取消其他消费者的工作。有效消费者为零时才按策略取消。禁止将不同权限/目的的请求仅按文本相同合并。

## 工程交付与依赖

建议阶段：A；责任角色：任务引擎维护者（尚未指派）；逻辑依赖：kernel,organization。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M04：旧 Plan 完成回报、重复 TRANSFER 确认、共享依赖单方取消均不能破坏责任和完成语义。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## 清单差异与状态守卫（SR-01）

历史及当前交接称“十二种”，实际列出 DELEGATE/TRANSFER/REQUEST/ESCALATE/RESOURCE/RECRUIT/APPROVAL/PROPOSAL/RESULT/EVENT/CANCEL 共11种。本包冻结已列名称，缺少的第12项保持 GAP-03，不擅自增加类型。REQ原条目的旧称只作历史来源。

| 消息 | 合法前置/状态影响 | 失败与责任 |
|---|---|---|
| DELEGATE | 父ACTIVE且可委派，创建READY子任务 | 权限预算不足不创建可执行子项，父仍负责 |
| TRANSFER | 非终态，to_owner明确接受，CAS换owner | 拒收/超时原owner继续负责；不得出现无人责任窗口 |
| REQUEST | 从父契约读取依赖性质，匹配到有权服务方后创建服务子任务 | 准入前无匹配服务时，沿 return_to 返回带原因的 EVENT；不创建服务子 Task、Run、租约或预留 |
| ESCALATE | 有上级/有权主体和明确阻塞证据 | 到根仍无解即返回原因并停止升级；由请求方按原契约处置 |

请求方在同一事务中按原请求去重、记录原因、检查父 Task 当前版本并写必要的状态变更和 Outbox。可选服务缺失只记录缺项。必需服务缺失且父任务无法继续时，仅对当前 ACTIVE 父 Task 执行 ACTIVE→BLOCKED，保留 accountable_owner。尚未准入的父 Task 保留原状态及未满足依赖，准入时检查该依赖；迟到返回不改变已失效或终态任务。
| RESOURCE | 有资源缺口与预算关联 | 申请不是准入，拒绝后等待或退出 |
| RECRUIT | 有业务缺口和复用搜索证据 | HR提案不等于授予权限 |
| APPROVAL | 有不可变动作hash/范围/期限 | 变参或到期失效；无响应保持等待 |
| PROPOSAL | 有变更范围/基线/验证方法 | 不能直接进入生产生效 |
| RESULT | 产物/证据引用有效→VERIFYING | 旧目标结果只归档；请求方独立验收 |
| EVENT | 可验证事实通知 | 不携隐式执行授权；重复去重 |
| CANCEL | 需有取消权且任务非最终完成 | 先CANCELLING；共享引用和在途动作另核实 |

WAITING 保存 wait_id、reason、wake_event_filter、deadline、resume_checkpoint、resource_retention。事件到达先Inbox去重再CAS从WAITING到READY_TO_RESUME并写Outbox，超时只产生一次唤醒。失租恢复新epoch；旧唤醒/迟到结果不能恢复已取消或STALE任务。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [STATE_MACHINE.md](../specifications/STATE_MACHINE.md)
- [STATE_MACHINE.yaml](../specifications/STATE_MACHINE.yaml)
- [CORE_DATA_MODEL.md](../specifications/CORE_DATA_MODEL.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。

根验收返工与失租恢复分别使用返工轮次和租约代际；旧轮终态不重开。见 [R1](../engineering/REWORK_SHARING_HOLDOUT.md)。

同轮返工扩围不可改写初始批准；跨根首次共享不能依赖尚不存在的服务 ID 去重。具体见 [R2/S2](../engineering/SCOPE_AND_SERVICE_ADMISSION.md)。

任务挂起和扩围使整个 Task 停止领取；Action 审批只等待对应 Step。解除阻塞或批准首轮扩围后以原轮重新准入，保留原 Step、历史效果与预算，登记直接继任者。见 [准入协议](../engineering/TASK_ADMISSION_AND_ACCEPTANCE.md)。
