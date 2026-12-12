"""HTTP client for the storage gateway.

The application calls the gateway's MCP mounts instead of the Milvus and MinIO
SDKs directly. Those mounts are a compatibility adapter on the gateway side and
must be enabled there (`RAG_STORE_MCP_ENABLED=true`); the gateway's primary and
preferred interface is REST at `/v1`, which this module does not use yet.

This module handles the parts that would otherwise leak into every caller:

* one session per client, opened lazily and re-opened if the server restarts;
* bearer-token auth and RFC 6750 error surfacing;
* turning a tool result into a typed contract model, and a tool error into the
  exception the caller can act on.

The gateway is a separate service with its own repository, so this module reads
only the connection values (base URL, auth mode, token) from the workbench's own
`settings` — it never imports the `rag_store` package.
"""
from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any, Awaitable, Callable, TypeVar

from pydantic import BaseModel

from rag_workbench.config import settings

logger = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)


class GatewayError(RuntimeError):
    """The gateway could not be reached or refused the call."""


class GatewayAuthError(GatewayError):
    """The token was missing, expired or lacked the required scope."""


class GatewayToolError(GatewayError):
    """A tool ran and returned an anticipated failure."""

    def __init__(self, message: str, *, tool: str = ""):
        super().__init__(message)
        self.tool = tool


def gateway_url(service: str) -> str:
    """Base URL of one mounted MCP service, e.g. `<base>/mcp/vector`.

    `RAG_STORE_PUBLIC_URL` overrides host/port wholesale — useful when the gateway is
    reached through a different address than the settings file records (a reverse
    proxy, a tunnel, or a test server on another port).
    """
    return f"{settings.gateway_base_url}/mcp/{service}"


