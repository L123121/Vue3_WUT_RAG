"use strict";

/**
 * 对话 RAG 的图谱三态闸门（2026-12-26 新增）
 *
 * 按《知识图谱与 GraphRAG 知识底座整合设计方案》§5 的检索编排落地：
 *
 *   查询 → 图谱并行锚定（found / ambiguous / not_found）→ 决定后续走向
 *
 *   found     沿 MENTIONS 桥接边圈定候选文档（方案步骤 3「选文」），
 *             把图谱推理路径作为导航上下文喂给生成层（sourceKind=graph）
 *   ambiguous 不硬猜（方案：返回候选消歧卡片，不硬选），把候选作为辅助上下文
 *             附在 Qdrant 检索之后（sourceKind=graph_ambiguous），避免消歧成本
 *             直接拖慢首 token
 *   not_found 不硬拒答——对话里绝大多数问题本就不该被词条级图谱命中，
 *             诚实降级回 Qdrant 向量/关键词检索（这是与方案刻意偏离的一处：
 *             方案的「硬短路拒答」适用于「知识图谱=完整事实域」的场景，
 *             校园库图谱覆盖的是「词条+章节概念」子集，把全库向量检索掐死
 *             会让「校训是什么」这类正文细节问题被误拒）
 *
 * 红线：闸门任何异常都静默降级（logEvent warn + 返回 null），
 * 绝不让图谱故障拖垮对话主链路（方案 §9「KG_ENABLED 一键回退」的运行时版本）。
 */

const { GraphStore } = require("../graph/graph-store.service");
const graphQuery = require("../graph/graph-query.service");
const config = require("../../config");
const { logEvent } = require("../observability/observability.service");
const { EDGE_TYPES, DRAFT_CONFIDENCE } = require("../graph/graph-schema.service");

// 缓存：同 query + 图版本（signature）下的锚定结果可复用
// 闸门的 explore 在同 query 重复提问/多轮指代补全后可能命中同一锚点，
// 缓存避免每次对话都重新扫图；key 含图签名，图重建后自然失效。
const anchorCache = new Map();
const ANCHOR_CACHE_MAX = 200;

function gateEnabled() {
  return config.graph?.enabled !== false && config.graph?.ragGateEnabled !== false;
}

function clearGraphGateCache() {
  anchorCache.clear();
}

function cacheKey(query, meta) {
  return `${meta.signature || "nosig"}:${String(query || "").trim().toLowerCase()}`;
}

function cacheGet(key) {
  return anchorCache.get(key);
}

function cacheSet(key, value) {
  if (anchorCache.size >= ANCHOR_CACHE_MAX) {
    anchorCache.delete(anchorCache.keys().next().value);
  }
  anchorCache.set(key, value);
}

/**
 * 从锚点出发收集候选文档：
 * 1. 锚点自身的 docId（词条级实体直接对应一篇文档）
 * 2. 沿 PART_OF 找所属词条实体（concept → entity），取其 docId
 * 3. 沿 MENTIONS 入边找 Document 节点，取 docId（概念被哪些文档提及）
 * 4. 沿 explore 找到的邻居节点，重复 1-3
 *
 * 返回 [{ docId, title, category, sourceRevision, weight, path, conceptName }]
 */
