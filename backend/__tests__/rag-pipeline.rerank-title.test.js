import { describe, expect, it, vi } from 'vitest';

const { buildParentContext } = require('../src/services/rag/rag-pipeline.service');

/**
 * rerank 标题前缀：切分后的纯表格父段不含文档标题词，
 * 问句带"软件工程专业…"时 cross-encoder 打 0.1 分（实测），
 * 补上标题前缀后同一段落回到第 1（0.997）。仅用于打分，不进上下文。
 */
describe('rerank 标题上下文前缀', () => {
  function makeSvc() {
    const calls = [];
    const svc = {
      rerankEnabled: true,
      rerankTopK: 5,
      rerankerService: {
        rerank: vi.fn(async (query, candidates, topK) => {
          calls.push({ query, candidates });
          return candidates.map(c => ({ ...c, _rerankScore: 0.5, _rerankModel: 'mock' })).slice(0, topK);
        }),
      },
      _recordTraceStage: vi.fn(),
      _evalOverrides: () => ({}),
      _adaptiveTruncate: (c) => c,
      _mmrDedupe: (c) => c,
      _buildContextFromParents: async () => ({ context: 'ctx', sources: [], evidenceSources: [] }),
    };
    return { svc, calls };
  }

  function makeTopChunks() {
    return [
      {
        id: 'c1', docId: 'doc-1', parentId: 'doc-1_para_0', parentIdx: 0,
        parentText: '## 最低毕业学分规定\n| 课程分类 | 总学分 |\n| --- | --- |\n| 必修课 | 175 |',
        text: '最低毕业学分规定', title: '软件工程卓越工程师专业 2024 版本科培养方案',
        score: 0.9,
      },
      {
        id: 'c2', docId: 'doc-1', parentId: 'doc-1_para_1', parentIdx: 1,
        parentText: '毕业要求 6. 工程与可持续发展',
        text: '毕业要求', title: '软件工程卓越工程师专业 2024 版本科培养方案',
        score: 0.8,
      },
    ];
  }

  it('rerank 输入带文档标题前缀，但原 parentText 不被修改', async () => {
    const { svc, calls } = makeSvc();
    await buildParentContext(svc, '软件工程专业最低毕业学分是多少？', makeTopChunks(), {}, null);

    expect(calls.length).toBe(1);
    const firstText = calls[0].candidates[0].text;
    expect(firstText.startsWith('软件工程卓越工程师专业 2024 版本科培养方案\n')).toBe(true);
    expect(firstText).toContain('最低毕业学分规定');
    // _match.parentText 保持原样（上下文组装用原文）
    expect(calls[0].candidates[0]._match.parentText).not.toContain('软件工程卓越工程师专业 2024 版本科培养方案');
  });

  it('parentText 已以标题开头时不重复添加前缀', async () => {
    const { svc, calls } = makeSvc();
    const chunks = makeTopChunks();
    chunks[0].parentText = '软件工程卓越工程师专业 2024 版本科培养方案\n## 最低毕业学分规定';
    await buildParentContext(svc, '问题', chunks, {}, null);

    const firstText = calls[0].candidates[0].text;
    expect(firstText.startsWith('软件工程卓越工程师专业 2024 版本科培养方案\n## 最低毕业学分规定')).toBe(true);
    expect(firstText.split('软件工程卓越工程师专业 2024 版本科培养方案').length - 1).toBe(1);
  });
});
