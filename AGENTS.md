# 武理小精灵 RAG 系统 — 架构与调优记录

## 项目概述

武理小精灵是一个基于 RAG 的武汉理工大学校园知识问答系统（前端 Vue 3 + Pinia SPA，后端 Express）。

- **向量库**：Qdrant 独立服务，**唯一向量后端**（本地文件持久化版已移除）。版本锁定 **1.12.5**（1.13+ 的 on_disk 格式不兼容存量数据）；本地开发在 WSL 原生文件系统运行（`/mnt/d` 的 9p 文件系统上 mmap 不可靠）
- **Embedding / Reranker**：本地 ONNX，`bge-small-zh-v1.5`（512d 稠密 + BM25 稀疏）+ `bge-reranker-base` cross-encoder；权重 dtype 按缓存中实际存在的变体解析（`utils/onnx-model-variant.js`）。除生成环节外 RAG 链路零模型 API 调用
- **关系数据 / 键值**：MySQL 默认（用户/会话/任务/附件/反馈），知识库与记忆等键值走 SQLite；无 MySQL 时 `DATABASE_BACKEND=sqlite`（本地开发即用此档）
- **LLM**：OpenAI 兼容 Provider 可切换，代码默认 `step-3.7-flash`；**本地开发实际走本机 Magpie 网关**（`http://127.0.0.1:3425/v1`，路由组 `group/flash-easy`）。阿里云 ECS 已到期，生产环境归零，当前只有本地验证环境（无 nginx，后端端口 3600）
- **结构化决策**：JEV `NeoHorse-Jev-4B`（tokenrhythm.studio）参与 chat/graph/rag/agent 路由，**默认开启**（只有显式 `JEV_DECISION_ENABLED=false` 才关；未配 Key 时自动空转回退基线）；本地 `.env` 用 `enforce`（JEV 优先决策，fastRoute 降为失败兜底，第 47 轮）
- **OCR / 评测 / TTS**：Provider 各自独立绑定 —— OCR tokenrhythm `qwen3.8-flash`；评测 judge StepFun `step-3.5-flash` + 独立 Key；TTS StepFun `stepaudio-2.5-tts`
- **语料口径**：`ragdata/` 中有 15 份文件自带 `source: 模拟数据（演示用）` 标注（虚构内容，非官方渠道），所有指标衡量的是**链路表现**而非校园信息真实性；评测语料清单 `scripts/rag-eval/corpus-manifest.json` 共 54 篇（含 2026-12-29 从 GitHub 补充的 25 篇：武理测控专业课/数模竞赛 7 篇 + 东南大学/南华大学/上海科技大学/湖南工程学院校园指南 18 篇，存于 `ragdata/github补充资料/`），本地知识库已对齐（54 篇；A/B 全量重建为 15,046 chunks）

## 整体架构

```mermaid
graph TB
    subgraph 前端 [Vue 3 SPA]
        Views[页面层<br/>AIChat / Wiki / KnowledgeBase / Campus / Eval / Ops]
        Stores[Pinia<br/>conversation + message 双 store<br/>auth / favorites / theme / toast]
        Composables[逻辑层<br/>useStreaming / useMessageActions / useWiki]
        API[API 层<br/>SSE + REST]
    end

    subgraph 后端 [Express]
        Routes[路由 + 控制器]
        Middleware[中间件<br/>鉴权 / CSRF / 限流 / 配额 / 成本门禁]
        Orchestrator[ConversationOrchestrator<br/>路由 + 记忆注入 + Finalize 收敛]
        Agent[Agent 层<br/>fastRoute + JEV 决策 + L2 工具调度]
        Rag[RAG 层<br/>检索管道 + 生成 + grounding]
        Services[按域组织的服务模块<br/>knowledge / rag / agent / llm / memory / wiki / campus / observability]
    end

    subgraph 基础设施
        Qdrant[(Qdrant 1.12.5<br/>唯一向量后端)]
        MySQL[(MySQL 默认<br/>关系数据)]
        SQLite[(SQLite<br/>键值 / 记忆 / 文档摘要索引)]
        Magpie[Magpie 本机网关<br/>group/flash-easy]
        JEV[JEV NeoHorse-Jev-4B<br/>tokenrhythm]
        JudgeAPI[StepFun judge<br/>独立 Key]
        OCR[OCR qwen3.8-flash<br/>tokenrhythm]
        TTS[StepFun TTS]
    end

    前端 -->|HTTP / SSE| Routes
    Routes --> Middleware
    Middleware --> Orchestrator
    Orchestrator --> Agent
    Orchestrator --> Rag
    Agent --> JEV
    Agent --> Services
    Rag --> Qdrant
    Rag --> Magpie
    Services --> MySQL
    Services --> SQLite
    Routes -->|评测| JudgeAPI
    Services -->|图片/扫描件| OCR
    Routes -->|朗读| TTS
```

