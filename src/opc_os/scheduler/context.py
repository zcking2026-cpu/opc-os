"""8-layer Context Assembler protecting fixed governance/goal/acceptance references from truncation (M11 / G16)."""
from __future__ import annotations

import dataclasses
import math
import uuid

from opc_os.artifacts.release_gate import DataReleaseGate
from opc_os.auth.service import AuthContext
from opc_os.errors import OpcError


@dataclasses.dataclass(frozen=True)
class ContextLayer:
    name: str
    content: str
    pinned: bool = False  # Governance, policy, root goal, and acceptance criteria MUST be pinned=True
    priority: int = 5     # Lower number = higher priority (1..8)


@dataclasses.dataclass(frozen=True)
class AssembledContext:
    rendered_text: str
    estimated_tokens: int
    included_layers: list[str]
    truncated_layers: list[str]
    dropped_layers: list[str]


def estimate_tokens(text: str) -> int:
    """Deterministic conservative token estimator (~3.5 chars/token for mixed EN/ZH text)."""
    if not text:
        return 0
    return max(1, math.ceil(len(text) / 3.5))


def assemble_context(
    layers: list[ContextLayer],
    *,
    max_tokens: int,
    output_reserve_tokens: int,
    release_gate: DataReleaseGate | None = None,
    auth: AuthContext | None = None,
    artifact_ids: list[uuid.UUID] | None = None,
    recipient: str = "model:context",
    purpose: str = "execution",
    region: str = "local",
) -> AssembledContext:
    """Assemble bounded prompt context while NEVER truncating pinned governance layers and enforcing DataReleaseGate."""
    input_budget = max_tokens - output_reserve_tokens
    if input_budget <= 0:
        raise OpcError("CONTEXT_OVERFLOW", "output_reserve_tokens leaves zero input budget")

    all_layers = list(layers)
    # Any referenced artifact MUST pass live DataReleaseGate before entering context!
    if artifact_ids:
        if release_gate is None or auth is None:
            raise OpcError("SECURITY_VIOLATION", "Artifact context inclusion requires DataReleaseGate and AuthContext")
        for idx, aid in enumerate(artifact_ids, start=1):
            raw = release_gate.release_artifact_bytes(
                auth, artifact_id=aid, recipient=recipient, purpose=purpose, region=region,
            )
            all_layers.append(
                ContextLayer(
                    name=f"artifact:{aid}",
                    content=raw.decode("utf-8", errors="replace"),
                    pinned=False,
                    priority=6 + idx,
                )
            )

    pinned_layers = sorted([l for l in all_layers if l.pinned], key=lambda l: (l.priority, l.name))
    dynamic_layers = sorted([l for l in all_layers if not l.pinned], key=lambda l: (l.priority, l.name))

    rendered_parts: list[str] = []
    included: list[str] = []
    truncated: list[str] = []
    dropped: list[str] = []
    used_tokens = 0

    for layer in pinned_layers:
        block = f"[{layer.name}]\n{layer.content}\n"
        toks = estimate_tokens(block)
        if used_tokens + toks > input_budget:
            raise OpcError(
                "CONTEXT_OVERFLOW",
                f"Pinned governance layer {layer.name!r} exceeds available context budget ({input_budget} tokens)",
            )
        rendered_parts.append(block)
        included.append(layer.name)
        used_tokens += toks

    for layer in dynamic_layers:
        remaining = input_budget - used_tokens
        if remaining <= 4:
            dropped.append(layer.name)
            continue
        header = f"[{layer.name}]\n"
        full_block = f"{header}{layer.content}\n"
        toks = estimate_tokens(full_block)
        if toks <= remaining:
            rendered_parts.append(full_block)
            included.append(layer.name)
            used_tokens += toks
        else:
            # Truncate dynamic layer cleanly to fit remaining token budget
            max_chars = max(0, int((remaining - estimate_tokens(header) - 4) * 3.5))
            if max_chars <= 0:
                dropped.append(layer.name)
                continue
            clipped = f"{header}{layer.content[:max_chars]}...[TRUNCATED]\n"
            rendered_parts.append(clipped)
            included.append(layer.name)
            truncated.append(layer.name)
            used_tokens += estimate_tokens(clipped)

    final_text = "\n".join(rendered_parts)
    return AssembledContext(
        rendered_text=final_text,
        estimated_tokens=min(input_budget, estimate_tokens(final_text)),
        included_layers=included,
        truncated_layers=truncated,
        dropped_layers=dropped,
    )
