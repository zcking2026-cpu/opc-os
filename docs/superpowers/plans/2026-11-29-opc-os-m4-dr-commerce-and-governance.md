# OPC OS M4 (PK15 + PK16 / G21–G22) Implementation Plan

> **Goal:** Complete the final M4 verification gates (`G21` Disaster Recovery / Old-Site Fencing / RTO-RPO & `G22` Customer Commitments / Real Revenue vs Simulated / Refunds) plus M33 operational governance (Decision Protocol, Initiative Protocol, Project lifecycle with exit checks).

## Gates & Invariants Covered
- **G21 (`SR-09` / `AC-M24` / `M24` / `M31`)**:
  - Backup manifest capture excluding secret tokens (`event_seq` watermark, artifact hashes, in-flight actions & bills).
  - Monotonic `company_guard.recovery_epoch` enforcement wired directly into `opc.auth_token.issued_recovery_epoch` and `opc.resolve_auth_token()` so bumping `recovery_epoch` immediately invalidates every old-site credential.
  - Unfenced old site keeps system in `READ_ONLY_BLOCKED` (`egress_open = false`).
  - Zero real external writes during recovery replay; late post-backup action receipts & bills reconciled before opening egress; measured `rpo_seconds` & `rto_seconds` recorded.
- **G22 (`AC-M21` / `AC-M22` / `M21` / `M22`)**:
  - Authorized `customer_commitment` creation (unauthorized attempts blocked); org retirement blocked while unfulfilled commitments remain until handover.
  - Strict separation of `ESTIMATED`, `CONTRACTED`, `SETTLED`, `CASH_RECEIVED`, and `is_simulated` forecasts (DB constraint prevents simulated revenue from ever reaching `SETTLED`/`CASH_RECEIVED`; unreceived revenue never increases budget headroom).
  - Refund entries strictly linked to real `CASH_RECEIVED` revenue, unique `refund_receipt_key` preventing duplicate refunds, cumulative refund cap `<= revenue.amount_micro`.
- **M33 Governance (`§2`–`§4`)**:
  - `decision_case` + `decision_opinion` with same-model consensus deduplication and immutable outcome calibration.
  - `initiative_proposal` with dedup key, cooldown window, and max derivation depth.
  - `project_record` lifecycle (`PROPOSED -> APPROVED -> ACTIVE <-> PAUSED -> CLOSING -> CLOSED`) blocking `CLOSED` while open commitments or unresolved actions remain.
