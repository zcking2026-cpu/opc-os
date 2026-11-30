# OPC OS — 架构重构总设计书（v5.0 收敛基线）

> **来源**：参考 `OPC-OS-v4.0.0-draft` 完整设计包，经架构审计、去冗余裁剪与缺口补齐后形成，已于 2026-11-30 获创始人确认。  
> **技术栈**：100% TypeScript 全栈 Monorepo（Node.js 22+ LTS / pnpm / Fastify / Drizzle + 显式 SQL / Zod / React + Next.js）+ PostgreSQL 16+（含 `pgvector`）+ 隔离沙盒（MCP 工具语言无关，默认 TS，按需外挂 Python）。

---

## 1. 工程前提与核心边界

1. **起步形态**：Phase 1–3 采用**单机模块化单体**（代码层强制模块依赖方向与权限边界），仅将不可信代码、第三方 MCP Server 与 Coding Agent 研发工作区隔离进独立沙盒进程/容器。
2. **多租户策略**：全表保留 `company_id` 字段与强制租户查询封装，Phase 1–4 面向单公司不启用重型全表 PostgreSQL RLS 与跨公司协调服务，留好 Phase 5 平滑升级口。
3. **精度与线协议**：所有金额统一以最小整数单位（微美元 `micro-USD`，TS `BigInt` + PG `bigint`）存储与计算，Token/时长使用整数；幂等摘要采用标准 RFC 8785 (JCS) JSON 规范化哈希 + `(company_id, principal_id, operation, idempotency_key)` 唯一约束。
4. **首条验证业务线**：Phase 3 默认以“授权公开资讯采集 → 去重清洗 → 发现重复 → 研发封装 MCP 工具 + 提炼 Skill → 下一轮复用验证全成本与耗时”作为闭环试金石（架构完全业务无关，可随时替换）。

---

## 2. 系统核心不变量（从 v4.0.0 继承）

1. **人类主权与确定性小内核**：Agent 与模型输出均为不可信意图（Intent），授权、预算守恒、状态流转、外部副作用派发与急停/恢复全部由确定性代码在 PostgreSQL 事务内裁决。
2. **PostgreSQL 单一状态权威**：Phase 1–4 不引入 Temporal / Kafka / Redis 作为第二状态源；依托 ACID 事务、CAS 乐观锁、Fencing Epoch 与事务 Outbox 保证一致性。
3. **职责分离与事实对账解耦**：执行发起者不可自批（`ApproveAction`），成果生产者不可自验（`VerifyStep`）；即便原执行主体撤权或 Lease 过期，独立财务/对账仍可结清真实账单与外部事实（`SettleUsage` / `ReconcileFact`），但不可借机重发外部动作。
4. **层级预算守恒**：任一 `Envelope` 必须满足 `cap = free + delegated + held + risk + actual`；可用额不得为负；外部真实超额费用必须如实入账（净剩余可为负）并立即冻结新支出，冲正只追加新账目，历史账目不可篡改。
5. **编制与出站请求并发分离**：`max_agents`（非退役 Agent 编制数，休眠仍占位）与 `max_requests`（实时受控生产网关出站槽位）独立管控；满槽进入持久公平队列（`max_queued` / `max_wait_ms`），等待不占推理槽，严禁持父槽阻塞等待子网关。
6. **递归组织与共同上级路由（LCA）**：部门自治，超出能力或权限时携带 `source` 与 `return_to` 上报至最近共同上级（LCA）下派承接部门，结果原路回请求方验收。
7. **进化防火墙**：任何自进化流水线（HR / Coding Agent / Skill 晋升）严禁修改 `@opc/kernel`、权限策略、预算账本、验收标准或进化防火墙自身。

---

## 3. 六大核心模块架构

