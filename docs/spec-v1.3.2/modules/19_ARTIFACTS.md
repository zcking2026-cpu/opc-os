# 交付物、企业资产与引用

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

## 元数据与存储

Artifact 字段 artifact_id、company_id、type、version、content_hash、storage_ref、owner、source_refs、source_task、dependency_refs、classification、verification_ref/status、rights、created_at、retention、lifecycle。支持文档、数据、代码、二进制、媒体、模型、Skill、Workflow、Decision、Evaluation。正式协作传 ID+version/hash，读取时校验 ACL 与完整性，不把聊天结论当正式交付。

大对象分块/流式，每块校验，完整 manifest hash 校验后才可提交版本；写入失败临时块按 TTL 回收。Git 适合代码与文本版本，对象存储是候选大文件方案；权威元数据由数据库控制，不能因为文件在磁盘上就视为已验收。

`POST /v1/artifacts` 通过内部 `SealStagedArtifact` 登记。调用者提交 expected_version，服务端 CAS 分配下一版本，并将不可变清单和产物版本同事务提交。登记服务从受控 staging 独立确定固定对象版本、实测 hash、任务及权利来源，校验请求中的定位和声明。`artifact_staging_manifest` 一次封存直接父版本和传递到原始来源的权利代际，`artifact_version` 绑定同公司的具体清单。新版本重新解析。字段、反查及拒绝条件见 [数据释放契约](../specifications/DATA_RELEASE_PROTOCOL.md)。

## 资产治理

AssetDependency 记录 owner/consumers/maintenance/deprecation 和价值归因。owner 退役必须移交，依赖版本废弃必须通知使用者并有迁移窗口。内容地址相同不等于权利范围相同；跨租户只允许显式公开授权资产去重，避免存在性泄漏。

产物修改创建新版本不覆盖已批准 hash。验证仅对具体版本、用途和评测范围生效。未取得商业授权的内容不能因“内部已验证”自动用于公开产品。

## 工程交付与依赖

建议阶段：A；责任角色：资产维护者（尚未指派）；逻辑依赖：security,data。接口字段以 [统一契约](../specifications/DATA_CONTRACTS.md) 为公共基线；局部算法与字段为 N 本次细化，历史原则依据 [来源账本](../SOURCE_LEDGER.md)。

模块验收 AC-M19：篡改 chunk 或版本后完整性失败；原 owner 退役时阻塞未移交资产；同 hash 不跨租户泄露元数据。 验收记录必须包含输入、配置/策略版本、实际输出、权威状态和外部证据；本包未执行。未决配置从 [开放问题](../architecture/OPEN_QUESTIONS.md) 对应门禁取得，不能用聊天示例填生产参数。


## v1.1 工程细化与规范引用

本版本新增细化作为本模块的实施候选契约；如果与上文概要冲突，以细化和 ADR 中明确列出的修订为准，未决冲突必须先评审，不得由执行者自行解释。

- [CORE_DATA_MODEL.md](../specifications/CORE_DATA_MODEL.md)
- [34_EVOLUTION_SUPPLY_CHAIN.md](../modules/34_EVOLUTION_SUPPLY_CHAIN.md)
