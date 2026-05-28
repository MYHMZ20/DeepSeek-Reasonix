/**
 * useChatScroll — wires keyboard/wheel events to the chat scroll store.
 *
 * Must be called inside a component that is a descendant of ChatScrollProvider.
 * Routes pageUp/pageDown/mouseScrollUp/mouseScrollDown/home/end to the
 * appropriate scroll store actions when historyScrollMode is "app".
 */
import { useKeystroke } from "./keystroke-context.js";
import { useChatScrollActions } from "./state/chat-scroll-provider.js";
import type { ResolvedHistoryScrollMode } from "./history-scroll-mode.js";

export function useChatScroll(historyScrollMode: ResolvedHistoryScrollMode): void {
  const {
    scrollPageUp,
    scrollPageDown,
    scrollWheelUp,
    scrollWheelDown,
    jumpToBottom,
  } = useChatScrollActions();

  useKeystroke(
    (ev) => {
      if (historyScrollMode !== "app") return;

      if (ev.pageUp) {
        scrollPageUp();
        return;
      }
      if (ev.pageDown) {
        scrollPageDown();
        return;
      }
      if (ev.mouseScrollUp) {
        scrollWheelUp();
        return;
      }
      if (ev.mouseScrollDown) {
        scrollWheelDown();
        return;
      }
      if (ev.end) {
        jumpToBottom();
        return;
      }
    },
    true,
  );
}
