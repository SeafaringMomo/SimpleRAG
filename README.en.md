# SimpleRAG — Model & RAG Workbench

A single-user FastAPI web prototype: OpenAI-compatible model health checks and chat, BGE embeddings, MinerU/MarkItDown document parsing and batch conversion, **LightRAG graph-augmented retrieval**, Milvus vector search, MinIO object storage, and a SQLite token usage ledger. Storage IO goes through the separate `rag-store` storage gateway; this repository keeps only the client side.

> Current testing-stage version: `v0.1.0`. Chinese documentation: [README.md](README.md).

## Features

| Page | Description |
| --- | --- |
| Overview | Pick and save the default chat / embedding models; health of models and Milvus / MinIO / MinerU; usage stats; a side-by-side map of what each engine stores where |
| Knowledge Base | Upload → store original → split → embed → write to Milvus with visible stages; search, filter by status/engine, sort, paginate and bulk-delete the list; re-index a document |
| Knowledge Graph | Browse the entity/relation graph LightRAG extracted: entities ranked by degree, fuzzy search, click to expand a subgraph; a canvas force layout with zoom, drag, and entity/relation properties |
| Conversion | MinerU batch conversion into a unified JSON (`schema: rag.document`) plus Markdown; afterwards choose "continue to chunk & index" or "download ZIP" |
| Chat | Markdown rendering, multi-turn conversations (sessions stored in the browser), collapsible sources and entities, stop and retry; switch between the `native` (vector search) and `lightrag` (LightRAG graph-augmented) engines — LightRAG answers cite their sources too |
| Token Usage | Per-model call counts and tokens with a share bar chart, task mix, and a filterable recent-call table |
| Storage Settings | Edit the MinIO / Milvus host and port at runtime, jump to each console, and see both engines' buckets |

## Topology: every external component is remote

**Only the workbench and the MCP gateway run on this machine.** Everything below is deployed on a remote host and reached through the address in `.env`; this repository contains no installer or compose file for any of them.

| Component | Purpose | Default port | Settings |
| --- | --- | --- | --- |
| Model gateway (OpenAI-compatible) | chat / embedding | provider-dependent | `AI_BASE_URL`, `AI_API_KEY`, `CHAT_MODEL`, `EMBEDDING_MODEL` |
| MinerU | document parsing | 30080 | `MINERU_URL` |
| Milvus | vector storage | 19530 (gRPC) | `MILVUS_URI` |
| MinIO | object storage | 9000 (S3 API) | `MINIO_ENDPOINT` |
| Neo4j | LightRAG graph storage (optional) | 7687 (bolt) | `NEO4J_URI` |

Address forms: `MILVUS_URI=http://10.63.59.6:19530`, `MINIO_ENDPOINT=10.63.59.6:9000`, `NEO4J_URI=bolt://10.63.59.6:7687`, `MINERU_URL=http://<host>:30080`. When one is unreachable its features fail without taking the others down, and the Overview page reports each one separately.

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
cp .env.example .env      # then fill in AI_API_KEY and the remote service endpoints
```

`.env.example` mirrors `.env` section for section — model services / Milvus·MinIO / MinerU / Neo4j / LightRAG / MCP gateway / local runtime — and every password or key in it is blank or a placeholder. `.env` holds secrets — **never commit it to any repository or send it to any external service**. Only `.env.example` belongs in git.

## Running

Requires Python 3.12 and [uv](https://docs.astral.sh/uv/):

```bash
uv sync                      # creates .venv and installs from pyproject.toml
uv run python app.py         # or: uv run simplerag
```

Storage IO goes through the storage gateway by default, so **start the gateway first**
(it lives in the separate `rag-store` repository):

```bash
cd ../rag_mcp && docker run --rm -p 127.0.0.1:8765:8765 rag-store
# or from source: .venv/bin/python -m rag_store.gateway.main
```

The gateway serves REST (`/v1`) by default. This repository's client still uses
its MCP mounts, so start it with `RAG_STORE_MCP_ENABLED=true`.

To talk to Milvus / MinIO directly instead, set `RAG_STORE_STORAGE_MODE=direct` in
`.env`; the gateway is then not needed.

Open `http://127.0.0.1:8000` (host and port come from `HOST` / `PORT` in `.env`); the API docs are at `/docs`.

