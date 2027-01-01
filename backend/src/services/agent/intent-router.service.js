"use strict";

const { AiService } = require("../llm/ai.service");
const { logEvent } = require("../observability/observability.service");
const config = require("../../config");

/**
 * IntentRouter — 意图识别与自动路由层（V2.0）
 *
 * 面试官反馈①：RAG 不应让用户手动开关，应加一层意图识别自动路由。
 * 本层对应架构图中的 "意图识别层 (NLU)" + "任务路由"，让用户无感知：
 *   用户只负责提问，系统自动决定走哪条链路。
 *
 * 路由设计：
 *   - chat   普通对话（闲聊、写作、翻译、通用知识）→ 纯 LLM，不触发检索
 *   - graph  可明确锚定的校园/课程词条或章节概念 → 图谱导航，未命中回退 Qdrant
 *   - rag    校园事实、原文、精确条款或多文档证据 → 强制 Qdrant 全文检索
 *   - agent  需要已注册只读工具协作的多轮问答 → 工具调度
 *
 * 关键原则：
 *   1. fastRoute 只保留高置信关键词规则，不做低置信正则硬路由。
 *   2. 校园/课程知识默认走 graph；原文、精确事实和未锚定问题走 rag。
 *   3. LLM 分类默认关闭；fastRoute 零成本路由常开，并覆盖四类路由。
 */

// 意图类型与路由表收敛到 route-registry（唯一事实来源），
// 此前这里与 jev-decision 的 ROUTE_TO_INTENT 是两份反向的字面量表，
// 任一侧改名都会静默产生 undefined 路由。
const {
  INTENT_TYPES,
  ROUTES,
  routeOfIntent,
} = require("./route-registry");

const ROUTE_MAP = Object.freeze(
  Object.fromEntries(
    Object.keys(INTENT_TYPES).map((key) => {
      const intent = INTENT_TYPES[key];
      return [intent, { route: routeOfIntent(intent), description: ROUTES[routeOfIntent(intent)].description }];
    })
  )
);

const KNOWLEDGE_PATTERNS = [
  /(知识库|文档库|资料库|根据.{0,8}(文档|资料|手册|指南|笔记|题库)|(?:查找|查询|检索|搜索).{0,8}(文档|资料|知识库)|(?:文档|资料|手册|指南|笔记|题库).{0,8}(?:怎么说|写了什么|有没有|在哪里|原文|来源))/,
  /(武理|武汉理工|学校|本校|校内|校园|校区|教务|食堂|宿舍|图书馆|奖学金|助学金|资助|社团|培养方案|培养计划|修读计划|转专业|选课|学分|绩点|期末考试|考试安排|缓考|补考|成绩复核|学籍|保研|推免|大创|学科竞赛|校招|校园招聘|毕业设计|论文答辩|校园卡|校园网|信息化服务|实验室安全|校园应急|心理健康|学术诚信|新生入学)/,
  /(计算机网络|计算机组成(?:原理)?|离散结构|面向对象编程|软件工程|数据结构|算法设计与分析|深度学习|机器学习|红黑树|前端.{0,6}面试题|codetop|python.{0,6}题库|rag系统|agent学习)/i,
];

// 只有明确要求正文证据时才强制 rag；普通校园/课程知识交给 graph 先导航。
const FULL_TEXT_PATTERN = /(原文|逐字|全文|完整.{0,6}(段落|目录|内容|文档)|第\s*\d+\s*页|第[一二三四五六七八九十百]+\s*页|页码|具体条款|表格|完整条款)/i;

/**
 * 问候/感谢/告别模式（唯一事实来源）
 * fastRoute 用于零误判 chat 路由；ConversationOrchestrator 在意图路由关闭时
 * 复用同一模式判断"纯寒暄"，避免两处正则漂移。
 */
const GREETING_PATTERN = /^(你好|您好|嗨|哈喽|hello|hi|hey|在吗|早上好|中午好|下午好|晚上好|晚安|谢谢|感谢|多谢|再见|拜拜|bye|goodbye|辛苦了|好的|好的吧)[!！.。~～]?$/i;

