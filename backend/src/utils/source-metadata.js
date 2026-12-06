'use strict';

const FRONT_MATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const SIMULATED_RE = /模拟数据|演示用/;

function parseFrontMatter(content) {
  const raw = String(content ?? '');
  const match = FRONT_MATTER_RE.exec(raw);
  const meta = {};
  if (!match) return { meta, body: raw.trim() };
  for (const line of match[1].split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || line.trimStart().startsWith('#')) continue;
    const pair = /^([^:]+):(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1].trim().replace(/^['"]|['"]$/g, '').toLowerCase();
    const value = pair[2].trim().replace(/^['"]|['"]$/g, '');
    if (key && value) Object.defineProperty(meta, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return { meta, body: raw.slice(match[0].length).trim() };
}

function safeSourceUrl(value) {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value.trim());
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

function documentSourceMetadata(doc = {}) {
  const { meta, body } = parseFrontMatter(doc.content);
  const stored = doc.metadata && typeof doc.metadata === 'object' && !Array.isArray(doc.metadata) ? doc.metadata : {};
  const values = { ...meta, ...stored };
  const text = value => typeof value === 'string' ? value.trim().slice(0, 500) : '';
  const sourceLabel = text(values.sourceLabel || values.source || values['来源']);
  return {
    sourceLabel,
    sourceUrl: safeSourceUrl(values.sourceUrl || values.sourceurl || values.source_url || values['原文链接'] || sourceLabel),
    publishedAt: text(values.publishedAt || values.publishedat || values.published_at || values['发布日期']) || null,
    effectiveFrom: text(values.effectiveFrom || values.effectivefrom || values.effective_from || values.valid_from) || null,
    effectiveUntil: text(values.effectiveUntil || values.effectiveuntil || values.effective_until || values.valid_until) || null,
    scope: text(values.scope || values['适用范围']) || null,
    simulated: values.simulated === true || values.simulated === 'true' || meta.simulated === 'true'
      || SIMULATED_RE.test(sourceLabel) || SIMULATED_RE.test(meta.source || meta['来源'] || '')
      || (!sourceLabel && SIMULATED_RE.test(body.slice(0, 300))),
  };
}

module.exports = { parseFrontMatter, safeSourceUrl, documentSourceMetadata };
