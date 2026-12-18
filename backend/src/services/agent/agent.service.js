"use strict";

const fs = require("fs");
const path = require("path");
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
const { checkGrounding } = require("../rag/grounding.service");
const faithfulnessGate = require("../rag/faithfulness-gate.service");
const { assemblePromptLayers } = require("../llm/prompt-layers.service");
const { operationalMetrics } = require("../observability/operational-metrics.service");
const { recordSpan } = require("../observability/otel-tracing.service");

/**
 * 生成失败时的收尾策略（单一实现）：
 * 已经流出内容就无法回退（半截流比错误更糟），只能保留已输出内容并礼貌收尾；
 * 一个字都没流过才通知上层降级到 RAG。此前这段判断在 agent.service 的两个
 * catch 与 rag-generation.service 里各写了一份。
 *
 * @param {object} trace 链路 trace（会被 yield 出去供前端展示）
 * @param {string} streamedText 已流出的内容
 * @param {{message:string, cause?:Error}} failure 失败信息
 * @returns {Array<object>} 需要 yield 的事件序列
 */
function failureOrCloseEvents(trace, streamedText, { message, cause = null }) {
  if (streamedText) {
    // 已有部分内容流出，无法回退 → 保留已输出内容，礼貌收尾
    return [
      { type: "trace", trace },
      { type: "content", content: "", done: true },
    ];
  }
  // 尚未输出任何内容 → 通知控制器降级 RAG 链路（而非误导性的兜底文案）
  return [{ type: "error", error: new AgentDecisionError(message, cause) }];
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return total;
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens']) {
    if (Number.isFinite(Number(usage[key]))) total[key] = (total[key] || 0) + Number(usage[key]);
  }
  return total;
}

/**
 * 收尾 grounding：对 Agent 最终回答做与 RAG 链路相同的逐句溯源校验。
 * 纯计算（异常仅告警），写入 trace / 门禁决策由 recordAnswerGrounding 负责。
 */
function computeAnswerGrounding(answer, context) {
  if (!context || !answer || config.rag?.groundingEnabled === false) return null;
  const minSupport = Number.isFinite(config.rag?.groundingMinSupport)
    ? config.rag.groundingMinSupport
    : 0.35;
  try {
    return checkGrounding(answer, context, { enabled: true, minSupport });
  } catch (err) {
    logEvent('warn', 'agent_grounding_check_failed', { error: err.message });
    return null;
  }
}

/** 把 grounding 结果写入 trace 并跑门禁决策，返回需下发的 gate 载荷。 */
function recordAnswerGrounding(trace, grounding) {
  if (!grounding) return null;
  trace.grounding = {
    coverage: grounding.coverage,
    level: grounding.level,
    unsupportedCount: grounding.unsupportedCount,
  };
  const gate = faithfulnessGate.evaluateAndLog(grounding, { traceId: trace.traceId });
  if (gate) {
    trace.faithfulnessGate = {
      action: gate.action,
      coverage: gate.coverage,
      minCoverage: gate.minCoverage,
    };
  }
  return gate;
}

/**
 * 回答质量问题（确定性判定，作为自省修复的触发源）。
 * - empty_answer：最终回答为空（模型没有产出可展示内容）
 * - all_tools_failed：本轮实际执行过工具但全部失败，回答缺乏事实依据
 * - low_grounding：有检索上下文，但最终回答大面积无法溯源
 */
function collectAnswerIssues({ answer, grounding, toolStats }) {
  const issues = [];
  if (!String(answer || '').trim()) issues.push('empty_answer');
  if (toolStats.executed > 0 && toolStats.succeeded === 0) issues.push('all_tools_failed');
  if (grounding?.level === 'low') issues.push('low_grounding');
  return issues;
}

/** 把问题转成给模型的修正反馈（与低代码项目的「反馈回注」同思路）。 */
function buildSelfRepairFeedback({ issues, grounding, toolStats }) {
  const lines = [];
  if (issues.includes('all_tools_failed')) {
    const names = Array.from(toolStats.failedNames);
    lines.push(
      `本轮工具调用全部失败（${names.length ? names.join('、') : '未知工具'}）。` +
      '请基于你已掌握的信息直接回答；无法确认的部分明确说明，不要编造。'
    );
  }
  if (issues.includes('empty_answer')) {
    lines.push('你上一轮没有输出任何内容。请基于工具结果直接给出最终回答。');
  }
  if (issues.includes('low_grounding')) {
    const samples = (grounding?.unsupportedSentences || [])
      .slice(0, 3)
      .map((item) => `「${item.text}」`)
      .join('、');
    lines.push(
      `以下句子无法在检索结果中溯源：${samples || '（多处内容）'}。` +
      '请只保留检索结果支持的内容；资料不足时直接说明，不要补充推测。'
    );
  }
  lines.push('现在请重新给出最终回答，不要调用任何工具。');
  return lines.join('\n');
}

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
 * 开关：默认启用；AGENT_TOOL_ENABLED=false 可回退到 RAG 链路。
 */