## 架构

### 当前检索链路（2026-12-20）

```
用户提问
  ↓ 意图路由（enforce 模式下 JEV 优先决策 → 失败/低置信回退 fastRoute → chat 兜底；shadow 模式仍 fastRoute 优先）
  ↓ route=chat / graph / rag / agent
    ├─ chat   → 普通对话，不检索
    ├─ graph  → 可锚定词条/章节概念导航；found 导航，未命中/异常回退 Qdrant
    ├─ rag    → 正文事实/原文/精确条款/多文档证据，强制 Qdrant
    └─ agent  → 已注册只读工具协作问答（不因复杂或多知识点就选择）
查询变体扩展：原问题 + 多轮指代改写 + 跨文档实体分解（默认开）
             + HyDE / Step-Back（默认关，灰度）
  ↓
BGE-small-zh ONNX → 稠密 512d + BM25 稀疏（idf + 长度归一化，整数 key 哈希）
  ↓
Qdrant 检索 topK=50（唯一后端）；docId/category 关键词索引过滤
  融合：weighted 0.6·dense + 0.4·sparse，**通道内归一化**（否则稀疏原始分碾压稠密）
  ↓
50 子块 → 按 parentId 归并 → ~15-20 个父段落
  ↓
BGE-reranker-base cross-encoder 逐对打分 → sigmoid（最多 20 候选，分数断层时提前收窄）
  ↓
自适应截断（knee：取分数曲线最大落差处；低分过滤 + 硬上限 min(rerankTopK, 类型上限)）
  ↓
MMR 去重（相似度剔除仅限同 docId 内，跨文档高度相似不剔除）
  ↓
二级排序 (docId, parentIdx) → 上下文组装 max 6000 字
  ↓
LLM（本地为 Magpie group/flash-easy）→ 回复 + [N] 行内引用 + sources
  ↓
grounding 句级 bigram 覆盖率（旁路标注）→ 可选 faithfulness 门禁（默认 off）
  ↓
SSE：content / sources / grounding / usage / followups / trace
```

> 历史口径（保留备查）：2026-08-10 版本为「断崖 >0.05 命中即截断 + 低分 <0.3」，
> 且融合曾无通道内归一化。两处均已在第 22 / 43 轮修复，细节见调优历程。

### 父子段落架构

```
文档 → 章节合并(按 一、二、三 标题) → 段落(父级) → 子块(按块型自适应)
检索命中子块 → 按 parentId 去重 → BGE-reranker 排序 → 自适应截断 → LLM 上下文
```

子块粒度场景化（`DOC_ADAPTIVE_CHUNKING`，默认开）：散文仍为 25 字符句子包（语义聚焦）；
FAQ 问答整条一个子块（题目行/问号行开条目，选项答案归条目，防召回串台）；
Markdown 表格 ≤5 数据行整表一个子块、大表按行切且每行带表头前缀；
列表按条目边界切且条目带引导句标题前缀（步骤归属）；条目超 150 字退回句子合并。
检索命中粒度变了，LLM 看到的仍是完整父段落。

### 状态管理架构