async function collectCandidateDocuments(store, anchorNode, neighbors) {
  const docs = new Map(); // docId → 候选记录（同文档多路径命中时保留最高分）

  const collectFromNode = async (node, weight, pathPrefix = []) => {
    if (!node) return;
    // 1. 词条级实体直接有 docId。conceptName 取路径起点的概念名（若从概念邻居
    //    经 PART_OF 走到词条，概念名在 pathPrefix 里；若锚点本身就是词条，概念名=词条名）
    if (node.docId) {
      const conceptFromPath = pathPrefix.find((step) => step.fromName)?.fromName;
      const existing = docs.get(node.docId);
      const record = {
        docId: node.docId,
        title: node.name,
        domain: node.domain,
        weight,
        conceptName: conceptFromPath || node.name,
        path: pathPrefix,
      };
      if (!existing || weight > existing.weight) docs.set(node.docId, record);
      return;
    }
    // 2. 概念实体：沿 PART_OF 出边找所属词条
    const adjacency = await store.adjacency(node.id);
    for (const edge of adjacency) {
      if (edge.relation === EDGE_TYPES.PART_OF && edge.fromId === node.id) {
        const parent = await store.getNode(edge.toId);
        if (parent?.docId) {
          const record = {
            docId: parent.docId,
            title: parent.name,
            domain: parent.domain,
            weight: weight * edge.weight,
            conceptName: node.name,
            path: [...pathPrefix, { relation: edge.relation, fromName: node.name, toName: parent.name, weight: edge.weight, reason: edge.reason }],
          };
          const existing = docs.get(parent.docId);
          if (!existing || record.weight > existing.weight) docs.set(parent.docId, record);
        }
      }
      // 3. MENTIONS 入边：哪些 Document 节点提及了这个概念
      if (edge.relation === EDGE_TYPES.MENTIONS && edge.toId === node.id) {
        const docNode = await store.getNode(edge.fromId);
        if (docNode?.docId) {
          const record = {
            docId: docNode.docId,
            title: docNode.name,
            domain: docNode.domain,
            weight: weight * 0.85, // 桥接命中权重略低于直接归属
            conceptName: node.name,
            path: pathPrefix,
          };
          const existing = docs.get(docNode.docId);
          if (!existing || record.weight > existing.weight) docs.set(docNode.docId, record);
        }
      }
    }
  };

  await collectFromNode(anchorNode, 1.0);
  for (const neighbor of neighbors || []) {
    const node = neighbor.node || neighbor;
    await collectFromNode(node, neighbor.score || 0.5, neighbor.path || []);
  }

  return [...docs.values()].sort((a, b) => b.weight - a.weight);
}

/**
 * 构建图谱导航管道：候选文档的原文作为来源，图谱路径作为导航上下文前缀。
 * 上下文结构：
 *   【图谱导航】查询锚定到「X」，关联路径：X -[关系]-> Y ...
 *   【文档 N】标题（概念：X）\n 正文
 *
 * @returns {Object|null} 与 wikiPipeline 同形的管道结果
 */
