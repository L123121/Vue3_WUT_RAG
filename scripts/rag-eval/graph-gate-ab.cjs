#!/usr/bin/env node
"use strict";

/**
 * GraphRAG 闸门 vs Qdrant 背靠背评测（离线检索，不调用生成模型）。
 *
 * 在独立临时 SQLite + 临时 Qdrant collection 中按 corpus-manifest 重建真实索引，
 * 直接调用生产 RagService.localSearchChat({ retrieveOnly:true })。两组共用同一索引/参数，
 * 逐题交错执行，比较最终进入上下文的文档级 Recall/MRR/nDCG@5/Precision 与空结果率。
 *
 * 前置：QDRANT_URL 指向临时 Qdrant（端口/存储必须与开发库隔离）；模型缓存齐全。
 * 用法：node scripts/rag-eval/graph-gate-ab.cjs --dataset ... --run-dir ...
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "../..");
const argv = process.argv.slice(2);
function option(name, fallback = null) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}
if (argv.includes("--help")) {
  console.log(`用法: node scripts/rag-eval/graph-gate-ab.cjs [选项]

  --dataset <路径>          评测集，默认 scripts/rag-eval/dataset/full-coverage-qa.json
  --run-dir <目录>          隔离运行目录，默认 scripts/rag-eval/results/graph-gate-ab/<时间戳>
  --corpus-dir <目录>       清单源文件目录，默认 ragdata
  --limit <数量>            仅运行前 N 条有效题（调试用，正式报告不建议）
  --keep                    保留临时 SQLite/Qdrant 数据供复查
  --reuse-index             复用同一 run-dir 的临时索引，仅重跑检索对比
  --start-qdrant <路径>     可选：启动 WSL 中的临时 Qdrant（Linux ELF）
  --port <端口>             临时 Qdrant REST 端口，默认 16333

脚本不会读取 backend/.env，不会写开发 SQLite 或现有 Qdrant collection。
需要真实 BGE embedding/reranker 权重；没有 Qdrant 时给出明确错误而非伪造效果。`);
  process.exit(0);
}

const datasetPath = path.resolve(ROOT, option("--dataset", "scripts/rag-eval/dataset/full-coverage-qa.json"));
const runDir = path.resolve(ROOT, option("--run-dir", `scripts/rag-eval/results/graph-gate-ab/${Date.now()}`));
const corpusDir = path.resolve(ROOT, option("--corpus-dir", "ragdata"));
const keep = argv.includes("--keep");
const limit = Math.max(0, Number(option("--limit", "0")) || 0);
const qdrantBinary = option("--start-qdrant", null);
const qdrantPort = Number(option("--port", "16333"));
const sqliteBinding = process.env.GRAPH_AB_SQLITE_BINDING || null;
const reuseIndex = argv.includes("--reuse-index");

function prepareIsolatedEnv() {
  fs.mkdirSync(path.join(runDir, "sqlite"), { recursive: true });
  fs.mkdirSync(path.join(runDir, "qdrant"), { recursive: true });
  Object.assign(process.env, {
    NODE_ENV: "test",
    VITEST: "1",
    DATABASE_BACKEND: "sqlite",
    SQLITE_DB_PATH: path.join(runDir, "sqlite/store.db"),
    QDRANT_URL: process.env.QDRANT_URL || `http://127.0.0.1:${qdrantPort}`,
    QDRANT_COLLECTION: "wuli_elf_graph_gate_ab",
    EMBEDDING_PROVIDER: "local",
    EMBEDDING_MODEL: "Xenova/bge-small-zh-v1.5",
    EMBEDDING_DIMENSIONS: "512",
    EMBEDDING_CACHE_DIR: path.join(ROOT, ".model-cache"),
    EMBEDDING_LOCAL_FILES_ONLY: "true",
    RAG_CACHE_ENABLED: "false",
    RAG_SEMANTIC_CACHE_ENABLED: "false",
    RAG_WIKI_FIRST_ENABLED: "false",
    RAG_WIKI_HYBRID_ENABLED: "false",
    RAG_HYDE_ENABLED: "false",
    RAG_STEP_BACK_ENABLED: "false",
    AGENTIC_RAG_ENABLED: "false",
    KG_SEMANTIC_DRAFT: "false",
    KG_ENABLED: "true",
    KG_RAG_GATE: "true",
    JEV_DECISION_ENABLED: "false",
    OCR_ENABLED: "false",
    OCR_TABLE_ENABLED: "false",
    AI_API_KEY: "offline-retrieval-only",
    AI_BASE_URL: "http://127.0.0.1:1/v1",
    JWT_SECRET: "offline-eval-only",
    REDIS_URL: "",
    OTEL_EXPORTER_OTLP_ENDPOINT: "",
    OTEL_TRACING_ENABLED: "false",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForQdrant(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "未返回响应";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(process.env.QDRANT_URL + "/collections", { signal: globalThis.AbortSignal.timeout(1000) });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await wait(200);
  }
  throw new Error(`临时 Qdrant 未在 ${timeoutMs}ms 内就绪 (${process.env.QDRANT_URL}): ${lastError}`);
}

async function startTemporaryQdrant() {
  if (!qdrantBinary) return null;
  if (process.platform !== "linux" && !/^\/mnt\//.test(qdrantBinary)) {
    throw new Error("仓库自带 Qdrant 是 Linux ELF；请在 WSL 中运行本脚本，或传 --start-qdrant /mnt/d/.../qdrant");
  }
  const configPath = path.join(runDir, "qdrant-config.yaml");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, [
    "service:",
    "  host: 127.0.0.1",
    `  api_port: ${qdrantPort}`,
    `  grpc_port: ${qdrantPort + 1}`,
    "storage:",
    `  storage_path: ${JSON.stringify(path.join(runDir, "qdrant"))}`,
    "telemetry_disabled: true",
    "",
  ].join("\n"));
  const logPath = path.join(runDir, "qdrant.log");
  const log = fs.openSync(logPath, "a");
  const child = spawn(qdrantBinary, ["--config-path", configPath], { cwd: ROOT, stdio: ["ignore", log, log] });
  child.once("error", (error) => logEvent("error", "eval_qdrant_spawn_failed", { message: error.message }));
  return child;
}

let logEvent = () => {};
function setLogger(fn) { logEvent = fn; }

function supportedFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(md|docx|pptx|txt|pdf)$/i.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function normalizeTitle(title) {
  return String(title || "").replace(/[()（）《》]/g, "").trim();
}

function fileIndex() {
  const index = new Map();
  for (const file of supportedFiles(corpusDir)) {
    const key = normalizeTitle(path.basename(file, path.extname(file)));
    if (index.has(key)) throw new Error(`语料存在同名文件，无法确定唯一来源: ${index.get(key)} / ${file}`);
    index.set(key, file);
  }
  return index;
}

function validateDataset(dataset) {
  if (!Array.isArray(dataset)) throw new Error("评测集必须是 JSON 数组");
  const seen = new Set();
  return dataset.filter((item) => {
    if (!item || typeof item.question !== "string"
      || !Array.isArray(item.relevant_doc_ids)
      || !item.relevant_doc_ids.some((id) => typeof id === "string" && id.startsWith("doc_"))) return false;
    if (seen.has(item.id)) throw new Error(`评测集存在重复 id: ${item.id}`);
    seen.add(item.id);
    return true;
  });
}

function rankDocIds(sources) {
  const seen = new Set();
  const ids = [];
  for (const source of sources || []) {
    const id = source?.docId || source?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function queryMetrics(rankedIds, relevantIds, k = 5) {
  const relevant = new Set(relevantIds);
  const top = rankedIds.slice(0, k);
  const hits = relevantIds.filter((id) => rankedIds.includes(id));
  const topHits = top.filter((id) => relevant.has(id)).length;
  const firstRank = rankedIds.findIndex((id) => relevant.has(id));
  const dcg = top.reduce((sum, id, index) => sum + (relevant.has(id) ? 1 / Math.log2(index + 2) : 0), 0);
  const ideal = Array.from({ length: Math.min(relevant.size, k) }).reduce((sum, _, index) => sum + 1 / Math.log2(index + 2), 0);
  return {
    recall: hits.length / relevantIds.length,
    recallAt5: topHits / relevantIds.length,
    precisionAt5: topHits / k,
    mrr: firstRank >= 0 ? 1 / (firstRank + 1) : 0,
    ndcgAt5: ideal > 0 ? Math.min(dcg / ideal, 1) : 0,
    hitRate: hits.length > 0 ? 1 : 0,
  };
}

function aggregate(results) {
  const valid = results.filter((item) => item.metrics);
  const names = ["recall", "recallAt5", "precisionAt5", "mrr", "ndcgAt5", "hitRate"];
  const output = { evaluated: valid.length, emptyRate: results.length ? results.filter((item) => !item.rankedDocIds.length).length / results.length : 0 };
  for (const name of names) output[name] = valid.length ? valid.reduce((sum, item) => sum + item.metrics[name], 0) / valid.length : 0;
  return output;
}

function evaluateArms(baseline, graph) {
  const fail = [];
  for (const key of ["recall", "recallAt5", "precisionAt5", "mrr", "ndcgAt5", "hitRate"]) {
    if (graph[key] + 1e-12 < baseline[key]) fail.push(`${key}: graph=${graph[key].toFixed(4)} < baseline=${baseline[key].toFixed(4)}`);
  }
  if (graph.emptyRate > baseline.emptyRate + 1e-12) fail.push(`emptyRate: graph=${graph.emptyRate.toFixed(4)} > baseline=${baseline.emptyRate.toFixed(4)}`);
  return { passed: fail.length === 0, failures: fail };
}

function printSummary(report) {
  console.log("\n===== GraphRAG vs Qdrant =====\n");
  console.log(`dataset: ${report.dataset.path}`);
  console.log(`corpus: ${report.corpus.documents} docs / ${report.corpus.chunks} chunks`);
  console.log(`valid: ${report.validity.valid ? "YES" : "NO"}`);
  for (const reason of report.validity.reasons) console.log(`  - ${reason}`);
  console.log("\narm           recall  recall@5  precision@5  mrr     ndcg@5  empty");
  for (const arm of ["baseline", "graph"]) {
    const m = report.summary[arm];
    console.log(`${arm.padEnd(12)} ${m.recall.toFixed(4)}  ${m.recallAt5.toFixed(4)}   ${m.precisionAt5.toFixed(4)}     ${m.mrr.toFixed(4)}  ${m.ndcgAt5.toFixed(4)}  ${m.emptyRate.toFixed(4)}`);
  }
  console.log(`\nnon-inferiority: ${report.decision.passed ? "PASS" : "FAIL"}`);
  for (const failure of report.decision.failures) console.log(`  - ${failure}`);
  console.log(`\nreport: ${report.outputPath}`);
}

async function main() {
  const startedAt = Date.now();
  fs.mkdirSync(runDir, { recursive: true });
  const qdrant = await startTemporaryQdrant();
  try {
    prepareIsolatedEnv();
    await waitForQdrant();
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/rag-eval/corpus-manifest.json"), "utf8"));
    const dataset = validateDataset(JSON.parse(fs.readFileSync(datasetPath, "utf8")));
    const selected = limit > 0 ? dataset.slice(0, limit) : dataset;
    if (!selected.length) throw new Error("评测集没有有效 relevant_doc_ids 样本");

    if (sqliteBinding) {
      // WSL 评测可显式指向 Linux 编译的 better-sqlite3，避免改动仓库内 Windows 依赖。
      const nativeModule = require(sqliteBinding);
      const wrapperPath = path.join(path.dirname(sqliteBinding), "../../lib/database.js");
      const native = fs.existsSync(wrapperPath) ? require(wrapperPath) : nativeModule;
      if (typeof native !== "function") throw new Error("Linux SQLite binding 未导出 Database 包装器");
      const Module = require("module");
      const originalLoad = Module._load;
      Module._load = function (request, parent, isMain) {
        if (request === "better-sqlite3") {
        return class extends native {
          constructor(filename, options = {}) {
            super(filename, { ...options, nativeBinding: nativeModule });
          }
        };
      }
        return originalLoad.call(this, request, parent, isMain);
      };
    }
    const { runMigrations } = require(path.join(ROOT, "backend/src/db/migration-runner.js"));
    runMigrations();
    const { redis: store } = require(path.join(ROOT, "backend/src/services/memory/memory-store.service.js"));
    const { DocumentService } = require(path.join(ROOT, "backend/src/services/knowledge/document.service.js"));
    const { EmbeddingService, getEmbeddingHealth } = require(path.join(ROOT, "backend/src/services/knowledge/embedding.service.js"));
    const { GraphBuilder } = require(path.join(ROOT, "backend/src/services/graph/graph-builder.service.js"));
    const { GraphStore } = require(path.join(ROOT, "backend/src/services/graph/graph-store.service.js"));
    const { RagService } = require(path.join(ROOT, "backend/src/services/rag/rag.service.js"));
    const { invalidateRetrievalCaches } = require(path.join(ROOT, "backend/src/services/rag/rag-retrieval.service.js"));
    const { clearGraphGateCache } = require(path.join(ROOT, "backend/src/services/rag/rag-graph-gate.service.js"));
    const { logEvent: backendLog } = require(path.join(ROOT, "backend/src/services/observability/observability.service.js"));
    setLogger(backendLog);

    const documentService = new DocumentService();
    documentService.ensureIndexingReady();
    const vectorStore = documentService.indexingService.vectorStore;
    let documents;
    let reindex;
    if (reuseIndex) {
      const statePath = path.join(runDir, "index-state.json");
      if (!fs.existsSync(statePath)) throw new Error(`没有可复用索引: ${statePath}`);
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      documents = state.documents;
      reindex = state.reindex;
      const liveIds = await store.smembers("documents:all");
      if (liveIds.length !== documents.length || documents.some((doc) => !liveIds.includes(doc.id))) {
        throw new Error("临时 SQLite 与 index-state.json 不一致");
      }
      console.log(`复用索引: ${documents.length} 篇 / ${reindex.totalChunks} chunks`);
    } else {
      const index = fileIndex();
      const files = manifest.docs.map((entry) => {
        const file = index.get(normalizeTitle(entry.title));
        if (!file) throw new Error(`清单文档找不到源文件: ${entry.title}`);
        return { ...entry, file };
      });
      documents = [];
      for (const entry of files) {
        const { parseFile } = require(path.join(ROOT, "backend/src/services/knowledge/file-parser.service.js"));
        const content = (await parseFile(entry.file, path.basename(entry.file))).trim();
        if (!content) throw new Error(`语料解析为空: ${entry.title}`);
        documents.push({ id: entry.docId, title: entry.title, category: entry.category, content, sourceRevision: entry.docId });
      }

      // 先写元数据，再按完整语料一次性构建 sparse idf 与 dense 向量；
      // 避免逐篇 addDocument 先做一遍 embedding、全库 rebuild 再做一遍。
      const { deriveDocId } = require(path.join(ROOT, "backend/src/utils/doc-id.js"));
      for (const doc of documents) {
        const id = deriveDocId(doc.title, doc.category);
        if (id !== doc.id) throw new Error(`docId 不一致: ${id} != ${doc.id}`);
        await store.hset(`document:${id}`, {
          id,
          title: doc.title,
          category: doc.category,
          content: doc.content,
          contentLength: doc.content.length,
          chunkCount: 0,
          contentHash: documentService._contentHash(doc.content),
          sourceRevision: crypto.createHash("sha256").update(doc.content, "utf8").digest("hex"),
          createdAt: Date.now(),
          vectorStatus: "indexing",
          vectorMessage: "评测重建中",
          vectorUpdatedAt: Date.now(),
          metadata: JSON.stringify({ evaluation: true }),
        });
        await store.sadd("documents:all", id);
        await store.sadd(documentService._hashKey(documentService._contentHash(doc.content)), id);
      }
      console.log(`已写入 ${documents.length} 篇临时文档，开始一次性全量索引...`);
      // 评测使用独立临时 collection：清空旧点而不是删除/重建 collection，
      // 避免 resetCollection 删除后立即重连的竞态影响本次离线对比。
      if (typeof vectorStore._client?.delete === "function") {
        await vectorStore._client.delete(vectorStore.collectionName, { filter: { must: [] } });
      }
      reindex = await documentService.reindexAll(null, { mode: "incremental" });
      const statuses = await Promise.all(documents.map((doc) => store.hget(`document:${doc.id}`, "vectorStatus")));
      if (statuses.some((status) => status !== "ready")) {
        // 离线脚本直接写元数据，reindexAll 不负责回写每个文档的 READY 状态；
        // 以真实 Qdrant 点数为就绪依据，并补齐摘要供 Wiki/图谱读取。
        for (const doc of documents) {
          await store.hset(`document:${doc.id}`, { vectorStatus: "ready", vectorMessage: `评测索引 ${reindex.totalChunks} 点`, chunkCount: 0 });
        }
      }
      fs.writeFileSync(path.join(runDir, "index-state.json"), JSON.stringify({ documents, reindex }, null, 2));
    }
    const points = await vectorStore.count();
    if (!points || points !== reindex.totalChunks) throw new Error(`临时索引点数不符: ${points} != ${reindex.totalChunks}`);

    const embedding = new EmbeddingService();
    const warm = await embedding.warmup();
    const probe = await embedding.embedQuery("武汉理工大学校训");
    if (!warm || !probe?.dense?.length || probe.degraded || probe.model !== "BGE-small-zh:local-onnx") {
      throw new Error(`Embedding 非真实 BGE 模型: ${JSON.stringify(getEmbeddingHealth())}`);
    }

    const graphBuilder = new GraphBuilder({ store, documentService, aiService: null });
    await graphBuilder.rebuild({ forceSemantic: false });
    const graphMeta = await new GraphStore({ store }).getMeta();
    if (!graphMeta?.builtAt) throw new Error("确定性图谱未构建");

    const rag = new RagService({ getCompletionStream: () => { throw new Error("评测不应调用生成模型"); } });
    rag.rerankEnabled = true;
    await rag.rerankerService._loadModel();

    const results = [];
    const failures = [];
    const retriedFailures = [];
    const executeArm = async (item, arm) => {
      const start = Date.now();
      const result = await rag.localSearchChat(item.question, [], {
        retrieveOnly: true,
        graphGate: arm === "graph",
        noCache: true,
        wikiFirst: false,
        wikiHybrid: false,
        history: [],
      });
      const sources = result?.sources || [];
      const rankedDocIds = rankDocIds(sources);
      const rerankModels = [...new Set(sources.map((source) => source.rerankModel).filter(Boolean))];
      if (sources.length && rerankModels.some((model) => model === "fallback" || model === "cache")) {
        throw new Error(`reranker 非真实推理: ${rerankModels.join(",")}`);
      }
      const vectorError = result?.retrieval?.vector?.error || result?.trace?.error || null;
      if (vectorError) throw new Error(`向量检索失败: ${vectorError}`);
      return {
        rankedDocIds,
        sourceCount: sources.length,
        pipeline: result?.retrieval?.mode || result?.retrieval?.sourceType || "unknown",
        graphState: result?.graphGate?.state || (result?.retrieval?.sourceType === "graph" ? "found" : "not_found"),
        rerankModels,
        latencyMs: Date.now() - start,
        metrics: queryMetrics(rankedDocIds, item.relevant_doc_ids),
      };
    };
    for (let i = 0; i < selected.length; i += 1) {
      const item = selected[i];
      invalidateRetrievalCaches();
      clearGraphGateCache();
      const row = { id: item.id, question: item.question, category: item.category, groundTruthDocIds: item.relevant_doc_ids };
      for (const arm of ["baseline", "graph"]) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            row[arm] = await executeArm(item, arm);
            break;
          } catch (error) {
            if (attempt === 1) {
              failures.push({ id: item.id, arm, message: error.message });
              row[arm] = { rankedDocIds: [], metrics: null, error: error.message, latencyMs: 0 };
            } else {
              retriedFailures.push({ id: item.id, arm, message: error.message });
              await wait(500);
            }
          }
        }
      }
      results.push(row);
      if ((i + 1) % 10 === 0 || i + 1 === selected.length) console.log(`[${i + 1}/${selected.length}] ${item.id}`);
    }

    const summary = {
      baseline: aggregate(results.map((row) => row.baseline)),
      graph: aggregate(results.map((row) => row.graph)),
    };
    const byGraphState = {};
    for (const state of ["found", "ambiguous", "not_found"]) {
      const subset = results.filter((row) => row.graph.graphState === state);
      if (subset.length) byGraphState[state] = { count: subset.length, baseline: aggregate(subset.map((row) => row.baseline)), graph: aggregate(subset.map((row) => row.graph)) };
    }
    const validityReasons = [];
    if (!byGraphState.found) {
      validityReasons.push("图谱 found 样本为 0，无法评估图谱替换 Qdrant 的效果");
    }
    if (failures.length) validityReasons.push(`${failures.length} 个 arm 执行失败`);
    if (getEmbeddingHealth().degradedEncodeCount > 0) validityReasons.push("embedding 出现降级");
    const valid = validityReasons.length === 0;
    const decision = valid ? evaluateArms(summary.baseline, summary.graph) : { passed: false, failures: ["结果无效，不作效果结论"] };
    if (valid && byGraphState.found) {
      const foundDecision = evaluateArms(byGraphState.found.baseline, byGraphState.found.graph);
      if (!foundDecision.passed) {
        decision.passed = false;
        decision.failures.push(...foundDecision.failures.map((failure) => `found 子集: ${failure}`));
      }
    }
    const report = {
      schema: 1,
      timestamp: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
      dataset: { path: path.relative(ROOT, datasetPath), requested: dataset.length, evaluated: results.length },
      corpus: { manifest: manifest.docs.length, documents: documents.length, chunks: reindex.totalChunks, points },
      graph: { signature: graphMeta.signature, nodes: graphMeta.nodeCount, edges: graphMeta.edgeCount },
      config: { qdrantUrl: process.env.QDRANT_URL, collection: process.env.QDRANT_COLLECTION, rerank: true, cache: false, wiki: false, generate: false, reusedIndex: reuseIndex },
      summary,
      byGraphState,
      decision,
      validity: { valid, reasons: validityReasons },
      failures,
      retriedFailures,
      results,
    };
  const outputPath = path.join(runDir, "report.json");
  report.outputPath = outputPath;
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
  printSummary(report);
    if (!valid || !decision.passed) process.exitCode = 2;
  } finally {
    if (qdrant && qdrant.pid) {
      try { process.kill(qdrant.pid, "SIGTERM"); } catch { /* already exited */ }
    }
    if (!keep) {
      // 默认不递归删除：report.json 必须保留，临时数据库由下次运行使用新目录隔离。
      console.log(`临时数据保留在 ${runDir}（如需节省空间请手动删除）；报告已保留。`);
    }
  }
}

main().catch((error) => {
  console.error(`\n评测失败: ${error.stack || error.message}`);
  process.exitCode = 1;
});
