# 运维手册（环境配置与评估脚本）

> 从 AGENTS.md 拆出（2026-12-26）。**注意区分「代码默认值」与「本地 .env 实际取值」**——
> 两者不一致处已在注释中标注，排障时以实际 .env 为准。

## 环境配置

> 下列为**代码默认值**口径；本地开发实际取值见 `backend/.env`（gitignored）。
> 完整模板：`backend/.env.example`（开发）与 `deploy/.env.production.example`（生产）。
> 管理员可用 `GET /api/config/effective` 查看无密钥有效配置快照 + 启动诊断。

```env
# LLM（OpenAI 兼容 Provider 可切换）
# 代码默认 StepFun；本地开发实际走本机 Magpie 网关：
#   AI_BASE_URL=http://127.0.0.1:3425/v1  AI_MODEL=group/flash-easy
AI_API_KEY=...
AI_BASE_URL=https://api.stepfun.com/v1
AI_MODEL=step-3.7-flash
LLM_CONCURRENCY=3

# 运行时（本地开发）
PORT=3600                        # Windows 保留端口段 2928-3027 含 3000，会 EACCES
DATABASE_BACKEND=sqlite          # 无 MySQL 时；关系数据默认 mysql
VITE_API_PROXY_TARGET=http://localhost:3600   # vite 代理目标（前端 env）

# LLM 评测（独立 Key，不抢生产配额）
JUDGE_API_KEY=...
JUDGE_BASE_URL=https://api.stepfun.com/step_plan/v1
JUDGE_MODEL=step-3.5-flash

# 结构化决策（JEV，默认开启；未配 Key 自动空转回退基线路由）
JEV_DECISION_ENABLED=true        # 只有显式 false 才关闭
JEV_DECISION_MODE=enforce        # 未指定时默认；本地 .env 现用 enforce（2026-12-23 由 shadow 切来）
JEV_API_KEY=...
JEV_DECISION_ENDPOINT=https://tokenrhythm.studio/v1/decision
JEV_DECISION_MODEL=NeoHorse-Jev-4B
JEV_DECISION_TIMEOUT_MS=3000     # 本地实测 337ms/冷启动 732ms，1500 太紧会 JEV_TIMEOUT
JEV_DECISION_MIN_CONFIDENCE=0.55
JEV_DECISION_UNAVAILABLE_COOLDOWN_MS=300000   # 403 灰度未放量后的冷却

# Embedding（默认本地 ONNX；remote 走 OpenAI 兼容 /embeddings，需与 collection 维度一致）
EMBEDDING_PROVIDER=local
EMBEDDING_MODEL=Xenova/bge-small-zh-v1.5
EMBEDDING_DIMENSIONS=512
EMBEDDING_SPARSE_IDF=true        # BM25 idf + 长度归一化；改动需全量重索引

# 向量库（Qdrant 独立服务，唯一后端；文件持久化版已移除）
QDRANT_URL=http://localhost:6333   # 本地 .env 实际用 6443（Hyper-V 保留段 6331-6430 挡住 6333，见第 47 轮）
# 混合检索融合权重（通道内归一化默认开启，RAG_FUSION_NORM=false 回退）
RAG_VECTOR_WEIGHT=0.6
RAG_SPARSE_WEIGHT=0.4
# 多查询变体合并的 RRF 常数（代码默认 60；本地 .env 用 10）
RAG_RRF_K=60

# RAG 参数
RAG_VECTOR_TOP_K=50
RAG_RERANK_TOP_K=10
# 自适应截断的断崖检测口径（2026-12-19）：knee=曲线上最大落差处截断（默认）；
# first=第一处超过 0.05 落差即截断（历史行为，会切掉仍高置信的事实段，仅回退用）
RAG_CLIFF_MODE=knee
RAG_MAX_CONTEXT_LENGTH=6000

# 运行时引用校验（防幻觉兜底，2026-08-24）
RAG_GROUNDING_ENABLED=true
RAG_GROUNDING_MIN_SUPPORT=0.35   # 句子判定"已溯源"的 bigram 覆盖率阈值

# faithfulness 硬门禁（2026-09-28）：off=仅标注（默认）/ warn=警示条 / enforce=拦截替换拒答文案
RAG_FAITHFULNESS_GATE=off
RAG_FAITHFULNESS_GATE_MIN_COVERAGE=0.35  # 整篇回答溯源句占比低于该值触发门禁

# 请求级 LLM 成本硬门禁（2026-09-28）：超限后该请求后续 LLM 调用 fail-closed
COST_GATE_ENABLED=true
COST_GATE_MAX_LLM_CALLS=16
COST_GATE_MAX_TOTAL_TOKENS=120000

# 运行时（2026-10-21）
READINESS_REQUIRE_EMBEDDING_MODEL=true # embedding 模型加载失败时 /api/ready 返回 503；本地无模型开发设 false
SHUTDOWN_DRAIN_TIMEOUT_MS=25000 # SIGTERM 后等待进行中 SSE 流的最长时间（compose stop_grace_period 需更大）

# 跨文档问题分解（对比/列举类拆实体级子查询扩召回）
RAG_QUERY_DECOMPOSE_ENABLED=true
RAG_DECOMPOSE_MAX_SUB_QUERIES=3

# 入库清洗与去重（页眉页脚清洗 + Prompt injection 过滤 + 乱码闸门 + 内容 hash 去重）
DOC_SANITIZE_ENABLED=true
DOC_SANITIZE_WARN_UNK_RATIO=0.03
DOC_SANITIZE_REJECT_UNK_RATIO=0.15
DOC_CLEAN_ENABLED=true           # 页眉页脚清洗（规则法正则 + 位置法跨页重复行）
DOC_CLEAN_MIN_PAGES=3            # 位置法最小分页数
DOC_CLEAN_REPEAT_RATIO=0.3       # 页眉/页脚候选行的跨页重复占比阈值
DOC_DEDUP_ENABLED=true
DOC_ADAPTIVE_CHUNKING=true       # 场景化子块切割（FAQ 整条/表格/列表条目）；false 回退 25 字符句子包
DOC_MAX_PARENT_CHARS=3000        # 超长父段二次切分上限（2026-12-21）；改动需全量重索引

# 知识图谱（第 48 轮，2026-12-26）
KG_ENABLED=true                  # 总开关：false 时图谱页不可用、文档删除不再联动清图
KG_SEMANTIC_DRAFT=true           # LLM 语义补边草稿；false 时重建只跑确定性层，零 Token
KG_RAG_GATE=true                 # 对话 RAG 三态闸门；JEV graph 路由优先使用，未命中回退 Qdrant
# ⚠️ 2026-12-31 背靠背评测非劣性失败（Graph Recall 87.5% vs Qdrant 90.6%，MRR 0.875 vs 0.906）；
#    2027-01-01 按产品决策默认开启，须监控 found 误锚定；设 false 可关闭图谱闸门。

# LLM-as-judge 评测（独立 Key；双判抽样量化 judge 一致性）
JUDGE_DOUBLE_JUDGE_RATIO=0.1     # 每 10 条抽 1 条复判，两次四指标差均 ≤0.1 判一致；0 关闭

# Prometheus 抓取端点（默认关；抓取方放外部 Prometheus / Grafana Cloud，2G 小主机不本地塞监控栈）
METRICS_PROMETHEUS_ENABLED=false
METRICS_PROMETHEUS_TOKEN=        # 设置后抓取需 Bearer token（或 ?token=）；本地留空即可

# OpenTelemetry traces（OTLP http/protobuf 导出）：设置 OTEL_EXPORTER_OTLP_ENDPOINT 即启用，
# 关闭时零 SDK 加载、零 span 开销；手动埋点 HTTP 根 span / RAG 阶段 / LLM 调用（gen_ai.*）
OTEL_EXPORTER_OTLP_ENDPOINT=     # 如 Grafana Cloud / Uptrace 的 OTLP http 端点
OTEL_SERVICE_NAME=wuli-elf-backend
OTEL_TRACING_ENABLED=true        # 保留端点变量时显式关闭用 false

# Qdrant 调优
QDRANT_PAYLOAD_INDEX=true        # docId/category 关键词索引（幂等）
QDRANT_QUANTIZATION=             # 置 int8 开启标量量化（存量 collection 需重建后全量生效）

# Provider 解耦（2026-10-27）：OCR / judge / TTS 可各自绑定，留空回退 AI_BASE_URL / AI_API_KEY
JUDGE_BASE_URL=https://api.stepfun.com/step_plan/v1
OCR_BASE_URL=https://tokenrhythm.studio/v1
OCR_API_KEY=...
STEPFUN_API_KEY=...
STEPFUN_AUDIO_BASE_URL=https://api.stepfun.com/step_plan/v1

# OCR / 视觉识别（扫描件 PDF 与图片表格）：代码默认 StepFun step-1o-turbo-vision，
# 本地 .env 实际用 tokenrhythm qwen3.8-flash（OCR_BASE_URL/OCR_API_KEY 独立绑定）
OCR_ENABLED=true
OCR_MODEL=step-1o-turbo-vision
OCR_DETAIL=low          # low≈169 token/图；表格细节切 high（按图大小计费）
OCR_MAX_PAGES=30        # 扫描 PDF 识别页数上限（成本闸门）
OCR_CONCURRENCY=2       # 页级识别并发上限（本地 .env 用 4：表格重建 16 页需 ~65s，并发 2 会超解析超时）
FILE_PARSE_TIMEOUT_MS=120000  # 上传解析 Worker 超时；本地 .env 用 300000（表格重建长任务）
OCR_PDF_MIN_CHARS=30    # pdf-parse 提取文本低于该阈值判定扫描件 → OCR 兜底
OCR_TABLE_ENABLED=true  # 文本型 PDF 表格页检测 + 按页 OCR 重建 Markdown 表格（复用视觉模型，仅命中页计费）
```

