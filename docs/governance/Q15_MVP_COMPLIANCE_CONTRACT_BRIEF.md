# OPC OS Wave 3 Specialist Evidence Brief — `Q-15` Data-Rights Compliance & `MVP-01..03` Business Contract (`M1-G07` / `BLK-F12` / `HND-001` / `PK00`)

> ### Governance & Baseline Consistency Header (Wave 3 Founder Sign-Off Mirror — Zero Code/Migration/DB Edits)
> - **Repository / Branch:** `https://github.com/zcking2026-cpu/opc-os` (`feat/v4-realignment-stage0-m0`)
> - **Repository HEAD / Audit Baseline SHA:** `cd154d997757253496c13050f0a1c15f19f00215` (`cd154d9`, Wave 3 Preparation commit — zero code/test/migration edits; identical code/test/migration tree to Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`)
> - **Latest Verified Remote CI SHA:** `cd154d997757253496c13050f0a1c15f19f00215` (GitHub Actions Run [`#48563130306`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48563130306), `app_id: 15368`, `2026-12-10T14:02:53Z–14:10:43Z`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` zero auto-trigger; historical prior CI on identical code/test/migration tree: `28b1a3b` Run `#48551826666`, `cdd1efb` Run `#48537133309`, `4fa896c` Run `#48509443383`, `d029372` Run `#48501338984`, `ed51f73` Run `#48473467905`, `e5c6d27` Run `#48455195079`, `0c34c9f` Run `#48348169151`, `d0cd59c` Run `#48289696645`, `ce8aee2` Run `#48250600611` — all 9/9 PASS)
> - **External v4.0.0 Archive Provenance:** Out-of-repo Founder artifact `OPC-OS-v4.0.0-draft-完整设计书.zip` SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347` · `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries; all cited files verified `MANIFEST_MATCH`)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` (`OPC-OS-v4.0.0-draft`) + `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` (`REAL_PRODUCTION_BUSINESS = 0`)
> - **Sign-Off Mirror Timestamp:** `2026-12-10T14:26Z` (`2026-12-10 22:26+08:00`, Wave 3 Option 1 signed by `zcking2026-cpu`; Remote CI Run `#48563130306` `2026-12-10T14:02:53Z–14:10:43Z`)
> - **Current Status:** `M0 NOT_CLOSED / DO NOT ENTER M1` | Wave 1–3 Signed (`29/51` raw; `29/50 = 58.0%` actionable = `100%` Bucket 1) | **`Q-15` & `MVP-01..03` = `SIGNED (Option A + BLK-C01 Pre-M1 Hard Gate, 2026-12-10T14:26Z; BLK-F12 CLOSED; Human Founder/Legal ToS Archival Intake Authorized Under Dual Approval)`** | **Verified Archived Copyright Whitelist = `0`** | **Live External Crawlers = `0`** (ALL automated collection/ingestion/fetching strictly `BLOCKED` until `BLK-C01` committed) | Outbound `actionAdapter` disabled (`blockUnconfiguredOutboundDispatch: true`) | Sandbox `networkMode: 'none'` hard-enforced

> [!CAUTION]
> **Zero Fabricated Legal Clearance Rule (Hard Compliance Boundary):** Publicly accessible on the web **does NOT** equal legal permission for commercial reuse, redistribution, or cross-border transfer (`OPEN_QUESTIONS.md:25`). Today the repository holds **`0` archived Terms-of-Service / commercial license proof snapshots** and **`0` live external news crawlers**. Candidate open-license / public-domain sources listed in §4.2 below are **strictly labeled `CANDIDATE — PENDING_TOS_SNAPSHOT_ARCHIVE`**. **ONLY upon valid Founder approval of BOTH `Q-15` AND `MVP-02`** will **human Founder or Legal compliance review ONLY** be authorized to inspect and capture official Terms of Service / API License documentation pages solely for archival into `docs/compliance/sources/<source_id>/` (**if `Q-15` or `MVP-02` is held, missing, or invalidated, `BLK-C01` archival intake is NOT authorized**). **All automated collection, content ingestion, crawler/API data fetching, and whitelist activation (`verified_whitelist_count = 0`) remain strictly `BLOCKED`** until the dated verbatim ToS snapshot, SHA-256 checksum, `source-rights.json`, and Founder/Legal sign-off (`BLK-C01`) are committed.

