"use strict";

const {
  emptyPipeline,
  markGraphFallback,
  resolveGraphPipeline,
  appendGraphAux,
  applyGraphRouteMetadata,
} = require("./rag-graph-pipeline.service");

/** Wiki 优先 + 图谱三态 + Qdrant 回退的共享管道，流式/非流式共用。 */
async function tryGraphAwarePipelines(svc, message, history, options, tracer, onEvent) {
  const { graphPipeline, graphAux, graphMetadata } = await resolveGraphPipeline(svc, message, options);
  const emitted = [];
  const emittedRetrievals = new Set();
  const collectEvent = (event) => {
    if (event.type === "retrieval") {
      if (emittedRetrievals.has(event.retrieval)) return;
      emittedRetrievals.add(event.retrieval);
      if (graphMetadata) Object.assign(event.retrieval, graphMetadata);
    }
    emitted.push(event);
    onEvent?.(event);
  };

  const wikiPipeline = graphPipeline ? null : await svc._tryWikiPipeline(message, options);
  const useWikiHybrid = wikiPipeline && svc.wikiFirstHybridEnabled && options.wikiHybrid !== false;
  const needsQdrant = !graphPipeline && (Boolean(graphMetadata) || !wikiPipeline || useWikiHybrid);
  const ragPipelineResult = needsQdrant
    ? await svc._runRAGPipeline(message, history, { ...options, tracer, ...(onEvent ? { onEvent: collectEvent } : {}) })
    : null;
  if (graphMetadata && ragPipelineResult?.retrieval) Object.assign(ragPipelineResult.retrieval, graphMetadata);

  let pipeline = graphPipeline || ragPipelineResult || wikiPipeline;
  if (graphMetadata && !graphPipeline) pipeline = markGraphFallback(ragPipelineResult || wikiPipeline, message, graphMetadata);
  if (onEvent && graphMetadata && !graphPipeline && pipeline) {
    if (!emitted.some((event) => event.type === "retrieval")) {
      collectEvent({ type: "retrieval", retrieval: pipeline.retrieval });
    }
    if (!emitted.some((event) => event.type === "sources")) {
      collectEvent({ type: "sources", sources: pipeline.sources || [] });
    }
  }

  pipeline = appendGraphAux(pipeline, graphAux);
  if (onEvent && graphMetadata && pipeline) {
    const retrievalEvent = emitted.find((event) => event.type === "retrieval");
    if (retrievalEvent) retrievalEvent.retrieval = pipeline.retrieval;
    const sourcesEvent = emitted.find((event) => event.type === "sources");
    if (sourcesEvent) sourcesEvent.sources = pipeline.sources || [];
    else collectEvent({ type: "sources", sources: pipeline.sources || [] });
  }
  if (!pipeline) pipeline = emptyPipeline(message);
  pipeline = applyGraphRouteMetadata(pipeline, options);
  return { pipeline, graphPipeline, graphAux, ragPipelineResult };
}

module.exports = { tryGraphAwarePipelines };
