<script setup>
import { ref, watch, nextTick, onMounted, onBeforeUnmount, computed } from 'vue';
// 改用普通滚动容器，避免 DynamicScroller 虚拟滚动导致的流式跳动
import { RefreshCw } from 'lucide-vue-next';
import { useMessageStore } from '../../stores/message.store.js';
import MessageBubble from './MessageBubble.vue';

const props = defineProps({
  messages: { type: Array, default: () => [] },
  isLoading: Boolean,
  currentStreamingId: { type: String, default: '' },
  // agent 决策草稿：仅流式中的气泡展示，tool_call 后收起、done 后转正
  decisionDraft: { type: String, default: '' },
  conversationId: { type: String, default: '' },
});

const emit = defineEmits(['copy', 'focus-input']);
const msgStore = useMessageStore();
const scrollerRef = ref(null);
const topSentinelRef = ref(null);

// 长会话首屏只渲染最近 N 条，向上滚动（或点"加载更早消息"）时按批次展开，
// 避免历史很长时首屏一次性创建几百个气泡 + Markdown 渲染造成白屏卡顿。
const INITIAL_RENDER_COUNT = 30;
const LOAD_EARLIER_BATCH = 20;
const visibleStart = ref(Math.max(0, props.messages.length - INITIAL_RENDER_COUNT));
const loadingEarlier = ref(false);

const visibleMessages = computed(() => props.messages.slice(visibleStart.value));
const hiddenCount = computed(() => Math.min(visibleStart.value, props.messages.length));
const hasMore = computed(() => hiddenCount.value > 0);

const resetRenderWindow = () => {
  visibleStart.value = Math.max(0, props.messages.length - INITIAL_RENDER_COUNT);
};

const AUTO_SCROLL_THRESHOLD = 150;
const shouldAutoScroll = ref(true);

const getScrollContainer = () => scrollerRef.value || null;

const isNearBottom = () => {
  const el = getScrollContainer();
  if (!el) return true;
  const { scrollTop, scrollHeight, clientHeight } = el;
  return scrollHeight - scrollTop - clientHeight <= AUTO_SCROLL_THRESHOLD;
};

const scrollToBottom = async (force = false) => {
  if (!force && !shouldAutoScroll.value) return;
  await nextTick();
  const el = getScrollContainer();
  if (el) {
    el.scrollTop = el.scrollHeight;
  }
};

const handleScroll = () => {
  if (isNearBottom()) {
    shouldAutoScroll.value = true;
  } else {
    shouldAutoScroll.value = false;
  }
};

const handleCopy = (text) => emit('copy', text);

// 预计算每条消息对应的「上一条用户消息」：模板逐行回溯是 O(N²)，
// 流式期间 messages 数组每帧都被替换，历史长时 vnode diff 开销被放大 N 倍。
// 只遍历可见窗口（含窗口前最近一条用户消息），长会话下 O(可见条数)。
const previousUserMessageById = computed(() => {
  const map = new Map();
  const start = visibleStart.value;
  let lastUser = null;
  for (let i = start - 1; i >= 0; i--) {
    if (props.messages[i]?.role === 'user') {
      lastUser = props.messages[i];
      break;
    }
  }
  for (let i = start; i < props.messages.length; i++) {
    const item = props.messages[i];
    map.set(item.id, lastUser);
    if (item.role === 'user') lastUser = item;
  }
  return map;
});

// Reconnection state
const reconnectProgress = computed(() => {
  if (!msgStore.isReconnecting) return 0;
  return Math.min((msgStore.reconnectAttempt / 3) * 100, 100);
});

// 流式进行中、但 AI 消息尚未收到第一个 chunk（内容为空）时显示 typing 占位
const showTypingIndicator = computed(() => {
  if (!props.isLoading || !props.currentStreamingId) return false;
  const msg = props.messages.find((item) => item.id === props.currentStreamingId);
  if (msg) return false;
  return true;
});

// 新消息时自动滚到底
watch(() => props.messages.length, () => {
  scrollToBottom();
});

// 流式内容变化时自动滚底。
// 此前用 getMessageFragmentSignature 做变更检测——它内部对 ragTrace/toolCalls
// 等对象做完整 JSON.stringify 指纹，流式期间每帧都要执行一次。滚底只需要
// 感知"会影响高度的变化"，这里改用各 fragment 的计数类字段拼便宜签名。
const cheapLayoutSignature = (msg) => {
  if (!msg) return '0';
  return [
    msg.text?.length || 0,
    msg.sources?.length || 0,
    msg.toolCalls?.length || 0,
    msg.toolResults?.length || 0,
    msg.followups?.length || 0,
    msg.processCard?.steps?.length || 0,
    msg.grounding?.totalSentences ?? 0,
    msg.usage?.total_tokens ?? 0,
    msg.ragTrace?.rounds ?? 0,
  ].join(':');
};

watch(() => {
  if (props.currentStreamingId) {
    const msg = props.messages.find((item) => item.id === props.currentStreamingId);
    return cheapLayoutSignature(msg);
  }
  return '';
}, () => {
  scrollToBottom();
});