## 评估脚本

```bash
cd scripts/rag-eval

# 检索评测（需设置 RAG_EVAL_COOKIE；后端非 3000 端口时同时设 BACKEND_URL）
BACKEND_URL=http://127.0.0.1:3600 RAG_EVAL_COOKIE="auth_token=..." node eval-retrieval.js

# 新数据集检索/规则评测
# ⚠️ 用 DATASET_PATH 环境变量指定数据集；runRetrievalEval 的 datasetPath 参数不生效（脚本只读 DATASET_PATH）
DATASET_PATH=dataset/full-coverage-qa.json RAG_EVAL_COOKIE="auth_token=..." node eval-retrieval.js

# 语料重入库（按清单重建确定性 ID 文档；先演练核对计划，--write 执行）
npm run eval:corpus-reingest
npm run eval:corpus-reingest -- --write
npm run eval:corpus-check          # 清单 ↔ 知识库 ↔ 数据集三方对齐校验

# Agent 路由评测（Phase 1 零成本离线；Phase 2 走真实链路）
node eval-agent.cjs
node eval-agent.cjs --with-llm
```

> Cookie 可省：脚本会用 `backend/.env` 的 `JWT_SECRET` 铸 admin JWT（`reingest-corpus.mjs` 的 `mintAdminCookie`）。
> 本地 curl 后端要加 `--noproxy '*'`（Clash 代理会拦截 localhost 请求，表现为 502/端口未监听的假象）。

