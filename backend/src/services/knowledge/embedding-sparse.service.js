"use strict";

/**
 * 稀疏通道（BM25）与语料统计。
 *
 * 从 embedding.service.js 拆出：SparseStats / 分词 / 稀疏权重 / 语料 df 统计
 * 与 ONNX dense 推理、远程 API、缓存互不依赖；模块级统计单例（多处
 * new EmbeddingService() 必须共用同一份 idf）随本模块迁移，embedding.service
 * 原样重导出 getSparseStats / setSparseStats / SparseStats 保持既有调用方不变。
 */

// BM25 参数：k1 控制词频饱和速度，b 控制文档长度归一化强度（取文献常用默认值）
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** 稀疏通道停用词（bigram 级）。提到模块作用域，避免每次编码都重建 Set */
const SPARSE_STOP_WORDS = new Set(['的', '了', '是', '在', '和', '与', '及', '有', '也', '都', '这', '那', '个', '就', '而', '但', '或', '被', '把', '对', '从', '以', '到', '让', '为', '所', '得', '着', '过', '吧', '呢', '啊', '吗', '嘛']);

/**
 * 语料级稀疏通道统计（BM25 所需）：词项文档频率、文档数、总词数。
 *
 * 存在的理由：稀疏权重里没有 idf、没有长度归一化时，"学校""课程"这类高频词
 * 与"缓考""推免"这类专有词权重相同，专有名词召回吃亏；而上线后权重是烤进
 * 向量的，所以统计必须**持久化**——否则进程重启后查询侧拿不到同一份 idf，
 * 就会变成"文档侧带 idf、查询侧不带"的错配，比不加更糟。
 */
class SparseStats {
  constructor({ df, docCount = 0, totalLen = 0 } = {}) {
    this.df = df instanceof Map ? df : new Map();
    this.docCount = docCount;
    this.totalLen = totalLen;
  }

  get avgLen() {
    return this.docCount > 0 ? this.totalLen / this.docCount : 0;
  }

  /** BM25 平滑 idf：ln((N - df + 0.5)/(df + 0.5) + 1)；未见词 df=0 → idf 取上界 */
  idf(key) {
    const df = this.df.get(key) || 0;
    return Math.log((this.docCount - df + 0.5) / (df + 0.5) + 1);
  }

  /** 紧凑序列化：keys/counts 双数组比 [{k,v}] 体积小得多 */
  toJSON() {
    return {
      keys: [...this.df.keys()],
      counts: [...this.df.values()],
      docCount: this.docCount,
      totalLen: this.totalLen,
    };
  }

  static fromJSON(raw) {
    if (!raw || !Array.isArray(raw.keys) || !Array.isArray(raw.counts)) return new SparseStats();
    const df = new Map();
    raw.keys.forEach((key, i) => df.set(Number(key), raw.counts[i] || 0));
    return new SparseStats({ df, docCount: raw.docCount || 0, totalLen: raw.totalLen || 0 });
  }
}

// ── 语料统计单例（模块级：多处 new EmbeddingService() 必须共用同一份 idf）──
let _sparseStats = null;
// 统计版本号：参与向量缓存 key，统计变更后自动失效旧缓存，
// 避免沿用"用旧 idf 算出的文档向量"与新查询向量错配。
let _sparseStatsVersion = 0;

/** 当前语料统计（null = 未构建/未加载，此时稀疏权重退回纯 tf） */
function getSparseStats() {
  return _sparseStats;
}

/**
 * 激活一份语料统计。文档侧与查询侧共用，故变更后必须重新索引（文档侧权重已烤进向量）。
 * 版本号自增使向量缓存失效，避免新旧 idf 混用。
 */
function setSparseStats(stats) {
  _sparseStats = stats || null;
  _sparseStatsVersion += 1;
}

/** 统计版本号（embedding 缓存 key 用） */
function getSparseStatsVersion() {
  return _sparseStatsVersion;
}

/** 与 embedding.service 原 _hashStr 相同：djb2 变体（32 位有符号后取绝对值） */
function hashStr(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  return Math.abs(hash);
}

/**
 * 词项计数（bigram + trigram）。
 * DF 预统计与权重计算共用同一个 tokenizer——两处各写一份的话，
 * df 里统计的词项和权重里加权的词项会悄悄对不上。
 * @returns {Map<number, number>} 哈希词项 → 词频
 */
function tokenize(text) {
  const normalized = String(text || '').toLowerCase().trim();
  const tokens = new Map();
  if (!normalized) return tokens;

  for (let i = 0; i < normalized.length - 1; i++) {
    const bigram = normalized.substring(i, i + 2);
    if (SPARSE_STOP_WORDS.has(bigram)) continue;
    const key = (hashStr(`b:${bigram}`) >>> 0) % 0xFFFFFE;
    tokens.set(key, (tokens.get(key) || 0) + 1);
  }

  for (let i = 0; i < normalized.length - 2; i++) {
    const trigram = normalized.substring(i, i + 3);
    const key = (hashStr(`t:${trigram}`) >>> 0) % 0xFFFFFE;
    tokens.set(key, (tokens.get(key) || 0) + 1);
  }

  return tokens;
}

/**
 * 稀疏通道词项权重（BM25）
 *
 * 此前注释自称"BM25 风格"，实现却只有 `tokens[key] += 1` 计数：
 * 没有 idf、没有长度归一化。于是高频通用词与专有名词同权，专有名词召回吃亏；
 * 长块还会凭词频总量压倒短块。
 *
 * 现在：weight = idf * tf*(k1+1) / (tf + k1*(1 - b + b*len/avgLen))，
 * idf 与 avgLen 来自语料统计（索引前构建并持久化）。
 *
 * 一致性是硬约束：统计缺失时**文档侧与查询侧一起**退回纯 tf。
 * 若只有一侧带 idf，点积会被系统性压低，比不加更差。
 */
function localSparse(text, { sparseIdfEnabled = true } = {}) {
  const tf = tokenize(text);
  const stats = sparseIdfEnabled ? _sparseStats : null;
  if (!stats || stats.docCount === 0) return Object.fromEntries(tf);

  let len = 0;
  for (const freq of tf.values()) len += freq;
  const avgLen = stats.avgLen > 0 ? stats.avgLen : len || 1;

  const weights = {};
  for (const [key, freq] of tf) {
    const norm = 1 - BM25_B + BM25_B * (len / avgLen);
    weights[key] = (stats.idf(key) * freq * (BM25_K1 + 1)) / (freq + BM25_K1 * norm);
  }
  return weights;
}

/**
 * 由语料块文本构建 df 统计（索引前调用一次），返回而未激活；
 * 调用方决定何时 setSparseStats + 持久化。
 * @param {string[]} chunkTexts
 * @returns {SparseStats}
 */
function buildSparseStats(chunkTexts) {
  const df = new Map();
  let docCount = 0;
  let totalLen = 0;

  for (const text of chunkTexts || []) {
    const tf = tokenize(text);
    if (tf.size === 0) continue;
    docCount += 1;
    for (const [key, freq] of tf) {
      df.set(key, (df.get(key) || 0) + 1);
      totalLen += freq;
    }
  }

  return new SparseStats({ df, docCount, totalLen });
}

module.exports = {
  SparseStats,
  getSparseStats,
  setSparseStats,
  getSparseStatsVersion,
  hashStr,
  tokenize,
  localSparse,
  buildSparseStats,
  BM25_K1,
  BM25_B,
  SPARSE_STOP_WORDS,
};
