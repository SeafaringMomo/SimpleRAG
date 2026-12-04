"""MCP layer settings, independent of the `simplerag` application package.

`rag_mcp` is deployed separately from the web workbench, so it reads its own
environment and touches only shared *data* (the SQLite settings table), never
`simplerag` code. Endpoint override keys match the ones the workbench writes,
so the「存储设置」page keeps working for both sides.
"""
from __future__ import annotations

import os
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlparse

from dotenv import load_dotenv


def _bool(name: str, default: bool = False) -> bool:
    return os.getenv(name, str(default)).lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except ValueError:
        return default


# Where the project root sits: this file is <root>/rag_mcp/sdk/settings.py.
PROJECT_ROOT = Path(__file__).resolve().parents[2]
# The MCP layer reads the same `.env` as the workbench.
load_dotenv(PROJECT_ROOT / ".env")


def _project_path(name: str, default: str) -> Path:
    raw = Path(os.getenv(name, default)).expanduser()
    return raw if raw.is_absolute() else (PROJECT_ROOT / raw).resolve()


@dataclass(frozen=True)
class McpSettings:
    # ------------------------------------------------------------- gateway
    gateway_host: str = os.getenv("MCP_GATEWAY_HOST", "127.0.0.1")
    gateway_port: int = _int("MCP_GATEWAY_PORT", 8765)
    public_url: str = os.getenv("MCP_PUBLIC_URL", "")
    auth_mode: str = os.getenv("MCP_AUTH_MODE", "dev")  # dev | oauth
    dev_token: str = os.getenv("MCP_DEV_TOKEN", "dev-token")
    dev_scopes: str = os.getenv("MCP_DEV_SCOPES", "rag:read,rag:write,rag:admin")
    admin_password: str = os.getenv("MCP_ADMIN_PASSWORD", "")
    access_token_ttl: int = _int("MCP_TOKEN_TTL", 3600)
    refresh_token_ttl: int = _int("MCP_REFRESH_TTL", 30 * 24 * 3600)
    max_body_bytes: int = _int("MCP_MAX_BODY_MB", 8) * 1024 * 1024
    max_inline_object_bytes: int = _int("MCP_MAX_INLINE_KB", 1024) * 1024
    presign_ttl: int = _int("MCP_PRESIGN_TTL", 900)
    # Service identity advertised to clients.
    service_version: str = os.getenv("MCP_SERVICE_VERSION", "0.1.0")
    # ----------------------------------------------------------------- data
    settings_database: Path = field(
        default_factory=lambda: _project_path("USAGE_DATABASE", "data/usage.sqlite3"))
    audit_database: Path = field(
        default_factory=lambda: _project_path("MCP_AUDIT_DATABASE", "data/mcp_audit.sqlite3"))
    # ------------------------------------------------------------- storage
    milvus_uri: str = os.getenv("MILVUS_URI", "")
    milvus_token: str = os.getenv("MILVUS_TOKEN", "")
    milvus_database: str = os.getenv("MILVUS_DATABASE", "")
    milvus_collection: str = os.getenv("MILVUS_COLLECTION", "tmp_documents")
    minio_endpoint: str = os.getenv("MINIO_ENDPOINT", "")
    minio_access_key: str = os.getenv("MINIO_ACCESS_KEY", "minioadmin")
    minio_secret_key: str = os.getenv("MINIO_SECRET_KEY", "minioadmin")
    minio_bucket: str = os.getenv("MINIO_BUCKET", "test-documents")
    minio_secure: bool = _bool("MINIO_SECURE", False)

    @property
    def dev_scope_list(self) -> list[str]:
        return [s.strip() for s in self.dev_scopes.split(",") if s.strip()]

    @property
    def base_url(self) -> str:
        return self.public_url.rstrip("/") or f"http://{self.gateway_host}:{self.gateway_port}"


def load_settings() -> McpSettings:
    return McpSettings()


# Runtime endpoint overrides live in the workbench's SQLite settings table.
MILVUS_HOST_KEY = "storage.milvus.host"
MILVUS_PORT_KEY = "storage.milvus.port"
MINIO_HOST_KEY = "storage.minio.host"
MINIO_PORT_KEY = "storage.minio.port"


def _overrides(database: Path) -> dict[str, str]:
    """Read the override keys; a missing database simply means "no overrides"."""
    if not database.is_file():
        return {}
    try:
        conn = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
    except sqlite3.Error:
        return {}
    try:
        rows = conn.execute(
            "SELECT key, value FROM app_settings WHERE key IN (?,?,?,?)",
            (MILVUS_HOST_KEY, MILVUS_PORT_KEY, MINIO_HOST_KEY, MINIO_PORT_KEY)).fetchall()
    except sqlite3.Error:
        return {}
    finally:
        conn.close()
    return {row[0]: row[1] for row in rows}


def _split_endpoint(value: str, default_port: int) -> tuple[str, int]:
    raw = (value or "").strip()
    if not raw:
        return "", default_port
    if "://" not in raw:
        raw = f"//{raw}"
    parsed = urlparse(raw)
    try:
        port = parsed.port or default_port
    except ValueError:
        port = default_port
    return parsed.hostname or "", port


class StorageEndpoints:
    """Effective Milvus / MinIO endpoints: `.env` defaults plus runtime overrides."""

    def __init__(self, settings: McpSettings | None = None):
        self.settings = settings or load_settings()

    def _resolved(self, host_key: str, port_key: str,
                  env_value: str, default_port: int) -> tuple[str, int]:
        env_host, env_port = _split_endpoint(env_value, default_port)
        overrides = _overrides(self.settings.settings_database)
        try:
            port = int(overrides.get(port_key, env_port))
        except ValueError:
            port = env_port
        return overrides.get(host_key, env_host), port

    def milvus(self) -> tuple[str, int]:
        return self._resolved(MILVUS_HOST_KEY, MILVUS_PORT_KEY,
                              self.settings.milvus_uri, 19530)

    def minio(self) -> tuple[str, int]:
        return self._resolved(MINIO_HOST_KEY, MINIO_PORT_KEY,
                              self.settings.minio_endpoint, 9000)

    def milvus_uri(self) -> str:
        host, port = self.milvus()
        return f"http://{host}:{port}"

    def minio_endpoint(self) -> str:
        host, port = self.minio()
        return f"{host}:{port}"

    def milvus_database(self) -> str:
        raw = (self.settings.milvus_database or "").strip()
        cleaned = "".join(c if c.isalnum() or c == "_" else "_" for c in raw)
        return cleaned
