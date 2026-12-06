/**
 * 全局错误处理与上报
 */

export function describeChatError(error) {
  const code = error?.code || '';
  const status = Number(error?.status) || 0;
  const messages = {
    AI_NOT_CONFIGURED: '问答服务尚未配置，请联系管理员，配置完成后再试。这不代表资料不足。',
    AI_GENERATION_FAILED: '问答生成服务暂时不可用，请稍后重试。这不代表资料不足。',
    AI_DEMO_MODE: '【演示模式】当前未生成真实回答，不能作为校园办事依据。请管理员配置模型服务后再试。',
    INCOMPLETE_STREAM: '回答在完成前中断，请重试。请勿依赖未完成的内容。',
  };
  let message = messages[code];
  if (!message && status === 401) message = '登录已过期，请重新登录后再提问。';
  if (!message && status === 403) message = '当前账号没有访问权限，请联系管理员。';
  if (!message && status === 429) message = '请求过于频繁，请稍后再试。';
  if (!message && status >= 500) message = '问答服务暂时不可用，请稍后重试。这不代表资料不足。';
  if (!message) {
    const detail = typeof error?.message === 'string' ? error.message : '';
    if (/timeout|超时/i.test(detail)) message = '响应超时，请稍后重试。';
    else if (/network|fetch|econnrefused|网络/i.test(detail)) message = '网络连接失败，请检查网络和服务连接后重试。';
    else message = /[\u4e00-\u9fff]/.test(detail) ? detail.slice(0, 300) : '问答暂时失败，请稍后重试。';
  }
  const deterministic = status >= 400 && status < 500 && ![408, 429].includes(status);
  const canRetry = error?.retryable !== false && !deterministic && !['AI_NOT_CONFIGURED', 'AI_DEMO_MODE'].includes(code);
  return { message, canRetry };
}

const friendly = (err) => {
  const msg = (err?.message || err?.toString?.() || '').toLowerCase();
  if (msg.includes('network') || msg.includes('fetch') || msg.includes('econnrefused') || msg.includes('网络'))
    return '网络连接失败，请确认后端服务已启动';
  if (msg.includes('timeout') || msg.includes('超时'))
    return '请求超时，请稍后重试';
  if (msg.includes('auth') || msg.includes('401') || msg.includes('unauthorized') || msg.includes('登录'))
    return '登录已过期，请刷新页面重新登录';
  return '操作失败，请稍后重试';
};

/**
 * 统一错误上报：带上下文信息，控制台可追溯
 * 替代分散的 console.warn / console.error，统一格式
 *
 * @param {string} action - 出错的操作名称（如 "loadDocuments"、"clearMessages"）
 * @param {Error|string} err - 错误对象或消息
 * @param {object} [context] - 额外的上下文信息（如 { userId, docId }）
 */
export function reportError(action, err, context) {
  const msg = err?.message || err?.toString?.() || err || '未知错误';
  const detail = context ? ` | context: ${JSON.stringify(context)}` : '';
  console.error(`[${action}] ${msg}${detail}`);
}

export function setupGlobalErrorHandler(app, toastStore) {
  app.config.errorHandler = (err, instance, info) => {
    reportError('VueError', err, { info });
    if (toastStore) toastStore.error(friendly(err));
  };

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    if (reason?.name === 'AbortError' || reason?.message?.includes('navigation')) return;
    reportError('UnhandledRejection', reason);
    if (toastStore) toastStore.error(friendly(reason));
    event.preventDefault();
  });

  window.addEventListener('error', (event) => {
    if (event.target?.tagName) return;
    reportError('GlobalError', event.error || event.message);
    if (toastStore) toastStore.error(friendly(event.error || event.message));
  });
}
