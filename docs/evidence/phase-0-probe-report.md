# Phase 0 Probe Evidence Report

Generated at: `2026-11-30T03:51:50.792Z`

## 1. Host & Toolchain Environment

| Component | Observed Value |
|---|---|
| Host OS | `win32 10.0.26200 (x64)` |
| Node.js | `v24.20.0` |
| pnpm | `10.34.9` |
| Docker | `Docker version 29.8.2, build 7fc2dff` |
| PostgreSQL | `PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit` |
| pgvector | `0.8.7` |
| Sandbox Image | `python:3.11-alpine` |

## 2. Sandbox Security & Isolation Probe (`DockerSandboxRunner`)

- **Status:** `PASSED`
- **Image:** `python:3.11-alpine`
- **Total Duration:** `4823 ms`
- **Orphan Managed Containers Remaining:** `0`

| Check ID | Control | Result | Duration | Observed Detail |
|---|---|---|---|---|
| `benign-exec` | Benign deduplication execution | `PASS` | `573 ms` | exitCode=0, exact deduplicated /output/result.txt returned |
| `secret-non-leakage` | Host process.env secret non-leakage | `PASS` | `546 ms` | Canary host secret absent from container os.environ |
| `network-egress-blocked` | Outbound network egress blocked (--network=none) | `PASS` | `660 ms` | TCP connect to 1.1.1.1:53 blocked ([Errno 101] Network unreachable) |
| `read-only-mounts` | Read-only /input mount and rootfs (/etc) | `PASS` | `531 ms` | /input/pwn.txt:EROFS, /etc/pwn.txt:EROFS |
| `traversal-and-symlink` | Path traversal and symlink escape rejection | `PASS` | `551 ms` | Traversal (../escape.txt) and symlink (/output/leak.txt -> /etc/passwd) rejected with VALIDATION_ERROR |
| `timeout-cleanup` | Timeout termination and zero orphan containers | `PASS` | `1893 ms` | timedOut=true, exitCode=null, durationMs=1678 |

## 3. Coding CLI & Git Worktree Probe

- **Status:** `PASSED`
- **Git Version:** `git version 2.56.0.windows.4`
- **Git Worktree Support:** `supported`
- **Probe Duration:** `228 ms`

### CLI Availability Matrix

| CLI | Availability | Version | Detail |
|---|---|---|---|
| `codex` | `not_installed` | `n/a` | codex binary not found on PATH |
| `claude` | `not_installed` | `n/a` | claude binary not found on PATH |

### CodingRuntimePort Lifecycle Capability Matrix

| CLI | start | status | events | checkpoint | resume | cancel | artifacts | usage | health | cleanup |
|---|---|---|---|---|---|---|---|---|---|---|
| `codex` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` |
| `claude` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` | `unknown` |

## 4. Model Gateway Probe

- **Status:** `SKIPPED_NO_LIVE_AUTH`
- **Provider:** `openai-compatible`
- **Model:** `gpt-4o-mini`
- **Base URL:** `https://api.openai.com/v1`
- **Live Opt-In (`OPC_PROBE_ALLOW_LIVE_MODEL=1`):** `false`
- **Credentials Configured:** `false`
- **Duration:** `0 ms`
- **Reason:** Skipped: OPC_PROBE_ALLOW_LIVE_MODEL is not set to "1" (zero paid API calls).
