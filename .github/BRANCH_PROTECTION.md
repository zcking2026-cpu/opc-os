# GitHub Branch Protection Specification

> **Administrative Scope Notice:** GitHub server-side branch protection rules require a repository administrator token (`repo` / `Administration: Read and write` permission) and **cannot** be mutated from a local developer workspace without authenticated admin API access. A repository admin must apply the rules below via GitHub UI or the `gh api` command provided in §3.

---

## 1. Protected Branches

Apply identical protection rules to both:

1. `main`
2. `fix/core-reliability-remediation`

---

## 2. Required Rules & Status Checks

### 2.1 Required PR Status Checks (Exact Job Contexts from `.github/workflows/ci.yml`)

Every pull request targeting a protected branch **must** pass all **9** required check contexts (produced by the 8 jobs in `.github/workflows/ci.yml`, including both `pg-integration` matrix shards and the `ui-e2e` Browser QA & UX Quality Gate job) with **zero `--passWithNoTests` bypasses**:

| Check Context Name | CI Job | Coverage |
|---|---|---|
| `typecheck` | `typecheck` | Workspace packages/apps/tests (`pnpm typecheck`) + Founder Console (`pnpm typecheck:console`) |
| `console` | `console` | `@opc/console` production build + `OPC_REQUIRE_CONSOLE_BUNDLE=1` Vitest contract checks (`pnpm verify:console`) |
| `unit` | `unit` | Strict unit tests across `packages/*/test/` and `tests/unit/` (`pnpm test:unit`) |
| `migrations` | `migrations` | Ephemeral PG16 clean apply (`0000`–`0010`), SHA-256 ledger, idempotency re-run, 129-table / 128-tenant-scoped / 499-FK / extension / sequence invariants, Founder §6 `0011_*` guard (`pnpm test:migrations`) |
| `docker-sandbox` | `docker-sandbox` | Live Docker sandbox security + coding runtime suites (`pnpm test:sandbox`) |
| `pg-integration (core-governance-and-batch5)` | `pg-integration` (shard 1) | M0 RLS prototype, FT-01..09 fault matrix, Founder Desk/Threads/Orchestration, and Batch 1–5 hardening & readiness suites on PG16 |
| `pg-integration (m1-to-m7-suites)` | `pg-integration` (shard 2) | All M1–M7 schema, service, server, and CLI integration suites on PG16 |
| `e2e` | `e2e` | Phase 1–7 end-to-end acceptance suites on PG16 + Docker (`pnpm test:e2e`) |
| `ui-e2e` | `ui-e2e` | Deterministic Browser E2E (Journeys A–E), 4-viewport responsive & WCAG 2.1 AA (`@axe-core/playwright`), and real `@playwright/mcp` + `AgentHarness` AI Browser QA on isolated PG16 (`pnpm test:browser`) |

### 2.2 Mandatory Repository Governance Settings

- **Require a pull request before merging:** Enabled (`required_approving_review_count: 1`).
- **Dismiss stale pull request approvals when new commits are pushed:** Enabled (`dismiss_stale_reviews: true`).
- **Require conversation resolution before merging:** Enabled (`required_conversation_resolution: true`).
- **Require branches to be up to date before merging:** Enabled (`strict: true`).
- **Do not allow bypassing the above settings (enforce for admins):** Enabled (`enforce_admins: true`).
- **Allow force pushes:** Disabled (`allow_force_pushes: false`).
- **Allow deletions:** Disabled (`allow_deletions: false`).
- **No CI skipping:** Never merge or skip CI checks based on local developer test runs alone; CI on clean ephemeral runners is the merge authority.

---

## 3. Applying Protection Rules (Repository Admin)

### Option A: GitHub CLI (`gh api`)

Run from a machine authenticated as a repository administrator (`gh auth login` with admin scope). Replace `OWNER/REPO` if forked (default origin: `zcking2026-cpu/opc-os`).

> Note: GitHub requires at least one completed workflow run on the repository so the check contexts exist, or you can apply them immediately after the first CI run of `.github/workflows/ci.yml`.

```bash
OWNER_REPO="zcking2026-cpu/opc-os"

for BRANCH in "main" "fix/core-reliability-remediation"; do
  ENCODED_BRANCH=$(python3 -c "import urllib.parse, sys; print(urllib.parse.quote(sys.argv[1], safe=''))" "$BRANCH")
  gh api \
    --method PUT \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "/repos/${OWNER_REPO}/branches/${ENCODED_BRANCH}/protection" \
    --input - <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "typecheck",
      "console",
      "unit",
      "migrations",
      "docker-sandbox",
      "pg-integration (core-governance-and-batch5)",
      "pg-integration (m1-to-m7-suites)",
      "e2e",
      "ui-e2e"
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 1,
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

### Option B: GitHub Web UI

1. Open **Settings → Branches → Branch protection rules → Add branch protection rule** (or **Settings → Rules → Rulesets**).
2. Create a rule for `main`, then repeat for `fix/core-reliability-remediation`:
   - Check **Require a pull request before merging** → set **Require approvals** to `1` → check **Dismiss stale pull request approvals when new commits are pushed**.
   - Check **Require status checks to pass before merging** → check **Require branches to be up to date before merging** → add all 9 exact status checks listed in §2.1:
     - `typecheck`
     - `console`
     - `unit`
     - `migrations`
     - `docker-sandbox`
     - `pg-integration (core-governance-and-batch5)`
     - `pg-integration (m1-to-m7-suites)`
     - `e2e`
     - `ui-e2e`
   - Check **Require conversation resolution before merging**.
   - Check **Do not allow bypassing the above settings** (Include administrators).
   - Leave **Allow force pushes** and **Allow deletions** unchecked.
3. Click **Create** / **Save changes**.

---

## 4. Verification After Application

Verify the active server-side rules with:

```bash
gh api /repos/zcking2026-cpu/opc-os/branches/main/protection --jq '{
  strict: .required_status_checks.strict,
  contexts: .required_status_checks.contexts,
  approvals: .required_pull_request_reviews.required_approving_review_count,
  dismiss_stale: .required_pull_request_reviews.dismiss_stale_reviews,
  enforce_admins: .enforce_admins.enabled,
  conversation_resolution: .required_conversation_resolution.enabled,
  force_push: .allow_force_pushes.enabled,
  deletions: .allow_deletions.enabled
}'
```
