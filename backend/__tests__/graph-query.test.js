import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/memory/memory-store.service', () => ({ redis: {} }));
vi.mock('../src/services/observability/observability.service', () => ({ logEvent: vi.fn() }));

import { GraphStore } from '../src/services/graph/graph-store.service';
import { anchor, explore, intentWeights } from '../src/services/graph/graph-query.service';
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
  await graph.upsertNode({ id: 'domain:course', type: 'Domain', name: '课程资料' });
  await graph.upsertNode({ id: 'entity:ds', type: 'Entity', name: '数据结构', domain: '课程资料', docId: 'doc_ds' });
  await graph.upsertNode({ id: 'entity:db', type: 'Entity', name: '数据库原理', domain: '课程资料', docId: 'doc_db' });
  await graph.upsertNode({ id: 'entity:os', type: 'Entity', name: '操作系统', domain: '课程资料', docId: 'doc_os' });
  await graph.upsertNode({ id: 'entity:algo', type: 'Entity', name: '算法设计', domain: '课程资料', docId: 'doc_algo' });
  await graph.upsertNode({ id: 'term:dsa', type: 'Term', name: 'DSA' });
  await graph.upsertEdge({ fromId: 'entity:ds', toId: 'term:dsa', relation: EDGE_TYPES.HAS_ALIAS });
  await graph.upsertEdge({ fromId: 'entity:algo', toId: 'entity:ds', relation: EDGE_TYPES.DEPENDS_ON, reason: '先修' });
  await graph.upsertEdge({ fromId: 'entity:os', toId: 'entity:ds', relation: EDGE_TYPES.DIFFERS_FROM, reason: '易混课程', weight: 0.9 });
  await graph.upsertEdge({ fromId: 'entity:os', toId: 'entity:db', relation: EDGE_TYPES.DEPENDS_ON, reason: '需要数据库', weight: 0.7 });
  await graph.upsertEdge({ fromId: 'entity:db', toId: 'entity:ds', relation: EDGE_TYPES.PRECEDES, reason: '先学数据结构', weight: 0.6 });
}

beforeEach(async () => {
  vi.clearAllMocks();
  store = createHashStore();
  await seedGraph();
});

describe('三态锚定', () => {
  it('唯一命中 → found', async () => {
    const result = await anchor(graph, '数据库原理');
    expect(result.state).toBe('found');
    expect(result.anchor.node.id).toBe('entity:db');
  });

  it('别名命中（HAS_ALIAS）→ found 且标注 via=alias', async () => {
    const result = await anchor(graph, 'DSA');
    expect(result.state).toBe('found');
    expect(result.anchor.node.id).toBe('entity:ds');
    expect(result.anchor.via).toBe('alias');
  });

  it('多候选 → ambiguous 并给消歧卡片', async () => {
    const result = await anchor(graph, '数据'); // 同时弱命中 数据结构/数据库原理
    expect(result.state).toBe('ambiguous');
    expect(result.candidates.length).toBeGreaterThanOrEqual(2);
    expect(result.candidates[0].node.name).toContain('数据');
  });

  it('盲区 → not_found 硬拒答（不给候选）', async () => {
    const result = await anchor(graph, '量子计算导论');
    expect(result.state).toBe('not_found');
    expect(result.candidates).toHaveLength(0);
  });
});

describe('意图加权', () => {
  it('区别类问题加权 DIFFERS_FROM', () => {
    const weights = intentWeights('数据结构和操作系统有什么区别');
    expect(weights[EDGE_TYPES.DIFFERS_FROM]).toBeGreaterThan(1);
  });
  it('原因类问题加权 RATIONAL_FOR', () => {
    expect(intentWeights('为什么要先学数据结构')[EDGE_TYPES.RATIONAL_FOR]).toBeGreaterThan(1);
  });
  it('普通问题不加权', () => {
    expect(intentWeights('数据结构是什么')).toEqual({});
  });
});

describe('多跳探索', () => {
  it('1 跳全取强边（不含 MENTIONS）', async () => {
    const result = await explore(graph, ['entity:os'], { query: '操作系统', maxHops: 1 });
    const names = result.nodes.map((item) => item.node.name);
    expect(names).toContain('数据结构'); // DIFFERS_FROM 出边
    expect(names).toContain('数据库原理'); // DEPENDS_ON 出边
  });

  it('2 跳按 relScore 过滤：algo → ds → db 链路，无词面相似的 2 跳节点被滤除', async () => {
    // 查询与"数据库原理"词面相似 → 2 跳 sim 过滤通过；"先学"触发 PRECEDES 加权
    const result = await explore(graph, ['entity:algo'], { query: '算法设计 数据库原理 先学哪个', maxHops: 2 });
    const names = result.nodes.map((item) => item.node.name);
    expect(names).toContain('数据结构'); // 1 跳 DEPENDS_ON 强边全取
    expect(names).toContain('数据库原理'); // 2 跳经由 ds 的 PRECEDES（入边）
    const db = result.nodes.find((item) => item.node.name === '数据库原理');
    expect(db.path).toHaveLength(2);
    expect(db.path.map((step) => step.relation)).toEqual([EDGE_TYPES.DEPENDS_ON, EDGE_TYPES.PRECEDES]);
    expect(db.path[0].direction).toBe('out');
    expect(db.path[1].direction).toBe('in');
    // HAS_ALIAS 指向的 Term 不进遍历结果
    expect(names).not.toContain('DSA');
  });

  it('2 跳节点与查询零词面相似时被 relScore 过滤', async () => {
    const result = await explore(graph, ['entity:db'], { query: '数据库原理', maxHops: 2 });
    const names = result.nodes.map((item) => item.node.name);
    expect(names).toContain('数据结构'); // 1 跳全取不受 sim 影响
    // 算法设计与"数据库原理"零词面相似 → 2 跳 relScore=0 被过滤
    expect(names).not.toContain('算法设计');
  });

  it('低置信草稿边不参与遍历', async () => {
    await graph.upsertEdge({ fromId: 'entity:os', toId: 'entity:algo', relation: EDGE_TYPES.DIFFERS_FROM, confidence: 0.4 });
    const result = await explore(graph, ['entity:os'], { query: '操作系统', maxHops: 1 });
    expect(result.nodes.map((item) => item.node.name)).not.toContain('算法设计');
  });
});
