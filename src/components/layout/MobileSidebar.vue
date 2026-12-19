<script setup>
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import Sidebar from './Sidebar.vue';
import { trapTabKey } from '../../utils/focusTrap.js';

const props = defineProps({
  modelValue: Boolean,
});

const emit = defineEmits(['update:modelValue']);

const panelRef = ref(null);
let previouslyFocused = null;

const close = () => emit('update:modelValue', false);

const handleKeydown = (e) => {
  if (!props.modelValue) return;
  if (e.key === 'Escape') {
    close();
    return;
  }
  if (e.key === 'Tab') trapTabKey(e, panelRef.value);
};

// 焦点管理：打开时移入面板（读屏与键盘用户可感知抽屉出现），
// 关闭时归还焦点到触发按钮，避免焦点落在被 Teleport 移除的节点上
watch(() => props.modelValue, async (open) => {
  if (open) {
    previouslyFocused = document.activeElement;
    await nextTick();
    panelRef.value?.focus();
  } else if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
    previouslyFocused.focus();
    previouslyFocused = null;
  }
});

onMounted(() => document.addEventListener('keydown', handleKeydown));
onUnmounted(() => document.removeEventListener('keydown', handleKeydown));
</script>

<template>
  <Teleport to="body">
    <Transition name="drawer">
      <div
        v-if="modelValue"
        class="fixed inset-0 z-40"
      >
        <!-- 遮罩层 -->
        <div
          class="absolute inset-0 bg-black/40 backdrop-blur-sm"
          aria-hidden="true"
          @click.self="close"
        />

        <!-- 侧边栏面板 -->
        <div
          ref="panelRef"
          role="dialog"
          aria-modal="true"
          aria-label="导航菜单"
          tabindex="-1"
          class="absolute top-0 left-0 h-full w-72 max-w-[85vw] shadow-2xl outline-none drawer-panel"
        >
          <Sidebar />
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* 遮罩层淡入淡出 */
.drawer-enter-active,
.drawer-leave-active {
  transition: opacity 0.2s ease;
}
.drawer-enter-from,
.drawer-leave-to {
  opacity: 0;
}

/* 侧边栏面板滑入滑出 */
.drawer-enter-active .drawer-panel {
  transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1);
}
.drawer-leave-active .drawer-panel {
  transition: transform 0.2s cubic-bezier(0.4, 0, 0.2, 1);
}
.drawer-enter-from .drawer-panel {
  transform: translateX(-100%);
}
.drawer-leave-to .drawer-panel {
  transform: translateX(-100%);
}
</style>