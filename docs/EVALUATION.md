# 评测结果与基线

> 从 AGENTS.md 拆出（2026-12-26）。**当前主基线以 54 篇清单语料 + full-coverage 32 题为准**。
> 语料中 15 份为模拟数据（演示用），题目与语料同源；所有指标衡量链路表现，不代表校园信息真实性，
> 检索指标也不等同于生成 faithfulness。历史生产数字仅用于回溯。

## 评测结果

### 扩充前基线（2026-12-19，36 篇语料）

full-coverage-qa.json 32 题，加权融合 + knee 截断 + 同文档 MMR，Magpie `group/flash-easy` 生成：

```
Recall      92.2%
Precision   80.5%
MRR         0.891
nDCG@5      0.891
HitRate     93.8%
```

按类别 recall：学校概况 **86.4%** / 专业课程 90.9% / 面试刷题 100% / AI学习 100%。
badcase 分类：pass 25、noisy_context 1、recall_miss 2（C08、XD02）、generation_refusal 4（DM04、CT04、CT05、XD04，多为 LLM 答了但规则判拒）。

对照历史生产最好成绩（第 10 轮，StepFun step-3.7-flash）：97.4% / 0.977 / 0.970 / 100%。
差距主要在生成侧模型质量与规则判拒，检索层缺陷已在第 22 / 43 轮修复完毕。

### 当前基线（2026-12-29，54 篇语料，full-coverage-qa.json 32 题）

在 `ragdata/github补充资料/` 新增 25 篇（武理测控专业课/数模竞赛 7 篇 + 东南大学/南华大学/上海科技大学/湖南工程学院校园指南 18 篇，GitHub 开源仓库，许可见清单 `source` 字段）后的检索层指标：

```
Recall      92.2%
Precision   84.9%   (扩充前 80.5%)
MRR         0.906   (扩充前 0.891)
nDCG@5      0.902   (扩充前 0.891)
HitRate     93.8%
```

与 36 篇时检索指标完全持平，无劣化；badcase：pass 20、noisy_context 2（C03、SE01）、recall_miss 2（C08、XD02）、generation_refusal 8（生成侧波动）。

### 图谱闸门效果验证（2026-12-31，已完成）

使用 `scripts/rag-eval/graph-gate-ab.cjs` 在独立临时 SQLite/Qdrant 中按 54 篇清单语料重建索引，
直接调用真实 `RagService.localSearchChat({ retrieveOnly: true })`，不调用生成模型。
两组使用同一索引和参数：baseline 为 `graphGate:false`，graph 为 `graphGate:true`；Wiki 与检索缓存关闭，
Embedding 为本地 BGE-small-zh，Reranker 为真实 `bge-reranker-base`。9 次瞬时 Qdrant `fetch failed`
经同题重试后成功，最终 32/32 题完成，无未决失败，报告有效性检查通过。

> 口径说明：本表 baseline 是 A/B 脚本关闭 Wiki 与检索缓存后的独立 Qdrant 检索结果，
> 与上方 API 主基线（Recall 92.2% / nDCG@5 0.902）运行条件不同，不直接横比；
> 同表两组才使用完全相同的索引、参数和检索路径。

| 指标（full-coverage 32 题） | Qdrant baseline | Graph 闸门 | 差值 |
| --- | ---: | ---: | ---: |
| Recall | 90.63% | 87.50% | -3.13pp |
| Recall@5 | 90.63% | 87.50% | -3.13pp |
| Precision@5 | 18.75% | 18.13% | -0.63pp |
| MRR | 0.9063 | 0.8750 | -0.0313 |
| nDCG@5 | 0.8903 | 0.8590 | -0.0313 |
| HitRate | 93.75% | 90.63% | -3.13pp |
| 空结果率 | 0% | 0% | 0 |

31 题为 `not_found`，两组该分层汇总指标一致，整体差异来自唯一 found 样本 SE02（“软件工程师应始终维护谁的利益？”）
被锚定到《东南大学大学生手册2025知识包》，而 Qdrant 正确命中《软件工程基础客观题》，该题 Graph
Recall/MRR/nDCG 均为 0。图谱自身规模为 751 节点 / 1,377 条确定性边，但 found 仅 1/32，
尚未形成可证明的检索增益。

**2026-12-31 历史结论：当时证据不支持“Graph 闸门优于原 Qdrant 链路”，非劣性判定失败。**
2027-01-01 按产品决策将 `KG_RAG_GATE` 默认改为 `true`，JEV 新增 `graph` 路由让校园/课程知识优先走图谱，
明确原文/全文/精确细节走 `rag`；graph 的 found/ambiguous/not_found/异常均保留 Qdrant 回退。
这项默认值变更不代表上述质量问题已经解决，后续须在同一评测集上继续监控误锚定与回退率。
原始逐题结果保存在 `scripts/rag-eval/results/graph-gate-ab/full-32-v4/report.json`（本地生成，不入库）。

### 历史基线（保留备查）

#### 旧数据集（campus-qa.json，32 题，仅覆盖 1 个文档）⚠️ 已废弃
旧数据 Recall 100% 是系统性偏差——32 题全部标同一个 relevant_doc_id，等于没测。

#### 新数据集首版（2025-07-15，full-coverage-qa.json 32 题，覆盖 6 个文档）
文档分布：校园手册 ×11、软件工程 ×5、离散数学 ×6、CodeTop ×7、Agent笔记 ×5、跨文档推理 ×4。

```
文档命中率    100.0%  (32/32)
Recall         99.0%
Precision      67.2%
MRR             0.969
nDCG@5          0.972
```

按文档召回均为 100%。唯一丢分是 XD04（跨 3 文档，只命中 2 个）。

#### 规则生成评测（规则 Pass/Fail，不依赖 LLM judge）

| 配置 | Pass | 拒绝 |
|------|:----:|:----:|
| **rerankTopK=5** | **17/32 (53.1%)** | 15/32 |
| rerankTopK=10 | 16/32 (50.0%) | 16/32 |

按分类（rerankTopK=5）：
- 学校概况: 4/11 pass (36%) — 当时最弱，具体事实（食堂数、社团数）不在 top 5 段
- 专业课程: 7/11 pass (64%) — 离散数学全过，软件工程选择题半数拒
- 面试刷题: 3/5 pass (60%) — 算法题能答，元信息题拒
- AI学习: 3/5 pass (60%)

当时的主要拒答原因判断为「候选池不够宽」；后续实测根因是融合量纲错配、模型静默降级与断崖口径过敏感（第 22 / 43 轮），
学校概况类已从 36% pass / 48.5% recall 提升到 86.4% recall。