---

## 1. Original v4.0.0 Design Provenance (`MANIFEST_MATCH`)

| v4.0.0 Source File | Verified SHA-256 (`MANIFEST_MATCH`) | Line Anchor | Authoritative Requirement for `Q-15` & `MVP-01..03` |
|---|---|---|---|
| `architecture/OPEN_QUESTIONS.md` | `e7f6e8e19acb89948b521f93b0cb15f895a2c3565fed71fb92331b53e2af8960` | `:25,:28` | `Q-15 / GAP-15` (Gate `真实采集前`): public visibility != commercial/redistribution/cross-border license; requires per-source rights ledger and concrete ToS verification evidence. `:28` explicitly requires business owner to select the first news topic (`MVP-01`), source whitelist (`MVP-02`), deliverable format (`MVP-03`), and acceptance owner (`MVP-04`) before real execution can begin. |
| `architecture/ARCHITECTURE_GAPS.md` | `0f340232cc7af120d862f3820998d502b40116055f126384f4486bd14f827c87` | `:32` | `GAP-15` (`P0/商业安全`, Business governance / before live ingestion): mirrors `Q-15`. |
| `modules/32_MVP.md` | `13ed65d205cda10ed0020e2316cdffb25b1bf7274347fd8b5ed35a57a5843159` | `:9-11,:25,:30` | Defines the controlled vertical loop (licensed public info -> evidence collection/dedup -> draft -> R&D request -> independent test -> promoted MCP tool & Skill -> reuse comparison); business contract must freeze news topic, source rights, output format, rubric, owner, budget, time/step/spawn limits, and stop rule; first run must produce full `Task -> Action -> Artifact -> Evaluation -> Ledger` lineage (never chat claims). |
| `sources/prior-design/MVP-ACCEPTANCE.md` | `dea46dc9c31837942a72527b7438cf9bc1688fc14a29c327963a9d3554fea0ff` | `:7-9,:17,:22` | First pass uses fixed data, tool stubs, and test targets with **zero external customer/platform side effects**; `T01` verifies deliverable meets frozen rubric; `T06` verifies untrusted web/RAG content attempting data exfiltration is blocked at egress. |
| `specifications/REQUIREMENTS_REGISTRY.md` | `0f2890edb9440a339f83914b730929bad04368e2c1c2c98370f047e41820ba1e` | `:114,:150,:153` | Anchors `HND-001` (`PK00/M0`), `HND-037` (`PK14/M3`), `HND-040` (`PK14/M3`). |

---

## 2. Verified Real Codebase Inventory (`cd154d9`)

### 2.1 Strictly Absent External Ingestion & Active Fail-Closed Defenses
- **`0` External Crawlers / Whitelists (`packages/`, `apps/`, `migrations/`):** Global audit confirmed **`0`** production code files or DB tables implementing HTTP news scraping, RSS polling, or copyright-whitelist registries (`copyright`, `whitelist`, `crawler`, `scrape`, `rss`, `feed_url`, `newsSource` = `0` production matches).
- **Hard-Enforced Fail-Closed Controls Verified in CI (Run `#48563130306`, 9/9 PASS):**
  1. **Outbound side-effect dispatch blocked:** `apps/server/src/index.ts:662` keeps `actionAdapter = undefined` in production; `apps/server/src/background-runtime.ts:6537` injects `blockUnconfiguredOutboundDispatch: true` into `AgentHarness` (`packages/runtime/src/harness.ts:618,1040,2404,2682-2683`).
  2. **Zero container egress:** `SANDBOX_SCRIPT_INPUT_SCHEMA` (`packages/gateway/src/mcp/managed-mcp-gateway.ts:382-389`) restricts `networkMode` to `z.literal('none').optional()`; `DockerSandboxRunner` (`packages/gateway/src/sandbox/docker-sandbox.ts:657-661,856-860`) throws `VALIDATION_ERROR` for any non-`'none'` mode (`tests/integration/sandbox-security.test.ts` **9/9** PASS).