```
页面直接用两个真身 store（chat.store 聚合门面已删除）
  ├─ conversation.store（会话数据：列表、缓存、后端同步、消息索引）
  └─ message.store（流式过程：isLoading、streamingId、发送/重试/中断）
       ├─ useStreaming composable（SSE 解析、RAF 合并、重连、后台 Tab 兜底、活动型超时）
       └─ useMessageActions（删除/反馈/清空）
依赖反转：message.store 把「流式进行中 + 中止能力」注册给 conversation.store
（registerStreamGuard），消除 conversation → message → useStreaming → conversation 循环
辅助 store：auth / favorites / theme / toast
```

### Agent 架构（V2.0：意图路由 + JEV 决策 + 工具调度）

> 2026-07-21 曾移除早期 Agent 系统（存档 `D:\武理小精灵_agent_存档`），V2.0 重新引入并裁剪。
> 当前状态：工具调度默认启用，`AGENT_TOOL_ENABLED=false` 可一键回退 RAG；意图路由默认开，LLM 分类默认关；
> **JEV 决策默认开启**（第 44 轮恢复），未配 Key 自动空转；本地 `.env` 用 `enforce`（第 47 轮：JEV 优先决策，fastRoute 降为失败兜底，+~400ms 首包延迟）。

```
用户消息
  ↓ ConversationOrchestrator.routeIntent
  ├─ mode=enforce / canary 且 shouldEvaluate：JEV 先决策（via=jev，低于 minConfidence 0.55 / 失败 / 403 冷却 → 回落基线）
  ├─ mode=shadow：基线先返回，后台记 jev_shadow_decision(agreement)（不改变路由）
  │   基线 = fastRoute（零成本 ~0ms，命中即返回，不调 LLM）：
  │    问候/感谢/告别 → chat（纯 LLM，不触发检索）
  │    个人记忆召回（我的偏好/上次说过/还记得我…）→ agent（走 search_memory）
  │    明确多步任务（规划/分析/对比/权衡…）→ agent
  │    校园/课程/文档知识词（KNOWLEDGE_PATTERNS）→ rag
  │    其余模糊意图 → null（不硬路由，减少误判面）
  ├─ classify（LLM 分类兜底，INTENT_CLASSIFY_ENABLED=true 才启用，15s 超时不阻塞）
  └─ 兜底 _fallbackRoute → chat（未命中高置信知识意图时不强制检索）
  ↓
  ConversationOrchestrator 统一编排 + 记忆 + Finalize 收敛：
  route=chat  → AiService 纯 LLM（注入完整记忆 system history）
  route=graph → RagService 图谱优先（found 用导航上下文；未命中/异常回退 Qdrant）
  route=agent → AgentService L2 工具调度（不自动注入历史记忆，仅透传画像；
                历史记忆由模型按需调 search_memory 拉取）
  route=rag   → RagService 直接 Qdrant 检索（明确原文/全文/精确细节；
                Wiki stale 时自动排除，可选 Agentic RAG 默认关）
  Agent 失败 → 自动降级 RAG（并补回完整记忆注入）
  finally _finalizeTurn：正常/中断/异常统一落记忆 + conversation_turn_finalized 日志
  SSE 事件：intent / tool_call / tool_result / sources / content / grounding / usage / trace
```

**L2 有界多轮工具调度（agent.service.js，maxToolRounds=2）**

```
每轮：LLM 决策（OpenAI function calling 格式）
  ├─ 无工具调用 → 直接回答，收尾
  └─ 有工具调用 → 下发 tool_call 事件 → runTool 执行（超时闸门）
                  → tool_result 事件 → 回注 tool 角色消息 → 下一轮
防失控设计：
  ├─ 轮次上限 maxToolRounds=2（AGENT_MAX_TOOL_ROUNDS 可调）
  ├─ 无进展检测：连续 2 轮相同工具+参数签名 → 强制收尾
  ├─ 收尾生成不带 tools，杜绝继续调工具
  └─ 每轮决策/执行超时 15s（AGENT_DECIDE_TIMEOUT_MS / AGENT_TOOL_TIMEOUT_MS）
```

