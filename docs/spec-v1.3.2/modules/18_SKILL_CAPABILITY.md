# Skill、Tool、Workflow 与能力组合

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 类型与范围

Tool 是可调用程序，Skill 是方法与约束，Workflow 是步骤依赖编排，Agent 是身份与职责承载，Knowledge 是带证据的信息。优先判断已有程序/Skill 是否足够，再决定新 Agent。Skill 范围全局/组织/项目/Agent/实验，加载时保留来源及覆盖链；局部 Skill 只能收紧上层限制。

Skill 包含 SKILL.md，可选 scripts/templates/references/tests、版本、owner、license、compatibility、permissions、cost/acceptance 信息；扩展元数据是本系统拟议格式，不宣称为外部标准。Skill 不包含生产凭证，脚本执行依然走 sandbox 和网关。

第一版使用固定版本的 Skill 并单独验收外部 MCP 采购。第二阶段自主提炼的 Skill 从候选开始，提交 owner、来源及许可、固定依赖、输入输出、失败回退、正常/边界/异常评测和成本记录。独立评测及发布授权后受限试用，范围内验收合格才推广；撤回时阻断新采用并盘点在途依赖。

## 组合校验

组合前检查前一步输出 Schema 与后一步输入兼容、能力版本、有效权限交集、数据流向、成本上限、验收覆盖和维护者。方法说明不能替代调用许可；低成本 Worker 加载高级 Skill 不自动取得高权限。发现重复能力先合并别名和来源，保留兼容版本，不用文件名相同断言语义相同。

**外部 MCP 条目。** 能力库中由外部接入的 MCP 条目还须记录：来源（发布方与获取地址）、版本、hash、权限范围、沙盒评估报告引用、状态（候选 / 可用 / 已撤回）及批准记录。状态名称与 [M34](34_EVOLUTION_SUPPLY_CHAIN.md) 一致，与权威状态机 CapabilityVersion 的对应如下：

| 中文状态 | CapabilityVersion 状态 | 说明 |
|---|---|---|
| 候选 | DRAFT、EVALUATING | 已登记、在沙盒评估；业务任务不能调用 |
| 可用 | CANARY → ACTIVE | 创始人批准即 release_authority 批准；先在受限范围（CANARY）使用，无问题后转 ACTIVE |
| 已撤回 | QUARANTINED、RETIRED、REJECTED | 阻断新采用；在途按撤回协议处置 |

外部 MCP 的 release_authority 为创始人。状态机 YAML 中 actor 名称与本表的同步登记为未决项 Q-17。

加载记录 skill_ref/hash 和用途，实际执行与验收后才计入有效复用；只是放入上下文不计收益。破坏性脚本和维护缺失能力可暂停，依赖影响通知消费者。

## 工程交付与依赖

建议阶段：A；责任角色：能力资产维护者（尚未指派）；逻辑依赖：artifact,evolution,mcp_gateway。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M18：局部 Skill 请求覆盖全局禁止规则被拒；输出类型不兼容组合失败；过期 Skill 只能查看不能自动执行。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [34_EVOLUTION_SUPPLY_CHAIN.md](../modules/34_EVOLUTION_SUPPLY_CHAIN.md)
