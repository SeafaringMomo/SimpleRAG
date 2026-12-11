# rag-workbench 重构设计方案

> 状态：待评审
> 日期：2026-12-10
> 范围：前端全部重写（React + TypeScript）、切分与入库拆分为两个独立页面、
> LightRAG 直接调用不打包、AI 辅助切分、问答对生成、MinerU 显式开关、
> 入库目标可选（MinIO / Milvus / Neo4j）及库名配置。

---

## 1. 已定决策

| # | 决策 | 来源 |
|---|---|---|
| 1 | 前端全部重写，统一 React + TypeScript，不使用 Vue | 用户确认 |
| 2 | LightRAG 前端界面合并进根项目，`LightRAG/` 只保留逻辑代码 | 用户确认 |
| 3 | LightRAG 通过运行时路径直接导入，不再 editable 安装、不再有 `lightrag-server` | 用户确认 |
| 4 | 「文档上传切分」与「文档入库」是两个独立页面 | 用户确认 |
| 5 | 切分页取消 rag-workbench 原生引擎，只用 LightRAG 的切分能力 | 用户确认 |
| 6 | 切分方式：迅速切分（固定 token）/ AI 辅助切分，右侧齿轮跳转设置页 | 用户确认 |
| 7 | 问答对为可勾选项，可快速设置数量，齿轮跳转设置页 | 用户确认 |
| 8 | MinerU 为可勾选项，提供基础设置与解析包下载 | 用户确认 |
| 9 | 入库页三个存储目标独立勾选，可配置 bucket / collection / 库名 | 用户确认 |
| 10 | Milvus 数据库名可在入库页设置；改名重启引擎、下一次入库生效 | 用户确认 |
| 11 | 不提供「切分并直接入库」一键路径 | 用户确认 |
| 12 | 问答对目标 X 对，允许少于 X | 用户确认 |
| 13 | 当前 `rag_mcp` 维护中，MinIO 相关功能不可用，代码先行、功能后验 | 用户确认 |

---

## 2. 前端技术选型

### 2.1 选型结论

| 项 | 选择 | 理由 |
|---|---|---|
| 框架 | **React 19 + TypeScript 6** | 复用 LightRAG WebUI 的图谱（sigma/graphology）、Radix 组件与交互模式，减少重写量 |
| 构建 | **Vite 8** | 与 LightRAG WebUI 一致，配置可直接借鉴 |
| 样式 | **Tailwind CSS 4** + 设计 token | 现有 `web/style.css` 的色板/半径迁为 token，视觉延续 |
| 组件 | Radix UI 原语（自建薄封装） | 无重型 UI 库，可访问性好 |
| 路由 | react-router 7 | 页面级代码分割 |
| 服务端状态 | TanStack Query v5 | 轮询、失效、错误重试由它统一处理 |
| 本地 UI 状态 | zustand | 轻量，且 LightRAG 已用同一模式 |
| Markdown | react-markdown + remark-gfm + rehype-sanitize | 聊天与切片预览；**必须 sanitize** |
| 图谱 | sigma 3 + graphology + @react-sigma | 从 LightRAG `GraphViewer` 移植，接我们的 `/api/graph/*` |
| 测试 | Vitest + Testing Library | 页面级冒烟与关键交互 |
| 包管理 | npm（Node 24 已就绪） | 不额外要求 bun |

**为什么不选 Vue**：LightRAG 的图谱浏览（sigma 的 React 绑定）、文档管理、检索页都是 React 组件；改用 Vue 等于把这三块重写一遍，工作量最大且收益最低。

### 2.2 不迁入的部分

- LightRAG 的登录页、同意书、多站点路径前缀、`/auth-status` 会话。
- 除中文外的 12 种语言包（首版界面固定中文，保留 `messages.ts` 便于后续接入 i18n）。
- LightRAG Server 的配置面板与 Ollama 兼容层。

### 2.3 构建与托管

```
webui/src  ──vite build──▶  webui/dist  ──StaticFiles──▶  FastAPI 挂载 /
```

- 新增 `paths.WEBUI_DIST = PROJECT_ROOT / "webui" / "dist"`。
- `app.py`：`dist/index.html` 存在时挂载 `StaticFiles(directory=WEBUI_DIST, html=True)` 并接管 `/`；不存在时回退到旧 `web/`（`/legacy`），启动日志给出明确警告。
- 开发：`npm run dev`，Vite 代理 `/api` → `http://127.0.0.1:8000`。
- **构建产物不提交**：`.gitignore` 增加 `webui/node_modules/`、`webui/dist/`。发布环境执行 `npm ci && npm run build`。

