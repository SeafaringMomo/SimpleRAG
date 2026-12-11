"""Object storage facade: direct MinIO SDK or MCP gateway.

Two backends behind one small set of verbs, chosen by `RAG_STORE_STORAGE_MODE`:

* `gateway` (default) — through the MCP object service, so the workbench never
  holds MinIO credentials for routine reads and writes;
* `direct` — the MinIO SDK, kept as an escape hatch for a MinIO the gateway
  cannot reach.

The direct path is imported lazily in each function: the gateway path must keep
working on a machine where the MinIO SDK is absent.
"""
from __future__ import annotations

import os
from pathlib import Path

from rag_workbench.config import settings


def storage_mode() -> str:
    mode = os.getenv("RAG_STORE_STORAGE_MODE", "gateway").strip().lower()
    return mode if mode in {"gateway", "direct"} else "gateway"


# ------------------------------------------------------------------ gateway
def _gateway():
    from rag_workbench.clients import object_store
    return object_store


# ------------------------------------------------------------------- direct
def _direct_client():
    from rag_workbench.core.settings_store import minio_client
    return minio_client()


# --------------------------------------------------------------------- API
def ensure_bucket(bucket: str | None = None):
    """Create the bucket when missing; returns the client (direct) or its name."""
    bucket = bucket or settings.minio_bucket
    if storage_mode() == "gateway":
        return _gateway().ensure_bucket(bucket)
    from rag_workbench.core.settings_store import ensure_bucket as _ensure
    return _ensure(bucket=bucket)


def put_bytes(data: bytes, object_name: str, content_type: str,
              bucket: str | None = None) -> str:
    bucket = bucket or settings.minio_bucket
    if storage_mode() == "gateway":
        # The gateway client ensures the target bucket before writing; the direct
        # path below does the same through `ensure_bucket`.
        return _gateway().put_bytes(object_name, data, content_type, bucket)
    import io
    store = ensure_bucket(bucket)
    store.put_object(bucket, object_name, io.BytesIO(data),
                     length=len(data), content_type=content_type)
    return object_name


def put_file(path: str, object_name: str, content_type: str,
             bucket: str | None = None) -> str:
    bucket = bucket or settings.minio_bucket
    if storage_mode() == "gateway":
        return _gateway().put_file(path, object_name, content_type, bucket)
    store = ensure_bucket(bucket)
    store.fput_object(bucket, object_name, path, content_type=content_type)
    return object_name


def get_bytes(object_name: str, bucket: str | None = None) -> bytes:
    bucket = bucket or settings.minio_bucket
    if storage_mode() == "gateway":
        return _gateway().get_bytes(object_name, bucket)
    response = _direct_client().get_object(bucket, object_name)
    try:
        return response.read()
    finally:
        response.close()
        response.release_conn()


def remove_file(object_name: str, bucket: str | None = None) -> None:
    if not object_name:
        return
    bucket = bucket or settings.minio_bucket
    if storage_mode() == "gateway":
        _gateway().remove(object_name, bucket)
        return
    _direct_client().remove_object(bucket, object_name)


def client():
    """Direct SDK client, for callers that still need it (direct mode only)."""
    if storage_mode() == "gateway":
        raise RuntimeError(
            "object_store.client() is only available in direct mode; "
            "use get_bytes/put_bytes/remove_file instead")
    return _direct_client()
