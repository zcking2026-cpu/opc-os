"""Versioned PostgreSQL migration runner and verifier (M0 / G01)."""
from __future__ import annotations

import hashlib
import pathlib
from typing import Any

import psycopg

from opc_os.errors import OpcError


def _file_sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def list_migration_files(migrations_dir: pathlib.Path) -> list[pathlib.Path]:
    return sorted(p for p in migrations_dir.glob("*.sql") if p.is_file())


def apply_migrations(admin_dsn: str, migrations_dir: pathlib.Path) -> list[str]:
    """Apply pending SQL migrations in lexical order; idempotent on re-run."""
    files = list_migration_files(migrations_dir)
    if not files:
        raise OpcError("INVALID_REQUEST", f"No migration files found in {migrations_dir}")

    applied_now: list[str] = []
    with psycopg.connect(admin_dsn, autocommit=True) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS public.opc_schema_migrations (
              version text PRIMARY KEY,
              checksum text NOT NULL,
              applied_at timestamptz NOT NULL DEFAULT now()
            )
            """
        )
        existing = {
            row[0]: row[1]
            for row in conn.execute("SELECT version, checksum FROM public.opc_schema_migrations").fetchall()
        }

        for sql_file in files:
            version = sql_file.name
            checksum = _file_sha256(sql_file)
            if version in existing:
                if existing[version] != checksum:
                    raise OpcError(
                        "DATA_CONFLICT",
                        f"Migration checksum mismatch for {version}: DB={existing[version]} vs file={checksum}",
                    )
                continue
            sql_text = sql_file.read_text(encoding="utf-8")
            conn.execute(sql_text)
            conn.execute(
                "INSERT INTO public.opc_schema_migrations (version, checksum) VALUES (%s, %s)",
                (version, checksum),
            )
            applied_now.append(version)

    return applied_now


def verify_migrations(admin_dsn: str, migrations_dir: pathlib.Path) -> dict[str, Any]:
    """Verify applied migration versions, checksums, and opc schema table count."""
    files = {p.name: _file_sha256(p) for p in list_migration_files(migrations_dir)}
    with psycopg.connect(admin_dsn) as conn:
        applied = {
            row[0]: row[1]
            for row in conn.execute("SELECT version, checksum FROM public.opc_schema_migrations").fetchall()
        }
        table_count = conn.execute(
            """
            SELECT count(*)
            FROM information_schema.tables
            WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'
            """
        ).fetchone()[0]

    mismatches = [
        v for v, c in applied.items() if v in files and files[v] != c
    ]
    pending = [v for v in files if v not in applied]
    return {
        "applied_count": len(applied),
        "pending": pending,
        "checksum_mismatches": mismatches,
        "opc_table_count": int(table_count),
    }


def reset_opc_schema(admin_dsn: str) -> None:
    """Drop opc schema and migration ledger cleanly (ONLY for test / empty-DB rollback G01)."""
    with psycopg.connect(admin_dsn, autocommit=True) as conn:
        conn.execute("DROP SCHEMA IF EXISTS opc CASCADE")
        conn.execute("DROP TABLE IF EXISTS public.opc_schema_migrations")
