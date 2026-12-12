# GitHub Branch Protection & Repository Rulesets Specification & Verification Report

> **LIVE ENFORCEMENT STATUS: `NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**
>
> - **Last Verified (Live GitHub API):** `2026-12-11` (`2026-12-11T13:21:24Z` UTC [`2026-12-11T13:21:24.260Z`, `rate_remaining: 50..55`]; historical prior snapshots: `2026-12-10T07:25Z` authenticated `list_branches`, `2026-12-09T17:31:23Z` UTC, `2026-12-09T16:51:51Z` UTC, and `2026-12-09T11:33:23Z` UTC)
> - **Repository:** `zcking2026-cpu/opc-os` (public personal repository, `default_branch: "main"`, public `owner.login: "zcking2026-cpu"`, `owner.type: "User"`; sole collaborator `zcking2026-cpu` (`id: 344129867`, `role_name: "admin"`) verified via authenticated `github` MCP `list_repository_collaborators` on `2026-12-09T11:33:23Z`, while unauthenticated public REST `GET /collaborators` returns `401 Requires authentication`)
> - **Remote Protection State (`2026-12-11T13:21:24Z`):** All 4 remote branches (`main` `32154624`, `fix/core-reliability-remediation` `5b2df12f`, `feat/v4-realignment-stage0-m0` `5399b581`, `feat/magpie-codex-models` `70fb634e`) report `protected: false` (verified via `GET /repos/zcking2026-cpu/opc-os/branches?per_page=50` on `2026-12-11T13:21:24Z`); Repository Rulesets are empty (`HTTP 200 []`, `0` rulesets); all 4 effective branch rules endpoints (`/rules/branches/main`, `/rules/branches/fix%2Fcore-reliability-remediation`, `/rules/branches/feat%2Fv4-realignment-stage0-m0`, `/rules/branches/feat%2Fmagpie-codex-models`) return `HTTP 200 []`; and both `GET /repos/zcking2026-cpu/opc-os/contents/.github/workflows/ci.yml?ref=main` and `?ref=fix/core-reliability-remediation` return **`HTTP 404 Not Found`** *(dated prior snapshots `2026-12-10T07:25Z`, `2026-12-09T17:31:23Z`, `2026-12-09T16:51:51Z`, and `2026-12-09T11:33:23Z` preserved in §1.2)*.
> - **Blocker / Why Not Applied Automatically:** `gh` CLI is not installed on the local workstation, unauthenticated `GET /repos/zcking2026-cpu/opc-os/branches/{branch}/protection` returns `401 Unauthorized`, and the connected `github` MCP server (`zcking2026-cpu`) does not expose branch-protection or ruleset write tools.
> - **Required Admin Action:** Repository administrator `zcking2026-cpu` **must** follow the mandatory 3-step activation order (§2.2), apply **Option A (Repository Rulesets — Recommended, §4)** or **Option B (Classic Branch Protection, §5)** directly via GitHub Web UI or authenticated `gh api` / `curl` with an admin token, run the post-activation verification suite in **§7**, and update this status banner in a follow-up PR.

---

## 1. Live Remote Verification Ground Truth (`2026-12-11T13:21:24Z` UTC)

### 1.1 Remote Branch Protection Inventory

Verified via `GET /repos/zcking2026-cpu/opc-os/branches?per_page=50`, `GET /repos/zcking2026-cpu/opc-os/rulesets`, all 4 URL-encoded `/rules/branches/{branch}` endpoints, and both protected-base `.github/workflows/ci.yml` content probes on `2026-12-11T13:21:24Z` UTC (`2026-12-11T13:21:24.260Z`, `rate_remaining: 50..55`):

| Branch | Verified Head SHA (`2026-12-11T13:21:24Z`) | Target Protection Scope | `protected` Flag | Effective Rules (`/rules/branches/{branch}`) | `.github/workflows/ci.yml` Live Check | Current Enforcement Status |
|---|---|---|---|---|---|---|
| `main` | `32154624cd5dbcd2e46e16e4e9cda9b42fab571c` | **Required** | `false` | `HTTP 200 []` | `HTTP 404 Not Found` | `NOT_ACTIVE` |
| `fix/core-reliability-remediation` | `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8` | **Required** | `false` | `HTTP 200 []` | `HTTP 404 Not Found` | `NOT_ACTIVE` |
| `feat/v4-realignment-stage0-m0` | `5399b5818213b43e1b1e7113b97a2f2adc5028a3` *(at `13:21:24Z` snapshot; subsequently advanced to `ea4f41c` Push Run `#48815056521` 9/9 PASS)* | Out of current Mode 1 scope *(strictly conditional — see §2.1)* | `false` | `HTTP 200 []` | Present (Push Run `#48815056521` on `ea4f41c` 9/9 PASS; NOT in `on.pull_request.branches`) | `NOT_ACTIVE` |
| `feat/magpie-codex-models` | `70fb634e8e4b594daa106370cbae84fce39f54c3` | Feature branch (unprotected) | `false` | `HTTP 200 []` | N/A (unprotected by design) | Unprotected (by design) |

### 1.2 Exact GitHub REST API & Authenticated MCP Observations (`2026-12-11T13:21:24Z` UTC)

| API / MCP Endpoint | Observed Status & Response | Implication |
|---|---|---|
| `GET /repos/zcking2026-cpu/opc-os` (`2026-12-11T13:21:24Z`) | `200` — `private: false`, `default_branch: "main"`, `owner.login: "zcking2026-cpu"`, `owner.type: "User"` | Public personal repository owned by `zcking2026-cpu`. |
| `GET /repos/zcking2026-cpu/opc-os/collaborators` (unauthenticated) | `401` (`Requires authentication`) | Collaborator listing is auth-gated on public REST API. |
| `github` MCP `list_repository_collaborators` (authenticated, historical `2026-12-09T11:33:23Z` snapshot) | `[{"id": 344129867, "login": "zcking2026-cpu", "role_name": "admin"}]` | Confirms `zcking2026-cpu` is the sole collaborator (`admin`). |
| `GET /repos/zcking2026-cpu/opc-os/branches?per_page=50` (`2026-12-11T13:21:24Z` [`13:21:24.260Z`, `rate_remaining: 50..55`]) | `HTTP 200` / 4 items — all 4 branches (`feat/magpie-codex-models` `70fb634e`, `feat/v4-realignment-stage0-m0` `5399b581`, `fix/core-reliability-remediation` `5b2df12f`, `main` `32154624`) report `"protected": false` *(dated prior snapshots: `2026-12-10T07:25Z` authenticated `list_branches`, `2026-12-09T17:31:23Z` & `16:51:51Z` on `0c34c9f2`, and `2026-12-09T11:33:23Z` on `d0cd59c9` likewise reported 4/4 `protected: false`)* | Neither Classic Branch Protection nor active Repository Rulesets guard any branch. |
| `GET /repos/zcking2026-cpu/opc-os/rulesets` (`2026-12-11T13:21:24Z`) | `HTTP 200 []` (`0` rulesets) *(dated prior snapshots: `2026-12-09T17:31:23Z`, `16:51:51Z`, and `11:33:23Z` likewise `HTTP 200 []`)* | Zero repository rulesets configured. |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/main` (`2026-12-11T13:21:24Z`) | `HTTP 200 []` *(dated prior snapshots: `2026-12-09T17:31:23Z`, `16:51:51Z`, `11:33:23Z`: `HTTP 200 []`)* | No effective branch rules on `main`. |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/fix%2Fcore-reliability-remediation` (`2026-12-11T13:21:24Z`) | `HTTP 200 []` *(dated prior snapshots: `2026-12-09T17:31:23Z`, `16:51:51Z`, `11:33:23Z`: `HTTP 200 []`)* | No effective branch rules on `fix/core-reliability-remediation`. |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/feat%2Fv4-realignment-stage0-m0` (`2026-12-11T13:21:24Z`) | `HTTP 200 []` *(dated prior snapshots: `2026-12-09T17:31:23Z`, `16:51:51Z`, `11:33:23Z`: `HTTP 200 []`)* | No effective branch rules on `feat/v4-realignment-stage0-m0`. |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/feat%2Fmagpie-codex-models` (`2026-12-11T13:21:24Z`) | `HTTP 200 []` *(dated prior snapshots: `2026-12-09T17:31:23.061Z` and `2026-12-09T11:33:23Z` likewise `HTTP 200 []`)* | No effective branch rules on `feat/magpie-codex-models` (unprotected by design). |
| `GET /repos/zcking2026-cpu/opc-os/contents/.github/workflows/ci.yml?ref=main` (`2026-12-11T13:21:24Z`) | **`HTTP 404 Not Found`** | `.github/workflows/ci.yml` (and matching scripts/tests) are still absent on `main` (`32154624`); Step 1 MUST land a matching complete green revision before activating required checks. |
| `GET /repos/zcking2026-cpu/opc-os/contents/.github/workflows/ci.yml?ref=fix/core-reliability-remediation` (`2026-12-11T13:21:24Z`) | **`HTTP 404 Not Found`** | `.github/workflows/ci.yml` (and matching scripts/tests) are still absent on `fix/core-reliability-remediation` (`5b2df12f`); Step 1 MUST land a matching complete green revision before activating required checks. |
| `GET /repos/zcking2026-cpu/opc-os/branches/main/protection` (unauthenticated) | `401` (`Requires authentication`) | Classic protection endpoint requires authenticated admin credentials; local host lacks `gh` CLI and `github` MCP has no ruleset/protection write tools. |

---

## 2. Protected Branches & Verified Required Status Checks

### 2.1 Target Protected Branches

Apply identical Mode 1 protection rules **strictly to the 2 CI-triggered required bases** (the only two branches currently configured under `.github/workflows/ci.yml` `on.pull_request.branches` and verified by §7.1 / §7.2):

1. `refs/heads/main` (`main`)
2. `refs/heads/fix/core-reliability-remediation` (`fix/core-reliability-remediation`)

> **Strict Conditional Prerequisite for Optional `feat/v4-realignment-stage0-m0` Protection:** The current Mode 1 activation playbook is strictly limited to `main` and `fix/core-reliability-remediation`. Optionally adding `refs/heads/feat/v4-realignment-stage0-m0` during M0 stabilization is **strictly conditional** on FIRST: (1) adding `feat/v4-realignment-stage0-m0` to `.github/workflows/ci.yml` `on.pull_request.branches` (so PRs targeting it trigger all 9 required checks instead of deadlocking), **AND** (2) adding `feat/v4-realignment-stage0-m0` to the §7.1 (or §7.2) verifier `BRANCHES` array (never silently add an unverified branch outside CI trigger and verifier coverage). Remove it once `feat/v4-realignment-stage0-m0` is merged and deleted.

### 2.2 Required Status Checks — Verified Live CI Evidence

