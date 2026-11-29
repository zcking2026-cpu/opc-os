# M0 G03 Adapter Capability Probe Matrix

Verified by `tests/m0/test_g03_adapter_probes.py` and live G03 probe on `2026-11-29`.

| Adapter | `describe` | `start` | `checkpoint` | `resume` | `cancel` | `usage` | Safe Degradation |
|---|---|---|---|---|---|---|---|
| `deterministic_t0` | supported | supported | supported | supported | supported | supported | `deterministic_local_fail_closed` |
| `official_model_api` (OpenAI-compatible) | supported | supported (live probed: `127.0.0.1:3425/v1`, `codex/gpt-6.2-sol`, 200 OK) | unsupported | unsupported | unknown (no charge guarantee) | supported (raw `usage` with `prompt_tokens - cached_tokens` + `/v1/models` official pricing) | `retain_risk_reserve_on_timeout_never_blind_retry` |
| `mcp_stdio_local` | supported | supported | unsupported | unsupported | unknown | supported (local metering) | `require_explicit_approval_and_no_blind_retry` |
| `codex_runtime` | unknown | unknown | unknown | unknown | unknown | unknown | `deferred_to_stage2_block_until_probed` |

## Live Provider Probe Notes (2026-11-29)
- **Host vs Docker URL:** Inside Docker containers, the local OpenAI-compatible gateway is reachable at `http://host.docker.internal:3425/v1`; on the Windows host, `http://127.0.0.1:3425/v1` with `trust_env=False` responds `200 OK` (72 models listed on `GET /v1/models`).
- **Model Probed:** `codex/gpt-6.2-sol` (`owned_by: codex`), latency ~2.4s, returns unique `id`, `choices[0].message.content`, `usage.prompt_tokens` (inclusive of `prompt_tokens_details.cached_tokens`), `usage.completion_tokens`, and `usage.completion_tokens_details.reasoning_tokens`.
- **Official Pricing Extracted from `/v1/models`:**
  - `prompt`: `$2.00 / 1M tokens` (`2_000_000 micro-USD / 1M`)
  - `completion`: `$10.00 / 1M tokens` (`10_000_000 micro-USD / 1M`)
  - `input_cache_read`: `$0.10 / 1M tokens` (`100_000 micro-USD / 1M`)
  - `input_cache_write`: `$2.50 / 1M tokens` (`2_500_000 micro-USD / 1M`)
- **GPT Series Tier Roster Live-Probed (`HTTP 200 OK`, 2026-11-29):**
  - **T1 (`codex/gpt-6-luna`)**: 1762 ms · `$0.10 / $0.50 / $0.01` per 1M tokens
  - **T2 (`codex/gpt-6.1-terra`)**: 1947 ms · `$1.00 / $5.00 / $0.05` per 1M tokens
  - **T3 Default Executor (`codex/gpt-6.2-sol`)**: 1115 ms · `$2.00 / $10.00 / $0.10` per 1M tokens
  - **M33 Independent Verifier (`codex/gpt-6.1-sol`)**: 1272 ms · `$2.00 / $10.00 / $0.10` per 1M tokens (distinct principal & distinct model from `codex/gpt-6.2-sol`)
  - **T4–T5 High-Complexity (`codex/gpt-6.2-astra`)**: 2044 ms · `$8.00 / $40.00 / $0.40` per 1M tokens
