<script setup>
import { computed, ref, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useConversationStore } from '../../stores/conversation.store.js';
import { ChevronDown, ChevronRight, Plus, Check, X, MessageSquare, Edit3, Trash2, Search } from 'lucide-vue-next';
import ConfirmDialog from '../common/ConfirmDialog.vue';

const convStore = useConversationStore();
const route = useRoute();
const router = useRouter();

const isExpanded = ref(true);
const editingId = ref(null);
const editingTitle = ref('');
const searchQuery = ref('');

// 每秒更新一次当前时间，驱动相对时间（如"刚刚"、"X分钟前"）自动刷新
const now = ref(Date.now());
let timer = null;
if (typeof window !== 'undefined') {
  timer = setInterval(() => { now.value = Date.now(); }, 60000);
}
onUnmounted(() => { if (timer) clearInterval(timer); });

// 删除确认弹窗状态
const showDeleteConfirm = ref(false);
const deletingConversationId = ref(null);
const deletingConversationTitle = ref('');

const labels = computed(() => ({
  justNow: '刚刚',
  minutesAgo: (value) => `${value}分钟前`,
  hoursAgo: (value) => `${value}小时前`,
  daysAgo: (value) => `${value}天前`,
  title: '会话列表',
  create: '新建会话',
  edit: '编辑标题',
  remove: '删除会话',
  empty: '暂无会话，点击上方 + 新建',
  preview: '点击开始新对话',
  confirmDelete: '确定要删除这个会话吗？',
  confirmDeleteTitle: '删除会话',
  confirmDeleteWarning: '删除后将无法恢复，该会话的所有消息都将丢失。',
  confirmDeleteButton: '确认删除',
  cancelButton: '取消',
  searchPlaceholder: '搜索会话标题或消息内容',
  searchEmpty: '没有匹配的会话记录',
  searchResult: (value) => `搜索结果 ${value} 条`,
}));

const normalizedQuery = computed(() => searchQuery.value.trim().toLowerCase());


const buildMatchedPreview = (text, keyword) => {
  if (!keyword) return text;
  const lowerText = text.toLowerCase();
  const index = lowerText.indexOf(keyword);
  if (index === -1) return text;
  const start = Math.max(0, index - 10);
  const end = Math.min(text.length, index + keyword.length + 18);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
};

const getMatchMeta = (conv) => {
  const keyword = normalizedQuery.value;
  if (!keyword) return { matched: true, preview: '' };

  const title = String(conv.title || '');
  if (title.toLowerCase().includes(keyword)) {
    return { matched: true, preview: title };
  }

  const matchedMessage = (conv.messages || []).find((message) => {
    const text = String(message?.text || '').toLowerCase();
    return Boolean(text) && text.includes(keyword);
  });

  if (matchedMessage) {
    return {
      matched: true,
      preview: buildMatchedPreview(String(matchedMessage.text || ''), keyword),
    };
  }

  return { matched: false, preview: '' };
};

// 搜索结果按会话缓存：搜索时每个会话只扫描一遍（模板里多次引用不再重复 toLowerCase）
const matchCache = computed(() => {
  const map = new Map();
  for (const conv of convStore.sortedConversations) {
    map.set(conv.id, getMatchMeta(conv));
  }
  return map;
});

const visibleConversations = computed(() => convStore.sortedConversations.filter((conv) => matchCache.value.get(conv.id)?.matched));

const formatTime = (date) => {
  const current = now.value;
  const diff = current - new Date(date).getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return labels.value.justNow;
  if (minutes < 60) return labels.value.minutesAgo(minutes);
  if (hours < 24) return labels.value.hoursAgo(hours);
  if (days < 7) return labels.value.daysAgo(days);
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(date));
};

const startEdit = (conv) => {
  editingId.value = conv.id;
  editingTitle.value = conv.title;
};

const saveEdit = () => {
  if (editingId.value && editingTitle.value.trim()) {
    convStore.renameConversation(editingId.value, editingTitle.value);
  }
  cancelEdit();
};

const cancelEdit = () => {
  editingId.value = null;
  editingTitle.value = '';
};

const handleCreate = () => {
  convStore.createConversation();
  if (route.path !== '/chat') {
    router.push('/chat');
  }
};

const handleSwitch = (id) => {
  if (editingId.value === id) return;
  convStore.switchConversation(id);
  if (route.path !== '/chat') {
    router.push('/chat');
  }
};