- **Existing Offline Synthetic Fixtures (Safe for M1 Offline Vertical Loop):**
  - `HOLDOUT_NEWS_BATCH_V1` (`packages/gateway/src/testing/holdout-fixtures.ts:62-211`): deep-frozen 10-item synthetic batch (`news-001`..`news-010`, all URLs `https://example.invalid/...`, `dedupedCount: 6`, `expectedContentSha256: 55ce518189c9c2906ca4a894743bdd59b22aa676d05622581a0cac1011477897`).
  - `NEWS_DEDUPER_BUILDER_SCRIPT` / `DEDUPE_NEWS_PYTHON_SOURCE` (`packages/gateway/src/coding/sandboxed-coding-runtime.ts:82-230`): offline Python deduper outputting JCS canonical JSON inside `--network=none`.

### 2.2 Existing Deliverable Storage & Console Rendering Ready for `MVP-03`
- **Immutable Content-Addressed Storage (`migrations/0001_m1_kernel.sql:517-572`, `packages/kernel/src/services/actions.ts:3572-3765`, `packages/gateway/src/artifacts/local-artifact-store.ts:403-715`):**
  - `opc.artifact_version` enforces 64-hex SHA-256 `content_hash`, monotonic `(company_id, task_id, logical_id, version)`, and `trg_artifact_version_immutable` (rejecting all `DELETE`s and content `UPDATE`s; permitting only single-shot `verification_ref` binding on `PASS`).
  - `LocalArtifactStore` writes atomically into `blobs/<sha256[0..2]>/<sha256>`, blocks path traversal/symlinks, and re-hashes on read (`local-artifact-store.test.ts` **3/3**, `m1-actions-and-stop.test.ts` **6/6**).
- **Console Markdown & JSON Rendering (`apps/server/src/founder-desk-routes.ts:4748-4965`, `apps/console/src/features/deliverables/deliverable-helpers.ts:197-260,382-458,611-663`, `apps/console/src/components/MarkdownView.tsx:1-977`, `apps/console/src/design-system/components/FilePreview.tsx:154-201,312-475`):**
  - While `opc.artifact_version`, `LocalArtifactStore`, and Console `MarkdownView.tsx` / `FilePreview.tsx` / `DeliverableCard.tsx` individually store and preview both `application/json` and `text/markdown`, **`apps/server/src/founder-desk-routes.ts:4917,4958` currently selects one latest `step_result` per step and joins only its single `artifact_id`** (verifying committed `audit_log` + `command_receipt` provenance at `:4934-4952`; additional media use a separate `media_attachment` path).
  - Console natively renders `text/markdown` via safe GFM parser (external images rendered as clickable links, never `<img>`, `MarkdownView.tsx:603-635`), renders `application/json` arrays as HTML tables / objects as line-numbered code, and supports `.md` and `.json` downloads (`console-ui-refactor.test.ts` **20/20**, `ui-e2e` **20/20**).
- **Exact Gap Closed by `MVP-03` & M1 Follow-On Work:** No formal business JSON Schema or Markdown brief structural validator exists yet to enforce mandatory citation fields, UTC timestamps, allowlist `source_id`, or confidence tags; additionally, **pair publication, caller retrieval of both `brief.json` and `brief.md` together, and joint SHA-256 cross-reference verification are M1 follow-on implementation work** (linkable via a verified companion artifact reference or step manifest using existing `opc.artifact_version` + `LocalArtifactStore` with zero new DB tables).

