# SimpleRAG — 模型与 RAG 工作台

面向单用户的 FastAPI Web 原型：OpenAI 兼容模型连通检查与聊天、BGE 向量调用、MinerU/MarkItDown 文档解析与批量转换、**LightRAG 图谱增强检索**、Milvus 向量检索、MinIO 原件存储、SQLite Token 用量账本。

> 当前为测试阶段版本：`v0.1.0`。English documentation: [README.en.md](README.en.md)

## 功能概览

| 页面 | 说明 |
| --- | --- |
| 总览 | 选择并保存默认 chat / embedding 模型；模型与 Milvus / MinIO / MinerU 连通状态；用量统计；两个引擎的切分方式与存储位置对照 |
| 知识库 | 上传文档 → 保存原件 → 切分 → embedding → 写 Milvus，处理步骤可见；列表支持搜索、按状态/引擎筛选、排序、分页与多选删除；可重建索引 |
| 知识图谱 | 浏览 LightRAG 从文档中抽取的实体关系图：按连接度列出实体、模糊搜索、点选实体展开子图；Canvas 力导向布局，支持缩放、拖拽、查看实体属性与关系 |
| 文档转换 | MinerU 批量转换，产出统一 JSON（`schema: rag.document`）+ Markdown；转换后可「继续切分入库」或「下载 ZIP」 |
| 问答 | Markdown 渲染、多轮对话（会话保存在浏览器本地）、来源与实体可折叠查看、可停止与重试；可在 `native`（原生向量检索）与 `lightrag`（LightRAG 图谱增强检索）两个引擎间切换，LightRAG 也会返回引用来源 |
| Token 用量 | 按模型统计调用次数与 Token（含占比条形图）、任务构成、最近调用明细与筛选 |
| 存储设置 | 在线修改 MinIO / Milvus 的 IP 与端口，一键跳转各自管理界面；同时展示两个引擎各自的 bucket |

## 服务拓扑：外部组件均为远程服务

**本机只运行工作台与 MCP 网关**，下列组件全部部署在远程主机，通过 `.env` 中的地址访问，本仓库不包含它们的安装或编排文件：

| 组件 | 用途 | 默认端口 | 配置项 |
| --- | --- | --- | --- |
| 大模型网关（OpenAI 兼容） | chat / embedding | 由服务商决定 | `AI_BASE_URL`、`AI_API_KEY`、`CHAT_MODEL`、`EMBEDDING_MODEL` |
| MinerU | 文档解析 | 30080 | `MINERU_URL` |
| Milvus | 向量存储 | 19530（gRPC） | `MILVUS_URI` |
| MinIO | 原件存储 | 9000（S3 API） | `MINIO_ENDPOINT` |
| Neo4j | LightRAG 图存储（可选） | 7687（bolt） | `NEO4J_URI` |

地址格式示例：`MILVUS_URI=http://10.63.59.6:19530`、`MINIO_ENDPOINT=10.63.59.6:9000`、`NEO4J_URI=bolt://10.63.59.6:7687`、`MINERU_URL=http://<host>:30080`。任一服务不可达时，相关功能报错但不影响其他功能；「总览」页的连通状态会逐个标出。

## 存储设置与自动建库

「存储设置」页可修改 Milvus（gRPC，默认 19530）与 MinIO（S3 API，默认 9000）的地址和端口，保存后立即生效并写入本地 SQLite（`app_settings` 表），**不会改写 `.env`**；点「恢复 .env 默认」可清除覆盖值。页面同时提供跳转按钮：

- Milvus 管理界面：`http://<host>:9091`
- MinIO 管理界面：`http://<host>:9001`

容错行为：

- `MINIO_BUCKET` 指向的 bucket 不存在时自动创建；
- `MILVUS_DATABASE` 指向的数据库不存在时自动创建（Milvus 数据库名仅允许字母、数字、下划线，非法字符会被替换为 `_` 并记录告警）；
- collection 不存在时按实际 embedding 维度创建 schema、AUTOINDEX 索引并加载；
- 地址不可达时「测试连接」在数秒内返回错误，不会长时间挂起。

## 配置

```bash
cp .env.example .env      # 然后填写 AI_API_KEY 与各远程服务地址
```

