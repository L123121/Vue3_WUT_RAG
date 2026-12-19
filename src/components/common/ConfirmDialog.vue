<script setup>
import { ref, watch, nextTick } from 'vue';
import { AlertTriangle } from 'lucide-vue-next';
import { trapTabKey } from '../../utils/focusTrap.js';

const props = defineProps({
  show: Boolean,
  title: { type: String, default: '确认操作' },
  message: { type: String, default: '确定要执行此操作吗？' },
  confirmText: { type: String, default: '确认' },
  cancelText: { type: String, default: '取消' },
  danger: { type: Boolean, default: false }
});

const emit = defineEmits(['confirm', 'cancel']);
const dialogRef = ref(null);
let previouslyFocused = null;

watch(() => props.show, async (visible) => {
  if (visible) {
    previouslyFocused = typeof document !== 'undefined' ? document.activeElement : null;
    await nextTick();
    dialogRef.value?.focus();
  } else if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
    previouslyFocused.focus();
    previouslyFocused = null;
  }
});

const handleDialogKeydown = (event) => {
  if (event.key === 'Escape' || event.key === 'Esc') {
    event.preventDefault();
    emit('cancel');
    return;
  }
  trapTabKey(event, dialogRef.value);
};
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div
        v-if="show"
        class="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 backdrop-blur-sm"
        @click.self="emit('cancel')"
      >
        <div
          ref="dialogRef"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-dialog-title"
          aria-describedby="confirm-dialog-message"
          tabindex="-1"
          class="w-[90%] max-w-sm bg-white dark:bg-gray-900 rounded-xl shadow-2xl border border-slate-200 dark:border-gray-700 p-4 transform transition-all outline-none"
          @keydown="handleDialogKeydown"
        >
          <div class="flex items-center gap-3 mb-3">
            <div
              :class="[
                'w-10 h-10 rounded-full flex items-center justify-center shrink-0',
                danger
                  ? 'bg-red-100 dark:bg-red-900/30'
                  : 'bg-wut-100 dark:bg-wut-900/30'
              ]"
            >
              <AlertTriangle
                :size="20"
                aria-hidden="true"
                :class="danger ? 'text-red-600 dark:text-red-400' : 'text-wut-600 dark:text-wut-400'"
              />
            </div>
            <div class="min-w-0">
              <h3 id="confirm-dialog-title" class="text-sm font-bold text-slate-800 dark:text-white">{{ title }}</h3>
              <p id="confirm-dialog-message" class="text-xs text-slate-500 dark:text-gray-400 truncate">{{ message }}</p>
            </div>
          </div>

          <div class="flex justify-end gap-2 mt-4">
            <button
              type="button"
              @click="emit('cancel')"
              class="px-3 py-1.5 rounded-lg text-xs text-slate-600 dark:text-gray-300 hover:bg-slate-100 dark:hover:bg-gray-800 transition-colors"
            >
              {{ cancelText }}
            </button>
            <button
              type="button"
              @click="emit('confirm')"
              :class="[
                'px-3 py-1.5 rounded-lg text-xs text-white transition-colors',
                danger
                  ? 'bg-red-500 hover:bg-red-600'
                  : 'bg-wut-500 hover:bg-wut-600'
              ]"
            >
              {{ confirmText }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
