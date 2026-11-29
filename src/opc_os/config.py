"""Configuration settings for OPC OS M0/M1 foundation."""
from __future__ import annotations

import pathlib
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="OPC_", env_file=".env", extra="ignore")

    admin_dsn: str = "postgresql://opc_admin:opc_admin_dev_password@127.0.0.1:54329/opc_os"
    app_dsn: str = "postgresql://opc_app_role:opc_app_dev_password@127.0.0.1:54329/opc_os"
    readonly_dsn: str = "postgresql://opc_readonly_role:opc_ro_dev_password@127.0.0.1:54329/opc_os"
    migrations_dir: pathlib.Path = REPO_ROOT / "migrations"
    spec_dir: pathlib.Path = REPO_ROOT / "docs" / "spec-v1.3.2"
    staging_dir: pathlib.Path = REPO_ROOT / ".opc-staging"
    pool_min_size: int = 2
    pool_max_size: int = 16
    default_currency_unit: str = "micro-USD"
    openai_base_url: str = "https://api.openai.com/v1"
    openai_api_key: str = ""
    openai_model: str = "codex/gpt-6.2-sol"
    openai_model_t1: str = "codex/gpt-6-luna"
    openai_model_t2: str = "codex/gpt-6.1-terra"
    openai_model_t3: str = "codex/gpt-6.2-sol"
    openai_model_verifier: str = "codex/gpt-6.1-sol"
    openai_model_t5: str = "codex/gpt-6.2-astra"

    @property
    def configured_model_tiers(self) -> dict[str, str]:
        return {
            "T1": self.openai_model_t1,
            "T2": self.openai_model_t2,
            "T3": self.openai_model_t3,
            "VERIFIER": self.openai_model_verifier,
            "T5": self.openai_model_t5,
        }


def get_settings() -> Settings:
    return Settings()
