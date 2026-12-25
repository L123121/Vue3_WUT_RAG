"use strict";

const { logEvent } = require('../observability/observability.service');

const crypto = require('crypto');
const { redis: store } = require('../memory/memory-store.service');
const config = require('../../config');
const { sanitizeDocument } = require('./doc-sanitizer.service');
const { cleanHeaderFooter } = require('./header-footer-cleaner.service');
const { normalizeCharacters, mergeHardLineBreaks } = require('./text-normalizer.service');
const { deriveDocId } = require('../../utils/doc-id');

const VECTOR_STATUS = Object.freeze({
  LOCAL_ONLY: 'local_only',
  INDEXING: 'indexing',
  READY: 'ready',
  FAILED: 'failed',
});

// 文档列表只需摘要字段：刻意不含 content（正文可能数十 KB），
// 存储层用 hmget 只取这些列，避免每次翻页把所有文档正文都读进内存
const DOC_LIST_FIELDS = Object.freeze([
  'id',
  'title',
  'category',
  'contentLength',
  'sourceRevision',
  'chunkCount',
  'vectorStatus',
  'vectorMessage',
  'vectorUpdatedAt',
  'createdAt',
  'metadata',
]);

class DocumentService {
  constructor(options = {}) {
    this.store = options.store || store;
    // 延迟初始化：避免模块加载时的循环依赖
    this._indexing = options.indexingService || null;
    this._providerRegistered = false;
  }

  _markCorpusChanged(reason, docId) {
    const { bumpCorpusVersion } = require('./corpus-version.service');
    const version = bumpCorpusVersion({ reason, docId });
    try {
      require('../rag/rag-retrieval.service').invalidateRetrievalCaches();
    } catch (error) {
      logEvent('warn', 'rag_cache_invalidation_failed', { reason, docId, version, error: error.message });
    }
    return version;
  }

  // 延迟获取 IndexingService（首次用时才 require）
  get indexingService() {
    this.ensureIndexingReady();
    return this._indexing;
  }

  /**
   * 显式初始化索引服务并向向量库注册文档 provider。
   * 启动流程（app.js）调用，避免依赖"访问 getter 产生副作用"的隐式行为。
   */
  ensureIndexingReady() {
    if (!this._indexing) {
      const { IndexingService } = require('./indexing.service');
      // 传入全局向量库单例，保证索引写入同一个实例
      const { vectorStore } = require('./vector-store-qdrant.service');
      this._indexing = new IndexingService(vectorStore);
    }
    if (!this._providerRegistered) {
      const { registerDocumentProvider } = require('./vector-store-qdrant.service');
      registerDocumentProvider(() => this._allDocs());
      this._providerRegistered = true;
    }
    return this._indexing;
  }

  /**
   * 返回所有文档的索引信息（供向量库重建用）
   */
  async _allDocs() {
    const docIds = await this.store.smembers('documents:all');
    const pipeline = this.store.pipeline();
    docIds.forEach(id => pipeline.hgetall(`document:${id}`));
    const results = await pipeline.exec();
    return results
      .map(([, data]) => data)
      .filter(d => d && d.id)
      .map(d => ({ id: d.id, title: d.title, content: d.content, category: d.category }));
  }

  /**
   * 内容归一化 sha256：trim + 空白折叠后哈希（格式微调不产生重复向量）
   */
  _contentHash(content) {
    const normalized = String(content || '').replace(/\s+/g, ' ').trim();
    return crypto.createHash('sha256').update(normalized).digest('hex');
  }

  /** 哈希索引 key：set 成员为使用该内容的 docId */
  _hashKey(contentHash) {
    return `documents:hash:${contentHash}`;
  }

