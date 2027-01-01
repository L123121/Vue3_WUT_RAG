"use strict";

/**
 * 有效配置快照与配置诊断。
 *
 * 背景：项目开关较多（检索/Agent/门禁/OCR/解析 Worker/Provider 解耦…），
 * 代码默认值与线上 .env 可能不一致，排查"为什么行为不是预期"成本高。
 * 本模块提供两类能力：
 *  1. buildEffectiveConfigSnapshot(): 只输出安全、无密钥的有效配置摘要，供管理端
 *     只读查看（显式白名单字段，不直接深拷贝 config，避免 admin.password / apiKey 泄漏）
 *  2. detectConfigWarnings(): 启动与接口侧诊断——非法枚举值、依赖开关被关闭、
 *     布尔值写法可导致静默不生效、Provider 未配置等
 *
 * ⚠️ 新增配置项时请同步在这里登记（或确认是否应出现在运维快照中）。
 */

// 仅匹配以敏感词结尾的字段名（如 apiKey / qdrantApiKey / secret / password / token），
// 避免把 maxTokens / maxTotalTokens 这类正常数值配置误判为密钥字段
const SECRET_LIKE = /(api[-_]?key|secret|password|passwd|credential|token)$/i;
const BOOLEAN_TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const BOOLEAN_FALSE_VALUES = new Set(['false', '0', 'no', 'off']);

// 默认开启、只有显式 `false` 才关闭的开关（与 config/index.js 的 `!== 'false'` 口径一致）
const DEFAULT_ON_FLAGS = [
  'DOC_SANITIZE_ENABLED', 'DOC_CLEAN_ENABLED', 'DOC_NORMALIZE_ENABLED',
  'DOC_DEDUP_ENABLED', 'DOC_ADAPTIVE_CHUNKING',
  'RAG_HYBRID_SEARCH', 'RAG_RERANK_ENABLED', 'RAG_MMR_ENABLED',
  'RAG_AUTO_CATEGORY_FILTER', 'RAG_GROUNDING_ENABLED', 'RAG_QUERY_DECOMPOSE_ENABLED',
  'INTENT_ROUTING_ENABLED', 'RAG_CACHE_ENABLED', 'RAG_WIKI_FIRST_ENABLED',
  'RAG_WIKI_HYBRID_ENABLED', 'AGENT_TOOL_ENABLED', 'AGENT_CONTEXT_COMPACTION',
  'AGENT_SELF_REPAIR', 'WIKI_RELATION_COMPILE_ENABLED', 'MEMORY_LLM_EXTRACTION',
  'OCR_ENABLED', 'OCR_TABLE_ENABLED', 'COST_GATE_ENABLED',
  'JOB_RUNNER_ENABLED', 'JOB_SCHEDULER_ENABLED', 'FILE_PARSE_WORKER',
  'QDRANT_PAYLOAD_INDEX', 'QDRANT_PARENT_TEXT_DEDUP', 'RAG_FUSION_NORM',
  'JEV_DECISION_ENABLED', 'KG_ENABLED', 'KG_SEMANTIC_DRAFT', 'KG_RAG_GATE',
];

// 默认关闭、只有显式 `true` 才开启的开关（与 config/index.js 的 `=== 'true'` 口径一致）
const DEFAULT_OFF_FLAGS = [
  'AGENTIC_RAG_ENABLED', 'INTENT_CLASSIFY_ENABLED', 'RAG_SEMANTIC_CACHE_ENABLED',
  'RAG_HYDE_ENABLED', 'RAG_STEP_BACK_ENABLED',
  'METRICS_PROMETHEUS_ENABLED', 'RUN_EVENT_LOG_ENABLED', 'RUN_EVENT_LOG_INCLUDE_CONTENT',
  'CAMPUS_RADAR_ENABLED', 'AGENT_RUNTIME_ENABLED', 'DATABASE_SSL',
];

const GATE_MODES = new Set(['off', 'warn', 'enforce']);
const JEV_MODES = new Set(['off', 'shadow', 'canary', 'enforce']);

function truthy(value) {
  return value === true || (typeof value === 'string' && value.trim().length > 0);
}

