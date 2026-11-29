"""M1 State Machine exhaustive contract tests against STATE_MACHINE.yaml."""
from __future__ import annotations

import pytest

from opc_os.errors import OpcError
from opc_os.state_machine import get_state_machines


def test_all_terminal_states_have_no_outgoing_edges() -> None:
    reg = get_state_machines()
    for name in reg.entity_names:
        m = reg.get(name)
        for term in m.terminal_states:
            outgoing = [dst for src, dst in m.transitions if src == term]
            assert outgoing == [], f"{name}.{term} is terminal but has outgoing edges {outgoing}"


def test_critical_domain_transitions_match_spec() -> None:
    reg = get_state_machines()
    # Legal edges
    assert reg.can_transition("Task", "DRAFT", "READY")
    assert reg.can_transition("Task", "ACTIVE", "VERIFYING")
    assert reg.can_transition("Task", "VERIFYING", "COMPLETED")
    assert reg.can_transition("Task", "VERIFYING", "READY")  # Rework round
    assert reg.can_transition("Action", "RETRY_READY", "SUCCEEDED")  # Late verified receipt
    assert reg.can_transition("DispatchAttempt", "AUTHORIZED", "HANDOFF_MARKED")
    assert reg.can_transition("DispatchAttempt", "HANDOFF_MARKED", "UNKNOWN")

    # Forbidden bypasses
    with pytest.raises(OpcError):
        reg.validate("Task", "ACTIVE", "COMPLETED")  # Cannot skip VERIFYING!
    with pytest.raises(OpcError):
        reg.validate("Action", "PREPARED", "SUCCEEDED")  # Cannot skip approval/commit!
    with pytest.raises(OpcError):
        reg.validate("DispatchAttempt", "NOT_SENT", "HANDOFF_MARKED")  # Terminal cannot resurrect!
