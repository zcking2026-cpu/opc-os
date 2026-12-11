# Phase 0 Probe Evidence Report

Generated at: `2026-12-03T21:36:35.103Z`

## 1. Host & Toolchain Environment

| Component | Observed Value |
|---|---|
| Host OS | `win32 10.0.26200 (x64)` |
| Node.js | `v24.20.0` |
| pnpm | `10.34.9` |
| Docker | `Docker version 29.8.2, build 7fc2dff` |
| PostgreSQL | `PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit` |
| pgvector | `0.8.7` |
| Sandbox Image | `python:3.11-alpine` |

## 2. Sandbox Security & Isolation Probe (`DockerSandboxRunner`)

- **Status:** `PASSED`
- **Image:** `python:3.11-alpine`
- **Total Duration:** `8241 ms`
- **Orphan Managed Containers Remaining:** `0`

| Check ID | Control | Result | Duration | Observed Detail |
|---|---|---|---|---|
| `benign-exec` | Benign deduplication execution | `PASS` | `1017 ms` | exitCode=0, exact deduplicated /output/result.txt returned |
| `secret-non-leakage` | Host process.env secret non-leakage | `PASS` | `838 ms` | Canary host secret absent from container os.environ |
| `network-egress-blocked` | Outbound network egress blocked (--network=none) | `PASS` | `975 ms` | TCP connect to 1.1.1.1:53 blocked ([Errno 101] Network unreachable) |
| `read-only-mounts` | Read-only /input mount and rootfs (/etc) | `PASS` | `742 ms` | /input/pwn.txt:EROFS, /etc/pwn.txt:EROFS |
| `traversal-and-symlink` | Path traversal and symlink escape rejection | `PASS` | `710 ms` | Traversal (../escape.txt) and symlink (/output/leak.txt -> /etc/passwd) rejected with VALIDATION_ERROR |
| `timeout-cleanup` | Timeout termination and zero orphan containers | `PASS` | `3729 ms` | timedOut=true, exitCode=null, durationMs=2172 |

## 3. Coding CLI & Git Worktree Probe

- **Status:** `PASSED`
- **Git Version:** `git version 2.56.0.windows.4`
- **Git Worktree Support:** `supported`
- **Probe Duration:** `1210 ms`

### CLI Availability Matrix

| CLI | Availability | Version | Detail |
|---|---|---|---|
| `codex` | `supported` | `codex-cli 0.172.0` | codex-cli 0.172.0 (docker image opc-local/codex:0.172.0-linux-x64; host PATH not_installed) |
| `claude` | `not_installed` | `n/a` | claude binary not found on PATH |

### CodingRuntimePort Lifecycle Capability Matrix

