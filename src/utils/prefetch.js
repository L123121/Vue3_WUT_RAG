/**
 * 路由预取工具 — 提前加载路由 chunk，加速页面切换
 *
 * 使用方式:
 *   import { prefetchRoute, prefetchAll } from '../utils/prefetch.js';
 *
 *   // 悬停时预取单个路由
 *   @mouseenter="prefetchRoute('/chat')"
 *
 *   // 登录后空闲时预取当前用户可访问的路由
 *   prefetchAll({ isAdmin: authStore.isAdmin });
 */

// 路由路径 → 动态 import 映射（与 router/index.js 保持一致）
const routeEntries = {
  '/chat': { loader: () => import('../views/AIChat.vue') },
  '/agent-tasks': { loader: () => import('../views/AgentTasks.vue') },
  '/workbench': { loader: () => import('../views/CampusWorkbench.vue') },
  '/knowledge': { loader: () => import('../views/KnowledgeBase.vue') },
  '/wiki': { loader: () => import('../views/WikiBrowse.vue') },
  '/graph': { loader: () => import('../views/KnowledgeGraph.vue') },
  '/eval': { loader: () => import('../views/EvalScoring.vue'), requiresDevEval: true },
  '/feedback': { loader: () => import('../views/RagFeedback.vue'), requiresAdmin: true },
  '/dashboard': { loader: () => import('../views/OperationsDashboard.vue'), requiresAdmin: true },
};

/**
 * 预取单个路由的 chunk
 * 调用 import() 让 Vite 在后台加载对应模块，浏览器会缓存该 chunk
 * @param {string} path — 路由路径，如 '/chat', '/knowledge'
 */
export function prefetchRoute(path) {
  const entry = routeEntries[path];
  if (entry) {
    entry.loader().catch(() => {
      // 预取失败不报错，不影响用户体验
    });
  }
}

/**
 * 预取当前用户可访问的路由 chunk（登录后由调用方在空闲时机触发）
 * 默认跳过管理员路由与仅开发态显示的评测页，避免普通用户下载无权限代码
 * @param {{ isAdmin?: boolean }} [options]
 * @returns {Promise<Array>}
 */
export function prefetchAll(options = {}) {
  const isAdmin = options.isAdmin === true;
  const allowDevEval = import.meta.env.VITE_SHOW_DEV_EVAL === 'true';
  return Promise.allSettled(
    Object.values(routeEntries)
      .filter((entry) => !entry.requiresAdmin || isAdmin)
      .filter((entry) => !entry.requiresDevEval || allowDevEval)
      .map((entry) => entry.loader())
  );
}
