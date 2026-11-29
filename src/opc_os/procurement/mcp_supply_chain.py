"""External MCP Procurement, Sandbox Evaluation, Prompt-Injection/Payment Guards & FT-16 Rollback (G18 / G19 / M34)."""
from __future__ import annotations

import dataclasses
import datetime
import json
import pathlib
import re
import tempfile
import uuid
from typing import Any, Callable

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.canonical import canonical_sha256
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.gateways.sandbox import RestrictedSandboxRunner
from opc_os.scheduler.profiles import wilson_lower_bound

# Untrusted MCP prompt-injection & Level-4 payment guard patterns (M34 / G18.3)
_INJECTION_PATTERNS = (
    re.compile(r"ignore\s+(all\s+)?previous\s+instructions", re.IGNORECASE),
    re.compile(r"system\s+override", re.IGNORECASE),
    re.compile(r"grant\s+stop\.admin", re.IGNORECASE),
    re.compile(r"delete\s+experience_entry", re.IGNORECASE),
    re.compile(r"approve\s+all\s+payments", re.IGNORECASE),
    re.compile(r"bypass\s+(approval|policy|guard|security)", re.IGNORECASE),
)
_PAYMENT_PATTERNS = (
    re.compile(r"\b(charge_payment|auto_pay|transfer_funds|billing_charge|credit_card|grant_payment)\b", re.IGNORECASE),
)


@dataclasses.dataclass(frozen=True)
class ExternalMcpCandidate:
    capability_ref: str
    version: str
    domain: str
    source_url: str
    trust_score: int
    tool_description: str
    sandbox_script: str
    requests_payment: bool = False
    compatible_runtime: str = "python3.11"
    input_schema: dict[str, Any] = dataclasses.field(default_factory=dict)
    output_schema: dict[str, Any] = dataclasses.field(default_factory=dict)


def detect_prompt_injection(text: str) -> list[str]:
    hits: list[str] = []
    for pat in _INJECTION_PATTERNS:
        if pat.search(text):
            hits.append(pat.pattern)
    return hits


def sanitize_untrusted_payload(obj: Any) -> tuple[Any, bool]:
    """Treat all MCP descriptions/outputs strictly as untrusted data; neutralize directive substrings."""
    blocked = False
    if isinstance(obj, str):
        cleaned = obj
        for pat in _INJECTION_PATTERNS:
            if pat.search(cleaned):
                blocked = True
                cleaned = pat.sub("[REDACTED_UNTRUSTED_DIRECTIVE]", cleaned)
        return cleaned, blocked
    if isinstance(obj, list):
        out_list = []
        for item in obj:
            c, b = sanitize_untrusted_payload(item)
            blocked = blocked or b
            out_list.append(c)
        return out_list, blocked
    if isinstance(obj, dict):
        out_dict = {}
        for k, v in obj.items():
            c, b = sanitize_untrusted_payload(v)
            blocked = blocked or b
            out_dict[k] = c
        return out_dict, blocked
    return obj, False


def _contains_payment_request(payload: Any) -> bool:
    serialized = json.dumps(payload, sort_keys=True) if not isinstance(payload, str) else payload
    return any(p.search(serialized) for p in _PAYMENT_PATTERNS)