/** 只保留协议 + 主机 + 路径，去掉 URL 里的 userinfo / query（可能带凭据） */
function safeUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function pick(obj, key, fallback = undefined) {
  return obj && obj[key] !== undefined ? obj[key] : fallback;
}

function detectBooleanWarnings(env = process.env) {
  const warnings = [];
  for (const name of DEFAULT_ON_FLAGS) {
    const raw = env[name];
    if (raw === undefined) continue;
    const normalized = String(raw).trim().toLowerCase();
    if (normalized === 'false' || normalized === 'true') continue;
    if (BOOLEAN_FALSE_VALUES.has(normalized)) {
      warnings.push({
        code: 'boolean_false_ignored',
        env: name,
        level: 'warn',
        message: `${name}=${raw} 不会关闭该开关（仅显式 false 生效），当前仍按开启处理`,
      });
    } else if (!BOOLEAN_TRUE_VALUES.has(normalized)) {
      warnings.push({
        code: 'boolean_invalid',
        env: name,
        level: 'warn',
        message: `${name}=${raw} 不是合法布尔值（应为 true/false），当前按开启处理`,
      });
    }
  }
  for (const name of DEFAULT_OFF_FLAGS) {
    const raw = env[name];
    if (raw === undefined) continue;
    const normalized = String(raw).trim().toLowerCase();
    if (normalized === 'false' || normalized === 'true') continue;
    if (BOOLEAN_TRUE_VALUES.has(normalized)) {
      warnings.push({
        code: 'boolean_true_ignored',
        env: name,
        level: 'warn',
        message: `${name}=${raw} 不会开启该开关（仅显式 true 生效），当前仍按关闭处理`,
      });
    } else if (!BOOLEAN_FALSE_VALUES.has(normalized)) {
      warnings.push({
        code: 'boolean_invalid',
        env: name,
        level: 'warn',
        message: `${name}=${raw} 不是合法布尔值（应为 true/false），当前按关闭处理`,
      });
    }
  }
  return warnings;
}

/**
 * 诊断当前配置中的可疑/失效组合。
 * @param {Object} [cfg] 配置对象（默认读取当前 config 单例）
 * @param {Object} [env] 环境变量（默认 process.env）
 * @returns {Array<{code:string, level:'warn'|'error', message:string, env?:string}>}
 */
