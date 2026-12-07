"""Object storage facade: direct MinIO SDK or MCP gateway.

Two backends behind one small set of verbs, chosen by `MCP_STORAGE_MODE`:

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

from simplerag.config import settings


def storage_mode() -> str:
    mode = os.getenv("MCP_STORAGE_MODE", "gateway").strip().lower()
    return mode if mode in {"gateway", "direct"} else "gateway"


# ------------------------------------------------------------------ gateway
def _gateway():
    from simplerag.clients import object_store
    return object_store


# ------------------------------------------------------------------- direct
def _direct_client():
    from simplerag.core.settings_store import minio_client
    return minio_client()


# --------------------------------------------------------------------- API
def ensure_bucket():
    """Create the bucket when missing; returns the client (direct) or its name."""
    if storage_mode() == "gateway":
        return _gateway().ensure_bucket()
    from simplerag.core.settings_store import ensure_bucket as _ensure
    return _ensure()


def put_bytes(data: bytes, object_name: str, content_type: str) -> str:
    if storage_mode() == "gateway":
        return _gateway().put_bytes(object_name, data, content_type)
    store = ensure_bucket()
    import io
    store.put_object(settings.minio_bucket, object_name, io.BytesIO(data),
                     length=len(data), content_type=content_type)
    return object_name


def put_file(path: str, object_name: str, content_type: str) -> str:
    if storage_mode() == "gateway":
        return _gateway().put_file(path, object_name, content_type)
    store = ensure_bucket()
    store.fput_object(settings.minio_bucket, object_name, path, content_type=content_type)
    return object_name


def get_bytes(object_name: str) -> bytes:
    if storage_mode() == "gateway":
        return _gateway().get_bytes(object_name)
    response = _direct_client().get_object(settings.minio_bucket, object_name)
    try:
        return response.read()
    finally:
        response.close()
        response.release_conn()


def remove_file(object_name: str) -> None:
    if not object_name:
        return
    if storage_mode() == "gateway":
        _gateway().remove(object_name)
        return
    _direct_client().remove_object(settings.minio_bucket, object_name)


def client():
    """Direct SDK client, for callers that still need it (direct mode only)."""
    if storage_mode() == "gateway":
        raise RuntimeError(
            "object_store.client() is only available in direct mode; "
            "use get_bytes/put_bytes/remove_file instead")
    return _direct_client()
