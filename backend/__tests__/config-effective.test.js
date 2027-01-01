import { describe, it, expect, vi } from 'vitest';

const {
  buildEffectiveConfigSnapshot,
  detectConfigWarnings,
  logConfigDiagnostics,
  safeUrl,
} = require('../src/services/observability/config-snapshot.service');

function makeConfig(overrides = {}) {
  return {
    runtime: { role: 'api' },
    database: { backend: 'mysql', url: 'mysql://wut:mysql-pass@mysql:3306/wut_rag' },
    redis: { enabled: false, url: 'redis://:redis-pass@redis:6379/0' },
    storage: { backend: 'local', s3: {} },
    ai: {
      apiKey: 'secret-ai-key',
      baseUrl: 'https://api.example.com/v1?token=query-secret',
      model: 'test-model',
      maxTokens: 4000,
      contextMaxChars: 12000,
      fallback: { apiKey: '', baseUrl: '' },
    },
    embedding: {
      provider: 'local',
      model: 'bge-small-zh',
      dimensions: 512,
      baseUrl: '',
      apiKey: '',
      localFilesOnly: true,
      queryInstructionEnabled: true,
      sparseIdfEnabled: true,
      batchSize: 16,
    },
    vectorStore: {
      qdrantUrl: 'http://qdrant-user:qdrant-pass@qdrant:6333/',
      collectionName: 'wuli_elf_chunks',
      vectorWeight: 0.6,
      sparseWeight: 0.4,
      fusionNorm: true,
      payloadIndexEnabled: true,
      parentTextDedup: true,
      quantization: '',
    },
    rag: {
      faithfulnessGateMode: 'off',
      groundingEnabled: true,
      hybridSearchEnabled: true,
      searchTopK: 50,
      rerankTopK: 10,
      rerankEnabled: true,
      mmrEnabled: true,
      queryDecomposeEnabled: true,
      intentRoutingEnabled: true,
      cacheEnabled: true,
    },
    agent: { toolEnabled: true },
    agenticRag: { enabled: false },
    jev: { enabled: false, mode: 'off', apiKey: '', model: 'NeoHorse-Jev-4B', endpoint: 'https://tokenrhythm.studio/v1/decision' },
    ocr: { enabled: false, model: 'step-1o-turbo-vision', detail: 'low', apiKey: '', maxPages: 30, concurrency: 2, tableOcrEnabled: true },
    upload: { parseWorkerEnabled: true, parseTimeoutMs: 120000 },
    docSanitize: { enabled: true },
    docClean: { enabled: true },
    docNormalize: { enabled: true },
    document: { dedupEnabled: true, adaptiveChunking: true },
    costGate: { enabled: true, maxLlmCalls: 16, maxTotalTokens: 120000 },
    metricsPrometheus: { enabled: false, token: '' },
    otel: { enabled: false },
    observability: { runEventLogEnabled: false },
    jobs: { queueBackend: 'sqlite', runnerEnabled: true, schedulerEnabled: true, retentionDays: 30 },
    quota: { dailyLimit: 100, anonymousLimit: 20 },
    ...overrides,
  };
}

describe('有效配置快照', () => {
  it('输出结构化快照且不泄漏任何密钥/URL 凭据', () => {
    const snapshot = buildEffectiveConfigSnapshot(makeConfig(), { NODE_ENV: 'production' });
    const serialized = JSON.stringify(snapshot);

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.runtime.nodeEnv).toBe('production');
    expect(snapshot.ai.configured).toBe(true);
    expect(snapshot.ai.baseUrl).toBe('https://api.example.com/v1');
    expect(snapshot.vectorStore.url).toBe('http://qdrant:6333/');
    expect(snapshot.embedding.dimensions).toBe(512);
    expect(snapshot.reindexRequiredOnChange).toEqual(expect.arrayContaining([
      'EMBEDDING_MODEL',
      'QDRANT_PARENT_TEXT_DEDUP',
      'QDRANT_QUANTIZATION',
    ]));

    expect(serialized).not.toContain('secret-ai-key');
    expect(serialized).not.toContain('mysql-pass');
    expect(serialized).not.toContain('redis-pass');
    expect(serialized).not.toContain('qdrant-pass');
    expect(serialized).not.toContain('query-secret');
    expect(snapshot).not.toHaveProperty('admin');
    expect(snapshot.runtime).not.toHaveProperty('password');
  });

  it('safeUrl 去掉 userinfo 与 query，非法 URL 返回占位', () => {
    expect(safeUrl('https://user:pass@host:6333/path?key=secret#hash')).toBe('https://host:6333/path');
    expect(safeUrl('not a url')).toBe('[invalid-url]');
    expect(safeUrl('')).toBe('');
  });
});

