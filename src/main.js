import { createApp } from 'vue';
import { createPinia } from 'pinia';
import './style.css';
import router from './router/index.js';
import App from './App.vue';
import { setupGlobalErrorHandler } from './utils/errorHandler.js';
import { useToastStore } from './stores/toast.store.js';
import { useWebVitals } from './composables/useWebVitals.js';
import { configureAuthErrorHandler } from './api/client.js';

const app = createApp(App);
const pinia = createPinia();

app.use(pinia);
app.use(router);

configureAuthErrorHandler(() => {
  const currentRoute = router.currentRoute.value;
  if (currentRoute.path === '/login') return;
  return router.push({ path: '/login', query: { redirect: currentRoute.fullPath } });
});

app.mount('#app');

// 启动 Web Vitals 采集（LCP/INP/CLS/FCP/TTFB）
useWebVitals();

// 全局错误处理（需等 app 挂载后 Pinia 才可用）
const toastStore = useToastStore();
setupGlobalErrorHandler(app, toastStore);

// Google Fonts 异步加载：页面 load 后动态插入样式表，避免阻塞渲染，
// 也避免 index.html 内联 onload 事件属性被生产 CSP（script-src 'self'）拦截。
if (typeof document !== 'undefined') {
  const loadWebFonts = () => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&family=Noto+Sans+SC:wght@300;400;500;700&display=swap';
    link.crossOrigin = 'anonymous';
    document.head.appendChild(link);
  };
  if (document.readyState === 'complete') loadWebFonts();
  else window.addEventListener('load', loadWebFonts, { once: true });
}
