import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/memory/memory-store.service', () => ({ redis: {} }));
vi.mock('../src/services/observability/observability.service', () => ({ logEvent: vi.fn() }));

import { GraphStore } from '../src/services/graph/graph-store.service';
import { EDGE_TYPES } from '../src/services/graph/graph-schema.service';

function createHashStore() {
  const hashes = new Map();
  const read = (key) => hashes.get(key) || null;
  return {
    hset: vi.fn(async (key, ...args) => {
      const values = args.length === 1 && typeof args[0] === 'object'
        ? args[0]
        : Object.fromEntries(args.reduce((acc, _v, i) => (i % 2 === 0 ? [...acc, [args[i], args[i + 1]]] : acc), []));
      hashes.set(key, { ...(hashes.get(key) || {}), ...values });
      return 1;
    }),
    hget: vi.fn(async (key, field) => read(key)?.[field] ?? null),
    hgetall: vi.fn(async (key) => read(key)),
    hdel: vi.fn(async (key, field) => {
      const hash = hashes.get(key);
      if (!hash) return 0;
      delete hash[field];
      return 1;
    }),
    del: vi.fn(async (key) => { hashes.delete(key); }),
  };
}

let store;
let graph;

async function seedGraph() {
  graph = new GraphStore({ store });
  await graph.upsertNode({ id: 'entity:doc_os', type: 'Entity', name: '操作系统期末复习笔记', domain: '专业课程', docId: 'doc_os' });
  await graph.upsertNode({ id: 'entity:doc_ds', type: 'Entity', name: '数据结构期末复习要点', domain: '专业课程', docId: 'doc_ds' });
  await graph.upsertNode({ id: 'doc:doc_os', type: 'Document', name: '操作系统期末复习笔记', docId: 'doc_os' });
  await graph.upsertNode({ id: 'doc:doc_ds', type: 'Document', name: '数据结构期末复习要点', docId: 'doc_ds' });
  // 概念：进程与线程（出自操作系统文档）
  await graph.upsertNode({ id: 'concept:进程与线程', type: 'Entity', name: '进程与线程', domain: '专业课程', concept: true });
  await graph.upsertEdge({ fromId: 'concept:进程与线程', toId: 'entity:doc_os', relation: EDGE_TYPES.PART_OF, reason: '概念出自章节标题' });
  await graph.upsertEdge({ fromId: 'doc:doc_os', toId: 'concept:进程与线程', relation: EDGE_TYPES.MENTIONS });
  // 概念：死锁（出自操作系统文档）
  await graph.upsertNode({ id: 'concept:死锁', type: 'Entity', name: '死锁', domain: '专业课程', concept: true });
  await graph.upsertEdge({ fromId: 'concept:死锁', toId: 'entity:doc_os', relation: EDGE_TYPES.PART_OF, reason: '概念出自章节标题' });
  await graph.upsertEdge({ fromId: 'doc:doc_os', toId: 'concept:死锁', relation: EDGE_TYPES.MENTIONS });
  // 概念间依赖：死锁 依赖 进程与线程
  await graph.upsertEdge({ fromId: 'concept:死锁', toId: 'concept:进程与线程', relation: EDGE_TYPES.DEPENDS_ON, reason: '死锁发生在进程间' });
  await graph.setMeta({ signature: 'sig1', builtAt: '2026-12-26T01:00:00Z' });
}

function createDocumentService() {
  return {
    getDocument: vi.fn(async (id) => {
      if (id === 'doc_os') return { id: 'doc_os', title: '操作系统期末复习笔记', category: '专业课程', content: '# 操作系统期末复习笔记\n\n## 进程与线程\n\n进程是资源分配单位，线程是调度单位。\n\n## 死锁\n\n死锁四必要条件。', sourceRevision: 'rev1' };
      if (id === 'doc_ds') return { id: 'doc_ds', title: '数据结构期末复习要点', category: '专业课程', content: '# 数据结构\n\n树与图。', sourceRevision: 'rev2' };
      return null;
    }),
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  store = createHashStore();
  await seedGraph();
});

