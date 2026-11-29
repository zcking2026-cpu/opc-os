"""M27 Founder Console Aggregation Service: Overview Dashboard, Weekly Digest & Notifications."""
from __future__ import annotations

import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.attention.tracker import get_weekly_attention_summary
from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager


def get_console_overview(pool: DbPoolManager, auth: AuthContext) -> dict[str, Any]:
    """Read-only authenticated Founder Console overview (M27 inspect — zero business mutations)."""
    require_permission(auth, "read.basic")
    attention = get_weekly_attention_summary(pool, auth)

    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT stopped, stop_epoch FROM opc.company_guard WHERE company_id = %s",
                (auth.company_id,),
            )
            guard_row = cur.fetchone()

            cur.execute(
                """
                SELECT id, unit, cap, settled, committed, child_caps, frozen
                FROM opc.budget_account
                WHERE company_id = %s
                ORDER BY id
                """,
                (auth.company_id,),
            )
            budgets = cur.fetchall()

            cur.execute(
                """
                SELECT status, count(*) AS cnt
                FROM opc.task
                WHERE company_id = %s
                GROUP BY status
                """,
                (auth.company_id,),
            )
            task_counts = {r["status"]: int(r["cnt"]) for r in cur.fetchall()}

            # Pending Level-3 adjustments & Level-2 promotions
            cur.execute(
                """
                SELECT id, level, category, title, hypothesis, status, traffic_ratio_bps, week_key, created_at
                FROM opc.adjustment_proposal
                WHERE company_id = %s AND status IN ('PENDING_APPROVAL', 'EXPERIMENTING')
                ORDER BY created_at DESC LIMIT 50
                """,
                (auth.company_id,),
            )
            pending_adjustments = cur.fetchall()

            # Pending External MCP Candidates awaiting Founder 3rd-level approval
            cur.execute(
                """
                SELECT id, candidate_mcp_ref, candidate_version, source_url, trust_score, sandbox_report, status, created_at
                FROM opc.mcp_procurement_record
                WHERE company_id = %s AND status = 'CANDIDATE'
                ORDER BY created_at DESC LIMIT 50
                """,
                (auth.company_id,),
            )
            pending_mcps = cur.fetchall()

            # In-flight UNKNOWN / MANUAL_REVIEW external actions (visible even when company stopped — AC-M27!)
            cur.execute(
                """
                SELECT id, step_id, capability_ref, target_ref, state, version
                FROM opc.action_intent
                WHERE company_id = %s AND state IN ('PREPARED', 'AUTHORIZED', 'DISPATCH_INTENT', 'UNKNOWN', 'MANUAL_REVIEW')
                ORDER BY id LIMIT 50
                """,
                (auth.company_id,),
            )
            inflight_actions = cur.fetchall()

            # Experience ledger snapshot
            cur.execute(
                """
                SELECT id, claim, adjustment_level, status, sample_count, delta_bps,
                       established_reason, revoked_reason, updated_at
                FROM opc.experience_entry
                WHERE company_id = %s
                ORDER BY updated_at DESC LIMIT 50
                """,
                (auth.company_id,),
            )
            experiences = cur.fetchall()

            # Unacknowledged notifications
            cur.execute(
                """
                SELECT id, severity, category, title, body, entity_ref, created_at
                FROM opc.founder_notification
                WHERE company_id = %s AND acknowledged_at IS NULL
                ORDER BY created_at DESC LIMIT 50
                """,
                (auth.company_id,),
            )
            notifications = cur.fetchall()

    return {
        "company_id": str(auth.company_id),
        "company_guard": {
            "stopped": bool(guard_row["stopped"]) if guard_row else False,
            "stop_epoch": int(guard_row["stop_epoch"]) if guard_row else 0,
        },
        "attention": attention,
        "budgets": [
            {
                "id": str(b["id"]),
                "unit": b["unit"],
                "cap": int(b["cap"]),
                "settled": int(b["settled"]),
                "committed": int(b["committed"]),
                "child_caps": int(b["child_caps"]),
                "frozen": bool(b["frozen"]),
            }
            for b in budgets
        ],
        "task_counts": task_counts,
        "pending_adjustments": [
            {
                "id": str(a["id"]),
                "level": int(a["level"]),
                "category": a["category"],
                "title": a["title"],
                "hypothesis": a["hypothesis"],
                "status": a["status"],
                "traffic_ratio_bps": int(a["traffic_ratio_bps"]),
                "week_key": a["week_key"],
                "created_at": a["created_at"].isoformat(),
            }
            for a in pending_adjustments
        ],
        "pending_mcps": [
            {
                "id": str(m["id"]),
                "capability_ref": m["candidate_mcp_ref"],
                "version": m["candidate_version"],
                "source_url": m["source_url"],
                "trust_score": m["trust_score"],
                "sandbox_report": m["sandbox_report"],
                "status": m["status"],
                "created_at": m["created_at"].isoformat(),
            }
            for m in pending_mcps
        ],
        "inflight_actions": [
            {
                "id": str(act["id"]),
                "step_id": str(act["step_id"]),
                "capability_ref": act["capability_ref"],
                "target_ref": act["target_ref"],
                "state": act["state"],
                "version": int(act["version"]),
            }
            for act in inflight_actions
        ],
        "experiences": [
            {
                "id": str(e["id"]),
                "claim": e["claim"],
                "adjustment_level": int(e["adjustment_level"]),
                "status": e["status"],
                "sample_count": int(e["sample_count"]),
                "delta_bps": int(e["delta_bps"]),
                "established_reason": e["established_reason"],
                "revoked_reason": e["revoked_reason"],
                "updated_at": e["updated_at"].isoformat(),
            }
            for e in experiences
        ],
        "notifications": [
            {
                "id": str(n["id"]),
                "severity": n["severity"],
                "category": n["category"],
                "title": n["title"],
                "body": n["body"],
                "entity_ref": n["entity_ref"],
                "created_at": n["created_at"].isoformat(),
            }
            for n in notifications
        ],
    }