---

## 3. 目录结构

```
webui/                         新前端（提交源码，不提交产物）
  package.json
  vite.config.ts
  tsconfig.json
  index.html
  src/
    main.tsx
    App.tsx
    router.tsx                 路由与懒加载
    api/
      client.ts                fetch 封装：超时、错误归一化、Blob 下载
      types.ts                 与 Pydantic 模型一一对应的 DTO
      endpoints.ts             每个端点一个函数
    lib/
      query.ts                 QueryClient、轮询策略
      format.ts                数字/时间/字节格式化
      download.ts              Blob → 文件
    components/
      ui/                      Button Select Checkbox Dialog Tabs Table
                               Progress Toast Empty Field Tooltip
      layout/                  Shell SideNav Header PageHeader
      chunks/                  ChunkList ChunkCard ChunkPreview
    pages/
      Overview/
      Split/                   文档切分
      Ingest/                  文档入库
      Graph/
      Chat/
      Convert/
      Usage/
      Settings/
    styles/
      tokens.css               设计 token（移植自 web/style.css）
      global.css
    messages.ts                中文文案集中管理

rag_workbench/
  services/
    lightrag_runtime.py        运行时导入 LightRAG
    lightrag_engine.py         引擎 + 引擎池
    chunking.py                固定切分 + AI 切分
    staging.py                 本地暂存区
    qa.py                      问答对生成
    documents.py               切分/入库编排
  api/routes/
    split.py                   切分端点
    ingest.py                  入库端点
    qa.py                      问答对端点
    jobs.py                    统一任务查询
    settings.py                设置读写

data/
  staging/<doc_id>/            原文件、切片、问答对、解析包
  lightrag/<profile>/<db>/<ws>/ LightRAG 自身的工作目录
```

---

## 4. 页面设计

顶层导航：

```
总览 | 文档切分 | 文档入库 | 知识图谱 | 问答 | 文档转换 | Token 用量 | 设置
```

### 4.1 总览

```
┌ 运行状态 ───────────────────────────────────────────────┐
│ 模型服务 ✓   Milvus ✓   Neo4j ✓   MinIO ⚠ 维护中        │
└─────────────────────────────────────────────────────────┘
┌ 统计 ──────────┬──────────────┬──────────────────────────┐
│ 累计请求 1,204 │ 累计 Token 3.2M │ 已切分 18 · 已入库 12  │
└────────────────┴──────────────┴──────────────────────────┘
┌ 存储与引擎 ─────────────────────────────────────────────┐
│ Milvus 数据库 apptest_database · collection lightrag_... │
│ Neo4j 数据库 neo4j · 工作区 lightrag                     │
│ MinIO bucket apptest-bucket-lightrag（不可用）           │
└─────────────────────────────────────────────────────────┘
```

### 4.2 文档切分

```
┌ 文档切分 ───────────────────────────────────────────────────────────┐
│                                                                     │
│  切分方式                                                           │
│  ┌───────────────────────────────┐ ┌───────────────────────────────┐│
│  │ ● 迅速切分（固定 token）  ⚙  │ │ ○ AI 辅助切分（语义边界） ⚙  ││
│  │   单片 [1200] token           │ │   单片上限 [1500] token       ││
│  │   重叠 [100] token            │ │   最短片长 [200] 字符         ││
│  └───────────────────────────────┘ └───────────────────────────────┘│
│  ⚙ 打开「设置 → 切分」或「设置 → AI 切分」                          │
│                                                                     │
│  ┌ 解析 ───────────────────────────────────────────────────────────┐│
│  │ ☐ 使用 MinerU 解析    方式 [auto ▾]   语言 [ch ▾]               ││
│  │   ☑ 公式  ☑ 表格  ☑ 图片分析      [下载解析包]                  ││
│  │  ⓘ MinerU 只支持 PDF/图片/Office；md/txt 始终本地解析           ││
│  └─────────────────────────────────────────────────────────────────┘│
│                                                                     │
│  ┌ 问答对 ─────────────────────────────────────────────────────────┐│
│  │ ☐ 生成问答对      每片 [3] 对   ⚙                               ││
│  │  ⓘ 每片一次模型调用，目标 3 对、允许更少                         ││
│  └─────────────────────────────────────────────────────────────────┘│
│                                                                     │
│  ┌─────────────────────────────────────────────────────────────────┐│
│  │  拖拽文件到此处，或点击选择（pdf / docx / md / 图片…）           ││
│  └─────────────────────────────────────────────────────────────────┘│
│  [ 上传并切分 ]        已提交 guide.pdf · 预计 14 片                │
│                                                                     │
├ 切分任务 ───────────────────────────────────────────────────────────┤
│ 文件        状态    进度              片数  问答对  解析      操作    │
│ guide.pdf   已切分  ██████████ 14/14  14    42      MinerU   [切片][下载][入库][删除]│
│ notes.md    切分中  ██████░░░░ 8/14   –     –       本地     [查看]  │
│ big.pdf     失败    ██░░░░░░░░ 3/20   –     –       MinerU   [重试][日志]│
└─────────────────────────────────────────────────────────────────────┘
```

