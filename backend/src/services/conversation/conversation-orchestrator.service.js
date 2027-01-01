"use strict";

const { AiService } = require("../llm/ai.service");
const { RagService } = require("../rag/rag.service");
const { MemoryService } = require("../memory/memory.service");
const { IntentRouter, GREETING_PATTERN } = require("../agent/intent-router.service");
const { AgentService } = require("../agent/agent.service");
const { logEvent } = require("../observability/observability.service");
const { INTENT_TYPES } = require("../agent/route-registry");
const { emptyDraft, applyEvent, finalize } = require("../../utils/decision-draft");
const config = require("../../config");

class ConversationOrchestrator {
  constructor(dependencies = {}) {
    this.aiService = dependencies.aiService || new AiService();
    this.ragService = dependencies.ragService || new RagService(this.aiService);
    this.memoryService = dependencies.memoryService || new MemoryService();
    this.intentRouter = dependencies.intentRouter || new IntentRouter(this.aiService);
    this.agentService = dependencies.agentService || new AgentService(this.aiService);
    this.decisionModel = dependencies.decisionModel || null;
    this.intentRoutingEnabled = dependencies.intentRoutingEnabled
      ?? config.rag?.intentRoutingEnabled !== false;
  }

  async routeIntent(message, context = {}, history = []) {
    if (!this.intentRoutingEnabled) return null;

    const mode = this.decisionModel?.mode || this.decisionModel?.getMode?.() || "off";
    try {
      // JEV 未启用（未配 Key 等）→ 静默走基线路由（fastRoute → 兜底），避免逐条告警
      if (mode === "off" || this.decisionModel?.enabled === false) {
        return await this.intentRouter.route(message);
      }

      const shouldEvaluate = this.decisionModel?.shouldEvaluate?.({
        runId: context.runId,
        traceId: context.traceId,
      }) === true;

      // shadow（观察期）：基线照常返回，后台比对不阻塞、不改变路由
      if (mode === "shadow") {
        const baseline = await this.intentRouter.route(message);
        if (shouldEvaluate) {
          void this._runJevShadow({ message, history, context, baseline });
        }
        return baseline;
      }

      // canary 的放量分桶收敛在 shouldEvaluate：未放量的请求静默走基线
      if (!shouldEvaluate) {
        return await this.intentRouter.route(message);
      }

      // canary / enforce：JEV 优先决策（fastRoute 降为失败兜底，不再前置短路）
      const decision = await this.decisionModel.decideRoute({
        message,
        history,
        signal: context.signal,
        traceId: context.traceId,
      });
      logEvent("info", "intent_route", {
        via: "jev",
        intent: decision.intent,
        route: decision.route,
        confidence: decision.confidence,
      });
      return this._applyJevDecision(decision, mode, this._fastRouteMeta(message));
    } catch (err) {
      logEvent("warn", "conversation_jev_fallback", {
        code: err.code || "JEV_DECISION_FAILED",
        error: err.message,
      });
      try {
        const baseline = await this.intentRouter.route(message);
        return this._markJevFallback(baseline, mode, err);
      } catch (baselineError) {
        logEvent("warn", "conversation_intent_route_failed", { error: baselineError.message });
        return null;
      }
    }
  }

  /**
   * JEV 决策时顺带记录 fastRoute 基线结果（仅作对照元数据，不影响决策）
   */
  _fastRouteMeta(message) {
    if (typeof this.intentRouter.fastRoute !== "function") return null;
    return this.intentRouter.fastRoute(message) || null;
  }

  async _runJevShadow({ message, history, context, baseline }) {
    try {
      const candidate = await this.decisionModel.decideRoute({
        message,
        history,
        signal: context.signal,
        traceId: context.traceId,
        enforceConfidence: false,
      });
      logEvent("info", "jev_shadow_decision", {
        traceId: context.traceId,
        baselineRoute: baseline?.route || null,
        candidateRoute: candidate.route,
        agreement: baseline?.route === candidate.route,
        confidence: candidate.confidence,
        decisionId: candidate.decision?.decisionId,
      });
    } catch (error) {
      logEvent("warn", "jev_shadow_failed", {
        traceId: context.traceId,
        code: error.code || "JEV_DECISION_FAILED",
        error: error.message,
      });
    }
  }