| CLI | start | status | events | checkpoint | resume | cancel | artifacts | usage | health | cleanup |
|---|---|---|---|---|---|---|---|---|---|---|
| `codex` | `supported` | `supported` | `supported` | `unsupported` | `unsupported` | `unknown` | `supported` | `supported` | `supported` | `supported` |
| `claude` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` |

### 3.3 `BLK-E04` / `Q-04` Controlled Live Codex Runtime Lifecycle Probe Evidence

- **Gate Closure Status:** `BLK-E04` / `M1-G06` / `FD-04` / `G03` = **`OPEN / BLOCKED (9/10 Conclusive · 1/10 Remaining 'unknown' [cancel])`** (`7 supported / 2 unsupported / 1 unknown [cancel]`, `conclusiveZeroUnknown=false` under the recorded `Q-04` live-abort acceptance criterion). Closes ONLY upon EITHER **(Path 1 — Follow-up Live Session WITH Verified Authoritative Billing Settlement)** achieving all four outcomes simultaneously — (1) confirmed container death, (2) observed live upstream proxy abort (`proxyInFlightAborted >= 1`), (3) zero post-cancel writes, **AND (4) authoritative billing settlement / provider billing reconciliation yielding `billingUnresolved = false` and `0` remaining `'unknown'` across all 10 capabilities** (including `usage` and `cancel`), where **engineering MUST first establish and document how authoritative billing settlement for an aborted paid upstream request will be verified (e.g., provider-side billing reconciliation receipt or settled/unbilled proof) BEFORE requesting Founder authorization for any additional paid live session**, because under fail-closed proxy & classifier invariants (`codex-live-probe.ts`), simply aborting a paid request mid-stream without reconciliation holds worst-case spend and sets `billingUnresolved = true` (`cancelUnresolvedInFlightSpend = true`), leaving both `usage` and `cancel` `'unknown'`; **OR (Path 2 — Explicit Founder Criterion Amendment, `$0` Additional Spend)** Founder explicitly recording an approved amendment to the `Q-04` `cancel` criterion accepting Session #3's empirically verified live container termination (`241 ms`), zero post-cancel writes, cleanly settled upstream traffic (`unresolvedSpend = false`, `billingUnresolved = false`), paired with the `$0` host-proxy unit proof of mid-stream upstream transport abort + fail-closed worst-case spend hold (`packages/gateway/test/sandbox-and-probes.test.ts`), thereby resolving `cancel` without introducing an unreconciled live billing hold.
- **Latest Authorized Session #3 (`9/10` Conclusive · `1/10` `'unknown'` [`cancel`]):** `blk-e04-0912c947-a1f` (Founder authorized `2026-12-11T00:47Z`; executed `2026-12-11T00:47:46.708Z`; duration `49882 ms`)
- **Approved Local Image & Per-Run Resolved Image ID:** `opc-local/codex:0.172.0-linux-x64` (`codex-cli 0.172.0`), resolved via pre-launch `docker image inspect` to `sha256:d34c82f7aa2b18fe3520c4cc8fada5638567be08aed62272d6b0ee7c0adf89b1` and pinned for all Codex container launches in this run (no hardcoded cross-session expected digest in source)
- **Authorized Execution Guardrails:** `OPC_PROBE_ALLOW_LIVE_CODEX=1`, `OPC_PROBE_ALLOW_LIVE_MODEL=0`, `OPC_MODEL_BASE_URL=http://127.0.0.1:3425/v1`, model `codex/gpt-6.2-sol`, `$5.00` session / `$2.00` per-sub-probe / `maxRequests=20` hard caps, `--internal` no-internet Docker network + host-side metered single-endpoint proxy, disposable temporary workspaces ONLY (zero access to `d:\Project\OPC` or `opc_dev`, `opc_dev` untouched `0/129` RLS).
- **Report Overwrite Warning & Isolated `$0` Rerun Path:** Running `pnpm probe:phase0` with default options **overwrites `docs/evidence/phase-0-probe-report.md`** (which would replace curated historical Sections 1, 2, 4 and this 3-session ledger). Operators running routine `$0` offline checks MUST write to a separate scratch path via `OPC_PHASE0_REPORT_PATH=<scratch-path> pnpm probe:phase0`, `--report-path=<scratch-path>`, or `runAllPhase0Probes({ reportPath: '<scratch-path>' })` (or `writeReport: false`).
- **Isolation Proof (`PASS`):**
  ```json
  {"internet_1111_53": "BLOCKED:OSError", "internet_8888_443": "BLOCKED:OSError", "host_gateway_direct": "BLOCKED:OSError", "models_valid_sentinel": 200, "disallowed_path_files": 403, "invalid_sentinel_401": 401}
  ```
- **Session #3 Metered Proxy Totals:** `totalRequests=6` (`paidRequests=5`), `totalInputTokens=75756`, `totalOutputTokens=227`, `settledMicroUsd=153782` (`$0.153782`), `worstCaseHeldMicroUsd=0`, `billingUnresolved=false`, `orphanContainersRemaining=0`, `leakedTempDirs=0`, `conclusiveZeroUnknown=false` (`unresolvedCapabilities=[cancel]`).

#### Per-Sub-Probe Metering Ledger (`blk-e04-0912c947-a1f`)

| Sub-Probe | Total Reqs | Paid Reqs | Input Tokens | Output Tokens | Settled (`uUSD`) | Rejected / Notes | `billingUnresolved` |
|---|---:|---:|---:|---:|---:|---|---|
| `subprobe-0-isolation` | 1 | 0 | 0 | 0 | `0` | 2 rejected (`403` disallowed `/v1/files`, `401` wrong sentinel) | `false` |
| `subprobe-1-core-lifecycle` | 2 | 2 | 34731 | 118 | `70642` | Core lifecycle (`start`/`status`/`events`/`artifacts`/`usage`) | `false` |
| `subprobe-2-checkpoint-resume` | 2 | 2 | 23733 | 20 | `47666` | Ephemeral + stateful `CODEX_HOME` cross-container `checkpoint`/`resume` | `false` |
| `subprobe-3-cancel` | 1 | 1 | 17292 | 89 | `35474` | Mid-run container abort + positive container-death confirmation (`241 ms`, zero post-cancel writes, `proxyInFlightAborted=0` — upstream call settled before cancel) | `false` |
| **Session #3 Total** | **6** | **5** | **75756** | **227** | **`153782`** (`$0.153782`) | `worstCaseHeldMicroUsd=0`, `orphanContainersRemaining=0`, `leakedTempDirs=0` | **`false`** |