交互要点：

- 齿轮 = 跳转 `#/settings?focus=chunking|ai-chunking|qa`，设置页滚动到对应分组并高亮，不是弹窗。
- 任务行操作：`[切片]` 打开切片预览抽屉（分页 + 单片刻按需下载）；`[下载]` 下载 ZIP（`chunks.md`、`chunks.jsonl`、`text.txt`、`manifest.json`）；`[入库]` 跳到入库页并预选该文档；`[删除]` 同时清理暂存目录。
- 切分阶段不写任何数据库，甚至不要求 Milvus/Neo4j 可达。

### 4.3 文档入库

```
┌ 文档入库 ────────────────────────────────────────────────────────────┐
│                                                                      │
│  选择已切分文档                                                       │
│  ┌──────────────────────────────────────────────────────────────────┐│
│  │ ☑ guide.pdf   14 片 · 固定切分 · 2026-12-10                      ││
│  │ ☑ notes.md     8 片 · AI 切分   · 2026-12-10                     ││
│  └──────────────────────────────────────────────────────────────────┘│
│                                                                      │
│  写入目标                                                            │
│  ┌──────────────────────────────────────────────────────────────────┐│
│  │ ☐ MinIO 源文档                                                    ││
│  │    bucket [apptest-bucket-lightrag          ]  ⚠ 网关维护中      ││
│  │                                                                  ││
│  │ ☑ Milvus 向量                                                     ││
│  │    数据库 [apptest_database      ▾]  工作区前缀 [lightrag]        ││
│  │    实际 collection：lightrag_chunks_bge_m3_1024d（只读）          ││
│  │                                                                  ││
│  │ ☑ Neo4j 图谱                                                      ││
│  │    数据库 [neo4j                 ▾]  工作区前缀 [lightrag]        ││
│  └──────────────────────────────────────────────────────────────────┘│
│  ⓘ 修改数据库名会重建对应引擎，下一次入库生效，进行中的任务先完成。    │
│  ⓘ 未勾选 Neo4j 时只写向量；未勾选 Milvus 时 Neo4j 仅写图谱，         ││
│    需后续重建向量才能检索。                                           ││
│                                                                      ││
│  [ 写入所选存储 ]      已选 2 个文档 · 2 个目标                       ││
│                                                                      ││
├ 入库任务 ────────────────────────────────────────────────────────────┤
│ 文件        状态     进度              MinIO  Milvus  Neo4j   操作    │
│ guide.pdf   已完成   ██████████ 14/14  –      ✓       ✓     [查看]  │
│ notes.md    部分失败 ████████░░ 6/8    –      ✓       ✗     [重试]  │
└──────────────────────────────────────────────────────────────────────┘
```

交互要点：

- Milvus 数据库下拉来自 `GET /api/ingest/targets`（实时 `list_databases()`）；允许手输新库名，提交时校验。
- collection 名不可编辑：LightRAG 固定拼 `<workspace>_<namespace>_<model>_<dim>d`，UI 实时显示解析结果，避免「填了不生效」。
- Neo4j 数据库下拉来自 `SHOW DATABASES` 可用子集；不可达时降级为文本框。
- MinIO 目标在网关恢复前禁用，tooltip 说明原因；不勾选时切片只留在本地暂存区。

### 4.4 知识图谱

移植 LightRAG `GraphViewer`：

- 左：实体标签搜索、热门标签、节点详情。
- 中：sigma 力导向图，缩放、拖拽、点击展开。
- 右：选中实体的描述、关联关系、来源文档。
- 数据源改成 `/api/graph/labels/popular`、`/api/graph/labels/search`、`/api/graph/subgraph`。

### 4.5 问答

保留现有多轮会话能力，改为 React 实现：

- 左栏会话列表（localStorage 持久化）。
- 主区消息流，Markdown 渲染后 `rehype-sanitize`。
- 右栏检索设置：引擎（原生 / LightRAG）、LightRAG 模式、top_k、模型、温度。
- 来源区显示文档名、页码、章节；LightRAG 额外显示命中实体。

