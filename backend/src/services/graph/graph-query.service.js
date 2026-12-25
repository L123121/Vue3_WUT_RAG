"use strict";

/**
 * 图谱检索层（2026-12-26 新增，方案 §5 在线检索链路的校园裁剪版）
 *
 * - 并行锚定 + 三态闸门：query 与 Domain/Entity/Term 四级置信度打分，
 *   输出 found / ambiguous / not_found；not_found 硬短路诚实拒答，
 *   不给向量混拼兜底（方案实测红线：混拼把盲区拒答率从 85.7% 腰斩到 42.9%）
 * - 意图加权多跳：按查询意图动态加权边类型；1 跳强边全取，
 *   2 跳按 relScore = Π(edge.weight) × sim(query, node) 过滤
 */

const { DEFAULT_EXCLUDE_RELATIONS, EDGE_TYPES, DRAFT_CONFIDENCE } = require("./graph-schema.service");

const AMBIGUOUS_MIN_SCORE = 0.35; // 高于 not_found 门槛但无法唯一锚定的下限
const FOUND_MIN_SCORE = 0.5;      // 唯一锚定成功线
const AMBIGUOUS_TOP_LIMIT = 5;

const CJK_TERM_RE = /[\u4e00-\u9fff]{2,}|[a-zA-Z][a-zA-Z0-9_]{1,}/g;

function extractQueryTerms(query) {
  return Array.from(new Set(String(query || "").toLowerCase().match(CJK_TERM_RE) || [])).slice(0, 8);
}

/**
 * 词面相似度：前缀/包含/相等三级，不做向量（校园库锚定靠词面 + 别名已够，
 * 方案里 ES 词典锚定在本地无 ES 的等价物）
 */
function surfaceSim(queryLower, text) {
  const t = String(text || "").toLowerCase();
  if (!t) return 0;
  if (t === queryLower) return 1;
  if (t.includes(queryLower) || queryLower.includes(t)) return 0.85;
  const terms = extractQueryTerms(queryLower);
  if (!terms.length) return 0;
  const hit = terms.filter((term) => t.includes(term)).length;
  return hit ? Math.min(0.6, 0.25 + hit * 0.15) : 0;
}

/**
 * 意图识别 → 边类型加权（方案 §5 步骤 2）。规则判定，不调 LLM。
 */
function intentWeights(query) {
  const q = String(query || "");
  const weights = {};
  const bump = (relation, value) => { weights[relation] = (weights[relation] || 1) * value; };
  if (/(区别|差异|对比|辨析|还是|易混)/.test(q)) bump(EDGE_TYPES.DIFFERS_FROM, 1.6);
  if (/(流程|步骤|先后|先|再|然后|顺序)/.test(q)) bump(EDGE_TYPES.PRECEDES, 1.6);
  if (/(依赖|前置|需要|前提|影响|关联)/.test(q)) bump(EDGE_TYPES.DEPENDS_ON, 1.5);
  if (/(为什么|原因| rationale|依据|为什么用)/.test(q)) bump(EDGE_TYPES.RATIONAL_FOR, 1.6);
  if (/(包含|属于|分类|类别|哪些)/.test(q)) bump(EDGE_TYPES.PART_OF, 1.4);
  return weights;
}

/**
 * 候选打分：规范名 / 别名 / 域名三级加权。别名命中（HAS_ALIAS 边的 Term 端）
 * 按方案"别名归一是图谱强项"给高置信。Term 节点不直接进候选——它是别名字典，
 * 命中它的查询应沿 HAS_ALIAS 归一到 Entity/Domain（方案"受控 Schema"的语义）。
 */
async function scoreCandidates(store, query) {
  const queryLower = String(query || "").trim().toLowerCase();
  if (!queryLower) return [];
  const [nodes, edges] = await Promise.all([store.getAllNodes(), store.getAllEdges()]);
  const aliasByNode = new Map();
  for (const edge of edges) {
    if (edge.relation !== EDGE_TYPES.HAS_ALIAS) continue;
    // HAS_ALIAS 恒为 (Entity|Domain|Term)→Term，别名文本取 Term 节点名
    const termNode = nodes.find((node) => node.id === edge.toId);
    if (!termNode) continue;
    const list = aliasByNode.get(edge.fromId) || [];
    list.push(termNode.name);
    aliasByNode.set(edge.fromId, list);
  }

  const scored = [];
  for (const node of nodes) {
    if (node.type === "Document" || node.type === "Term") continue; // 桥接与别名字典不参与锚定
    if ((node.confidence ?? 1) < DRAFT_CONFIDENCE) continue;
    const nameSim = surfaceSim(queryLower, node.name);
    const domainSim = node.domain ? surfaceSim(queryLower, node.domain) * 0.5 : 0;
    const aliasSim = (aliasByNode.get(node.id) || []).reduce((max, alias) => Math.max(max, surfaceSim(queryLower, alias) * 0.95), 0);
    // Entity 轻微降权：Domain/名命中（如"数据结构"既是域也是词条）时词条优先
    const typeBoost = node.type === "Entity" ? 1 : node.type === "Domain" ? 0.95 : 0.8;
    const score = Math.max(nameSim, aliasSim, domainSim) * typeBoost;
    if (score > 0.15) {
      scored.push({
        node,
        score,
        via: aliasSim > nameSim && aliasSim > 0 ? "alias" : nameSim >= domainSim ? "name" : "domain",
      });
    }
  }
  return scored.sort((a, b) => b.score - a.score);
}

