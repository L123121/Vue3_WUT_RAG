import { describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import CitationPopup from '../components/chat/CitationPopup.vue';

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const render = source => shallowMount(CitationPopup, {
  props: { popup: { index: 1, source } },
  global: { stubs: { Teleport: true, Transition: true } },
});

describe('CitationPopup', () => {
  it('shows the source website separately from internal reading links', () => {
    const wrapper = render({ id: 'doc_123', title: '使用指南', sourceUrl: 'https://example.edu/notice', sourceLabel: '图书馆', scope: '南湖校区' });
    const link = wrapper.get('a');
    expect(link.attributes('href')).toBe('https://example.edu/notice');
    expect(link.attributes('rel')).toBe('noopener noreferrer');
    expect(wrapper.text()).toContain('南湖校区');
    expect(wrapper.text()).toContain('不代表官网实时核验');
    expect(wrapper.text()).toContain('查看库内全文');
    wrapper.unmount();
  });

  it('does not fabricate a website or expose unsafe links for legacy citations', async () => {
    const wrapper = render({ title: '旧引用', sourceUrl: 'javascript:alert(1)' });
    expect(wrapper.find('a').exists()).toBe(false);
    expect(wrapper.text()).toContain('未提供来源网页');
    expect(wrapper.findAll('button').filter(button => button.element.disabled)).toHaveLength(2);
    await wrapper.get('[aria-label="关闭引用来源"]').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

  it('updates the warning when a different citation is selected', async () => {
    const wrapper = render({ id: 'doc_123', title: '指南' });
    await wrapper.setProps({ popup: { index: 2, source: { title: '演示指南', simulated: true } } });
    expect(wrapper.get('[role="status"]').text()).toContain('演示资料');
    wrapper.unmount();
  });

  it('暴露对话框语义：aria-modal + 标题关联', () => {
    const wrapper = render({ id: 'doc_123', title: '使用指南' });
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(dialog.attributes('aria-labelledby')).toBe('citation-popup-title');
    expect(wrapper.get('#citation-popup-title').text()).toBe('使用指南');
    wrapper.unmount();
  });
});
