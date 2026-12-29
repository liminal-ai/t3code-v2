import {
  agentRosterKey,
  moveAgent,
  selectAgentRoster,
  stepAgent,
} from "@t3tools/client-runtime/fork/agent-roster";
import { splitAgentRoster } from "@t3tools/client-runtime/fork/hidden-agents";
import type { SidebarMode } from "@t3tools/client-runtime/fork/sidebar-mode";
import {
  summarizeThreadActivity,
  type ThreadActivitySummary,
} from "@t3tools/client-runtime/fork/thread-activity";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { type KeyboardEvent as ReactKeyboardEvent, useState } from "react";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { useUiStateStore } from "../uiStateStore";
import {
  useAgentOrder,
  useHiddenAgents,
  useHiddenAgentsExpanded,
  useSidebarMode,
} from "./sidebarMode";

const NO_ACTIVITY: ThreadActivitySummary = { attention: 0, working: 0 };

/**
 * The sidebar's view and the Agents roster: every agent across projects in the user's order, split
 * between the main list and Hidden, with the moves that reorder it and what to announce after one.
 */
export function useSidebarAgents(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly routeThreadKey: string | null;
}) {
  const [mode, setMode] = useSidebarMode();
  const [savedOrder, setSavedOrder] = useAgentOrder();
  const hiddenKeys = useHiddenAgents();
  const [hiddenExpanded, setHiddenExpanded] = useHiddenAgentsExpanded();
  const roster = selectAgentRoster(input.threads, {
    savedOrder,
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const rosterKeys = roster.map(agentRosterKey);
  const lastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const [announcement, setAnnouncement] = useState("");
  const lastVisitedAtOf = (thread: EnvironmentThreadShell) =>
    resolveThreadLastVisitedAt(thread.lastVisitedAt, lastVisitedAtById[agentRosterKey(thread)]);

  const { listed, hidden, surfacedKeys, hiddenUnread } = splitAgentRoster(roster, {
    hiddenKeys,
    lastVisitedAtOf,
  });
  // As in the other shelves, a closed Hidden still lists the open thread.
  const shownHidden = hiddenExpanded
    ? hidden
    : hidden.filter((thread) => agentRosterKey(thread) === input.routeThreadKey);
  const listedKeys = listed.map(agentRosterKey);
  /** The rows an agent moves among: the main list's, or those on screen under Hidden. */
  const listKeysOf = (key: string) =>
    listedKeys.includes(key) ? listedKeys : shownHidden.map(agentRosterKey);

  const save = (order: string[] | null, key: string) => {
    if (order === null) return false;
    setSavedOrder(order);
    const peers = new Set(listKeysOf(key));
    const placed = order.filter((candidate) => peers.has(candidate));
    const title = roster[rosterKeys.indexOf(key)]?.title.trim() || "Agent";
    setAnnouncement(`${title} moved to ${placed.indexOf(key) + 1} of ${placed.length}`);
    return true;
  };
  const moveTo = (activeKey: string, overKey: string) =>
    save(
      moveAgent({ rosterKeys, listKeys: listKeysOf(activeKey), savedOrder, activeKey, overKey }),
      activeKey,
    );

  // Alt+Up and Alt+Down move the focused agent. The tree's own arrow keys skip modified presses.
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : null;
    const row =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>("[data-sidebar-row]")
        : null;
    const key = row?.dataset.sidebarRow;
    if (step === null || key === undefined || !rosterKeys.includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!save(stepAgent({ rosterKeys, listKeys: listKeysOf(key), savedOrder, key, step }), key))
      return;
    // Reordering can move the focused row's node, which drops its focus.
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(key)}"]`)?.focus(),
    );
  };

  /** What the view not shown holds, for the quiet cue on its segment. Hidden agents add nothing. */
  const activityByMode = (inboxThreads: readonly EnvironmentThreadShell[]) =>
    ({
      inbox:
        mode === "inbox" ? NO_ACTIVITY : summarizeThreadActivity(inboxThreads, lastVisitedAtOf),
      agents: mode === "agents" ? NO_ACTIVITY : summarizeThreadActivity(listed, lastVisitedAtOf),
    }) satisfies Record<SidebarMode, ThreadActivitySummary>;

  return {
    mode,
    setMode,
    roster,
    rosterKeys,
    listed,
    shownHidden,
    surfacedKeys,
    hiddenCount: hidden.length,
    hiddenUnread,
    hiddenExpanded,
    toggleHidden: () => setHiddenExpanded((expanded) => !expanded),
    isHidden: (key: string) => hiddenKeys.includes(key),
    listKeysOf,
    moveTo,
    handleKeyDown,
    announcement,
    activityByMode,
  };
}
