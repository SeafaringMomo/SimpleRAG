"""`/api/health` is cached; `/api/health/check` must bypass that cache.

The Overview page polls the cached GET (a probe calls every model, so it is far
too expensive to run on every visit) and offers a "重新检测" button wired to the
POST. If the POST reuses the cache the button silently does nothing until the
TTL lapses, which is what this pins.
"""
from __future__ import annotations

import asyncio

from fastapi.testclient import TestClient

from rag_workbench.api import runtime
from rag_workbench.api.app import app


def _reset_cache(monkeypatch) -> None:
    monkeypatch.setattr(runtime, "health_cache", {"time": 0.0, "value": None})


def test_get_serves_the_cached_report(monkeypatch) -> None:
    _reset_cache(monkeypatch)
    report = {"models": [], "services": [{"name": "Milvus", "status": "connected"}]}
    runtime.health_cache.update(time=1e12, value=report)  # never stale
    calls: list[str] = []

    async def fake_probe() -> list[dict]:
        calls.append("probed")
        return []

    monkeypatch.setattr("rag_workbench.api.routes.system.service_health", fake_probe)
    response = TestClient(app).get("/api/health")
    assert response.status_code == 200
    assert response.json() == report
    assert calls == [], "a warm cache must not re-probe"


def test_post_forces_a_fresh_probe(monkeypatch) -> None:
    _reset_cache(monkeypatch)
    runtime.health_cache.update(time=1e12, value={"models": [], "services": []})
    calls: list[str] = []

    async def fake_probe() -> list[dict]:
        calls.append("probed")
        return [{"name": "MinerU", "status": "connected"}]

    monkeypatch.setattr("rag_workbench.api.routes.system.service_health", fake_probe)
    monkeypatch.setattr("rag_workbench.api.routes.system.registry.health", lambda: [])
    response = TestClient(app).post("/api/health/check")
    assert response.status_code == 200
    assert calls == ["probed"], "the explicit check must not reuse the cache"
    assert response.json()["services"][0]["name"] == "MinerU"


def test_the_lock_is_asyncio_not_threading() -> None:
    """The probe holds its lock across awaits, so it cannot be a threading.Lock."""
    from rag_workbench.api.routes import system

    assert isinstance(system._probe_lock, asyncio.Lock)
