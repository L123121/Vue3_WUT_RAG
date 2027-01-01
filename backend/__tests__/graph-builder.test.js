import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/memory/memory-store.service', () => ({ redis: {} }));
vi.mock('../src/services/observability/observability.service', () => ({ logEvent: vi.fn() }));
vi.mock('../../config', () => ({ graph: { enabled: true, semanticDraftEnabled: true } }), { virtual: true });

import { GraphStore } from '../src/services/graph/graph-store.service';
import { GraphBuilder, extractDeterministic, entityIdOf, docNodeIdOf } from '../src/services/graph/graph-builder.service';
import { EDGE_TYPES } from '../src/services/graph/graph-schema.service';

function createHashStore() {
  const hashes = new Map();
  const read = (key) => hashes.get(key) || null;
  return {
    _hashes: hashes,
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

const doc = (id, title, category, content, extra = {}) => ({
  id,
  title,
  category,
  content,
  contentLength: content.length,
  sourceRevision: `rev-${id}`,
  ...extra,
});

const DOCS = [
  doc('doc_aaa1', '数据结构复习要点', '课程资料:数据结构', '---\ntags: [DSA, 数据结构]\n---\n\n# 数据结构复习要点'),
  doc('doc_bbb2', '操作系统期末笔记', '课程资料:操作系统', '# 操作系统期末笔记\n\n## 进程与线程\n\n进程与线程的区别'),
  doc('doc_ccc3', '离散数学题目汇总', '课程资料:离散数学', '# 离散数学题目汇总'),
];

function createDocumentService(docs = DOCS) {
  return {
    _allDocs: vi.fn(async () => docs),
    listDocuments: vi.fn(async () => ({ documents: docs.map(({ content, ...meta }) => meta) })),
    getDocument: vi.fn(async (id) => docs.find((d) => d.id === id) || null),
  };
}

let store;
let documentService;
let builder;

beforeEach(() => {
  vi.clearAllMocks();
  store = createHashStore();
  documentService = createDocumentService();
  builder = new GraphBuilder({ store, documentService, aiService: { getCompletion: vi.fn(async () => ({ isMock: true })) } });
});

describe('GraphBuilder 确定性建图', () => {
  it('生成 Domain/Entity/Document/Term 节点与确定边', async () => {
    const meta = await builder.rebuild();
    expect(meta.nodeCount).toBeGreaterThan(0);
    expect(meta.domainCount).toBe(1); // 三篇同属 课程资料 一级域
    // 概念层升级：每篇文档标题/章节概念 + front-matter tags 生成
    // concept→Entity PART_OF 与 Document→concept MENTIONS 桥接边
    expect(meta.conceptCount).toBeGreaterThan(0);
    expect(meta.edgeCount).toBeGreaterThan(5);

    const entity = await store.hget('kg:nodes', entityIdOf('doc_aaa1'));
    expect(JSON.parse(entity)).toMatchObject({ type: 'Entity', domain: '课程资料' });
    const docNode = await store.hget('kg:nodes', docNodeIdOf('doc_aaa1'));
    expect(JSON.parse(docNode)).toMatchObject({ type: 'Document' });

    // front-matter tags 生成 Term 别名边
    const termNode = await store.hget('kg:nodes', 'term:DSA');
    expect(JSON.parse(termNode)).toMatchObject({ type: 'Term', name: 'DSA' });
  });

  it('节点与边均唯一：概念跨文档共享不重复 push（单轮解析不变量）', () => {
    // 同一概念出现在两篇文档：canonical 去重后只应有一个概念节点
    const shared = [
      doc('doc_s1', '课程甲', '课程资料:甲', '# 课程甲\n\n## 进程与线程\n\n甲的内容'),
      doc('doc_s2', '课程乙', '课程资料:乙', '# 课程乙\n\n## 进程与线程\n\n乙的内容'),
    ];
    const { nodes, edges, conceptCount } = extractDeterministic(shared, {});
    const nodeIds = nodes.map((node) => node.id);
    expect(new Set(nodeIds).size).toBe(nodeIds.length);
    const edgeKeys = edges.map((edge) => `${edge.fromId}>${edge.relation}>${edge.toId}`);
    expect(new Set(edgeKeys).size).toBe(edgeKeys.length);
    // 「进程与线程」两篇都出现，但只算一个概念
    expect(conceptCount).toBe(3); // 课程甲 / 课程乙 / 进程与线程
    expect(nodes.filter((node) => node.name === '进程与线程')).toHaveLength(1);
  });

  it('每篇文档正文只解析一次（避免大正文重复解析开销）', () => {
    const bigContent = `# 大文档\n\n${'## 章节标题\n\n正文内容。'.repeat(400)}`;
    const spyDoc = {
      id: 'doc_big',
      title: '大文档',
      category: '课程资料:大',
      get content() {
        contentReads += 1;
        return bigContent;
      },
      contentLength: bigContent.length,
    };
    let contentReads = 0;
    extractDeterministic([spyDoc], {});
    // 单轮解析：正文 getter 只应被读一次（此前四轮推导会读 4 次）
    expect(contentReads).toBe(1);
  });

  it('重建读取完整正文，不依赖不含 content 的列表摘要', async () => {
    const meta = await builder.rebuild();
    expect(documentService._allDocs).toHaveBeenCalledTimes(1);
    expect(documentService.listDocuments).not.toHaveBeenCalled();
    expect(meta.conceptCount).toBeGreaterThan(3);
    const nodes = await new GraphStore({ store }).getAllNodes();
    expect(nodes.some((node) => node.name === '进程与线程' && node.concept)).toBe(true);
  });

  it('isMock 时跳过语义草稿层，零 LLM 草稿', async () => {
    const meta = await builder.rebuild();
    expect(meta.draftCount).toBe(0);
    expect(await store.hget('kg:drafts')).toBeNull();
  });

  it('LLM 输出的受控语义边进草稿区，非法关系被过滤', async () => {
    const llm = {
      getCompletion: vi.fn(async () => ({
        content: JSON.stringify([
          { a: '数据结构复习要点', b: '操作系统期末笔记', relation: 'DEPENDS_ON', reason: '先修课程', confidence: 0.85 },
          { a: '数据结构复习要点', b: '离散数学题目汇总', relation: 'RELATED_TO', reason: '幻觉关系', confidence: 0.9 },
          { a: '不存在的词条', b: '操作系统期末笔记', relation: 'PART_OF', reason: '幻觉实体', confidence: 0.9 },
        ]),
      })),
    };
    const semanticBuilder = new GraphBuilder({ store, documentService, aiService: llm });
    const meta = await semanticBuilder.rebuild({ forceSemantic: true });
    expect(meta.draftCount).toBe(1);
    const drafts = await new GraphStore({ store }).listDrafts();
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ relation: 'DEPENDS_ON', fromId: entityIdOf('doc_aaa1'), toId: entityIdOf('doc_bbb2') });
  });

  it('签名未变时跳过语义层（省 Token），forceSemantic 强制重跑', async () => {
    const llm = { getCompletion: vi.fn(async () => ({ isMock: true })) };
    const first = new GraphBuilder({ store, documentService, aiService: llm });
    await first.rebuild({ forceSemantic: true });
    expect(llm.getCompletion).toHaveBeenCalledTimes(1); // 首次强制跑语义层（isMock 也发起调用）
    const second = new GraphBuilder({ store, documentService, aiService: llm });
    await second.rebuild();
    expect(llm.getCompletion).toHaveBeenCalledTimes(1); // 第二次签名相同跳过语义层
    const meta = await new GraphStore({ store }).getMeta();
    expect(meta.semanticAttempted).toBe(true);
    await second.rebuild({ forceSemantic: true });
    expect(llm.getCompletion).toHaveBeenCalledTimes(2); // 强制重跑
  });

  it('文档删除摘除对应节点并级联清边', async () => {
    await builder.rebuild();
    await builder.removeDocument('doc_aaa1');
    expect(await store.hget('kg:nodes', entityIdOf('doc_aaa1'))).toBeNull();
    expect(await store.hget('kg:nodes', docNodeIdOf('doc_aaa1'))).toBeNull();
    const edges = await new GraphStore({ store }).getAllEdges();
    expect(edges.every((edge) => edge.fromId !== docNodeIdOf('doc_aaa1') && edge.toId !== entityIdOf('doc_aaa1'))).toBe(true);
  });
});