### 4.6 文档转换

现有 MinerU 批量转换页迁移：

- 批量选择 → 转换任务 → 预览（标题结构 + Markdown）→ 下载 ZIP → 跳转入库。
- 与切分页的「使用 MinerU 解析」共用同一份 MinerU 配置，避免两套参数。

### 4.7 Token 用量

现有页面迁移：汇总卡片、按模型统计、最近调用表、错误日志。

### 4.8 设置

单页多分组，锚点可定位（`#/settings?focus=...`）：

```
设置
├ 切分（固定 token）
│   默认单片 token [1200]   默认重叠 [100]
├ AI 辅助切分
│   语义模型 [deepseek-chat]   分析窗口 [3000] 字符
│   单片上限 [1500] 字符   最短片长 [200] 字符
│   并发窗口数 [3]   ☑ 失败回退固定切分
├ 问答对
│   每片对数 [3]   问答模型 [deepseek-chat]
│   并发生成数 [3]   ☑ 问题去重   ☑ 剔除拒答
├ MinerU
│   地址（只读，来自 .env）  backend [pipeline]  method [auto]
│   语言 [ch]   ☑ 公式  ☑ 表格  ☑ 图片分析
│   超时 [900] 秒   ☑ 失败回退本地解析
├ 入库默认
│   MinIO bucket [apptest-bucket-lightrag]
│   Milvus 数据库 [apptest_database]   工作区前缀 [lightrag]
│   Neo4j 数据库 [neo4j]              工作区前缀 [lightrag]
└ 模型
    chat / embedding 选择器（沿用现有接口）
```

---

## 5. 前端工程约定

### 5.1 类型与 API 层

- `api/types.ts` 手写 DTO，与 Pydantic 模型逐字段对应；字段名保持 `snake_case`，不引入映射层。
- 每个端点一个函数，返回已解析的类型；错误统一抛 `ApiError { status, message, detail }`。
- 可选增强：`npm run gen:types` 用 `openapi-typescript` 从运行中的 `/openapi.json` 生成类型，CI 里对比手写文件防止漂移。首版不强制。

### 5.2 轮询

TanStack Query 的 `refetchInterval` 只对「有活动任务」的查询开启：

```ts
useQuery({
  queryKey: ['jobs', 'split'],
  queryFn: () => api.listJobs('split'),
  refetchInterval: q => (q.state.data?.some(job => job.status === 'running') ? 1500 : false),
})
```

任务结束后自动停止轮询，避免空闲页面持续打请求。

### 5.3 安全

- 模型输出、切片正文一律经 `react-markdown` + `rehype-sanitize` 渲染，禁止 `dangerouslySetInnerHTML`。
- 下载走 `fetch → blob → URL.createObjectURL`，文件名来自后端 `Content-Disposition`，前端只做解码与兜底。

### 5.4 可访问性

- 所有表单控件有 `<label>` 关联；图标按钮有 `aria-label`。
- 页面切换后焦点移到 `h1`；对话框使用 Radix 的焦点陷阱。
- 状态徽标不只靠颜色，附文字。

---

## 6. 后端架构

### 6.1 LightRAG 运行时

新增 `rag_workbench/services/lightrag_runtime.py`：

```python
def ensure_importable() -> str:
    """Make `import lightrag` resolve to the checkout when it is not installed."""
```

- 优先使用已安装包；未安装时把 `PROJECT_ROOT/LightRAG` 插入 `sys.path`。
- 在 `lightrag_engine`、`chunking`、`lightrag_ingest` 的导入点之前调用。
- 移除 `pyproject.toml` 的 `lightrag` extra；`scripts/slim_lightrag.sh` 删除 `lightrag_webui/`、`lightrag/api/`、`tests/`、`examples/`、`docs/`、`scripts/`、`reproduce/`，保留 `lightrag/` 运行时模块。
- 测试用 `conftest.py` 会话级调用一次；`pytest.importorskip("lightrag")` 继续有效。

### 6.2 切分

`services/chunking.py` 增加方法维度：

```python
def chunk_document(document, *, method="fixed", chunk_size=None,
                   chunk_overlap=None, ai_options=None,
                   progress=None) -> list[Chunk]
```

| method | 实现 |
|---|---|
| `fixed` | 现有 `split_lightrag`（LightRAG 的 `chunking_by_fixed_token`） |
| `ai` | 新增语义切分，见 6.3 |

`Chunk` 增加 `start` / `end`（原文偏移，AI 切分必填，固定切分可空）。

manifest 增加：
`chunker`、`semantic_model`、`boundaries`、`dropped_anchors`、`fallback`、`llm_calls`、`parse_engine`。

