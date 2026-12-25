"use strict";

/**
 * 知识图谱存储层（2026-12-26 新增）
 *
 * 用既有 KV store（SQLite hash）按方案"MySQL 邻接表起步"的等价结构存图：
 * - kg:nodes        hash  nodeId → 节点 JSON（类型/规范名/域/摘要/置信度/来源）
 * - kg:edges        hash  edgeId → 边 JSON（两端/类型/weight/reason/origin/confidence）
 * - kg:adj:<dir>    hash  nodeId → 出边/入边 edgeId 列表 JSON（遍历索引，冗余换速度）
 * - kg:drafts       hash  draftId → LLM 草稿边 JSON（confidence < 0.7 或待人工确认）
 *
 * Single Writer 约定：写入口只有 GraphStore 的 upsert/remove 方法，构建器与
 * 控制器不得直接拼 key 写 hash，避免遍历索引与主数据失配。
 */

const { EDGE_DEFAULT_WEIGHT, assertEdgeLegal, NODE_TYPES, DRAFT_CONFIDENCE } = require("./graph-schema.service");
const { logEvent } = require("../observability/observability.service");

// 惰性取全局 KV store：graph 模块会被不拉起可观测链路的测试直接 require，
// 不能在模块加载期 require memory-store
let defaultStore = null;
function getDefaultStore() {
  if (!defaultStore) defaultStore = require("../memory/memory-store.service").redis;
  return defaultStore;
}

const NODE_KEY = "kg:nodes";
const EDGE_KEY = "kg:edges";
const ADJ_OUT_KEY = "kg:adj:out";
const ADJ_IN_KEY = "kg:adj:in";
const DRAFT_KEY = "kg:drafts";
const META_KEY = "kg:meta";

