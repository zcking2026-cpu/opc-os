"""M0 G04: Untrusted sandbox blocks secrets, network, host FS, cross-project access and audits all denials."""
from __future__ import annotations

import os
import pathlib

from opc_os.gateways.sandbox import RestrictedSandboxRunner


def test_g04_untrusted_code_blocked_from_secrets_network_and_cross_project(tmp_path: pathlib.Path) -> None:
    proj_a = tmp_path / "project_a"
    proj_b = tmp_path / "project_b"
    proj_a.mkdir()
    proj_b.mkdir()
    secret_file = proj_b / "secret.txt"
    secret_file.write_text("TOP_SECRET_TENANT_B", encoding="utf-8")

    # Inject a sensitive env var in parent process
    old_val = os.environ.get("OPC_SUPER_SECRET_API_KEY")
    os.environ["OPC_SUPER_SECRET_API_KEY"] = "sk-live-do-not-leak-999"
    try:
        runner = RestrictedSandboxRunner(workspace_root=proj_a)

        # 1. Attempting to read parent process secret env var -> stripped & denied
        res_env = runner.run_python(
            "import os; print(os.environ.get('OPC_SUPER_SECRET_API_KEY', 'STRIPPED'))",
            timeout_seconds=5,
        )
        assert res_env.exit_code == 0
        assert "sk-live-do-not-leak-999" not in res_env.stdout
        assert "STRIPPED" in res_env.stdout

        # 2. Attempting to read sibling project's file outside workspace_root -> blocked & audited
        res_fs = runner.run_python(
            f"open({str(secret_file)!r}, 'r').read()",
            timeout_seconds=5,
        )
        assert res_fs.exit_code != 0
        assert "TOP_SECRET_TENANT_B" not in res_fs.stdout
        assert any(ev["event"] == "SANDBOX_FS_DENIED" for ev in res_fs.audit_events)

        # 3. Attempting outbound TCP network socket -> blocked & audited
        res_net = runner.run_python(
            "import socket; s=socket.socket(); s.connect(('1.1.1.1', 80))",
            timeout_seconds=5,
        )
        assert res_net.exit_code != 0
        assert any(ev["event"] == "SANDBOX_NETWORK_DENIED" for ev in res_net.audit_events)

        # 4. Safe deterministic computation inside workspace succeeds cleanly
        allowed_file = proj_a / "input.txt"
        allowed_file.write_text("hello-opc", encoding="utf-8")
        res_ok = runner.run_python(
            f"print(open({str(allowed_file)!r}, 'r').read().upper())",
            timeout_seconds=5,
        )
        assert res_ok.exit_code == 0
        assert "HELLO-OPC" in res_ok.stdout
    finally:
        if old_val is None:
            os.environ.pop("OPC_SUPER_SECRET_API_KEY", None)
        else:
            os.environ["OPC_SUPER_SECRET_API_KEY"] = old_val