### 6.3 AI 辅助切分

核心原则：**模型只指出断开位置，正文永远从原文截取**。

流程：

1. 按 Markdown 标题分段；超过窗口的段再按空行切成 ~3000 字符的窗口（仅作为模型上下文）。
2. 每个窗口一次 `registry.chat`，`response_format={"type":"json_object"}`，`task="chunking"`。
3. 模型返回 `{"boundaries":[{"anchor":"连续 12–20 字原文","title":"...","confidence":"high|low"}]}`。
4. 后端 `text.find(anchor, start=窗口起点)` 定位绝对偏移；未命中丢弃并计 `dropped_anchors`。
5. 偏移排序去重（相邻 <20 字符视为一处）→ 按偏移截取原文。
6. 超单片上限：用固定切分器二次切；短于下限：与相邻片合并。
7. 模型失败/JSON 无法解析：整任务回退 `fixed`，manifest 记 `fallback="fixed"`，任务状态仍是成功但带提示。

解析兜底顺序：`json.loads` → `json_repair.loads` → 正则取首个 `{...}`。

成本预估：上传前按「窗口数」显示预计调用次数；短章节不调用。

### 6.4 预切片如何进入 LightRAG

固定切分无需特殊处理：LightRAG 的 `F` 策略与 `split_lightrag` 使用同一 tokenizer 与同一限制，切片天然一致。

AI 切分必须让 LightRAG 使用我们的切片，否则「下载的」与「入库的」不是同一份文档。做法：

- 引擎构造时传入 `chunking_func=registry.dispatch`。
- 入库时以 `process_options="C"`（跳过图谱时 `"C!"`）入队；LightRAG 在 `C` 下调用 `chunking_func` 的旧签名。
- `registry` 为进程内映射：`sha256(规范化文本) → 切片列表`。回调命中即返回规范化的 `[{tokens, content, chunk_order_index}]`，未命中退回固定切分。
- 注册表条目在入库结束后删除，并设 10 分钟过期兜底；同一份文本重复入库得到同一份切片，行为幂等。
- 不使用 `ainsert_custom_chunks`：该接口把 `file_path` 写死为 `unknown_source`，会丢失引用来源。

### 6.5 MinerU

- 切分页的勾选是显式开关，覆盖 `parse_document` 的「按扩展名自动判断」。
- 不支持的扩展名（md/txt 等）勾选无效，UI 置灰并说明。
- `parse_with_mineru(..., capture=True)` 保存原始产物到 `data/staging/<doc_id>/parse/`：`markdown.md`、`content_list.json`、`images/`、`parse.zip`。
- 新增 `GET /api/split/documents/{doc_id}/parse.zip` 下载。

### 6.6 问答对

- 对文档的每一片调用一次模型，`task="qa"`，`response_format={"type":"json_object"}`。
- Prompt 约束：只依据该片、问题可独立回答、问题不重复、只输出 JSON。
- 目标 X 对、允许更少；切片 < 200 字符时最多 1 对；模型返回超出数量则截断。
- 校验：问题 8–300 字、答案 ≥10 字、剔除以「无法回答/资料不足」开头的拒答、答案须与切片有字符重叠。
- 归一化去重（去空白、标点、大小写）。
- 存储：`data/staging/<doc_id>/qa/qa.jsonl`、`qa.csv`、`manifest.json`；元数据进 `qa_runs` 表。
- 下载：ZIP（`qa.jsonl` + `qa.csv` + `manifest.json`）。
- 并发：`ThreadPoolExecutor(max_workers=QA_WORKERS)`，与转换池隔离。

### 6.7 入库与引擎池

存储目标是独立勾选项：

| MinIO | Milvus | Neo4j | profile | 行为 | 检索可用 |
|---|---|---|---|---|---|
| ✓ | ✓ | ✓ | `full` | 全管线 | ✓ |
| ✓ | ✓ | ✗ | `vectors` | `skip_kg=True` | ✓（naive/mix） |
| ✓ | ✗ | ✓ | `graph` | `NoopVectorDBStorage` + 抽图谱 | ✗（需重建向量） |
| ✓ | ✗ | ✗ | `archive` | 只存原件与切片 | — |
| ✗ | ✓ | ✓ | `full` | 同上，不写 MinIO | ✓ |
| ✗ | ✓ | ✗ | `vectors` | 同上 | ✓ |
| ✗ | ✗ | ✓ | `graph` | 同上 | ✗ |
| ✗ | ✗ | ✗ | — | 拒绝（422） | — |

