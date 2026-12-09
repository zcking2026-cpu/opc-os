# GitHub Branch Protection & Repository Rulesets Specification & Verification Report

> **LIVE ENFORCEMENT STATUS: `NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**
>
> - **Last Verified (Live GitHub API):** `2026-12-09` (`2026-12-09T10:16:59Z`)
> - **Repository:** `zcking2026-cpu/opc-os` (public personal repository, `default_branch: "main"`, public `owner.login: "zcking2026-cpu"`, `owner.type: "User"`; sole collaborator `zcking2026-cpu` with `role_name: "admin"` verified via authenticated `github` MCP `list_repository_collaborators`, while unauthenticated public REST `GET /collaborators` returns `401 Requires authentication`)
> - **Remote Protection State:** All 4 remote branches (`main`, `fix/core-reliability-remediation`, `feat/v4-realignment-stage0-m0`, `feat/magpie-codex-models`) report `protected: false` (verified via `GET /branches` and authenticated `github` MCP `list_branches`); Repository Rulesets are empty (`200 []`); effective branch rules (`/rules/branches/{branch}`) return `200 []` across all 4 remote branches.
> - **Blocker / Why Not Applied Automatically:** `gh` CLI is not installed on the local workstation, unauthenticated `GET /repos/zcking2026-cpu/opc-os/branches/{branch}/protection` returns `401 Unauthorized`, and the connected `github` MCP server (`zcking2026-cpu`) does not expose branch-protection or ruleset write tools.
> - **Required Admin Action:** Repository administrator `zcking2026-cpu` **must** apply **Option A (Repository Rulesets — Recommended, §4)** or **Option B (Classic Branch Protection, §5)** directly via GitHub Web UI or authenticated `gh api` / `curl` with an admin token, then run the post-activation verification suite in **§7** and update this status banner in a follow-up PR.

---

## 1. Live Remote Verification Ground Truth (`2026-12-09`)

### 1.1 Remote Branch Protection Inventory

Verified via `GET /repos/zcking2026-cpu/opc-os/branches` and branch rules endpoints on `2026-12-09`:

| Branch | Verified Head SHA | Target Protection Scope | `protected` Flag | Effective Rules (`/rules/branches/{branch}`) | Current Enforcement Status |
|---|---|---|---|---|---|
| `main` | `32154624cd5dbcd2e46e16e4e9cda9b42fab571c` | **Required** | `false` | `200 []` | `NOT_ACTIVE` |
| `fix/core-reliability-remediation` | `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8` | **Required** | `false` | `200 []` | `NOT_ACTIVE` |
| `feat/v4-realignment-stage0-m0` | `ce8aee2806364df3a26457f7282701e06b8b9d23` | Optional (during M0 freeze) | `false` | `200 []` | `NOT_ACTIVE` |
| `feat/magpie-codex-models` | `70fb634e8e4b594daa106370cbae84fce39f54c3` | Feature branch (unprotected) | `false` | `200 []` | Unprotected (by design) |

### 1.2 Exact GitHub REST API & Authenticated MCP Observations (`2026-12-09T10:16:59Z`)

| API / MCP Endpoint | Observed Status & Response | Implication |
|---|---|---|
| `GET /repos/zcking2026-cpu/opc-os` | `200` — `private: false`, `default_branch: "main"`, `owner.login: "zcking2026-cpu"`, `owner.type: "User"` | Public personal repository owned by `zcking2026-cpu`. |
| `GET /repos/zcking2026-cpu/opc-os/collaborators` (unauthenticated) | `401` (`Requires authentication`) | Collaborator listing is auth-gated on public REST API. |
| `github` MCP `list_repository_collaborators` (authenticated) | `[{"id": 344129867, "login": "zcking2026-cpu", "role_name": "admin"}]` | Confirms `zcking2026-cpu` is the sole collaborator (`admin`). |
| `GET /repos/zcking2026-cpu/opc-os/branches` & `github` MCP `list_branches` (authenticated) | `200` / 4 items — all 4 branches (`main`, `fix/core-reliability-remediation`, `feat/v4-realignment-stage0-m0`, `feat/magpie-codex-models`) report `"protected": false` | Neither Classic Branch Protection nor active Repository Rulesets guard any branch. |
| `GET /repos/zcking2026-cpu/opc-os/rulesets` | `200 []` | Zero repository rulesets configured. |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/main` | `200 []` | No effective branch rules on `main`. |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/fix%2Fcore-reliability-remediation` | `200 []` | No effective branch rules on `fix/core-reliability-remediation`. |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/feat%2Fv4-realignment-stage0-m0` | `200 []` | No effective branch rules on `feat/v4-realignment-stage0-m0`. |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/feat%2Fmagpie-codex-models` | `200 []` | No effective branch rules on `feat/magpie-codex-models` (feature branch, unprotected by design). |
| `GET /repos/zcking2026-cpu/opc-os/branches/main/protection` (unauthenticated) | `401` (`Requires authentication`) | Classic protection endpoint requires authenticated admin credentials; local host lacks `gh` CLI and `github` MCP has no ruleset/protection write tools. |

---

## 2. Protected Branches & Verified Required Status Checks

### 2.1 Target Protected Branches

Apply identical protection rules to **both**:

1. `refs/heads/main` (`main`)
2. `refs/heads/fix/core-reliability-remediation` (`fix/core-reliability-remediation`)

> **Optional M0 Freeze Scope:** While M0 stabilization is active, the administrator may optionally include `refs/heads/feat/v4-realignment-stage0-m0` in the ruleset's `conditions.ref_name.include` array (shown in §4.1) and remove it once `feat/v4-realignment-stage0-m0` is merged and deleted.

### 2.2 Required Status Checks — Verified Live CI Evidence

All **9** required check-runs were verified `completed/success` in live GitHub Actions CI Run **`#48250600611`** on commit `ce8aee2806364df3a26457f7282701e06b8b9d23` ([View CI Run `#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611)), all emitted by **GitHub Actions** (`app_slug: "github-actions"`, **`app_id: 15368`** / **`integration_id: 15368`**) from `.github/workflows/ci.yml` with **zero `--passWithNoTests` bypasses**:

> **Mandatory 3-Step Pre-Activation Landing Order (`.github/workflows/ci.yml` Not Yet on Protected Bases as of `2026-12-09`):**
> As of `2026-12-09`, `.github/workflows/ci.yml` exists on `feat/v4-realignment-stage0-m0` (`ce8aee2806364df3a26457f7282701e06b8b9d23`) and is **NOT yet present** on `main` (`32154624cd5dbcd2e46e16e4e9cda9b42fab571c`) or `fix/core-reliability-remediation` (`5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`). Activating the 9 required checks before `.github/workflows/ci.yml` lands on both base branches would deadlock PRs targeting those bases. The administrator **MUST** follow this 3-step activation order:
> 1. **Land `.github/workflows/ci.yml` onto both protected bases first:** Merge/land `.github/workflows/ci.yml` onto `main` and `fix/core-reliability-remediation` while branch protection is **not yet** enforcing the 9 required checks.
> 2. **Verify a real PR against EACH protected base:** Open and verify a real PR targeting `main` AND a real PR targeting `fix/core-reliability-remediation`, confirming GitHub Actions (`app_id: 15368`) emits all **9/9** exact check-run contexts below cleanly against that base.
> 3. **Activate Mode 1 and verify `EXIT 0`:** Only after Steps 1–2 pass, activate Option A (§4.1 Rulesets) or Option B (§5.1 Classic) in **Mode 1**, execute §7.1 `mode1` (or §7.2 `mode1`) to `EXIT 0`, and record both verified base-branch PR check runs in the §7.3 sign-off checklist.