**工具注册表（`agent/agent-tools.service.js` + `agent/tool-registry.service.js`，可扩展）**

| 工具 | 能力 | 超时 |
|------|------|------|
| `search_knowledge_base` | 复用 rag.service `retrieveOnly`（只检索不生成，避免双重 LLM），支持 category 过滤 | 15s |
| `read_tool_artifact` | 按 opaque artifactId 读取当前运行的大型工具结果（owner/run 校验） | 3s |
| `search_memory` | 按需检索当前登录用户的长期记忆（scope=all/long_term/short_term；schema 不含 userId，身份只取服务端 context） | 15s |

计算器 `calculate` 已于 2026-10-21 移除（算术问题走 chat 由 LLM 直接回答）。
教务系工具（`academic-tools.service.js`）**未注册进模型可见工具表**，等正式数据源 + 服务端授权接入后显式启用。
另有持久 Agent 任务底座（`agent-runtime/`，`AGENT_RUNTIME_ENABLED=true` 才启用，默认关）：
worker 侧独立工具目录（检索已发布来源 / 读取原文 / 汇编摘录 / 保存摘录），与聊天工具表分离。

**L3 记忆系统**：`ConversationOrchestrator` 调用 `MemoryService.buildMemoryContext()`，把用户画像、相关长期记忆和短期摘要作为 system history 注入 **Chat/RAG**；**Agent 路由不自动注入历史记忆**（`buildDecisionMessages` 会丢弃 system 消息，注入到不了模型），改为透传 `[用户信息]` 画像段（`memoryProfile`）+ 模型按需调 `search_memory`；Agent 降级回 RAG 时补回完整记忆注入。长期记忆 embedding 在序列化前完成，用户级写队列（含短期记忆 save/clear）避免并发覆盖。

**L4 agent tracer（可观测性）**：每轮记录 rounds / toolCalls（名称、参数、成败、耗时）/ totalMs / finishReason（direct_answer | round_limit | no_progress | error），结束随 SSE 下发。

### 评测体系

```
语料清单（corpus-manifest.json，54 篇）为唯一事实来源
  ├─ eval:corpus-check   → 清单 ↔ 知识库 ↔ 数据集三方对齐（偏差退出码 1）
  ├─ eval:corpus-reingest → 按清单重建确定性 ID 文档（演练 / --write / --prune）
  └─ docId = doc_<sha256(title\0category)[0:32]>（utils/doc-id.js，重入库 ID 稳定）

主评测集 full-coverage-qa.json（32 题，覆盖 6 文档）
  ├─ eval-retrieval.js → Recall/Precision/MRR/nDCG@5/HitRate + badcase 分类
  ├─ eval-ragas.js → LLM-as-judge（独立 Key + step-3.5-flash）
  │   ├─ 失败降级 → 关键词匹配
  │   └─ 双判抽样 judge-agreement.service.js（JUDGE_DOUBLE_JUDGE_RATIO，两次四指标差 ≤0.1 判一致）
  ├─ eval-agent.cjs → fastRoute 路由准确率（离线零成本）+ --with-llm 工具选择/决策延迟
  ├─ 人工抽检 EvalScoring.vue → 1-5 分
  └─ 线上反馈 RagFeedback.vue → like/dislike；export-badcases.cjs 幂等沉淀回评测集
质量门禁：quality-gate.mjs / assert-quality-gate.mjs（基线比对，指标劣化超阈值告警/阻断）
```

**当前本地基线（2026-12-29，54 篇语料 / full-coverage 32 题）**：Recall **92.2%** / MRR **0.906** / nDCG@5 **0.902** / HitRate **93.8%**；
学校概况类 48.5% → **86.4%**。历史生产最好成绩 97.4% / 0.977 / 0.970 / 100%（第 10 轮）仅用于回溯，
差距主要在生成侧与廉价 LLM 质量。完整口径见 `docs/EVALUATION.md`。

