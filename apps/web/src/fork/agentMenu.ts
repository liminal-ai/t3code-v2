import { filterAgentHiddenActions } from "@t3tools/client-runtime/fork/agent-menu-rules";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";

type Item = ContextMenuItem<ThreadActionMenuId>;

/**
 * Adds Promote to agent beside Pin. An agent gets Hide or Unhide agent, which keep it in Agents, and
 * Move to Inbox, which ends that, and loses what an agent cannot do. A text-only menu, such as the sidebar row's, gets no icons.
 */
export function withAgentMenuItems(
  items: ReadonlyArray<Item>,
  state: { readonly isAgent?: boolean; readonly isAgentHidden?: boolean },
): Item[] {
  const withIcons = items.some((item) => item.icon !== undefined);
  const agentItem = (
    id: "agent-pin" | "agent-unpin" | "agent-hide" | "agent-unhide",
    label: string,
    icon: string,
  ): Item => ({ id, label, ...(withIcons ? { icon } : {}) });
  const pinAt = items.findIndex((item) => item.id === "pin" || item.id === "unpin");
  if (!state.isAgent) {
    return pinAt < 0
      ? [...items]
      : items.toSpliced(pinAt + 1, 0, agentItem("agent-pin", "Promote to agent", "pin"));
  }
  const agentItems = [
    // Hiding is this client's own, so it stays available when the thread's machine is not.
    state.isAgentHidden
      ? agentItem("agent-unhide", "Unhide agent", "eye")
      : agentItem("agent-hide", "Hide agent", "eye-off"),
    ...(pinAt < 0 ? [] : [agentItem("agent-unpin", "Move to Inbox", "inbox")]),
  ];
  return filterAgentHiddenActions(items.toSpliced(Math.max(pinAt, 0), 0, ...agentItems), true);
}