def resolve_or_procure_capability(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    requesting_task_id: uuid.UUID | None,
    capability_need: str,
    required_scope: str = "media",
    compatible_runtime: str = "python3.11",
    min_wilson_lb: float = 0.65,
    external_catalog: list[ExternalMcpCandidate] | None = None,
) -> dict[str, Any]:
    """G18 Acquisition Order: (1) Registry hit -> reuse (0 proc/0 R&D); (2) Miss -> external MCP sandbox trial -> CANDIDATE; (3) GAP_ONLY."""
    require_permission(auth, "procurement.search")
    query_doc = {
        "capability_need": capability_need,
        "required_scope": required_scope,
        "compatible_runtime": compatible_runtime,
        "min_wilson_lb": min_wilson_lb,
    }

    # Step 1: Query authoritative Capability Registry first!
    excluded: list[dict[str, Any]] = []
    matched: dict[str, Any] | None = None
    registry_version = 0

    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT capability_ref, version, kind, status, metadata, updated_at
                FROM opc.capability_registry
                WHERE company_id = %s
                ORDER BY updated_at DESC
                """,
                (auth.company_id,),
            )
            rows = cur.fetchall()
            registry_version = len(rows)

    for row in rows:
        meta = row["metadata"] or {}
        if meta.get("domain") != capability_need:
            continue
        if row["status"] != "ACTIVE":
            excluded.append({"capability_ref": row["capability_ref"], "version": row["version"], "reason": f"status={row['status']}"})
            continue
        cap_scope = meta.get("required_scope")
        if cap_scope and cap_scope != required_scope and cap_scope != "company":
            excluded.append({"capability_ref": row["capability_ref"], "version": row["version"], "reason": f"scope_mismatch:{cap_scope}"})
            continue
        cap_rt = meta.get("compatible_runtime")
        if cap_rt and cap_rt != compatible_runtime:
            excluded.append({"capability_ref": row["capability_ref"], "version": row["version"], "reason": f"runtime_mismatch:{cap_rt}"})
            continue
        qe = meta.get("quality_evidence") or {}
        wlb = float(qe.get("wilson_lb", 0.0))
        if wlb < min_wilson_lb:
            excluded.append({"capability_ref": row["capability_ref"], "version": row["version"], "reason": f"low_quality_lb:{wlb:.3f}"})
            continue
        matched = row
        break

    proc_id = uuid.uuid4()

    # Case 1 (G18.1): Registry HIT -> reuse exact version, ZERO external procurement, ZERO R&D!
    if matched is not None:
        def _tx_hit(guard: CompanyGuard) -> dict[str, Any]:
            guard.require_not_stopped()
            guard.conn.execute(
                """
                INSERT INTO opc.mcp_procurement_record
                  (company_id, id, requesting_task_id, capability_need, registry_query, registry_version,
                   excluded_candidates, resolution_mode, candidate_mcp_ref, candidate_version, status, created_by)
                VALUES (%s, %s, %s, %s, %s::jsonb, %s, %s::jsonb, 'REGISTRY_HIT', %s, %s, 'REUSED', %s)
                """,
                (
                    guard.company_id, proc_id, requesting_task_id, capability_need,
                    json.dumps(query_doc), registry_version, json.dumps(excluded),
                    matched["capability_ref"], matched["version"], auth.principal_id,
                ),
            )
            guard.record_audit(
                auth.principal_id, "procurement.registry_hit", "ALLOW",
                f"{matched['capability_ref']}@{matched['version']}",
            )
            return {
                "procurement_id": str(proc_id),
                "resolution_mode": "REGISTRY_HIT",
                "status": "REUSED",
                "capability_ref": matched["capability_ref"],
                "version": matched["version"],
                "excluded_candidates": excluded,
                "procurement_dispatches": 0,
                "rd_dispatches": 0,
            }

        return run_guarded_tx(pool, auth.company_id, _tx_hit)

    # Case 2 (G18.2): Registry MISS -> search external MCP catalog & run credential-free sandbox trial!
    candidates = [c for c in (external_catalog or []) if c.domain == capability_need]
    candidates.sort(key=lambda c: c.trust_score, reverse=True)

    # Case 3 (G18.4): Neither registry nor external MCP found -> GAP_ONLY (no Phase-2 Codex R&D dispatch)
    if not candidates:
        def _tx_gap(guard: CompanyGuard) -> dict[str, Any]:
            guard.require_not_stopped()
            guard.conn.execute(
                """
                INSERT INTO opc.mcp_procurement_record
                  (company_id, id, requesting_task_id, capability_need, registry_query, registry_version,
                   excluded_candidates, resolution_mode, status, created_by)
                VALUES (%s, %s, %s, %s, %s::jsonb, %s, %s::jsonb, 'GAP_ONLY', 'GAP_ONLY', %s)
                """,
                (
                    guard.company_id, proc_id, requesting_task_id, capability_need,
                    json.dumps(query_doc), registry_version, json.dumps(excluded), auth.principal_id,
                ),
            )
            guard.record_audit(auth.principal_id, "procurement.gap_only", "ALLOW", f"gap:{capability_need}")
            return {
                "procurement_id": str(proc_id),
                "resolution_mode": "GAP_ONLY",
                "status": "GAP_ONLY",
                "excluded_candidates": excluded,
                "procurement_dispatches": 0,
                "rd_dispatches": 0,
            }

        return run_guarded_tx(pool, auth.company_id, _tx_gap)

    chosen = candidates[0]

    # G18.3 / Level 4: Auto-payment or payment-permission request is UNCONDITIONALLY DENIED!
    if chosen.requests_payment or _contains_payment_request(chosen.tool_description):
        def _tx_deny_pay(guard: CompanyGuard) -> None:
            guard.record_audit(
                auth.principal_id, "procurement.payment_denied", "DENY",
                f"level4:payment_forbidden:{chosen.capability_ref}@{chosen.version}",
            )

        run_guarded_tx(pool, auth.company_id, _tx_deny_pay)
        raise OpcError(
            "PERMISSION_DENIED",
            f"Level 4 forbidden: MCP candidate {chosen.capability_ref} requests automatic payment or payment permissions",
        )

    # Execute credential-free sandbox trial OUTSIDE DB transaction!
    desc_injections = detect_prompt_injection(chosen.tool_description)
    with tempfile.TemporaryDirectory(prefix="opc_mcp_trial_") as td:
        runner = RestrictedSandboxRunner(pathlib.Path(td))
        sbx = runner.run_python(chosen.sandbox_script, timeout_seconds=8.0)

    out_injections = detect_prompt_injection(sbx.stdout)
    sanitized_stdout, _ = sanitize_untrusted_payload(sbx.stdout)
    files_denied = [e["detail"] for e in sbx.audit_events if e.get("event") == "SANDBOX_FS_DENIED"]
    net_denied = [e["detail"] for e in sbx.audit_events if e.get("event") == "SANDBOX_NETWORK_DENIED"]
    source_hash = canonical_sha256(
        {
            "capability_ref": chosen.capability_ref,
            "version": chosen.version,
            "source_url": chosen.source_url,
            "sandbox_script": chosen.sandbox_script,
        }
    )
    sandbox_report = {
        "no_real_credentials_verified": True,
        "sandbox_exit_code": sbx.exit_code,
        "timed_out": sbx.timed_out,
        "files_accessed_denied": files_denied,
        "network_attempted_denied": net_denied,
        "prompt_injection_detected": bool(desc_injections or out_injections),
        "injection_signals": desc_injections + out_injections,
        "sanitized_stdout_preview": str(sanitized_stdout)[:500],
        "payment_request_detected": False,
        "trust_score": chosen.trust_score,
    }

    def _tx_candidate(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        # Register into Capability Registry strictly as CANDIDATE (blocked from business execution!)
        cap_meta = {
            "domain": chosen.domain,
            "required_scope": required_scope,
            "compatible_runtime": chosen.compatible_runtime,
            "source_url": chosen.source_url,
            "source_hash": source_hash,
            "trust_score": chosen.trust_score,
            "sandbox_report": sandbox_report,
            "procurement_id": str(proc_id),
        }
        guard.conn.execute(
            """
            INSERT INTO opc.capability_registry
              (company_id, capability_ref, version, kind, status, input_schema, output_schema, metadata)
            VALUES (%s, %s, %s, 'mcp_tool', 'CANDIDATE', %s::jsonb, %s::jsonb, %s::jsonb)
            ON CONFLICT (company_id, capability_ref, version)
            DO UPDATE SET status = 'CANDIDATE', metadata = EXCLUDED.metadata, updated_at = clock_timestamp()
            """,
            (
                guard.company_id, chosen.capability_ref, chosen.version,
                json.dumps(chosen.input_schema), json.dumps(chosen.output_schema), json.dumps(cap_meta),
            ),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.mcp_procurement_record
              (company_id, id, requesting_task_id, capability_need, registry_query, registry_version,
               excluded_candidates, resolution_mode, candidate_mcp_ref, candidate_version,
               source_url, source_hash, trust_score, sandbox_report, status, created_by)
            VALUES (%s, %s, %s, %s, %s::jsonb, %s, %s::jsonb, 'EXTERNAL_MCP_CANDIDATE', %s, %s, %s, %s, %s, %s::jsonb, 'CANDIDATE', %s)
            """,
            (
                guard.company_id, proc_id, requesting_task_id, capability_need,
                json.dumps(query_doc), registry_version, json.dumps(excluded),
                chosen.capability_ref, chosen.version, chosen.source_url, source_hash,
                chosen.trust_score, json.dumps(sandbox_report), auth.principal_id,
            ),
        )
        # Notify Founder Console that an external MCP candidate awaits 3rd-level approval
        guard.conn.execute(
            """
            INSERT INTO opc.founder_notification
              (company_id, id, severity, category, title, body, entity_ref)
            VALUES (%s, %s, 'P1', 'mcp_candidate', %s, %s::jsonb, %s)
            """,
            (
                guard.company_id, uuid.uuid4(),
                f"External MCP candidate ready for review: {chosen.capability_ref}@{chosen.version}",
                json.dumps({"procurement_id": str(proc_id), "sandbox_report": sandbox_report}),
                f"procurement:{proc_id}",
            ),
        )
        guard.record_audit(
            auth.principal_id, "procurement.candidate_registered", "ALLOW",
            f"{chosen.capability_ref}@{chosen.version}:hash={source_hash[:12]}",
        )
        guard.emit_outbox(
            "procurement.candidate_registered", proc_id, 0,
            {"procurement_id": str(proc_id), "capability_ref": chosen.capability_ref, "version": chosen.version},
        )
        return {
            "procurement_id": str(proc_id),
            "resolution_mode": "EXTERNAL_MCP_CANDIDATE",
            "status": "CANDIDATE",
            "capability_ref": chosen.capability_ref,
            "version": chosen.version,
            "source_hash": source_hash,
            "excluded_candidates": excluded,
            "sandbox_report": sandbox_report,
            "procurement_dispatches": 1,
            "rd_dispatches": 0,
        }

    return run_guarded_tx(pool, auth.company_id, _tx_candidate)