引擎池：

```python
key = (profile, milvus_database, neo4j_database, workspace)
```

- 每个 key 一个 `LightRAGEngine`，工作目录 `data/lightrag/<profile>/<milvus_db>-<neo4j_db>/<workspace>`，避免不同 profile 共用 JSON KV 的单写者文件。
- 构造期需要临时设置环境变量：`MILVUS_DB_NAME`、`NEO4J_DATABASE`、`MILVUS_WORKSPACE`、`NEO4J_WORKSPACE`。LightRAG 在存储构造时读取这些变量，因此**引擎创建必须串行**：一把全局锁内设置环境变量 → 构造 → `initialize_storages()` → 恢复环境变量。
- 池上限 6 个 key，LRU 淘汰；淘汰时 `finalize_storages()` 并停止其事件循环线程。
- `get_engine()` 保留，返回默认 profile 的引擎，供问答与图谱页使用。
- 文档行记录 `ingest_profile` 与 `milvus_database` / `neo4j_database`，删除时用同一个 profile 路由，保证 `doc_status` 能找到对应记录。

已知限制（需在 UI 中提示）：

- 不同 profile 的 `doc_status` 分开存放，但 Milvus collection 相同（由 workspace/模型/维度决定），切片本身是共享的。
- `graph` profile 使用 `NoopVectorDBStorage`，写入后图谱可浏览，但向量检索不可用，需要重建向量。

### 6.8 本地暂存区

```
data/staging/<doc_id>/
  source.<ext>
  chunks.jsonl
  chunks.md
  text.txt
  manifest.json
  qa/qa.jsonl
  parse/parse.zip
```

- 切分只写本地，不依赖 Milvus / Neo4j / MinIO / MCP 网关。
- 入库时按勾选把原件与切片推到 MinIO；未勾选则留在本地。
- `chunksets` 的读写抽象为后端接口：`LocalBackend`（默认）与 `MinioBackend`（现有实现）。
- 删除文档时整目录删除。

### 6.9 配置一致性修正

当前 `.env` 中工作台用 `MILVUS_DATABASE=apptest-database`，网关用 `apptest_database`，LightRAG 读 `MILVUS_DB_NAME`。三个名字并存会造成「连上但看不到数据」。

统一方案：

- 工作台配置只保留 `MILVUS_DATABASE`。
- 构造 LightRAG 前由运行时把它映射为 `MILVUS_DB_NAME`。
- 启动时校验：网关健康检查返回的数据库名与配置不一致则记录警告并在总览页提示。
- 迁移时把 `apptest-database` 改为 `apptest_database`，与网关对齐。

---

## 7. 数据模型

### 7.1 `documents` 新增列

| 列 | 类型 | 说明 |
|---|---|---|
| `chunker` | TEXT | `fixed` / `ai` |
| `parse_engine` | TEXT | `local` / `mineru` |
| `staging_key` | TEXT | 本地暂存目录相对路径 |
| `qa_pairs` | INTEGER | 已生成问答对数量 |
| `ingest_profile` | TEXT | 最近一次入库的 profile |
| `milvus_database` | TEXT | 入库时的 Milvus 数据库 |
| `neo4j_database` | TEXT | 入库时的 Neo4j 数据库 |

保留 `engine` 列用于历史文档与问答路由；新文档固定为 `lightrag`（archive profile 除外，记为 `none`）。

### 7.2 新表

```sql
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- split | ingest | qa
  status TEXT NOT NULL,            -- queued | running | completed | partial | failed
  params TEXT NOT NULL DEFAULT '{}',
  result TEXT NOT NULL DEFAULT '{}',
  message TEXT NOT NULL DEFAULT '',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE job_items (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  status TEXT NOT NULL,            -- queued | running | completed | failed
  message TEXT NOT NULL DEFAULT '',
  progress_done INTEGER NOT NULL DEFAULT 0,
  progress_total INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE TABLE job_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  key TEXT NOT NULL,               -- parse | split | qa | minio | milvus | neo4j
  status TEXT NOT NULL,            -- processing | completed | skipped | failed
  message TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_job_items_job ON job_items(job_id);
CREATE INDEX idx_job_steps_job ON job_steps(job_id);
```

`ingest_tasks` 保留一个版本只读，供旧接口查询；新页面使用 `jobs`。

---

## 8. API 契约

