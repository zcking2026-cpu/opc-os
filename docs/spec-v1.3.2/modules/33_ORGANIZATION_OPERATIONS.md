# 组织经营、决策、项目与主动工作

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 初始组织蓝图
Founder 是唯一人类最高控制主体。Executive 负责授权经营协调；Audit 独立监督，不受被审核者的任务完成压力。其余逻辑组织如下，初期可由少量受限 Agent 和按需运行角色共同承担；同一身份不能自审自己提交的高风险结果。组织树允许递归扩张，不意味着固定十二个常驻模型。
| 组织 | 使命/服务 | KPI与自治边界 |
|---|---|---|
| Executive | 目标、资源协调、组织争议 | 经营结果、交付质量、人类注意力；重大事项交 Founder |
| HR | 能力缺口分析、招聘、Compiler、试用/退役 | 合格能力、净收益；不授予新权限 |
| Finance | 预算、成本、对账、投资分析 | 预算承诺、实际现金流；不自行付款 |
| Audit | 安全、独立评测、事故与合规 | 真实违规和发现率；不可被经营权重覆盖 |
| Intelligence | 市场研究、预测、趋势与竞争证据 | 证据质量和预测校准 |
| Knowledge | RAG、记忆、Skill、来源与知识治理 | 复用净收益、检索质量、纠错 |
| Infrastructure | 算力、平台稳定、服务运维 | SLO、恢复与资源成本 |
| Media | 资讯采集、内容与渠道运营 | 合格内容、时效、真实转化 |
| Product | 用户需求、产品管理、外部软件业务 | 用户价值、留存、净贡献 |
| Engineering | 程序化、Codex 开发、内部工具维护 | 独立验收、复用净收益、技术债 |
| Growth | 分发、获客、商业化 | 获客和转化的真实效果 |
| Incubator | 有预算的低风险新业务实验 | 验证假设、止损、转正率 |

**第一版组织。** 第一版使用预置静态组织：Executive（创始人代理）、Media（运营）、能力采购，不做 HR 动态派生。跨组织路由只保留最小形式：Media 需要新能力时向能力采购发 REQUEST，结果沿 return_to 交回 Media。上表其余组织为完整蓝图，按需在后续阶段实例化。

每个组织的 Blueprint 包括 mandate、parent、roles、service_catalog、authority_scope、data_scope、budget_allocation、SLO、KPI、expansion/retirement triggers。模板不携私有数据、凭证或真实权限；安装时重新授权。完整蓝图的最小角色为 Executive、Media、Engineering、HR、Finance、Audit，Knowledge 可按需由独立能力承担；第一版以上述三个预置组织代替。服务目录定义 input/output、SLA、成本/出资方、目的、数据返回范围、验收和异常。共同上级路由默认：本组织无法解决→沿父链寻找有权协调的最近共同上级→下派目标组织→结果沿 return_to 回请求方；预授权直调是可选例外，默认禁用。每跳检查租户、grant、预算、TTL、hop/depth，根无解即沿 return_to 返回原因并停止上报；请求方按 [任务协议](04_TASK_PROTOCOL.md) 检查依赖性质与父任务状态。可选服务缺失记入请求记录，只有必需依赖阻断推进时才阻塞活动父任务。

## 1A. 独立性按风险分级

一人公司只有创始人一个人类，独立性按风险分级，不处处要求不同的人：

| 事项 | 由谁负责 |
|---|---|
| 第 3 级调整（见 [M20](20_EVOLUTION.md)）、花钱、启用新 MCP | 创始人本人终审 |
| 对外发布 | 前若干篇逐篇由创始人终审。创始人批准账号方向和内容风格之后，同方向的日常内容自动发布，创始人看每周汇总。新方向、新平台、敏感话题的内容，仍须创始人先审 |
| 日常产出的质量验收 | 验收 Agent。它与执行 Agent 使用不同的模型或不同的供应商，创始人按比例抽检 |
| 对创始人封存样本或答案 | 不设。创始人是经营者本人，不需要防自己 |

**独立性最低判定条件：** 验收者与执行者的身份不同，且模型或供应商至少有一项不同；验收者看不到执行者的中间推理，只看交付物和原始证据。同一身份不能验收自己提交的结果。逐篇终审的篇数由创始人在 M0 填写。

**方向发布授权。** “批准方向和风格后同方向日常内容自动发布”以一种长期 Grant 实现，不是对每篇内容的 Approval：Grant 的 resource_scope 写明账号、平台、内容方向与风格版本；limits 写明每周最多篇数和单篇字数等上限；设 expires_at，到期须创始人续批；创始人可随时撤销，撤销通过 revocation_epoch 立即阻断新发布，已交接的发布按 Action 协议核实。每篇发布仍走 Publish Action 的派发、出口与来源释放门禁，只是免去创始人逐篇点击：受控策略服务从该 Grant 为具体 Action 签发一次性精确 Approval；提交仍须携带 approval_id，不能拿 Grant 直接派发。下列情况不在 Grant 范围内，回退为逐篇 Approval：新方向、新平台、风格版本变化，以及由验收 Agent 判定或关键词规则命中的敏感话题；判定不确定时按敏感处理。见 [M23](23_SECURITY.md)。

