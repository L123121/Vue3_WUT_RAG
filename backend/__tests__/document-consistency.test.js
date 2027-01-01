import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = { hashes: new Map(), sets: new Map(), store: null };

function createStore() {
  return {
    hset: vi.fn(async (key, values) => {
      mocks.hashes.set(key, { ...(mocks.hashes.get(key) || {}), ...values });
      return 1;
    }),
    hget: vi.fn(async (key, field) => mocks.hashes.get(key)?.[field] ?? null),
    hgetall: vi.fn(async (key) => mocks.hashes.get(key) || null),
    sadd: vi.fn(async (key, value) => {
      if (!mocks.sets.has(key)) mocks.sets.set(key, new Set());
      mocks.sets.get(key).add(value);
      return 1;
    }),
    srem: vi.fn(async (key, value) => {
      mocks.sets.get(key)?.delete(value);
      return 1;
    }),
    smembers: vi.fn(async (key) => [...(mocks.sets.get(key) || new Set())]),
    scard: vi.fn(async (key) => mocks.sets.get(key)?.size || 0),
    del: vi.fn(async (key) => { mocks.hashes.delete(key); }),
    pipeline: vi.fn(() => ({ hgetall: vi.fn(), exec: vi.fn(async () => []) })),
  };
}

let tmpDir;
let previousDbPath;
let DocumentService;
let VECTOR_STATUS;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'document-consistency-'));
  previousDbPath = process.env.SQLITE_DB_PATH;
  process.env.SQLITE_DB_PATH = path.join(tmpDir, 'store.db');
  delete require.cache[require.resolve('../src/services/memory/memory-store.service')];
  delete require.cache[require.resolve('../src/services/knowledge/document.service')];
  mocks.sqliteStore = require('../src/services/memory/memory-store.service').redis;
  ({ DocumentService, VECTOR_STATUS } = require('../src/services/knowledge/document.service'));
});

afterAll(() => {
  try { mocks.sqliteStore?.close?.(); } catch { /* ignore */ }
  if (previousDbPath === undefined) delete process.env.SQLITE_DB_PATH;
  else process.env.SQLITE_DB_PATH = previousDbPath;
  delete require.cache[require.resolve('../src/services/memory/memory-store.service')];
  delete require.cache[require.resolve('../src/services/knowledge/document.service')];
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* Windows 占用可忽略 */ }
});

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hashes.clear();
    mocks.sets.clear();
    mocks.store = createStore();
    mocks.store._db = { name: mocks.sqliteStore._db.name };
  });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('文档写入一致性', () => {
  it('同一 docId 并发覆盖时，旧索引结果不能覆盖新状态', async () => {
    const calls = [];
    const indexingService = {
      removeDocument: vi.fn().mockResolvedValue(undefined),
      indexDocument: vi.fn((docId) => {
        const task = deferred();
        calls.push(task);
        return task.promise;
      }),
    };
    const service = new DocumentService({ store: mocks.store, indexingService });
    const first = service.addDocument({ title: '并发文档', content: '旧正文' });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].resolve(1);
    const firstResult = await first;
    const docId = firstResult.id;

    // 第一次索引完成后才允许同 docId 的覆盖写入开始。
    const second = service.addDocument({ title: '并发文档', content: '新正文' });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1].resolve(1);
    await second;
    expect(mocks.hashes.get(`document:${docId}`)).toMatchObject({
      content: '新正文',
      vectorStatus: VECTOR_STATUS.READY,
    });
  });

  it('删除向量失败时保留文档元数据并抛出错误', async () => {
    const indexingService = {
      indexDocument: vi.fn().mockResolvedValue(1),
      removeDocument: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Qdrant unavailable')),
    };
    const service = new DocumentService({ store: mocks.store, indexingService });
    const created = await service.addDocument({ title: '删除失败文档', content: '需要保留的正文' });

    await expect(service.deleteDocument(created.id)).rejects.toThrow('Qdrant unavailable');
    expect(mocks.hashes.get(`document:${created.id}`)?.content).toBe('需要保留的正文');
    expect([...(mocks.sets.get('documents:all') || [])]).toContain(created.id);
  });

  it('清理旧向量失败后释放写锁，后续写入可继续', async () => {
    const indexingService = {
      removeDocument: vi.fn()
        .mockRejectedValueOnce(new Error('旧向量清理失败'))
        .mockResolvedValueOnce(undefined),
      indexDocument: vi.fn().mockResolvedValue(1),
    };
    const service = new DocumentService({ store: mocks.store, indexingService });
    await expect(service.addDocument({ title: '清理失败文档', content: '第一次正文' }))
      .rejects.toThrow('旧向量清理失败');
    await expect(service.addDocument({ title: '清理失败文档', content: '第二次正文' }))
      .resolves.toMatchObject({ vectorStatus: VECTOR_STATUS.READY });
  });

  it('不同标题同内容并发添加只保留一个逻辑文档', async () => {
    const indexingService = {
      removeDocument: vi.fn().mockResolvedValue(undefined),
      indexDocument: vi.fn().mockResolvedValue(1),
    };
    const service = new DocumentService({ store: mocks.store, indexingService });
    const [first, second] = await Promise.all([
      service.addDocument({ title: '重复文档A', content: '完全相同的正文内容' }),
      service.addDocument({ title: '重复文档B', content: '完全相同的正文内容' }),
    ]);

    expect(first.duplicate || second.duplicate).toBe(true);
    expect(indexingService.indexDocument).toHaveBeenCalledTimes(1);
    expect([...mocks.hashes.keys()].filter((key) => key.startsWith('document:doc_'))).toHaveLength(1);
  });

  it('reindex 持锁期间新写入排队，重建完成后按顺序执行', async () => {
    const release = deferred();
    const indexingService = {
      removeDocument: vi.fn().mockResolvedValue(undefined),
      indexDocument: vi.fn().mockResolvedValue(1),
      reindexAll: vi.fn(async () => {
        await release.promise;
        return 2;
      }),
    };
    const service = new DocumentService({ store: mocks.store, indexingService });
    const reindex = service.reindexAll([], { mode: 'incremental' });
    await vi.waitFor(() => expect(indexingService.reindexAll).toHaveBeenCalledTimes(1));

    // add 的早期返回只表示元数据/索引任务已受理，后台索引在 30 秒等待窗口后仍会运行。
    // 不等待它结束，避免测试被 30 秒 HTTP 等待窗口拖住；锁释放由 reindex 返回值验证。
    const write = service.addDocument({ title: '重建期间写入', content: '排队正文' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(indexingService.indexDocument).not.toHaveBeenCalled();
    release.resolve();
    await expect(reindex).resolves.toEqual({ mode: 'incremental', documents: 0, totalChunks: 2 });
    await vi.waitFor(() => expect(indexingService.indexDocument).toHaveBeenCalledTimes(1));
    void write.catch(() => {});
  }, 5000);
});
