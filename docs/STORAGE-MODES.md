# 存储后端解耦设计方案（直连模式 / rag-store 模式）

> 状态：**待评审**，评审通过前不修改第 4 项相关代码。
> 日期：2026-12-12
> 范围：让「直连 Milvus/MinIO」与「经 rag-store 网关」成为同一套核心代码的两个
> **实现**，而不是在业务层 `if storage_mode() == ...` 各写一遍。
> 不在范围：LightRAG 的向量/图谱是否改走网关（该问题依赖 rag-store 新接口，
> 见第 8 节，单独决策）。

---

## 1. 问题：两种模式现在写在业务代码里

`RAG_STORE_STORAGE_MODE` 只决定「存储边界」。但边界目前**没有抽象**：同一个业务动词在
三处各写一次，且实现互不一致。

### 1.1 当前的分支点（实查）

| 文件 | 位置 | 分支 |
|---|---|---|
| `services/embedding.py` | `:100` | 网关：`vector_store.upsert_chunks`；直连：`milvus_client()` + 自建行 + `insert/upsert` |
| `services/embedding.py` | `:151` | 网关：`vector_store.delete_document`；直连：`milvus_client().delete(filter=...)` |
| `services/chat.py` | `:27` | 网关：`vector_store.search` 映射；直连：`milvus_client().search` |
| `services/documents.py` | `:716` | 直连直接 `return None`（provenance 继承只在网关路径实现） |
| `services/documents.py` | `:357/:498` | **两条路径都**调用 `milvus_client()` 做 DDL |
| `api/routes/ingest.py` | `:78` | 网关：`gateway_store.health()`；直连：不探测，默认可用 |
| `core/object_store.py` | `:42/51/65/74/88/96` | 六个动词逐函数分支 |

### 1.2 由此产生的四个真实缺陷

1. **DDL 绕过边界**：`services/documents.py:357` 与 `:498` 无条件调用
   `milvus_client()`。网关模式下仍需要本机能直连 Milvus（`MILVUS_URI`），
   「网关替你保管凭据」的承诺不成立。
2. **能力不等价**：`document_chunks()`、`has_collection()`、`describe()` 只有网关实现；
   `_carry_over_provenance` 因此在直连下直接返回 `None`——同一文档重切后引用的页码会丢。
3. **无模式抽象**：业务代码 import `clients.vector_store`（网关 SDK）或
   `core.settings_store.milvus_client`（直连 SDK），两套客户端同时出现在同一函数里。
4. **健康检查只覆盖一种模式**：`/api/ingest/targets` 只在网关模式探测 MinIO，
   直连模式下永远显示「可用」，即使 MinIO 已经不可达。

结论：现状不是「两种模式」，而是**两套并行的核心代码**，其中一套功能更弱。

---

## 2. 目标

1. 业务层（`services/*`、`api/routes/*`）只调用一个**存储端口**，
   不出现 `storage_mode()`、不 import 任何 SDK、不拼 Milvus filter。
2. 两个实现（`DirectBackend`、`GatewayBackend`）满足**同一份契约测试**；
   任何业务动词在两种模式下行为一致（尤其 `document_chunks`、`has_collection`、
   provenance 继承）。
3. 新增第三个实现时不需要改业务代码（例如将来 LightRAG 也走网关）。
4. 「模式」成为设置页可切换的一项，立即生效（复用第 1 项的
   `core/runtime_settings`，键 `storage.mode`）。

---

## 3. 端口设计

新增 `rag_workbench/core/storage/`，一个包，三个文件：

```
core/storage/
  __init__.py      # backend() 选择器 + 公开动词（业务层只 import 这个）
  base.py          # Protocol：ObjectPort / VectorPort / StorageBackend
  direct.py        # DirectBackend：MinIO SDK + pymilvus
  gateway.py       # GatewayBackend：clients/object_store + clients/vector_store
```

### 3.1 契约（`base.py`）

两个 Protocol，动词与现有调用一一对应，**不新增语义**：

```python
class ObjectPort(Protocol):
    def ensure_bucket(self, bucket: str) -> str: ...
    def put_bytes(self, data: bytes, key: str, content_type: str,
                  bucket: str) -> str: ...
    def put_file(self, path: str, key: str, content_type: str, bucket: str) -> str: ...
    def get_bytes(self, key: str, bucket: str) -> bytes: ...
    def remove(self, key: str, bucket: str) -> None: ...
    def health(self) -> dict: ...          # {status, endpoint, buckets, error}

class VectorPort(Protocol):
    def ensure_collection(self, collection: str, dimension: int) -> dict: ...
    def has_collection(self, collection: str) -> bool: ...
    def upsert_chunks(self, collection: str, document_id: str, chunks: list[str],
                      vectors: list[list[float]], *, doc_name: str = "",
                      embedding_model: str = "", replace: bool = False,
                      title: str = "", url: str = "",
                      provenance: list[dict] | None = None) -> dict: ...
    def delete_document(self, collection: str, document_id: str) -> dict: ...
    def search(self, collection: str, vector: list[float], top_k: int) -> list[dict]: ...
    def document_chunks(self, collection: str, document_id: str) -> list[dict]: ...
    def drop_collection(self, collection: str) -> dict: ...
    def health(self) -> dict: ...
```

