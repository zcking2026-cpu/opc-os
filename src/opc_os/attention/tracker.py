"""Founder attention time tracking and weekly cap enforcement (M27 / M33 / FND-004)."""
from __future__ import annotations

import datetime
import uuid
from typing import Any

from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def utc_monday(dt: datetime.datetime | datetime.date) -> datetime.date:
    d = dt.astimezone(datetime.timezone.utc).date() if isinstance(dt, datetime.datetime) else dt
    return d - datetime.timedelta(days=d.weekday())


def record_founder_attention(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    category: str,
    target_ref: str,
    started_at: datetime.datetime,
    ended_at: datetime.datetime,
    notes: str = "",
) -> uuid.UUID:
    """Persist an immutable founder attention duration entry."""
    require_permission(auth, "attention.record")
    if category not in ("approval", "review", "escalation", "intervention", "audit"):
        raise OpcError("INVALID_REQUEST", f"Invalid attention category: {category}")
    if ended_at < started_at:
        raise OpcError("INVALID_REQUEST", "ended_at must be >= started_at")

    entry_id = uuid.uuid4()
    week = utc_monday(started_at)

    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.conn.execute(
            """
            INSERT INTO opc.founder_attention_log
              (company_id, id, founder_id, category, target_ref, started_at, ended_at, week_start, notes)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (guard.company_id, entry_id, auth.principal_id, category, target_ref, started_at, ended_at, week, notes),
        )
        return entry_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def get_weekly_attention_summary(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    week_start: datetime.date | None = None,
) -> dict[str, Any]:
    """Compute founder minutes spent for the requested UTC week vs company cap & consecutive overages."""
    require_permission(auth, "read.basic")
    target_week = utc_monday(week_start or datetime.datetime.now(datetime.timezone.utc))

    with pool.tenant_transaction(auth.company_id) as conn:
        cap_row = conn.execute(
            """
            SELECT weekly_founder_minutes_cap
            FROM opc.company_constitution
            WHERE company_id = %s
            ORDER BY version DESC
            LIMIT 1
            """,
            (auth.company_id,),
        ).fetchone()
        weekly_cap = int(cap_row[0]) if cap_row and cap_row[0] is not None else None

        rows = conn.execute(
            """
            SELECT category, COALESCE(SUM(duration_seconds), 0)
            FROM opc.founder_attention_log
            WHERE company_id = %s AND week_start = %s
            GROUP BY category
            """,
            (auth.company_id, target_week),
        ).fetchall()
        by_category = {cat: round(int(secs) / 60.0, 2) for cat, secs in rows}
        total_seconds = sum(int(secs) for _, secs in rows)
        total_minutes = round(total_seconds / 60.0, 2)

        # Count consecutive weeks ending at target_week that exceeded cap
        consecutive_over = 0
        if weekly_cap is not None:
            hist = conn.execute(
                """
                SELECT week_start, COALESCE(SUM(duration_seconds), 0)
                FROM opc.founder_attention_log
                WHERE company_id = %s AND week_start <= %s
                GROUP BY week_start
                ORDER BY week_start DESC
                """,
                (auth.company_id, target_week),
            ).fetchall()
            expected_week = target_week
            for wk, secs in hist:
                if wk != expected_week:
                    break
                if (int(secs) / 60.0) > weekly_cap:
                    consecutive_over += 1
                    expected_week = expected_week - datetime.timedelta(days=7)
                else:
                    break

    over_cap = weekly_cap is not None and total_minutes > weekly_cap
    return {
        "week_start": target_week.isoformat(),
        "total_minutes": total_minutes,
        "by_category_minutes": by_category,
        "weekly_cap_minutes": weekly_cap,
        "over_cap": over_cap,
        "consecutive_weeks_over_cap": consecutive_over,
        "simplification_recommended": consecutive_over >= 2,
    }
