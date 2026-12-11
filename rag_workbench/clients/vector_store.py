"""Vector-store operations, routed through the MCP gateway.

Callers get the same verbs the workbench used against Milvus directly — ensure a
collection, write a document's chunks, delete them, search — while the transport
is now the gateway. Vectors cross the boundary as base64 float32, so the REST/MCP
payload stays compact and dimension-checked on the far side.

Storage mode (`RAG_STORE_STORAGE_MODE`) decides whether these calls go to the
gateway or to the local Milvus SDK. `gateway` is the default; `direct` keeps the
pre-gateway path available for a Milvus that the gateway cannot reach.
"""
from __future__ import annotations

import base64
import logging
import os
from typing import Any, Sequence

import numpy as np

from rag_workbench.clients.gateway import (GatewayClient, GatewayError,
                                       GatewayToolError, get_client)

logger = logging.getLogger(__name__)

MODE_ENV = "RAG_STORE_STORAGE_MODE"


def storage_mode() -> str:
    """`gateway` (default) or `direct`."""
    mode = os.getenv(MODE_ENV, "gateway").strip().lower()
    return mode if mode in {"gateway", "direct"} else "gateway"


def encode_vector(vector: Sequence[float]) -> str:
    """Little-endian float32, base64 — the encoding `chunks_*` tools accept."""
    array = np.asarray(vector, dtype="<f4")
    return base64.b64encode(array.tobytes()).decode("ascii")


def encode_vectors(vectors: Sequence[Sequence[float]]) -> list[str]:
    return [encode_vector(vector) for vector in vectors]


def _client() -> GatewayClient:
    return get_client("vector")


def ensure_collection(collection: str, dimension: int) -> dict:
    return _client().call("collection_ensure",
                          {"collection": collection, "dimension": int(dimension)})


def describe(collection: str) -> dict:
    return _client().call("collection_describe", {"collection": collection})


def collections() -> list[str]:
    payload = _client().call("collections_list")
    return list(payload.get("names", []))


def upsert_chunks(collection: str, document_id: str, chunks: list[str],
                  vectors: Sequence[Sequence[float]], *, doc_name: str = "",
                  embedding_model: str = "", replace: bool = False,
                  title: str = "", url: str = "", page: int | None = None,
                  section: str | None = None,
                  provenance: Sequence[dict] | None = None) -> dict:
    """Write a document's chunks. `replace` drops stale trailing chunks.

    `provenance[i]` may carry `page` and `section` for chunk `i`; when given it
    is sent as two parallel lists, because the service takes per-chunk values
    and the document-wide `page` / `section` only as a fallback.
    """
    arguments = {
        "collection": collection,
        "document_id": document_id,
        "chunks": list(chunks),
        "vectors": encode_vectors(vectors),
        "doc_name": doc_name,
        "embedding_model": embedding_model,
        "replace": replace,
        "title": title,
        "url": url,
        "page": page,
        "section": section,
    }
    if provenance is not None:
        arguments["pages"] = [(item or {}).get("page") for item in provenance]
        arguments["sections"] = [(item or {}).get("section") for item in provenance]
    return _client().call("chunks_upsert", arguments, timeout=120)


def delete_document(collection: str, document_id: str) -> dict:
    return _client().call("chunks_delete",
                          {"collection": collection, "document_id": document_id})


def search(collection: str, vector: Sequence[float], top_k: int = 5,
           filter: str | None = None) -> list[dict]:
    """Top-k chunks as the gateway's `RetrievedChunk` dictionaries."""
    payload = _client().call("chunks_search", {
        "collection": collection,
        "query_vector": encode_vector(vector),
        "top_k": int(top_k),
        "filter": filter,
    }, timeout=60)
    return list(payload.get("chunks", []))


def document_chunks(collection: str, document_id: str) -> list[dict]:
    """Every stored chunk of one document, in chunk order."""
    payload = _client().call("chunks_list",
                             {"collection": collection, "document_id": document_id},
                             timeout=60)
    return list(payload.get("chunks", []))


def health() -> dict:
    try:
        return _client().call("health")
    except (GatewayError, GatewayToolError) as exc:
        return {"status": "error", "error": str(exc)[:300], "collections": []}


def has_collection(collection: str) -> bool:
    try:
        return collection in collections()
    except GatewayToolError as exc:
        # An absent collection is reported as an error by some backends.
        if "not exist" in str(exc).lower() or "not found" in str(exc).lower():
            return False
        raise


def drop_collection(collection: str) -> dict:
    """Remove a collection and everything in it.

    An absent collection is not an error here: the caller is doing cleanup, and
    the desired end state (no collection) already holds. Before the gateway grew
    `collection_drop`, cleanup had to reach Milvus through the SDK; the old
    `contains`-style semantics are preserved so callers need no special case.
    """
    try:
        return _client().call("collection_drop", {"collection": collection})
    except GatewayToolError as exc:
        text = str(exc).lower()
        if "not exist" in text or "not found" in text:
            return {"collection": collection, "dropped": False}
        raise


def dimension_of(collection: str) -> int:
    info: Any = describe(collection)
    dimension = int((info or {}).get("dimension") or 0)
    if dimension <= 0:
        raise ValueError(f"Collection {collection} has no valid vector field")
    return dimension
