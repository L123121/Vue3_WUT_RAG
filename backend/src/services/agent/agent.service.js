"use strict";

const { AiService } = require("../llm/ai.service");
const { executeToolDetailed, getToolSchemas, getToolNames, getToolMeta } = require("./agent-tools.service");
const { spillToolResult, compactHistoricalToolResults } = require("../conversation/context-compaction.service");
const config = require("../../config");
const { logEvent } = require('../observability/observability.service');
const {
  emptyDraft,
  finalize,
  applyEvent,
} = require("../../utils/decision-draft");
const { mergeSources } = require("../../utils/merge-sources");
const { recordSpan } = require("../observability/otel-tracing.service");
const {
  failureOrCloseEvents,
  addUsage,
  computeAnswerGrounding,
  recordAnswerGrounding,
  collectAnswerIssues,
  buildSelfRepairFeedback,
  SYSTEM_PROMPT,
  AgentDecisionError,
  finalizeAgentRun,
  stableStringify,
  toolCallSignature,
  dedupeToolCalls,
  buildMemorySummary,
  buildDecisionMessages,
  parseToolArgs,
  toAssistantToolCalls,
} = require("./agent-support.service");

/**
 * AgentService — 轻量 Agent 工具调度层（V2.0，面试官反馈②）
 *
 * 吸取存档回退教训（2026-07-21：ReAct 多步循环延迟高、前端展示思考过程对校园用户是减分项），
 * 不做 ReAct 多步循环，做**有界工具调度（tool routing）+ 原生 function calling**：
 *
 *   用户问题
 *     ↓
 *   ① LLM 原生工具调用（opts.tools 携带 schema，流式解析 delta.tool_calls）
 *     → 决定调 search_knowledge_base / 直接回答
 *     ↓
 *   ② 确定性执行工具（本地/秒级，含超时闸门，多工具并行）
 *     ↓
 *   ③ 工具结果以 tool 角色消息回注（assistant tool_calls + tool result）
 *     → LLM 二次流式生成最终答案
 *
 * 2026-08-15 优化：
 *   - search_knowledge_base 改为仅检索（retrieveOnly），全链路只生成一次，sources 透传前端
 *   - chat() 统一 drain chatStream()，消除两套循环逻辑 drift 风险
 *   - 决策失败且未输出内容时 yield error 事件（AgentDecisionError），控制器据此降级 RAG
 *   - trace 持久化 data/agent-traces.jsonl（灰度分析：finishReason 分布/工具失败率）
 *
 * 2026-09-03 优化（上下文压缩分层，借鉴 AgentHarness 四层压缩中的两层）：
 *   - L1 大结果落盘：单条 tool result 超阈值写盘 data/tool-spills/，上下文留摘要+引用
 *   - L2 历史 tool result 替换：仅保留最近一轮完整 tool 消息，更早轮次换占位符
 *   - 压缩统计随 trace 持久化（spilled/compactedGroups/savedChars），灰度分析 token 节省量
 *   - 开关：AGENT_CONTEXT_COMPACTION=false 一键回退
 *
 * 提示词/纯函数/trace 持久化已拆至 agent-support.service.js（本文件保留调度类与重导出）。
 * 开关：默认启用；AGENT_TOOL_ENABLED=false 可回退到 RAG 链路。
 */

class AgentService {
  constructor(aiService = null) {
    this.aiService = aiService || new AiService();
    this.toolEnabled = config.agent?.toolEnabled === true;
  }

  get enabled() {
    return this.toolEnabled;
  }

  get toolNames() {
    return getToolNames();
  }

