import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const fs = require('fs');
const os = require('os');
const path = require('path');

let tmpDir;
let store;
let previousDbPath;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-hmget-'));
  previousDbPath = process.env.SQLITE_DB_PATH;
  process.env.SQLITE_DB_PATH = path.join(tmpDir, 'store.db');
  delete require.cache[require.resolve('../src/services/memory/memory-store.service')];
  store = require('../src/services/memory/memory-store.service').redis;
});

afterAll(() => {
  try { store?.close?.(); } catch { /* ignore */ }
  if (previousDbPath === undefined) delete process.env.SQLITE_DB_PATH;
  else process.env.SQLITE_DB_PATH = previousDbPath;
  delete require.cache[require.resolve('../src/services/memory/memory-store.service')];
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* Windows 文件占用可忽略 */ }
});

describe('SQLiteStore.hmget', () => {
  it('只返回指定字段，不把正文大字段带出存储层', async () => {
    await store.hset('document:doc-a', {
      id: 'doc-a',
      title: '校园手册',
      content: '正文'.repeat(1000),
      createdAt: 1700000000000,
    });

    const partial = await store.hmget('document:doc-a', ['id', 'title', 'createdAt', 'missingField']);

    expect(partial).toEqual({
      id: 'doc-a',
      title: '校园手册',
      createdAt: 1700000000000,
      missingField: null,
    });
    expect(partial.content).toBeUndefined();
    expect(Object.keys(partial)).not.toContain('content');
  });

  it('hash 不存在或字段列表为空时返回 null', async () => {
    expect(await store.hmget('document:not-found', ['id'])).toBeNull();
    expect(await store.hmget('document:doc-a', [])).toBeNull();
  });

  it('pipeline 支持 hmget 批量读取多个文档摘要', async () => {
    await store.hset('document:doc-b', { id: 'doc-b', title: '手册B', content: '很长的正文' });

    const pipe = store.pipeline();
    pipe.hmget('document:doc-a', ['id', 'title']);
    pipe.hmget('document:doc-b', ['id', 'title']);
    const results = await pipe.exec();

    expect(results.every(([err]) => err === null)).toBe(true);
    expect(results[0][1]).toEqual({ id: 'doc-a', title: '校园手册' });
    expect(results[1][1]).toEqual({ id: 'doc-b', title: '手册B' });
  });
});
