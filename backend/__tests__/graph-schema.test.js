import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/memory/memory-store.service', () => ({ redis: {} }));
vi.mock('../src/services/observability/observability.service', () => ({ logEvent: vi.fn() }));

import {
  EDGE_MATRIX,
  EDGE_TYPES,
  DRAFT_CONFIDENCE,
  assertEdgeLegal,
  isEdgeLegal,
} from '../src/services/graph/graph-schema.service';

describe('graph-schema 合法性矩阵', () => {
  it('矩阵允许的受控边通过校验', () => {
    expect(() => assertEdgeLegal('Entity', EDGE_TYPES.PART_OF, 'Entity')).not.toThrow();
    expect(() => assertEdgeLegal('Entity', EDGE_TYPES.DIFFERS_FROM, 'Entity')).not.toThrow();
    expect(() => assertEdgeLegal('Document', EDGE_TYPES.MENTIONS, 'Entity')).not.toThrow();
    expect(() => assertEdgeLegal('Entity', EDGE_TYPES.HAS_ALIAS, 'Term')).not.toThrow();
    expect(() => assertEdgeLegal('Term', EDGE_TYPES.HAS_ALIAS, 'Term')).not.toThrow();
  });

  it('表外组合与 RELATED_TO 一律拒绝（方案红线）', () => {
    expect(() => assertEdgeLegal('Entity', 'RELATED_TO', 'Entity')).toThrow(/合法性矩阵/);
    expect(() => assertEdgeLegal('Entity', EDGE_TYPES.MENTIONS, 'Entity')).toThrow();
    expect(() => assertEdgeLegal('Entity', EDGE_TYPES.PART_OF, 'Domain')).toThrow();
    expect(() => assertEdgeLegal('Document', EDGE_TYPES.PART_OF, 'Entity')).toThrow();
    expect(() => assertEdgeLegal('Term', EDGE_TYPES.DEPENDS_ON, 'Entity')).toThrow();
  });

  it('isEdgeLegal 布尔包装与矩阵数据一致', () => {
    expect(isEdgeLegal('Domain', EDGE_TYPES.PART_OF, 'Domain')).toBe(true);
    expect(isEdgeLegal('Entity', 'RELATED_TO', 'Entity')).toBe(false);
    // 矩阵本身不包含 RELATED_TO
    const allRelations = new Set(
      Object.values(EDGE_MATRIX).flatMap((targets) => Object.values(targets).flat())
    );
    expect(allRelations.has('RELATED_TO')).toBe(false);
  });

  it('草稿置信度门槛为 0.7', () => {
    expect(DRAFT_CONFIDENCE).toBe(0.7);
  });
});
