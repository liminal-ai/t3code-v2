/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";

type Item = ContextMenuItem<ThreadActionMenuId>;

const HIDDEN_ON_AGENTS = new Set<ThreadActionMenuId>([
  "pin",
  "unpin",
  "settle",
  "unsettle",
  "snooze",
  "unsnooze",
  "auto-settle",
  "groups",
  "group",
  "ungroup",
]);

const hiddenOnAgents = (id: ThreadActionMenuId) =>
  HIDDEN_ON_AGENTS.has(id) || id.startsWith("group:");

/**
 * Adds Pin as agent beside Pin, and on an agent swaps Pin for Unpin agent and drops what an agent
 * cannot do. Agents stay out of thread groups. A text-only menu, such as the sidebar row's, gets
 * the agent item with no icon.
 */
export function withAgentMenuItems(items: ReadonlyArray<Item>, isAgent: boolean): Item[] {
  return items.flatMap((item): Item[] => {
    if (item.id !== "pin" && item.id !== "unpin") {
      return isAgent && hiddenOnAgents(item.id) ? [] : [item];
    }
    const icon = (name: string) => (item.icon === undefined ? {} : { icon: name });
    return isAgent
      ? [{ id: "agent-unpin", label: "Unpin agent", ...icon("pin-off") }]
      : [item, { id: "agent-pin", label: "Pin as agent", ...icon("pin") }];
  });
}