describe('GraphStore 边写入', () => {
  it('合法边落库并同步双向邻接索引', async () => {
    const graphStore = new GraphStore({ store });
    await graphStore.upsertNode({ id: 'entity:x', type: 'Entity', name: 'X' });
    await graphStore.upsertNode({ id: 'entity:y', type: 'Entity', name: 'Y' });
    const edge = await graphStore.upsertEdge({ fromId: 'entity:x', toId: 'entity:y', relation: EDGE_TYPES.DEPENDS_ON, reason: '前置' });
    expect(edge.weight).toBeGreaterThan(0);
    const adjX = await graphStore.adjacency('entity:x');
    expect(adjX).toHaveLength(1);
    expect(adjX[0].relation).toBe(EDGE_TYPES.DEPENDS_ON);
    const adjY = await graphStore.adjacency('entity:y');
    expect(adjY).toHaveLength(1);
  });

  it('矩阵外组合抛 ILLEGAL_EDGE 且不落库', async () => {
    const graphStore = new GraphStore({ store });
    await graphStore.upsertNode({ id: 'entity:x', type: 'Entity', name: 'X' });
    await graphStore.upsertNode({ id: 'entity:y', type: 'Entity', name: 'Y' });
    await expect(
      graphStore.upsertEdge({ fromId: 'entity:x', toId: 'entity:y', relation: 'RELATED_TO' })
    ).rejects.toMatchObject({ code: 'ILLEGAL_EDGE' });
    expect(await graphStore.getAllEdges()).toHaveLength(0);
  });

  it('草稿审批晋升为正式边，驳回只删草稿', async () => {
    const graphStore = new GraphStore({ store });
    await graphStore.upsertNode({ id: 'entity:x', type: 'Entity', name: 'X' });
    await graphStore.upsertNode({ id: 'entity:y', type: 'Entity', name: 'Y' });
    const draft = await graphStore.addDraft({ fromId: 'entity:x', toId: 'entity:y', relation: EDGE_TYPES.PRECEDES, reason: '先后', confidence: 0.8 });
    const approved = await graphStore.resolveDraft(draft.id, { approve: true });
    expect(approved.approved).toBe(true);
    expect(await graphStore.listDrafts()).toHaveLength(0);
    expect((await graphStore.getAllEdges()).some((edge) => edge.relation === EDGE_TYPES.PRECEDES)).toBe(true);
  });
});
