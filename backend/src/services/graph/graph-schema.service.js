"use strict";

/**
 * 知识图谱受控 Schema（2026-12-26 新增，源自 2026-12-25《知识图谱与 GraphRAG
 * 知识底座整合设计方案》的校园场景落地）
 *
 * 设计红线（与方案对齐）：
 * - 克制建模：少节点、精关系，禁用 RELATED_TO（语义太虚，与向量相似度功能重叠）
 * - 二维合法性矩阵硬约束：(起点类型, 关系, 终点类型) 不在矩阵中的一律拒绝落库
 * - MENTIONS 只作程序桥接（Document → 实体/域/别名），不入推理遍历
 * - 四类节点：Domain（业务域，对应知识库一级分类）/ Entity（核心实体，对应词条）
 *   / Term（别名，来自 front-matter tags 与缩写）/ Document（桥接节点，正文挂载点）
 *
 * 与方案差异（校园场景适配，实现时决定）：
 * - 不引入 Git SoT / MR 门禁 / acl_scope / SUPERSEDES 时态边（校园库单管理员、无版本库）
 * - 存储用既有 KV store（方案"MySQL 邻接表起步"的等价物），校园边量级无需图数据库
 */

// ===== 边类型：8 类核心受控边 + 权重先验 =====

const EDGE_TYPES = Object.freeze({
  PART_OF: "PART_OF",
  DEPENDS_ON: "DEPENDS_ON",
  CALL: "CALL",
  PRECEDES: "PRECEDES",
  HAS_ALIAS: "HAS_ALIAS",
  DIFFERS_FROM: "DIFFERS_FROM",
  RATIONAL_FOR: "RATIONAL_FOR",
  MENTIONS: "MENTIONS",
});

// 默认权重（0~1）。MENTIONS 桥接权重 0.2 且探索默认排除（见 DEFAULT_EXCLUDE_RELATIONS）
const EDGE_DEFAULT_WEIGHT = Object.freeze({
  PART_OF: 0.9,
  DEPENDS_ON: 0.85,
  CALL: 0.85,
  PRECEDES: 0.8,
  HAS_ALIAS: 1.0,
  DIFFERS_FROM: 0.95,
  RATIONAL_FOR: 0.8,
  MENTIONS: 0.2,
});

// 二维合法性矩阵（方案 §3.2 校园裁剪版，CALL 不给任何自动入口、仅保留类型位）：
// 表外 (起点类型, 关系, 终点类型) 组合在写入前由 assertEdgeLegal 强校验拒绝
const EDGE_MATRIX = Object.freeze({
  Domain: Object.freeze({
    Domain: Object.freeze([EDGE_TYPES.PART_OF]),
    Entity: Object.freeze([EDGE_TYPES.MENTIONS]),
    Term: Object.freeze([EDGE_TYPES.HAS_ALIAS]),
    Document: Object.freeze([]),
  }),
  Entity: Object.freeze({
    Domain: Object.freeze([]),
    Entity: Object.freeze([
      EDGE_TYPES.PART_OF,
      EDGE_TYPES.PRECEDES,
      EDGE_TYPES.DEPENDS_ON,
      EDGE_TYPES.DIFFERS_FROM,
      EDGE_TYPES.RATIONAL_FOR,
    ]),
    Term: Object.freeze([EDGE_TYPES.HAS_ALIAS]),
    Document: Object.freeze([]),
  }),
  Term: Object.freeze({
    Domain: Object.freeze([]),
    Entity: Object.freeze([]),
    Term: Object.freeze([EDGE_TYPES.HAS_ALIAS]),
    Document: Object.freeze([]),
  }),
  Document: Object.freeze({
    Domain: Object.freeze([EDGE_TYPES.MENTIONS]),
    Entity: Object.freeze([EDGE_TYPES.MENTIONS]),
    Term: Object.freeze([EDGE_TYPES.MENTIONS]),
    Document: Object.freeze([]),
  }),
});

// 置信度门槛（方案 §3.2）：低于该值的边进草稿区，不参与在线遍历
const DRAFT_CONFIDENCE = 0.7;

// 检索遍历默认排除的边：MENTIONS 只作桥接，不进推理路径
const DEFAULT_EXCLUDE_RELATIONS = Object.freeze([EDGE_TYPES.MENTIONS]);

const NODE_TYPES = Object.freeze({
  DOMAIN: "Domain",
  ENTITY: "Entity",
  TERM: "Term",
  DOCUMENT: "Document",
});

function assertEdgeLegal(fromType, relation, toType) {
  const allowed = EDGE_MATRIX[fromType]?.[toType];
  if (!Array.isArray(allowed) || !allowed.includes(relation)) {
    throw Object.assign(
      new Error(`非法图谱边：(${fromType}) -[${relation}]-> (${toType}) 不在合法性矩阵中`),
      { code: "ILLEGAL_EDGE" }
    );
  }
}

function isEdgeLegal(fromType, relation, toType) {
  try {
    assertEdgeLegal(fromType, relation, toType);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  EDGE_TYPES,
  EDGE_DEFAULT_WEIGHT,
  EDGE_MATRIX,
  NODE_TYPES,
  DRAFT_CONFIDENCE,
  DEFAULT_EXCLUDE_RELATIONS,
  assertEdgeLegal,
  isEdgeLegal,
};