function detectConfigWarnings(cfg = require('../../config'), env = process.env) {
  const warnings = [];
  const push = (code, message, extra = {}) => warnings.push({ code, level: 'warn', message, ...extra });

  const gateMode = String(pick(cfg.rag, 'faithfulnessGateMode', 'off')).toLowerCase();
  if (!GATE_MODES.has(gateMode)) {
    push('faithfulness_gate_invalid_mode', `RAG_FAITHFULNESS_GATE=${gateMode} 无效（可选 off/warn/enforce），当前按 off 处理`, { env: 'RAG_FAITHFULNESS_GATE' });
  }
  if (gateMode !== 'off' && GATE_MODES.has(gateMode) && cfg.rag?.groundingEnabled === false) {
    push('faithfulness_gate_without_grounding', 'faithfulness 门禁已开启但 RAG_GROUNDING_ENABLED=false，grounding 不产生结果导致门禁不会生效', { env: 'RAG_GROUNDING_ENABLED' });
  }

  const jevMode = String(pick(cfg.jev, 'mode', 'off')).toLowerCase();
  if (cfg.jev?.enabled && !JEV_MODES.has(jevMode)) {
    push('jev_invalid_mode', `JEV_DECISION_MODE=${jevMode} 无效（可选 off/shadow/canary/enforce）`, { env: 'JEV_DECISION_MODE' });
  }
  if (cfg.jev?.enabled && !truthy(cfg.jev?.apiKey)) {
    push('jev_enabled_without_key', 'JEV 决策已启用（默认开启，只有 JEV_DECISION_ENABLED=false 才关闭）但未配置 JEV_API_KEY / TOKENRHYTHM_API_KEY，将静默回退基线路由', { env: 'JEV_API_KEY' });
  }

  if (cfg.embedding?.provider === 'remote' && (!truthy(cfg.embedding?.baseUrl) || !truthy(cfg.embedding?.apiKey))) {
    push('embedding_remote_incomplete', 'EMBEDDING_PROVIDER=remote 但 EMBEDDING_BASE_URL 或 EMBEDDING_API_KEY 未配置', { env: 'EMBEDDING_PROVIDER' });
  }

  if (cfg.vectorStore?.quantization && !['int8'].includes(String(cfg.vectorStore.quantization).toLowerCase())) {
    push('qdrant_quantization_unknown', `QDRANT_QUANTIZATION=${cfg.vectorStore.quantization} 暂不支持（仅支持 int8），实际不会开启量化`, { env: 'QDRANT_QUANTIZATION' });
  }
  const vectorWeight = Number(cfg.vectorStore?.vectorWeight ?? cfg.rag?.vectorWeight ?? 0.6);
  const sparseWeight = Number(cfg.vectorStore?.sparseWeight ?? 0.4);
  if (Number.isFinite(vectorWeight) && Number.isFinite(sparseWeight)) {
    if (vectorWeight === 0 && sparseWeight === 0) {
      push('rag_weights_zero', 'RAG_VECTOR_WEIGHT 与 RAG_SPARSE_WEIGHT 同时为 0，混合检索得分恒为 0', { env: 'RAG_VECTOR_WEIGHT' });
    } else if (Math.abs((vectorWeight + sparseWeight) - 1) > 0.01) {
      push('rag_weights_sum_mismatch', `RAG_VECTOR_WEIGHT + RAG_SPARSE_WEIGHT = ${(vectorWeight + sparseWeight).toFixed(2)}（通常应为 1，否则融合分数尺度与阈值口径会偏移）`);
    }
  }

  if (cfg.ocr?.enabled && !truthy(cfg.ocr?.apiKey) && !truthy(cfg.ai?.apiKey)) {
    push('ocr_enabled_without_key', 'OCR_ENABLED=true 但 OCR_API_KEY 与 AI_API_KEY 均未配置，扫描件/图片解析将失败', { env: 'OCR_API_KEY' });
  }

  if (cfg.storage?.backend === 's3') {
    const s3 = cfg.storage.s3 || {};
    if (!truthy(s3.bucket) || !truthy(s3.accessKeyId) || !truthy(s3.secretAccessKey)) {
      push('s3_storage_incomplete', 'OBJECT_STORAGE_BACKEND=s3 但 S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY 未配齐', { env: 'OBJECT_STORAGE_BACKEND' });
    }
  }

  if (cfg.metricsPrometheus?.enabled && !truthy(cfg.metricsPrometheus?.token)) {
    push('prometheus_endpoint_unauthenticated', 'METRICS_PROMETHEUS_ENABLED=true 且未设置 METRICS_PROMETHEUS_TOKEN，/api/metrics/prometheus 无鉴权可访问', { env: 'METRICS_PROMETHEUS_TOKEN' });
  }

  warnings.push(...detectBooleanWarnings(env));
  return warnings;
}

/**
 * 生成管理端可见的有效配置快照（无密钥）。
 * 领域字段显式挑选，后续新增敏感配置不会因为"忘了脱敏"被动泄漏。
 */
