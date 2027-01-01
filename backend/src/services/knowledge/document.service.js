"use strict";

const { logEvent } = require('../observability/observability.service');

const crypto = require('crypto');
const { redis: store } = require('../memory/memory-store.service');
const config = require('../../config');
const { sanitizeDocument } = require('./doc-sanitizer.service');
const { cleanHeaderFooter } = require('./header-footer-cleaner.service');
const { normalizeCharacters, mergeHardLineBreaks } = require('./text-normalizer.service');
const { deriveDocId } = require('../../utils/doc-id');
const {
  withDocumentWriteLock,
  isCurrentRevision,
} = require('./document-write-coordinator.service');
const summaryIndex = require('./document-summary.service');
const {
  backfillSourceRevisions,
  readDocListMetas,
  listDocuments: listDocumentPage,
} = require('./document-metadata.service');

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
    // 图谱缓存以图 signature 为 key，普通文档更新/删除不会推进该签名。
    // 不清理会继续命中旧正文与旧来源修订。
    try {
      require('../rag/rag-graph-gate.service').clearGraphGateCache?.();
    } catch { /* 可选模块未加载时忽略 */ }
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

    // 确定性 docId：由 (标题, 类别) 派生，同一文档重新入库得到同一 ID，
    // 评测数据集里硬编码的 relevant_doc_ids 才有可复现的可能（见 utils/doc-id.js）
    const docId = deriveDocId(title, category);
    const dedupEnabled = config.document?.dedupEnabled !== false && !options.force;
    const contentHash = this._contentHash(content);
    const mutation = await withDocumentWriteLock(this.store, docId, 'add', async ({ revision, releaseLock, assertHeld }) => {
      // 去重检查也必须进入同一个写协调域：不同标题可能得到同一内容哈希，
      // 并发检查会同时通过并生成两套重复向量。
      if (dedupEnabled) {
        const duplicate = await this._findDuplicate(contentHash);
        if (duplicate && duplicate.id !== docId) {
          logEvent('info', 'document_duplicate_skipped', { id: duplicate.id, title: duplicate.title });
          await releaseLock();
          return {
            duplicate: true,
            result: {
              id: duplicate.id,
              title: duplicate.title,
              chunkCount: parseInt(duplicate.chunkCount) || 0,
              indexedChunkCount: parseInt(duplicate.indexedChunkCount) || 0,
              vectorStatus: duplicate.vectorStatus || VECTOR_STATUS.READY,
              vectorMessage: duplicate.vectorMessage || '',
              message: `检测到内容重复：知识库已有《${duplicate.title}》(${duplicate.id})，本次未重复入库`,
              duplicate: true,
              existingDocId: duplicate.id,
            },
          };
        }
      }
      return { duplicate: false, revision, releaseLock, assertHeld };
    }, { holdThroughIndex: true });
    if (mutation.duplicate) return mutation.result;
    const indexRevision = mutation.revision;
    const assertHeld = mutation.assertHeld;
    let lockReleased = false;
    const releaseLock = async () => {
      if (lockReleased) return;
      lockReleased = true;
      await mutation.releaseLock?.();
    };
    try {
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
        createdAt: Date.now(),
        vectorStatus: VECTOR_STATUS.INDEXING,
        vectorMessage: '正在建立向量索引',
        vectorUpdatedAt: Date.now(),
        indexRevision,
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
      // 清理失败不能继续索引，否则旧点与新切片混在一起。
      await this.indexingService.removeDocument(docId);
      this._markCorpusChanged('document_upsert', docId);

      const indexPromise = this.indexingService.indexDocument(
        docId, title, content, category,
        { assertCurrent: () => isCurrentRevision(this.store, docId, indexRevision), assertHeld },
      )
        .then(async indexedChunkCount => {
          if (!Number.isFinite(indexedChunkCount) || indexedChunkCount <= 0) {
            throw new Error('未生成可用向量');
          }
          // 30 秒只是 HTTP 等待上限：后台索引仍可能继续。删除或后续覆盖写入后，
          // 旧任务不得再把状态/正文快照写回新文档。
          if (!await isCurrentRevision(this.store, docId, indexRevision)) {
            logEvent('info', 'document_index_stale_result_ignored', { docId, indexRevision });
            return { vectorStatus: VECTOR_STATUS.FAILED, vectorMessage: '索引结果已被后续写入取代', indexedChunkCount: 0 };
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
          if (!await assertHeld()) {
            throw Object.assign(new Error('知识库写锁已失效，索引状态未提交'), { code: 'DOCUMENT_WRITE_LOCK_LOST' });
          }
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
          if (!await isCurrentRevision(this.store, docId, indexRevision)) {
            logEvent('info', 'document_index_stale_failure_ignored', { docId, indexRevision });
            return { vectorStatus: VECTOR_STATUS.FAILED, vectorMessage: '索引任务已被后续写入取代', indexedChunkCount: 0 };
          }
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
        })
        .finally(releaseLock);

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
    } finally {
      // 元数据写入、旧向量清理等同步阶段失败时也必须释放；后台索引由 finally 释放。
      await releaseLock();
    }
  }

  /**
   * 全库重建与所有文档写共用一把协调锁，覆盖快照读取到向量提交的整个过程。
   * 控制器不再自行索引，启动/重连自动重建也走此入口。
   */
  async reindexAll(docs = null, { mode = 'rebuild' } = {}) {
    const { acquireWriteLock } = require('./document-write-coordinator.service');
    const lock = await acquireWriteLock(this.store, `reindex:${mode}`);
    try {
      const snapshot = Array.isArray(docs) ? docs : await this._allDocs();
      this._markCorpusChanged('reindex_start', 'all');
      const totalChunks = await this.indexingService.reindexAll(snapshot, { mode, writeLock: lock });
      this._markCorpusChanged('reindex_done', 'all');
      return { mode, documents: snapshot.length, totalChunks };
    } catch (error) {
      this._markCorpusChanged('reindex_failed', 'all');
      throw error;
    } finally {
      await lock.release();
    }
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
    return withDocumentWriteLock(this.store, docId, 'delete', async ({ revision, assertHeld }) => {
      const docMeta = await this.store.hgetall(`document:${docId}`);
      if (!docMeta || !docMeta.id) {
        // 带上状态码：删除不存在的文档是 404（幂等删除的常态），此前裸 Error 会被全局
        // 处理器映射成 500"服务器内部错误"，把正常的重复删除报成服务故障（2026-12-19 实踩）
        throw Object.assign(new Error('文档不存在'), { statusCode: 404, code: 'DOCUMENT_NOT_FOUND' });
      }

      // 先持久化删除意图并作废旧 revision：迟到索引在 embedding 完成后会检查 token，
      // 不能把已删文档重新写回 Qdrant。
      await this.store.hset(`document:${docId}`, {
        indexRevision: revision,
        vectorStatus: 'deleting',
        vectorMessage: '正在删除向量索引',
        vectorUpdatedAt: Date.now(),
      });

      // 向量删除失败必须显式失败并保留元数据；否则接口报成功但旧向量仍可被检索到。
      // 先删向量再 bump corpus 版本，避免删除窗口内缓存把已删结果写入新版本。
      try {
        await this.indexingService.removeDocument(docId);
      } catch (error) {
        await this.store.hset(`document:${docId}`, {
          indexRevision: revision,
          vectorStatus: docMeta.vectorStatus || VECTOR_STATUS.READY,
          vectorMessage: `删除向量失败，可重试：${error.message}`,
          vectorUpdatedAt: Date.now(),
        });
        this._markCorpusChanged('document_delete_failed', docId);
        throw error;
      }

      if (!await assertHeld()) {
        throw Object.assign(new Error('知识库写锁已失效，文档元数据未删除'), { code: 'DOCUMENT_WRITE_LOCK_LOST' });
      }
      const { deleteDocumentMetadata } = require('./document-delete.service');
      await deleteDocumentMetadata(this, docId, docMeta);
      return { message: '文档删除成功', docId };
    });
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
    return readDocListMetas(this, docIds, DOC_LIST_FIELDS);
  }

  /** 为历史文档补 sourceRevision（旧版本未落库该字段）。 */
  async _backfillSourceRevisions(metas) {
    return backfillSourceRevisions(this, metas);
  }

  // ==================== 文档摘要索引（分页下推） ====================

  _summarySupported() {
    return summaryIndex.summarySupported(this);
  }

  /** 只保留列表页需要的摘要字段（不含正文） */
  _summaryOf(meta) {
    return summaryIndex.summaryOf(meta, DOC_LIST_FIELDS);
  }

  async _upsertSummary(meta) {
    return summaryIndex.upsertSummary(this, meta);
  }

  async _deleteSummary(docId) {
    return summaryIndex.deleteSummary(this, docId);
  }

  /** 保证摘要索引与 documents:all 同步，失败时由列表路径回退内存分页。 */
  async _ensureSummaryIndex() {
    return summaryIndex.ensureSummaryIndex(this);
  }

  async listDocuments(options = {}) {
    return listDocumentPage(this, options);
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
