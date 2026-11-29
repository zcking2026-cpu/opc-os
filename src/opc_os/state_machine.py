"""Authoritative State Machine Registry loaded verbatim from specifications/STATE_MACHINE.yaml."""
from __future__ import annotations

import pathlib
from dataclasses import dataclass
from typing import Any

import yaml

from opc_os.config import REPO_ROOT
from opc_os.errors import OpcError


@dataclass(frozen=True)
class EntityMachine:
    name: str
    states: frozenset[str]
    terminal_states: frozenset[str]
    transitions: frozenset[tuple[str, str]]


class StateMachineRegistry:
    """Enforces all 8 entity state machines (155 transitions) from STATE_MACHINE.yaml."""

    def __init__(self, machines: dict[str, EntityMachine]) -> None:
        self._machines = machines

    @classmethod
    def from_spec(cls, yaml_path: pathlib.Path | None = None) -> "StateMachineRegistry":
        path = yaml_path or (REPO_ROOT / "docs" / "spec-v1.3.2" / "specifications" / "STATE_MACHINE.yaml")
        raw: dict[str, Any] = yaml.safe_load(path.read_text(encoding="utf-8"))
        section = raw.get("entities") or raw.get("machines") or raw
        machines: dict[str, EntityMachine] = {}
        for name, body in section.items():
            if not isinstance(body, dict) or "states" not in body:
                continue
            states = frozenset(body["states"])
            terminal = frozenset(body.get("terminal", body.get("terminal_states", [])))
            edges: set[tuple[str, str]] = set()
            for tr in body.get("transitions", []):
                src = tr["from"]
                dst = tr["to"]
                edges.add((src, dst))
            machines[name] = EntityMachine(
                name=name,
                states=states,
                terminal_states=terminal,
                transitions=frozenset(edges),
            )
        return cls(machines)

    @property
    def entity_names(self) -> tuple[str, ...]:
        return tuple(self._machines.keys())

    @property
    def total_transitions(self) -> int:
        return sum(len(m.transitions) for m in self._machines.values())

    def get(self, entity: str) -> EntityMachine:
        if entity not in self._machines:
            raise KeyError(f"Unknown state machine entity: {entity}")
        return self._machines[entity]

    def can_transition(self, entity: str, src: str, dst: str) -> bool:
        return (src, dst) in self.get(entity).transitions

    def is_terminal(self, entity: str, state: str) -> bool:
        return state in self.get(entity).terminal_states

    def validate(self, entity: str, src: str, dst: str, *, current_version: int | None = None) -> None:
        machine = self.get(entity)
        if src not in machine.states or dst not in machine.states:
            raise OpcError(
                "INVALID_REQUEST",
                f"Unknown state for {entity}: {src} -> {dst}",
                current_version=current_version,
            )
        if (src, dst) not in machine.transitions:
            raise OpcError(
                "DATA_CONFLICT",
                f"Illegal {entity} transition {src} -> {dst}",
                current_version=current_version,
            )


_DEFAULT_REGISTRY: StateMachineRegistry | None = None


def get_state_machines() -> StateMachineRegistry:
    global _DEFAULT_REGISTRY
    if _DEFAULT_REGISTRY is None:
        _DEFAULT_REGISTRY = StateMachineRegistry.from_spec()
    return _DEFAULT_REGISTRY
