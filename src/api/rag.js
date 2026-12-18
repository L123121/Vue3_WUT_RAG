/**
 * RAG 知识库 API
 */

import { apiGet, apiPost, apiDelete, API_BASE } from './client.js';

const API_URL = `${API_BASE}/rag`;

/**
 * 获取文档列表
 */
export const getDocuments = async (params = {}) => {
  const query = new URLSearchParams();
  if (params.category) query.append('category', params.category);
  if (params.page) query.append('page', params.page);
  if (params.limit) query.append('limit', params.limit);

  const response = await apiGet(`/rag/documents?${query.toString()}`);
  return response.json();
};

/**
 * 添加文档
 */
export const addDocument = async (doc) => {
  const response = await apiPost('/rag/documents', doc);
  return response.json();
};

/**
 * 上传文件（支持 PDF、DOCX、TXT、MD）
 */
export const uploadFile = async (file, category = 'general', title = '') => {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('category', category);
  if (title) formData.append('title', title);

  const response = await fetch(`${API_URL}/documents/upload`, {
    method: 'POST',
    headers: {},
    credentials: 'include',
    body: formData
  });
  return response.json();
};

/**
 * 删除文档
 */
export const deleteDocument = async (id) => {
  const response = await apiDelete(`/rag/documents/${id}`);
  return response.json();
};

/**
 * 获取文档内容
 */
export const getDocumentContent = async (id) => {
  const response = await apiGet(`/rag/documents/${id}`);
  return response.json();
};

/**
 * 获取知识库统计
 */
export const getStats = async () => {
  const response = await apiGet('/rag/stats');
  return response.json();
};

/**
 * 提交 RAG 回答用户评价
 */
export const submitRagFeedback = async (feedback) => {
  const response = await apiPost('/rag/feedback', feedback);
  return response.json();
};

/**
 * 管理员获取 RAG 反馈列表
 */
export const getRagFeedback = async (params = {}) => {
  const query = new URLSearchParams();
  if (params.rating) query.append('rating', params.rating);
  if (params.q) query.append('q', params.q);
  if (params.page) query.append('page', params.page);
  if (params.limit) query.append('limit', params.limit);

  const suffix = query.toString() ? `?${query.toString()}` : '';
  const response = await apiGet(`/rag/feedback${suffix}`);
  return response.json();
};

/**
 * 管理员更新反馈的评测集状态（queued 入队 / exported 已导出）
 */
export const updateRagFeedbackEvalStatus = async (payload) => {
  const response = await apiPost('/rag/feedback/eval-status', payload);
  return response.json();
};
