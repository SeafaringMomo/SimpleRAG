# 与 rag-store 网关的交互：协议、鉴权、过滤、管理与日志

本文说明工作台（rag-workbench）如何与存储网关（rag-store）交互，以及网关侧的
鉴权、数据校验、数据管理和可观测性现状。网关是独立仓库的服务，本文只描述**调用方
视角**与**已实机验证的网关行为**，不修改网关代码。

> 版本基线：rag-store 提交 `174c99a`（对象面与 `/v1` 错误体统一）与 `5350537`
> （写操作不再自动建 bucket）。工作台提交 `0a8daba`（按回复纠错）。
> 对网关问题的记录见 rag-store 仓库的 `WORKBENCH-INTEGRATION-FINDINGS.md`。

---

## 1. 边界图

```
┌──────────────────────────── rag-workbench ────────────────────────────┐
│                                                                       │
│  api/routes/* ── services/* ──┬── clients/object_store.py ──┐         │
│                               ├── clients/vector_store.py ──┤         │
│                               │                            ▼         │
│                               │                    clients/gateway.py │
│                               │                  （MCP 客户端，长会话）│
│                               │                            │         │
│                               │                    HTTP + Bearer      │
│                               │                            ▼         │
│                               │        ┌────────── rag-store ────────┐ │
│                               │        │ /mcp/object  /mcp/vector    │ │
│                               │        │ /v1 (REST，工作台未使用)     │ │
│                               │        │ /healthz  /metrics          │ │
│                               │        └──────┬───────────┬──────────┘ │
│                               │               ▼           ▼          │
│                               │            MinIO       Milvus        │
│                               │                                      │
│                               └── services/lightrag_engine.py        │
│                                       └── 直连 MILVUS_URI ──▶ Milvus │
│                                       └── 直连 NEO4J_URI  ──▶ Neo4j  │
└───────────────────────────────────────────────────────────────────────┘
```

两条**必须分清**的事实：

1. 工作台对网关只使用 **MCP**（`/mcp/vector`、`/mcp/object`），从未调用 `/v1`。
   `rag_workbench/` 里唯一出现 `/v1` 的地方是 `clients/gateway.py` 的模块注释
   （“…REST at `/v1`, which this module does not use yet”），没有任何请求代码。
2. LightRAG 的向量与图谱**不经网关**：它用自己的 `MilvusVectorDBStorage` /
   `Neo4JStorage` 直连 `MILVUS_URI` / `NEO4J_URI`（`LightRAG/lightrag/kg/`）。
   网关的 `/v1/graph/*` 与 `/mcp/graph` 是给其它调用方准备的，工作台不用。

因此“workbench 通过网关访问存储”只覆盖对象存储与**原生**向量的数据面；图谱与
LightRAG 的三组向量不在此列。

还有一处容易被“网关模式”这个名字掩盖：原生路径的 **Milvus DDL 是直连的**。
`documents.ingest_document`（`services/documents.py:489`）与
`materialize`（`:349`）无论 `RAG_STORE_STORAGE_MODE` 是什么，都会先
`settings_store.milvus_client()` 直连 Milvus 建表/加载，之后只有 `insert_chunks`
的数据写入按模式分流。结论：**`gateway` 模式下工作台仍然需要 `MILVUS_URI` 与
`MILVUS_TOKEN` 可达**，网关并没有隔离掉 Milvus 凭据。

MinIO 则相反：`gateway` 模式下工作台不创建任何 MinIO 客户端（`core/object_store.py`
的 `_direct_client()` 只在 `direct` 分支里被调用），因此常规读写确实不持有 MinIO
凭据；`direct` 模式才会懒加载 MinIO SDK。

---

## 2. 客户端结构

`rag_workbench/clients/gateway.py` 是唯一的传输层。

