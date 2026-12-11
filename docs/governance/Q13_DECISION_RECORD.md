# OPC OS — Q-13 Founder Decision Record (PostgreSQL Sole Authoritative Workflow Business-State Store, M1–M4)

> ### Governance & Baseline Consistency Header
> - **Repository / Branch:** `https://github.com/zcking2026-cpu/opc-os` (`feat/v4-realignment-stage0-m0`)
> - **Committed Formalization Baseline SHA:** `5399b5818213b43e1b1e7113b97a2f2adc5028a3` (`5399b58`, `feat/v4-realignment-stage0-m0`, commit `docs(m0): formalize Q-13 PostgreSQL sole workflow state authority decision and ADR-0016`, verified by remote CI Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199) on `2026-12-11T12:27:48Z–12:36:23Z`; pre-formalization parent SHA `448acd882204df3bcd516f614f8df94e4c185716` / Run `#48729671396`; new M0 Closure Prep deliverables [`M0_STATUS_INDEX.json`, `tests/unit/m0-governance-status-index.test.ts`, `docs/compliance/`, `M0_FINAL_ACCEPTANCE_PACKAGE.md`, `M1_M15_EXECUTION_ROADMAP_BASELINE.md`, `M0_CROSSVERIFY_ADJUDICATION_REPORT.md`] are layered on top of `5399b58`, pending commit/push/CI)
> - **Latest Verified Remote CI SHA:** `5399b5818213b43e1b1e7113b97a2f2adc5028a3` (GitHub Actions Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199), `run_number: 20`, `event: push`, `app_id: 15368`, UTC `2026-12-11T12:27:48Z–12:36:23Z`, wall-clock `8m 35s / 515s`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` zero auto-trigger, `workflow_runs_for_sha = 1`; `unit` `39/555`, `docker-sandbox` `4/97`, `pg-integration` `61/61` files, `ui-e2e` `20/20`)
> - **Historical Prior CI (Preserved):** `448acd882204df3bcd516f614f8df94e4c185716` Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) (`2026-12-11T06:36:45Z–06:44:06Z`, **9/9 PASS**), `d0708d4925ba6457a24fa105f7e4b40ce9657f93` Run [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354) (`2026-12-11T03:05:41Z–03:12:07Z`, **9/9 PASS**; `unit` `39/555`, `docker-sandbox` `4/97` incl. `sandbox-and-probes` `69/69` & live Docker `sandbox-security` `10/10`), `17d787d` Run [`#48604707357`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48604707357) (`2026-12-10T17:29:08Z–17:37:01Z`, **9/9 PASS**), `d029372` Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) (`2026-12-10T08:05:22Z–08:13:26Z`, **9/9 PASS**), `ed51f73` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) (`2026-12-10T04:38:27Z–04:46:26Z`, **9/9 PASS**), `e5c6d27` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) (`2026-12-10T02:16:54Z–02:27:04Z`, **9/9 PASS**), and Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (`2026-12-09T16:22:22Z–16:30:19Z`, **9/9 PASS**)
> - **External v4.0.0 Archive Anchor (Verified, Read-Only):** `OPC-OS-v4.0.0-draft-完整设计书.zip` (ZIP SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347`), `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` (`OPC-OS-v4.0.0-draft`) + `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `GITHUB_ACTIONS_PG16_CI` (disposable PG16 container != `opc_dev` / prod DB; **`REAL_PRODUCTION_BUSINESS = 0`**)
> - **Current Repository Governance & Gate Status (Honest Reality on `5399b58`):** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | **`NOT PRODUCTION-READY`** | **`REAL_PRODUCTION_BUSINESS = 0`** | `opc_dev` untouched (`0/129` RLS) | `FOUNDER_DECISIONS.md` §§1–7 remains **`29 [x] / 22 [ ] = 51`** (`29/50 = 58.0%` actionable = `100%` Bucket 1; Waves 1–3 signed `2026-12-10`, plus `THREAT_MODEL.md` §9.2 `2026-12-10T17:56Z` & `Q-04` Path 2 `2026-12-11T05:53Z`; zero other decisions altered by this `Q-13` formalization) | Gate Matrix: **`6/10` CLOSED** (`M1-G01`, `M1-G02` Stage 1 [`BLK-E02`], `M1-G03`, `M1-G05` [`BLK-E03`], `M1-G06` [`BLK-E04` Path 2], `M1-G09` [`5399b58` Run `#48782585199`]), **`1/10` admission cleared** (`M1-G04`: `RLS-PLAN-A`, live `BLK-E05` gated to M1 Hardening), **`1/10` conditional `PARTIAL`** (`M1-G10` fail-closed), **`2/10` hard blockers `BLOCKED`** (`M1-G07` human Founder/Legal `BLK-C01` [`verified_whitelist_count = 0`, automated ingestion `BLOCKED`], `M1-G08` Repo Admin Branch Protection live-verified `NOT_ACTIVE` on `2026-12-11T13:21:24Z`).

---

## 1. Formal Decision Summary & Honest Provenance Record

| Governance Field | Authoritative Recorded Value |
|---|---|
| **Decision ID** | **`Q-13`** (aligned to `GAP-13` in `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:23` & **`ADR-0016`**) |
| **Decision** | **`APPROVED`** |
| **Selected Option** | **`Option A`** |
| **Scope** | **`M1–M4`** |
| **Decision Statement** | **PostgreSQL shall remain the sole authoritative persistent workflow business-state store throughout M1–M4.** |
| **Supplementary Founder Instructions** | **`None`** |
| **Formalization Approval (Channel & Recording Timestamp)** | **`2026-12-11`** (session submission / recording timestamp **`2026-12-11T10:41:28Z`** UTC / `18:41:28+08:00`, local session transcript step `17391`) — Explicit Founder approval in the **ChatGPT conversation**, submitted by the Founder in this session via the `# OPC OS — Q-13 Founder Decision Formalization` directive (`Decision provenance: Explicit Founder approval in the ChatGPT conversation.`; the upstream ChatGPT platform thread carried no separate exported message timestamp or URL, so only the session submission timestamp is claimed). |
| **Prior Interactive Wave 1 Record** | **`2026-12-10T08:31Z`** (recorded on Git commit `4fa896c`) — Earlier explicit Wave 1 chat confirmation (`"没问题"` → `"按A来"`) recorded in [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1 & [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1. |
| **Non-Fabrication Attestation (Provenance Boundary)** | **No cryptographic PGP/SSH signature, no automated GitHub OAuth identity verification, and no exported external ChatGPT platform timestamp exist for this decision.** Provenance is strictly conversational Founder approval (`2026-12-11` ChatGPT approval submitted for formalization at `2026-12-11T10:41:28Z` UTC + prior `2026-12-10T08:31Z` Wave 1 record on `4fa896c`). |

### 1.1 Synchronized Governance Surfaces

| Document | Role for `Q-13` / `ADR-0016` |
|---|---|
| **[Q13_DECISION_RECORD.md](./Q13_DECISION_RECORD.md)** *(this document)* | Dedicated formal decision record codifying `Q-13` Option A (`M1–M4`), honest conversational provenance, `ADR-0016` binding clauses, 13 PostgreSQL domains, 6 preserved mechanisms, 2 non-`CommandBus` maintenance disclosures, 6 engineering risks, and 8 out-of-scope exclusions. |
| **[CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md)** (§2, §3.3, §4) | **Authoritative in-repo `ADR-0016` record** (zero `*0016*` file exists in `docs/adr/` or anywhere else in `d:\Project\OPC`; no new path invented). |
| **[Q13_EVIDENCE_BRIEF.md](./Q13_EVIDENCE_BRIEF.md)** | Technical evidence dossier detailing PostgreSQL 16 schema invariants, `CommandBus`, fencing, waits/outbox/DR, multi-instance PG16 CI proof, preserved engineering risks, and Temporal dual-authority failure analysis. |
| **[WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md)** (§2.1, §2.3, §3.1, §3.1.1) | Wave 1 Founder decision interface pinning the `2026-12-10T08:31Z` Wave 1 execution record (`4fa896c`: `§2.1` `Q-13`, `§3.1` Consolidated 7-ADR Assent, `§3.2` Master Receipt) and recording the separately dated `2026-12-11` `Q-13` / `ADR-0016` formalization addendum in `§3.1.1`. |
| **[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md)** (§1.1, §3) | Master repository Founder decision ledger (`29 [x] / 22 [ ] = 51`; `Q-13` `[x]` and `ADR-CORE` `[x]` preserved with zero unintended changes to any other decision). |

---

## 2. Authoritative `ADR-0016` Binding Clauses & In-Repo Provenance Audit

### 2.1 `ADR-0016` Provenance Audit (Zero Fabricated File Paths)
- **Verified Repository Fact:** Zero `*0016*` files exist anywhere in `d:\Project\OPC` (`docs/adr/` contains only [`docs/adr/ADR-0044-api-authorization-and-route-mapping.md`](../adr/ADR-0044-api-authorization-and-route-mapping.md)). No new `docs/adr/ADR-0016*` file path has been invented.
- **Read-Only External Upstream Source:** The verbatim upstream draft `OPC-OS-v4.0.0-draft/architecture/adr/0016.md` (`sha256: 9fe19130c0ddfbee0018401459e01ff9e57f5bd5b4780d80a8c619cac2f27b4a`, status `Proposed`) resides exclusively inside the read-only external ZIP archive (`OPC-OS-v4.0.0-draft-完整设计书.zip`, SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347`) and is **not mutated**.
- **Authoritative In-Repo `ADR-0016` Record:** [`CORE_ADR_DECISION_MATRIX.md` §3.3](./CORE_ADR_DECISION_MATRIX.md) (mirrored in [`WAVE1_FOUNDER_DECISION_PACKAGE.md` §2.3 / §3.1](./WAVE1_FOUNDER_DECISION_PACKAGE.md) and bound to this record).
- **Non-Mutation of Other ADRs:** Formalizing `Q-13` / `ADR-0016` leaves the approval statuses, dispositions, and signing records of all other ADRs (`ADR-0011`, `ADR-0012`, `ADR-0031`, `ADR-0032`, `ADR-0035`, `ADR-0043`, `ADR-0044`, and the `36/43` unsigned v4.0.0 ADRs) completely unchanged.

### 2.2 Four Mandatory `ADR-0016` Clauses (Scoped to `M1–M4`)

1. **Sole Workflow Business-State Authority:** PostgreSQL is the **sole authoritative persistent workflow business-state store** throughout `M1–M4`.
2. **Prohibition on Temporal as a Second Authority:** Temporal is **NOT** a second task, budget, or authorization authority.
3. **Command-Only External Orchestration Boundary:** Any external orchestration must invoke **authorized, idempotent OPC OS commands** (`CommandBus`).
4. **Separate Governance Gate for Future Temporal Integration:** Any future Temporal integration requires a **separate ADR and explicit Founder approval**.

---

## 3. Complete Architectural Boundaries (`M1–M4`)

### 3.1 All 13 PostgreSQL-Authoritative Business-State Domains

All 13 workflow business-state domains below are persisted authoritatively in PostgreSQL 16 (`migrations/0000_phase0_meta.sql` .. `migrations/0010_orchestration_clarification_replan.sql`, `129` base tables in schema `opc`, `499` tenant-anchored FKs):

| # | Domain | Verified PostgreSQL Tables & Structural Invariants (`migrations/0001..0010`) |
|---:|---|---|
| 1 | **`Task`** | `opc.task` ([`0001:290`](../../migrations/0001_m1_kernel.sql#L290)), `opc.plan_version` ([`0002:259`](../../migrations/0002_m2_org_and_hr.sql#L259), `uq_plan_version_one_active` `:285`) |
| 2 | **`Run`** | `opc.run` ([`0001:390`](../../migrations/0001_m1_kernel.sql#L390)) |
| 3 | **`Step`** | `opc.step` ([`0001:330`](../../migrations/0001_m1_kernel.sql#L330)), `opc.step_dependency` ([`0001:375`](../../migrations/0001_m1_kernel.sql#L375)), `opc.step_result` ([`0001:597`](../../migrations/0001_m1_kernel.sql#L597), DB SoD `CHECK` `:615`) |
| 4 | **`Lease`** | `opc.lease` ([`0001:425`](../../migrations/0001_m1_kernel.sql#L425)), partial unique indexes `uq_lease_active_step` (`:449`) and `uq_lease_active_run` (`:453`) |
| 5 | **`Fencing`** | `opc.company_guard` `stop_epoch`/`recovery_epoch` ([`0001:21-28`](../../migrations/0001_m1_kernel.sql#L21-L28), [`0008:53-84`](../../migrations/0008_tier1_tier2_hardening.sql#L53-L84)), `opc.step.epoch`, `opc.lease` `(epoch, stop_epoch, recovery_epoch)` |
| 6 | **`Workflow Events`** | `opc.outbox_event` ([`0001:169`](../../migrations/0001_m1_kernel.sql#L169), immutable fact trigger `:190-193`), `opc.company_guard.event_seq`, `opc.event_subscription` ([`0001:214`](../../migrations/0001_m1_kernel.sql#L214)) |
| 7 | **`Budget`** | `opc.budget_account` ([`0001:239`](../../migrations/0001_m1_kernel.sql#L239)), `opc.envelope` ([`0001:254`](../../migrations/0001_m1_kernel.sql#L254), `CHECK (cap = free + delegated + held + risk + actual)` at `:276`), `opc.reservation` ([`0001:752`](../../migrations/0001_m1_kernel.sql#L752)), `opc.usage_entry` ([`0001:779`](../../migrations/0001_m1_kernel.sql#L779), immutable trigger `:809-812`) |
| 8 | **`Quota`** | `opc.agent_quota_policy` ([`0001:632`](../../migrations/0001_m1_kernel.sql#L632)), `opc.provider_account` ([`0001:643`](../../migrations/0001_m1_kernel.sql#L643)), `opc.provider_limit_rule` ([`0001:658`](../../migrations/0001_m1_kernel.sql#L658)), `opc.agent_request_ticket` ([`0001:681`](../../migrations/0001_m1_kernel.sql#L681)), `opc.provider_ticket_binding` ([`0001:732`](../../migrations/0001_m1_kernel.sql#L732)) |
| 9 | **`Action`** | `opc.action_intent` ([`0001:818`](../../migrations/0001_m1_kernel.sql#L818)), `opc.dispatch_attempt` ([`0001:891`](../../migrations/0001_m1_kernel.sql#L891), `uq_dispatch_attempt_in_flight` at `:936-938`), `opc.external_effect` ([`0001:943`](../../migrations/0001_m1_kernel.sql#L943)), `opc.reconciliation` ([`0001:968`](../../migrations/0001_m1_kernel.sql#L968), DB SoD `CHECK` `:986`) |
| 10 | **`Approval`** | `opc.approval` ([`0001:862`](../../migrations/0001_m1_kernel.sql#L862), DB SoD `CHECK` `:882`) |
| 11 | **`Checkpoint`** | `opc.checkpoint` ([`0001:574`](../../migrations/0001_m1_kernel.sql#L574), monotonic `seq_no`) |
| 12 | **`Wait`** | `opc.wait_anchor` ([`0001:461`](../../migrations/0001_m1_kernel.sql#L461)), `opc.wait_registration` ([`0001:477`](../../migrations/0001_m1_kernel.sql#L477)) |
| 13 | **`Recovery business state`** | `opc.backup_snapshot` ([`0004:686`](../../migrations/0004_m4_business_ops_and_reliability.sql#L686)), `opc.recovery_drill` ([`0004:711`](../../migrations/0004_m4_business_ops_and_reliability.sql#L711), [`0008:86-129`](../../migrations/0008_tier1_tier2_hardening.sql#L86-L129)), `opc.company_guard` failover/fencing columns ([`0008:53-84`](../../migrations/0008_tier1_tier2_hardening.sql#L53-L84)), paired with out-of-band `FileExternalEpochAnchor` ([`packages/operations/src/replay-and-recovery.ts:943-1629`](../../packages/operations/src/replay-and-recovery.ts#L943-L1629)) |

### 3.2 All 6 Preserved Core Mechanisms (Verified Code Anchors)

| # | Mechanism | Verified Implementation Anchors | Architectural Guarantee Preserved |
|---:|---|---|---|
| 1 | **`CommandBus`** | [`packages/kernel/src/bus.ts:771-1764`](../../packages/kernel/src/bus.ts#L771-L1764) | Single transactional command choke point combining guard lock, trusted actor & grant load, authorization, DR recovery-epoch fence, idempotency receipt, domain mutation, outbox append, `ALLOW` audit, and fail-closed post-rollback `DENY` audit. |
| 2 | **`company_guard`** | [`packages/kernel/src/repositories/guard.ts:211-271`](../../packages/kernel/src/repositories/guard.ts#L211-L271) | Per-company `SELECT ... FOR UPDATE` row serialization with strictly post-lock PostgreSQL `clock_timestamp()` (`db_now`), preventing race-induced TTL and rolling-window conservation drift. |
| 3 | **`Outbox`** | [`packages/kernel/src/repositories/guard.ts:274-315`](../../packages/kernel/src/repositories/guard.ts#L274-L315), [`packages/kernel/src/services/events.ts`](../../packages/kernel/src/services/events.ts) | Strictly monotonic per-company `opc.outbox_event` rows (`company_guard.event_seq`) committed atomically with state mutations, consumed via cursor-resumed subscriptions (`readEvents` / `ackEvents`) with secret redaction. |
| 4 | **`Idempotency`** | `opc.command_receipt` ([`0001:118`](../../migrations/0001_m1_kernel.sql#L118)); RFC 8785 digest in [`packages/kernel/src/bus.ts:880-909,1259-1293,1658-1682`](../../packages/kernel/src/bus.ts#L880-L909) | Canonical RFC 8785 command digest and immutable `opc.command_receipt` deduplicate retried commands before domain execution or duplicate outbox emission, rejecting digest mismatches. |
| 5 | **`Reconciliation`** | [`packages/kernel/src/services/actions.ts`](../../packages/kernel/src/services/actions.ts), [`packages/kernel/src/services/quota-queue.ts:2404-2625`](../../packages/kernel/src/services/quota-queue.ts#L2404-L2625) (`ReconcileFact`) | Explicit `HANDOFF_MARKED -> UNKNOWN` retention and independent `ReconcileFact` SoD resolution for ambiguous external dispatch attempts and provider gateway tickets. |
| 6 | **`Recovery`** | [`packages/operations/src/replay-and-recovery.ts:943-6575`](../../packages/operations/src/replay-and-recovery.ts#L943-L6575), `CommandBus.#assertExternalRecoveryAuthorityInTx` ([`packages/kernel/src/bus.ts:809-878,1256`](../../packages/kernel/src/bus.ts#L809-L878)) | Verified cryptographic backup snapshots, write-ahead external `recovery_epoch` advance (`FileExternalEpochAnchor`), fail-closed DR drills, post-backup revocation replay, and in-transaction split-brain owner fencing. |

### 3.3 Honest Non-`CommandBus` Maintenance Transaction Disclosure

This record explicitly does **NOT** claim that every PostgreSQL write executes through `CommandBus`. Specifically, **two named kernel `opc.company_guard FOR UPDATE` short maintenance transactions** currently execute outside `CommandBus` under the same per-company `opc.company_guard FOR UPDATE` lock:

1. **`wakeDueWaits`** — [`packages/kernel/src/services/waits.ts:572,578-579`](../../packages/kernel/src/services/waits.ts#L572) (`withTransaction` + `lockCompanyGuard` `FOR UPDATE`), invoked by **BOTH** live callers: [`apps/server/src/background-runtime.ts:3480`](../../apps/server/src/background-runtime.ts#L3480) (housekeeping loop) **AND** [`apps/server/src/background-runtime.ts:7184`](../../apps/server/src/background-runtime.ts#L7184) (expired setup-claim recovery). Explicitly honors `guard.stopped` and `opc.provider_continuity_plan` `SAFE_STOP`/`READ_ONLY` freezes (`0` wakes when stopped or degraded); converging **both** callers onto `#17 WakeStep` (`CommandBus`) remains required and tracked in Stage 2 **`BLK-E06`**.
2. **`promoteQueuedTickets`** — [`packages/kernel/src/services/quota-queue.ts:2758,2769-2770`](../../packages/kernel/src/services/quota-queue.ts#L2758) (`withTransaction` + `lockCompanyGuard` `FOR UPDATE`), invoked by [`apps/server/src/background-runtime.ts:3492-3527`](../../apps/server/src/background-runtime.ts#L3492-L3527) (call at `:3518`).

**Additional Runtime Diagnostic Write & Broader `BLK-E05` Callsite Cross-Reference:** Outside the two named kernel `opc.company_guard FOR UPDATE` maintenance transactions above, [`apps/server/src/background-runtime.ts:11732,11794`](../../apps/server/src/background-runtime.ts#L11732) executes a fenced `withTransaction` (`opc.company_guard FOR SHARE` + `opc.step FOR UPDATE`) to write diagnostic state to `opc.step.blocked_reason`, and the broader non-test direct DB callsite inventory (**`105`** direct `*.query` / **`35`** `withTransaction` / **`1`** raw `pool.connect()`) remains explicitly tracked for tenant-scoped `withTenantTransaction` cutover under **`BLK-E05`** (see [`RLS_FINAL_PREPARATION_REVIEW.md`](./RLS_FINAL_PREPARATION_REVIEW.md) and [`RLS_FOUNDER_DECISION_PACKAGE.md`](./RLS_FOUNDER_DECISION_PACKAGE.md)).

---

## 4. Preserved Engineering Risk Register (All 6 Risks)

Approving `Q-13` Option A accepts PostgreSQL's operational tradeoffs transparently rather than concealing them. All **6 preserved engineering risks** remain formally tracked:

| # | Preserved Engineering Risk | Concrete Current Reality & Code / Gate Anchor | Required Mitigation & Gating Milestone |
|---:|---|---|---|
| 1 | **`company_guard` contention** | Per-company `company_guard FOR UPDATE` serializes all core writes and is also acquired by read-only `QueryAuthorizedView`; zero production concurrency/p99 contention benchmarks exist yet (**`Q-08` / `FD-09`**). | Run empirical load/p99 contention benchmarks under `Q-08` (`FD-09`) before scaling single-tenant concurrency; if proven necessary, introduce fine-grained lock splitting via a load-tested future ADR (explicitly permitted by `ADR-0016`). |
| 2 | **Long transaction duration** | Holding `company_guard FOR UPDATE` across slow queries or blocking model/tool/network/sandbox calls would stall all company writes and cause lock-wait cascades. | Enforce strict short-transaction discipline: keep model, tool, and outbound network or sandbox calls strictly outside business DB transactions (3-phase `Admit -> Handoff -> Observe`), while explicitly preserving the current in-transaction local recovery-authority read (`CommandBus.#assertExternalRecoveryAuthorityInTx` at [`packages/kernel/src/bus.ts:832`](../../packages/kernel/src/bus.ts#L832), backed by local `FileExternalEpochAnchor` per [`docs/security/THREAT_MODEL.md:150`](../security/THREAT_MODEL.md#L150)). |
| 3 | **PostgreSQL availability** | Single-database primary availability is a single point of failure for workflow progress; production HA, failover SLA, RTO, and RPO targets are not yet defined or validated (**`Q-08` / `Q-14`**). | Establish explicit SLO/RTO/RPO targets under `Q-08` before M4 and validate production PostgreSQL HA + DR failover procedures under `Q-14` before production deployment. |
| 4 | **Outbox delivery semantics** | `opc.outbox_event` (`events.ts`) provides **at-least-once** cursor-resumed consumption (`readEvents` / `ackEvents`), requiring strictly idempotent downstream consumers; dead table `opc.inbox_receipt` ([`0001:195`](../../migrations/0001_m1_kernel.sql#L195)) currently has `0` runtime callers. | Enforce idempotent consumer contracts on all outbox subscribers and resolve `opc.inbox_receipt` disposition (implement consumer deduplication or formally deprecate) in M1/M2. |
| 5 | **External action `UNKNOWN` reconciliation** | External third-party services retain independent real-world facts outside PostgreSQL; crashed or timed-out dispatches remain `UNKNOWN` until independently verified via `ReconcileFact` (`actions.ts`, `quota-queue.ts:2404-2625`). Production `actionAdapter` remains disabled under §7 / `M1-G10` (`blockUnconfiguredOutboundDispatch: true`), and **`Q-05`** remains M1-phase open. | Keep production outbound dispatch fail-closed until §7 authorization; complete `Q-05` reconciliation SOP and `ADR-0043` required-external-effect completion predicate (`0043.md:2` vs `tasks.ts:1932-1974`) before activating any affected §7 outbound capability. |
| 6 | **Cross-host Recovery Epoch Anchor (`Q-14`)** | `FileExternalEpochAnchor` ([`replay-and-recovery.ts:943-1629`](../../packages/operations/src/replay-and-recovery.ts#L943-L1629)) resides on single-host local filesystem only today; it cannot fence a live stale primary on a separate host across network partitions. | Replace or back with a cross-host/replicated monotonic external `recovery_epoch` anchor and execute multi-node stale-site isolation drills under **`Q-14`** prior to production deployment. |

---

## 5. Explicitly Out-of-Scope Exclusions (All 8 Non-Authorizations)

**`Q-13` approval (`Option A`, `M1–M4`) explicitly does NOT authorize any of the following 8 actions:**

1. **RLS migration `0011`:** Remains staged only in [`docs/migrations/0011_rls_candidate/`](../migrations/0011_rls_candidate/); live `BLK-E05` cutover stays strictly gated to M1 Hardening after M0 closure per Founder's separately signed §6 `RLS-PLAN-A`.
2. **Modification of `opc_dev`:** Live `opc_dev` stays completely untouched (`0/129` RLS, superuser `opc`).
3. **Production database role switching:** No switching to non-superuser runtime/migrator/recovery production roles is authorized by `Q-13`.
4. **Production deployment:** System remains strictly **`NOT PRODUCTION-READY`** with **`REAL_PRODUCTION_BUSINESS = 0`**.
5. **External side effects:** Outbound production dispatch remains fail-closed (`blockUnconfiguredOutboundDispatch: true`, Founder §7 / `M1-G10`).
6. **Temporal integration:** Introducing Temporal (even as an external orchestrator) is NOT authorized here and requires a **separate ADR and explicit Founder approval**.
7. **M1 admission:** Repository strictly remains **`M0 NOT_CLOSED / DO NOT ENTER M1`** pending closure of the remaining hard admission blockers (`M1-G07` human Founder/Legal `BLK-C01` and `M1-G08` Repo Admin Branch Protection `NOT_ACTIVE`).
8. **Automatic approval of `Q-03`, other ADRs, or `SEM-DEP` items:** All other Founder decisions remain unchanged at their exact recorded repository states (zero re-scoring, zero status mutation, zero automatic sign-off).

---

## 6. Current Synchronized Baseline & Non-Regression Attestation (`5399b58`)

- **Verified CI & Codebase Baseline:** `5399b5818213b43e1b1e7113b97a2f2adc5028a3` (`5399b58`, GitHub Actions Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199), `run_number: 20`, UTC `2026-12-11T12:27:48Z–12:36:23Z`, wall-clock `8m 35s / 515s`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` zero auto-trigger, `unit` `39/555`, `docker-sandbox` `4/97`, `pg-integration` `61/61` files, `ui-e2e` `20/20`; historical prior `448acd8` Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) and `d0708d4` Run [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354) incl. `sandbox-and-probes` `69/69`; new M0 Closure Prep deliverables layered on top of `5399b58` remain pending commit/push/CI).
- **Master Ledger Parity Preserved:** [`FOUNDER_DECISIONS.md`](./FOUNDER_DECISIONS.md) §§1–7 remains **`29 [x] / 22 [ ] = 51`** (`29/50 = 58.0%` actionable = `100%` Bucket 1; Waves 1–3 signed `2026-12-10`, plus [`docs/security/THREAT_MODEL.md`](../security/THREAT_MODEL.md) §9.2 `2026-12-10T17:56Z` & `Q-04` Path 2 `2026-12-11T05:53Z`).
- **Gate Matrix Reality Preserved (`M0 NOT_CLOSED / DO NOT ENTER M1`):**
  - **CLOSED (`6/10`):** `M1-G01`, `M1-G02` Stage 1 (`BLK-E02`), `M1-G03`, `M1-G05` (`BLK-E03`), `M1-G06` (`BLK-E04` Path 2), `M1-G09` (`5399b58` Run `#48782585199`).
  - **Admission Cleared (`1/10`):** `M1-G04` (`RLS-PLAN-A` signed; live `0011` RLS `BLK-E05` gated to M1 Hardening after M0 closure).
  - **Conditional `PARTIAL` (`1/10`):** `M1-G10` (`blockUnconfiguredOutboundDispatch: true` fail-closed).
  - **Hard Blockers `BLOCKED` (`2/10`):** `M1-G07` (human Founder/Legal `BLK-C01`, review package in [`docs/compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md`](../compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md) layered on top of `5399b58`, `verified_whitelist_count = 0`, automated ingestion `BLOCKED`, `nist-nvd-cve-v2` API ToU requires human browser save) and `M1-G08` (Repo Admin Branch Protection live-verified `NOT_ACTIVE` on `2026-12-11T13:21:24Z`).
- **Strict Scope Attestation:** Recording this formal `Q-13` decision record involves **zero** production code edits, **zero** test edits, **zero** active migration edits (`migrations/0000..0010`), **zero** `docs/adr/` edits, and **zero** `opc_dev` mutations.
