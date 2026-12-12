"""Contract tests for the application-side gateway clients.

No gateway, no Milvus, no MinIO: the MCP session is stubbed, so these pin the
adapter's own contract — vector encoding, tool arguments, error classification
and the result-to-model mapping — rather than the transport or the storage.
"""
from __future__ import annotations

import base64
import os
from types import SimpleNamespace

import numpy as np
import pytest

from rag_workbench.clients import gateway, object_store, vector_store


class FakeSession:
    """Records each tool call and returns a canned structured result."""

    def __init__(self, result: dict | None = None, *, error: str | None = None):
        self.result = result or {}
        self.error = error
        self.calls: list[tuple[str, dict]] = []

    async def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        if self.error:
            return SimpleNamespace(
                is_error=True, structured_content=None,
                content=[SimpleNamespace(text=self.error)])
        return SimpleNamespace(is_error=False, structured_content=self.result,
                               content=[])


class FakeClient(gateway.GatewayClient):
    """GatewayClient with the session layer replaced."""

    def __init__(self, session: FakeSession):
        super().__init__("vector", token="t", url="http://unused/mcp/vector")
        self._fake_session = session
        self._loop = object()  # truthy sentinel; the real loop is never started

    def _ensure_session(self):
        return self._fake_session

    def _ensure_loop(self):
        return self._loop

    def _reset_session(self):
        pass


class _ImmediateFuture:
    def __init__(self, value):
        self._value = value

    def result(self, timeout=None):
        if isinstance(self._value, BaseException):
            raise self._value
        return self._value


@pytest.fixture(autouse=True)
def fake_async_plumbing(monkeypatch):
    """Neutralise the loop-bound helpers so the stub runs synchronously."""

    async def passthrough(coro, timeout=None):
        return await coro

    def run(coro, loop):
        try:
            value = coro.send(None)
        except StopIteration as stop:
            return _ImmediateFuture(stop.value)
        coro.close()
        return _ImmediateFuture(RuntimeError("coroutine suspended; stub expected a sync body"))

    monkeypatch.setattr(gateway.asyncio, "wait_for", passthrough)
    monkeypatch.setattr(gateway.asyncio, "run_coroutine_threadsafe", run)


@pytest.fixture()
def session():
    return FakeSession()


@pytest.fixture()
def client(session, monkeypatch):
    fake = FakeClient(session)
    monkeypatch.setattr(vector_store, "_client", lambda: fake)
    monkeypatch.setattr(object_store, "_client", lambda: fake)
    return fake


# ------------------------------------------------------------ encoding
def test_encode_vector_is_little_endian_float32_base64() -> None:
    encoded = vector_store.encode_vector([0.5, -0.25])
    raw = base64.b64decode(encoded)
    assert raw == np.asarray([0.5, -0.25], dtype="<f4").tobytes()
    assert np.allclose(np.frombuffer(raw, dtype="<f4"), [0.5, -0.25])