async function buildGraphPipeline(store, message, options = {}) {
  const meta = await store.getMeta();
  if (!meta?.builtAt) return null; // 图未构建

  const key = cacheKey(message, meta);
  const cached = cacheGet(key);
  if (cached) return cached;

  const anchored = await graphQuery.anchor(store, message);
  if (anchored.state === "not_found") {
    cacheSet(key, null);
    return null;
  }

  // ambiguous：不硬猜。把候选作为辅助上下文返回，但 hasReliableCandidates=false，
  // 由上层决定是否与 Qdrant 管道合并（见 rag.service）
  if (anchored.state === "ambiguous") {
    const candidates = anchored.candidates.slice(0, 3);
    const candidateDocs = [];
    for (const candidate of candidates) {
      const docs = await collectCandidateDocuments(store, candidate.node, []);
      for (const doc of docs.slice(0, 2)) {
        if (!candidateDocs.some((d) => d.docId === doc.docId)) candidateDocs.push(doc);
      }
    }
    const result = {
      state: "ambiguous",
      candidates: candidates.map((c) => ({ id: c.node.id, name: c.node.name, type: c.node.type, domain: c.node.domain, score: c.score })),
      candidateDocs,
      hasReliableCandidates: false,
    };
    cacheSet(key, result);
    return result;
  }

  // found：锚点 + 多跳邻居 → 候选文档
  const neighbors = await graphQuery.explore(store, [anchored.anchor.node.id], {
    query: message,
    maxHops: 2,
    limit: 12,
  });
  const candidateDocs = await collectCandidateDocuments(store, anchored.anchor.node, neighbors.nodes);
  if (candidateDocs.length === 0) {
    cacheSet(key, null);
    return null;
  }

  // 读取候选文档正文（截断到 maxContextLength）
  const maxContextLength = options.maxContextLength || 6000;
  const documentService = options.documentService;
  const sources = [];
  const contextParts = [];
  const topChunks = [];

  for (let i = 0; i < Math.min(candidateDocs.length, 5); i += 1) {
    const candidate = candidateDocs[i];
    const doc = documentService ? await documentService.getDocument(candidate.docId) : null;
    if (!doc) continue;
    const body = String(doc.content || "").slice(0, 1500);
    const conceptLabel = candidate.conceptName !== candidate.title ? `（概念：${candidate.conceptName}）` : "";
    const header = `【文档 ${i + 1}】${candidate.title}${conceptLabel}`;
    const part = `${header}\n${body}`;
    contextParts.push(part);
    sources.push({
      id: candidate.docId,
      docId: candidate.docId,
      title: candidate.title,
      category: candidate.domain || doc.category,
      score: candidate.weight,
      sourceType: "graph",
      sourceRevision: doc.sourceRevision || null,
      snippet: body.slice(0, 1500),
      graphConcept: candidate.conceptName,
      graphPath: candidate.path,
    });
    topChunks.push({
      id: candidate.docId,
      docId: candidate.docId,
      title: candidate.title,
      text: body,
      score: candidate.weight,
    });
  }

  // 导航上下文：锚点 + 推理路径摘要（给生成层理解"为什么选这些文档"）
  const pathLines = neighbors.nodes
    .filter((n) => (n.path || []).length > 0)
    .slice(0, 4)
    .map((n) => {
      const last = n.path[n.path.length - 1];
      return `${anchored.anchor.node.name} → ${last.toName}（${last.relation}${last.reason ? `：${last.reason}` : ""}）`;
    })
    .join("；");
  const navContext = `【图谱导航】查询锚定到「${anchored.anchor.node.name}」${anchored.anchor.node.domain ? `（域：${anchored.anchor.node.domain}）` : ""}。${pathLines ? `关联路径：${pathLines}。` : ""}`;

  const context = `${navContext}\n\n${contextParts.join("\n\n")}`.slice(0, maxContextLength);

  const result = {
    context,
    sources,
    evidenceSources: [],
    topChunks,
    retrieval: {
      mode: "graph_navigation",
      topK: sources.length,
      sourceType: "graph",
      anchor: anchored.anchor.node.name,
      anchorType: anchored.anchor.node.type,
      candidateDocCount: candidateDocs.length,
    },
    questionType: null,
    rewrittenQuery: message,
    hasReliableCandidates: Boolean(context),
    sourceKind: "graph",
    graphGate: {
      state: "found",
      anchor: anchored.anchor.node.name,
      anchorType: anchored.anchor.node.type,
      pathCount: neighbors.nodes.length,
    },
    fallbackReason: null,
  };
  cacheSet(key, result);
  return result;
}

/**
 * 闸门主入口：返回图谱管道（或 null/ambiguous 辅助），异常静默降级。
 *
 * @param {RagService} svc
 * @param {string} message
 * @param {Object} options
 * @returns {Promise<Object|null>}
 */
async function tryGraphPipeline(svc, message, options = {}) {
  if (!gateEnabled()) return null;
  if (options.graphGate === false) return null;
  try {
    const store = new GraphStore({});
    const result = await buildGraphPipeline(store, message, {
      ...options,
      documentService: svc.documentService,
      maxContextLength: options.maxContextLength || svc.maxContextLength,
    });
    return result;
  } catch (error) {
    logEvent("warn", "rag_graph_gate_failed_fallback", { error: error.message, query: String(message || "").slice(0, 60) });
    return null;
  }
}

module.exports = {
  tryGraphPipeline,
  buildGraphPipeline,
  collectCandidateDocuments,
  gateEnabled,
  clearGraphGateCache,
  DRAFT_CONFIDENCE,
};
