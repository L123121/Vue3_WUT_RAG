"use strict";

const { logEvent } = require('../observability/observability.service');

const path = require('path');
const crypto = require('crypto');
const { resolveOnnxDtype } = require('../../utils/onnx-model-variant');
const config = require('../../config');

const DEFAULT_DENSE_DIM = 512;   // BGE-small-zh 输出 512 维
const DEFAULT_SPARSE_DIM = 250002;
const DEFAULT_MODEL = 'Xenova/bge-small-zh-v1.5';
const DEFAULT_CACHE_DIR = path.resolve(__dirname, '../../../.model-cache');
const EMBED_CACHE_MAX = 2000;    // 向量缓存上限，防止无限增长
const DEFAULT_BATCH_SIZE = 16;   // 单次 ONNX 推理的批大小

/**
 * BGE-zh v1.5 系列是 s2p（sentence-to-passage）非对称检索模型：
 * 模型卡要求**查询侧**加该指令前缀，**文档侧**不加。
 * 漏掉前缀等于放弃了模型训练时的非对称性——索引侧向量不变，所以补上后无需重建索引。
 */
const BGE_QUERY_INSTRUCTION = '为这个句子生成表示以用于检索相关文章：';

const {
  SparseStats,
  getSparseStats,
  setSparseStats,
  getSparseStatsVersion,
  hashStr,
  tokenize,
  localSparse,
  buildSparseStats,
} = require('./embedding-sparse.service');

// ── 模块级质量信号（跨实例共享）──────────────────────────────────────
// isAvailable 恒为 true（缺模型时 n-gram 降级仍能产出向量），所以"可用"不等于
// "质量正常"：健康检查全绿而检索质量已塌，正是 round-22 生产事故的形态。
// 降级次数单独累计，供健康检查读取；放在模块作用域是为了让各处的
// new EmbeddingService() 实例共享同一份观测值。
let _degradedEncodeCount = 0;
let _lastDegradedAt = null;
// 模型加载在进程内按 (model, cacheDir, localFilesOnly) 共享：多个实例不再各自加载一份 ONNX 会话。
// 加载失败会被缓存（与此前单实例行为一致），因此 failed 是进程级的确定状态。
const _modelLoads = new Map();
let _modelState = 'idle'; // idle | loading | loaded | failed
let _modelLoadError = null;

/**
 * 检索侧 embedding 健康快照（同步、无副作用，不触发模型加载）
 * @returns {{status: 'ok'|'degraded', degradedEncodeCount: number, lastDegradedAt: string|null}}
 */
function getEmbeddingHealth() {
  const provider = config.embedding.provider || 'local';
  const sparseStats = getSparseStats();
  return {
    status: _degradedEncodeCount > 0 || _modelState === 'failed' ? 'degraded' : 'ok',
    provider,
    model: config.embedding.model || DEFAULT_MODEL,
    dimensions: config.embedding.dimensions || DEFAULT_DENSE_DIM,
    configured: provider !== 'remote' || Boolean(config.embedding.baseUrl && config.embedding.apiKey),
    modelState: _modelState,
    ...(_modelLoadError ? { modelLoadError: _modelLoadError } : {}),
    degradedEncodeCount: _degradedEncodeCount,
    lastDegradedAt: _lastDegradedAt,
    sparseStats: sparseStats
      ? { status: 'ready', docCount: sparseStats.docCount, avgLen: Number(sparseStats.avgLen.toFixed(2)), terms: sparseStats.df.size }
      : { status: 'absent', docCount: 0, avgLen: 0, terms: 0 },
  };
}

/**
 * 混合 Embedding 服务。
 *
 * 默认使用本地 BGE-small-zh (ONNX) + n-gram sparse；provider=remote 时，
 * dense 改走 OpenAI-compatible /embeddings，sparse 仍由本地生成。
 * 入库与查询必须固定同一 provider/model/dimensions，切换后使用新 collection 全量重索引。
 */
