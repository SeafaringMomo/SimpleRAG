"""Document routes: upload, list, reindex and delete.

An upload answers immediately with a task id; parsing, embedding and the vector
write happen on a background task, and the client follows `/api/ingest-tasks`.
"""
from __future__ import annotations

import os
import tempfile
import uuid

from fastapi import APIRouter, BackgroundTasks, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

from simplerag.api import runtime
from simplerag.config import settings
from simplerag.core.usage_store import (create_ingest_task, get_ingest_task,
                                        get_setting, list_documents,
                                        recent_ingest_tasks, update_ingest_task)
from simplerag.services.documents import (_engine_chunk_defaults, delete_document,
                                          ingest, reindex_document)

router = APIRouter()

ALLOWED_UPLOAD_EXTENSIONS = {".docx", ".txt", ".md", ".markdown", ".xlsx", ".xls",
                             ".csv", ".pptx", ".html", ".pdf", ".png", ".jpg",
                             ".jpeg", ".tif", ".tiff"}


class ReindexRequest(BaseModel):
    chunk_size: int = Field(ge=100, le=20000)
    chunk_overlap: int = Field(ge=0, le=10000)


@router.get("/api/documents")
async def documents():
    return list_documents()


@router.get("/api/engines")
async def engines_info():
    """The engine storage map shown by the settings page."""
    from simplerag.services import engines
    return engines.describe()


@router.get("/api/ingest-tasks")
async def ingest_tasks():
    return recent_ingest_tasks()


@router.get("/api/ingest-tasks/{task_id}")
async def ingest_task(task_id: str):
    task = get_ingest_task(task_id)
    if not task:
        raise HTTPException(404, "Ingest task not found")
    return task


def run_ingest_task(task_id: str, path: str, filename: str, payload: bytes,
                    content_type: str, chunk_size: int, chunk_overlap: int,
                    embedding_model: str, collection_name: str,
                    engine: str | None = None):
    """Background body of an upload; the temp file is removed whatever happens."""
    try:
        result = ingest(path, filename, payload, content_type, chunk_size, chunk_overlap,
                        task_id=task_id, embedding_model=embedding_model,
                        collection_name=collection_name, engine=engine)
        runtime.logger.info("Ingest task completed task_id=%s document_id=%s engine=%s",
                            task_id, result.get("id"), result.get("engine"))
    except Exception:
        runtime.logger.exception("Ingest task failed task_id=%s", task_id)
    finally:
        if os.path.exists(path):
            os.unlink(path)


@router.delete("/api/documents/{doc_id}")
async def remove_document(doc_id: str):
    try:
        delete_document(doc_id)
        runtime.logger.info("Document deleted doc_id=%s", doc_id)
        return {"success": True, "id": doc_id}
    except KeyError as exc:
        raise HTTPException(404, "Document not found") from exc
    except Exception as exc:
        runtime.logger.exception("Document deletion failed doc_id=%s", doc_id)
        raise HTTPException(502, str(exc)) from exc


@router.post("/api/documents/{doc_id}/reindex")
async def reindex(doc_id: str, req: ReindexRequest):
    try:
        if req.chunk_overlap >= req.chunk_size:
            raise HTTPException(422, "chunk_overlap must be smaller than chunk_size")
        result = reindex_document(doc_id, req.chunk_size, req.chunk_overlap)
        runtime.logger.info("Document reindexed doc_id=%s chunks=%d chunk_size=%d overlap=%d",
                            doc_id, result["chunks"], req.chunk_size, req.chunk_overlap)
        return result
    except KeyError as exc:
        raise HTTPException(404, "Document not found") from exc
    except Exception as exc:
        runtime.logger.exception("Document reindex failed doc_id=%s", doc_id)
        raise HTTPException(502, str(exc)) from exc


@router.post("/api/documents")
async def upload_document(
    file: UploadFile = File(...),
    # These two fields carry the *chosen engine's* unit: characters for
    # `native`, tokens for `lightrag`. An empty value takes that engine's
    # configured default rather than the other engine's number.
    chunk_size: int | None = Form(None, ge=100, le=20000),
    chunk_overlap: int | None = Form(None, ge=0, le=10000),
    # Which pipeline splits and stores the document: `native` (the workbench
    # chunker + its bucket/collection) or `lightrag` (token chunker + graph).
    engine: str = Form(""),
    background_tasks: BackgroundTasks = None,
):
    from simplerag.services import engines
    filename = os.path.basename(file.filename or "upload")
    ext = os.path.splitext(filename)[1].lower()
    if ext not in ALLOWED_UPLOAD_EXTENSIONS:
        raise HTTPException(415, f"Unsupported file type: {ext}")
    try:
        engine = engines.normalize_engine(engine or settings.default_engine)
    except engines.EngineError as exc:
        raise HTTPException(422, str(exc)) from exc
    chunk_size, chunk_overlap = _engine_chunk_defaults(engine, chunk_size, chunk_overlap)
    if chunk_overlap >= chunk_size:
        raise HTTPException(422, "chunk_overlap must be smaller than chunk_size")
    payload = await file.read(settings.max_upload_mb * 1024 * 1024 + 1)
    if len(payload) > settings.max_upload_mb * 1024 * 1024:
        raise HTTPException(413, f"Maximum upload size is {settings.max_upload_mb} MB")
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=ext,
                                         dir=settings.upload_dir) as temp:
            temp.write(payload)
            temp_path = temp.name
        task_id = uuid.uuid4().hex
        create_ingest_task(task_id, filename)
        update_ingest_task(task_id, "upload", "completed",
                           f"已接收文件，大小 {len(payload)} 字节")
        chat_model = get_setting("chat_model", settings.chat_model)
        embedding_model = get_setting("embedding_model", settings.embedding_model)
        target_collection = engines.collection_name(engine)
        # BackgroundTasks runs after the response and retains the temp file until
        # processing ends, so the path is handed over rather than unlinked here.
        background_tasks.add_task(run_ingest_task, task_id, temp_path, filename, payload,
                                  file.content_type or "application/octet-stream", chunk_size,
                                  chunk_overlap, embedding_model, target_collection, engine)
        temp_path = None
        return {"task_id": task_id, "filename": filename, "status": "processing",
                "chat_model": chat_model, "embedding_model": embedding_model,
                "engine": engine, "collection_name": target_collection,
                "bucket": engines.minio_bucket(engine)}
    except Exception as exc:
        runtime.logger.exception("Document ingest failed")
        raise HTTPException(502, str(exc)) from exc
    finally:
        if temp_path and os.path.exists(temp_path):
            os.unlink(temp_path)