  /**
   * 添加文档到知识库（清洗 → 去重检查 → 切片 → 向量化 → Qdrant 存储）
   * @param {Object} doc
   * @param {Object} [options]
   * @param {boolean} [options.force=false] - 跳过内容去重强制入库
   */
  async addDocument(doc, options = {}) {
    let { title, content, category = 'general', metadata = {} } = doc;

    if (!content || content.trim().length === 0) {
      throw new Error('文档内容不能为空');
    }

    // ===== 入库清洗管线（顺序固定）=====
    // ① 字符级去脏（全角数字转半角后，页眉页脚规则法的 \d 才匹配"第３页"）
    // ② 注入过滤 + 乱码闸门：必须在断行合并之前——注入行若被并入正文行，
    //    整行替换会连正文一起误伤
    // ③ 页眉页脚删除（结构消歧；断行合并前做，否则页眉行被拼进正文后位置法失效）
    // ④ 断行合并。清洗只在这里做一遍，之后 embedding 与上下文用的都是同一份文本
    const normalizeEnabled = config.docNormalize?.enabled !== false;
    let normalizeReport = null;
    if (normalizeEnabled) {
      const norm = normalizeCharacters(content);
      if (norm.report.totalReplaced > 0) {
        logEvent('info', 'document_sanitize_normalized', { replaced: norm.report.totalReplaced, garbage: norm.report.garbageReplaced + norm.report.mojibakeReplaced });
        normalizeReport = {
          fullwidth: norm.report.fullwidth,
          whitespace: norm.report.whitespace,
          bom: norm.report.bom,
          control: norm.report.control,
          garbageReplaced: norm.report.garbageReplaced + norm.report.mojibakeReplaced,
        };
      }
      content = norm.content;
    }

    // 注入过滤 + 乱码占比检查
    const { content: sanitizedContent, report } = sanitizeDocument(content);
    if (report.enabled && report.qualityLevel === 'reject') {
      const rejectRatio = config.docSanitize?.rejectUnkRatio ?? 0.15;
      throw new Error(
        `文档质量检查未通过：乱码/坏字符占比 ${(report.garbageRatio * 100).toFixed(1)}%` +
        ` 超过阈值 ${(rejectRatio * 100).toFixed(0)}%，已拒绝入库`,
      );
    }
    if (report.injectionLines > 0) {
      logEvent('warn', 'document_injection_filtered', { lines: report.injectionLines, hits: report.injectionHits.slice(0, 5) });
    }
    if (report.qualityLevel === 'warn') {
      logEvent('warn', 'document_garbage_ratio_high', { ratioPercent: (report.garbageRatio * 100).toFixed(2), message: '文档乱码占比偏高（已入库，建议人工复核）' });
    }
    if (report.injectionLines > 0 || report.garbageRatio > 0) {
      metadata = { ...metadata, sanitizeReport: { injectionLines: report.injectionLines, garbageRatio: report.garbageRatio, qualityLevel: report.qualityLevel } };
    }
    if (normalizeReport) {
      metadata = { ...metadata, normalizeReport };
    }
    content = sanitizedContent;

    // 页眉页脚删除（结构消歧），顺带让"仅页码不同"的两份文档哈希一致、去重生效
    const cleanEnabled = config.docClean?.enabled !== false;
    if (cleanEnabled) {
      const cleaned = cleanHeaderFooter(content);
      if (cleaned.report.removedRuleLines + cleaned.report.removedPositionLines > 0) {
        logEvent('info', 'document_header_footer_cleaned', {
          removedRuleLines: cleaned.report.removedRuleLines,
          removedPositionLines: cleaned.report.removedPositionLines,
          pages: cleaned.report.pages,
        });
        metadata = {
          ...metadata,
          cleanReport: {
            pages: cleaned.report.pages,
            removedRuleLines: cleaned.report.removedRuleLines,
            removedPositionLines: cleaned.report.removedPositionLines,
            headerSamples: cleaned.report.headerSamples,
            footerSamples: cleaned.report.footerSamples,
          },
        };
      }
      content = cleaned.content;
    }

    // 断行合并（最后一步）：此时页眉页脚已删、注入行已替换，合并不会再污染正文
    if (normalizeEnabled) {
      const merged = mergeHardLineBreaks(content);
      if (merged.report.merged > 0) {
        logEvent('info', 'document_lines_merged', { merged: merged.report.merged });
        // merge 步骤本身可能产生第一份 normalizeReport（无可替换字符但有断行），
        // 赋值后必然非空，直接落库
        normalizeReport = { ...normalizeReport, mergedLines: merged.report.merged };
        metadata = { ...metadata, normalizeReport };
      }
      content = merged.content;
    }

    // ===== 内容去重：同内容文档直接返回已有记录，不再产生重复向量 =====
    const dedupEnabled = config.document?.dedupEnabled !== false && !options.force;
    const contentHash = this._contentHash(content);
    if (dedupEnabled) {
      const duplicate = await this._findDuplicate(contentHash);
      if (duplicate) {
        logEvent('info', 'document_duplicate_skipped', { id: duplicate.id, title: duplicate.title });
        return {
          id: duplicate.id,
          title: duplicate.title,
          chunkCount: parseInt(duplicate.chunkCount) || 0,
          indexedChunkCount: parseInt(duplicate.indexedChunkCount) || 0,
          vectorStatus: duplicate.vectorStatus || VECTOR_STATUS.READY,
          vectorMessage: duplicate.vectorMessage || '',
          message: `检测到内容重复：知识库已有《${duplicate.title}》(${duplicate.id})，本次未重复入库`,
          duplicate: true,
          existingDocId: duplicate.id,
        };
      }
    }

    // 确定性 docId：由 (标题, 类别) 派生，同一文档重新入库得到同一 ID，
    // 评测数据集里硬编码的 relevant_doc_ids 才有可复现的可能（见 utils/doc-id.js）
    const docId = deriveDocId(title, category);
    const now = Date.now();
    // 入库时固化正文 sha256：列表/详情/证据报告直接复用，避免每次读取重算全文哈希
    const sourceRevision = crypto.createHash('sha256').update(content, 'utf8').digest('hex');

    const docMetadata = {
      id: docId,
      title,
      category,
      content,
      contentLength: content.length,
      // 占位 0，索引完成后由 indexDocument 返回的真实切片数覆盖
      chunkCount: 0,
      contentHash,
      sourceRevision,
      createdAt: now,
      vectorStatus: VECTOR_STATUS.INDEXING,
      vectorMessage: '正在建立向量索引',
      vectorUpdatedAt: now,
      metadata: JSON.stringify(metadata),
    };

    await this.store.hset(`document:${docId}`, docMetadata);
    await this.store.sadd('documents:all', docId);
    await this._upsertSummary(docMetadata);
    if (dedupEnabled) {
      await this.store.sadd(this._hashKey(contentHash), docId);
    }

    // 覆盖语义：同一 (标题, 类别) 会派生出同一 docId，重建前必须清掉旧向量，
    // 否则内容变短时旧的 `docId_sent_N` 会残留并继续被检索命中。
    // 清理失败只告警不阻塞索引（首个入库场景本就没有旧点）。
    try {
      await this.indexingService.removeDocument(docId);
    } catch (err) {
      logEvent('warn', 'document_stale_vectors_cleanup_failed', { docId, error: err.message });
    }
    this._markCorpusChanged('document_upsert', docId);

    const indexPromise = this.indexingService.indexDocument(docId, title, content, category)
      .then(async indexedChunkCount => {
        if (!Number.isFinite(indexedChunkCount) || indexedChunkCount <= 0) {
          throw new Error('未生成可用向量');
        }

        const vectorMessage = `已生成 ${indexedChunkCount} 个向量`;
        const vectorUpdatedAt = Date.now();
        await this.store.hset(`document:${docId}`, {
          vectorStatus: VECTOR_STATUS.READY,
          vectorMessage,
          vectorUpdatedAt,
          indexedChunkCount,
          chunkCount: indexedChunkCount,
        });
        await this._upsertSummary({
          ...this._summaryOf(docMetadata),
          vectorStatus: VECTOR_STATUS.READY,
          vectorMessage,
          vectorUpdatedAt,
          chunkCount: indexedChunkCount,
        });
        // 索引完成后再刷新一次 corpus 版本：清掉索引窗口期内写入的"缺新文档"候选缓存
        this._markCorpusChanged('document_index_ready', docId);
        logEvent('info', 'document_vector_index_done', { docId, chunks: indexedChunkCount });
        return {
          vectorStatus: VECTOR_STATUS.READY,
          vectorMessage,
          indexedChunkCount,
        };
      })
      .catch(async err => {
        const vectorMessage = err.message || '向量索引失败';
        const vectorUpdatedAt = Date.now();
        await this.store.hset(`document:${docId}`, {
          vectorStatus: VECTOR_STATUS.FAILED,
          vectorMessage,
          vectorUpdatedAt,
        });
        await this._upsertSummary({
          ...this._summaryOf(docMetadata),
          vectorStatus: VECTOR_STATUS.FAILED,
          vectorMessage,
          vectorUpdatedAt,
        });
        this._markCorpusChanged('document_index_failed', docId);
        logEvent('error', 'document_vector_index_failed', { docId, message: vectorMessage });
        return {
          vectorStatus: VECTOR_STATUS.FAILED,
          vectorMessage,
          indexedChunkCount: 0,
        };
      });

    // 最多等待 30 秒；超时后索引仍在后台继续，并会最终更新文档状态
    let timeoutId;
    const outcome = await Promise.race([
      indexPromise,
      new Promise(resolve => {
        timeoutId = setTimeout(() => resolve({
          vectorStatus: VECTOR_STATUS.INDEXING,
          vectorMessage: '索引仍在后台处理中，请稍后刷新确认',
          indexedChunkCount: 0,
        }), 30000);
      }),
    ]);
    if (timeoutId) clearTimeout(timeoutId);

    return {
      id: docId,
      title,
      chunkCount: outcome.indexedChunkCount || 0,
      indexedChunkCount: outcome.indexedChunkCount,
      vectorStatus: outcome.vectorStatus,
      vectorMessage: outcome.vectorMessage,
      message: outcome.vectorStatus === VECTOR_STATUS.READY
        ? '文档添加成功，向量索引已完成'
        : '文档已保存，但向量索引尚未完成',
    };
  }

