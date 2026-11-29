# OPC OS M2 Organization, Routing, Compiler & Handover Implementation Plan (PK10 / G17)

> **Goal:** Deliver complete M2 (`PK10` / `G17`) on top of the verified M0+M1 foundation: preset static 3-org hierarchy (`Executive`, `Media`, `CapabilityProcurement`), deterministic Manifest Compiler (`AGT-002`), recursive organization tree with Lowest Common Ancestor (LCA) cross-org `REQUEST` routing (`G17-01..04`), `PlanRevision` redirect (`G17-05`), `reassign` preserving `accountable_owner` (`G17-06`), concurrent CAS `TRANSFER` handover (`G17-07` / `ENG-012`), and S1/S2 cross-root shared service admission & unsubscription.

**Spec:** `docs/spec-v1.3.2/engineering/ORG_CONTROL_CASES.md`, `P1_PROTOCOLS.md`, `SCOPE_AND_SERVICE_ADMISSION.md`, `REWORK_SHARING_HOLDOUT.md`, `modules/03_ORGANIZATION.md`, `modules/04_TASK_PROTOCOL.md`, `modules/06_HR_COMPILER.md`, `modules/33_ORGANIZATION_OPERATIONS.md`.

## Review Focus
1. **Organization tree reparent cycle prevention:** Reparenting an org under its own descendant must be rejected atomically under `company_guard` while incrementing `org_version` on valid reparents.
2. **Compiler permission non-escalation (`AGT-002`):** Compiling a role manifest requesting permissions/capabilities not granted to the principal or referencing a `QUARANTINED` capability MUST fail closed (`PERMISSION_DENIED` / `SECURITY_VIOLATION`); compiling identical inputs MUST yield identical `manifest_hash`.
3. **Missing service REQUIRED vs OPTIONAL & READY/CANCELLED parent guards (`G17-02..04`):** Zero phantom sub-tasks, runs, leases, or reservations; READY blocks admission while required dependency is missing; CANCELLED never mutates.
4. **Concurrent TRANSFER race (`G17-07`):** Two threads accepting competing transfers for the same `expected_task_version` -> strictly 1 switches `task.owner_id`, loser fails with `DATA_CONFLICT`, winning replay returns identical receipt, zero leases issued.
5. **Concurrent S2 shared-service admission race (`S1`/`S2`):** Two threads requesting compatible shared work from distinct roots -> strictly 1 independent service root, 1 `JOINABLE` `shared_service_work`, 2 `ACTIVE` subscriptions; incompatible purpose/rights_generation creates independent roots; cancelling 1 subscriber keeps service alive for remaining subscriber; last exit seals `SEALED`.

## Deliverables
- `migrations/0006_m2_org_and_routing.sql`, `migrations/0007_m2_role_grants.sql`
- `src/opc_os/org/{__init__.py,tree.py,compiler.py,routing.py,control.py,shared_service.py}`
- HTTP routes in `src/opc_os/api/app.py` + `src/opc_os/api/schemas.py`
- Full G17 + S1/S2 test suite in `tests/m2/{test_g17_org_routing.py,test_g17_control_and_transfer.py,test_s1_s2_shared_services.py}`
