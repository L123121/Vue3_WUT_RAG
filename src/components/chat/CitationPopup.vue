<script setup>
import { computed, ref, watch, nextTick } from 'vue';
import { useRouter } from 'vue-router';
import { X, BookOpen, Database, ExternalLink, Network } from 'lucide-vue-next';
import MarkdownRenderer from './MarkdownRenderer.vue';
import { citationTarget, citationSourceDetails } from '../../utils/citations.js';
import { trapTabKey } from '../../utils/focusTrap.js';

/**
 * 行内引用弹窗：展示被引用来源的标题/分类/原文片段，并可跳转知识库或百科阅读页定位原文。
 * popup = { source: {...}, index: number } | null，由 MessageBubble 持有状态。
 */

const props = defineProps({
  popup: { type: Object, default: null },
});

const emit = defineEmits(['close']);
const router = useRouter();
const dialogRef = ref(null);
let previouslyFocused = null;

watch(() => props.popup, async (popup) => {
  if (popup) {
    previouslyFocused = typeof document !== 'undefined' ? document.activeElement : null;
    await nextTick();
    dialogRef.value?.focus();
  } else if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
    previouslyFocused.focus();
    previouslyFocused = null;
  }
});

const handleDialogKeydown = (event) => {
  if (event.key === 'Escape' || event.key === 'Esc') {
    event.preventDefault();
    emit('close');
    return;
  }
  trapTabKey(event, dialogRef.value);
};

const target = () => citationTarget(props.popup?.source);
const details = computed(() => citationSourceDetails(props.popup?.source || {}));

// 图谱导航来源：sourceType=graph 时展示锚定概念与推理路径（轻量徽标，不改跳转逻辑）
const graphInfo = computed(() => {
  const source = props.popup?.source;
  if (!source || source.sourceType !== 'graph') return null;
  return {
    concept: source.graphConcept || '',
    path: Array.isArray(source.graphPath) ? source.graphPath : [],
  };
});

// 知识库：管理视角，带关键词高亮定位
const openSourceInKnowledgeBase = () => {
  const { docId, q } = target();
  if (!docId) return;
  emit('close');
  router.push({ path: '/knowledge', query: { docId, ...(q ? { q } : {}) } });
};

// 百科：阅读视角，同一篇文档的完整词条，高亮口径与知识库一致
const openSourceInWiki = () => {
  const { docId, q } = target();
  if (!docId) return;
  emit('close');
  router.push({ path: `/wiki/${docId}`, query: q ? { q } : {} });
};
</script>