**前置条件**：网关必须以 `RAG_STORE_MCP_ENABLED=true` 启动，否则
`/mcp/vector`、`/mcp/object` 根本不存在（网关默认关闭：开启时要构造 vector /
object / graph 三个 MCP 服务并启动各自的 Streamable HTTP 会话管理器，而纯 REST
网关不需要这份状态 — `gateway/main.py:250`）。工作台此时所有存储操作都会失败在
“会话打不开”上——这是最常见的一次性配置错误。注意 rag-store 仓库当前的 `.env`
里是 `RAG_STORE_MCP_ENABLED=false`，而实机运行时该值由启动命令的环境变量覆盖为
`true`；直接按 `.env` 启动会让工作台不可用。

### 2.1 长会话 + 专属事件循环

工作台的服务层是同步的（FastAPI 的那些 handler 跑在线程池里），而 MCP SDK 是异步
的。`GatewayClient` 因此采取：

- 每个服务（`vector` / `object`）**一个长会话**，懒创建、断线重建；
- 每个客户端**一条专属事件循环线程**（`mcp-<service>`，daemon）；
- 每次调用用 `asyncio.run_coroutine_threadsafe(...).result(timeout)`；
- 进程级缓存 `get_client(service)`，让会话跨请求复用。

`_run` 有一条硬性保护：**不能从自己的循环线程驱动自己**，否则
`future.result()` 会永久阻塞（`:101`）。

### 2.2 鉴权头放在 HTTP 客户端上

MCP SDK 的 `Client` 没有 headers 参数，所以 bearer 头加在传输层：
`_ensure_session` 创建 `httpx2.AsyncClient(headers={"Authorization": ...})`，
再交给 `streamable_http_client`（`:123`）。token 解析顺序：

1. 显式传入的 token（测试用）；
2. 否则 `settings.gateway_auth_mode` 必须是 `dev`，取
   `RAG_STORE_DEV_TOKEN`；
3. 若是 `oauth` 且没有显式 token → 直接抛 `GatewayAuthError`。

**现状**：工作台只支持 `dev`。`oauth` 模式下没有取 token 的授权流程（没有
`client_credentials` 或授权码回调），这是明确的未实现项，不是配置问题。

### 2.3 超时与重试

| 场景 | 超时 | 位置 |
|---|---|---|
| 默认工具调用 | 30 s | `GatewayClient(timeout=30)` |
| 大对象内联写入 / 读取 | 120 s | `put_bytes` / `get_bytes` |
| 预签名 PUT / GET | 300 s | `httpx.put` / `httpx.get` |
| 引擎查询等上层调用 | 由上层再加 | 例如图谱接口 30 s |

没有自动重试：连接层失败会**重置会话**再抛 `GatewayError`，由调用方决定是否重试。
这是刻意的——写操作重试可能造成重复写入，读操作重试由上层按需做。

### 2.4 三类错误

```python
GatewayError        # 不可达、超时、会话断开
GatewayAuthError    # token 缺失 / 无效 / 缺 scope
GatewayToolError    # 工具执行了，返回 isError=true（可预期的业务失败）
```

`call()` 把 `is_error=True` 的工具结果转成异常，调用方不需要检查返回体判断成败；
`structured_content` 缺失也视为工具错误（`:183`）。

少数地方按错误文本做降级判断，因为 MCP 没有结构化的错误码：
`get_bytes` 在错误文本含 `presign` 时改用预签名下载（`object_store.py:106`）。

### 2.5 连接配置

工作台 `config.py:110` 起读取的键，与网关侧的对应关系：

| 工作台键 | 默认 | 网关侧对应键 | 不一致的后果 |
|---|---|---|---|
| `RAG_STORE_PUBLIC_URL`（或 `RAG_STORE_GATEWAY_HOST`/`_PORT`） | 空 → `http://127.0.0.1:8765` | `RAG_STORE_PUBLIC_URL` / `RAG_STORE_GATEWAY_HOST`/`_PORT` | 连不上或连到别的实例；端口必须等于网关 `.env` 的 `RAG_STORE_GATEWAY_PORT` |
| `RAG_STORE_AUTH_MODE` | `dev` | `RAG_STORE_AUTH_MODE` | `dev` 对 `oauth`：工作台直接抛 `GatewayAuthError` |
| `RAG_STORE_DEV_TOKEN` | `dev-token` | `RAG_STORE_DEV_TOKEN` | 401，会话建不起来 |
| `RAG_STORE_MAX_INLINE_KB` | `1024` | `RAG_STORE_MAX_INLINE_KB` | 两边不一致时，工作台可能在内联上限之上仍走 `object_put`，网关回“请用 presign_put”，这次写入失败（不会自动重试） |
| `RAG_STORE_STORAGE_MODE` | `gateway` | —（工作台自己的开关） | 设为 `direct` 后网关不再参与 |

