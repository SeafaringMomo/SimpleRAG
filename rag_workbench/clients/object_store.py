"""Object-storage operations, routed through the MCP gateway.

Small objects travel inline as base64; anything above the gateway's inline limit
falls back to a presigned URL so the body never passes through the tool call. The
workbench stores originals and conversion artifacts here, both of which can be
large, so both paths are needed.
"""
from __future__ import annotations

import base64
import logging
import os
from pathlib import Path

import httpx

from rag_workbench.clients.gateway import GatewayClient, GatewayToolError, get_client
from rag_workbench.config import settings

logger = logging.getLogger(__name__)


def _client() -> GatewayClient:
    return get_client("object")


def storage_mode() -> str:
    """`gateway` (default) or `direct` — mirrors the vector client's switch."""
    mode = os.getenv("RAG_STORE_STORAGE_MODE", "gateway").strip().lower()
    return mode if mode in {"gateway", "direct"} else "gateway"


def bucket() -> str:
    return settings.minio_bucket


def _inline_limit() -> int:
    """Bytes below which an upload goes inline rather than through presign.

    The gateway's own ceiling is `RAG_STORE_MAX_INLINE_KB`; the workbench mirrors it so
    it can pick the path without asking the gateway first.
    """
    return settings.gateway_max_inline_kb * 1024


def ensure_bucket(bucket_name: str | None = None) -> str:
    """Create the bucket when missing; returns its name."""
    bucket_name = bucket_name or bucket()
    payload = _client().call("bucket_ensure", {"bucket": bucket_name})
    return payload.get("bucket") or bucket_name


def _ensure_target_bucket(bucket_name: str) -> None:
    """Create `bucket_name` before a write.

    The gateway no longer creates a bucket as a side effect of a write: a typo in
    `?bucket=` must not spawn one (rag-store `5350537`). The workbench writes two
    buckets (the native one and the LightRAG one) and both can be absent on a
    fresh deployment, so every write establishes its target first.

    Deliberately not cached per process: a bucket removed between two writes
    would otherwise stay in the cache and every later write would 404. One
    extra local call per object is cheaper than that failure mode.
    """
    if bucket_name:
        ensure_bucket(bucket_name)


def put_bytes(object_name: str, payload: bytes, content_type: str,
              bucket_name: str | None = None) -> str:
    """Upload a body: inline when small, otherwise via a presigned PUT."""
    bucket_name = bucket_name or bucket()
    _ensure_target_bucket(bucket_name)
    limit = _inline_limit()
    if len(payload) <= limit:
        _client().call("object_put", {
            "key": object_name,
            "data": base64.b64encode(payload).decode("ascii"),
            "content_type": content_type,
            "bucket": bucket_name,
            "encoding": "base64",
        }, timeout=120)
        return object_name
    presigned = _client().call("presign_put", {"key": object_name, "bucket": bucket_name})
    url = presigned.get("url") if isinstance(presigned, dict) else None
    if not url:
        raise GatewayToolError("presign_put returned no url", tool="presign_put")
    response = httpx.put(url, content=payload,
                         headers={"Content-Type": content_type}, timeout=300)
    response.raise_for_status()
    return object_name


def put_file(path: str, object_name: str, content_type: str,
             bucket_name: str | None = None) -> str:
    return put_bytes(object_name, Path(path).read_bytes(), content_type, bucket_name)


def get_bytes(object_name: str, bucket_name: str | None = None) -> bytes:
    """Download an object into memory."""
    bucket_name = bucket_name or bucket()
    try:
        payload = _client().call("object_get", {"key": object_name, "bucket": bucket_name},
                                 timeout=120)
    except GatewayToolError as exc:
        # Above the inline limit the tool tells us to presign instead.
        if "presign" not in str(exc).lower():
            raise
        presigned = _client().call("presign_get", {"key": object_name, "bucket": bucket_name})
        url = presigned.get("url") if isinstance(presigned, dict) else None
        if not url:
            raise
        response = httpx.get(url, timeout=300)
        response.raise_for_status()
        return response.content
    body = payload.get("data") if isinstance(payload, dict) else None
    if body is None:
        raise GatewayToolError("object_get returned no data", tool="object_get")
    return base64.b64decode(body)


def stat(object_name: str, bucket_name: str | None = None) -> dict:
    return _client().call("object_stat", {"key": object_name,
                                          "bucket": bucket_name or bucket()})


def list_prefix(prefix: str, bucket_name: str | None = None, limit: int = 200) -> list[dict]:
    payload = _client().call("object_list", {"prefix": prefix,
                                             "bucket": bucket_name or bucket(),
                                             "limit": limit})
    return list(payload.get("objects", []))


def remove(object_name: str, bucket_name: str | None = None) -> dict:
    return _client().call("object_remove", {"key": object_name,
                                            "bucket": bucket_name or bucket()})


def remove_prefix(prefix: str, bucket_name: str | None = None) -> dict:
    return _client().call("object_remove_prefix", {"prefix": prefix,
                                                   "bucket": bucket_name or bucket()})


def health() -> dict:
    from rag_workbench.clients.gateway import GatewayError
    try:
        return _client().call("health")
    except GatewayError as exc:
        return {"status": "error", "error": str(exc)[:300]}
