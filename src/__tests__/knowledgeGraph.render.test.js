import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import KnowledgeGraph from '../views/KnowledgeGraph.vue';
import * as graphApi from '../api/graph.js';

vi.mock('../api/graph.js', () => ({
  getGraphOverview: vi.fn(),
  anchorGraphQuery: vi.fn(),
  exploreGraphNode: vi.fn(),
  rebuildGraph: vi.fn(),
  resolveGraphDraft: vi.fn(),
}));

const overviewPayload = () => ({
  success: true,
  data: {
    meta: {
      builtAt: '2026-12-26T01:00:00Z', signature: 'sig1', documentCount: 3,
      domainCount: 1, entityCount: 3, termCount: 1, edgeCount: 3, draftCount: 1,
    },
    domains: [{ id: 'domain:课程资料', name: '课程资料' }],
    entities: [
      { id: 'entity:doc_aaa1', name: '数据结构', domain: '课程资料', docId: 'doc_aaa1', visible: true },
      { id: 'entity:doc_bbb2', name: '操作系统', domain: '课程资料', docId: 'doc_bbb2', visible: true },
    ],
    terms: [{ id: 'term:DSA', name: 'DSA' }],
    edges: [{ id: 'e1', fromId: 'entity:doc_aaa1', toId: 'term:DSA', relation: 'HAS_ALIAS', weight: 1, reason: '', origin: 'parse', confidence: 1 }],
    drafts: [{
      id: 'draft_1', fromId: 'entity:doc_aaa1', toId: 'entity:doc_bbb2',
      fromName: '数据结构', toName: '操作系统', relation: 'DEPENDS_ON', reason: '先修课程', confidence: 0.85,
    }],
  },
});

const flushAll = async () => { await flushPromises(); await new Promise((resolve) => setTimeout(resolve, 0)); await flushPromises(); };

let wrapper;
const mountView = async () => {
  wrapper = mount(KnowledgeGraph, { global: { plugins: [createPinia()] } });
  await flushAll();
  return wrapper;
};

beforeEach(() => {
  vi.clearAllMocks();
  graphApi.getGraphOverview.mockImplementation(async () => overviewPayload());
  graphApi.anchorGraphQuery.mockResolvedValue({ success: true, data: { state: 'not_found', query: 'x', message: '未命中' } });
  graphApi.exploreGraphNode.mockResolvedValue({ success: true, data: { anchor: {}, nodes: [] } });
  graphApi.rebuildGraph.mockResolvedValue({ success: true, message: '知识图谱重建完成' });
  graphApi.resolveGraphDraft.mockResolvedValue({ success: true, message: '草稿已晋升为正式关系' });
});
afterEach(() => { wrapper?.unmount(); });

describe('KnowledgeGraph 三态呈现', () => {
  it('默认态展示统计卡片与按域实体入口', async () => {
    const view = await mountView();
    expect(view.text()).toContain('知识图谱');
    expect(view.text()).toContain('实体（词条）');
    expect(view.text()).toContain('课程资料');
    expect(view.text()).toContain('数据结构');
    // 管理员未登录（默认 pinia 无 admin）时不显示草稿队列
    expect(view.text()).not.toContain('人工门禁');
  });

  it('not_found 诚实拒答：显示图谱未命中提示', async () => {
    const view = await mountView();
    graphApi.anchorGraphQuery.mockResolvedValueOnce({
      success: true,
      data: { state: 'not_found', query: '量子计算', message: '图谱中没有找到匹配概念' },
    });
    await view.find('input[type="search"]').setValue('量子计算');
    await view.find('form, button.bg-violet-600').trigger('keydown.enter');
    await view.find('input[type="search"]').trigger('keydown.enter');
    await flushAll();
    expect(view.text()).toContain('图谱未命中');
    expect(graphApi.anchorGraphQuery).toHaveBeenCalledWith('量子计算');
  });

  it('found 态渲染锚点与 SVG 关系图', async () => {
    const view = await mountView();
    graphApi.anchorGraphQuery.mockResolvedValueOnce({
      success: true,
      data: {
        state: 'found', query: '数据结构',
        anchor: { id: 'entity:doc_aaa1', name: '数据结构', type: 'Entity', domain: '课程资料', score: 0.92 },
        nodes: [{ node: { id: 'entity:doc_bbb2', name: '操作系统', type: 'Entity', domain: '课程资料' }, score: 0.8, path: [{ relation: 'DIFFERS_FROM', fromName: '操作系统', toName: '数据结构', weight: 0.95, reason: '易混', direction: 'in' }] }],
      },
    });
    await view.find('input[type="search"]').setValue('数据结构');
    await view.find('input[type="search"]').trigger('keydown.enter');
    await flushAll();
    expect(view.text()).toContain('关系图 · 锚点「数据结构」');
    expect(view.find('svg').exists()).toBe(true);
    expect(view.text()).toContain('锚定结果');
  });

  it('ambiguous 态渲染消歧候选卡片并可点选探索', async () => {
    const view = await mountView();
    graphApi.anchorGraphQuery.mockResolvedValueOnce({
      success: true,
      data: {
        state: 'ambiguous', query: '数据',
        candidates: [
          { id: 'entity:doc_aaa1', name: '数据结构', type: 'Entity', domain: '课程资料', score: 0.55 },
          { id: 'entity:doc_bbb2', name: '数据库原理', type: 'Entity', domain: '课程资料', score: 0.5 },
        ],
        message: '命中多个候选概念',
      },
    });
    await view.find('input[type="search"]').setValue('数据');
    await view.find('input[type="search"]').trigger('keydown.enter');
    await flushAll();
    expect(view.text()).toContain('命中多个候选概念');
    graphApi.exploreGraphNode.mockResolvedValueOnce({
      success: true,
      data: {
        anchor: { id: 'entity:doc_aaa1', name: '数据结构', type: 'Entity', domain: '课程资料' },
        nodes: [],
      },
    });
    const candidateButtons = view.findAll('button').filter((button) => button.text().includes('数据结构'));
    await candidateButtons[0].trigger('click');
    await flushAll();
    expect(graphApi.exploreGraphNode).toHaveBeenCalledWith('entity:doc_aaa1', { maxHops: 2, query: '数据结构' });
    expect(view.text()).toContain('关系图 · 锚点「数据结构」');
  });
});