class GatewayClient:
    """A synchronous facade over the async MCP SDK client.

    The workbench's service layer is synchronous, so the client owns a private
    event loop and one long-lived session, and each call is submitted to it.
    """

    def __init__(self, service: str, *, token: str | None = None,
                 url: str | None = None, timeout: float = 30.0):
        self.service = service
        self.url = url or gateway_url(service)
        self._token = token
        self.timeout = timeout
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._session_cm: Any = None
        self._session: Any = None
        self._http: Any = None

    # ------------------------------------------------------------ lifecycle
    @property
    def token(self) -> str:
        if self._token is not None:
            return self._token
        if settings.gateway_auth_mode.lower() != "dev":
            raise GatewayAuthError(
                "gateway runs in oauth mode; a bearer token must be supplied or "
                "fetched through the authorization flow")
        return settings.gateway_dev_token

    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        if self._loop is None:
            loop = asyncio.new_event_loop()
            thread = threading.Thread(target=loop.run_forever,
                                      name=f"mcp-{self.service}", daemon=True)
            thread.start()
            self._loop, self._thread = loop, thread
        return self._loop

    def _run(self, factory: Callable[[], Awaitable[T]]) -> T:
        if self._thread is threading.current_thread():
            raise RuntimeError("gateway client cannot be driven from its own loop thread")
        loop = self._ensure_loop()
        return asyncio.run_coroutine_threadsafe(factory(), loop).result(self.timeout)

    def _ensure_session(self):
        """Open the MCP session once; callers hold `self._lock`.

        Auth travels on the HTTP client: the SDK's transport factory takes an
        `httpx.AsyncClient`, and that is where the bearer header belongs — `Client`
        itself has no headers parameter.
        """
        if self._session is not None:
            return self._session
        try:
            import httpx2
            from mcp import Client
            from mcp.client.streamable_http import streamable_http_client
        except ImportError as exc:  # pragma: no cover - optional extra
            raise GatewayError("the `mcp` extra is not installed") from exc

        async def open_session():
            http_client = httpx2.AsyncClient(
                headers={"Authorization": f"Bearer {self.token}"},
                timeout=httpx2.Timeout(self.timeout, connect=10))
            transport = streamable_http_client(self.url, http_client=http_client)
            cm = Client(transport)
            session = await cm.__aenter__()
            return cm, session, http_client

        loop = self._ensure_loop()
        try:
            self._session_cm, self._session, self._http = (
                asyncio.run_coroutine_threadsafe(open_session(), loop)
                .result(self.timeout))
        except Exception as exc:
            raise GatewayError(
                f"could not open an MCP session to {self.url}: "
                f"{_describe_session_error(exc)} (is the gateway running on this "
                f"port, and does RAG_STORE_DEV_TOKEN match its .env?)") from exc
        return self._session

    def close(self) -> None:
        with self._lock:
            cm, session = self._session_cm, self._session
            self._session_cm = self._session = None
        if cm is not None and self._loop is not None:
            try:
                asyncio.run_coroutine_threadsafe(
                    cm.__aexit__(None, None, None), self._loop).result(self.timeout)
            except Exception:
                logger.debug("MCP session close failed", exc_info=True)
        loop, thread = self._loop, self._thread
        self._loop = self._thread = None
        if loop is not None:
            loop.call_soon_threadsafe(loop.stop)
            if thread is not None:
                thread.join(timeout=5)
            loop.close()

    # ------------------------------------------------------------------ call
    def call(self, tool: str, arguments: dict[str, Any] | None = None,
             *, model: type[T] | None = None, timeout: float | None = None) -> T | dict:
        """Invoke a tool and return its structured result.

        A tool that reports `isError` raises `GatewayToolError` rather than
        returning a value — the caller never has to inspect the result to tell
        success from failure.
        """
        with self._lock:
            session = self._ensure_session()

        async def invoke():
            return await asyncio.wait_for(
                session.call_tool(tool, arguments or {}), timeout or self.timeout)

        try:
            result = asyncio.run_coroutine_threadsafe(
                invoke(), self._loop).result((timeout or self.timeout) + 5)
        except Exception as exc:
            # A dead session is the common cause; drop it so the next call reopens.
            self._reset_session()
            raise GatewayError(f"{tool} failed: {exc}") from exc

        if getattr(result, "is_error", False):
            raise GatewayToolError(_result_text(result), tool=tool)
        payload = getattr(result, "structured_content", None)
        if payload is None:
            raise GatewayToolError(f"{tool} returned no structured content", tool=tool)
        if model is None:
            return payload
        return model.model_validate(payload)

    def _reset_session(self) -> None:
        with self._lock:
            cm, self._session_cm, self._session = self._session_cm, None, None
        if cm is not None and self._loop is not None:
            try:
                asyncio.run_coroutine_threadsafe(
                    cm.__aexit__(None, None, None), self._loop).result(self.timeout)
            except Exception:
                logger.debug("MCP session reset failed", exc_info=True)


def _describe_session_error(exc: BaseException) -> str:
    """Unwrap the exception group the SDK's transport raises.

    `streamable_http_client` runs the handshake inside an anyio task group, so a
    refused connection, a 401 or a bad handshake all arrive as
    `ExceptionGroup("unhandled errors in a TaskGroup", [...])` — a message that
    says nothing about the cause. The leaves are the useful part.
    """
    seen: list[str] = []

    def walk(error: BaseException) -> None:
        nested = getattr(error, "exceptions", None)
        if nested:
            for inner in nested:
                walk(inner)
            return
        text = str(error) or type(error).__name__
        if text not in seen:
            seen.append(text)

    walk(exc)
    return "; ".join(seen) or repr(exc)


def _result_text(result: Any) -> str:
    blocks = getattr(result, "content", None) or []
    texts = [getattr(block, "text", "") for block in blocks]
    return " ".join(text for text in texts if text).strip() or "tool call failed"


_clients: dict[str, GatewayClient] = {}
_clients_lock = threading.Lock()


def get_client(service: str) -> GatewayClient:
    """Process-wide client per service, so sessions are reused across requests."""
    with _clients_lock:
        client = _clients.get(service)
        if client is None:
            client = GatewayClient(service)
            _clients[service] = client
        return client


def close_all() -> None:
    with _clients_lock:
        clients = list(_clients.values())
        _clients.clear()
    for client in clients:
        client.close()