`.env.example` 与 `.env` 结构一一对应，按「模型服务 / Milvus·MinIO / MinerU / Neo4j / LightRAG / MCP 网关 / 本机运行」分段；模板中所有密码与密钥均为空或占位值。`.env` 含密钥，**不要提交到任何仓库或外部服务**；仓库只保留 `.env.example`。

## 启动

需要 Python 3.12 与 [uv](https://docs.astral.sh/uv/)：

```bash
uv sync                      # 按 pyproject.toml 建 .venv 并装依赖
uv run python app.py         # 或 uv run simplerag
```

打开 `http://127.0.0.1:8000`（地址与端口由 `.env` 的 `HOST` / `PORT` 决定），API 文档在 `/docs`。

工作目录无关：`web/`、`data/`、`logs/` 与 `.env` 都由 `simplerag/paths.py` 按包位置定位，从任意目录启动、或把整个项目目录搬走后都指向同一处。

### 可迁移的虚拟环境

uv 默认的 `.venv` 内含绝对路径，整包拷贝后会失效。需要连 venv 一起迁移时，用可重定位模式重建：

```bash
uv venv --relocatable --python 3.12
uv sync
```

之后整个目录可以直接 tar/rsync 到别处继续用。注意 `bin/python` 仍指向系统解释器（需目标机有 Python 3.12）；换机器或换架构时重建更稳妥。

## 目录结构

```
app.py                 薄启动器，re-export app，保留 `uvicorn app:app`
simplerag/             应用包
  config.py            环境配置
  paths.py             项目根 / web / data / logs 定位
  logging_config.py    日志
  core/                usage_store（SQLite 账本）、model_registry、settings_store、object_store
  parsing/             document_parser（统一文档 schema）、mineru_client
  services/            embedding、documents、conversions、chat、engines（引擎存储映射）、lightrag_bridge / lightrag_engine / lightrag_ingest
  clients/             出站适配层（后续切到 MCP gateway）
  api/                 app.py + routes/ 按域拆分
rag_mcp/               MCP 层（独立包）
  sdk/                 auth / audit / validation / metrics
  vector/              Milvus MCP 服务
  object/              MinIO MCP 服务
  gateway/             API Gateway / MCP Router（OAuth 2.1）
web/                   前端静态文件：无构建步骤的原生 ES 模块
  app.js               壳层：标签页、主题、刷新、模块注册
  core.js              共享工具：请求、转义、状态徽章、弹窗、提示
  documents.js         知识库：上传、处理进度、筛选分页
  graph.js             知识图谱：Canvas 力导向图
  conversions.js       文档转换（MinerU）
  chat.js              问答：Markdown、多轮会话、来源
  usage.js             Token 用量
  storage.js           存储设置
scripts/               运维 notebook
tests/
LightRAG/              上游 LightRAG 源码（可编辑安装；不属于本仓库代码）
```

## 检索引擎：原生 / LightRAG

一份文档只由一个引擎索引，**切分方式和三处存储位置都由这个选择决定**：

| engine | 切分 | MinIO | Milvus | 图 |
| --- | --- | --- | --- | --- |
| `native`（默认） | 工作台字符切分（`CHUNK_SIZE` / `CHUNK_OVERLAP`） | `MINIO_BUCKET` | `MILVUS_COLLECTION` | 无 |
| `lightrag` | LightRAG token 切分（`LIGHTRAG_CHUNK_TOKEN_SIZE` / `LIGHTRAG_CHUNK_OVERLAP_SIZE`） | `MINIO_BUCKET_LIGHTRAG` | `<workspace>_chunks_<model>_<dim>d` 等三个 collection | Neo4j 节点标签 `<workspace>` |

```bash
# 上传时选择引擎
curl -X POST localhost:8000/api/documents \
  -F file=@a.pdf -F engine=lightrag -F chunk_size=900 -F chunk_overlap=120
# 转换结果入库时选择引擎
curl -X POST localhost:8000/api/conversions/<id>/index \
  -H 'content-type: application/json' -d '{"chunk_size":900,"chunk_overlap":120,"engine":"lightrag"}'
# 查询（LightRAG 支持多轮上下文，返回 answer / sources / entities）
curl -X POST localhost:8000/api/chat -H 'content-type: application/json' \
  -d '{"message":"...","engine":"lightrag","lightrag_mode":"mix",
       "conversation_history":[{"role":"user","content":"上一轮问题"},
                               {"role":"assistant","content":"上一轮回答"}]}'
# 两个引擎的存储位置
curl localhost:8000/api/engines
# 知识图谱（LightRAG 引擎的实体关系）
curl -X POST 'localhost:8000/api/graph/labels/popular?limit=20'
curl -X POST 'localhost:8000/api/graph/subgraph?label=*&max_depth=2&max_nodes=200'
```

`chunk_size` / `chunk_overlap` 是**字符**数，只对原生切分生效；LightRAG 的切分按 token 计，
所以它有自己的两个键，两者不会互相误用。WebUI 上传页、转换入库页和问答页都有引擎选择。

文档表记录 `engine` 与 `bucket`：重建按原引擎重跑，删除按原引擎清理（原生删 Milvus 分片，
LightRAG 走 `adelete_by_doc_id` 删分片与图谱贡献），原件从各自的 bucket 删除。同一文件用不同
引擎上传不算重复，会各自建索引。

LLM 与 embedding 都走工作台的 `model_registry`，因此模型选择与 Token 记账对两套引擎统一。
LightRAG 的 collection 名为 `<workspace>_<namespace>_<model>_<dim>d`，永远不等于工作台自己的
collection。

`lightrag` 是可选依赖：未安装时原生引擎照常工作，选择 `lightrag` 会直接报错说明。安装：

```bash
uv pip install 'lightrag-hku>=1.5.9,<2'   # 或 uv sync --extra lightrag
```

配置项（`.env`）：

| 变量 | 说明 |
| --- | --- |
| `DEFAULT_ENGINE` | 请求未指定引擎时用哪个；`native`（默认）/ `lightrag` |
| `MINIO_BUCKET` | 原生引擎原件桶 |
| `MINIO_BUCKET_LIGHTRAG` | LightRAG 引擎原件桶；留空为 `<MINIO_BUCKET>-lightrag` |
| `LIGHTRAG_VECTOR_STORAGE` | 留空用 LightRAG 默认（nano-vectordb，文件在 `data/lightrag`）；设为 `MilvusVectorDBStorage` 复用现有 Milvus |
| `LIGHTRAG_GRAPH_STORAGE` | 留空用 NetworkX（文件在 `data/lightrag`）；设为 `Neo4JStorage` 把知识图谱写进 Neo4j |
| `LIGHTRAG_WORKSPACE` | 数据隔离命名空间，同时是 Milvus collection 与 Neo4j 标签的前缀 |
| `LIGHTRAG_CHUNK_TOKEN_SIZE` / `LIGHTRAG_CHUNK_OVERLAP_SIZE` | LightRAG 的 token 切分参数 |
| `LIGHTRAG_AUTO_INDEX` | 旧开关；仅在 `DEFAULT_ENGINE` 未设置时作为默认引擎的依据 |

LightRAG 自己读取的键（`config.py` 不读）另有一组，键名与本项目不同：
`NEO4J_USERNAME`（不是 `NEO4J_USER`）、`MILVUS_DB_NAME`（不是 `MILVUS_DATABASE`）、
`MAX_ASYNC_LLM`（LLM 并发）、`EMBEDDING_FUNC_MAX_ASYNC`（embedding 并发）。
完整清单见 `.env.example` 的 LightRAG 段。

使用 Neo4j 时需安装驱动：`uv pip install 'neo4j>=5,<7'`。

**接入流程**：上传后先把原件写进所选引擎的 bucket，再解析一次、取出纯文本。原生引擎走
「字符切分 → embedding → Milvus」，LightRAG 引擎把文本交给 LightRAG 自己的 token 切分器，
由它抽取实体/关系并写入自己的 Milvus collection 与 Neo4j。文件只解析一次。LightRAG 失败会
把文档标为 `error`（原件已保存，可重建），不会留下半套索引。

注意 LightRAG 入库成本远高于原生路径：每个 chunk 都要调用 LLM 做抽取，适合对图谱检索有收益的文档，不适合批量灌数据。

## WebUI

前端是零依赖的原生 ES 模块，没有构建步骤，`/web` 直接托管源码。页面分工：

| 页面 | 模块 | 关键交互 |
| --- | --- | --- |
| 总览 | `app.js` 壳层 | 模型选择、服务连通状态、两个引擎的存储对照、LightRAG 运行状态 |
| 知识库 | `documents.js` | 拖拽上传、按引擎切换切分单位、处理步骤日志、搜索/筛选/排序/分页、多选删除、重建索引 |
| 知识图谱 | `graph.js` | 实体按连接度排序、模糊搜索、点选展开子图；Canvas 力导向布局，缩放/拖拽/查看属性 |
| 文档转换 | `conversions.js` | MinerU 批量转换、阶段进度、预览、继续入库、ZIP 下载 |
| 问答 | `chat.js` | Markdown 渲染、多轮会话（`localStorage`）、来源与实体折叠、停止/重试 |
| Token 用量 | `usage.js` | 按模型统计与占比条形图、任务构成、最近调用筛选 |
| 存储设置 | `storage.js` | MinIO / Milvus 地址、连接检测、两个引擎的 bucket |

模块共享 `core.js`（请求、转义、徽章、弹窗、提示）和 `style.css` 中的设计令牌；深色主题只需改写令牌块，页面通过 `<html data-theme>` 切换，偏好保存在浏览器本地。

**新增页面**：在 `index.html` 加一个 `<section id="<view>" class="view">` 和一个挂载容器，在 `app.js` 的模块列表里登记（`view → 文件名`），模块内调用 `window.Workbench.register('<view>', { init })` 即可。`tests/test_web_ui.py` 会校验每个模块的 import 可解析、样式表存在、每个视图都有模块注册。

**图谱数据来自 LightRAG 引擎**：原生引擎只写 chunk 向量，不产生实体关系图，所以知识图谱页只反映 `lightrag` 引擎入库的文档。

## MCP 层（P2 已完成）

`rag_mcp` 是独立于应用包的一层，把 Milvus 与 MinIO 的能力封装成 MCP 工具。应用通过 gateway 走 HTTP 调用，存储的读写不再直连 SDK。

启动与切换：

```bash
mcp-gateway                       # 或 .venv/bin/python -m rag_mcp.gateway.main
MCP_STORAGE_MODE=gateway          # 应用经 MCP 服务读写存储（默认）
MCP_STORAGE_MODE=direct           # 回退到直连 Milvus / MinIO SDK
```

网关默认 `127.0.0.1:8765`，挂载 `/mcp/vector` 与 `/mcp/object`，另有 `/healthz` 与 `/metrics`。

**给外部团队接入**：同一进程还提供 `/v1` REST/JSON 接口（`GET /v1/openapi.json` 是机器可读描述），不需要 MCP SDK。接口契约、鉴权流程与错误语义见 [`rag_mcp/INTERFACE.md`](rag_mcp/INTERFACE.md)。

**独立部署**：`rag_mcp` 不 import `simplerag`，可单独打包成 wheel 装进任何 Python 3.12 环境：

```bash
scripts/build_rag_mcp_wheel.sh              # 输出 rag_mcp/dist/rag_mcp-0.1.0-py3-none-any.whl
pip install rag_mcp-0.1.0-py3-none-any.whl  # 只带 mcp / pymilvus / minio 等存储依赖
mcp-gateway                                 # 服务与网关一起启动
```

wheel 装进 site-packages 后，`.env` 与默认 `data/` 放在**启动目录**（或设 `RAG_MCP_HOME`、`RAG_MCP_ENV_FILE`），不要指望它出现在 site-packages 里。`MCP_AUTH_MODE=dev` 使用 `MCP_DEV_TOKEN`；`oauth` 走授权码 + PKCE，并在本地确认页输入 `MCP_ADMIN_PASSWORD`。网关只允许绑定回环地址——它承载 bearer token 和未加密的确认表单。

应用侧实现在 `simplerag/clients/`：`gateway.py` 负责会话、鉴权与错误分类，`vector_store.py` / `object_store.py` 提供与原有调用等价的动词。向量以 base64 float32 传输；对象超过内联上限时自动改为预签名直传/直取。

两条链路均已在真实服务上验证：

| 链路 | 覆盖 | 结果 |
| --- | --- | --- |
| 向量（Milvus） | ensure → upsert → search → describe → delete | 写入 2 条、检索命中、删除后行数归零 |
| 对象（MinIO） | 建桶 → 内联上传/下载 → stat → list → 删除 | 370 字节内联往返一致 |
| 对象（预签名） | 2 MB 大对象 PUT/GET | 通过预签名直传直取，内容逐字节一致 |
| direct 回退 | `MCP_STORAGE_MODE=direct` 的 Milvus / MinIO | 与 gateway 模式行为一致 |

```
rag_mcp/
  sdk/      共享 SDK：鉴权中间件、审计、Schema 校验、metrics
  vector/   Milvus 服务：9 个工具，检索出参为 chunk 列表
  object/   MinIO 服务：10 个工具，小对象内联、大对象预签名
  gateway/  API Gateway / MCP Router（P3）
```

**向量服务工具**：`health`、`collections_list`、`collection_describe`、`chunks_search`、`chunks_list`（读）；`collection_ensure`、`chunks_upsert`、`chunks_delete`、`chunks_backfill_meta`（写）。

`chunks_list` 按 `chunk_index` 返回一个文档已存的全部片段，用于重建索引时沿用原有的页码与章节。

检索出参（`chunks_search` 的 `structuredContent`）：

```json
{
  "chunks": [{
    "chunk_id": "doc1-0", "document_id": "doc1", "content": "……",
    "title": "White paper", "url": "minio://bucket/documents/doc1/a.pdf",
    "page": 12, "chunk_index": 0, "score": 0.87,
    "metadata": {"doc_name": "a.pdf", "section": "3.2",
                 "embedding_model": "bge-m3", "collection": "tmp_documents"}
  }],
  "total": 1,
  "query": {"collection": "tmp_documents", "top_k": 5, "filter": null}
}
```

`page`、`title` 在文档解析不到时降级为 `null` / 空串，不报错。

**分片溯源**：入库时每段都会带上自己所在页码和最近的上级标题（`page` / `metadata.section`），由 `simplerag/parsing/document_parser.py::chunk_provenance` 从统一文档的 `pages` 块序推得，不依赖切分器。`chunks_upsert` 接受逐段的 `pages` / `sections` 两个等长列表；文档级的 `page` / `section` 仅在逐段值缺省时作为兜底。重建索引按文本匹配沿用旧元数据，文本变了的片段留空而不是给一个过期的页码。

**对象服务工具**：`health`、`object_stat`、`object_get`、`object_list`、`presign_get`（读）；`bucket_ensure`、`object_put`、`object_remove`、`object_remove_prefix`、`presign_put`（写）。

### 数据通道

- **向量**：`f32_base64`，小端 float32。1024 维约 5.5KB/块，避免 JSON 十进制膨胀撞上请求体上限。
- **对象**：≤ `MCP_MAX_INLINE_KB` 走 base64 内联；原件与 ZIP 走预签名 URL，字节不经过 JSON-RPC。
- **鉴权**：每个工具声明 scope（`rag:read` / `rag:write`），`ScopeGuardMiddleware` 在 handler 之前拒绝越权调用。
- **可观测**：每次 `tools/call` 落到 `MCP_AUDIT_DATABASE`（不记录正文），并计入 `mcp_tool_calls_total` 等指标。

### 本地运行与测试

```bash
uv run python -m pytest tests -q     # 全部为进程内契约测试，不需要 Milvus / MinIO
```

`MCP_AUTH_MODE=dev` 时服务接受 `MCP_DEV_TOKEN`，可直接用 MCP Inspector 连接，无需 OAuth 往返。

## 开发说明

导入统一用包内绝对路径（如 `from simplerag.config import settings`、`from rag_mcp.sdk import auth`），不用相对导入，也不依赖 `sys.path` 或软链。

```bash
uv run python app.py            # 或
uv run uvicorn app:app
```

在自己写的脚本或测试里复用这些模块时，从仓库根目录运行即可；`uv run` 会把安装好的包放进 `sys.path`。

## 边界

- Token 以 API 返回的 usage 为准；没有 usage 时标记估算/缺失。
- PDF/图片走 MinerU，未配置或不可达时回退 MarkItDown（PDF 提取质量较弱）。
- RAG 会拒绝用与已有向量不匹配的 embedding 模型查询；换模型需重建索引。
- 转换任务在进程内线程池执行，重启时未完成的任务会被标记为失败/可重试。
- 请求日志只记录路径、状态码与耗时；不记录密钥、提示词正文或文档内容。