  _applyJevDecision(decision, mode, baseline) {
    return {
      ...decision,
      decision: {
        ...decision.decision,
        mode,
        applied: true,
        baselineRoute: baseline?.route || null,
        status: "applied",
      },
    };
  }

  _markJevFallback(baseline, mode, error) {
    if (!baseline) return null;
    return {
      ...baseline,
      decision: {
        provider: "jev",
        mode,
        applied: false,
        status: "fallback",
        fallback: true,
        fallbackReason: error?.code || "JEV_DECISION_FAILED",
        error: String(error?.message || "Jev 决策失败").slice(0, 160),
        baselineRoute: baseline.route || null,
      },
    };
  }

  _isGraphRoute(route) {
    return route === "graph" && config.graph?.enabled !== false;
  }

  _ragContext(context, routing) {
    if (routing?.route === "rag") {
      return { ...context, route: "rag", graphGate: false };
    }
    if (!this._isGraphRoute(routing?.route)) return context;
    return {
      ...context,
      route: "graph",
      graphGate: true,
      graphRoute: {
        provider: routing?.decision?.provider || "baseline",
        confidence: routing?.confidence ?? null,
        intent: routing?.intent || "graph_query",
      },
    };
  }

  _withEffectiveRouteContext(context, prepared) {
    const routeContext = prepared.ragContext || context;
    const effectiveRouting = prepared.routing?.route === "rag" && prepared.route === "rag"
      ? { route: "rag" }
      : prepared.routing;
    return this._ragContext(routeContext, effectiveRouting);
  }

  async _prepare(message, history, context) {
    const safeHistory = Array.isArray(history) ? history : [];
    const [routing, memoryContext] = await Promise.all([
      this.routeIntent(message, context, safeHistory),
      this._readMemory(context.userId, message),
    ]);
    const route = routing?.route || (GREETING_PATTERN.test(String(message || "").trim()) ? "chat" : "rag");
    // Agent 链路不自动注入历史记忆：buildDecisionMessages 会丢弃 history 中的 system 消息，
    // 注入本就到不了模型；改由模型按需调用 search_memory 工具拉取（按需拉取代自动注入）。
    // 用户画像稳定性高且体积小，提取出来作为 Agent 动态后缀的一部分（类比 NanZi LTM 注入）。
    const isAgentRoute = route === "agent" && this.agentService?.enabled === true;
    const memoryInjected = !isAgentRoute && Boolean(memoryContext);
    const enrichedHistory = memoryInjected
      ? this._withMemoryHistory(safeHistory, memoryContext)
      : safeHistory;
    return {
      routing,
      route,
      history: enrichedHistory,
      memoryContext,
      memoryInjected,
      profileContext: isAgentRoute ? this._extractProfileSection(memoryContext) : "",
      ragContext: this._ragContext(context, routing),
    };
  }

  _withMemoryHistory(history, memoryContext) {
    if (!memoryContext) return history;
    return [
      { role: "system", content: `以下是经用户授权保存的历史信息，仅用于个性化当前回答：\n${memoryContext}` },
      ...history,
    ];
  }

  /** 从 buildMemoryContext 输出中提取 [用户信息] 段（仅画像，不含长期记忆/短期摘要） */
  _extractProfileSection(memoryContext) {
    if (!memoryContext) return "";
    const section = String(memoryContext)
      .split(/\n\n+/)
      .find((part) => part.trim().startsWith("[用户信息]"));
    return section ? section.trim() : "";
  }

  /**
   * Agent 失败降级后的统一路由描述：
   * 有原始路由 → 改写 route/reason；无原始路由（规则关闭或未命中）→ 合成最小意图，
   * 保证非流式 result.intent 与流式 intent 事件在两条路径上行为一致。
   */
  _agentFallbackRouting(routing) {
    const reason = "agent 链路失败，自动降级知识库检索";
    const decision = routing?.decision
      ? {
        ...routing.decision,
        status: "fallback",
        applied: false,
        fallback: true,
        fallbackReason: "AGENT_FALLBACK",
      }
      : null;
    return routing
      ? {
        ...routing,
        route: "rag",
        intent: INTENT_TYPES.KNOWLEDGE_QUERY,
        reason,
        ...(decision ? { decision } : {}),
      }
      : {
        intent: INTENT_TYPES.COMPLEX_TASK,
        confidence: 0,
        params: {},
        tool: null,
        route: "rag",
        reason,
      };
  }

