"""Strict canonical JSON serialization and SHA-256 hashing (DISPATCH_ATTEMPT_PROTOCOL.md).

Rejects NaN, Infinity, -Infinity, and duplicate JSON object keys.
"""
from __future__ import annotations

import datetime
import hashlib
import json
import math
import uuid
from typing import Any

from opc_os.errors import OpcError


def _normalize(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise OpcError("INVALID_REQUEST", f"Non-finite float not permitted in canonical JSON: {value}")
        return value
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, (datetime.datetime, datetime.date)):
        return value.isoformat()
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            if not isinstance(k, str):
                raise OpcError("INVALID_REQUEST", f"JSON object key must be string, got {type(k).__name__}")
            out[k] = _normalize(v)
        return out
    if isinstance(value, (list, tuple)):
        return [_normalize(item) for item in value]
    raise OpcError("INVALID_REQUEST", f"Unsupported type for canonical JSON: {type(value).__name__}")


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, val in pairs:
        if key in obj:
            raise OpcError("INVALID_REQUEST", f"Duplicate JSON key detected: {key!r}")
        obj[key] = val
    return obj


def _reject_constant(token: str) -> Any:
    raise OpcError("INVALID_REQUEST", f"Non-standard JSON constant rejected: {token}")


def parse_strict_json(raw: bytes | str) -> Any:
    """Parse JSON while strictly rejecting duplicate keys and NaN/Infinity constants."""
    text = raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else raw
    try:
        return json.loads(
            text,
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_constant,
        )
    except OpcError:
        raise
    except Exception as exc:
        raise OpcError("INVALID_REQUEST", f"Malformed JSON payload: {exc}") from exc


def canonical_json_bytes(value: Any) -> bytes:
    """Serialize value to deterministic UTF-8 canonical JSON bytes."""
    normalized = _normalize(value)
    try:
        rendered = json.dumps(
            normalized,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        )
    except (ValueError, TypeError) as exc:
        raise OpcError("INVALID_REQUEST", f"Canonical JSON serialization failed: {exc}") from exc
    return rendered.encode("utf-8")


def canonical_sha256(value: Any) -> str:
    """Compute lowercase 64-hex SHA-256 over canonical JSON bytes."""
    return hashlib.sha256(canonical_json_bytes(value)).hexdigest()
