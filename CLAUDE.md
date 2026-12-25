# 武理小精灵 — 项目指令

**当前态的唯一事实来源是 [AGENTS.md](AGENTS.md)，请先读它。**

本文件此前是 AGENTS.md 的副本，长期未同步导致两份指令冲突（例如仍写着"本地文件
持久化版保留可切换"，而该后端早已移除）。2026-12-26 起改为指针，避免读到过期事实。

## 文档地图

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | **当前态**：架构、检索链路、Agent 路由、文件地图 |
| [docs/CHANGELOG-tuning.md](docs/CHANGELOG-tuning.md) | 48 轮调优历程与已推翻的尝试（历史，非当前态） |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | 环境变量全集、评估脚本用法、本地取值与代码默认值的差异 |
| [docs/EVALUATION.md](docs/EVALUATION.md) | 当前基线与历史基线指标（注意语料为模拟数据的口径） |
| [docs/document-cleaning.md](docs/document-cleaning.md) | 入库清洗管线顺序与坑 |
| [docs/jev-decision.md](docs/jev-decision.md) | JEV 结构化决策接入 |
| [README.md](README.md) | 面向使用者的功能说明与部署步骤 |

历史副本存于 [docs/archive/CLAUDE-legacy.md](docs/archive/CLAUDE-legacy.md)，仅供回溯，**不要据此判断当前实现**。

## 改动约定

- 当前态变化写回 AGENTS.md；过程、踩坑与被推翻的结论追加到 CHANGELOG-tuning.md
- 提交前跑 `npm run lint:check`、`npm run size:audit`、`npm run test`
- 新增源文件注意规模护栏（软 500 / 硬 700 行），超限先拆分而不是登记豁免
