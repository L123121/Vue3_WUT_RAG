import { nextTick, watch } from 'vue';
import { trapTabKey } from '../utils/focusTrap.js';

/**
 * 模态框焦点管理：打开时聚焦对话框容器、关闭时归还焦点、Tab 焦点陷阱 + Esc 关闭。
 *
 * @param {import('vue').Ref<boolean>|Function} isOpen - 开关（ref 或 getter）
 * @param {import('vue').Ref<HTMLElement|null>} dialogRef - 对话框容器（需 tabindex="-1"）
 * @param {{ onClose?: Function }} [options]
 * @returns {{ handleKeydown: (event: KeyboardEvent) => void }}
 */
export function useDialogFocus(isOpen, dialogRef, { onClose } = {}) {
  let previouslyFocused = null;

  watch(isOpen, async (open) => {
    if (open) {
      previouslyFocused = typeof document !== 'undefined' ? document.activeElement : null;
      await nextTick();
      dialogRef.value?.focus();
    } else if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
      previouslyFocused.focus();
      previouslyFocused = null;
    }
  }, { immediate: true });

  const handleKeydown = (event) => {
    if (event.key === 'Escape' || event.key === 'Esc') {
      event.preventDefault();
      if (typeof onClose === 'function') onClose();
      return;
    }
    trapTabKey(event, dialogRef.value);
  };

  return { handleKeydown };
}