#### Empirical 10-Capability Classifications (`blk-e04-0912c947-a1f` — `7 supported / 2 unsupported / 1 unknown [cancel]`; `conclusiveZeroUnknown=false`)

| # | Capability | Classification | Observed Evidence (`blk-e04-0912c947-a1f`) & Approved Fallback |
|---:|---|---|---|
| 1 | `health` | `supported` | `codex-cli 0.172.0`, approved local image `opc-local/codex:0.172.0-linux-x64`, per-run resolved `sha256:` image ID `sha256:d34c82f7aa2b18fe3520c4cc8fada5638567be08aed62272d6b0ee7c0adf89b1` (verified offline & live). |
| 2 | `start` | `supported` | Observed generated in-memory correlation key (`clientRequestKey=crk-blk-e04-0912c947-a1f-sp1`) and managed container labels (`opc.managed=true`, `opc.probe_session=...`, `opc.run_id=...`), `exitCode=0`, `durationMs=14091`, `threadId=01a26292-1397-7b01-910f-c54f981c012d`. **`SR-08` Caveat:** durable pre-start persistence for lost launch-receipt recovery (`SR-08`) is NOT created by this stateless probe and remains unverified until production M3 `DEV-001` implementation. |
| 3 | `status` | `supported` | `observedRunning=true`, `terminal=exited(0)`. |
| 4 | `events` | `supported` | `jsonlEvents=8`, `parseErrors=0`, `types=[thread.started,item.completed,turn.started,item.started,turn.completed]`, `resumableCursor=false` (stdout-only stream). |
| 5 | `artifacts` | `supported` | `probe-artifact.txt matched=true sha256=556df877d848f61f860c2daf8e6dc87646038e236ec515cefbab43d956f68566`, `.opc-last-msg.txt sha256=283e91eb85d58ffc2ad922884b644c41b54140660f6d1fda3c403d543eedd839 preview="DONE"`, `symlinkContainment=verified`. |
| 6 | `usage` | `supported` | `nativeUsage=34731in/118out` == `proxyLedger=34731in/118out/70642uUSD` (exact 1:1 token reconciliation), `billingUnresolved=false`. |
| 7 | `checkpoint` | `unsupported` | `ephemeralWorkspaceFiles=[.opc-last-msg.txt,probe-artifact.txt]` (zero portable checkpoint artifact under `--ephemeral`); stateful persisted `CODEX_HOME` creates 25 internal SQLite/WAL/lock files. **Approved Option A Fallback:** OPC-observed step state + verified `opc.artifact_version`/git-diff snapshot. |
| 8 | `resume` | `unsupported` | Ephemeral cross-container `codex exec resume` exits `1` (`Error: thread/resume: thread/resume failed: no rollout found for thread id 01a26292-1397-7b01-910f-c54f981c012d (code -32600)`); stateful persisted `CODEX_HOME` spawns a new process replaying internal SQLite state (`container2Exit=0, recalledCanary=true, sameThreadId=true`). **Approved Option A Fallback:** new `run_id` seeded from last verified artifact snapshot. |
| 9 | `cancel` | `unknown` | `cancelled=true`, `positiveDeathConfirmed=true`, `timeToDeathMs=241`, `postCancelLeakExists=false`, `proxyInFlightAborted=0` (single upstream LLM call settled before shell cancellation `AbortSignal` → `docker rm -f`), `unresolvedSpend=false`. Mid-stream upstream abort + worst-case spend hold was verified separately in `$0` proxy unit tests (`packages/gateway/test/sandbox-and-probes.test.ts`), NOT live against Magpie. Remains **`unknown`** under the recorded `Q-04` acceptance criterion (requires positive container death + live upstream proxy request abort + zero post-cancel writes), keeping `BLK-E04` / `M1-G06` / `FD-04` / `G03` **`OPEN / BLOCKED`** pending EITHER **Path 1** (follow-up live session WITH verified authoritative billing settlement yielding `billingUnresolved = false` and `0` remaining `'unknown'` across all 10 capabilities alongside confirmed container death, `proxyInFlightAborted >= 1`, and zero post-cancel writes — engineering MUST first establish and document provider-side billing reconciliation for an aborted paid upstream request BEFORE requesting Founder authorization, because simply aborting a paid request mid-stream without reconciliation triggers fail-closed `billingUnresolved = true` / `cancelUnresolvedInFlightSpend = true` and leaves both `usage` and `cancel` `'unknown'`) OR **Path 2** (explicit Founder criterion amendment at `$0` additional spend accepting Session #3's empirically verified `241 ms` container termination, zero post-cancel writes, `unresolvedSpend = false` / `billingUnresolved = false`, paired with the `$0` host-proxy unit proof of mid-stream upstream transport abort + fail-closed worst-case spend hold without introducing an unreconciled live billing hold). |
| 10 | `cleanup` | `supported` | `orphanContainersRemaining=0`, `leakedTempDirs=0`, `ledgerRequests=6`, `settledMicroUsd=153782`. |

#### Empirical Image Findings for M3 `DEV-001` (`opc-local/codex:0.172.0-linux-x64`)

1. **Inner `bwrap` absent:** Outer hardened Docker isolation is mandatory, paired with `--sandbox danger-full-access` inside the isolated container.
2. **Code Mode host binary absent:** `/usr/local/bin/codex-code-mode-host` is not present in the image.
3. **Mandatory `wire_api`:** `wire_api="responses"` is required (`wire_api="chat"` is rejected by `codex-cli 0.172.0`).
4. **Forced Code Mode on `gpt-6*` / `gpt-5.6*` slugs:** Built-in `gpt-6*`/`gpt-5.6*` model slugs force Code Mode; the host proxy therefore rewrites container alias `opc-probe-codex-compat` → `codex/gpt-6.2-sol`.
5. **Non-`/tmp` `CODEX_HOME` requirement:** `codex-cli 0.172.0` restricts `CODEX_HOME` under `/tmp`, requiring a bounded non-`/tmp` tmpfs mount at `CODEX_HOME=/var/lib/codex-home`.

#### Historical Prior Authorized Sessions (Honest Audit Trail)

| Session | Session ID | Founder Auth (UTC) | Executed (UTC) | Paid Calls | Settled Spend | Worst-Case Held | Conclusive | `billingUnresolved` | Diagnostic Outcome |
|---|---|---|---|---:|---:|---:|---|---|---|
| Session #1 | `blk-e04-f0c0d4f1-ebc` | `2026-12-10T14:26Z` (Wave 3) | `2026-12-10T18:06:58.944Z` | 3 | `$0.049004` | `$0.094950` | `5/10` | `true` | Exposed proxy SSE client-disconnect race + `/tmp` `CODEX_HOME` restriction; fail-closed hold enforced. |
| Session #2 | `blk-e04-b1652071-9b0` | `2026-12-11T00:41Z` (Follow-up) | `2026-12-11T00:41:40.456Z` | 6 | `$0.145306` | `$0.000000` | `8/10` | `false` | Exposed `gpt-6*` forced Code Mode without `codex-code-mode-host`. |
| Session #3 *(Latest Authorized)* | `blk-e04-0912c947-a1f` | `2026-12-11T00:47Z` (Follow-up) | `2026-12-11T00:47:46.708Z` | 5 (6 total) | `$0.153782` | `$0.000000` | **`9/10`** | **`false`** | **`conclusiveZeroUnknown=false`** (`7 supported / 2 unsupported / 1 unknown [cancel: proxyInFlightAborted=0]`); `BLK-E04` / `M1-G06` / `FD-04` / `G03` remain **`OPEN / BLOCKED`** pending EITHER **Path 1** (follow-up live session WITH verified authoritative billing settlement yielding `billingUnresolved = false` and `0` remaining `'unknown'` across all 10 capabilities alongside confirmed container death, `proxyInFlightAborted >= 1`, and zero post-cancel writes — requiring engineering to establish/document provider-side billing reconciliation BEFORE requesting Founder authorization, since an unreconciled mid-stream abort triggers fail-closed `billingUnresolved = true` / `cancelUnresolvedInFlightSpend = true` leaving both `usage` and `cancel` `'unknown'`) OR **Path 2** (explicit Founder criterion amendment at `$0` additional spend accepting Session #3's `241 ms` termination, zero post-cancel writes, `unresolvedSpend = false` / `billingUnresolved = false`, paired with `$0` host-proxy unit proof of mid-stream upstream abort + worst-case spend hold). |
| **Cumulative 3-Session Total** | — | — | — | **14** | **`$0.348092`** | **`$0.094950`** *(Session #1 peak)* | — | — | Peak exposure **`$0.443042`** (`< 9%` of `$5.00` session cap). |

## 4. Model Gateway Probe

- **Status:** `PASSED`
- **Provider:** `openai-compatible`
- **Model:** `codex/gpt-6.2-sol`
- **Base URL:** `http://127.0.0.1:3425/v1`
- **Live Opt-In (`OPC_PROBE_ALLOW_LIVE_MODEL=1`):** `true`
- **Credentials Configured:** `true`
- **Duration:** `2026 ms`
- **Reason:** Live streaming and usage telemetry verified
- **Usage:** inputTokens=`5427`, outputTokens=`5`
- **Response Preview:** `OK`
