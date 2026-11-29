"""M33 §2 Decision Protocol, §3 Initiative Protocol & §4 Project/Portfolio Lifecycle."""
from __future__ import annotations

import datetime
import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError

_PROJECT_TRANSITIONS: dict[str, set[str]] = {
    "PROPOSED": {"APPROVED", "CLOSING"},
    "APPROVED": {"ACTIVE", "CLOSING"},
    "ACTIVE": {"PAUSED", "CLOSING"},
    "PAUSED": {"ACTIVE", "CLOSING"},
    "CLOSING": {"CLOSED"},
    "CLOSED": set(),
}


# --- M33 §2 Decision Protocol ---
def create_decision_case(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    title: str,
    goal_ref: str,
    options: list[str],
    hard_constraints: list[str],
    deadline: datetime.datetime,
) -> dict[str, Any]:
    require_permission(auth, "governance.decide")
    if len(options) < 2:
        raise OpcError("INVALID_REQUEST", "DecisionCase requires at least 2 options")
    dc_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        guard.conn.execute(
            """
            INSERT INTO opc.decision_case
              (company_id, id, title, goal_ref, owner_id, options, hard_constraints, status, deadline, version)
            VALUES (%s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, 'COLLECTING', %s, 0)
            """,
            (
                guard.company_id, dc_id, title.strip(), goal_ref.strip(),
                auth.principal_id, json.dumps(options), json.dumps(hard_constraints), deadline,
            ),
        )
        guard.record_audit(auth.principal_id, "decision.create", "ALLOW", f"decision:{dc_id}")
        return {"decision_id": str(dc_id), "status": "COLLECTING", "options": options}

    return run_guarded_tx(pool, auth.company_id, _tx)


