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
_PER_TOKEN_USD_TO_MICRO_PER_MILLION = Decimal(1_000_000_000_000)


def parse_per_token_usd_to_micro_per_million(per_token_usd: str | int | float) -> int:
    """Convert per-token USD price string (e.g. '0.000002') to exact integer micro-USD per 1M tokens (2_000_000)."""
    dec = Decimal(str(per_token_usd))
    if dec < 0:
        raise OpcError("INVALID_REQUEST", f"Negative per-token price rejected: {per_token_usd}")
    return int((dec * _PER_TOKEN_USD_TO_MICRO_PER_MILLION).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def sync_prices_from_openai_models(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    base_url: str,
    api_key: str,
    provider: str = "openai",
    model_ids: set[str] | None = None,
) -> list[dict[str, Any]]:
    """Fetch official per-token pricing from an OpenAI-compatible /models endpoint and register versioned prices."""
    import httpx

    is_local = any(h in base_url.lower() for h in ("127.0.0.1", "localhost", "host.docker.internal"))
    with httpx.Client(trust_env=not is_local, timeout=15.0) as client:
        resp = client.get(f"{base_url.rstrip('/')}/models", headers={"Authorization": f"Bearer {api_key}"})
        resp.raise_for_status()
        models = resp.json().get("data", [])

    synced: list[dict[str, Any]] = []
    for item in models:
        mid = str(item.get("id", ""))
        if not mid or (model_ids is not None and mid not in model_ids):
            continue
        pricing = item.get("pricing")
        if not isinstance(pricing, dict) or "prompt" not in pricing or "completion" not in pricing:
            continue
        in_micro = parse_per_token_usd_to_micro_per_million(pricing["prompt"])
        out_micro = parse_per_token_usd_to_micro_per_million(pricing["completion"])
        cached_micro = parse_per_token_usd_to_micro_per_million(pricing.get("input_cache_read", "0"))
        # Determine next price_version (or skip if latest version already has identical prices)
        with pool.tenant_transaction(auth.company_id) as conn:
            latest = conn.execute(
                """
                SELECT price_version, input_per_million_micro, output_per_million_micro, cached_input_per_million_micro
                FROM opc.model_price_catalog
                WHERE company_id = %s AND provider = %s AND model_name = %s
                ORDER BY price_version DESC
                LIMIT 1
                """,
                (auth.company_id, provider, mid),
            ).fetchone()
        if latest is not None and (int(latest[1]), int(latest[2]), int(latest[3])) == (in_micro, out_micro, cached_micro):
            synced.append({"model_name": mid, "price_version": int(latest[0]), "status": "unchanged"})
            continue
        next_ver = (int(latest[0]) + 1) if latest is not None else 1
        register_model_price(
            pool,
            auth,
            provider=provider,
            model_name=mid,
            price_version=next_ver,
            unit="micro-USD",
            input_per_million_micro=in_micro,
            output_per_million_micro=out_micro,
            cached_input_per_million_micro=cached_micro,
            reasoning_per_million_micro=out_micro,
            source_ref=f"{base_url.rstrip('/')}/models",
        )
        synced.append(
            {
                "model_name": mid,
                "price_version": next_ver,
                "status": "registered",
                "input_per_million_micro": in_micro,
                "output_per_million_micro": out_micro,
                "cached_input_per_million_micro": cached_micro,
            }
        )
    return synced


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
