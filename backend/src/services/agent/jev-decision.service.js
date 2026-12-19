'use strict';

/**
 * JEV 结构化决策模型客户端（NeoHorse-Jev-4B @ tokenrhythm.studio）。
 *
 * 协议编解码/入参校验/错误类型已拆至 jev-protocol.service.js；本文件保留 HTTP 调用、
 * 重试/熔断、路由与通用决策编排，并重导出协议层符号保持既有调用方不变。
 */

const crypto = require('crypto');
const appConfig = require('../../config');
const { intentOfRoute } = require('./route-registry');
const { logEvent } = require('../observability/observability.service');
const { operationalMetrics } = require('../observability/operational-metrics.service');
const {
  ALLOWED_ROUTES,
  DEFAULT_ENDPOINT,
  DEFAULT_MODEL,
  JevDecisionError,
  MODEL_ACCESS_DENIED_CODE,
  RETRYABLE_STATUS_CODES,
  ROUTE_DEFINITIONS,
  ROUTE_INSTRUCTIONS,
  SUPPORTED_QUESTION_TYPES,
  buildRouteQuestions,
  clamp,
  extractUsage,
  normalizeAnswers,
  normalizeHistory,
  normalizeMode,
  normalizeQuestions,
  normalizeRouteAnswer,
  normalizeState,
  normalizeUsage,
  safeHost,
  stableBucket,
  toSeconds,
  truncate,
} = require('./jev-protocol.service');

