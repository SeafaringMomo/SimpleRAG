# rag-mcp

Storage over MCP **and** plain REST/JSON: Milvus for chunk vectors, MinIO for
originals. One process ships both services, the gateway that fronts them, and a
`/v1` REST surface for stacks that do not speak MCP. Built to be installed by a
RAG application that knows nothing about SimpleRAG.

## Install

```bash
pip install rag_mcp-0.1.0-py3-none-any.whl
# or, from this directory:
pip install .
```

The wheel depends only on the storage and transport stack (`mcp`, `pymilvus`,
`minio`, `numpy`, `pydantic`, `prometheus-client`, `python-dotenv`, `uvicorn`).
It does **not** pull in a chat model client, a document parser or a PDF library.

## Run

```bash
mcp-gateway                       # console script
python -m rag_mcp.gateway.main    # equivalent
```

Configuration comes from the environment, or from a `.env` beside the installed
package (see `.env.example`).

```
BEFORE:  /opt/rag-mcp/.env      CANNOT be found
         /opt/rag-mcp/rag_mcp/...

AFTER:   /opt/rag-mcp/.env      found
         /opt/rag-mcp/rag_mcp/...
```

In a virtualenv the package lives under `site-packages`, so put the `.env` in
the working directory or export the variables. `RAG_MCP_ENV_FILE` overrides the
search.

## Endpoints

| Surface | Path | For |
| --- | --- | --- |
| MCP | `POST /mcp/vector`, `POST /mcp/object` | MCP clients (Claude Desktop, Inspector, an SDK) |
| REST | `/v1/...` | Anything with an HTTP client |
| Ops | `GET /healthz`, `GET /metrics` | Load balancer, Prometheus |
| Discovery | `GET /v1/openapi.json`, `/.well-known/oauth-protected-resource/mcp/vector` | Typed clients, OAuth |

`/v1` routes:

```
GET    /v1/health
GET    /v1/openapi.json
GET    /v1/vector/collections
POST   /v1/vector/collections
GET    /v1/vector/collections/{collection}
POST   /v1/vector/chunks/search
GET    /v1/vector/collections/{collection}/documents/{document_id}/chunks
PUT    /v1/vector/collections/{collection}/documents/{document_id}/chunks
DELETE /v1/vector/collections/{collection}/documents/{document_id}
GET    /v1/objects
PUT    /v1/objects/{key}
GET    /v1/objects/{key}
HEAD   /v1/objects/{key}
DELETE /v1/objects/{key}
```

Full request/response documentation: [`INTERFACE.md`](INTERFACE.md).

## Auth

`MCP_AUTH_MODE=dev` accepts `MCP_DEV_TOKEN` (loopback only, for integration).
`MCP_AUTH_MODE=oauth` runs an OAuth 2.1 authorization server with PKCE and a
local consent page; every request needs `Authorization: Bearer <token>` and the
token's scopes decide what it may do (`rag:read`, `rag:write`, `rag:admin`).

The gateway refuses a non-loopback bind: it serves bearer tokens and an
unencrypted consent form. Put a TLS-terminating reverse proxy in front for
remote access.

## Test

```bash
pytest tests
```