  /**
   * ① 原生 function calling 决策：返回 { toolCalls, content }
   * 优先走 getCompletion（非流式，一次拿全 tool_calls）；无 Key 时返回空
   * （单轮决策 API，agent 评测脚本复用）
   */
  async decide(message, history = []) {
    const tools = getToolSchemas();
    const messages = buildDecisionMessages(message, history);
    const decideTimeoutMs = config.agent?.decideTimeoutMs || 15000;

    let timer;
    const decisionPromise = this.aiService.getCompletion(message, [], { tools, messages, timeout: decideTimeoutMs, retries: 0 });
    // 超时胜出后 decisionPromise 不再被 race 观察，必须吞掉其迟到的 rejection，
    // 否则 unhandledRejection 会击穿进程（同 tool-registry withTimeout 的处理）
    decisionPromise.catch(() => {});
    const response = await Promise.race([
      decisionPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ content: "", toolCalls: null, _timeout: true }), decideTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (response._timeout) {
      logEvent('warn', 'agent_decide_timeout', { timeoutMs: decideTimeoutMs });
      return { toolCalls: null, content: "", reason: "决策超时，直接回答" };
    }
    if (!response.toolCalls || response.toolCalls.length === 0) {
      return { toolCalls: null, content: response.content || "", reason: "LLM 直接回答" };
    }
    return { toolCalls: response.toolCalls, content: response.content || "", reason: "原生 function calling" };
  }

  /**
   * ② 确定性执行工具（结构化返回 { ok, content, data }）
   */
  async runTool(name, args, context = {}) {
    logEvent('info', 'agent_tool_execute_start', { tool: name, args });
    const result = await executeToolDetailed(name, args, context);
    logEvent('info', 'agent_tool_execute_result', { tool: name, ok: result.ok, content: String(result.content).substring(0, 300) });
    return result;
  }

