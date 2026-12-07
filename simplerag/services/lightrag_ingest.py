"""Feed a converted document into the LightRAG graph index.

The native pipeline (chunk → embed → Milvus) and LightRAG's pipeline (chunk →
extract entities/relations → graph + vectors) are separate indexes over the same
source text. This module is the LightRAG side of ingestion; it reuses the
already-parsed unified document so no file is parsed twice.

Indexing is slow compared with the native path — every chunk costs one or more
LLM extraction calls — so it is meant for documents where graph retrieval pays
off rather than for bulk loading. It is therefore opt-in per document
(`LIGHTRAG_AUTO_INDEX`), never a silent second pass over every upload.
"""
from __future__ import annotations

import logging
import os
from typing import Callable

from simplerag.config import settings
from simplerag.parsing.document_parser import document_text
from simplerag.services import lightrag_engine

logger = logging.getLogger(__name__)


class LightRAGIngestError(RuntimeError):
    """Indexing failed in a way the caller should surface (bad document, engine down)."""


def index_document_lightrag(doc_id: str, filename: str, document: dict,
                            *, progress: Callable[[str, str], None] | None = None) -> dict:
    """Index one unified document into LightRAG.

    `progress(step, message)` is forwarded to the ingest task runner so the UI
    shows the same six-stage progress as the native path.
    """
    text = document_text(document).strip()
    if not text:
        raise LightRAGIngestError("no text was extracted from the document")

    def report(step: str, message: str) -> None:
        if progress:
            progress(step, message)
        logger.info("LightRAG ingest doc_id=%s step=%s %s", doc_id, step, message)

    engine = lightrag_engine.get_engine()
    try:
        report("lightrag", f"正在通过 LightRAG 抽取实体与关系（{len(text)} 字符）")
        engine.insert(text, ids=[doc_id], file_paths=[filename])
    except lightrag_engine.LightRAGUnavailable as exc:
        raise LightRAGIngestError(str(exc)) from exc
    except Exception as exc:
        raise LightRAGIngestError(f"LightRAG indexing failed: {exc}") from exc
    report("lightrag", "LightRAG 图谱与向量已写入")

    binding = engine.binding
    return {
        "id": doc_id,
        "name": filename,
        "engine": "lightrag",
        "status": "ready",
        "chunks": int((document.get("metadata") or {}).get("block_count", 0) or 0),
        "chars": len(text),
        "embedding_model": binding.embedding_model,
        "vector_storage": engine.vector_storage or "default",
    }


def auto_index_enabled() -> bool:
    """Whether an upload is also fed to LightRAG without being asked.

    Off by default: extraction costs one or more LLM calls per chunk, so an
    always-on second index would multiply the cost of every upload.
    """
    return os.getenv("LIGHTRAG_AUTO_INDEX", "false").strip().lower() in {
        "1", "true", "yes", "on"}


def index_if_configured(doc_id: str, filename: str, document: dict,
                        *, requested: bool = False,
                        progress: Callable[[str, str], None] | None = None) -> dict | None:
    """Index into LightRAG when asked or when auto-indexing is on.

    Returns the result, or `None` when the document was not indexed. Failures
    are raised as `LightRAGIngestError`; the caller decides whether that fails
    the ingest or is recorded as a warning — the native index is already durable
    at this point, so losing the graph copy is recoverable by re-indexing.
    """
    if not (requested or auto_index_enabled()):
        return None
    if not is_lightrag_available():
        if requested:
            raise LightRAGIngestError(
                "LightRAG is not installed; install the `lightrag` extra")
        logger.warning("LightRAG auto-index skipped doc_id=%s: package not installed", doc_id)
        return None
    return index_document_lightrag(doc_id, filename, document, progress=progress)


def is_lightrag_available() -> bool:
    """Whether the LightRAG package can be imported (it is an optional extra)."""
    try:
        import lightrag  # noqa: F401
        return True
    except ImportError:
        return False


def engine_settings() -> dict:
    """What the UI needs to describe the LightRAG index."""
    return {
        "available": is_lightrag_available(),
        "vector_storage": settings.lightrag_vector_storage or "default",
        "workspace": settings.lightrag_workspace or "",
        "working_dir": str(lightrag_engine.lightrag_working_dir()),
    }
