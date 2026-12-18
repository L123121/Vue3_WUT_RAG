import { nextTick, ref } from 'vue';

export function useChatScroll(favoritesStore) {
  const messageListRef = ref(null);
  const chatBoxRef = ref(null);

  const focusChatInput = () => chatBoxRef.value?.focus();

  const scrollToBottom = async () => {
    await nextTick();
    messageListRef.value?.scrollToBottom();
  };

  const scrollToFavoritedMessage = async (messageId) => {
    if (!messageId) return;
    await nextTick();
    const list = messageListRef.value;
    // 长会话窗口化后目标消息可能尚未渲染：先让列表展开到该条再滚动
    if (typeof list?.scrollToMessage === 'function') {
      const found = await list.scrollToMessage(messageId);
      if (found) {
        favoritesStore.consumeScrollRequest();
        return;
      }
    }
    const scroll = () => document.getElementById(`msg-${messageId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (document.getElementById(`msg-${messageId}`)) scroll();
    else setTimeout(scroll, 400);
    favoritesStore.consumeScrollRequest();
  };

  return { messageListRef, chatBoxRef, focusChatInput, scrollToBottom, scrollToFavoritedMessage };
}
