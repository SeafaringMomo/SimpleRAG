"""Contract tests for the graph and LightRAG-chat routes.

LightRAG is stubbed at the engine boundary: what is under test is the HTTP
shape the Graph and chat pages consume — the normalized graph payload, the
sources/entities mapping, and the history clean-up.
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from rag_workbench.api.app import app
from rag_workbench.api.routes import chat as chat_routes
from rag_workbench.api.routes import graph as graph_routes
from rag_workbench.services import lightrag_engine


@pytest.fixture()
def client(monkeypatch):
    engine = SimpleNamespace(
        popular_labels=lambda limit: ["A", "B"],
        search_labels=lambda q, limit: ["A"],
        graph=lambda label, depth, nodes: SimpleNamespace(
            nodes=[SimpleNamespace(id="n1", labels=["A"],
                                   properties={"entity_type": "ORG", "description": "d"})],
            edges=[SimpleNamespace(id="e1", source="n1", target="n1",
                                   properties={"description": "rel", "keywords": "k",
                                               "weight": 2.0})],
            is_truncated=True),
        answer_with_sources=lambda question, **kwargs: {
            "answer": "answer", "sources": [{"doc_name": "a.txt", "content": "body"}],
            "entities": [{"name": "A", "type": "ORG", "description": "d"}]},
    )
    monkeypatch.setattr(lightrag_engine, "get_engine", lambda: engine)
    monkeypatch.setattr(chat_routes, "validate_model_selection", lambda *a: None)
    return TestClient(app)


def test_popular_labels_returns_a_plain_list(client) -> None:
    body = client.post("/api/graph/labels/popular?limit=5").json()
    assert body == {"labels": ["A", "B"]}


def test_label_search_forwards_the_query(client) -> None:
    body = client.post("/api/graph/labels/search", params={"q": "A", "limit": 5}).json()
    assert body == {"labels": ["A"]}


def test_subgraph_is_normalized_for_the_canvas(client) -> None:
    body = client.post("/api/graph/subgraph",
                       params={"label": "A", "max_depth": 2, "max_nodes": 50}).json()
    assert body["label"] == "A"
    assert body["truncated"] is True
    assert body["nodes"] == [{"id": "n1", "label": "A", "type": "ORG",
                              "properties": {"entity_type": "ORG", "description": "d"}}]
    assert body["edges"] == [{"id": "e1", "source": "n1", "target": "n1",
                              "description": "rel", "keywords": "k", "weight": 2.0}]


def test_graph_failure_is_a_502_not_a_500(client, monkeypatch) -> None:
    def boom(limit): raise RuntimeError("neo4j down")
    monkeypatch.setattr(lightrag_engine, "get_engine",
                        lambda: SimpleNamespace(popular_labels=boom))
    response = client.post("/api/graph/labels/popular")
    assert response.status_code == 502
    assert "neo4j down" in response.json()["detail"]


def test_missing_lightrag_is_a_503(client, monkeypatch) -> None:
    def unavailable(limit): raise lightrag_engine.LightRAGUnavailable("install the extra")
    monkeypatch.setattr(lightrag_engine, "get_engine",
                        lambda: SimpleNamespace(popular_labels=unavailable))
    response = client.post("/api/graph/labels/popular")
    assert response.status_code == 503


def test_lightrag_chat_returns_sources_and_entities(client) -> None:
    body = client.post("/api/chat", json={"message": "q?", "engine": "lightrag",
                                          "lightrag_mode": "mix", "top_k": 5}).json()
    assert body["engine"] == "lightrag"
    assert body["answer"] == "answer"
    assert body["sources"][0]["doc_name"] == "a.txt"
    assert body["entities"][0]["name"] == "A"


def test_lightrag_chat_cleans_the_history(monkeypatch) -> None:
    seen = {}

    def capture(question, **kwargs):
        seen.update(kwargs)
        return {"answer": "", "sources": [], "entities": []}

    monkeypatch.setattr(lightrag_engine, "get_engine",
                        lambda: SimpleNamespace(answer_with_sources=capture))
    monkeypatch.setattr(chat_routes, "validate_model_selection", lambda *a: None)
    TestClient(app).post("/api/chat", json={
        "message": "q?", "engine": "lightrag",
        "conversation_history": [
            {"role": "user", "content": " first "},
            {"role": "system", "content": "drop me"},
            {"role": "assistant", "content": "   "},
            {"role": "assistant", "content": "done"},
        ]})
    assert seen["conversation_history"] == [{"role": "user", "content": "first"},
                                            {"role": "assistant", "content": "done"}]


def test_native_chat_forwards_history_to_the_rag_service(monkeypatch) -> None:
    """The Chat page sends history for both engines, so native must use it."""
    seen = {}

    def fake_answer(message, top_k, temperature, max_tokens, chat_model,
                    embedding_model, collection_name, conversation_history):
        seen.update(history=conversation_history, message=message)
        return {"answer": "ok", "sources": []}

    monkeypatch.setattr(chat_routes, "answer", fake_answer)
    monkeypatch.setattr(chat_routes, "validate_model_selection", lambda *a: None)
    response = TestClient(app).post("/api/chat", json={
        "message": "follow-up", "engine": "native", "use_rag": True,
        "conversation_history": [{"role": "user", "content": "first"},
                                 {"role": "assistant", "content": "answer"}]})
    assert response.status_code == 200
    assert seen["history"] == [{"role": "user", "content": "first"},
                               {"role": "assistant", "content": "answer"}]


def test_plain_chat_prepends_history_to_the_messages(monkeypatch) -> None:
    sent = {}

    class FakeRegistry:
        def chat(self, model, messages, **options):
            sent["messages"] = messages
            return SimpleNamespace(choices=[SimpleNamespace(
                message=SimpleNamespace(content="ok"))], usage=None)

    monkeypatch.setattr(chat_routes, "registry", FakeRegistry())
    monkeypatch.setattr(chat_routes, "settings", SimpleNamespace(
        models=[SimpleNamespace(name="m", category="chat")], chat_model="m"))
    response = TestClient(app).post("/api/chat", json={
        "message": "follow-up", "engine": "native", "use_rag": False,
        "chat_model": "m",
        "conversation_history": [{"role": "user", "content": "first"},
                                 {"role": "assistant", "content": "answer"}]})
    assert response.status_code == 200
    assert sent["messages"] == [{"role": "user", "content": "first"},
                               {"role": "assistant", "content": "answer"},
                               {"role": "user", "content": "follow-up"}]