网关与工作台之间有三个值必须对齐：端口、`RAG_STORE_DEV_TOKEN`，以及网关启动时的
`RAG_STORE_MCP_ENABLED`。三者任一不对，表现都是同一句
“could not open an MCP session”，但原因不同：

| 不对的值 | 网关侧表现 |
|---|---|
| 端口 | 连接被拒（该端口上没有任何进程） |
| token | HTTP 401，握手失败 |
| `RAG_STORE_MCP_ENABLED=false` | `/mcp/*` 未挂载，HTTP 404 |

工作台把这组值放在自己的 `.env`「存储网关」段（`RAG_STORE_*`，与网关同名；
`.env` 不入库，模板见 `.env.example`）。会话建立失败时，gateway 客户端会展开
anyio 任务组包出来的 `ExceptionGroup`，把真正的叶子原因（连接被拒 / 401 / 404）
写进错误消息，而不是只留一句 `unhandled errors in a TaskGroup`。

启动顺序固定：先在 `rag-store` 仓库执行
`RAG_STORE_MCP_ENABLED=true .venv/bin/python -m rag_store.gateway.main`，再起工作台。

---

## 3. 调用清单

### 3.1 对象服务（`/mcp/object`）

| 工具 | scope | 用途 | 工作台入口 |
|---|---|---|---|
| `bucket_ensure` | write | 确保 bucket 存在 | `object_store.ensure_bucket`；每次写入前自动调用 |
| `object_put` | write | 内联上传（base64） | `put_bytes`（≤ 内联上限） |
| `presign_put` | write | 取预签名 URL 后直传 | `put_bytes`（> 内联上限） |
| `object_get` | read | 内联下载 | `get_bytes` |
| `presign_get` | read | 预签名下载 | `get_bytes` 的降级路径 |
| `object_stat` | read | 元数据（大小、etag） | `stat` |
| `object_list` | read | 前缀列举 | `list_prefix` |
| `object_remove` | write | 删单个对象 | `clients/object_store.remove`；`core/object_store.remove_file` 经它转发 |
| `object_remove_prefix` | write | 按前缀批量删（≤5000） | `remove_prefix` |
| `health` | read | 对象后端健康 | `health` |

### 3.2 向量服务（`/mcp/vector`）

| 工具 | scope | 用途 |
|---|---|---|
| `health` | read | Milvus 健康 + 集合列表 |
| `collections_list` | read | 集合名列表 |
| `collection_describe` | read | 维度、schema |
| `collection_ensure` | write | 建集合 + 索引 + load |
| `collection_drop` | write | 删集合（不存在返回 404） |
| `chunks_upsert` | write | 写切片 + 向量（`f32_base64`） |
| `chunks_search` | read | 向量检索 |
| `chunks_list` | read | 按文档读回切片 |
| `chunks_delete` | write | 删一个文档的全部切片 |
| `chunks_backfill_meta` | write | 回填 metadata |

### 3.3 大小分流

| 对象大小 | 路径 | 说明 |
|---|---|---|
| ≤ `RAG_STORE_MAX_INLINE_KB`（默认 1024 KB） | `object_put` 内联 base64 | 工作台 `_inline_limit()` 镜像同一值，避免先问网关 |
| > 内联上限 | `presign_put` → `httpx.put(url)` | 响应里带 URL、method、expires_in（网关默认 900 s） |

读取同理：先 `object_get`，网关报“超过内联上限、请用 presign_get”时改走
`presign_get` + `httpx.get`。

---

## 4. 鉴权

### 4.1 两条路径，同一套 token

网关的 `/v1` 与 `/mcp/*` 共用 bearer token 校验：

- `/v1` 由网关自己的 `_RestAuthMiddleware` 校验（`gateway/main.py:106`），
  设置 `scope["user"]`；
