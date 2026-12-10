"""Feed a document into the LightRAG graph index.

The native pipeline (workbench chunker → embed → Milvus) and LightRAG's
pipeline (token chunker → extract entities/relations → graph + vectors) are
alternatives, not layers: a document is indexed by exactly one of them, and
choosing LightRAG sends it to LightRAG's own MinIO bucket, Milvus collections
and graph namespace. This module is the LightRAG side of ingestion; it reuses
the already-parsed unified document so no file is parsed twice.

Indexing is slow compared with the native path — every chunk costs one or more
LLM extraction calls — so it is a deliberate per-document choice.
"""
from __future__ import annotations

import logging
from typing import Callable

from simplerag.config import settings
from simplerag.parsing.document_parser import document_text
from simplerag.services import lightrag_engine

logger = logging.getLogger(__name__)


class LightRAGIngestError(RuntimeError):
    """Indexing failed in a way the caller should surface (bad document, engine down)."""


def require_lightrag() -> None:
    """Fail early when the engine was chosen but its optional extra is absent."""
    if not is_lightrag_available():
        raise LightRAGIngestError(
            "LightRAG is not installed; install the `lightrag` extra or index "
            "this document with the SimpleRAG engine")


def index_document_lightrag(doc_id: str, filename: str, document: dict,
                            *, chunk_token_size: int | None = None,
                            chunk_overlap_token_size: int | None = None,
                            skip_kg: bool = False,
                            progress: Callable[[str, str], None] | None = None) -> dict:
    """Index one unified document into LightRAG.

    The text goes through LightRAG's own token chunker, which is the point of
    choosing this engine: `chunk_token_size` / `chunk_overlap_token_size` are
    **token** counts (defaults from `LIGHTRAG_CHUNK_TOKEN_SIZE`), unlike the
    workbench's character chunker. `progress(step, message)` is forwarded to the
    ingest task runner so the UI shows the same six-stage progress as the
    native path.
    """
    text = document_text(document).strip()
    if not text:
        raise LightRAGIngestError("no text was extracted from the document")

    def report(step: str, message: str) -> None:
        if progress:
            progress(step, message)
        logger.info("LightRAG ingest doc_id=%s step=%s %s", doc_id, step, message)

    engine = lightrag_engine.get_engine()
    token_size = int(chunk_token_size or settings.lightrag_chunk_token_size)
    overlap = int(chunk_overlap_token_size
                  if chunk_overlap_token_size is not None
                  else settings.lightrag_chunk_overlap_token_size)
    try:
        if skip_kg:
            report("lightrag", f"正在写入 LightRAG 向量（跳过图谱抽取，{len(text)} 字符）")
        else:
            report("lightrag", f"正在通过 LightRAG 抽取实体与关系（{len(text)} 字符）")
        with engine.chunk_limits(token_size, overlap):
            engine.insert(text, ids=[doc_id], file_paths=[filename],
                          skip_kg=skip_kg)
    except lightrag_engine.LightRAGUnavailable as exc:
        raise LightRAGIngestError(str(exc)) from exc
    except Exception as exc:
        raise LightRAGIngestError(f"LightRAG indexing failed: {exc}") from exc
    report("lightrag", "LightRAG 向量已写入" if skip_kg else "LightRAG 图谱与向量已写入")

    binding = engine.binding
    status = engine.document_status(doc_id) or {}
    collections = engine.collection_names()
    return {
        "id": doc_id,
        "name": filename,
        "engine": "lightrag",
        "status": "ready",
        "chunks": int(status.get("chunks_count") or 0),
        "chars": len(text),
        # The token limits actually applied to this document (the ingest row
        # records these, since the column is shared with the native engine).
        "chunk_token_size": token_size,
        "chunk_overlap_token_size": int(overlap),
        "embedding_model": binding.embedding_model,
        "vector_storage": engine.vector_storage or "default",
        "workspace": engine.workspace,
        "collection": collections.get("chunks", ""),
    }


def delete_document(doc_id: str) -> dict:
    """Remove a document's chunks and graph contributions from LightRAG."""
    engine = lightrag_engine.get_engine()
    try:
        return engine.delete_document(doc_id)
    except lightrag_engine.LightRAGUnavailable:
        raise
    except Exception as exc:
        raise LightRAGIngestError(f"LightRAG deletion failed: {exc}") from exc


def is_lightrag_available() -> bool:
    """Whether the LightRAG package can be imported (it is an optional extra)."""
    try:
        import lightrag  # noqa: F401
        return True
    except ImportError:
        return False


def engine_settings() -> dict:
    """What the UI needs to describe the LightRAG index."""
    from simplerag.services import engines
    return {
        "available": is_lightrag_available(),
        "vector_storage": settings.lightrag_vector_storage or "default",
        "workspace": engines.lightrag_workspace() or "",
        "minio_bucket": engines.lightrag_bucket(),
        "collections": {namespace: engines.lightrag_collection(
                            namespace, model=settings.embedding_model,
                            dim=settings.embedding_dimension or None)
                        for namespace in ("chunks", "entities", "relationships")},
        "chunk_token_size": settings.lightrag_chunk_token_size,
        "chunk_overlap_token_size": settings.lightrag_chunk_overlap_token_size,
        "working_dir": str(lightrag_engine.lightrag_working_dir()),
    }
