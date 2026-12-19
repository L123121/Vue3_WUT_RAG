"use strict";

const path = require('path');
const { RagService } = require('../services/rag/rag.service');
const { aiService } = require('../services/llm/ai.service');
const { DocumentService } = require('../services/knowledge/document.service');
const { redis: store } = require('../services/memory/memory-store.service');
const { MemoryService } = require('../services/memory/memory.service');
const { successResponse, errorResponse } = require('../utils/response');
const { ChatRequestError, parseChatRequest } = require('../utils/chat-request');
const { trackStream, isDraining, SHUTDOWN_CODE, SHUTDOWN_MESSAGE } = require('../utils/stream-registry');
const config = require('../config');
const {
  createStreamContext,
  recordRunAborted,
  startSseHeartbeat,
  writeRunCompleted,
  writeRunFailed,
  writeRunStarted,
  writeStreamEvent,
} = require('../utils/sse-events');
const { upload, parseFile, cleanupFile } = require('../services/knowledge/file-upload.service');
const { vectorStore: vectorStoreSingleton } = require('../services/knowledge/vector-store-qdrant.service');
const { logEvent } = require('../services/observability/observability.service');
const jobService = require('../services/jobs/job.service');
const { getRepositories } = require('../repositories/repository-factory');
const { createFeedbackHandlers } = require('./rag-feedback.controller');

const ragService = new RagService(aiService);
const memoryService = new MemoryService();
const documentService = new DocumentService();

function saveChatMemory(userId, message, reply) {
  Promise.resolve(memoryService.saveChatMemory(userId, message, reply)).catch((error) => {
    logEvent('error', 'rag_memory_save_failed', { error: error.message });
  });
}

function parseChatRequestOrRespond(req, res) {
  try {
    return parseChatRequest(req.body);
  } catch (error) {
    if (!(error instanceof ChatRequestError)) throw error;
    errorResponse(res, error.message, 400, error.code);
    return null;
  }
}

function getTraceOptions(req, extra = {}) {
  return {
    ...extra,
    traceId: req.traceId,
    userId: req.userId,
    conversationId: req.body?.conversationId || req.get('x-conversation-id') || null,
  };
}

/**
 * 提取请求级阈值覆盖参数（A/B 评测用，正常用户请求不带这些字段不受影响）
 * 经 getTraceOptions 透传给 rag.service，由 _evalOverrides 校验后生效
 */
function getRerankOverrides(req) {
  const b = req.body || {};
  const overrides = {};
  for (const key of ['rerankMinScore', 'rerankDropoff', 'rerankTopK', 'maxContextLength']) {
    if (b[key] !== undefined && b[key] !== null && b[key] !== '') overrides[key] = b[key];
  }
  return overrides;
}

/**
 * RAG 增强聊天接口
 */
const ragChat = async (req, res, next) => {
  const abortController = new AbortController();
  const onClientClose = () => abortController.abort();
  res.once('close', onClientClose);
  try {
    const parsed = parseChatRequestOrRespond(req, res);
    if (!parsed) return;
    const { message, history, category } = parsed;

    const result = await ragService.chat(message, history, getTraceOptions(req, {
      category,
      ...getRerankOverrides(req),
      signal: abortController.signal,
    }));
    res.setHeader('X-Trace-Id', result.traceId || req.traceId);
    try {
      Promise.resolve(jobService.enqueueJob('quality.audit', {
        question: message,
        answer: result.reply,
        sources: result.sources,
        traceId: result.traceId || req.traceId,
        userId: req.userId,
        route: 'rag-direct',
      }, { idempotencyKey: `audit:${result.traceId || req.traceId}:${message}` })).catch((error) => {
        logEvent('warn', 'quality_audit_job_enqueue_failed', { scope: 'rag_non_stream', error: error.message });
      });
    } catch (error) {
      logEvent('warn', 'quality_audit_job_enqueue_failed', { scope: 'rag_non_stream', error: error.message });
    }
    successResponse(res, result, 'RAG 处理完成');
    saveChatMemory(req.userId, message, result.reply);
  } catch (error) {
    if (abortController.signal.aborted && error.name === 'AbortError') return;
    logEvent('error', 'rag_controller_error', { error: error.message, stack: error.stack });
    next(error);
  } finally {
    res.removeListener('close', onClientClose);
  }
};

/**
 * RAG 增强流式聊天接口
 */
