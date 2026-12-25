<script setup>
/**
 * GraphDraftQueue — LLM 语义草稿人工门禁队列（2026-12-26 从 KnowledgeGraph.vue 抽出）
 *
 * 仅管理员可见（由页面 v-if 把关）。草稿是 LLM 在封闭 Schema 内提议的语义边，
 * 批准后才晋升为正式关系；驳回即丢弃，不写主图。
 */
import { ShieldCheck } from 'lucide-vue-next';
import { relationMeta } from '../../utils/graphMeta.js';

defineProps({
  drafts: { type: Array, default: () => [] },
  resolvingId: { type: String, default: '' },
});
const emit = defineEmits(['resolve']);
</script>

<template>
  <div class="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-900/10 overflow-hidden">
    <div class="px-4 py-2.5 border-b border-amber-200 dark:border-amber-800 flex items-center gap-2">
      <ShieldCheck :size="14" class="text-amber-600" />
      <p class="text-sm font-bold text-amber-700 dark:text-amber-300">LLM 语义草稿（{{ drafts.length }}）— 人工门禁</p>
      <span class="text-[10px] text-amber-600/70">批准后晋升为正式关系；驳回即丢弃</span>
    </div>
    <div class="divide-y divide-amber-100 dark:divide-amber-900/30">
      <div v-for="draft in drafts" :key="draft.id" class="px-4 py-2.5 flex items-center justify-between gap-3">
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
            :disabled="resolvingId === draft.id"
            @click="emit('resolve', draft, true)"
            class="h-7 px-2.5 rounded-md text-[11px] font-bold bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50 transition-colors"
          >晋升</button>
          <button
            type="button"
            :disabled="resolvingId === draft.id"
            @click="emit('resolve', draft, false)"
            class="h-7 px-2.5 rounded-md text-[11px] border border-slate-200 dark:border-gray-600 text-slate-500 dark:text-gray-400 hover:bg-slate-100 dark:hover:bg-gray-700 disabled:opacity-50 transition-colors"
          >驳回</button>
        </div>
      </div>
    </div>
  </div>
</template>
