# SimpleRAG — Model & RAG Workbench

A single-user FastAPI web prototype: OpenAI-compatible model health checks and chat, BGE embeddings, MinerU/MarkItDown document parsing and batch conversion, Milvus vector search, MinIO object storage, and a SQLite token usage ledger.

> Current testing-stage version: `v0.1.0`. Chinese documentation: [README.md](README.md).

## Features

| Page | Description |
| --- | --- |
| Overview | Pick and save the default chat / embedding models; health of models and Milvus / MinIO / MinerU; usage stats |
| Knowledge Base | Upload → store original → split → embed → write to Milvus, with six visible stages; re-index and delete documents |
| Conversion | MinerU batch conversion into a unified JSON (`schema: rag.document`) plus Markdown; afterwards choose "continue to chunk & index" or "download ZIP" |
| Chat | Optionally enable RAG retrieval; answers cite their sources |
| Token Usage | Per-model call counts and tokens, plus a recent-call table |
| Storage Settings | Edit the MinIO / Milvus host and port at runtime, and jump to each service's management console |

## Storage settings and auto-provisioning

The **Storage Settings** page lets you change the Milvus (gRPC, default `19530`) and MinIO (S3 API, default `9000`) host and port. Changes take effect immediately and are stored in the local SQLite database (`app_settings` table) — **`.env` is never rewritten**. "Restore .env defaults" clears the overrides. The page also provides direct links to:

- Milvus console: `http://<host>:9091`
- MinIO console: `http://<host>:9001`

Tolerance:

- The bucket named by `MINIO_BUCKET` is created when it does not exist.
- The Milvus database named by `MILVUS_DATABASE` is created when it does not exist. Milvus only allows letters, digits and underscores in database names; illegal characters are replaced with `_` and a warning is logged.
- A missing collection is created with the actual embedding dimension, an AUTOINDEX index, and is loaded.
- "Test connection" returns an error within seconds when a host is unreachable instead of hanging.

## Configuration

```bash
cp .env.example .env      # then fill in AI_API_KEY and the service endpoints
```

`.env` holds secrets — **never commit it to any repository or send it to any external service**. Only `.env.example` belongs in git.

## Running

Requires Python 3.12 and [uv](https://docs.astral.sh/uv/):

```bash
uv sync                      # creates .venv and installs from pyproject.toml
uv run python app.py         # or: uv run simplerag
```

Open `http://127.0.0.1:8000` (host and port come from `HOST` / `PORT` in `.env`); the API docs are at `/docs`.

Nothing depends on the current working directory: `web/`, `data/`, `logs/` and `.env` are resolved from the package location by `simplerag/paths.py`, so the app behaves the same when launched from anywhere or after the project directory is moved.

### A relocatable virtual environment

A plain uv `.venv` embeds absolute paths and breaks when the project is copied. To ship the environment with the code, rebuild it in relocatable mode:

```bash
uv venv --relocatable --python 3.12
uv sync
```

The directory can then be tarred or rsynced elsewhere and still work. `bin/python` still points at the system interpreter, so the target host needs Python 3.12; rebuilding is safer across machines or architectures.

## Layout

```
app.py                 thin launcher, re-exports app; keeps `uvicorn app:app` working
simplerag/             the application package
  config.py            environment settings
  paths.py             project root / web / data / logs anchors
  logging_config.py    logging
  core/                usage_store (SQLite ledger), model_registry, settings_store, object_store
  parsing/             document_parser (unified document schema), mineru_client
  services/            embedding (chunking/vectors), documents, conversions, chat
  clients/             outbound adapters (later switched to the MCP gateway)
  api/                 app.py + routes/ split by domain
rag_mcp/               MCP layer (separate package)
  sdk/                 auth / audit / validation / metrics
  vector/              Milvus MCP service
  object/              MinIO MCP service
  gateway/             API gateway / MCP router (OAuth 2.1)
web/                   frontend static files
scripts/               operational notebooks
tests/
```

## Development notes

Imports use package-absolute paths (`from simplerag.config import settings`, `from rag_mcp.sdk import auth`) — no relative imports, no `sys.path` tricks, no symlink shims.

```bash
uv run python app.py            # or
uv run uvicorn app:app
```

Scripts and tests can import the packages the same way when run through `uv run`, which puts the installed packages on `sys.path`.

## Limitations

- Token counts come from the API's `usage` field; calls without usage are marked estimated/missing.
- PDFs and images go through MinerU and fall back to MarkItDown when it is unconfigured or unreachable (weaker PDF extraction).
- RAG refuses to query with an embedding model that does not match the stored vectors; switching models requires re-indexing.
- Conversions run on an in-process thread pool; unfinished jobs are marked failed/retryable after a restart.
- Request logs record only path, status code and latency — never keys, prompt bodies or document content.
