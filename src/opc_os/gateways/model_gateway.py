"""Minimal Model Gateway with official model_name + official pricing billing and pluggable provider adapters (M10 / PK07)."""
from __future__ import annotations

import dataclasses
import os
import uuid
from typing import Any, Protocol

import httpx

from opc_os.auth.service import AuthContext
from opc_os.billing.accounts import reserve_envelope
from opc_os.billing.ledger import finalize_reservation, settle_usage
from opc_os.billing.pricing import calculate_usage_micro_cost, lookup_model_price
from opc_os.config import Settings, get_settings
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def _is_local_url(url: str) -> bool:
    low = url.lower()
    return any(h in low for h in ("127.0.0.1", "localhost", "host.docker.internal"))


def parse_openai_usage(usage: dict[str, Any]) -> tuple[int, int, int, int]:
    """Extract (uncached_input, output, cached_input, reasoning) without double-counting cached tokens."""
    prompt_details = usage.get("prompt_tokens_details") or {}
    comp_details = usage.get("completion_tokens_details") or {}
    total_prompt = int(usage.get("prompt_tokens", 0))
    cached = int(prompt_details.get("cached_tokens", 0))
    uncached_input = max(0, total_prompt - cached)
    total_completion = int(usage.get("completion_tokens", 0))
    reasoning = int(comp_details.get("reasoning_tokens", 0))
    # OpenAI completion_tokens includes reasoning_tokens; keep reasoning separate only if priced distinctly
    output = max(0, total_completion - reasoning) if reasoning > 0 else total_completion
    return uncached_input, output, cached, reasoning


@dataclasses.dataclass(frozen=True)
class RawModelResponse:
    provider: str
    model_name: str
    provider_request_id: str
    content: str
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int = 0
    reasoning_tokens: int = 0


class ModelAdapter(Protocol):
    def generate(
        self,
        *,
        model_name: str,
        prompt: str,
        max_output_tokens: int,
    ) -> RawModelResponse: ...


class DeterministicStubAdapter:
    """Offline deterministic adapter for M1 tests & local verification without external API keys."""

    def __init__(
        self,
        *,
        provider: str = "openai",
        fixed_output: str = "Deterministic OPC output",
        input_tokens: int = 1000,
        output_tokens: int = 500,
        cached_input_tokens: int = 0,
        reasoning_tokens: int = 0,
    ) -> None:
        self.provider = provider
        self.fixed_output = fixed_output
        self.input_tokens = input_tokens
        self.output_tokens = output_tokens
        self.cached_input_tokens = cached_input_tokens
        self.reasoning_tokens = reasoning_tokens

    def generate(self, *, model_name: str, prompt: str, max_output_tokens: int) -> RawModelResponse:
        return RawModelResponse(
            provider=self.provider,
            model_name=model_name,
            provider_request_id=f"stub-{self.provider}-{uuid.uuid4().hex[:12]}",
            content=self.fixed_output,
            input_tokens=self.input_tokens,
            output_tokens=min(self.output_tokens, max_output_tokens),
            cached_input_tokens=self.cached_input_tokens,
            reasoning_tokens=self.reasoning_tokens,
        )


class OpenAICompatibleAdapter:
    """Official OpenAI-compatible HTTP adapter extracting raw provider usage + request_id."""

    def __init__(
        self,
        *,
        provider: str = "openai",
        base_url: str | None = None,
        api_key: str | None = None,
        settings: Settings | None = None,
    ) -> None:
        cfg = settings or get_settings()
        self.provider = provider
        self.base_url = (base_url or cfg.openai_base_url or "https://api.openai.com/v1").rstrip("/")
        self.api_key = api_key if api_key is not None else (cfg.openai_api_key or os.environ.get("OPENAI_API_KEY", ""))

    def generate(self, *, model_name: str, prompt: str, max_output_tokens: int) -> RawModelResponse:
        if not self.api_key:
            raise OpcError("TOOL_UNAVAILABLE", f"API key not configured for provider {self.provider!r}")
        try:
            with httpx.Client(trust_env=not _is_local_url(self.base_url), timeout=60.0) as client:
                resp = client.post(
                    f"{self.base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
                    json={
                        "model": model_name,
                        "messages": [{"role": "user", "content": prompt}],
                        "max_tokens": max_output_tokens,
                    },
                )
            resp.raise_for_status()
            data = resp.json()
        except httpx.TimeoutException as exc:
            raise OpcError("MODEL_TIMEOUT", f"Model request timed out: {exc}", retryable=True, usage_pending=True) from exc
        except Exception as exc:
            raise OpcError("TOOL_UNAVAILABLE", f"Model HTTP call failed: {exc}", retryable=True) from exc

        usage = data.get("usage") or {}
        uncached_in, out_toks, cached_in, reasoning_toks = parse_openai_usage(usage)
        content = data["choices"][0]["message"]["content"]
        req_id = resp.headers.get("x-request-id") or data.get("id") or f"req-{uuid.uuid4().hex}"
        return RawModelResponse(
            provider=self.provider,
            model_name=model_name,
            provider_request_id=str(req_id),
            content=str(content),
            input_tokens=uncached_in,
            output_tokens=out_toks,
            cached_input_tokens=cached_in,
            reasoning_tokens=reasoning_toks,
        )