| # | Exact Check Context Name | CI Job | Verified Job ID (`#48250600611`) | Duration | Result | Required App / Integration ID | Coverage |
|---|---|---|---|---|---|---|---|
| 1 | `typecheck` | `typecheck` | `148119743662` | `40s` | `completed/success` | `15368` (`github-actions`) | Workspace packages/apps/tests (`pnpm typecheck`) + Founder Console (`pnpm typecheck:console`) |
| 2 | `console` | `console` | `148119743620` | `29s` | `completed/success` | `15368` (`github-actions`) | `@opc/console` production build + `OPC_REQUIRE_CONSOLE_BUNDLE=1` Vitest contract checks (`pnpm verify:console`) |
| 3 | `unit` | `unit` | `148119743667` | `27s` | `completed/success` | `15368` (`github-actions`) | Strict unit tests across `packages/*/test/` and `tests/unit/` (`pnpm test:unit`) |
| 4 | `migrations` | `migrations` | `148119743541` | `30s` | `completed/success` | `15368` (`github-actions`) | Ephemeral PG16 clean apply (`0000`–`0010`), SHA-256 ledger, idempotency re-run, 129-table / 128-tenant-scoped / 499-FK / extension / sequence invariants, Founder §6 `0011_*` guard (`pnpm test:migrations`) |
| 5 | `docker-sandbox` | `docker-sandbox` | `148119743284` | `27s` | `completed/success` | `15368` (`github-actions`) | Live Docker sandbox security + coding runtime suites (`pnpm test:sandbox`) |
| 6 | `pg-integration (core-governance-and-batch5)` | `pg-integration` (shard 1) | `148119743836` | `431s` | `completed/success` | `15368` (`github-actions`) | M0 RLS prototype, FT-01..09 fault matrix, Founder Desk/Threads/Orchestration, and Batch 1–5 hardening & readiness suites on PG16 |
| 7 | `pg-integration (m1-to-m7-suites)` | `pg-integration` (shard 2) | `148119743614` | `428s` | `completed/success` | `15368` (`github-actions`) | All M1–M7 schema, service, server, and CLI integration suites on PG16 |
| 8 | `e2e` | `e2e` | `148119743565` | `114s` | `completed/success` | `15368` (`github-actions`) | Phase 1–7 end-to-end acceptance suites on PG16 + Docker (`pnpm test:e2e`) |
| 9 | `ui-e2e` | `ui-e2e` | `148119743750` | `268s` | `completed/success` | `15368` (`github-actions`) | Deterministic Browser E2E (Journeys A–E), 4-viewport responsive & WCAG 2.1 AA (`@axe-core/playwright`), and real `@playwright/mcp` + `AgentHarness` AI Browser QA on isolated PG16 (`pnpm test:browser`) |

> **Why `integration_id: 15368` / `app_id: 15368` Pinning Is Mandatory:** Without pinning each required check to GitHub Actions (`15368`), any third-party GitHub App or OAuth token granted `statuses:write` or `checks:write` can spoof a green commit status with an identical context string (`typecheck`, `migrations`, etc.) and bypass CI. Pinning `15368` restricts merge authority strictly to `.github/workflows/ci.yml` running on GitHub Actions.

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
| **`require_last_push_approval`** | **`false`** | **`false`** *(or `true` once ≥ 2 reviewers actively co-edit PRs)* |

### 3.3 Mode 2 Upgrade Trigger & `.github/CODEOWNERS` Prerequisite

**Immediately** when a second human maintainer/reviewer is granted repository access (and prior to M1 production launch):

1. Commit `.github/CODEOWNERS` (does not yet exist in the repository) protecting governance-critical and kernel paths:
   ```text
   # Governance, CI, Database Schema, and Kernel Ownership (Mode 2 Prerequisite)
   /.github/workflows/  @zcking2026-cpu @<second-human-reviewer>
   /migrations/         @zcking2026-cpu @<second-human-reviewer>
   /docs/governance/    @zcking2026-cpu @<second-human-reviewer>
   /packages/kernel/    @zcking2026-cpu @<second-human-reviewer>
   ```
