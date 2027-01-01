"use strict";

const crypto = require("crypto");
const { logEvent } = require("../observability/observability.service");

/** 仅读取列表所需字段，避免把全库正文装入内存。 */
async function readDocListMetas(service, docIds, fields) {
  if (docIds.length === 0) return [];
  if (typeof service.store.hmget === "function") {
    const pipeline = typeof service.store.pipeline === "function" ? service.store.pipeline() : null;
    if (pipeline && typeof pipeline.hmget === "function") {
      docIds.forEach((id) => pipeline.hmget(`document:${id}`, fields));
      const results = await pipeline.exec();
      return results
        .map(([err, data]) => (err ? null : data))
        .filter((data) => data && data.id);
    }
    const rows = await Promise.all(docIds.map((id) => service.store.hmget(`document:${id}`, fields)));
    return rows.filter((data) => data && data.id);
  }

  const pipeline = service.store.pipeline();
  docIds.forEach((id) => pipeline.hgetall(`document:${id}`));
  const results = await pipeline.exec();
  return results
    .map(([, data]) => data)
    .filter((data) => data && data.id);
}

/** 为历史文档补 sourceRevision；缺失时按需读取正文并写回。 */
async function backfillSourceRevisions(service, metas) {
  for (const meta of metas) {
    if (!meta || meta.sourceRevision) continue;
    if (typeof meta.content === "string") {
      meta.sourceRevision = crypto.createHash("sha256").update(meta.content, "utf8").digest("hex");
      continue;
    }
    if (typeof service.store.hget !== "function") continue;
    try {
      const content = await service.store.hget(`document:${meta.id}`, "content");
      if (typeof content !== "string") continue;
      const revision = crypto.createHash("sha256").update(content, "utf8").digest("hex");
      meta.sourceRevision = revision;
      if (typeof service.store.hset === "function") {
        Promise.resolve(service.store.hset(`document:${meta.id}`, { sourceRevision: revision })).catch(() => {});
      }
      await service._upsertSummary(meta);
    } catch (error) {
      logEvent("warn", "document_source_revision_backfill_failed", { docId: meta.id, error: error.message });
    }
  }
}

/** 摘要索引 SQL 分页优先，不支持时回退内存过滤/排序/分页。 */
async function listDocuments(service, { category, page = 1, limit = 20 } = {}) {
  if (service._summarySupported() && await service._ensureSummaryIndex()) {
    const { items, total } = await service.store.listDocumentSummaries({ category, page, limit });
    await backfillSourceRevisions(service, items);
    return {
      documents: items.map((doc) => service._normalizeDocMeta(doc, { includeContent: false })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  const docIds = await service.store.smembers("documents:all");
  const metas = await readDocListMetas(service, docIds);
  await backfillSourceRevisions(service, metas);
  let documents = metas.map((doc) => service._normalizeDocMeta(doc, { includeContent: false }));
  if (category) documents = documents.filter((doc) => doc.category === category);
  documents.sort((a, b) => b.createdAt - a.createdAt);
  const total = documents.length;
  const start = (page - 1) * limit;
  return {
    documents: documents.slice(start, start + limit),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

module.exports = { readDocListMetas, backfillSourceRevisions, listDocuments };
