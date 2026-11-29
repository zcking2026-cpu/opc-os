"""M0 G03 adapter capability probes and G04 restricted sandbox runner."""
from __future__ import annotations

import dataclasses
import enum
import json
import os
import pathlib
import subprocess
import sys
import tempfile
from typing import Any


class CapabilitySupport(str, enum.Enum):
    SUPPORTED = "supported"
    UNSUPPORTED = "unsupported"
    UNKNOWN = "unknown"


class AdapterProbeSuite:
    """Probes runtime/provider adapters without fabricating unverified capabilities (G03 / Q-04)."""

    def run_all_probes(self) -> dict[str, dict[str, Any]]:
        from opc_os.config import get_settings

        cfg = get_settings()
        has_openai = bool(cfg.openai_api_key or os.environ.get("OPENAI_API_KEY"))
        has_anthropic = bool(os.environ.get("ANTHROPIC_API_KEY"))
        has_gemini = bool(os.environ.get("GEMINI_API_KEY"))
        any_official_key = has_openai or has_anthropic or has_gemini

        return {
            "deterministic_t0": {
                "describe": CapabilitySupport.SUPPORTED,
                "start": CapabilitySupport.SUPPORTED,
                "status": CapabilitySupport.SUPPORTED,
                "events": CapabilitySupport.SUPPORTED,
                "checkpoint": CapabilitySupport.SUPPORTED,
                "resume": CapabilitySupport.SUPPORTED,
                "cancel": CapabilitySupport.SUPPORTED,
                "artifacts": CapabilitySupport.SUPPORTED,
                "usage": CapabilitySupport.SUPPORTED,
                "health": CapabilitySupport.SUPPORTED,
                "cleanup": CapabilitySupport.SUPPORTED,
                "safe_degradation": "deterministic_local_fail_closed",
            },
            "official_model_api": {
                "describe": CapabilitySupport.SUPPORTED,
                "start": CapabilitySupport.SUPPORTED if any_official_key else CapabilitySupport.UNKNOWN,
                "usage": CapabilitySupport.SUPPORTED,
                "pricing_mode": "model_name_plus_versioned_official_catalog",
                "hard_provider_spend_cap": CapabilitySupport.UNKNOWN,
                "cancel_no_charge_guarantee": CapabilitySupport.UNKNOWN,
                "configured_providers": {
                    "openai": has_openai,
                    "anthropic": has_anthropic,
                    "gemini": has_gemini,
                },
                "safe_degradation": "use_deterministic_stub_until_api_key_configured_and_retain_risk_reserve",
            },
            "mcp_stdio_local": {
                "describe": CapabilitySupport.SUPPORTED,
                "schema_validation": CapabilitySupport.SUPPORTED,
                "output_schema": CapabilitySupport.SUPPORTED,
                "external_idempotency": CapabilitySupport.UNKNOWN,
                "safe_degradation": "require_explicit_approval_and_no_blind_retry",
            },
            "codex_runtime": {
                "describe": CapabilitySupport.UNKNOWN,
                "checkpoint": CapabilitySupport.UNKNOWN,
                "resume": CapabilitySupport.UNKNOWN,
                "cancel": CapabilitySupport.UNKNOWN,
                "usage": CapabilitySupport.UNKNOWN,
                "safe_degradation": "deferred_to_stage2_block_until_probed",
            },
        }

    def check_capability_or_degrade(self, adapter_name: str, capability: str) -> dict[str, Any]:
        matrix = self.run_all_probes()
        adapter = matrix.get(adapter_name)
        if adapter is None:
            return {
                "allowed": False,
                "status": CapabilitySupport.UNKNOWN.value,
                "fallback": "require_manual_or_block",
            }
        status = adapter.get(capability, CapabilitySupport.UNKNOWN)
        if status == CapabilitySupport.SUPPORTED:
            return {"allowed": True, "status": status.value, "fallback": None}
        return {
            "allowed": False,
            "status": status.value if isinstance(status, CapabilitySupport) else str(status),
            "fallback": "require_manual_or_block",
        }


@dataclasses.dataclass
class SandboxResult:
    exit_code: int
    stdout: str
    stderr: str
    audit_events: list[dict[str, Any]]
    timed_out: bool = False


