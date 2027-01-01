"use strict";

/**
 * 路由分类的唯一事实来源。
 *
 * 此前 `ROUTE_MAP`（intent-router：意图 → 路由）与 `ROUTE_TO_INTENT`（jev-decision：
 * 路由 → 意图）是两份互相反向的字符串表，靠字面量耦合 —— 任一侧改名都会静默
 * 产生 undefined 路由。这里合并为单一常量，两侧都从它派生。
 */

const INTENT_TYPES = Object.freeze({
  GRAPH_QUERY: "graph_query",         // 可锚定词条/章节概念，图谱优先导航，未命中回退 Qdrant → graph
  KNOWLEDGE_QUERY: "knowledge_query", // 正文事实/原文/精确条款/多文档证据，强制 Qdrant → rag
  GENERAL_CHAT: "general_chat",       // 普通闲聊 → chat
  COMPLEX_TASK: "complex_task",       // 需要已注册只读工具协作的多轮问答 → agent
});

const ROUTES = Object.freeze({
  chat: { intent: INTENT_TYPES.GENERAL_CHAT, description: "普通对话" },
  graph: { intent: INTENT_TYPES.GRAPH_QUERY, description: "可锚定知识的图谱导航" },
  rag: { intent: INTENT_TYPES.KNOWLEDGE_QUERY, description: "知识库全文检索" },
  agent: { intent: INTENT_TYPES.COMPLEX_TASK, description: "只读工具协作问答" },
});

const ROUTE_NAMES = Object.freeze(Object.keys(ROUTES));
const ALLOWED_ROUTES = new Set(ROUTE_NAMES);

const routeOfIntent = (intent) => {
  const entry = ROUTE_NAMES.find((route) => ROUTES[route].intent === intent);
  return entry || "chat";
};

const intentOfRoute = (route) => ROUTES[route]?.intent || INTENT_TYPES.GENERAL_CHAT;

const isAllowedRoute = (route) => ALLOWED_ROUTES.has(route);

const normalizeIntent = (intent) => (
  Object.values(INTENT_TYPES).includes(intent) ? intent : null
);

module.exports = {
  INTENT_TYPES,
  ROUTES,
  ROUTE_NAMES,
  ALLOWED_ROUTES,
  routeOfIntent,
  intentOfRoute,
  isAllowedRoute,
  normalizeIntent,
};
