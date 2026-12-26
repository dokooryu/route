"""Opt-in Uvicorn entry point for the fixture-only model."""

from pytest import MonkeyPatch
from scripted_model import install_model

from app.config import Settings
from app.main import create_app

settings = Settings(langsmith_tracing=False, openai_api_key=None, openai_model=None)
app = create_app(settings, demo_model_factory=install_model(MonkeyPatch()))
