"""CompanyGuard transactional serialization, idempotency receipts, audit, and outbox (TRANSACTIONS.md)."""
from __future__ import annotations

import dataclasses
import json
import time
import uuid
from typing import Any, Callable, TypeVar

import psycopg
from psycopg.rows import dict_row

from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError

T = TypeVar("T")


@dataclasses.dataclass
class GuardState:
    company_id: uuid.UUID
    stop_epoch: int
    stopped: bool
    event_seq: int
    recovery_epoch: int
    release_inventory_ref: str | None


class CompanyGuard:
    """Helper bound to a single tenant transaction holding FOR UPDATE on opc.company_guard."""

    def __init__(self, conn: psycopg.Connection, state: GuardState) -> None:
        self.conn = conn
        self.state = state

    @property
    def company_id(self) -> uuid.UUID:
        return self.state.company_id

    @classmethod
    def acquire(cls, conn: psycopg.Connection, company_id: uuid.UUID) -> "CompanyGuard":
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT company_id, stop_epoch, stopped, event_seq, recovery_epoch, release_inventory_ref
                FROM opc.company_guard
                WHERE company_id = %s
                FOR UPDATE
                """,
                (company_id,),
            )
            row = cur.fetchone()
        if row is None:
            raise OpcError("PERMISSION_DENIED", "Company not found or inaccessible")
        return cls(
            conn=conn,
            state=GuardState(
                company_id=row["company_id"],
                stop_epoch=int(row["stop_epoch"]),
                stopped=bool(row["stopped"]),
                event_seq=int(row["event_seq"]),
                recovery_epoch=int(row["recovery_epoch"]),
                release_inventory_ref=row["release_inventory_ref"],
            ),
        )

    def require_not_stopped(self) -> None:
        if self.state.stopped:
            raise OpcError(
                "TASK_OBSOLETE",
                f"Company is stopped at stop_epoch={self.state.stop_epoch}",
                current_version=self.state.stop_epoch,
            )

    def next_event_seq(self) -> int:
        self.state.event_seq += 1
        self.conn.execute(
            "UPDATE opc.company_guard SET event_seq = %s WHERE company_id = %s",
            (self.state.event_seq, self.company_id),
        )
        return self.state.event_seq

    def emit_outbox(
        self,
        event_type: str,
        aggregate_id: uuid.UUID,
        aggregate_version: int,
        payload: dict[str, Any],
    ) -> tuple[uuid.UUID, int]:
        event_id = uuid.uuid4()
        seq = self.next_event_seq()
        self.conn.execute(
            """
            INSERT INTO opc.outbox
              (company_id, id, source_sequence, event_type, aggregate_id, aggregate_version, payload)
            VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb)
            """,
            (
                self.company_id,
                event_id,
                seq,
                event_type,
                aggregate_id,
                aggregate_version,
                json.dumps(payload, default=str),
            ),
        )
        return event_id, seq

    def record_audit(
        self,
        principal_id: uuid.UUID,
        command_ref: str,
        outcome: str,
        evidence_ref: str,
    ) -> uuid.UUID:
        audit_id = uuid.uuid4()
        self.conn.execute(
            """
            INSERT INTO opc.audit_record
              (company_id, id, principal_id, command_ref, outcome, evidence_ref)
            VALUES (%s, %s, %s, %s, %s, %s)
            """,
            (self.company_id, audit_id, principal_id, command_ref, outcome, evidence_ref),
        )
        return audit_id

    def check_receipt(
        self,
        principal_id: uuid.UUID,
        operation: str,
        idem_key: str,
        request_hash: str,
    ) -> str | None:
        """Return existing response_ref on exact replay; raise DATA_CONFLICT on same key with different params."""
        with self.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT request_hash, response_ref
                FROM opc.command_receipt
                WHERE company_id = %s AND principal_id = %s AND operation = %s AND idem_key = %s
                """,
                (self.company_id, principal_id, operation, idem_key),
            )
            row = cur.fetchone()
        if row is None:
            return None
        if row["request_hash"] != request_hash:
            raise OpcError(
                "DATA_CONFLICT",
                f"Idempotency key {idem_key!r} reused for {operation} with different parameters",
            )
        return str(row["response_ref"])

    def record_receipt(
        self,
        principal_id: uuid.UUID,
        operation: str,
        idem_key: str,
        request_hash: str,
        response_ref: str,
    ) -> uuid.UUID:
        receipt_id = uuid.uuid4()
        self.conn.execute(
            """
            INSERT INTO opc.command_receipt
              (company_id, id, principal_id, operation, idem_key, request_hash, response_ref)
            VALUES (%s, %s, %s, %s, %s, %s, %s)
            """,
            (self.company_id, receipt_id, principal_id, operation, idem_key, request_hash, response_ref),
        )
        return receipt_id

    def save_result_record(
        self,
        *,
        result_ref: str,
        entity_type: str,
        entity_id: str,
        owner_principal_id: uuid.UUID,
        current_version: int,
        status: str,
        payload: dict[str, Any],
        required_permission: str = "read.basic",
        scope_ref: str = "company",
    ) -> None:
        self.conn.execute(
            """
            INSERT INTO opc.result_record
              (company_id, result_ref, entity_type, entity_id, owner_principal_id,
               required_permission, scope_ref, current_version, status, payload)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
            ON CONFLICT (company_id, result_ref) DO UPDATE
            SET current_version = EXCLUDED.current_version,
                status = EXCLUDED.status,
                payload = EXCLUDED.payload
            """,
            (
                self.company_id,
                result_ref,
                entity_type,
                entity_id,
                owner_principal_id,
                required_permission,
                scope_ref,
                current_version,
                status,
                json.dumps(payload, default=str),
            ),
        )

    def fetch_result_summary(self, result_ref: str) -> dict[str, Any] | None:
        with self.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT result_ref, entity_type, entity_id, current_version, status, payload
                FROM opc.result_record
                WHERE company_id = %s AND result_ref = %s
                """,
                (self.company_id, result_ref),
            )
            return cur.fetchone()


def run_guarded_tx(
    pool: DbPoolManager,
    company_id: uuid.UUID,
    fn: Callable[[CompanyGuard], T],
    *,
    max_retries: int = 3,
) -> T:
    """Execute fn(CompanyGuard) with bounded retry on deadlock/serialization failures (no network side effects!)."""
    attempt = 0
    while True:
        attempt += 1
        try:
            with pool.tenant_transaction(company_id) as conn:
                guard = CompanyGuard.acquire(conn, company_id)
                return fn(guard)
        except (psycopg.errors.DeadlockDetected, psycopg.errors.SerializationFailure):
            if attempt >= max_retries:
                raise OpcError("RESOURCE_BUSY", "Database serialization contention exceeded retry bound", retryable=True)
            time.sleep(0.02 * attempt)
