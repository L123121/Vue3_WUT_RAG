"use strict";

const config = require("../../config");
const { logEvent } = require("../observability/observability.service");

/** 向量删除成功后的元数据/百科/图谱清理；失败时保留可重试的文档记录。 */
async function deleteDocumentMetadata(service, docId, docMeta) {
  if (docMeta.contentHash) {
    await service.store.srem(service._hashKey(docMeta.contentHash), docId).catch(() => {});
  }
  await service.store.del(`document:${docId}`);
  await service.store.srem("documents:all", docId);
  await service._deleteSummary(docId);

  if (typeof service.store.hget === "function" && typeof service.store.hdel === "function") {
    try {
      const { WikiService } = require("../wiki/wiki.service");
      await new WikiService({ store: service.store, documentService: service }).removeDocumentMetadata(docId);
    } catch (error) {
      logEvent("warn", "wiki_metadata_cleanup_failed", { docId, error: error.message });
    }
    if (config.graph?.enabled !== false) {
      try {
        const { GraphBuilder } = require("../graph/graph-builder.service");
        await new GraphBuilder({ documentService: service }).removeDocument(docId);
      } catch (error) {
        logEvent("warn", "kg_document_cleanup_failed", { docId, error: error.message });
      }
    }
  }
  service._markCorpusChanged("document_delete", docId);
}

module.exports = { deleteDocumentMetadata };
