"""M1 G14 & G15: Static profile hard-filter, Wilson 95% LB, weight cannot authorize, T0 preservation, cost band & context overflow."""
from __future__ import annotations

import pytest

from opc_os.errors import OpcError
from opc_os.scheduler.context import ContextLayer, assemble_context
from opc_os.scheduler.profiles import ProfileCandidate, select_execution_profile, wilson_lower_bound


def test_g14_weight_100_unauthorized_rejected_and_t0_candidate_preserved() -> None:
    candidates = [
        ProfileCandidate(
            profile_id="prof-super-unauth",
            tier="T5",
            authorized=False,  # Weight=100, dirt cheap, STILL unauthorized -> MUST be rejected!
            c=100, m=100, t=100, a=100,
            expected_cost=1,
            trials=100, passes=100,
        ),
        ProfileCandidate(
            profile_id="prof-t0-program",
            tier="T0",
            authorized=True,
            c=85, m=80, t=100, a=100,
            expected_cost=0,
            trials=80, passes=80,
        ),
        ProfileCandidate(
            profile_id="prof-t3-llm",
            tier="T3",
            authorized=True,
            c=95, m=95, t=95, a=95,
            expected_cost=500,
            trials=80, passes=80,
        ),
    ]
    res = select_execution_profile(candidates, quality_floor=0.90, fit_min=70.0, cost_band_pct=0.0, min_trials=30)
    assert res.selected.profile_id == "prof-t0-program"
    assert res.rejected["prof-super-unauth"] == "unauthorized"


def test_g15_cost_band_tolerance_and_no_feasible_profile() -> None:
    """Spec example (WEIGHT_SCORING_ALGORITHM.md): costs 100/110/111, fits 80/90/99 -> 0% picks 100, 10% picks 110."""
    cands = [
        ProfileCandidate("p100", "T2", True, c=80, m=80, t=80, a=80, expected_cost=100, trials=80, passes=80),
        ProfileCandidate("p110", "T3", True, c=90, m=90, t=90, a=90, expected_cost=110, trials=80, passes=80),
        ProfileCandidate("p111", "T4", True, c=99, m=99, t=99, a=99, expected_cost=111, trials=80, passes=80),
        ProfileCandidate("p-low-n", "T1", True, c=95, m=95, t=95, a=95, expected_cost=10, trials=5, passes=5),
    ]
    # Default 0% tolerance picks cheapest qualified (p100); p-low-n rejected as needs_validation
    r0 = select_execution_profile(cands, quality_floor=0.90, cost_band_pct=0.0)
    assert r0.selected.profile_id == "p100"
    assert r0.rejected["p-low-n"] == "needs_validation"

    # Authorized 10% tolerance picks highest fit within [100, 110] -> p110 (p111 is outside band!)
    r10 = select_execution_profile(cands, quality_floor=0.90, cost_band_pct=10.0)
    assert r10.selected.profile_id == "p110"

    # Wilson 95% LB check: floor=0.95 with 100% pass requires >= 73 trials (72 < 0.95 <= 73)
    assert wilson_lower_bound(72, 72) < 0.95
    assert wilson_lower_bound(73, 73) >= 0.95

    # When no candidate passes hard gates -> explicit NO_FEASIBLE_PROFILE error
    with pytest.raises(OpcError) as no_prof:
        select_execution_profile(cands, quality_floor=0.99, max_budget=50)
    assert no_prof.value.code == "NO_FEASIBLE_PROFILE"


def test_g16_context_assembler_preserves_fixed_governance_under_overflow() -> None:
    layers = [
        ContextLayer(name="constitution", content="HUMAN_SOVEREIGNTY_RULE", pinned=True, priority=1),
        ContextLayer(name="goal_and_acceptance", content="ROOT_GOAL_V1_ACCEPTANCE_CRITERIA", pinned=True, priority=2),
        ContextLayer(name="working_notes", content="X" * 4000, pinned=False, priority=8),
    ]
    assembled = assemble_context(layers, max_tokens=200, output_reserve_tokens=50)
    assert "HUMAN_SOVEREIGNTY_RULE" in assembled.rendered_text
    assert "ROOT_GOAL_V1_ACCEPTANCE_CRITERIA" in assembled.rendered_text
    assert assembled.truncated_layers == ["working_notes"]
    assert assembled.estimated_tokens <= 150

    # If pinned governance itself cannot fit with output reserve -> explicit CONTEXT_OVERFLOW (never drops governance!)
    with pytest.raises(OpcError) as overflow:
        assemble_context(layers, max_tokens=10, output_reserve_tokens=8)
    assert overflow.value.code == "CONTEXT_OVERFLOW"
