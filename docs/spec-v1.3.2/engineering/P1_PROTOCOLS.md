# 后续专项协议（设计先行，非首版全部实现）

## 动态计划修订
PlanRevision 包含 old/new immutable version、差异、原因、失效任务、可复用 artifact/hash、剩余依赖/预算、验收差异、审批映射。提案→影响分析→授权→原子切换 current plan→旧任务停止新副作用→在途核实→新 DAG 准入。复用产物需验证来源、权限、有效期及兼容性；旧审批不得默认继承。已产生事实与费用不能回滚。版本数、尝试预算与截止时间不重置；无可行方案交负责人。验收：在步骤中途改目标，迟到旧结果不能被新计划采纳，复用合法 artifact 但不继承旧审批。

## MCP 服务生命周期
ServiceInstance: capability_version、artifact_hash、transport、provider endpoint、runtime identity、health、consumer_count、quota、startup deadline、egress policy。REGISTERED→STARTING→READY→DRAINING→STOPPED/FAILED；只 READY 且版本批准的实例可分配。常驻/按需/远程/实验分别配置隔离和计量；启动由可信服务管理器控制，不将密钥传给模型。停止先阻止新租约、等待或核实在途，再终止；消费者引用计数与 lease 独立。灰度时新旧版本并行，健康失败熔断，不支持自动恢复则人工处理。验收：实例崩溃/版本不兼容/消费者未退出/网络隔离测试。外部服务不假定可控制启停。

## 供应商权益
ProviderEntitlement: provider_account、plan_ref、resource_unit、period/reset_at、limit、observed_remaining、observed_at、confidence、reservations、priority_reserve、data policy。账单与权益不同；订阅成本按批准口径分摊，边际成本不等于稀缺资源机会成本。未知额度按保守限额，账户共享遵守实际服务条款；限流后有界退避，禁止绕过限额。保护故障恢复及高价值任务额度。验收：额度耗尽、恢复时间变更、未计费调用、账单延迟、应急优先。供应商实际配额接口待验证。

## 责任移交
Handover: old/new principal、org/project、effective_time、task/asset/decision/commitment refs、知识范围、grant diff、acceptance、unresolved facts。提案→独立检查→新主体确认→守卫事务切换 owner 并撤销旧责任资格→重新授权→核实未完成动作→完成。Task 使用 TRANSFER：原主体发起或确认，新主体明确接受；事务按 transfer_id 去重并校验 expected_version 与当前 accountable_owner。切换前（含拒收、超时）原主体仍是唯一负责人；成功后新主体是唯一负责人，旧责任资格原子失效。重放同一确认复用回执，竞争移交只允许一个版本校验成功。控制台 reassign 只更换 Step 执行租约，移交最终责任也不自动颁发新租约。在途外部事实由 Reconciler 继续核实。新主体只取得必要权限，不复制旧主体全量记忆或密钥。验收：旧主体提交被拒，新主体能看到授权任务，未决客户承诺不丢失。

## 经营规则
Constitution > Policy > BusinessRule/SOP > Skill > Preference；BusinessRule 采用类型化输入、可判定谓词、版本、生效时间、scope、优先级、来源、owner、验收和变更审批。硬规则由可信规则执行器判断；LLM 可提出解释不能覆盖拒绝。冲突不可简单取平均；无可行结果返回需裁决。SOP 是过程，Skill 是认知方法，不能自行改经营政策。禁止任意 eval 动态规则；有限表达式及 schema 优先。验收：退款/定价/发布限制、时间边界、版本更新和冲突。

## 自研系统边界
Production 只运行批准构建与固定配置；Development 隔离 worktree、测试数据、临时授权、无生产凭证；Recovery 独立可信控制与备份，Agent 无管理权限。自动研发仅提交候选补丁，测试集与发布签名由独立主体持有。依赖锁、SBOM、许可证、漏洞扫描、签名与可复现构建按风险门禁，核心治理修改需创始人批准。恢复凭证不进入 RAG 或普通日志；停机时安全控制仍可用。验收：候选代码试图写生产/修改评测/读恢复密钥均失败；新版本失败可隔离并恢复旧版本，数据和外部动作另行核实。

同一返工轮可在不改目标、计划、许可边界和验收的前提下追加范围批准；超出条件时仍须走 PlanRevision。参见 [R2](SCOPE_AND_SERVICE_ADMISSION.md)。
