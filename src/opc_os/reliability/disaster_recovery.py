"""Disaster Recovery, Backup Manifests, Old-Site Fencing, recovery_epoch Token Invalidation & RTO/RPO Reporting (G21 / SR-09)."""
from __future__ import annotations

import datetime
import json
import time
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.actions.reconciler import reconcile_action
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.service import AuthContext, generate_raw_token, hash_token, require_permission
from opc_os.billing.ledger import settle_usage
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def capture_backup_manifest(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    backup_ref: str,
) -> dict[str, Any]:
    """Capture a verifiable DR backup manifest (watermarks + artifact hashes + in-flight counts; ZERO raw secrets/tokens!)."""
    require_permission(auth, "dr.admin")
    if not backup_ref.strip():
        raise OpcError("INVALID_REQUEST", "backup_ref must be non-empty")

    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT stop_epoch, stopped, event_seq, recovery_epoch FROM opc.company_guard WHERE company_id = %s",
                (auth.company_id,),
            )
            g = cur.fetchone()
            cur.execute(
                """
                SELECT id, storage_ref, content_hash, classification
                FROM opc.artifact_version
                WHERE company_id = %s
                ORDER BY id
                """,
                (auth.company_id,),
            )
            arts = cur.fetchall()
            unknown_acts = conn.execute(
                """
                SELECT count(*) FROM opc.action_intent
                WHERE company_id = %s AND state IN ('DISPATCH_INTENT', 'DISPATCHED', 'UNKNOWN', 'MANUAL_REVIEW')
                """,
                (auth.company_id,),
            ).fetchone()[0]
            pending_facts = conn.execute(
                "SELECT count(*) FROM opc.provider_fact_inbox WHERE company_id = %s AND state = 'PENDING_REVIEW'",
                (auth.company_id,),
            ).fetchone()[0]
            now_ts = conn.execute("SELECT clock_timestamp()").fetchone()[0]

    return {
        "backup_ref": backup_ref.strip(),
        "backup_taken_at": now_ts.isoformat(),
        "company_id": str(auth.company_id),
        "contains_secrets": False,
        "ledger_watermark_seq": int(g["event_seq"]),
        "stop_epoch": int(g["stop_epoch"]),
        "recovery_epoch": int(g["recovery_epoch"]),
        "artifact_count": len(arts),
        "artifact_inventory": [
            {
                "artifact_id": str(a["id"]),
                "storage_ref": a["storage_ref"],
                "content_hash": a["content_hash"],
                "classification": a["classification"],
            }
            for a in arts
        ],
        "inflight_unknown_actions": int(unknown_acts),
        "pending_provider_facts": int(pending_facts),
    }


