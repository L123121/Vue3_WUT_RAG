<script setup>
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import MobileMenuButton from '../components/layout/MobileMenuButton.vue';
import { useAuthStore } from '../stores/auth.store.js';
import { useToastStore } from '../stores/toast.store.js';
import {
  getGraphOverview,
  anchorGraphQuery,
  exploreGraphNode,
  rebuildGraph,
  resolveGraphDraft,
} from '../api/graph.js';
import {
  Network,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  Workflow,
  CircleDot,
  Boxes,
  Share2,
  GitBranch,
  ExternalLink,
  AlertTriangle,
  HelpCircle,
} from 'lucide-vue-next';

const router = useRouter();
const authStore = useAuthStore();
const toast = useToastStore();

// ===== 状态 =====
const loading = ref(false);
const loadError = ref('');
const overview = ref(null);
const isAdmin = computed(() => Boolean(authStore.isAdmin));

// 检索三态
const searchQuery = ref('');
const searching = ref(false);
const searchResult = ref(null); // { state, anchor?, candidates?, nodes?, message? }

// 选中节点详情
const selectedNode = ref(null);
const selectedDetail = ref(null);
const detailLoading = ref(false);

// 管理员操作
const rebuilding = ref(false);
const resolvingDraft = ref('');

// ===== 关系类型展示 =====
const RELATION_LABELS = {
  PART_OF: { label: '属于', color: '#6366f1' },
  DEPENDS_ON: { label: '依赖', color: '#0ea5e9' },
  CALL: { label: '调用', color: '#14b8a6' },
  PRECEDES: { label: '先后', color: '#f59e0b' },
  HAS_ALIAS: { label: '别名', color: '#8b5cf6' },
  DIFFERS_FROM: { label: '易混', color: '#ef4444' },
  RATIONAL_FOR: { label: '依据', color: '#10b981' },
  MENTIONS: { label: '提及', color: '#94a3b8' },
};
const relationMeta = (relation) => RELATION_LABELS[relation] || { label: relation, color: '#94a3b8' };

const TYPE_META = {
  Domain: { label: '域', color: '#7c3aed', icon: Boxes },
  Entity: { label: '词条', color: '#0ea5e9', icon: CircleDot },
  Term: { label: '别名', color: '#a855f7', icon: Share2 },
  Document: { label: '文档', color: '#64748b', icon: GitBranch },
};
const typeMeta = (type) => TYPE_META[type] || TYPE_META.Entity;

// ===== 加载概览 =====
const loadOverview = async () => {
  loading.value = true;
  loadError.value = '';
  try {
    const result = await getGraphOverview();
    if (!result?.success) throw new Error(result?.message || '加载图谱失败');
    overview.value = result.data;
  } catch (error) {
    loadError.value = error.message || '加载图谱失败';
    toast.error(loadError.value);
  } finally {
    loading.value = false;
  }
};
loadOverview();

// ===== 三态检索 =====
const runSearch = async () => {
  const query = searchQuery.value.trim();
  if (!query || searching.value) return;
  searching.value = true;
  selectedNode.value = null;
  selectedDetail.value = null;
  try {
    const result = await anchorGraphQuery(query);
    if (!result?.success) throw new Error(result?.message || '检索失败');
    searchResult.value = result.data;
  } catch (error) {
    toast.error(error.message || '检索失败');
  } finally {
    searching.value = false;
  }
};

const pickCandidate = async (candidate) => {
  searchQuery.value = candidate.name;
  searching.value = true;
  try {
    const result = await exploreGraphNode(candidate.id, { maxHops: 2, query: candidate.name });
    if (!result?.success) throw new Error(result?.message || '探索失败');
    searchResult.value = { state: 'found', query: candidate.name, anchor: candidate, ...result.data };
  } catch (error) {
    toast.error(error.message || '探索失败');
  } finally {
    searching.value = false;
  }
};

