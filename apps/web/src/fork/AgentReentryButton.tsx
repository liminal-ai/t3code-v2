/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { HistoryIcon } from "lucide-react";
import type { SyntheticEvent } from "react";

import { cn } from "../lib/utils";
import {
  anchorAgentReentryPanel,
  closeAgentReentryPanel,
  toggleAgentReentryPanel,
} from "./agentReentryPanel";

// The row opens its thread on a click, starts a drag on a press, and shows its card on focus.
const keepFromRow = (event: SyntheticEvent) => event.stopPropagation();

/**
 * Opens an agent's recent messages and updates beside its row. A mouse sees it on the hovered or
 * focused row, where it takes room from the title only then. Touch always sees it.
 */
export function AgentReentryButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly expanded: boolean;
}) {
  return (
    <button
      ref={anchorAgentReentryPanel}
      type="button"
      data-agent-reentry=""
      aria-label={`Inspect re-entry for ${props.title}`}
      aria-haspopup="dialog"
      aria-expanded={props.expanded}
      onClick={(event) => {
        event.stopPropagation();
        toggleAgentReentryPanel(props.threadRef, event.currentTarget);
      }}
      onKeyDown={(event) => {
        // Until the panel takes the focus, the row's fading card would use up its Escape.
        if (event.key !== "Escape" || !props.expanded) return;
        event.stopPropagation();
        closeAgentReentryPanel();
      }}
      onDoubleClick={keepFromRow}
      onPointerDown={keepFromRow}
      onFocus={keepFromRow}
      className={cn(
        "pointer-events-none absolute right-full inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        "group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:static group-any-hover/sidebar-row:opacity-100",
        "group-focus-visible/sidebar-row:pointer-events-auto group-focus-visible/sidebar-row:static group-focus-visible/sidebar-row:opacity-100",
        "focus-visible:pointer-events-auto focus-visible:static focus-visible:opacity-100",
        "aria-expanded:pointer-events-auto aria-expanded:static aria-expanded:text-foreground aria-expanded:opacity-100",
        "not-pointer-fine:pointer-events-auto not-pointer-fine:static not-pointer-fine:-my-1.5 not-pointer-fine:h-9 not-pointer-fine:w-10 not-pointer-fine:opacity-100",
      )}
    >
      <HistoryIcon aria-hidden className="size-3.5" />
    </button>
  );
}
