"""M0 G03: Adapter capability probe matrix and safe degradation on unknown/unsupported."""
from __future__ import annotations

from opc_os.gateways.sandbox import AdapterProbeSuite, CapabilitySupport


def test_g03_probe_matrix_reports_explicit_states_and_degrades_safely() -> None:
    suite = AdapterProbeSuite()
    matrix = suite.run_all_probes()

    assert "deterministic_t0" in matrix
    assert "official_model_api" in matrix
    assert "mcp_stdio_local" in matrix
    assert "codex_runtime" in matrix

    # Deterministic T0 probe runs locally and verifies exact capabilities
    t0 = matrix["deterministic_t0"]
    assert t0["describe"] == CapabilitySupport.SUPPORTED
    assert t0["cancel"] == CapabilitySupport.SUPPORTED
    assert t0["usage"] == CapabilitySupport.SUPPORTED

    # Unconfigured external providers MUST report UNKNOWN / UNSUPPORTED, NEVER fabricated SUPPORTED
    codex = matrix["codex_runtime"]
    assert codex["checkpoint"] == CapabilitySupport.UNKNOWN
    assert codex["resume"] == CapabilitySupport.UNKNOWN
    assert codex["safe_degradation"] is not None

    # Safe degradation check: requesting an unsupported/unknown capability returns fail-safe fallback
    decision = suite.check_capability_or_degrade("codex_runtime", "checkpoint")
    assert decision["allowed"] is False
    assert decision["fallback"] == "require_manual_or_block"