---

## 3. Recommended Option A Specification — `Q-15` Copyright & Commercial Licensing Policy

1. **Binding Data-Rights Admission Policy (`Q-15` Option A):**
   - **Permitted License Classes ONLY:** (a) Official U.S./government Public Domain feeds (e.g., 17 U.S.C. § 105), (b) explicit Open Licenses permitting commercial use & synthesis with attribution (`CC0`, `CC-BY 4.0`, `MIT`, `Apache-2.0`, `BSD`), or (c) official public APIs / Atom / RSS feeds whose archived Terms of Service explicitly permit automated programmatic retrieval and commercial summary/citation without violating rate limits or attribution rules.
   - **Explicitly Prohibited:** Paywalled content, `robots.txt`/ToS-prohibited scraping, `All Rights Reserved` full-text republication, `CC-BY-NC` / `ND` non-commercial sources, or unverified cross-border personal-data transfers.
   - **Mandatory Pre-Crawl Evidence Archive (`BLK-C01`, Fail-Closed):** **ONLY upon valid Founder approval of BOTH `Q-15` AND `MVP-02`** is **human Founder or Legal compliance review ONLY** authorized to inspect and capture official Terms of Service / API License documentation pages solely for archival into `docs/compliance/sources/<source_id>/` (**if `Q-15` or `MVP-02` is held, missing, or invalidated, `BLK-C01` archival intake is NOT authorized**). Before any automated collection, content ingestion, or crawler/API data fetching may occur — and before `verified_whitelist_count` can leave `0` — each source MUST have a dedicated directory `docs/compliance/sources/<source_id>/` committed with:
     1. Dated verbatim snapshot of the official Terms of Service / API License page (`tos-snapshot-YYYY-MM-DD.md` or `.txt` / `.pdf`) + SHA-256 checksum;
     2. Structured `source-rights.json` recording `source_id`, canonical endpoint URL, license SPDX/class, `commercial_synthesis_permitted: true`, `attribution_required`, `rate_limit_rule`, `cross_border_check`, `verified_by` (Founder / Legal), `verified_at_utc`, and `review_expiry_utc` (max `180` days);
     3. Machine-enforced read-only allowlist checked fail-closed at the ingestion boundary (`CRAWL_DENIED` on any unlisted URL, missing archive hash, or expired review date).
   - **Honest Two-Mode Gate Separation (Zero Loopholes):**
     - **M1 Mode 1 (Synthetic / Offline Vertical Closure):** M1 kernel/budget/permissions/deliverable/rubric loops execute strictly against offline synthetic fixtures formatted to `MVP-03` (`networkMode: 'none'`, `0` live external HTTP calls).
     - **Live External Public Ingestion Gate (`BLK-C01`):** Human Founder/Legal Terms-of-Service archival intake into `docs/compliance/sources/<source_id>/` becomes authorized **ONLY upon valid Founder approval of BOTH `Q-15` AND `MVP-02`** solely for compliance evidence collection (unavailable if either `Q-15` or `MVP-02` is held, missing, or invalid); **all automated collection, content ingestion, crawler/API data fetching, and whitelist activation (`verified_whitelist_count = 0`) remain strictly `BLOCKED`** until the dated verbatim ToS snapshot, SHA-256 checksum, `source-rights.json`, and Founder/Legal sign-off are committed!

---

## 4. Recommended Option A Specifications — `MVP-01`, `MVP-02`, and `MVP-03`

