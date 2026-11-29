# M0 Freeze Record & Engineering Baseline (PK00–PK03)

**Date:** 2026-11-29  
**Baseline Spec:** `docs/spec-v1.3.2` (OPC OS v1.3.2-draft)  
**Target Environment:** PostgreSQL 16.16 (`pgvector/pgvector:pg16`), Python 3.11.9, FastAPI, psycopg3

## 1. Frozen M0 Architecture & Implementation Decisions

| Item | Decision | Evidence / Reference |
|---|---|---|
| State Authority (ADR-0016) | **PostgreSQL (`opc` schema) is the sole authoritative business state store.** Temporal is NOT introduced in M1. | Verified by `tests/m0/test_g01_migrations.py` (5 migrations, 8/8 spec SQL fixtures PASS on PG 16.16). |
| Architecture Style (ADR-0001/0011) | Modular monolith: Python/FastAPI + PostgreSQL + pluggable Model/MCP adapters. | `pyproject.toml`, `src/opc_os/`. |
| Tenant Isolation (G02 / GOV-007) | `FORCE ROW LEVEL SECURITY` on all tenant tables; runtime roles `opc_app_role` and `opc_readonly_role` have `NOSUPERUSER`, `NOBYPASSRLS`, non-owner; `app.company_id` derived strictly from server Bearer token + transaction-local `SET LOCAL` + pool `RESET ALL`. | Verified by `tests/m0/test_g02_tenant_isolation.py` including 1-connection pool bleed negative test. |
| Model Billing Mode (Founder Directive) | Official API usage extracted directly by Model Gateway from raw provider response × versioned official price catalog (`model_price_catalog`) stored in integer micro-units (`micro-USD`, `micro-CNY`); tokens/requests/gpu-seconds tracked separately. | `migrations/0004_m1_runtime_extensions.sql`, `src/opc_os/billing/pricing.py`. |
| Parent Account Overage Policy | **Single-layer company budget account (`SINGLE_LAYER_ONLY`) enabled by default.** Hierarchical sub-account spending remains gated until Founder explicitly chooses `PARENT_HARD_CAP` or `CHILD_INDEPENDENT`. | `company_constitution.parent_overage_policy`. |
| Canonical Hashing Vectors | Strict UTF-8 sorted-key JSON (`canonical.py`), rejecting `NaN`, `Infinity`, `-Infinity`, and duplicate keys. | Verified by `tests/m0/test_spec_baseline_integrity.py`. |
| Spec Contract Integrity | `check_revision.py` (230 requirements, 18 DAG packages, OpenAPI 3.1, 16 JSON Schemas, 155 state transitions) + 31 reference unit tests executed and verified. | `tests/m0/test_spec_baseline_integrity.py` PASS. |

## 2. M0 Open Items Explicitly Preserved (Not Fabricated)

- **M3 Founder Business Parameters** (`OPEN_QUESTIONS.md` / `MVP_EVIDENCE_CHAIN.md`): target self-media platform, content format, weekly founder minute cap, baseline/closed-loop weeks, per-article review count, experience thresholds, and platform terms verification (Q-15) remain configurable per company and are NOT hardcoded with fake production defaults.
- **Stage 2 / M4 Deferred Scope**: HR dynamic agent spawning (`PK11`), Codex autonomous R&D (`PK13`), and multi-arm causal research (`PK17`) remain out of M1 scope per v1.3 Founder decisions.
- **Q-17 State Machine Sync**: v1.3 capability/experience states (`OBSERVING`/`ESTABLISHED`/`REVOKED`) will be added in M3 (`PK12`/`PK14`) alongside the experience closed-loop schema; M1 strictly enforces the verified 8-entity, 155-transition `STATE_MACHINE.yaml`.