/**
 * 轻量级意图分类 prompt（LLM 兜底，默认关闭）
 * 只做分类，不做推理 — 快、省 token
 */
const CLASSIFICATION_PROMPT = `你是一个意图分类器。请分析用户的消息，返回 JSON 格式的分类结果。

可能的意图类型：
- graph_query: 能明确锚定到校园/课程词条、章节概念或别名的导航问题（如"进程与线程的区别"、"数据结构有哪些章节"）——先走图谱，未命中回退全文检索
- knowledge_query: 需要正文事实、原文、精确措辞、页码、表格、完整段落或多文档联合证据（如"图书馆几点关门"、"学生手册第20页原文"）——直接全文检索
- general_chat: 普通对话、写作、翻译、编程和通用知识（如"你好"、"今天天气怎么样"、"帮我写首诗"、"什么是闭包"）——不需要检索知识库
- complex_task: 明确需要已注册只读工具协作的多轮问答（如"查奖学金流程并结合我的偏好安排计划"）——仅因复杂或规划不足以选择

规则：
1. 只返回 JSON，不要其他内容
2. intent 字段必须取上述值之一
3. confidence 字段表示置信度（0-1）
4. 提取相关的参数到 params 字段

用户消息：{message}

返回格式：
{
  "intent": "意图类型",
  "confidence": 0.95,
  "params": {},
  "reason": "简短分类理由"
}`;

class IntentRouter {
  constructor(aiService = null) {
    this.aiService = aiService || new AiService();
  }

  /**
   * 快速路由：只做零误判的关键词匹配，不调用 LLM（~0ms）
   *
   * 设计原则：
   *   fastRoute 只保留高置信规则：问候、多步任务，以及明确命中
   *   校园/本地课程资料/文档检索词的知识问答。其余意图返回 null，默认走 chat。
   *
   * @param {string} message - 用户消息
   * @returns {{intent, confidence, params, route, tool, reason}|null}
   */
  fastRoute(message) {
    const lower = String(message || "").toLowerCase().trim();

    // 问候/感谢/告别 —— 零误判，走纯 LLM 聊天（不触发检索）
    if (GREETING_PATTERN.test(lower)) {
      return {
        intent: INTENT_TYPES.GENERAL_CHAT,
        confidence: 0.95,
        params: {},
        route: "chat",
        tool: null,
        reason: "关键词匹配：问候/感谢/告别",
      };
    }

    // 个人记忆召回 —— 交给 Agent 路由的 search_memory 工具按需拉取
    // （chat 路由还会全量注入记忆上下文，这里只是让"我的偏好/上次说过"类问题能进工具链路）
    if (/(我的(偏好|习惯|记忆|画像)|我喜欢什么|我之前(说过|提过|问过)|上次(说过|提到|聊到|问过)|之前(说过|提到|聊到)|还记得我|你记得我|记得我(说过|喜欢|是)|回忆一下(之前|上次|我们))/.test(lower)) {
      return {
        intent: INTENT_TYPES.COMPLEX_TASK,
        confidence: 0.8,
        params: {},
        route: "agent",
        tool: null,
        reason: "关键词匹配：个人记忆召回",
      };
    }

    // 明确的多步/复合任务 —— 动词明确，置信高，走工具调度
    if (/(规划|制定.*计划|学习计划|复习计划|安排.*计划|时间线|综合.*分析|全面.*分析|权衡|利弊|对比.*(方案|计划)|哪个更适合|帮我计划|分步|一步一步)/.test(lower)) {
      return {
        intent: INTENT_TYPES.COMPLEX_TASK,
        confidence: 0.75,
        params: {},
        route: "agent",
        tool: null,
        reason: "关键词匹配：多步/复合任务",
      };
    }

    if (FULL_TEXT_PATTERN.test(lower) && KNOWLEDGE_PATTERNS.some((pattern) => pattern.test(lower))) {
      return {
        intent: INTENT_TYPES.KNOWLEDGE_QUERY,
        confidence: 0.9,
        params: {},
        route: "rag",
        tool: null,
        reason: "关键词匹配：明确原文/精确正文证据",
      };
    }

    if (KNOWLEDGE_PATTERNS.some((pattern) => pattern.test(lower))) {
      return {
        intent: INTENT_TYPES.GRAPH_QUERY,
        confidence: 0.8,
        params: {},
        route: "graph",
        tool: null,
        reason: "关键词匹配：校园/课程知识，图谱优先导航",
      };
    }

    // 普通写作、翻译、编程、通用知识等不做硬路由，交给 chat 兜底。
    return null;
  }