2. Update the active Repository Ruleset (or Classic Branch Protection) using the **Mode 2 upgrade command** in §4.2 (or §5.2) to set `required_approving_review_count: 1`, `dismiss_stale_reviews_on_push: true`, and `require_code_owner_review: true`.
3. Re-run the §7 verification script and record the Mode 2 activation evidence.

---

## 4. Option A (Recommended): GitHub Repository Rulesets Configuration

Repository Rulesets (`POST /repos/zcking2026-cpu/opc-os/rulesets`) is the **recommended** enforcement mechanism because a single atomic ruleset covers both `main` and `fix/core-reliability-remediation`, exposes explicit `bypass_actors: []`, pins every check to `integration_id: 15368`, and provides built-in Rules Insights telemetry.

### 4.1 Mode 1 (Solo-Admin Safe Bootstrap) — Executable Payload & Commands

> **Pre-Activation Landing Prerequisite (§2.2 Mandatory 3-Step Order):** As of `2026-12-09`, `.github/workflows/ci.yml` exists on `feat/v4-realignment-stage0-m0` (`ce8aee28`) and is **NOT yet present** on `main` (`32154624`) or `fix/core-reliability-remediation` (`5b2df12f`). Do **not** execute §4.1 until: (1) `.github/workflows/ci.yml` has landed on **both** `main` and `fix/core-reliability-remediation`, and (2) real PRs targeting **each** protected base have confirmed GitHub Actions (`app_id: 15368`) emits all **9/9** exact check-run contexts cleanly.

Save or pipe the following payload. It enforces:
- `enforcement: "active"`
- `bypass_actors: []` (**zero bypass, including repository admins**)
- `deletion` (blocks branch deletion)
- `non_fast_forward` (blocks force-pushes)
- `pull_request` (blocks all direct pushes; requires PR workflow + conversation resolution; `required_approving_review_count: 0` for Mode 1 solo safety)
- `required_status_checks` with `strict_required_status_checks_policy: true` and all **9** CI checks pinned to `integration_id: 15368`.

> **Optional M0 Freeze Addition:** To also guard `feat/v4-realignment-stage0-m0` during M0 freeze, add `"refs/heads/feat/v4-realignment-stage0-m0"` to `conditions.ref_name.include`.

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
4. **Target branches:** Add targets by exact ref/pattern: `main` and `fix/core-reliability-remediation` (optionally `feat/v4-realignment-stage0-m0` during M0 freeze).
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

> **Pre-Activation Landing Prerequisite (§2.2 Mandatory 3-Step Order):** As of `2026-12-09`, `.github/workflows/ci.yml` exists on `feat/v4-realignment-stage0-m0` (`ce8aee28`) and is **NOT yet present** on `main` (`32154624`) or `fix/core-reliability-remediation` (`5b2df12f`). Do **not** execute §5.1 until: (1) `.github/workflows/ci.yml` has landed on **both** `main` and `fix/core-reliability-remediation`, and (2) real PRs targeting **each** protected base have confirmed GitHub Actions (`app_id: 15368`) emits all **9/9** exact check-run contexts cleanly.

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

Once a second human reviewer joins and `.github/CODEOWNERS` is merged, re-run §5.1 with three fields updated inside `required_pull_request_reviews`:

```json
"required_pull_request_reviews": {
  "dismiss_stale_reviews": true,
  "require_code_owner_reviews": true,
  "required_approving_review_count": 1,
  "require_last_push_approval": false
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

Requires an explicit policy mode argument (`mode1` for Solo-Admin Safe Bootstrap or `mode2` for Multi-Reviewer Target) and verifies **both** `main` and `fix/core-reliability-remediation` across `/branches/{branch}`, `/rulesets`, `/rulesets/{id}`, `/rules/branches/{branch}`, and (in `mode2`) `/contents/.github/CODEOWNERS?ref={branch}` + `/collaborators?affiliation=all`, asserting:
- `protected == true` on both branches
- Active branch ruleset with `enforcement == "active"`, `bypass_actors == []` (zero bypass, including admins), both target branches included, and `(.conditions.ref_name.exclude // []) == []` (zero branch exclusions)
- Exact mode-specific `pull_request` parameters alongside `required_review_thread_resolution == true`:
  - **`mode1`**: `required_approving_review_count == 0`, `require_code_owner_review == false`, `dismiss_stale_reviews_on_push == false`, `require_last_push_approval == false`
  - **`mode2`**: `required_approving_review_count >= 1`, `require_code_owner_review == true`, `dismiss_stale_reviews_on_push == true`
- `deletion`, `non_fast_forward`, and `required_status_checks` (`strict_required_status_checks_policy == true` and all **9** exact CI check contexts pinned to `integration_id == 15368`)
- Captured validated `RULESET_ID` is pinned (`ruleset_id == $rid`) into **both** `/rules/branches/main` and `/rules/branches/fix%2Fcore-reliability-remediation` assertions so another permissive ruleset cannot mask missing rules, and any mismatch prints both the branch (or ruleset ID) and the exact mismatched setting before exiting non-zero.
- **Complete Effective Pull-Request Policy Audit (`mode1`):** In addition to the `RULESET_ID`-pinned checks, `mode1` inspects **ALL** effective `pull_request` rules across **ALL** active rulesets returned by `/rules/branches/{branch}` (not only `ruleset_id == $rid`); if ANY effective `pull_request` rule on either protected branch sets `required_approving_review_count > 0`, `require_code_owner_review == true`, or `require_last_push_approval == true`, the script fails non-zero and prints both the branch name, the offending `ruleset_id`, and the exact mismatched parameter (preventing hidden solo-maintainer deadlocks from overlapping rulesets).
- **`.github/CODEOWNERS` Coverage & Collaborator Review-Eligibility Audit (`mode2`):** In `mode2`, fetches `.github/CODEOWNERS` on **both** `main` and `fix/core-reliability-remediation`, base64-decodes and strips comments/blank lines, asserts all 4 governance paths (`/.github/workflows/`, `/migrations/`, `/docs/governance/`, `/packages/kernel/`, matching with or without leading `/`) have non-empty `@owner` rules, fetches `/collaborators?affiliation=all`, and asserts both (a) `>= 2` review-eligible human collaborators (`push == true` or `role_name` in `["write","maintain","admin"]`) exist on the repo and (b) every individual `@user` owner listed for those 4 paths is review-eligible (with an explicit Org Teams API note for `@org/team` handles), printing exact branch + missing path or ineligible owner on failure.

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
  "/.github/workflows/",
  "/migrations/",
  "/docs/governance/",
  "/packages/kernel/"
]'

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