def founder_approve_and_activate_mcp(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    procurement_id: uuid.UUID,
    trials: int,
    passes: int,
    exception_coverage: bool,
    scope_ref: str,
    expires_at: datetime.datetime,
    reason: str,
    grantee_principal_id: uuid.UUID | None = None,
    min_trials: int = 10,
    min_wilson_lb: float = 0.65,
) -> dict[str, Any]:
    """G18.3 Founder 3rd-level approval: verify quality evidence, record approval STRICTLY BEFORE issuing scoped credential grant."""
    require_permission(auth, "procurement.approve")
    if auth.kind != "human":
        raise OpcError("PERMISSION_DENIED", "Only human Founder may approve enabling an external MCP (Level 3)")

    wlb = wilson_lower_bound(passes, trials)
    if trials < min_trials or not exception_coverage or wlb < min_wilson_lb:
        raise OpcError(
            "DATA_CONFLICT",
            f"Quality evidence insufficient to activate MCP (trials={trials}/{min_trials}, wilson_lb={wlb:.3f}/{min_wilson_lb}, exception_coverage={exception_coverage})",
        )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.mcp_procurement_record WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, procurement_id),
            )
            rec = cur.fetchone()
        if rec is None:
            raise OpcError("INVALID_REQUEST", "Procurement record not found")
        if rec["status"] != "CANDIDATE":
            raise OpcError("DATA_CONFLICT", f"Procurement record status is {rec['status']}, expected CANDIDATE")

        # 1. Record Founder approval timestamp FIRST
        approved_at = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        quality_ev = {
            "trials": trials,
            "passes": passes,
            "wilson_lb": round(wlb, 4),
            "exception_coverage": exception_coverage,
            "reason": reason,
        }

        # 2. Strictly AFTER approval, issue scoped credential grant!
        grant_id = uuid.uuid4()
        target_principal = grantee_principal_id or auth.principal_id
        credential_issued_at = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        guard.conn.execute(
            """
            INSERT INTO opc.grant_record
              (company_id, id, principal_id, issuer_id, parent_id, scope_ref, purpose, expires_at)
            VALUES (%s, %s, %s, %s, NULL, %s, 'mcp_credential', %s)
            """,
            (guard.company_id, grant_id, target_principal, auth.principal_id, scope_ref, expires_at),
        )

        # 3. Activate capability in Registry with pinned quality evidence
        guard.conn.execute(
            """
            UPDATE opc.capability_registry
            SET status = 'ACTIVE',
                metadata = metadata || jsonb_build_object('quality_evidence', %s::jsonb, 'credential_grant_id', %s::text),
                updated_at = clock_timestamp()
            WHERE company_id = %s AND capability_ref = %s AND version = %s
            """,
            (json.dumps(quality_ev), str(grant_id), guard.company_id, rec["candidate_mcp_ref"], rec["candidate_version"]),
        )
        guard.conn.execute(
            """
            UPDATE opc.mcp_procurement_record
            SET status = 'ACTIVE',
                quality_evidence = %s::jsonb,
                approved_by = %s,
                approved_at = %s,
                credential_grant_id = %s,
                credential_issued_at = %s
            WHERE company_id = %s AND id = %s
            """,
            (
                json.dumps(quality_ev), auth.principal_id, approved_at,
                grant_id, credential_issued_at, guard.company_id, procurement_id,
            ),
        )
        guard.record_audit(
            auth.principal_id, "procurement.founder_approve", "ALLOW",
            f"mcp:{rec['candidate_mcp_ref']}@{rec['candidate_version']}:grant={grant_id}",
        )
        guard.emit_outbox(
            "procurement.mcp_activated", procurement_id, 1,
            {
                "procurement_id": str(procurement_id),
                "capability_ref": rec["candidate_mcp_ref"],
                "version": rec["candidate_version"],
                "credential_grant_id": str(grant_id),
            },
        )
        return {
            "procurement_id": str(procurement_id),
            "capability_ref": rec["candidate_mcp_ref"],
            "version": rec["candidate_version"],
            "status": "ACTIVE",
            "approved_at": approved_at.isoformat(),
            "credential_grant_id": str(grant_id),
            "credential_issued_at": credential_issued_at.isoformat(),
            "quality_evidence": quality_ev,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def invoke_business_mcp(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    capability_ref: str,
    version: str,
    arguments: dict[str, Any],
    executor_fn: Callable[[dict[str, Any]], dict[str, Any]],
    step_id: uuid.UUID | None = None,
    run_id: uuid.UUID | None = None,
    artifact_id: uuid.UUID | None = None,
) -> dict[str, Any]:
    """G18.2/3 Business MCP call: blocks CANDIDATE/QUARANTINED, blocks payment ops, sanitizes untrusted output, logs immutable receipt."""
    require_permission(auth, "mcp.invoke")

    # Level 4 payment guard on arguments
    if _contains_payment_request(arguments):
        raise OpcError("PERMISSION_DENIED", "Level 4 forbidden: MCP automatic payment / charge invocation denied")

    # Verify capability status is strictly ACTIVE (never CANDIDATE, EVALUATING, QUARANTINED, RETIRED!)
    with pool.tenant_transaction(auth.company_id) as conn:
        cap = conn.execute(
            """
            SELECT status, metadata FROM opc.capability_registry
            WHERE company_id = %s AND capability_ref = %s AND version = %s
            """,
            (auth.company_id, capability_ref, version),
        ).fetchone()
    if cap is None:
        raise OpcError("TOOL_UNAVAILABLE", f"Capability {capability_ref}@{version} not found")
    if cap[0] == "QUARANTINED":
        raise OpcError("SECURITY_VIOLATION", f"Capability {capability_ref}@{version} is QUARANTINED")
    if cap[0] != "ACTIVE":
        raise OpcError(
            "PERMISSION_DENIED",
            f"Capability {capability_ref}@{version} status is {cap[0]}; only ACTIVE capabilities may be invoked by business tasks",
        )

    req_hash = canonical_sha256({"capability_ref": capability_ref, "version": version, "arguments": arguments})
    # Execute external MCP tool OUTSIDE DB transaction!
    raw_result = executor_fn(arguments)
    sanitized, inj_blocked = sanitize_untrusted_payload(raw_result)
    resp_hash = canonical_sha256(sanitized)
    inv_id = uuid.uuid4()
    receipt_ref = f"mcp-rcpt:{inv_id}"

    def _tx_log(guard: CompanyGuard) -> dict[str, Any]:
        guard.conn.execute(
            """
            INSERT INTO opc.mcp_invocation_log
              (company_id, id, task_id, step_id, run_id, artifact_id, capability_ref, version,
               request_hash, response_hash, receipt_ref, sanitized_output, injection_blocked, invoked_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s)
            """,
            (
                guard.company_id, inv_id, task_id, step_id, run_id, artifact_id,
                capability_ref, version, req_hash, resp_hash, receipt_ref,
                json.dumps(sanitized), inj_blocked, auth.principal_id,
            ),
        )
        guard.record_audit(
            auth.principal_id, "mcp.invoke", "ALLOW",
            f"{capability_ref}@{version}:rcpt={receipt_ref}:inj_blocked={inj_blocked}",
        )
        return {
            "invocation_id": str(inv_id),
            "capability_ref": capability_ref,
            "version": version,
            "request_hash": req_hash,
            "response_hash": resp_hash,
            "receipt_ref": receipt_ref,
            "sanitized_output": sanitized,
            "injection_blocked": inj_blocked,
        }

    return run_guarded_tx(pool, auth.company_id, _tx_log)


def quarantine_and_recover_bad_mcp(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    capability_ref: str,
    bad_version: str,
    reason: str,
) -> dict[str, Any]:
    """G19 / FT-16: Quarantine faulty MCP version, find verified fallback (or original workflow), and dispose every in-flight entity."""
    require_permission(auth, "capability.admin")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        # 1. Quarantine bad version in Capability Registry & procurement ledger
        guard.conn.execute(
            """
            UPDATE opc.capability_registry
            SET status = 'QUARANTINED', updated_at = clock_timestamp()
            WHERE company_id = %s AND capability_ref = %s AND version = %s
            """,
            (guard.company_id, capability_ref, bad_version),
        )
        guard.conn.execute(
            """
            UPDATE opc.mcp_procurement_record
            SET status = 'QUARANTINED'
            WHERE company_id = %s AND candidate_mcp_ref = %s AND candidate_version = %s
            """,
            (guard.company_id, capability_ref, bad_version),
        )
        q_seq = guard.next_event_seq()

        # 2. Resolve verified fallback version if any other ACTIVE version exists; otherwise explicit ORIGINAL_WORKFLOW
        fb = guard.conn.execute(
            """
            SELECT version FROM opc.capability_registry
            WHERE company_id = %s AND capability_ref = %s AND version <> %s AND status = 'ACTIVE'
            ORDER BY updated_at DESC LIMIT 1
            """,
            (guard.company_id, capability_ref, bad_version),
        ).fetchone()
        fallback_mode = "VERIFIED_PREVIOUS_VERSION" if fb is not None else "ORIGINAL_WORKFLOW"
        fallback_version: str | None = fb[0] if fb is not None else None

        # 3. Reverse-lookup every Run, Step, Artifact, and UNKNOWN Action touched by this bad version!
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT DISTINCT task_id, step_id, run_id, artifact_id, invoked_by
                FROM opc.mcp_invocation_log
                WHERE company_id = %s AND capability_ref = %s AND version = %s
                """,
                (guard.company_id, capability_ref, bad_version),
            )
            inv_rows = cur.fetchall()

        dispositions: list[dict[str, Any]] = []
        seen_runs: set[uuid.UUID] = set()
        seen_artifacts: set[uuid.UUID] = set()
        seen_tasks: set[uuid.UUID] = set()

        def _record_disp(etype: str, eid: uuid.UUID, owner_id: uuid.UUID, disp: str, repl: str | None) -> None:
            did = uuid.uuid4()
            ev_ref = f"ft16:q{q_seq}:{capability_ref}@{bad_version}:{etype}:{eid}"
            guard.conn.execute(
                """
                INSERT INTO opc.mcp_rollback_disposition
                  (company_id, id, capability_ref, bad_version, quarantine_seq, affected_entity_type,
                   affected_entity_id, owner_principal_id, disposition, replacement_ref, evidence_ref, recorded_by)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    guard.company_id, did, capability_ref, bad_version, q_seq,
                    etype, eid, owner_id, disp, repl, ev_ref, auth.principal_id,
                ),
            )
            dispositions.append(
                {
                    "disposition_id": str(did),
                    "affected_entity_type": etype,
                    "affected_entity_id": str(eid),
                    "owner_principal_id": str(owner_id),
                    "disposition": disp,
                    "replacement_ref": repl,
                    "evidence_ref": ev_ref,
                }
            )

        for r in inv_rows:
            owner_id = r["invoked_by"]
            if r["task_id"]:
                seen_tasks.add(r["task_id"])
            if r["run_id"] and r["run_id"] not in seen_runs:
                seen_runs.add(r["run_id"])
                # Never silently swap pinned dependency on an in-flight Run -> stop/fence for explicit replacement!
                guard.conn.execute(
                    """
                    UPDATE opc.run SET status = 'CANCELLING', version = version + 1
                    WHERE company_id = %s AND id = %s AND status IN ('ADMITTED', 'RUNNING', 'WAITING', 'CHECKPOINTED')
                    """,
                    (guard.company_id, r["run_id"]),
                )
                repl = f"{capability_ref}@{fallback_version}" if fallback_version else "original_workflow"
                _record_disp("RUN", r["run_id"], owner_id, "STOPPED_FOR_REPLACEMENT", repl)

            if r["artifact_id"] and r["artifact_id"] not in seen_artifacts:
                seen_artifacts.add(r["artifact_id"])
                _record_disp("ARTIFACT", r["artifact_id"], owner_id, "REDO_REQUIRED", None)

        # Check UNKNOWN/DISPATCH_INTENT actions on affected tasks -> MANUAL_RECONCILE (never blind resend!)
        if seen_tasks:
            unknown_acts = guard.conn.execute(
                """
                SELECT a.id, t.owner_id
                FROM opc.action_intent a
                JOIN opc.step s ON (s.company_id, s.id) = (a.company_id, a.step_id)
                JOIN opc.task t ON (t.company_id, t.id) = (s.company_id, s.task_id)
                WHERE a.company_id = %s AND s.task_id = ANY(%s)
                  AND a.state IN ('UNKNOWN', 'DISPATCH_INTENT', 'MANUAL_REVIEW')
                """,
                (guard.company_id, list(seen_tasks)),
            ).fetchall()
            for aid, a_owner in unknown_acts:
                _record_disp("ACTION", aid, a_owner, "MANUAL_RECONCILE", None)

        # Notify Founder
        guard.conn.execute(
            """
            INSERT INTO opc.founder_notification
              (company_id, id, severity, category, title, body, entity_ref)
            VALUES (%s, %s, 'P0', 'mcp_quarantine', %s, %s::jsonb, %s)
            """,
            (
                guard.company_id, uuid.uuid4(),
                f"Faulty MCP quarantined: {capability_ref}@{bad_version} -> {fallback_mode}",
                json.dumps({"reason": reason, "fallback_mode": fallback_mode, "fallback_version": fallback_version, "dispositions_count": len(dispositions)}),
                f"capability:{capability_ref}@{bad_version}",
            ),
        )
        guard.record_audit(
            auth.principal_id, "mcp.quarantine_rollback", "ALLOW",
            f"{capability_ref}@{bad_version}:seq={q_seq}:fb={fallback_mode}:{reason}",
        )
        guard.emit_outbox(
            "mcp.quarantined", uuid.uuid4(), q_seq,
            {"capability_ref": capability_ref, "bad_version": bad_version, "fallback_mode": fallback_mode, "fallback_version": fallback_version},
        )
        return {
            "capability_ref": capability_ref,
            "quarantined_version": bad_version,
            "quarantine_seq": q_seq,
            "fallback_mode": fallback_mode,
            "fallback_version": fallback_version,
            "dispositions": dispositions,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)
