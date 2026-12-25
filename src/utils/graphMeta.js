/**
 * 知识图谱展示元数据（2026-12-26 从 KnowledgeGraph.vue 抽出）
 *
 * 受控边与节点类型的中文标签/配色是纯展示映射，与后端 graph-schema 的类型枚举
 * 一一对应。放在独立模块便于图谱页、引用弹窗徽标等多处共用同一套口径。
 */

import { Boxes, CircleDot, Share2, GitBranch } from 'lucide-vue-next';

// 与 backend/src/services/graph/graph-schema.service.js 的 EDGE_TYPES 对齐
export const RELATION_LABELS = Object.freeze({
  PART_OF: { label: '属于', color: '#6366f1' },
  DEPENDS_ON: { label: '依赖', color: '#0ea5e9' },
  CALL: { label: '调用', color: '#14b8a6' },
  PRECEDES: { label: '先后', color: '#f59e0b' },
  HAS_ALIAS: { label: '别名', color: '#8b5cf6' },
  DIFFERS_FROM: { label: '易混', color: '#ef4444' },
  RATIONAL_FOR: { label: '依据', color: '#10b981' },
  MENTIONS: { label: '提及', color: '#94a3b8' },
});

export const NODE_TYPE_META = Object.freeze({
  Domain: { label: '域', color: '#7c3aed', icon: Boxes },
  Entity: { label: '词条', color: '#0ea5e9', icon: CircleDot },
  Term: { label: '别名', color: '#a855f7', icon: Share2 },
  Document: { label: '文档', color: '#64748b', icon: GitBranch },
});

export const relationMeta = (relation) => RELATION_LABELS[relation] || { label: relation, color: '#94a3b8' };
export const typeMeta = (type) => NODE_TYPE_META[type] || NODE_TYPE_META.Entity;
