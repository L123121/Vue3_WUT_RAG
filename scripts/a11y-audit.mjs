#!/usr/bin/env node
/**
 * 前端模板可访问性静态检查（零依赖、高置信规则）。
 *
 * 只检查"明显错误"、不依赖渲染/样式，避免误报阻断开发：
 *   1. <img> 缺少 alt（含 :alt）
 *   2. <button> 既无可读文本，也没有 aria-label/:aria-label/title/:title
 *   3. <input>/<select>/<textarea>（hidden/file 除外）没有 aria-label/:aria-label、id/:id，
 *      且没有被 <label> 包裹
 *   4. 同一 class 里前景色与背景色同时给出、且对比度低于 WCAG AA 4.5:1
 *      （仅 slate/gray/wut 调色板；背景靠继承时无法静态判定，不报）
 *
 * 用法：node scripts/a11y-audit.mjs [--strict]
 *   --strict 时发现问题退出码 1；默认仅输出报告（CI 可用）。
 */

import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const SRC = resolve(ROOT, 'src');
const STRICT = process.argv.includes('--strict');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.vue')) out.push(full);
  }
  return out;
}

const TAG_RE = /<([a-zA-Z][\w-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const BUTTON_RE = /<button\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/button>/g;

function hasAttr(attrs, names) {
  return names.some((name) => new RegExp(`(?:^|\\s)${name}\\s*=`, 'i').test(attrs));
}

function isWrappedInLabel(template, index) {
  const before = template.slice(0, index);
  const lastOpen = before.lastIndexOf('<label');
  const lastClose = before.lastIndexOf('</label>');
  return lastOpen > lastClose;
}

// ── 文字对比度（仅在前景色与背景色同处一个 class 时判定，避免误报）──

// Tailwind v4 默认调色板中实际用到的 slate / gray / wut 三族
const PALETTE = {
  slate: { 50: '#f8fafc', 100: '#f1f5f9', 200: '#e2e8f0', 300: '#cbd5e1', 400: '#94a3b8', 500: '#64748b', 600: '#475569', 700: '#334155', 800: '#1e293b', 900: '#0f172a', 950: '#020617' },
  gray: { 50: '#f9fafb', 100: '#f3f4f6', 200: '#e5e7eb', 300: '#d1d5db', 400: '#9ca3af', 500: '#6b7280', 600: '#4b5563', 700: '#374151', 800: '#1f2937', 900: '#111827', 950: '#030712' },
  wut: { 50: '#eef4fb', 100: '#d8e6f5' },
};
const WHITE = '#ffffff';
const MIN_RATIO = 4.5; // WCAG AA 正文

function luminance(hex) {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/** 解析 `text-slate-400` / `bg-gray-900` → 十六进制色值，无法解析返回 null */
function resolveColor(token) {
  const match = /^(text|bg)-([a-z]+)-(\d{2,3})$/.exec(token);
  if (!match) return null;
  if (match[1] === 'bg' && match[2] === 'white') return WHITE;
  const family = PALETTE[match[2]];
  if (!family) return null;
  return family[match[3]] || null;
}

/**
 * 检查一个 class 列表里"前景 + 背景"两两组合的对比度。
 * 浅色变体（text-x）与深色变体（dark:text-x）分别只与对应背景变体配对。
 */
function checkContrast(tokens) {
  const results = [];
  // WCAG 1.4.3 豁免"非活动 UI 组件"：禁用态按钮不要求对比度
  if (tokens.some((t) => t === 'cursor-not-allowed' || t === 'disabled:opacity-50')) return results;
  const variants = [
    { text: /^text-/, bg: /^bg-/, prefix: '' },
    { text: /^dark:text-/, bg: /^dark:bg-/, prefix: 'dark:' },
  ];
  for (const variant of variants) {
    const textTokens = tokens.filter((t) => variant.text.test(t));
    const bgTokens = tokens.filter((t) => variant.bg.test(t));
    if (!textTokens.length || !bgTokens.length) continue;
    for (const textToken of textTokens) {
      const fg = resolveColor(textToken.replace(/^dark:/, ''));
      if (!fg) continue;
      for (const bgToken of bgTokens) {
        const bg = resolveColor(bgToken.replace(/^dark:/, ''));
        if (!bg) continue;
        const ratio = contrastRatio(fg, bg);
        if (ratio < MIN_RATIO) {
          results.push({
            reason: `${variant.prefix}${textToken.replace(/^dark:/, '')} on ${variant.prefix}${bgToken.replace(/^dark:/, '')} = ${ratio.toFixed(2)}:1 < ${MIN_RATIO}:1`,
          });
        }
      }
    }
  }
  return results;
}

function scanFile(file) {
  const source = readFileSync(file, 'utf8');
  const templateStart = source.indexOf('<template>');
  if (templateStart === -1) return [];
  const template = source.slice(templateStart);
  const issues = [];
  const rel = relative(ROOT, file).replace(/\\/g, '/');

  // 1) img alt
  for (const match of template.matchAll(TAG_RE)) {
    if (match[1].toLowerCase() !== 'img') continue;
    const attrs = match[2];
    if (!hasAttr(attrs, ['alt', ':alt', 'v-bind:alt'])) {
      issues.push({ file: rel, rule: 'img-alt', detail: `<img${attrs.slice(0, 80)}>` });
    }
  }

  // 2) button accessible name
  for (const match of template.matchAll(BUTTON_RE)) {
    const attrs = match[1];
    const inner = match[2];
    const text = inner
      .replace(/<[^>]+>/g, '')
      .replace(/\{\{[\s\S]*?\}\}/g, 'X')
      .replace(/\s+/g, '')
      .trim();
    if (text) continue;
    if (hasAttr(attrs, ['aria-label', ':aria-label', 'v-bind:aria-label', 'title', ':title', 'v-bind:title'])) continue;
    issues.push({ file: rel, rule: 'button-name', detail: `<button${attrs.slice(0, 100)}>` });
  }

  // 3) form controls accessible name
  for (const match of template.matchAll(TAG_RE)) {
    const tag = match[1].toLowerCase();
    if (!['input', 'select', 'textarea'].includes(tag)) continue;
    const attrs = match[2];
    if (/type\s*=\s*["'](?:hidden|file)["']/i.test(attrs)) continue;
    if (hasAttr(attrs, ['aria-label', ':aria-label', 'v-bind:aria-label', 'id', ':id', 'v-bind:id'])) continue;
    if (isWrappedInLabel(template, match.index)) continue;
    issues.push({ file: rel, rule: 'form-control-name', detail: `<${tag}${attrs.slice(0, 100)}>` });
  }

  // 4) 可证明的文字对比度不足（同一 class 同时给出前景色与背景色）
  for (const match of template.matchAll(/(?:class|:class)="([^"]*)"/g)) {
    for (const group of splitClassGroups(match[1])) {
      for (const item of checkContrast(group)) {
        issues.push({
          file: rel,
          rule: 'color-contrast',
          detail: `${item.reason} | ${group.join(' ').slice(0, 110)}`,
        });
      }
    }
  }

  return issues;
}

/**
 * 把 class 表达式拆成"同时生效"的 class 组。
 *
 * `class="a b"` 整体一组；`:class="[ 'a b', cond ? 'c d' : 'e f' ]"` 则是三组——
 * 三元表达式的两个分支互斥，跨分支配对前景/背景会产生误报，
 * 而带引号的 token（`'bg-slate-200`）若不剥引号又会漏报。
 */
function splitClassGroups(value) {
  const quoted = [...value.matchAll(/'([^']*)'|"([^"]*)"/g)]
    .map((m) => (m[1] ?? m[2] ?? ''))
    .filter(Boolean);
  const groups = quoted.length > 0 ? quoted : [value];
  return groups.map((group) => group
    .split(/[\s,[\]]+/)
    .map((token) => token.replace(/^['"]|['"]$/g, '').trim())
    .filter(Boolean));
}

const files = walk(SRC);
const issues = files.flatMap(scanFile);

if (issues.length === 0) {
  console.log(`[a11y-audit] ${files.length} 个 .vue 文件未发现高置信度可访问性问题`);
  process.exit(0);
}

console.log(`[a11y-audit] ${files.length} 个 .vue 文件发现 ${issues.length} 处问题：`);
for (const issue of issues) {
  console.log(`  - [${issue.rule}] ${issue.file} :: ${issue.detail}`);
}
process.exit(STRICT ? 1 : 0);