- `/mcp/*` 由 MCP SDK 的 bearer 中间件在各自的子应用里校验；
- **工具级**授权由 `ScopeGuardMiddleware` 在进入 handler **之前**完成
  （`sdk/auth.py:97`）：每个工具声明所需 scope，缺 scope 直接拒绝并计入
  `rag_store_auth_failures_total{reason="insufficient_scope"}`。

### 4.2 scope 模型

| scope | 能力 |
|---|---|
| `rag:read` | 检索、列举、读取对象与实体 |
| `rag:write` | 建集合/写删切片、写删对象、写删实体与关系 |
| `rag:admin` | 隐含全部 scope |

`Caller.has()` 的实现是“`rag:admin` 或精确匹配”（`sdk/auth.py:53`）。工作台在
`dev` 模式下拿到的 token 默认拥有全部三个 scope。

### 4.3 两种认证模式

| 模式 | 谁校验 | 特点 |
|---|---|---|
| `dev` | 各服务自带的 `StaticTokenVerifier` | 一个共享 token；scope 由 `RAG_STORE_DEV_SCOPES` 决定（默认 `rag:read,rag:write,rag:admin`）；内网联调 |
| `oauth` | 网关的 `ProviderTokenVerifier` + OAuth 2.1 授权服务器 | 授权码 + PKCE、consent 页（管理员密码）、动态注册关闭、client 由部署方预置 |

两种模式都**必须**先过传输层鉴权，工具才会执行。`oauth` 模式下还有一条额外保护：
非回环地址绑定必须显式打开 `RAG_STORE_ALLOW_PUBLIC_BIND=true`，否则拒绝启动
（`_require_safe_bind`，`gateway/main.py:50`，在 `:196` 调用）——因为网关会下发 bearer token，且 consent 页是未加密的
HTML 表单，TLS 必须由前置反向代理提供。

### 4.4 错误形状

REST 统一用 `ErrorBody`：

```json
401 {"error":"invalid_token","message":"Authentication required","detail":null}
403 {"error":"insufficient_scope","message":"this credential has rag:read; rag:write is required","detail":null}
```

401 由 `_RestAuthMiddleware._unauthorized` 直接构造，带
`WWW-Authenticate: Bearer error="invalid_token"`；**oauth 模式**下还会附带
`resource_metadata="…/.well-known/oauth-protected-resource/v1"`。

MCP 侧用同一套 token 的边界：MCP 的 bearer 中间件会先校验传输层凭据，所以
`/mcp/*` 上一个无效 token 得到的同样是 401（实机验证：不带 token 与用错误 token
各测一次，都是 401；用网关 `.env` 里的 token 才得到 200）。**`dev` 模式并不是
“不校验”**——`StaticTokenVerifier` 仍然逐字节比对那一个共享 token。

MCP 路径没有 HTTP 403：`ScopeGuardMiddleware` 在调用 handler 之前抛
`MCPError(code=-32001)`，客户端看到的是一次失败的 `tools/call`（工作台把它转成
`GatewayToolError`）。传输层的 token 无效则是 MCP 会话建立失败。

工作台不解析 REST 的错误 body——它不用 REST；MCP 侧只看 `isError`。

---

## 5. 数据校验与过滤

### 5.1 对象 key（网关侧规则）

| 规则 | 违反 |
|---|---|
| 任意 UTF-8 | — |
| 非空、≤ 1024 字符 | 422 |
| 不以 `/` 开头 | 422 |
| 不含 `.` / `..` 路径段 | 422 |
| 不含控制字符 `U+0000–001F`、`U+007F` | 422 |

**另有 MinIO 的隐含限制**：任一路径段 UTF-8 字节数 ≤ 255。网关不校验它，超限
会以 `XMinioInvalidObjectName: Object name contains unsupported characters`
的形式出现（读路径则是 `BadRequest` → 422 而不是 404）。工作台在
`core/object_keys.py` 里按 255 字节裁剪并保留扩展名，同时去掉路径穿越部分。
详见 findings 的 C1。

