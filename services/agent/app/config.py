from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

SERVICE_ROOT = Path(__file__).resolve().parents[1]
PAID_TEST_MODEL = "gpt-6-luna"
PAID_TEST_EFFORT = "medium"
PAID_SEARCH_LIMITS = {
    "search_max_queries": 6,
    "search_max_pages": 10,
    "search_max_verifications": 2,
    "search_max_model_calls": 20,
    "search_max_tokens": 60000,
}
EXPANDED_SEARCH_LIMITS = {
    "search_max_queries": 25,
    "search_max_pages": 50,
    "search_max_verifications": 5,
    "search_max_model_calls": 80,
    "search_max_tokens": 400000,
    "search_timeout_seconds": 600,
}
GPT6_OUTPUT_DEFAULTS = {
    "gpt-6.2-sol": 4096,
    "gpt-6-luna": 8192,
    "gpt-6.1-terra": 4096,
    "gpt-6.3-astra": 6144,
}


def gpt6_variant(model: str) -> str:
    return next(
        (name for name in GPT6_OUTPUT_DEFAULTS if model == name or model.startswith(f"{name}-")),
        model,
    )


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=SERVICE_ROOT / ".env",
        env_file_encoding="utf-8-sig",
        env_ignore_empty=True,
        hide_input_in_errors=True,
    )

    openai_api_key: SecretStr | None = None
    openai_model: str | None = PAID_TEST_MODEL
    openai_reasoning_effort: Literal["none", "low", "medium", "high", "xhigh", "max"] = "medium"
    openai_max_output_tokens: int | None = Field(default=None, ge=16, le=128000)
    langsmith_tracing: bool = False
    langsmith_api_key: SecretStr | None = None
    langsmith_project: str = "route-career-agent"
    app_env: str = "development"
    agent_timeout_seconds: float = Field(default=60, gt=0, le=180)
    agent_document_lookups: int = Field(default=6, ge=1, le=12)
    verification_cache_seconds: int = Field(default=3600, ge=0, le=86400)
    agent_state_path: Path = SERVICE_ROOT / ".agent-state" / "runs.sqlite3"
    route_agent_demo_token: SecretStr | None = None
    agent_replay_interval_seconds: float = Field(default=20, ge=0, le=120)
    agent_demo_live_budget_usd: float = Field(default=0, ge=0, le=1.50)
    tavily_api_key: SecretStr | None = None
    route_search_fetch_port: int = Field(default=3000, ge=1024, le=65535)
    search_official_domains: str = ""
    collector_search_depth: Literal["basic", "advanced"] = "basic"
    collector_time_range: Literal["week", "month", "year"] | None = None
    collector_extract_limit: int = Field(default=4, ge=0, le=12)
    search_max_queries: int = Field(default=PAID_SEARCH_LIMITS["search_max_queries"], ge=1, le=25)
    search_max_pages: int = Field(default=PAID_SEARCH_LIMITS["search_max_pages"], ge=1, le=50)
    search_results_per_query: int = Field(default=8, ge=1, le=20)
    search_max_verifications: int = Field(
        default=PAID_SEARCH_LIMITS["search_max_verifications"], ge=1, le=12
    )
    search_max_model_calls: int = Field(
        default=PAID_SEARCH_LIMITS["search_max_model_calls"], ge=1, le=80
    )
    search_max_tokens: int = Field(
        default=PAID_SEARCH_LIMITS["search_max_tokens"], ge=1024, le=400000
    )
    search_timeout_seconds: int = Field(default=150, ge=1, le=600)

    @model_validator(mode="after")
    def validate_model_effort(self):
        self.check_model_effort()
        return self

    def check_model_effort(self) -> None:
        variant = gpt6_variant((self.openai_model or "").strip())
        if variant in {"gpt-6.2-sol", "gpt-6.3-astra"} and self.openai_reasoning_effort == "none":
            raise ValueError(f"OPENAI_REASONING_EFFORT=none is unsupported by {variant}.")