// ===== 图谱视图布局：力导向的确定性近似（按域聚簇 + 环形布点，无随机抖动可复现）=====
const graphView = computed(() => {
  if (!searchResult.value || searchResult.value.state !== 'found') return null;
  const anchorNode = searchResult.value.anchor;
  const related = searchResult.value.nodes || [];
  const nodeById = new Map();
  const viewNodes = [];

  const pushNode = (node, ring) => {
    if (!node || nodeById.has(node.id)) return;
    nodeById.set(node.id, viewNodes.length);
    viewNodes.push({ ...node, ring });
  };
  pushNode(anchorNode, 0);
  related.forEach((item) => {
    pushNode({ id: item.node?.id || item.id, name: item.node?.name || item.name, type: item.node?.type || item.type, domain: item.node?.domain || item.domain, score: item.score }, 1);
  });

  // 环形布局：中心锚点 + 三圈内环（1 跳强边）+ 外环
  const RINGS = [0, 110, 200, 280];
  const positioned = viewNodes.map((node) => {
    if (node.ring === 0) return { ...node, x: 240, y: 210 };
    const sameRing = viewNodes.filter((n) => n.ring === node.ring);
    const ringIndex = sameRing.findIndex((n) => n.id === node.id);
    const angle = (2 * Math.PI * ringIndex) / Math.max(sameRing.length, 1) + node.ring * 0.7;
    const radius = RINGS[Math.min(node.ring, RINGS.length - 1)];
    return { ...node, x: 240 + radius * Math.cos(angle), y: 210 + radius * 0.72 * Math.sin(angle) };
  });

  // 边：path 推导（相邻两跳连线），同一父节点只画一条
  const viewEdges = [];
  const drawnPairs = new Set();
  for (const item of related) {
    const path = item.path || [];
    const targetId = item.node?.id || item.id;
    if (path.length >= 1) {
      const first = path[0];
      // 首段端点：direction=out 时 from 是锚点；in 时 to 是锚点
      const midName = first.direction === 'out' ? first.toName : first.fromName;
      const midNode = viewNodes.find((n) => n.name === midName && n.id !== targetId);
      if (midNode) {
        const key = `${anchorNode.id}>${midNode.id}`;
        if (!drawnPairs.has(key)) {
          drawnPairs.add(key);
          viewEdges.push({ from: anchorNode.id, to: midNode.id, relation: first.relation, reason: first.reason, weight: first.weight });
        }
        if (path.length >= 2) {
          const second = path[1];
          const key2 = `${midNode.id}>${targetId}`;
          if (!drawnPairs.has(key2)) {
            drawnPairs.add(key2);
            viewEdges.push({ from: midNode.id, to: targetId, relation: second.relation, reason: second.reason, weight: second.weight });
          }
        }
      } else {
        // 中转节点不在视图（如被 relScore 过滤）时直接连锚点，保底不断图
        const key = `${anchorNode.id}>${targetId}`;
        if (!drawnPairs.has(key)) {
          drawnPairs.add(key);
          viewEdges.push({ from: anchorNode.id, to: targetId, relation: path[0].relation, reason: path[0].reason, weight: path[0].weight });
        }
      }
    }
  }

  return { nodes: positioned, edges: viewEdges };
});

const nodeColor = (node) => typeMeta(node.type).color;

// ===== 点击节点：详情 + 邻域展开 =====
const selectNode = async (node) => {
  selectedNode.value = node;
  detailLoading.value = true;
  selectedDetail.value = null;
  try {
    const result = await exploreGraphNode(node.id, { maxHops: 1, query: node.name });
    if (result?.success) selectedDetail.value = result.data;
  } catch {
    selectedDetail.value = null;
  } finally {
    detailLoading.value = false;
  }
};

const openInWiki = (node) => {
  if (node.docId) router.push(`/wiki/${node.docId}`);
  else if (node.domain) router.push({ path: '/wiki', query: { q: node.name } });
};

// ===== 管理员：重建 / 草稿审批 =====
const handleRebuild = async () => {
  if (rebuilding.value) return;
  rebuilding.value = true;
  try {
    const result = await rebuildGraph({});
    toast.success(result?.message || '知识图谱重建完成');
    await loadOverview();
  } catch (error) {
    toast.error(error.message || '重建失败');
  } finally {
    rebuilding.value = false;
  }
};