### 知识图谱（第 48 轮，2026-12-26）

源自《知识图谱与 GraphRAG 知识底座整合设计方案》的校园裁剪落地。

```
建图（管理员 POST /api/graph/rebuild）
  ├─ 确定性层（零 Token）：一级分类→Domain、词条标题→Entity、
  │   Markdown 章节标题→concept Entity（canonical 去重）、front-matter tags→Term
  │   边：concept-PART_OF->词条、Document-MENTIONS->concept、词条-HAS_ALIAS->Term
  └─ LLM 语义层：封闭 Schema 内判边 → 全部进草稿区 → 管理员晋升才入主图
      签名未变跳过重跑；KG_SEMANTIC_DRAFT=false 只跑确定性层

对话检索闸门（rag-graph-gate，chatStream / localSearchChat 两路一致）
  ├─ found     → 沿 PART_OF/MENTIONS 圈文档，图谱路径作导航上下文（sourceKind=graph）
  ├─ ambiguous → 候选文档作辅助来源（graph_aux，权重折半），不硬猜
  └─ not_found → 透明降级 Qdrant（刻意偏离方案的硬拒答，见下）
      闸门异常一律静默降级；KG_RAG_GATE=false 一键回退
```

**历史质量记录（26 篇真实语料，确定性层）⚠️ 尚未达到设计目标**：

| 边类型 | 条数 | 占比 |
|---|---|---|
| MENTIONS（桥接，不入推理） | 433 | 48.1% |
| PART_OF | 407 | 45.2% |
| HAS_ALIAS | 61 | 6.8% |
| 语义边（DEPENDS_ON/PRECEDES/DIFFERS_FROM/RATIONAL_FOR/CALL） | **0** | **0%** |

方案红线是「MENTIONS 过半即退化为昂贵关键词索引」。当前确定性层 MENTIONS 48.1%、
**可推理语义边为 0**——在 LLM 草稿被人工晋升之前，图谱实质仍是关键词索引。
且方案实测「图谱 Recall 高但 MRR 仅 47.9%」，而闸门 found 时会替代 Qdrant 通路。
2026-12-31 已完成 54 篇语料 / full-coverage 32 题背靠背评测：Graph Recall 87.5% vs Qdrant 90.6%，
MRR 0.875 vs 0.906，nDCG@5 0.859 vs 0.890；唯一 found 样本 SE02 误锚到东南大学手册。
**当前证据不支持图谱优于 Qdrant，非劣性判定失败**（详见 `docs/EVALUATION.md`）。

> 2027-01-01 起按产品决策默认开启 `KG_RAG_GATE`（`false` 可显式回退）：JEV 增加 `graph` 路由，
> 校园/课程知识优先图谱，明确原文/全文/精确细节走 `rag`；graph 未命中或异常自动回退 Qdrant。
> 历史背靠背评测仍显示 Graph Recall 87.5% vs Qdrant 90.6%，非劣性失败；启用不代表质量已达标，
> 需继续监控 found 误锚定与回退率。背靠背脚本为 `scripts/rag-eval/graph-gate-ab.cjs`。

**刻意偏离方案之处**：方案 `not_found` 硬短路拒答，适用于「图谱=完整事实域」。
校园图谱只覆盖词条与章节概念子集，硬拒会误杀「校训是什么」这类正文细节问题，
故降级到 Qdrant 而非拒答。

## 涉及文件

> 后端服务按域分目录（`backend/src/services/<域>/`）；下列路径省略该前缀。

