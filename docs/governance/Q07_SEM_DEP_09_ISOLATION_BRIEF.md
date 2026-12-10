# OPC OS — `Q-07` & `SEM-DEP-09` Decision Brief: Isolation Threat Model & `REV-005 → ENG-002` Prototype Boundary

> ### Governance & Baseline Consistency Header (Wave 2 Founder Sign-Off Mirror — SIGNED `2026-12-10`)
> - **Repository HEAD / Audit Baseline SHA:** `cdd1efb3729854deb7e6cefa00de1de36c1aef05` (`cdd1efb`, `feat/v4-realignment-stage0-m0`; Wave 2 Founder Decision Preparation commit — zero code/test/migration edits; identical code/test/migration tree to Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`)
> - **Latest Verified Remote CI SHA:** `cdd1efb3729854deb7e6cefa00de1de36c1aef05` (GitHub Actions Run [`#48537133309`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48537133309), `app_id: 15368`, `2026-12-10T11:36:44Z–11:44:33Z`, **9/9 Checks `completed/success`** incl. `docker-sandbox` PASS & `migrations` PASS, `.github/workflows/ai-ux-live.yml` zero auto-trigger)
> - **Historical Prior CI (Preserved):** `4fa896c` Run [`#48509443383`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48509443383) (`2026-12-10T08:56:26Z–09:25:34Z`, 9/9 PASS), `d029372` Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) (`2026-12-10T08:05:22Z–08:13:26Z`, 9/9 PASS), `ed51f73` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) (9/9 PASS), `e5c6d27` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) (9/9 PASS), Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (9/9 PASS), Batch 5.4 `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) (9/9 PASS), and Batch 5.3.1 `ce8aee2` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) (9/9 PASS; identical code/test/migration tree since `0c34c9f`)
> - **External v4.0.0 Archive Anchor (Verified):** ZIP SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347` (matching [`API_AUTHORIZATION_MATRIX_AUDIT.md:230-231`](./API_AUTHORIZATION_MATRIX_AUDIT.md#L230-L231)), `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries; all cited archive sources verified `MANIFEST_MATCH`, `0` diffs)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` (`OPC-OS-v4.0.0-draft`) + `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `GITHUB_ACTIONS_PG16_CI` (**`REAL_PRODUCTION_BUSINESS = 0`**)
> - **Decision-Recording Boundary:** Pure Wave 2 Founder sign-off mirror — **zero** production code, test, migration (`migrations/0000..0010`), or `opc_dev` modifications; `0011` remains staged only; repository `THREAT_MODEL.md` (`BLK-E03`) remains required pre-M1 before `M1-G05` can close.
> - **Current Governance Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | Founder sign-off **`22/51` (`43.1%` raw / `22/50` = `44.0%` actionable; Waves 1–2 COMPLETE)** | **`Q-07` Option A & `SEM-DEP-09` Option A SIGNED `2026-12-10T12:28Z` (`zcking2026-cpu`, direct Founder sign-off, zero delegation)** | **`M1-G01` VERIFIED / CLOSED (`9/9` `SEM-DEP`, `2026-12-10`)** | `M1-G05` remains `BLOCKED` awaiting pre-M1 `BLK-E03` signed repository `THREAT_MODEL.md` + negative tests | Wave 3 (`0/7`) NOW OPEN | Remote Branch Protection **`NOT_ACTIVE`** (`2026-12-10T07:25Z` authenticated `list_branches` confirmed `4/4` branches `protected: false`; `2026-12-09T17:31:23Z` 6-endpoint / 4-branch `rulesets: []` & `rules/branches/*: []`)

---

## 1. Decision Context, Sequencing & Verified v4.0.0 Source Provenance

### 1.1 Why `Q-07` and `SEM-DEP-09` Are Paired Sequentially in Wave 2
- **`Q-07` (`FOUNDER_DECISIONS.md` §1.1 · Gate `M1-G05` · `BLK-F08` · Prereq: Wave 1 `ADR-CORE` / `ADR-0012` [SIGNED `2026-12-10`]):**
  - Must be decided **FIRST** before `SEM-DEP-09`, before drafting/signing the repository's `THREAT_MODEL.md` (`BLK-E03`), and before Wave 3 `Q-04` (budget-capped live Codex CLI probing).
  - Original v4.0.0 Open Question (`OPEN_QUESTIONS.md:17`):
    > *"Q-07 / GAP-07 | 隔离威胁模型 | Docker候选不能证明不可信代码强隔离；定义文件/网络/子调用攻击模型并实测强隔离方案 | M0"*
- **`SEM-DEP-09` (`FOUNDER_DECISIONS.md` §2 · Gates `M1-G01` & `M1-G05` · `BLK-F08b` · Prereqs: Wave 1 `Q-13` [SIGNED] + Wave 2 `Q-07` [SIGNED `2026-12-10`]):**
  - Placed in Wave 2 strictly **after `Q-07`** to preserve zero circularity across Waves 1–3 (`FOUNDER_DECISION_WAVE_PLAN.md:47,87`; `SEM_DEP_01_08_DECISION_MATRIX.md:42`).
  - Original v4.0.0 Dependency (`DEPENDENCY_REVIEW.md:14`):
    > *"REV-005 → ENG-002 | 原型 | PK02隔离与威胁模型独立验证 | PK04产品租户隔离、G02/G04及PK09回归"*
  - **Milestone Unlock Impact:** Once `Q-07` AND `SEM-DEP-09` receive valid approval, all **`9/9`** `SEM-DEP` entries and **`M1-G01`** (Core Governance Freeze) close cleanly (while `M1-G05` still requires post-sign `BLK-E03` `THREAT_MODEL.md`, and `M0` remains `NOT_CLOSED` until all remaining Wave 2–3, Branch Protection `M1-G08`, and pre-M1 engineering proofs close).

### 1.2 Verified v4.0.0 Archive Source Provenance (`MANIFEST_MATCH`, `0` Diffs)

| Archive Source File & Verified Lines | Verified File SHA-256 (Matched Against `FILE_MANIFEST.json`) | Verified Content Anchor |
|---|---|---|
| `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:17` | `e7f6e8e19acb89948b521f93b0cb15f895a2c3565fed71fb92331b53e2af8960` | `Q-07 / GAP-07` M0 gate (Docker alone insufficient for untrusted strong isolation) |
| `OPC-OS-v4.0.0-draft/architecture/ARCHITECTURE_GAPS.md:24` | `0f340232cc7af120d862f3820998d502b40116055f126384f4486bd14f827c87` | `GAP-07` (`P0/安全`) |
| `OPC-OS-v4.0.0-draft/engineering/DEPENDENCY_REVIEW.md:2,14,18` | `2f6e8ce529e8a349b4adbe40f2dd77299fa04a430c9f6c5fecab5f66edfc6352` | `SEM-DEP-09` (`REV-005 → ENG-002` Prototype) & non-bypass approval condition |
| `OPC-OS-v4.0.0-draft/foundation/RUNTIME_ISOLATION.md:3-15` | `30b2827e74f3f98651133290feb61247bd40940dad39ec96ccc97b2a75f02f0a` | 4 trust domains (`T0`, `Trusted Worker`, `Untrusted Sandbox`, `External Runtime`) & attack negative suite |
| `OPC-OS-v4.0.0-draft/specifications/THREAT_MODEL.md:8-29` | `975bc97264d223f608db8d55105cae0cf977cd135cd778f5177bb76fb5c87062` | 12-row threat matrix (`MCP is a protocol, not a sandbox`; default Docker insufficient; pre-verification prototype limit) |
| `OPC-OS-v4.0.0-draft/modules/23_SECURITY.md:11-35` | `4cf7a813d69e990f013bab72b7bcb2e801c855fc010cac86cdd396c94b4ce204` | Effective permissions, vault/redaction, `DataReleaseGate` fail-closed source revocation |
| `OPC-OS-v4.0.0-draft/architecture/adr/0012.md:11-27` | `02d7ac9be7080515097189976529d65077e56d9c126d2d5ce0a06507edcfc936` | Isolation & independent monotonic `recovery_epoch` DR recovery (ratified `Approved-with-Conditions` in Wave 1) |

---

## 2. Current Live Isolation Controls & Automated Proof (`cdd1efb` / Run `#48537133309`)

### 2.1 Hardened Container Sandbox (`DockerSandboxRunner`)
Implemented in [`packages/gateway/src/sandbox/docker-sandbox.ts`](../../packages/gateway/src/sandbox/docker-sandbox.ts) (`:546-860`) and verified against real Docker in remote Linux CI (`docker-sandbox` job PASS in Run [`#48537133309`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48537133309); prior Run [`#48509443383`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48509443383) `27s` PASS):
- **Mandatory Kernel/Container Flags (`docker-sandbox.ts:648-675`):**
  - `--rm` (`:650`), managed labels `opc.managed=true` & `opc.run_id=...` (`:653-656`)
  - **`--network=none`** (`:657`) + schema/runtime hard rejection of any `networkMode !== 'none'` (`:856-860`: *"only 'none' is supported until an egress proxy is configured"*)
  - **`--read-only`** rootfs (`:658`) + bounded `/tmp:rw,noexec,nosuid,size=<mb>m` tmpfs (`:659-660`)
  - **`--cap-drop=ALL`** (`:661`) + **`--security-opt=no-new-privileges`** (`:662`) + conditional Linux host-matched `--user <uid>:<gid>` via `resolveSandboxContainerUserSpec` (`packages/gateway/src/sandbox/docker-sandbox.ts:127-164,663`: conditionally emits `--user <uid>:<gid>` on native Linux hosts when numeric staging-dir/host POSIX IDs resolve [`>= 0`, matching the host runner `UID:GID` — which is non-root when launched by a non-root runner user as verified on Ubuntu CI, accepts `0` if launched as root, and omits `--user` on non-Linux hosts such as Windows/macOS Docker Desktop])
  - Explicit resource limits: `--memory`, `--pids-limit`, `--cpus` (`:665-667`) + read-only `/input:ro` (`:669`) and scoped `/output:rw` (`:671`)
- **Automated Live Docker Negative Tests ([`tests/integration/sandbox-security.test.ts`](../../tests/integration/sandbox-security.test.ts), 9/9 PASS in CI `docker-sandbox`):**
  1. Benign deduplication (`/input/data.txt` → `/output/result.txt`, `:31`)
  2. Host `process.env` canary secret non-leakage (`:61`)
  3. Outbound TCP (`1.1.1.1:53`) & DNS egress blocked (`[Errno 101] Network unreachable`, `:97`)
  4. Read-only `/input` & rootfs `/etc` (`EROFS`, `:137`)
  5. Path traversal (`../escape.txt`), drive letters, backslashes, restricted `networkMode` pre-launch rejection (`:175`) + container-created file/directory symlink escape rejection (`:227`)
  6. Infinite-loop timeout termination (`timeoutMs=1500`) with **`0` orphan containers** (`:263`)
  7. Linux kernel check proving **`CapEff=0`, `NoNewPrivs=1`**, and host UID:GID match (`:280`)
  8. Quota-tracked cleanup even when container `chmod`s `/output` subdir unreadable on non-root Linux (`:335`)
  - Plus [`docs/evidence/phase-0-probe-report.md:17-32`](../evidence/phase-0-probe-report.md#L17-L32) (6/6 probe PASS) and unit suites [`packages/gateway/test/sandbox-and-probes.test.ts`](../../packages/gateway/test/sandbox-and-probes.test.ts) (**20**), [`docker-sandbox.test.ts`](../../packages/gateway/test/docker-sandbox.test.ts) (**9**), [`sandboxed-coding-runtime.test.ts`](../../packages/gateway/test/sandboxed-coding-runtime.test.ts) (**5**).

### 2.2 Tenant-Isolated MCP Gateway & Runtime Re-Verification
- **`ManagedMcpGateway`** ([`packages/gateway/src/mcp/managed-mcp-gateway.ts`](../../packages/gateway/src/mcp/managed-mcp-gateway.ts)): per-company tool registries (`#companyTools`, `forCompany`), `networkMode='none'`, live DB manifest/principal/grant/lease/guard re-verification per tool call (`apps/server/src/background-runtime.ts:5280-5332,6496-6512`), `FOR SHARE` promoted-tool head lock (`packages/evolution/src/evolution-pipeline.ts:3866-3946`).
- **`ExternalMcpManager`** ([`packages/gateway/src/mcp/external-mcp-manager.ts`](../../packages/gateway/src/mcp/external-mcp-manager.ts)): 23-variable `STDIO_INHERITED_ENV_ALLOWLIST` (`:75-99`, zero host secrets inherited by default), per-company `profileDir`, unique `bindingToken` (`:1815,2159`), explicit single-tenant raw stdio opt-in, 2PC config store (`external-mcp-config-store.ts`), URL userinfo/credential redaction (`packages/shared/test/redaction.test.ts` 5/5).
- **Verified Integration Evidence:** [`batch2-tenant-mcp-hydration-reconcile.test.ts`](../../tests/integration/batch2-tenant-mcp-hydration-reconcile.test.ts) (**13/13**), [`batch5-embedding-mcp-hardening.test.ts`](../../tests/integration/batch5-embedding-mcp-hardening.test.ts) (**13/13**), [`batch5-rls-migration-readiness.test.ts`](../../tests/integration/batch5-rls-migration-readiness.test.ts) (**11/11** disposable PG16) + [`m0-rls-isolation-prototype.test.ts`](../../tests/integration/m0-rls-isolation-prototype.test.ts) (**1/1**) = **12/12 PASS**.

---

## 3. Honest Residual Isolation Gaps & Non-Claims (Zero Concealment)

Approving `Q-07` (Option A) and `SEM-DEP-09` **explicitly does NOT claim production multi-tenant kernel-escape immunity**. All 6 boundaries below remain transparently tracked:

1. **Shared Host Linux Kernel (`RISK-03`):** Hardened Docker (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`) still shares the host OS Linux kernel. Per v4.0.0 `OPEN_QUESTIONS.md:17` and `THREAT_MODEL.md:26`, Docker alone is **NOT proven** sufficient for hostile untrusted multi-tenant production code — microVM/hypervisor isolation (**Firecracker**, **Kata Containers**, or **gVisor**) MUST be evaluated and deployed before untrusted multi-tenant production execution.
   - *Linux Runner User & Staging Mount Boundary (`docker-sandbox.ts:127-164,663,668-671`):* `resolveSandboxContainerUserSpec` conditionally emits `--user <uid>:<gid>` on native Linux hosts only (omitted on non-Linux hosts such as Windows/macOS Docker Desktop) matching the host runner's resolved numeric `UID:GID` (`>= 0`, accepting `0` if launched as root); therefore approved M0/M1 Linux pilot hosts **MUST run the OPC runner as a non-root OS user** so `--user` executes containers non-root. Container mounts are strictly limited to scoped temporary staging bind mounts (`/input:ro`, `/output:rw` with pre-launch path/symlink rejection; zero arbitrary host filesystem mounts and zero Docker socket mounts).
2. **No Signed Repository `THREAT_MODEL.md` Yet (`BLK-E03`):** The external archive has a draft candidate (`OPC-OS-v4.0.0-draft/specifications/THREAT_MODEL.md`), but the live repository has **no** signed `THREAT_MODEL.md` yet. After Founder approves `Q-07`, engineering will author the repository `THREAT_MODEL.md` (covering all 12 threat classes, hardened Docker M0/M1 scope, external MCP attack surface, single-host lock limits, and mandatory pre-Prod microVM criteria) for Founder sign-off before M1 entry (`M1-G05`).
3. **Opt-In Raw Stdio External MCP Runs Outside Docker:** Managed Playwright MCP and opt-in raw stdio external MCP servers run as host child processes (protected by 23-var env allowlist, `bindingToken`, single-tenant opt-in, and RBAC — NOT inside Docker).
4. **Single-Host Local Filesystem Locks & Epoch Anchor (`RISK-06`, `Q-14`):** `LocalExternalMcpConfigStore` PID lockfile and `FileExternalEpochAnchor` are single-host local FS only (no cross-host/NFS distributed lock yet; cross-host DR anchor stays gated on pre-Prod `Q-14`).
5. **Live `opc_dev` Remains `0/129` RLS (`RISK-01`) & Outbound `actionAdapter` Disabled (`M1-G10`):** Founder approved §6 `RLS-PLAN-A` (`2026-12-10`), clearing `M1-G04` admission decision, while live `0011` cutover (`BLK-E05`) remains strictly gated to M1 Hardening AFTER formal M0 closure (`opc_dev` untouched `0/129` RLS; `0011` staged only); production outbound dispatch remains fail-closed (`blockUnconfiguredOutboundDispatch: true`).
6. **Live Codex CLI Capabilities Remain `unknown` (`Q-04` / `M1-G06`):** The separate offline `health` check (`--network=none --read-only`, `codex-cli 0.172.0`) passed (`supported`), while **9** live lifecycle capabilities (`start`, `status`, `events`, `checkpoint`, `resume`, `cancel`, `artifacts`, `usage`, `cleanup`) remain strictly `unknown` until Wave 3 `Q-04` (after Wave 2 `Q-07` & `Q-06`).

---

## 4. `THREAT_MODEL.md` Deliverables Scope Upon `Q-07` Approval (`BLK-E03`)

Once Founder signs `Q-07`, engineering (`BLK-E03`, pre-M1) will deliver a concise, testable repository **`docs/security/THREAT_MODEL.md`** covering:
1. **Trust Domains & Protected Assets:** Control plane / Kernel / `CommandBus` vs untrusted model outputs, MCP descriptors/responses, web inputs, Skill scripts, and generated code.
2. **File / Network / Sub-Call Attack Matrix (12 v4.0.0 Threat Classes):** Prompt injection, confused deputy, container escape/host file access, MCP bypass, stale lease/stop races, supply-chain dependency tampering, eval gaming, secret leakage, cross-tenant RAG/cache/backup, spend/resource DoS, human account compromise, and unauthorized data egress.
3. **Stratified Isolation Boundary:**
   - *M0/M1 Controlled Dev & Single-Host Pilot:* Hardened Docker (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`, scoped temporary staging bind mounts ONLY [`/input:ro`, `/output:rw` at `docker-sandbox.ts:668-671` with pre-launch path/symlink rejection; zero arbitrary host filesystem mounts and zero Docker socket mounts], conditional Linux host-matched `--user <uid>:<gid>` [`:127-164,663`], CPU/RAM/PID/tmpfs caps, plus an explicit deployment requirement that approved M0/M1 Linux pilot hosts run the OPC runner as a non-root OS user so `--user` executes containers non-root) + strict `DataReleaseGate`/redaction + `blockUnconfiguredOutboundDispatch: true`.
   - *Production Multi-Tenant / Hostile Untrusted Code:* Mandatory microVM / sandboxed-kernel runtime (**Firecracker / Kata / gVisor**) evaluation, attack-test proof, and Founder sign-off prior to production launch.
4. **Incident Containment & Recovery Linkage:** `StopCompany` / `SAFE_STOP` / credential revocation / `UNKNOWN` inventory reconciliation / independent `recovery_epoch` DR fencing.

---

## 5. Exact Decisions Recorded from Founder (`Q-07` First, Then `SEM-DEP-09` — SIGNED `2026-12-10T12:28Z`)

### 5.1 Decision `Q-07` (`FOUNDER_DECISIONS.md` §1.1 · `M1-G05` · `BLK-F08`)
- **Engineering Recommendation:** **APPROVE Option A — Stratified Isolation Boundary** (approve hardened Docker `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges` for controlled M0/M1 dev & single-host pilot scope ONLY; mandate microVM/gVisor/Firecracker evaluation & deployment before production multi-tenant untrusted execution; authorize engineering to draft repository `THREAT_MODEL.md` [`BLK-E03`] for Founder sign-off before M1 entry).

| Selection | Option | Formal Effect |
|---|---|---|
| `[x]` | **Option A (Recommended): Stratified Isolation Boundary (Hardened Docker `--network=none` for M0/M1 dev/single-host ONLY + Mandatory Prod microVM/gVisor/Firecracker Gate + `THREAT_MODEL.md` [`BLK-E03`])** | Closes `Q-07` / `GAP-07`; unlocks `SEM-DEP-09` (immediately below), pre-M1 `BLK-E03` `THREAT_MODEL.md`, and Wave 3 `Q-04` (once `Q-06` is also signed). |
| `[ ]` | **Option B (Alternative): Mandate Production microVM (Firecracker/Kata/gVisor) Before M1 Entry** | Keeps `M1-G05` & `Q-04` `BLOCKED` during M0 until Linux bare-metal/KVM microVM infrastructure and full attack benchmarks are built prior to M1. |

- **Founder Signature (`Q-07`):** `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | **Date (UTC):** `2026-12-10` | **Decision Notes:** `Approved Option A (Stratified Isolation Boundary incl. non-root pilot Linux host requirement + mandatory prod microVM/gVisor/Firecracker + pre-M1 BLK-E03 THREAT_MODEL.md) at 2026-12-10T12:28Z; M1-G05 stays BLOCKED until BLK-E03 signed repository THREAT_MODEL.md + negative tests land`

### 5.2 Decision `SEM-DEP-09` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` / `M1-G05` · `BLK-F08b` · Prereq: Valid `Q-07` Approval Above)
- **Canonical Signing Authority (`FOUNDER_DECISIONS.md` §2 & `M1-G01`):** Final authority belongs to **Founder** (direct sign-off by default). An M0 Lead may sign **ONLY** with an explicit named, dated, written Founder delegation recorded in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 (unsigned M0 Lead signatures are **invalid** for M0→M1 admission).
- **Safety Non-Bypass Check (`DEPENDENCY_REVIEW.md:18`):** `PK02` prototype isolation tests (`docker-sandbox` 9/9 + disposable PG16 RLS `12/12` + MCP tenant isolation `26/26`) enforce strict negative controls without bypassing security, while the signed repository `THREAT_MODEL.md` and its negative tests remain explicitly required **pre-M1** under `BLK-E03` and `M1-G05`, and live product tenant isolation (`M1-G04` live `0011` cutover / `G02`/`G04`), production microVM (`Q-07` Option A), and regression validation remain strictly gated downstream in `PK04`/`PK09`.
- **Engineering Recommendation:** **APPROVE Option A** immediately following `Q-07` Option A — completes **`9/9`** `SEM-DEP` and **closes `M1-G01` (`AUD-02`)**!

| Selection | Option | Formal Effect |
|---|---|---|
| `[x]` | **Option A (Recommended — Valid ONLY with `Q-07` Approved Above): Approve `SEM-DEP-09` (`REV-005 → ENG-002`) Prototype Boundary Split** | Completes `9/9` `SEM-DEP`, **closes `M1-G01`**, keeps the signed repository `THREAT_MODEL.md` and its negative tests explicitly required **pre-M1** under `BLK-E03` / `M1-G05`, and keeps live product tenant isolation (`G02`/`G04`), prod microVM, and regression validation strictly gated in `PK04`/`PK09`. |
| `[ ]` | **Option B (Alternative): Reject Split / Require Full Production Tenant Isolation & microVM Inside `PK02`** | Keeps `SEM-DEP-09`, `AUD-02`, and `M1-G01` `BLOCKED` by pulling downstream `PK04`/`PK09` production gates backward into M0 `PK02`. |

- **Signer (Founder default, or written-delegated M0 Lead per §2):** `zcking2026-cpu (Explicit Written Interactive Sign-Off — Direct Founder Approval; Zero M0 Lead Delegation)` | **Date (UTC):** `2026-12-10` | **Notes:** `Approved Option A at 2026-12-10T12:28Z immediately following Q-07 Option A; completes 9/9 SEM-DEP (AUD-02) and CLOSES M1-G01 (VERIFIED / CLOSED, 2026-12-10)`