| 包/应用 | 核心职责 | 依赖规则 |
|---|---|---|
| `packages/shared` | 统一错误码、Branded IDs、`BigInt` 微单位工具、RFC 8785 规范化哈希、共享 Zod Schema、脱敏结构化日志 | 无内部依赖 |
| `packages/domain` | 纯领域模型、5 大核心状态机转换表、预算守恒纯算法、编制/并发槽公平算法、18 命令声明式权限与职责分离评估器 | 仅依赖 `shared`（零 IO） |
| `packages/kernel` | PostgreSQL 单一权威事务引擎、Command Bus（认证/鉴权/职责分离/幂等）、任务/租约/预算/配额/事件 Outbox/Wait/急停 | 依赖 `shared`, `domain` |
| `packages/gateway` | Model Gateway（多厂商流式+真实 usage）、MCP Gateway、能力协商 Coding Runtime 适配器、Docker 隔离沙盒、内容寻址 Artifact Store、密钥注入与 Egress 代理 | 依赖 `shared`, `domain` |
| `packages/runtime` | 可信 Harness 循环（Zod 输出校验 + 死循环熔断）、8 层 Context 组装器、Session/Checkpoint 恢复、静态/动态 Profile 路由、双时间 Memory & ACL-First Hybrid RAG | 依赖 `shared`, `domain`, `kernel` ports, `gateway` ports |
| `packages/org` | 递归组织树、LCA 路由、服务目录与 Mailbox、HR + Blueprint + Compiler 生命周期、自进化研发流水线、独立评测与经营分析 | 依赖 `shared`, `domain`, `kernel`, `gateway`, `runtime` |
| `apps/server` | 单体运行入口（Fastify HTTP API + 后台 Scheduler/Outbox/Queue 消费） | 组装各包 |
| `apps/console` | React / Next.js 创始人控制台（Phase 1 起同步迭代） | 仅依赖 `shared` + API |
| `apps/cli` | `opc` 受控 CLI（`init` 自举、配额配置、急停/恢复、离线回放调试） | 仅依赖 `shared` + API/Kernel |

---

## 4. 收敛后的 18 个核心领域命令

将原 v4.0 OpenAPI 的 44 个操作收敛为 18 个高内聚命令（保留全部语义、逐入口鉴权、职责分离与幂等回执）：

1. **治理与自举（4）**：`BootstrapCompany`、`SetQuotaPolicy`、`StopCompany`、`RearmCompany`
2. **任务与执行（5）**：`CreateTask`、`TransitionTask`、`ClaimStep`、`SubmitStepOutcome`（合并心跳/检查点/等待/结果提交的强类型变体）、`VerifyStep`
3. **外部副作用与财务（5）**：`PrepareAction`、`ApproveAction`、`CommitAction`、`ReconcileFact`、`SettleUsage`（含冲正）
4. **组织、HR 与能力演进（3）**：`RouteOrgRequest`（含跨组织转发与移交）、`ManageAgentLifecycle`（Blueprint 提案 / Compile / Evaluate / Trial / Activate / Retire）、`PublishCapability`（Tool / Skill / Memory 晋升与撤回）
5. **受权只读查询与事件流（1 组）**：`QueryAuthorizedView`（含 `GetCommandResult` 与 `ReadEvents` / `AckEvents` 的订阅代际与原主体可见性保护）

---

## 5. 全生命周期分阶段路线图（1:1 映射原设计书 M0–M15）

遵循“**M0–M4 顺序打穿单公司核心闭环，M5–M15 预留架构扩展位、按真实经营证据条件开启**”的原则，完整覆盖原 `OPC-OS-v4.0.0-draft` 的 16 个里程碑：