### 前端核心
- `src/views/AIChat.vue` — 主聊天页（直接用 conversation + message 两个 store）
- `src/stores/conversation.store.js` — 会话数据（列表/缓存/后端同步；`conversation-message-index.js` 索引、`conversation-persistence.js` 落盘）
- `src/stores/message.store.js` — 流式状态 + 消息操作（`registerStreamGuard` 反向注册中止能力，消除模块循环）
- `src/stores/{auth,favorites,theme,toast}.store.js` — 辅助 store
- `src/composables/useStreaming.js` + `streaming/`（runBuffer / messagePatches / streamHelpers / streamInvocation）— SSE 解析、RAF 合并、重连、活动型超时
- `src/composables/useMessageActions.js` — 删除/反馈/清空
- `src/utils/markdownRendererCore.js` — 模块级 MarkdownIt 单例 + DOMPurify 消毒（MarkdownRenderer.vue 叠加引用徽标与搜索高亮）
- `src/api/chat.js` — 流式 API + 连接管理（4xx 不重试、trace/gate 事件转发）
- `src/components/chat/ChatBox.vue` / `MessageList.vue` — 输入框/语音/上传；消息列表（v-memo + 首屏 30 条分批展开）
- `src/components/chat/MessageBubble.vue` / `MessageFragmentRenderer.vue` / `messageFragmentRegistry.js` — 气泡与消息片段（溯源徽标、faithfulness 警示条、决策草稿、fallback）
- `src/components/chat/AgentToolPanel.vue` / `RetrievalTracePanel.vue` / `ProcessCard.vue` — Agent 轮次/工具轨迹与 RAG trace 展示
- `src/components/chat/MarkdownRenderer.vue` / `CodeRunner.vue` — Markdown 渲染与同源沙箱代码执行
- `src/components/chat/VoiceRecorder.vue` — 语音输入
- `src/views/WikiBrowse.vue` / `WikiEntry.vue` — 校园百科列表与词条阅读页
- `src/views/KnowledgeGraph.vue` — 知识图谱页（三态检索呈现 + 按域浏览 + 管理员治理）
- `src/composables/useKnowledgeGraph.js` — 图谱页状态机与 API 交互（视图只渲染）
- `src/utils/graphLayout.js` / `graphMeta.js` — 确定性环形布局与关系/类型展示映射（纯函数，可单测）
- `src/components/graph/GraphCanvas.vue` / `GraphDraftQueue.vue` — SVG 关系图渲染、LLM 草稿审批队列
- `src/composables/useWiki.js` — 词条列表模块级缓存（30s TTL + 显式失效）、搜索防抖、上下架
- `src/utils/wikiTree.js` / `src/constants/wiki-categories.js` — 分类树反推与两级分类唯一定义处
- `src/utils/focusTrap.js` / `src/composables/useDialogFocus.js` — 弹窗焦点陷阱/初始聚焦/归还/Esc
- `src/views/{KnowledgeBase,EvalScoring,RagFeedback,CampusWorkbench,AgentTasks,OperationsDashboard,SharedConversation,Login}.vue` — 管理/评测/工作台/运营/分享页

