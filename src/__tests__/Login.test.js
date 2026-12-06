import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import Login from '../views/Login.vue';

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock('../stores/auth.store.js', () => ({ useAuthStore: () => ({}) }));
vi.mock('../stores/conversation.store.js', () => ({ useConversationStore: () => ({}) }));
vi.mock('../stores/theme.store.js', () => ({
  useThemeStore: () => ({ darkMode: false, toggleDarkMode: vi.fn() }),
}));
vi.mock('../utils/prefetch.js', () => ({ prefetchRoute: vi.fn(), prefetchAll: vi.fn() }));

let wrapper;
afterEach(() => wrapper?.unmount());

const toggleMode = () => wrapper.findAll('button').find(button => /立即注册|立即登录/.test(button.text())).trigger('click');

describe('Login entry', () => {
  it('does not render registration-only controls in login mode', () => {
    wrapper = mount(Login);
    expect(wrapper.find('#account-confirm-password').exists()).toBe(false);
    expect(wrapper.find('#account-invite-code').exists()).toBe(false);
    expect(wrapper.get('#account-password').attributes('autocomplete')).toBe('current-password');
    expect(wrapper.get('[role="note"]').text()).toContain('不会同步学校登录状态');
  });

  it('shows registration fields only when needed and uses new-password autofill', async () => {
    wrapper = mount(Login);
    await toggleMode();
    expect(wrapper.find('#account-confirm-password').exists()).toBe(true);
    expect(wrapper.find('#account-invite-code').exists()).toBe(true);
    expect(wrapper.get('#account-password').attributes('autocomplete')).toBe('new-password');
    expect(wrapper.get('#login-submit-btn').text()).toBe('注册并登录');
    await toggleMode();
    expect(wrapper.find('#account-confirm-password').exists()).toBe(false);
    expect(wrapper.find('#account-invite-code').exists()).toBe(false);
    expect(wrapper.get('#account-password').attributes('autocomplete')).toBe('current-password');
  });
});
