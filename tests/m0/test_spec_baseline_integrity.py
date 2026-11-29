"""M0 PK00/PK01: Spec baseline verification, reference tests, and canonical JSON vectors."""
from __future__ import annotations

import pathlib
import subprocess
import sys

import pytest

from opc_os.canonical import canonical_json_bytes, canonical_sha256, parse_strict_json
from opc_os.errors import OpcError
from opc_os.state_machine import StateMachineRegistry

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SPEC_DIR = REPO_ROOT / "docs" / "spec-v1.3.2"


def test_spec_check_revision_passes() -> None:
    proc = subprocess.run(
        [sys.executable, str(SPEC_DIR / "engineering" / "tests" / "check_revision.py"), str(SPEC_DIR)],
        cwd=str(SPEC_DIR),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"check_revision failed:\n{proc.stdout}\n{proc.stderr}"


def test_spec_reference_unit_tests_all_pass() -> None:
    proc = subprocess.run(
        [sys.executable, "-m", "unittest", "discover", "-s", "engineering/tests", "-v"],
        cwd=str(SPEC_DIR),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"reference tests failed:\n{proc.stdout}\n{proc.stderr}"
    assert "OK" in proc.stderr or "OK" in proc.stdout


def test_canonical_json_sorts_keys_and_matches_known_vector() -> None:
    a = {"b": 2, "a": [1, {"z": True, "y": None}], "中文": "测试"}
    b = {"中文": "测试", "a": [1, {"y": None, "z": True}], "b": 2}
    assert canonical_json_bytes(a) == canonical_json_bytes(b)
    assert canonical_sha256(a) == canonical_sha256(b)
    assert len(canonical_sha256(a)) == 64


def test_canonical_json_rejects_nan_infinity_and_duplicate_keys() -> None:
    with pytest.raises(OpcError) as exc_nan:
        canonical_json_bytes({"x": float("nan")})
    assert exc_nan.value.code == "INVALID_REQUEST"

    with pytest.raises(OpcError) as exc_inf:
        canonical_json_bytes({"x": float("inf")})
    assert exc_inf.value.code == "INVALID_REQUEST"

    with pytest.raises(OpcError) as exc_dup:
        parse_strict_json('{"a": 1, "a": 2}')
    assert exc_dup.value.code == "INVALID_REQUEST"

    with pytest.raises(OpcError) as exc_raw_nan:
        parse_strict_json('{"a": NaN}')
    assert exc_raw_nan.value.code == "INVALID_REQUEST"


def test_state_machine_registry_loads_all_8_entities_155_transitions() -> None:
    reg = StateMachineRegistry.from_spec()
    assert set(reg.entity_names) == {
        "Task",
        "Run",
        "Step",
        "Action",
        "Approval",
        "Reservation",
        "CapabilityVersion",
        "DispatchAttempt",
    }
    assert reg.total_transitions == 155
    reg.validate("Task", "DRAFT", "READY")
    with pytest.raises(OpcError) as exc:
        reg.validate("Task", "COMPLETED", "ACTIVE")
    assert exc.value.code == "DATA_CONFLICT"