def submit_decision_opinion(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    decision_id: uuid.UUID,
    model_name: str,
    provider: str,
    option_key: str,
    confidence_bps: int,
    evidence_refs: list[str],
    counterexamples: list[str] | None = None,
    assumptions: list[str] | None = None,
    domain_weight_bps: int = 5000,
) -> dict[str, Any]:
    require_permission(auth, "governance.decide")
    op_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        row = guard.conn.execute(
            "SELECT status, options FROM opc.decision_case WHERE company_id = %s AND id = %s FOR UPDATE",
            (guard.company_id, decision_id),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", "DecisionCase not found")
        if row[0] not in ("COLLECTING", "REVIEWING"):
            raise OpcError("DATA_CONFLICT", f"DecisionCase in status {row[0]} no longer accepts opinions")
        if option_key not in (row[1] or []):
            raise OpcError("INVALID_REQUEST", f"Unknown option_key {option_key!r}")

        guard.conn.execute(
            """
            INSERT INTO opc.decision_opinion
              (company_id, id, decision_id, principal_id, model_name, provider, option_key,
               confidence_bps, domain_weight_bps, evidence_refs, counterexamples, assumptions)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb)
            """,
            (
                guard.company_id, op_id, decision_id, auth.principal_id, model_name, provider,
                option_key, confidence_bps, domain_weight_bps,
                json.dumps(evidence_refs), json.dumps(counterexamples or []), json.dumps(assumptions or []),
            ),
        )
        return {"opinion_id": str(op_id), "decision_id": str(decision_id), "option_key": option_key}

    return run_guarded_tx(pool, auth.company_id, _tx)


def decide_case(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    decision_id: uuid.UUID,
    selected_option: str | None,
    status: str,
    rationale: str,
) -> dict[str, Any]:
    """Finalize DecisionCase while deduplicating same-model opinions (M33 §2: identical models != independent evidence!)."""
    require_permission(auth, "governance.decide")
    if status not in ("APPROVED", "REJECTED", "DEFERRED"):
        raise OpcError("INVALID_REQUEST", f"Invalid final decision status: {status}")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.decision_case WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, decision_id))
            dc = cur.fetchone()
            if dc is None:
                raise OpcError("INVALID_REQUEST", "DecisionCase not found")
            cur.execute(
                "SELECT principal_id, model_name, provider, option_key FROM opc.decision_opinion WHERE company_id = %s AND decision_id = %s",
                (guard.company_id, decision_id),
            )
            opinions = cur.fetchall()

        # Deduplicate opinions by (option_key, provider, model_name) so identical model clones never inflate consensus!
        seen_models_per_option: dict[str, set[tuple[str, str]]] = {}
        for op in opinions:
            seen_models_per_option.setdefault(op["option_key"], set()).add((op["provider"], op["model_name"]))
        indep_votes = {opt: len(models) for opt, models in seen_models_per_option.items()}

        new_ver = int(dc["version"]) + 1
        guard.conn.execute(
            """
            UPDATE opc.decision_case
            SET selected_option = %s, status = %s, decided_by = %s,
                decided_at = clock_timestamp(), decision_rationale = %s, version = %s
            WHERE company_id = %s AND id = %s
            """,
            (selected_option, status, auth.principal_id, rationale, new_ver, guard.company_id, decision_id),
        )
        guard.record_audit(auth.principal_id, "decision.finalize", "ALLOW", f"decision:{decision_id}:{status}:{selected_option}")
        return {
            "decision_id": str(decision_id),
            "status": status,
            "selected_option": selected_option,
            "raw_opinion_count": len(opinions),
            "independent_model_votes": indep_votes,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def record_decision_outcome(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    decision_id: uuid.UUID,
    outcome: dict[str, Any],
) -> dict[str, Any]:
    """Backfill 7/30/90-day actual business outcome without mutating original predictions or opinions."""
    require_permission(auth, "governance.decide")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        row = guard.conn.execute(
            "SELECT outcome_recorded_at, version FROM opc.decision_case WHERE company_id = %s AND id = %s FOR UPDATE",
            (guard.company_id, decision_id),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", "DecisionCase not found")
        if row[0] is not None:
            raise OpcError("DATA_CONFLICT", "Decision outcome already backfilled (immutable calibration record)")
        guard.conn.execute(
            """
            UPDATE opc.decision_case
            SET outcome_backfill = %s::jsonb, outcome_recorded_at = clock_timestamp(), version = version + 1
            WHERE company_id = %s AND id = %s
            """,
            (json.dumps(outcome), guard.company_id, decision_id),
        )
        return {"decision_id": str(decision_id), "outcome_recorded": True}

    return run_guarded_tx(pool, auth.company_id, _tx)


# --- M33 §3 Initiative Protocol ---
def submit_initiative_proposal(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    mission_ref: str,
    trigger_kind: str,
    dedup_key: str,
    derive_depth: int,
    max_derive_depth: int,
    estimated_cost_micro: int,
    min_verification_plan: str,
    cooldown_minutes: int = 60,
    estimated_value_note: str = "",
    evidence_refs: list[str] | None = None,
) -> dict[str, Any]:
    """Bounded proactive work proposal with dedup cooldown and derivation depth cap (prevents work storms)."""
    require_permission(auth, "governance.initiative")
    if derive_depth > max_derive_depth:
        raise OpcError("DATA_CONFLICT", f"Initiative derive_depth={derive_depth} exceeds max_derive_depth={max_derive_depth}")
    prop_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        active_cool = guard.conn.execute(
            """
            SELECT id FROM opc.initiative_proposal
            WHERE company_id = %s AND mission_ref = %s AND dedup_key = %s
              AND status IN ('PROPOSED', 'APPROVED') AND cooldown_until > clock_timestamp()
            LIMIT 1
            """,
            (guard.company_id, mission_ref, dedup_key),
        ).fetchone()
        status = "COOLDOWN_SUPPRESSED" if active_cool is not None else "PROPOSED"
        cd_until = guard.conn.execute(
            "SELECT clock_timestamp() + make_interval(mins => %s)",
            (cooldown_minutes,),
        ).fetchone()[0]
        guard.conn.execute(
            """
            INSERT INTO opc.initiative_proposal
              (company_id, id, mission_ref, trigger_kind, dedup_key, derive_depth, max_derive_depth,
               estimated_cost_micro, estimated_value_note, evidence_refs, min_verification_plan,
               cooldown_until, status, proposed_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s, %s, %s)
            """,
            (
                guard.company_id, prop_id, mission_ref, trigger_kind, dedup_key,
                derive_depth, max_derive_depth, estimated_cost_micro, estimated_value_note,
                json.dumps(evidence_refs or []), min_verification_plan, cd_until, status, auth.principal_id,
            ),
        )
        guard.record_audit(auth.principal_id, "initiative.submit", "ALLOW", f"init:{prop_id}:{status}")
        return {"proposal_id": str(prop_id), "status": status, "dedup_key": dedup_key}

    return run_guarded_tx(pool, auth.company_id, _tx)


def approve_initiative_proposal(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    proposal_id: uuid.UUID,
    deadline: datetime.datetime,
) -> dict[str, Any]:
    """Authorize a proactive InitiativeProposal and spawn a formal DRAFT Task."""
    require_permission(auth, "governance.initiative")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.initiative_proposal WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, proposal_id),
            )
            prop = cur.fetchone()
        if prop is None:
            raise OpcError("INVALID_REQUEST", "Initiative proposal not found")
        if prop["status"] != "PROPOSED":
            raise OpcError("DATA_CONFLICT", f"Initiative proposal in status {prop['status']} cannot be approved")

        task_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.task
              (company_id, id, root_id, parent_id, owner_id, contract_ref, goal_ref, plan_ref, status, version, deadline)
            VALUES (%s, %s, %s, NULL, %s, %s, %s, %s, 'DRAFT', 0, %s)
            """,
            (
                guard.company_id, task_id, task_id, prop["proposed_by"],
                f"init-contract:{proposal_id}", f"goal:{prop['mission_ref']}",
                f"plan:init:{prop['dedup_key']}", deadline,
            ),
        )
        guard.conn.execute(
            """
            UPDATE opc.initiative_proposal
            SET status = 'APPROVED', spawned_task_id = %s, decided_by = %s, decided_at = clock_timestamp()
            WHERE company_id = %s AND id = %s
            """,
            (task_id, auth.principal_id, guard.company_id, proposal_id),
        )
        guard.record_audit(auth.principal_id, "initiative.approve", "ALLOW", f"init:{proposal_id}->task:{task_id}")
        return {"proposal_id": str(proposal_id), "status": "APPROVED", "spawned_task_id": str(task_id)}

    return run_guarded_tx(pool, auth.company_id, _tx)


# --- M33 §4 Project / Portfolio Lifecycle ---
def create_project(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    name: str,
    charter: str,
    org_id: uuid.UUID,
    budget_account_id: uuid.UUID | None = None,
    exit_criteria: dict[str, Any] | None = None,
) -> dict[str, Any]:
    require_permission(auth, "governance.project")
    pid = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        guard.conn.execute(
            """
            INSERT INTO opc.project_record
              (company_id, id, name, charter, owner_id, org_id, budget_account_id, status, exit_criteria, version)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'PROPOSED', %s::jsonb, 0)
            """,
            (
                guard.company_id, pid, name.strip(), charter.strip(),
                auth.principal_id, org_id, budget_account_id, json.dumps(exit_criteria or {}),
            ),
        )
        guard.record_audit(auth.principal_id, "project.create", "ALLOW", f"project:{pid}")
        return {"project_id": str(pid), "name": name.strip(), "status": "PROPOSED"}

    return run_guarded_tx(pool, auth.company_id, _tx)


def transition_project(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    project_id: uuid.UUID,
    new_status: str,
) -> dict[str, Any]:
    """M33 §4 Project state machine; CLOSING -> CLOSED strictly blocked if open CustomerCommitments remain!"""
    require_permission(auth, "governance.project")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        row = guard.conn.execute(
            "SELECT status, version FROM opc.project_record WHERE company_id = %s AND id = %s FOR UPDATE",
            (guard.company_id, project_id),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", "Project not found")
        cur_status, ver = row[0], int(row[1])
        if new_status not in _PROJECT_TRANSITIONS.get(cur_status, set()):
            raise OpcError("DATA_CONFLICT", f"Illegal Project transition {cur_status} -> {new_status}")

        if new_status == "CLOSED":
            open_comms = int(
                guard.conn.execute(
                    """
                    SELECT count(*) FROM opc.customer_commitment
                    WHERE company_id = %s AND project_id = %s AND fulfillment_status = 'ACTIVE'
                    """,
                    (guard.company_id, project_id),
                ).fetchone()[0]
            )
            if open_comms > 0:
                raise OpcError(
                    "DATA_CONFLICT",
                    f"Cannot close project while {open_comms} active customer commitment(s) remain unfulfilled",
                )

        new_ver = ver + 1
        closed_at = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0] if new_status == "CLOSED" else None
        guard.conn.execute(
            """
            UPDATE opc.project_record
            SET status = %s, closed_at = COALESCE(%s, closed_at), version = %s
            WHERE company_id = %s AND id = %s
            """,
            (new_status, closed_at, new_ver, guard.company_id, project_id),
        )
        guard.record_audit(auth.principal_id, "project.transition", "ALLOW", f"project:{project_id}:{cur_status}->{new_status}")
        return {"project_id": str(project_id), "status": new_status, "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)
