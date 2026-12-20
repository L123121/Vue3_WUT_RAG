import { describe, expect, it, vi } from 'vitest';

/**
 * config 数值环境变量治理（numberEnv 单一入口）。
 * 每个用例设置环境变量后重新加载 config 模块（vitest 每个测试文件独立
 * 模块注册表，文件内首次 require 即取到当前 env）。
 * VITEST 已设置，config 的必需 env fail-fast 被跳过。
 */

function loadConfig(env = {}) {
  // vi.resetModules() 不清 CJS require 缓存，这里沿用仓库既有的 require.cache 模式
  delete require.cache[require.resolve('../src/config')];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return require('../src/config');
}

describe('config 数值环境变量治理', () => {
  it('未设置时使用默认值（与旧 || 写法行为一致）', () => {
    const config = loadConfig({ RAG_VECTOR_TOP_K: undefined });
    expect(config.rag.searchTopK).toBe(50);
  });

  it('合法的 0 被保留，不再被 || 吞成默认值', () => {
    const config = loadConfig({ QUOTA_ANONYMOUS_LIMIT: '0' });
    expect(config.quota.anonymousLimit).toBe(0);
  });

  it('非法值（NaN）回退默认值，不再传播进打分链路', () => {
    const config = loadConfig({ RAG_MMR_LAMBDA: 'abc', JEV_DECISION_MIN_CONFIDENCE: 'oops' });
    expect(config.rag.mmrLambda).toBe(0.7);
    expect(config.jev.minConfidence).toBe(0.55);
  });

  it('越界值被 clamp 到配置区间', () => {
    const config = loadConfig({ RAG_VECTOR_TOP_K: '9999', RAG_RERANK_TOP_K: '-3' });
    expect(config.rag.searchTopK).toBe(200);
    expect(config.rag.rerankTopK).toBe(1);
  });

  it('权重类配置 0..1 区间：0 合法、越界收敛', () => {
    const config = loadConfig({ RAG_VECTOR_WEIGHT: '0', RAG_SPARSE_WEIGHT: '7' });
    expect(config.rag.vectorWeight).toBe(0);
    expect(config.vectorStore.sparseWeight).toBe(1);
  });

  it('privacy 留存天数 0 = 不限期，不再被吞成默认 30 天', () => {
    const config = loadConfig({ RUN_EVENT_LOG_RETENTION_DAYS: '0' });
    expect(config.privacy.runEventLogRetentionDays).toBe(0);
  });

  it('整数配置截断小数（topK 传 12.9 按 12 生效）', () => {
    const config = loadConfig({ RAG_VECTOR_TOP_K: '12.9' });
    expect(config.rag.searchTopK).toBe(12);
  });

  it('JEV 默认开启（只有显式 false 才关闭），未指定 mode 时默认 enforce', () => {
    const previous = {
      JEV_DECISION_ENABLED: process.env.JEV_DECISION_ENABLED,
      JEV_DECISION_MODE: process.env.JEV_DECISION_MODE,
    };
    try {
      const byDefault = loadConfig({ JEV_DECISION_ENABLED: undefined, JEV_DECISION_MODE: undefined });
      expect(byDefault.jev.enabled).toBe(true);
      expect(byDefault.jev.mode).toBe('enforce');

      const disabled = loadConfig({ JEV_DECISION_ENABLED: 'false', JEV_DECISION_MODE: undefined });
      expect(disabled.jev.enabled).toBe(false);
      expect(disabled.jev.mode).toBe('off');

      const shadow = loadConfig({ JEV_DECISION_ENABLED: undefined, JEV_DECISION_MODE: 'shadow' });
      expect(shadow.jev.enabled).toBe(true);
      expect(shadow.jev.mode).toBe('shadow');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('未设置 DATABASE_BACKEND 时默认 mysql，显式 sqlite 可回退', () => {
    const previousBackend = process.env.DATABASE_BACKEND;
    const previousUrl = process.env.DATABASE_URL;
    try {
      expect(loadConfig({ DATABASE_BACKEND: undefined, DATABASE_URL: undefined }).database.backend).toBe('mysql');
      expect(loadConfig({ DATABASE_BACKEND: 'sqlite' }).database.backend).toBe('sqlite');
    } finally {
      if (previousBackend === undefined) delete process.env.DATABASE_BACKEND;
      else process.env.DATABASE_BACKEND = previousBackend;
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
    }
  });
});