// 展开更早的消息：记录展开前滚动高度，渲染后补偿 scrollTop，避免视图跳回顶部
const loadEarlier = async (batch = LOAD_EARLIER_BATCH) => {
  if (visibleStart.value <= 0 || loadingEarlier.value) return;
  const el = getScrollContainer();
  const previousHeight = el?.scrollHeight ?? 0;
  const previousTop = el?.scrollTop ?? 0;
  loadingEarlier.value = true;
  visibleStart.value = Math.max(0, visibleStart.value - batch);
  await nextTick();
  if (el) {
    el.scrollTop = previousTop + (el.scrollHeight - previousHeight);
  }
  loadingEarlier.value = false;
};

// 切会话/首条消息变化时重置窗口到最近 N 条
watch(
  () => `${props.conversationId}\u0000${props.messages[0]?.id ?? ''}`,
  () => {
    resetRenderWindow();
    scrollToBottom(true);
  },
);

let topObserver = null;
let initialScrollReady = false;
const observeTopSentinel = () => {
  topObserver?.disconnect();
  topObserver = null;
  const target = topSentinelRef.value;
  if (!target || typeof IntersectionObserver === 'undefined') return;
  topObserver = new IntersectionObserver((entries) => {
    if (!initialScrollReady) return;
    if (entries.some((entry) => entry.isIntersecting)) {
      void loadEarlier();
    }
  }, {
    root: getScrollContainer(),
    rootMargin: '120px 0px 0px 0px',
  });
  topObserver.observe(target);
};
watch(topSentinelRef, observeTopSentinel);

onMounted(async () => {
  await scrollToBottom(true);
  initialScrollReady = true;
  observeTopSentinel();
});

onBeforeUnmount(() => {
  topObserver?.disconnect();
  topObserver = null;
});

// 收藏夹跳转定位：目标消息不在当前窗口时先展开到该条再滚动
const scrollToMessage = async (messageId) => {
  const index = props.messages.findIndex((item) => item.id === messageId);
  if (index === -1) return false;
  if (index < visibleStart.value) {
    visibleStart.value = index;
    await nextTick();
  }
  const target = document.getElementById(`msg-${messageId}`);
  if (!target) return false;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return true;
};

defineExpose({ scrollToBottom, shouldAutoScroll, loadEarlier, scrollToMessage, visibleStart });
</script>

