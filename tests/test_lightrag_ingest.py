"""LightRAG ingest wiring: opt-in by default, and a failure degrades the result.

The graph index is a second copy of the same text. It must never turn a
successful vector ingest into a failed document, and it must never run unless
someone asked for it — extraction costs an LLM call per chunk.
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from simplerag.services import lightrag_ingest


@pytest.fixture()
def stub_index(monkeypatch) -> list[tuple[str, str]]:
    calls: list[tuple[str, str]] = []

    def fake_index(doc_id, filename, document, *, progress=None):
        calls.append((doc_id, filename))
        if progress:
            progress("lightrag", "stubbed")
        return {"id": doc_id, "name": filename, "engine": "lightrag", "status": "ready"}

    monkeypatch.setattr(lightrag_ingest, "index_document_lightrag", fake_index)
    monkeypatch.setattr(lightrag_ingest, "is_lightrag_available", lambda: True)
    monkeypatch.delenv("LIGHTRAG_AUTO_INDEX", raising=False)
    return calls


def test_indexing_is_off_by_default(stub_index, monkeypatch) -> None:
    monkeypatch.delenv("LIGHTRAG_AUTO_INDEX", raising=False)

    result = lightrag_ingest.index_if_configured("doc1", "a.pdf", {"markdown": "x"})

    assert result is None
    assert stub_index == []


@pytest.mark.parametrize("value", ["1", "true", "YES", "on"])
def test_auto_index_env_enables_it(stub_index, monkeypatch, value) -> None:
    monkeypatch.setenv("LIGHTRAG_AUTO_INDEX", value)

    result = lightrag_ingest.index_if_configured("doc1", "a.pdf", {"markdown": "x"})

    assert result["engine"] == "lightrag"
    assert stub_index == [("doc1", "a.pdf")]


def test_an_explicit_request_overrides_the_switch(stub_index, monkeypatch) -> None:
    monkeypatch.setenv("LIGHTRAG_AUTO_INDEX", "false")

    result = lightrag_ingest.index_if_configured("doc1", "a.pdf", {"markdown": "x"},
                                                 requested=True)

    assert result is not None
    assert stub_index == [("doc1", "a.pdf")]


def test_missing_package_is_an_error_only_when_requested(monkeypatch) -> None:
    monkeypatch.delenv("LIGHTRAG_AUTO_INDEX", raising=False)
    monkeypatch.setattr(lightrag_ingest, "is_lightrag_available", lambda: False)

    # Not asked for: silently skipped, because the extra is optional.
    assert lightrag_ingest.index_if_configured("doc1", "a.pdf", {"markdown": "x"}) is None

    # Asked for explicitly: the caller must learn it did not happen.
    with pytest.raises(lightrag_ingest.LightRAGIngestError, match="not installed"):
        lightrag_ingest.index_if_configured("doc1", "a.pdf", {"markdown": "x"},
                                            requested=True)


def test_auto_index_skips_quietly_when_package_is_missing(monkeypatch) -> None:
    monkeypatch.setenv("LIGHTRAG_AUTO_INDEX", "true")
    monkeypatch.setattr(lightrag_ingest, "is_lightrag_available", lambda: False)

    assert lightrag_ingest.index_if_configured("doc1", "a.pdf", {"markdown": "x"}) is None


def test_a_graph_failure_does_not_fail_the_ingest(monkeypatch) -> None:
    """Vectors are already durable; losing the graph copy is only a warning."""
    from simplerag.services import documents

    monkeypatch.setenv("LIGHTRAG_AUTO_INDEX", "true")
    monkeypatch.setattr(
        lightrag_ingest, "index_if_configured",
        lambda *a, **k: (_ for _ in ()).throw(RuntimeError("LLM down")))

    # Stub everything the ingest body touches except the LightRAG branch.
    monkeypatch.setattr(documents, "put_file", lambda *a, **k: None)
    monkeypatch.setattr(documents, "ensure_collection", lambda *a, **k: False)
    monkeypatch.setattr(documents, "insert_chunks", lambda *a, **k: 2)
    monkeypatch.setattr(documents, "connection", lambda: _NullConnection())

    import simplerag.core.model_registry as registry_module
    monkeypatch.setattr(registry_module.registry, "embed",
                        lambda texts, model=None: [[0.1, 0.2] for _ in texts])
    import simplerag.core.settings_store as store_module
    monkeypatch.setattr(store_module, "milvus_client", lambda: _NullMilvus())

    document = {"source": {"converter": "test"}, "metadata": {"page_count": 1},
                "pages": [{"page_idx": 0, "blocks": [{"type": "text", "text": "Body."}]}],
                "markdown": "Body."}

    result = documents.ingest_document(
        doc_id="doc1", filename="a.txt", path=None, raw=None,
        content_type="text/plain", document=document,
        chunk_size=200, chunk_overlap=0, lightrag=True)

    assert result["status"] == "ready"
    assert result["chunks"] == 2
    assert "LLM down" in result["lightrag_error"]


def test_not_requesting_lightrag_leaves_the_result_unchanged(stub_index, monkeypatch) -> None:
    from simplerag.services import documents

    monkeypatch.setenv("LIGHTRAG_AUTO_INDEX", "false")
    monkeypatch.setattr(documents, "put_file", lambda *a, **k: None)
    monkeypatch.setattr(documents, "ensure_collection", lambda *a, **k: False)
    monkeypatch.setattr(documents, "insert_chunks", lambda *a, **k: 1)
    monkeypatch.setattr(documents, "connection", lambda: _NullConnection())

    import simplerag.core.model_registry as registry_module
    monkeypatch.setattr(registry_module.registry, "embed",
                        lambda texts, model=None: [[0.1, 0.2] for _ in texts])
    import simplerag.core.settings_store as store_module
    monkeypatch.setattr(store_module, "milvus_client", lambda: _NullMilvus())

    document = {"source": {"converter": "test"}, "metadata": {"page_count": 1},
                "pages": [{"page_idx": 0, "blocks": [{"type": "text", "text": "Body."}]}],
                "markdown": "Body."}

    result = documents.ingest_document(
        doc_id="doc1", filename="a.txt", path=None, raw=None,
        content_type="text/plain", document=document,
        chunk_size=200, chunk_overlap=0)

    assert "lightrag" not in result and "lightrag_error" not in result
    assert stub_index == []


class _NullConnection:
    """A `connection()` stand-in whose queries match nothing."""

    def __enter__(self):
        return SimpleNamespace(execute=lambda *a, **k: SimpleNamespace(fetchone=lambda: None))

    def __exit__(self, *exc):
        return False


class _NullMilvus:
    def load_collection(self, *a, **k) -> None:
        return None