class AnthropicAdapter:
    """Official Anthropic Messages API HTTP adapter extracting raw usage + request-id."""

    def __init__(self, *, base_url: str = "https://api.anthropic.com/v1", api_key: str | None = None) -> None:
        self.provider = "anthropic"
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key or os.environ.get("ANTHROPIC_API_KEY", "")

    def generate(self, *, model_name: str, prompt: str, max_output_tokens: int) -> RawModelResponse:
        if not self.api_key:
            raise OpcError("TOOL_UNAVAILABLE", "ANTHROPIC_API_KEY not configured")
        try:
            resp = httpx.post(
                f"{self.base_url}/messages",
                headers={
                    "x-api-key": self.api_key,
                    "anthropic-version": "2023-06-01",
                    "Content-Type": "application/json",
                },
                json={
                    "model": model_name,
                    "max_tokens": max_output_tokens,
                    "messages": [{"role": "user", "content": prompt}],
                },
                timeout=60.0,
            )
            resp.raise_for_status()
            data = resp.json()
        except httpx.TimeoutException as exc:
            raise OpcError("MODEL_TIMEOUT", f"Anthropic request timed out: {exc}", retryable=True, usage_pending=True) from exc
        except Exception as exc:
            raise OpcError("TOOL_UNAVAILABLE", f"Anthropic HTTP call failed: {exc}", retryable=True) from exc

        usage = data.get("usage") or {}
        text_parts = [b.get("text", "") for b in data.get("content", []) if b.get("type") == "text"]
        req_id = resp.headers.get("request-id") or data.get("id") or f"req-{uuid.uuid4().hex}"
        return RawModelResponse(
            provider="anthropic",
            model_name=model_name,
            provider_request_id=str(req_id),
            content="".join(text_parts),
            input_tokens=int(usage.get("input_tokens", 0)),
            output_tokens=int(usage.get("output_tokens", 0)),
            cached_input_tokens=int(usage.get("cache_read_input_tokens", 0)),
        )


class GeminiAdapter:
    """Official Google Gemini generateContent HTTP adapter extracting raw usageMetadata."""

    def __init__(self, *, api_key: str | None = None) -> None:
        self.provider = "gemini"
        self.api_key = api_key or os.environ.get("GEMINI_API_KEY", "")

    def generate(self, *, model_name: str, prompt: str, max_output_tokens: int) -> RawModelResponse:
        if not self.api_key:
            raise OpcError("TOOL_UNAVAILABLE", "GEMINI_API_KEY not configured")
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"
        try:
            resp = httpx.post(
                url,
                params={"key": self.api_key},
                json={
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"maxOutputTokens": max_output_tokens},
                },
                timeout=60.0,
            )
            resp.raise_for_status()
            data = resp.json()
        except httpx.TimeoutException as exc:
            raise OpcError("MODEL_TIMEOUT", f"Gemini request timed out: {exc}", retryable=True, usage_pending=True) from exc
        except Exception as exc:
            raise OpcError("TOOL_UNAVAILABLE", f"Gemini HTTP call failed: {exc}", retryable=True) from exc

        usage = data.get("usageMetadata") or {}
        cands = data.get("candidates") or []
        parts = cands[0]["content"]["parts"] if cands else []
        text = "".join(p.get("text", "") for p in parts)
        req_id = data.get("responseId") or f"gemini-{uuid.uuid4().hex}"
        return RawModelResponse(
            provider="gemini",
            model_name=model_name,
            provider_request_id=str(req_id),
            content=text,
            input_tokens=int(usage.get("promptTokenCount", 0)),
            output_tokens=int(usage.get("candidatesTokenCount", 0)),
            cached_input_tokens=int(usage.get("cachedContentTokenCount", 0)),
            reasoning_tokens=int(usage.get("thoughtsTokenCount", 0)),
        )


