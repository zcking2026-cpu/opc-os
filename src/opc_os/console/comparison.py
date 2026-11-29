"""G20 Comparability Pre-Check, Before/After Evaluation, Billing Disclosure & Over-Cap Simplification Proposals."""
from __future__ import annotations

import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def create_comparison_study(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    name: str,
    account_ref: str,
    deliverable_category: str,
    quality_rubric_version: str,
    min_weekly_deliverables: int,
    max_relative_delta_bps: int,
    min_weeks_per_phase: int = 2,
    cost_unit: str = "micro-USD",
    weekly_founder_minutes_cap: int = 60,
    minutes_method_ref: str = "console_timer:v1",
) -> dict[str, Any]:
    """Freeze G20 comparability parameters before starting Baseline & Closed-Loop measurement."""
    require_permission(auth, "comparison.admin")
    if min_weekly_deliverables <= 0:
        raise OpcError("INVALID_REQUEST", "min_weekly_deliverables (N) must be > 0")
    if not (0 <= max_relative_delta_bps < 10000):
        raise OpcError("INVALID_REQUEST", "max_relative_delta_bps must be in [0, 10000)")
    if min_weeks_per_phase < 2:
        raise OpcError("INVALID_REQUEST", "G20 requires at least 2 complete weeks per phase")
    study_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.conn.execute(
            """
            INSERT INTO opc.comparison_study
              (company_id, id, name, account_ref, deliverable_category, quality_rubric_version,
               min_weekly_deliverables, max_relative_delta_bps, min_weeks_per_phase,
               cost_unit, weekly_founder_minutes_cap, minutes_method_ref, status, created_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'ACTIVE', %s)
            """,
            (
                guard.company_id, study_id, name.strip(), account_ref.strip(),
                deliverable_category.strip(), quality_rubric_version.strip(),
                min_weekly_deliverables, max_relative_delta_bps, min_weeks_per_phase,
                cost_unit, weekly_founder_minutes_cap, minutes_method_ref, auth.principal_id,
            ),
        )
        guard.record_audit(auth.principal_id, "comparison.study.create", "ALLOW", f"study:{study_id}")
        return {
            "study_id": str(study_id),
            "name": name.strip(),
            "min_weekly_deliverables": min_weekly_deliverables,
            "max_relative_delta_bps": max_relative_delta_bps,
            "min_weeks_per_phase": min_weeks_per_phase,
            "weekly_founder_minutes_cap": weekly_founder_minutes_cap,
            "status": "ACTIVE",
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def record_comparison_week(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    study_id: uuid.UUID,
    phase: str,
    week_key: str,
    week_index: int,
    quality_rubric_version: str,
    attempts: int,
    qualified_deliverables: int,
    failed_count: int,
    unknown_count: int,
    allocated_cost_micro: int,
    unallocated_cost_micro: int,
    founder_minutes: int,
    business_metrics: dict[str, Any] | None = None,
    evidence_ref: str = "ev:weekly-ledger",
    is_complete_week: bool = True,
) -> dict[str, Any]:
    """Record one natural week of Baseline or Closed-Loop metrics (failures stay in denominator; UNKNOWN != success)."""
    require_permission(auth, "comparison.admin")
    if phase not in ("BASELINE", "CLOSED_LOOP"):
        raise OpcError("INVALID_REQUEST", f"Invalid comparison phase: {phase}")
    if qualified_deliverables + failed_count + unknown_count > attempts:
        raise OpcError("INVALID_REQUEST", "qualified + failed + unknown cannot exceed attempts")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.conn.execute(
            """
            INSERT INTO opc.comparison_weekly_record
              (company_id, study_id, phase, week_key, week_index, is_complete_week,
               quality_rubric_version, attempts, qualified_deliverables, failed_count, unknown_count,
               allocated_cost_micro, unallocated_cost_micro, founder_minutes, business_metrics, evidence_ref, recorded_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s)
            ON CONFLICT (company_id, study_id, phase, week_key)
            DO UPDATE SET
              attempts = EXCLUDED.attempts,
              qualified_deliverables = EXCLUDED.qualified_deliverables,
              failed_count = EXCLUDED.failed_count,
              unknown_count = EXCLUDED.unknown_count,
              allocated_cost_micro = EXCLUDED.allocated_cost_micro,
              unallocated_cost_micro = EXCLUDED.unallocated_cost_micro,
              founder_minutes = EXCLUDED.founder_minutes,
              business_metrics = EXCLUDED.business_metrics,
              is_complete_week = EXCLUDED.is_complete_week
            """,
            (
                guard.company_id, study_id, phase, week_key, week_index, is_complete_week,
                quality_rubric_version, attempts, qualified_deliverables, failed_count, unknown_count,
                allocated_cost_micro, unallocated_cost_micro, founder_minutes,
                json.dumps(business_metrics or {}), evidence_ref, auth.principal_id,
            ),
        )
        guard.record_audit(auth.principal_id, "comparison.week.record", "ALLOW", f"study:{study_id}:{phase}:{week_key}")
        return {
            "study_id": str(study_id),
            "phase": phase,
            "week_key": week_key,
            "qualified_deliverables": qualified_deliverables,
            "founder_minutes": founder_minutes,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def _summarize_phase(rows: list[dict[str, Any]]) -> dict[str, Any]:
    n = len(rows)
    attempts = sum(int(r["attempts"]) for r in rows)
    qualified = sum(int(r["qualified_deliverables"]) for r in rows)
    failed = sum(int(r["failed_count"]) for r in rows)
    unknown = sum(int(r["unknown_count"]) for r in rows)
    alloc_cost = sum(int(r["allocated_cost_micro"]) for r in rows)
    unalloc_cost = sum(int(r["unallocated_cost_micro"]) for r in rows)
    known_total = alloc_cost + unalloc_cost
    total_mins = sum(int(r["founder_minutes"]) for r in rows)
    # Zero qualified deliverables -> per-unit cost explicitly uncomputable (MVP_EVIDENCE_CHAIN.md)
    cost_per_qualified = round(known_total / qualified, 2) if qualified > 0 else None
    avg_deliverables = round(qualified / n, 4) if n > 0 else 0.0
    avg_minutes = round(total_mins / n, 4) if n > 0 else 0.0
    biz: dict[str, float] = {}
    for r in rows:
        for k, v in (r["business_metrics"] or {}).items():
            if isinstance(v, (int, float)):
                biz[k] = biz.get(k, 0) + v
    return {
        "weeks": n,
        "attempts": attempts,
        "qualified_deliverables": qualified,
        "failed_count": failed,
        "unknown_count": unknown,
        "avg_weekly_deliverables": avg_deliverables,
        "allocated_cost_micro": alloc_cost,
        "unallocated_cost_micro": unalloc_cost,
        "known_total_cost_micro": known_total,
        "cost_per_qualified_micro": cost_per_qualified,
        "total_founder_minutes": total_mins,
        "avg_weekly_minutes": avg_minutes,
        "business_metrics_totals": biz,
    }


def evaluate_comparison_study(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    study_id: uuid.UUID,
    experience_loop_traceable: bool | None = None,
) -> dict[str, Any]:
    """G20 Evaluator: Comparability pre-check FIRST, then traceable loop + strictly lower weekly founder minutes."""
    require_permission(auth, "read.basic")

    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.comparison_study WHERE company_id = %s AND id = %s",
                (auth.company_id, study_id),
            )
            study = cur.fetchone()
            if study is None:
                raise OpcError("INVALID_REQUEST", "Comparison study not found")
            cur.execute(
                """
                SELECT * FROM opc.comparison_weekly_record
                WHERE company_id = %s AND study_id = %s
                ORDER BY phase, week_index ASC
                """,
                (auth.company_id, study_id),
            )
            weeks = cur.fetchall()

        # If caller didn't pass experience_loop_traceable, verify real DB chain exists (G19.1)
        if experience_loop_traceable is None:
            usage_cnt = conn.execute(
                "SELECT count(*) FROM opc.experience_usage WHERE company_id = %s",
                (auth.company_id,),
            ).fetchone()[0]
            experience_loop_traceable = int(usage_cnt) > 0

    base_rows = [w for w in weeks if w["phase"] == "BASELINE"]
    closed_rows = [w for w in weeks if w["phase"] == "CLOSED_LOOP"]
    base_sum = _summarize_phase(base_rows)
    closed_sum = _summarize_phase(closed_rows)

    min_w = int(study["min_weeks_per_phase"])
    min_n = int(study["min_weekly_deliverables"])
    delta_bps = int(study["max_relative_delta_bps"])
    cap_mins = int(study["weekly_founder_minutes_cap"])
    frozen_rubric = study["quality_rubric_version"]

    # 1. G20 Comparability Pre-Check (fail closed -> INSUFFICIENT_EVIDENCE!)
    issues: list[str] = []
    if len(base_rows) < min_w:
        issues.append(f"baseline_weeks={len(base_rows)} < min_weeks_per_phase={min_w}")
    if len(closed_rows) < min_w:
        issues.append(f"closed_loop_weeks={len(closed_rows)} < min_weeks_per_phase={min_w}")

    for r in base_rows + closed_rows:
        if not r["is_complete_week"]:
            issues.append(f"incomplete_week:{r['phase']}:{r['week_key']}")
        if int(r["qualified_deliverables"]) < min_n:
            issues.append(
                f"below_min_weekly_deliverables:{r['phase']}:{r['week_key']}:got={r['qualified_deliverables']}<N={min_n}"
            )
        if r["quality_rubric_version"] != frozen_rubric:
            issues.append(
                f"rubric_changed:{r['phase']}:{r['week_key']}:{r['quality_rubric_version']}!={frozen_rubric}"
            )

    if base_sum["avg_weekly_deliverables"] > 0 and closed_rows:
        allowed_diff = (delta_bps / 10000.0) * base_sum["avg_weekly_deliverables"]
        actual_diff = abs(closed_sum["avg_weekly_deliverables"] - base_sum["avg_weekly_deliverables"])
        if actual_diff > allowed_diff + 1e-9:
            issues.append(
                f"deliverables_delta_exceeded:actual_diff={actual_diff:.2f}>allowed={allowed_diff:.2f} (delta={delta_bps}bps)"
            )

    comparable = len(issues) == 0

    # 2. Check consecutive weeks exceeding weekly_founder_minutes_cap -> emit concrete simplification proposals!
    ordered_all = sorted(weeks, key=lambda r: (0 if r["phase"] == "BASELINE" else 1, int(r["week_index"])))
    consec_over = 0
    max_consec_over = 0
    for r in ordered_all:
        if int(r["founder_minutes"]) > cap_mins:
            consec_over += 1
            max_consec_over = max(max_consec_over, consec_over)
        else:
            consec_over = 0

    simplifications: list[dict[str, Any]] = []
    if max_consec_over >= 2:
        simplifications.append(
            {
                "trigger": f"consecutive_weeks_over_cap={max_consec_over} (cap={cap_mins}min/wk)",
                "recommendation": "Enable DirectionGrant pre-authorization for routine same-direction posts and tighten verifier pre-screening to cut manual Founder minutes.",
                "requires_founder_approval": True,
            }
        )

    # 3. Final Verdict (G20: comparability + traceable experience loop + strictly lower closed-loop avg weekly minutes)
    if not comparable:
        verdict = "INSUFFICIENT_EVIDENCE"
        reason = "Comparability pre-check failed; cannot claim improvement."
    elif not experience_loop_traceable:
        verdict = "FAILED"
        reason = "Experience loop traceability (G19.1-3) is not satisfied."
    elif closed_sum["avg_weekly_minutes"] < base_sum["avg_weekly_minutes"]:
        verdict = "PASSED"
        reason = (
            f"Comparable windows verified, experience loop traceable, and avg weekly founder minutes "
            f"strictly decreased ({base_sum['avg_weekly_minutes']} -> {closed_sum['avg_weekly_minutes']} min/wk)."
        )
    else:
        verdict = "FAILED"
        reason = (
            f"Closed-loop avg weekly founder minutes ({closed_sum['avg_weekly_minutes']}) did not strictly "
            f"decrease below baseline ({base_sum['avg_weekly_minutes']})."
        )

    return {
        "study_id": str(study_id),
        "name": study["name"],
        "cost_unit": study["cost_unit"],
        "weekly_founder_minutes_cap": cap_mins,
        "comparable": comparable,
        "comparability_issues": issues,
        "experience_loop_traceable": experience_loop_traceable,
        "verdict": verdict,
        "verdict_reason": reason,
        "baseline": base_sum,
        "closed_loop": closed_sum,
        "unallocated_cost_disclosed": (base_sum["unallocated_cost_micro"] + closed_sum["unallocated_cost_micro"]) > 0,
        "business_metrics_report": {
            "note": "Reported separately per G20; excluded from pass/fail verdict.",
            "baseline": base_sum["business_metrics_totals"],
            "closed_loop": closed_sum["business_metrics_totals"],
        },
        "simplification_proposals": simplifications,
    }