  /**
   * ③ 多轮工具调度 → 流式回答（原生 function calling，L2）
   *
   * 最多 maxToolRounds 轮（AGENT_MAX_TOOL_ROUNDS，默认 2）：
   *   - 每轮：LLM 原生工具调用 → 若调工具则执行并回注 tool 结果，继续下一轮
   *   - LLM 直接回答（无 tool_calls）→ 立即收尾
   *   - 无进展检测：连续 2 轮相同工具调用签名 → 强制收尾（防死循环）
   *   - 达到轮次上限 → 最后不带 tools 生成最终答案（强制收尾）
   *
   * @param {string} message
   * @param {Array} history
   * @param {Object} options { userId, traceId, conversationId }
   * @yields {type: 'tool_call'|'tool_result'|'sources'|'trace'|'content'|'error'}
   */
  async *chatStream(message, history = [], options = {}) {
    const totalStart = Date.now();
    const tools = getToolSchemas();
    const maxRounds = Math.max(1, Number(config.agent?.maxToolRounds) || 2);
    let messages = buildDecisionMessages(message, history, { memoryProfile: options.memoryProfile });

    // agent tracer（可观测性，L4）：记录轮次/工具调用/耗时/收尾原因，结束时随 SSE 下发
    const trace = {
      traceId: options.traceId || `agent_${Date.now().toString(36)}`,
      userId: options.userId || null,
      conversationId: options.conversationId || null,
      message,
      rounds: 0,
      toolCalls: [],
      totalMs: 0,
      finishReason: "direct_answer", // direct_answer | round_limit | no_progress | error
      // 上下文压缩统计（L1 落盘次数 / L2 压缩组数 / 节省字符数），随 trace 持久化
      compaction: { spilled: 0, compactedGroups: 0, savedChars: 0 },
      usage: {},
    };

    let lastSignature = null;
    let repeatCount = 0;
    let toolSummary = [];
    let collectedSources = [];
    // search_knowledge_base 实际返回的检索上下文：收尾后对最终回答做与 RAG 链路
    // 同一套 grounding 校验（零额外模型调用）。没有检索命中时保持为空，校验自然跳过。
    let groundingContext = "";
    let reachedLimit = false;
    // 自省修复（execute→validate→feedback→regenerate）：只对可替换的回答生效。
    // 流式路径下，已回答给用户的内容不能重写（由 faithfulness gate 负责拦截），
    // 因此仅空回答 / 工具全失败这类"尚未形成有效输出"的场景会触发重写。
    const selfRepairEnabled = config.agent?.selfRepairEnabled !== false;
    const selfRepairMaxRounds = Math.min(Math.max(Number(config.agent?.selfRepairMaxRounds) || 1, 0), 2);
    // 非流式入口（chat()）要求缓冲：不把未校验的回答先流给调用方
    const bufferAll = options.bufferFinalAnswer === true;
    const toolStats = { executed: 0, succeeded: 0, failedNames: new Set() };
    let emittedAnyContent = false;

    const requestRepair = async (previousAnswer, feedback) => {
      const repairMessages = [
        ...messages,
        { role: "assistant", content: previousAnswer || "（上一轮没有输出内容）" },
        { role: "user", content: feedback },
      ];
      let text = "";
      try {
        for await (const chunk of this.aiService.getCompletionStream("", [], {
          messages: repairMessages,
          tools: [],
          signal: options.signal,
          traceId: trace.traceId,
        })) {
          if (chunk.done) addUsage(trace.usage, chunk.usage);
          else if (chunk.content) text += chunk.content;
        }
      } catch (err) {
        // 修复是尽力而为：任何失败都保留原回答，不影响主链路收尾
        logEvent('warn', 'agent_self_repair_failed', { error: err.message });
        return "";
      }
      return text;
    };

    const maybeRepairAnswer = async (answer, { canReplace }) => {
      const initialGrounding = computeAnswerGrounding(answer, groundingContext);
      const issues = collectAnswerIssues({ answer, grounding: initialGrounding, toolStats });
      if (issues.length === 0) {
        return { answer, grounding: initialGrounding, repair: null };
      }
      if (!selfRepairEnabled || selfRepairMaxRounds <= 0 || !canReplace) {
        return {
          answer,
          grounding: initialGrounding,
          repair: {
            reasons: issues,
            rounds: 0,
            accepted: false,
            skipped: selfRepairEnabled && selfRepairMaxRounds > 0 ? "streamed_answer" : "disabled",
          },
        };
      }

      let currentAnswer = answer;
      let currentGrounding = initialGrounding;
      let remainingIssues = issues;
      let rounds = 0;
      let accepted = false;
      for (let attempt = 0; attempt < selfRepairMaxRounds; attempt++) {
        const feedback = buildSelfRepairFeedback({
          issues: remainingIssues,
          grounding: currentGrounding,
          toolStats,
        });
        const candidate = await requestRepair(currentAnswer, feedback);
        if (!candidate || !candidate.trim()) break;
        const candidateGrounding = computeAnswerGrounding(candidate, groundingContext);
        // 低溯源重写后仍是低溯源：不接受，避免用另一段不可信回答替换
        if (currentGrounding?.level === 'low' && candidateGrounding?.level === 'low') break;
        currentAnswer = candidate;
        currentGrounding = candidateGrounding;
        rounds += 1;
        accepted = true;
        // all_tools_failed 是工具统计事实，重写不会消失，不作为继续重试条件
        remainingIssues = collectAnswerIssues({
          answer: currentAnswer,
          grounding: currentGrounding,
          toolStats,
        }).filter((issue) => issue !== 'all_tools_failed');
        if (remainingIssues.length === 0) break;
      }
      if (accepted) {
        logEvent('info', 'agent_self_repair', {
          reasons: issues,
          rounds,
          coverage: currentGrounding?.coverage ?? null,
        });
      }
      return {
        answer: currentAnswer,
        grounding: currentGrounding,
        repair: { reasons: issues, rounds, accepted },
      };
    };

    for (let round = 0; round < maxRounds; round++) {
      trace.rounds = round + 1;
      let toolCalls = null;
      let streamedText = "";
      // 缓冲策略：非流式入口始终缓冲；流式路径仅在“工具全失败”时缓冲，
      // 因为此时回答通常只是道歉文案，值得在重写后再输出。
      const bufferContent = bufferAll || (toolStats.executed > 0 && toolStats.succeeded === 0);
      try {
        for await (const chunk of this.aiService.getCompletionStream("", [], { tools, messages, signal: options.signal, traceId: trace.traceId })) {
          if (chunk.done) {
            toolCalls = chunk.tool_calls || null;
            addUsage(trace.usage, chunk.usage);
          } else if (chunk.content) {
            // 决策阶段内容实时透传（decision: true 标记）。模型可能在输出文本后
            // 又发起 tool_calls，因此前端把 decision 内容先渲染到"思考草稿区"；
            // 若随后出现 tool_call，前端丢弃草稿渲染过程卡片，不会泄露半截决策文本。
            streamedText += chunk.content;
            if (bufferContent) continue;
            emittedAnyContent = true;
            yield { type: "content", content: chunk.content, done: false, decision: true };
          }
        }
      } catch (err) {
        if (err.code === 'INCOMPLETE_STREAM') throw err;
        trace.finishReason = "error";
        trace.totalMs = Date.now() - totalStart;
        finalizeAgentRun(trace);
        // 客户端中断：直接终止生成器，不能再向已关闭的连接下发错误/收尾事件
        if (err.name === 'AbortError' || options.signal?.aborted) throw err;
        logEvent('warn', 'agent_round_decide_failed', { round: round + 1, error: err.message });
        for (const event of failureOrCloseEvents(trace, emittedAnyContent ? "x" : "", {
          message: `agent 决策失败: ${err.message}`,
          cause: err,
        })) {
          yield event;
        }
        return;
      }

      const maxToolCallsPerRound = config.agent?.maxToolCallsPerRound || 4;
      const requestedCalls = (toolCalls || []).filter((tc) => tc.function?.name);
      let validCalls = requestedCalls.slice(0, maxToolCallsPerRound);
      if (requestedCalls.length > validCalls.length) {
        logEvent('warn', 'agent_tool_call_limit_applied', { requested: requestedCalls.length, limit: maxToolCallsPerRound });
      }
      // 同轮去重：相同 name+args 只执行一次（模型偶发重复发起，白等一次检索）
      validCalls = dedupeToolCalls(validCalls, round + 1);

      // LLM 直接回答（无工具调用）→ 内容已在决策阶段实时透传，此处直接收尾。
      // 若前面轮次已检索过知识库，这段直答同样是"基于检索的最终回答"，需要校验。
      if (validCalls.length === 0) {
        const canReplace = bufferContent || !streamedText;
        const { answer: repairedAnswer, grounding, repair } = await maybeRepairAnswer(
          streamedText,
          { canReplace }
        );
        let finalAnswer = repairedAnswer || "";
        // 内容从未实时输出（缓冲模式 / 原回答为空）→ 在收尾处统一输出一次
        if (bufferContent || !streamedText) {
          if (!finalAnswer.trim()) finalAnswer = "抱歉，我没有理解您的问题。";
          emittedAnyContent = true;
          yield { type: "content", content: finalAnswer, done: false };
        }
        trace.totalMs = Date.now() - totalStart;
        const gate = recordAnswerGrounding(trace, grounding);
        if (repair) trace.selfRepair = repair;
        finalizeAgentRun(trace);
        if (grounding) yield { type: "grounding", grounding };
        if (gate) yield { type: "faithfulness_gate", gate, traceId: trace.traceId };
        yield { type: "trace", trace };
        yield { type: "content", content: "", done: true };
        logEvent('info', 'agent_done_direct_answer', { round: round + 1, totalMs: Date.now() - totalStart });
        return;
      }

      // ---- 无进展检测（执行前）：本轮工具调用与上轮完全相同 → 不再执行，直接强制收尾 ----
      // 放在执行前：为了"发现重复"而多跑一次可能耗时 15s 的检索是纯浪费。
      const signature = validCalls.map(toolCallSignature).join("|");
      if (signature === lastSignature) {
        repeatCount += 1;
        if (repeatCount >= 2) {
          logEvent('warn', 'agent_no_progress_forced_finish', { signature });
          trace.finishReason = "no_progress";
          messages = [
            ...messages,
            { role: "user", content: "你已多次调用相同工具。请基于已有信息直接给出最终回答，不要再调用任何工具。" },
          ];
          reachedLimit = true;
          break;
        }
      } else {
        lastSignature = signature;
        repeatCount = 1;
      }

      // 下发 tool_call 事件（前端展示）
      for (const tc of validCalls) {
        yield { type: "tool_call", tool_call: { name: tc.function.name, arguments: parseToolArgs(tc.function.arguments) } };
      }

      // 执行工具：parallelSafe 的并行（延迟取最大值），标记为不安全的串行（同轮内不并发），
      // 结果按原始调用顺序回填，保证事件/trace/回注消息顺序与模型发起顺序一致。
      const pendingCalls = validCalls.map((tc, index) => ({
        tc,
        index,
        args: parseToolArgs(tc.function.arguments),
      }));
      const parallelCalls = [];
      const serialCalls = [];
      for (const call of pendingCalls) {
        if (getToolMeta(call.tc.function.name).parallelSafe) parallelCalls.push(call);
        else serialCalls.push(call);
      }

      const executeCall = async ({ tc, index, args }) => {
        const start = Date.now();
        let r;
        try {
          r = await this.runTool(tc.function.name, args, {
            userId: options.userId,
            conversationId: options.conversationId,
            traceId: trace.traceId,
            signal: options.signal,
          });
        } catch (err) {
          if (err.name === "AbortError" || options.signal?.aborted) throw err;
          r = { ok: false, content: `工具执行失败: ${err.message}`, data: null };
        }
        return {
          index,
          tc,
          args,
          ok: r.ok,
          result: r.content,
          uiSummary: r.uiSummary,
          data: r.data,
          durationMs: Date.now() - start,
        };
      };

      const executed = new Array(pendingCalls.length);
      try {
        for (const r of await Promise.all(parallelCalls.map(executeCall))) {
          executed[r.index] = r;
        }
        for (const call of serialCalls) {
          executed[call.index] = await executeCall(call);
        }
      } catch (err) {
        // 工具执行被客户端中断：补做 trace 收尾，避免 agent 运行统计/trace 缺失
        if (err.name === 'AbortError' || options.signal?.aborted) {
          trace.finishReason = "error";
          trace.totalMs = Date.now() - totalStart;
          finalizeAgentRun(trace);
        }
        throw err;
      }
      const results = executed;

      // 工具已执行：无论后续是继续决策还是直接收尾，收尾原因都不再是"直接回答"
      trace.finishReason = "tool_assisted";
      for (const r of results) {
        toolStats.executed += 1;
        if (r.ok) toolStats.succeeded += 1;
        else toolStats.failedNames.add(r.tc.function.name);
        trace.toolCalls.push({
          name: r.tc.function.name,
          args: r.args,
          ok: r.ok,
          durationMs: r.durationMs,
        });
        recordSpan({
          name: `agent.tool ${r.tc.function.name}`,
          durationMs: r.durationMs,
          success: r.ok,
          attributes: {
            "agent.tool.name": r.tc.function.name,
            "agent.tool.ok": r.ok,
            "agent.tool.round": round + 1,
          },
          traceId: trace.traceId,
        });
        mergeSources(collectedSources, r.data?.sources);
        // 仅累积真实命中的检索结果：未命中的占位文案不参与溯源校验
        if (r.ok && r.tc.function.name === "search_knowledge_base" && r.data?.sources?.length) {
          groundingContext += `${r.result}\n`;
        }
      }

      // L1 大结果落盘后再下发 tool_result，让 UI 获得 artifactId/hasMore 等完整元数据。
      const spilledResults = await Promise.all(
        results.map(({ tc, result }, idx) =>
          spillToolResult(tc.function.name, result, {
            traceId: trace.traceId,
            userId: options.userId,
            conversationId: options.conversationId,
            round: round + 1,
            index: idx,
          })
        )
      );
      for (const s of spilledResults) {
        if (s.spilled) {
          trace.compaction.spilled += 1;
          trace.compaction.savedChars += Math.max(s.originalLength - s.content.length, 0);
        }
      }

      // 下发 tool_result 事件（前端展示，单工具独立耗时）
      for (const [index, { tc, result, uiSummary, data, durationMs }] of results.entries()) {
        const spilled = spilledResults[index];
        const artifactId = spilled.artifactId || data?.artifactId || null;
        const totalChars = spilled.spilled ? spilled.originalLength : (data?.totalChars ?? spilled.originalLength);
        const offset = Number.isFinite(Number(data?.offset)) ? Number(data.offset) : 0;
        const hasMore = spilled.spilled === true
          || data?.hasMore === true
          || spilled.originalLength > spilled.content.length;
        yield {
          type: "tool_result",
          tool_result: {
            name: tc.function.name,
            content: uiSummary || String(result || '').slice(0, 1000),
            uiSummary: uiSummary || null,
            status: "done",
            durationMs,
            artifactId,
            spilled: spilled.spilled === true,
            totalChars,
            offset,
            hasMore,
          },
        };
      }
      // 知识库检索命中 → 透传 sources（前端引用展示，与 RAG 路径一致）
      if (collectedSources.length > 0) {
        yield { type: "sources", sources: collectedSources };
      }
      toolSummary.push(validCalls.map((t) => t.function.name).join(","));

      // 工具结果回注（tool 角色消息，供下一轮决策/最终生成）
      messages = [
        ...messages,
        { role: "assistant", content: null, tool_calls: toAssistantToolCalls(validCalls) },
        ...results.map(({ tc }, idx) => ({
          role: "tool",
          tool_call_id: tc.id,
          content: spilledResults[idx].content,
        })),
      ];

      // L2 历史 tool result 替换：仅保留最近一轮完整结果，更早轮次替换为占位符
      const compaction = compactHistoricalToolResults(messages);
      if (compaction.compactedGroups > 0) {
        messages = compaction.messages;
        trace.compaction.compactedGroups += compaction.compactedGroups;
        trace.compaction.savedChars += compaction.savedChars;
      }

      // 达到最大轮次 → 强制收尾（最后生成不带 tools，杜绝继续调工具）
      if (round >= maxRounds - 1) {
        trace.finishReason = "round_limit";
        reachedLimit = true;
      }
    }

    // 收尾生成：不带 tools，强制 LLM 基于已回注的工具结果给出最终答案。
    // 工具已执行但收尾 LLM 失败时不能裸抛 500/裸 error——沿用决策期的降级机制
    const finalTools = reachedLimit ? [] : tools;
    // 流式路径下若工具全失败，回答通常只是道歉文案：缓冲到重写后再输出
    const bufferContent = bufferAll || (toolStats.executed > 0 && toolStats.succeeded === 0);
    let finalStreamed = false;
    let finalAnswer = "";
    try {
      for await (const chunk of this.aiService.getCompletionStream("", [], { messages, tools: finalTools, signal: options.signal, traceId: trace.traceId })) {
          if (chunk.done) {
          addUsage(trace.usage, chunk.usage);

          // 收尾质量判定 + 自省修复：仅对“未流式输出 / 非流式缓冲”的回答可替换
          const canReplace = bufferContent || !finalStreamed;
          const { answer: repairedAnswer, grounding, repair } = await maybeRepairAnswer(
            finalAnswer,
            { canReplace }
          );
          finalAnswer = repairedAnswer || "";
          if (bufferContent || !finalStreamed) {
            if (!finalAnswer.trim()) finalAnswer = "抱歉，我没有理解您的问题。";
            emittedAnyContent = true;
            yield { type: "content", content: finalAnswer, done: false };
          }

          // 与 RAG 链路同源的收尾校验：Agent 检索过知识库时，对最终回答逐句做
          // bigram 溯源（零模型调用），低溯源按全局门禁模式告警/拦截。
          const gate = recordAnswerGrounding(trace, grounding);
          if (repair) trace.selfRepair = repair;
          trace.totalMs = Date.now() - totalStart;

          logEvent('info', 'agent_done', { tools: toolSummary.join(";"), totalMs: trace.totalMs });
          finalizeAgentRun(trace);
          // 事件顺序与 RAG 收尾一致：usage → grounding → gate → trace → done
          if (chunk.usage) yield { type: "usage", usage: chunk.usage };
          if (grounding) yield { type: "grounding", grounding };
          if (gate) yield { type: "faithfulness_gate", gate, traceId: trace.traceId };
          yield { type: "trace", trace };
          yield { type: "content", content: "", done: true };
          return;
        }
        if (chunk.content) {
          finalAnswer += chunk.content;
          if (!bufferContent) {
            finalStreamed = true;
            emittedAnyContent = true;
            yield { type: "content", content: chunk.content, done: false };
          }
        }
      }
    } catch (err) {
      if (err.code === 'INCOMPLETE_STREAM') throw err;
      trace.finishReason = "error";
      trace.totalMs = Date.now() - totalStart;
      finalizeAgentRun(trace);
      if (err.name === 'AbortError' || options.signal?.aborted) throw err;
      logEvent('warn', 'agent_final_answer_failed', { error: err.message });
      for (const event of failureOrCloseEvents(trace, emittedAnyContent ? "x" : "", {
        message: `agent 收尾生成失败: ${err.message}`,
        cause: err,
      })) {
        yield event;
      }
    }
  }