### 后端核心
- `knowledge/indexing.service.js` — 段落→子块两层切片 + 中文章节合并 + 场景化子块（`DOC_ADAPTIVE_CHUNKING`）
- `knowledge/vector-store-qdrant.service.js` — Qdrant 唯一后端（dense+sparse 双查询 + 通道内归一化加权融合、payload 索引、parentText 去重回填、并发连接世代号隔离）
- `knowledge/embedding.service.js` + `embedding-sparse.service.js` — BGE-small-zh ONNX 稠密 + BM25 稀疏（idf/长度归一化、整数 key）
- `knowledge/reranker.service.js` — BGE-reranker-base cross-encoder（分数全量 md5 缓存、fallback 标题降权）
- `utils/onnx-model-variant.js` — 按缓存实际存在的权重文件解析 dtype，杜绝静默降级
- `knowledge/document.service.js` — 入库单一入口（清洗 → 去重 → 索引 → 摘要索引表）；add/delete/reindex 通过写协调层串行化，索引持锁到提交，revision 阻止迟到回写；`doc-sanitizer` / `header-footer-cleaner` / `text-normalizer` 三道清洗
- `knowledge/document-write-coordinator.service.js` — 跨进程写协调（Redis 续租约或共享 SQLite sidecar 事务锁；未配置 Redis 时多实例必须共享 `<SQLITE_DB_PATH>.write-lock`）；去重检查、后台索引与全库重建共用同一协调域
- `knowledge/file-upload.service.js` / `file-parser.service.js` / `file-parse.worker.js` — 上传白名单 + 拒绝原因、解析进 Worker（超时终止 + 主线程回退）
- `rag/rag.service.js` — RAG 门面（chat drain / chatStream 事件编排 / localSearchChat / retrieve*）
- `rag/rag-pipeline.service.js` — 管道编排：文档检查 → 多变体检索 → 可靠性判定 → 父段处理（聚合/rerank/截断/MMR/排序/组装）
- `rag/rag-retrieval.service.js` / `rag-query-rewrite.service.js` / `query-decompose.service.js` — 多变体召回、指代改写、跨文档实体分解
- `rag/rag-ranking.service.js` — 问题分类、knee 自适应截断、同文档 MMR 去重
- `rag/rag-generation.service.js` / `rag-prompt.service.js` — 生成层（中途失败守卫、纯 LLM 降级）与提示词（不可信数据边界 + 定界符中和）
- `rag/grounding.service.js` / `faithfulness-gate.service.js` — 句级溯源标注与可选硬门禁
- `llm/ai.service.js` + `llm-request-queue.service.js` / `llm-context-boundary.service.js` / `llm-stream-parser.service.js` — LLM 调用、并发队列（LLM_CONCURRENCY=3）、上下文预算、流式解析
- `llm/cost-budget.service.js` / `prompt-layers.service.js` — 请求级成本硬门禁（AsyncLocalStorage）、提示词缓存分层
- `utils/httpClient.js` — 按 protocol 选 http/https 与独立连接池（明文仅显式 `http:` 才走）
- `media/ocr.service.js` — 视觉识别（Provider 独立配置，本地 tokenrhythm `qwen3.8-flash`）：图片/扫描件 → Markdown，mupdf 渲染 + 页级并发 + 按页表格重建
- `agent/judge.service.js` / `judge-agreement.service.js` — LLM-as-judge 独立 Key（4 指标合并 1 次请求）与双判一致性抽样
- `conversation/conversation-orchestrator.service.js` — Chat/RAG/Agent 统一编排、JEV 决策接入、记忆注入、失败降级、Finalize 收敛
- `conversation/context-compaction.service.js` — 大工具结果落盘与按需读取
- `agent/intent-router.service.js` — fastRoute 零成本规则（问候/记忆召回/多步/知识词）+ LLM 分类兜底（默认关）
- `agent/agent.service.js` + `agent-support.service.js` — L2 有界多轮（maxToolRounds=2 + 无进展检测）、提示词/trace 持久化/遥测
- `agent/agent-tools.service.js` + `tool-registry.service.js` — 三个内置工具 + Schema 校验/取消传播/超时闸门/结构化成败
- `agent/jev-decision.service.js` + `jev-protocol.service.js` — JEV 客户端（choice 路由 / noul 通用决策）与协议编解码、403 熔断
- `agent/agentic-rag.service.js` — 可选检索改写重检索阶段（默认关，失败回落纯 RAG）
- `agent-runtime/` — 持久 Agent 任务底座（run-coordinator / run-worker / tool-policy / tool-catalog，默认关）
- `memory/memory.service.js` + `long-term-memory.js` / `short-term-memory.js` / `user-profile.js` — 画像/长期/短期记忆与用户级写锁
- `wiki/wiki.service.js` — 百科治理层（唯一正文源、front-matter、stale、模拟语料禁止上架、slug 别名）
- `graph/graph-schema.service.js` — 受控 Schema：4 类节点 × 8 类受控边 + 二维合法性矩阵（表外组合与 RELATED_TO 拒写）
- `graph/graph-store.service.js` — KV 邻接表（`kg:nodes/edges/adj:out|in`）、Single Writer、删点级联清边、草稿审批
- `graph/graph-builder.service.js` — 分层建图：确定性层（分类/词条标题/章节概念/tags，单轮解析）+ LLM 语义层只产草稿
- `graph/graph-query.service.js` — 三态锚定（found / ambiguous / not_found）+ 意图加权多跳（1 跳全取、2 跳按 relScore 过滤）
- `rag/rag-graph-gate.service.js` — 对话 RAG 图谱闸门：found→图谱导航管道、ambiguous→候选辅助、not_found→降级 Qdrant
- `utils/json-parse.js` — 宽松 JSON 解析统一实现（存储值 / LLM 输出两类契约，此前散落 5 处）
- `campus/` — 办事工作台、证据工作台、来源变化雷达
- `observability/observability.service.js` — 结构化 `logEvent`（backend/src console.* 已清零）
- `observability/{metrics,operational-metrics,prometheus-metrics,run-event-log}.service.js` — 运营指标、Prometheus 文本渲染（env 门控 + token）、RunEvent 回放
- `observability/otel-tracing.service.js` — OTLP trace（env 门控；HTTP 根 span / RAG 阶段 / LLM gen_ai.* / agent.tool 与 agent.turn）
- `observability/config-snapshot.service.js` / `dependency-health.service.js` — 无密钥有效配置快照 + 启动诊断、依赖就绪探针
- `utils/{chat-request,stream-registry,response,doc-id,query-cache}.js` — 入参清洗（防伪造 system）、SSE 停机排空、统一响应、确定性 docId、多级缓存
- `routes/` + `controllers/` + `middleware/` — 路由/控制器分层；鉴权（JWT jti 撤销）、CSRF、限流（可走 Redis）、配额、成本门禁中间件
- `config/index.js` — 集中配置（`numberEnv` 统一数值解析，非法值回退、合法 0 保留、区间 clamp）

