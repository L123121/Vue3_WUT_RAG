import { describe, expect, it } from 'vitest';

const { documentSourceMetadata, parseFrontMatter, safeSourceUrl } = require('../src/utils/source-metadata');
const { buildContextFromParents } = require('../src/services/rag/rag-context-builder.service');
const { tryWikiPipeline } = require('../src/services/rag/rag-wiki-pipeline.service');

const content = '---\nsource: 图书馆公开说明\nsource_url: https://example.edu/notice\npublished_at: 2026-10-01\neffective_until: 2026-12-31\nscope: 南湖校区\n---\n携带校园卡办理。';

describe('source metadata', () => {
  it('parses existing front matter and source provenance without treating creation time as publication', () => {
    expect(parseFrontMatter(content).body).toBe('携带校园卡办理。');
    expect(documentSourceMetadata({ content })).toMatchObject({
      sourceUrl: 'https://example.edu/notice', sourceLabel: '图书馆公开说明', publishedAt: '2026-10-01',
      effectiveUntil: '2026-12-31', scope: '南湖校区', simulated: false,
    });
    expect(documentSourceMetadata({ content: '---\ncreated: 2026-10-01\n---\n正文' }).publishedAt).toBeNull();
  });

  it.each(['javascript:alert(1)', 'data:text/html,hello', 'file:///tmp/a', '//example.edu', 'https://user:password@example.edu'])('rejects unsafe or credential-bearing URLs: %s', value => {
    expect(safeSourceUrl(value)).toBe('');
  });

  it('keeps demonstration flags even if upload metadata replaces the source label', () => {
    expect(documentSourceMetadata({ content: '---\nsource: 模拟数据（演示用）\n---\n正文', metadata: { source: '普通资料', simulated: false } }).simulated).toBe(true);
    expect(documentSourceMetadata({ content: '演示用内容' }).simulated).toBe(true);
    expect(documentSourceMetadata({ metadata: { source: 'https://example.edu/notice' } }).sourceUrl).toBe('https://example.edu/notice');
    expect(documentSourceMetadata({}).sourceUrl).toBe('');
  });

  it('preserves provenance in parent citations and evidence snapshots', async () => {
    const pipeline = await buildContextFromParents([{ docId: 'doc_123', parentText: '携带校园卡办理。', parentIdx: 0, bestChunk: { score: 0.9 } }], {
      maxContextLength: 6000,
      getDocument: async () => ({ id: 'doc_123', title: '使用指南', content }),
    });
    expect(pipeline.sources[0]).toMatchObject({ sourceUrl: 'https://example.edu/notice', effectiveUntil: '2026-12-31', simulated: false });
    expect(pipeline.evidenceSources[0].sourceUrl).toBe(pipeline.sources[0].sourceUrl);
    expect(pipeline.context).toContain('携带校园卡办理。');
  });

  it('preserves publication status and provenance in wiki citations', async () => {
    const pipeline = await tryWikiPipeline({
      wikiService: { searchPublished: async () => [{ id: 'doc_123', title: '指南', body: '携带校园卡办理。', ...documentSourceMetadata({ content }), reviewState: 'published' }] },
      maxContextLength: 6000, classifyQuestion: () => 'fact',
    }, '校园卡');
    expect(pipeline.sources[0]).toMatchObject({ sourceUrl: 'https://example.edu/notice', reviewState: 'published', effectiveUntil: '2026-12-31' });
  });
});
