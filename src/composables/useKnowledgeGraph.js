/**
 * useKnowledgeGraph — 知识图谱页状态与交互（2026-12-26 从 KnowledgeGraph.vue 抽出）
 *
 * 职责边界：本 composable 只管「取数据 + 三态状态机 + 管理员动作」，
 * 布局计算在 utils/graphLayout.js，展示映射在 utils/graphMeta.js，视图只负责渲染。
 *
 * 三态语义由后端闸门给出（found / ambiguous / not_found），前端不做二次判定：
 * not_found 诚实提示未命中，不给「换个问法试试」之外的兜底答案。
 */

import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '../stores/auth.store.js';
import { useToastStore } from '../stores/toast.store.js';
import {
  getGraphOverview,
  anchorGraphQuery,
  exploreGraphNode,
  rebuildGraph,
  resolveGraphDraft,
} from '../api/graph.js';
import { buildGraphView } from '../utils/graphLayout.js';

export function useKnowledgeGraph() {
  const router = useRouter();
  const authStore = useAuthStore();
  const toast = useToastStore();

  const loading = ref(false);
  const loadError = ref('');
  const overview = ref(null);
  const isAdmin = computed(() => Boolean(authStore.isAdmin));

  const searchQuery = ref('');
  const searching = ref(false);
  const searchResult = ref(null);

  const selectedNode = ref(null);
  const selectedDetail = ref(null);
  const detailLoading = ref(false);

  const rebuilding = ref(false);
  const resolvingDraft = ref('');

  const stats = computed(() => overview.value?.meta || {});
  const graphView = computed(() => buildGraphView(searchResult.value));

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

  /** 消歧候选点选 / 域内实体点选：直接按节点探索，跳过再锚定一次 */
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

  const selectNode = async (node) => {
    selectedNode.value = node;
    detailLoading.value = true;
    selectedDetail.value = null;
    try {
      const result = await exploreGraphNode(node.id, { maxHops: 1, query: node.name });
      if (result?.success) selectedDetail.value = result.data;
    } catch {
      // 邻域是辅助信息，失败时保留已选节点、不弹错误打断浏览
      selectedDetail.value = null;
    } finally {
      detailLoading.value = false;
    }
  };

  const openInWiki = (node) => {
    if (node.docId) router.push(`/wiki/${node.docId}`);
    else if (node.domain) router.push({ path: '/wiki', query: { q: node.name } });
  };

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

  loadOverview();

  return {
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
  };
}