All **9** required check-runs were verified `completed/success` in the latest live GitHub Actions Push CI Run **`#48815056521`** (`run_number: 22`, `event: push`, UTC `2026-12-11T15:34:22Z–15:48:20Z`, wall-clock `13m 58s / 838s`, `workflow_runs_for_sha = 2`) on commit `ea4f41cf984951fc819d69298840758a92841b36` ([View CI Run `#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521)), all emitted by **GitHub Actions** (`app_slug: "github-actions"`, **`app_id: 15368`** / **`integration_id: 15368`**) from `.github/workflows/ci.yml` (21-file shard 1 / **`61/61`** integration files in CI; `unit` **`40/40` files / `561/561` tests**; `docker-sandbox` **`4/97`**; `ui-e2e` **`20/20`**; `111` tracked test/spec files) with **zero `--passWithNoTests` bypasses** and zero `.github/workflows/ai-ux-live.yml` auto-trigger *(transparent PR #1 note: `pull_request` Run [`#48824332452`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48824332452), `run_number: 23`, UTC `2026-12-11T16:23:07Z–16:30:45Z`, `458s`, `8/9`, `pg-integration (core-governance-and-batch5)` job `150121331395` hit a transient canary timing race in `batch3-runtime-org-ops-canary.test.ts:1075`, remediated in the current PR #1 hardening pass; historical prior 9/9 PASS baseline references: `27c2169` Run [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247) `499s`; `5399b58` Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199) `515s`; `448acd8` Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) `2026-12-11T06:36:45Z–06:44:06Z`; `d0708d4` Run [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354) `2026-12-11T03:05:41Z–03:12:07Z`; Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) `2026-12-09T16:22:22Z–16:30:19Z`; Batch 5.4 `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) `2026-12-09T11:16:26Z–11:25:33Z`; Batch 5.3.1 `ce8aee2806364df3a26457f7282701e06b8b9d23` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611))*:

> **Mandatory 3-Step Pre-Activation Landing Order (`.github/workflows/ci.yml` + Matching Revision Scripts/Tests Still Absent on Protected Bases as of `2026-12-11T13:21:24Z`):**
> Live verified on `2026-12-11T13:21:24Z` (`GET /contents/.github/workflows/ci.yml?ref=main` & `?ref=fix/core-reliability-remediation` both **`HTTP 404 Not Found`**): `main` (`32154624cd5dbcd2e46e16e4e9cda9b42fab571c`) and `fix/core-reliability-remediation` (`5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`) lack **not only** `.github/workflows/ci.yml`, **but also** the invoked `package.json` scripts (`test:migrations`, `test:sandbox`, `test:e2e`, `test:browser`, `verify:console`, `typecheck:console`), `scripts/verify-migrations.mjs`, `scripts/verify-console.mjs`, required integration/unit/browser test files, and fixtures (`docker/media-sandbox.Dockerfile`, etc.). Note the exact revision progression on `feat/v4-realignment-stage0-m0`:
> - **Current live-verified green HEAD baseline (`ea4f41cf984951fc819d69298840758a92841b36`+ / latest green `feat/v4-realignment-stage0-m0`, Push CI Run `#48815056521` 9/9 PASS, recommended landing target):** **landed on remote `feat/v4-realignment-stage0-m0` and proven 9/9 `completed/success`** — `.github/workflows/ci.yml` shard 1 (`core-governance-and-batch5`) contains **21** files (**`61/61`** integration files in CI: `21` shard 1 + `39` shard 2 + `1` `docker-sandbox` integration file), `unit` runs **`40/40` files / `561/561` tests** on `ea4f41c` (`111` tracked test/spec files, plus PR #1 hardening test additions verified green on later HEAD), `docker-sandbox` runs **`4/97`**, and `ui-e2e` runs **`20/20`**, including `docs/adr/ADR-0044-api-authorization-and-route-mapping.md`, `docs/api/OPENAPI.yaml`, `docs/security/THREAT_MODEL.md`, `docs/evaluation/`, `docs/compliance/`, `tests/integration/batch5-deny-audit-security.test.ts`, `tests/unit/m0-governance-status-index.test.ts`, and `packages/gateway/test/sandbox-and-probes.test.ts` (`69/69`).
> - **Historical prior revisions (preserved for traceability):** `27c2169` (CI Run `#48803358247` `499s` 9/9 PASS), `5399b58` (CI Run `#48782585199` `515s` 9/9 PASS), Batch 5.4.1 (`0c34c9f24d3040eedb5ddb1f25dbe84e18424519`, historical CI Run `#48348169151` 9/9 PASS, first 21-file shard 1 / `61/61` CI baseline), and Batch 5.4 (`d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`, historical CI Run `#48289696645`, 20-file shard 1 / `60/60`, where `batch5-deny-audit-security.test.ts` was absent).
>
> **NEVER land `.github/workflows/ci.yml` alone** — landing `ci.yml` without its matching complete green code/scripts/tests tree (or activating the 9 required checks before a matching complete green revision lands on both base branches) would fail CI or deadlock PRs targeting those bases. The administrator **MUST** follow this 3-step activation order:
> 1. **Land a matching complete green revision from `feat/v4-realignment-stage0-m0` (`ea4f41c+` / latest green HEAD) onto both protected bases first:** Merge/land a **matching complete green revision** onto **both** `main` and `fix/core-reliability-remediation` while branch protection is **not yet** enforcing the 9 required checks — specifically the remote-verified **`ea4f41c+` (latest green `feat/v4-realignment-stage0-m0`, Push Run `#48815056521` 9/9 PASS or newer green HEAD)** complete revision containing `.github/workflows/ci.yml` together with **all** invoked `package.json` scripts (`test:migrations`, `test:sandbox`, `test:e2e`, `test:browser`, `verify:console`, `typecheck:console`), `scripts/verify-migrations.mjs`, `scripts/verify-console.mjs`, fixtures, and all 61 CI integration tests + accompanying unit/browser suites so workflow references and repository files always match.
> 2. **Verify a real PR against EACH protected base:** Open and verify a real PR targeting `main` AND a real PR targeting `fix/core-reliability-remediation`, confirming GitHub Actions (`app_id: 15368`) emits all **9/9** exact check-run contexts below cleanly against each base.
> 3. **Activate Mode 1 and verify `EXIT 0`:** Only after Steps 1–2 pass, activate Option A (§4.1 Rulesets) or Option B (§5.1 Classic) in **Mode 1**, execute §7.1 `mode1` (or §7.2 `mode1`) to `EXIT 0`, and record both verified base-branch PR check runs in the §7.3 sign-off checklist.

| # | Exact Check Context Name | CI Job | Verified Job ID (`#48815056521` on `ea4f41c`) | Duration | Result | Required App / Integration ID | Coverage |
|---|---|---|---|---|---|---|---|
| 1 | `typecheck` | `typecheck` | `150088403374` | `38s` | `completed/success` | `15368` (`github-actions`) | Workspace packages/apps/tests (`pnpm typecheck`) + Founder Console (`pnpm typecheck:console`) |
| 2 | `console` | `console` | `150088402612` | `27s` | `completed/success` | `15368` (`github-actions`) | `@opc/console` production build + `OPC_REQUIRE_CONSOLE_BUNDLE=1` Vitest contract checks (`pnpm verify:console`) |
| 3 | `unit` | `unit` | `150088403091` | `29s` | `completed/success` | `15368` (`github-actions`) | Strict unit tests across `packages/*/test/` and `tests/unit/` (`pnpm test:unit`: `40/40` files / `561/561` tests on `ea4f41c`, incl. `m0-governance-status-index`, `bus-denied-audit`, `redaction`, `blk-e04b-evaluation-integrity`, and `sandbox-and-probes`) |
| 4 | `migrations` | `migrations` | `150088403189` | `29s` | `completed/success` | `15368` (`github-actions`) | Ephemeral PG16 clean apply (`0000`–`0010`), SHA-256 ledger, idempotency re-run, 129-table / 128-tenant-scoped / 499-FK / extension / sequence invariants, Founder §6 `0011_*` guard (`pnpm test:migrations`) |
| 5 | `docker-sandbox` | `docker-sandbox` | `150088403139` | `28s` | `completed/success` | `15368` (`github-actions`) | Live Docker sandbox security + coding runtime suites (`pnpm test:sandbox`: `4/97` tests incl. `sandbox-and-probes.test.ts` `69/69` & live Docker `sandbox-security.test.ts` `10/10`) |
| 6 | `pg-integration (core-governance-and-batch5)` | `pg-integration` (shard 1) | `150088403088` | `471s` | `completed/success` | `15368` (`github-actions`) | **21 files** (**`61/61`** integration files in CI): M0 RLS prototype, FT-01..09 fault matrix, Founder Desk/Threads/Orchestration, and Batch 1–Phase 1 hardening & readiness suites incl. `batch5-api-auth-matrix` (`13/13`) & `batch5-deny-audit-security` (`9/9`) on PG16 *(PR #1 `#48824332452` job `150121331395` canary timing race remediated in PR #1; historical `5399b58` Run `#48782585199` `512s`, Batch 5.4.1 `0c34c9f` Run `#48348169151` `474s`)* |
| 7 | `pg-integration (m1-to-m7-suites)` | `pg-integration` (shard 2) | `150088403133` | `393s` | `completed/success` | `15368` (`github-actions`) | **39 files**: All M1–M7 schema, service, server, and CLI integration suites on PG16 |
| 8 | `e2e` | `e2e` | `150088402956` | `138s` | `completed/success` | `15368` (`github-actions`) | Phase 1–7 end-to-end acceptance suites on PG16 + Docker (`pnpm test:e2e`) |
| 9 | `ui-e2e` | `ui-e2e` | `150088403162` | `836s` | `completed/success` | `15368` (`github-actions`) | Deterministic Browser E2E (`20/20`, Journeys A–E), 4-viewport responsive & WCAG 2.1 AA (`@axe-core/playwright`), and real `@playwright/mcp` + `AgentHarness` AI Browser QA on isolated PG16 (`pnpm test:browser`) |

> **Why `integration_id: 15368` / `app_id: 15368` Pinning Is Mandatory (App-Level Provenance Scope):** Pinning each required check to GitHub Actions (`15368`) enforces **app-level provenance**: only check runs/statuses emitted by the GitHub Actions App (`15368`) satisfy the merge gate, preventing third-party GitHub Apps or OAuth tokens granted `statuses:write` or `checks:write` from spoofing matching green check contexts (`typecheck`, `migrations`, etc.). Note, however, that `15368` pinning does **not** pin a specific `.github/workflows/ci.yml` file revision (a PR branch can modify `.github/workflows/ci.yml`). Workflow-file integrity relies on `/.github/workflows/` review via `.github/CODEOWNERS` + `require_code_owner_review: true` in **Mode 2** once a second human maintainer joins (note that **Mode 1** solo-admin bootstrap has `required_approving_review_count: 0`).

> **Explicit Exclusion — `.github/workflows/ai-ux-live.yml`:** The live multimodal exploration workflow `.github/workflows/ai-ux-live.yml` (`ai-ux-live-exploration (...)`) is strictly `workflow_dispatch`-only and advisory. It incurs live external model spend and **MUST NEVER** be added to required status checks or release gates.

---

## 3. Solo-Maintainer vs. Multi-Reviewer Review Policy (Solving the Self-Approval Deadlock)

### 3.1 The Self-Approval Deadlock Problem

`zcking2026-cpu/opc-os` currently has a **single collaborator** (`zcking2026-cpu`, `role_name: "admin"`). GitHub unconditionally forbids a pull request author from approving their own PR. Consequently:

- Setting `required_approving_review_count: 1` **together with** `bypass_actors: []` (Rulesets) or `enforce_admins: true` (Classic) will **deadlock every PR merge** while `zcking2026-cpu` is the sole contributor — forcing the admin either to weaken `bypass_actors` or disable protection entirely (both worse for auditability and CI integrity).

### 3.2 Two-Mode Policy Matrix

To guarantee **zero admin bypass** and **mandatory 9/9 CI enforcement** immediately without deadlocking solo maintenance, governance operates in two explicit modes:

| Control | Mode 1: Solo-Admin Safe Bootstrap *(Active Target Today)* | Mode 2: M1 / Production Multi-Reviewer *(Mandatory Once 2nd Human Reviewer Joins)* |
|---|---|---|
| **Direct `git push` to protected branches** | **Blocked** (`pull_request` rule active) | **Blocked** (`pull_request` rule active) |
| **Force-push (`non_fast_forward`)** | **Blocked** | **Blocked** |
| **Branch deletion (`deletion`)** | **Blocked** | **Blocked** |
| **Admin / actor bypass** | **Zero bypass** (`bypass_actors: []` / `enforce_admins: true`) | **Zero bypass** (`bypass_actors: []` / `enforce_admins: true`) |
| **Required CI checks (pinned to `15368`)** | **All 9 checks** + up-to-date branch (`strict: true`) | **All 9 checks** + up-to-date branch (`strict: true`) |
| **Conversation resolution** | **Required** (`true`) | **Required** (`true`) |
| **`required_approving_review_count`** | **`0`** *(prevents solo self-approval deadlock)* | **`1`** *(independent human review required)* |
| **`dismiss_stale_reviews_on_push`** | **`false`** *(Mode 1 solo-admin bootstrap has 0 required approvals)* | **`true`** *(strict re-review after pushes once 2nd reviewer joins)* |
| **`require_code_owner_review`** | **`false`** *(no 2nd owner exists yet)* | **`true`** *(paired with `.github/CODEOWNERS`)* |
| **`require_last_push_approval`** | **`false`** | **`false`** *(MUST remain `false` while eligible collaborators `<= 2`; may tighten to `true` only once `>= 3` eligible human collaborators exist)* |

### 3.3 Mode 2 Upgrade Trigger & `.github/CODEOWNERS` Prerequisite

**Immediately** when a second human maintainer/reviewer is granted repository access (and prior to M1 production launch):

1. Commit `.github/CODEOWNERS` (does not yet exist in the repository) using canonical anchored paths protecting all **6** governance-critical, CI, migration, staged-RLS, and kernel paths (requiring `>= 2` distinct review-eligible individual human owners per path — `@org/team` handles are rejected on this personal `owner.type == "User"` repository; if later transferred to a GitHub Organization, team handles may be enabled only with Org Teams API permission + `>= 2` eligible human member verification):
   ```text
   # Governance, CODEOWNERS, CI, Database Schema, Staged 0011 RLS, and Kernel Ownership (Mode 2 Prerequisite)
   /.github/CODEOWNERS                   @zcking2026-cpu @<second-human-reviewer>
   /.github/workflows/                   @zcking2026-cpu @<second-human-reviewer>
   /migrations/                          @zcking2026-cpu @<second-human-reviewer>
   /docs/migrations/0011_rls_candidate/  @zcking2026-cpu @<second-human-reviewer>
   /docs/governance/                     @zcking2026-cpu @<second-human-reviewer>
   /packages/kernel/                     @zcking2026-cpu @<second-human-reviewer>
   ```
2. Update the active Repository Ruleset (or Classic Branch Protection) using the **Mode 2 upgrade command** in §4.2 (or §5.2) to set `required_approving_review_count: 1`, `dismiss_stale_reviews_on_push: true`, and `require_code_owner_review: true`.
3. Re-run the §7 verification script and record the Mode 2 activation evidence.

---

## 4. Option A (Recommended): GitHub Repository Rulesets Configuration

Repository Rulesets (`POST /repos/zcking2026-cpu/opc-os/rulesets`) is the **recommended** enforcement mechanism because a single atomic ruleset covers both `main` and `fix/core-reliability-remediation`, exposes explicit `bypass_actors: []`, pins every check to `integration_id: 15368`, and provides built-in Rules Insights telemetry.

### 4.1 Mode 1 (Solo-Admin Safe Bootstrap) — Executable Payload & Commands

> **Pre-Activation Landing Prerequisite (§2.2 Mandatory 3-Step Order):** Live verified on `2026-12-11T13:21:24Z` (`GET /contents/.github/workflows/ci.yml?ref=main` & `?ref=fix/core-reliability-remediation` both **`HTTP 404 Not Found`**): `main` (`32154624`) and `fix/core-reliability-remediation` (`5b2df12f`) lack `.github/workflows/ci.yml` **as well as** the invoked `package.json` scripts (`test:migrations`, `test:sandbox`, `test:e2e`, `test:browser`, `verify:console`, `typecheck:console`), `scripts/verify-migrations.mjs`, `scripts/verify-console.mjs`, required integration/unit/browser tests, and fixtures. Do **not** execute §4.1 (and **NEVER** land `.github/workflows/ci.yml` alone) until: (1) a **matching complete green revision** from `feat/v4-realignment-stage0-m0` has landed on **both** `main` and `fix/core-reliability-remediation` — specifically the remote-verified **`ea4f41c+` (latest green `feat/v4-realignment-stage0-m0`, Push Run `#48815056521` 9/9 PASS or newer green HEAD)** complete revision containing `.github/workflows/ci.yml` (21 shard-1 files / `61/61` integration files) and **all** invoked scripts/tests/fixtures — and (2) real PRs targeting **each** protected base have confirmed GitHub Actions (`app_id: 15368`) emits all **9/9** exact check-run contexts cleanly.

Save or pipe the following payload. It enforces:
- `enforcement: "active"`
- `bypass_actors: []` (**zero bypass, including repository admins**)
- `deletion` (blocks branch deletion)
- `non_fast_forward` (blocks force-pushes)
- `pull_request` (blocks all direct pushes; requires PR workflow + conversation resolution; `required_approving_review_count: 0` for Mode 1 solo safety)
- `required_status_checks` with `strict_required_status_checks_policy: true` and all **9** CI checks pinned to `integration_id: 15368`.

> **Current Mode 1 Scope Limit (2 CI-Triggered Required Bases Only):** The Mode 1 activation payloads below are strictly limited to `main` and `fix/core-reliability-remediation`. Do **NOT** add `"refs/heads/feat/v4-realignment-stage0-m0"` to `conditions.ref_name.include` unless you **first** (1) add `feat/v4-realignment-stage0-m0` to `.github/workflows/ci.yml` `on.pull_request.branches` **AND** (2) add `feat/v4-realignment-stage0-m0` to the §7.1 verifier `BRANCHES` array (never silently add an unverified branch).

#### Using `gh api` (authenticated as `zcking2026-cpu` with admin scope)

```bash
OWNER_REPO="zcking2026-cpu/opc-os"

gh api \
  --method POST \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "/repos/${OWNER_REPO}/rulesets" \
  --input - <<'JSON'
{
  "name": "opc-os-protected-branches",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": {
    "ref_name": {
      "include": [
        "refs/heads/main",
        "refs/heads/fix/core-reliability-remediation"
      ],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "deletion"
    },
    {
      "type": "non_fast_forward"
    },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "do_not_enforce_on_create": false,
        "required_status_checks": [
          { "context": "typecheck", "integration_id": 15368 },
          { "context": "console", "integration_id": 15368 },
          { "context": "unit", "integration_id": 15368 },
          { "context": "migrations", "integration_id": 15368 },
          { "context": "docker-sandbox", "integration_id": 15368 },
          { "context": "pg-integration (core-governance-and-batch5)", "integration_id": 15368 },
          { "context": "pg-integration (m1-to-m7-suites)", "integration_id": 15368 },
          { "context": "e2e", "integration_id": 15368 },
          { "context": "ui-e2e", "integration_id": 15368 }
        ]
      }
    }
  ]
}
JSON
```

#### Using `curl` (no `gh` CLI required)

Export a short-lived fine-grained PAT (`Administration: Read and write` scoped only to `zcking2026-cpu/opc-os`) into `GITHUB_ADMIN_TOKEN`:

```bash
export OWNER_REPO="zcking2026-cpu/opc-os"
# export GITHUB_ADMIN_TOKEN="github_pat_..."  # Never commit or echo this value

curl -fsSL \
  -X POST \
  -H "Accept: application/vnd.github+json" \
  -H "Authorization: Bearer ${GITHUB_ADMIN_TOKEN}" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "https://api.github.com/repos/${OWNER_REPO}/rulesets" \
  -d @- <<'JSON'
{
  "name": "opc-os-protected-branches",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": {
    "ref_name": {
      "include": [
        "refs/heads/main",
        "refs/heads/fix/core-reliability-remediation"
      ],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "deletion"
    },
    {
      "type": "non_fast_forward"
    },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "do_not_enforce_on_create": false,
        "required_status_checks": [
          { "context": "typecheck", "integration_id": 15368 },
          { "context": "console", "integration_id": 15368 },
          { "context": "unit", "integration_id": 15368 },
          { "context": "migrations", "integration_id": 15368 },
          { "context": "docker-sandbox", "integration_id": 15368 },
          { "context": "pg-integration (core-governance-and-batch5)", "integration_id": 15368 },
          { "context": "pg-integration (m1-to-m7-suites)", "integration_id": 15368 },
          { "context": "e2e", "integration_id": 15368 },
          { "context": "ui-e2e", "integration_id": 15368 }
        ]
      }
    }
  ]
}
JSON
```

### 4.2 Mode 2 Upgrade Command (Once 2nd Human Reviewer & `.github/CODEOWNERS` Are Added)

Replace `RULESET_ID` with the `id` returned by §4.1 (or `GET /repos/zcking2026-cpu/opc-os/rulesets`):

```bash
OWNER_REPO="zcking2026-cpu/opc-os"
RULESET_ID="<id-from-rulesets-api>"

gh api \
  --method PUT \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "/repos/${OWNER_REPO}/rulesets/${RULESET_ID}" \
  --input - <<'JSON'
{
  "name": "opc-os-protected-branches",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": {
    "ref_name": {
      "include": [
        "refs/heads/main",
        "refs/heads/fix/core-reliability-remediation"
      ],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "deletion"
    },
    {
      "type": "non_fast_forward"
    },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 1,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": true,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "do_not_enforce_on_create": false,
        "required_status_checks": [
          { "context": "typecheck", "integration_id": 15368 },
          { "context": "console", "integration_id": 15368 },
          { "context": "unit", "integration_id": 15368 },
          { "context": "migrations", "integration_id": 15368 },
          { "context": "docker-sandbox", "integration_id": 15368 },
          { "context": "pg-integration (core-governance-and-batch5)", "integration_id": 15368 },
          { "context": "pg-integration (m1-to-m7-suites)", "integration_id": 15368 },
          { "context": "e2e", "integration_id": 15368 },
          { "context": "ui-e2e", "integration_id": 15368 }
        ]
      }
    }
  ]
}
JSON
```

### 4.3 GitHub Web UI Equivalent (Rulesets)

1. Open **`https://github.com/zcking2026-cpu/opc-os/settings/rules`** → **New ruleset** → **New branch ruleset**.
2. **Ruleset Name:** `opc-os-protected-branches` | **Enforcement status:** `Active`.
3. **Bypass list:** Leave **completely empty** (zero actors, including Repository admin).
4. **Target branches:** Add **only** the 2 CI-triggered required bases by exact ref/pattern: `main` and `fix/core-reliability-remediation` (adding `feat/v4-realignment-stage0-m0` is strictly conditional on first adding it to `.github/workflows/ci.yml` `on.pull_request.branches` AND to the §7.1 verifier `BRANCHES` array — never silently add an unverified branch).
5. **Branch rules:**
   - Check **Restrict deletions**.
   - Check **Block force pushes**.
   - Check **Require a pull request before merging**:
     - Required approvals: `0` (Mode 1 solo-admin bootstrap) or `1` (Mode 2 once 2nd reviewer joins).
     - Leave **Dismiss stale pull request approvals when new commits are pushed** unchecked in Mode 1 (`false`); check it (`true`) in **Mode 2** (once 2nd reviewer joins).
     - Check **Require conversation resolution before merging**.
     - Check **Require review from Code Owners** (Mode 2 only, after `.github/CODEOWNERS` exists).
   - Check **Require status checks to pass**:
     - Check **Require branches to be up to date before merging**.
     - Add all 9 exact checks from §2.2 and explicitly set **Source = `GitHub Actions`** (`integration_id: 15368`) on every single check.
     - Do **not** add `ai-ux-live-exploration`.
6. Click **Create**.

---

## 5. Option B (Fallback): Equivalent Classic Branch Protection API

Use Classic Branch Protection (`PUT /repos/zcking2026-cpu/opc-os/branches/{branch}/protection`) **only** if you prefer classic branch rules instead of Repository Rulesets. Do not maintain divergent overlapping rules across both mechanisms without intent.

> **Important API Details:**
> - Uses `required_status_checks.checks` with explicit `"app_id": 15368` on every check — **NOT** the deprecated unpinned `contexts` array.
> - `"restrictions": null` is mandatory for personal repositories (`zcking2026-cpu/opc-os`); non-null `restrictions` only applies to Organization repositories.

### 5.1 Mode 1 (Solo-Admin Safe Bootstrap) — `gh api` & `curl`

> **Pre-Activation Landing Prerequisite (§2.2 Mandatory 3-Step Order):** Live verified on `2026-12-11T13:21:24Z` (`GET /contents/.github/workflows/ci.yml?ref=main` & `?ref=fix/core-reliability-remediation` both **`HTTP 404 Not Found`**): `main` (`32154624`) and `fix/core-reliability-remediation` (`5b2df12f`) lack `.github/workflows/ci.yml` **as well as** the invoked `package.json` scripts (`test:migrations`, `test:sandbox`, `test:e2e`, `test:browser`, `verify:console`, `typecheck:console`), `scripts/verify-migrations.mjs`, `scripts/verify-console.mjs`, required integration/unit/browser tests, and fixtures. Do **not** execute §5.1 (and **NEVER** land `.github/workflows/ci.yml` alone) until: (1) a **matching complete green revision** from `feat/v4-realignment-stage0-m0` has landed on **both** `main` and `fix/core-reliability-remediation` — specifically the remote-verified **`ea4f41c+` (latest green `feat/v4-realignment-stage0-m0`, Push Run `#48815056521` 9/9 PASS or newer green HEAD)** complete revision containing `.github/workflows/ci.yml` (21 shard-1 files / `61/61` integration files) and **all** invoked scripts/tests/fixtures — and (2) real PRs targeting **each** protected base have confirmed GitHub Actions (`app_id: 15368`) emits all **9/9** exact check-run contexts cleanly.

#### Using `gh api`

```bash
OWNER_REPO="zcking2026-cpu/opc-os"

for BRANCH in "main" "fix/core-reliability-remediation"; do
  ENCODED_BRANCH="${BRANCH//\//%2F}"
  gh api \
    --method PUT \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "/repos/${OWNER_REPO}/branches/${ENCODED_BRANCH}/protection" \
    --input - <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "checks": [
      { "context": "typecheck", "app_id": 15368 },
      { "context": "console", "app_id": 15368 },
      { "context": "unit", "app_id": 15368 },
      { "context": "migrations", "app_id": 15368 },
      { "context": "docker-sandbox", "app_id": 15368 },
      { "context": "pg-integration (core-governance-and-batch5)", "app_id": 15368 },
      { "context": "pg-integration (m1-to-m7-suites)", "app_id": 15368 },
      { "context": "e2e", "app_id": 15368 },
      { "context": "ui-e2e", "app_id": 15368 }
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": false,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 0,
    "require_last_push_approval": false
  },
  "restrictions": null,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "block_creations": false,
  "required_conversation_resolution": true
}
JSON
done
```

#### Using `curl`

```bash
export OWNER_REPO="zcking2026-cpu/opc-os"
# export GITHUB_ADMIN_TOKEN="github_pat_..."  # Never commit or echo this value

for BRANCH in "main" "fix/core-reliability-remediation"; do
  ENCODED_BRANCH="${BRANCH//\//%2F}"
  curl -fsSL \
    -X PUT \
    -H "Accept: application/vnd.github+json" \
    -H "Authorization: Bearer ${GITHUB_ADMIN_TOKEN}" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "https://api.github.com/repos/${OWNER_REPO}/branches/${ENCODED_BRANCH}/protection" \
    -d @- <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "checks": [
      { "context": "typecheck", "app_id": 15368 },
      { "context": "console", "app_id": 15368 },
      { "context": "unit", "app_id": 15368 },
      { "context": "migrations", "app_id": 15368 },
      { "context": "docker-sandbox", "app_id": 15368 },
      { "context": "pg-integration (core-governance-and-batch5)", "app_id": 15368 },
      { "context": "pg-integration (m1-to-m7-suites)", "app_id": 15368 },
      { "context": "e2e", "app_id": 15368 },
      { "context": "ui-e2e", "app_id": 15368 }
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": false,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 0,
    "require_last_push_approval": false
  },
  "restrictions": null,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "block_creations": false,
  "required_conversation_resolution": true
}
JSON
done
```

### 5.2 Mode 2 Diff (Classic Branch Protection)

Once a second human reviewer joins and `.github/CODEOWNERS` is merged, re-run §5.1 with three fields updated inside `required_pull_request_reviews` (keeping `require_last_push_approval: false` while eligible collaborators `<= 2`, or `true` only once `>= 3` eligible human collaborators exist):

```json
{
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": true,
    "required_approving_review_count": 1,
    "require_last_push_approval": false
  }
}
```

---

## 6. Admin Permission Governance & Rule-Change Audit

### 6.1 Least-Privilege Collaborator Policy

- **Default collaborator role:** Assign `triage` or `write` (never `admin`) to contributors and reviewers.
- **Admin minimization:** Restrict `admin` solely to repository owner(s) accountable for governance and release integrity.
- **No CI bypass via local runs:** Local test suites are advisory developer feedback; GitHub Actions (`app_id: 15368`) on clean ephemeral runners is the sole merge gate.

### 6.2 Strong Authentication & Token Scope Hygiene

- **Mandatory 2FA:** All repository administrators **must** enforce hardware security key (FIDO2/WebAuthn) or authenticator-app TOTP 2FA (no SMS-only fallback). When transferring `opc-os` into a GitHub Organization, enable **Require two-factor authentication for everyone in the organization** immediately.
- **Fine-grained PAT discipline:**
  - **NEVER** grant `Administration: Read and write` (`administration:write`) or broad classic `repo` admin tokens to GitHub Actions workflows, automation bots, MCP servers, or coding-agent sessions.
  - Keep `.github/workflows/ci.yml` pinned to least-privilege top-level `permissions: contents: read`.
  - When administering branch rules via `curl` or `gh api`, mint a **single-repository, short-lived (≤ 24h) fine-grained PAT** with only `Administration: Read and write` on `zcking2026-cpu/opc-os`, execute §4/§5 + §7, and **revoke the token immediately** after verification.

### 6.3 Rule-Change Audit & Drift-Detection Procedure

1. **GitHub UI Audit (Personal Repo):**
   - Review **Repository → Activity** and **Settings → Rules → Insights** before every milestone sign-off to verify zero unauthorized rule edits, rule disables, or bypass events.
2. **Organization Audit Log (Post-Org Transfer):**
   - Once migrated to a GitHub Organization, monitor **Organization Settings → Audit log** for `repo.ruleset_create`, `repo.ruleset_update`, `repo.ruleset_destroy`, `protected_branch.*`, `repo.add_member`, and `repo.update_member` events, and stream audit logs to durable SIEM/object storage.
3. **Mandatory Milestone Gate Verification:**
   - Before every milestone sign-off (M0, M1, …, production release cut), run the §7 verification script against both `main` and `fix/core-reliability-remediation`, confirm exit code `0`, and archive the JSON output in the milestone evidence packet.

---

## 7. Post-Activation Verification Commands & Pass Criteria

Run the verification script below **immediately after applying §4 (Option A) or §5 (Option B)** using an authenticated admin session (`gh auth login` or `GITHUB_ADMIN_TOKEN`, since `bypass_actors` on `/rulesets/{id}` and `/branches/{branch}/protection` require admin/write read access).

### 7.1 Automated End-to-End Verification Script (Option A — Repository Rulesets)

Requires an explicit policy mode argument (`mode1` for Solo-Admin Safe Bootstrap or `mode2` for Multi-Reviewer Target) and verifies **both** `main` and `fix/core-reliability-remediation` across `/branches/{branch}`, `/rulesets`, `/rulesets/{id}`, `/rules/branches/{branch}`, `/branches/{branch}/protection` (overlapping Classic protection audit), and (in `mode2`) `/contents/.github/CODEOWNERS?ref={branch}` + `/codeowners/errors?ref={branch}` + `/collaborators?affiliation=all`, asserting:
- `protected == true` on both branches
- Active branch ruleset with `enforcement == "active"`, `bypass_actors == []` (zero bypass, including admins), both target branches included, and `(.conditions.ref_name.exclude // []) == []` (zero branch exclusions)
- Exact mode-specific `pull_request` parameters alongside `required_review_thread_resolution == true`:
  - **`mode1`**: `required_approving_review_count == 0`, `require_code_owner_review == false`, `dismiss_stale_reviews_on_push == false`, `require_last_push_approval == false`
  - **`mode2`**: `1 <= required_approving_review_count < ELIGIBLE_COUNT` (anti-deadlock guard `S2-CD F-008`: e.g. with 2 eligible human collaborators, `required_approving_review_count` MUST be `1` because a PR author cannot approve their own PR), `require_code_owner_review == true`, `dismiss_stale_reviews_on_push == true`, and **`require_last_push_approval == false` whenever `ELIGIBLE_COUNT <= 2`** (`F-006`: in a 2-maintainer repository, a push by the non-author maintainer deadlocks self-approval if `require_last_push_approval` is `true`)
- `deletion`, `non_fast_forward`, and `required_status_checks` (`strict_required_status_checks_policy == true` and all **9** exact CI check contexts pinned to `integration_id == 15368`)
- Captured validated `RULESET_ID` is pinned (`ruleset_id == $rid`) into **both** `/rules/branches/main` and `/rules/branches/fix%2Fcore-reliability-remediation` assertions so another permissive ruleset cannot mask missing rules, and any mismatch prints both the branch (or ruleset ID) and the exact mismatched setting before exiting non-zero.
- **Complete Effective Pull-Request & Overlapping Classic Branch Protection Audit (`mode1` & `mode2`, `F-006`):** In addition to the `RULESET_ID`-pinned checks, inspects **BOTH** (a) **ALL** effective `pull_request` rules across **ALL** active rulesets returned by `/rules/branches/{branch}` (not only `ruleset_id == $rid`) **AND** (b) **Classic Branch Protection** via `GET /repos/${OWNER_REPO}/branches/{branch}/protection` (capturing HTTP status, response body, and stderr cleanly so a 401/403/5xx/rate-limit/network error or unexpected 404 is NEVER conflated with "Classic protection absent"):
  - HTTP `404` with exact JSON `.message == "Branch not protected"` confirms Classic branch protection is absent; any other non-200 status (401, 403, 429, 5xx, transport failure, or unexpected 404) **fails closed** with an explicit `ERROR: failed to read Classic branch protection` diagnostic;
  - HTTP `200` (overlapping Classic protection present, e.g. during drift or migration from Classic to Rulesets) parses the JSON and enforces the identical mode-specific anti-deadlock review guards as Option B (§7.2): in `mode1`, fails non-zero if `.required_pull_request_reviews != null` AND (`required_approving_review_count > 0`, `require_code_owner_reviews == true`, or `require_last_push_approval == true`); in `mode2`, fails non-zero if `.required_pull_request_reviews != null` AND (`required_approving_review_count > ELIGIBLE_COUNT - 1` OR `require_last_push_approval == true` when `ELIGIBLE_COUNT <= 2`).
  - Symmetrically, across all effective Rulesets `pull_request` rules: in `mode1`, fails non-zero if ANY effective `pull_request` rule sets `required_approving_review_count > 0`, `require_code_owner_review == true`, or `require_last_push_approval == true`; in `mode2`, fails non-zero if ANY effective `pull_request` rule sets `required_approving_review_count >= ELIGIBLE_COUNT` (`S2-CD F-008`) OR sets `require_last_push_approval == true` when `ELIGIBLE_COUNT <= 2` (`F-006`).
- **`.github/CODEOWNERS` Native Errors, Canonical Anchored Patterns, Individual Owner Mandate & Last-Match-Wins Audit (`mode2`, `F-004` / `F-005` / `F-007`):** In `mode2`, loads `/collaborators?affiliation=all` up front (asserting `ELIGIBLE_COUNT >= 2` review-eligible human collaborators with `push == true` or `role_name` in `["write","maintain","admin"]`), verifies `.github/CODEOWNERS` exists on **both** `main` and `fix/core-reliability-remediation`, queries GitHub's native parser endpoint `GET /repos/${OWNER_REPO}/codeowners/errors?ref=${ENC}` (failing if `(.errors | length) > 0`), **fails closed** on ANY non-comment pattern that is NOT a canonical anchored path (`^/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+/?$`, no `.`/`..` segments) or exact catch-all (`*`, `/*`, `/**`), **rejects ANY `@org/team` handle (containing `/`) as FAIL** on this personal `owner.type == "User"` repository (`F-004` — if transferred to a GitHub Organization later, team support may be added only with Org Teams API permission + `>= 2` eligible human member verification), and evaluates exact last-match-wins coverage and overlaps across all **6** required paths (`/.github/CODEOWNERS`, `/.github/workflows/`, `/migrations/`, `/docs/migrations/0011_rls_candidate/`, `/docs/governance/`, `/packages/kernel/`), asserting every effective (and any later overlapping catch-all `*`/`/*`/`/**`, ancestor prefix, exact match, or subpath) rule carries `>= 2` distinct review-eligible individual human owners.

```bash
#!/usr/bin/env bash
set -euo pipefail

REQUIRED_MODE="${1:?Usage: $0 <mode1|mode2>}"
case "$REQUIRED_MODE" in
  mode1|mode2) ;;
  *)
    echo "FAIL: invalid mode '${REQUIRED_MODE}'. Expected strictly 'mode1' or 'mode2'. Usage: $0 <mode1|mode2>" >&2
    exit 2
    ;;
esac

OWNER_REPO="zcking2026-cpu/opc-os"
BRANCHES=("main" "fix/core-reliability-remediation")
EXPECTED_CHECKS='[
  "console",
  "docker-sandbox",
  "e2e",
  "migrations",
  "pg-integration (core-governance-and-batch5)",
  "pg-integration (m1-to-m7-suites)",
  "typecheck",
  "ui-e2e",
  "unit"
]'
REQUIRED_CODEOWNERS_PATHS='[
  "/.github/CODEOWNERS",
  "/.github/workflows/",
  "/migrations/",
  "/docs/migrations/0011_rls_candidate/",
  "/docs/governance/",
  "/packages/kernel/"
]'

ELIGIBLE_COLLABS_JSON="[]"
ELIGIBLE_COUNT=0
LAST_HTTP_STATUS=""
LAST_HTTP_BODY=""
LAST_HTTP_ERR=""

api_get() {
  local path="$1"
  if command -v gh >/dev/null 2>&1; then
    gh api -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" "$path"
  else
    : "${GITHUB_ADMIN_TOKEN:?Set GITHUB_ADMIN_TOKEN or install gh CLI}"
    curl -fsSL \
      -H "Accept: application/vnd.github+json" \
      -H "Authorization: Bearer ${GITHUB_ADMIN_TOKEN}" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "https://api.github.com${path}"
  fi
}

api_get_with_status() {
  local path="$1"
  local raw_file err_file body_file rc
  LAST_HTTP_STATUS=""
  LAST_HTTP_BODY=""
  LAST_HTTP_ERR=""

  if command -v gh >/dev/null 2>&1; then
    raw_file=$(mktemp)
    err_file=$(mktemp)
    body_file=$(mktemp)
    rc=0
    gh api --include \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "$path" >"$raw_file" 2>"$err_file" || rc=$?
    LAST_HTTP_ERR=$(cat "$err_file")
    if [ -s "$raw_file" ]; then
      LAST_HTTP_STATUS=$(awk '
        {
          line = $0
          sub(/\r$/, "", line)
        }
        !in_body {
          if (line ~ /^HTTP\/[0-9.]+[ \t]+[0-9][0-9][0-9]/) {
            split(line, parts, /[ \t]+/)
            if (parts[2] ~ /^[0-9][0-9][0-9]$/) {
              status = parts[2]
              seen_http = 1
              next
            }
          }
          if (seen_http && line == "") {
            in_body = 1
            next
          }
          next
        }
        in_body {
          if (!body_started && line ~ /^HTTP\/[0-9.]+[ \t]+[0-9][0-9][0-9]/) {
            split(line, parts, /[ \t]+/)
            if (parts[2] ~ /^[0-9][0-9][0-9]$/) {
              status = parts[2]
              in_body = 0
              seen_http = 1
              next
            }
          }
          body_started = 1
        }
        END { if (status != "") print status }
      ' "$raw_file")
      awk '
        {
          line = $0
          sub(/\r$/, "", line)
        }
        !in_body {
          if (line ~ /^HTTP\/[0-9.]+[ \t]+[0-9][0-9][0-9]/) {
            split(line, parts, /[ \t]+/)
            if (parts[2] ~ /^[0-9][0-9][0-9]$/) {
              seen_http = 1
              next
            }
          }
          if (seen_http && line == "") {
            in_body = 1
            next
          }
          next
        }
        in_body {
          if (!body_started && line ~ /^HTTP\/[0-9.]+[ \t]+[0-9][0-9][0-9]/) {
            split(line, parts, /[ \t]+/)
            if (parts[2] ~ /^[0-9][0-9][0-9]$/) {
              in_body = 0
              seen_http = 1
              next
            }
          }
          body_started = 1
          print $0
        }
      ' "$raw_file" >"$body_file"
      LAST_HTTP_BODY=$(cat "$body_file")
    fi
    rm -f "$raw_file" "$err_file" "$body_file"
    if [ -z "$LAST_HTTP_STATUS" ] || { [ "$LAST_HTTP_STATUS" = "200" ] && [ "$rc" -ne 0 ]; }; then
      return 1
    fi
    return 0
  else
    : "${GITHUB_ADMIN_TOKEN:?Set GITHUB_ADMIN_TOKEN or install gh CLI}"
    err_file=$(mktemp)
    body_file=$(mktemp)
    rc=0
    LAST_HTTP_STATUS=$(curl -sS -L \
      -o "$body_file" \
      -w '%{http_code}' \
      -H "Accept: application/vnd.github+json" \
      -H "Authorization: Bearer ${GITHUB_ADMIN_TOKEN}" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "https://api.github.com${path}" 2>"$err_file") || rc=$?
    LAST_HTTP_ERR=$(cat "$err_file")
    if [ -s "$body_file" ]; then
      LAST_HTTP_BODY=$(cat "$body_file")
    fi
    rm -f "$err_file" "$body_file"
    if [ "$rc" -ne 0 ] || [ -z "$LAST_HTTP_STATUS" ] || [ "$LAST_HTTP_STATUS" = "000" ]; then
      return 1
    fi
    return 0
  fi
}

decode_base64() {
  if printf 'QQ==' | base64 -d >/dev/null 2>&1; then
    base64 -d
  else
    base64 -D
  fi
}

load_mode2_eligible_collaborators() {
  echo "=== 0. Loading review-eligible human collaborators (mode=mode2) ==="
  local COLLABS_JSON
  COLLABS_JSON=$(api_get "/repos/${OWNER_REPO}/collaborators?affiliation=all&per_page=100")
  ELIGIBLE_COLLABS_JSON=$(echo "$COLLABS_JSON" | jq -c '
    [
      .[]
      | select((.type // "User") == "User")
      | select(
          (.permissions.push == true)
          or ((.role_name // "" | ascii_downcase) as $r | ($r == "write" or $r == "maintain" or $r == "admin"))
        )
      | (.login | ascii_downcase)
    ] | unique
  ')
  ELIGIBLE_COUNT=$(echo "$ELIGIBLE_COLLABS_JSON" | jq 'length')
  echo "  review-eligible human collaborators (${ELIGIBLE_COUNT}): ${ELIGIBLE_COLLABS_JSON}"
  if [ "$ELIGIBLE_COUNT" -lt 2 ]; then
    echo "FAIL [repo=${OWNER_REPO} branches=main,fix/core-reliability-remediation mode=mode2]: found only ${ELIGIBLE_COUNT} review-eligible human collaborator(s) (${ELIGIBLE_COLLABS_JSON}); expected >= 2 with push/write/maintain/admin access to prevent solo-maintainer deadlock" >&2
    exit 1
  fi
}

verify_mode2_codeowners() {
  echo "=== 4. Checking .github/CODEOWNERS native errors, canonical patterns, last-match-wins coverage & individual owner eligibility (mode=mode2) ==="
  # Note: owner.type == "User" (personal repo), so team CODEOWNERS (@org/team) are non-functional and rejected fail-closed.
  # If later transferred to a GitHub Organization, team support may be added only with Org Teams API permission + >= 2 eligible human member checks.
  local BRANCH ENC CO_JSON CO_B64 CO_TEXT CO_API_ERR_JSON CO_API_ERR_COUNT CO_RESULT CO_ERRORS LINE
  for BRANCH in "${BRANCHES[@]}"; do
    ENC="${BRANCH//\//%2F}"
    if ! CO_JSON=$(api_get "/repos/${OWNER_REPO}/contents/.github/CODEOWNERS?ref=${ENC}" 2>/dev/null); then
      echo "FAIL [branch=${BRANCH} mode=mode2]: required '.github/CODEOWNERS' file missing on ref '${BRANCH}' (per §3.3)" >&2
      exit 1
    fi

    CO_B64=$(echo "$CO_JSON" | jq -r 'if .type == "file" and (.content | type == "string") and (.content | length > 0) then .content else "" end')
    if [ -z "$CO_B64" ]; then
      echo "FAIL [branch=${BRANCH} mode=mode2]: '.github/CODEOWNERS' on ref '${BRANCH}' is empty or not a regular file" >&2
      exit 1
    fi

    CO_API_ERR_JSON=$(api_get "/repos/${OWNER_REPO}/codeowners/errors?ref=${ENC}")
    CO_API_ERR_COUNT=$(echo "$CO_API_ERR_JSON" | jq 'if (.errors | type) == "array" then (.errors | length) else -1 end')
    if [ "$CO_API_ERR_COUNT" -ne 0 ]; then
      echo "FAIL [branch=${BRANCH} mode=mode2]: GitHub native /codeowners/errors?ref=${ENC} check failed (count=${CO_API_ERR_COUNT}):" >&2
      echo "$CO_API_ERR_JSON" | jq -r '(.errors // [])[] | (.line // 0 | tostring) as $l | (.column // 0 | tostring) as $c | (.kind // "error") as $k | (.message // .source // "unknown") as $m | "  line \($l) col \($c): [\($k)] \($m)"' >&2
      exit 1
    fi

    CO_TEXT=$(printf '%s' "$CO_B64" | tr -d '\r\n' | decode_base64)

    CO_RESULT=$(printf '%s\n' "$CO_TEXT" | jq -Rs \
      --argjson req_paths "$REQUIRED_CODEOWNERS_PATHS" \
      --argjson eligible "$ELIGIBLE_COLLABS_JSON" '
      def norm_path:
        gsub("^/+"; "") | gsub("/+$"; "");

      def is_catchall($pat):
        ($pat == "*" or $pat == "/*" or $pat == "/**");

      def is_canonical_pattern($pat):
        is_catchall($pat)
        or (
          ($pat | test("^/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+/?$"))
          and (($pat | split("/") | any(. == "." or . == "..")) | not)
        );

      def covers_req($pat; $req):
        if ($pat == "*" or $pat == "/**") then
          true
        elif ($pat == "/*") then
          false
        elif (is_canonical_pattern($pat) | not) then
          false
        else
          ($req | endswith("/")) as $req_is_dir
          | ($pat | endswith("/")) as $pat_is_dir
          | ($req | norm_path) as $req_norm
          | ($pat | norm_path) as $pat_norm
          | if $req_is_dir then
              ($pat_norm == $req_norm)
              or ($req_norm | startswith($pat_norm + "/"))
            else
              (($pat_norm == $req_norm) and ($pat_is_dir | not))
              or ($req_norm | startswith($pat_norm + "/"))
            end
        end;

      def overlaps_req($pat; $req):
        if covers_req($pat; $req) then
          true
        elif is_catchall($pat) then
          true
        elif (is_canonical_pattern($pat) | not) then
          false
        else
          ($req | endswith("/")) as $req_is_dir
          | ($req | norm_path) as $req_norm
          | ($pat | norm_path) as $pat_norm
          | if $req_is_dir then
              ($pat_norm | startswith($req_norm + "/"))
            else
              false
            end
        end;

      def validate_owners($rule; $req; $kind; $eligible):
        ($rule.owners) as $all_owners
        | ($all_owners | map(select(contains("/")))) as $slash_owners
        | ($all_owners | map(select((contains("/") | not) and (startswith("@") | not)))) as $non_at_owners
        | ($all_owners | map(select((contains("/") | not) and startswith("@")))) as $at_user_owners
        | ($at_user_owners | map(.[1:] | ascii_downcase) | map(select(length > 0 and (($eligible | index(.)) != null))) | unique) as $valid_u
        | ($at_user_owners | map(select((.[1:] | ascii_downcase) as $u | ($u | length) == 0 or (($eligible | index($u)) == null)))) as $bad_u
        | [
            (if ($all_owners | length) == 0 then
              "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) has no owners (unassigns ownership)"
            else empty end),
            ($slash_owners[] | "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) uses @org/team handle \(.) — FAIL on personal repository (owner.type == \"User\"; GitHub team CODEOWNERS only function on Organization-owned repositories)"),
            ($non_at_owners[] | "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) uses unsupported non-@username owner \(.) (expected >= 2 distinct review-eligible individual @username handles)"),
            ($bad_u[] | "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) assigns ineligible individual owner \(.) (not a review-eligible human collaborator with push/write/maintain/admin)"),
            (if (($slash_owners | length) == 0) and (($valid_u | length) < 2) then
              "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) has only \($valid_u | length) distinct review-eligible individual owner(s) (\($valid_u | tojson)); expected >= 2 distinct review-eligible individual human owners so a sole listed owner cannot deadlock their own PRs"
            else empty end)
          ];

      (
        split("\n")
        | to_entries
        | map({
            line: (.key + 1),
            text: (.value | gsub("\r$"; "") | sub("^[ \t]*#.*$"; "") | sub("[ \t]+#.*$"; "") | gsub("^[ \t]+|[ \t]+$"; ""))
          })
        | map(select(.text | length > 0))
        | to_entries
        | map(
            (.value.text | gsub("[ \t]+"; " ") | split(" ") | map(select(length > 0))) as $toks
            | { idx: .key, line: .value.line, pattern: $toks[0], owners: $toks[1:] }
          )
      ) as $rules
      | [
          $rules[]
          | select(is_canonical_pattern(.pattern) | not)
          | "CODEOWNERS unsupported/non-canonical pattern '\''\(.pattern)'\'' (line \(.line)) — all non-comment patterns MUST be canonical anchored paths (^/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+/?$, no . or .. segments) or exact catch-all (*, /*, /**); globs, wildcards, negations, and unanchored patterns are rejected fail-closed"
        ] as $pattern_errors
      | [
          $rules[] as $r
          | $r.owners[]
          | select(contains("/"))
          | "CODEOWNERS rule '\''\($r.pattern)'\'' (line \($r.line)) uses @org/team handle \(.) — FAIL on personal repository (owner.type == \"User\"; GitHub team CODEOWNERS only function on Organization-owned repositories)"
        ] as $global_team_errors
      | [
          $req_paths[] as $req
          | [$rules[] | select(covers_req(.pattern; $req))] as $covering
          | if ($covering | length) == 0 then
              {
                path: $req,
                owners: [],
                errors: ["CODEOWNERS missing required path \($req) (no covering canonical rule found)"]
              }
            else
              ($covering[-1]) as $eff
              | [$rules[] | select(.idx > $eff.idx and overlaps_req(.pattern; $req))] as $later_overlaps
              | {
                  path: $req,
                  owners: (
                    (($eff.owners | map(select(startswith("@") and (contains("/") | not))))
                     + [ $later_overlaps[] | .owners[] | select(startswith("@") and (contains("/") | not)) ])
                    | unique
                  ),
                  errors: (
                    validate_owners($eff; $req; "effective"; $eligible)
                    + [ $later_overlaps[] as $ov | validate_owners($ov; $req; "later overlapping"; $eligible)[] ]
                  )
                }
            end
        ] as $path_results
      | ([ $path_results[] | .owners[] ] | unique) as $user_owners
      | {
          errors: (($pattern_errors + $global_team_errors + [ $path_results[] | .errors[] ]) | unique),
          user_owners: $user_owners
        }
    ')

    CO_ERRORS=$(printf '%s\n' "$CO_RESULT" | jq -r '.errors[]')
    if [ -n "$CO_ERRORS" ]; then
      while IFS= read -r LINE; do
        echo "FAIL [branch=${BRANCH} mode=mode2]: ${LINE}" >&2
      done <<< "$CO_ERRORS"
      exit 1
    fi

    echo "  ${BRANCH}: .github/CODEOWNERS verified (6/6 required paths covered via canonical anchored patterns, 0 GitHub /codeowners/errors, last-match-wins override protection & >= 2 eligible individual owners; team handles rejected on User-owned repo; individual_owners=$(printf '%s\n' "$CO_RESULT" | jq -c '.user_owners'))"
  done
}

if [ "$REQUIRED_MODE" = "mode2" ]; then
  load_mode2_eligible_collaborators
fi

echo "=== 1. Checking /branches/{branch} protected flag (mode=${REQUIRED_MODE}) ==="
for BRANCH in "${BRANCHES[@]}"; do
  ENC="${BRANCH//\//%2F}"
  PROT=$(api_get "/repos/${OWNER_REPO}/branches/${ENC}" | jq -r '.protected')
  echo "  ${BRANCH}: protected=${PROT}"
  if [ "$PROT" != "true" ]; then
    echo "FAIL [branch=${BRANCH}]: setting 'protected' expected 'true', got '${PROT}'" >&2
    exit 1
  fi
done

echo "=== 2. Checking /rulesets & full /rulesets/{id} (mode=${REQUIRED_MODE}) ==="
RULESET_IDS=$(api_get "/repos/${OWNER_REPO}/rulesets" | jq -r '.[] | select(.target == "branch") | .id')
if [ -z "$RULESET_IDS" ]; then
  echo "FAIL [branches=main,fix/core-reliability-remediation]: setting 'rulesets' expected >= 1 active branch ruleset, got none" >&2
  exit 1
fi

RULESET_ID=""
DIAGNOSTICS=""
for ID in $RULESET_IDS; do
  RS=$(api_get "/repos/${OWNER_REPO}/rulesets/${ID}")
  echo "$RS" | jq '{
    id,
    name,
    enforcement,
    bypass_actors,
    include: .conditions.ref_name.include,
    exclude: (.conditions.ref_name.exclude // []),
    rule_types: [.rules[].type]
  }'

  MISMATCHES=$(echo "$RS" | jq -r \
    --arg mode "$REQUIRED_MODE" \
    --argjson expected "$EXPECTED_CHECKS" \
    --argjson eligible_count "$ELIGIBLE_COUNT" '
    (.rules // []) as $rules
    | ($rules | map(select(.type == "pull_request")) | .[0]) as $pr
    | ($rules | map(select(.type == "required_status_checks")) | .[0]) as $rsc
    | [
        (if .enforcement != "active" then "enforcement=\(.enforcement | tojson) (expected \"active\")" else empty end),
        (if (.bypass_actors | type != "array" or length != 0) then "bypass_actors=\(.bypass_actors | tojson) (expected [])" else empty end),
        (if (((.conditions.ref_name.include // []) | (index("refs/heads/main") != null or index("~DEFAULT_BRANCH") != null)) | not) then "conditions.ref_name.include missing main/~DEFAULT_BRANCH (got \((.conditions.ref_name.include // []) | tojson))" else empty end),
        (if (((.conditions.ref_name.include // []) | index("refs/heads/fix/core-reliability-remediation") != null) | not) then "conditions.ref_name.include missing fix/core-reliability-remediation (got \((.conditions.ref_name.include // []) | tojson))" else empty end),
        (if ((.conditions.ref_name.exclude // []) != []) then "conditions.ref_name.exclude=\((.conditions.ref_name.exclude // []) | tojson) (expected [])" else empty end),
        (if ([$rules[].type] | index("deletion") == null) then "rules missing deletion" else empty end),
        (if ([$rules[].type] | index("non_fast_forward") == null) then "rules missing non_fast_forward" else empty end),
        (if $pr == null then "rules missing pull_request" else
          (if $pr.parameters.required_review_thread_resolution != true then "pull_request.required_review_thread_resolution=\($pr.parameters.required_review_thread_resolution | tojson) (expected true)" else empty end),
          (if $mode == "mode1" then
            (if $pr.parameters.required_approving_review_count != 0 then "pull_request.required_approving_review_count=\($pr.parameters.required_approving_review_count | tojson) (expected 0 for mode1)" else empty end),
            (if $pr.parameters.require_code_owner_review != false then "pull_request.require_code_owner_review=\($pr.parameters.require_code_owner_review | tojson) (expected false for mode1)" else empty end),
            (if $pr.parameters.dismiss_stale_reviews_on_push != false then "pull_request.dismiss_stale_reviews_on_push=\($pr.parameters.dismiss_stale_reviews_on_push | tojson) (expected false for mode1)" else empty end),
            (if $pr.parameters.require_last_push_approval != false then "pull_request.require_last_push_approval=\($pr.parameters.require_last_push_approval | tojson) (expected false for mode1)" else empty end)
          else
            (if (($pr.parameters.required_approving_review_count // -1) < 1) then "pull_request.required_approving_review_count=\($pr.parameters.required_approving_review_count | tojson) (expected >= 1 for mode2)" else empty end),
            (if (($pr.parameters.required_approving_review_count // -1) >= $eligible_count) then "pull_request.required_approving_review_count=\($pr.parameters.required_approving_review_count | tojson) >= eligible_human_collaborators=\($eligible_count) — would deadlock every PR because the PR author cannot self-approve (expected 1..\($eligible_count - 1) for mode2)" else empty end),
            (if ($eligible_count <= 2 and (($pr.parameters.require_last_push_approval // false) == true)) then "pull_request.require_last_push_approval=true with eligible_human_collaborators=\($eligible_count) <= 2 — would deadlock PRs when the non-author maintainer pushes because the PR author cannot self-approve and the last pusher cannot approve their own push (expected false when eligible <= 2)" else empty end),
            (if $pr.parameters.require_code_owner_review != true then "pull_request.require_code_owner_review=\($pr.parameters.require_code_owner_review | tojson) (expected true for mode2)" else empty end),
            (if $pr.parameters.dismiss_stale_reviews_on_push != true then "pull_request.dismiss_stale_reviews_on_push=\($pr.parameters.dismiss_stale_reviews_on_push | tojson) (expected true for mode2)" else empty end)
          end)
        end),
        (if $rsc == null then "rules missing required_status_checks" else
          (if $rsc.parameters.strict_required_status_checks_policy != true then "required_status_checks.strict_required_status_checks_policy=\($rsc.parameters.strict_required_status_checks_policy | tojson) (expected true)" else empty end),
          (if (((($rsc.parameters.required_status_checks // []) | length == ($expected | length)) and all(($rsc.parameters.required_status_checks // [])[]; .integration_id == 15368)) | not) then "required_status_checks.integration_id mismatch (expected all 9 checks pinned to 15368)" else empty end),
          (if ([($rsc.parameters.required_status_checks // [])[].context] | sort) != $expected then "required_status_checks.contexts=\(([($rsc.parameters.required_status_checks // [])[].context] | sort) | tojson) (expected \($expected | tojson))" else empty end)
        end)
      ] | .[]
  ')

  if [ -z "$MISMATCHES" ]; then
    RULESET_ID="$ID"
    break
  else
    DIAGNOSTICS="${DIAGNOSTICS}  ruleset_id=${ID}:\n$(echo "$MISMATCHES" | sed 's/^/    - /')\n"
  fi
done

if [ -z "$RULESET_ID" ]; then
  echo "FAIL [branches=main,fix/core-reliability-remediation mode=${REQUIRED_MODE}]: no branch ruleset satisfied all required settings:" >&2
  printf "%b" "$DIAGNOSTICS" >&2
  exit 1
fi
echo "  Validated matching RULESET_ID=${RULESET_ID}"

echo "=== 3. Checking effective /rules/branches/{branch} pinned to ruleset_id=${RULESET_ID}, complete effective PR policy & overlapping Classic branch protection (mode=${REQUIRED_MODE}) ==="
for BRANCH in "${BRANCHES[@]}"; do
  ENC="${BRANCH//\//%2F}"
  RULES=$(api_get "/repos/${OWNER_REPO}/rules/branches/${ENC}")
  echo "  ${BRANCH}: pinned=$(echo "$RULES" | jq -c --argjson rid "$RULESET_ID" '[.[] | select(.ruleset_id == $rid) | .type]') all_pr_rulesets=$(echo "$RULES" | jq -c '[.[] | select(.type == "pull_request") | .ruleset_id]')"

  BRANCH_MISMATCHES=$(echo "$RULES" | jq -r \
    --argjson rid "$RULESET_ID" \
    --arg mode "$REQUIRED_MODE" \
    --argjson expected "$EXPECTED_CHECKS" \
    --argjson eligible_count "$ELIGIBLE_COUNT" '
    [.[] | select(.ruleset_id == $rid)] as $pinned
    | ($pinned | map(select(.type == "pull_request")) | .[0]) as $pr
    | ($pinned | map(select(.type == "required_status_checks")) | .[0]) as $rsc
    | [
        (if (any($pinned[]; .type == "deletion") | not) then "deletion rule missing for ruleset_id=\($rid)" else empty end),
        (if (any($pinned[]; .type == "non_fast_forward") | not) then "non_fast_forward rule missing for ruleset_id=\($rid)" else empty end),
        (if $pr == null then "pull_request rule missing for ruleset_id=\($rid)" else
          (if $pr.parameters.required_review_thread_resolution != true then "pull_request.required_review_thread_resolution=\($pr.parameters.required_review_thread_resolution | tojson) (expected true)" else empty end),
          (if $mode == "mode1" then
            (if $pr.parameters.required_approving_review_count != 0 then "pull_request.required_approving_review_count=\($pr.parameters.required_approving_review_count | tojson) (expected 0 for mode1)" else empty end),
            (if $pr.parameters.require_code_owner_review != false then "pull_request.require_code_owner_review=\($pr.parameters.require_code_owner_review | tojson) (expected false for mode1)" else empty end),
            (if $pr.parameters.dismiss_stale_reviews_on_push != false then "pull_request.dismiss_stale_reviews_on_push=\($pr.parameters.dismiss_stale_reviews_on_push | tojson) (expected false for mode1)" else empty end),
            (if $pr.parameters.require_last_push_approval != false then "pull_request.require_last_push_approval=\($pr.parameters.require_last_push_approval | tojson) (expected false for mode1)" else empty end)
          else
            (if (($pr.parameters.required_approving_review_count // -1) < 1) then "pull_request.required_approving_review_count=\($pr.parameters.required_approving_review_count | tojson) (expected >= 1 for mode2)" else empty end),
            (if (($pr.parameters.required_approving_review_count // -1) >= $eligible_count) then "pull_request.required_approving_review_count=\($pr.parameters.required_approving_review_count | tojson) >= eligible_human_collaborators=\($eligible_count) — would deadlock every PR because the PR author cannot self-approve (expected 1..\($eligible_count - 1) for mode2)" else empty end),
            (if ($eligible_count <= 2 and (($pr.parameters.require_last_push_approval // false) == true)) then "pull_request.require_last_push_approval=true with eligible_human_collaborators=\($eligible_count) <= 2 — would deadlock PRs when the non-author maintainer pushes because the PR author cannot self-approve and the last pusher cannot approve their own push (expected false when eligible <= 2)" else empty end),
            (if $pr.parameters.require_code_owner_review != true then "pull_request.require_code_owner_review=\($pr.parameters.require_code_owner_review | tojson) (expected true for mode2)" else empty end),
            (if $pr.parameters.dismiss_stale_reviews_on_push != true then "pull_request.dismiss_stale_reviews_on_push=\($pr.parameters.dismiss_stale_reviews_on_push | tojson) (expected true for mode2)" else empty end)
          end)
        end),
        (if $rsc == null then "required_status_checks rule missing for ruleset_id=\($rid)" else
          (if $rsc.parameters.strict_required_status_checks_policy != true then "required_status_checks.strict_required_status_checks_policy=\($rsc.parameters.strict_required_status_checks_policy | tojson) (expected true)" else empty end),
          (if (((($rsc.parameters.required_status_checks // []) | length == ($expected | length)) and all(($rsc.parameters.required_status_checks // [])[]; .integration_id == 15368)) | not) then "required_status_checks.integration_id mismatch (expected all 9 checks pinned to 15368)" else empty end),
          (if ([($rsc.parameters.required_status_checks // [])[].context] | sort) != $expected then "required_status_checks.contexts=\(([($rsc.parameters.required_status_checks // [])[].context] | sort) | tojson) (expected \($expected | tojson))" else empty end)
        end)
      ] | .[]
  ')

  if [ -n "$BRANCH_MISMATCHES" ]; then
    while IFS= read -r LINE; do
      echo "FAIL [branch=${BRANCH} ruleset_id=${RULESET_ID} mode=${REQUIRED_MODE}]: ${LINE}" >&2
    done <<< "$BRANCH_MISMATCHES"
    exit 1
  fi

  if [ "$REQUIRED_MODE" = "mode1" ]; then
    EFFECTIVE_PR_MISMATCHES=$(echo "$RULES" | jq -r '
      [.[] | select(.type == "pull_request")]
      | .[]
      | (.ruleset_id // "unknown") as $off_rid
      | (.parameters // {}) as $p
      | [
          (if (($p.required_approving_review_count // 0) > 0) then "ruleset_id=\($off_rid) pull_request.required_approving_review_count=\($p.required_approving_review_count | tojson) (expected 0 across all effective rulesets in mode1)" else empty end),
          (if ($p.require_code_owner_review == true) then "ruleset_id=\($off_rid) pull_request.require_code_owner_review=true (expected false across all effective rulesets in mode1)" else empty end),
          (if ($p.require_last_push_approval == true) then "ruleset_id=\($off_rid) pull_request.require_last_push_approval=true (expected false across all effective rulesets in mode1)" else empty end)
        ]
      | .[]
    ')

    if [ -n "$EFFECTIVE_PR_MISMATCHES" ]; then
      while IFS= read -r LINE; do
        echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE} effective_pull_request_policy]: ${LINE}" >&2
      done <<< "$EFFECTIVE_PR_MISMATCHES"
      exit 1
    fi
  elif [ "$REQUIRED_MODE" = "mode2" ]; then
    EFFECTIVE_PR_MISMATCHES=$(echo "$RULES" | jq -r \
      --argjson eligible_count "$ELIGIBLE_COUNT" '
      [.[] | select(.type == "pull_request")]
      | .[]
      | (.ruleset_id // "unknown") as $off_rid
      | (.parameters // {}) as $p
      | [
          (if (($p.required_approving_review_count // 0) >= $eligible_count) then "ruleset_id=\($off_rid) pull_request.required_approving_review_count=\($p.required_approving_review_count | tojson) >= eligible_human_collaborators=\($eligible_count) — overlapping ruleset would deadlock every PR because the PR author cannot self-approve (expected < \($eligible_count) across all effective rulesets in mode2)" else empty end),
          (if ($eligible_count <= 2 and (($p.require_last_push_approval // false) == true)) then "ruleset_id=\($off_rid) pull_request.require_last_push_approval=true with eligible_human_collaborators=\($eligible_count) <= 2 — overlapping ruleset would deadlock PRs when the non-author maintainer pushes (expected false when eligible <= 2)" else empty end)
        ]
      | .[]
    ')

    if [ -n "$EFFECTIVE_PR_MISMATCHES" ]; then
      while IFS= read -r LINE; do
        echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE} effective_pull_request_policy]: ${LINE}" >&2
      done <<< "$EFFECTIVE_PR_MISMATCHES"
      exit 1
    fi
  fi

  # Audit overlapping Classic Branch Protection on this branch (F-006) so a retained
  # Classic rule (e.g., during drift or migration from Classic to Rulesets) cannot
  # silently reintroduce a Mode 1 sole-maintainer or Mode 2 anti-deadlock failure.
  # Fail closed on ANY read error (401/403/429/5xx/network/unexpected-404); ONLY
  # HTTP 404 with exact JSON message "Branch not protected" confirms Classic absence.
  if ! api_get_with_status "/repos/${OWNER_REPO}/branches/${ENC}/protection"; then
    echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE} classic_branch_protection]: ERROR: failed to read Classic branch protection for ${BRANCH} (http_status=${LAST_HTTP_STATUS:-none}; detail=${LAST_HTTP_ERR:-transport or parse error})" >&2
    exit 1
  fi

  if [ "$LAST_HTTP_STATUS" = "404" ]; then
    CLASSIC_404_MSG=$(printf '%s' "$LAST_HTTP_BODY" | jq -r 'if type == "object" and (.message | type) == "string" then .message else "" end' 2>/dev/null || true)
    if [ "$CLASSIC_404_MSG" = "Branch not protected" ]; then
      echo "  ${BRANCH}: classic_branch_protection=absent (HTTP 404: Branch not protected)"
    else
      echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE} classic_branch_protection]: ERROR: failed to read Classic branch protection for ${BRANCH} — unexpected HTTP 404 response (message=${CLASSIC_404_MSG:-<unparseable>}; expected exact 'Branch not protected')" >&2
      exit 1
    fi
  elif [ "$LAST_HTTP_STATUS" = "200" ]; then
    if ! printf '%s' "$LAST_HTTP_BODY" | jq -e 'type == "object"' >/dev/null 2>&1; then
      echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE} classic_branch_protection]: ERROR: failed to parse HTTP 200 Classic branch protection JSON for ${BRANCH}" >&2
      exit 1
    fi

    echo "  ${BRANCH}: classic_branch_protection=present (HTTP 200; auditing overlapping review policy)"
    if [ "$REQUIRED_MODE" = "mode1" ]; then
      CLASSIC_PR_MISMATCHES=$(printf '%s' "$LAST_HTTP_BODY" | jq -r '
        if .required_pull_request_reviews == null then
          empty
        else
          .required_pull_request_reviews as $r
          | [
              (if (($r.required_approving_review_count // 0) > 0) then "classic required_pull_request_reviews.required_approving_review_count=\($r.required_approving_review_count | tojson) (expected 0 across overlapping Classic protection in mode1)" else empty end),
              (if ($r.require_code_owner_reviews == true) then "classic required_pull_request_reviews.require_code_owner_reviews=true (expected false across overlapping Classic protection in mode1)" else empty end),
              (if ($r.require_last_push_approval == true) then "classic required_pull_request_reviews.require_last_push_approval=true (expected false across overlapping Classic protection in mode1)" else empty end)
            ]
          | .[]
        end
      ')
    else
      CLASSIC_PR_MISMATCHES=$(printf '%s' "$LAST_HTTP_BODY" | jq -r \
        --argjson eligible_count "$ELIGIBLE_COUNT" '
        if .required_pull_request_reviews == null then
          empty
        else
          .required_pull_request_reviews as $r
          | [
              (if (($r.required_approving_review_count // 0) > ($eligible_count - 1)) then "classic required_pull_request_reviews.required_approving_review_count=\($r.required_approving_review_count | tojson) > eligible_human_collaborators-1=\($eligible_count - 1) — overlapping Classic protection would deadlock every PR because the PR author cannot self-approve (expected <= \($eligible_count - 1) in mode2)" else empty end),
              (if ($eligible_count <= 2 and (($r.require_last_push_approval // false) == true)) then "classic required_pull_request_reviews.require_last_push_approval=true with eligible_human_collaborators=\($eligible_count) <= 2 — overlapping Classic protection would deadlock PRs when the non-author maintainer pushes (expected false when eligible <= 2)" else empty end)
            ]
          | .[]
        end
      ')
    fi

    if [ -n "$CLASSIC_PR_MISMATCHES" ]; then
      while IFS= read -r LINE; do
        echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE} overlapping_classic_pull_request_policy]: ${LINE}" >&2
      done <<< "$CLASSIC_PR_MISMATCHES"
      exit 1
    fi
  else
    CLASSIC_ERR_MSG=$(printf '%s' "$LAST_HTTP_BODY" | jq -r 'if type == "object" and (.message | type) == "string" then .message else "" end' 2>/dev/null || true)
    echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE} classic_branch_protection]: ERROR: failed to read Classic branch protection for ${BRANCH} (http_status=${LAST_HTTP_STATUS}; message=${CLASSIC_ERR_MSG:-${LAST_HTTP_ERR:-unknown error}})" >&2
    exit 1
  fi
done

if [ "$REQUIRED_MODE" = "mode2" ]; then
  verify_mode2_codeowners
fi

echo "PASS: Repository Ruleset id=${RULESET_ID} verified active (${REQUIRED_MODE}) on main and fix/core-reliability-remediation (bypass_actors=[], exclude=[], 9/9 checks pinned to integration_id=15368; effective Rulesets PR policy, overlapping Classic branch protection anti-deadlock & mode2 CODEOWNERS 6/6 native/canonical/individual-owner verification passed)."
```

### 7.2 Verification Script (Option B — Classic Branch Protection)

> **Note:** If you activated **Option A (Rulesets only)**, `GET /branches/{branch}/protection` returns `404 Branch not protected` by design; use §7.1 instead (which symmetrically confirms Classic protection is absent via exact HTTP `404` `"Branch not protected"`, fails closed on read errors, or audits any overlapping HTTP `200` Classic protection). Use §7.2 only if you applied Option B (§5). Like §7.1, this script requires an explicit mode argument (`mode1` or `mode2`), audits BOTH `/branches/{branch}/protection` AND all effective Rulesets `pull_request` rules returned by `/rules/branches/{branch}` (`F-006` — preventing overlapping rulesets from silently introducing a Mode 1 solo-maintainer deadlock, Mode 2 `required_approving_review_count >= ELIGIBLE_COUNT` deadlock, or `require_last_push_approval == true` deadlock when `ELIGIBLE_COUNT <= 2`), and in **`mode2`** enforces `>= 2` review-eligible human collaborators plus full `.github/CODEOWNERS` verification (GitHub native `/codeowners/errors`, canonical anchored patterns, `@org/team` rejection on `owner.type == "User"`, and last-match-wins across all **6** required paths).

```bash
#!/usr/bin/env bash
set -euo pipefail

REQUIRED_MODE="${1:?Usage: $0 <mode1|mode2>}"
case "$REQUIRED_MODE" in
  mode1|mode2) ;;
  *)
    echo "FAIL: invalid mode '${REQUIRED_MODE}'. Expected strictly 'mode1' or 'mode2'. Usage: $0 <mode1|mode2>" >&2
    exit 2
    ;;
esac

OWNER_REPO="zcking2026-cpu/opc-os"
BRANCHES=("main" "fix/core-reliability-remediation")
EXPECTED_CHECKS='[
  "console",
  "docker-sandbox",
  "e2e",
  "migrations",
  "pg-integration (core-governance-and-batch5)",
  "pg-integration (m1-to-m7-suites)",
  "typecheck",
  "ui-e2e",
  "unit"
]'
REQUIRED_CODEOWNERS_PATHS='[
  "/.github/CODEOWNERS",
  "/.github/workflows/",
  "/migrations/",
  "/docs/migrations/0011_rls_candidate/",
  "/docs/governance/",
  "/packages/kernel/"
]'

ELIGIBLE_COLLABS_JSON="[]"
ELIGIBLE_COUNT=0

api_get() {
  local path="$1"
  if command -v gh >/dev/null 2>&1; then
    gh api -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" "$path"
  else
    : "${GITHUB_ADMIN_TOKEN:?Set GITHUB_ADMIN_TOKEN or install gh CLI}"
    curl -fsSL \
      -H "Accept: application/vnd.github+json" \
      -H "Authorization: Bearer ${GITHUB_ADMIN_TOKEN}" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "https://api.github.com${path}"
  fi
}

decode_base64() {
  if printf 'QQ==' | base64 -d >/dev/null 2>&1; then
    base64 -d
  else
    base64 -D
  fi
}

load_mode2_eligible_collaborators() {
  echo "=== Loading review-eligible human collaborators (mode=mode2) ==="
  local COLLABS_JSON
  COLLABS_JSON=$(api_get "/repos/${OWNER_REPO}/collaborators?affiliation=all&per_page=100")
  ELIGIBLE_COLLABS_JSON=$(echo "$COLLABS_JSON" | jq -c '
    [
      .[]
      | select((.type // "User") == "User")
      | select(
          (.permissions.push == true)
          or ((.role_name // "" | ascii_downcase) as $r | ($r == "write" or $r == "maintain" or $r == "admin"))
        )
      | (.login | ascii_downcase)
    ] | unique
  ')
  ELIGIBLE_COUNT=$(echo "$ELIGIBLE_COLLABS_JSON" | jq 'length')
  echo "  review-eligible human collaborators (${ELIGIBLE_COUNT}): ${ELIGIBLE_COLLABS_JSON}"
  if [ "$ELIGIBLE_COUNT" -lt 2 ]; then
    echo "FAIL [repo=${OWNER_REPO} branches=main,fix/core-reliability-remediation mode=mode2]: found only ${ELIGIBLE_COUNT} review-eligible human collaborator(s) (${ELIGIBLE_COLLABS_JSON}); expected >= 2 with push/write/maintain/admin access to prevent solo-maintainer deadlock" >&2
    exit 1
  fi
}

verify_mode2_codeowners() {
  echo "=== Checking .github/CODEOWNERS native errors, canonical patterns, last-match-wins coverage & individual owner eligibility (mode=mode2) ==="
  # Note: owner.type == "User" (personal repo), so team CODEOWNERS (@org/team) are non-functional and rejected fail-closed.
  # If later transferred to a GitHub Organization, team support may be added only with Org Teams API permission + >= 2 eligible human member checks.
  local BRANCH ENC CO_JSON CO_B64 CO_TEXT CO_API_ERR_JSON CO_API_ERR_COUNT CO_RESULT CO_ERRORS LINE
  for BRANCH in "${BRANCHES[@]}"; do
    ENC="${BRANCH//\//%2F}"
    if ! CO_JSON=$(api_get "/repos/${OWNER_REPO}/contents/.github/CODEOWNERS?ref=${ENC}" 2>/dev/null); then
      echo "FAIL [branch=${BRANCH} mode=mode2]: required '.github/CODEOWNERS' file missing on ref '${BRANCH}' (per §3.3)" >&2
      exit 1
    fi

    CO_B64=$(echo "$CO_JSON" | jq -r 'if .type == "file" and (.content | type == "string") and (.content | length > 0) then .content else "" end')
    if [ -z "$CO_B64" ]; then
      echo "FAIL [branch=${BRANCH} mode=mode2]: '.github/CODEOWNERS' on ref '${BRANCH}' is empty or not a regular file" >&2
      exit 1
    fi

    CO_API_ERR_JSON=$(api_get "/repos/${OWNER_REPO}/codeowners/errors?ref=${ENC}")
    CO_API_ERR_COUNT=$(echo "$CO_API_ERR_JSON" | jq 'if (.errors | type) == "array" then (.errors | length) else -1 end')
    if [ "$CO_API_ERR_COUNT" -ne 0 ]; then
      echo "FAIL [branch=${BRANCH} mode=mode2]: GitHub native /codeowners/errors?ref=${ENC} check failed (count=${CO_API_ERR_COUNT}):" >&2
      echo "$CO_API_ERR_JSON" | jq -r '(.errors // [])[] | (.line // 0 | tostring) as $l | (.column // 0 | tostring) as $c | (.kind // "error") as $k | (.message // .source // "unknown") as $m | "  line \($l) col \($c): [\($k)] \($m)"' >&2
      exit 1
    fi

    CO_TEXT=$(printf '%s' "$CO_B64" | tr -d '\r\n' | decode_base64)

    CO_RESULT=$(printf '%s\n' "$CO_TEXT" | jq -Rs \
      --argjson req_paths "$REQUIRED_CODEOWNERS_PATHS" \
      --argjson eligible "$ELIGIBLE_COLLABS_JSON" '
      def norm_path:
        gsub("^/+"; "") | gsub("/+$"; "");

      def is_catchall($pat):
        ($pat == "*" or $pat == "/*" or $pat == "/**");

      def is_canonical_pattern($pat):
        is_catchall($pat)
        or (
          ($pat | test("^/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+/?$"))
          and (($pat | split("/") | any(. == "." or . == "..")) | not)
        );

      def covers_req($pat; $req):
        if ($pat == "*" or $pat == "/**") then
          true
        elif ($pat == "/*") then
          false
        elif (is_canonical_pattern($pat) | not) then
          false
        else
          ($req | endswith("/")) as $req_is_dir
          | ($pat | endswith("/")) as $pat_is_dir
          | ($req | norm_path) as $req_norm
          | ($pat | norm_path) as $pat_norm
          | if $req_is_dir then
              ($pat_norm == $req_norm)
              or ($req_norm | startswith($pat_norm + "/"))
            else
              (($pat_norm == $req_norm) and ($pat_is_dir | not))
              or ($req_norm | startswith($pat_norm + "/"))
            end
        end;

      def overlaps_req($pat; $req):
        if covers_req($pat; $req) then
          true
        elif is_catchall($pat) then
          true
        elif (is_canonical_pattern($pat) | not) then
          false
        else
          ($req | endswith("/")) as $req_is_dir
          | ($req | norm_path) as $req_norm
          | ($pat | norm_path) as $pat_norm
          | if $req_is_dir then
              ($pat_norm | startswith($req_norm + "/"))
            else
              false
            end
        end;

      def validate_owners($rule; $req; $kind; $eligible):
        ($rule.owners) as $all_owners
        | ($all_owners | map(select(contains("/")))) as $slash_owners
        | ($all_owners | map(select((contains("/") | not) and (startswith("@") | not)))) as $non_at_owners
        | ($all_owners | map(select((contains("/") | not) and startswith("@")))) as $at_user_owners
        | ($at_user_owners | map(.[1:] | ascii_downcase) | map(select(length > 0 and (($eligible | index(.)) != null))) | unique) as $valid_u
        | ($at_user_owners | map(select((.[1:] | ascii_downcase) as $u | ($u | length) == 0 or (($eligible | index($u)) == null)))) as $bad_u
        | [
            (if ($all_owners | length) == 0 then
              "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) has no owners (unassigns ownership)"
            else empty end),
            ($slash_owners[] | "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) uses @org/team handle \(.) — FAIL on personal repository (owner.type == \"User\"; GitHub team CODEOWNERS only function on Organization-owned repositories)"),
            ($non_at_owners[] | "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) uses unsupported non-@username owner \(.) (expected >= 2 distinct review-eligible individual @username handles)"),
            ($bad_u[] | "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) assigns ineligible individual owner \(.) (not a review-eligible human collaborator with push/write/maintain/admin)"),
            (if (($slash_owners | length) == 0) and (($valid_u | length) < 2) then
              "CODEOWNERS \($kind) rule '\''\($rule.pattern)'\'' (line \($rule.line)) matching required path \($req) has only \($valid_u | length) distinct review-eligible individual owner(s) (\($valid_u | tojson)); expected >= 2 distinct review-eligible individual human owners so a sole listed owner cannot deadlock their own PRs"
            else empty end)
          ];

      (
        split("\n")
        | to_entries
        | map({
            line: (.key + 1),
            text: (.value | gsub("\r$"; "") | sub("^[ \t]*#.*$"; "") | sub("[ \t]+#.*$"; "") | gsub("^[ \t]+|[ \t]+$"; ""))
          })
        | map(select(.text | length > 0))
        | to_entries
        | map(
            (.value.text | gsub("[ \t]+"; " ") | split(" ") | map(select(length > 0))) as $toks
            | { idx: .key, line: .value.line, pattern: $toks[0], owners: $toks[1:] }
          )
      ) as $rules
      | [
          $rules[]
          | select(is_canonical_pattern(.pattern) | not)
          | "CODEOWNERS unsupported/non-canonical pattern '\''\(.pattern)'\'' (line \(.line)) — all non-comment patterns MUST be canonical anchored paths (^/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+/?$, no . or .. segments) or exact catch-all (*, /*, /**); globs, wildcards, negations, and unanchored patterns are rejected fail-closed"
        ] as $pattern_errors
      | [
          $rules[] as $r
          | $r.owners[]
          | select(contains("/"))
          | "CODEOWNERS rule '\''\($r.pattern)'\'' (line \($r.line)) uses @org/team handle \(.) — FAIL on personal repository (owner.type == \"User\"; GitHub team CODEOWNERS only function on Organization-owned repositories)"
        ] as $global_team_errors
      | [
          $req_paths[] as $req
          | [$rules[] | select(covers_req(.pattern; $req))] as $covering
          | if ($covering | length) == 0 then
              {
                path: $req,
                owners: [],
                errors: ["CODEOWNERS missing required path \($req) (no covering canonical rule found)"]
              }
            else
              ($covering[-1]) as $eff
              | [$rules[] | select(.idx > $eff.idx and overlaps_req(.pattern; $req))] as $later_overlaps
              | {
                  path: $req,
                  owners: (
                    (($eff.owners | map(select(startswith("@") and (contains("/") | not))))
                     + [ $later_overlaps[] | .owners[] | select(startswith("@") and (contains("/") | not)) ])
                    | unique
                  ),
                  errors: (
                    validate_owners($eff; $req; "effective"; $eligible)
                    + [ $later_overlaps[] as $ov | validate_owners($ov; $req; "later overlapping"; $eligible)[] ]
                  )
                }
            end
        ] as $path_results
      | ([ $path_results[] | .owners[] ] | unique) as $user_owners
      | {
          errors: (($pattern_errors + $global_team_errors + [ $path_results[] | .errors[] ]) | unique),
          user_owners: $user_owners
        }
    ')

    CO_ERRORS=$(printf '%s\n' "$CO_RESULT" | jq -r '.errors[]')
    if [ -n "$CO_ERRORS" ]; then
      while IFS= read -r LINE; do
        echo "FAIL [branch=${BRANCH} mode=mode2]: ${LINE}" >&2
      done <<< "$CO_ERRORS"
      exit 1
    fi

    echo "  ${BRANCH}: .github/CODEOWNERS verified (6/6 required paths covered via canonical anchored patterns, 0 GitHub /codeowners/errors, last-match-wins override protection & >= 2 eligible individual owners; team handles rejected on User-owned repo; individual_owners=$(printf '%s\n' "$CO_RESULT" | jq -c '.user_owners'))"
  done
}

if [ "$REQUIRED_MODE" = "mode2" ]; then
  load_mode2_eligible_collaborators
fi

for BRANCH in "${BRANCHES[@]}"; do
  ENC="${BRANCH//\//%2F}"
  PROT=$(api_get "/repos/${OWNER_REPO}/branches/${ENC}/protection")
  echo "=== Classic Branch Protection: ${BRANCH} (mode=${REQUIRED_MODE}) ==="
  echo "$PROT" | jq '{
    strict: .required_status_checks.strict,
    checks: .required_status_checks.checks,
    approvals: .required_pull_request_reviews.required_approving_review_count,
    dismiss_stale: .required_pull_request_reviews.dismiss_stale_reviews,
    code_owner_reviews: .required_pull_request_reviews.require_code_owner_reviews,
    last_push_approval: .required_pull_request_reviews.require_last_push_approval,
    enforce_admins: .enforce_admins.enabled,
    conversation_resolution: .required_conversation_resolution.enabled,
    force_push: .allow_force_pushes.enabled,
    deletions: .allow_deletions.enabled
  }'

  BRANCH_MISMATCHES=$(echo "$PROT" | jq -r \
    --arg mode "$REQUIRED_MODE" \
    --argjson expected "$EXPECTED_CHECKS" \
    --argjson eligible_count "$ELIGIBLE_COUNT" '
    [
      (if .required_status_checks.strict != true then "required_status_checks.strict=\(.required_status_checks.strict | tojson) (expected true)" else empty end),
      (if ((((.required_status_checks.checks // []) | length == ($expected | length)) and all((.required_status_checks.checks // [])[]; .app_id == 15368)) | not) then "required_status_checks.checks[].app_id mismatch (expected all 9 checks pinned to 15368)" else empty end),
      (if ([(.required_status_checks.checks // [])[].context] | sort) != $expected then "required_status_checks.checks[].context=\(([(.required_status_checks.checks // [])[].context] | sort) | tojson) (expected \($expected | tojson))" else empty end),
      (if .enforce_admins.enabled != true then "enforce_admins.enabled=\(.enforce_admins.enabled | tojson) (expected true)" else empty end),
      (if .required_conversation_resolution.enabled != true then "required_conversation_resolution.enabled=\(.required_conversation_resolution.enabled | tojson) (expected true)" else empty end),
      (if .allow_force_pushes.enabled != false then "allow_force_pushes.enabled=\(.allow_force_pushes.enabled | tojson) (expected false)" else empty end),
      (if .allow_deletions.enabled != false then "allow_deletions.enabled=\(.allow_deletions.enabled | tojson) (expected false)" else empty end),
      (if .required_pull_request_reviews == null then "required_pull_request_reviews=null (expected object)" else
        (if $mode == "mode1" then
          (if .required_pull_request_reviews.required_approving_review_count != 0 then "required_pull_request_reviews.required_approving_review_count=\(.required_pull_request_reviews.required_approving_review_count | tojson) (expected 0 for mode1)" else empty end),
          (if .required_pull_request_reviews.require_code_owner_reviews != false then "required_pull_request_reviews.require_code_owner_reviews=\(.required_pull_request_reviews.require_code_owner_reviews | tojson) (expected false for mode1)" else empty end),
          (if .required_pull_request_reviews.dismiss_stale_reviews != false then "required_pull_request_reviews.dismiss_stale_reviews=\(.required_pull_request_reviews.dismiss_stale_reviews | tojson) (expected false for mode1)" else empty end),
          (if (.required_pull_request_reviews.require_last_push_approval // false) != false then "required_pull_request_reviews.require_last_push_approval=\(.required_pull_request_reviews.require_last_push_approval | tojson) (expected false for mode1)" else empty end)
        else
          (if ((.required_pull_request_reviews.required_approving_review_count // -1) < 1) then "required_pull_request_reviews.required_approving_review_count=\(.required_pull_request_reviews.required_approving_review_count | tojson) (expected >= 1 for mode2)" else empty end),
          (if ((.required_pull_request_reviews.required_approving_review_count // -1) >= $eligible_count) then "required_pull_request_reviews.required_approving_review_count=\(.required_pull_request_reviews.required_approving_review_count | tojson) >= eligible_human_collaborators=\($eligible_count) — would deadlock every PR because the PR author cannot self-approve (expected 1..\($eligible_count - 1) for mode2)" else empty end),
          (if ($eligible_count <= 2 and ((.required_pull_request_reviews.require_last_push_approval // false) == true)) then "required_pull_request_reviews.require_last_push_approval=true with eligible_human_collaborators=\($eligible_count) <= 2 — would deadlock PRs when the non-author maintainer pushes (expected false when eligible <= 2)" else empty end),
          (if .required_pull_request_reviews.require_code_owner_reviews != true then "required_pull_request_reviews.require_code_owner_reviews=\(.required_pull_request_reviews.require_code_owner_reviews | tojson) (expected true for mode2)" else empty end),
          (if .required_pull_request_reviews.dismiss_stale_reviews != true then "required_pull_request_reviews.dismiss_stale_reviews=\(.required_pull_request_reviews.dismiss_stale_reviews | tojson) (expected true for mode2)" else empty end)
        end)
      end)
    ] | .[]
  ')

  if [ -n "$BRANCH_MISMATCHES" ]; then
    while IFS= read -r LINE; do
      echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE}]: ${LINE}" >&2
    done <<< "$BRANCH_MISMATCHES"
    exit 1
  fi

  # Audit ALL effective Repository Rulesets pull_request rules on this branch (F-006)
  # so an overlapping ruleset cannot silently reintroduce a Mode 1 or Mode 2 deadlock.
  RULES=$(api_get "/repos/${OWNER_REPO}/rules/branches/${ENC}")
  if [ "$REQUIRED_MODE" = "mode1" ]; then
    EFFECTIVE_PR_MISMATCHES=$(echo "$RULES" | jq -r '
      [.[] | select(.type == "pull_request")]
      | .[]
      | (.ruleset_id // "unknown") as $off_rid
      | (.parameters // {}) as $p
      | [
          (if (($p.required_approving_review_count // 0) > 0) then "overlapping ruleset_id=\($off_rid) pull_request.required_approving_review_count=\($p.required_approving_review_count | tojson) (expected 0 across all effective rulesets in mode1)" else empty end),
          (if ($p.require_code_owner_review == true) then "overlapping ruleset_id=\($off_rid) pull_request.require_code_owner_review=true (expected false across all effective rulesets in mode1)" else empty end),
          (if ($p.require_last_push_approval == true) then "overlapping ruleset_id=\($off_rid) pull_request.require_last_push_approval=true (expected false across all effective rulesets in mode1)" else empty end)
        ]
      | .[]
    ')
  else
    EFFECTIVE_PR_MISMATCHES=$(echo "$RULES" | jq -r \
      --argjson eligible_count "$ELIGIBLE_COUNT" '
      [.[] | select(.type == "pull_request")]
      | .[]
      | (.ruleset_id // "unknown") as $off_rid
      | (.parameters // {}) as $p
      | [
          (if (($p.required_approving_review_count // 0) >= $eligible_count) then "overlapping ruleset_id=\($off_rid) pull_request.required_approving_review_count=\($p.required_approving_review_count | tojson) >= eligible_human_collaborators=\($eligible_count) — overlapping ruleset would deadlock every PR because the PR author cannot self-approve (expected < \($eligible_count) across all effective rulesets in mode2)" else empty end),
          (if ($eligible_count <= 2 and (($p.require_last_push_approval // false) == true)) then "overlapping ruleset_id=\($off_rid) pull_request.require_last_push_approval=true with eligible_human_collaborators=\($eligible_count) <= 2 — overlapping ruleset would deadlock PRs when the non-author maintainer pushes (expected false when eligible <= 2)" else empty end)
        ]
      | .[]
    ')
  fi

  if [ -n "$EFFECTIVE_PR_MISMATCHES" ]; then
    while IFS= read -r LINE; do
      echo "FAIL [branch=${BRANCH} mode=${REQUIRED_MODE} overlapping_ruleset_pull_request_policy]: ${LINE}" >&2
    done <<< "$EFFECTIVE_PR_MISMATCHES"
    exit 1
  fi
done

if [ "$REQUIRED_MODE" = "mode2" ]; then
  verify_mode2_codeowners
fi

echo "PASS: Classic Branch Protection verified active (${REQUIRED_MODE}) on main and fix/core-reliability-remediation (enforce_admins=true, 9/9 checks pinned to app_id=15368; overlapping Rulesets pull_request & last-push-approval anti-deadlock + mode2 CODEOWNERS 6/6 native/canonical/individual-owner checks passed)."
```

### 7.3 Post-Activation Sign-Off Checklist (For Repository Admin `zcking2026-cpu`)

- [ ] **Step 1 (Matching Complete Green Revision Landing — NEVER `ci.yml` Alone):** Landed a **matching complete green revision** from `feat/v4-realignment-stage0-m0` (verified `HTTP 404 Not Found` for `.github/workflows/ci.yml` on both `main` `32154624` and `fix/core-reliability-remediation` `5b2df12f` as of `2026-12-11T13:21:24Z`) onto **both** `main` and `fix/core-reliability-remediation` while branch protection was not yet enforcing the 9 checks — specifically the remote-verified **`ea4f41c+` (latest green `feat/v4-realignment-stage0-m0`, Push Run `#48815056521` 9/9 PASS or newer green HEAD)** complete revision containing `.github/workflows/ci.yml` (`core-governance-and-batch5` = 21 files / `61/61` integration files in CI), **all** invoked `package.json` scripts (`test:migrations`, `test:sandbox`, `test:e2e`, `test:browser`, `verify:console`, `typecheck:console`), `scripts/verify-migrations.mjs`, `scripts/verify-console.mjs`, fixtures, and all required integration/unit/browser test files (NEVER landing `.github/workflows/ci.yml` alone).
- [ ] **Step 2 (Base-Branch PR Check Verification):** Opened and verified real PRs targeting **both** `main` and `fix/core-reliability-remediation`, confirming GitHub Actions (`app_id: 15368`) emitted all **9/9** exact check-run contexts cleanly against each base (record verified runs: `main` PR `#___` / Run `#___`; `fix/core-reliability-remediation` PR `#___` / Run `#___`).
- [ ] **Step 3 (Mode 1 Activation):** Applied Option A (§4.1 Rulesets) or Option B (§5.1 Classic) with **Mode 1** settings only after Steps 1–2 passed.
- [ ] Executed automated effective-rule readback via `verify-rulesets.sh mode1` (§7.1, or `verify-classic.sh mode1` §7.2 for Option B) and observed `PASS` with exit code `0` covering **both** `main` and `fix/core-reliability-remediation` (including complete effective `pull_request` policy verification across all active rulesets and overlapping Classic branch protection verification in §7.1).
- [ ] Revoked any temporary `GITHUB_ADMIN_TOKEN` created for setup.
- [ ] Verified direct-push rejection using a controlled **non-no-op commit** (fast-forwardable onto current `origin/main` HEAD; never left on `main`) and confirmed GitHub returns an **explicit ruleset/branch-protection denial message** even as admin (never accepting a bare no-op `Everything up-to-date` or stale-ref/non-fast-forward rejection as proof).
- [ ] Verified a **normal PR merge** (e.g., the PR updating the §1 Status Banner in `.github/BRANCH_PROTECTION.md` with the Ruleset ID, verified base-branch PR check runs, and activation date) succeeds cleanly under Mode 1 after 9/9 CI passes, proving **zero solo-admin deadlock**.
- [ ] Scheduled Mode 2 upgrade (§3.3 + `.github/CODEOWNERS` + §4.2 + §7.1 `mode2` / §7.2 `mode2`, including automated `.github/CODEOWNERS` coverage & collaborator review-eligibility verification) immediately upon onboarding a second human reviewer.