  /**
   * 按内容哈希查找仍存活（未删除）的重复文档
   */
  async _findDuplicate(contentHash) {
    try {
      const ids = await this.store.smembers(this._hashKey(contentHash));
      for (const id of ids || []) {
        const meta = await this.store.hgetall(`document:${id}`);
        if (meta && meta.id) return meta;
      }
    } catch (err) {
      logEvent('warn', 'document_dedup_check_failed_ignored', { error: err.message });
    }
    return null;
  }

  async deleteDocument(docId) {
    const docMeta = await this.store.hgetall(`document:${docId}`);
    if (!docMeta || !docMeta.id) {
      // 带上状态码：删除不存在的文档是 404（幂等删除的常态），此前裸 Error 会被全局
      // 处理器映射成 500"服务器内部错误"，把正常的重复删除报成服务故障（2026-12-19 实踩）
      throw Object.assign(new Error('文档不存在'), { statusCode: 404, code: 'DOCUMENT_NOT_FOUND' });
    }

    // 删除向量索引后再 bump corpus 版本：避免删除窗口期内并发查询命中已删向量并写入新版本缓存
    try {
      await this.indexingService.removeDocument(docId);
    } catch (err) {
      logEvent('warn', 'document_vector_index_delete_failed', { docId, error: err.message });
    }

    // 清理内容哈希索引，避免删除后同内容文档被误判为重复
    if (docMeta.contentHash) {
      await this.store.srem(this._hashKey(docMeta.contentHash), docId).catch(() => {});
    }

    await this.store.del(`document:${docId}`);
    await this.store.srem('documents:all', docId);
    await this._deleteSummary(docId);
    if (typeof this.store.hget === 'function' && typeof this.store.hdel === 'function') {
      try {
        const { WikiService } = require('../wiki/wiki.service');
        await new WikiService({ store: this.store, documentService: this }).removeDocumentMetadata(docId);
      } catch (error) {
        logEvent('warn', 'wiki_metadata_cleanup_failed', { docId, error: error.message });
      }
      // 知识图谱联动：摘除对应 Entity 与 Document 桥接节点（级联清边）
      if (config.graph?.enabled !== false) {
        try {
          const { GraphBuilder } = require('../graph/graph-builder.service');
          await new GraphBuilder({ documentService: this }).removeDocument(docId);
        } catch (error) {
          logEvent('warn', 'kg_document_cleanup_failed', { docId, error: error.message });
        }
      }
    }
    this._markCorpusChanged('document_delete', docId);

    return { message: '文档删除成功', docId };
  }

