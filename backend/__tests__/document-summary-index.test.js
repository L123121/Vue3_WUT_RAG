import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

const fs = require('fs');
const os = require('os');
const path = require('path');

let tmpDir;
let previousDbPath;
let store;
let DocumentService;

const indexingService = () => ({ indexDocument: vi.fn().mockResolvedValue(2), removeDocument: vi.fn().mockResolvedValue(undefined) });

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-summary-index-'));
  previousDbPath = process.env.SQLITE_DB_PATH;
  process.env.SQLITE_DB_PATH = path.join(tmpDir, 'store.db');
  delete require.cache[require.resolve('../src/services/memory/memory-store.service')];
  delete require.cache[require.resolve('../src/services/knowledge/document.service')];
  store = require('../src/services/memory/memory-store.service').redis;
  ({ DocumentService } = require('../src/services/knowledge/document.service'));
});

afterAll(() => {
  try { store?.close?.(); } catch { /* ignore */ }
  if (previousDbPath === undefined) delete process.env.SQLITE_DB_PATH;
  else process.env.SQLITE_DB_PATH = previousDbPath;
  delete require.cache[require.resolve('../src/services/memory/memory-store.service')];
  delete require.cache[require.resolve('../src/services/knowledge/document.service')];
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* Windows 占用可忽略 */ }
});

beforeEach(async () => {
  // 清空文档相关键与摘要表，保证用例隔离
  const ids = await store.smembers('documents:all');
  for (const id of ids) {
    await store.del(`document:${id}`);
    await store.srem('documents:all', id);
    await store.deleteDocumentSummary(id);
  }
});

describe('DocumentService 摘要索引（listDocuments 分页下推）', () => {
  it('addDocument 写入摘要，listDocuments 走 SQL 分页且不读正文/hmget', async () => {
    const service = new DocumentService({ store, indexingService: indexingService() });
    const base = Date.now() - 10000;
    vi.spyOn(Date, 'now').mockReturnValue(base);
    const a = await service.addDocument({ title: '文档A', content: '内容A'.repeat(50), category: '教务' });
    vi.spyOn(Date, 'now').mockReturnValue(base + 1000);
    const b = await service.addDocument({ title: '文档B', content: '内容B'.repeat(50), category: '教务' });
    vi.spyOn(Date, 'now').mockReturnValue(base + 2000);
    const c = await service.addDocument({ title: '文档C', content: '内容C'.repeat(50), category: '图书馆' });
    Date.now.mockRestore();

    const summaries = await store.listDocumentSummaries({ page: 1, limit: 10 });
    expect(summaries.total).toBe(3);
    expect(summaries.items.map((item) => item.id)).toEqual(expect.arrayContaining([a.id, b.id, c.id]));
    // 摘要不含正文
    expect(summaries.items.every((item) => !('content' in item))).toBe(true);

    const hmgetSpy = vi.spyOn(store, 'hmget');
    const page1 = await service.listDocuments({ page: 1, limit: 2 });
    expect(page1.documents).toHaveLength(2);
    expect(page1.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2 });
    expect(page1.documents.map((doc) => doc.id)).toEqual([c.id, b.id]);
    expect(page1.documents[0].content).toBeUndefined();
    expect(page1.documents[0].metadata).toEqual({});

    const page2 = await service.listDocuments({ page: 2, limit: 2 });
    expect(page2.documents.map((doc) => doc.id)).toEqual([a.id]);

    // 分页查询不应回退到 hmget 读摘要
    expect(hmgetSpy).not.toHaveBeenCalled();
    hmgetSpy.mockRestore();

    // 分类过滤 + 分页
    const categoryPage = await service.listDocuments({ category: '教务', page: 1, limit: 10 });
    expect(categoryPage.pagination.total).toBe(2);
    expect(categoryPage.documents.map((doc) => doc.id)).toEqual([b.id, a.id]);
  });

  it('旧库只有 hash/set 没有摘要时首次列表自动回填摘要索引', async () => {
    // 直接写 hash + set（模拟升级前已存在的文档），不写摘要
    await store.hset('document:legacy-1', {
      id: 'legacy-1', title: '旧文档1', category: '教务', content: '旧内容1', contentLength: 4,
      chunkCount: 1, createdAt: 1700000000000, vectorStatus: 'ready', vectorMessage: '', metadata: '{}',
    });
    await store.hset('document:legacy-2', {
      id: 'legacy-2', title: '旧文档2', category: '教务', content: '旧内容2', contentLength: 4,
      chunkCount: 1, createdAt: 1700000001000, vectorStatus: 'ready', vectorMessage: '', metadata: '{}',
    });
    await store.sadd('documents:all', 'legacy-1');
    await store.sadd('documents:all', 'legacy-2');

    const service = new DocumentService({ store, indexingService: indexingService() });
    const result = await service.listDocuments({ page: 1, limit: 10 });

    expect(result.pagination.total).toBe(2);
    expect(result.documents.map((doc) => doc.id)).toEqual(['legacy-2', 'legacy-1']);
    expect(result.documents[0].sourceRevision).toBeTruthy();
    expect((await store.listDocumentSummaryIds()).sort()).toEqual(['legacy-1', 'legacy-2']);
  });

  it('deleteDocument 同步清理摘要索引', async () => {
    const service = new DocumentService({ store, indexingService: indexingService() });
    const created = await service.addDocument({ title: '待删文档', content: '将被删除的文档内容', category: '教务' });
    expect(await store.countDocumentSummaries()).toBe(1);

    await service.deleteDocument(created.id);
    expect(await store.countDocumentSummaries()).toBe(0);
    expect((await service.listDocuments({ page: 1, limit: 10 })).documents).toEqual([]);
  });

  it('metadata 在真实 SQLite 存储下可正确解析（对象/字符串双形态）', async () => {
    const service = new DocumentService({ store, indexingService: indexingService() });
    const created = await service.addDocument({
      title: '带元数据文档',
      content: '元数据解析测试正文',
      category: '教务',
      metadata: { sourceFile: 'a.pdf', fileType: '.pdf' },
    });

    const doc = await service.getDocument(created.id);
    expect(doc.metadata).toEqual({ sourceFile: 'a.pdf', fileType: '.pdf' });
  });
});
