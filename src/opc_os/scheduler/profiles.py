"""Static execution profile selection with Wilson 95% lower bound, fit score & cost-band tie-break (PK03 / PK08 / G14 / G15)."""
from __future__ import annotations

import dataclasses
import math
from typing import Any

from opc_os.errors import OpcError


@dataclasses.dataclass(frozen=True)
class ProfileCandidate:
    profile_id: str
    tier: str  # T0..T5
    authorized: bool
    c: float
    m: float
    t: float
    a: float
    expected_cost: float
    trials: int = 0
    passes: int = 0
    certified_quality: float | None = None
    quarantined: bool = False
    scopes: tuple[str, ...] = ("default",)
    capabilities: tuple[str, ...] = ()
    evidence_ref: str | None = None


@dataclasses.dataclass(frozen=True)
class ScoredProfile:
    candidate: ProfileCandidate
    fit: float
    quality_lb: float


@dataclasses.dataclass(frozen=True)
class ProfileSelectionResult:
    selected: ProfileCandidate
    fit: float
    quality_lb: float
    qualified_count: int
    cost_band_ceiling: float
    rejected: dict[str, str]
    audit_candidates: list[dict[str, Any]]


def _is_finite_num(v: Any) -> bool:
    return type(v) in (int, float) and math.isfinite(v)


def wilson_lower_bound(passes: int, trials: int, z: float = 1.96) -> float:
    """Two-sided 95% Wilson score interval lower bound (z=1.96, WEIGHT_SCORING_ALGORITHM.md)."""
    if trials <= 0 or passes < 0 or passes > trials:
        return 0.0
    p = passes / trials
    z2 = z * z
    denom = 1.0 + z2 / trials
    center = p + z2 / (2.0 * trials)
    margin = z * math.sqrt((p * (1.0 - p) + z2 / (4.0 * trials)) / trials)
    return max(0.0, (center - margin) / denom)


def compute_fit(c: float, m: float, t: float, a: float) -> float:
    """Exact spec formula: fit = (35*C + 25*M + 25*T + 15*A) / 100."""
    return (35.0 * c + 25.0 * m + 25.0 * t + 15.0 * a) / 100.0


def select_execution_profile(
    candidates: list[ProfileCandidate],
    *,
    quality_floor: float,
    fit_min: float = 70.0,
    cost_band_pct: float = 0.0,
    min_trials: int = 30,
    max_budget: float | None = None,
    required_scope: str | None = None,
    required_capabilities: set[str] | None = None,
) -> ProfileSelectionResult:
    """Hard-filter candidates (auth, quarantine, scope, capabilities, budget, fit, quality), then rank by cost-band."""
    if not (
        _is_finite_num(quality_floor) and 0.0 <= quality_floor <= 1.0
        and _is_finite_num(fit_min) and 0.0 <= fit_min <= 100.0
        and _is_finite_num(cost_band_pct) and 0.0 <= cost_band_pct <= 100.0
        and type(min_trials) is int and min_trials >= 1
    ):
        raise OpcError("INVALID_REQUEST", "Invalid profile scoring policy parameters")

    qualified: list[ScoredProfile] = []
    rejected: dict[str, str] = {}
    audit_rows: list[dict[str, Any]] = []

    for cand in candidates:
        reason: str | None = None
        fit_val: float | None = None
        q_lb: float | None = None

        if not cand.authorized:
            reason = "unauthorized"
        elif cand.quarantined:
            reason = "quarantined"
        elif required_scope is not None and required_scope not in cand.scopes:
            reason = "scope_mismatch"
        elif required_capabilities and not required_capabilities.issubset(set(cand.capabilities)):
            reason = "capability_missing"
        elif not (_is_finite_num(cand.expected_cost) and cand.expected_cost >= 0):
            reason = "invalid_cost"
        elif max_budget is not None and cand.expected_cost > max_budget:
            reason = "over_budget"
        elif not all(_is_finite_num(x) and 0.0 <= x <= 100.0 for x in (cand.c, cand.m, cand.t, cand.a)):
            reason = "invalid_component_score"
        else:
            fit_val = compute_fit(cand.c, cand.m, cand.t, cand.a)
            if fit_val < fit_min:
                reason = "fit_below_min"
            else:
                # Recompute Wilson LB whenever counts are provided (never trust self-reported scores over counts)
                if cand.trials > 0 or cand.certified_quality is None:
                    if cand.trials < min_trials:
                        reason = "needs_validation"
                    else:
                        q_lb = wilson_lower_bound(cand.passes, cand.trials)
                        if q_lb < quality_floor:
                            reason = "quality_below_floor"
                else:
                    if not (_is_finite_num(cand.certified_quality) and 0.0 <= cand.certified_quality <= 1.0):
                        reason = "needs_validation"
                    else:
                        q_lb = float(cand.certified_quality)
                        if q_lb < quality_floor:
                            reason = "quality_below_floor"

        audit_rows.append(
            {
                "profile_id": cand.profile_id,
                "tier": cand.tier,
                "authorized": cand.authorized,
                "expected_cost": cand.expected_cost,
                "fit": fit_val,
                "quality_lb": q_lb,
                "rejected_reason": reason,
                "evidence_ref": cand.evidence_ref,
            }
        )
        if reason is not None:
            rejected[cand.profile_id] = reason
        else:
            assert fit_val is not None and q_lb is not None
            qualified.append(ScoredProfile(candidate=cand, fit=fit_val, quality_lb=q_lb))

    if not qualified:
        raise OpcError(
            "NO_FEASIBLE_PROFILE",
            f"No candidate profile passed hard gates: {rejected}",
            detail_ref=f"no_feasible_profile:{len(rejected)}_rejected",
        )

    e_min = min(sp.candidate.expected_cost for sp in qualified)
    if e_min == 0:
        ceiling = 0.0
        in_band = [sp for sp in qualified if sp.candidate.expected_cost == 0]
    else:
        ceiling = e_min + (e_min * cost_band_pct / 100.0)
        in_band = [sp for sp in qualified if sp.candidate.expected_cost <= ceiling + 1e-12]

    in_band.sort(
        key=lambda sp: (
            -sp.fit,
            sp.candidate.expected_cost,
            -sp.quality_lb,
            sp.candidate.profile_id,
        )
    )
    winner = in_band[0]
    return ProfileSelectionResult(
        selected=winner.candidate,
        fit=winner.fit,
        quality_lb=winner.quality_lb,
        qualified_count=len(qualified),
        cost_band_ceiling=ceiling,
        rejected=rejected,
        audit_candidates=audit_rows,
    )
