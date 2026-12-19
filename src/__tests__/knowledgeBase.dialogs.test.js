import { describe, expect, it, vi, beforeEach } from 'vitest';
import { nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

const mocks = vi.hoisted(() => ({
  state: {},
  closeDeleteConfirm: vi.fn(),
}));

vi.mock('../composables/useKnowledgeBase.js', async () => {
  const { ref } = await import('vue');
  const refs = {
    documents: ref([]),
    stats: ref(null),
    loading: ref(false),
    showAddModal: ref(false),
    showPreviewModal: ref(false),
    showDeleteConfirm: ref(false),
    deletingDoc: ref({ title: '待删除文档' }),
    previewDoc: ref({ title: '预览文档', category: '课程资料:数据结构', contentLength: 100 }),
    previewContent: ref('正文'),
    previewLoading: ref(false),
    previewContentRef: ref(null),
    searchQuery: ref(''),
    selectedGroup: ref(''),
    selectedSubCategory: ref(''),
    showAdmin: ref(false),
  };
  mocks.state = refs;
  return {
    useKnowledgeBase: () => ({
      ...refs,
      categoryGroups: [],
      filterSubCategories: [],
      filteredDocuments: ref([]),
      refresh: vi.fn(),
      openAddModal: vi.fn(),
      highlightText: (text) => text,
      openPreview: vi.fn(),
      openDeleteConfirm: vi.fn(),
      confirmDelete: vi.fn(),
      closeDeleteConfirm: mocks.closeDeleteConfirm,
      getCategoryLabel: () => '课程资料',
      getGroupLabel: () => '课程资料',
      getVectorStatusLabel: () => '可检索',
      getVectorStatusClasses: () => '',
      formatDate: () => '',
      formatSize: () => '100 B',
    }),
  };
});

import KnowledgeBase from '../views/KnowledgeBase.vue';

const mountView = () => mount(KnowledgeBase, {
  global: {
    plugins: [createPinia()],
    stubs: {
      MobileMenuButton: true,
      MarkdownRenderer: true,
      KnowledgeGapPanel: true,
      AddDocumentModal: true,
    },
  },
  attachTo: document.body,
});

describe('KnowledgeBase 弹窗可访问性', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
  });

  it('预览弹窗：对话框语义、打开聚焦、Esc 关闭、Tab 循环', async () => {
    const wrapper = mountView();
    mocks.state.showPreviewModal.value = true;
    await nextTick();
    await nextTick();

    const dialog = wrapper.get('[role="dialog"][aria-labelledby="kb-preview-title"]');
    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog.element);

    const buttons = dialog.findAll('button');
    buttons[buttons.length - 1].element.focus();
    await buttons[buttons.length - 1].trigger('keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(buttons[0].element);

    await dialog.trigger('keydown', { key: 'Escape' });
    expect(mocks.state.showPreviewModal.value).toBe(false);
    wrapper.unmount();
  });

  it('删除确认弹窗：打开聚焦、Esc 调用 closeDeleteConfirm', async () => {
    const wrapper = mountView();
    mocks.state.showDeleteConfirm.value = true;
    await nextTick();
    await nextTick();

    const dialog = wrapper.get('[role="dialog"][aria-labelledby="kb-delete-title"]');
    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog.element);

    await dialog.trigger('keydown', { key: 'Escape' });
    expect(mocks.closeDeleteConfirm).toHaveBeenCalled();
    wrapper.unmount();
  });
});