  /**
   * 轻量判断文档库是否为空（无分类时用 scard，避免 listDocuments 的全量读取）
   */
  async hasDocuments(category) {
    if (!category) {
      return (await this.store.scard('documents:all')) > 0;
    }
    const docs = await this.listDocuments({ category, limit: 1 });
    return docs.documents.length > 0;
  }

  /**
   * 读取文档列表摘要（不含正文）。
   * 优先走存储层 hmget 仅取摘要字段；老存储实现没有 hmget 时回退 hgetall。
   */
  async _readDocListMetas(docIds) {
    if (docIds.length === 0) return [];
    if (typeof this.store.hmget === 'function') {
      const pipeline = typeof this.store.pipeline === 'function' ? this.store.pipeline() : null;
      if (pipeline && typeof pipeline.hmget === 'function') {
        docIds.forEach(id => pipeline.hmget(`document:${id}`, DOC_LIST_FIELDS));
        const results = await pipeline.exec();
        return results
          .map(([err, data]) => (err ? null : data))
          .filter(d => d && d.id);
      }
      const rows = await Promise.all(docIds.map(id => this.store.hmget(`document:${id}`, DOC_LIST_FIELDS)));
      return rows.filter(d => d && d.id);
    }

    const pipeline = this.store.pipeline();
    docIds.forEach(id => pipeline.hgetall(`document:${id}`));
    const results = await pipeline.exec();
    return results
      .map(([, data]) => data)
      .filter(d => d && d.id);
  }

