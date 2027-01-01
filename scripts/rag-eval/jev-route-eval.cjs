"use strict";

const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");

const backendRequire = createRequire(path.join(__dirname, "..", "..", "backend", "package.json"));
backendRequire("dotenv").config({ path: path.join(__dirname, "..", "..", "backend", ".env") });
const { JevDecisionService } = require(path.join(__dirname, "..", "..", "backend", "src", "services", "agent", "jev-decision.service"));

const datasetPath = path.resolve(process.env.JEV_ROUTE_DATASET || path.join(__dirname, "route-review-cases.json"));
const outputPath = process.env.JEV_ROUTE_OUTPUT || "";
const applyThreshold = process.env.JEV_ROUTE_APPLY_THRESHOLD !== "false";
const dataset = JSON.parse(fs.readFileSync(datasetPath, "utf8"));
if (!Array.isArray(dataset) || !dataset.length) throw new Error("路由评测集不能为空");

async function main() {
  const service = new JevDecisionService();
  const report = {
    timestamp: new Date().toISOString(),
    policyVersion: service.policyVersion,
    applyThreshold,
    total: dataset.length,
    correct: 0,
    confusion: {},
    details: [],
  };
  for (const item of dataset) {
    const startedAt = Date.now();
    try {
      const decision = await service.decideRoute({
        message: item.message,
        traceId: `route-review:${item.id}`,
        enforceConfidence: applyThreshold,
      });
      const ok = decision.route === item.expectedRoute;
      if (ok) report.correct++;
      const key = `${item.expectedRoute}->${decision.route}`;
      report.confusion[key] = (report.confusion[key] || 0) + 1;
      report.details.push({
        id: item.id,
        message: item.message,
        expected: item.expectedRoute,
        actual: decision.route,
        confidence: decision.confidence,
        probabilities: decision.probabilities,
        ok,
        latencyMs: Date.now() - startedAt,
      });
      console.log(`${ok ? "PASS" : "FAIL"} ${item.id} expected=${item.expectedRoute} actual=${decision.route} confidence=${decision.confidence}`);
    } catch (error) {
      const key = `${item.expectedRoute}->ERROR`;
      report.confusion[key] = (report.confusion[key] || 0) + 1;
      report.details.push({
        id: item.id,
        message: item.message,
        expected: item.expectedRoute,
        actual: "ERROR",
        error: error.message,
        code: error.code || "JEV_DECISION_FAILED",
        ok: false,
        latencyMs: Date.now() - startedAt,
      });
      console.log(`ERROR ${item.id} ${error.code || "JEV_DECISION_FAILED"}: ${error.message}`);
    }
  }
  report.accuracy = report.correct / dataset.length;
  report.failed = dataset.length - report.correct;
  console.log(`\naccuracy=${(report.accuracy * 100).toFixed(1)}% (${report.correct}/${dataset.length})`);
  console.log("confusion:", report.confusion);
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
    console.log(`report: ${outputPath}`);
  }
  if (report.failed > 0) process.exitCode = 2;
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