<template>
  <div class="flex-1 min-h-0 flex flex-col overflow-hidden">
    <!-- Messages with simple scroll (no virtual scrolling) -->
    <div
      v-if="messages.length > 0"
      ref="scrollerRef"
      role="log"
      aria-live="polite"
      aria-label="聊天消息"
      tabindex="0"
      class="flex-1 min-h-0 overflow-y-auto p-4 space-y-4"
      @scroll="handleScroll"
    >
      <!-- content-visibility: 视口外的历史气泡跳过渲染与布局（含 Markdown 高亮/净化），
           等效轻量虚拟化；contain-intrinsic-size 提供占位高度，滚动条不跳动。
           当前流式气泡显式排除，保证逐帧高度更新不被跳过。 -->
      <!-- v-memo: 流式期间 messages 数组每帧被替换，无 memo 时全部历史气泡都要走一遍
           vnode diff。以消息对象引用为依赖（写入路径全部不可变替换，见 updateMessage /
           retryMessage），已固化气泡在流式帧里被整个跳过——content-visibility 省的是
           布局与绘制，v-memo 省的是 vnode 创建与 diff，两层互补。
           依赖里带上"是否流式中"与 decisionDraft：流式切换时修正 content-visibility
           排除样式，决策草稿逐帧变化只重渲染当前流式气泡。 -->
      <!-- 长会话分批渲染：顶部哨兵进入视口或点击按钮时展开更早的一批消息 -->
      <div
        v-if="hasMore"
        ref="topSentinelRef"
        class="flex justify-center"
      >
        <button
          type="button"
          :disabled="loadingEarlier"
          class="rounded-full border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-1.5 text-xs font-medium text-slate-600 dark:text-gray-300 hover:bg-slate-50 dark:hover:bg-gray-700 disabled:opacity-50 transition-colors"
          @click="loadEarlier()"
        >
          {{ loadingEarlier ? '加载中…' : `加载更早消息（还有 ${hiddenCount} 条）` }}
        </button>
      </div>
      <div
        v-for="item in visibleMessages"
        :key="item.id"
        :id="`msg-${item.id}`"
        v-memo="[
          item,
          previousUserMessageById.get(item.id),
          item.id === currentStreamingId,
          item.id === currentStreamingId ? decisionDraft : '',
        ]"
        :style="item.id === currentStreamingId
          ? { containIntrinsicSize: 'auto 120px' }
          : { contentVisibility: 'auto', containIntrinsicSize: 'auto 120px' }"
      >
        <MessageBubble
          :message="item"
          :question-message="previousUserMessageById.get(item.id)"
          :decision-draft="item.id === currentStreamingId ? decisionDraft : ''"
          @copy="handleCopy"
          @focus-input="emit('focus-input')"
        />
      </div>
    </div>

    <!-- Skeleton: initial loading state -->
    <div v-else-if="isLoading" aria-hidden="true" class="flex-1 flex flex-col p-4 space-y-6">
      <!-- AI message skeleton -->
      <div class="flex items-start gap-2">
        <div class="w-8 h-8 rounded-full skeleton-shimmer bg-slate-200 dark:bg-gray-700 shrink-0"></div>
        <div class="flex-1 space-y-2.5 bg-white dark:bg-gray-800 rounded-2xl rounded-tl-sm border border-slate-100 dark:border-gray-700 p-4">
          <div class="h-3 skeleton-shimmer bg-slate-200 dark:bg-gray-700 rounded w-3/4"></div>
          <div class="h-3 skeleton-shimmer bg-slate-200 dark:bg-gray-700 rounded w-1/2" style="animation-delay: 0.1s"></div>
          <div class="h-3 skeleton-shimmer bg-slate-200 dark:bg-gray-700 rounded w-5/6" style="animation-delay: 0.2s"></div>
        </div>
      </div>
      <!-- User message skeleton (right aligned) -->
      <div class="flex items-start gap-2 justify-end">
        <div class="space-y-2.5 bg-wut-100 dark:bg-wut-900/20 rounded-2xl rounded-tr-sm p-4 w-1/3">
          <div class="h-3 skeleton-shimmer bg-wut-200 dark:bg-wut-800/40 rounded w-full"></div>
          <div class="h-3 skeleton-shimmer bg-wut-200 dark:bg-wut-800/40 rounded w-2/3" style="animation-delay: 0.15s"></div>
        </div>
        <div class="w-8 h-8 rounded-full skeleton-shimmer bg-wut-100 dark:bg-wut-900/30 shrink-0"></div>
      </div>
      <!-- Another AI skeleton -->
      <div class="flex items-start gap-2">
        <div class="w-8 h-8 rounded-full skeleton-shimmer bg-slate-200 dark:bg-gray-700 shrink-0" style="animation-delay: 0.2s"></div>
        <div class="flex-1 space-y-2.5 bg-white dark:bg-gray-800 rounded-2xl rounded-tl-sm border border-slate-100 dark:border-gray-700 p-4">
          <div class="h-3 skeleton-shimmer bg-slate-200 dark:bg-gray-700 rounded w-2/3" style="animation-delay: 0.3s"></div>
          <div class="h-3 skeleton-shimmer bg-slate-200 dark:bg-gray-700 rounded w-4/5" style="animation-delay: 0.4s"></div>
        </div>
      </div>
    </div>

    <!-- Typing indicator：流式进行中且首字节尚未到达时显示 -->
    <div v-if="showTypingIndicator" role="status" aria-live="polite" class="flex justify-start px-4 pb-4">
      <div class="flex items-center ml-10 bg-white dark:bg-gray-800 px-4 py-3 rounded-2xl rounded-tl-none border border-slate-100 dark:border-gray-700 shadow-sm">
        <div class="flex items-center gap-1 mr-2">
          <span class="w-1.5 h-1.5 rounded-full bg-wut-500 animate-bounce" style="animation-delay: 0s"></span>
          <span class="w-1.5 h-1.5 rounded-full bg-wut-500 animate-bounce" style="animation-delay: 0.15s"></span>
          <span class="w-1.5 h-1.5 rounded-full bg-wut-500 animate-bounce" style="animation-delay: 0.3s"></span>
        </div>
        <span class="text-xs text-slate-500 dark:text-gray-400">思考中...</span>
      </div>
    </div>

    <!-- Reconnection overlay -->
    <Transition name="reconnect">
      <div v-if="msgStore.isReconnecting" role="status" aria-live="polite" class="absolute bottom-24 left-1/2 -translate-x-1/2 z-20">
        <div class="flex items-center gap-2.5 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 rounded-full px-4 py-2 shadow-lg backdrop-blur-sm">
          <RefreshCw :size="14" class="text-amber-600 dark:text-amber-400 animate-spin" />
          <span class="text-xs font-medium text-amber-700 dark:text-amber-300">
            正在重连 ({{ msgStore.reconnectAttempt }}/3)
          </span>
          <div class="w-16 h-1.5 bg-amber-200 dark:bg-amber-800 rounded-full overflow-hidden">
            <div class="h-full bg-amber-500 rounded-full transition-all duration-500" :style="{ width: reconnectProgress + '%' }"></div>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
/* Skeleton shimmer effect */
.skeleton-shimmer {
  position: relative;
  overflow: hidden;
}

.skeleton-shimmer::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(255, 255, 255, 0.4) 50%,
    transparent 100%
  );
  animation: shimmer 1.8s ease-in-out infinite;
}

:root.dark .skeleton-shimmer::after {
  background: linear-gradient(
    90deg,
    transparent 0%,
    rgba(255, 255, 255, 0.08) 50%,
    transparent 100%
  );
}

@keyframes shimmer {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(100%);
  }
}

/* Reconnection toast animation */
.reconnect-enter-active,
.reconnect-leave-active {
  transition: all 0.3s ease;
}

.reconnect-enter-from,
.reconnect-leave-to {
  opacity: 0;
  transform: translate(-50%, 20px);
}
</style>