  /**
   * 为历史文档补 sourceRevision（旧版本未落库该字段）。
   * 列表路径不读 content，缺失时按需单读一次正文并把结果写回，后续列表零额外开销。
   */
  async _backfillSourceRevisions(metas) {
    for (const meta of metas) {
      if (!meta || meta.sourceRevision) continue;
      if (typeof meta.content === 'string') {
        meta.sourceRevision = crypto.createHash('sha256').update(meta.content, 'utf8').digest('hex');
        continue;
      }
      if (typeof this.store.hget !== 'function') continue;
      try {
        const content = await this.store.hget(`document:${meta.id}`, 'content');
        if (typeof content !== 'string') continue;
        const revision = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
        meta.sourceRevision = revision;
        if (typeof this.store.hset === 'function') {
          Promise.resolve(this.store.hset(`document:${meta.id}`, { sourceRevision: revision })).catch(() => {});
        }
        await this._upsertSummary(meta);
      } catch (err) {
        logEvent('warn', 'document_source_revision_backfill_failed', { docId: meta.id, error: err.message });
      }
    }
  }

  // ==================== 文档摘要索引（分页下推） ====================

  _summarySupported() {
    return typeof this.store.upsertDocumentSummary === 'function'
      && typeof this.store.listDocumentSummaries === 'function'
      && typeof this.store.deleteDocumentSummary === 'function'
      && typeof this.store.listDocumentSummaryIds === 'function';
  }

  /** 只保留列表页需要的摘要字段（不含正文） */
  _summaryOf(meta) {
    const summary = {};
    for (const field of DOC_LIST_FIELDS) {
      if (meta && meta[field] !== undefined && meta[field] !== null) summary[field] = meta[field];
    }
    return summary;
  }

  async _upsertSummary(meta) {
    if (!meta || !meta.id || typeof this.store.upsertDocumentSummary !== 'function') return;
    try {
      await this.store.upsertDocumentSummary(this._summaryOf(meta));
    } catch (err) {
      logEvent('warn', 'document_summary_upsert_failed', { docId: meta.id, error: err.message });
    }
  }

  async _deleteSummary(docId) {
    if (typeof this.store.deleteDocumentSummary !== 'function') return;
    try {
      await this.store.deleteDocumentSummary(docId);
    } catch (err) {
      logEvent('warn', 'document_summary_delete_failed', { docId, error: err.message });
    }
  }

