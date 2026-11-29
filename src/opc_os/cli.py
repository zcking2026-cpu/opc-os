"""Command-line interface for OPC OS M0/M1 operations (migrate, bootstrap, probe, serve)."""
from __future__ import annotations

import argparse
import json
import sys

import uvicorn

from opc_os.api.app import create_app
from opc_os.auth.bootstrap import bootstrap_company
from opc_os.auth.service import authenticate_bearer
from opc_os.billing.pricing import sync_prices_from_openai_models
from opc_os.config import get_settings
from opc_os.db.migrator import apply_migrations, verify_migrations
from opc_os.db.pool import DbPoolManager
from opc_os.gateways.sandbox import AdapterProbeSuite


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="opc", description="OPC OS M0/M1 Deterministic Kernel CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("migrate", help="Apply versioned PostgreSQL migrations (0001-0005)")
    sub.add_parser("verify-migrations", help="Verify applied PostgreSQL migrations & checksums")

    p_boot = sub.add_parser("bootstrap", help="M30 No-Model Bootstrap a new company")
    p_boot.add_argument("--name", required=True, help="Company name")
    p_boot.add_argument("--budget", type=int, default=100_000_000, help="Initial budget limit in micro-units")
    p_boot.add_argument("--unit", default="micro-USD", help="Billing unit (micro-USD / micro-CNY)")
    p_boot.add_argument("--weekly-cap", type=int, default=None, help="Founder weekly minutes cap")

    sub.add_parser("probe", help="Run G03 adapter capability probes")

    p_sync = sub.add_parser("sync-pricing", help="Sync official pricing for configured GPT tier models from /v1/models")
    p_sync.add_argument("--token", required=True, help="Founder Bearer token")

    p_serve = sub.add_parser("serve", help="Run FastAPI M1 Control Plane HTTP server")
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=8090)

    args = parser.parse_args(argv)
    cfg = get_settings()

    if args.command == "migrate":
        applied = apply_migrations(cfg.admin_dsn, cfg.migrations_dir)
        print(json.dumps({"applied": applied, "verify": verify_migrations(cfg.admin_dsn, cfg.migrations_dir)}, indent=2))
        return 0

    if args.command == "verify-migrations":
        print(json.dumps(verify_migrations(cfg.admin_dsn, cfg.migrations_dir), indent=2))
        return 0

    if args.command == "bootstrap":
        pool = DbPoolManager(cfg.app_dsn, min_size=1, max_size=2)
        try:
            res = bootstrap_company(
                pool,
                company_name=args.name,
                initial_budget_limit=args.budget,
                unit=args.unit,
                weekly_founder_minutes_cap=args.weekly_cap,
            )
            print(
                json.dumps(
                    {
                        "company_id": str(res.company_id),
                        "root_org_id": str(res.root_org_id),
                        "founder_id": str(res.founder_id),
                        "founder_token": res.founder_token,
                        "budget_account_id": str(res.budget_account_id),
                        "resource_pool_id": str(res.resource_pool_id),
                    },
                    indent=2,
                )
            )
        finally:
            pool.close()
        return 0

    if args.command == "probe":
        raw = AdapterProbeSuite().run_all_probes()
        clean = {k: {ik: getattr(iv, "value", iv) for ik, iv in v.items()} for k, v in raw.items()}
        print(json.dumps(clean, indent=2))
        return 0

    if args.command == "sync-pricing":
        pool = DbPoolManager(cfg.app_dsn, min_size=1, max_size=2)
        try:
            auth = authenticate_bearer(pool, args.token)
            targets = set(cfg.configured_model_tiers.values()) | {cfg.openai_model}
            synced = sync_prices_from_openai_models(
                pool, auth, base_url=cfg.openai_base_url, api_key=cfg.openai_api_key, provider="openai", model_ids=targets,
            )
            print(json.dumps({"synced": synced, "configured_tiers": cfg.configured_model_tiers}, indent=2))
        finally:
            pool.close()
        return 0

    if args.command == "serve":
        app = create_app(settings=cfg)
        uvicorn.run(app, host=args.host, port=args.port)
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