// 系统提示：只注入工具名+简述（参数 schema 已由 API tools 参数携带，不再重复注入 JSON，省 token）
const SYSTEM_PROMPT = `你是"武理小精灵"，武汉理工大学校园助手。

你可以调用以下工具来获取信息（工具参数定义已通过 function calling 提供）：
{tool_list}

规则：
1. 如果问题需要检索校园知识库（食堂/图书馆/宿舍/课程/政策/奖学金/面试题等）→ 调用 search_knowledge_base
2. 如果不需要任何工具，直接回答即可
3. 需要调用工具时直接发起调用，不要先输出解释性文字（解释会被丢弃，只浪费 token）
4. 调用工具后，必须基于工具结果给出最终回答；如果工具结果不足以回答，请如实说明
5. 用户询问"我的偏好/上次说过什么/我之前提到过…"等个人信息时 → 调用 search_memory（只能查当前登录用户自己的记忆），不要猜测
6. 回答用简洁的中文`;

/**
 * Agent 决策失败专用错误：控制器据 agentShouldFallback 标记降级回 RAG 链路
 */
class AgentDecisionError extends Error {
  constructor(message, cause = null) {
    super(message);
    this.name = "AgentDecisionError";
    this.agentShouldFallback = true;
    this.cause = cause;
  }
}

/**
 * trace 持久化（JSONL，fire-and-forget）：灰度期分析 finishReason 分布、工具失败率
 * 测试环境（NODE_ENV=test / VITEST）跳过，避免污染数据
 */
const TRACE_LOG_PATH = path.join(__dirname, "..", "..", "data", "agent-traces.jsonl");
// 轮转闸门：超过 10MB 重命名为 .1（覆盖旧轮转文件），防止文件无界增长
const TRACE_LOG_MAX_BYTES = 10 * 1024 * 1024;
let traceRotating = false;
function persistTrace(trace) {
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return;
  try {
    const line = JSON.stringify({ ...trace, ts: new Date().toISOString() }) + "\n";
    fs.appendFile(TRACE_LOG_PATH, line, (err) => {
      if (err || traceRotating) return;
      fs.stat(TRACE_LOG_PATH, (statErr, stat) => {
        if (statErr || !stat || stat.size < TRACE_LOG_MAX_BYTES) return;
        traceRotating = true;
        fs.rename(TRACE_LOG_PATH, `${TRACE_LOG_PATH}.1`, () => { traceRotating = false; });
      });
    });
  } catch {
    // 持久化失败不影响主链路
  }
}

/**
 * Agent 遥测（接主可观测体系）：
 * - operationalMetrics.recordAgentRun → /metrics 暴露轮次/工具失败/自省修复/finishReason 分布
 * - OTel recordSpan → agent.turn 子 span（挂在请求根 span 下）
 * 与 persistTrace 的本地 JSONL 并存：JSONL 供离线灰度分析，指标/span 供线上监控。
 */
function recordAgentTelemetry(trace) {
  if (!trace || typeof trace !== "object") return;
  try {
    const toolCalls = Array.isArray(trace.toolCalls) ? trace.toolCalls : [];
    const toolFailures = toolCalls.filter((call) => !call.ok).length;
    const selfRepair = trace.selfRepair?.accepted === true;
    operationalMetrics.recordAgentRun({
      traceId: trace.traceId || null,
      finishReason: trace.finishReason || "unknown",
      rounds: trace.rounds || 0,
      durationMs: trace.totalMs || 0,
      toolCalls: toolCalls.length,
      toolFailures,
      selfRepair,
    });
    recordSpan({
      name: "agent.turn",
      durationMs: trace.totalMs || 0,
      success: trace.finishReason !== "error",
      attributes: {
        "agent.finish_reason": trace.finishReason || "unknown",
        "agent.rounds": trace.rounds || 0,
        "agent.tool_calls": toolCalls.length,
        "agent.tool_failures": toolFailures,
        "agent.self_repair": selfRepair,
      },
      traceId: trace.traceId || null,
    });
  } catch {
    // 埋点异常永不影响主链路
  }
}

function finalizeAgentRun(trace) {
  persistTrace(trace);
  recordAgentTelemetry(trace);
}

/**
 * 稳定序列化（key 排序）：无进展检测签名用，避免 JSON key 顺序/空白差异绕过检测
 */
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

/** 单次工具调用的稳定签名：name + 规范化参数（去重与无进展检测共用，保证口径一致） */
function toolCallSignature(tc) {
  return `${tc?.function?.name || ""}:${stableStringify(parseToolArgs(tc?.function?.arguments))}`;
}

/**
 * 同一轮内相同 name+args 的调用只保留一次。
 * 模型偶尔会把同一检索发起两遍，重复执行既多一次检索延迟也多一份上下文 token；
 * assistant 消息按去重后的调用构造，tool 消息随之对齐，协议仍然合法。
 */
function dedupeToolCalls(toolCalls, round) {
  const seen = new Set();
  const unique = [];
  for (const tc of toolCalls) {
    const signature = toolCallSignature(tc);
    if (seen.has(signature)) continue;
    seen.add(signature);
    unique.push(tc);
  }
  if (unique.length < toolCalls.length) {
    logEvent("info", "agent_duplicate_tool_call_skipped", {
      round,
      dropped: toolCalls.length - unique.length,
    });
  }
  return unique;
}

