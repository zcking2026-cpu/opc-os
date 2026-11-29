# 递归预算与资源核算协议

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 1. 三种账本分离
BudgetAccount 表示经授权的经营额度；Envelope 表示根任务或子任务可使用的支出权限；Reservation 表示已向真实资源做出的承诺。Allocation/CostAllocation 仅记录责任中心，不再创造实际支出。资金余额、信用额度、预算授权、模型配额四者不等价。所有金额整数最小单位并携币种；GPU 秒、Token、调用次数等使用独立 unit；禁止混算。

| 实体 | 字段与关系 |
|---|---|
| BudgetAccount | company_id, account_id, parent_account_id, period, currency, limit, version, status |
| BudgetAllocation | source_account, target_account, cap, period, grant_ref, version |
| ResourceEnvelope | root_task_id, parent_envelope_id, funding_shares, hard_limits, delegation_caps, expires_at, version |
| Reservation | envelope, step/action, amount, unit, risk_hold, status, reserve_key, provider_ref |
| UsageEntry | usage_id, fact_id, provider_bill_key, unit, amount, posted_at, correction_of；UsageAllocation 关联预留、原分摊、覆盖额与超额 |
| CostAllocation | usage_id, beneficiary_account, share_basis, amount, allocation_version |

## 2. 预算守恒
对单一资源额度，account 自由授权额 = limit − direct settled − 根资金线未用承诺 − 不与专属占用重叠的待分配风险 − 跨期授权扣额 − 已承诺子账户额度（子账户自身支出不能再从 parent direct 扣一次）；子账户支出在合并财务视图向上汇总而非重复扣款。任务 envelope 是对该额度的分配，根 envelope 预占授权份额，子 envelope 仅拆分其份额，不在全局重新占一次；真实调用 reservation 从叶级可用份额转为占用。可用额不得为负；净剩余可因已发生实际费用超预留而为负，必须如实入账。不得通过跨组织调用、创建子任务或换模型重置额度。

资金账户额度下调若低于已承诺部分：冻结新支出、通知 owner，未用额度可按有效授权收回；既有义务不可删除。续期是新授权，不自动平移过去费用。多币种在账本各自对账；换汇估计另记汇率来源/时间，不能混淆原始费用。

## 3. 跨组织服务
REQUEST 明确 payer、beneficiary、max_cost、funding_shares 与费用类型。默认由请求方承担本次服务调用成本；研发公共资产是否从 Engineering 能力投资池支出，需要明确批准（拟议默认，不是用户已决定的财务规则）。若多方共同出资，按固定金额或比例原子预留各叶账户；任一不足全不准入。共享工具研发成本按投资项目管理，后续调用只计实际新增成本；可做内部摊销，但与真实公司总费用分开。取消时释放未用承诺给原出资账户，已发生和不确定成本继续追踪。

## 4. 准入、计量、对账
```
reserve(root, envelope, profile, step, estimate, request_key):
    lock(account/envelope/resource rows in canonical order)
    verify current grant, all ancestor allocations and root caps
    verify complete resource set incl. protected review capacity
    if any unavailable: rollback all; return BUDGET_EXCEEDED or RESOURCE_BUSY
    insert unique reservation(s); lease + outbox in same transaction
```
结算将已归属费用按资金线拆为额度覆盖额和超额，并保留其他分支或其他预留的占用。根承诺仅扣除额度覆盖额。超额触发冻结，真实事实仍继续入账。详见 [工程预算与算例](../engineering/BUDGET_ACCOUNTING_SPEC.md) 和 [晚到事实契约](../engineering/FACT_INGESTION_PROTOCOL.md)。

## 5. 智能预算归属
所有模型推理、任务分类、摘要、查询改写、embedding、reranking、验证、子 Agent、重试、推测分支、工具内部模型及 Codex 执行均关联 root_task_id 和 spend category。对外部不可拆分计量采用总费用及风险预留，明确 unknown，禁止按零成本计算。非业务系统维护任务须使用显式 maintenance envelope。安全与必要核实拥有独立保护额度，不得被普通任务耗尽。审核不可在业务执行花光预算后被跳过。

## 6. 验收
并发最后一元、两方出资失败回滚、父额度下调、子预算重复领取、账单重复/更正、超额实际负债、取消共享任务、Codex 未确认费用、验收资源饥饿均需自动化负例。每个 UsageEntry 在公司真实总账只出现一次；子任务、责任中心统计不得改变这一事实。


## v1.2 工程契约
本节上文为逻辑概述；涉及 M0/M1 的细化以 [新工程契约](../engineering/BUDGET_ACCOUNTING_SPEC.md) 为准。未覆盖部分保留，冲突登记后再实施。

账户到期进入 CLOSING，关闭后续期另行授权。跨期晚到回记原期并按同单位调整当前准入，无法定位账户时冻结公司新支出。逐笔、已封账桶及独立账户 credit 的归属和免收释放以[账单协议](../engineering/BILL_ALLOCATION_PROTOCOL.md)为准。
