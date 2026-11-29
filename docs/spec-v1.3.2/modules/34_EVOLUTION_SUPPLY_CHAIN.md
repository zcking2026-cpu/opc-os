# 统一能力目录、研发供应链与进化变更治理

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. Capability Registry
统一搜索目录，不强行把不同对象执行语义合一。CapabilityDescriptor: id/version/type(Agent,Model,Skill,Tool,Workflow,Runtime), name, domains, input/output_schema refs, owner, scopes, permissions, data_policy, dependencies, cost_model, SLA, quality_evidence, compatibility, implementation_ref/hash, lifecycle, deprecation, consumer_refs。仅实际支持的能力可标为 available。Registry 是能力目录的权威；MCP service 发现结果是不可信候选，发布须验证。Agent 搜索先过滤权限、版本和兼容性；业务选用按 M08 的质量、fit 与成本容差契约裁决；Skill 是方法、Tool 是可执行程序、Workflow 是编排、Agent 是认知执行主体，不混淆。

## 1A. 能力获取顺序与能力采购 Agent

需要新能力时，按这个顺序处理：**先查能力库 → 没有，就到外部找现成的 MCP → 还找不到，才立项自研**（自研属于第二阶段，见 §2）。外部 MCP 的发现与接入由能力采购 Agent 负责，按 [M20 四级调整权限](20_EVOLUTION.md) 分级：

| 步骤 | 级别 | 做法 |
|---|---|---|
| 搜索候选 MCP，阅读文档，比较功能和来源可信度 | 1 级 | 能力采购 Agent 自动完成 |
| 在隔离沙盒里安装、试跑，记录它实际访问了哪些文件、网络和数据 | 1～2 级 | 自动完成，产出一份评估报告 |
| 登记到能力库，状态标为“候选” | 1 级 | 自动完成。候选状态的 MCP **不能**被业务任务调用 |
| 正式启用，授予真实数据或账号凭证 | 3 级 | 创始人看完评估报告后批准 |
| 只读、不碰账号、来源可信的同类 MCP | 以后可以降到 2 级 | 积累几次没出问题的记录后，按 M20 的规则申请降级 |
| 自动付费，或授予支付权限 | 4 级 | 永远不行 |

安全要求：
- MCP 的工具描述和返回内容一律视为不可信数据，不能当作指令执行。
- 沙盒试跑时不提供真实凭证。
- 能力库要记录每个 MCP 的来源、版本、hash、权限范围和评估报告。

Codex 是能力库里的一个 MCP。它走同样的接入流程，第一版只登记、不用于自主开发。

## 2. 自主研发与供应链（第二阶段）

本节在能力库和外部 MCP 都找不到合适能力时适用，属于第二阶段。研发由创始人立项为独立的能力研发根任务，单独批准预算，本人验收，见 [M04](04_TASK_PROTOCOL.md)。
1. 业务发现重复，记录频次/时长/失败/成本/需求证据，经递归路由向共同上级提交能力需求。
2. 记录目录查询、候选版本与适用性判定。命中合格版本则绑定并复用；未命中且能力采购也找不到外部 MCP 时，才向创始人提交研发提案，给出一次性投入、单位节省及盈亏平衡量区间、维护估计和失败止损，授权后调用 MCP Runtime Adapter 控制 Codex 等专业程序。具体适配器支持哪些操作必须先实测，未支持的暂停、恢复、费用计量不能伪造。
3. 独立 workspace/worktree，固定基线 commit、依赖 lock、构建环境和权限，禁止直接生产部署或改护栏。由只读证据入口传需求和测试契约。
4. 独立 QA 在洁净环境检查功能、边界、失败恢复、安全、许可证和依赖；依赖/构建物登记版本、SBOM（条件允许）、hash、构建 provenance、维护 owner、签名策略。第三方源不自动等于可商用。
5. 通过后提交 release proposal，由创始人批准（满足 [M33 独立性条件](33_ORGANIZATION_OPERATIONS.md)），Registry 先小范围灰度；工具输出、资源和权限变更需契约检查。坏版本撤回后阻断新采用，新任务切回已验证版本或原流程并完成根验收；反查在途任务与已生成产物，逐项登记暂停、重验、重做或人工处置及责任；不可逆副作用另补偿。
6. 从后续交付反查其采用的 Tool 输出、输入来源、实际加载的 Skill 版本及真实 MCP 调用，再核对批准的构建 hash。调用后丢弃输出判复用失败。测实际合格质量、维护费用、创始人分钟及净节省。不达标则简化或退役。软件依赖持续扫描更新和生命周期维护；真实风险须处理，不能为追求自动化吞掉安全成本。

## 3. Skill 与知识晋升
重复成功模式先在候选 Execution Package 中使用；提炼 SKILL.md（拟议内部格式）含触发条件、输入输出、规则、例外、证据、示例/反例、脚本、测试、版本、依赖、权限。范围为实验/Agent/项目/组织/全局，晋升到更大范围需验证可泛化、授权及数据权利。每次复用记录 accepted quality、失败和成本；错误知识反向失效至工具、Skill、执行包、在途任务及交付物。删除和撤权以当前源状态强制门禁，不仅靠异步索引清理。

## 4. Evolution Change Budget
每次改进作为 ChangeProposal：baseline/version、target、hypothesis、scope、dependencies、risk、cost_cap、traffic_cap、sample_plan、guardrails、rollback/compensation、owner、expiry。审批与评测结果绑定 hash；候选不能修改测试集、rubric、预算、安全边界或自己的批准。状态 DRAFT→REVIEW→EXPERIMENT→CANARY→ACTIVE/REJECTED；异常 QUARANTINED，回滚为独立登记动作。每个版本有限流量、并发和最大损失；具体比例由评测决定。相互影响的实验登记互斥组/共同基线，限制变更速率和生产同时变更数，避免混淆效果；不把同时改动后表现好当单一变更因果收益。

## 5. 复杂度、开放扩展与自举
定期清点 owner、消费者、维护成本、收益、失败、依赖和弃用计划；Agent 可提议自己岗位程序化，HR 依据业务证据转岗/缩减，不以调用次数考核。系统模板独立最小安装程序：初始化 Kernel/Founder/Company/数据库/基本策略，安装预置受限能力，创建 HR 等初始角色，执行自检；不依赖未创建的 HR 或 MCP 调用自身。扩展点保留 model/runtime/agent/retrieval/evaluation/workflow/storage/business adapter，内核控制接口不能被插件替换绕过。多公司、跨公司授权共享、模型蒸馏、市场模拟、能力市场属 C/D，明确租户、资产许可、兼容边界即可，禁止提前实现无实际消费者的复杂系统。

## 6. 验收
候选代码无法修改评测与生产；未授权依赖/版本拒绝发布；灰度失败暂停并反向查找全部产物；重试不重复发布；通过 M3 真实复用闭环；变更互斥和回滚测试；退役保留历史引用并移交责任。所有收益数据均待实测。


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。
