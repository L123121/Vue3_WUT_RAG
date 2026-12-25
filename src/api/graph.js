/**
 * 知识图谱 API（2026-12-26 新增）
 *
 * 读接口登录可用；rebuild / 草稿审批仅管理员（后端 requireAdmin 把关）。
 * 三态结果（found / ambiguous / not_found）由后端闸门给出，前端只做呈现。
 */

import { apiGet, apiPost } from './client.js';

/**
 * 全图概览：节点（按类型分组）、正式边、构建元信息；管理员附草稿队列
 */
export const getGraphOverview = async () => {
  const response = await apiGet('/graph/overview');
  return response.json();
};

/**
 * 三态锚定查询：found（含探索结果）/ ambiguous（候选消歧）/ not_found（诚实拒答）
 * options 预留深度等参数，后端当前固定 2 跳上限
 */
export const anchorGraphQuery = async (query, options = {}) => {
  const response = await apiPost('/graph/anchor', { query, ...options });
  return response.json();
};

/**
 * 单节点邻域探索（图谱视图点击展开）
 * query 可选：传入时 2 跳按查询词面相似过滤
 */
export const exploreGraphNode = async (nodeId, { maxHops = 1, query = '' } = {}) => {
  const suffix = query ? `?maxHops=${maxHops}&query=${encodeURIComponent(query)}` : `?maxHops=${maxHops}`;
  const response = await apiGet(`/graph/nodes/${encodeURIComponent(nodeId)}/explore${suffix}`);
  return response.json();
};

/**
 * 管理员：全量重建（确定性层 + LLM 语义草稿层）
 */
export const rebuildGraph = async ({ forceSemantic = false } = {}) => {
  const response = await apiPost('/graph/rebuild', { forceSemantic });
  return response.json();
};

/**
 * 管理员：审批语义草稿（approve=true 晋升正式边，false 驳回）
 */
export const resolveGraphDraft = async (draftId, { approve }) => {
  const response = await apiPost(`/graph/drafts/${encodeURIComponent(draftId)}/resolve`, { approve });
  return response.json();
};
