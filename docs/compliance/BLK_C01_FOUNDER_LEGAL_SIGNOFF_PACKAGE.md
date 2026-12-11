# OPC OS — `M1-G07 / BLK-C01` Five-Source Legal Compliance Archive & Founder Path B Sign-Off Record

> **Gate Status (`2026-12-11T15:26:00Z` UTC):** **`CLOSED`** (`CLOSED_FOUNDER_PATH_B_VERIFIED`) — **`verified_whitelist_count = 5`** (`5/5` `MVP-02` candidate sources verified by Founder `zcking2026-cpu` under Path B written `Q-15` intake amendment; review expiry `2027-06-01T00:00:00Z`, `172` days `<= 180`-day cap).
> **Live Ingestion Boundary Preserved (Fail-Closed):** **`automated_ingestion_blocked = true`** (`automated_ingestion_authorized = false` across all 5 sources; structurally zero live external crawler entry points in runtime code; `CRAWL_DENIED` runtime contract remains mandatory before any future M1/M3 live ingestion entry point is activated).
> **Frozen Evaluation Manifest Preserved Untouched:** [`docs/evaluation/PRE_M1_EVALUATION_MANIFEST.json`](../evaluation/PRE_M1_EVALUATION_MANIFEST.json) remains completely immutable (`verified_whitelist_count = 0` historical frozen `BLK-E04b` snapshot); live compliance state is tracked here and in [`BLK_C01_REVIEW_MANIFEST.json`](./BLK_C01_REVIEW_MANIFEST.json) / [`M0_STATUS_INDEX.json`](../governance/M0_STATUS_INDEX.json).
> **Pre-Change Verified CI Baseline:** `27c21694efa93bb82fa2ea79d7cfd1b44a346960` (`feat/v4-realignment-stage0-m0`, Run [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247), **9/9 PASS**; historical `5399b58` / Run `#48782585199`).

---

## 1. Five `MVP-02` Candidate Sources — Complete Roster & Verified Compliance Status (Zero Roster Reduction)

Per [`Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md`](../governance/Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md) §4.2, all 5 signed `MVP-02` sources remain preserved in full with zero roster reduction:

| # | `source_id` | Canonical Endpoint *(Never Fetched by Agent)* | Archived Official Docs | Open Gaps | Legal Review Status | Approved Scope & Binding Conditions |
|---:|---|---|---:|---|---|---|
| 1 | **`nist-nvd-cve-v2`** | `https://services.nvd.nist.gov/rest/json/cves/2.0` | `2` (`nist-copyright.html`, **`nvd-api-tou.pdf`** human capture) | `0` | **`VERIFIED` (`APPROVED`)** | Non-SRD NVD/CVE factual synthesis ONLY; display mandatory notice `"This product uses the NVD API but is not endorsed or certified by the NVD."`; never attribute modified content to NVD; no API key sharing; respect `nvd.nist.gov/developers` limits; factual summaries only for third-party/CNA CVE text. |
| 2 | **`cisa-kev-catalog`** | `https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json` | `3` (`cisa-terms-use.html`, `cisa-linking-policy.html`, `cisa-website-policies.html`) | `0` | **`VERIFIED` (`APPROVED`)** | Neutral factual security citations ONLY; zero commercial promotion, zero implied CISA/DHS endorsement, zero CISA/DHS logos/seals, no verbatim copying of linked third-party vendor advisories; polite polling `<= 1x/hour`. |
| 3 | **`github-releases-ghsa`** | `https://api.github.com/advisories` | `2` (`github-tos.html`, `github-additional-terms.html`) | `0` | **`VERIFIED` (`APPROVED`)** | **STRICTLY GHSA-ONLY (`/advisories`, `CC-BY-4.0`)** per Founder scope selection; attribute via `https://github.com/advisories` (or individual advisory URLs prefixed by it); non-GHSA repository release notes are fail-closed excluded; zero raw API resale & zero user PII (ToS Section H). |
| 4 | **`arxiv-cc-by-oai`** | `https://export.arxiv.org/api/query` | `2` (`arxiv-api-tou.html`, `arxiv-license.html`) | `0` | **`VERIFIED` (`APPROVED`)** | `CC0 1.0` descriptive metadata (`title`, `abstract`, `authors`, IDs, categories) + per-record `CC-BY-4.0`/`CC0-1.0` filter ONLY; full PDFs/source & `CC-BY-NC-*`/`arXiv 1.0` fail-closed excluded; global hard throttle **`<= 1 req / 3s, 1 connection`**. |
| 5 | **`ietf-rfc-index`** | `https://www.rfc-editor.org/rfc-index.xml` | `3` (`ietf-tlp-5.html`, `rfc-editor-about.html`, **`ietf-ipmc-tlp-status.html`**) | `0` | **`VERIFIED` (`APPROVED`)** | **`TLP 5.0 CURRENT_CONFIRMED`** via official IETF IPMC `/tlp/` page (TLP 6.0 still DRAFT with no formally set cut-over date); strictly `rfc-index.xml` bibliographic metadata + independent commentary (zero derivative RFC prose outside IETF Standards Process per TLP 5.0 §3.d.i; pre-2015/Pre-5378 citation-only). |