### 8.1 切分

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/split/jobs` | multipart：`files[]`、`chunker`、`chunk_size`、`chunk_overlap`、`ai_*`、`use_mineru`、`mineru_*`、`qa_pairs`、`qa_model` |
| GET | `/api/split/documents/{doc_id}/chunks?offset&limit` | 分页切片 |
| GET | `/api/split/documents/{doc_id}/chunks.zip` | 切片 ZIP |
| GET | `/api/split/documents/{doc_id}/parse.zip` | MinerU 原始包 |
| DELETE | `/api/split/documents/{doc_id}` | 删除文档与暂存目录 |

### 8.2 问答对

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/qa/jobs` | `{doc_ids, pairs_per_chunk, model}` |
| GET | `/api/qa/documents/{doc_id}/download` | 问答对 ZIP |
| GET | `/api/qa/documents/{doc_id}/pairs?offset&limit` | 预览 |

### 8.3 入库

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/ingest/targets` | 解析后的实际名称与可达性 |
| POST | `/api/ingest/jobs` | `{doc_ids, targets:{minio,milvus,neo4j}}`，每个目标含 `enabled` 与名称字段 |
| DELETE | `/api/ingest/documents/{doc_id}` | 按记录的 profile 删除索引 |

`POST /api/ingest/jobs` 请求体示例：

```json
{
  "doc_ids": ["a1", "b2"],
  "targets": {
    "minio":  {"enabled": false, "bucket": "apptest-bucket-lightrag"},
    "milvus": {"enabled": true,  "database": "apptest_database", "workspace": "lightrag"},
    "neo4j":  {"enabled": true,  "database": "neo4j",              "workspace": "lightrag"}
  }
}
```

### 8.4 任务

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/jobs?kind=&limit=` | 任务列表（含 items 摘要） |
| GET | `/api/jobs/{id}` | 任务详情 + items + steps |
| POST | `/api/jobs/{id}/retry` | 重试失败项 |