class ModelGateway:
    """Trusted Model Gateway: pre-call reserve -> official API call -> raw usage x official price settle -> finalize."""

    def __init__(self, pool: DbPoolManager, adapters: dict[str, ModelAdapter] | None = None) -> None:
        self.pool = pool
        self.adapters: dict[str, ModelAdapter] = adapters or {
            "openai": OpenAICompatibleAdapter(),
            "anthropic": AnthropicAdapter(),
            "gemini": GeminiAdapter(),
        }

    def invoke(
        self,
        auth: AuthContext,
        *,
        provider: str,
        model_name: str,
        prompt: str,
        envelope_id: uuid.UUID,
        step_id: uuid.UUID,
        max_output_tokens: int = 1024,
        estimated_input_tokens: int | None = None,
    ) -> dict[str, Any]:
        adapter = self.adapters.get(provider)
        if adapter is None:
            raise OpcError("TOOL_UNAVAILABLE", f"No adapter registered for model provider {provider!r}")

        # 1. Pre-call estimate & atomic reservation using official versioned pricing catalog
        est_in = estimated_input_tokens if estimated_input_tokens is not None else max(1, len(prompt) // 3)
        est_calc = calculate_usage_micro_cost(
            self.pool,
            auth.company_id,
            provider=provider,
            model_name=model_name,
            input_tokens=est_in,
            output_tokens=max_output_tokens,
        )
        reserve_amt = max(1, int(est_calc["amount_micro"]))
        price_ver = int(est_calc["price_version"])
        res_id = reserve_envelope(
            self.pool,
            auth,
            envelope_id=envelope_id,
            step_id=step_id,
            reserve_key=f"model:{step_id}:{uuid.uuid4().hex[:12]}",
            amount=reserve_amt,
        )

        # 2. Invoke model provider strictly OUTSIDE any database transaction
        raw = adapter.generate(model_name=model_name, prompt=prompt, max_output_tokens=max_output_tokens)

        # 3. Compute exact integer micro-cost from raw provider usage x pinned official price version
        actual_calc = calculate_usage_micro_cost(
            self.pool,
            auth.company_id,
            provider=provider,
            model_name=model_name,
            input_tokens=raw.input_tokens,
            output_tokens=raw.output_tokens,
            cached_input_tokens=raw.cached_input_tokens,
            reasoning_tokens=raw.reasoning_tokens,
            price_version=price_ver,
        )
        actual_micro = int(actual_calc["amount_micro"])

        # 4. Settle exact usage fact + finalize reservation to release unused pre-hold back to envelope.free
        settled = settle_usage(
            self.pool,
            auth,
            request_id=uuid.uuid4(),
            idempotency_key=f"model-settle:{raw.provider_request_id}",
            provider_account=f"{provider}:official",
            bill_line=raw.provider_request_id,
            unit=actual_calc["unit"],
            amount=actual_micro,
            evidence_ref=f"model-usage:{provider}/{model_name}:v{price_ver}:{raw.provider_request_id}",
            reservation_id=res_id,
        )
        # Release any unused pre-held reservation back to envelope.free
        with self.pool.tenant_transaction(auth.company_id) as conn:
            r_row = conn.execute(
                "SELECT version, held, risk FROM opc.reservation WHERE company_id = %s AND id = %s",
                (auth.company_id, res_id),
            ).fetchone()
        if r_row and (int(r_row[1]) > 0 or int(r_row[2]) > 0):
            finalize_reservation(
                self.pool,
                auth,
                request_id=uuid.uuid4(),
                idempotency_key=f"model-fin:{raw.provider_request_id}",
                expected_version=int(r_row[0]),
                reservation_id=res_id,
                reason="complete",
                evidence_ref=f"model-complete:{raw.provider_request_id}",
            )

        return {
            "provider": provider,
            "model_name": model_name,
            "price_version": price_ver,
            "provider_request_id": raw.provider_request_id,
            "content": raw.content,
            "tokens": actual_calc["tokens"],
            "amount_micro": actual_micro,
            "unit": actual_calc["unit"],
            "usage_entry_id": settled.get("usage_entry_id"),
            "reservation_id": str(res_id),
        }