def execute_dr_recovery(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    backup_manifest: dict[str, Any],
    staging_store: StagingStore,
    old_site_fenced: bool,
    old_site_fence_evidence: str | None,
    post_backup_action_receipts: list[dict[str, Any]] | None = None,
    post_backup_bills: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """SR-09 & G21 Recovery Drill: zero-LLM/zero-HR recovery with old-site fencing, recovery_epoch bump, hash & fact reconcile, and real RTO/RPO."""
    require_permission(auth, "dr.admin")
    t_start = time.monotonic()
    drill_id = uuid.uuid4()
    backup_ref = str(backup_manifest["backup_ref"])
    backup_taken_at = datetime.datetime.fromisoformat(str(backup_manifest["backup_taken_at"]))
    watermark_seq = int(backup_manifest.get("ledger_watermark_seq", 0))

    # Step 1 (SR-09 fail-closed): If old site is NOT proven fenced, remain READ_ONLY_BLOCKED with egress_open=False!
    if not old_site_fenced or not (old_site_fence_evidence and old_site_fence_evidence.strip()):
        def _tx_blocked(guard: CompanyGuard) -> dict[str, Any]:
            rto = round(max(0.0, time.monotonic() - t_start), 4)
            now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
            rpo = round(max(0.0, (now_ts - backup_taken_at).total_seconds()), 4)
            guard.conn.execute(
                """
                INSERT INTO opc.recovery_drill_record
                  (company_id, id, backup_ref, backup_taken_at, ledger_watermark_seq,
                   prior_recovery_epoch, new_recovery_epoch, old_site_fenced, old_site_fence_evidence,
                   replay_egress_disabled, egress_open, state, rpo_seconds, rto_seconds, report, executed_by)
                VALUES (%s, %s, %s, %s, %s, %s, %s, false, NULL, true, false, 'READ_ONLY_BLOCKED', %s, %s, %s::jsonb, %s)
                """,
                (
                    guard.company_id, drill_id, backup_ref, backup_taken_at, watermark_seq,
                    guard.state.recovery_epoch, guard.state.recovery_epoch, rpo, rto,
                    json.dumps({"reason": "Old primary site isolation not proven; write egress remains blocked (SR-09)"}),
                    auth.principal_id,
                ),
            )
            guard.record_audit(auth.principal_id, "dr.recover.blocked", "DENY", f"drill:{drill_id}:old_site_unfenced")
            return {
                "drill_id": str(drill_id),
                "state": "READ_ONLY_BLOCKED",
                "egress_open": False,
                "replay_egress_disabled": True,
                "prior_recovery_epoch": guard.state.recovery_epoch,
                "new_recovery_epoch": guard.state.recovery_epoch,
                "rpo_seconds": rpo,
                "rto_seconds": rto,
                "reason": "Old site isolation not proven; system held read-only.",
            }

        return run_guarded_tx(pool, auth.company_id, _tx_blocked)

    # Step 2: Verify every backed-up artifact's SHA-256 hash in StagingStore BEFORE opening egress!
    art_inv = list(backup_manifest.get("artifact_inventory") or [])
    artifacts_verified = 0
    hash_failures: list[str] = []
    for item in art_inv:
        try:
            staging_store.read_verified_bytes(auth.company_id, item["storage_ref"], item["content_hash"])
            artifacts_verified += 1
        except Exception as exc:
            hash_failures.append(f"{item['artifact_id']}:{exc}")
    if hash_failures:
        raise OpcError("SECURITY_VIOLATION", f"DR artifact hash verification failed: {hash_failures}")

    # Step 3: Atomically advance monotonic recovery_epoch -> IMMEDIATELY invalidates ALL prior-epoch auth tokens + fences stale leases!
    new_founder_token = generate_raw_token()
    new_founder_hash = hash_token(new_founder_token)
    token_exp = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=365)

    def _tx_bump_epoch(guard: CompanyGuard) -> tuple[int, int, int]:
        prior_ep = guard.state.recovery_epoch
        new_ep = prior_ep + 1
        guard.conn.execute(
            "UPDATE opc.company_guard SET recovery_epoch = %s WHERE company_id = %s",
            (new_ep, guard.company_id),
        )
        # Fence every active lease from prior site & release local resource pool slots
        fenced_leases = guard.conn.execute(
            "UPDATE opc.lease SET active = false WHERE company_id = %s AND active = true RETURNING id",
            (guard.company_id,),
        ).fetchall()
        for (lid,) in fenced_leases:
            rels = guard.conn.execute(
                """
                UPDATE opc.lease_resource SET released_at = clock_timestamp()
                WHERE company_id = %s AND lease_id = %s AND released_at IS NULL
                RETURNING pool_id, amount
                """,
                (guard.company_id, lid),
            ).fetchall()
            for pid, amt in rels:
                guard.conn.execute(
                    "UPDATE opc.resource_pool SET reserved = GREATEST(0, reserved - %s), version = version + 1 WHERE company_id = %s AND id = %s",
                    (amt, guard.company_id, pid),
                )
        # Reissue fresh Founder credential strictly bound to new_recovery_epoch!
        guard.conn.execute(
            """
            INSERT INTO opc.auth_token
              (token_hash, company_id, principal_id, label, expires_at, issued_recovery_epoch)
            VALUES (%s, %s, %s, %s, %s, %s)
            """,
            (new_founder_hash, guard.company_id, auth.principal_id, f"dr-reissue-ep{new_ep}", token_exp, new_ep),
        )
        guard.record_audit(
            auth.principal_id, "dr.recovery_epoch.advance", "ALLOW",
            f"drill:{drill_id}:ep={prior_ep}->{new_ep}:fenced_leases={len(fenced_leases)}",
        )
        return prior_ep, new_ep, len(fenced_leases)

    prior_epoch, new_epoch, fenced_lease_count = run_guarded_tx(pool, auth.company_id, _tx_bump_epoch)

    # Step 4: Reconcile late post-backup external action receipts & bills with ZERO real external replay writes!
    actions_reconciled = 0
    for r in (post_backup_action_receipts or []):
        reconcile_action(
            pool, auth,
            request_id=uuid.uuid4(),
            idempotency_key=f"dr:{drill_id}:act:{r['receipt_key']}",
            action_id=uuid.UUID(str(r["action_id"])),
            attempt_id=uuid.UUID(str(r["attempt_id"])) if r.get("attempt_id") else None,
            provider_account=str(r["provider_account"]),
            receipt_key=str(r["receipt_key"]),
            evidence_ref=str(r["evidence_ref"]),
            outcome=str(r["outcome"]),
        )
        actions_reconciled += 1

    bills_reconciled = 0
    for b in (post_backup_bills or []):
        settle_usage(
            pool, auth,
            request_id=uuid.uuid4(),
            idempotency_key=f"dr:{drill_id}:bill:{b['bill_line']}",
            provider_account=str(b["provider_account"]),
            bill_line=str(b["bill_line"]),
            unit=str(b["unit"]),
            amount=int(b["amount"]),
            evidence_ref=str(b["evidence_ref"]),
            reservation_id=uuid.UUID(str(b["reservation_id"])) if b.get("reservation_id") else None,
        )
        bills_reconciled += 1

    # Step 5: Persist COMPLETED DR drill record with measured RPO & RTO and open egress!
    def _tx_complete(guard: CompanyGuard) -> dict[str, Any]:
        now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        rpo = round(max(0.0, (now_ts - backup_taken_at).total_seconds()), 4)
        rto = round(max(0.0, time.monotonic() - t_start), 4)
        report = {
            "fenced_leases": fenced_lease_count,
            "artifacts_checked": len(art_inv),
            "artifacts_verified": artifacts_verified,
            "inflight_actions_reconciled": actions_reconciled,
            "inflight_bills_reconciled": bills_reconciled,
            "old_site_tokens_invalidated_below_epoch": new_epoch,
            "llm_or_hr_dependency": False,
        }
        guard.conn.execute(
            """
            INSERT INTO opc.recovery_drill_record
              (company_id, id, backup_ref, backup_taken_at, ledger_watermark_seq,
               prior_recovery_epoch, new_recovery_epoch, old_site_fenced, old_site_fence_evidence,
               replay_egress_disabled, artifacts_checked, artifacts_verified,
               inflight_actions_reconciled, inflight_bills_reconciled,
               egress_open, state, rpo_seconds, rto_seconds, report, executed_by, completed_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, true, %s, true, %s, %s, %s, %s, true, 'COMPLETED', %s, %s, %s::jsonb, %s, %s)
            """,
            (
                guard.company_id, drill_id, backup_ref, backup_taken_at, watermark_seq,
                prior_epoch, new_epoch, old_site_fence_evidence.strip(),
                len(art_inv), artifacts_verified, actions_reconciled, bills_reconciled,
                rpo, rto, json.dumps(report), auth.principal_id, now_ts,
            ),
        )
        guard.record_audit(auth.principal_id, "dr.recover.complete", "ALLOW", f"drill:{drill_id}:rto={rto}s:rpo={rpo}s")
        guard.emit_outbox(
            "dr.recovery_completed", drill_id, new_epoch,
            {"drill_id": str(drill_id), "new_recovery_epoch": new_epoch, "rpo_seconds": rpo, "rto_seconds": rto},
        )
        return {
            "drill_id": str(drill_id),
            "state": "COMPLETED",
            "egress_open": True,
            "replay_egress_disabled": True,
            "prior_recovery_epoch": prior_epoch,
            "new_recovery_epoch": new_epoch,
            "fenced_leases": fenced_lease_count,
            "artifacts_checked": len(art_inv),
            "artifacts_verified": artifacts_verified,
            "inflight_actions_reconciled": actions_reconciled,
            "inflight_bills_reconciled": bills_reconciled,
            "rpo_seconds": rpo,
            "rto_seconds": rto,
            "reissued_founder_token": new_founder_token,
        }

    return run_guarded_tx(pool, auth.company_id, _tx_complete)
