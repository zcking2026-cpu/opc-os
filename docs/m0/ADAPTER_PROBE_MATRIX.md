# M0 G03 Adapter Capability Probe Matrix

Generated and verified by `tests/m0/test_g03_adapter_probes.py` against `opc_os.gateways.sandbox.AdapterProbeSuite`.

| Adapter | `describe` | `start` | `checkpoint` | `resume` | `cancel` | `usage` | Safe Degradation |
|---|---|---|---|---|---|---|---|
| `deterministic_t0` | supported | supported | supported | supported | supported | supported | `deterministic_local_fail_closed` |
| `official_model_api` | supported | supported (if API key configured) / unknown | unsupported | unsupported | unknown (no charge guarantee) | supported (raw response usage × official price catalog) | `use_deterministic_stub_until_api_key_configured_and_retain_risk_reserve` |
| `mcp_stdio_local` | supported | supported | unsupported | unsupported | unknown | supported (local metering) | `require_explicit_approval_and_no_blind_retry` |
| `codex_runtime` | unknown | unknown | unknown | unknown | unknown | unknown | `deferred_to_stage2_block_until_probed` |

**Invariant:** No external provider capability is assumed `supported` without a live probe. Any request requiring an `unknown` or `unsupported` capability degrades safely to `require_manual_or_block`.
