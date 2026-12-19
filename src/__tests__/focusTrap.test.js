import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { getFocusableElements, trapTabKey } from '../utils/focusTrap.js';

let container;

const makeEvent = (overrides = {}) => ({
  key: 'Tab',
  shiftKey: false,
  defaultPrevented: false,
  preventDefault() { this.defaultPrevented = true; },
  ...overrides,
});

beforeEach(() => {
  container = document.createElement('div');
  container.innerHTML = `
    <button id="first">first</button>
    <button id="middle" disabled>disabled</button>
    <a id="link" href="#x">link</a>
    <input id="hidden-input" type="hidden" />
    <button id="hidden-btn" hidden>hidden</button>
    <button id="aria-hidden-btn" aria-hidden="true">aria</button>
    <div id="focusable" tabindex="0">focusable</div>
    <button id="last">last</button>
  `;
  document.body.appendChild(container);
});

afterEach(() => {
  container.remove();
  document.body.innerHTML = '';
});

describe('focusTrap 工具', () => {
  it('getFocusableElements 过滤 disabled / hidden / type=hidden / aria-hidden / tabindex=-1', () => {
    const ids = getFocusableElements(container).map((el) => el.id);
    expect(ids).toEqual(['first', 'link', 'focusable', 'last']);
  });

  it('Tab 在最后一个元素上回到第一个', () => {
    const last = container.querySelector('#last');
    last.focus();
    const event = makeEvent();
    expect(trapTabKey(event, container)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement.id).toBe('first');
  });

  it('Shift+Tab 在第一个元素上跳到最后一个', () => {
    const first = container.querySelector('#first');
    first.focus();
    const event = makeEvent({ shiftKey: true });
    expect(trapTabKey(event, container)).toBe(true);
    expect(document.activeElement.id).toBe('last');
  });

  it('焦点在容器外时 Tab 拉回容器内', () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    const event = makeEvent();
    expect(trapTabKey(event, container)).toBe(true);
    expect(document.activeElement.id).toBe('first');
    outside.remove();
  });

  it('容器内非边界元素不拦截 Tab，非 Tab 键不处理', () => {
    const middle = container.querySelector('#link');
    middle.focus();
    expect(trapTabKey(makeEvent(), container)).toBe(false);

    const event = makeEvent({ key: 'Enter' });
    expect(trapTabKey(event, container)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it('无可用焦点元素时阻止默认并聚焦容器', () => {
    const empty = document.createElement('div');
    empty.tabIndex = -1;
    document.body.appendChild(empty);
    const event = makeEvent();
    expect(trapTabKey(event, empty)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(empty);
    empty.remove();
  });
});
