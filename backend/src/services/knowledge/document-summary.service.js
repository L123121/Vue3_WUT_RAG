"use strict";

const { logEvent } = require("../observability/observability.service");

function summarySupported(service) {
  return typeof service.store.upsertDocumentSummary === "function"
    && typeof service.store.listDocumentSummaries === "function"
    && typeof service.store.deleteDocumentSummary === "function"
    && typeof service.store.listDocumentSummaryIds === "function";
}

function summaryOf(meta, fields) {
  const summary = {};
  for (const field of fields) {
    if (meta && meta[field] !== undefined && meta[field] !== null) summary[field] = meta[field];
  }
  return summary;
}

async function upsertSummary(service, meta) {
  if (!meta || !meta.id || typeof service.store.upsertDocumentSummary !== "function") return;
  try {
    await service.store.upsertDocumentSummary(service._summaryOf(meta));
  } catch (error) {
    logEvent("warn", "document_summary_upsert_failed", { docId: meta.id, error: error.message });
  }
}

async function deleteSummary(service, docId) {
  if (typeof service.store.deleteDocumentSummary !== "function") return;
  try {
    await service.store.deleteDocumentSummary(docId);
  } catch (error) {
    logEvent("warn", "document_summary_delete_failed", { docId, error: error.message });
  }
}

async function ensureSummaryIndex(service) {
  if (!service._summarySupported()) return false;
  try {
    const [summaryIds, docIds] = await Promise.all([
      service.store.listDocumentSummaryIds(),
      service.store.smembers("documents:all"),
    ]);
    const summarySet = new Set(summaryIds);
    const docSet = new Set(docIds);
    if (summaryIds.length === docIds.length && docIds.every((id) => summarySet.has(id))) return true;

    const metas = await service._readDocListMetas(docIds);
    await service._backfillSourceRevisions(metas);
    for (const meta of metas) {
      if (meta?.id) await service._upsertSummary(meta);
    }
    for (const id of summaryIds) {
      if (!docSet.has(id)) await service._deleteSummary(id);
    }
    return true;
  } catch (error) {
    logEvent("warn", "document_summary_index_sync_failed", { error: error.message });
    return false;
  }
}

module.exports = { summarySupported, summaryOf, upsertSummary, deleteSummary, ensureSummaryIndex };
