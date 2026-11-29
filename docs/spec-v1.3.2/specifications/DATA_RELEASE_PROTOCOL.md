# DataReleaseGate 数据释放与来源撤回契约

状态：候选工程契约，等待 M0 实现细化及运行验证。

## 适用边界

所有会把数据交给新的接收方或执行上下文的路径都受门禁控制，包括模型上传、MCP 参数及子调用、跨组织结果、缓存内容重新使用、产物读取或导出、流式转发。接收方包括组织、服务、外部提供方及其区域。无法约束的子调用禁止携带受限输入。

## 核对与裁决

1. 从认证上下文确定公司、原始发起主体、代理或委派链、目的、接收方及请求操作。核对当前完整 Grant、撤权代际及接收方、供应商和地区限制。
2. 从可信资产记录取得内容引用与完整派生图，解析每个原始来源的固定 ID、版本和当初关联的权利代际。向权威来源服务重新读取该版本当前有效状态、权利以及单调递增的权利或撤回代际。缓存与标签中的状态只能用来定位或比较。版本或代际不一致、原始来源不可验证、链路不完整或权威服务不可用时，拒绝释放受影响内容。重验须重建可信引用后再申请释放。
3. 检查每个来源对目的、接收方、地区和保留期的限制，取全部适用限制的交集。降密或去标识化需要独立验证及批准，仍保留可审计的原始来源链，并按批准明确的范围处理权利。
4. 在唯一受控出口登记释放决定。权威撤回与释放资格登记须有明确的顺序，撤回已经提交时，旧权利代际不得取得新资格。M0 须验证采用的事务或等价代际栅栏。按实际释放单元裁决，流式传输逐块登记并复查；已交接给接收方的数据按已释放或可能已释放记录，后续块受当前状态约束。拒绝记录作用域、原因码、代际和证据引用，日志不写入被拦截内容。

权威撤回先提交状态及新代际，随后以异步事件回收索引、缓存、上下文和下游产物，并触发重验。即使事件尚未投递，数据出口也必须读取当前权威状态。

## 登记与反查

`RegisterArtifact` 的输入保持原契约。服务从认证上下文取公司，解析该公司与任务控制的 staging 句柄，固定不可覆盖的对象版本，复核实际字节摘要，并按现有 CAS 确定 `logical_id/version`。可信采集器从摄取凭证或执行时实际读取的输入记录解析直接父版本及权威来源元数据。请求中的 `storage_ref` 只作定位，`content_hash`、`rights_ref`、`classification` 均须与可信记录一致。业务调用者、Worker 和普通登记角色无权写清单。仅有一个内容 hash 无法选择权利来源。

### 内部操作 SealStagedArtifact

可信登记服务在租户守卫内调用封存操作，身份必须持有受控采集器的内部清单写资格。输入为已认证公司、task_id、logical_id、expected_version、不可覆盖的 storage_ref 及其可信摄取/读取凭据。采集器先在事务外验证固定对象字节与摘要；进入事务后复核对象固定身份、当前授权、来源权利和任务绑定。客户端提交的 hash、分级、权利只作一致性断言。来源服务不可用、凭据缺失、非固定对象、漏父源或字段不符均拒绝。业务端没有写清单的 HTTP 命令。

首次登记 expected_version=0，否则要求等于该公司 logical_id 的当前版本，目标 version=expected_version+1。内部返回清单键 (company_id,logical_id,version,content_hash) 和 staging_evidence_ref。受限封存者写入清单，登记者按该键及下表绑定字段插入 artifact_version，连同审计、幂等结果一次提交。失败整笔回滚，未登记对象按暂存 TTL 回收。同一认证作用域同幂等键同参重放先返回原结果，异参拒绝；不同键竞争同版本只允许一笔提交，其余返回 DATA_CONFLICT。对外 CommandResult 的 current_version 为已提交产物版本，result_ref 可读回固定产物引用。原始来源撤回后的读取仍重新裁决。

| `artifact_staging_manifest` 字段 | 封存内容 |
|---|---|
| `company_id, task_id, logical_id, version, content_hash` | 认证租户、任务和本次输出的固定身份 |
| `storage_ref, rights_ref, classification, staging_evidence_ref` | 固定存储对象、已验证权利与分级及可信摄取/执行凭证 |
| `parents` | 直接父产物数组，每项含同公司的 `logical_id`、整数 `version`、`content_hash`；无父的原始摄取为 `[]` |
| `sources` | 非空原始来源闭包，每项含 `source_id`、固定 `source_version`、`source_hash`、`rights_ref`、整数 `rights_generation`。两数组中成员的租户由清单行唯一确定 |

封存者逐项核对字段类型和完整性、父版本登记及 hash、每个来源版本的权威权利及代际，拒绝环路、漏项、越租户或相互矛盾的代际。派生清单取所有已固定父清单的来源并集，再加入本次直接读取的原始来源；根产物同样要有可信摄取凭证。完整性须对照受控读取记录，不能从调用者列举的依赖推断。清单以一次插入封存，登记仅可绑定精确匹配的封存行。权利变化后旧清单保留，重验生成新版本。

按原始来源、固定版本及被撤回的旧代际反查已登记派生物，可使用以下参数化查询。`source_id`、`source_version` 采用权威服务的规范字符串，`rights_generation` 为非负整数。

```sql
SELECT a.id, a.logical_id, a.version, a.content_hash
FROM opc.artifact_staging_manifest m
JOIN opc.artifact_version a USING (company_id,logical_id,version,content_hash)
WHERE m.company_id = $1 AND m.sources @> jsonb_build_array(jsonb_build_object(
  'source_id', $2::text, 'source_version', $3::text, 'rights_generation', $4::bigint));
```

`parents` 支持同样的包含查询，按固定父版本和 hash 定位直接下游。异步撤回反查用于盘点；每次释放仍按上文逐来源重读权威状态。若两个租户或两个版本具有相同 hash，提交另一方的句柄、旧版绑定或替代权利引用均拒绝登记。若派生物遗漏一个受限父源，拒绝封存；若源代际从 7 升至 8 而通知积压，以代际 7 登记的产物仍须拒绝释放。

## 运行验收

参见 [G16](../engineering/GATE_TESTS.md) 与 [FT-14](../planning/TEST_STRATEGY.md)。保留四类证据：Grant 仍有效、来源撤回已提交、失效通知故意积压、出口实测拦截。分别注入缓存命中、旧派生物导出、流中撤回以及权威服务不可用，记录拒绝原因和实际输出字节数。流中撤回以撤回提交后的释放资格为判断边界。