**MCP 不编码、REST 解码**：MCP 把 key 当普通字符串参数，百分号编码会被原样存储；
REST 走 Starlette 路径参数，`%XX` 在进入 handler 前被解码。所以同一个 key 在两条
路径上写法不同。工作台只用 MCP，key 一律使用原文件名。详见 findings 的 C2。

### 5.2 其它标识

| 字段 | 规则 | 违反 |
|---|---|---|
| `collection` | 字母/下划线开头，仅字母数字下划线，≤255 | 422 |
| `document_id` | 1–128，字母数字 `-` `_` | 422 |
| `entity_id` | 1–255，不含控制字符或反引号，允许 Unicode | 422 |
| `bucket` | MinIO 的 bucket 名规则 | 404（不存在）或 422（非法） |

### 5.3 向量

- 传输编码固定 `f32_base64`：小端 float32，逐条 base64。工作台
  `vector_store.encode_vectors` 负责编码。
- 网关校验条数与维度一致性；不一致直接 422，不会写半批。
- 工作台的桥接层（`lightrag_bridge.make_embedding_func`）也校验维度，避免
  LightRAG 把错误维度的向量写进集合。

### 5.4 检索侧过滤

- 向量检索支持 Milvus 布尔表达式：`chunks_search` 的 `filter` 参数
  （如 `doc_id == "abc"`）。**工作台目前不传 filter**：`chat.py` 的检索调用没有
  过滤条件，即检索覆盖选定 collection 的全部文档。
- 图谱按 **workspace 标签**隔离：`LIGHTRAG_WORKSPACE=lightrag` 时节点标签为
  `:lightrag`，与其它程序不共享节点；标签名做了反引号转义防注入。
- 集合按名字隔离：LightRAG 用 `<workspace>_<namespace>_<model>_<dim>d`，
  原生用 `MILVUS_COLLECTION`，两者不会互相读写。

### 5.5 隔离边界（需要明确）

工作台是**单用户**设计，没有租户概念：

- 网关没有行级权限，也没有按文档的 ACL；
- 任何持有 token 的调用方都能读全部对象、全部集合、全部图谱；
- “隔离”只有命名空间层面的：bucket、collection、workspace 三类名字。

多用户部署必须靠**多套网关实例 / 多套 bucket+collection+workspace** 实现，
而不是靠网关内部的权限模型。

---

## 6. 数据管理

### 6.1 建与删

| 操作 | MCP | REST | 不存在时 |
|---|---|---|---|
| 建 bucket | `bucket_ensure` | `POST /v1/objects/buckets` | 创建；已存在则幂等返回 |
| 建集合 | `collection_ensure` | `POST /v1/vector/collections` | 创建；已存在则校验维度 |
| 删集合 | `collection_drop` | `DELETE /v1/vector/collections/{c}` | 404 |
| 删对象 | `object_remove` | `DELETE /v1/objects/{key}` | 200，`removed` 恒为 1 |
| 删前缀 | `object_remove_prefix` | `DELETE /v1/objects?prefix=` | 200，`removed` 按实际数量 |

`object_remove_prefix` 的 `limit` 取值 1–5000（默认 1000），超过上限的部分**不会**
被删；工作台的 `remove_prefix` 不传 `limit`，因此一次最多清 1000 个对象，更大的
前缀需要循环调用直到返回 0。

工作台的使用方式：

- **写前 ensure**：`clients/object_store.py` 的每次写入先 `bucket_ensure`
  （`5350537` 之后网关不再自动建 bucket）。不缓存结果——bucket 在两次写入之间被
  删除时，缓存会让后续写入永久 404。
- **集合删除**：`vector_store.drop_collection` 把“不存在”当作“已经是目标状态”，
  返回 `dropped=False` 而不是抛错，方便清理脚本。
- **删除语义的坑**：单对象删除的 `removed` 恒为 1，无法据它判断是否真的删掉了
  东西；`DELETE /v1/objects/buckets/<name>` 会被当成删 key
  `buckets/<name>`（findings C3、C4）。

### 6.2 工作台的删除顺序

删除一个已入库文档（`DELETE /api/ingest/documents/{id}`）：

