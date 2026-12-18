import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import MarkdownRenderer from '../components/chat/MarkdownRenderer.vue';
import { ALLOWED_ATTR } from '../utils/markdownConfig.js';

// 强制渲染内核抛错，覆盖 MarkdownRenderer 的异常兜底路径
vi.mock('../utils/markdownRendererCore.js', () => ({
  renderSanitizedHtml: () => {
    throw new Error('模拟 markdown 解析异常');
  },
}));

describe('MarkdownRenderer 安全兜底', () => {
  it('渲染异常时返回转义文本，不把原始 HTML 注入 v-html', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const payload = '<img src=x onerror=alert(1)>';
    const wrapper = mount(MarkdownRenderer, { props: { content: payload } });
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.text()).toContain(payload);
    errorSpy.mockRestore();
  });

  it('DOMPurify 属性白名单不放行 style', () => {
    expect(ALLOWED_ATTR).not.toContain('style');
  });
});