## 图谱闸门 A/B

`graph-gate-ab.cjs` 在独立临时 SQLite 与临时 Qdrant collection 中重建清单语料，直接调用真实
`RagService.localSearchChat(..., { retrieveOnly: true })`，不启动 Express、不调用生成模型。
两组使用同一索引与参数：baseline 为 `graphGate:false`，graph 为 `graphGate:true`。
脚本输出 Recall/MRR/nDCG@5/Precision、空结果率、逐题排名与 graph found/ambiguous/not_found 分层报告。
该脚本验证检索质量，不验证 JEV 的意图分流；JEV 路由回归由 `backend/__tests__/jev-decision.service.test.js`
与 `backend/__tests__/conversation-orchestrator.test.js` 覆盖。

运行前需在 WSL 启动临时 Qdrant（仓库自带二进制是 Linux ELF），再执行：

```bash
# 显式传仓库自带二进制时，脚本会在 run-dir 生成隔离配置并启动临时实例
node scripts/rag-eval/graph-gate-ab.cjs --start-qdrant /mnt/d/编程项目/Vue3_武理小精灵/backend/data/qdrant-runtime/qdrant

# 复用本次临时目录中的索引，仅重跑检索对比
node scripts/rag-eval/graph-gate-ab.cjs --run-dir scripts/rag-eval/results/graph-gate-ab/full-32-v4 --reuse-index

node scripts/rag-eval/graph-gate-ab.cjs --help
```

