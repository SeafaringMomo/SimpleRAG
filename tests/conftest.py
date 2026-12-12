"""Shared test isolation.

`core/runtime_settings` resolves UI-editable knobs from the developer's own
`data/usage.sqlite3`. A test must not depend on whatever the running instance
happened to save, so every knob defaults to its `.env` value here unless a test
installs its own store.
"""
from __future__ import annotations

import pytest

from rag_workbench.core import runtime_settings


@pytest.fixture(autouse=True)
def isolated_runtime_settings(monkeypatch):
    """Make the settings store look empty for every test."""
    monkeypatch.setattr(runtime_settings, "_stored", lambda key: "")
    yield
