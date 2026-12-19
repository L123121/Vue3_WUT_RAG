import { describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import ConfirmDialog from '../components/common/ConfirmDialog.vue';

const mountDialog = (props = {}) => mount(ConfirmDialog, {
  props: { show: true, ...props },
  global: {
    stubs: {
      Teleport: true,
      Transition: false,
    },
  },
  attachTo: document.body,
});

describe('ConfirmDialog', () => {
  it('emits confirm when the confirm button is clicked', async () => {
    const wrapper = mountDialog();

    await wrapper.findAll('button')[1].trigger('click');

    expect(wrapper.emitted('confirm')).toHaveLength(1);
    wrapper.unmount();
  });

  it('emits cancel when the cancel button is clicked', async () => {
    const wrapper = mountDialog();

    await wrapper.findAll('button')[0].trigger('click');

    expect(wrapper.emitted('cancel')).toHaveLength(1);
    wrapper.unmount();
  });

  it('暴露对话框语义并关联标题/描述', () => {
    const wrapper = mountDialog({ title: '删除会话', message: '确定删除？' });
    const dialog = wrapper.get('[role="dialog"]');

    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(dialog.attributes('aria-labelledby')).toBe('confirm-dialog-title');
    expect(dialog.attributes('aria-describedby')).toBe('confirm-dialog-message');
    expect(wrapper.get('#confirm-dialog-title').text()).toBe('删除会话');
    expect(wrapper.get('#confirm-dialog-message').text()).toBe('确定删除？');
    expect(wrapper.findAll('button').every((btn) => btn.attributes('type') === 'button')).toBe(true);
    wrapper.unmount();
  });

  it('Esc 触发取消，关闭时归还焦点', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    const wrapper = mount(ConfirmDialog, {
      props: { show: false },
      global: { stubs: { Teleport: true, Transition: false } },
      attachTo: document.body,
    });
    await wrapper.setProps({ show: true });
    await nextTick();
    expect(document.activeElement).toBe(wrapper.get('[role="dialog"]').element);

    await wrapper.get('[role="dialog"]').trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('cancel')).toHaveLength(1);

    await wrapper.setProps({ show: false });
    await nextTick();
    expect(document.activeElement).toBe(trigger);
    wrapper.unmount();
    trigger.remove();
  });

  it('Tab 在对话框按钮间循环（焦点陷阱）', async () => {
    const wrapper = mountDialog();
    await nextTick();
    const buttons = wrapper.findAll('button');
    const confirmButton = buttons[buttons.length - 1];
    confirmButton.element.focus();

    await confirmButton.trigger('keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(buttons[0].element);
    wrapper.unmount();
  });
});
