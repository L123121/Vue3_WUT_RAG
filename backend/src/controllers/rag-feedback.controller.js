"use strict";

/**
 * RAG 回答反馈（点赞/点踩）与「反馈 → 评测集数据飞轮」状态管理。
 *
 * 从 rag.controller.js 拆出：反馈读写与文档/聊天接口无共享状态，独立成控制器
 * 便于单独维护与测试；rag.controller 通过工厂注入 store / repository 后重导出，
 * 路由与既有调用方（metrics.routes / eval.routes）零改动。
 */

const FEEDBACK_RATINGS = new Set(['like', 'dislike']);
const FEEDBACK_TEXT_LIMIT = 4000;
const FEEDBACK_EVENT_LIMIT = 500;
const FEEDBACK_ALL_KEY = 'rag_feedback:all';
const FEEDBACK_ALL_EVENTS_KEY = 'rag_feedback_events:all';
// 反馈 → 评测集数据飞轮状态：queued = 已加入待导出队列（UI 一键操作）；
// exported = export-badcases.cjs 已写入评测数据集
const FEEDBACK_EVAL_STATUSES = new Set(['queued', 'exported']);

function truncateFeedbackText(value, limit = FEEDBACK_TEXT_LIMIT) {
  const text = String(value || '').trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function normalizeFeedbackSources(sources = []) {
  if (!Array.isArray(sources)) return [];
  return sources.slice(0, 8).map((source) => ({
    id: source.id ? String(source.id) : '',
    title: truncateFeedbackText(source.title, 160),
    category: source.category ? String(source.category) : '',
    score: Number.isFinite(Number(source.score)) ? Number(source.score) : null,
  }));
}

function parseFeedbackItem(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isAdminRequest(req) {
  return req.userId === 'admin';
}

/**
 * @param {Object} deps
 * @param {Object} deps.store - 键值存储（memory-store redis 接口）
 * @param {Object|null} [deps.feedbackRepository] - 关系库反馈仓储（MySQL 默认；为空时落 SQLite KV）
 * @param {Function} deps.successResponse
 * @param {Function} deps.errorResponse
 * @param {Function} deps.logEvent
 */
function createFeedbackHandlers({ store, feedbackRepository = null, successResponse, errorResponse, logEvent }) {
  async function getAllFeedback() {
    if (feedbackRepository) return feedbackRepository.list();
    const all = await store.hgetall(FEEDBACK_ALL_KEY);
    return Object.values(all || {}).map(parseFeedbackItem).filter(Boolean);
  }

  async function getFeedbackSummary() {
    const feedbackList = await getAllFeedback();
    const summary = feedbackList.reduce((acc, item) => {
      acc.total += 1;
      if (item.rating === 'like') acc.like += 1;
      if (item.rating === 'dislike') acc.dislike += 1;
      if (Array.isArray(item.sources) && item.sources.length > 0) acc.withSources += 1;
      return acc;
    }, { total: 0, like: 0, dislike: 0, withSources: 0 });
    return {
      ...summary,
      satisfactionRate: summary.total > 0 ? Math.round((summary.like / summary.total) * 1000) / 10 : null,
    };
  }

  async function trimFeedbackEvents(eventsKey) {
    if (typeof store.llen !== 'function' || typeof store.ltrim !== 'function') return;
    const length = await store.llen(eventsKey);
    if (length > FEEDBACK_EVENT_LIMIT) {
      await store.ltrim(eventsKey, length - FEEDBACK_EVENT_LIMIT, -1);
    }
  }

  /**
   * 提交 RAG 回答评价
   */
  const submitFeedback = async (req, res, next) => {
    try {
      const {
        rating,
        messageId,
        conversationId,
        questionMessageId,
        question,
        answer,
        traceId,
        sources,
      } = req.body || {};

      if (!FEEDBACK_RATINGS.has(rating)) {
        return errorResponse(res, '评价类型无效', 400);
      }
      if (!messageId || !conversationId) {
        return errorResponse(res, '缺少消息或会话标识', 400);
      }

      const userId = req.userId || 'anonymous';
      const feedback = {
        id: `${conversationId}:${messageId}`,
        userId,
        conversationId: String(conversationId),
        messageId: String(messageId),
        questionMessageId: questionMessageId ? String(questionMessageId) : '',
        rating,
        question: truncateFeedbackText(question),
        answer: truncateFeedbackText(answer),
        traceId: traceId ? String(traceId) : '',
        sources: normalizeFeedbackSources(sources),
        createdAt: new Date().toISOString(),
      };

      const feedbackKey = `rag_feedback:${userId}`;
      const eventsKey = `rag_feedback_events:${userId}`;
      const feedbackEvent = {
        ...feedback,
        eventId: `feedback_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      };

      if (feedbackRepository) await feedbackRepository.upsert(feedback);
      else {
        await store.hset(feedbackKey, feedback.id, feedback);
        await store.hset(FEEDBACK_ALL_KEY, `${userId}:${feedback.id}`, feedback);
      }
      await store.rpush(eventsKey, JSON.stringify(feedbackEvent));
      await store.rpush(FEEDBACK_ALL_EVENTS_KEY, JSON.stringify(feedbackEvent));
      await trimFeedbackEvents(eventsKey);
      await trimFeedbackEvents(FEEDBACK_ALL_EVENTS_KEY);

      successResponse(res, { feedbackId: feedback.id, rating: feedback.rating }, '评价已记录');
    } catch (error) {
      logEvent('error', 'rag_feedback_submit_failed', { error: error.message, stack: error.stack });
      next(error);
    }
  };

  /**
   * 管理员查询 RAG 回答评价
   */
  const listFeedback = async (req, res, next) => {
    try {
      if (!isAdminRequest(req)) {
        return errorResponse(res, '仅管理员可查看反馈', 403);
      }

      const {
        rating,
        q = '',
        page = 1,
        limit = 20,
      } = req.query || {};
      const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
      const pageSize = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
      const keyword = String(q || '').trim().toLowerCase();

      // 注意括号位置：必须先 await 取到数组再链式 filter（此前误将 .filter 链在 Promise 上导致 500）
      const feedbackList = (await getAllFeedback())
        .filter((item) => !rating || item.rating === rating)
        .filter((item) => {
          if (!keyword) return true;
          const haystack = [
            item.userId,
            item.question,
            item.answer,
            item.traceId,
            item.conversationId,
            ...(item.sources || []).map((source) => source.title || source.category || ''),
          ].join(' ').toLowerCase();
          return haystack.includes(keyword);
        })
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

      const total = feedbackList.length;
      const start = (pageNumber - 1) * pageSize;
      const items = feedbackList.slice(start, start + pageSize);
      const summary = feedbackList.reduce((acc, item) => {
        acc.total += 1;
        if (item.rating === 'like') acc.like += 1;
        if (item.rating === 'dislike') acc.dislike += 1;
        if (item.evalStatus === 'queued') acc.evalQueued += 1;
        if (item.evalStatus === 'exported') acc.evalExported += 1;
        return acc;
      }, { total: 0, like: 0, dislike: 0, evalQueued: 0, evalExported: 0 });

      successResponse(res, {
        items,
        summary,
        pagination: {
          page: pageNumber,
          limit: pageSize,
          total,
          totalPages: Math.max(Math.ceil(total / pageSize), 1),
        },
      }, '获取反馈成功');
    } catch (error) {
      logEvent('error', 'rag_feedback_query_failed', { error: error.message, stack: error.stack });
      next(error);
    }
  };

  /**
   * 管理员更新反馈的评测集状态（反馈 → 评测集数据飞轮）：
   * 点踩反馈一键入队，导出脚本回写 exported，线上坏例形成回归覆盖闭环
   */
  const updateFeedbackEvalStatus = async (req, res, next) => {
    try {
      if (!isAdminRequest(req)) {
        return errorResponse(res, '仅管理员可更新评测状态', 403);
      }

      const { userId, feedbackId, status } = req.body || {};
      if (!userId || !feedbackId) {
        return errorResponse(res, '缺少用户或反馈标识', 400);
      }
      if (!FEEDBACK_EVAL_STATUSES.has(status)) {
        return errorResponse(res, '评测状态无效', 400);
      }

      const userFeedback = feedbackRepository ? null : await store.hgetall(`rag_feedback:${userId}`);
      const existing = feedbackRepository ? await feedbackRepository.get(userId, feedbackId) : (userFeedback ? userFeedback[feedbackId] : null);
      if (!existing) {
        return errorResponse(res, '反馈不存在', 404);
      }

      const updated = {
        ...existing,
        evalStatus: status,
        evalStatusAt: new Date().toISOString(),
      };
      if (feedbackRepository) await feedbackRepository.upsert(updated);
      else {
        await store.hset(`rag_feedback:${userId}`, feedbackId, updated);
        await store.hset(FEEDBACK_ALL_KEY, `${userId}:${feedbackId}`, updated);
      }

      successResponse(res, { feedbackId, evalStatus: status }, status === 'queued' ? '已加入评测集候选' : '已标记为已导出');
    } catch (error) {
      logEvent('error', 'rag_feedback_status_update_failed', { error: error.message, stack: error.stack });
      next(error);
    }
  };

  return {
    submitFeedback,
    listFeedback,
    updateFeedbackEvalStatus,
    getFeedbackSummary,
    getAllFeedback,
  };
}

module.exports = {
  createFeedbackHandlers,
  truncateFeedbackText,
  normalizeFeedbackSources,
  FEEDBACK_RATINGS,
  FEEDBACK_TEXT_LIMIT,
  FEEDBACK_EVENT_LIMIT,
  FEEDBACK_ALL_KEY,
  FEEDBACK_ALL_EVENTS_KEY,
  FEEDBACK_EVAL_STATUSES,
};
