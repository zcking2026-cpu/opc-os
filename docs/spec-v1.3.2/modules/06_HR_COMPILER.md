# HR、Blueprint、Compiler 与生命周期

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 第一版范围

HR 动态派生 Agent（RECRUIT、Blueprint 编译、独立评测与试用）移到第二阶段，不作为第一版 MVP 必须提交的材料。第一版使用预置静态组织（Executive 创始人代理、Media、能力采购），见 [M33](33_ORGANIZATION_OPERATIONS.md)；Compiler 只用于固定这些预置角色的 Manifest。

第一版验收固定角色清单、依赖版本及 hash、已有授权交集和预算上界；相同输入重编译应得相同 manifest_hash，缺失或越权依赖拒绝加载。用 Media 向能力采购请求并返回结果的任务验证配置绑定。

## 第二阶段业务驱动派生

HR 接收 RECRUIT，记录业务缺口、预计任务量、现有能力搜索结果、复用/程序化/新 Agent 三种方案的全成本。Blueprint 包含 role_ref、home_org、capability_requirements、required_data、skills、tools、model_constraints、resource_envelope、evaluation_ref、retirement_rule。HR 提议身份和配置，不签发高权限，不决定当前执行槽。

Compiler 解析 Blueprint，解析并固定依赖版本，校验工具/Skill 输入输出兼容、上下文限制、权限交集和费用上界，输出 manifest_hash、resolved_dependencies、allowed_operations、context_policy、model_profile、sandbox_profile。所需权限缺失则诊断 PERMISSION_DENIED 或形成 APPROVAL，不把需求自动变成授权。

## 状态与上线

BLUEPRINT→COMPILED→EVALUATING→TRIAL→ACTIVE→DEPRECATED→RETIRED；失败 REJECTED。评测独立于编写者，试用有任务和预算配额。Scheduler 只调度合格且政策有效的固定 Manifest。学习生成新版本，旧 Run 默认完成原版本或显式中止重启；不能中途静默替换安全配置。

退役检查 open_tasks、asset_owners、customer_commitments 和 credentials；迁移责任后撤销资格与凭证，保留审计。复制组织只复制可分发蓝图和依赖声明，不复制客户数据、记忆、凭证或原组织授权。

## 工程交付与依赖

建议阶段：A（预置角色 Manifest 固定）/ 第二阶段（动态派生）；责任角色：HR 与配置维护者（尚未指派）；逻辑依赖：runtime,evaluation,security。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

第二阶段模块验收 AC-M06：HR 使用顶级模型申请财务发布权，Compiler 拒绝；评测失败配置不能 Active；退役带未交承诺时阻塞并列出责任。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [33_ORGANIZATION_OPERATIONS.md](../modules/33_ORGANIZATION_OPERATIONS.md)
- [WEIGHT_POLICY.md](../specifications/WEIGHT_POLICY.md)