<template>
  <Teleport to="body">
    <Transition name="popup">
      <div v-if="popup" class="fixed inset-0 z-50 flex items-center justify-center p-4" @click.self="emit('close')">
        <div class="absolute inset-0 bg-black/30 backdrop-blur-sm" @click="emit('close')"></div>
        <div
          ref="dialogRef"
          role="dialog"
          aria-modal="true"
          aria-labelledby="citation-popup-title"
          tabindex="-1"
          @keydown="handleDialogKeydown"
          class="relative bg-white dark:bg-gray-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-gray-700 max-w-lg w-full max-h-[80vh] overflow-hidden flex flex-col outline-none"
        >
          <!-- Header -->
          <div class="flex items-center justify-between px-5 py-3 border-b border-slate-100 dark:border-gray-800 shrink-0">
            <div class="flex items-center gap-2 min-w-0">
              <span class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-wut-100 dark:bg-wut-900/40 text-wut-700 dark:text-wut-300 text-xs font-bold shrink-0">{{ popup.index }}</span>
              <div class="min-w-0">
                <span id="citation-popup-title" class="text-sm font-semibold text-slate-800 dark:text-white truncate block">{{ popup.source.title }}</span>
                <span v-if="popup.source.category" class="text-[10px] text-slate-500 dark:text-gray-400">{{ popup.source.category }}</span>
              </div>
            </div>
            <button type="button" aria-label="关闭引用来源" @click="emit('close')" class="shrink-0 p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 text-slate-400 hover:text-slate-600 dark:hover:text-gray-200 transition-colors cursor-pointer">
              <X :size="16" aria-hidden="true" />
            </button>
          </div>
          <!-- Content -->
          <div class="p-5 overflow-y-auto flex-1 space-y-4">
            <!-- 图谱导航徽标：概念锚定 + 推理路径 -->
            <div v-if="graphInfo" class="rounded-xl border border-violet-200 dark:border-violet-800 bg-violet-50/70 dark:bg-violet-900/15 p-3">
              <p class="text-xs font-bold text-violet-700 dark:text-violet-300 inline-flex items-center gap-1.5">
                <Network :size="13" />
                图谱导航
              </p>
              <p v-if="graphInfo.concept" class="mt-1 text-[11px] text-violet-600/90 dark:text-violet-400/80">
                锚定概念：{{ graphInfo.concept }}
              </p>
              <p v-if="graphInfo.path.length" class="mt-1 text-[10px] text-violet-500/80 dark:text-violet-400/60">
                路径：{{ graphInfo.path.map(step => `${step.fromName} → ${step.toName}`).join('；') }}
              </p>
            </div>
            <div class="rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-gray-700 dark:bg-gray-800/60">
              <p class="text-xs font-semibold text-amber-700 dark:text-amber-300" role="status">{{ details.status }}</p>
              <dl v-if="details.facts.length" class="mt-3 grid grid-cols-[5rem_minmax(0,1fr)] gap-x-2 gap-y-2 text-xs leading-5">
                <template v-for="[label, value] in details.facts" :key="label">
                  <dt class="text-slate-500 dark:text-gray-400">{{ label }}</dt>
                  <dd class="break-words text-slate-700 dark:text-gray-200">{{ value }}</dd>
                </template>
              </dl>
              <a v-if="details.url" :href="details.url" target="_blank" rel="noopener noreferrer" class="mt-3 inline-flex items-center gap-1.5 break-all text-xs font-medium text-wut-700 underline underline-offset-4 dark:text-wut-300">
                <ExternalLink :size="13" class="shrink-0" />
                查看来源网页 · {{ details.hostname }}
              </a>
              <p v-else class="mt-2 text-xs leading-5 text-slate-500 dark:text-gray-400">未提供来源网页，仅能核对库内内容。</p>
              <p class="mt-2 text-[11px] leading-5 text-slate-500 dark:text-gray-400">以上为回答时保存的资料信息，不代表官网实时核验。</p>
            </div>
            <MarkdownRenderer :content="popup.source.snippet || '（未保存引用片段，请查看库内全文）'" :sources="[]" />
          </div>
          <!-- Footer: 跳转原文（百科阅读 / 知识库管理） -->
          <div class="px-5 py-3 border-t border-slate-100 dark:border-gray-800 shrink-0 flex gap-2">
            <button
              type="button"
              :disabled="!target().docId"
              @click="openSourceInWiki"
              class="flex-1 h-9 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 bg-wut-600 text-white hover:bg-wut-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <BookOpen :size="13" />
              百科阅读（库内）
            </button>
            <button
              type="button"
              :disabled="!target().docId"
              @click="openSourceInKnowledgeBase"
              class="flex-1 h-9 rounded-lg text-xs font-medium inline-flex items-center justify-center gap-1.5 border border-slate-200 dark:border-gray-700 text-slate-600 dark:text-gray-300 hover:bg-slate-100 dark:hover:bg-gray-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Database :size="13" />
              查看库内全文
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.popup-enter-active { transition: all 0.2s ease-out; }
.popup-leave-active { transition: all 0.15s ease-in; }
.popup-enter-from { opacity: 0; }
.popup-enter-from > div:last-child { transform: scale(0.95) translateY(10px); }
.popup-leave-to { opacity: 0; }
.popup-leave-to > div:last-child { transform: scale(0.95); }
</style>
