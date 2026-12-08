"""FastAPI application: assembly only.

Route behaviour lives in `simplerag.api.routes.*`; shared singletons (the
conversion pool, health cache, logger) in `simplerag.api.runtime`. This module
mounts them, installs the request-id middleware and serves the static UI.
"""
from __future__ import annotations

import logging
import os
import time
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from simplerag.api import runtime
from simplerag.api.routes import (chat, conversions, documents, graph, system,
                                  usage)
from simplerag.paths import WEB_DIR

logger = logging.getLogger("rag-workbench")

APP_VERSION = runtime.APP_VERSION


@asynccontextmanager
async def lifespan(_app: FastAPI):
    runtime.startup()
    yield
    runtime.shutdown()


app = FastAPI(title="RAG Model Workbench", version=APP_VERSION, lifespan=lifespan)
app.mount("/web", StaticFiles(directory=str(WEB_DIR)), name="web")


@app.middleware("http")
async def request_log(request: Request, call_next):
    request_id = uuid.uuid4().hex[:12]
    started = time.monotonic()
    try:
        response = await call_next(request)
        logger.info("request_id=%s method=%s path=%s status=%d latency_ms=%d",
                    request_id, request.method, request.url.path, response.status_code,
                    int((time.monotonic() - started) * 1000))
        response.headers["X-Request-ID"] = request_id
        return response
    except Exception:
        logger.exception("request_id=%s method=%s path=%s failed",
                         request_id, request.method, request.url.path)
        raise


@app.get("/")
async def home():
    return FileResponse(WEB_DIR / "index.html")


app.include_router(system.router)
app.include_router(chat.router)
app.include_router(documents.router)
app.include_router(graph.router)
app.include_router(conversions.router)
app.include_router(usage.router)


def main() -> None:
    """Serve the workbench; host/port come from HOST / PORT in `.env`."""
    import uvicorn

    uvicorn.run("simplerag.api.app:app", host=os.getenv("HOST", "127.0.0.1"),
                port=int(os.getenv("PORT", "8000")), reload=False)


if __name__ == "__main__":
    main()
