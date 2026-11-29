"""Versioned Official Model Pricing Catalog (Founder directive: model_name + official API prices in micro-units)."""
from __future__ import annotations

import datetime
import uuid
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError

_ONE_MILLION = Decimal(1_000_000)


def register_model_price(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    provider: str,
    model_name: str,
    price_version: int,
    unit: str,
    input_per_million_micro: int,
    output_per_million_micro: int,
    cached_input_per_million_micro: int = 0,
    reasoning_per_million_micro: int = 0,
    effective_from: datetime.datetime | None = None,
    source_ref: str = "official-pricing",
) -> uuid.UUID:
    """Register an immutable versioned official model price entry (only pricing.admin / Founder may register)."""
    require_permission(auth, "pricing.admin")
    if price_version <= 0:
        raise OpcError("INVALID_REQUEST", "price_version must be > 0")
    if min(input_per_million_micro, output_per_million_micro, cached_input_per_million_micro, reasoning_per_million_micro) < 0:
        raise OpcError("INVALID_REQUEST", "Prices must be >= 0")

    entry_id = uuid.uuid4()
    eff = effective_from or datetime.datetime.now(datetime.timezone.utc)

    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.require_not_stopped()
        try:
            guard.conn.execute(
                """
                INSERT INTO opc.model_price_catalog
                  (company_id, id, provider, model_name, price_version, unit,
                   input_per_million_micro, output_per_million_micro,
                   cached_input_per_million_micro, reasoning_per_million_micro,
                   effective_from, approved_by, source_ref)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    guard.company_id,
                    entry_id,
                    provider.strip(),
                    model_name.strip(),
                    price_version,
                    unit,
                    input_per_million_micro,
                    output_per_million_micro,
                    cached_input_per_million_micro,
                    reasoning_per_million_micro,
                    eff,
                    auth.principal_id,
                    source_ref,
                ),
            )
        except Exception as exc:
            raise OpcError("DATA_CONFLICT", f"Failed to register model price version: {exc}") from exc

        guard.record_audit(
            auth.principal_id,
            "pricing.register",
            "ALLOW",
            f"price:{provider}/{model_name}:v{price_version}",
        )
        return entry_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def lookup_model_price(
    pool: DbPoolManager,
    company_id: uuid.UUID,
    *,
    provider: str,
    model_name: str,
    price_version: int | None = None,
) -> dict[str, Any]:
    with pool.tenant_transaction(company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            if price_version is not None:
                cur.execute(
                    """
                    SELECT * FROM opc.model_price_catalog
                    WHERE company_id = %s AND provider = %s AND model_name = %s AND price_version = %s
                    """,
                    (company_id, provider, model_name, price_version),
                )
            else:
                cur.execute(
                    """
                    SELECT * FROM opc.model_price_catalog
                    WHERE company_id = %s AND provider = %s AND model_name = %s
                    ORDER BY price_version DESC
                    LIMIT 1
                    """,
                    (company_id, provider, model_name),
                )
            row = cur.fetchone()
    if row is None:
        raise OpcError(
            "INVALID_REQUEST",
            f"No official pricing registered for {provider}/{model_name} (version={price_version})",
        )
    return dict(row)


def calculate_usage_micro_cost(
    pool: DbPoolManager,
    company_id: uuid.UUID,
    *,
    provider: str,
    model_name: str,
    input_tokens: int,
    output_tokens: int,
    cached_input_tokens: int = 0,
    reasoning_tokens: int = 0,
    price_version: int | None = None,
) -> dict[str, Any]:
    """Compute exact integer micro-unit cost from raw official API token usage using Decimal arithmetic."""
    if min(input_tokens, output_tokens, cached_input_tokens, reasoning_tokens) < 0:
        raise OpcError("INVALID_REQUEST", "Token counts must be >= 0")

    price = lookup_model_price(
        pool,
        company_id,
        provider=provider,
        model_name=model_name,
        price_version=price_version,
    )
    exact_micro = (
        Decimal(input_tokens) * Decimal(price["input_per_million_micro"])
        + Decimal(output_tokens) * Decimal(price["output_per_million_micro"])
        + Decimal(cached_input_tokens) * Decimal(price["cached_input_per_million_micro"])
        + Decimal(reasoning_tokens) * Decimal(price["reasoning_per_million_micro"])
    ) / _ONE_MILLION

    amount_micro = int(exact_micro.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    return {
        "provider": provider,
        "model_name": model_name,
        "price_version": int(price["price_version"]),
        "price_id": str(price["id"]),
        "unit": price["unit"],
        "amount_micro": amount_micro,
        "exact_micro_decimal": str(exact_micro),
        "tokens": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cached_input_tokens": cached_input_tokens,
            "reasoning_tokens": reasoning_tokens,
            "total_tokens": input_tokens + output_tokens + cached_input_tokens + reasoning_tokens,
        },
    }