Nothing depends on the current working directory: `web/`, `data/`, `logs/` and `.env` are resolved from the package location by `simplerag/paths.py`, so the app behaves the same when launched from anywhere or after the project directory is moved.

### Chunk only: inspect the slices before indexing

An upload can run in **chunk-only** mode (`mode=chunk` on `POST /api/documents`).
The document is parsed and split, but no vector is generated and no graph is
written. The row shows as "chunked" and offers three actions:

| Action | Endpoint | Result |
|---|---|---|
| Preview slices | `GET /api/documents/{id}/chunkset` | Per-slice text, page and heading, right in the page |
| Download slices | `GET /api/documents/{id}/chunkset/download` | ZIP: `chunks.md` (readable), `chunks.jsonl` (structured), `text.txt`, `manifest.json` |
| Write to the vector store | `POST /api/documents/{id}/materialize` | Indexes the stored slices without re-parsing the original |

Every slice in `chunks.md` is preceded by one HTML comment carrying its index,
page and heading (`<!-- chunk index=3 page=12 section="3.2 ..." -->`): the body
stays readable and the comment is the machine contract (`chunking.parse_markdown`
recovers the slices losslessly). Splitting uses the chosen engine's own chunker —
characters for the native engine, tokens for LightRAG — so the download is the
same document that would be indexed.

`materialize`'s `mode` only matters for LightRAG: `vectors` writes chunks and
vectors only (fast, the same retrievable-slice result the native engine gives),
`graph` also extracts entities and relations (at least one LLM call per chunk).
A native document has only the vector path.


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
  services/            embedding, documents, conversions, chat, engines (engine storage map), lightrag_bridge / lightrag_engine / lightrag_ingest
  clients/             outbound adapters: MCP gateway client + direct SDK fallback
  api/                 app.py + routes/ split by domain
web/                   frontend: native ES modules with no build step
  app.js               shell: tabs, theme, refresh, module registry
  core.js              shared helpers: fetch, escaping, badges, dialogs, toasts
  documents.js         knowledge base: upload, ingest progress, filtering
  graph.js             knowledge graph: canvas force layout
  conversions.js       MinerU conversions
  chat.js              chat: Markdown, multi-turn sessions, sources
  usage.js             token usage
  storage.js           storage settings
scripts/               operational notebooks
tests/
LightRAG/              upstream LightRAG source (editable install; not part of this repo's code)
```

## Retrieval engines: native / LightRAG

A document is indexed by exactly one engine, and that choice decides **both the
chunker and all three storage locations**:

| engine | chunking | MinIO | Milvus | graph |
| --- | --- | --- | --- | --- |
| `native` (default) | workbench character chunker (`CHUNK_SIZE` / `CHUNK_OVERLAP`) | `MINIO_BUCKET` | `MILVUS_COLLECTION` | none |
| `lightrag` | LightRAG token chunker (`LIGHTRAG_CHUNK_TOKEN_SIZE` / `LIGHTRAG_CHUNK_OVERLAP_SIZE`) | `MINIO_BUCKET_LIGHTRAG` | `<workspace>_chunks_<model>_<dim>d` and two more | Neo4j node label `<workspace>` |

```bash
# choose the engine on upload
curl -X POST localhost:8000/api/documents \
  -F file=@a.pdf -F engine=lightrag -F chunk_size=900 -F chunk_overlap=120
# choose it when indexing a conversion
curl -X POST localhost:8000/api/conversions/<id>/index \
  -H 'content-type: application/json' -d '{"chunk_size":900,"chunk_overlap":120,"engine":"lightrag"}'
# query (LightRAG accepts multi-turn context and returns answer / sources / entities)
curl -X POST localhost:8000/api/chat -H 'content-type: application/json' \
  -d '{"message":"...","engine":"lightrag","lightrag_mode":"mix",
       "conversation_history":[{"role":"user","content":"previous question"},
                               {"role":"assistant","content":"previous answer"}]}'
