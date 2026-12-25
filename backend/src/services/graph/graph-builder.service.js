"use strict";

/**
 * 分层建图器（2026-12-26 新增，方案 §4.2 的校园裁剪版）
 *
 * 层 1 —— 确定性脚本（confidence = 1.0，全程序生成零 LLM）：
 *   - 知识库一级分类 → :Domain（PART_OF 连到根校域可省，域间无层级需求时不造边）
 *   - 已上架词条标题 → :Entity；document:DESCRIBES 由 Document 节点单向 MENTIONS 桥接
 *   - front-matter tags / 标题括号缩写 → :Term（HAS_ALIAS）
 * 层 2 —— LLM 语义补边（封闭 Schema 内判定，方案"确定性优先，LLM 补语义长尾"）：
 *   - 只给 LLM 候选词条对，要求输出受控边类型 + reason；矩阵校验不过、
 *     confidence < 0.7 的全部进草稿区等管理员晋升，绝不直写主图
 *
 * 全量重建幂等：clearAll 后按当前文档列表重建；文档删除走 removeDocument。
 * 触发：管理员显式 POST /api/graph/rebuild（方案 Git diff 游标增量在无 Git SoT
 * 的校园库等价为"内容哈希聚合签名变化才重建"，避免重复全量跑 LLM）。
 */

const { WikiService } = require("../wiki/wiki.service");
const { parseFrontMatter } = require("../../utils/source-metadata");
const { GraphStore } = require("./graph-store.service");
const { EDGE_TYPES, NODE_TYPES, EDGE_DEFAULT_WEIGHT, EDGE_MATRIX } = require("./graph-schema.service");
const { logEvent } = require("../observability/observability.service");
const crypto = require("crypto");

