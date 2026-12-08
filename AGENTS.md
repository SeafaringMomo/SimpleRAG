# Repository Guidelines

## Project Overview

SimpleRAG is a single-user RAG workbench: it converts documents, indexes them,
and answers questions over them. There are two retrieval engines over the same
source text — a **native** chunk store (chunk → embed → Milvus) and an optional
**LightRAG** graph index (chunk → LLM entity/relation extraction → graph +
vectors). Storage (Milvus, MinIO) is also exposed as an MCP service layer with an
OAuth 2.1 gateway in front of it.

## Layout

```
app.py                 thin launcher: re-exports the app so `uvicorn app:app` works
simplerag/             the application package
  config.py            environment settings (relative paths resolve against the project root)
  paths.py             PROJECT_ROOT / WEB_DIR / DATA_DIR / LOGS_DIR / ENV_FILE
  logging_config.py    logging setup
  core/                model_registry, usage_store (SQLite ledger), settings_store, object_store
  parsing/             document_parser (unified document schema), mineru_client
  services/            embedding, documents, conversions, chat, lightrag_bridge /
                       lightrag_engine / lightrag_ingest
  clients/             outbound adapters (the MCP-gateway cut-over lives here)
  api/                 app.py (assembly) + routes/ (split by domain)
rag_mcp/               the MCP layer, a separate top-level package
  sdk/                 auth, audit, schema validation, metrics
  vector/              Milvus MCP service (8 tools)
  object/              MinIO MCP service (10 tools)
  gateway/             MCP router + OAuth 2.1 authorization server
web/                   frontend static files, mounted at /web (no build step)
  app.js               shell: tabs, theme, refresh, module registry
  core.js              shared helpers (fetch, escaping, badges, dialogs, toasts)
  documents.js graph.js conversions.js chat.js usage.js storage.js   one module per page
  style.css            design tokens + shared components; docs/graph/chat.css per page
scripts/               operational notebooks
tests/
LightRAG/              upstream checkout, editable-installed, git-ignored (NOT repo code)
```

Two top-level packages ship by design (`pyproject.toml`
`[tool.hatch.build.targets.wheel] packages`): `simplerag` and `rag_mcp`.

## Commands

The virtualenv is `.venv` in the project root. It has **no pip**; install with
`uv pip install --python .venv/bin/python ...`. Run Python as `.venv/bin/python`.

```bash
.venv/bin/python -m pytest tests -q          # full suite (~20 s)
.venv/bin/python -m pytest tests/test_x.py   # one file
.venv/bin/python -m uvicorn simplerag.api.app:app --reload   # dev server
.venv/bin/python app.py                       # same app, launcher path
.venv/bin/python -m rag_mcp.gateway.main      # MCP gateway (or `mcp-gateway`)
```

Optional extras: `uv sync --extra mcp`, `uv sync --extra lightrag`,
`uv sync --extra dev`.

## Architecture notes

**Two engines, one model layer.** `simplerag/services/lightrag_bridge.py` adapts
the workbench `model_registry` to LightRAG's `llm_model_func` / `EmbeddingFunc`
contracts, so model selection and token accounting stay single-sourced. LightRAG
names its Milvus collections `<workspace>_<namespace>_<model>_<dim>d` and therefore
never reads or writes the workbench's own collection.

**Engines are exclusive, not layered.** `simplerag/services/engines.py` owns the
engine → storage map: `native` writes `MINIO_BUCKET` + `MILVUS_COLLECTION`,
`lightrag` writes `MINIO_BUCKET_LIGHTRAG` + LightRAG's collections + Neo4j. Ingest,
reindex and delete all branch on the `engine` column of the document row, and the
workbench chunk sizes are characters while LightRAG's are tokens — never copy one
into the other.

**LightRAG is asynchronous, the service layer is synchronous.** `LightRAGEngine`
owns one event-loop thread and submits coroutines to it with
`run_coroutine_threadsafe`. Never drive an engine from its own loop thread — the
guard raises instead of deadlocking.

**The gateway must bind loopback.** It serves bearer tokens and an unencrypted
consent form (`MCP_AUTH_MODE=oauth`); `build_app` refuses a non-loopback host.
Remote access needs a TLS-terminating reverse proxy in front.

**OAuth codes and pending requests are peek-then-consume.** `peek_pending` and
`peek_code` must not consume: the consent page re-renders on reload and PKCE is
verified before the code is spent, so only a successful exchange calls
`delete_code`.

**Two servers need one workspace.** The workbench and the gateway both read
`data/usage.sqlite3` and write SQLite of their own; the gateway keeps its OAuth
tokens in `data/mcp_oauth.sqlite3` and its audit trail in
`data/mcp_audit.sqlite3`.

**The WebUI is plain ES modules, one file per page.** `web/app.js` is the shell
(tabs, theme, refresh) and imports each feature module; a module never imports
another module, only `web/core.js`, and registers itself with
`window.Workbench.register('<view>', {init})`. Every page renders into its own
section, so modules can be changed independently. There is no bundler: keep
imports relative and dependency-free. The graph page draws LightRAG's entity
graph on a canvas, and the chat page renders model output Markdown after
escaping it — never insert model text with `innerHTML` unescaped.

## Configuration

`.env` (git-ignored) is the source of truth; `.env.example` is the template and
must be updated whenever a knob is added. Key groups: server (HOST/PORT/CORS),
models (`CHAT_MODEL`, `EMBEDDING_MODEL`, `MODELS`), chunking, storage (Milvus /
MinIO), MCP (`MCP_AUTH_MODE`, `MCP_DEV_TOKEN`, `MCP_ADMIN_PASSWORD`,
`MCP_GATEWAY_PORT`), LightRAG (`LIGHTRAG_VECTOR_STORAGE`, `LIGHTRAG_WORKSPACE`,
`LIGHTRAG_CHUNK_TOKEN_SIZE`, `MINIO_BUCKET_LIGHTRAG`, `DEFAULT_ENGINE`).

`MODELS` lists what the picker offers; the configured `CHAT_MODEL` /
`EMBEDDING_MODEL` are always added back to it, because a default missing from
`MODELS` would make the selectors reject the model the app itself uses.

## Code style

- Python 3.12, type annotations, dataclasses for state.
- English for code comments, log messages and commit messages. User-facing
  strings in the WebUI/API may be Chinese; `README.md` and `README.en.md` are
  both maintained.
- `from simplerag.utils...`-style absolute imports; never `agent_test.rag.*`.
- Use `logging`, not `print`.
- Async in the FastAPI layer; blocking storage calls go through
  `asyncio.to_thread` or the engine's own loop.

## Testing

- Tests live under `tests/`, mirroring the module under test. Add a regression
  pin for every bug fix; extend an existing test before adding a new one.
- Prefer contract tests with fakes over live services. The LightRAG and gateway
  suites stub LightRAG / the MCP services respectively, so no Milvus or MinIO is
  needed.
- A change to a storage client, the model bridge or the gateway is verified live
  once by hand; the suite pins the contract, not the provider.
- Every test must assert an observable outcome and must be able to fail.

## Git

- Commit messages in English, conventional prefix (`feat:`, `fix:`, `refactor:`,
  `docs:`, `test:`, `chore:`).
- `.env` and everything it holds are **never** committed. `data/`, `logs/`,
  `*.sqlite3`, `*.log`, `.venv/` and `LightRAG/` are git-ignored.
- Push only when asked.
