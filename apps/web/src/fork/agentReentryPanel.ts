import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { AgentCatchUp } from "@t3tools/contracts/fork/agentCatchUp";
import { create } from "zustand";

interface AgentReentryPanelState {
  readonly open: boolean;
  /** Closed by opening the thread, which takes the focus that the button gets otherwise. */
  readonly toThread: boolean;
  /** Kept while the panel closes, so it does not empty out as it fades, and dropped after that. */
  readonly target: {
    readonly threadRef: ScopedThreadRef;
    readonly button: HTMLElement;
    /** The catch-up the hover card showed as the panel opened, so the panel starts on its words. */
    readonly catchUp: AgentCatchUp | null;
    /** Tells one opening from the next, which can come before the last one has faded. */
    readonly opening: number;
  } | null;
}

/**
 * The one agent whose details are open. The roster mounts a single panel for every row, outside
 * them: a panel inside a row would send its clicks and drags to that row.
 */
export const useAgentReentryPanel = create<AgentReentryPanelState>()(() => ({
  open: false,
  toThread: false,
  target: null,
}));

let openings = 0;
let onCard: { readonly threadKey: string; readonly catchUp: AgentCatchUp } | null = null;

/** Records what the open hover card shows, until the returned function runs. */
export function recordCatchUpOnCard(threadKey: string, catchUp: AgentCatchUp) {
  const shown = { threadKey, catchUp };
  onCard = shown;
  return () => {
    if (onCard === shown) onCard = null;
  };
}

/** Settles a comment under way when something would close the panel. True keeps the panel open. */
type SettleComment = (reason: string) => boolean;
let settleComment: SettleComment | null = null;

export function holdAgentReentryPanel(settle: SettleComment) {
  settleComment = settle;
  return () => {
    if (settleComment === settle) settleComment = null;
  };
}

export const agentReentryPanelStays = (reason: string) => settleComment?.(reason) === true;

export function closeAgentReentryPanel(options?: { readonly toThread: true }) {
  useAgentReentryPanel.setState({ open: false, toThread: options?.toThread === true });
}

/** Lets go of the button once the panel has faded, unless another agent's button opened it since. */
export function clearClosedAgentReentryPanel() {
  if (!useAgentReentryPanel.getState().open) useAgentReentryPanel.setState({ target: null });
}

/**
 * Ref callback for the button. A panel goes with its button, since the button's row anchors it:
 * the user left the Agents view, or the thread stopped being an agent.
 */
export function anchorAgentReentryPanel(button: HTMLElement | null) {
  return () => {
    if (useAgentReentryPanel.getState().target?.button !== button) return;
    useAgentReentryPanel.setState({ open: false, target: null });
  };
}

export function toggleAgentReentryPanel(threadRef: ScopedThreadRef, button: HTMLElement) {
  if (agentReentryPanelStays("trigger-press")) return;
  const { open, target } = useAgentReentryPanel.getState();
  if (open && target?.button === button) return closeAgentReentryPanel();
  const catchUp = onCard?.threadKey === scopedThreadKey(threadRef) ? onCard.catchUp : null;
  openings += 1;
  useAgentReentryPanel.setState({
    open: true,
    toThread: false,
    target: { threadRef, button, catchUp, opening: openings },
  });
}

export function useAgentReentryPanelOpen(threadKey: string): boolean {
  return useAgentReentryPanel(
    ({ open, target }) =>
      open && target !== null && scopedThreadKey(target.threadRef) === threadKey,
  );
}
