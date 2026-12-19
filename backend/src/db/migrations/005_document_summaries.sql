-- 文档列表摘要索引：listDocuments 直接按 (category, created_at) 分页查询，
-- 不再先读出全部文档摘要再在内存里排序切片（文档量增长后的分页下推）。
CREATE TABLE IF NOT EXISTS document_summaries (
  id           TEXT PRIMARY KEY,
  category     TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_document_summaries_created
  ON document_summaries (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_document_summaries_category_created
  ON document_summaries (category, created_at DESC);