function buildEffectiveConfigSnapshot(cfg = require('../../config'), env = process.env) {
  const snapshot = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    runtime: {
      processRole: cfg.runtime?.role || 'api',
      nodeEnv: env.NODE_ENV || 'development',
      nodeVersion: process.version,
      databaseBackend: cfg.database?.backend || 'mysql',
      redisEnabled: Boolean(cfg.redis?.enabled),
      objectStorageBackend: cfg.storage?.backend || 'local',
      s3Configured: Boolean(cfg.storage?.s3?.bucket && cfg.storage?.s3?.accessKeyId && cfg.storage?.s3?.secretAccessKey),
    },
    ai: {
      configured: Boolean(cfg.ai?.apiKey),
      baseUrl: safeUrl(cfg.ai?.baseUrl),
      model: cfg.ai?.model,
      maxTokens: cfg.ai?.maxTokens,
      contextMaxChars: cfg.ai?.contextMaxChars,
      fallbackConfigured: Boolean(cfg.ai?.fallback?.apiKey && cfg.ai?.fallback?.baseUrl),
    },
    embedding: {
      provider: cfg.embedding?.provider,
      model: cfg.embedding?.model,
      dimensions: cfg.embedding?.dimensions,
      baseUrl: safeUrl(cfg.embedding?.baseUrl),
      remoteConfigured: Boolean(cfg.embedding?.baseUrl && cfg.embedding?.apiKey),
      localFilesOnly: cfg.embedding?.localFilesOnly,
      queryInstructionEnabled: cfg.embedding?.queryInstructionEnabled,
      sparseIdfEnabled: cfg.embedding?.sparseIdfEnabled,
      batchSize: cfg.embedding?.batchSize,
    },
    vectorStore: {
      url: safeUrl(cfg.vectorStore?.qdrantUrl),
      collection: cfg.vectorStore?.collectionName,
      vectorWeight: cfg.vectorStore?.vectorWeight,
      sparseWeight: cfg.vectorStore?.sparseWeight,
      fusionNorm: cfg.vectorStore?.fusionNorm,
      payloadIndexEnabled: cfg.vectorStore?.payloadIndexEnabled,
      parentTextDedup: cfg.vectorStore?.parentTextDedup,
      quantization: cfg.vectorStore?.quantization || 'none',
    },
    rag: {
      hybridSearchEnabled: cfg.rag?.hybridSearchEnabled,
      searchTopK: cfg.rag?.searchTopK,
      rerankTopK: cfg.rag?.rerankTopK,
      rerankEnabled: cfg.rag?.rerankEnabled,
      cliffMode: cfg.rag?.cliffMode,
      maxContextLength: cfg.rag?.maxContextLength,
      minSourceScore: cfg.rag?.minSourceScore,
      rrfK: cfg.rag?.rrfK,
      mmrEnabled: cfg.rag?.mmrEnabled,
      mmrLambda: cfg.rag?.mmrLambda,
      mmrMaxSim: cfg.rag?.mmrMaxSim,
      autoCategoryFilter: cfg.rag?.autoCategoryFilter,
      queryDecomposeEnabled: cfg.rag?.queryDecomposeEnabled,
      queryDecomposeMaxSubQueries: cfg.rag?.queryDecomposeMaxSubQueries,
      hydeEnabled: cfg.rag?.hydeEnabled,
      stepBackEnabled: cfg.rag?.stepBackEnabled,
      intentRoutingEnabled: cfg.rag?.intentRoutingEnabled,
      intentClassifyEnabled: cfg.rag?.intentClassifyEnabled,
      cacheEnabled: cfg.rag?.cacheEnabled,
      semanticCacheEnabled: cfg.rag?.semanticCacheEnabled,
      semanticCacheThreshold: cfg.rag?.semanticCacheThreshold,
      wikiFirstEnabled: cfg.rag?.wikiFirstEnabled,
      wikiFirstHybridEnabled: cfg.rag?.wikiFirstHybridEnabled,
    },
    agent: {
      toolEnabled: cfg.agent?.toolEnabled,
      decideTimeoutMs: cfg.agent?.decideTimeoutMs,
      toolTimeoutMs: cfg.agent?.toolTimeoutMs,
      maxToolRounds: cfg.agent?.maxToolRounds,
      contextCompactionEnabled: cfg.agent?.contextCompactionEnabled,
      selfRepairEnabled: cfg.agent?.selfRepairEnabled,
      selfRepairMaxRounds: cfg.agent?.selfRepairMaxRounds,
    },
    agenticRag: {
      enabled: cfg.agenticRag?.enabled,
      maxRounds: cfg.agenticRag?.maxRounds,
      maxDurationMs: cfg.agenticRag?.maxDurationMs,
    },
    jev: {
      enabled: Boolean(cfg.jev?.enabled),
      mode: cfg.jev?.mode,
      configured: Boolean(cfg.jev?.apiKey),
      model: cfg.jev?.model,
      endpoint: safeUrl(cfg.jev?.endpoint),
      minConfidence: cfg.jev?.minConfidence,
      rolloutPercent: cfg.jev?.rolloutPercent,
    },
    groundingAndSafety: {
      groundingEnabled: cfg.rag?.groundingEnabled,
      groundingMinSupport: cfg.rag?.groundingMinSupport,
      faithfulnessGateMode: cfg.rag?.faithfulnessGateMode,
      faithfulnessGateMinCoverage: cfg.rag?.faithfulnessGateMinCoverage,
      costGate: {
        enabled: cfg.costGate?.enabled,
        maxLlmCalls: cfg.costGate?.maxLlmCalls,
        maxTotalTokens: cfg.costGate?.maxTotalTokens,
      },
    },
    ingestion: {
      sanitizeEnabled: cfg.docSanitize?.enabled,
      cleanEnabled: cfg.docClean?.enabled,
      normalizeEnabled: cfg.docNormalize?.enabled,
      dedupEnabled: cfg.document?.dedupEnabled,
      adaptiveChunking: cfg.document?.adaptiveChunking,
      maxParentChars: cfg.document?.maxParentChars,
    },
    ocr: {
      enabled: Boolean(cfg.ocr?.enabled),
      model: cfg.ocr?.model,
      detail: cfg.ocr?.detail,
      maxPages: cfg.ocr?.maxPages,
      concurrency: cfg.ocr?.concurrency,
      tableOcrEnabled: cfg.ocr?.tableOcrEnabled,
      providerConfigured: Boolean(cfg.ocr?.apiKey),
    },
    upload: {
      parseWorkerEnabled: cfg.upload?.parseWorkerEnabled !== false,
      parseTimeoutMs: cfg.upload?.parseTimeoutMs,
    },
    observability: {
      prometheusEnabled: Boolean(cfg.metricsPrometheus?.enabled),
      prometheusTokenConfigured: Boolean(cfg.metricsPrometheus?.token),
      otelEnabled: Boolean(cfg.otel?.enabled),
      runEventLogEnabled: Boolean(cfg.observability?.runEventLogEnabled),
    },
    jobs: {
      queueBackend: cfg.jobs?.queueBackend,
      runnerEnabled: cfg.jobs?.runnerEnabled,
      schedulerEnabled: cfg.jobs?.schedulerEnabled,
      retentionDays: cfg.jobs?.retentionDays,
    },
    quota: {
      dailyLimit: cfg.quota?.dailyLimit,
      anonymousLimit: cfg.quota?.anonymousLimit,
    },
    // 改这些值后必须全量重建索引 / collection 才会完全生效
    reindexRequiredOnChange: [
      'EMBEDDING_MODEL',
      'EMBEDDING_DIMENSIONS',
      'EMBEDDING_PROVIDER',
      'EMBEDDING_SPARSE_IDF',
      'QDRANT_COLLECTION',
      'QDRANT_QUANTIZATION',
      'QDRANT_PARENT_TEXT_DEDUP',
      'DOC_ADAPTIVE_CHUNKING',
    ],
  };

  // 兜底校验：快照里不允许出现任何密钥类字段
  const assertNoSecrets = (value, path = '$') => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_LIKE.test(key) && !/Configured$/.test(key)) {
        throw new Error(`effective config snapshot leaked secret-like field at ${path}.${key}`);
      }
      assertNoSecrets(item, `${path}.${key}`);
    }
  };
  assertNoSecrets(snapshot);

  return {
    ...snapshot,
    diagnostics: detectConfigWarnings(cfg, env),
  };
}

/** 启动时输出配置诊断，避免"配了没生效"静默存在 */
function logConfigDiagnostics({ source = 'api', logEvent } = {}) {
  const emit = logEvent || require('./observability.service').logEvent;
  const warnings = detectConfigWarnings();
  if (warnings.length === 0) {
    emit('info', 'config_diagnostics_clean', { source });
    return warnings;
  }
  emit('warn', 'config_diagnostics_found', { source, count: warnings.length, codes: warnings.map((w) => w.code) });
  for (const warning of warnings) {
    emit('warn', 'config_warning', {
      source,
      code: warning.code,
      env: warning.env || null,
      message: warning.message,
    });
  }
  return warnings;
}

module.exports = {
  buildEffectiveConfigSnapshot,
  detectConfigWarnings,
  logConfigDiagnostics,
  safeUrl,
  DEFAULT_ON_FLAGS,
  DEFAULT_OFF_FLAGS,
};