### 第一梯队：核心操作系统闭环（M0–M4 → 单公司 OPC OS v1.0，顺序必建）
* **Phase 0 / M0（底座与探针）**：TS Monorepo、Docker PostgreSQL 16 (`pgvector`) 迁移夹具、离线 Mock Model/MCP 与固定留出样本、`@opc/shared` & `@opc/domain` 冻结契约与单测、真实 Docker 沙盒安全负例与外部适配器实测报告。
* **Phase 1 / M1（确定性小内核 v0.1）**：无模型自举（`opc init`）、核心状态机/Lease/Fencing/Outbox/Wait/急停与安全恢复、层级预算账本与全局编制/请求并发槽公平队列、外部动作线性化（Prepare/Approve/Commit/Reconcile）与内容寻址 Artifact、真实 Model/MCP Gateway、可信 Harness + 8 层静态 Context + Checkpoint、极简 Founder Console v0.1 + 外部通知通道、9 项必过并发与故障注入负例。
* **Phase 2 / M2（递归组织与动态 HR v0.2）**：递归组织树（无环防锁）、LCA 共同上级路由与服务目录、跨部门责任交接与持久 Mailbox、HR + Blueprint + Compiler 全生命周期与安全退役、Console v0.2。
* **Phase 3 / M3（记忆、自进化研发与真实降本 v0.3）**：双时间 Memory + ACL 优先 Hybrid RAG + 来源撤回反向失效链、Capability Registry 与 ExecutionPackage / Skill 晋升与回滚、MCP 驱动 Coding Agent 在隔离 worktree/沙盒自主研发与进化防火墙、Execution RAG 与 A/B/C 真实全成本对照评测。
* **Phase 4 / M4（有限真实经营与生产可靠性 v1.0）**：客户承诺与项目管理、五态收入账本（预计/成交/结算/到账/可用现金，禁 Agent 自报实收）与只读绩效归因、有界主动工作（固定 UTC 周期 + 错过周期有界补跑）与 Attention Router、离线回放调试器与 `recovery_epoch` 独立灾备恢复演练、Console v1.0。

### 第二梯队：单公司自进化深化（M5–M7，v1.0 稳定运行后按需开启）
* **Phase 5 / M5（持续经营与运营成熟）**：30/90 天窗口 SLO 观察与复盘、资产与技术债全生命周期退役、供应商断联与配额耗尽连续性演练。
* **Phase 6 / M6（高级智能资源优化）**：反馈驱动权重自动校准（冷却/回滞防抖）、联合认知策略优化、异构算力/本地 GPU 调度、可选垂类模型蒸馏研究。
* **Phase 7 / M7（受控系统自主研发）**：OPC 在独立 Staging/CI 隔离环境针对自身瓶颈与故障提出代码/策略改进 PR（进化防火墙硬阻断修改 Kernel/护栏，人工批准发布）。

### 第三梯队：规模化、多公司与生态（M8–M10，按扩张需求开启）
* **Phase 8 / M8（多公司与集团治理）**：启用 PostgreSQL 严格 RLS 多租户隔离、集团总配额受控分发、独立账套与跨公司合规结算。
* **Phase 9 / M9（开放能力与签名插件生态）**：第三方 MCP/Skill/组织蓝图包签名验证、安装与执行权限分离、供应链撤销与兼容升级。
* **Phase 10 / M10（通用企业基础设施与分布式平台化）**：按既有端口拆分独立 Worker/Gateway 集群、独立事件总线与高吞吐横向扩容。

### 第四梯队：创新、科学经营、联邦与长期成熟（M11–M15，按需独立分支）
* **Phase 11 / M11（自主创新与商业孵化）**：独立孵化器组织、预算封套与自动化止损退出门禁。
* **Phase 12 / M12（科学化经营与因果决策）**：预登记对照实验、因果归因评估（替代相关性拍脑袋决策）。
* **Phase 13 / M13（独立企业联邦协作）**：跨独立法人实体的受控联邦协作、数据权利边界与外部合约结算。
* **Phase 14 / M14（持续技术适应与可移植迁移）**：版本化全资产无损导出、模型/Runtime/存储底层无损替换与旧环境退出（基础可移植契约自 M0 预留）。
* **Phase 15 / M15（长期自进化企业成熟度滚动评估）**：七维成熟度滚动复盘、开放需求池与有序暂停/接管/退出治理（持续演进态，非代码终点）。