class EmbeddingService {
  constructor(options = {}) {
    this.provider = config.embedding.provider || 'local';
    this.isRemote = this.provider === 'remote';
    this.model = config.embedding.model || DEFAULT_MODEL;
    this.baseUrl = config.embedding.baseUrl || '';
    this.apiKey = config.embedding.apiKey || '';
    this.dimensions = config.embedding.dimensions || DEFAULT_DENSE_DIM;
    this.timeoutMs = config.embedding.timeoutMs || 30000;
    this.fetch = options.fetch || globalThis.fetch;
    this.cacheDir = config.embedding.cacheDir || DEFAULT_CACHE_DIR;
    this.localFilesOnly = config.embedding.localFilesOnly !== false;
    this.sparseDim = config.embedding.sparseDim || DEFAULT_SPARSE_DIM;
    this.batchSize = Math.max(1, config.embedding.batchSize || DEFAULT_BATCH_SIZE);
    this.queryInstructionEnabled = config.embedding.queryInstructionEnabled !== false;
    this.sparseIdfEnabled = config.embedding.sparseIdfEnabled !== false;
    this._cache = new Map();
    this._localModel = null;      // 本地 ONNX BGE 模型实例
    this._modelLoading = null;    // 加载中的 promise（防重复加载）
  }

  /**
   * 懒加载本地 BGE ONNX 模型
   */
  async _ensureLocalModel() {
    if (this._localModel) return this._localModel;
    if (this._modelLoading) return this._modelLoading;

    const loadKey = `${this.model}|${this.cacheDir}|${this.localFilesOnly}`;
    const shared = _modelLoads.get(loadKey);
    if (shared) {
      this._modelLoading = shared.then((extractor) => {
        this._localModel = extractor;
        return extractor;
      });
      return this._modelLoading;
    }

    _modelState = 'loading';
    this._modelLoading = (async () => {
      try {
        const { env, pipeline } = require('@huggingface/transformers');
        env.cacheDir = this.cacheDir;
        env.localModelPath = this.cacheDir;   // local_files_only 时从该目录找模型
        env.allowLocalModels = true;
        env.allowRemoteModels = !this.localFilesOnly;

        // 与 reranker 同源问题：固定 q8 会在只放了其它量化变体（如 model_uint8.onnx）
        // 的缓存上加载失败，进而静默降级到 n-gram。这里按缓存中实际存在的变体选 dtype。
        const variant = resolveOnnxDtype(
          path.join(this.cacheDir, this.model),
          process.env.EMBEDDING_DTYPE || 'q8',
        );
        if (!variant.file) {
          logEvent('warn', 'embedding_local_model_variant_missing', {
            message: '缓存目录下未找到任何已知 ONNX 权重变体，将按请求的 dtype 加载并可能失败',
            modelDir: path.join(this.cacheDir, this.model),
            requestedDtype: variant.dtype,
          });
        } else if (variant.fallback) {
          logEvent('info', 'embedding_local_model_variant_selected', {
            message: '按缓存中实际存在的权重变体选择 dtype',
            model: this.model,
            dtype: variant.dtype,
            file: path.basename(variant.file),
          });
        }

        const extractor = await pipeline('feature-extraction', this.model, {
          dtype: variant.dtype,
          cache_dir: this.cacheDir,
          local_files_only: this.localFilesOnly,
        });
        logEvent('info', 'embedding_local_model_loaded', { model: this.model, dim: DEFAULT_DENSE_DIM });
        this._localModel = extractor;
        _modelState = 'loaded';
        return extractor;
      } catch (err) {
        logEvent('warn', 'embedding_local_model_load_failed', { error: err.message });
        this._localModel = null;
        _modelState = 'failed';
        _modelLoadError = err.message;
        return null;
      }
    })();
    _modelLoads.set(loadKey, this._modelLoading);

    return this._modelLoading;
  }

  /** 启动预热：本地加载 ONNX；远程发一条短文本验证凭据、模型权限与向量维度 */
  async warmup() {
    if (this.isRemote) {
      try {
        await this._callApiBatch(['武汉理工大学']);
        return true;
      } catch {
        return false;
      }
    }
    const extractor = await this._ensureLocalModel();
    return Boolean(extractor);
  }

  /**
   * 文档侧混合向量（索引/入库路径）：按模型卡要求**不加**查询指令前缀
   */
  async embedHybrid(text) {
    return this._embedOne(text, 'doc');
  }

  /**
   * 查询侧混合向量（检索路径）：BGE-zh v1.5 要求加指令前缀
   *
   * 前缀只作用于 dense 编码；sparse 仍基于原始文本——否则指令词会进入
   * 稀疏通道，与所有文档产生字面重叠、给全库加噪。
   * 索引侧向量不变，所以开启该前缀**无需重建索引**，可当天 A/B 对比收益。
   */
  async embedQuery(text) {
    // 远程 BGE-M3 不加本地 BGE-zh v1.5 的专用指令前缀，查询与文档可共享缓存。
    if (this.isRemote) return this._embedOne(text, 'doc');
    return this._embedOne(text, this.queryInstructionEnabled ? 'query' : 'doc');
  }