  async _readMemory(userId, message) {
    if (!userId) return "";
    try {
      return await this.memoryService.buildMemoryContext(userId, message);
    } catch (err) {
      logEvent("warn", "conversation_memory_read_failed", { error: err.message });
      return "";
    }
  }

  _saveMemory(userId, message, reply) {
    if (!userId || !reply) return;
    try {
      this.memoryService.saveChatMemory(userId, message, reply);
    } catch (err) {
      logEvent("warn", "conversation_memory_save_failed", { error: err.message });
    }
  }

  /**
   * 回合收尾收敛（移植自 NanZi PipelineRunner 的 FinalizeStep 保证）：
   * 不论正常结束、客户端中断还是异常，都统一落记忆并记录收尾日志，
   * 不再依赖各分支在 return 前手写保存（漏一条分支就丢记忆）。
   */
  _finalizeTurn({ userId, message, reply, route, startedAt, failed = false, aborted = false }) {
    this._saveMemory(userId, message, reply);
    logEvent("info", "conversation_turn_finalized", {
      route: route || null,
      durationMs: startedAt ? Date.now() - startedAt : null,
      replyChars: String(reply || "").length,
      failed,
      aborted,
    });
  }

  _intentResult(routing) {
    if (!routing) return null;
    return {
      intent: routing.intent,
      route: routing.route,
      confidence: routing.confidence,
      reason: routing.reason,
      ...(routing.decision ? { decision: routing.decision } : {}),
    };
  }

  async _chatReply(message, history, options = {}) {
    const systemPrompt = "你是一个友好的校园助手，名字叫\"武理小精灵\"，回答要简洁亲切。";
    const result = await this.aiService.getCompletion(message, [
      { role: "system", content: systemPrompt },
      ...history,
    ], options);
    return {
      reply: result.content,
      isMock: !!result.isMock,
      sources: [],
      context: "",
      model: result.model || config.ai.model || config.DEFAULT_AI_MODEL,
    };
  }

  async chat(message, history = [], context = {}) {
    const startedAt = Date.now();
    const prepared = await this._prepare(message, history, context);
    let result;

    if (prepared.route === "chat") {
      result = await this._chatReply(message, prepared.history, context);
    } else if (prepared.route === "agent" && this.agentService.enabled) {
      const agentContext = prepared.profileContext
        ? { ...context, memoryProfile: prepared.profileContext }
        : context;
      try {
        result = await this.agentService.chat(message, prepared.history, agentContext);
      } catch (err) {
        if (!err?.agentShouldFallback) throw err;
        logEvent("warn", "conversation_agent_fallback", { error: err.message });
        // 降级回 RAG 时补回完整记忆注入（Agent 路由本身不注入历史记忆）
        result = await this.ragService.chat(message, this._withMemoryHistory(prepared.history, prepared.memoryContext), this._withEffectiveRouteContext(agentContext, prepared));
        prepared.routing = this._agentFallbackRouting(prepared.routing);
      }
    } else {
      result = await this.ragService.chat(message, prepared.history, this._withEffectiveRouteContext(context, prepared));
    }

    const intent = this._intentResult(prepared.routing);
    if (intent) result.intent = intent;
    this._finalizeTurn({
      userId: context.userId,
      message,
      reply: result.reply,
      route: prepared.routing?.route || prepared.route,
      startedAt,
    });
    return result;
  }

