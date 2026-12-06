import { describe, expect, it } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import MessageFragmentRenderer from '../components/chat/MessageFragmentRenderer.vue';
import ProcessCard from '../components/chat/ProcessCard.vue';
import MessageStatusFragment from '../components/chat/MessageStatusFragment.vue';
import FallbackMessageFragment from '../components/chat/FallbackMessageFragment.vue';

const TextStub = {
  name: 'MessageTextFragment',
  props: ['content'],
  template: '<div data-testid="text-fragment">{{ content }}</div>',
};

const UnknownStub = {
  name: 'UnknownMessageFragment',
  props: ['originalType', 'data'],
  template: '<div data-testid="unknown-fragment">{{ originalType }}</div>',
};

describe('Message Fragment 渲染边界', () => {
  it('按注册表渲染正文并安全兜底未知节点', () => {
    const wrapper = shallowMount(MessageFragmentRenderer, {
      props: {
        message: {
          id: 'm1',
          role: 'model',
          content: '正常回答',
          fragments: [{
            type: 'ui.chart',
            data: { html: '<img src=x onerror=alert(1)>' },
          }],
        },
      },
      global: {
        stubs: {
          MessageTextFragment: TextStub,
          UnknownMessageFragment: UnknownStub,
        },
      },
    });

    expect(wrapper.find('[data-testid="text-fragment"]').text()).toBe('正常回答');
    expect(wrapper.find('[data-testid="unknown-fragment"]').text()).toBe('ui.chart');
    expect(wrapper.find('img').exists()).toBe(false);
  });

  it('decision 字段渲染为 decision-badge，decisionDraft prop 合成瞬态草稿 fragment 且不写回 message', () => {
    const message = {
      id: 'm-decision',
      role: 'model',
      content: '答案',
      decision: { provider: 'jev', status: 'applied', applied: true, confidence: 0.9 },
    };
    const wrapper = shallowMount(MessageFragmentRenderer, {
      props: { message, decisionDraft: '思考中的文本' },
      global: { stubs: { MessageTextFragment: TextStub } },
    });

    const rendered = wrapper.findAllComponents({ name: 'DecisionDraftFragment' });
    expect(rendered).toHaveLength(1);
    expect(rendered[0].props('text')).toBe('思考中的文本');
    // 合成的草稿 fragment 只影响渲染输出，不会被写回传入的 message 对象
    expect(message.fragments).toBeUndefined();

    const badge = wrapper.findAllComponents({ name: 'MessageStatusFragment' });
    expect(badge.some((instance) => instance.props('variant') === 'decision-badge')).toBe(true);
  });

  it('流程卡片 props 更新后刷新步骤内容', async () => {
    const wrapper = shallowMount(ProcessCard, {
      props: {
        card: { summary: '办理', steps: [{ title: '第一步' }], materials: [] },
      },
    });

    expect(wrapper.text()).toContain('第一步');
    await wrapper.setProps({
      card: { summary: '办理', steps: [{ title: '更新后的步骤' }], materials: [] },
    });
    expect(wrapper.text()).toContain('更新后的步骤');
    expect(wrapper.text()).not.toContain('第一步');
  });

  it('用证据状态而非百分比展示自动引用检查', () => {
    const wrapper = shallowMount(MessageStatusFragment, {
      props: {
        variant: 'grounding-badge', isModel: true,
        grounding: { level: 'high', coverage: 1, totalSentences: 2, unsupportedCount: 0 },
      },
    });
    expect(wrapper.text()).toBe('已关联参考资料');
    expect(wrapper.text()).not.toContain('100%');
    expect(wrapper.attributes('title')).toContain('不代表事实准确率');
    wrapper.unmount();
  });

  it('资料不足拦截提示给出核查方向，流式过程中不提前展示', async () => {
    const wrapper = shallowMount(MessageStatusFragment, {
      props: { variant: 'faithfulness-gate', isModel: true, faithfulnessGate: { action: 'block' } },
    });
    expect(wrapper.get('[role="status"]').text()).toContain('查看学校原文');
    expect(wrapper.text()).not.toContain('门禁');
    await wrapper.setProps({ isStreaming: true });
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('无资料提示提供具体补充信息并保留两条操作路径', async () => {
    const wrapper = shallowMount(FallbackMessageFragment);
    expect(wrapper.get('[role="status"]').text()).toContain('不代表学校没有相关规定');
    expect(wrapper.text()).toContain('校区、办理事项和适用时间');
    const buttons = wrapper.findAll('button');
    await buttons[0].trigger('click');
    await buttons[1].trigger('click');
    expect(wrapper.emitted('focus-input')).toHaveLength(1);
    expect(wrapper.emitted('navigate-knowledge')).toHaveLength(1);
    wrapper.unmount();
  });
});
