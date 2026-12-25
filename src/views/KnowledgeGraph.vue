<script setup>
/**
 * 知识图谱页：三态检索呈现 + 图谱浏览 + 管理员治理入口。
 * 状态与交互见 composables/useKnowledgeGraph.js，布局见 utils/graphLayout.js，
 * 关系/类型展示映射见 utils/graphMeta.js。
 */
import MobileMenuButton from '../components/layout/MobileMenuButton.vue';
import GraphCanvas from '../components/graph/GraphCanvas.vue';
import GraphDraftQueue from '../components/graph/GraphDraftQueue.vue';
import { useKnowledgeGraph } from '../composables/useKnowledgeGraph.js';
import { relationMeta, typeMeta } from '../utils/graphMeta.js';
import {
  Network,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  Workflow,
  CircleDot,
  Boxes,
  ExternalLink,
  AlertTriangle,
  HelpCircle,
} from 'lucide-vue-next';

const {
  loading,
  loadError,
  overview,
  isAdmin,
  stats,
  searchQuery,
  searching,
  searchResult,
  graphView,
  selectedNode,
  selectedDetail,
  detailLoading,
  rebuilding,
  resolvingDraft,
  loadOverview,
  runSearch,
  pickCandidate,
  selectNode,
  openInWiki,
  handleRebuild,
  handleResolveDraft,
} = useKnowledgeGraph();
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

    <!-- 加载 / 错误态 -->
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

      <div class="flex-1 min-h-0 flex flex-col gap-4 overflow-y-auto">
        <!-- not_found：诚实拒答，不给向量硬答兜底 -->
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

        <!-- ambiguous：候选消歧，不硬猜 -->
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

        <!-- found：关系图 + 锚点信息 + 邻域 -->
        <div v-else-if="graphView" class="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <GraphCanvas
            class="lg:col-span-2"
            :view="graphView"
            :anchor-id="searchResult.anchor.id"
            :anchor-name="searchResult.anchor.name"
            @select="selectNode"
          />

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

        <!-- 默认态：统计 + 按域浏览 -->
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

        <GraphDraftQueue
          v-if="isAdmin && overview.drafts?.length"
          :drafts="overview.drafts"
          :resolving-id="resolvingDraft"
          @resolve="handleResolveDraft"
        />
      </div>
    </template>
  </div>
</template>
