"""M0 G02: Tenant isolation, non-owner/no-BYPASSRLS product roles, cross-tenant FK/RLS & pool bleed."""
from __future__ import annotations

import uuid

import psycopg
import pytest

from opc_os.db.pool import DbPoolManager


def test_g02_product_roles_are_non_owner_and_no_bypassrls(migrated_db: dict[str, str]) -> None:
    with psycopg.connect(migrated_db["admin_dsn"]) as conn:
        rows = conn.execute(
            """
            SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
            FROM pg_roles
            WHERE rolname IN ('opc_app_role', 'opc_readonly_role')
            ORDER BY rolname
            """
        ).fetchall()
        assert len(rows) == 2
        for rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb in rows:
            assert not rolsuper, f"{rolname} must not be superuser"
            assert not rolbypassrls, f"{rolname} must not have BYPASSRLS"
            assert not rolcreaterole
            assert not rolcreatedb

        # Neither role owns schema opc or any table in opc
        owned = conn.execute(
            """
            SELECT count(*) FROM pg_tables
            WHERE schemaname = 'opc' AND tableowner IN ('opc_app_role', 'opc_readonly_role')
            """
        ).fetchone()[0]
        assert owned == 0

        # Every tenant table in opc (except server auth_token & global billing_unit) has FORCE RLS
        unforced = conn.execute(
            """
            SELECT c.relname
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'opc' AND c.relkind = 'r'
              AND c.relname NOT IN ('auth_token', 'billing_unit')
              AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
            """
        ).fetchall()
        assert unforced == [], f"Tables missing FORCE RLS: {unforced}"


def test_g02_cross_tenant_read_write_fk_and_pool_bleed_blocked(fresh_db: dict[str, str]) -> None:
    c1, c2 = uuid.uuid4(), uuid.uuid4()
    org1, org2 = uuid.uuid4(), uuid.uuid4()
    p1, p2 = uuid.uuid4(), uuid.uuid4()

    # Seed two companies as admin
    with psycopg.connect(fresh_db["admin_dsn"]) as conn:
        for cid, oid, pid, name in [(c1, org1, p1, "Co1"), (c2, org2, p2, "Co2")]:
            conn.execute("SELECT set_config('app.company_id', %s, true)", (str(cid),))
            conn.execute("INSERT INTO opc.company(id, name) VALUES (%s, %s)", (cid, name))
            conn.execute("INSERT INTO opc.company_guard(company_id) VALUES (%s)", (cid,))
            conn.execute(
                "INSERT INTO opc.organization(company_id, id, name) VALUES (%s, %s, %s)",
                (cid, oid, f"{name}-Root"),
            )
            conn.execute(
                "INSERT INTO opc.principal(company_id, id, org_id, kind) VALUES (%s, %s, %s, 'human')",
                (cid, pid, oid),
            )
        conn.commit()

    # Test with 1-connection pool using non-owner opc_app_role (verifies Review Focus #1: pool bleed!)
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=1)
    try:
        # Without setting company_id, app_role sees zero companies
        with pool.raw_connection() as conn:
            assert conn.execute("SELECT count(*) FROM opc.company").fetchone()[0] == 0

        # As Company 1, sees only Company 1
        with pool.tenant_transaction(c1) as conn:
            ids = [r[0] for r in conn.execute("SELECT id FROM opc.company").fetchall()]
            assert ids == [c1]

            # Attempt to write a row belonging to Company 2 while scoped to Company 1 -> RLS WITH CHECK rejects!
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(
                    "INSERT INTO opc.organization(company_id, id, name) VALUES (%s, %s, 'evil')",
                    (c2, uuid.uuid4()),
                )

        # Immediately reuse the EXACT SAME single pooled connection for Company 2 -> zero bleed from c1!
        with pool.tenant_transaction(c2) as conn:
            ids = [r[0] for r in conn.execute("SELECT id FROM opc.company").fetchall()]
            assert ids == [c2]

            # Cross-tenant FK reference: Company 2 principal referencing Company 1 org -> FK rejects!
            with pytest.raises(psycopg.errors.ForeignKeyViolation):
                conn.execute(
                    "INSERT INTO opc.principal(company_id, id, org_id, kind) VALUES (%s, %s, %s, 'agent')",
                    (c2, uuid.uuid4(), org1),
                )

        # After transaction exits, connection reset clears app.company_id -> sees zero rows
        with pool.raw_connection() as conn:
            assert conn.execute("SELECT count(*) FROM opc.company").fetchone()[0] == 0
    finally:
        pool.close()

    # Readonly role cannot write at all
    with psycopg.connect(fresh_db["ro_dsn"]) as ro_conn:
        ro_conn.execute("SELECT set_config('app.company_id', %s, true)", (str(c1),))
        assert ro_conn.execute("SELECT count(*) FROM opc.company").fetchone()[0] == 1
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            ro_conn.execute("INSERT INTO opc.company(id, name) VALUES (%s, 'nope')", (uuid.uuid4(),))
