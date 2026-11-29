# OPC OS M3 (PK12 + PK14 / G18–G20) Implementation Plan

> **Goal:** Deliver the complete M3 vertical MVP slice: external MCP procurement & sandbox trial + bad-version rollback (`G18` & `G19/FT-16`), Media experience feedback loop with four-level adjustment permissions (`G19` / `M12` / `M20`), comparability-gated before/after evaluation & founder weekly attention governance (`G20`), and the Founder Console API + Web UI (`M27`).

## Milestones & Gates Covered
- **G18 (`PK12` / `M34`)**: Capability acquisition order (Registry hit -> reuse with 0 procurement/0 R&D -> Registry miss -> CapabilityProcurement Agent searches external MCP, runs credential-free sandbox trial, detects/blocks prompt injection & payment requests, registers as `CANDIDATE` blocked from business calls -> Founder approves BEFORE scoped credential grant -> live business invocation with immutable hash/receipt log; Gap-only fallback without Phase-2 Codex dev).
- **G19 (`PK12` / `M12` / `M20`)**:
  - Delivery-to-experience traceability chain (`artifact_id`/`task_id` -> `experience_usage` -> `experience_entry` + `evidence_refs`).
  - Three-state non-deletable experience lifecycle (`OBSERVING`, `ESTABLISHED`, `REVOKED`) enforced by PostgreSQL `BEFORE DELETE` trigger.
  - Four-level adjustment permissions (L1 auto with `ESTABLISHED` only; L2 exploration/bounded ratio with Founder promotion; L3 proposal-only until Founder approval; L4 unconditionally denied including threshold mutation and experience deletion).
  - Degradation detection -> `ESTABLISHED -> REVOKED` + Founder notification + zero subsequent use.
  - **FT-16**: Bad external MCP version quarantine, fallback to verified prior version OR original non-MCP workflow, and item-by-item in-flight Run/Step/Artifact/Action disposition without silent dependency mutation or blind resends.
- **G20 (`PK14` / `M27`)**:
  - Comparability pre-check (`min_weeks_per_phase >= 2`, complete weeks, weekly `qualified_deliverables >= N`, unchanged quality rubric, `|closed_avg - base_avg| <= delta * base_avg`); fails closed as `INSUFFICIENT_EVIDENCE` when violated.
  - Baseline period freezes automatic adjustments.
  - Same-unit billing reconciliation (`known == allocated_net + unallocated_verified_net`), failures in attempt denominator, `UNKNOWN` never counted as success.
  - Pass criterion: traceable experience loop AND strictly lower closed-loop average weekly founder minutes; business metrics reported independently.
  - Founder Console REST API (`/v1/console/*`, `/v1/evolution/*`, `/v1/procurement/*`, `/v1/comparison/*`) + interactive Web UI at `GET /console`.

## Schema Additions (`0008_m3_evolution_and_console.sql`, `0009_m3_role_grants.sql`)
- `opc.experience_threshold_config`
- `opc.experience_entry` (with `BEFORE DELETE` immutability trigger)
- `opc.experience_usage` (immutable)
- `opc.adjustment_proposal`
- `opc.mcp_procurement_record` (with DB CHECK enforcing approval before credential issuance)
- `opc.mcp_invocation_log` (immutable)
- `opc.mcp_rollback_disposition` (immutable)
- `opc.comparison_study` & `opc.comparison_weekly_record`
- `opc.founder_notification`
All 10 tenant tables enable & FORCE Row-Level Security (`tenant_scope` policy) with least-privilege grants for `opc_app_role` and `opc_readonly_role`.