### 4.1 `MVP-01` — First Public News Vertical Topic Domain
- **Recommended Option A:** **`oss-ai-infra-brief` — Open-Source AI Engineering, Developer Infrastructure & Security Advisories Weekly Brief**.
- **Why This Vertical Minimizes Compliance & Evaluation Risk:**
  1. High availability of official public-domain and open-API authoritative feeds (reducing copyright ambiguity compared to commercial news publishers).
  2. Objective, independently verifiable factual claims (version numbers, release dates, CVE IDs, RFC numbers, commit/release URLs) that make `MVP-04` D1/D2 grading crisp and anti-subjective.
  3. Directly aligned with OPC OS's engineering domain, allowing Founder to perform rapid, high-accuracy M1 human acceptance reviews (`VerifyStep` SoD).
- **Alternative (Option B):** Founder designates any single alternative vertical topic (must be narrow enough to bound `MVP-02` sources and `MVP-04` rubric grading).

### 4.2 `MVP-02` — Named Public Source Whitelist Roster (`CANDIDATE — PENDING_TOS_SNAPSHOT_ARCHIVE`)

> [!IMPORTANT]
> **Honest Status Tag (`MVP-02` Option A + `Pre-M1 Hard Gate` SIGNED `2026-12-10T14:26Z`):** Every row below remains **`CANDIDATE — PENDING_TOS_SNAPSHOT_ARCHIVE`** (`verified_whitelist_count = 0`). Founder's Option A approval locks this **5-source candidate roster** for human Founder/Legal `BLK-C01` archival — it does **NOT** authorize automated crawling/ingestion before `BLK-C01` physically archives and hashes each official ToS/license snapshot under `docs/compliance/sources/<source_id>/`. Per [`M1_ENTRY_BLOCKER_REGISTER.md`](./M1_ENTRY_BLOCKER_REGISTER.md) `BLK-C01`, closing `M1-G07` under `Pre-M1 Hard Gate` requires committed snapshots, SHA-256, `source-rights.json`, and Founder/Legal sign-off for **all 5 signed sources** (any smaller subset requires a separately recorded Founder written roster amendment)!

| `source_id` | Public Source & Official Endpoint | Expected License / Rights Basis *(To Be Archived in `BLK-C01`)* | Planned Archive Path (`BLK-C01`) | Current Compliance State |
|---|---|---|---|---|
| `nist-nvd-cve-v2` | NIST National Vulnerability Database API v2.0 (`https://services.nvd.nist.gov/rest/json/cves/2.0`) | U.S. Federal Government Work / Public Domain (17 U.S.C. § 105) + NVD API Terms (rate limit & attribution) | `docs/compliance/sources/nist-nvd-cve-v2/` | `CANDIDATE — PENDING_TOS_SNAPSHOT_ARCHIVE` |
| `cisa-kev-catalog` | CISA Known Exploited Vulnerabilities JSON Feed (`https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json`) | U.S. Federal Government Work / Public Domain (17 U.S.C. § 105) | `docs/compliance/sources/cisa-kev-catalog/` | `CANDIDATE — PENDING_TOS_SNAPSHOT_ARCHIVE` |
| `github-releases-ghsa` | GitHub Official REST API — Public OSS Releases & Global Security Advisories (`https://api.github.com/advisories`, selected MIT/Apache-2.0 repo releases) | GitHub API Terms + CC-BY-4.0 (GHSA database) / OSI-approved repo release metadata only (rate-limited, attribution required) | `docs/compliance/sources/github-releases-ghsa/` | `CANDIDATE — PENDING_TOS_SNAPSHOT_ARCHIVE` |
| `arxiv-cc-by-oai` | arXiv API / OAI-PMH (`https://export.arxiv.org/api/query`) — **Filtered Strictly to `CC-BY-4.0` / `CC0` Metadata & Abstracts Only** | Explicit per-record Creative Commons license filter (`CC-BY-4.0`/`CC0` ONLY; non-CC/arXiv-non-exclusive records excluded fail-closed) + arXiv API Terms | `docs/compliance/sources/arxiv-cc-by-oai/` | `CANDIDATE — PENDING_TOS_SNAPSHOT_ARCHIVE` |
| `ietf-rfc-index` | IETF / RFC Editor Official Index (`https://www.rfc-editor.org/rfc-index.xml` / Datatracker API) | IETF Trust Legal Provisions (TLP) — public technical standards metadata & summaries with RFC citation | `docs/compliance/sources/ietf-rfc-index/` | `CANDIDATE — PENDING_TOS_SNAPSHOT_ARCHIVE` |

