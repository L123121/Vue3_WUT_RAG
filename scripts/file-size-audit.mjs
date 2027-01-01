#!/usr/bin/env node
/**
 * 源文件规模护栏（2026-12-26 可维护性重构配套）
 *
 * 目的不是"行数越少越好"，而是**防止单文件无声膨胀**：一个文件持续追加职责，
 * 直到没人敢改。护栏在 CI 里挡住新增超限文件，逼着在提交前做一次拆分决策。
 *
 * 规则：
 *   - 软上限 WARN_LINES：超过只提示，不阻断（给出重构候选清单）
 *   - 硬上限 FAIL_LINES：超过即失败，除非在 BASELINE 里显式登记
 *   - BASELINE 是"已知欠债清单"：登记时写明当前行数作为封顶值，只允许变小。
 *     文件瘦身到低于登记值时会提示下调；新增文件一律不许进 BASELINE 而不给理由。
 *
 * 用法：node scripts/file-size-audit.mjs [--strict]
 *   --strict 时超限退出码 1（CI 用）；默认只输出报告。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const STRICT = process.argv.includes('--strict');

const WARN_LINES = 500;
const FAIL_LINES = 700;

const SCAN_DIRS = ['src', 'backend/src'];
const SKIP_DIR_PARTS = new Set(['__tests__', 'node_modules', 'dist', '.git']);

/**
 * 已知欠债登记（行数封顶，只许下调不许上调）。
 * 每条都是历史积累的大文件，拆分需要单独评估风险，不在本次重构范围内。
 * 新增超限文件应当拆分，而不是往这张表里加一行。
 */
const BASELINE = new Map([
  ['backend/src/services/knowledge/vector-store-qdrant.service.js', 723], // Qdrant 连接世代/融合/写入批次；空库重建已拆到独立服务
  ['backend/src/services/rag/rag.service.js', 634],                      // RAG 门面：检索编排已收敛到共享管道
  ['backend/src/services/agent/agent.service.js', 646],                  // Agent 工具循环 + 自省修复
  ['backend/src/services/knowledge/document.service.js', 574],           // 入库清洗管线 + 索引编排；删除/摘要/分页已拆出
  ['backend/src/services/memory/memory-store.service.js', 621],          // SQLite/Redis 双实现 KV 适配
  ['backend/src/services/knowledge/embedding.service.js', 575],          // ONNX 加载 + 三级降级
  ['backend/src/services/wiki/wiki.service.js', 549],                    // 词条治理 + 编译期互链（JSON 解析收敛后 573→549）
  ['backend/src/services/rag/rag-retrieval.service.js', 550],            // 双路检索 + 融合 + 缓存
  ['backend/src/services/knowledge/file-parser.service.js', 548],        // 多格式解析 + 表格检测
  ['src/stores/conversation.store.js', 511],                             // 会话状态 + 持久化协调
]);

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIR_PARTS.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|vue|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = SCAN_DIRS.flatMap((dir) => walk(resolve(ROOT, dir)));
// 行数口径与 wc -l 一致（数换行符）：split('\n') 会把末尾空串多算一行
const countLines = (text) => {
  const newlines = (text.match(/\n/g) || []).length;
  return text.endsWith('\n') || text === '' ? newlines : newlines + 1;
};
const measured = files
  .map((full) => ({
    rel: relative(ROOT, full).replace(/\\/g, '/'),
    lines: countLines(readFileSync(full, 'utf8')),
  }))
  .sort((a, b) => b.lines - a.lines);

const violations = [];
const shrinkable = [];
const warnings = [];

for (const { rel, lines } of measured) {
  const cap = BASELINE.get(rel);
  if (cap !== undefined) {
    if (lines > cap) violations.push({ rel, lines, reason: `超出登记封顶 ${cap} 行（欠债只许变小）` });
    else if (lines < cap - 20) shrinkable.push({ rel, lines, cap });
    continue;
  }
  if (lines > FAIL_LINES) violations.push({ rel, lines, reason: `超过硬上限 ${FAIL_LINES} 行且未登记，请拆分` });
  else if (lines > WARN_LINES) warnings.push({ rel, lines });
}

// 登记表里的文件已被删除/移走 → 提示清理，避免表越积越长
const stale = [...BASELINE.keys()].filter((rel) => !measured.some((item) => item.rel === rel));

console.log(`[file-size] 扫描 ${measured.length} 个源文件（软上限 ${WARN_LINES} / 硬上限 ${FAIL_LINES}）`);

if (warnings.length) {
  console.log(`\n⚠ ${warnings.length} 个文件超过软上限（重构候选，不阻断）：`);
  for (const { rel, lines } of warnings) console.log(`   ${lines}  ${rel}`);
}
if (shrinkable.length) {
  console.log(`\n↓ ${shrinkable.length} 个已登记文件明显瘦身，可下调封顶值：`);
  for (const { rel, lines, cap } of shrinkable) console.log(`   ${rel}: ${cap} → ${lines}`);
}
if (stale.length) {
  console.log(`\n🧹 ${stale.length} 条登记已失效（文件不存在），请从 BASELINE 移除：`);
  for (const rel of stale) console.log(`   ${rel}`);
}
if (violations.length) {
  console.log(`\n✗ ${violations.length} 处超限：`);
  for (const { rel, lines, reason } of violations) console.log(`   ${lines}  ${rel} — ${reason}`);
}

if (!violations.length && !warnings.length) console.log('\n✓ 全部文件在规模阈值内');

const failed = violations.length > 0 || stale.length > 0;
if (failed && STRICT) process.exit(1);
if (failed) console.log('\n（非 --strict 模式，仅报告不阻断）');