### 8.5 设置

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/settings/groups` | 全部分组与当前值 |
| PUT | `/api/settings/{group}` | 写入 `app_settings`；`group ∈ chunking, ai-chunking, qa, mineru, ingest, models` |

### 8.6 保留的既有接口

`/api/chat`、`/api/embed`、`/api/config`、`/api/health*`、`/api/usage`、`/api/logs/recent-errors`、`/api/graph/*`、`/api/conversions/*`、`/api/storage*`、`/api/documents`（列表）、`/api/engines` 保持不变，新前端直接使用。

`POST /api/documents`、`/materialize`、`/chunkset*`、`/api/ingest-tasks*` 标记为 deprecated，保留一个版本，内部转调新服务。

---

## 9. 配置项（`.env` 新增）

```ini
# ---------------------------------------------------------------- 切分
AI_CHUNK_MODEL=                      # 空 = 使用 CHAT_MODEL
AI_CHUNK_WINDOW_CHARS=3000
AI_CHUNK_MAX_CHARS=1500
AI_CHUNK_MIN_CHARS=200
AI_CHUNK_WORKERS=3
AI_CHUNK_FALLBACK_FIXED=true

# -------------------------------------------------------------- 问答对
QA_MODEL=
QA_PAIRS_PER_CHUNK=3
QA_WORKERS=3
QA_MAX_PAIRS_PER_CHUNK=10

# --------------------------------------------------------------- 暂存
STAGING_DIR=data/staging

# --------------------------------------------------------------- 入库
LIGHTRAG_ENGINE_POOL_SIZE=6
```

现有 `MILVUS_DATABASE` 成为唯一 Milvus 数据库来源；新增校验，不再直接读 `MILVUS_DB_NAME`。

---

## 10. 迁移与兼容

| 对象 | 处理 |
|---|---|
| 已入库 native 文档 | 保留可检索；切分页不再提供 native 选项 |
| 已入库 lightrag 文档 | 正常；`ingest_profile` 回填为 `full` |
| `chunksets/` 中的旧切片 | 读取时支持；写入统一走暂存区 |
| 旧 `web/` | 保留在 `/legacy` 一个版本，随后删除 |
| 旧 API | 保留一个版本，返回 `Deprecation` 头 |
| `ingest_tasks` | 只读保留；新任务写 `jobs` |
| `LightRAG` extra | 从 `pyproject.toml` 删除；文档改说明运行时路径 |
| `AGENTS.md` | 更新前端构建、LightRAG 导入规则、新增端点与数据表 |
| `README.md` / `README.en.md` | 同步新流程与构建命令 |

---

## 11. 测试策略

后端（pytest）：

- `test_lightrag_runtime.py`：优先已安装包、回退 checkout、缺失时明确报错。
- `test_chunking_ai.py`：锚点定位、未命中丢弃、边界合并、超长二次切、JSON 兜底、回退固定切分。模型全部 stub。
- `test_qa.py`：数量上限、短切片减量、拒答过滤、去重、部分失败继续、ZIP 内容。
- `test_ingest_targets.py`：8 种组合的 profile 解析；三种都关闭时 422；图库独占时的警告标记。
- `test_engine_pool.py`：key 维度、LRU 淘汰、环境变量设置/恢复、构造期串行。
- `test_staging.py`：写入/读取/删除、与 MinIO 后端的切换。
- `test_api_surface.py`：新端点快照；旧端点仍存在。
- `test_jobs.py`：任务状态机、items/steps 聚合、重试。

前端（Vitest）：

- 切分页：切换切分方式时参数区联动、齿轮跳转、上传参数组装。
- 入库页：三目标互斥提示、数据库下拉降级、collection 只读展示。
- 任务轮询：活动时 1.5s、空闲时停止。
- Markdown 安全：`<script>` 被剥离。

不依赖 rag_mcp：所有存储调用以 fake 注入；MinIO 相关用例标记 `skip` 直到网关恢复。

---

## 12. 实施阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | `lightrag_runtime` + 移除 extra + `slim_lightrag.sh` | 无安装也能 `import lightrag`；测试通过 |
| P1 | 暂存区 + `documents` 迁移 + `jobs` 表 | 切分结果落本地，DB 迁移幂等 |
| P2 | 切分服务（fixed + AI）+ manifest 扩展 | AI 切分锚点定位测试通过 |
| P3 | 引擎池 + 预切片注册表 + 入库服务 | 8 种目标组合的单元测试通过 |
| P4 | 问答对服务 + 端点 | 生成、去重、ZIP 下载 |
| P5 | MinerU 原始包 + 下载 | 解析包可下载 |
| P6 | 新 API（split/ingest/qa/jobs/settings）+ 旧接口转调 | OpenAPI 快照测试 |
| P7 | 前端骨架：构建、路由、设计 token、API 层 | `npm run build` 产出可被 FastAPI 托管 |
| P8 | 页面：切分、入库、设置 | 端到端（无 MinIO）走通 |
| P9 | 页面：图谱、问答、转换、用量、总览 | 全站可用 |
| P10 | 文档、`.env.example`、AGENTS、README | 文档一致 |
| P11 | 真实环境验证（网关恢复后） | MinIO 目标、全链路 |

P0–P6 不依赖前端与 rag_mcp，可独立验证。

---

## 13. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| LightRAG 读进程环境变量决定库名 | 并发构造引擎会串库 | 全局构造锁，设置→构造→恢复 |
| 引擎池多实例 | 内存、连接数增加 | 上限 6、LRU、空闲淘汰 |
| `graph` profile 检索不可用 | 用户误以为已可检索 | 入库前警告 + 总览标记「需重建向量」 |
| AI 切分成本与质量波动 | 费用、切片不稳定 | 预估调用数、锚点校验、失败回退 |
| 锚点定位失败 | 边界被丢弃 | 计 `dropped_anchors` 并在任务详情展示 |
| C 回调竞态 | 切片串片 | 内容哈希键 + 入库串行锁 + 惰性过期 |
| 前端重写工作量大 | 交付周期 | 分阶段，P8 先交付两个核心页 |
| 构建产物与环境 | 部署多一步 Node | 文档化 `npm ci && npm run build`，缺失时回退旧 UI 并告警 |
| rag_mcp 维护 | MinIO 不可用 | 本地暂存为主，目标禁用并提示 |

---

## 14. 待确认问题

1. **React 还是 Vue**：本方案选 React（可复用 LightRAG 的图谱与组件）。若坚持 Vue，需要额外重写图谱与检索页，工期增加约一周。
2. **旧 `web/` 是否保留 `/legacy`**：建议保留一个版本便于对照，之后删除。
3. **`graph` profile（只入库 Neo4j、不写 Milvus）是否保留**：保留则界面需要显著警告「写入后无法检索，需重建向量」；也可以改为「勾选 Neo4j 时强制写入 Milvus」。
4. **问答对导出格式**：本方案为 ZIP（JSONL + CSV + manifest）。若只需要单一 JSONL，可去掉 CSV 与 manifest。
5. **切分页是否需要「切分后自动生成问答对」以外的批量操作**：例如对已有切片补生成问答对、批量删除切片。当前设计支持补生成，未提供批量删除。
6. **MinerU 解析包保留多久**：当前设计随文档保留，删除文档时清理。是否需要单独的保留天数策略。
7. **构建产物是否随发布提交**：本方案不提交，部署时构建。若目标环境没有 Node，需要改为提交产物。
