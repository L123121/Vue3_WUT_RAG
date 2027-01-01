'use strict';

/**
 * JEV 结构化决策协议层（纯函数 + 常量 + 错误类型）。
 *
 * 从 jev-decision.service.js 拆出：协议编解码与入参校验不依赖网络/配置实例，
 * 独立模块便于单测直接覆盖；jev-decision.service.js 重导出全部符号保持兼容。
 */

const crypto = require('crypto');
const { isAllowedRoute, ALLOWED_ROUTES, ROUTE_NAMES } = require('./route-registry');

const ROUTE_DEFINITIONS = Object.freeze({
  chat: '普通对话、写作、翻译或不需要校园资料的通用问题',
  graph: '校园/课程概念导航，包括词条、章节、别名，以及概念之间的区别、联系、依赖、分类或关系；未命中自动回退全文检索',
  rag: '需要正文事实、原文引用、精确措辞、页码、表格、完整段落，或需要多个文档联合证据的问题；直接全文检索，不允许被图谱结果短路',
  agent: '仅用于需要已注册只读工具补充信息的多轮问答，例如知识库检索或个人记忆召回；问题复杂、涉及多个知识点或需要规划，本身不构成选择理由',
});

// 路由问题指令：单选，要求只判断不解释（与旧 System One choice 协议一致）
const ROUTE_INSTRUCTIONS = '选择最适合处理这条用户消息的单一业务链路。校园/课程的概念、章节、别名及概念关系导航选择 graph；需要正文事实、原文、精确措辞、页码、表格、完整段落或多文档联合证据选择 rag；普通对话、写作、翻译或通用知识选择 chat；只有明确需要已注册只读工具协作才选择 agent，复杂或规划本身不代表需要 agent。graph 未命中会回退 rag。只根据输入状态判断，不要生成解释。';

// 官方推荐端点；System One 兼容格式为同域 /v1/systemone（请求体一致）
const DEFAULT_ENDPOINT = 'https://tokenrhythm.studio/v1/decision';
const DEFAULT_MODEL = 'NeoHorse-Jev-4B';

// 只解析文档化的两类问题：noul（0~1 成立概率）与 choice（单选）
const SUPPORTED_QUESTION_TYPES = Object.freeze(['noul', 'choice']);
const QUESTION_ID_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;
const QUESTION_KEYS = Object.freeze(['type', 'instructions', 'criteria']);

// noul 答案字段名：实测 /v1/decision 返回 { type:'noul', noul:0.97, probabilities:{true,false} }，
// 同时兼容 probability / prob / p 等常见命名（历史 System One 实现）
const PROBABILITY_KEYS = Object.freeze(['noul', 'probability', 'prob', 'p', 'score', 'value', 'likelihood', 'confidence']);

const RETRYABLE_STATUS_CODES = new Set([429, 529]);
const MODEL_ACCESS_DENIED_CODE = 'MODEL_ACCESS_DENIED';

class JevDecisionError extends Error {
  constructor(message, code = 'JEV_DECISION_FAILED', details = {}) {
    super(message);
    this.name = 'JevDecisionError';
    this.code = code;
    Object.assign(this, details);
  }
}

function clamp(value, min, max, fallback = min) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(number, min), max);
}

function normalizeMode(value, enabled = false) {
  const mode = String(value || '').trim().toLowerCase();
  if (['off', 'shadow', 'canary', 'enforce'].includes(mode)) return mode;
  return enabled ? 'shadow' : 'off';
}

function stableBucket(value) {
  const digest = crypto.createHash('sha256').update(String(value || 'anonymous')).digest();
  return digest.readUInt16BE(0) % 10000 / 100;
}

