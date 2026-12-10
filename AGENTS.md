# Repository Guidelines

## Project Overview

SimpleRAG is a single-user RAG workbench: it converts documents, indexes them,
and answers questions over them. There are two retrieval engines over the same
source text — a **native** chunk store (chunk → embed → Milvus) and an optional
**LightRAG** graph index (chunk → LLM entity/relation extraction → graph +
vectors).

Storage (Milvus, MinIO) is reached through an **MCP gateway**, which is a
separate service in its own repository (`rag-store`, checked out beside this one).
This repository never imports that package: it holds only the client side
(`simplerag/clients/`) and the connection settings.

## Layout

```
app.py                 thin launcher: re-exports the app so `uvicorn app:app` works
simplerag/             the application package
  config.py            environment settings (relative paths resolve against the project root)
  paths.py             PROJECT_ROOT / WEB_DIR / DATA_DIR / LOGS_DIR / ENV_FILE
  logging_config.py    logging setup
  core/                model_registry, usage_store (SQLite ledger), settings_store, object_store
  parsing/             document_parser (unified document schema), mineru_client
  services/            embedding, chunking (per-engine splitters), chunksets
                       (stored slices), documents, conversions, chat,
                       lightrag_bridge / lightrag_engine / lightrag_ingest
  clients/             outbound adapters: gateway client + direct SDK fallback
  api/                 app.py (assembly) + routes/ (split by domain)
web/                   frontend static files, mounted at /web (no build step)
  app.js               shell: tabs, theme, refresh, module registry
  core.js              shared helpers (fetch, escaping, badges, dialogs, toasts)
  documents.js graph.js conversions.js chat.js usage.js storage.js   one module per page
  style.css            design tokens + shared components; docs/graph/chat.css per page
scripts/               operational notebooks
tests/
LightRAG/              upstream checkout, editable-installed, git-ignored (NOT repo code)
```

`pyproject.toml` packages only `simplerag` and declares only this app's entry
point. The storage gateway and its tests live in the sibling `rag-store`
repository (its own `.env`, `pyproject.toml`, and `mcp-gateway` entry point).

## Commands

The virtualenv is `.venv` in the project root. It has **no pip**; install with
`uv pip install --python .venv/bin/python ...`. Run Python as `.venv/bin/python`.

```bash
.venv/bin/python -m pytest tests -q          # full suite (~20 s)
.venv/bin/python -m pytest tests/test_x.py   # one file
.venv/bin/python -m uvicorn simplerag.api.app:app --reload   # dev server
.venv/bin/python app.py                       # same app, launcher path
```

Optional extras: `uv sync --extra lightrag`, `uv sync --extra dev`.

The storage gateway is started from its own checkout (`cd ../rag_mcp`, then
`.venv/bin/python -m rag_store.gateway.main` or `rag-store`), with
`RAG_STORE_MCP_ENABLED=true` because this client uses its MCP mounts. With
`RAG_STORE_STORAGE_MODE=gateway` (the default) it must be running before an
upload; `direct` falls back to the Milvus / MinIO SDKs.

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

**Chunking is a step of its own.** `services/chunking.py` holds the only two
splitters: the workbench character chunker and LightRAG's own
`chunking_by_fixed_token` (with its `TiktokenTokenizer` and its pre-chunk text
normalisation). Never re-implement either — a lookalike tokenizer would make the
downloaded slices differ from the indexed ones. `services/chunksets.py` stores the
result as `chunksets/<doc_id>/{chunks.md,chunks.jsonl,text.txt,manifest.json}` in
the engine's own bucket, and `documents.build_chunk_set` leaves the row `chunked`
(which chat's `status='ready'` filter already excludes). `documents.materialize_document`
indexes those slices later without re-parsing the original: native embeds the
stored slices, LightRAG re-runs its chunker on the stored `text.txt` with
`skip_kg=<mode is vectors>`.

**LightRAG is asynchronous, the service layer is synchronous.** `LightRAGEngine`
owns one event-loop thread and submits coroutines to it with
`run_coroutine_threadsafe`. Never drive an engine from its own loop thread — the
guard raises instead of deadlocking.

**Storage crosses a process boundary.** The gateway serves bearer tokens and an
unencrypted consent form, so remote access needs a TLS-terminating reverse proxy
in front (`RAG_STORE_AUTH_MODE=oauth` plus an explicit public-bind opt-in). The
workbench reads
`RAG_STORE_PUBLIC_URL` (or host/port), `RAG_STORE_AUTH_MODE`,
`RAG_STORE_DEV_TOKEN` and `RAG_STORE_MAX_INLINE_KB` from its own `.env`; those
values must match the gateway's (the names are the gateway's own).

**The gateway no longer shares the workbench's database.** Its audit log and
OAuth store live beside each other inside the gateway's own
`RAG_STORE_AUDIT_DATABASE` directory (`audit.sqlite3` and `oauth.sqlite3`), and
this repository's `data/usage.sqlite3` is the workbench's own ledger.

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
MinIO), gateway connection (`RAG_STORE_STORAGE_MODE`, `RAG_STORE_PUBLIC_URL`,
`RAG_STORE_GATEWAY_HOST`/`RAG_STORE_GATEWAY_PORT`, `RAG_STORE_AUTH_MODE`,
`RAG_STORE_DEV_TOKEN`, `RAG_STORE_MAX_INLINE_KB`), LightRAG (`LIGHTRAG_VECTOR_STORAGE`,
`LIGHTRAG_WORKSPACE`, `LIGHTRAG_CHUNK_TOKEN_SIZE`, `MINIO_BUCKET_LIGHTRAG`,
`DEFAULT_ENGINE`).

The gateway's own settings (`MCP_PUBLIC_URL`, `MCP_DEV_SCOPES`,
`MCP_ADMIN_PASSWORD`, `MCP_AUDIT_DATABASE`, storage endpoints) belong to its
repository's `.env`.

`MODELS` lists what the picker offers; the configured `CHAT_MODEL` /
`EMBEDDING_MODEL` are always added back to it, because a default missing from
`MODELS` would make the selectors reject the model the app itself uses.

## Code style

- Python 3.12, type annotations, dataclasses for state.
- English for code comments, log messages and commit messages. User-facing
  strings in the WebUI/API may be Chinese; `README.md` and `README.en.md` are
  both maintained.
- `from simplerag...`-style absolute imports; never `agent_test.rag.*`.
- Use `logging`, not `print`.
- Async in the FastAPI layer; blocking storage calls go through
  `asyncio.to_thread` or the engine's own loop.

## Testing

- Tests live under `tests/`, mirroring the module under test. Add a regression
  pin for every bug fix; extend an existing test before adding a new one.
- Prefer contract tests with fakes over live services. The LightRAG suite stubs
  LightRAG, and the gateway-client tests stub the MCP session, so no Milvus or
  MinIO is needed. The gateway's own suites live in the `rag-store` repository.
- A change to a storage client, the model bridge or the gateway is verified live
  once by hand; the suite pins the contract, not the provider.
- Every test must assert an observable outcome and must be able to fail.

## Git

- Commit messages in English, conventional prefix (`feat:`, `fix:`, `refactor:`,
  `docs:`, `test:`, `chore:`).
- `.env` and everything it holds are **never** committed. `data/`, `logs/`,
  `*.sqlite3`, `*.log`, `.venv/` and `LightRAG/` are git-ignored.
- Push only when asked.