---

## 2. Verifiable SHA-256 Inventory of All 12 Archived Official Legal Documents (Machine-Checked by CI)

| `source_id` | Archived File | Bytes | SHA-256 (Lowercase 64-Hex) | Official Source URL | Capture / Verification Provenance |
|---|---|---:|---|---|---|
| `nist-nvd-cve-v2` | [`tos-snapshot-2026-12-11-nist-copyright.html`](./sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nist-copyright.html) *(non-legal `<head>` Drupal map widget token redacted for GitHub Push Protection; legal `<body>` untouched; raw HTTP SHA-256 `c31693e3...`, `94062 B`)* | `94035` | `a0742a9d1801677568480c5b5a9ed31feeddbc074796bfd2cea5cb682610115a` | https://www.nist.gov/open/copyright-fair-use-and-licensing-statements-srd-data-software-and-technical-series-publications | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `nist-nvd-cve-v2` | [`tos-snapshot-2026-12-11-nvd-api-tou.pdf`](./sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nvd-api-tou.pdf) *(4-page human browser Print-to-PDF capture; zero Cloudflare bypass)* | `519688` | `16a679da190a08087ee3701a0ba039e19565eaf64b0bf45082f9cfa35f5b61e8` | https://nvd.nist.gov/developers/terms-of-use | **Direct Human Browser Capture** (`zcking2026-cpu`, `2026-12-11T15:11:21Z`) |
| `cisa-kev-catalog` | [`tos-snapshot-2026-12-11-cisa-terms-use.html`](./sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-terms-use.html) | `55313` | `b6d62935c1f241a01cfc78a12a1ec027ac133384acb39dac8f7c565dde9d9b52` | https://www.cisa.gov/terms-use | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `cisa-kev-catalog` | [`tos-snapshot-2026-12-11-cisa-linking-policy.html`](./sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-linking-policy.html) | `53632` | `b0705b4393e1049492d43603b78f64b456903361a97421efd634a9042d700d46` | https://www.cisa.gov/linking-policy | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `cisa-kev-catalog` | [`tos-snapshot-2026-12-11-cisa-website-policies.html`](./sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-website-policies.html) | `61533` | `4c4a0158263e269c0faff5ff499e4f473667b7af8a9021edac329091f674edf3` | https://www.cisa.gov/website-privacy-policy | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `github-releases-ghsa` | [`tos-snapshot-2026-12-11-github-tos.html`](./sources/github-releases-ghsa/tos-snapshot-2026-12-11-github-tos.html) | `374185` | `945448f1d567ab4f281789711f186657c0b6938bb897c7b9d755802519075e4b` | https://docs.github.com/en/site-policy/github-terms/github-terms-of-service | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `github-releases-ghsa` | [`tos-snapshot-2026-12-11-github-additional-terms.html`](./sources/github-releases-ghsa/tos-snapshot-2026-12-11-github-additional-terms.html) | `200282` | `23f761b40368f33a995d100384a4e24bc04463e09ba98db4e79f35f8c751f387` | https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `arxiv-cc-by-oai` | [`tos-snapshot-2026-12-11-arxiv-api-tou.html`](./sources/arxiv-cc-by-oai/tos-snapshot-2026-12-11-arxiv-api-tou.html) | `84988` | `2fe6f8d90802452678a0cd97d9416b9f04fa21faace271773a5aa170ba72e6fd` | https://info.arxiv.org/help/api/tou.html | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `arxiv-cc-by-oai` | [`tos-snapshot-2026-12-11-arxiv-license.html`](./sources/arxiv-cc-by-oai/tos-snapshot-2026-12-11-arxiv-license.html) | `101096` | `1313b975dfedaa773f87a7330d8ee20f5ebcc4411a6a9398f5cc1a94dcc0c450` | https://info.arxiv.org/help/license/index.html | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `ietf-rfc-index` | [`tos-snapshot-2026-12-11-ietf-tlp-5.html`](./sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-tlp-5.html) | `71299` | `c2679e5f020e3fc717d44ee4bffd3e650ba0a1df4f2b146a42e03dbe2a201afd` | https://trustee.ietf.org/documents/trust-legal-provisions/tlp-5/ | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `ietf-rfc-index` | [`tos-snapshot-2026-12-11-rfc-editor-about.html`](./sources/ietf-rfc-index/tos-snapshot-2026-12-11-rfc-editor-about.html) | `86458` | `2628d0860bb761dd158fc00c05ea9c97e9bc7a0185c1c4ba74a2ba65de33cc69` | https://www.rfc-editor.org/about/ | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |
| `ietf-rfc-index` | [`tos-snapshot-2026-12-11-ietf-ipmc-tlp-status.html`](./sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-ipmc-tlp-status.html) *(official IETF IPMC status confirming TLP 6.0 still DRAFT)* | `20097` | `f40669b220d25decd01f6c0f3ef7f597645c12d8d096295f9ccc81aaab0c9ef5` | https://www.ietf-ipm.org/tlp/ | Path B Verified (`zcking2026-cpu`, `2026-12-11T15:26:00Z`) |