def test_encode_vectors_keeps_one_blob_per_vector() -> None:
    blobs = vector_store.encode_vectors([[0.1, 0.2], [0.3, 0.4], [0.5, 0.6]])
    assert len(blobs) == 3
    assert [len(base64.b64decode(b)) // 4 for b in blobs] == [2, 2, 2]


# -------------------------------------------------------------- vectors
def test_upsert_sends_chunks_with_encoded_vectors(client, session) -> None:
    session.result = {"collection": "c", "document_id": "d", "written": 2}
    vector_store.upsert_chunks("c", "d", ["a", "b"], [[0.1, 0.2], [0.3, 0.4]],
                               doc_name="n.txt", embedding_model="m", replace=True)
    name, args = session.calls[0]
    assert name == "chunks_upsert"
    assert args["collection"] == "c" and args["document_id"] == "d"
    assert args["chunks"] == ["a", "b"]
    assert len(args["vectors"]) == 2
    assert args["replace"] is True
    assert args["doc_name"] == "n.txt"


def test_search_returns_the_chunk_list(client, session) -> None:
    session.result = {"chunks": [{"chunk_id": "d-0", "content": "x", "score": 0.9}],
                      "total": 1, "query": {}}
    hits = vector_store.search("c", [0.1, 0.2], top_k=3)
    assert hits[0]["chunk_id"] == "d-0"
    assert session.calls[0][1]["top_k"] == 3


def test_tool_error_becomes_gateway_tool_error(client, session) -> None:
    session.error = "collection not found"
    with pytest.raises(gateway.GatewayToolError, match="collection not found"):
        vector_store.search("missing", [0.1])


def test_has_collection_treats_missing_as_false(client, session) -> None:
    """A backend may report an absent collection as an error; that is `False`, not a crash."""
    session.error = "collection not exist"
    assert vector_store.has_collection("nope") is False


def test_drop_collection_reports_a_missing_collection_as_not_dropped(client, session) -> None:
    """Cleanup wants "no collection", which already holds — not an exception."""
    session.result = {"collection": "c", "dropped": True}
    assert vector_store.drop_collection("c")["dropped"] is True
    assert session.calls[0] == ("collection_drop", {"collection": "c"})

    session.error = "collection 'c' does not exist"
    assert vector_store.drop_collection("c") == {"collection": "c", "dropped": False}


def test_health_failure_is_reported_not_raised(client, session) -> None:
    session.error = "gateway down"
    payload = vector_store.health()
    assert payload["status"] == "error"
    assert "gateway down" in payload["error"]


# -------------------------------------------------------------- objects
def test_small_object_upload_goes_inline(client, session) -> None:
    session.result = {"key": "k", "bucket": "b"}
    object_store.put_bytes("k", b"body", "text/plain", bucket_name="b")
    names = [name for name, _ in session.calls]
    # A write establishes its bucket first: the gateway no longer creates one as
    # a side effect (rag-store `5350537`), so `bucket_ensure` precedes the put.
    assert names[:2] == ["bucket_ensure", "object_put"]
    name, args = session.calls[1]
    assert base64.b64decode(args["data"]) == b"body"
    assert args["encoding"] == "base64"


def test_every_write_ensures_its_bucket(client, session) -> None:
    """A bucket deleted between two writes must be recreated, not cached away."""
    session.result = {"key": "k", "bucket": "b"}
    for name in ("chunks.jsonl", "chunks.md", "text.txt", "manifest.json"):
        object_store.put_bytes(name, b"x", "text/plain", bucket_name="ensure-each-b")
    calls = [name for name, _ in session.calls]
    assert calls.count("bucket_ensure") == 4
    assert calls.count("object_put") == 4


def test_an_ensure_failure_aborts_the_write(client, session) -> None:
    """A missing bucket must surface before any bytes are sent."""
    session.error = "bucket 'nope' does not exist"
    with pytest.raises(gateway.GatewayToolError, match="does not exist"):
        object_store.put_bytes("k", b"body", "text/plain", bucket_name="never-made")
    assert [name for name, _ in session.calls] == ["bucket_ensure"]


def test_object_download_decodes_base64(client, session) -> None:
    session.result = {"key": "k", "data": base64.b64encode(b"payload").decode()}
    assert object_store.get_bytes("k", bucket_name="b") == b"payload"


def test_remove_skips_empty_key(client, session) -> None:
    from rag_workbench.core import object_store as facade
    facade.remove_file("")
    assert session.calls == []


# ------------------------------------------------------------- routing
def test_storage_mode_defaults_to_gateway(monkeypatch) -> None:
    monkeypatch.delenv("RAG_STORE_STORAGE_MODE", raising=False)
    assert vector_store.storage_mode() == "gateway"


def test_unknown_storage_mode_falls_back_to_gateway(monkeypatch) -> None:
    monkeypatch.setenv("RAG_STORE_STORAGE_MODE", "nonsense")
    assert vector_store.storage_mode() == "gateway"


def test_direct_mode_is_selectable(monkeypatch) -> None:
    monkeypatch.setenv("RAG_STORE_STORAGE_MODE", "direct")
    assert vector_store.storage_mode() == "direct"
    assert object_store.storage_mode() == "direct"


def test_gateway_url_honours_override(monkeypatch) -> None:
    """An explicit `RAG_STORE_PUBLIC_URL` wins over the host/port pair."""
    import dataclasses

    from rag_workbench.config import settings

    monkeypatch.setattr(gateway, "settings", dataclasses.replace(
        settings, gateway_url="http://proxy:9000/", gateway_host=""))
    assert gateway.gateway_url("vector") == "http://proxy:9000/mcp/vector"


def test_gateway_url_defaults_to_host_and_port(monkeypatch) -> None:
    import dataclasses

    from rag_workbench.config import settings

    monkeypatch.setattr(gateway, "settings", dataclasses.replace(
        settings, gateway_url="",
        gateway_host="10.0.0.5", gateway_port=1578))
    assert gateway.gateway_url("object") == "http://10.0.0.5:1578/mcp/object"


# ------------------------------------------------------------ error surfacing
def test_a_transport_exception_group_is_reported_by_its_cause() -> None:
    """The SDK's handshake runs in a task group, so the real cause is nested.

    A refused connection reads `unhandled errors in a TaskGroup (1
    sub-exception)`, which misdirects the operator to the token instead of the
    port; the client must surface the leaf.
    """
    nested = ExceptionGroup("outer", [
        ConnectionRefusedError(111, "Connection refused"),
        ExceptionGroup("inner", [RuntimeError("handshake failed")]),
    ])
    described = gateway._describe_session_error(nested)

    assert "Connection refused" in described
    assert "handshake failed" in described
    assert "TaskGroup" not in described
