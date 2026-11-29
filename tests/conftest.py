"""Shared PostgreSQL test fixtures for OPC OS M0/M1 test suites."""
from __future__ import annotations

import os
import pathlib
import uuid
from typing import Iterator

import psycopg
import pytest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
MIGRATIONS_DIR = REPO_ROOT / "migrations"
SPEC_DIR = REPO_ROOT / "docs" / "spec-v1.3.2"

ADMIN_BASE_DSN = os.environ.get(
    "OPC_TEST_ADMIN_DSN",
    "postgresql://opc_admin:opc_admin_dev_password@127.0.0.1:54329/postgres",
)
APP_PASSWORD = os.environ.get("OPC_APP_DB_PASSWORD", "opc_app_dev_password")
RO_PASSWORD = os.environ.get("OPC_RO_DB_PASSWORD", "opc_ro_dev_password")
PG_HOST = os.environ.get("OPC_PG_HOST", "127.0.0.1")
PG_PORT = int(os.environ.get("OPC_PG_PORT", "54329"))


def make_dsn(user: str, password: str, dbname: str) -> str:
    return f"postgresql://{user}:{password}@{PG_HOST}:{PG_PORT}/{dbname}"


def create_temp_database(prefix: str = "opc_test") -> str:
    dbname = f"{prefix}_{uuid.uuid4().hex[:12]}"
    with psycopg.connect(ADMIN_BASE_DSN, autocommit=True) as conn:
        conn.execute(f'CREATE DATABASE "{dbname}"')
    return dbname


def drop_temp_database(dbname: str) -> None:
    with psycopg.connect(ADMIN_BASE_DSN, autocommit=True) as conn:
        conn.execute(
            """
            SELECT pg_terminate_backend(pid)
            FROM pg_stat_activity
            WHERE datname = %s AND pid <> pg_backend_pid()
            """,
            (dbname,),
        )
        conn.execute(f'DROP DATABASE IF EXISTS "{dbname}"')


@pytest.fixture()
def empty_db() -> Iterator[tuple[str, str]]:
    """Provides a brand-new empty PostgreSQL database (dbname, admin_dsn)."""
    dbname = create_temp_database("opc_empty")
    try:
        yield dbname, make_dsn("opc_admin", "opc_admin_dev_password", dbname)
    finally:
        drop_temp_database(dbname)


@pytest.fixture(scope="module")
def migrated_db() -> Iterator[dict[str, str]]:
    """Provides a freshly migrated database with admin, app, and readonly DSNs."""
    from opc_os.db.migrator import apply_migrations

    dbname = create_temp_database("opc_mig")
    admin_dsn = make_dsn("opc_admin", "opc_admin_dev_password", dbname)
    app_dsn = make_dsn("opc_app_role", APP_PASSWORD, dbname)
    ro_dsn = make_dsn("opc_readonly_role", RO_PASSWORD, dbname)
    apply_migrations(admin_dsn, MIGRATIONS_DIR)
    try:
        yield {
            "dbname": dbname,
            "admin_dsn": admin_dsn,
            "app_dsn": app_dsn,
            "ro_dsn": ro_dsn,
        }
    finally:
        drop_temp_database(dbname)


@pytest.fixture()
def fresh_db() -> Iterator[dict[str, str]]:
    """Provides an isolated migrated database per test for concurrency/mutation suites."""
    from opc_os.db.migrator import apply_migrations

    dbname = create_temp_database("opc_iso")
    admin_dsn = make_dsn("opc_admin", "opc_admin_dev_password", dbname)
    app_dsn = make_dsn("opc_app_role", APP_PASSWORD, dbname)
    ro_dsn = make_dsn("opc_readonly_role", RO_PASSWORD, dbname)
    apply_migrations(admin_dsn, MIGRATIONS_DIR)
    try:
        yield {
            "dbname": dbname,
            "admin_dsn": admin_dsn,
            "app_dsn": app_dsn,
            "ro_dsn": ro_dsn,
        }
    finally:
        drop_temp_database(dbname)
