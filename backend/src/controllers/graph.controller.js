"use strict";

/**
 * 知识图谱控制器（2026-12-26 新增）
 *
 * 读接口登录可用（图谱浏览是阅读功能）；重建/草稿审批仅管理员（写门禁，
 * 与文档管理接口对齐）。三态闸门在 service 层，控制器只做参数与错误映射。
 */

const { GraphStore } = require("../services/graph/graph-store.service");
const { GraphBuilder } = require("../services/graph/graph-builder.service");
const graphQuery = require("../services/graph/graph-query.service");
const { successResponse, errorResponse } = require("../utils/response");
const { logEvent } = require("../services/observability/observability.service");

const graphStore = new GraphStore({});
let graphBuilder = null;

const getBuilder = () => {
  if (!graphBuilder) graphBuilder = new GraphBuilder({});
  return graphBuilder;
};

const listOverview = async (req, res, next) => {
  try {
    const [nodes, edges, meta, drafts] = await Promise.all([
      graphStore.getAllNodes(),
      graphStore.getAllEdges({ includeDraftConfidence: false }),
      graphStore.getMeta(),
      req.role === "admin" ? graphStore.listDrafts() : Promise.resolve([]),
    ]);

    const domainNodes = nodes.filter((node) => node.type === "Domain");
    const entityNodes = nodes.filter((node) => node.type === "Entity");
    const termNodes = nodes.filter((node) => node.type === "Term");

    successResponse(res, {
      meta: {
        builtAt: meta.builtAt || "",
        signature: meta.signature || "",
        documentCount: meta.documentCount || 0,
        domainCount: domainNodes.length,
        entityCount: entityNodes.length,
        termCount: termNodes.length,
        edgeCount: edges.length,
        draftCount: drafts.length,
      },
      domains: domainNodes.map((node) => ({ id: node.id, name: node.name })),
      entities: entityNodes.map((node) => ({
        id: node.id,
        name: node.name,
        domain: node.domain,
        docId: node.docId,
        visible: node.visible !== false,
      })),
      terms: termNodes.map((node) => ({ id: node.id, name: node.name })),
      edges: edges.map((edge) => ({
        id: edge.id,
        fromId: edge.fromId,
        toId: edge.toId,
        relation: edge.relation,
        weight: edge.weight,
        reason: edge.reason,
        origin: edge.origin,
        confidence: edge.confidence,
      })),
      drafts,
    }, "获取成功");
  } catch (error) {
    logEvent("error", "kg_overview_failed", { error: error.message, stack: error.stack });
    next(error);
  }
};

/**
 * 三态锚定查询：found（含探索结果）/ ambiguous（候选消歧）/ not_found（硬拒答）
 */
const anchorQuery = async (req, res, next) => {
  try {
    const query = String(req.body?.query || req.query?.query || "").trim();
    if (!query) return errorResponse(res, "查询不能为空", 400);
    const maxHops = Math.min(Math.max(parseInt(req.body?.maxHops, 10) || 2, 1), 2);

    const anchored = await graphQuery.anchor(graphStore, query);
    if (anchored.state === "not_found") {
      // 方案红线：not_found 硬短路诚实拒答，不做全库向量硬答兜底
      return successResponse(res, {
        state: "not_found",
        query,
        message: "图谱中没有找到与该查询匹配的概念。校园知识图谱只覆盖已录入的知识库词条——诚实告知不知道，比编造更可靠。",
      }, "图谱未命中");
    }

    if (anchored.state === "ambiguous") {
      return successResponse(res, {
        state: "ambiguous",
        query,
        candidates: anchored.candidates.map((item) => ({
          id: item.node.id,
          name: item.node.name,
          type: item.node.type,
          domain: item.node.domain,
          score: Number(item.score.toFixed(3)),
        })),
        message: anchored.message,
      }, "图谱命中多个候选");
    }

    const exploration = await graphQuery.explore(graphStore, [anchored.anchor.node.id], {
      query,
      maxHops,
    });
    successResponse(res, {
      state: "found",
      query,
      anchor: {
        id: anchored.anchor.node.id,
        name: anchored.anchor.node.name,
        type: anchored.anchor.node.type,
        domain: anchored.anchor.node.domain,
        score: Number(anchored.anchor.score.toFixed(3)),
      },
      ...exploration,
    }, "图谱命中");
  } catch (error) {
    logEvent("error", "kg_anchor_failed", { error: error.message, stack: error.stack });
    next(error);
  }
};

/**
 * 单节点邻域探索（前端图谱视图的点击展开）
 */
const exploreNode = async (req, res, next) => {
  try {
    const nodeId = String(req.params.nodeId || "");
    const node = await graphStore.getNode(nodeId);
    if (!node) return errorResponse(res, "节点不存在", 404);
    const maxHops = Math.min(Math.max(parseInt(req.body?.maxHops ?? req.query?.maxHops, 10) || 1, 1), 2);
    const result = await graphQuery.explore(graphStore, [nodeId], {
      query: String(req.body?.query || req.query?.query || node.name || ""),
      maxHops,
    });
    successResponse(res, {
      anchor: { id: node.id, name: node.name, type: node.type, domain: node.domain },
      nodes: result.nodes.map((item) => ({
        id: item.node.id,
        name: item.node.name,
        type: item.node.type,
        domain: item.node.domain,
        docId: item.node.docId || "",
        score: Number(item.score.toFixed(3)),
        path: item.path,
      })),
    }, "获取成功");
  } catch (error) {
    logEvent("error", "kg_explore_failed", { error: error.message, nodeId: req.params?.nodeId, stack: error.stack });
    next(error);
  }
};

const rebuild = async (req, res, next) => {
  try {
    const meta = await getBuilder().rebuild({ forceSemantic: req.body?.forceSemantic === true });
    successResponse(res, meta, "知识图谱重建完成");
  } catch (error) {
    logEvent("error", "kg_rebuild_failed", { error: error.message, stack: error.stack });
    next(error);
  }
};

const listDrafts = async (_req, res, next) => {
  try {
    const drafts = await graphStore.listDrafts();
    successResponse(res, { drafts }, "获取成功");
  } catch (error) {
    logEvent("error", "kg_drafts_list_failed", { error: error.message, stack: error.stack });
    next(error);
  }
};

const resolveDraft = async (req, res, next) => {
  try {
    const { draftId } = req.params;
    const approve = req.body?.approve === true;
    const result = await graphStore.resolveDraft(draftId, { approve, weight: req.body?.weight });
    successResponse(res, result, approve ? "草稿已晋升为正式关系" : "草稿已驳回");
  } catch (error) {
    if (error.code === "DRAFT_NOT_FOUND") return errorResponse(res, error.message, 404);
    if (error.code === "ILLEGAL_EDGE") return errorResponse(res, error.message, 409);
    logEvent("error", "kg_draft_resolve_failed", { error: error.message, draftId: req.params?.draftId, stack: error.stack });
    next(error);
  }
};

module.exports = { listOverview, anchorQuery, exploreNode, rebuild, listDrafts, resolveDraft };