def get_weekly_digest(pool: DbPoolManager, auth: AuthContext, *, week_key: str) -> dict[str, Any]:
    """Exact 5-section M27 Weekly Summary for the Founder."""
    require_permission(auth, "read.basic")
    attention = get_weekly_attention_summary(pool, auth)

    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT id, level, category, title, target_scope, is_exploration, traffic_ratio_bps,
                       hypothesis, data_evidence, baseline_comparison, status, created_at
                FROM opc.adjustment_proposal
                WHERE company_id = %s AND week_key = %s
                ORDER BY created_at ASC
                """,
                (auth.company_id, week_key),
            )
            props = cur.fetchall()

            cur.execute(
                """
                SELECT id, claim, status, sample_count, delta_bps, established_reason, revoked_reason, updated_at
                FROM opc.experience_entry
                WHERE company_id = %s AND status IN ('ESTABLISHED', 'REVOKED')
                ORDER BY updated_at DESC LIMIT 50
                """,
                (auth.company_id,),
            )
            exps = cur.fetchall()

    l1_changes = [
        {
            "proposal_id": str(p["id"]),
            "category": p["category"],
            "title": p["title"],
            "data_evidence": p["data_evidence"],
            "status": p["status"],
        }
        for p in props
        if int(p["level"]) == 1
    ]
    l2_experiments = [
        {
            "proposal_id": str(p["id"]),
            "category": p["category"],
            "title": p["title"],
            "is_exploration": bool(p["is_exploration"]),
            "traffic_ratio_bps": int(p["traffic_ratio_bps"]),
            "baseline_comparison": p["baseline_comparison"],
            "status": p["status"],
        }
        for p in props
        if int(p["level"]) == 2
    ]
    l3_pending = [
        {
            "proposal_id": str(p["id"]),
            "category": p["category"],
            "title": p["title"],
            "hypothesis": p["hypothesis"],
            "data_evidence": p["data_evidence"],
            "status": p["status"],
        }
        for p in props
        if int(p["level"]) == 3 and p["status"] == "PENDING_APPROVAL"
    ]
    established = [
        {
            "experience_id": str(e["id"]),
            "claim": e["claim"],
            "sample_count": int(e["sample_count"]),
            "delta_bps": int(e["delta_bps"]),
            "reason": e["established_reason"],
        }
        for e in exps
        if e["status"] == "ESTABLISHED"
    ]
    revoked = [
        {
            "experience_id": str(e["id"]),
            "claim": e["claim"],
            "sample_count": int(e["sample_count"]),
            "delta_bps": int(e["delta_bps"]),
            "reason": e["revoked_reason"],
        }
        for e in exps
        if e["status"] == "REVOKED"
    ]

    simplification_suggestion = None
    if attention.get("cap_exceeded"):
        simplification_suggestion = (
            "Weekly Founder minutes exceeded hard cap. Consider approving DirectionGrant pre-authorization "
            "for routine same-direction posts or promoting stable Level-2 patterns."
        )

    return {
        "week_key": week_key,
        "level1_changes": l1_changes,
        "level2_experiments": l2_experiments,
        "pending_level3_proposals": l3_pending,
        "experience_changes": {
            "established": established,
            "revoked": revoked,
        },
        "founder_attention": {
            **attention,
            "simplification_suggestion": simplification_suggestion,
        },
    }


def acknowledge_notification(pool: DbPoolManager, auth: AuthContext, *, notification_id: uuid.UUID) -> dict[str, Any]:
    require_permission(auth, "console.admin")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.conn.execute(
            """
            UPDATE opc.founder_notification
            SET acknowledged_at = clock_timestamp(), acknowledged_by = %s
            WHERE company_id = %s AND id = %s AND acknowledged_at IS NULL
            """,
            (auth.principal_id, guard.company_id, notification_id),
        )
        return {"notification_id": str(notification_id), "acknowledged": True}

    return run_guarded_tx(pool, auth.company_id, _tx)