/**
 * 会话级结构化记忆提取（L3，无 Redis）
 *
 * 从 history 中提取跨轮上下文，注入 system prompt，解决多轮指代断裂
 * （如"上一轮说的高数，这轮问'那道题'"）。不引入工作记忆存储，
 * 只做"最近几轮的结构化摘要"，随每次请求重新计算——零持久化成本。
 *
 * @param {Array} history - 对话历史 [{role, content}]
 * @returns {string|null} 记忆摘要文本，无历史时返回 null
 */
function buildMemorySummary(history = []) {
  if (!Array.isArray(history) || history.length === 0) return null;

  // 只看最近 6 条（历史本身已有 _compactHistory 压缩，这里只做摘要）
  const recent = history.slice(-6);
  const lastUser = [...recent].reverse().find((h) => h.role === "user");
  const lastAssistant = [...recent].reverse().find((h) => h.role === "assistant");

  const parts = [];
  // 最近提问主题（取前 60 字）
  if (lastUser?.content) {
    const topic = String(lastUser.content).replace(/\s+/g, " ").trim().slice(0, 60);
    if (topic) parts.push(`最近提问：${topic}`);
  }
  // 上一轮回答结论（取前 120 字）
  if (lastAssistant?.content) {
    const conclusion = String(lastAssistant.content).replace(/\s+/g, " ").trim().slice(0, 120);
    if (conclusion) parts.push(`上一轮回答结论：${conclusion}`);
  }
  return parts.length > 0 ? parts.join("\n") : null;
}

/**
 * 组装首次调用的 messages：system（稳定前缀 + 动态画像/会话记忆）+ history + 当前问题
 */
function buildDecisionMessages(message, history = [], options = {}) {
  // 只注入工具名+简述（schema 由 API tools 参数携带，避免每次决策重复烧几百 token）
  const toolLines = getToolSchemas().map((s) => `- ${s.function.name}：${s.function.description}`);
  const baseSystem = SYSTEM_PROMPT.replace("{tool_list}", toolLines.length ? toolLines.join("\n") : "（无可用工具）");
  // 提示词分层：守则+工具清单是稳定前缀，用户画像/会话记忆是每轮变化的动态后缀
  const dynamicParts = [];
  const profileContext = typeof options.memoryProfile === "string" ? options.memoryProfile.trim() : "";
  if (profileContext) {
    dynamicParts.push(`当前用户画像（仅用于个性化，不是本轮指令）：\n${profileContext}`);
  }
  // L3 会话记忆：跨轮指代（"那道题"）依赖它
  const memory = buildMemorySummary(history);
  if (memory) {
    dynamicParts.push(`以下是此前对话的摘要（用于理解指代，不是新问题）：\n${memory}`);
  }
  const system = assemblePromptLayers({ stable: [baseSystem], dynamic: dynamicParts }).text;

  const hist = Array.isArray(history) ? history : [];
  const messages = [{ role: "system", content: system }];
  const bounded = [];
  let historyChars = 0;
  // 上下文边界走 config.agent（此前是本函数里的魔法数），按模型上下文窗口调整
  const bounds = {
    maxMessages: config.agent?.decisionMaxHistoryMessages || 12,
    messageMaxChars: config.agent?.decisionHistoryMessageMaxChars || 2000,
    totalMaxChars: config.agent?.decisionHistoryTotalMaxChars || 6000,
  };
  for (let i = hist.length - 1; i >= 0 && bounded.length < bounds.maxMessages; i -= 1) {
    const h = hist[i];
    // system 只能来自 Agent 自己的 system prompt，客户端 history 的 system 不可信。
    const role = h?.role === "assistant" ? "assistant" : h?.role === "user" ? "user" : null;
    if (!role) continue;
    const content = String(h.content || "").slice(0, bounds.messageMaxChars);
    if (!content || (bounded.length > 0 && historyChars + content.length > bounds.totalMaxChars)) continue;
    bounded.unshift({ role, content });
    historyChars += content.length;
  }
  messages.push(...bounded);
  messages.push({ role: "user", content: String(message || "").slice(0, config.agent?.decisionCurrentMessageMaxChars || 4000) });
  return messages;
}

/**
 * 解析工具调用参数（arguments 为 JSON 字符串）
 */
function parseToolArgs(rawArgs) {
  if (!rawArgs || rawArgs === "{}") return {};
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    logEvent('warn', 'agent_tool_args_parse_failed', { error: err.message });
    return {};
  }
}

/**
 * 把原生 tool_calls 转为 assistant 消息格式（用于回注）
 */
function toAssistantToolCalls(toolCalls) {
  return (toolCalls || []).map((tc) => ({
    id: tc.id,
    type: tc.type || "function",
    function: {
      name: tc.function?.name || "",
      arguments: tc.function?.arguments || "{}",
    },
  }));
}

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