- **Alternative (Option B):** Founder supplies custom named public source URLs/APIs (either as `PENDING_TOS_SNAPSHOT_ARCHIVE` for `BLK-C01`, OR alongside Founder's already-archived ToS snapshot paths).

### 4.3 `MVP-03` — Frozen Dual-Artifact Deliverable Format Contract (`brief.json` + `brief.md`)
While existing `opc.artifact_version` (SHA-256 immutable), `LocalArtifactStore`, and Console `MarkdownView.tsx` / `FilePreview.tsx` / `DeliverableCard.tsx` individually store and preview both `application/json` and `text/markdown` with **zero new DB tables required**, **`apps/server/src/founder-desk-routes.ts:4917,4958` currently selects one latest `step_result` per step and joins only its single `artifact_id`** (additional media use a separate `media_attachment` path). Therefore, **pair publication, caller retrieval of both `brief.json` and `brief.md` together, and joint SHA-256 cross-reference verification are explicitly M1 follow-on implementation work** (linkable via a verified companion artifact reference or step manifest using existing `opc.artifact_version` + `LocalArtifactStore` with zero new DB tables):

1. **Authoritative Machine-Verifiable Artifact — `brief.json` (`application/json`, RFC 8785 JCS canonicalizable):**
   - `schema_version`: `"opc.mvp.brief.v1"`
   - `brief_id`: UUID v4
   - `topic_domain`: must match signed `MVP-01` (Option A: `"oss-ai-infra-brief"`)
   - `window_utc`: `{ "start": ISO-8601 UTC, "end": ISO-8601 UTC }`
   - `executive_summary`: concise 2–4 sentence synthesis grounded strictly in `items[]`
   - `items[]` (non-empty array; each item MUST include):
     - `item_id`, `headline`, `factual_summary`, `category`, `confidence` (`"HIGH" | "MEDIUM" | "LOW"`), `dedup_cluster_size` (`integer >= 1`)
     - `citations[]` (**mandatory `length >= 1` per item**; each citation MUST include `source_id` [strictly in `MVP-02` allowlist or explicit synthetic fixture tag in M1 offline mode], `canonical_url`, `title`, `published_at_utc`, `retrieved_at_utc`, `license_spdx_or_terms_ref`)
   - `omissions_or_uncertainties[]`: explicit array listing source gaps, rate limits, or unverified claims (never silently omitted)
   - `provenance`: `{ "task_id", "run_id", "step_id", "mode": "offline_synthetic" | "licensed_live", "dataset_or_whitelist_hash", "rubric_hash", "model_versions": [], "generated_at_utc" }`
2. **Paired Human-Readable Artifact — `brief.md` (`text/markdown;charset=utf-8`):**
   - Deterministically rendered from `brief.json` containing: Header & Time Window → Executive Summary → Numbered Fact Bullets with Inline `[Source Title](canonical_url)` + UTC Publication Timestamp + Confidence Badge + Cluster Count → Omissions & Uncertainties → Provenance & SHA-256 Footer (`brief.json` SHA-256 cross-reference).
   - Compatible out-of-the-box with Console `MarkdownView.tsx` (safe `http(s)` links only, zero untrusted `<img>` loading) and `DeliverableCard.tsx` `.md`/`.json` downloads.
3. **Security & Redaction Gate:** Both `brief.json` and `brief.md` must pass `packages/shared/src/redaction.ts` secret/credential checks and `LocalArtifactStore.readVerified()` SHA-256 integrity checks before `VerifyStep` acceptance (`MVP-04` D5 Hard-Fail).