class JevDecisionService {
  constructor(options = {}) {
    this.config = options.config || appConfig.jev || {};
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.now = options.now || Date.now;
    this.sleep = options.sleep || ((milliseconds, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new JevDecisionError('Jev 请求已取消', 'JEV_ABORTED', { httpStatus: 499 }));
        return;
      }
      let timer;
      const onAbort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(new JevDecisionError('Jev 请求已取消', 'JEV_ABORTED', { httpStatus: 499 }));
      };
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, milliseconds);
      signal?.addEventListener('abort', onAbort, { once: true });
    }));

    // 灰度未放量时的熔断：命中 MODEL_ACCESS_DENIED 后冷却，期间不再发请求
    this._unavailableUntil = 0;
    this._lastFailure = null;
  }

  get mode() {
    return normalizeMode(this.config.mode, this.config.enabled === true);
  }

  get endpoint() {
    return String(this.config.endpoint || DEFAULT_ENDPOINT).trim();
  }

  get model() {
    return String(this.config.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  }

  get apiKey() {
    return String(this.config.apiKey || '').trim();
  }

  get enabled() {
    return this.config.enabled !== false
      && this.mode !== 'off'
      && Boolean(this.apiKey)
      && Boolean(this.endpoint)
      && typeof this.fetchImpl === 'function';
  }

  /** 启用且不在灰度冷却期 */
  get available() {
    return this.enabled && this.now() >= this._unavailableUntil;
  }

  get retryAfterMs() {
    return Math.max(0, this._unavailableUntil - this.now());
  }

  get unavailableCooldownMs() {
    return clamp(this.config.unavailableCooldownMs, 0, 3600000, 300000);
  }

  get maxStateChars() {
    return clamp(this.config.maxStateChars, 100, 50000, 8000);
  }

  get maxQuestions() {
    return clamp(this.config.maxQuestions, 1, 20, 8);
  }

  get maxInstructionsChars() {
    return clamp(this.config.maxInstructionsChars, 20, 5000, 2000);
  }

  get rolloutPercent() {
    const fallback = this.mode === 'canary' ? 0 : 100;
    return clamp(this.config.rolloutPercent, 0, 100, fallback);
  }

  get minConfidence() {
    return clamp(this.config.minConfidence, 0, 1, 0.55);
  }

  get policyVersion() {
    return truncate(this.config.policyVersion || 'route-v1', 80);
  }

  /** 给 /api/decision/status 与 /api/health 用的无密钥快照 */
  getAvailability() {
    const available = this.available;
    return {
      provider: 'jev',
      model: this.model,
      endpointHost: safeHost(this.endpoint),
      mode: this.mode,
      enabled: this.enabled,
      available,
      status: !this.enabled ? 'disabled' : (available ? 'available' : 'unavailable'),
      retryAfterMs: this.retryAfterMs,
      lastFailure: this._lastFailure,
      questionTypes: [...SUPPORTED_QUESTION_TYPES],
    };
  }

  shouldEvaluate({ runId, traceId, key } = {}) {
    if (!this.available) return false;
    if (this.mode === 'shadow') return true;
    if (this.rolloutPercent <= 0) return false;
    if (this.rolloutPercent >= 100) return true;
    return stableBucket(key || runId || traceId) < this.rolloutPercent;
  }

  buildRequest({ message, history = [] } = {}) {
    const state = {
      message: truncate(message, clamp(this.config.maxMessageChars, 100, 12000, 4000)),
    };
    if (this.config.includeHistory === true) {
      state.history = normalizeHistory(history, {
        maxItems: this.config.maxHistoryItems,
        maxChars: this.config.maxHistoryChars,
      });
    }
    return {
      model: this.model,
      state,
      questions: buildRouteQuestions(),
    };
  }

  /**
   * 通用结构化决策：调用方自定义 state 与 questions。
   * 返回逐问题的结构化答案 + Token 用量（口径见 normalizeUsage）。
   */
  async decide({ state, questions, signal, traceId = null } = {}) {
    const normalizedState = normalizeState(state, this.maxStateChars);
    const normalizedQuestions = normalizeQuestions(questions, {
      maxQuestions: this.maxQuestions,
      maxInstructionsChars: this.maxInstructionsChars,
    });

    const { payload, result, latencyMs } = await this._execute(
      { model: this.model, state: normalizedState, questions: normalizedQuestions },
      {
        signal,
        traceId,
        mode: 'direct',
        parse: (response) => ({
          answers: normalizeAnswers(response.answers, normalizedQuestions),
          usage: extractUsage(response),
        }),
      },
    );

    const output = {
      provider: 'jev',
      model: truncate(payload.model || this.model, 80),
      upstreamTraceId: payload.traceId ? truncate(payload.traceId, 80) : null,
      answers: result.answers,
      usage: result.usage,
      decisionSeconds: toSeconds(payload.decision_seconds),
      latencyMs,
      decisionId: this._newDecisionId(),
      traceId: traceId || null,
    };

    logEvent('info', 'jev_decision_api_completed', {
      decisionId: output.decisionId,
      model: output.model,
      latencyMs,
      questions: Object.keys(normalizedQuestions),
      inputTokens: result.usage.inputTokens,
      inputTokenSource: result.usage.source,
      traceId: output.traceId,
    });

    return output;
  }

  async decideRoute({ message, history = [], signal, traceId = null, enforceConfidence = true } = {}) {
    const { payload, result, latencyMs } = await this._execute(
      this.buildRequest({ message, history }),
      {
        signal,
        traceId,
        mode: this.mode,
        parse: (response) => {
          const derived = normalizeRouteAnswer(response);
          if (enforceConfidence && derived.confidence < this.minConfidence) {
            throw new JevDecisionError(`Jev 置信度过低：${derived.confidence}`, 'JEV_LOW_CONFIDENCE', {
              httpStatus: 502,
              confidence: derived.confidence,
            });
          }
          return derived;
        },
      },
    );

    const decision = {
      provider: 'jev',
      model: truncate(payload.model || this.model, 80),
      policyVersion: this.policyVersion,
      decisionId: this._newDecisionId(),
      mode: this.mode,
      confidence: result.confidence,
      probabilities: result.probabilities,
      latencyMs,
      usage: extractUsage(payload),
      decisionSeconds: toSeconds(payload.decision_seconds),
      status: 'success',
      applied: false,
    };

    logEvent('info', 'jev_decision_completed', {
      decisionId: decision.decisionId,
      mode: this.mode,
      route: result.route,
      confidence: result.confidence,
      latencyMs,
      traceId,
    });

    return {
      intent: intentOfRoute(result.route),
      confidence: result.confidence,
      params: {},
      route: result.route,
      tool: null,
      reason: `Jev 结构化决策：${result.route}`,
      probabilities: result.probabilities,
      decision,
    };
  }

  _newDecisionId() {
    return `jev_${crypto.randomUUID?.() || crypto.randomBytes(16).toString('hex')}`;
  }

  _assertCallable() {
    if (!this.enabled) {
      throw new JevDecisionError('Jev 决策服务未启用或缺少 API Key', 'JEV_DISABLED', { httpStatus: 503 });
    }
    if (!this.available) {
      throw new JevDecisionError('Jev 模型暂无访问权限（账号未在灰度名单内），已进入冷却', 'JEV_UNAVAILABLE', {
        httpStatus: 503,
        unavailable: true,
        retryAfterMs: this.retryAfterMs,
      });
    }
  }

  /** 统一执行：超时/重试/协议解析/指标/日志，解析失败同样计入失败指标 */
  async _execute(body, { signal, traceId, mode, parse }) {
    this._assertCallable();
    const startedAt = this.now();
    try {
      const payload = await this._request(body, signal);
      const result = parse(payload);
      const latencyMs = Math.max(0, this.now() - startedAt);
      this._lastFailure = null;
      operationalMetrics.recordDecision?.({ status: 'success', mode, latencyMs, traceId });
      return { payload, result, latencyMs };
    } catch (error) {
      const latencyMs = Math.max(0, this.now() - startedAt);
      operationalMetrics.recordDecision?.({
        status: error.code === 'JEV_TIMEOUT' ? 'timeout' : 'error',
        mode,
        latencyMs,
        fallback: mode !== 'direct',
        traceId,
      });
      logEvent('warn', 'jev_decision_failed', {
        code: error.code || 'JEV_DECISION_FAILED',
        mode,
        latencyMs,
        status: error.status,
        error: error.message,
        traceId,
      });
      if (error.code === 'JEV_MODEL_ACCESS_DENIED') this._tripBreaker(error);
      throw error;
    }
  }

  /** 403 灰度限制：进入冷却，期间 shouldEvaluate=false，不逐条打上游 */
  _tripBreaker(error) {
    const wasAvailable = this.available;
    this._unavailableUntil = this.now() + this.unavailableCooldownMs;
    this._lastFailure = {
      code: error.code,
      message: truncate(error.message, 200),
      status: error.status ?? null,
      at: new Date(this.now()).toISOString(),
    };
    if (wasAvailable) {
      logEvent('warn', 'jev_model_access_denied', {
        message: 'JEV 模型仅对灰度用户开放，已进入冷却期并回退基线路由',
        model: this.model,
        endpointHost: safeHost(this.endpoint),
        cooldownMs: this.unavailableCooldownMs,
      });
    }
  }

  async _request(body, signal) {
    const maxRetries = Math.floor(clamp(this.config.maxRetries, 0, 2, 1));
    let attempt = 0;
    while (true) {
      try {
        const response = await this._fetchWithTimeout(body, signal);
        const payload = await this._readResponse(response);
        const status = Number(response.status || 0);
        const ok = response.ok !== undefined ? response.ok : status >= 200 && status < 300;
        if (ok) return payload;

        if (RETRYABLE_STATUS_CODES.has(status) && attempt < maxRetries) {
          await this.sleep(Math.min(2000, 250 * (2 ** attempt)), signal);
          attempt += 1;
          continue;
        }

        throw this._httpError(status, payload);
      } catch (error) {
        if (error instanceof JevDecisionError && error.code === 'JEV_ABORTED') throw error;
        if (error instanceof JevDecisionError && error.status && RETRYABLE_STATUS_CODES.has(error.status) && attempt < maxRetries) {
          await this.sleep(Math.min(2000, 250 * (2 ** attempt)), signal);
          attempt += 1;
          continue;
        }
        if (error instanceof JevDecisionError) throw error;
        throw new JevDecisionError(error.message || 'Jev 网络请求失败', 'JEV_NETWORK_ERROR', {
          cause: error,
          httpStatus: 502,
        });
      }
    }
  }

  /** 上游错误码 → 本地错误；403 灰度限制单独识别，供熔断使用 */
  _httpError(status, payload) {
    const upstreamCode = typeof payload?.code === 'string' ? payload.code : '';
    const upstreamMessage = typeof payload?.message === 'string' ? payload.message : '';
    const detail = {
      status,
      httpStatus: status === 403 ? 503 : 502,
      upstreamCode: upstreamCode || null,
      upstreamMessage: upstreamMessage || null,
    };

    if (status === 403 && upstreamCode === MODEL_ACCESS_DENIED_CODE) {
      return new JevDecisionError(
        upstreamMessage || '当前模型仅对灰度用户开放',
        'JEV_MODEL_ACCESS_DENIED',
        { ...detail, unavailable: true },
      );
    }
    if (status === 401) {
      return new JevDecisionError(upstreamMessage || 'Jev API Key 无效或已失效', 'JEV_UNAUTHORIZED', detail);
    }
    if (status === 403) {
      return new JevDecisionError(upstreamMessage || 'Jev 请求被拒绝（无该模型权限）', 'JEV_FORBIDDEN', detail);
    }
    return new JevDecisionError(
      upstreamMessage || `Jev API 请求失败（HTTP ${status || 'unknown'}）`,
      'JEV_API_ERROR',
      { ...detail, response: payload },
    );
  }

  async _fetchWithTimeout(body, parentSignal) {
    if (parentSignal?.aborted) throw new JevDecisionError('Jev 请求已取消', 'JEV_ABORTED', { httpStatus: 499 });
    const controller = new AbortController();
    const timeoutMs = Math.floor(clamp(this.config.timeoutMs, 100, 15000, 1500));
    let timedOut = false;
    let parentAborted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onParentAbort = () => {
      parentAborted = true;
      controller.abort(parentSignal.reason);
    };
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      return await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (parentAborted) throw new JevDecisionError('Jev 请求已取消', 'JEV_ABORTED', { cause: error, httpStatus: 499 });
      if (timedOut) throw new JevDecisionError(`Jev 请求超时（${timeoutMs}ms）`, 'JEV_TIMEOUT', { cause: error, httpStatus: 504 });
      throw error;
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    }
  }

  async _readResponse(response) {
    let text = '';
    try {
      if (typeof response?.text === 'function') text = await response.text();
      else if (typeof response?.json === 'function') return await response.json();
    } catch (error) {
      throw new JevDecisionError('无法读取 Jev 响应', 'JEV_INVALID_RESPONSE', { cause: error, httpStatus: 502 });
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { raw: truncate(text, 500) };
    }
  }
}

module.exports = {
  ALLOWED_ROUTES,
  DEFAULT_ENDPOINT,
  DEFAULT_MODEL,
  JevDecisionError,
  JevDecisionService,
  ROUTE_DEFINITIONS,
  ROUTE_INSTRUCTIONS,
  SUPPORTED_QUESTION_TYPES,
  buildRouteQuestions,
  extractUsage,
  normalizeAnswers,
  normalizeHistory,
  normalizeMode,
  normalizeQuestions,
  normalizeRouteAnswer,
  normalizeState,
  normalizeUsage,
  safeHost,
  stableBucket,
};