**返回值统一**为 camelCase 无关的普通 dict，字段取现有网关
`RetrievedChunk` 的形状（`chunk_id/document_id/content/title/url/page/
chunk_index/score/metadata`）。直连实现负责把 Milvus 的
`hit["entity"]` 映射到这个形状——今天 `chat.retrieve()` 的直连分支
（`{id, score, **entity}`）就是一版临时映射，只是与网关版字段名不同。

### 3.2 选择器（`__init__.py`）

```python
def backend() -> StorageBackend:
    mode = runtime_settings.storage_mode()      # 设置页可切，默认 .env
    return _gateway() if mode == "gateway" else _direct()
```

- `backend()` 每次调用都读一次模式（`runtime_settings` 有缓存，开销是一次属性读取），
  所以设置页切换**立即生效**，无需重启。
- 业务层只写 `from rag_workbench.core.storage import backend`，然后
  `backend().vectors.search(...)` / `backend().objects.put_bytes(...)`。
- `client()`（只在直连使用的裸 SDK 出口）随 `core/object_store.py` 一并删除：
  现在只有 `core/object_store.client()` 一处，调用方是 0。

---

## 4. 迁移清单（改动点 → 目标）

| 现在 | 改成 |
|---|---|
| `core/object_store.py` 六个 `if storage_mode()` | **删除**，动词移入 `direct.py` / `gateway.py`；业务 import 改 `core.storage` |
| `clients/object_store.py`、`clients/vector_store.py` | 只作为 `gateway.py` 的内部实现保留（`clients/` 仍是「网关适配层」，不再被业务直接 import） |
| `services/embedding.py:100` | `backend().vectors.upsert_chunks(...)` |
| `services/embedding.py:151` | `backend().vectors.delete_document(...)` |
| `services/chat.py:27` | `backend().vectors.search(...)`；删除 `_retrieve_via_gateway` 的字段映射（移入 `gateway.py`） |
| `services/documents.py:357/:498` 无条件的 `milvus_client()` DDL | `backend().vectors.ensure_collection(...)`，两条模式都走端口 |
| `services/documents.py:716` 的 `!= "gateway"` 早退 | 删除；`document_chunks()` 在 `DirectBackend` 里用 `query(expr=...)` 实现 |
| `api/routes/ingest.py:78` 的网关探测 | `backend().objects.health()`，两种模式同一份探测 |
| `core/settings_store.milvus_client/minio_client` | 保留，但只被 `direct.py` 使用（直连实现的取数函数） |

业务层最终不出现：`storage_mode()`（除 `core/storage/__init__.py`）、`milvus_client`、
`minio_client`、`pymilvus`、`minio`、`clients.vector_store`、`clients.object_store`。

### 4.1 有意的行为变化

| 变化 | 原因 |
|---|---|
| 网关模式不再需要 `MILVUS_URI` | DDL 走 `ensure_collection` 端口；这是「网关保管凭据」的本意 |
| 直连模式获得 provenance 继承 | `document_chunks()` 两个实现都有 |
| 直连模式 `/api/ingest/targets` 会真正探测 MinIO | 同一份 `health()` |
| 直连模式 `has_collection` 不再依赖 `describe()` 抛错 | 实现里用 `has_collection()` |

这些都是**修正**，但会改变可观察行为，测试要相应更新（见第 5 节）。

---

## 5. 测试策略：一份契约，两个实现

新增 `tests/test_storage_contract.py`：用参数化把同一组断言跑两遍。

```python
@pytest.fixture(params=["direct", "gateway"], ...)
def backend(request, ...):   # direct 用 fake pymilvus/minio；gateway 用 FakeSession
```

断言（两个实现都必须通过）：

- `ensure_collection` 幂等；维度不一致时抛错；
- `upsert_chunks(replace=False)` 追加、`replace=True` 截断尾部；
- `document_chunks` 按 `chunk_index` 升序、保留 `page/section`；
- `search` 返回统一字段、`top_k` 生效；
- `has_collection` 对不存在的集合返回 `False`（不抛）；
- `delete_document` 只删指定 `document_id`；
- `health()` 在服务不可达时返回 `status="error"` 而不是抛。

另外三条回归钉子：

1. **网关模式无需直连凭据**：`MILVUS_URI` 置空后 ingest 仍能创建集合（fake 网关）。
2. **直连模式保留引用页码**：重切后 `_carry_over_provenance` 仍能按文本命中。
3. **模式热切换**：写 `app_settings["storage.mode"]` 后，下一次 `backend()` 返回另一实现。

