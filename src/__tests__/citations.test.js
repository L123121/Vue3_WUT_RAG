import { describe, it, expect } from 'vitest';
import { applyCitationBadges, citationTarget, citationSourceDetails } from '../utils/citations.js';

const sources = [
  { title: '校园指南', snippet: '图书馆开放时间为早上 8 点' },
  { title: '教务FAQ', snippet: '' },
];

describe('applyCitationBadges', () => {
  it('【文档 N】渲染为徽章并带来源悬停提示', () => {
    const html = '<p>图书馆早上八点开门【文档 1】。</p>';
    const out = applyCitationBadges(html, sources);
    expect(out).toContain('class="citation" data-index="1"');
    expect(out).toContain('title="校园指南：图书馆开放时间为早上 8 点"');
    expect(out).toContain('>1</span>');
  });

  it('[N] 格式同样渲染（RAGFlow 风格容错）', () => {
    const out = applyCitationBadges('<p>校车每 15 分钟一班 [2]。</p>', sources);
    expect(out).toContain('data-index="2"');
  });

  it('markdown 链接 [1](url) 不误判为引用', () => {
    const raw = '<p>参考 <a href="https://x.y">文档</a></p><p>[1](https://x.y)</p>';
    const out = applyCitationBadges(raw, sources);
    // [1]( 后面是 ( → 不替换
    expect(out).toContain('[1](https://x.y)');
  });

  it('<code>/<pre> 内的 [1] 不替换', () => {
    const html = '<p>说明[1]</p><pre><code>arr[1] = 2;</code></pre>';
    const out = applyCitationBadges(html, sources);
    expect(out).toContain('data-index="1"');      // 正文替换
    expect(out).toContain('arr[1] = 2;');          // 代码原样保留
  });

  it('title 属性做 HTML 转义', () => {
    const evil = [{ title: '<script>x</script>', snippet: '"onclick="' }];
    const out = applyCitationBadges('<p>事实【文档 1】</p>', evil);
    expect(out).not.toContain('<script>');
    expect(out).toContain('&lt;script&gt;');
  });

  it('无来源时提示点击查看；无匹配时原样返回', () => {
    expect(applyCitationBadges('<p>无引用文本</p>', sources)).toBe('<p>无引用文本</p>');
    const out = applyCitationBadges('<p>事实 [3]</p>', sources);
    expect(out).toContain('title="点击查看来源"');
  });
});

describe('citationTarget', () => {
  it('优先取文档级 id，并给出 snippet 首个词组作为定位关键词', () => {
    expect(citationTarget({ id: 'doc_1', snippet: '图书馆开放时间为早上 8 点' }))
      .toEqual({ docId: 'doc_1', q: '图书馆开放时间为早上' });
  });

  it('缺 id 时退化到 docId / parentId', () => {
    expect(citationTarget({ docId: 'doc_2' }).docId).toBe('doc_2');
    expect(citationTarget({ parentId: 'doc_3_para_1' }).docId).toBe('doc_3_para_1');
    expect(citationTarget({}).docId).toBe('');
    expect(citationTarget(undefined)).toEqual({ docId: '', q: '' });
  });

  it('无 snippet 或全标点时不带关键词', () => {
    expect(citationTarget({ id: 'doc_4', snippet: '—— ' })).toEqual({ docId: 'doc_4', q: '' });
    expect(citationTarget({ id: 'doc_5' })).toEqual({ docId: 'doc_5', q: '' });
  });
});

describe('citationSourceDetails', () => {
  const now = Date.parse('2026-10-30T12:00:00+08:00');

  it('shows a website without claiming it is official or verified', () => {
    const details = citationSourceDetails({ sourceUrl: 'https://example.edu/notice', reviewState: 'published', scope: '南湖校区' }, now);
    expect(details.url).toBe('https://example.edu/notice');
    expect(details.hostname).toBe('example.edu');
    expect(details.status).toBe('库内已发布，仍需核对原文');
    expect(details.facts).toContainEqual(['适用范围', '南湖校区']);
  });

  it.each(['javascript:alert(1)', 'data:text/html,hello', '//example.edu', 'https://user:password@example.edu'])('rejects unsafe source link %s', sourceUrl => {
    expect(citationSourceDetails({ sourceUrl }).url).toBe('');
  });

  it('distinguishes demonstration, changed, expired and future sources', () => {
    expect(citationSourceDetails({ simulated: true, reviewState: 'published' }, now).status).toContain('演示资料');
    expect(citationSourceDetails({ reviewState: 'stale' }, now).status).toContain('已变更');
    expect(citationSourceDetails({ effectiveUntil: '2026-10-29' }, now).status).toContain('超过');
    expect(citationSourceDetails({ effectiveFrom: '2026-10-31' }, now).status).toContain('尚未');
    expect(citationSourceDetails({ effectiveUntil: '2026-10-30' }, now).status).not.toContain('超过');
  });

  it('does not invent a date or verified status for missing or invalid metadata', () => {
    expect(citationSourceDetails()).toEqual({ url: '', hostname: '', status: '待核查资料', facts: [] });
    expect(citationSourceDetails({ publishedAt: 'invalid', effectiveUntil: 'invalid' }, now).facts).toEqual([]);
  });
});