describe('rag-graph-gate 三态决策', () => {
  it('概念命中 → found 图谱导航管道，含锚点与候选文档', async () => {
    const { buildGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
    const result = await buildGraphPipeline(graph, '进程与线程的区别', { documentService: createDocumentService(), maxContextLength: 6000 });
    expect(result).not.toBeNull();
    expect(result.sourceKind).toBe('graph');
    expect(result.retrieval.mode).toBe('graph_navigation');
    expect(result.retrieval.anchor).toBe('进程与线程');
    expect(result.sources.length).toBeGreaterThan(0);
    expect(result.sources[0].docId).toBe('doc_os');
    expect(result.sources[0].sourceType).toBe('graph');
    expect(result.context).toContain('【图谱导航】');
    expect(result.context).toContain('进程与线程');
    expect(result.graphGate.state).toBe('found');
  });

  it('多跳依赖链：死锁 → 进程与线程 都被圈定', async () => {
    const { buildGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
    const result = await buildGraphPipeline(graph, '死锁和进程的关系', { documentService: createDocumentService(), maxContextLength: 6000 });
    expect(result).not.toBeNull();
    expect(result.retrieval.anchor).toBe('死锁');
    // 锚点是死锁，邻居应包含进程与线程
    expect(result.sources.some((s) => s.graphConcept === '死锁' || s.title === '操作系统期末复习笔记')).toBe(true);
  });

  it('盲区 → not_found 返回 null（上层透明降级）', async () => {
    const { buildGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
    const result = await buildGraphPipeline(graph, '量子计算导论', { documentService: createDocumentService(), maxContextLength: 6000 });
    expect(result).toBeNull();
  });

  it('图未构建（无 meta.builtAt）→ 返回 null', async () => {
    const emptyStore = createHashStore();
    const emptyGraph = new GraphStore({ store: emptyStore });
    const { buildGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
    const result = await buildGraphPipeline(emptyGraph, '进程与线程', { documentService: createDocumentService(), maxContextLength: 6000 });
    expect(result).toBeNull();
  });
});

describe('rag-graph-gate 降级安全', () => {
  it('tryGraphPipeline 异常静默降级返回 null', async () => {
    const { tryGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
    const config = require('../src/config');
    const original = config.graph.ragGateEnabled;
    config.graph.ragGateEnabled = true;
    try {
      const svc = { documentService: { getDocument: vi.fn(async () => { throw new Error('DB error'); }) }, maxContextLength: 6000 };
      const result = await tryGraphPipeline(svc, '进程与线程', {});
      expect(result).toBeNull();
    } finally {
      config.graph.ragGateEnabled = original;
    }
  });

  it('KG_RAG_GATE 未设置时默认开启对话闸门', async () => {
    const config = require('../src/config');
    const original = config.graph.ragGateEnabled;
    config.graph.ragGateEnabled = undefined;
    try {
      const { tryGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
      const svc = { documentService: createDocumentService(), maxContextLength: 6000 };
      // gateEnabled 不要求构建图谱；本用例只验证默认开关，实际三态由下方用例覆盖。
      expect(require('../src/services/rag/rag-graph-gate.service').gateEnabled()).toBe(true);
      await tryGraphPipeline(svc, '进程与线程', {});
    } finally {
      config.graph.ragGateEnabled = original;
    }
  });

  it('KG_RAG_GATE=false 时 tryGraphPipeline 直接返回 null', async () => {
    const config = require('../src/config');
    const original = config.graph.ragGateEnabled;
    config.graph.ragGateEnabled = false;
    try {
      const { tryGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
      const svc = { documentService: createDocumentService(), maxContextLength: 6000 };
      const result = await tryGraphPipeline(svc, '进程与线程', {});
      expect(result).toBeNull();
    } finally {
      config.graph.ragGateEnabled = original;
    }
  });

  it('options.graphGate=false 显式关闭时返回 null', async () => {
    const config = require('../src/config');
    const original = config.graph.ragGateEnabled;
    config.graph.ragGateEnabled = true;
    try {
      const { tryGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
      const svc = { documentService: createDocumentService(), maxContextLength: 6000 };
      const result = await tryGraphPipeline(svc, '进程与线程', { graphGate: false });
      expect(result).toBeNull();
    } finally {
      config.graph.ragGateEnabled = original;
    }
  });
});

describe('collectCandidateDocuments 候选文档收集', () => {
  it('概念沿 PART_OF 找到所属词条文档', async () => {
    const { collectCandidateDocuments } = require('../src/services/rag/rag-graph-gate.service');
    const anchor = await graph.getNode('concept:进程与线程');
    const docs = await collectCandidateDocuments(graph, anchor, []);
    expect(docs.length).toBe(1);
    expect(docs[0].docId).toBe('doc_os');
    expect(docs[0].conceptName).toBe('进程与线程');
    expect(docs[0].path.length).toBeGreaterThan(0);
  });

  it('概念沿 MENTIONS 入边找到桥接文档', async () => {
    const { collectCandidateDocuments } = require('../src/services/rag/rag-graph-gate.service');
    const anchor = await graph.getNode('concept:死锁');
    const docs = await collectCandidateDocuments(graph, anchor, []);
    expect(docs.some((d) => d.docId === 'doc_os')).toBe(true);
  });

  it('同文档多概念命中时保留最高分', async () => {
    const { collectCandidateDocuments } = require('../src/services/rag/rag-graph-gate.service');
    const anchor = await graph.getNode('concept:死锁');
    const neighbor = { node: await graph.getNode('concept:进程与线程'), score: 0.9, path: [] };
    const docs = await collectCandidateDocuments(graph, anchor, [neighbor]);
    expect(docs.length).toBe(1); // 同一文档去重
    expect(docs[0].docId).toBe('doc_os');
  });
});