  /**
   * 单条编码统一入口。
   * mode 必须参与缓存 key：查询与文档的向量不同，共用 key 会互相命中
   * （同一句话既当文档又当查询的场景下会拿到错误的向量）。
   */
  async _embedOne(text, mode) {
    if (!text || !String(text).trim()) return null;

    const cacheKey = this._cacheKey(text, mode);
    if (this._cache.has(cacheKey)) return this._cache.get(cacheKey);

    const result = this.isRemote
      ? await this._remoteHybridEmbed(text)
      : await this._localHybridEmbed(text, { queryMode: mode === 'query' });
    this._cacheSet(cacheKey, result);
    return result;
  }

  /**
   * 批量 embedding（文档侧）：缓存命中直接复用，未命中的按 batchSize 分组，
   * 每组一次前向推理；批次失败时回退逐条路径，保持 degraded 语义不变。
   */
  async embedBatch(texts) {
    if (!Array.isArray(texts) || texts.length === 0) return [];

    const results = new Array(texts.length).fill(null);
    const pending = [];

    texts.forEach((text, index) => {
      if (!text || !String(text).trim()) return;
      const cacheKey = this._cacheKey(text, 'doc');
      if (this._cache.has(cacheKey)) {
        results[index] = this._cache.get(cacheKey);
      } else {
        pending.push({ text, index, cacheKey });
      }
    });

    if (pending.length === 0) return results;

    for (let start = 0; start < pending.length; start += this.batchSize) {
      const slice = pending.slice(start, start + this.batchSize);
      // 远程失败直接抛出，绝不降级成 512 维 n-gram 混入 1024 维 collection。
      const denseList = this.isRemote
        ? await this._callApiBatch(slice.map(item => item.text))
        : await this._localDenseBatch(slice.map(item => item.text));

      if (denseList) {
        // 整批成功：sparse 仍是纯函数，逐条算即可
        slice.forEach((item, i) => {
          const vector = denseList[i];
          const embedding = {
            dense: vector,
            sparse: this._localSparse(item.text),
            model: this.isRemote ? this.model : 'BGE-small-zh:local-onnx',
            provider: this.provider,
            dimensions: vector.length,
            degraded: false,
          };
          this._cacheSet(item.cacheKey, embedding);
          results[item.index] = embedding;
        });
      } else {
        // 仅本地批次失败允许回退逐条，逐条也会各自走 n-gram 降级
        for (const item of slice) {
          const embedding = await this._localHybridEmbed(item.text);
          this._cacheSet(item.cacheKey, embedding);
          results[item.index] = embedding;
        }
      }
    }

    return results;
  }

  /** 远程 dense + 本地 sparse；远程异常必须显式失败，禁止跨维度 n-gram 降级 */
  async _remoteHybridEmbed(text) {
    const [dense] = await this._callApiBatch([text]);
    return {
      dense,
      sparse: this._localSparse(text),
      model: this.model,
      provider: this.provider,
      dimensions: dense.length,
      degraded: false,
    };
  }