describe('配置诊断', () => {
  it('健康配置无告警', () => {
    expect(detectConfigWarnings(makeConfig(), {})).toEqual([]);
  });

  it('faithfulness 门禁非法模式与 grounding 关闭组合会告警', () => {
    const invalid = detectConfigWarnings(makeConfig({
      rag: { ...makeConfig().rag, faithfulnessGateMode: 'blocking' },
    }), {});
    expect(invalid.map((w) => w.code)).toContain('faithfulness_gate_invalid_mode');

    const noGrounding = detectConfigWarnings(makeConfig({
      rag: { ...makeConfig().rag, faithfulnessGateMode: 'enforce', groundingEnabled: false },
    }), {});
    expect(noGrounding.map((w) => w.code)).toContain('faithfulness_gate_without_grounding');
  });

  it('JEV 开启但无 Key / 非法模式告警', () => {
    const warnings = detectConfigWarnings(makeConfig({
      jev: { enabled: true, mode: 'always', apiKey: '', model: 'NeoHorse-Jev-4B', endpoint: 'https://x' },
    }), {});
    const codes = warnings.map((w) => w.code);
    expect(codes).toContain('jev_invalid_mode');
    expect(codes).toContain('jev_enabled_without_key');
  });

  it('布尔开关只认 true/false：0/1 写法不生效时给出明确告警', () => {
    const warnings = detectConfigWarnings(makeConfig(), {
      RAG_MMR_ENABLED: '0',
      RAG_HYDE_ENABLED: '1',
      RAG_CACHE_ENABLED: 'maybe',
      RAG_RERANK_ENABLED: 'false',
      AGENTIC_RAG_ENABLED: 'true',
      KG_RAG_GATE: '0',
    });
    const byEnv = Object.fromEntries(warnings.map((w) => [w.env, w.code]));
    expect(byEnv.RAG_MMR_ENABLED).toBe('boolean_false_ignored');
    expect(byEnv.RAG_HYDE_ENABLED).toBe('boolean_true_ignored');
    expect(byEnv.RAG_CACHE_ENABLED).toBe('boolean_invalid');
    expect(byEnv.RAG_RERANK_ENABLED).toBeUndefined(); // 合法 false
    expect(byEnv.AGENTIC_RAG_ENABLED).toBeUndefined(); // 合法 true
    expect(byEnv.KG_RAG_GATE).toBe('boolean_false_ignored'); // 默认开，只有 false 才关闭
  });

  it('Provider/存储/安全相关未配齐告警', () => {
    const warnings = detectConfigWarnings(makeConfig({
      embedding: { ...makeConfig().embedding, provider: 'remote', baseUrl: '', apiKey: '' },
      vectorStore: { ...makeConfig().vectorStore, vectorWeight: 0, sparseWeight: 0, quantization: 'int4' },
      storage: { backend: 's3', s3: { bucket: '', accessKeyId: '', secretAccessKey: '' } },
      metricsPrometheus: { enabled: true, token: '' },
      ocr: { ...makeConfig().ocr, enabled: true, apiKey: '' },
      ai: { ...makeConfig().ai, apiKey: '' },
    }), {});
    const codes = warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining([
      'embedding_remote_incomplete',
      'qdrant_quantization_unknown',
      'rag_weights_zero',
      's3_storage_incomplete',
      'prometheus_endpoint_unauthenticated',
      'ocr_enabled_without_key',
    ]));
  });

  it('logConfigDiagnostics 通过 logEvent 输出汇总与逐条告警', () => {
    const events = [];
    const logEvent = (level, event, payload) => events.push({ level, event, payload });
    // 测试环境注入一个已知告警 env，保证有输出
    process.env.RAG_MMR_ENABLED = '0';
    try {
      const warnings = logConfigDiagnostics({ source: 'test', logEvent });
      expect(warnings.some((w) => w.code === 'boolean_false_ignored')).toBe(true);
      expect(events[0]).toMatchObject({ level: 'warn', event: 'config_diagnostics_found', payload: expect.objectContaining({ source: 'test' }) });
      expect(events.some((e) => e.event === 'config_warning' && e.payload.code === 'boolean_false_ignored')).toBe(true);
    } finally {
      delete process.env.RAG_MMR_ENABLED;
    }
  });
});

describe('GET /api/config/effective 处理器', () => {
  it('返回 no-store 与无密钥快照', () => {
    const { effectiveConfigHandler } = require('../src/routes/config.routes');
    const res = {
      locals: { traceId: 'trace_cfg' },
      headers: {},
      setHeader(key, value) { this.headers[key] = value; },
      status: vi.fn(() => res),
      json: vi.fn(),
    };
    effectiveConfigHandler({}, res);

    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        schemaVersion: 1,
        diagnostics: expect.any(Array),
      }),
    }));
    const body = res.json.mock.calls[0][0];
    expect(JSON.stringify(body)).not.toMatch(/apiKey"\s*:/i);
  });
});
