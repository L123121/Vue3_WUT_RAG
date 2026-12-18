"use strict";

/**
 * 提示词分层（移植自 NanZi PromptAssembler 的 stable_prefix / dynamic_suffix 思路）：
 * - stablePrefix：平台守则、工具清单、智能体人设等跨轮稳定的内容
 * - dynamicSuffix：会话记忆、检索上下文、当前问题等每轮变化的内容
 * 稳定段在前、动态段在后并用边界标记隔开，模型侧前缀缓存可以复用稳定前缀。
 */
const CACHE_BOUNDARY = "\n\n<!-- prompt-cache-boundary -->\n\n";

function normalizeParts(parts) {
  const list = Array.isArray(parts) ? parts : [parts];
  return list
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean);
}

/**
 * 组装分层提示词
 * @param {{ stable?: string|string[], dynamic?: string|string[] }} layers
 * @returns {{ stablePrefix: string, dynamicSuffix: string, hasDynamic: boolean, text: string }}
 */
function assemblePromptLayers({ stable = [], dynamic = [] } = {}) {
  const stablePrefix = normalizeParts(stable).join("\n\n");
  const dynamicSuffix = normalizeParts(dynamic).join("\n\n");
  const hasDynamic = dynamicSuffix.length > 0;
  return {
    stablePrefix,
    dynamicSuffix,
    hasDynamic,
    text: hasDynamic ? `${stablePrefix}${CACHE_BOUNDARY}${dynamicSuffix}` : stablePrefix,
  };
}

module.exports = { CACHE_BOUNDARY, assemblePromptLayers };
