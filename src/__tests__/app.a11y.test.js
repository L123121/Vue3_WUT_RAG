import { describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/chat', meta: {} }),
}));

import App from '../App.vue';

// jsdom 未实现 matchMedia（App.vue onMounted 用它判断移动端布局）
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
}

const mountApp = () => shallowMount(App, {
  global: {
    plugins: [createPinia()],
    stubs: {
      Sidebar: true,
      MobileSidebar: true,
      ToastManager: true,
      ErrorBoundary: { template: '<div><slot /></div>' },
      RouterView: true,
    },
  },
});

describe('App 可访问性底线', () => {
  it('提供跳到主要内容的 skip link，主内容区可被聚焦定位', () => {
    setActivePinia(createPinia());
    const wrapper = mountApp();

    const skip = wrapper.get('a[href="#main-content"]');
    expect(skip.text()).toContain('跳到主要内容');

    const main = wrapper.get('main#main-content');
    expect(main.attributes('tabindex')).toBe('-1');
    wrapper.unmount();
  });
});
