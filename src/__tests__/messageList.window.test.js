import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MessageList from '../components/chat/MessageList.vue';

const makeMessages = (count) => Array.from({ length: count }, (_, i) => ({
  id: `m${i + 1}`,
  role: i % 2 === 0 ? 'user' : 'model',
  text: `消息 ${i + 1}`,
}));

const mountList = (props = {}) => mount(MessageList, {
  props: {
    messages: makeMessages(100),
    conversationId: 'conv-a',
    ...props,
  },
  global: {
    plugins: [createPinia()],
    stubs: { MessageBubble: true },
  },
  attachTo: document.body,
});

describe('MessageList 长会话首屏分批渲染', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    document.body.innerHTML = '';
  });

  it('首屏只渲染最近 30 条，显示剩余条数按钮', () => {
    const wrapper = mountList();
    expect(wrapper.findAll('[id^="msg-"]')).toHaveLength(30);
    expect(wrapper.find('[id="msg-m1"]').exists()).toBe(false);
    expect(wrapper.find('[id="msg-m71"]').exists()).toBe(true);
    expect(wrapper.find('[id="msg-m100"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('还有 70 条');
    wrapper.unmount();
  });

  it('点击加载更早消息后按批次展开', async () => {
    const wrapper = mountList();
    const button = wrapper.find('button');
    expect(button.text()).toContain('加载更早消息');
    await button.trigger('click');
    // 70 → 50，渲染 50 条
    expect(wrapper.findAll('[id^="msg-"]')).toHaveLength(50);
    expect(wrapper.find('[id="msg-m51"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('还有 50 条');
    wrapper.unmount();
  });

  it('切换会话时重置窗口到最近一批', async () => {
    const wrapper = mountList();
    await wrapper.find('button').trigger('click');
    expect(wrapper.findAll('[id^="msg-"]')).toHaveLength(50);

    await wrapper.setProps({ conversationId: 'conv-b', messages: makeMessages(60) });
    expect(wrapper.findAll('[id^="msg-"]')).toHaveLength(30);
    expect(wrapper.find('[id="msg-m31"]').exists()).toBe(true);
    expect(wrapper.find('[id="msg-m60"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('追加新消息不会重置已展开的窗口', async () => {
    const wrapper = mountList();
    await wrapper.find('button').trigger('click');
    const next = [...makeMessages(100), { id: 'm101', role: 'user', text: '新消息' }];
    await wrapper.setProps({ messages: next });
    expect(wrapper.find('[id="msg-m51"]').exists()).toBe(true);
    expect(wrapper.find('[id="msg-m101"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('scrollToMessage 可展开窗口定位到被折叠的历史消息', async () => {
    const wrapper = mountList();
    expect(wrapper.find('[id="msg-m1"]').exists()).toBe(false);
    // jsdom 未实现 scrollIntoView
    const ElementProto = globalThis.Element.prototype;
    ElementProto.scrollIntoView = ElementProto.scrollIntoView || (() => {});
    const found = await wrapper.vm.scrollToMessage('m1');
    expect(found).toBe(true);
    expect(wrapper.find('[id="msg-m1"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
