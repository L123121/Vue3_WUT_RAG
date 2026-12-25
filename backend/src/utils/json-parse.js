'use strict';

/**
 * 宽松 JSON 解析工具（2026-12-26 可维护性重构）
 *
 * 收敛此前散落在 wiki / graph-store / graph-builder / memory / quality-governance
 * 五处的同形实现。两类场景各有明确契约，不要混用：
 *
 * - parseStoredJson：读 KV store 里自己写入的值。已是对象直接返回（部分 store
 *   实现会反序列化），字符串则 JSON.parse；失败返回 null 而非抛错——存储层读到
 *   坏值应当降级为"没有这条记录"，不能让一条脏数据打挂整个列表接口。
 *
 * - parseJsonArrayFromText：解析 LLM 输出。模型常在数组前后包裹解释文字或
 *   markdown 代码块，故按首个 `[` 与末个 `]` 截取；非数组一律返回 null。
 *   这是防御性解析，调用方仍需对数组元素做白名单校验（模型输出不可信）。
 */

/**
 * 解析存储值：对象直通、字符串 JSON.parse、其余一律 null。
 * @param {unknown} value
 * @returns {any|null}
 */
function parseStoredJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * 从可能含杂文本的 LLM 输出中截取 JSON 数组。
 * @param {unknown} text
 * @returns {Array|null} 非数组或解析失败返回 null
 */
function parseJsonArrayFromText(text) {
  const raw = String(text ?? '');
  if (!raw) return null;
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

module.exports = { parseStoredJson, parseJsonArrayFromText };
