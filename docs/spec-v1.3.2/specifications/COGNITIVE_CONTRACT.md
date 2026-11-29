# 上下文、记忆及检索执行契约

版本：v1.3.2-draft · 2026-11-27

状态：拟议规范，未获创始人冻结批准；非已实现系统，验收未执行。新增字段和算法是本次工程建议。

## 上下文构建
输入 ContextRequest(company,identity,task,run,step,manifest_ref,model_profile,query,purpose,deadline,budget_ref)。读取当前政策、目标、任务、执行资格；构建 pinned L0/当前根验收、L1战略、L2组织、L3身份、L4项目任务、L5授权证据、L6工具技能、L7状态。可用输入上限=min(model_context_limit, task_context_budget)−output_reserve−tool_return_reserve−tokenization_margin；按实际 tokenizer 估算。先保必须项，剩余按 relevance/freshness/evidence/utility/token 选择；允许分页、提取结构字段、按需加载工具描述。最低集超出则拆任务/更换兼容模型或 CONTEXT_OVERFLOW，不截治理规则。ContextSnapshot 保存 item refs/hash、构建策略、模型/权限版本、实际 token 计量、被裁剪范围；保留引用不需要复制所有原文。缓存 key 包含 company、purpose、ACL/源版本、model/config/数据时间；每次释放仍检查当前授权和来源。Handoff 传最小目的、输入引用、验收、执行状态、未决动作、例外、禁止项和期限；不传明文密钥或整段历史。

## Hybrid RAG
输入 RetrievalQuery(scope,purpose,intent,entities,as_of_valid_time,as_known_at,required_evidence,budget,limit)。权威余额、授权、任务状态优先结构化 API/SQL；其余由查询规划决定关键词+向量，按需加图/实体/外部批准来源。在每一路数据源做 ACL、租户、用途、有效时间及记录时间硬过滤，不能先跨租户检索再靠提示词隐藏。融合候选可采用 reciprocal rank fusion `sum 1/(k+rank)`，k 为实验参数；重排使用证据权威性、时间、相关性、独立来源及反例，不把语义相似当真值。结果返回 chunk/source/version/hash、有效期、访问限制、引用范围、反证和缺口。只有预先授权的补检次数及预算内进行有限追加；缺证据时标不确定或 RETRIEVAL_INSUFFICIENT。

## 记忆与索引
工作记忆 run scoped；情景任务经历、语义知识、程序经验、关系知识分别保留用途、来源和验证状态。候选→验证→晋升→失效/归档/删除。Fact、Observation、Hypothesis、Belief、Prediction、Decision、Policy 分型；政策只能由授权流程变更，预测后续追加结果并校准，失败案例区分确认根因和猜测。有效时间/记录时间双轴避免回放使用未来资料。来源撤回立即阻断后续出口，反向依赖索引找缓存/chunk/Skill/Workflow/产物/在途任务；删除传播包含备份策略和恢复后再应用撤权记录。embedding/解析器版本固定，新索引并行回填、校验、切换、退役。跨语言及图片/表格根据独立测试决定支持范围。

## Execution RAG 与验证
只检索同授权目的的历史执行轨迹和失败案例，包含 task type、difficulty、profile、版本、质量/成本/延迟、抽检概率、已知/未知结果及业务反馈；不可将相似历史当本次成功保证。离线基准测 Recall@K、MRR/NDCG、证据正确性、引用时效、拒绝率、ACL 零泄露、P95 延迟、token/全成本；以冻结标注集比较关键词、向量、混合、重排、补检的消融效果。历史无数据时使用预置评测 profile，不伪造经验。
