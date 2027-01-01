// config.js
require('dotenv').config();
const path = require('path');
const { logEvent } = require('../services/observability/observability.service');
const aiBaseUrl = process.env.AI_BASE_URL || 'https://api.stepfun.com/v1';
// JEV 默认开启：只有显式 JEV_DECISION_ENABLED=false 才关闭；未配置 JEV_API_KEY 时
// 服务 enabled=false 自动空转、静默回退基线路由（不会发上游请求，也不串联首包延迟）。
// 未指定 mode 时默认 enforce（与 README / docs/jev-decision.md 口径一致）
const jevEnabled = process.env.JEV_DECISION_ENABLED !== 'false';
const jevMode = process.env.JEV_DECISION_MODE || (jevEnabled ? 'enforce' : 'off');
const jevRolloutEnv = Number.parseFloat(process.env.JEV_DECISION_ROLLOUT_PERCENT);
const jevMaxRetriesEnv = Number.parseInt(process.env.JEV_DECISION_MAX_RETRIES, 10);
const jevMaxStateCharsEnv = Number.parseInt(process.env.JEV_DECISION_MAX_STATE_CHARS, 10);
const jevMaxQuestionsEnv = Number.parseInt(process.env.JEV_DECISION_MAX_QUESTIONS, 10);
const jevCooldownEnv = Number.parseInt(process.env.JEV_DECISION_UNAVAILABLE_COOLDOWN_MS, 10);

if (!process.env.VITEST) {
  const requiredEnv = ['AI_API_KEY', 'JWT_SECRET'];
  const missing = requiredEnv.filter(key => !process.env[key]);
  if (missing.length > 0) {
    logEvent('error', 'config_missing_env', { missing: missing.join(', ') });
    logEvent('error', 'config_missing_env_hint', { message: '请检查 backend/.env 文件配置' });
    process.exit(1);
  }
}

// 默认模型名（单一事实来源）：此前 'step-3.7-flash' 作为兜底字面量散落在
// 10+ 个文件里，改默认模型要全局搜替换，漏一处就会出现"同一进程两种模型口径"
const DEFAULT_AI_MODEL = 'step-3.7-flash';

/**
 * 数值环境变量解析（单一入口）：
 * - 非法值（'abc'）回退默认值——此前 `parseFloat(x || d)` 会把 NaN 静默传播进打分链路
 * - 合法的 0 被保留——此前 `parseInt(x, 10) || N` 会把 0 吞成默认值
 *   （如 QUOTA_ANONYMOUS_LIMIT=0 想关闭匿名配额，结果静默变回 20）
 * - 可选 min/max clamp，防止离谱值（topK=99999 一次检索打爆内存）
 * 默认行为与旧写法一致：未设置 → fallback。
 */
const numberEnv = (raw, fallback, { min, max, integer = false } = {}) => {
  const value = typeof raw === 'number' ? raw : Number.parseFloat(raw);
  if (!Number.isFinite(value)) return fallback;
  let out = integer ? Math.trunc(value) : value;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
};

