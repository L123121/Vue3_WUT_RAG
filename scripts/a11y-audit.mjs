#!/usr/bin/env node
/**
 * 前端模板可访问性静态检查（零依赖、高置信规则）。
 *
 * 只检查"明显错误"、不依赖渲染/样式，避免误报阻断开发：
 *   1. <img> 缺少 alt（含 :alt）
 *   2. <button> 既无可读文本，也没有 aria-label/:aria-label/title/:title
 *   3. <input>/<select>/<textarea>（hidden/file 除外）没有 aria-label/:aria-label、id/:id，
 *      且没有被 <label> 包裹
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

  return issues;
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