verify_mode2_codeowners() {
  echo "=== 4. Checking .github/CODEOWNERS coverage & owner review-eligibility (mode=mode2) ==="
  local COLLABS_JSON ELIGIBLE_COLLABS_JSON ELIGIBLE_COUNT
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

  local BRANCH ENC CO_JSON CO_B64 CO_TEXT CO_RESULT CO_ERRORS CO_TEAMS LINE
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

    CO_TEXT=$(printf '%s' "$CO_B64" | tr -d '\r\n' | decode_base64)

    CO_RESULT=$(printf '%s\n' "$CO_TEXT" | jq -Rs \
      --argjson req_paths "$REQUIRED_CODEOWNERS_PATHS" \
      --argjson eligible "$ELIGIBLE_COLLABS_JSON" '
      def norm_path:
        gsub("^/+"; "") | gsub("/\\*\\*$"; "") | gsub("/+$"; "");

      (
        split("\n")
        | map(gsub("\r$"; "") | sub("#.*$"; "") | gsub("^[ \t]+|[ \t]+$"; ""))
        | map(select(length > 0))
        | map(gsub("[ \t]+"; " ") | split(" ") | map(select(length > 0)))
        | map({ pattern: .[0], norm: (.[0] | norm_path), owners: .[1:] })
      ) as $rules
      | [
          $req_paths[] as $req
          | ($req | norm_path) as $req_norm
          | [$rules[] | select(.norm == $req_norm)] as $matches
          | if ($matches | length) == 0 then
              { path: $req, owners: [], err: "CODEOWNERS missing required path \($req)" }
            else
              ($matches[-1].owners | map(select(startswith("@")))) as $at_owners
              | if ($at_owners | length) == 0 then
                  { path: $req, owners: [], err: "CODEOWNERS path \($req) has no @owner handles (effective rule owners=\($matches[-1].owners | tojson))" }
                else
                  { path: $req, owners: $at_owners, err: null }
                end
            end
        ] as $path_results
      | ([ $path_results[] | .owners[] ] | unique) as $unique_owners
      | ([ $unique_owners[] | select(contains("/") | not) ]) as $user_owners
      | ([ $unique_owners[] | select(contains("/")) ]) as $team_owners
      | {
          errors: (
            [ $path_results[] | select(.err != null) | .err ]
            + [
                $user_owners[] as $o
                | ($o[1:] | ascii_downcase) as $u
                | if ($u | length) == 0 or (($eligible | index($u)) == null) then
                    "CODEOWNERS individual owner \($o) is NOT a review-eligible human collaborator (push/write/maintain/admin)"
                  else
                    empty
                  end
              ]
            + [
                $team_owners[] as $t
                | if ($t | test("^@[^/]+/[^/]+$") | not) then
                    "CODEOWNERS team owner \($t) has malformed @org/team syntax"
                  else
                    empty
                  end
              ]
          ),
          user_owners: $user_owners,
          team_owners: $team_owners
        }
    ')

    CO_ERRORS=$(printf '%s\n' "$CO_RESULT" | jq -r '.errors[]')
    if [ -n "$CO_ERRORS" ]; then
      while IFS= read -r LINE; do
        echo "FAIL [branch=${BRANCH} mode=mode2]: ${LINE}" >&2
      done <<< "$CO_ERRORS"
      exit 1
    fi

    CO_TEAMS=$(printf '%s\n' "$CO_RESULT" | jq -r '.team_owners[]')
    if [ -n "$CO_TEAMS" ]; then
      while IFS= read -r LINE; do
        echo "  NOTE [branch=${BRANCH} mode=mode2]: team handle '${LINE}' present in .github/CODEOWNERS — verify team repo push/maintain/admin permission and >= 2 human members via GitHub Org Teams API (note: @org/team handles require an Organization-owned repo)."
      done <<< "$CO_TEAMS"
    fi
    echo "  ${BRANCH}: .github/CODEOWNERS verified (4/4 required paths matched; individual_owners=$(printf '%s\n' "$CO_RESULT" | jq -c '.user_owners'); team_handles=$(printf '%s\n' "$CO_RESULT" | jq -c '.team_owners'))"
  done
}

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
    --argjson expected "$EXPECTED_CHECKS" '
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

echo "=== 3. Checking effective /rules/branches/{branch} pinned to ruleset_id=${RULESET_ID} & complete effective PR policy (mode=${REQUIRED_MODE}) ==="
for BRANCH in "${BRANCHES[@]}"; do
  ENC="${BRANCH//\//%2F}"
  RULES=$(api_get "/repos/${OWNER_REPO}/rules/branches/${ENC}")
  echo "  ${BRANCH}: pinned=$(echo "$RULES" | jq -c --argjson rid "$RULESET_ID" '[.[] | select(.ruleset_id == $rid) | .type]') all_pr_rulesets=$(echo "$RULES" | jq -c '[.[] | select(.type == "pull_request") | .ruleset_id]')"

  BRANCH_MISMATCHES=$(echo "$RULES" | jq -r \
    --argjson rid "$RULESET_ID" \
    --arg mode "$REQUIRED_MODE" \
    --argjson expected "$EXPECTED_CHECKS" '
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
  fi
done

if [ "$REQUIRED_MODE" = "mode2" ]; then
  verify_mode2_codeowners
fi

echo "PASS: Repository Ruleset id=${RULESET_ID} verified active (${REQUIRED_MODE}) on main and fix/core-reliability-remediation (bypass_actors=[], exclude=[], 9/9 checks pinned to integration_id=15368; mode1 effective PR policy / mode2 CODEOWNERS & collaborator eligibility verified)."
```

### 7.2 Verification Script (Option B — Classic Branch Protection)

> **Note:** If you activated **Option A (Rulesets only)**, `GET /branches/{branch}/protection` returns `404 Branch not protected` by design; use §7.1 instead. Use §7.2 only if you applied Option B (§5). Like §7.1, this script requires an explicit mode argument (`mode1` or `mode2`), prints both the branch name and the exact mismatched setting on any failure, and in **`mode2`** additionally verifies `.github/CODEOWNERS` coverage (all 4 documented governance paths) on both protected branches plus `>= 2` review-eligible human collaborators and owner review eligibility via GitHub REST API.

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
  "/.github/workflows/",
  "/migrations/",
  "/docs/governance/",
  "/packages/kernel/"
]'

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

verify_mode2_codeowners() {
  echo "=== Checking .github/CODEOWNERS coverage & owner review-eligibility (mode=mode2) ==="
  local COLLABS_JSON ELIGIBLE_COLLABS_JSON ELIGIBLE_COUNT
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

  local BRANCH ENC CO_JSON CO_B64 CO_TEXT CO_RESULT CO_ERRORS CO_TEAMS LINE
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

    CO_TEXT=$(printf '%s' "$CO_B64" | tr -d '\r\n' | decode_base64)

    CO_RESULT=$(printf '%s\n' "$CO_TEXT" | jq -Rs \
      --argjson req_paths "$REQUIRED_CODEOWNERS_PATHS" \
      --argjson eligible "$ELIGIBLE_COLLABS_JSON" '
      def norm_path:
        gsub("^/+"; "") | gsub("/\\*\\*$"; "") | gsub("/+$"; "");

      (
        split("\n")
        | map(gsub("\r$"; "") | sub("#.*$"; "") | gsub("^[ \t]+|[ \t]+$"; ""))
        | map(select(length > 0))
        | map(gsub("[ \t]+"; " ") | split(" ") | map(select(length > 0)))
        | map({ pattern: .[0], norm: (.[0] | norm_path), owners: .[1:] })
      ) as $rules
      | [
          $req_paths[] as $req
          | ($req | norm_path) as $req_norm
          | [$rules[] | select(.norm == $req_norm)] as $matches
          | if ($matches | length) == 0 then
              { path: $req, owners: [], err: "CODEOWNERS missing required path \($req)" }
            else
              ($matches[-1].owners | map(select(startswith("@")))) as $at_owners
              | if ($at_owners | length) == 0 then
                  { path: $req, owners: [], err: "CODEOWNERS path \($req) has no @owner handles (effective rule owners=\($matches[-1].owners | tojson))" }
                else
                  { path: $req, owners: $at_owners, err: null }
                end
            end
        ] as $path_results
      | ([ $path_results[] | .owners[] ] | unique) as $unique_owners
      | ([ $unique_owners[] | select(contains("/") | not) ]) as $user_owners
      | ([ $unique_owners[] | select(contains("/")) ]) as $team_owners
      | {
          errors: (
            [ $path_results[] | select(.err != null) | .err ]
            + [
                $user_owners[] as $o
                | ($o[1:] | ascii_downcase) as $u
                | if ($u | length) == 0 or (($eligible | index($u)) == null) then
                    "CODEOWNERS individual owner \($o) is NOT a review-eligible human collaborator (push/write/maintain/admin)"
                  else
                    empty
                  end
              ]
            + [
                $team_owners[] as $t
                | if ($t | test("^@[^/]+/[^/]+$") | not) then
                    "CODEOWNERS team owner \($t) has malformed @org/team syntax"
                  else
                    empty
                  end
              ]
          ),
          user_owners: $user_owners,
          team_owners: $team_owners
        }
    ')

    CO_ERRORS=$(printf '%s\n' "$CO_RESULT" | jq -r '.errors[]')
    if [ -n "$CO_ERRORS" ]; then
      while IFS= read -r LINE; do
        echo "FAIL [branch=${BRANCH} mode=mode2]: ${LINE}" >&2
      done <<< "$CO_ERRORS"
      exit 1
    fi

    CO_TEAMS=$(printf '%s\n' "$CO_RESULT" | jq -r '.team_owners[]')
    if [ -n "$CO_TEAMS" ]; then
      while IFS= read -r LINE; do
        echo "  NOTE [branch=${BRANCH} mode=mode2]: team handle '${LINE}' present in .github/CODEOWNERS — verify team repo push/maintain/admin permission and >= 2 human members via GitHub Org Teams API (note: @org/team handles require an Organization-owned repo)."
      done <<< "$CO_TEAMS"
    fi
    echo "  ${BRANCH}: .github/CODEOWNERS verified (4/4 required paths matched; individual_owners=$(printf '%s\n' "$CO_RESULT" | jq -c '.user_owners'); team_handles=$(printf '%s\n' "$CO_RESULT" | jq -c '.team_owners'))"
  done
}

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
    --argjson expected "$EXPECTED_CHECKS" '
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
done

if [ "$REQUIRED_MODE" = "mode2" ]; then
  verify_mode2_codeowners
fi

echo "PASS: Classic Branch Protection verified active (${REQUIRED_MODE}) on main and fix/core-reliability-remediation (enforce_admins=true, 9/9 checks pinned to app_id=15368; mode2 CODEOWNERS & collaborator eligibility verified when mode2)."
```

### 7.3 Post-Activation Sign-Off Checklist (For Repository Admin `zcking2026-cpu`)

- [ ] **Step 1 (Workflow Landing):** Landed `.github/workflows/ci.yml` (present on `feat/v4-realignment-stage0-m0` `ce8aee28` as of `2026-12-09`; not yet on `main` `32154624` or `fix/core-reliability-remediation` `5b2df12f`) onto **both** `main` and `fix/core-reliability-remediation` while branch protection was not yet enforcing the 9 checks.
- [ ] **Step 2 (Base-Branch PR Check Verification):** Opened and verified real PRs targeting **both** `main` and `fix/core-reliability-remediation`, confirming GitHub Actions (`app_id: 15368`) emitted all **9/9** exact check-run contexts cleanly against each base (record verified runs: `main` PR `#___` / Run `#___`; `fix/core-reliability-remediation` PR `#___` / Run `#___`).
- [ ] **Step 3 (Mode 1 Activation):** Applied Option A (§4.1 Rulesets) or Option B (§5.1 Classic) with **Mode 1** settings only after Steps 1–2 passed.
- [ ] Executed §7.1 `mode1` (or §7.2 `mode1`) and observed `PASS` with exit code `0` for **both** `main` and `fix/core-reliability-remediation` (including complete effective `pull_request` policy verification across all active rulesets in §7.1).
- [ ] Revoked any temporary `GITHUB_ADMIN_TOKEN` created for setup.
- [ ] Verified direct `git push` to `main` is rejected by GitHub even as admin.
- [ ] Updated the §1 Status Banner in `.github/BRANCH_PROTECTION.md` via PR (recording the Ruleset ID, verified base-branch PR check runs, and activation date).
- [ ] Scheduled Mode 2 upgrade (§3.3 + `.github/CODEOWNERS` + §4.2 + §7.1 `mode2` / §7.2 `mode2`, including automated `.github/CODEOWNERS` coverage & collaborator review-eligibility verification) immediately upon onboarding a second human reviewer.