const parse = (value) => {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const edgeIdOf = (fromId, relation, toId) => `${fromId}>${relation}>${toId}`;

class GraphStore {
  constructor({ store, documentService } = {}) {
    this.store = store || getDefaultStore();
    this.documentService = documentService;
  }

  // ===== 节点 =====

  async upsertNode(node) {
    if (!node?.id || !node?.type) throw new Error("节点缺少 id/type");
    if (!Object.values(NODE_TYPES).includes(node.type)) throw new Error(`未知节点类型 ${node.type}`);
    const existing = parse(await this.store.hget(NODE_KEY, node.id));
    const merged = {
      ...existing,
      ...node,
      // 确定性重建不改名时保持首次创建时间；人工字段（状态）只在显式传入时覆盖
      createdAt: existing?.createdAt || node.createdAt || new Date().toISOString(),
      status: node.status || existing?.status || "active",
    };
    await this.store.hset(NODE_KEY, node.id, JSON.stringify(merged));
    return merged;
  }

  async getNode(nodeId) {
    return parse(await this.store.hget(NODE_KEY, nodeId));
  }

  async getAllNodes() {
    const all = await this.store.hgetall(NODE_KEY);
    if (!all) return [];
    return Object.entries(all)
      .map(([id, raw]) => ({ ...parse(raw), id }))
      .filter((node) => node && node.type);
  }

  async removeNode(nodeId) {
    await this.store.hdel(NODE_KEY, nodeId);
    // 级联清边与邻接索引
    const out = parse(await this.store.hget(ADJ_OUT_KEY, nodeId)) || [];
    const inc = parse(await this.store.hget(ADJ_IN_KEY, nodeId)) || [];
    for (const edgeId of [...out, ...inc]) {
      const edge = parse(await this.store.hget(EDGE_KEY, edgeId));
      if (edge) await this._removeEdgeRaw(edge);
    }
    await this.store.hdel(ADJ_OUT_KEY, nodeId);
    await this.store.hdel(ADJ_IN_KEY, nodeId);
  }

  // ===== 边 =====

  /**
   * 写入一条边：合法性矩阵校验 → 权重缺省补齐 → 双向邻接索引同步。
   * confidence 缺省 1.0（确定性边）；< DRAFT_CONFIDENCE 的边同样落正式区，
   * 但查询层按 confidence 过滤，草稿区只存"LLM 提案待确认"的独立队列。
   */
  async upsertEdge({ fromId, toId, relation, weight, reason = "", origin = "rule", confidence = 1.0, sourcePath = "" }) {
    const [from, to] = await Promise.all([this.getNode(fromId), this.getNode(toId)]);
    if (!from || !to) {
      throw Object.assign(new Error(`边的端点不存在：${fromId} / ${toId}`), { code: "EDGE_ENDPOINT_MISSING" });
    }
    assertEdgeLegal(from.type, relation, to.type);

    const edgeId = edgeIdOf(fromId, relation, toId);
    const edge = {
      id: edgeId,
      fromId,
      fromType: from.type,
      toId,
      toType: to.type,
      relation,
      weight: Number.isFinite(Number(weight)) ? Math.min(Math.max(Number(weight), 0), 1) : (EDGE_DEFAULT_WEIGHT[relation] ?? 0.5),
      reason: String(reason || "").slice(0, 120),
      origin, // rule | parse | llm
      confidence: Math.min(Math.max(Number(confidence) || 1.0, 0), 1),
      sourcePath: String(sourcePath || "").slice(0, 300),
      updatedAt: new Date().toISOString(),
    };
    await this.store.hset(EDGE_KEY, edgeId, JSON.stringify(edge));

    const append = async (key, nodeId) => {
      const list = parse(await this.store.hget(key, nodeId)) || [];
      if (!list.includes(edgeId)) {
        list.push(edgeId);
        await this.store.hset(key, nodeId, JSON.stringify(list));
      }
    };
    await append(ADJ_OUT_KEY, fromId);
    await append(ADJ_IN_KEY, toId);
    return edge;
  }

  async getEdge(edgeId) {
    return parse(await this.store.hget(EDGE_KEY, edgeId));
  }

  async getAllEdges({ includeDraftConfidence = true } = {}) {
    const all = await this.store.hgetall(EDGE_KEY);
    if (!all) return [];
    const edges = Object.entries(all)
      .map(([id, raw]) => ({ ...parse(raw), id }))
      .filter((edge) => edge && edge.relation);
    return includeDraftConfidence ? edges : edges.filter((edge) => edge.confidence >= DRAFT_CONFIDENCE);
  }

  async removeEdge(edgeId) {
    const edge = parse(await this.store.hget(EDGE_KEY, edgeId));
    if (edge) await this._removeEdgeRaw(edge);
  }

  async _removeEdgeRaw(edge) {
    await this.store.hdel(EDGE_KEY, edge.id);
    const detach = async (key, nodeId, otherId) => {
      const list = parse(await this.store.hget(key, nodeId)) || [];
      const next = list.filter((id) => id !== edge.id);
      if (next.length !== list.length) {
        if (next.length === 0) await this.store.hdel(key, nodeId);
        else await this.store.hset(key, nodeId, JSON.stringify(next));
      }
      void otherId;
    };
    await detach(ADJ_OUT_KEY, edge.fromId, edge.toId);
    await detach(ADJ_IN_KEY, edge.toId, edge.fromId);
  }

  /**
   * 邻接读取：出边/入边合并为方向化邻接列表（1 跳全取的基础）
   */
  async adjacency(nodeId) {
    const [outRaw, inRaw] = await Promise.all([
      this.store.hget(ADJ_OUT_KEY, nodeId),
      this.store.hget(ADJ_IN_KEY, nodeId),
    ]);
    const out = parse(outRaw) || [];
    const inc = parse(inRaw) || [];
    const edges = await Promise.all([...out, ...inc].map((id) => this.getEdge(id)));
    return edges.filter(Boolean);
  }

  // ===== LLM 草稿提案（人工门禁） =====

  async addDraft(draft) {
    if (!draft?.fromId || !draft?.toId || !draft?.relation) throw new Error("草稿缺少端点或关系");
    const id = `draft_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const record = {
      id,
      ...draft,
      reason: String(draft.reason || "").slice(0, 120),
      createdAt: new Date().toISOString(),
    };
    await this.store.hset(DRAFT_KEY, id, JSON.stringify(record));
    return record;
  }

  async listDrafts() {
    const all = await this.store.hgetall(DRAFT_KEY);
    if (!all) return [];
    return Object.entries(all)
      .map(([id, raw]) => ({ ...parse(raw), id }))
      .filter(Boolean)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  /**
   * 审批草稿：approve 时校验矩阵并落正式区；reject 只删草稿
   */
  async resolveDraft(draftId, { approve, weight } = {}) {
    const draft = parse(await this.store.hget(DRAFT_KEY, draftId));
    if (!draft) throw Object.assign(new Error("草稿不存在"), { statusCode: 404, code: "DRAFT_NOT_FOUND" });
    await this.store.hdel(DRAFT_KEY, draftId);
    if (!approve) return { approved: false };

    const edge = await this.upsertEdge({
      fromId: draft.fromId,
      toId: draft.toId,
      relation: draft.relation,
      weight: weight ?? draft.weight,
      reason: draft.reason,
      origin: "llm",
      confidence: Math.min(Math.max(Number(draft.confidence) || 0.7, DRAFT_CONFIDENCE), 1),
      sourcePath: draft.sourcePath || "",
    });
    logEvent("info", "kg_draft_approved", { draftId, edgeId: edge.id });
    return { approved: true, edge };
  }

  // ===== 元信息与整库操作 =====

  async getMeta() {
    return parse(await this.store.hget(META_KEY, "build")) || {};
  }

  async setMeta(meta) {
    await this.store.hset(META_KEY, "build", JSON.stringify(meta));
  }

  async clearAll() {
    await this.store.del(NODE_KEY);
    await this.store.del(EDGE_KEY);
    await this.store.del(ADJ_OUT_KEY);
    await this.store.del(ADJ_IN_KEY);
    await this.store.del(META_KEY);
    // 草稿是人工队列，重建不自动清（管理员显式管理）
  }
}

module.exports = { GraphStore };
