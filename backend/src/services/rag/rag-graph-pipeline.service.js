"use strict";

const { logEvent } = require("../observability/observability.service");

function emptyPipeline(message) {
  return {
    context: "",
    sources: [],
    topChunks: [],
    questionType: null,
    rewrittenQuery: message,
    hasReliableCandidates: false,
    fallbackReason: "no_reliable_sources",
  };
}

/** graph 未命中时仍返回带路由元数据的空管道，供 SSE/trace 记录真实回退状态。 */
function markGraphFallback(pipeline, message, graphMetadata) {
  const selected = pipeline || emptyPipeline(message);
  return {
    ...selected,
    retrieval: { ...(selected.retrieval || {}), ...graphMetadata },
  };
}

/** 将 JEV 图谱路由审计信息写入最终 retrieval/trace。 */
function applyGraphRouteMetadata(pipeline, options) {
  if (!pipeline?.retrieval || options.route !== "graph" || !options.graphRoute) return pipeline;
  return {
    ...pipeline,
    retrieval: {
      ...pipeline.retrieval,
      graphRoute: {
        provider: options.graphRoute.provider || "baseline",
        intent: options.graphRoute.intent || "graph_query",
        confidence: options.graphRoute.confidence ?? null,
      },
    },
  };
}

/** 统一解析图谱三态；图谱故障与真实未命中分开记录，便于监控。 */
async function resolveGraphPipeline(svc, message, options) {
  // rag 是显式全文检索路由；即使全局图谱开启，也不能被 found 短路。
  if (options.graphGate === false || options.route === "rag") {
    return { graphGate: null, graphPipeline: null, graphAux: null, graphMetadata: null };
  }
  if (options.graphGate !== true && options.route !== "graph") {
    return { graphGate: null, graphPipeline: null, graphAux: null, graphMetadata: null };
  }
  let graphGate = null;
  let graphFallback = "not_found";
  try {
    graphGate = await svc._tryGraphPipeline(message, options);
    graphFallback = graphGate?.state === "ambiguous" ? "ambiguous" : "not_found";
  } catch (error) {
    graphFallback = "error";
    logEvent("warn", "rag_graph_gate_failed_fallback", { error: error.message });
  }
  return {
    graphGate,
    graphPipeline: graphGate && graphGate.state !== "ambiguous" ? graphGate : null,
    graphAux: graphGate?.state === "ambiguous" ? graphGate : null,
    graphMetadata: { graphRequested: true, graphFallback },
  };
}

/** ambiguous 候选只作辅助来源，不替代 Qdrant 主检索。 */
function appendGraphAux(pipeline, graphAux) {
  if (!graphAux?.candidateDocs?.length || !pipeline) return pipeline;
  return {
    ...pipeline,
    sources: [
      ...(pipeline.sources || []),
      ...graphAux.candidateDocs.slice(0, 2).map((doc) => ({
        id: doc.docId,
        docId: doc.docId,
        title: doc.title,
        category: doc.domain,
        score: doc.weight * 0.5,
        sourceType: "graph_aux",
        graphConcept: doc.conceptName,
      })),
    ],
    retrieval: {
      ...(pipeline.retrieval || {}),
      graphAmbiguous: graphAux.candidates.map((candidate) => candidate.name),
    },
  };
}

module.exports = { emptyPipeline, markGraphFallback, resolveGraphPipeline, appendGraphAux, applyGraphRouteMetadata };