const DOCUMENT_PREFIX = "doc:";
const CONCEPT_PREFIX = "concept:";
const TERM_MAX_PER_DOC = 6;
const CONCEPT_MAX_PER_DOC = 18;
const CONCEPT_MIN_LEN = 2;
const CONCEPT_MAX_LEN = 16;
const CONCEPT_STRIP_SUFFIX = /^(?:[一二三四五六七八九十]+、|\d+(?:\.\d+)*\s*|📋|📌|【必考[^】]*】|【考点[^】]*】)/g;
const CONCEPT_TRAIL_SUFFIX = /[：:（(（].*$|【.*】$/;
const LLM_PAIR_LIMIT = 60; // 候选对上限，防止 Token 超支（方案"跨库补边配额"）
const LLM_TIMEOUT_MS = 12000;

const asText = (value) => String(value ?? "");

function domainIdOf(name) {
  return `domain:${name}`;
}

function entityIdOf(docId) {
  return `entity:${docId}`;
}

function conceptIdOf(name) {
  return `${CONCEPT_PREFIX}${name}`;
}

function termIdOf(text) {
  return `term:${text}`;
}

function docNodeIdOf(docId) {
  return `${DOCUMENT_PREFIX}${docId}`;
}

/**
 * 从文档正文抽取概念候选（确定性）：
 * 一级/二级 Markdown 标题里的核心概念（去掉序号/emoji/【必考】标签/括号限定）。
 * 同一概念可出现在多篇文档，canonical 去重。
 */
function extractConceptCandidates(content) {
  const out = [];
  const seen = new Set();
  const lines = asText(content).split(/\r?\n/);
  for (const rawLine of lines) {
    const match = /^(#{1,4})\s+(.+?)\s*$/.exec(rawLine);
    if (!match) continue;
    let title = match[2]
      .replace(CONCEPT_STRIP_SUFFIX, "")
      .replace(CONCEPT_TRAIL_SUFFIX, "")
      .trim();
    // 去掉纯章节标题（"目录"/"考前速记"），保留术语概念
    if (!title || title.length < CONCEPT_MIN_LEN || title.length > CONCEPT_MAX_LEN) continue;
    if (/^(目录|考前速记|概览|总结|注意事项|附注|参考|附录)$/.test(title)) continue;
    // 必须含中文或拉丁字母（排除纯符号/纯数字标题）
    if (!/[\u4e00-\u9fffA-Za-z]/.test(title)) continue;
    // 一句话式标题（含句读）一般不是概念名
    if (/[。；;！？!?]/.test(title)) continue;
    // 同一文档内去重
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(title);
  }
  return out;
}

/**
 * 层 1 确定性抽取：从文档列表构建 Domain / Entity / Term / Document 节点与确定边
 */
function extractDeterministic(documents, wikiMetas) {
  const nodes = [];
  const edges = [];
  const domains = new Map(); // groupName → { docCount }

  for (const doc of documents) {
    const meta = wikiMetas[doc.id];
    const visible = !!meta?.visible;
    const group = asText(doc.category).split(":")[0] || "未分类";
    domains.set(group, (domains.get(group) || 0) + 1);

    const entityId = entityIdOf(doc.id);
    nodes.push({
      id: entityId,
      type: NODE_TYPES.ENTITY,
      name: asText(doc.title),
      domain: group,
      summary: "",
      docId: doc.id,
      visible,
      confidence: 1.0,
      origin: "rule",
    });

    // Document 桥接节点：独立挂载，不污染语义主图（方案 §3.1）
    nodes.push({
      id: docNodeIdOf(doc.id),
      type: NODE_TYPES.DOCUMENT,
      name: asText(doc.title),
      domain: group,
      docId: doc.id,
      visible,
      confidence: 1.0,
      origin: "rule",
    });
    // Document → Entity 单向关联（矩阵允许的组合），只作"哪篇文档讲它"的回查定位
    edges.push({
      fromId: docNodeIdOf(doc.id),
      toId: entityId,
      relation: EDGE_TYPES.MENTIONS,
      origin: "rule",
      confidence: 1.0,
      sourcePath: doc.id,
      reason: "词条源文档",
    });
    // Entity → Domain 归属：矩阵只允许 Domain-PART_OF→Domain，Entity→Domain 无边，
    // 用节点属性 domain 表达归属，避免为层级造非法边
  }

  for (const [name] of domains) {
    nodes.push({
      id: domainIdOf(name),
      type: NODE_TYPES.DOMAIN,
      name,
      domain: name,
      confidence: 1.0,
      origin: "rule",
    });
    // Domain → Entity 用 MENTIONS？矩阵允许 Domain-MENTIONS->Entity，但那是"文档提及"
    // 语义。归属关系已由 Entity.domain 属性承载，域节点只作为分类面入口，不连边。
  }

  // front-matter tags → Term（HAS_ALIAS）。tags: [A, B] 形式被 source-metadata 的
  // 单行解析压成字符串，这里自行取原始 meta.tags 再拆
  for (const doc of documents) {
    const { meta } = parseFrontMatter(doc.content);
    const tags = extractTags(meta);
    const entityId = entityIdOf(doc.id);
    for (const tag of tags.slice(0, TERM_MAX_PER_DOC)) {
      const clean = asText(tag).trim().slice(0, 24);
      if (!clean || clean === asText(doc.title)) continue;
      nodes.push({
        id: termIdOf(clean),
        type: NODE_TYPES.TERM,
        name: clean,
        domain: asText(doc.category).split(":")[0] || "未分类",
        confidence: 1.0,
        origin: "parse",
      });
      edges.push({
        fromId: entityId,
        toId: termIdOf(clean),
        relation: EDGE_TYPES.HAS_ALIAS,
        origin: "parse",
        confidence: 1.0,
        sourcePath: doc.id,
        reason: "front-matter 标签",
      });
    }
  }

  // 概念层（2026-12-26 升级）：从 Markdown 章节标题抽取概念实体，
  // 让三态闸门能锚定对话问题里的「进程与线程」「银行家算法」这类术语，
  // 而不只是整篇词条标题。同一概念跨文档 canonical 去重。
  const conceptByName = new Map();
  const pushConcept = (name, doc, sourceType) => {
    const normalized = asText(name).trim();
    if (!normalized) return;
    const key = normalized.toLowerCase();
    if (conceptByName.has(key)) return;
    conceptByName.set(key, { name: normalized, domain: asText(doc.category).split(":")[0] || "未分类", sourceType });
  };

  for (const doc of documents) {
    const { body } = parseFrontMatter(doc.content);
    // 词条标题本身也是一个概念（对话里直接问"《数据结构期末复习要点》讲了什么"可锚定）
    pushConcept(asText(doc.title), doc, "title");
    // 章节标题概念（默认每篇文档最多 CONCEPT_MAX_PER_DOC 个）
    for (const concept of extractConceptCandidates(body).slice(0, CONCEPT_MAX_PER_DOC)) {
      pushConcept(concept, doc, "heading");
    }
    // front-matter tags 作为概念别名入口（如「数据库」「操作系统」「面试」可直接锚定）
    const { meta } = parseFrontMatter(doc.content);
    for (const tag of extractTags(meta)) {
      const clean = asText(tag).trim().slice(0, 24);
      if (clean && clean !== asText(doc.title)) pushConcept(clean, doc, "tag");
    }
  }

  // 概念节点与边：concept → 所属词条 Entity（PART_OF）；Document → concept（MENTIONS 桥接，不入推理）
  const conceptTitleSet = new Set(documents.map((doc) => asText(doc.title).trim().toLowerCase()));
  for (const doc of documents) {
    const { body, meta } = parseFrontMatter(doc.content);
    const docEntity = entityIdOf(doc.id);
    const docNode = docNodeIdOf(doc.id);
    const docConcepts = new Set();
    docConcepts.add(asText(doc.title).trim());
    for (const concept of extractConceptCandidates(body).slice(0, CONCEPT_MAX_PER_DOC)) docConcepts.add(concept);
    for (const tag of extractTags(meta)) {
      const clean = asText(tag).trim().slice(0, 24);
      if (clean && clean !== asText(doc.title)) docConcepts.add(clean);
    }
    for (const concept of docConcepts) {
      const key = concept.toLowerCase();
      const conceptNode = conceptByName.get(key);
      if (!conceptNode) continue;
      nodes.push({
        id: conceptIdOf(conceptNode.name),
        type: NODE_TYPES.ENTITY,
        name: conceptNode.name,
        domain: conceptNode.domain,
        confidence: 1.0,
        origin: "parse",
        concept: true,
        sourceType: conceptNode.sourceType,
      });
      // 概念 → 词条的归属边只给"它所在这篇文档的概念"挂一次：
      // 章节概念必然属于当前词条；词条标题概念若已在另一篇文档作为标题概念挂过，则跳过避免环
      if (conceptTitleSet.has(key) && key !== asText(doc.title).trim().toLowerCase()) continue;
      edges.push({
        fromId: conceptIdOf(conceptNode.name),
        toId: docEntity,
        relation: EDGE_TYPES.PART_OF,
        origin: "parse",
        confidence: 1.0,
        sourcePath: doc.id,
        reason: conceptNode.sourceType === "title" ? "概念是词条标题" : "概念出自章节标题",
      });
      // Document → concept 桥接：闸门的 DESCRIBES 圈文档正是沿这条边回查
      edges.push({
        fromId: docNode,
        toId: conceptIdOf(conceptNode.name),
        relation: EDGE_TYPES.MENTIONS,
        origin: "rule",
        confidence: 1.0,
        sourcePath: doc.id,
        reason: "文档涵盖该概念",
      });
    }
  }

  return { nodes, edges, domains: [...domains.keys()], conceptCount: conceptByName.size };
}

function extractTags(meta) {
  const raw = meta?.tags || meta?.tag || meta?.别名 || meta?.aliases || "";
  if (Array.isArray(raw)) return raw;
  return asText(raw)
    .replace(/^\[|\]$/g, "")
    .split(/[,，;；\s]+/)
    .filter(Boolean);
}

/**
 * 层 2 LLM 语义补边：候选对交给模型判受控边，输出全部进草稿区。
 * 无 API Key（isMock）或失败时静默跳过——确定性图始终可用，语义边是增量增强。
 */
async function extractSemanticDrafts(aiService, documents, graphStore) {
  if (!aiService || typeof aiService.getCompletion !== "function") return 0;
  const entities = documents.map((doc) => ({ docId: doc.id, title: asText(doc.title), category: asText(doc.category) }));
  if (entities.length < 2) return 0;

  // 候选对：同域优先 + 标题词面重叠（与 wiki 互链的候选收窄同思路），配额截断
  const pairs = [];
  for (let i = 0; i < entities.length; i += 1) {
    for (let j = i + 1; j < entities.length; j += 1) {
      const a = entities[i];
      const b = entities[j];
      const sameDomain = a.category.split(":")[0] === b.category.split(":")[0];
      const overlap = titleOverlap(a.title, b.title);
      if (sameDomain || overlap) pairs.push([a, b]);
      if (pairs.length >= LLM_PAIR_LIMIT) break;
    }
    if (pairs.length >= LLM_PAIR_LIMIT) break;
  }
  if (pairs.length === 0) return 0;

  const allowedRelations = Object.values(EDGE_TYPES)
    .filter((relation) => relation !== EDGE_TYPES.MENTIONS)
    .join("、");
  const pairLines = pairs
    .map(([a, b]) => `- A《${a.title}》(${a.category}) ↔ B《${b.title}》(${b.category})`)
    .join("\n");
  const prompt = `你是校园知识图谱的关联编辑器。判断下列词条对之间是否存在语义关系，只能使用这些受控关系类型：${allowedRelations}。
PART_OF=层级归属；DEPENDS_ON=前置依赖；PRECEDES=流程先后；DIFFERS_FROM=易混概念区分；RATIONAL_FOR=因果/依据。

词条对：
${pairLines}

只输出 JSON 数组，每项 {"a":"《标题A》","b":"《标题B》","relation":"受控类型","reason":"不超过20字的理由","confidence":0~1}。
没有把握的不要输出，宁缺毋滥。无任何关系输出 []。`;

  let result;
  try {
    result = await aiService.getCompletion(prompt, [], { timeout: LLM_TIMEOUT_MS, retries: 0, queue: "background" });
  } catch (error) {
    logEvent("warn", "kg_semantic_llm_failed", { error: error.message });
    return 0;
  }
  if (!result || result.isMock) return 0;
  const items = parseJsonArray(result.content);
  if (!Array.isArray(items)) return 0;

  const titleByDoc = new Map(documents.map((doc) => [asText(doc.title), doc.id]));
  let draftCount = 0;
  for (const item of items) {
    const aId = titleByDoc.get(asText(item?.a).replace(/[《》]/g, "").trim());
    const bId = titleByDoc.get(asText(item?.b).replace(/[《》]/g, "").trim());
    const relation = asText(item?.relation).toUpperCase();
    const confidence = Number(item?.confidence);
    if (!aId || !bId || aId === bId) continue;
    if (!Object.values(EDGE_TYPES).includes(relation) || relation === EDGE_TYPES.MENTIONS) continue;
    // 矩阵预检：Entity→Entity 之外的组合不进草稿（草稿也必须落在受控 Schema 内）
    if (!EDGE_MATRIX.Entity?.Entity?.includes(relation)) continue;
    await graphStore.addDraft({
      fromId: entityIdOf(aId),
      toId: entityIdOf(bId),
      relation,
      weight: EDGE_DEFAULT_WEIGHT[relation] ?? 0.5,
      reason: asText(item?.reason).slice(0, 120),
      confidence: Number.isFinite(confidence) ? Math.min(Math.max(confidence, 0), 1) : 0.5,
      sourcePath: "llm:semantic-extract",
    });
    draftCount += 1;
  }
  return draftCount;
}

function titleOverlap(a, b) {
  const setA = new Set(asText(a).match(/[\u4e00-\u9fff]{2,}|[a-zA-Z][a-zA-Z0-9]+/gi) || []);
  const setB = new Set(asText(b).match(/[\u4e00-\u9fff]{2,}|[a-zA-Z][a-zA-Z0-9]+/gi) || []);
  for (const term of setA) if (term.length >= 2 && setB.has(term)) return true;
  return false;
}

function parseJsonArray(text) {
  const start = asText(text).indexOf("[");
  const end = asText(text).lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(asText(text).slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

class GraphBuilder {
  constructor({ store, documentService, aiService } = {}) {
    this.documentService = documentService;
    this.aiService = aiService;
    this.graphStore = new GraphStore({ store });
  }

  /**
   * 全量重建：确定性层直接落库；LLM 语义层只产草稿。
   * @param {{ forceSemantic?: boolean }} options forceSemantic 跳过签名比对强制跑 LLM
   */
  async rebuild({ forceSemantic = false } = {}) {
    const startedAt = Date.now();
    const { documents } = await this.documentService.listDocuments({ page: 1, limit: 100_000 });
    const wikiService = new WikiService({ documentService: this.documentService });
    const metas = await wikiService.listMeta();

    // 内容签名：任何文档 revision 变化都推进；签名相同且语义层已跑过时跳过 LLM
    const signature = crypto
      .createHash("sha256")
      .update(documents.map((doc) => `${doc.id}:${doc.sourceRevision || doc.contentLength}:${metas[doc.id]?.visible ? 1 : 0}`).join("|"))
      .digest("hex")
      .slice(0, 16);
    const meta = await this.graphStore.getMeta();

    await this.graphStore.clearAll();

    const { nodes, edges, domains, conceptCount } = extractDeterministic(documents, metas);
    for (const node of nodes) await this.graphStore.upsertNode(node);
    for (const edge of edges) await this.graphStore.upsertEdge({ ...edge, weight: EDGE_DEFAULT_WEIGHT[edge.relation] });

    // semanticAttempted：语义层真正跑过才算（isMock/失败也算——同样的输入没必要反复试）；
    // 显式关闭（KG_SEMANTIC_DRAFT=false）时不标记，重新开启后的下一次重建会补跑
    const semanticSkipped = !forceSemantic && meta.signature === signature && meta.semanticAttempted === true;
    let draftCount = 0;
    let semanticAttempted = meta.semanticAttempted === true;
    if (semanticSkipped) {
      logEvent("info", "kg_rebuild_semantic_skipped", { signature, reason: "signature_unchanged" });
    } else if (require("../../config").graph?.semanticDraftEnabled === false) {
      logEvent("info", "kg_rebuild_semantic_disabled", { reason: "KG_SEMANTIC_DRAFT=false" });
    } else {
      draftCount = await extractSemanticDrafts(this.aiService, documents, this.graphStore);
      semanticAttempted = true;
    }

    const buildMeta = {
      signature,
      builtAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      nodeCount: nodes.length,
      edgeCount: edges.length,
      domainCount: domains.length,
      conceptCount: conceptCount || 0,
      draftCount,
      semanticAttempted,
      documentCount: documents.length,
    };
    await this.graphStore.setMeta(buildMeta);
    logEvent("info", "kg_rebuild_done", buildMeta);
    return buildMeta;
  }

  /**
   * 文档删除联动：摘除对应 Entity 与 Document 桥接节点（级联清边）
   */
  async removeDocument(docId) {
    await this.graphStore.removeNode(entityIdOf(docId));
    await this.graphStore.removeNode(docNodeIdOf(docId));
    const meta = await this.graphStore.getMeta();
    if (meta.documentCount) await this.graphStore.setMeta({ ...meta, documentCount: Math.max(0, meta.documentCount - 1) });
    logEvent("info", "kg_document_removed", { docId });
  }
}

module.exports = {
  GraphBuilder,
  GraphStore,
  extractDeterministic,
  extractSemanticDrafts,
  entityIdOf,
  domainIdOf,
  termIdOf,
  docNodeIdOf,
};
