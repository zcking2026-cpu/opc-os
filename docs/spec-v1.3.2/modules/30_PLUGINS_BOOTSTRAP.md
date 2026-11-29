# 插件、组织蓝图、自举与恢复

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 扩展点

PluginManifest 声明 extension_point、version、schemas、dependencies、permissions、data_access、cost、health、migration、owner、license。允许 ModelAdapter、RuntimeAdapter、Tool、Retriever、Validator、BusinessChannel 等扩展。插件不能替换核心授权/预算/审计/停止裁决，注册先静态校验再隔离评测，生产启用需有效策略。

## 组织蓝图包

包包含结构、角色、服务契约、工作流、公开或可分发 Skill 引用、评测和版本清单；不携生产凭证、客户数据、私人记忆、原公司批准。导入先在隔离 company 中解析依赖与许可，再重新编译评测、授予接收方权限。原包签名只能证明来源，不能授予执行权。

## 自举与独立恢复

Bootstrap 由可审计程序创建最小 company、创始人身份、宪法初版、账本、停止通道与只读健康检查，再注册有限能力。初始化不依赖已经运行的 HR/模型；恢复工具也不依赖故障中的认知系统。缺少凭证或预算时保持只读诊断，不能通过自动派生绕过。

## 工程交付与依赖

建议阶段：M1 建设无模型最小自举和独立停止/恢复入口（ENG-003），完整插件/蓝图生态属 C；责任角色：平台扩展维护者（尚未指派）；逻辑依赖：security,artifact,hr。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M30：新 company 导入蓝图无原凭证和隐式授权；关闭所有模型仍可初始化停止/账本/恢复通道。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [34_EVOLUTION_SUPPLY_CHAIN.md](../modules/34_EVOLUTION_SUPPLY_CHAIN.md)


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/DEVELOPMENT_DAG.yaml) 细化为准，禁止执行者自行解释冲突。
