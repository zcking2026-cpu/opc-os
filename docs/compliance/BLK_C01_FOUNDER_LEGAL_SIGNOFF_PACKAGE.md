# OPC OS — `M1-G07 / BLK-C01` Founder & Legal Compliance Pre-Review Package (All 5 `MVP-02` Candidate Sources)

> [!CAUTION]
> **STRICT COMPLIANCE STATUS: `BLOCKED — PENDING HUMAN FOUNDER / LEGAL SIGN-OFF` (`verified_whitelist_count = 0`)**
> - **Gate / Blocker:** `M1-G07` / `BLK-C01` (`Pre-M1 Hard Gate` per signed Wave 3 `Q-15` & `MVP-02`, [Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md](../governance/Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md))
> - **Pre-Change Verified Baseline SHA:** `5399b5818213b43e1b1e7113b97a2f2adc5028a3` (Remote CI Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199), `2026-12-11T12:27:48Z–12:36:23Z`, 9/9 PASS; this package is layered on top pending post-push CI)
> - **Capture Authority & Agent Boundary (`PRELIMINARY_AGENT_PRE_REVIEW_ONLY`):** All **10** Agent-collected HTML files under `docs/compliance/sources/<source_id>/` are **preliminary pre-review captures collected under the 2026-12-11 Founder M0 Closure Execution Directive** (zero data-feed endpoints fetched, zero Cloudflare bypasses, zero inferred commercial rights) — they are **NOT self-authorizing `BLK-C01` closure evidence** under signed Wave 3 `Q-15` ([`Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md:56`](../governance/Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md#L56) / [`FOUNDER_DECISIONS.md:157`](../governance/FOUNDER_DECISIONS.md#L157)). **Zero sources have been upgraded to `VERIFIED`**, and `verified_whitelist_count` remains **`0`**.
> - **Current Live-Ingestion Block vs. Required `CRAWL_DENIED` Contract:** (a) **Current live-ingestion block** is enforced structurally today by the **absence of any live automated external crawler/ingestion entry point in runtime code** (`NO_LIVE_EXTERNAL_CRAWLER_ENTRYPOINT_IMPLEMENTED`; offline synthetic fixtures only); (b) **`CRAWL_DENIED`** (`DECLARED_CONTRACT_REQUIRED_AT_FIRST_FUTURE_INGESTION_BOUNDARY`) is the **required fail-closed runtime error contract** (`Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md` §3) that **MUST be implemented and tested at the first future M1/M3 ingestion boundary** before any live retrieval is enabled.
> - **No Unauthorized Roster Reduction:** All **5** signed `MVP-02` sources remain intact; any roster reduction requires an explicit Founder decision.

---

## 1. Executive Summary of All 5 Candidate Sources

**Exact Snapshot Completeness Split (`3 + 1 + 1 = 5`):**
- **`3` sources with zero open snapshot gaps** (`blocking_missing_snapshot_count = 0`, `advisory_currency_check_count = 0`): `cisa-kev-catalog`, `github-releases-ghsa`, `arxiv-cc-by-oai`.
- **`1` source with advisory currency check only** (`blocking_missing_snapshot_count = 0`, `advisory_currency_check_count = 1`): `ietf-rfc-index` (archived TLP 5.0 + RFC Editor About; non-blocking advisory HTTP 404 on legacy `rfc-editor.org/copyright/` & **mandatory IETF IPMC currency check before sign-off**).
- **`1` source with a blocking missing snapshot** (`blocking_missing_snapshot_count = 1`, `advisory_currency_check_count = 0`): `nist-nvd-cve-v2` (blocked NVD API Terms of Use requiring human browser save).

| # | `source_id` | Target Endpoint *(NOT Fetched by Agent)* | Preliminary Archived Official Legal Snapshots (`2026-12-11`) | Open Snapshot Gaps (`Blocking` vs. `Advisory`) | Current Legal Status | Key Legal Issues Requiring Human Founder / Legal Decision |
|---:|---|---|---:|---|---|---|
| 1 | **`nist-nvd-cve-v2`** | `https://services.nvd.nist.gov/rest/json/cves/2.0` | `1` (`tos-snapshot-2026-12-11-nist-copyright.html`, `94,062 B`) | **1 BLOCKING Missing Snapshot (`blocking=1, advisory=0`):** `https://nvd.nist.gov/developers/terms-of-use` (Angular SPA + Cloudflare `/cdn-cgi/challenge-platform` on HTTP GET) | **`BLOCKED_MISSING_NVD_API_TOU_SNAPSHOT`** | **(1) Human browser save required** for `https://nvd.nist.gov/developers/terms-of-use` (never bypassed by Agent); (2) confirm CNA/third-party CVE text handling alongside NIST's 17 U.S.C. § 105 + worldwide non-SRD license. |
| 2 | **`cisa-kev-catalog`** | `https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json` | `3` (`cisa-terms-use.html`, `cisa-linking-policy.html`, `cisa-website-policies.html`) | `0` (`blocking=0, advisory=0`) | **`PENDING_HUMAN_LEGAL_REVIEW`** | (1) Confirm neutral factual KEV citation complies with Linking Policy's *"may not be used ... to promote any commercial product or service"*; (2) confirm non-U.S. jurisdiction/foreign-copyright posture (CISA `/terms-use` lacks NIST's explicit foreign-copyright waiver). |
| 3 | **`github-releases-ghsa`** | `https://api.github.com/advisories` (+ selected OSI repos) | `2` (`github-tos.html`, `github-additional-terms.html`) | `0` (`blocking=0, advisory=0`) | **`PENDING_HUMAN_LEGAL_REVIEW`** | (1) GHSA is explicitly **`CC-BY-4.0`** (Effective Aug 27, 2026; attribution via `https://github.com/advisories`); confirm ToS Section H non-resale API boundary; (2) decide whether to restrict to GHSA-only or enumerate a fixed MIT/Apache-2.0 repo allowlist for release notes; (3) exclude user PII. |
| 4 | **`arxiv-cc-by-oai`** | `https://export.arxiv.org/api/query` | `2` (`arxiv-api-tou.html`, `arxiv-license.html`) | `0` (`blocking=0, advisory=0`) | **`PENDING_HUMAN_LEGAL_REVIEW`** | (1) Descriptive metadata (`title`, `abstract`, `authors`, IDs, categories) is explicitly **`CC0 1.0`**; (2) full PDFs/source & non-CC / `CC-BY-NC-*` / `arXiv 1.0` papers MUST stay fail-closed excluded; (3) enforce global hard throttle **<= 1 req / 3s, 1 connection** across all operator machines. |
| 5 | **`ietf-rfc-index`** | `https://www.rfc-editor.org/rfc-index.xml` | `2` (`ietf-tlp-5.html`, `rfc-editor-about.html`) | **1 Advisory Currency Check Only (`blocking=0, advisory=1`):** legacy `https://www.rfc-editor.org/copyright/` returned HTTP 404; `trustee.ietf.org` footer notes transfer to IETF IPMC (**mandatory IPMC currency check before sign-off**) | **`PENDING_HUMAN_LEGAL_REVIEW`** | (1) **Mandatory IETF IPMC currency check:** verify whether IETF IPMC published any successor to TLP 5.0 (Mar 25, 2015 / Sep 21, 2021); (2) TLP 5.0 §3.d.i **withholds derivative-work rights on RFC prose outside IETF Standards Process** — confirm scoping strictly to bibliographic metadata from `rfc-index.xml` + original commentary; (3) confirm pre-2015 / Pre-5378 RFC handling. |

---

## 2. Verifiable SHA-256 Inventory of Preliminary Agent Pre-Review Captures (Machine-Checked by `BLK_C01_REVIEW_MANIFEST.json`)

> **Capture Provenance Notice (`PRELIMINARY_AGENT_PRE_REVIEW_ONLY`):** Every file below was collected by the Agent under the 2026-12-11 Founder M0 Closure Execution Directive strictly as a preliminary pre-review reference — NOT self-authorizing `BLK-C01` closure evidence under signed Wave 3 `Q-15`. Human Founder/Legal MUST complete **Path A** or **Path B** in §3 below before upgrading any source to `VERIFIED`.

| `source_id` | Archived File | Bytes | SHA-256 (Lowercase 64-Hex) | Official Source URL |
|---|---|---:|---|---|
| `nist-nvd-cve-v2` | [`tos-snapshot-2026-12-11-nist-copyright.html`](./sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nist-copyright.html) *(non-legal `<head>` Drupal map widget token redacted for GitHub Push Protection; legal `<body>` untouched; raw HTTP SHA-256 `c31693e3...`, `94062 B`)* | `94035` | `a0742a9d1801677568480c5b5a9ed31feeddbc074796bfd2cea5cb682610115a` | https://www.nist.gov/open/copyright-fair-use-and-licensing-statements-srd-data-software-and-technical-series-publications |
| `cisa-kev-catalog` | [`tos-snapshot-2026-12-11-cisa-terms-use.html`](./sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-terms-use.html) | `55313` | `b6d62935c1f241a01cfc78a12a1ec027ac133384acb39dac8f7c565dde9d9b52` | https://www.cisa.gov/terms-use |
| `cisa-kev-catalog` | [`tos-snapshot-2026-12-11-cisa-linking-policy.html`](./sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-linking-policy.html) | `53632` | `b0705b4393e1049492d43603b78f64b456903361a97421efd634a9042d700d46` | https://www.cisa.gov/linking-policy |
| `cisa-kev-catalog` | [`tos-snapshot-2026-12-11-cisa-website-policies.html`](./sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-website-policies.html) | `61533` | `4c4a0158263e269c0faff5ff499e4f473667b7af8a9021edac329091f674edf3` | https://www.cisa.gov/website-privacy-policy |
| `github-releases-ghsa` | [`tos-snapshot-2026-12-11-github-tos.html`](./sources/github-releases-ghsa/tos-snapshot-2026-12-11-github-tos.html) | `374185` | `945448f1d567ab4f281789711f186657c0b6938bb897c7b9d755802519075e4b` | https://docs.github.com/en/site-policy/github-terms/github-terms-of-service |
| `github-releases-ghsa` | [`tos-snapshot-2026-12-11-github-additional-terms.html`](./sources/github-releases-ghsa/tos-snapshot-2026-12-11-github-additional-terms.html) | `200282` | `23f761b40368f33a995d100384a4e24bc04463e09ba98db4e79f35f8c751f387` | https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features |
| `arxiv-cc-by-oai` | [`tos-snapshot-2026-12-11-arxiv-api-tou.html`](./sources/arxiv-cc-by-oai/tos-snapshot-2026-12-11-arxiv-api-tou.html) | `84988` | `2fe6f8d90802452678a0cd97d9416b9f04fa21faace271773a5aa170ba72e6fd` | https://info.arxiv.org/help/api/tou.html |
| `arxiv-cc-by-oai` | [`tos-snapshot-2026-12-11-arxiv-license.html`](./sources/arxiv-cc-by-oai/tos-snapshot-2026-12-11-arxiv-license.html) | `101096` | `1313b975dfedaa773f87a7330d8ee20f5ebcc4411a6a9398f5cc1a94dcc0c450` | https://info.arxiv.org/help/license/index.html |
| `ietf-rfc-index` | [`tos-snapshot-2026-12-11-ietf-tlp-5.html`](./sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-tlp-5.html) | `71299` | `c2679e5f020e3fc717d44ee4bffd3e650ba0a1df4f2b146a42e03dbe2a201afd` | https://trustee.ietf.org/documents/trust-legal-provisions/tlp-5/ |
| `ietf-rfc-index` | [`tos-snapshot-2026-12-11-rfc-editor-about.html`](./sources/ietf-rfc-index/tos-snapshot-2026-12-11-rfc-editor-about.html) | `86458` | `2628d0860bb761dd158fc00c05ea9c97e9bc7a0185c1c4ba74a2ba65de33cc69` | https://www.rfc-editor.org/about/ |

All 5 structured pending records:
- [`docs/compliance/sources/nist-nvd-cve-v2/source-rights.json`](./sources/nist-nvd-cve-v2/source-rights.json)
- [`docs/compliance/sources/cisa-kev-catalog/source-rights.json`](./sources/cisa-kev-catalog/source-rights.json)
- [`docs/compliance/sources/github-releases-ghsa/source-rights.json`](./sources/github-releases-ghsa/source-rights.json)
- [`docs/compliance/sources/arxiv-cc-by-oai/source-rights.json`](./sources/arxiv-cc-by-oai/source-rights.json)
- [`docs/compliance/sources/ietf-rfc-index/source-rights.json`](./sources/ietf-rfc-index/source-rights.json)

---

## 3. Exact Minimal Human Founder / Legal Actions to Close `BLK-C01` (`M1-G07`)

1. **Choose ONE Mandatory Human Intake Provenance Path (Required Under Signed Wave 3 `Q-15` Before Upgrading Any Source to `VERIFIED` — Leave Unchecked Until Human Founder / Legal Decides):**
   - `[ ]` **Path A (Default under signed Wave 3 `Q-15` — [`Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md:56`](../governance/Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md#L56) / [`FOUNDER_DECISIONS.md:157`](../governance/FOUNDER_DECISIONS.md#L157)):** Independently re-capture and hash every required official legal page in a human browser/session, recording human capture provenance (replacing the preliminary Agent captures); **OR**
   - `[ ]` **Path B (Written Founder `Q-15` Intake Amendment):** Independently verify each preliminary archived file's official URL, legal text, and SHA-256 digest **AND** countersign an explicit written Founder `Q-15` intake-policy amendment accepting those verified captures.
   - **Mandatory Under BOTH Path A and Path B:** Human browser capture + SHA-256 of `https://nvd.nist.gov/developers/terms-of-use` (`nist-nvd-cve-v2`), the IETF IPMC currency check (`ietf-rfc-index`), and committed per-source Founder/Legal sign-offs below remain strictly mandatory.
2. **Save the 1 Blocking Cloudflare-Protected Official Page (`nist-nvd-cve-v2` — Mandatory in BOTH Path A & Path B):** Open https://nvd.nist.gov/developers/terms-of-use in a normal human browser, save the rendered page as PDF or complete HTML into `docs/compliance/sources/nist-nvd-cve-v2/tos-snapshot-YYYY-MM-DD-nvd-api-tou.pdf` (or `.html`), and record its SHA-256 in `nist-nvd-cve-v2/source-rights.json`.
3. **Complete Mandatory IETF IPMC TLP Currency Check (`ietf-rfc-index` — Mandatory in BOTH Path A & Path B):** Confirm whether IETF IPMC has published any TLP version newer than TLP 5.0 (archive and hash it alongside `tos-snapshot-2026-12-11-ietf-tlp-5.html` if so).
4. **Record Explicit Per-Source Human Legal Disposition (All 5 Sources — Mandatory in BOTH Path A & Path B):** For each of the 5 `source-rights.json` files, review `unresolved_legal_questions_for_human_review`, record `commercial_synthesis_permitted`, `verified_by`, `verified_at_utc`, `review_expiry_utc` (<= 180 days), and `human_signoff`, OR record a written Founder roster amendment if any source is rejected/deferred.
5. **Implement & Test `CRAWL_DENIED` Before First Live Ingestion:** Before any future M1/M3 code enables live external retrieval, implement and test the fail-closed `CRAWL_DENIED` allowlist/expiry/checksum gate at the first ingestion boundary (today live ingestion is blocked structurally by the absence of any live external crawler entry point).
6. **Explicit Sign-Off Table (Leave Unchecked Until Human Founder / Legal Signs):**

| `source_id` | Human Founder / Legal Disposition | Signer Name & Role | Date (UTC) | Review Expiry (<= 180d) | Notes / Scope Limits |
|---|---|---|---|---|---|
| `nist-nvd-cve-v2` | `[ ]` APPROVED · `[ ]` REJECTED / DEFERRED | `________________` | `____-__-__` | `____-__-__` | Requires saved NVD API TOU snapshot first |
| `cisa-kev-catalog` | `[ ]` APPROVED · `[ ]` REJECTED / DEFERRED | `________________` | `____-__-__` | `____-__-__` | `________________` |
| `github-releases-ghsa` | `[ ]` APPROVED · `[ ]` REJECTED / DEFERRED | `________________` | `____-__-__` | `____-__-__` | GHSA-only vs OSI repo allowlist |
| `arxiv-cc-by-oai` | `[ ]` APPROVED · `[ ]` REJECTED / DEFERRED | `________________` | `____-__-__` | `____-__-__` | Metadata CC0 + CC-BY/CC0 filter only |
| `ietf-rfc-index` | `[ ]` APPROVED · `[ ]` REJECTED / DEFERRED | `________________` | `____-__-__` | `____-__-__` | Bibliographic metadata only / IPMC check |