function truncate(value, maxLength) {
  const text = String(value ?? '');
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function toProbability(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return clamp(number, 0, 1, 0);
}

function safeHost(endpoint) {
  try {
    return new URL(endpoint).host;
  } catch {
    return '';
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeHistory(history, options = {}) {
  if (!Array.isArray(history)) return [];
  const maxItems = clamp(options.maxItems, 0, 20, 4);
  const maxChars = clamp(options.maxChars, 100, 4000, 1200);
  return history
    .slice(-maxItems)
    .map((item) => ({
      role: ['user', 'assistant', 'system'].includes(item?.role) ? item.role : 'user',
      content: truncate(item?.content, maxChars),
    }))
    .filter((item) => item.content.trim());
}

/**
 * 路由问题：单选（choice）+ criteria 描述三条链路。
 *
 * 实测（2026-10-27，NeoHorse-Jev-4B）单选显著优于"每路由一个 noul 取 argmax"：
 * 单选 6/6 命中且分布分明（chat 0.99 / rag 0.63~0.98 / agent 0.54），
 * 三问 noul 会把"推免保研需要什么材料"判成 chat 0.97。
 * 三问 noul 仍保留为解析兼容路径，供其它部署按 noul 提问时使用。
 */
function buildRouteQuestions() {
  return {
    route: {
      type: 'choice',
      instructions: ROUTE_INSTRUCTIONS,
      criteria: { ...ROUTE_DEFINITIONS },
    },
  };
}

/** 归一化 state：字符串按长度截断拒绝，结构化 JSON 按序列化长度校验 */
function normalizeState(state, maxChars = 8000) {
  if (state === null || state === undefined) {
    throw new JevDecisionError('state 不能为空', 'JEV_INVALID_REQUEST', { httpStatus: 400 });
  }
  if (typeof state === 'string') {
    const text = state.trim();
    if (!text) throw new JevDecisionError('state 不能为空字符串', 'JEV_INVALID_REQUEST', { httpStatus: 400 });
    if (text.length > maxChars) {
      throw new JevDecisionError(`state 超过长度上限（${maxChars} 字符）`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
    }
    return text;
  }
  if (isPlainObject(state)) {
    let serialized;
    try {
      serialized = JSON.stringify(state);
    } catch {
      throw new JevDecisionError('state 不是可序列化的 JSON 对象', 'JEV_INVALID_REQUEST', { httpStatus: 400 });
    }
    if (serialized.length > maxChars) {
      throw new JevDecisionError(`state 超过长度上限（${maxChars} 字符）`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
    }
    return state;
  }
  throw new JevDecisionError('state 必须是字符串或 JSON 对象', 'JEV_INVALID_REQUEST', { httpStatus: 400 });
}

/** 校验并瘦身 questions：id 可自定义，但只放行文档化字段，避免上游因未知字段报错 */
function normalizeQuestions(questions, options = {}) {
  const maxQuestions = clamp(options.maxQuestions, 1, 20, 8);
  const maxInstructionsChars = clamp(options.maxInstructionsChars, 20, 5000, 2000);

  if (!isPlainObject(questions)) {
    throw new JevDecisionError('questions 必须是对象（键为问题 ID）', 'JEV_INVALID_REQUEST', { httpStatus: 400 });
  }
  const ids = Object.keys(questions);
  if (ids.length === 0) {
    throw new JevDecisionError('questions 至少需要一个问题', 'JEV_INVALID_REQUEST', { httpStatus: 400 });
  }
  if (ids.length > maxQuestions) {
    throw new JevDecisionError(`questions 最多 ${maxQuestions} 个问题`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
  }

  const result = {};
  for (const id of ids) {
    if (!QUESTION_ID_PATTERN.test(id)) {
      throw new JevDecisionError(
        `问题 ID「${truncate(id, 40)}」不合法（限字母、数字、下划线、点、连字符，1-40 字符）`,
        'JEV_INVALID_REQUEST',
        { httpStatus: 400 },
      );
    }
    const question = questions[id];
    if (!isPlainObject(question)) {
      throw new JevDecisionError(`问题「${id}」必须是对象`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
    }
    const unknownKey = Object.keys(question).find((key) => !QUESTION_KEYS.includes(key));
    if (unknownKey) {
      throw new JevDecisionError(`问题「${id}」包含未知字段「${unknownKey}」`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
    }
    const type = String(question.type || '').trim().toLowerCase();
    if (!SUPPORTED_QUESTION_TYPES.includes(type)) {
      throw new JevDecisionError(
        `问题「${id}」的 type 必须是 ${SUPPORTED_QUESTION_TYPES.join(' / ')}`,
        'JEV_INVALID_REQUEST',
        { httpStatus: 400 },
      );
    }
    const instructions = typeof question.instructions === 'string' ? question.instructions.trim() : '';
    if (!instructions) {
      throw new JevDecisionError(`问题「${id}」缺少 instructions`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
    }
    if (instructions.length > maxInstructionsChars) {
      throw new JevDecisionError(
        `问题「${id}」的 instructions 超过 ${maxInstructionsChars} 字符`,
        'JEV_INVALID_REQUEST',
        { httpStatus: 400 },
      );
    }

    // choice 题的候选项说明（可选）：键为选项名，值为口径描述
    let criteria;
    if (question.criteria !== undefined) {
      if (!isPlainObject(question.criteria)) {
        throw new JevDecisionError(`问题「${id}」的 criteria 必须是对象`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
      }
      const entries = Object.entries(question.criteria);
      if (entries.length === 0 || entries.length > 20) {
        throw new JevDecisionError(`问题「${id}」的 criteria 需为 1-20 个选项`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
      }
      criteria = {};
      for (const [key, value] of entries) {
        if (!QUESTION_ID_PATTERN.test(key)) {
          throw new JevDecisionError(`问题「${id}」的 criteria 键「${truncate(key, 40)}」不合法`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
        }
        const text = typeof value === 'string' ? value.trim() : '';
        if (!text) {
          throw new JevDecisionError(`问题「${id}」的 criteria「${key}」必须是非空字符串`, 'JEV_INVALID_REQUEST', { httpStatus: 400 });
        }
        criteria[key] = truncate(text, 200);
      }
    }

    result[id] = { type, instructions, ...(criteria ? { criteria } : {}) };
  }
  return result;
}

/** 文档口径：/v1/decision 优先 input_tokens，缺失时回退 expanded_tokens，两者不相加 */
function normalizeUsage(usage) {
  if (!isPlainObject(usage)) {
    return { inputTokens: null, outputTokens: null, totalTokens: null, source: 'unknown', raw: null };
  }
  const packagedInput = toInteger(usage.input_tokens ?? usage.prompt_tokens);
  const expandedInput = toInteger(usage.input_details?.expanded_tokens);
  const outputTokens = toInteger(usage.output_tokens ?? usage.completion_tokens);

  let inputTokens = null;
  let source = 'unknown';
  if (packagedInput !== null) {
    inputTokens = packagedInput;
    source = 'input_tokens';
  } else if (expandedInput !== null) {
    inputTokens = expandedInput;
    source = 'expanded_tokens';
  }

  const declaredTotal = toInteger(usage.total_tokens);
  const totalTokens = declaredTotal !== null
    ? declaredTotal
    : (inputTokens !== null || outputTokens !== null ? (inputTokens || 0) + (outputTokens || 0) : null);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    source,
    raw: {
      input_tokens: packagedInput,
      expanded_tokens: expandedInput,
      output_tokens: outputTokens,
    },
  };
}

function toInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
}

/**
 * 用量字段位置因端点而异：
 *   /v1/decision  → 顶层 input_tokens + input_details（无 usage 包裹）
 *   /v1/systemone → usage.input_tokens / usage.output_tokens
 * 两边都兼容；两边都没有时返回 unknown，不臆造 0。
 */
function extractUsage(payload) {
  if (isPlainObject(payload?.usage) && Object.keys(payload.usage).length > 0) {
    return normalizeUsage(payload.usage);
  }
  return normalizeUsage(payload);
}

function toSeconds(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function pickProbability(answer) {
  if (typeof answer === 'number') return toProbability(answer);
  if (!isPlainObject(answer)) return null;
  for (const key of PROBABILITY_KEYS) {
    const value = toProbability(answer[key]);
    if (value !== null) return value;
  }
  // noul 是二值题：只有 noul 字段缺失时才回退到 probabilities.true
  const trueProbability = toProbability(answer.probabilities?.true);
  if (trueProbability !== null) return trueProbability;
  return null;
}

function toProbabilityMap(input) {
  if (!isPlainObject(input)) return {};
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    const probability = toProbability(value);
    if (probability !== null) result[String(key).slice(0, 40)] = probability;
  }
  return result;
}

function parseAnswer(answer, type, id) {
  if (answer === null || answer === undefined) {
    throw new JevDecisionError(`Jev 响应缺少问题「${id}」的答案`, 'JEV_INVALID_RESPONSE', { httpStatus: 502 });
  }
  if (type === 'choice') {
    const choice = typeof answer === 'string' ? answer : answer?.choice;
    if (!choice || typeof choice !== 'string') {
      throw new JevDecisionError(`Jev 响应的问题「${id}」缺少 choice`, 'JEV_INVALID_RESPONSE', { httpStatus: 502 });
    }
    return {
      type,
      choice: truncate(choice.trim(), 80),
      confidence: toProbability(answer?.confidence),
      probabilities: toProbabilityMap(answer?.probabilities),
    };
  }
  const probability = pickProbability(answer);
  if (probability === null) {
    throw new JevDecisionError(`Jev 响应的问题「${id}」缺少可解析的概率值`, 'JEV_INVALID_RESPONSE', { httpStatus: 502 });
  }
  return { type, probability };
}

/** 按请求里的问题 ID 逐个读取答案；缺答案视为协议错误，不静默补默认值 */
function normalizeAnswers(answers, questions) {
  if (!isPlainObject(answers)) {
    throw new JevDecisionError('Jev 响应缺少 answers', 'JEV_INVALID_RESPONSE', { httpStatus: 502 });
  }
  const result = {};
  const missing = [];
  for (const [id, question] of Object.entries(questions)) {
    if (!(id in answers)) {
      missing.push(id);
      continue;
    }
    result[id] = parseAnswer(answers[id], question.type, id);
  }
  if (missing.length > 0) {
    throw new JevDecisionError(`Jev 响应缺少问题答案：${missing.join(', ')}`, 'JEV_INVALID_RESPONSE', {
      httpStatus: 502,
      missing,
    });
  }
  return result;
}

/**
 * 从 answers 解析路由（两种返回形态都认）：
 *   主路径：answers.route = { choice, probabilities, confidence }（单选协议）
 *   兼容路径：按路由拆成多个 noul 问题（answers.chat / graph / rag / agent），按概率取最大
 */
function normalizeRouteAnswer(payload) {
  const answers = payload?.answers;
  if (!isPlainObject(answers)) {
    throw new JevDecisionError('Jev 响应缺少 answers', 'JEV_INVALID_RESPONSE', { httpStatus: 502 });
  }

  const routeAnswer = answers.route;
  if (isPlainObject(routeAnswer) && typeof routeAnswer.choice === 'string' && routeAnswer.choice.trim()) {
    const route = routeAnswer.choice.trim().toLowerCase();
    if (!isAllowedRoute(route)) {
      throw new JevDecisionError(`Jev 返回了不允许的路由：${route}`, 'JEV_INVALID_ROUTE', { httpStatus: 502 });
    }
    const probabilities = {};
    for (const name of ROUTE_NAMES) {
      const probability = toProbability(routeAnswer.probabilities?.[name]);
      if (probability !== null) probabilities[name] = probability;
    }
    const confidence = toProbability(routeAnswer.confidence)
      ?? probabilities[route]
      ?? maxProbability(probabilities);
    return { route, probabilities, confidence };
  }

  const probabilities = {};
  for (const route of ROUTE_NAMES) {
    const probability = pickProbability(answers[route]);
    if (probability !== null) probabilities[route] = probability;
  }
  if (Object.keys(probabilities).length === 0) {
    throw new JevDecisionError('Jev 响应既没有 answers.route，也没有各路由的概率答案', 'JEV_INVALID_RESPONSE', {
      httpStatus: 502,
      answerKeys: Object.keys(answers).slice(0, 10),
    });
  }
  const [route, confidence] = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0];
  return { route, probabilities, confidence };
}

function maxProbability(probabilities) {
  return Object.values(probabilities).reduce((max, value) => Math.max(max, value), 0);
}

module.exports = {
  ALLOWED_ROUTES,
  DEFAULT_ENDPOINT,
  DEFAULT_MODEL,
  JevDecisionError,
  MODEL_ACCESS_DENIED_CODE,
  PROBABILITY_KEYS,
  QUESTION_ID_PATTERN,
  QUESTION_KEYS,
  RETRYABLE_STATUS_CODES,
  ROUTE_DEFINITIONS,
  ROUTE_INSTRUCTIONS,
  SUPPORTED_QUESTION_TYPES,
  buildRouteQuestions,
  clamp,
  extractUsage,
  isPlainObject,
  maxProbability,
  normalizeAnswers,
  normalizeHistory,
  normalizeMode,
  normalizeQuestions,
  normalizeRouteAnswer,
  normalizeState,
  normalizeUsage,
  parseAnswer,
  pickProbability,
  safeHost,
  stableBucket,
  toInteger,
  toProbability,
  toProbabilityMap,
  toSeconds,
  truncate,
};
