/**
 * 模态框键盘焦点陷阱（Tab 循环）。
 *
 * 浏览器原生 <dialog> 会自带焦点陷阱，但项目里的弹窗都是普通 div + Teleport，
 * 只做了"打开时聚焦、关闭时归还"，键盘用户按 Tab 仍会跑到背景页面。
 * 这里提供两个零依赖工具，供弹窗在 keydown 里调用：
 *   - getFocusableElements(container)：列出容器内可聚焦元素
 *   - trapTabKey(event, container)：Tab / Shift+Tab 在首尾循环；焦点在容器外时拉回
 */

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** 列出容器内可聚焦元素（排除 hidden / aria-hidden 及其子树，以及 CSS 隐藏元素） */
export function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR))
    .filter((el) => {
      if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
      if (typeof el.closest === 'function' && el.closest('[hidden]')) return false;
      // 浏览器里 class="hidden"(display:none) 的元素无法聚焦，纳入陷阱会让 Tab 卡住；
      // jsdom 未加载 Tailwind 样式时 computed display 为空，不影响单测
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const style = window.getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      }
      return true;
    });
}

/**
 * 处理 Tab 键循环。返回 true 表示已接管（调用了 preventDefault）。
 * 非 Tab 键不处理，交给调用方。
 */
export function trapTabKey(event, container) {
  if (!event || event.key !== 'Tab' || !container) return false;
  const focusable = getFocusableElements(container);
  if (focusable.length === 0) {
    event.preventDefault();
    container.focus?.();
    return true;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const inside = active && typeof container.contains === 'function' && container.contains(active);

  if (event.shiftKey) {
    if (active === first || !inside) {
      event.preventDefault();
      last.focus();
      return true;
    }
  } else if (active === last || !inside) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}
