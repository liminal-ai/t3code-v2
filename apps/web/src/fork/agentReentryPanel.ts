import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

interface AgentReentryPanelState {
  readonly open: boolean;
  /** Closed by opening the thread, which takes the focus that the button gets otherwise. */
  readonly toThread: boolean;
  /** Kept while the panel closes, so it does not empty out as it fades, and dropped after that. */
  readonly target: { readonly threadRef: ScopedThreadRef; readonly button: HTMLElement } | null;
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
  const { open, target } = useAgentReentryPanel.getState();
  if (open && target?.button === button) return closeAgentReentryPanel();
  useAgentReentryPanel.setState({ open: true, toThread: false, target: { threadRef, button } });
}

export function useAgentReentryPanelOpen(threadKey: string): boolean {
  return useAgentReentryPanel(
    ({ open, target }) =>
      open && target !== null && scopedThreadKey(target.threadRef) === threadKey,
  );
}