`--start-qdrant` 仅绑定回环地址，并将存储限制在本次 `run-dir`；复跑时须使用相同 `--run-dir`
（含已有的 `index-state.json` 与 Qdrant 存储），否则无法复用索引。正式报告使用完整 32 题，不用 `--limit`。

非劣性门槛保持为：graph 的 Recall、Recall@5、MRR、nDCG@5、Precision、HitRate 均不低于 baseline，
空结果率不上升，且 found 子集也满足非劣性。未达到时仍可保留默认开启的产品策略，但必须持续记录质量风险，
不得把开启状态表述为“效果已优于 Qdrant”；`KG_RAG_GATE=false` 可随时回退。
线上最终 `trace.retrieval` 会记录 `graphRequested`、`graphFallback`（`not_found` / `ambiguous` / `error`；found 无回退字段）、
`graphAmbiguous` 与 `graphRoute`；`trace.outcome` 记录 `sourceKind`、`graphState`、`graphAnchor`，用于统计误锚定与回退率。
`route=rag` 强制 `graphGate=false`，不会产生图谱回退字段，也不会被图谱 found 短路。

### JEV 路由规则评测

`jev-route-eval.cjs` 使用 `route-review-cases.json` 的 28 条人工标注样本调用真实 JEV，输出准确率、混淆矩阵、
置信度和延迟；不会调用生成模型或知识库检索。默认应用生产置信度阈值，关闭阈值用于区分模型误判与阈值拦截：

```bash
JEV_ROUTE_OUTPUT=scripts/rag-eval/results/jev-route-review-v3.json node scripts/rag-eval/jev-route-eval.cjs
JEV_ROUTE_APPLY_THRESHOLD=false JEV_ROUTE_OUTPUT=scripts/rag-eval/results/jev-route-review-v3-raw.json node scripts/rag-eval/jev-route-eval.cjs
```

2027-01-01 历史结果：旧 `route-graph-v2` 规则应用阈值 46.4%、原始选择 64.3%；收紧能力边界后的
`route-capability-v3` 首轮为 42.9%/50.0%，简化口径复测为 50.0%（报告 `jev-route-review-v3-simple.json`）。
说明仅改写自然语言规则不能稳定解决 graph/chat 与 agent/chat 边界，线上仍应结合 `shadow` 观察，
不能把规则改写视为准确率提升。

评测数据：
- `dataset/full-coverage-qa.json` — 32 题，覆盖 6 文档（当前主要评测集）
- `dataset/campus-qa.json` — 32 题，仅 1 文档（已废弃）
- `dataset/hardcases-qa.json` — 16 题高难度（跨文档推理，设定了 relevant_doc_ids）
- `dataset/agent-routing-qa.json` — 24 条路由标注（fastRoute 准确率）
- 其余：`ragdata-100-qa.json` / `high-difficulty-badcase-qa.json` / `discrete-structure-qa.json` / `full-coverage-deploy-qa.json` / `qa.json`