const ragChatStream = async (req, res, next) => {
  let abortController = null;
  let onClientClose = null;
  let streamContext = null;
  let untrackStream = null;
  let stopHeartbeat = null;
  const cleanupClientClose = () => {
    stopHeartbeat?.();
    if (onClientClose) res.removeListener('close', onClientClose);
    untrackStream?.();
  };

  try {
    if (isDraining()) return errorResponse(res, SHUTDOWN_MESSAGE, 503, SHUTDOWN_CODE);
    const body = req.body || {};
    const parsed = parseChatRequestOrRespond(req, res);
    if (!parsed) return;
    const { message, history, category } = parsed;

    let fullReply = '';
    const audit = { sources: [], traceId: req.traceId };
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    stopHeartbeat = startSseHeartbeat(res, config.sse?.keepaliveMs);

    streamContext = createStreamContext({
      streamVersion: body.streamVersion,
      runId: body.runId,
      attempt: body.attempt,
      traceId: req.traceId,
    });
    // 客户端断开 → 中止上游 LLM 流（注意监听 res 的 close，req 的 close 读完请求体即触发）
    abortController = new AbortController();
    onClientClose = () => abortController.abort();
    res.on('close', onClientClose);
    untrackStream = trackStream({ res, abortController, streamContext });
    const streamOptions = getTraceOptions(req, {
      category,
      ...getRerankOverrides(req),
      signal: abortController.signal,
    });
    writeRunStarted(res, streamContext, { conversationId: streamOptions.conversationId });

    for await (const chunk of ragService.chatStream(message, history, streamOptions)) {
      // 评测审计副作用：在统一写出口之外就地采集（SSE 事件映射本身在 utils/sse-events.js）
      if (chunk.type === 'sources') {
        audit.sources = chunk.sources || [];
      } else if (chunk.type === 'trace' && chunk.trace?.traceId) {
        audit.traceId = chunk.trace.traceId;
      }
      if (chunk.type === 'content' && !chunk.done) fullReply += chunk.content || '';

      writeStreamEvent(res, chunk, streamContext);
    }
    if (res.writableEnded) {
      recordRunAborted(streamContext);
      cleanupClientClose();
      return;
    }

    writeRunCompleted(res, streamContext);
    cleanupClientClose();
    res.end();

    try {
      Promise.resolve(jobService.enqueueJob('quality.audit', {
        question: message,
        answer: fullReply,
        sources: audit.sources,
        traceId: audit.traceId,
        userId: req.userId,
        route: 'rag-direct-stream',
      }, { idempotencyKey: `audit:${audit.traceId}:${streamContext.runId}` })).catch((error) => {
        logEvent('warn', 'quality_audit_job_enqueue_failed', { scope: 'rag_stream', error: error.message });
      });
    } catch (error) {
      logEvent('warn', 'quality_audit_job_enqueue_failed', { scope: 'rag_stream', error: error.message });
    }

    saveChatMemory(req.userId, message, fullReply);
  } catch (error) {
    cleanupClientClose();
    // 客户端已断开：不再向其写入错误事件，但仍需按 aborted 记运行指标
    if (abortController?.signal.aborted) {
      recordRunAborted(streamContext);
      return;
    }
    logEvent('error', 'rag_stream_error', { error: error.message, stack: error.stack });
    if (!res.headersSent) return next(error);
    try {
      if (streamContext?.streamVersion === 1) writeRunFailed(res, streamContext, error);
      else res.write(`data: ${JSON.stringify({ traceId: req.traceId, error: error.message })}\n\n`);
      res.end();
    } catch {
      // 连接已关闭，忽略
    }
  }
};

// 反馈相关处理器拆至 rag-feedback.controller.js（工厂注入 store / repository，
// 避免拆模块后缓存了旧 store 实例导致测试替换失效）
const feedbackHandlers = createFeedbackHandlers({
  store,
  feedbackRepository: getRepositories()?.feedback || null,
  successResponse,
  errorResponse,
  logEvent,
});
const { submitFeedback, listFeedback, updateFeedbackEvalStatus, getFeedbackSummary } = feedbackHandlers;

/**
 * RAG 离线评估检索接口：只返回 TopN 子句聚合后的父段候选，不调用 LLM 生成
 */
const retrieveParentCandidates = async (req, res, next) => {
  try {
    const { message, query, category, childTopK = 25, parentTopK = 0, includeChildren = true } = req.body;
    const searchQuery = message || query;

    if (!searchQuery) {
      return errorResponse(res, '检索 Query 不能为空', 400);
    }

    const result = await ragService.retrieveParentCandidates(searchQuery, getTraceOptions(req, {
      category,
      childTopK,
      parentTopK,
      includeChildren,
    }));
    res.setHeader('X-Trace-Id', result.traceId || req.traceId);

    successResponse(res, result, '检索候选获取完成');
  } catch (error) {
    logEvent('error', 'rag_retrieval_eval_failed', { error: error.message, stack: error.stack });
    next(error);
  }
};

/**
 * 添加文档
 */
const addDocument = async (req, res, next) => {
  try {
    const { title, content, category, metadata } = req.body;

    if (!content) {
      return errorResponse(res, '文档内容不能为空', 400);
    }

    const result = await documentService.addDocument({
      title: title || '未命名文档',
      content,
      category: category || 'general',
      metadata
    });

    successResponse(res, result, '文档添加成功');
  } catch (error) {
    logEvent('error', 'document_add_failed', { error: error.message, stack: error.stack });
    next(error);
  }
};

