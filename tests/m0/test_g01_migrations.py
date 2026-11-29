"""M0 G01: Migration apply, idempotency, rollback/re-apply, and all 8 spec SQL fixtures on live PG16."""
from __future__ import annotations

import pathlib

import psycopg
import pytest

from opc_os.db.migrator import apply_migrations, list_migration_files, reset_opc_schema, verify_migrations
from tests.conftest import MIGRATIONS_DIR, SPEC_DIR, create_temp_database, drop_temp_database, make_dsn

SPEC_SQL_FIXTURES = [
    "execution_boundaries.sql",
    "billing_modes.sql",
    "refund_replay.sql",
    "event_recovery.sql",
    "event_tenant_isolation.sql",
    "artifact_lineage.sql",
    "rework_round.sql",
    "direction_publish.sql",
]


def test_g01_apply_idempotent_and_reset_reapply(empty_db: tuple[str, str]) -> None:
    _, admin_dsn = empty_db
    expected_count = len(list_migration_files(MIGRATIONS_DIR))
    assert expected_count >= 7
    first = apply_migrations(admin_dsn, MIGRATIONS_DIR)
    assert len(first) == expected_count

    # Re-running is idempotent and applies 0 new migrations
    second = apply_migrations(admin_dsn, MIGRATIONS_DIR)
    assert second == []

    # Verify table counts and checksums
    report = verify_migrations(admin_dsn, MIGRATIONS_DIR)
    assert report["applied_count"] == expected_count
    assert report["checksum_mismatches"] == []
    assert report["opc_table_count"] >= 65

    # Clean rollback / reset leaves zero half-tables, and re-apply succeeds identically
    reset_opc_schema(admin_dsn)
    with psycopg.connect(admin_dsn) as conn:
        exists = conn.execute(
            "SELECT EXISTS(SELECT 1 FROM information_schema.schemata WHERE schema_name='opc')"
        ).fetchone()[0]
    assert exists is False

    reapplied = apply_migrations(admin_dsn, MIGRATIONS_DIR)
    assert len(reapplied) == expected_count


@pytest.mark.parametrize("fixture_name", SPEC_SQL_FIXTURES)
def test_g01_spec_sql_fixture_passes_on_live_pg16(fixture_name: str) -> None:
    """Execute each verbatim v1.3.2 SQL fixture against a fresh PG16 database with 0001-0003."""
    dbname = create_temp_database("opc_fix")
    admin_dsn = make_dsn("opc_admin", "opc_admin_dev_password", dbname)
    try:
        # Install exact 3 spec SQL files in spec order
        with psycopg.connect(admin_dsn, autocommit=True) as conn:
            for base_sql in ["0001_core_schema.sql", "0002_billing_extension.sql", "0003_event_recovery.sql"]:
                conn.execute((MIGRATIONS_DIR / base_sql).read_text(encoding="utf-8"))

            fixture_path = SPEC_DIR / "engineering" / "tests" / fixture_name
            sql_text = fixture_path.read_text(encoding="utf-8")
            # Execute the fixture SQL
            conn.execute(sql_text)
    finally:
        drop_temp_database(dbname)
