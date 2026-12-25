import { describe, expect, it } from 'vitest';
import { buildGraphView, layoutNodes, deriveEdges, truncateLabel } from '../utils/graphLayout.js';
import { relationMeta, typeMeta } from '../utils/graphMeta.js';

const anchor = { id: 'concept:死锁', name: '死锁', type: 'Entity', domain: '专业课程', score: 0.9 };
const step = (relation, fromName, toName, direction = 'out') => ({ relation, fromName, toName, weight: 0.8, reason: '理由', direction });

describe('buildGraphView 三态投影', () => {
  it('非 found 态返回 null（not_found / ambiguous 不画图）', () => {
    expect(buildGraphView(null)).toBeNull();
    expect(buildGraphView({ state: 'not_found' })).toBeNull();
    expect(buildGraphView({ state: 'ambiguous', candidates: [] })).toBeNull();
    expect(buildGraphView({ state: 'found' })).toBeNull(); // 无 anchor
  });

  it('found 态锚点居中、关联节点分环', () => {
    const view = buildGraphView({
      state: 'found',
      anchor,
      nodes: [{ node: { id: 'concept:进程', name: '进程与线程', type: 'Entity' }, score: 0.8, path: [step('DEPENDS_ON', '死锁', '进程与线程')] }],
    });
    expect(view.nodes).toHaveLength(2);
    const anchorNode = view.nodes.find((node) => node.id === anchor.id);
    expect(anchorNode.x).toBe(240);
    expect(anchorNode.y).toBe(210);
    const other = view.nodes.find((node) => node.id === 'concept:进程');
    expect(Math.hypot(other.x - 240, (other.y - 210) / 0.72)).toBeCloseTo(110, 5);
  });

  it('同 id 节点去重（锚点与邻居重复时只画一次）', () => {
    const view = buildGraphView({
      state: 'found',
      anchor,
      nodes: [{ node: { ...anchor }, score: 1, path: [] }],
    });
    expect(view.nodes).toHaveLength(1);
  });

  it('布局确定性：同一输入两次渲染坐标完全一致', () => {
    const input = {
      state: 'found',
      anchor,
      nodes: [
        { node: { id: 'a', name: '甲', type: 'Entity' }, score: 0.9, path: [step('PART_OF', '死锁', '甲')] },
        { node: { id: 'b', name: '乙', type: 'Entity' }, score: 0.8, path: [step('PART_OF', '死锁', '乙')] },
      ],
    };
    expect(buildGraphView(input)).toEqual(buildGraphView(input));
  });
});

describe('deriveEdges 路径连线', () => {
  const nodes = [{ id: anchor.id, name: '死锁' }, { id: 'mid', name: '进程' }, { id: 'leaf', name: '线程' }];

  it('两跳路径画两条边：锚点→中转→目标', () => {
    const related = [{
      node: { id: 'leaf', name: '线程' },
      path: [step('DEPENDS_ON', '死锁', '进程'), step('PART_OF', '进程', '线程')],
    }];
    const edges = deriveEdges(anchor.id, related, nodes);
    expect(edges).toHaveLength(2);
    expect(edges[0]).toMatchObject({ from: anchor.id, to: 'mid', relation: 'DEPENDS_ON' });
    expect(edges[1]).toMatchObject({ from: 'mid', to: 'leaf', relation: 'PART_OF' });
  });

  it('中转节点不在视图时直连锚点，保底不断图', () => {
    const related = [{
      node: { id: 'leaf', name: '线程' },
      path: [step('DEPENDS_ON', '死锁', '不存在的节点'), step('PART_OF', '不存在的节点', '线程')],
    }];
    const edges = deriveEdges(anchor.id, related, nodes);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ from: anchor.id, to: 'leaf' });
  });

  it('direction=in 时首段起点为锚点侧的 toName', () => {
    const related = [{
      node: { id: 'leaf', name: '线程' },
      path: [step('DEPENDS_ON', '进程', '死锁', 'in'), step('PART_OF', '进程', '线程')],
    }];
    const edges = deriveEdges(anchor.id, related, nodes);
    expect(edges[0]).toMatchObject({ from: anchor.id, to: 'mid' });
  });

  it('同一对端点只画一条（多路径命中不重叠描边）', () => {
    const related = [
      { node: { id: 'mid', name: '进程' }, path: [step('DEPENDS_ON', '死锁', '进程')] },
      { node: { id: 'mid', name: '进程' }, path: [step('PRECEDES', '死锁', '进程')] },
    ];
    expect(deriveEdges(anchor.id, related, nodes)).toHaveLength(1);
  });

  it('无 path 的节点不产生边', () => {
    expect(deriveEdges(anchor.id, [{ node: { id: 'mid' }, path: [] }], nodes)).toHaveLength(0);
  });
});

describe('layoutNodes / truncateLabel', () => {
  it('环内节点等分角度且落在对应半径上', () => {
    const laid = layoutNodes([
      { id: 'root', name: '锚', ring: 0 },
      { id: 'a', name: '甲', ring: 1 },
      { id: 'b', name: '乙', ring: 1 },
    ]);
    const a = laid.find((n) => n.id === 'a');
    const b = laid.find((n) => n.id === 'b');
    // 同环两点角度相差 π，x 关于中心对称
    expect(a.x + b.x).toBeCloseTo(480, 5);
  });

  it('标签超长截断加省略号，短标签原样', () => {
    expect(truncateLabel('进程与线程')).toBe('进程与线程');
    expect(truncateLabel('一二三四五六七八九十')).toBe('一二三四五六七八…');
    expect(truncateLabel(null)).toBe('');
  });
});

describe('graphMeta 展示映射', () => {
  it('已知关系与类型返回中文标签与配色', () => {
    expect(relationMeta('DEPENDS_ON').label).toBe('依赖');
    expect(relationMeta('MENTIONS').label).toBe('提及');
    expect(typeMeta('Domain').label).toBe('域');
    expect(typeMeta('Entity').icon).toBeTruthy();
  });

  it('未知值兜底不抛错（后端新增类型时前端不白屏）', () => {
    expect(relationMeta('FUTURE_EDGE').label).toBe('FUTURE_EDGE');
    expect(typeMeta('FutureType').label).toBe('词条');
    expect(relationMeta(undefined).color).toBeTruthy();
  });
});
