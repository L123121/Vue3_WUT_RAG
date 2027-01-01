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
  await graph.upsertNode({ id: 'doc:doc_os', type: 'Document', name: '操作系统期末复习笔记', docId: 'doc_os' });
  await graph.upsertNode({ id: 'concept:进程与线程', type: 'Entity', name: '进程与线程', domain: '专业课程', concept: true });
  await graph.upsertEdge({ fromId: 'concept:进程与线程', toId: 'entity:doc_os', relation: EDGE_TYPES.PART_OF });
  await graph.upsertEdge({ fromId: 'doc:doc_os', toId: 'concept:进程与线程', relation: EDGE_TYPES.MENTIONS });
  await graph.setMeta({ signature: 'sig1', builtAt: '2026-12-26T01:00:00Z' });
}

beforeEach(async () => {
  vi.clearAllMocks();
  store = createHashStore();
  await seedGraph();
});

describe('chatStream 图谱闸门集成', () => {
  it('图谱命中 → sourceKind=graph，SSE 含 retrieval/sources/content 事件', async () => {
    const { RagService } = require('../src/services/rag/rag.service');
    const aiService = {
      getCompletionStream: async function* () {
        yield { content: '进程是资源分配单位，线程是调度单位。', done: false };
        yield { content: '', done: true, usage: { prompt_tokens: 100, completion_tokens: 20 } };
      },
    };
    const rag = new RagService(aiService);
    rag.documentService = {
      hasDocuments: vi.fn(async () => true),
      getDocument: vi.fn(async (id) => ({
        id, title: '操作系统期末复习笔记', category: '专业课程',
        content: '# 操作系统\n\n## 进程与线程\n\n进程是资源分配单位。', sourceRevision: 'rev1',
      })),
    };
    // 强制走图谱闸门（绕过 Wiki/Qdrant）
    rag._tryWikiPipeline = vi.fn(async () => null);
    rag._runRAGPipeline = vi.fn(async () => null);
    // 注入图谱 store（测试隔离：用 seed 好的 store）
    const { tryGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
    const originalTry = tryGraphPipeline;
    // 直接 mock _tryGraphPipeline 返回图谱管道
    rag._tryGraphPipeline = vi.fn(async () => {
      const { buildGraphPipeline } = require('../src/services/rag/rag-graph-gate.service');
      return buildGraphPipeline(graph, '进程与线程的区别', { documentService: rag.documentService, maxContextLength: 6000 });
    });

    const events = [];
    for await (const event of rag.chatStream('进程与线程的区别', [], { route: 'graph' })) {
      events.push(event);
    }

    const types = events.map((e) => e.type);
    expect(types).toContain('retrieval');
    expect(types).toContain('sources');
    expect(types).toContain('content');
    expect(rag._tryGraphPipeline).toHaveBeenCalledOnce();
    expect(rag._runRAGPipeline).not.toHaveBeenCalled();
    expect(rag._tryWikiPipeline).not.toHaveBeenCalled();
    const sourcesEvent = events.find((e) => e.type === 'sources');
    expect(sourcesEvent.sources.length).toBeGreaterThan(0);
    expect(sourcesEvent.sources[0].sourceType).toBe('graph');
    expect(sourcesEvent.sources[0].graphConcept).toBe('进程与线程');
    const retrievalEvent = events.find((e) => e.type === 'retrieval');
    expect(retrievalEvent.retrieval.mode).toBe('graph_navigation');
    const traceEvent = events.find((event) => event.type === 'trace');
    expect(traceEvent.trace.retrieval).toMatchObject({ mode: 'graph_navigation', sourceType: 'graph' });
    expect(traceEvent.trace.outcome).toMatchObject({ sourceKind: 'graph', graphState: 'found', graphAnchor: '进程与线程' });
    // 内容流式输出
    const contentEvents = events.filter((e) => e.type === 'content' && !e.done);
    expect(contentEvents.some((e) => e.content.includes('进程'))).toBe(true);
    // 最终 done 事件
    const doneEvent = events.find((e) => e.type === 'content' && e.done);
    expect(doneEvent).toBeDefined();
  });

  it('图谱未命中 → 透明降级到 Wiki/Qdrant（不硬拒答）', async () => {
    const { RagService } = require('../src/services/rag/rag.service');
    const aiService = {
      getCompletionStream: async function* () {
        yield { content: '这是 Wiki 回答。', done: false };
        yield { content: '', done: true };
      },
    };
    const rag = new RagService(aiService);
    rag.documentService = {
      hasDocuments: vi.fn(async () => true),
      getDocument: vi.fn(async () => null),
    };
    // Wiki 管道有结果
    rag._tryWikiPipeline = vi.fn(async () => ({
      context: '【文档 1】校园百科\n校训内容',
      sources: [{ id: 'wiki-1', docId: 'wiki-1', title: '校园百科', sourceType: 'wiki' }],
      topChunks: [{ id: 'wiki-1', text: '校训内容' }],
      retrieval: { mode: 'wiki_navigation' },
      questionType: 'factual',
      hasReliableCandidates: true,
      sourceKind: 'wiki',
    }));
    // 图谱未命中（盲区查询）
    rag._tryGraphPipeline = vi.fn(async () => null);
    rag._runRAGPipeline = vi.fn(async () => null);

    const events = [];
    for await (const event of rag.chatStream('武汉理工大学的校训是什么', [], {})) {
      events.push(event);
    }

    const types = events.map((e) => e.type);
    expect(types).toContain('sources');
    const sourcesEvent = events.find((e) => e.type === 'sources');
    expect(sourcesEvent.sources[0].sourceType).toBe('wiki');
    const contentEvents = events.filter((e) => e.type === 'content' && !e.done);
    expect(contentEvents.some((e) => e.content.includes('Wiki 回答'))).toBe(true);
  });

  it('graph 路由未命中 → 即使 Wiki 有结果也回退 Qdrant，并记录回退状态', async () => {
    const { RagService } = require('../src/services/rag/rag.service');
    const aiService = {
      getCompletionStream: async function* () {
        yield { content: 'Qdrant 全文回答。', done: false };
        yield { content: '', done: true };
      },
    };
    const rag = new RagService(aiService);
    rag.documentService = { hasDocuments: vi.fn(async () => true), getDocument: vi.fn(async () => null) };
    rag._tryGraphPipeline = vi.fn(async () => null);
    rag._tryWikiPipeline = vi.fn(async () => ({
      context: 'Wiki 校训', sources: [{ id: 'wiki-1', title: '校园百科', sourceType: 'wiki' }],
      topChunks: [], retrieval: { mode: 'wiki_navigation' }, questionType: 'factual',
      hasReliableCandidates: true, sourceKind: 'wiki',
    }));
    rag._runRAGPipeline = vi.fn(async (_message, _history, options) => {
      const pipeline = {
        context: 'Qdrant 校训原文', sources: [{ id: 'doc-1', title: '校训文件', sourceType: 'rag' }],
        topChunks: [], retrieval: { mode: 'hybrid' }, questionType: 'factual',
        hasReliableCandidates: true, sourceKind: 'rag',
      };
      if (typeof options?.onEvent === 'function') {
        options.onEvent({ type: 'sources', sources: pipeline.sources });
      }
      return pipeline;
    });

    const events = [];
    for await (const event of rag.chatStream('校训原文', [], { route: 'graph' })) events.push(event);
    expect(rag._tryGraphPipeline).toHaveBeenCalledOnce();
    expect(rag._runRAGPipeline).toHaveBeenCalledOnce();
    expect(rag._tryWikiPipeline).toHaveBeenCalledOnce();
    expect(events.find((event) => event.type === 'sources').sources[0].sourceType).toBe('rag');
    expect(events.find((event) => event.type === 'retrieval').retrieval).toMatchObject({
      graphRequested: true,
      graphFallback: 'not_found',
    });
  });

  it('graph ambiguous → Qdrant 主检索 plus graph_aux，不硬猜', async () => {
    const { RagService } = require('../src/services/rag/rag.service');
    const aiService = {
      getCompletionStream: async function* () {
        yield { content: '消歧辅助回答。', done: false };
        yield { content: '', done: true };
      },
    };
    const rag = new RagService(aiService);
    rag.documentService = { hasDocuments: vi.fn(async () => true), getDocument: vi.fn(async () => null) };
    rag._tryGraphPipeline = vi.fn(async () => ({
      state: 'ambiguous',
      candidates: [{ id: 'concept:a', name: '概念A', domain: '课程', score: 0.8 }],
      candidateDocs: [{ docId: 'doc_aux', title: '辅助文档', domain: '课程', weight: 0.8, conceptName: '概念A' }],
      hasReliableCandidates: false,
    }));
    rag._tryWikiPipeline = vi.fn(async () => null);
    rag._runRAGPipeline = vi.fn(async (_message, _history, options) => {
      const pipeline = {
        context: 'Qdrant 主结果', sources: [{ id: 'doc_main', title: '主文档', sourceType: 'rag' }],
        topChunks: [], retrieval: { mode: 'hybrid' }, questionType: 'factual',
        hasReliableCandidates: true, sourceKind: 'rag',
      };
      options?.onEvent?.({ type: 'retrieval', retrieval: pipeline.retrieval });
      options?.onEvent?.({ type: 'sources', sources: pipeline.sources });
      return pipeline;
    });

    const events = [];
    for await (const event of rag.chatStream('概念A是什么', [], { route: 'graph' })) events.push(event);
    expect(rag._runRAGPipeline).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === 'sources').at(-1).sources.map((source) => source.sourceType)).toEqual(['rag', 'graph_aux']);
    expect(events.filter((event) => event.type === 'retrieval').at(-1).retrieval).toMatchObject({
      graphRequested: true,
      graphFallback: 'ambiguous',
      graphAmbiguous: ['概念A'],
    });
    expect(events.find((event) => event.type === 'trace').trace.retrieval).toMatchObject({
      graphRequested: true,
      graphFallback: 'ambiguous',
    });
  });

  it('graph 全未命中 → Qdrant 回退且不硬拒答', async () => {
    const { RagService } = require('../src/services/rag/rag.service');
    const aiService = {
      getCompletionStream: async function* () {
        yield { content: '降级回答。', done: false };
        yield { content: '', done: true };
      },
    };
    const rag = new RagService(aiService);
    rag.documentService = { hasDocuments: vi.fn(async () => true), getDocument: vi.fn(async () => null) };
    rag._tryGraphPipeline = vi.fn(async () => null);
    rag._tryWikiPipeline = vi.fn(async () => null);
    rag._runRAGPipeline = vi.fn(async () => null);

    const events = [];
    for await (const event of rag.chatStream('任意问题', [], { route: 'graph' })) {
      events.push(event);
    }

    const types = events.map((e) => e.type);
    expect(types).toContain('content');
    expect(rag._runRAGPipeline).toHaveBeenCalledOnce();
    const contentEvents = events.filter((e) => e.type === 'content' && !e.done);
    expect(contentEvents.some((e) => e.content === rag._buildNoReliableSourcesReply())).toBe(true);
  });

  it('localSearchChat graph found 与流式使用同一图谱元数据', async () => {
    const { RagService } = require('../src/services/rag/rag.service');
    const aiService = { getCompletion: vi.fn(async () => ({ content: '非流式图谱回答', model: 'test' })) };
    const rag = new RagService(aiService);
    rag.documentService = {
      hasDocuments: vi.fn(async () => true),
      getDocument: vi.fn(async (id) => ({ id, title: '操作系统', category: '课程', content: '进程与线程正文', sourceRevision: 'rev' })),
    };
    rag._tryWikiPipeline = vi.fn(async () => null);
    rag._runRAGPipeline = vi.fn(async () => null);
    rag._tryGraphPipeline = vi.fn(async () => ({
      state: 'found', sourceKind: 'graph', context: '图谱正文', sources: [{ docId: 'doc_os', title: '操作系统', sourceType: 'graph' }],
      topChunks: [], retrieval: { mode: 'graph_navigation', sourceType: 'graph', anchor: '进程与线程' },
      graphGate: { state: 'found', anchor: '进程与线程' }, questionType: 'factual',
      rewrittenQuery: '进程与线程', hasReliableCandidates: true,
    }));

    const result = await rag.localSearchChat('进程与线程', [], {
      route: 'graph',
      graphRoute: { provider: 'jev', intent: 'graph_query', confidence: 0.93 },
    });
    expect(result.retrieval).toMatchObject({
      mode: 'graph_navigation',
      graphRoute: { provider: 'jev', intent: 'graph_query', confidence: 0.93 },
    });
    expect(result.trace.retrieval).toMatchObject({ mode: 'graph_navigation' });
    expect(result.trace.outcome).toMatchObject({ sourceKind: 'graph', graphState: 'found' });
    expect(rag._runRAGPipeline).not.toHaveBeenCalled();
  });

  it('rag 路由强制 Qdrant，即使图谱 found 也不调用图谱', async () => {
    const { RagService } = require('../src/services/rag/rag.service');
    const rag = new RagService({
      getCompletionStream: async function* () {
        yield { content: 'Qdrant 原文回答', done: false };
        yield { content: '', done: true };
      },
    });
    rag.documentService = { hasDocuments: vi.fn(async () => true), getDocument: vi.fn(async () => null) };
    rag._tryGraphPipeline = vi.fn(async () => ({
      state: 'found', context: '错误图谱正文', sources: [{ docId: 'wrong', title: '错误文档', sourceType: 'graph' }],
      topChunks: [], retrieval: { mode: 'graph_navigation' }, graphGate: { state: 'found' },
      questionType: 'factual', rewrittenQuery: '原文', hasReliableCandidates: true,
    }));
    rag._tryWikiPipeline = vi.fn(async () => null);
    rag._runRAGPipeline = vi.fn(async (_message, _history, options) => {
      const pipeline = {
        context: 'Qdrant 原文', sources: [{ docId: 'correct', title: '正确文档', sourceType: 'rag' }],
        topChunks: [], retrieval: { mode: 'hybrid' }, questionType: 'factual',
        rewrittenQuery: '原文', hasReliableCandidates: true, sourceKind: 'rag',
      };
      options?.onEvent?.({ type: 'retrieval', retrieval: pipeline.retrieval });
      options?.onEvent?.({ type: 'sources', sources: pipeline.sources });
      return pipeline;
    });

    const events = [];
    for await (const event of rag.chatStream('第 20 页原文', [], { route: 'rag', graphGate: false })) events.push(event);
    expect(rag._tryGraphPipeline).not.toHaveBeenCalled();
    expect(rag._runRAGPipeline).toHaveBeenCalledOnce();
    expect(events.find((event) => event.type === 'sources').sources[0].docId).toBe('correct');
    expect(events.find((event) => event.type === 'trace').trace.retrieval).not.toHaveProperty('graphRequested');
  });

  it('图谱闸门异常 → 静默降级到 Qdrant', async () => {
    const { RagService } = require('../src/services/rag/rag.service');
    const aiService = {
      getCompletionStream: async function* () {
        yield { content: '异常降级回答。', done: false };
        yield { content: '', done: true };
      },
    };
    const rag = new RagService(aiService);
    rag.documentService = { hasDocuments: vi.fn(async () => true), getDocument: vi.fn(async () => null) };
    rag._tryGraphPipeline = vi.fn(async () => { throw new Error('图谱存储连接失败'); });
    rag._tryWikiPipeline = vi.fn(async () => null);
    rag._runRAGPipeline = vi.fn(async () => null);

    const events = [];
    for await (const event of rag.chatStream('任意问题', [], { route: 'graph' })) {
      events.push(event);
    }

    expect(rag._runRAGPipeline).toHaveBeenCalledOnce();
    expect(events.filter((e) => e.type === 'content' && !e.done).some((e) => e.content === rag._buildNoReliableSourcesReply())).toBe(true);
    expect(events.find((event) => event.type === 'trace').trace.retrieval).toMatchObject({
      graphRequested: true,
      graphFallback: 'error',
    });
  });
});