# where each engine stores its data
curl localhost:8000/api/engines
# knowledge graph built by the LightRAG engine
curl -X POST 'localhost:8000/api/graph/labels/popular?limit=20'
curl -X POST 'localhost:8000/api/graph/subgraph?label=*&max_depth=2&max_nodes=200'
```

`chunk_size` / `chunk_overlap` are **characters** and apply only to the native
split; LightRAG chunks by token and has its own two keys, so neither value is
mistaken for the other. The upload page, conversion-index page and chat page all
expose the engine choice.

The documents table records `engine` and `bucket`: reindex reruns the original
engine, delete cleans up the original engine (Milvus chunks for native,
`adelete_by_doc_id` for LightRAG's chunks and graph contributions), and the
original is removed from its own bucket. The same file uploaded under the two
engines is not a duplicate — each gets its own index.

Both engines call the same `model_registry`, so model selection and token
accounting are shared. LightRAG names its collections
`<workspace>_<namespace>_<model>_<dim>d`, which never equals the workbench's own
collection.

`lightrag` is an optional extra: without it the native engine works as before
and selecting `lightrag` fails with an explicit message. Install with:

```bash
uv pip install 'lightrag-hku>=1.5.9,<2'   # or uv sync --extra lightrag
```

Settings (`.env`):

| Variable | Meaning |
| --- | --- |
| `DEFAULT_ENGINE` | Engine used when a request names none; `native` (default) or `lightrag` |
| `MINIO_BUCKET` | Native engine's originals bucket |
| `MINIO_BUCKET_LIGHTRAG` | LightRAG engine's originals bucket; empty means `<MINIO_BUCKET>-lightrag` |
| `LIGHTRAG_VECTOR_STORAGE` | Empty uses LightRAG's default (nano-vectordb under `data/lightrag`); set `MilvusVectorDBStorage` to reuse the existing Milvus |
| `LIGHTRAG_GRAPH_STORAGE` | Empty uses NetworkX (files under `data/lightrag`); set `Neo4JStorage` to write the knowledge graph into Neo4j |
| `LIGHTRAG_WORKSPACE` | Data isolation namespace, also the prefix of LightRAG's Milvus collections and Neo4j labels |
| `LIGHTRAG_CHUNK_TOKEN_SIZE` / `LIGHTRAG_CHUNK_OVERLAP_SIZE` | LightRAG's token chunker limits |
| `LIGHTRAG_AUTO_INDEX` | Legacy switch; only supplies the default engine when `DEFAULT_ENGINE` is unset |

LightRAG reads a second set of keys itself (`config.py` does not), and their names
differ from this project's: `NEO4J_USERNAME` (not `NEO4J_USER`), `MILVUS_DB_NAME`
(not `MILVUS_DATABASE`), `MAX_ASYNC_LLM` (LLM concurrency), and
`EMBEDDING_FUNC_MAX_ASYNC` (embedding concurrency); see `.env.example`.

Neo4j needs its driver installed: `uv pip install 'neo4j>=5,<7'`.

**Ingest flow**: the original is written to the chosen engine's bucket, then the
file is parsed once to plain text. The native engine runs
"character chunk → embed → Milvus"; the LightRAG engine hands the text to
LightRAG's token chunker, which extracts entities and relations into its own
Milvus collections and Neo4j. The file is not parsed twice. A LightRAG failure
marks the document `error` (the original is kept, so it can be rebuilt) instead
of leaving a half-written index.

Note that LightRAG indexing costs far more than the native path: every chunk makes one or more LLM extraction calls, so it suits documents that benefit from graph retrieval rather than bulk loading.

## WebUI

The frontend is dependency-free native ES modules with no build step; `/web`
serves the sources directly. Pages:

| Page | Module | Highlights |
| --- | --- | --- |
| Overview | `app.js` shell | model selection, service health, a side-by-side map of both engines' storage, LightRAG runtime status |
| Knowledge Base | `documents.js` | drag-and-drop upload, per-engine chunk units, ingest step log, search/filter/sort/paginate, bulk delete, re-index |
| Knowledge Graph | `graph.js` | entities by degree, fuzzy search, click to expand a subgraph; canvas force layout with zoom, drag and properties |
| Conversion | `conversions.js` | MinerU batch conversion, stage progress, preview, continue-to-index, ZIP download |
| Chat | `chat.js` | Markdown rendering, multi-turn sessions in `localStorage`, collapsible sources and entities, stop/retry |
| Token Usage | `usage.js` | per-model stats with share bars, task mix, filterable recent calls |
| Storage Settings | `storage.js` | MinIO / Milvus endpoints, connection probe, both engines' buckets |

Modules share `core.js` (fetch, escaping, badges, dialogs, toasts) and the design
tokens in `style.css`; dark mode only redefines the token block, switched through
`<html data-theme>` and remembered in the browser.

**Adding a page**: add a `<section id="<view>" class="view">` with a mount
container to `index.html`, register the `view → file` pair in `app.js`, and call
`window.Workbench.register('<view>', { init })` from the module.
`tests/test_web_ui.py` checks that every module's imports resolve, every
stylesheet exists, and every view has a registering module.

**The graph comes from the LightRAG engine**: the native engine only writes chunk
vectors, so the Knowledge Graph page reflects documents indexed with `lightrag`.

## MCP storage service (separate repository)

Milvus and MinIO are served by the **separate `rag-store` repository**, a storage gateway whose primary interface is REST (`/v1`) with MCP mounts for MCP-native clients. The workbench calls it over HTTP: it holds no MinIO credentials and never imports the gateway package.

Start order (the gateway must come first):

```bash
# 1. gateway, from the rag-store repository (MCP mounts must be enabled)
cd ../rag_mcp && RAG_STORE_MCP_ENABLED=true .venv/bin/python -m rag_store.gateway.main