现有测试里 `monkeypatch.setattr(x, "storage_mode", ...)` 的写法要改成
`monkeypatch.setattr(storage, "backend", lambda: FakeBackend(...))`，涉及
`tests/test_mcp_clients.py`、`tests/test_chunksets.py`、`tests/test_engine_isolation.py`
（预计 3 个文件、约 10 处）。

---

## 6. 迁移顺序（每步可独立提交、可回滚）

1. 加 `core/storage/`（端口 + 两个实现），业务不动；契约测试先跑通。
2. 把 `services/embedding.py`、`chat.py` 切到端口。
3. 把 `services/documents.py` 切到端口（含两处 DDL 与 provenance）。
4. 把 `api/routes/ingest.py` 的健康探测切到端口。
5. 删除 `core/object_store.py` 里的分支，改薄为对端口的 re-export（或直接删除、改 import）。
6. 设置页加「存储模式」单选（`storage.mode`），`.env.example` 同步。
7. 更新第 5 节的测试。

第 1、2 步之间应用仍走老代码，风险最低。

---

## 7. 「模式」放哪里

| 值 | 来源 | 说明 |
|---|---|---|
| `RAG_STORE_STORAGE_MODE` | `.env` | 首次启动默认值，部署级 |
| `storage.mode` | `app_settings` | 设置页切换，覆盖 `.env` |

沿用第 1 项 `core/runtime_settings` 的优先级（设置页 > `.env`），新增
`runtime_settings.storage_mode()`。切换时给出警告：**同一批文档在两种模式下写的是
同一组 Milvus 集合与 MinIO 桶**（只有传输路径不同），因此切换不需要重建索引；
但如果网关与工作台指向的 Milvus/MinIO 不是同一实例，数据会出现「两种视图」。

---

## 8. 明确不解决：LightRAG 的存储

LightRAG 目前直连 `MILVUS_URI` / `NEO4J_URI`（`services/lightrag_engine.py` 通过
`LIGHTRAG_VECTOR_STORAGE=MilvusVectorDBStorage`、`LIGHTRAG_GRAPH_STORAGE=Neo4JStorage`）。
它**不受本方案影响**，原因：

- LightRAG 的 storage 是它自己的接口（8 个向量方法 + 18 个图方法），不是本方案的
  `VectorPort`；
- 网关目前的向量面是 chunk 模式（`id/doc_id/content/…`），没有 LightRAG 需要的
  `entity_name/src_id/tgt_id/source_id/file_path`；图谱面虽然支持批量 upsert，但边是
  有向 `DIRECTED`，LightRAG 用无向。

若将来要让 LightRAG 也经网关：在 `rag_workbench/clients/` 实现
`BaseVectorStorage`/`BaseGraphStorage` 的网关版，注册进 `lightrag.kg.STORAGES`，
并把 `LIGHTRAG_VECTOR_STORAGE` 换成类名。这需要 rag-store 先提供「自定义 schema 建集合、
按 id 批量 upsert、向量检索返回 LightRAG 字段、按 entity/relation 删除」——
**等 rag-store 新版接口稳定后再单独立项**，不在本方案内。

---

## 9. 风险与取舍

| 风险 | 缓解 |
|---|---|
| 迁移期两套入口并存，可能漏改 | 第 5 节的契约测试 + 第 4 节清单逐项勾销；`grep -rn "storage_mode()" rag_workbench/` 只剩 `core/storage/` 一处 |
| 直连实现要补齐 `document_chunks`，Milvus `query` 的 expression 与分页需实测 | 先写实现 + 契约测试，live 验证一次（Milvus 真机） |
| 字段映射（Milvus `entity` ↔ `RetrievedChunk`）有细微差异（`score` 是距离还是相似度） | 契约测试断言字段存在与排序，不断言绝对值；映射写在 `direct.py` 一处 |
| 模式切换造成「两套视图」 | 设置页切换时提示，且 `/api/ingest/targets` 显示实际连到的主机 |

**工作量估计**：新增约 400 行（端口 + 两实现），业务改动约 15 个函数，
测试约 300 行。按第 6 节顺序约 3–4 次提交。

---

## 10. 需要你确认的三个问题

1. **端口形状**：接受 `backend().vectors.xxx` / `backend().objects.xxx` 这种分组，
   还是希望一个扁平 `storage.search(...)`？
2. **网关模式是否允许不再配置 `MILVUS_URI`**：本方案会让网关模式的 DDL 也走网关，
   这意味着**没有直连凭据也能工作**。你希望保留「网关模式下也能直连」的逃生口吗？
   （保留的话，DDL 就仍需两套实现，等于本方案目标打折。）
3. **直连模式的 `document_chunks` 用 Milvus `query` 实现**：需要一次真机验证。
   如果 rag-store 更新期间 Milvus 不可用，我先把契约测试与 fake 跑通，
   真机验证放到 store 稳定之后，可以吗？
