# M0 G04 Sandbox Isolation Threat Model & Verification Evidence

Verified by `tests/m0/test_g04_sandbox_isolation.py` against `opc_os.gateways.sandbox.RestrictedSandboxRunner`.

## Enforced Controls (M0/M1 Local Subprocess Harness)
1. **Environment Secret Scrubbing:** Child processes inherit only a minimal allowlist of OS keys (`SYSTEMROOT`, `PATH`, `TEMP`, etc.). All `OPC_*`, API key, DB credential, and token variables are stripped before execution.
2. **Filesystem Workspace Jail:** Python `sys.addaudithook` blocks file reads/directory listings outside `workspace_root` + read-only Python stdlib roots, and blocks all writes/deletes/renames outside `workspace_root`. Every blocked attempt emits `SANDBOX_FS_DENIED`.
3. **Network Egress Block:** `socket.__new__`, `socket.connect`, `socket.bind`, `socket.sendmsg`, `socket.getaddrinfo`, and `urllib.Request` are blocked and emit `SANDBOX_NETWORK_DENIED`.
4. **Process Spawn Block:** `subprocess.Popen`, `os.system`, `os.posix_spawn`, and `os.startfile` are blocked and emit `SANDBOX_PROC_DENIED`.

## Known Boundary (Q-07 / THREAT_MODEL.md)
Python audit hooks enforce deterministic isolation for untrusted Python snippets during M0/M1 verification, **not** kernel-level containment against hostile native C extensions or compiled binaries. Before executing untrusted third-party binaries or Stage 2 Codex builds, runtime execution MUST run inside an OS/microVM boundary (e.g., Firecracker, gVisor, or rootless container with `--network=none --read-only --cap-drop=ALL`).