  /**
   * 保证摘要索引与 documents:all 同步（旧库升级/手工改动后首次列表会重建一次）。
   * 同步后返回 true，调用方可直接走 SQL 分页；存储不支持或异常返回 false 走内存回退。
   */
  async _ensureSummaryIndex() {
    if (!this._summarySupported()) return false;
    try {
      const [summaryIds, docIds] = await Promise.all([
        this.store.listDocumentSummaryIds(),
        this.store.smembers('documents:all'),
      ]);
      const summarySet = new Set(summaryIds);
      const docSet = new Set(docIds);
      const synced = summaryIds.length === docIds.length
        && docIds.every(id => summarySet.has(id));
      if (synced) return true;

      const metas = await this._readDocListMetas(docIds);
      await this._backfillSourceRevisions(metas);
      for (const meta of metas) {
        if (meta?.id) await this._upsertSummary(meta);
      }
      // 清理已删除文档残留的摘要
      for (const id of summaryIds) {
        if (!docSet.has(id)) await this._deleteSummary(id);
      }
      return true;
    } catch (err) {
      logEvent('warn', 'document_summary_index_sync_failed', { error: err.message });
      return false;
    }
  }

  async listDocuments(options = {}) {
    const { category, page = 1, limit = 20 } = options;

    // 优先走摘要索引 SQL 分页（不读正文、不把全量摘要读进内存）
    if (this._summarySupported() && await this._ensureSummaryIndex()) {
      const { items, total } = await this.store.listDocumentSummaries({ category, page, limit });
      await this._backfillSourceRevisions(items);
      return {
        documents: items.map(d => this._normalizeDocMeta(d, { includeContent: false })),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      };
    }

    // 回退：内存过滤/排序/分页（非 SQLite 存储实现或无摘要索引方法时）
    const docIds = await this.store.smembers('documents:all');
    const metas = await this._readDocListMetas(docIds);
    await this._backfillSourceRevisions(metas);

    let documents = metas
      .map(d => this._normalizeDocMeta(d, { includeContent: false }));

    if (category) {
      documents = documents.filter(d => d.category === category);
    }

    documents.sort((a, b) => b.createdAt - a.createdAt);

    const total = documents.length;
    const start = (page - 1) * limit;
    const end = start + limit;
    documents = documents.slice(start, end);

    return {
      documents,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getDocument(docId) {
    const docMeta = await this.store.hgetall(`document:${docId}`);
    if (!docMeta || !docMeta.id) return null;

    return this._normalizeDocMeta(docMeta, { includeContent: true });
  }

  // ==================== 内部方法 ====================

  _normalizeDocMeta(docMeta, { includeContent = false } = {}) {
    const doc = {
      id: docMeta.id,
      title: docMeta.title,
      category: docMeta.category,
      contentLength: parseInt(docMeta.contentLength) || 0,
      sourceRevision: docMeta.sourceRevision
        || (typeof docMeta.content === 'string'
          ? crypto.createHash('sha256').update(docMeta.content, 'utf8').digest('hex')
          : ''),
      chunkCount: parseInt(docMeta.chunkCount) || 0,
      vectorStatus: docMeta.vectorStatus || VECTOR_STATUS.LOCAL_ONLY,
      vectorMessage: docMeta.vectorMessage || '',
      vectorUpdatedAt: docMeta.vectorUpdatedAt
        ? new Date(parseInt(docMeta.vectorUpdatedAt))
        : null,
      createdAt: new Date(parseInt(docMeta.createdAt)),
      metadata: docMeta.metadata ? this._parseMetadata(docMeta.metadata) : {},
    };

    if (includeContent) {
      doc.content = docMeta.content || '';
    }

    return doc;
  }

  _parseMetadata(raw) {
    if (!raw) return {};
    // SQLiteStore.hgetall/hmget 会把 JSON 字符串解析成对象；直接返回避免二次 JSON.parse 失败
    if (typeof raw === 'object') return raw;
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
}

module.exports = { DocumentService, VECTOR_STATUS };
