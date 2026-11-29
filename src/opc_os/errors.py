"""Unified error classification and Error Envelope matching specifications/ERROR_CODES.md & schemas/Error.json."""
from __future__ import annotations

import uuid
from typing import Any

ERROR_HTTP_STATUS: dict[str, int] = {
    "INVALID_REQUEST": 400,
    "PERMISSION_DENIED": 403,
    "SECURITY_VIOLATION": 403,
    "BUDGET_EXCEEDED": 402,
    "DATA_CONFLICT": 409,
    "TASK_OBSOLETE": 409,
    "STALE_LEASE": 409,
    "NO_FEASIBLE_PROFILE": 422,
    "CAPABILITY_INSUFFICIENT": 422,
    "CONTEXT_OVERFLOW": 422,
    "RETRIEVAL_INSUFFICIENT": 422,
    "INVALID_OUTPUT": 422,
    "RESOURCE_BUSY": 503,
    "TOOL_UNAVAILABLE": 503,
    "TOOL_SCHEMA_CHANGED": 409,
    "MODEL_TIMEOUT": 504,
    "EXTERNAL_STATE_UNKNOWN": 502,
}

ALL_ERROR_CODES: frozenset[str] = frozenset(ERROR_HTTP_STATUS.keys())


class OpcError(Exception):
    """Structured domain exception convertible to the canonical Error JSON envelope."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        retryable: bool = False,
        detail_ref: str | None = None,
        correlation_id: str | None = None,
        current_version: int | None = None,
        external_state: str | None = None,
        usage_pending: bool | None = None,
        http_status: int | None = None,
    ) -> None:
        if code not in ALL_ERROR_CODES:
            raise ValueError(f"Unknown OPC error code: {code}")
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable
        self.detail_ref = detail_ref or f"err:{code.lower()}:{message[:120]}"
        self.correlation_id = correlation_id or str(uuid.uuid4())
        self.current_version = current_version
        self.external_state = external_state
        self.usage_pending = usage_pending
        self.http_status = http_status if http_status is not None else ERROR_HTTP_STATUS[code]

    def to_envelope(self) -> dict[str, Any]:
        env: dict[str, Any] = {
            "code": self.code,
            "retryable": self.retryable,
            "detail_ref": self.detail_ref,
            "correlation_id": self.correlation_id,
        }
        if self.current_version is not None:
            env["current_version"] = self.current_version
        if self.external_state is not None:
            env["external_state"] = self.external_state
        if self.usage_pending is not None:
            env["usage_pending"] = self.usage_pending
        return env