// 打开删除确认弹窗
const openDeleteConfirm = (conv, e) => {
  e.stopPropagation();
  deletingConversationId.value = conv.id;
  deletingConversationTitle.value = conv.title;
  showDeleteConfirm.value = true;
};

// 确认删除
const confirmDelete = () => {
  if (deletingConversationId.value) {
    convStore.deleteConversation(deletingConversationId.value);
  }
  closeDeleteConfirm();
};

// 关闭删除确认弹窗
const closeDeleteConfirm = () => {
  showDeleteConfirm.value = false;
  deletingConversationId.value = null;
  deletingConversationTitle.value = '';
};

const toggleExpanded = () => {
  isExpanded.value = !isExpanded.value;
};

const getPreview = (conv) => {
  const searchPreview = matchCache.value.get(conv.id)?.preview;
  if (normalizedQuery.value && searchPreview) {
    return searchPreview;
  }

  const preview = convStore.getLastMessagePreview(conv);
  if (preview === '点击开始新对话') {
    return labels.value.preview;
  }
  return preview;
};
</script>

<template>
  <div class="h-full min-h-0 flex flex-col">
    <div
      role="button"
      tabindex="0"
      :aria-expanded="isExpanded"
      class="flex items-center justify-between px-3 py-2 cursor-pointer hover:bg-slate-50 dark:hover:bg-gray-800 rounded-lg transition-colors"
      @click="toggleExpanded"
      @keydown.enter.prevent="toggleExpanded"
      @keydown.space.prevent="toggleExpanded"
    >
      <div class="flex items-center gap-2">
        <component
          :is="isExpanded ? ChevronDown : ChevronRight"
          :size="14"
          aria-hidden="true"
          class="text-slate-400 dark:text-slate-500"
        />
        <span class="text-xs font-bold text-slate-400 dark:text-slate-600 uppercase tracking-wider">
          {{ labels.title }}
        </span>
        <span class="text-[10px] text-slate-400 dark:text-slate-600 bg-slate-100 dark:bg-gray-800 px-1.5 py-0.5 rounded-full">
          {{ convStore.conversations.length }}
        </span>
      </div>
      <button
        type="button"
        @click.stop="handleCreate"
        class="p-1.5 text-slate-400 hover:text-wut-600 dark:hover:text-wut-400 hover:bg-wut-50 dark:hover:bg-wut-900/20 rounded-lg transition-all duration-200"
        :title="labels.create"
        :aria-label="labels.create"
      >
        <Plus :size="14" aria-hidden="true" />
      </button>
    </div>

    <div
      v-if="isExpanded"
      class="mt-1 flex-1 min-h-0 overflow-hidden flex flex-col"
    >
      <div class="pb-1 shrink-0">
        <div class="relative">
          <Search :size="13" aria-hidden="true" class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-slate-500" />
          <input
            v-model="searchQuery"
            type="search"
            aria-label="搜索会话标题或消息内容"
            class="w-full h-8 pl-8 pr-8 text-xs rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-300 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            :placeholder="labels.searchPlaceholder"
          />
          <button
            v-if="searchQuery"
            type="button"
            aria-label="清空搜索"
            @click="searchQuery = ''"
            class="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-400 hover:text-slate-600 dark:hover:text-gray-300"
          >
            <X :size="12" aria-hidden="true" />
          </button>
        </div>
        <p v-if="normalizedQuery" class="mt-1 text-[10px] text-slate-400 dark:text-slate-500 px-1">
          {{ labels.searchResult(visibleConversations.length) }}
        </p>
      </div>

      <!-- 会话列表（普通滚动容器，移除虚拟滚动依赖） -->
      <div
        tabindex="0"
        aria-label="会话列表"
        class="flex-1 min-h-0 overflow-y-auto scrollbar-thin scrollbar-thumb-slate-200 dark:scrollbar-thumb-gray-700 scrollbar-track-transparent space-y-1.5"
      >
        <div
          v-for="conv in visibleConversations"
          :key="conv.id"
          role="button"
          tabindex="0"
          :aria-current="convStore.currentConversationId === conv.id ? 'true' : undefined"
          @click="handleSwitch(conv.id)"
          @keydown.enter.prevent="handleSwitch(conv.id)"
          @keydown.space.prevent="handleSwitch(conv.id)"
          :class="[
            'group relative flex flex-col px-3.5 py-3 rounded-xl cursor-pointer transition-all duration-200',
            convStore.currentConversationId === conv.id
              ? 'bg-wut-50 dark:bg-wut-900/20'
              : 'hover:bg-slate-50 dark:hover:bg-gray-800'
          ]"
        >
          <div v-if="editingId === conv.id" class="flex items-center gap-2">
            <input
              v-model="editingTitle"
              :aria-label="`编辑会话标题：${conv.title}`"
              @click.stop
              @keydown.enter.stop.prevent="saveEdit"
              @keydown.esc.stop.prevent="cancelEdit"
              class="flex-1 px-2 py-1 text-sm bg-white dark:bg-gray-700 border border-slate-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 dark:text-white"
              autofocus
            />
            <button
              type="button"
              aria-label="保存标题"
              @click.stop="saveEdit"
              class="p-1 text-green-600 hover:bg-green-50 dark:hover:bg-green-900/20 rounded"
            >
              <Check :size="14" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="取消编辑"
              @click.stop="cancelEdit"
              class="p-1 text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded"
            >
              <X :size="14" aria-hidden="true" />
            </button>
          </div>

          <template v-else>
            <div class="flex items-center gap-2">
              <MessageSquare
                :size="14"
                aria-hidden="true"
                :class="[
                  convStore.currentConversationId === conv.id
                    ? 'text-wut-600 dark:text-wut-400'
                    : 'text-slate-400 dark:text-slate-500'
                ]"
              />
              <span
                :class="[
                  'flex-1 text-sm font-medium truncate',
                  convStore.currentConversationId === conv.id
                    ? 'text-wut-700 dark:text-wut-300'
                    : 'text-slate-700 dark:text-slate-300'
                ]"
              >
                {{ conv.title }}
              </span>

              <div class="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity touch-device:opacity-100">
                <button
                  type="button"
                  @click.stop="startEdit(conv)"
                  class="p-1 text-slate-400 hover:text-wut-600 dark:hover:text-wut-400 hover:bg-wut-50 dark:hover:bg-wut-900/20 rounded transition-colors"
                  :title="labels.edit"
                  :aria-label="`编辑会话：${conv.title}`"
                >
                  <Edit3 :size="12" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  @click.stop="openDeleteConfirm(conv, $event)"
                  class="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 rounded transition-colors"
                  :title="labels.remove"
                  :aria-label="`删除会话：${conv.title}`"
                >
                  <Trash2 :size="12" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div class="flex items-center justify-between mt-1 pl-5">
              <span class="text-xs text-slate-400 dark:text-slate-500 truncate flex-1 mr-2">
                {{ getPreview(conv) }}
              </span>
              <span class="text-[10px] text-slate-400 dark:text-slate-600 whitespace-nowrap">
                {{ formatTime(conv.updatedAt) }}
              </span>
            </div>
          </template>
        </div>
      </div>

      <div
        v-if="convStore.conversations.length === 0"
        class="text-center py-6 text-slate-400 dark:text-slate-600 text-sm"
      >
        {{ labels.empty }}
      </div>

      <div
        v-else-if="normalizedQuery && visibleConversations.length === 0"
        class="text-center py-6 text-slate-400 dark:text-slate-600 text-xs"
      >
        {{ labels.searchEmpty }}
      </div>
    </div>

    <!-- 删除确认弹窗 -->
    <ConfirmDialog
      :show="showDeleteConfirm"
      :title="labels.confirmDeleteTitle"
      :message="deletingConversationTitle"
      :confirm-text="labels.confirmDeleteButton"
      :cancel-text="labels.cancelButton"
      :danger="true"
      @confirm="confirmDelete"
      @cancel="closeDeleteConfirm"
    />
  </div>
</template>

<style scoped>
.scrollbar-thin::-webkit-scrollbar {
  width: 4px;
}

.scrollbar-thin::-webkit-scrollbar-track {
  background: transparent;
}

.scrollbar-thin::-webkit-scrollbar-thumb {
  background-color: rgb(203 213 225);
  border-radius: 9999px;
}

.dark .scrollbar-thin::-webkit-scrollbar-thumb {
  background-color: rgb(55 65 81);
}

/* 虚拟滚动样式 */
:deep(.vue-recycle-scroller) {
  overflow-y: auto;
}

:deep(.vue-recycle-scroller__item-wrapper) {
  overflow: visible;
}

:deep(.vue-recycle-scroller__item-view) {
  overflow: visible;
}
</style>