/**
 * 删除文档
 */
const deleteDocument = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await documentService.deleteDocument(id);
    successResponse(res, result, '文档删除成功');
  } catch (error) {
    logEvent('error', 'document_delete_failed', { error: error.message, stack: error.stack });
    next(error);
  }
};

/**
 * 获取文档列表
 */
const listDocuments = async (req, res, next) => {
  try {
    const { category, page, limit } = req.query;
    const result = await documentService.listDocuments({
      category,
      page: Math.max(parseInt(page) || 1, 1),
      // 列表返回分页摘要，limit 设上限防止单次读取全库摘要放大开销
      limit: Math.min(Math.max(parseInt(limit) || 20, 1), 100)
    });
    successResponse(res, result, '获取成功');
  } catch (error) {
    logEvent('error', 'document_list_failed', { error: error.message, stack: error.stack });
    next(error);
  }
};

/**
 * 获取文档详情
 */
const getDocument = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await documentService.getDocument(id);

    if (!result) {
      return errorResponse(res, '文档不存在', 404);
    }

    successResponse(res, result, '获取成功');
  } catch (error) {
    logEvent('error', 'document_detail_failed', { error: error.message, stack: error.stack });
    next(error);
  }
};

/**
 * 获取知识库统计
 */
const getStats = async (req, res, _next) => {
  try {
    const docCount = await store.scard('documents:all');
    // 向量条数反映向量库实际状态（而非文档元数据），供前端诚实展示检索可用性
    let vectorCount = 0;
    try {
      vectorCount = (await vectorStoreSingleton.count()) || 0;
    } catch {
      vectorCount = 0;
    }

    successResponse(res, {
      documents: {
        count: docCount
      },
      vectors: {
        count: vectorCount
      }
    }, '获取成功');
  } catch (error) {
    logEvent('error', 'rag_stats_failed', { error: error.message, stack: error.stack });
    successResponse(res, {
      documents: { count: 0 },
      vectors: { count: 0 }
    }, '获取成功');
  }
};

/**
 * 上传文件并添加到知识库
 */
const uploadDocument = async (req, res, next) => {
  let filePath = null;

  try {
    if (!req.file) {
      // 被 fileFilter 拒绝时会带上具体原因（类型不支持 / MIME 不符），避免一律"请上传文件"
      return errorResponse(res, req.uploadRejectionReason || '请上传文件', 400);
    }

    filePath = req.file.path;
    const originalName = req.file.originalname;
    const category = req.body.category || 'general';

    logEvent('info', 'file_upload_parse_start', { file: originalName });

    // 解析文件内容
    const content = await parseFile(filePath, originalName);

    if (!content || content.trim().length === 0) {
      return errorResponse(res, '文件内容为空或无法解析', 400);
    }

    const title = req.body.title || path.basename(originalName, path.extname(originalName));

    const result = await documentService.addDocument({
      title,
      content: content.trim(),
      category,
      metadata: {
        sourceFile: originalName,
        fileType: path.extname(originalName).toLowerCase()
      }
    });

    logEvent('info', 'file_upload_parse_done', { file: originalName, chunkCount: result.chunkCount });

    successResponse(res, {
      ...result,
      sourceFile: originalName,
      contentLength: content.length
    }, result.message || '文件上传成功');
  } catch (error) {
    logEvent('error', 'file_upload_failed', { error: error.message, stack: error.stack });
    next(error);
  } finally {
    if (filePath) {
      cleanupFile(filePath);
    }
  }
};

const uploadMiddleware = upload.single('file');
let reindexPromise = null;

const reindexDocuments = async (req, res, next) => {
  if (reindexPromise) return errorResponse(res, '已有重索引任务正在运行，请稍后再试', 409);
  const mode = req.body?.mode === 'incremental' ? 'incremental' : 'rebuild';
  reindexPromise = (async () => {
    const docs = await documentService._allDocs();
    documentService._markCorpusChanged('reindex_start', 'all');
    try {
      const totalChunks = await documentService.indexingService.reindexAll(docs, { mode });
      return { mode, documents: docs.length, totalChunks };
    } finally {
      // 重索引结束（成功或失败）再刷新一次版本，清掉重建窗口期内写入的候选缓存
      documentService._markCorpusChanged('reindex_done', 'all');
    }
  })();
  try {
    const result = await reindexPromise;
    successResponse(res, result, '重索引完成');
  } catch (error) {
    logEvent('error', 'document_reindex_failed', { mode, error: error.message, stack: error.stack });
    next(error);
  } finally {
    reindexPromise = null;
  }
};

module.exports = {
  ragChat,
  ragChatStream,
  submitFeedback,
  listFeedback,
  updateFeedbackEvalStatus,
  getFeedbackSummary,
  retrieveParentCandidates,
  addDocument,
  deleteDocument,
  listDocuments,
  getDocument,
  getStats,
  uploadDocument,
  uploadMiddleware,
  reindexDocuments,
};