module.exports = {
  DEFAULT_AI_MODEL,
  // AI 模型服务（OpenAI-compatible API）
  ai: {
    apiKey: process.env.AI_API_KEY,
    baseUrl: aiBaseUrl,
    model: process.env.AI_MODEL || DEFAULT_AI_MODEL,
    maxTokens: 4000,
    temperature: 0.7,
    timeout: 60000,
    // provider 入口的总上下文字符预算（含 Agent opts.messages；非 tokenizer 近似）
    contextMaxChars: parseInt(process.env.AI_CONTEXT_MAX_CHARS, 10) || 12000,
    contextMessageMaxChars: parseInt(process.env.AI_CONTEXT_MESSAGE_MAX_CHARS, 10) || 4000,
    // 推理模型思考链开关（默认关闭，避免思考 token 耗尽输出预算导致空回复）
    enableThinking: process.env.AI_ENABLE_THINKING === 'true',
    // 备用 provider（可选，主 provider 失败时自动切换）
    fallback: {
      apiKey: process.env.AI_FALLBACK_API_KEY || '',
      baseUrl: process.env.AI_FALLBACK_BASE_URL || '',
      model: process.env.AI_FALLBACK_MODEL || '',
      maxTokens: parseInt(process.env.AI_FALLBACK_MAX_TOKENS, 10) || 4000,
      temperature: parseFloat(process.env.AI_FALLBACK_TEMPERATURE) || 0.7,
      timeout: parseInt(process.env.AI_FALLBACK_TIMEOUT, 10) || 60000,
    },
  },
  // SSE 长连接心跳：LLM/检索静默期间周期写注释行，防代理 60s 空闲断连。
  // 0 显式关闭；心跳会让前端"无数据超时"只覆盖网络中断，服务端挂起依赖上游超时收敛。
  sse: {
    keepaliveMs: Math.max(0, Number.parseInt(process.env.SSE_KEEPALIVE_MS ?? '15000', 10) || 0),
  },
  audio: {
    apiKey: process.env.STEPFUN_API_KEY || (aiBaseUrl.includes('api.stepfun.com') ? process.env.AI_API_KEY : ''),
    baseUrl: process.env.STEPFUN_AUDIO_BASE_URL || (aiBaseUrl.includes('/step_plan/v1') ? aiBaseUrl : 'https://api.stepfun.com/v1'),
    model: process.env.STEPFUN_TTS_MODEL || 'stepaudio-2.5-tts',
    voice: process.env.STEPFUN_TTS_VOICE || 'cixingnansheng',
    responseFormat: process.env.STEPFUN_TTS_FORMAT || 'mp3',
    speed: Number.parseFloat(process.env.STEPFUN_TTS_SPEED || '1'),
    instruction: process.env.STEPFUN_TTS_INSTRUCTION || '自然、亲切、清晰，像校园里的学长学姐耐心回答问题',
    timeout: parseInt(process.env.STEPFUN_TTS_TIMEOUT, 10) || 60000,
    maxInputLength: 1000,
    maxAudioBytes: parseInt(process.env.STEPFUN_TTS_MAX_AUDIO_BYTES, 10) || 16 * 1024 * 1024,
    cacheEnabled: process.env.STEPFUN_TTS_CACHE_ENABLED !== 'false',
    cacheTtlMs: parseInt(process.env.STEPFUN_TTS_CACHE_TTL_MS, 10) || 30 * 60 * 1000,
    cacheMaxEntries: parseInt(process.env.STEPFUN_TTS_CACHE_MAX_ENTRIES, 10) || 100,
    cacheMaxBytes: parseInt(process.env.STEPFUN_TTS_CACHE_MAX_BYTES, 10) || 64 * 1024 * 1024,
  },
  // LLM-as-judge 评测专用（独立 Key，不跟生产抢配额）
  judge: {
    apiKey: process.env.JUDGE_API_KEY || process.env.AI_API_KEY,
    // 评测模型可独立指定 Provider：主模型换供应商时 judge 不必跟着换
    baseUrl: process.env.JUDGE_BASE_URL || process.env.AI_BASE_URL || 'https://api.stepfun.com/v1',
    model: process.env.JUDGE_MODEL || 'step-3.5-flash',
    maxTokens: 256,
    temperature: 0,
    timeout: 15000,
    // 双判抽样比例：0.1 = 每 10 条抽 1 条复判，量化 judge 一致性；0 关闭
    doubleJudgeRatio: Number.parseFloat(process.env.JUDGE_DOUBLE_JUDGE_RATIO || '0.1'),
  },
  // 上传文件解析（CPU 密集的 PDF/DOCX/PPTX/OCR 解析进 Worker 线程，不阻塞事件循环）
  upload: {
    parseWorkerEnabled: process.env.FILE_PARSE_WORKER !== 'false',
    parseTimeoutMs: numberEnv(process.env.FILE_PARSE_TIMEOUT_MS, 120000, { min: 1000, max: 600000, integer: true }),
  },
  // OCR / 视觉识别配置（扫描件 PDF 与图片表格识别，走 StepFun step-1o-turbo-vision）
  ocr: {
    enabled: process.env.OCR_ENABLED !== 'false',
    model: process.env.OCR_MODEL || 'step-1o-turbo-vision',
    // detail=low ~169 token/图（默认）；表格等细节场景可切 high（按图大小计费）
    detail: process.env.OCR_DETAIL || 'low',
    // 视觉模型可独立指定 Provider：聊天主模型切换（AI_BASE_URL/AI_MODEL）不影响 OCR。
    // 留空则回退 ai.baseUrl / ai.apiKey（保持旧行为）。
    baseUrl: process.env.OCR_BASE_URL || '',
    apiKey: process.env.OCR_API_KEY || '',
    maxPages: parseInt(process.env.OCR_MAX_PAGES, 10) || 30,
    // 页级识别并发上限（成本与限流闸门）
    concurrency: parseInt(process.env.OCR_CONCURRENCY, 10) || 2,
    // pdf-parse 提取文本低于该阈值视为扫描件，触发 OCR 兜底
    pdfMinChars: parseInt(process.env.OCR_PDF_MIN_CHARS, 10) || 30,
    // 文本型 PDF 表格页检测 + 按页 OCR 重建 Markdown 表格（复用视觉模型，零新依赖）
    tableOcrEnabled: process.env.OCR_TABLE_ENABLED !== 'false',
  },
  // Embedding 配置：默认本地 BGE-small-zh；remote 走 OpenAI-compatible /embeddings。
  // 稠密维度必须与模型及 Qdrant collection 一致，切换模型时使用新集合并全量重索引。
  embedding: {
    provider: process.env.EMBEDDING_PROVIDER || 'local',
    model: process.env.EMBEDDING_MODEL || 'Xenova/bge-small-zh-v1.5',
    baseUrl: process.env.EMBEDDING_BASE_URL || '',
    apiKey: process.env.EMBEDDING_API_KEY || process.env.TOKENRHYTHM_API_KEY || '',
    dimensions: numberEnv(process.env.EMBEDDING_DIMENSIONS, 512, { min: 1, max: 65536, integer: true }),
    timeoutMs: numberEnv(process.env.EMBEDDING_TIMEOUT_MS, 30000, { min: 1000, max: 120000, integer: true }),
    cacheDir: process.env.EMBEDDING_CACHE_DIR || path.resolve(__dirname, '../../../.model-cache'),
    localFilesOnly: process.env.EMBEDDING_LOCAL_FILES_ONLY !== 'false',
    sparseDim: numberEnv(process.env.EMBEDDING_SPARSE_DIM, 250002, { min: 1, integer: true }),
    // 本地 ONNX 前向或远程 API 请求的批大小；索引时按此分组并保持结果顺序
    batchSize: numberEnv(process.env.EMBEDDING_BATCH_SIZE, 16, { min: 1, max: 256, integer: true }),
    // BGE-zh v1.5 是 s2p 非对称检索模型：查询侧需加指令前缀、文档侧不加。
    // 置 false 可让查询与文档走同一编码路径，用于 A/B 对比前缀收益（索引无需重建）
    queryInstructionEnabled: process.env.EMBEDDING_QUERY_INSTRUCTION !== 'false',
    // 稀疏通道 BM25（idf + 长度归一化）。打开后文档侧权重会变，必须全量重索引；
    // 语料统计缺失时两侧一致退回纯 tf，不会出现单侧带 idf 的错配
    sparseIdfEnabled: process.env.EMBEDDING_SPARSE_IDF !== 'false',
  },
  // JWT 配置（必须通过环境变量设置，禁止硬编码默认值）
  jwt: {
    secret: process.env.JWT_SECRET,
    expiresIn: '7d',
  },
  // 向量数据库（Qdrant 独立服务）
  vectorStore: {
    qdrantUrl: process.env.QDRANT_URL || 'http://localhost:6333',
    qdrantApiKey: process.env.QDRANT_API_KEY || '',
    collectionName: process.env.QDRANT_COLLECTION || 'wuli_elf_chunks',
    // 混合检索权重（dense/sparse 通道加权融合）：0 是合法值（纯单通道检索）
    vectorWeight: numberEnv(process.env.RAG_VECTOR_WEIGHT, 0.6, { min: 0, max: 1 }),
    sparseWeight: numberEnv(process.env.RAG_SPARSE_WEIGHT, 0.4, { min: 0, max: 1 }),
    // 融合前通道内归一化：sparse IDF 点积原始分（可达数十）量级远大于 dense 余弦（≤1），
    // 不归一化时 0.6/0.4 权重形同虚设（稠密通道被淹没）。RAG_FUSION_NORM=false 回退原始行为
    fusionNorm: process.env.RAG_FUSION_NORM !== 'false',
    // payload 索引：docId/category 建关键词索引，元数据过滤从全量扫描变为索引查找
    payloadIndexEnabled: process.env.QDRANT_PAYLOAD_INDEX !== 'false',
    // payload 瘦身：同一 parentId 的多个子块只存一份 parentText（挂在首个子块上），
    // 其余子块只存 parentPointId，检索时批量回填；QDRANT_PARENT_TEXT_DEDUP=false 回退每块冗余
    parentTextDedup: process.env.QDRANT_PARENT_TEXT_DEDUP !== 'false',
    // 标量量化（QDRANT_QUANTIZATION=int8）：向量内存约省 75%，需重建 collection 后全量生效
    quantization: process.env.QDRANT_QUANTIZATION || '',
  },
  // 文档入库清洗与质量闸门（Prompt injection 过滤 + 乱码占比检查）
  docSanitize: {
    enabled: process.env.DOC_SANITIZE_ENABLED !== 'false',
    // [UNK]/乱码字符占比超过 warn 阈值记告警，超过 reject 阈值拒绝入库
    warnUnkRatio: numberEnv(process.env.DOC_SANITIZE_WARN_UNK_RATIO, 0.03, { min: 0, max: 1 }),
    rejectUnkRatio: numberEnv(process.env.DOC_SANITIZE_REJECT_UNK_RATIO, 0.15, { min: 0, max: 1 }),
  },
  // 页眉页脚清洗（规则法正则 + 位置法跨页重复行检测，入库前一次完成）
  docClean: {
    enabled: process.env.DOC_CLEAN_ENABLED !== 'false',
    // 位置法：\f 分页数达到该值才启用（页太少无重复性证据）
    minPagesForPosition: numberEnv(process.env.DOC_CLEAN_MIN_PAGES, 3, { min: 1, integer: true }),
    // 页眉/页脚候选行需出现的页数占比
    repeatRatio: numberEnv(process.env.DOC_CLEAN_REPEAT_RATIO, 0.3, { min: 0, max: 1 }),
    // 每页顶部/底部各考察的非空行数
    zoneLines: numberEnv(process.env.DOC_CLEAN_ZONE_LINES, 3, { min: 1, integer: true }),
  },
  // 文本归一化（字符级去脏 + 断行合并）：全角字母数字转半角、空白/BOM/控制字符、
  // 乱码 [UNK] 占位；硬断行 \n 换空格拼接（带结构行保护）。false 时两步全关
  docNormalize: {
    enabled: process.env.DOC_NORMALIZE_ENABLED !== 'false',
  },
  // Prometheus 文本格式 /metrics 抓取端点（默认关；抓取方放外部 Prometheus / Grafana Cloud，
  // 2G 小主机不本地塞监控栈）
  metricsPrometheus: {
    enabled: process.env.METRICS_PROMETHEUS_ENABLED === 'true',
    // 设置后抓取需带 Bearer token（或 ?token=）；本地留空即可
    token: process.env.METRICS_PROMETHEUS_TOKEN || '',
  },
  // OpenTelemetry traces（OTLP 导出）：设置 OTEL_EXPORTER_OTLP_ENDPOINT 即启用，
  // 关闭时零 SDK 加载、零 span 开销；服务名 OTEL_SERVICE_NAME（默认 wuli-elf-backend），
  // OTEL_TRACING_ENABLED=false 可在保留端点变量的同时显式关闭
  otel: {
    enabled: !!process.env.OTEL_EXPORTER_OTLP_ENDPOINT && process.env.OTEL_TRACING_ENABLED !== 'false',
  },
  // RunEvent JSONL 回放日志默认关闭，避免在未评估留存策略前持久化聊天正文
  observability: {
    runEventLogEnabled: process.env.RUN_EVENT_LOG_ENABLED === 'true',
    runEventLogIncludeContent: process.env.RUN_EVENT_LOG_INCLUDE_CONTENT === 'true',
    runEventLogPath: process.env.RUN_EVENT_LOG_PATH || path.join(__dirname, '..', '..', 'data', 'run-events.jsonl'),
    runEventLogMaxBytes: parseInt(process.env.RUN_EVENT_LOG_MAX_BYTES, 10) || 32 * 1024 * 1024,
    runEventLogMaxRuns: parseInt(process.env.RUN_EVENT_LOG_MAX_RUNS, 10) || 500,
    runEventLogMaxEventsPerRun: parseInt(process.env.RUN_EVENT_LOG_MAX_EVENTS_PER_RUN, 10) || 1000,
  },
  // 隐私留存：到期数据由后台任务定期清理（隐私留存 sweeper）。0 = 该类数据不限期留存。
  // 会话与分享快照属用户内容，默认 0（不自动删除）以免破坏用户预期，站点有合规要求时显式开启；
  // RunEvent 回放日志属运维诊断数据，默认 30 天到期清理。
  privacy: {
    // 留存天数 0 = 不限期（此前 parseInt||N 会把 0 吞成默认值，"想永久保留"被静默覆盖）
    runEventLogRetentionDays: numberEnv(process.env.RUN_EVENT_LOG_RETENTION_DAYS, 30, { min: 0, integer: true }),
    shareSnapshotRetentionDays: numberEnv(process.env.SHARE_SNAPSHOT_RETENTION_DAYS, 0, { min: 0, integer: true }),
    conversationRetentionDays: numberEnv(process.env.CONVERSATION_RETENTION_DAYS, 0, { min: 0, integer: true }),
    sweepIntervalMs: numberEnv(process.env.PRIVACY_SWEEP_INTERVAL_MS, 24 * 60 * 60 * 1000, { min: 60000, integer: true }),
  },
  // 文档内容去重（sha256 归一化哈希）：重复上传直接返回已有文档，不再产生重复向量
  document: {
    dedupEnabled: process.env.DOC_DEDUP_ENABLED !== 'false',
    // 场景化子块切割：FAQ 整条 / 表格整表或按行 / 列表按条目（默认开；false 回退 25 字符句子包）
    adaptiveChunking: process.env.DOC_ADAPTIVE_CHUNKING !== 'false',
    // 父段落最大字数：超长章节块按行二次切分（防止单段吃满 6000 字上下文预算）
    maxParentChars: numberEnv(process.env.DOC_MAX_PARENT_CHARS, 3000, { min: 500, max: 20000, integer: true }),
  },
  // RAG 检索链路配置
  rag: {
    hybridSearchEnabled: process.env.RAG_HYBRID_SEARCH !== 'false',
    searchTopK: numberEnv(process.env.RAG_VECTOR_TOP_K, 50, { min: 1, max: 200, integer: true }),
    rerankTopK: numberEnv(process.env.RAG_RERANK_TOP_K, 10, { min: 1, max: 100, integer: true }),
    // cross-encoder 精排开关：小内存机器（2G）可关——融合归一化修复后排序
    // 不再依赖 reranker，关闭可省约 300MB 内存与单次 ~2s 延迟，排序精度略降
    rerankEnabled: process.env.RAG_RERANK_ENABLED !== 'false',
    // 自适应截断的断崖检测口径（2026-12-19 修正）：'knee'=取分数曲线上最大落差处截断（默认），
    // 'first'=取第一处超过阈值的落差截断（历史行为，命中即切）。仅显式 'first' 时回退旧口径
    cliffMode: process.env.RAG_CLIFF_MODE === 'first' ? 'first' : 'knee',
    maxContextLength: numberEnv(process.env.RAG_MAX_CONTEXT_LENGTH, 6000, { min: 100, max: 200000, integer: true }),
    minSourceScore: numberEnv(process.env.RAG_MIN_SOURCE_SCORE, 0.03, { min: 0, max: 1 }),
    vectorWeight: numberEnv(process.env.RAG_VECTOR_WEIGHT, 0.6, { min: 0, max: 1 }),
    rrfK: numberEnv(process.env.RAG_RRF_K, 60, { min: 1, max: 1000, integer: true }),
    // 父段归并后 MMR 去重：剔除与已选父段高度相似的冗余段落
    mmrEnabled: process.env.RAG_MMR_ENABLED !== 'false',
    mmrLambda: numberEnv(process.env.RAG_MMR_LAMBDA, 0.7, { min: 0, max: 1 }),
    mmrMaxSim: numberEnv(process.env.RAG_MMR_MAX_SIM, 0.85, { min: 0, max: 1 }),
    // 元数据过滤（Multi-faceted Filtering）：按问题关键词自动推断文档类别过滤候选
    autoCategoryFilter: process.env.RAG_AUTO_CATEGORY_FILTER !== 'false',
    // 运行时引用校验（防幻觉兜底）：生成后逐句对照 RAG 上下文，低溯源回答标注 level=low
    groundingEnabled: process.env.RAG_GROUNDING_ENABLED !== 'false',
    groundingMinSupport: numberEnv(process.env.RAG_GROUNDING_MIN_SUPPORT, 0.35, { min: 0, max: 1 }),
    // faithfulness 硬门禁（2026-09-28）：off=仅标注（现状） / warn=低溯源回答发警示事件 /
    // enforce=低溯源回答拦截（流式前端替换拒答文案，非流式 drain 直接替换 reply）
    faithfulnessGateMode: process.env.RAG_FAITHFULNESS_GATE || 'off',
    // 整篇回答的可信阈值：溯源句占比低于该值才触发门禁（与单句 minSupport 解耦）
    faithfulnessGateMinCoverage: numberEnv(process.env.RAG_FAITHFULNESS_GATE_MIN_COVERAGE, 0.35, { min: 0, max: 1 }),
    // 跨文档问题分解：对比/列举类问题拆实体级子查询扩大召回池（reranker 仍按原问题打分）
    queryDecomposeEnabled: process.env.RAG_QUERY_DECOMPOSE_ENABLED !== 'false',
    queryDecomposeMaxSubQueries: numberEnv(process.env.RAG_DECOMPOSE_MAX_SUB_QUERIES, 3, { min: 1, max: 10, integer: true }),
    // 查询翻译（2026-09-03 新增）：HyDE 假设文档 / Step-Back 上位问题，作为额外召回变体
    // 扩大召回池（reranker 仍按原问题打分，精度不受影响）。默认关闭，灰度开启
    hydeEnabled: process.env.RAG_HYDE_ENABLED === 'true',
    stepBackEnabled: process.env.RAG_STEP_BACK_ENABLED === 'true',
    // 意图识别自动路由（V2.0）：前端不再手动开关 RAG，后端自动路由
    // rag=知识库检索 / chat=纯对话 / agent=工具调度（INTENT_ROUTING_ENABLED=false 可整体关闭，退回原链路）
    intentRoutingEnabled: process.env.INTENT_ROUTING_ENABLED !== 'false',
    // LLM 意图分类兜底（默认关：避免每条消息多一次 LLM 调用拖慢首包延迟；fastRoute 零成本路由常开）
    intentClassifyEnabled: process.env.INTENT_CLASSIFY_ENABLED === 'true',
    // 意图分类超时（此前 15000 在 intent-router 里硬编码了两次）
    intentClassifyTimeoutMs: numberEnv(process.env.INTENT_CLASSIFY_TIMEOUT_MS, 15000, { min: 1000, max: 30000, integer: true }),
    // 检索多级缓存（2026-08-20 新增）
    cacheEnabled: process.env.RAG_CACHE_ENABLED !== 'false',
    cacheTtlMs: parseInt(process.env.RAG_CACHE_TTL_MS, 10) || 300000,           // 5min
    cacheMaxEntries: parseInt(process.env.RAG_CACHE_MAX_ENTRIES, 10) || 500,
    rerankerCacheMaxEntries: parseInt(process.env.RAG_RERANKER_CACHE_MAX, 10) || 2000,
    rewriteCacheMaxEntries: parseInt(process.env.RAG_REWRITE_CACHE_MAX, 10) || 500,
    compactCacheMaxEntries: parseInt(process.env.RAG_COMPACT_CACHE_MAX, 10) || 200,
    compactCacheTtlMs: parseInt(process.env.RAG_COMPACT_CACHE_TTL_MS, 10) || 1800000, // 30min
    // 语义缓存：精确缓存 miss 后按查询向量余弦相似度复用近义问题的检索候选池
    // （reranker 仍按原始问题打分，共享召回池不影响精度）。默认关闭
    semanticCacheEnabled: process.env.RAG_SEMANTIC_CACHE_ENABLED === 'true',
    semanticCacheThreshold: numberEnv(process.env.RAG_SEMANTIC_CACHE_THRESHOLD, 0.95, { min: 0, max: 1 }),
    semanticCacheMaxEntries: parseInt(process.env.RAG_SEMANTIC_CACHE_MAX_ENTRIES, 10) || 200,
    // 已上架且未漂移的 Wiki 词条参与导航型知识源；默认与 Qdrant 候选合并，未命中时仍走纯 Qdrant
    wikiFirstEnabled: process.env.RAG_WIKI_FIRST_ENABLED !== 'false',
    wikiFirstHybridEnabled: process.env.RAG_WIKI_HYBRID_ENABLED !== 'false',
    wikiFirstMaxEntries: Math.min(Math.max(parseInt(process.env.RAG_WIKI_FIRST_MAX_ENTRIES, 10) || 3, 1), 10),
  },
  // Jev 结构化决策层（NeoHorse-Jev-4B @ tokenrhythm.studio）：默认 enforce；
  // 未配置 JEV_API_KEY 时编排层静默回退基线路由。shadow 只记录分歧，canary 按百分比放量，off 关闭。
  // 模型可能仅对灰度账号开放（403 MODEL_ACCESS_DENIED）：命中后按 unavailableCooldownMs 冷却，
  // 期间不逐条请求上游，冷却结束自动重试（放量后无需重启）。
  jev: {
    enabled: jevEnabled,
    mode: jevMode,
    apiKey: process.env.JEV_API_KEY || process.env.TOKENRHYTHM_API_KEY || process.env.TYPESAFE_API_KEY || '',
    endpoint: process.env.JEV_DECISION_ENDPOINT || 'https://tokenrhythm.studio/v1/decision',
    model: process.env.JEV_DECISION_MODEL || 'NeoHorse-Jev-4B',
    timeoutMs: parseInt(process.env.JEV_DECISION_TIMEOUT_MS, 10) || 1500,
    maxRetries: Number.isFinite(jevMaxRetriesEnv)
      ? Math.min(Math.max(jevMaxRetriesEnv, 0), 2)
      : 1,
    // NaN 会让置信度比较恒为 false（门禁被绕过），必须回退默认
    minConfidence: numberEnv(process.env.JEV_DECISION_MIN_CONFIDENCE, 0.55, { min: 0, max: 1 }),
    rolloutPercent: Number.isFinite(jevRolloutEnv)
      ? Math.min(Math.max(jevRolloutEnv, 0), 100)
      : (jevMode === 'canary' ? 0 : 100),
    includeHistory: process.env.JEV_DECISION_INCLUDE_HISTORY === 'true',
    maxMessageChars: parseInt(process.env.JEV_DECISION_MAX_MESSAGE_CHARS, 10) || 4000,
    maxHistoryItems: parseInt(process.env.JEV_DECISION_MAX_HISTORY_ITEMS, 10) || 4,
    maxHistoryChars: parseInt(process.env.JEV_DECISION_MAX_HISTORY_CHARS, 10) || 1200,
    policyVersion: process.env.JEV_DECISION_POLICY_VERSION || 'route-capability-v3',
    // /api/decision 直连入参上限（与路由无关，防超长 state 撑爆计费）
    maxStateChars: Number.isFinite(jevMaxStateCharsEnv)
      ? Math.min(Math.max(jevMaxStateCharsEnv, 100), 50000)
      : 8000,
    maxQuestions: Number.isFinite(jevMaxQuestionsEnv)
      ? Math.min(Math.max(jevMaxQuestionsEnv, 1), 20)
      : 8,
    maxInstructionsChars: parseInt(process.env.JEV_DECISION_MAX_INSTRUCTIONS_CHARS, 10) || 2000,
    unavailableCooldownMs: Number.isFinite(jevCooldownEnv)
      ? Math.min(Math.max(jevCooldownEnv, 0), 3600000)
      : 300000,
  },
  // 轻量 Agent 工具调度（V2.0）：默认启用；AGENT_TOOL_ENABLED=false 可一键回退 RAG
  agent: {
    toolEnabled: process.env.AGENT_TOOL_ENABLED !== 'false',
    // 工具决策/执行超时（毫秒）
    decideTimeoutMs: parseInt(process.env.AGENT_DECIDE_TIMEOUT_MS, 10) || 15000,
    toolTimeoutMs: parseInt(process.env.AGENT_TOOL_TIMEOUT_MS, 10) || 15000,
    // 多轮工具调度上限（L2）：最多轮次，防止无限循环；配合无进展检测强制收尾
    maxToolRounds: parseInt(process.env.AGENT_MAX_TOOL_ROUNDS, 10) || 2,
    // 上下文压缩分层（2026-09-03 新增，借鉴 AgentHarness 四层压缩中的两层）：
    // L1 大结果落盘：单条 tool result 超阈值时完整内容写入 toolSpillDir，上下文只留摘要+引用
    // L2 历史 tool result 替换：仅保留最近 toolResultKeepRounds 轮完整结果，更早轮次替换为占位符
    // AGENT_CONTEXT_COMPACTION=false 一键回退
    contextCompactionEnabled: process.env.AGENT_CONTEXT_COMPACTION !== 'false',
    toolResultSpillThreshold: parseInt(process.env.AGENT_TOOL_RESULT_SPILL_THRESHOLD, 10) || 2000,
    toolResultKeepRounds: Math.max(parseInt(process.env.AGENT_TOOL_RESULT_KEEP_ROUNDS, 10) || 1, 1),
    toolSpillDir: process.env.AGENT_TOOL_SPILL_DIR || path.join(__dirname, '..', '..', 'data', 'tool-spills'),
    toolSpillMaxFiles: parseInt(process.env.AGENT_TOOL_SPILL_MAX_FILES, 10) || 200,
    toolSpillTtlMs: parseInt(process.env.AGENT_TOOL_SPILL_TTL_MS, 10) || 60 * 60 * 1000,
    toolSpillMaxBytes: parseInt(process.env.AGENT_TOOL_SPILL_MAX_BYTES, 10) || 64 * 1024 * 1024,
    maxToolCallsPerRound: Math.max(parseInt(process.env.AGENT_MAX_TOOL_CALLS_PER_ROUND, 10) || 4, 1),
    // 决策上下文边界（此前是 buildDecisionMessages 里的魔法数：12 条 / 单条 2000 /
    // 总量 6000 / 当前消息 4000 字符），收口到 config 便于按模型上下文窗口调整
    decisionMaxHistoryMessages: numberEnv(process.env.AGENT_DECISION_MAX_HISTORY_MESSAGES, 12, { min: 1, max: 50, integer: true }),
    decisionHistoryMessageMaxChars: numberEnv(process.env.AGENT_DECISION_HISTORY_MESSAGE_MAX_CHARS, 2000, { min: 100, max: 8000, integer: true }),
    decisionHistoryTotalMaxChars: numberEnv(process.env.AGENT_DECISION_HISTORY_TOTAL_MAX_CHARS, 6000, { min: 200, max: 20000, integer: true }),
    decisionCurrentMessageMaxChars: numberEnv(process.env.AGENT_DECISION_CURRENT_MESSAGE_MAX_CHARS, 4000, { min: 100, max: 16000, integer: true }),
    // 自省修复（validate -> feedback -> regenerate，最多 1 轮）：
    // 空回答 / 工具全失败 / 低溯源时把确定性反馈回注模型重写一次；AGENT_SELF_REPAIR=false 关闭
    selfRepairEnabled: process.env.AGENT_SELF_REPAIR !== 'false',
    selfRepairMaxRounds: Math.min(Math.max(parseInt(process.env.AGENT_SELF_REPAIR_ROUNDS, 10) || 1, 0), 2),
  },
  // 校园百科（Wiki）编译期治理：入库/上架时一次性梳理互链，查询期不再现算
  wiki: {
    // 词条上架时让 LLM 从候选词条里挑关联页（fire-and-forget，不阻塞上下架响应）；
    // 失败或关闭时相关词条回退前端按分类推荐，不影响可用性
    relationCompileEnabled: process.env.WIKI_RELATION_COMPILE_ENABLED !== 'false',
    relationCompileMaxCandidates: Math.min(Math.max(parseInt(process.env.WIKI_RELATION_MAX_CANDIDATES, 10) || 20, 1), 50),
    relationCompileMaxRelated: Math.min(Math.max(parseInt(process.env.WIKI_RELATION_MAX_RELATED, 10) || 5, 1), 10),
    relationCompileTimeoutMs: parseInt(process.env.WIKI_RELATION_TIMEOUT_MS, 10) || 8000,
  },
  // 知识图谱（2026-12-26 新增，GraphRAG 设计方案校园落地）：受控 Schema 建图与三态锚定。
  // KG_ENABLED=false 一键回退关闭（前端页面显示未启用，文档删除不再联动清图）
  graph: {
    enabled: process.env.KG_ENABLED !== 'false',
    // LLM 语义补边草稿：KG_SEMANTIC_DRAFT=false 时重建只跑确定性层，零 Token
    semanticDraftEnabled: process.env.KG_SEMANTIC_DRAFT !== 'false',
    // 对话 RAG 三态闸门（2026-12-26）：found→图谱导航管道；ambiguous→候选辅助；
    // not_found→降级 Qdrant（校园图谱是词条/章节概念子集，不对正文细节问题硬拒答）。
    // 2027-01-01 起按产品策略默认开启；质量风险与历史 A/B 负面结果保留在评测文档中。
    ragGateEnabled: process.env.KG_RAG_GATE !== 'false',
  },
  // 记忆系统（2026-09-03 新增）：LLM 记忆提取与分类治理
  memory: {
    // LLM 记忆提取：从每轮对话中抽取 偏好/错误反馈/事实/外部参考 四类记忆（fire-and-forget，
    // 失败自动回退正则提取）。MEMORY_LLM_EXTRACTION=false 关闭（每轮省一次 LLM 调用）
    llmExtractionEnabled: process.env.MEMORY_LLM_EXTRACTION !== 'false',
    // 语义去重阈值：同类型记忆 cosine 相似度 ≥ 该值视为重复，执行合并（而非新增）
    dedupSimilarity: Number.parseFloat(process.env.MEMORY_DEDUP_SIMILARITY || '0.9'),
  },
  // 证据不足时的检索改写阶段，挂在 RagService 内，失败回落普通 RAG。默认关闭，避免多一次改写挡在首 token 前。
  agenticRag: {
    enabled: process.env.AGENTIC_RAG_ENABLED === 'true',
    // 最多 3 轮，避免检索循环失控
    maxRounds: Math.min(Math.max(parseInt(process.env.AGENTIC_RAG_MAX_ROUNDS, 10) || 2, 1), 3),
    maxDurationMs: parseInt(process.env.AGENTIC_RAG_MAX_DURATION_MS, 10) || 20000,
    rewriteTimeoutMs: parseInt(process.env.AGENTIC_RAG_REWRITE_TIMEOUT_MS, 10) || 8000,
    minSources: Math.max(parseInt(process.env.AGENTIC_RAG_MIN_SOURCES, 10) || 1, 1),
  },
  // 自有账号系统配置
  auth: {
    inviteCode: process.env.AUTH_INVITE_CODE || '',
  },
  // 用户级配额限制（每日 LLM 调用次数）。0 是合法值：
  // dailyLimit=0 停用所有登录用户、anonymousLimit=0 关闭匿名通道
  quota: {
    dailyLimit: numberEnv(process.env.QUOTA_DAILY_LIMIT, 100, { min: 0, max: 100000, integer: true }),
    anonymousLimit: numberEnv(process.env.QUOTA_ANONYMOUS_LIMIT, 20, { min: 0, max: 100000, integer: true }),
  },
  // 请求级 LLM 成本硬门禁：单次请求的 LLM 调用数 / token 总量超限后，
  // 后续调用 fail-closed（上游各链路均有降级路径）。默认阈值宽松，只拦截失控循环
  costGate: {
    enabled: process.env.COST_GATE_ENABLED !== 'false',
    maxLlmCalls: parseInt(process.env.COST_GATE_MAX_LLM_CALLS, 10) || 16,
    maxTotalTokens: parseInt(process.env.COST_GATE_MAX_TOTAL_TOKENS, 10) || 120000,
  },
  jobs: {
    // sqlite = 现有持久化 Job 表；redis 是可选共享协调层（通知/租约），不改变事实来源。
    queueBackend: process.env.JOB_QUEUE_BACKEND || 'sqlite',
    runnerEnabled: process.env.JOB_RUNNER_ENABLED !== 'false',
    schedulerEnabled: process.env.JOB_SCHEDULER_ENABLED !== 'false',
    retentionDays: Math.max(parseInt(process.env.JOB_RETENTION_DAYS, 10) || 30, 1),
    pruneIntervalMs: Math.max(parseInt(process.env.JOB_PRUNE_INTERVAL_MS, 10) || 60 * 60 * 1000, 60 * 1000),
  },
  runtime: {
    role: process.env.PROCESS_ROLE || 'api',
  },
  redis: {
    url: process.env.REDIS_URL || '',
    enabled: Boolean(process.env.REDIS_URL),
    timeoutMs: Math.max(parseInt(process.env.REDIS_TIMEOUT_MS, 10) || 1500, 100),
    jobsChannel: process.env.REDIS_JOBS_CHANNEL || 'wut:jobs:available',
  },
  storage: {
    // local = backend/data/objects；s3 = AWS S3 / MinIO / 兼容 SigV4 的 OSS endpoint。
    backend: process.env.OBJECT_STORAGE_BACKEND || 'local',
    localDir: process.env.OBJECT_STORAGE_LOCAL_DIR || path.join(__dirname, '..', '..', 'data', 'objects'),
    s3: {
      endpoint: process.env.S3_ENDPOINT || '',
      region: process.env.S3_REGION || 'us-east-1',
      bucket: process.env.S3_BUCKET || '',
      accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
      timeoutMs: parseInt(process.env.S3_TIMEOUT_MS, 10) || 5000,
    },
  },
  database: {
    backend: process.env.DATABASE_BACKEND || 'mysql',
    url: process.env.DATABASE_URL || '',
    poolMax: Math.max(parseInt(process.env.DATABASE_POOL_MAX, 10) || 10, 1),
    idleTimeoutMs: Math.max(parseInt(process.env.DATABASE_IDLE_TIMEOUT_MS, 10) || 30000, 1000),
    connectTimeoutMs: Math.max(parseInt(process.env.DATABASE_CONNECT_TIMEOUT_MS, 10) || 5000, 500),
    ssl: process.env.DATABASE_SSL === 'true',
    sslRejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false',
  },
  // 管理员登录配置（密码未设置时生成随机密码，禁止空密码）
  admin: (() => {
    const fs = require('fs');
    const path = require('path');
    const username = process.env.ADMIN_USERNAME || 'admin';
    const fromEnv = process.env.ADMIN_PASSWORD || '';

    if (fromEnv) {
      // 环境变量已接管：清理历史生成的密码文件，避免旧凭据残留磁盘
      try { fs.unlinkSync(path.join(__dirname, '../../data/admin-password.txt')); } catch { /* 不存在或不可删均可忽略 */ }
      return { username, password: fromEnv };
    }

    // 未设置 ADMIN_PASSWORD：生成随机密码写入本地文件（backend/.gitignore 已排除 data/*），
    // 重启复用同一份避免轮换；密码本身绝不打印到控制台/日志
    const credFile = path.join(__dirname, '../../data/admin-password.txt');
    try {
      const persisted = fs.existsSync(credFile) ? fs.readFileSync(credFile, 'utf8').trim() : '';
      if (persisted) {
        logEvent('warn', 'config_admin_password_reused_file', { message: '未设置 ADMIN_PASSWORD，复用已生成的管理员密码文件', credFile });
        return { username, password: persisted };
      }
      const generated = require('crypto').randomBytes(12).toString('base64url');
      fs.mkdirSync(path.dirname(credFile), { recursive: true });
      fs.writeFileSync(credFile, generated, { mode: 0o600 });
      logEvent('warn', 'config_admin_password_generated', { message: '未设置 ADMIN_PASSWORD，已生成随机管理员密码并写入文件（不打印明文）', credFile });
      logEvent('warn', 'config_admin_password_hint', { message: '请尽快在 .env 中设置 ADMIN_PASSWORD 以固定管理员密码' });
      return { username, password: generated };
    } catch (err) {
      // 落盘失败（只读文件系统等）：fail-closed，不生成无人知晓的密码，也不打印明文
      logEvent('error', 'config_admin_password_file_error', { message: '管理员密码文件读写失败', error: err.message });
      logEvent('error', 'config_admin_password_env_hint', { message: '请通过环境变量 ADMIN_PASSWORD 显式指定管理员密码' });
      return { username, password: '' };
    }
  })(),
};