  /**
   * LLM 分类兜底（默认由配置开关控制，INTENT_CLASSIFY_ENABLED=true 才启用）
   * 15s 超时 + 失败/无法解析 JSON → 兜底路由
   */
  async classify(message) {
    try {
      const prompt = CLASSIFICATION_PROMPT.replace("{message}", String(message || ""));
      // 超时走 config（此前 15000 在同一函数里硬编码了三处，改配置会漂移）
      const timeoutMs = config.rag?.intentClassifyTimeoutMs || 15000;
      let timer;
      const classifyPromise = this.aiService.getCompletion(prompt, [], { timeout: timeoutMs, retries: 0 });
      // 超时胜出后 classifyPromise 不再被 race 观察，须吞掉迟到的 rejection 防击穿进程
      classifyPromise.catch(() => {});
      const response = await Promise.race([
        classifyPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ content: "", _timeout: true }), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (response._timeout) {
        logEvent("warn", "intent_classify_timeout", { timeoutMs });
        return this._fallbackRoute(message);
      }

      const content = String(response.content || "").trim();
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        logEvent("warn", "intent_classify_invalid_json", { content });
        return this._fallbackRoute(message);
      }

      const result = JSON.parse(jsonMatch[0]);
      const intent = ROUTE_MAP[result.intent]
        ? result.intent
        : INTENT_TYPES.GENERAL_CHAT;
      const routeInfo = ROUTE_MAP[intent];

      return {
        intent,
        confidence: result.confidence || 0.5,
        params: result.params || {},
        reason: result.reason || "",
        route: routeInfo.route,
        tool: null,
      };
    } catch (err) {
      logEvent("error", "intent_classify_failed", { error: err.message });
      return this._fallbackRoute(message);
    }
  }

  /**
   * 完整路由：先零成本 fastRoute，未命中且启用 LLM 分类时再调 LLM，否则兜底
   * @param {string} message - 用户消息
   * @returns {Promise<{intent, confidence, params, route, tool, reason}>}
   */
  async route(message) {
    const quickRoute = this.fastRoute(message);
    if (quickRoute) {
      logEvent("info", "intent_route", { via: "fast", intent: quickRoute.intent, route: quickRoute.route });
      return quickRoute;
    }

    // 未命中高置信规则时默认走普通聊天，避免所有问题都触发知识库检索。
    const fallback = this._fallbackRoute(message);

    // 需要 LLM 分类且配置允许时才调用（默认关闭，避免每条消息多一次 LLM 调用）
    try {
      const config = require("../../config");
      if (config.rag?.intentClassifyEnabled) {
        const classified = await this.classify(message);
        logEvent("info", "intent_route", { via: "llm", intent: classified.intent, route: classified.route });
        return classified;
      }
    } catch (err) {
      logEvent("warn", "intent_config_read_failed", { error: err.message });
    }

    logEvent("info", "intent_route", { via: "fallback", intent: fallback.intent, route: fallback.route });
    return fallback;
  }

  /**
   * 兜底路由：默认普通对话（chat）
   */
  _fallbackRoute(_message) {
    return {
      intent: INTENT_TYPES.GENERAL_CHAT,
      confidence: 0.3,
      params: {},
      route: "chat",
      tool: null,
      reason: "兜底：未命中知识库或工具规则，走普通对话",
    };
  }
}

module.exports = { IntentRouter, INTENT_TYPES, GREETING_PATTERN };
