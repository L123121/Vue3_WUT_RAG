"use strict";

const { logEvent } = require("../observability/observability.service");

/** 空库自动重建：与手动 reindex 共用 DocumentService 的跨进程写协调域。 */
async function rebuildFromDocuments(vectorStore, docs) {
  logEvent("info", "vector_store_rebuild_start", { docCount: docs.length });
  const startedAt = Date.now();
  const { IndexingService } = require("./indexing.service");
  const { EmbeddingService } = require("./embedding.service");
  const { DocumentService } = require("./document.service");
  const indexing = new IndexingService(vectorStore, new EmbeddingService());
  const documentService = new DocumentService({ indexingService: indexing });
  await documentService.reindexAll(docs);
  logEvent("info", "vector_store_rebuild_done", {
    pointCount: vectorStore._pointCount,
    elapsedMs: Date.now() - startedAt,
  });
}

module.exports = { rebuildFromDocuments };