  /**
   * 非流式调度：统一 drain chatStream()（单一实现，消除两套循环逻辑的 drift 风险）
   * AgentDecisionError 原样上抛，由控制器降级 RAG 链路
   */
  async chat(message, history = [], options = {}) {
    // 决策阶段内容带 decision 标记实时透传；若随后出现 tool_call，说明这段是
    // 被废弃的"思考草稿"（前端也会丢弃），不能计入最终 reply。
    // 状态机走 utils/decision-draft 的单一实现，避免与控制器/编排层各写一份。
    let draft = emptyDraft();
    const toolNames = [];
    let sources = [];
    let trace = null;
    let grounding = null;
    let gate = null;

    // 非流式入口缓冲最终回答：先跑质量判定/自省修复，再把可替换的结果交给调用方
    for await (const ev of this.chatStream(message, history, { ...options, bufferFinalAnswer: true })) {
      draft = applyEvent(draft, ev);
      if (ev.type === "tool_call") {
        if (ev.tool_call?.name) toolNames.push(ev.tool_call.name);
      } else if (ev.type === "sources") {
        sources = ev.sources || [];
      } else if (ev.type === "grounding") {
        grounding = ev.grounding || null;
      } else if (ev.type === "faithfulness_gate") {
        gate = ev.gate || null;
      } else if (ev.type === "trace") {
        trace = ev.trace || null;
      } else if (ev.type === "error") {
        throw ev.error; // AgentDecisionError（agentShouldFallback=true）→ 控制器降级 RAG
      }
    }
    // 直接回答路径：内容全部以 decision 标记透传，收尾时即为最终回答
    let { reply } = finalize(draft);
    // enforce 门禁拦截：与 RAG drain 路径一致，未通过校验的回答不返给调用方
    if (gate?.action === "block" && gate.refusalText) reply = gate.refusalText;

    return {
      reply: reply || "抱歉，我没有理解您的问题。",
      isMock: false,
      model: config.ai.model || config.DEFAULT_AI_MODEL,
      sources,
      trace,
      grounding,
      faithfulnessGate: gate,
      tool: {
        name: toolNames.join(";") || null,
        args: [],
        result: null,
      },
    };
  }
}

module.exports = { AgentService, AgentDecisionError, SYSTEM_PROMPT, buildDecisionMessages, buildMemorySummary, parseToolArgs, stableStringify, mergeSources };
