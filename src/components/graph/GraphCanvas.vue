<script setup>
/**
 * GraphCanvas — 图谱关系图渲染（2026-12-26 从 KnowledgeGraph.vue 抽出）
 *
 * 纯展示组件：坐标由 utils/graphLayout 算好后传入，这里只画边与节点。
 * 点击节点向上派发 select，由页面决定是否拉邻域详情。
 */
import { Network } from 'lucide-vue-next';
import { relationMeta, typeMeta } from '../../utils/graphMeta.js';
import { GRAPH_VIEWBOX, ANCHOR_RADIUS, NODE_RADIUS, truncateLabel } from '../../utils/graphLayout.js';

const props = defineProps({
  view: { type: Object, required: true },
  anchorId: { type: String, default: '' },
  anchorName: { type: String, default: '' },
});
const emit = defineEmits(['select']);

const nodeById = (id) => props.view.nodes.find((node) => node.id === id);
const midpoint = (edge, axis) => ((nodeById(edge.from)?.[axis] || 0) + (nodeById(edge.to)?.[axis] || 0)) / 2;
</script>

<template>
  <div class="rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
    <div class="px-4 py-2.5 border-b border-slate-100 dark:border-gray-700 flex items-center justify-between">
      <p class="text-xs font-bold text-slate-600 dark:text-gray-300 inline-flex items-center gap-1.5">
        <Network :size="13" />
        关系图 · 锚点「{{ anchorName }}」
      </p>
      <p class="text-[10px] text-slate-400">点击节点查看邻域</p>
    </div>
    <svg :viewBox="GRAPH_VIEWBOX" class="w-full" role="img" aria-label="知识图谱关系图">
      <g v-for="edge in view.edges" :key="`${edge.from}-${edge.to}-${edge.relation}`">
        <line
          :x1="nodeById(edge.from)?.x"
          :y1="nodeById(edge.from)?.y"
          :x2="nodeById(edge.to)?.x"
          :y2="nodeById(edge.to)?.y"
          :stroke="relationMeta(edge.relation).color"
          stroke-width="1.5"
          stroke-opacity="0.55"
        />
        <text
          :x="midpoint(edge, 'x')"
          :y="midpoint(edge, 'y') - 4"
          text-anchor="middle"
          class="fill-slate-400 dark:fill-gray-500"
          style="font-size: 9px"
        >{{ relationMeta(edge.relation).label }}</text>
      </g>
      <g
        v-for="node in view.nodes"
        :key="node.id"
        class="cursor-pointer"
        @click="emit('select', node)"
      >
        <circle
          :cx="node.x"
          :cy="node.y"
          :r="node.id === anchorId ? ANCHOR_RADIUS : NODE_RADIUS"
          :fill="typeMeta(node.type).color"
          :fill-opacity="node.id === anchorId ? 0.95 : 0.82"
          class="transition-all"
        />
        <text
          :x="node.x"
          :y="node.y + (node.id === anchorId ? 36 : 30)"
          text-anchor="middle"
          class="fill-slate-700 dark:fill-gray-200"
          style="font-size: 11px; font-weight: 600"
        >{{ truncateLabel(node.name) }}</text>
      </g>
    </svg>
  </div>
</template>