1. 从 `documents` 行取 profile 与数据库名；
2. 引擎 `adelete_by_doc_id`：移除该文档的切片向量、实体贡献与图谱边；
3. 删本地暂存目录；
4. 删 `documents` 行。

引擎删除失败只记日志、不阻塞——原件与暂存仍可删，索引残留可重试。
对象存储里的原件与切片包**不会**被这一步删除（保留可追溯性），需要单独按前缀清理。

---

## 7. 日志与可观测性

### 7.1 工作台侧

| 类型 | 内容 | 位置 |
|---|---|---|
| HTTP 访问日志 | `request_id`、方法、路径、状态、耗时 | `api/app.py:42` 中间件 |
| 每请求 id | `<12 位 hex>`，回写 `X-Request-ID` 响应头 | 同上 |
| 作业进度 | `job_steps` 表（每文档每步骤一行，状态 + 消息） | `usage_store.record_job_step` |
| 模型用量 | `usage` 表：模型、任务、token、耗时、成败、错误 | `record_usage` |
| 存储操作 | 服务层 `logger.info`（如“Vectors persisted via MCP gateway…”） | 各 service |

**缺口（明确记录）**：工作台生成 `X-Request-ID` 但**不发给网关**。网关的 REST
审计读 `x-request-id` 头（REST 路由只是把它原样回写到响应，不会自己生成），MCP
审计读 JSON-RPC 的 `ctx.request_id`，两者都拿不到工作台的那个 id，所以按 id 把
两边日志串起来目前做不到。要打通，需要在 `GatewayClient.call` 里把请求 id 作为
MCP 元数据/头传下去。

### 7.2 网关侧

**审计表**（SQLite；`RAG_STORE_AUDIT_DATABASE` 是**文件路径**，默认
`data/audit.sqlite3`，OAuth 的 `oauth.sqlite3` 由它推导到同目录
— `gateway/main.py:47`。**不是**工作台的 `data/usage.sqlite3`）：

| 列 | 含义 |
|---|---|
| `created_at` | UTC ISO 时间 |
| `request_id` | REST 取头，MCP 取 JSON-RPC id |
| `server` / `tool` | `object`/`vector`/`graph` + 工具名（REST 也记成工具名，便于两侧对照） |
| `client_id` / `subject` / `scope` | 调用方身份与 scope 文本 |
| `target` | MCP：首个命中的 `collection`/`bucket`/`key`/`prefix`/`document_id`，形如 `key=documents/…`，截断 512；REST：**只有路径参数**（`key` 或 `document_id`），查询参数里的 collection 不进这一列 |
| `status` | `ok` / `error`（预期失败）/ `crash`（意外异常）/ `denied`（鉴权拒绝） |
| `latency_ms` | 工具执行耗时 |
| `bytes_in` | 参数序列化后的大小（MCP 路径） |
| `bytes_out` | **恒为 0**：两条路径都没有填这个字段 |
| `error` | 错误文本，截断 2000 |
| `detail` | JSON，最多 4000 字符 |

**审计只记标识、大小与耗时，不记 body**——对象内容不会进审计库。

**指标**（Prometheus，`/metrics`）：

| 指标 | 标签 | 记录位置 |
|---|---|---|
| `rag_store_tool_calls_total` | server, tool, status | MCP 审计中间件 / REST 路由 |
| `rag_store_tool_latency_seconds` | server, tool | 同上 |
| `rag_store_auth_failures_total` | reason | 两个 verifier + scope 守卫 + REST 中间件 |
| `rag_store_schema_violations_total` | server, tool | 工具输出的契约校验 |
| `rag_store_http_requests_total` | path, method, status | **从未递增**：声明了但没有调用点 |

`/metrics` 与 `/healthz` 不走 `/v1` 前缀，因此**不需要鉴权**即可访问，适合内网
抓取；对外暴露必须由反向代理兜住。

> **当前实际状态**：`GET /metrics` 返回 **500**。原因是
> `gateway/main.py:103` 引用了 `metrics.CONTENT_TYPE`，而
> `rag_store/sdk/metrics.py` 从未定义该常量
> （`AttributeError: module 'rag_store.sdk.metrics' has no attribute 'CONTENT_TYPE'`）。
> 这是网关侧的 bug，已记入 findings 的 C6。指标本身在内存里正常累加，只是无法
> 导出。`/healthz` 正常返回 200。