# 2. the workbench
.venv/bin/python app.py
```

The gateway listens on `127.0.0.1:8765` by default, mounting `/mcp/vector` and `/mcp/object`, plus `/healthz`, `/metrics` and a `/v1` REST surface for stacks that do not speak MCP.

The workbench reads only the connection values from its own `.env` (`RAG_STORE_PUBLIC_URL` or `RAG_STORE_GATEWAY_HOST`/`RAG_STORE_GATEWAY_PORT`, `RAG_STORE_AUTH_MODE`, `RAG_STORE_DEV_TOKEN`, `RAG_STORE_MAX_INLINE_KB`), and **those must match the gateway's `.env`**. `RAG_STORE_STORAGE_MODE=gateway` (the default) routes storage through the gateway; `direct` falls back to the Milvus / MinIO SDKs.

The application side lives in `simplerag/clients/`: `gateway.py` owns sessions, auth and error classification; `vector_store.py` / `object_store.py` expose the same verbs the direct path did. Vectors travel as base64 float32, and objects above the inline limit switch to a presigned upload/download automatically.

The tool list, `/v1` routes, auth flow and error semantics live in that repository's `README.md` and `INTERFACE.md`.

## Development notes

Imports use package-absolute paths (`from simplerag.config import settings`) — no relative imports, no `sys.path` tricks, no symlink shims. The workbench does not import `rag_store`; it reaches storage through the gateway's HTTP interface.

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