### 评测与运维脚本
- `scripts/rag-eval/eval-retrieval.js` / `eval-ragas.js` / `eval-agent.cjs` — 检索指标 / RAGAS / Agent 路由评测
- `scripts/rag-eval/{reingest-corpus.mjs,verify-corpus.mjs,migrate-dataset-docids.cjs,corpus-manifest.json}` — 语料对齐三件套
- `scripts/rag-eval/{quality-gate.mjs,assert-quality-gate.mjs,export-badcases.cjs}` — 质量门禁与 badcase 回流
- `scripts/rag-eval/dataset/` — 9 套数据集（主用 full-coverage-qa.json 32 题）
- `scripts/smoke-check.mjs` / `a11y-audit.mjs` / `e2e/csp-verify.cjs` — 部署冒烟、可访问性静态审计、CSP 真实浏览器验证
- `scripts/file-size-audit.mjs` — 源文件规模护栏（软 500 / 硬 700 行；已知大文件在 BASELINE 登记封顶，只许变小）
- `backend/scripts/jev-probe.cjs` — JEV 巡检（退出码 0 可用 / 2 未放量 / 3 无 Key）


## 配套文档

本文件只描述**当前态**。历史与环境细节已拆出，避免当前口径被历史噪声干扰：

| 文档 | 内容 | 什么时候读 |
|---|---|---|
| [docs/CHANGELOG-tuning.md](docs/CHANGELOG-tuning.md) | 48 轮调优历程、已推翻的尝试 | 想知道"为什么这么设计"、"试过什么没用" |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | 环境变量全集、评估脚本用法 | 搭环境、跑评测、排障 |
| [docs/EVALUATION.md](docs/EVALUATION.md) | 当前基线与历史基线指标 | 引用指标数字前核对口径 |
| [docs/document-cleaning.md](docs/document-cleaning.md) | 入库清洗管线顺序与坑 | 改清洗/切分逻辑前 |
| [docs/jev-decision.md](docs/jev-decision.md) | JEV 结构化决策接入 | 改路由决策 |

> 记录新一轮改动时：当前态变化写回本文件，过程与踩坑追加到 CHANGELOG-tuning.md。