## 2. Decision Protocol（重大经营决策）
DecisionCase 包含 decision_id、goal/project_ref、owner、options、constraint_refs、evidence、domain_weights、uncertainty、deadline、approval_policy、valid_until。先冻结问题、可选方案和硬条件；专业 Agent 独立提交意见，包含证据、反例、假设、置信区间和可能损失。参考权重按领域、历史校准及证据质量确定；不可将相同模型的一致意见当作独立证据；财务预算、安全/合规、授权等强制约束不参与加权投票。意见相悖时补证据或进行小规模可逆实验；若仍不能解决，在时限内升级有权责任人。状态 DRAFT→COLLECTING→REVIEWING→APPROVAL_PENDING→APPROVED/REJECTED/DEFERRED，生效后 EXPIRED/SUPERSEDED；所有决策保留异议和原证据。决定生效不等于授权任意外部操作，后续 Action 仍须独立授权。结果按 7/30/90 日等业务适宜窗口回填（示例），校准预测与权重，不能改写原预测。

## 3. 主动工作 Initiative Protocol
持续使命绑定允许的触发器、行动范围、最大频率、每日/月预算、禁止事项、验收与 stop 条件。时间、市场事件、指标偏离、资产过期、失败重复等事件触发有限 Proposal，而非让 Agent 无限运行。提案含预计价值、证据、成本、时效、重复键和最低验证方案。准入去重、风险/预算/权限审查，获授权后成为正式 Task；未获批准不派发。相同市场信号合并窗口、冷却与最大派生深度，防止工作风暴；低价值/无进展任务止损。Founder 缺席仅继续预授权任务，重大决策暂停。

## 4. Project / Portfolio
Project 是有独立长期责任的资产容器：charter、owner、goal versions、members/roles、budget envelope、milestones、backlog、dependencies、risks、decision log、release refs、business metrics、exit criteria。ProjectMember 不改变 home_org 或越权访问。状态 PROPOSED→APPROVED→ACTIVE↔PAUSED→CLOSING→CLOSED；取消进入 CLOSING，核实未决 Action、移交资产、结算、处理客户承诺才关闭；已完成版本和决策保留。Portfolio 比较商业价值、成本、容量和风险，优先级不是权限。跨项目依赖建 DAG，暂停不自动删除共享服务或消费者。

## 5. 冲突与服务
Conflict 记录参与组织、争点、证据、影响任务、当前 owner、决策期限与允许的临时处置。资源冲突由 Resource Manager/共同上级解决；目标由 Executive；专业意见由 DecisionCase；风险由 Audit/Governance；重大方向由 Founder。无解时有限升级，冻结有风险行动，原责任不空缺。客户承诺先验证真实能力、SLA 和预算，再由有权主体生效；退款/发布/付款仍走 Action Ledger。对外客户身份、订阅、权益和供应商风险在真实商业接入前具体设计。

## 6. 创始人注意力
AttentionItem 记录 type、source_org、task/decision_ref、priority、deadline、evidence、options、recommendation、ignored_consequence、human_minutes_estimate、default_authorized_behavior、dedup key。聚合同类问题但不合并不同参数的批准。P0 事故即时通知；普通审批合并批次；无人回复绝不是批准。系统记录实际人工分钟，只有反复低风险审批且经过授权才沉淀为预授权规则。创始人每周花在审批和审阅上的分钟数设硬上限（数值由创始人在 M0 填写）。系统统计实际分钟数并在每周汇总中与上限对比；连续超过上限时，系统提出简化方案（如提高预审准确率、给某类事项申请预授权），由创始人决定是否采纳。界面提供 inspect、pause、redirect、reassign、reprioritize、budget、context、revoke、fork、abort；变更版本和审计不可省略。

## 7. 验收与分期
M2 验证预置静态组织安装、Media 向能力采购的请求及返回、无权访问/死循环、独立性判定条件，并按 [G17 组织控制用例](../engineering/ORG_CONTROL_CASES.md) 核对路由失败、计划变更和责任移交；M3 验证主动工作在配额内发现重复工作，经验闭环与创始人分钟上限按 [M32](32_MVP.md) 验收；M4 验证重大分歧、客户承诺、项目退出和真实经营反馈。高级 Portfolio 和多公司模板属 B/C，不阻塞安全最小闭环。


## v1.2 规范引用
M0/M1 实施及后续扩展以 [对应工程契约](../engineering/P1_PROTOCOLS.md) 细化为准，禁止执行者自行解释冲突。