  async *chatStream(message, history = [], context = {}) {
    const prepared = await this._prepare(message, history, context);
    const startedAt = Date.now();
    let fullReply = "";
    let finalReply = "";
    let failed = false;
    let draft = emptyDraft();

    try {
      if (prepared.routing?.decision) {
        yield { type: "decision", decision: prepared.routing.decision };
      }
      if (prepared.routing) {
        yield { type: "intent", intent: this._intentResult(prepared.routing) };
      }

      if (prepared.route === "chat") {
        const systemPrompt = "你是一个友好的校园助手，名字叫\"武理小精灵\"，回答要简洁亲切。";
        const stream = this.aiService.getCompletionStream(message, [
          { role: "system", content: systemPrompt },
          ...prepared.history,
        ], { signal: context.signal, ...(context.traceId ? { traceId: context.traceId } : {}) });
        for await (const chunk of stream) {
          if (chunk.done) {
            // token 用量随收尾下发（此前丢弃，纯 chat 路由的用量从未到达前端）
            if (chunk.usage) yield { type: "usage", usage: chunk.usage };
            yield { type: "content", content: "", done: true };
          } else if (chunk.content) {
            fullReply += chunk.content;
            yield { type: "content", content: chunk.content, done: false };
          }
        }
        finalReply = fullReply;
        return;
      }

      // 对话内工具调度只活在这次 SSE，不写 agent_runs。持久任务由 worker 执行。
      if (prepared.route === "agent" && this.agentService.enabled) {
        let agentFailed = false;
        // agent 自己已经检索过知识库时，失败后再跑一遍完整 RAG 就是重复的
        // 一次检索（成本翻倍且来源会重复）。记录是否已检索，决定要不要降级。
        let agentAlreadyRetrieved = false;
        const agentContext = prepared.profileContext
          ? { ...context, memoryProfile: prepared.profileContext }
          : context;
        for await (const event of this.agentService.chatStream(message, prepared.history, agentContext)) {
          if (event.type === "error") {
            agentFailed = true;
            logEvent("warn", "conversation_agent_stream_fallback", { error: event.error?.message });
            break;
          }
          if (event.type === "tool_call" && event.tool_call?.name === "search_knowledge_base") {
            agentAlreadyRetrieved = true;
          }
          if (event.type === "sources" && (event.sources || []).length > 0) {
            agentAlreadyRetrieved = true;
          }
          draft = applyEvent(draft, event);
          yield event.type === "trace" ? { ...event, channel: "agent" } : event;
        }
        if (!agentFailed) {
          // 决策草稿（decision 标记）被 tool_call 取代时不计入记忆存储的最终回答；
          // 状态机复用 utils/decision-draft，与控制器/agent 非流式路径同源
          finalReply = finalize(draft).reply;
          return;
        }
        fullReply = "";
        prepared.routing = this._agentFallbackRouting(prepared.routing);
        yield { type: "intent", intent: this._intentResult(prepared.routing) };
        if (agentAlreadyRetrieved) {
          // 已经检索过仍失败：再跑一遍 RAG 只会重复，直接以已输出内容收尾
          logEvent("warn", "conversation_agent_fallback_skipped", {
            reason: "agent 已检索过知识库，跳过重复的 RAG 降级",
          });
          yield { type: "content", content: "", done: true };
          finalReply = finalize(draft).reply;
          return;
        }
      }

      // 正常 RAG 路由在 _prepare 已注入记忆，不能再包一层（重复 system 记忆块浪费 token）；
      // 仅 Agent 路由降级到 RAG 时 history 未含记忆，需要补注入
      const ragHistory = prepared.memoryInjected
        ? prepared.history
        : this._withMemoryHistory(prepared.history, prepared.memoryContext);
      for await (const event of this.ragService.chatStream(message, ragHistory, this._withEffectiveRouteContext(context, prepared))) {
        if (event.type === "content" && !event.done) fullReply += event.content || "";
        yield event.type === "trace" ? { ...event, channel: event.channel || "rag" } : event;
      }
      finalReply = fullReply;
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      // 生命周期收敛：客户端中断（AbortError / 生成器提前 return）或异常时，
      // 已产出的半截回答同样落记忆并留收尾日志，不再因分支提前 return 而丢失。
      const reply = finalReply || fullReply || (draft ? finalize(draft).reply : "");
      this._finalizeTurn({
        userId: context.userId,
        message,
        reply,
        route: prepared.routing?.route || prepared.route,
        startedAt,
        failed,
        aborted: !!context.signal?.aborted,
      });
    }
  }
}

module.exports = { ConversationOrchestrator };