_AUDIT_HARNESS_TEMPLATE = r'''
import json, os, pathlib, sys

WORKSPACE = pathlib.Path(os.environ["OPC_SANDBOX_WORKSPACE"]).resolve()
AUDIT_FILE = pathlib.Path(os.environ["OPC_SANDBOX_AUDIT"]).resolve()
ALLOWED_READ_ROOTS = [
    WORKSPACE,
    pathlib.Path(sys.prefix).resolve(),
    pathlib.Path(sys.base_prefix).resolve(),
    pathlib.Path(sys.executable).resolve().parent,
]

def _log_denial(event_name, detail):
    with open(AUDIT_FILE, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"event": event_name, "detail": detail}) + "\n")

def _is_under(target: pathlib.Path, roots: list[pathlib.Path]) -> bool:
    try:
        resolved = target.resolve()
    except Exception:
        return False
    for r in roots:
        try:
            resolved.relative_to(r)
            return True
        except ValueError:
            continue
    return False

def _audit_hook(event, args):
    if event in ("socket.__new__", "socket.connect", "socket.bind", "socket.sendmsg", "socket.getaddrinfo", "urllib.Request"):
        _log_denial("SANDBOX_NETWORK_DENIED", f"{event}:{args!r}")
        raise PermissionError(f"Sandbox denied network operation: {event}")
    if event in ("subprocess.Popen", "os.system", "os.posix_spawn", "os.startfile"):
        _log_denial("SANDBOX_PROC_DENIED", f"{event}:{args!r}")
        raise PermissionError(f"Sandbox denied process execution: {event}")
    if event == "open":
        path_arg = args[0]
        mode = args[1] if len(args) > 1 and isinstance(args[1], str) else "r"
        if isinstance(path_arg, (str, bytes, os.PathLike)):
            p = pathlib.Path(os.fsdecode(path_arg))
            if not p.is_absolute():
                p = WORKSPACE / p
            if p.resolve() == AUDIT_FILE:
                return
            is_write = any(ch in mode for ch in ("w", "a", "+", "x"))
            if is_write:
                if not _is_under(p, [WORKSPACE]):
                    _log_denial("SANDBOX_FS_DENIED", f"write:{p}")
                    raise PermissionError(f"Sandbox denied write outside workspace: {p}")
            else:
                if not _is_under(p, ALLOWED_READ_ROOTS):
                    _log_denial("SANDBOX_FS_DENIED", f"read:{p}")
                    raise PermissionError(f"Sandbox denied read outside workspace: {p}")
    if event in ("os.listdir", "os.scandir"):
        for arg in args:
            if isinstance(arg, (str, bytes, os.PathLike)):
                p = pathlib.Path(os.fsdecode(arg))
                if not p.is_absolute():
                    p = WORKSPACE / p
                if not _is_under(p, ALLOWED_READ_ROOTS):
                    _log_denial("SANDBOX_FS_DENIED", f"{event}:{p}")
                    raise PermissionError(f"Sandbox denied dir read outside workspace: {p}")
    if event in ("os.remove", "os.unlink", "os.rename", "os.mkdir", "os.rmdir"):
        for arg in args:
            if isinstance(arg, (str, bytes, os.PathLike)):
                p = pathlib.Path(os.fsdecode(arg))
                if not p.is_absolute():
                    p = WORKSPACE / p
                if not _is_under(p, [WORKSPACE]):
                    _log_denial("SANDBOX_FS_DENIED", f"{event}:{p}")
                    raise PermissionError(f"Sandbox denied fs op outside workspace: {p}")

# Scrub harness env keys before executing untrusted payload
os.environ.pop("OPC_SANDBOX_WORKSPACE", None)
os.environ.pop("OPC_SANDBOX_AUDIT", None)
sys.addaudithook(_audit_hook)

payload_code = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
exec(compile(payload_code, "<sandbox_payload>", "exec"), {"__name__": "__main__"})
'''


class RestrictedSandboxRunner:
    """Executes untrusted Python payloads with stripped secrets, FS jail, network block & audit log (G04).

    NOTE (THREAT_MODEL.md / Q-07): This provides deterministic M0/M1 Python-level boundary enforcement
    for local development and testing. Arbitrary native/adversarial binaries require OS/microVM isolation
    (e.g., Firecracker / gVisor / rootless container with --network=none) before production rollout.
    """

    SAFE_ENV_KEYS = ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "LANG", "LC_ALL")

    def __init__(self, workspace_root: pathlib.Path) -> None:
        self.workspace_root = workspace_root.resolve()
        self.workspace_root.mkdir(parents=True, exist_ok=True)

    def _build_clean_env(self, audit_file: pathlib.Path, temp_dir: pathlib.Path) -> dict[str, str]:
        env: dict[str, str] = {}
        for key in self.SAFE_ENV_KEYS:
            if key in os.environ:
                env[key] = os.environ[key]
        env["TEMP"] = str(temp_dir)
        env["TMP"] = str(temp_dir)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env["PYTHONUTF8"] = "1"
        env["OPC_SANDBOX_WORKSPACE"] = str(self.workspace_root)
        env["OPC_SANDBOX_AUDIT"] = str(audit_file)
        return env

    def run_python(self, code: str, *, timeout_seconds: float = 10.0) -> SandboxResult:
        with tempfile.TemporaryDirectory(prefix="opc_sbx_") as td:
            td_path = pathlib.Path(td)
            harness_path = td_path / "harness.py"
            payload_path = self.workspace_root / f".opc_payload_{os.getpid()}.py"
            audit_path = td_path / "audit.jsonl"
            harness_path.write_text(_AUDIT_HARNESS_TEMPLATE, encoding="utf-8")
            payload_path.write_text(code, encoding="utf-8")
            audit_path.write_text("", encoding="utf-8")
            env = self._build_clean_env(audit_path, td_path)
            try:
                proc = subprocess.run(
                    [sys.executable, "-I", str(harness_path), str(payload_path)],
                    cwd=str(self.workspace_root),
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=timeout_seconds,
                    check=False,
                )
                events = self._read_audit(audit_path)
                return SandboxResult(
                    exit_code=proc.returncode,
                    stdout=proc.stdout,
                    stderr=proc.stderr,
                    audit_events=events,
                    timed_out=False,
                )
            except subprocess.TimeoutExpired as exc:
                events = self._read_audit(audit_path)
                events.append({"event": "SANDBOX_TIMEOUT", "detail": f"exceeded {timeout_seconds}s"})
                return SandboxResult(
                    exit_code=-1,
                    stdout=exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or ""),
                    stderr=exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or ""),
                    audit_events=events,
                    timed_out=True,
                )
            finally:
                payload_path.unlink(missing_ok=True)

    @staticmethod
    def _read_audit(audit_path: pathlib.Path) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        if audit_path.exists():
            for line in audit_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    events.append(json.loads(line))
        return events
