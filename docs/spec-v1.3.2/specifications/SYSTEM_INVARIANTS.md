# 内核与系统不变量

版本：v1.3.2-draft · 2026-11-27

状态：设计建议基线，未签署冻结；所有系统功能均未核验实现、所有运行验收均未执行。本文的“必须/禁止”是拟议规范约束，不是现有系统能力。

| ID | 不变量 | 断言 |
|---|---|---|
| INV-001 | 单提交资格 | 旧epoch不可提交，即使进程复活 |
| INV-002 | 权限不膨胀 | 委派/权重/Skill不能增加有效许可 |
| INV-003 | 预算占用有界 | 并发准入承诺不超过额度，真实欠费另记 |
| INV-004 | 重复不重复生效 | 相同事件/账单本地只入账一次 |
| INV-005 | UNKNOWN不盲重试 | 远端未核实禁止重复写 |
| INV-006 | 停止优先 | 新准入和提交读stop_epoch |
| INV-007 | 版本固定 | Run依赖与审批hash不静默变化 |
| INV-008 | 完成有验收 | Task COMPLETED引用授权验收证据 |
| INV-009 | 租户隔离 | company/ACL/目的贯穿检索缓存日志与运行 |
| INV-010 | 来源可回溯 | 产物知识配置可定位源和依赖 |
| INV-011 | 进化不改护栏 | 候选无权写核心政策和验收 |
| INV-012 | 共享取消安全 | 一个consumer取消不杀其他consumer依赖 |

测试采用属性/状态序列生成与故障注入，不以 Agent 自述遵守验收。覆盖 claim/renew/expire/revoke/commit/timeout/reconcile/cancel/settle/replay 的交错；每个历史版本和跨租户负例都应保持不变量。账本不可用时禁止新写副作用；查询和补偿是不同权限，不能把“核实”伪装成再次执行。


## v1.2 联合约束
[跨实体不变量](../engineering/CROSS_ENTITY_INVARIANTS.yaml) 补足Task/Step/Lease/Action/Approval/Reservation组合状态，事实权限与新业务权限分离。