/**
 * 三态锚定（方案 §5 步骤 1）
 */
async function anchor(store, query) {
  const candidates = await scoreCandidates(store, query);
  if (candidates.length === 0) return { state: "not_found", query, candidates: [] };

  const top = candidates[0];
  const runnerUp = candidates[1];
  const decisive = top.score >= FOUND_MIN_SCORE
    && (!runnerUp || top.score - runnerUp.score >= 0.15);
  if (decisive) return { state: "found", query, candidates: candidates.slice(0, AMBIGUOUS_TOP_LIMIT), anchor: top };

  const viable = candidates.filter((item) => item.score >= AMBIGUOUS_MIN_SCORE);
  if (viable.length >= 2) {
    return {
      state: "ambiguous",
      query,
      candidates: viable.slice(0, AMBIGUOUS_TOP_LIMIT),
      message: "命中多个候选概念，请选择后再探索",
    };
  }
  if (viable.length === 1) return { state: "found", query, candidates: viable, anchor: viable[0] };
  return { state: "not_found", query, candidates: [] };
}

/**
 * 意图加权多跳探索（方案 §5 步骤 2 校园版）：
 * 1 跳全取（排除 MENTIONS），2 跳按 relScore = Πweight × sim(query, node) 阈值过滤。
 * 多种子命中同一节点得分累加（类 Personalized PageRank 的简化）。
 */
async function explore(store, seedNodeIds, {
  query = "",
  maxHops = 2,
  limit = 24,
  relations = null,
  minRelScore = 0.12,
} = {}) {
  const exclude = new Set([DEFAULT_EXCLUDE_RELATIONS[0], "HAS_ALIAS"]);
  const weights = intentWeights(query);
  const terms = extractQueryTerms(query);
  const queryLower = String(query || "").trim().toLowerCase();

  const nodeById = new Map((await store.getAllNodes()).map((node) => [node.id, node]));
  const scores = new Map(seedNodeIds.map((id) => [id, 1])); // 种子满分
  const paths = new Map(); // nodeId → [{ relation, fromName, toName, weight, reason }]
  const visited = new Set(seedNodeIds); // 最短路径优先：已入队的节点不再重复展开
  const queue = seedNodeIds.map((id) => ({ id, hop: 0, acc: 1 }));

  while (queue.length) {
    const current = queue.shift();
    if (current.hop >= maxHops) continue;
    const edges = await store.adjacency(current.id);
    for (const edge of edges) {
      if (exclude.has(edge.relation)) continue;
      if (relations && !relations.includes(edge.relation)) continue;
      if (edge.confidence < DRAFT_CONFIDENCE) continue; // 草稿边不入遍历
      const forward = edge.fromId === current.id;
      const nextId = forward ? edge.toId : edge.fromId;
      if (visited.has(nextId)) continue;
      const nextNode = nodeById.get(nextId);
      if (!nextNode || nextNode.type === "Document") continue;

      visited.add(nextId);
      const intent = weights[edge.relation] || 1;
      const sim = terms.length ? surfaceSim(queryLower, nextNode.name) : 0.4;
      const relScore = edge.weight * intent * (current.hop === 0 ? 1 : sim);
      const effective = current.hop === 0 ? 0.5 + edge.weight / 2 : relScore; // 1 跳强边全取（折算到 0~1）
      scores.set(nextId, (scores.get(nextId) || 0) + effective * current.acc);

      const step = {
        relation: edge.relation,
        fromName: nodeById.get(edge.fromId)?.name || edge.fromId,
        toName: nodeById.get(edge.toId)?.name || edge.toId,
        weight: edge.weight,
        reason: edge.reason,
        direction: forward ? "out" : "in",
      };
      paths.set(nextId, [...(paths.get(current.id) || []), step]);

      if (current.hop + 1 < maxHops) queue.push({ id: nextId, hop: current.hop + 1, acc: current.acc * edge.weight });
    }
  }

  const nodes = [...scores.entries()]
    .filter(([id]) => !seedNodeIds.includes(id))
    .map(([id, score]) => ({ node: nodeById.get(id), score, path: paths.get(id) || [] }))
    .filter((item) => item.node)
    .filter((item) => item.score >= minRelScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return { nodes, relationsUsed: relations || "intent-weighted" };
}

module.exports = {
  anchor,
  explore,
  intentWeights,
  scoreCandidates,
  surfaceSim,
  extractQueryTerms,
  AMBIGUOUS_MIN_SCORE,
  FOUND_MIN_SCORE,
};