### 7.3 健康检查

| 端点 | 内容 | 鉴权 |
|---|---|---|
| `GET /healthz` | 进程存活 | 否 |
| `GET /v1/health` | 三个后端的连接状态 | 是（`rag:read`） |
| MCP `health`（各服务） | 该后端的详细信息 | 是（`rag:read`） |

对象健康返回里含 `bucket_ready`（配置的 bucket 是否存在，只读探测）与 `buckets`
列表；Milvus 健康返回 `database` 与 `collections`。工作台的
`/api/ingest/targets` 读取 `status` 与 `bucket_ready`，映射成界面的“可用 /
首次写入时创建”。

---

## 8. 故障与降级

### 8.1 存储模式开关

`RAG_STORE_STORAGE_MODE`：

- `gateway`（默认）：对象存储与原生向量的**读写**经 MCP；但 Milvus 的建表/加载
  仍由工作台直连（见第 1 节）；
- `direct`：直接使用 `pymilvus` / `minio` SDK，绕开网关。

`direct` 是逃生舱：当网关不可达而底层存储可达时使用。代价是审计与指标不再由网关
记录，对象写入也要自己 `bucket_ensure`。**LightRAG 不受这个开关影响**——它一直
直连。

### 8.2 故障表现

| 故障 | 表现 | 工作台处理 |
|---|---|---|
| 网关未启动 | `GatewayError`（会话打不开） | 上传/入库失败；切分仍可用 |
| token 错误 | 401 → MCP 会话建立失败 | `GatewayError`/`GatewayAuthError`，无自动重试 |
| 缺 scope | MCP `-32001`（REST 才是 403） | `GatewayToolError` |
| bucket 不存在 | 404 `not_found` | 写入前 `bucket_ensure`，正常路径不触发 |
| 后端（MinIO/Milvus）故障 | 工具 `isError`，审计 `crash` | 步骤置 `failed`，文档行标记失败 |
| 会话中途断开 | `GatewayError` | 重置会话，下一次调用重连 |

### 8.3 一个刻意的顺序约束

LightRAG 构造时会读 `MILVUS_DB_NAME` / `NEO4J_DATABASE` / `*_WORKSPACE`
环境变量，所以引擎构造由全局锁串行化，构造前后保存/恢复环境
（`ingest._environment`）。查询与写入必须共用同一个池化引擎
（`lightrag_engine.get_engine()` → `ingest.query_engine()`），否则查询读不到
刚写入的索引。

---

## 9. 已知缺口汇总

| 编号 | 归属 | 内容 |
|---|---|---|
| C1 | 网关 | 单段 255 字节上限未校验未文档化；超长 key 的读路径返回 422 而非 404 |
| C2 | 网关文档 | `quote(filename)` 的建议只适用 REST；MCP 会原样存储百分号编码 |
| C3 | 网关 | 单对象删除的 `removed` 恒为 1 |
| C4 | 网关 | `DELETE /v1/objects/buckets/<name>` 被当成删 key |
| C5 | 网关 | `POST /v1/objects/buckets?bucket=` 静默忽略查询参数 |
| C6 | 网关 | `GET /metrics` 500：`metrics.CONTENT_TYPE` 未定义 |
| — | 网关 | 审计 `bytes_out` 恒为 0 |
| — | 网关 | 无行级/租户权限模型（单用户设计） |
| — | 工作台 | 不转发 `X-Request-ID`，两边日志无法按 id 关联 |
| — | 工作台 | `oauth` 模式未实现取 token 流程，仅支持 `dev` |
| — | 工作台 | 未使用 `/v1` REST；预签名下载靠错误文本判断 |
| — | 工作台 | 检索不传 Milvus `filter`，无法按文档限定检索范围 |

前六项记录在 rag-store 仓库的 `WORKBENCH-INTEGRATION-FINDINGS.md`，后五项是工作台
自身的待办。