All 5 signed structured records:
- [`docs/compliance/sources/nist-nvd-cve-v2/source-rights.json`](./sources/nist-nvd-cve-v2/source-rights.json)
- [`docs/compliance/sources/cisa-kev-catalog/source-rights.json`](./sources/cisa-kev-catalog/source-rights.json)
- [`docs/compliance/sources/github-releases-ghsa/source-rights.json`](./sources/github-releases-ghsa/source-rights.json)
- [`docs/compliance/sources/arxiv-cc-by-oai/source-rights.json`](./sources/arxiv-cc-by-oai/source-rights.json)
- [`docs/compliance/sources/ietf-rfc-index/source-rights.json`](./sources/ietf-rfc-index/source-rights.json)

---

<a id="path-b-q15-intake-amendment-2026-12-11"></a>

## 3. Formal Founder Path B Written `Q-15` Intake Amendment & Five-Source Sign-Off Record (`2026-12-11T15:26:00Z` UTC)

1. **Selected Human Intake Provenance Path (Executed `2026-12-11T15:26:00Z` UTC):**
   - `[ ]` **Path A (Original Wave 3 `Q-15` default — not selected):** Full human re-capture of all 10 preliminary HTML files.
   - `[x]` **Path B (Written Founder `Q-15` Intake Amendment — APPROVED `2026-12-11T15:26:00Z` UTC):** Founder `zcking2026-cpu` explicitly approved this written amendment to [`Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md:56`](../governance/Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md#L56) / [`FOUNDER_DECISIONS.md:157`](../governance/FOUNDER_DECISIONS.md#L157), authorizing the 11 verified official legal HTML snapshots listed in §2 (whose official URLs, legal text, and SHA-256 digests were verified under Founder review) **together with** Founder's direct human browser 4-page PDF capture of `https://nvd.nist.gov/developers/terms-of-use` (`tos-snapshot-2026-12-11-nvd-api-tou.pdf`, `2026-12-11T15:11:21Z` UTC, SHA-256 `16a679da190a08087ee3701a0ba039e19565eaf64b0bf45082f9cfa35f5b61e8`) as formal `BLK-C01` compliance archive evidence.
   - **Honest Non-Fabrication Attestation:** Provenance is explicit human Founder interactive approval in this Antigravity session (`2026-12-11T15:26:00Z` UTC / `23:26+08:00`) paired with Founder's locally saved browser PDF (`2026-12-11T15:11:21Z` UTC); no separate PGP/SSH cryptographic signature is claimed or fabricated.
2. **Mandatory Human Browser Capture (`nist-nvd-cve-v2`):** **COMPLETED** — `tos-snapshot-2026-12-11-nvd-api-tou.pdf` (`519,688 B`, 4 pages rendered verbatim, zero Cloudflare bypass).
3. **Mandatory IETF IPMC TLP Currency Check (`ietf-rfc-index`):** **COMPLETED (`CURRENT_CONFIRMED`)** — `tos-snapshot-2026-12-11-ietf-ipmc-tlp-status.html` (`https://www.ietf-ipm.org/tlp/`) confirms TLP 6.0 remains in DRAFT status with no formally set cut-over date; TLP 5.0 remains effective until next `<= 180`-day review.
4. **Future Live Ingestion Hard Gate Preserved:** Before any future M1/M3 code enables live external retrieval, engineering MUST implement and test the fail-closed `CRAWL_DENIED` allowlist/expiry/checksum gate at the first ingestion boundary (`automated_ingestion_authorized: false`, `automated_ingestion_blocked: true` remain enforced today).
5. **Executed Per-Source Sign-Off Table (`5/5 APPROVED`):**

| `source_id` | Human Founder / Legal Disposition | Signer Name & Role | Date (UTC) | Review Expiry (`<= 180d`) | Binding Scope Limits |
|---|---|---|---|---|---|
| `nist-nvd-cve-v2` | `[x]` **APPROVED** · `[ ]` REJECTED / DEFERRED | `zcking2026-cpu` (`Founder`) | `2026-12-11` | `2027-06-01` | NVD API TOU PDF verified; mandatory attribution/non-endorsement banner; no NVD attribution on modified text; no API key sharing; factual summaries only for third-party/CNA CVE text |
| `cisa-kev-catalog` | `[x]` **APPROVED** · `[ ]` REJECTED / DEFERRED | `zcking2026-cpu` (`Founder`) | `2026-12-11` | `2027-06-01` | Neutral factual security citations only; zero commercial promotion or CISA/DHS logo/endorsement; polite polling `<= 1x/hour` |
| `github-releases-ghsa` | `[x]` **APPROVED** · `[ ]` REJECTED / DEFERRED | `zcking2026-cpu` (`Founder`) | `2026-12-11` | `2027-06-01` | **Strictly GHSA-only (`/advisories`, `CC-BY-4.0`)**; attribute via `https://github.com/advisories`; non-GHSA repo release notes excluded; zero API resale & zero PII |
| `arxiv-cc-by-oai` | `[x]` **APPROVED** · `[ ]` REJECTED / DEFERRED | `zcking2026-cpu` (`Founder`) | `2026-12-11` | `2027-06-01` | `CC0 1.0` descriptive metadata + per-record `CC-BY-4.0`/`CC0-1.0` filter only; full PDFs/source & `CC-BY-NC-*`/`arXiv 1.0` fail-closed excluded; global `<= 1 req / 3s, 1 connection` |
| `ietf-rfc-index` | `[x]` **APPROVED** · `[ ]` REJECTED / DEFERRED | `zcking2026-cpu` (`Founder`) | `2026-12-11` | `2027-06-01` | `TLP 5.0 CURRENT_CONFIRMED` via IPMC `/tlp/` status snapshot; strictly `rfc-index.xml` bibliographic metadata + original commentary; zero derivative RFC prose; pre-2015 citation-only |