  /**
   * OpenAI-compatible 批量 Embedding 请求。
   * 按响应里的 index 还原输入顺序，并在写入 Qdrant 前严格校验维度。
   */
  async _callApiBatch(texts) {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    _modelState = 'loading';

    try {
      if (!this.baseUrl || !this.apiKey) {
        const error = new Error('远程 Embedding 未配置 EMBEDDING_BASE_URL / EMBEDDING_API_KEY');
        error.code = 'EMBEDDING_REMOTE_NOT_CONFIGURED';
        throw error;
      }
      if (typeof this.fetch !== 'function') throw new Error('当前 Node.js 运行时不支持 fetch');

      const response = await this.fetch(`${this.baseUrl.replace(/\/+$/, '')}/embeddings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: this.model, input: texts, encoding_format: 'float' }),
        signal: globalThis.AbortSignal.timeout(this.timeoutMs),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = payload?.error?.message || payload?.message || response.statusText || '未知错误';
        const error = new Error(`Embedding API ${response.status}: ${String(detail).slice(0, 300)}`);
        error.status = response.status;
        throw error;
      }
      if (!Array.isArray(payload?.data) || payload.data.length !== texts.length) {
        throw new Error(`Embedding API 返回数量异常：期望 ${texts.length}，实际 ${payload?.data?.length ?? 0}`);
      }

      const vectors = new Array(texts.length).fill(null);
      for (let i = 0; i < payload.data.length; i++) {
        const row = payload.data[i];
        const index = Number.isInteger(row?.index) ? row.index : i;
        const vector = row?.embedding;
        if (index < 0 || index >= texts.length || !Array.isArray(vector)) {
          throw new Error('Embedding API 返回结构异常：缺少有效 index / embedding');
        }
        if (vector.length !== this.dimensions || !vector.every(Number.isFinite)) {
          throw new Error(`Embedding API 向量维度异常：期望 ${this.dimensions}，实际 ${vector.length}`);
        }
        vectors[index] = vector;
      }
      if (vectors.some(vector => vector === null)) throw new Error('Embedding API 返回 index 不完整或重复');

      _modelState = 'loaded';
      _modelLoadError = null;
      return vectors;
    } catch (err) {
      _modelState = 'failed';
      _modelLoadError = err.message;
      _degradedEncodeCount += 1;
      _lastDegradedAt = new Date().toISOString();
      logEvent('warn', 'embedding_remote_request_failed', { model: this.model, error: err.message });
      throw err;
    }
  }

  /**
   * 本地 BGE-small-zh dense + n-gram sparse 混合向量
   * 模型缺失/推理失败时静默降级 n-gram，此时 model 标签必须如实反映（degraded: true），
   * 否则健康检查全绿但检索质量已塌（round-22 生产事故的排查教训）
   *
   * @param {string} text
   * @param {{queryMode?: boolean}} [options] - queryMode 时 dense 走查询指令前缀
   */
  async _localHybridEmbed(text, { queryMode = false } = {}) {
    const { vector: dense, degraded } = await this._localDense(text, { queryMode });
    return {
      dense,
      sparse: this._localSparse(text),
      model: degraded ? 'ngram-fallback' : 'BGE-small-zh:local-onnx',
      provider: this.provider,
      dimensions: dense.length,
      degraded,
    };
  }

  /**
   * 本地 BGE-small-zh 生成 dense 向量（512 维），失败降级 n-gram
   * @returns {Promise<{vector: number[], degraded: boolean}>}
   */
  async _localDense(text, { queryMode = false } = {}) {
    if (!text) return { vector: new Array(DEFAULT_DENSE_DIM).fill(0), degraded: false };

    try {
      const model = await this._ensureLocalModel();
      if (model) {
        const result = await model(this._encodeText(text, queryMode), { pooling: 'cls', normalize: true });
        return { vector: Array.from(result.data), degraded: false };
      }
    } catch (err) {
      logEvent('warn', 'embedding_infer_failed_ngram_fallback', { error: err.message });
    }

    // n-gram fallback：模型缺失或推理失败，这里才是质量真正塌掉的地方。
    // 必须让健康检查看得见（见 getEmbeddingHealth），否则就是"全绿但已塌"。
    _degradedEncodeCount += 1;
    _lastDegradedAt = new Date().toISOString();
    return { vector: this._fallbackDense(text), degraded: true };
  }

  /**
   * 批量 dense 编码：一次前向喂整批文本
   *
   * 逐条 await 会把 ONNX 的固定开销（算子调度、内存复用、会话进出）
   * 重复摊在每条上；批量前向只摊一次，索引吞吐提升数倍且不改语义。
   *
   * @param {string[]} texts
   * @returns {Promise<number[][]|null>} 失败返回 null，交由调用方回退逐条路径
   */
  async _localDenseBatch(texts) {
    if (!Array.isArray(texts) || texts.length === 0) return [];

    // 单条无需批处理，复用单条路径避免张量维度判断
    if (texts.length === 1) {
      const one = await this._localDense(texts[0]);
      return one.degraded ? null : [one.vector];
    }

    try {
      const model = await this._ensureLocalModel();
      if (!model) return null;

      const result = await model(texts, { pooling: 'cls', normalize: true });
      const dims = result.dims || [];
      const dim = dims[dims.length - 1] || DEFAULT_DENSE_DIM;
      const flat = result.data;
      if (!flat || flat.length !== dim * texts.length) {
        logEvent('warn', 'embedding_batch_shape_unexpected', { dims: dims.join('x'), expected: dim * texts.length, actual: flat ? flat.length : 0 });
        return null;
      }

      const out = [];
      for (let i = 0; i < texts.length; i++) {
        out.push(Array.from(flat.slice(i * dim, (i + 1) * dim)));
      }
      return out;
    } catch (err) {
      logEvent('warn', 'embedding_batch_infer_failed_fallback', { error: err.message, size: texts.length });
      return null;
    }
  }

  /**
   * 查询/文档编码文本：查询侧补模型要求的指令前缀
   */
  _encodeText(text, queryMode) {
    if (!queryMode || !this.queryInstructionEnabled) return text;
    return `${BGE_QUERY_INSTRUCTION}${text}`;
  }

  /**
   * n-gram 哈希 dense（512 维）——仅作为 fallback
   */
  _fallbackDense(text) {
    const normalized = String(text).toLowerCase().trim();
    const vec = new Float64Array(DEFAULT_DENSE_DIM);

    for (let i = 0; i < normalized.length - 1; i++) {
      const hash = this._hashStr(normalized.substring(i, i + 2)) % DEFAULT_DENSE_DIM;
      vec[hash] += 1;
    }
    for (let i = 0; i < normalized.length - 2; i++) {
      const hash = this._hashStr(normalized.substring(i, i + 3)) % DEFAULT_DENSE_DIM;
      vec[hash] += 1.5;
    }
    for (const ch of normalized) {
      const hash = this._hashStr(ch) % DEFAULT_DENSE_DIM;
      vec[hash] += 0.5;
    }

    // L2 归一化
    let norm = 0;
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm);
    if (norm > 0) for (let i = 0; i < vec.length; i++) vec[i] /= norm;

    return Array.from(vec);
  }

  /**
   * 词项计数（bigram + trigram）——委托 embedding-sparse.service（DF 预统计与权重计算共用同一实现）
   * @returns {Map<number, number>} 哈希词项 → 词频
   */
  _tokenize(text) {
    return tokenize(text);
  }

  /**
   * 稀疏通道词项权重（BM25）——委托 embedding-sparse.service（统计缺失时两侧一起退回纯 tf）
   */
  _localSparse(text) {
    return localSparse(text, { sparseIdfEnabled: this.sparseIdfEnabled });
  }

  /**
   * 由语料块文本构建 df 统计（索引前调用一次），返回而未激活；
   * 调用方决定何时 setSparseStats + 持久化。
   * @param {string[]} chunkTexts
   * @returns {SparseStats}
   */
  buildSparseStats(chunkTexts) {
    return buildSparseStats(chunkTexts);
  }

  _cacheKey(text, mode = 'doc') {
    // 用全文哈希做 key：之前截前 200 字符，两个同前缀长文本会错误命中同一向量
    // mode 区分 query/doc：两者走不同编码路径，向量不同，不能共用 key
    // s 版本号让语料统计变更后旧文档向量自动失效（否则新查询 vs 旧 idf 向量错配）
    const digest = crypto.createHash('md5').update(String(text).trim()).digest('hex');
    return `emb:${this.model}:${mode}:s${getSparseStatsVersion()}:${digest}`;
  }

  /**
   * 写入向量缓存（超过上限时淘汰最旧条目，防止无限增长）
   */
  _cacheSet(key, value) {
    this._cache.set(key, value);
    if (this._cache.size > EMBED_CACHE_MAX) {
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey !== undefined) this._cache.delete(oldestKey);
    }
  }

  _hashStr(str) {
    return hashStr(str);
  }

  // ==================== 静态工具方法 ====================

  static cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom > 0 ? dot / denom : 0;
  }

  static sparseSimilarity(a, b) {
    if (!a || !b) return 0;
    const entriesA = Object.entries(a);
    if (!entriesA.length) return 0;

    let dot = 0, normA = 0, normB = 0;
    for (const [key, valA] of entriesA) {
      const valB = b[key] || 0;
      dot += valA * valB;
      normA += valA * valA;
    }
    for (const valB of Object.values(b)) {
      normB += valB * valB;
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom > 0 ? dot / denom : 0;
  }

  /**
   * 能力可用性：本地缺模型仍能产出 n-gram；远程则至少要求地址与 Key 完整。
   * 上游可用性与降级质量请读 getEmbeddingHealth()。
   */
  get isAvailable() {
    return !this.isRemote || Boolean(this.baseUrl && this.apiKey);
  }
}

module.exports = {
  EmbeddingService,
  SparseStats,
  getEmbeddingHealth,
  getSparseStats,
  setSparseStats,
  BGE_QUERY_INSTRUCTION,
};


