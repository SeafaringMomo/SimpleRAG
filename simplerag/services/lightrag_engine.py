"""RAG engine backed by LightRAG, sharing the workbench's models and storage.

Two engines can serve a query:

* **native** — the workbench's own chunk store (Milvus chunks + chat), the path
  used before LightRAG was added;
* **lightrag** — LightRAG's graph-augmented retrieval, which also extracts
  entities and relations while indexing.

Both draw on the same OpenAI-compatible provider and the same ledger, so usage
and model selection stay in one place. Each keeps its own storage: LightRAG
suffixes its Milvus collections by embedding model, so it never reads or
overwrites the native chunk collection.
"""
from __future__ import annotations

import asyncio
import logging
import threading
from pathlib import Path
from typing import Any, Coroutine

from simplerag.config import settings
from simplerag.paths import DATA_DIR
from simplerag.services.lightrag_bridge import LightRAGModelBinding, build_binding

logger = logging.getLogger(__name__)

ENGINE_NATIVE = "native"
ENGINE_LIGHTRAG = "lightrag"


class LightRAGUnavailable(RuntimeError):
    """LightRAG is not installed or could not start."""


def lightrag_working_dir() -> Path:
    return DATA_DIR / "lightrag"


class LightRAGEngine:
    """Owns one LightRAG instance and the event loop it runs on.

    LightRAG's API is asynchronous while the workbench's service layer is
    synchronous (FastAPI runs those handlers in a worker thread). Rather than
    making every caller async, the engine keeps a dedicated loop thread and
    submits coroutines to it, returning their results synchronously.
    """

    def __init__(self, working_dir: Path | None = None,
                 binding: LightRAGModelBinding | None = None,
                 *, workspace: str = "",
                 vector_storage: str | None = None,
                 vector_storage_kwargs: dict[str, Any] | None = None,
                 graph_storage: str | None = None,
                 graph_storage_kwargs: dict[str, Any] | None = None):
        self.working_dir = Path(working_dir or lightrag_working_dir())
        self.workspace = workspace
        self.vector_storage = vector_storage or settings.lightrag_vector_storage
        self.vector_storage_kwargs = dict(vector_storage_kwargs or {})
        self.graph_storage = graph_storage or settings.lightrag_graph_storage
        self.graph_storage_kwargs = dict(graph_storage_kwargs or {})
        self._binding = binding
        self._rag: Any = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._started = False

    # ------------------------------------------------------------- lifecycle
    @property
    def binding(self) -> LightRAGModelBinding:
        if self._binding is None:
            self._binding = build_binding()
        return self._binding

    def start(self) -> None:
        """Create the instance and initialize its storages (idempotent)."""
        with self._lock:
            if self._started:
                return
            try:
                from lightrag import LightRAG
            except ImportError as exc:  # pragma: no cover - optional dependency
                raise LightRAGUnavailable(
                    "LightRAG is not installed; install the `lightrag` extra") from exc

            self.working_dir.mkdir(parents=True, exist_ok=True)
            binding = self.binding
            kwargs: dict[str, Any] = {
                "working_dir": str(self.working_dir),
                "llm_model_func": binding.llm_model_func,
                "embedding_func": binding.embedding_func,
            }
            if self.workspace:
                kwargs["workspace"] = self.workspace
            if self.vector_storage:
                kwargs["vector_storage"] = self.vector_storage
            if self.vector_storage_kwargs:
                kwargs["vector_db_storage_cls_kwargs"] = self.vector_storage_kwargs
            if self.graph_storage:
                kwargs["graph_storage"] = self.graph_storage
            if self.graph_storage_kwargs:
                kwargs["graph_storage_cls_kwargs"] = self.graph_storage_kwargs
            rag = LightRAG(**kwargs)
            self._run(rag.initialize_storages())
            self._rag = rag
            self._started = True
            logger.info("LightRAG engine started dir=%s workspace=%s vector=%s graph=%s "
                        "embedding=%s dim=%d", self.working_dir, self.workspace or "-",
                        self.vector_storage or "default", self.graph_storage or "default",
                        binding.embedding_model, binding.embedding_dim)

    def stop(self) -> None:
        with self._lock:
            rag, self._rag = self._rag, None
            self._started = False
        if rag is not None:
            try:
                self._run(rag.finalize_storages())
            except Exception:
                logger.exception("LightRAG finalize failed")
        self._shutdown_loop()

    def __enter__(self) -> "LightRAGEngine":
        self.start()
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.stop()

    # ------------------------------------------------------------- execution
    def _ensure_loop(self) -> asyncio.AbstractEventLoop:
        """Start the dedicated loop thread on first use."""
        if self._loop is None:
            loop = asyncio.new_event_loop()
            thread = threading.Thread(target=loop.run_forever,
                                      name="lightrag-loop", daemon=True)
            thread.start()
            self._loop, self._thread = loop, thread
        return self._loop

    def _shutdown_loop(self) -> None:
        loop, thread = self._loop, self._thread
        self._loop = self._thread = None
        if loop is None:
            return
        loop.call_soon_threadsafe(loop.stop)
        if thread is not None:
            thread.join(timeout=5)
        loop.close()

    def _run(self, coro: Coroutine[Any, Any, Any]) -> Any:
        """Run a coroutine on the dedicated loop and wait for its result.

        Called from the workbench's worker threads, never from the loop thread
        itself; submitting to it from inside would deadlock on `future.result()`.
        The coroutine is closed on that path too, so a refused call does not
        leave an un-awaited coroutine to be garbage collected with a warning.
        """
        if self._thread is threading.current_thread():
            coro.close()
            raise RuntimeError("LightRAG engine cannot be driven from its own loop thread")
        loop = self._ensure_loop()
        future = asyncio.run_coroutine_threadsafe(coro, loop)
        return future.result()

    @property
    def rag(self) -> Any:
        if self._rag is None:
            self.start()
        return self._rag

    # ------------------------------------------------------------------ API
    def insert(self, content: str | list[str], *, ids: list[str] | None = None,
               file_paths: list[str] | None = None) -> Any:
        """Index text into the graph + vector stores."""
        return self._run(self.rag.ainsert(content, ids=ids, file_paths=file_paths))

    def query(self, question: str, *, mode: str = "mix", top_k: int = 60,
              chunk_top_k: int = 20, stream: bool = False,
              enable_rerank: bool = False, **params: Any) -> Any:
        """Answer a question over the graph-augmented index.

        `enable_rerank` defaults to False here although LightRAG defaults it to
        True: the workbench configures no rerank model, so leaving it on would
        log a warning and pay a no-op pass on every query.
        """
        from lightrag import QueryParam

        param = QueryParam(mode=mode, top_k=top_k, chunk_top_k=chunk_top_k,
                           stream=stream, enable_rerank=enable_rerank, **params)
        return self._run(self.rag.aquery(question, param=param))

    def status(self) -> dict:
        return {
            "engine": ENGINE_LIGHTRAG,
            "started": self._started,
            "working_dir": str(self.working_dir),
            "workspace": self.workspace,
            "chat_model": self.binding.chat_model,
            "embedding_model": self.binding.embedding_model,
            "embedding_dim": self.binding.embedding_dim,
            "vector_storage": self.vector_storage or "default",
            "graph_storage": self.graph_storage or "default",
        }


_engine: LightRAGEngine | None = None
_engine_lock = threading.Lock()


def get_engine() -> LightRAGEngine:
    """Process-wide engine, created on first use."""
    global _engine
    with _engine_lock:
        if _engine is None:
            _engine = LightRAGEngine()
        return _engine


def shutdown_engine() -> None:
    global _engine
    with _engine_lock:
        engine, _engine = _engine, None
    if engine is not None:
        engine.stop()
