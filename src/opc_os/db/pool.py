"""PostgreSQL connection pooling with strict per-transaction RLS tenant scoping (G02)."""
from __future__ import annotations

import contextlib
import uuid
from typing import Iterator

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool


def _reset_session(conn: psycopg.Connection) -> None:
    """Clear all session-level GUCs (including app.company_id) before returning to pool."""
    if conn.info.transaction_status != psycopg.pq.TransactionStatus.IDLE:
        conn.rollback()
    with conn.cursor() as cur:
        cur.execute("RESET ALL")
    conn.commit()


class DbPoolManager:
    """Manages a PostgreSQL connection pool with strict tenant isolation."""

    def __init__(self, dsn: str, *, min_size: int = 1, max_size: int = 16) -> None:
        self.dsn = dsn
        self._pool = ConnectionPool(
            conninfo=dsn,
            min_size=min_size,
            max_size=max_size,
            open=True,
            reset=_reset_session,
        )

    def close(self) -> None:
        self._pool.close()

    @contextlib.contextmanager
    def raw_connection(self) -> Iterator[psycopg.Connection]:
        """Acquire a connection without setting app.company_id (for auth token lookup or diagnostics)."""
        with self._pool.connection() as conn:
            try:
                yield conn
                if conn.info.transaction_status == psycopg.pq.TransactionStatus.INTRANS:
                    conn.commit()
            except BaseException:
                if conn.info.transaction_status != psycopg.pq.TransactionStatus.IDLE:
                    conn.rollback()
                raise

    @contextlib.contextmanager
    def tenant_transaction(
        self,
        company_id: uuid.UUID,
        *,
        row_factory: object | None = None,
    ) -> Iterator[psycopg.Connection]:
        """Execute a single transaction with transaction-local app.company_id set for FORCE RLS."""
        with self._pool.connection() as conn:
            old_rf = conn.row_factory
            if row_factory is not None:
                conn.row_factory = row_factory  # type: ignore[assignment]
            try:
                with conn.transaction():
                    conn.execute(
                        "SELECT set_config('app.company_id', %s, true)",
                        (str(company_id),),
                    )
                    yield conn
            finally:
                conn.row_factory = old_rf


def dict_conn_factory() -> object:
    return dict_row