const handleResolveDraft = async (draft, approve) => {
  if (resolvingDraft.value) return;
  resolvingDraft.value = draft.id;
  try {
    const result = await resolveGraphDraft(draft.id, { approve });
    toast.success(result?.message || (approve ? '已晋升' : '已驳回'));
    await loadOverview();
  } catch (error) {
    toast.error(error.message || '操作失败');
  } finally {
    resolvingDraft.value = '';
  }
};

// 概览统计
const stats = computed(() => overview.value?.meta || {});
</script>

<template>
  <div class="h-full flex flex-col p-4 md:p-6 min-h-0">
    <!-- 头部 -->
    <div class="flex items-center justify-between mb-4">
      <div class="flex items-center gap-3">
        <MobileMenuButton />
        <div class="w-10 h-10 rounded-xl bg-violet-600 flex items-center justify-center text-white shadow-lg shadow-violet-500/20">
          <Network :size="20" />
        </div>
        <div>
          <h1 class="text-lg font-bold text-slate-800 dark:text-white">知识图谱</h1>
          <p class="text-xs text-slate-500 dark:text-gray-400">校园知识的实体关系网络 · 受控 Schema 建图</p>
        </div>
      </div>

      <div class="flex items-center gap-2">
        <span
          v-if="stats.builtAt"
          class="hidden md:inline text-[10px] text-slate-400 dark:text-gray-500"
          title="图谱构建时间与覆盖范围"
        >
          {{ stats.documentCount || 0 }} 篇文档 · {{ stats.entityCount || 0 }} 实体 · {{ stats.edgeCount || 0 }} 关系
        </span>
        <button
          v-if="isAdmin"
          type="button"
          :disabled="rebuilding"
          @click="handleRebuild"
          class="h-8 px-3 rounded-lg inline-flex items-center gap-1.5 text-xs border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-600 dark:text-gray-300 hover:bg-slate-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
          title="从当前知识库确定性重建图谱（LLM 语义边进草稿区待审）"
        >
          <Workflow :size="14" :class="{ 'animate-spin': rebuilding }" />
          <span>重建图谱</span>
        </button>
        <button
          type="button"
          :disabled="loading"
          @click="loadOverview"
          class="h-8 px-3 rounded-lg inline-flex items-center gap-1.5 text-xs border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-600 dark:text-gray-300 hover:bg-slate-50 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
        >
          <RefreshCw :size="14" :class="{ 'animate-spin': loading }" />
          <span>刷新</span>
        </button>
      </div>
    </div>

    <!-- 加载/错误态 -->
    <div v-if="loading" class="flex-1 flex items-center justify-center text-slate-500 dark:text-gray-400">
      <RefreshCw class="animate-spin mr-2" :size="16" />
      加载图谱中...
    </div>
    <div v-else-if="loadError" class="flex-1 flex flex-col items-center justify-center rounded-xl border border-rose-200 dark:border-rose-900/50 bg-rose-50/70 dark:bg-rose-900/15 p-6">
      <AlertTriangle :size="26" class="text-rose-500" />
      <p class="mt-3 text-sm font-semibold text-rose-700 dark:text-rose-300">图谱加载失败</p>
      <p class="mt-1 text-xs text-rose-600/80">{{ loadError }}</p>
      <button @click="loadOverview" class="mt-3 rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-bold text-rose-700 dark:text-rose-300">重试</button>
    </div>

    <template v-else-if="overview">
      <!-- 检索条 -->
      <div class="flex items-center gap-2 mb-4">
        <div class="relative flex-1 max-w-xl">
          <ScanSearch class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" :size="16" aria-hidden="true" />
          <input
            v-model="searchQuery"
            type="search"
            aria-label="图谱检索"
            placeholder="检索概念、别名或依赖关系，如「数据结构和操作系统的区别」..."
            class="w-full h-10 pl-9 pr-4 text-sm rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-900 dark:text-gray-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-violet-500/30"
            @keydown.enter="runSearch"
          />
        </div>
        <button
          type="button"
          :disabled="searching || !searchQuery.trim()"
          @click="runSearch"
          class="h-10 px-4 rounded-xl inline-flex items-center gap-1.5 text-sm font-medium bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50 transition-colors"
        >
          <ScanSearch :size="16" :class="{ 'animate-pulse': searching }" />
          <span>{{ searching ? '检索中' : '检索' }}</span>
        </button>
      </div>

      <!-- 三态结果区 -->
      <div class="flex-1 min-h-0 flex flex-col gap-4 overflow-y-auto">
        <!-- not_found：诚实拒答（方案红线：不给向量硬答兜底） -->
        <div
          v-if="searchResult?.state === 'not_found'"
          class="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/80 dark:bg-amber-900/15 px-4 py-3 flex items-start gap-3"
        >
          <HelpCircle :size="18" class="text-amber-500 shrink-0 mt-0.5" />
          <div>
            <p class="text-sm font-bold text-amber-700 dark:text-amber-300">图谱未命中</p>
            <p class="mt-1 text-xs text-amber-600/90 dark:text-amber-400/80">{{ searchResult.message }}</p>
          </div>
        </div>

        <!-- ambiguous：候选消歧卡片 -->
        <div
          v-else-if="searchResult?.state === 'ambiguous'"
          class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800/80 px-4 py-3"
        >
          <p class="text-sm font-bold text-slate-700 dark:text-gray-200 mb-2">{{ searchResult.message }}</p>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="candidate in searchResult.candidates"
              :key="candidate.id"
              type="button"
              @click="pickCandidate(candidate)"
              class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-violet-50 dark:hover:bg-violet-900/20"
              :style="{ borderColor: typeMeta(candidate.type).color + '55', color: typeMeta(candidate.type).color }"
            >
              <component :is="typeMeta(candidate.type).icon" :size="13" />
              <span>{{ candidate.name }}</span>
              <span class="text-[10px] opacity-70">{{ candidate.type === 'Domain' ? '域' : '词条' }} · {{ candidate.score }}</span>
            </button>
          </div>
        </div>

        <!-- found：图谱视图 + 推理路径 -->
        <div v-else-if="searchResult?.state === 'found' && graphView" class="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <!-- SVG 图谱视图 -->
          <div class="lg:col-span-2 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
            <div class="px-4 py-2.5 border-b border-slate-100 dark:border-gray-700 flex items-center justify-between">
              <p class="text-xs font-bold text-slate-600 dark:text-gray-300 inline-flex items-center gap-1.5">
                <Network :size="13" />
                关系图 · 锚点「{{ searchResult.anchor.name }}」
              </p>
              <p class="text-[10px] text-slate-400">点击节点查看邻域</p>
            </div>
            <svg viewBox="0 0 480 420" class="w-full" role="img" aria-label="知识图谱关系图">
              <!-- 边 -->
              <g v-for="edge in graphView.edges" :key="`${edge.from}-${edge.to}-${edge.relation}`">
                <line
                  :x1="graphView.nodes.find(n => n.id === edge.from)?.x"
                  :y1="graphView.nodes.find(n => n.id === edge.from)?.y"
                  :x2="graphView.nodes.find(n => n.id === edge.to)?.x"
                  :y2="graphView.nodes.find(n => n.id === edge.to)?.y"
                  :stroke="relationMeta(edge.relation).color"
                  stroke-width="1.5"
                  stroke-opacity="0.55"
                />
                <text
                  :x="((graphView.nodes.find(n => n.id === edge.from)?.x || 0) + (graphView.nodes.find(n => n.id === edge.to)?.x || 0)) / 2"
                  :y="((graphView.nodes.find(n => n.id === edge.from)?.y || 0) + (graphView.nodes.find(n => n.id === edge.to)?.y || 0)) / 2 - 4"
                  text-anchor="middle"
                  class="fill-slate-400 dark:fill-gray-500"
                  style="font-size: 9px"
                >{{ relationMeta(edge.relation).label }}</text>
              </g>
              <!-- 节点 -->
              <g
                v-for="node in graphView.nodes"
                :key="node.id"
                class="cursor-pointer"
                @click="selectNode(node)"
              >
                <circle
                  :cx="node.x"
                  :cy="node.y"
                  :r="node.id === searchResult.anchor.id ? 22 : 16"
                  :fill="nodeColor(node)"
                  :fill-opacity="node.id === searchResult.anchor.id ? 0.95 : 0.82"
                  class="transition-all"
                />
                <text
                  :x="node.x"
                  :y="node.y + (node.id === searchResult.anchor.id ? 36 : 30)"
                  text-anchor="middle"
                  class="fill-slate-700 dark:fill-gray-200"
                  style="font-size: 11px; font-weight: 600"
                >{{ node.name.length > 8 ? node.name.slice(0, 8) + '…' : node.name }}</text>
              </g>
            </svg>
          </div>

          <!-- 右栏：锚点信息 + 推理路径 + 节点详情 -->
          <div class="space-y-3">
            <div class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-3">
              <p class="text-xs font-bold text-slate-600 dark:text-gray-300 mb-2 inline-flex items-center gap-1.5">
                <ShieldCheck :size="13" class="text-emerald-500" />
                锚定结果
              </p>
              <p class="text-sm font-bold text-slate-800 dark:text-white">{{ searchResult.anchor.name }}</p>
              <p class="mt-1 text-[11px] text-slate-500 dark:text-gray-400">
                {{ typeMeta(searchResult.anchor.type).label }} · 置信 {{ searchResult.anchor.score }}
                <template v-if="searchResult.anchor.domain"> · {{ searchResult.anchor.domain }}</template>
              </p>
              <button
                type="button"
                @click="openInWiki(searchResult.anchor)"
                class="mt-2 inline-flex items-center gap-1 text-[11px] text-violet-600 dark:text-violet-400 hover:underline"
              >
                <ExternalLink :size="11" />
                前往百科词条
              </button>
            </div>

            <!-- 选中节点邻域 -->
            <div v-if="selectedNode" class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-3">
              <p class="text-xs font-bold text-slate-600 dark:text-gray-300 mb-2">
                「{{ selectedNode.name }}」的一跳邻域
                <span v-if="detailLoading" class="font-normal text-slate-400">加载中…</span>
              </p>
              <div v-if="selectedDetail?.nodes?.length" class="space-y-1.5">
                <div
                  v-for="item in selectedDetail.nodes.slice(0, 8)"
                  :key="item.id"
                  class="flex items-center justify-between gap-2 text-xs"
                >
                  <button type="button" @click="selectNode(item)" class="text-slate-700 dark:text-gray-200 hover:text-violet-600 truncate">
                    {{ item.name }}
                  </button>
                  <span
                    class="shrink-0 text-[10px] px-1.5 py-0.5 rounded"
                    :style="{ background: relationMeta(item.path?.[0]?.relation).color + '22', color: relationMeta(item.path?.[0]?.relation).color }"
                  >{{ relationMeta(item.path?.[0]?.relation).label }}</span>
                </div>
              </div>
              <p v-else class="text-[11px] text-slate-400">暂无更多关联</p>
            </div>

            <!-- 关系列例 -->
            <div class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-3">
              <p class="text-xs font-bold text-slate-600 dark:text-gray-300 mb-2">受控关系（{{ graphView.edges.length }} 条）</p>
              <div class="flex flex-wrap gap-1.5">
                <span
                  v-for="edge in graphView.edges"
                  :key="`${edge.from}-${edge.to}-${edge.relation}`"
                  class="text-[10px] px-1.5 py-0.5 rounded"
                  :style="{ background: relationMeta(edge.relation).color + '22', color: relationMeta(edge.relation).color }"
                  :title="edge.reason || edge.relation"
                >{{ relationMeta(edge.relation).label }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 默认态：概览统计 + 域入口 -->
        <div v-else>
          <div class="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            <div class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800/60 p-3">
              <p class="text-xl font-bold text-slate-800 dark:text-white">{{ stats.entityCount || 0 }}</p>
              <p class="text-[10px] text-slate-500 dark:text-gray-400">实体（词条）</p>
            </div>
            <div class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800/60 p-3">
              <p class="text-xl font-bold text-slate-800 dark:text-white">{{ stats.domainCount || 0 }}</p>
              <p class="text-[10px] text-slate-500 dark:text-gray-400">业务域（分类）</p>
            </div>
            <div class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800/60 p-3">
              <p class="text-xl font-bold text-slate-800 dark:text-white">{{ stats.termCount || 0 }}</p>
              <p class="text-[10px] text-slate-500 dark:text-gray-400">别名（Tags）</p>
            </div>
            <div class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800/60 p-3">
              <p class="text-xl font-bold text-slate-800 dark:text-white">{{ stats.edgeCount || 0 }}</p>
              <p class="text-[10px] text-slate-500 dark:text-gray-400">受控关系</p>
            </div>
          </div>

          <!-- 按域浏览实体 -->
          <div
            v-for="domain in overview.domains"
            :key="domain.id"
            class="mb-4 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800/60 overflow-hidden"
          >
            <div class="px-4 py-2.5 border-b border-slate-100 dark:border-gray-700 flex items-center gap-2">
              <Boxes :size="14" class="text-violet-500" />
              <p class="text-sm font-bold text-slate-700 dark:text-gray-200">{{ domain.name }}</p>
            </div>
            <div class="p-3 flex flex-wrap gap-2">
              <button
                v-for="entity in overview.entities.filter(e => e.domain === domain.name)"
                :key="entity.id"
                type="button"
                @click="pickCandidate(entity)"
                class="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-gray-700 px-2.5 py-1.5 text-xs text-slate-600 dark:text-gray-300 hover:border-violet-300 hover:bg-violet-50 dark:hover:bg-violet-900/20 hover:text-violet-700 dark:hover:text-violet-300 transition-colors"
              >
                <CircleDot :size="12" class="text-sky-500" />
                <span>{{ entity.name }}</span>
              </button>
              <p v-if="!overview.entities.some(e => e.domain === domain.name)" class="text-xs text-slate-400">暂无实体</p>
            </div>
          </div>

          <p v-if="!overview.domains.length" class="text-center text-sm text-slate-400 py-8">
            图谱为空。管理员可在知识库录入文档后点击右上角「重建图谱」。
          </p>
        </div>

        <!-- 管理员：语义草稿审批队列 -->
        <div v-if="isAdmin && overview.drafts?.length" class="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-900/10 overflow-hidden">
          <div class="px-4 py-2.5 border-b border-amber-200 dark:border-amber-800 flex items-center gap-2">
            <ShieldCheck :size="14" class="text-amber-600" />
            <p class="text-sm font-bold text-amber-700 dark:text-amber-300">LLM 语义草稿（{{ overview.drafts.length }}）— 人工门禁</p>
            <span class="text-[10px] text-amber-600/70">批准后晋升为正式关系；驳回即丢弃</span>
          </div>
          <div class="divide-y divide-amber-100 dark:divide-amber-900/30">
            <div v-for="draft in overview.drafts" :key="draft.id" class="px-4 py-2.5 flex items-center justify-between gap-3">
              <div class="min-w-0">
                <p class="text-xs text-slate-700 dark:text-gray-200 truncate">
                  <span class="font-bold">{{ draft.fromName || draft.fromId }}</span>
                  <span
                    class="mx-1.5 text-[10px] px-1.5 py-0.5 rounded"
                    :style="{ background: relationMeta(draft.relation).color + '22', color: relationMeta(draft.relation).color }"
                  >{{ relationMeta(draft.relation).label }}</span>
                  <span class="font-bold">{{ draft.toName || draft.toId }}</span>
                </p>
                <p class="mt-0.5 text-[10px] text-slate-500 dark:text-gray-400 truncate">
                  {{ draft.reason || '（无理由）' }} · 置信 {{ draft.confidence }}
                </p>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  :disabled="resolvingDraft === draft.id"
                  @click="handleResolveDraft(draft, true)"
                  class="h-7 px-2.5 rounded-md text-[11px] font-bold bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50 transition-colors"
                >晋升</button>
                <button
                  type="button"
                  :disabled="resolvingDraft === draft.id"
                  @click="handleResolveDraft(draft, false)"
                  class="h-7 px-2.5 rounded-md text-[11px] border border-slate-200 dark:border-gray-600 text-slate-500 dark:text-gray-400 hover:bg-slate-100 dark:hover:bg-gray-700 disabled:opacity-50 transition-colors"
                >驳回</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
