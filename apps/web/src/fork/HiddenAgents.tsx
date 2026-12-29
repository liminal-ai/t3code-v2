import { EyeOffIcon } from "lucide-react";

import { cn } from "../lib/utils";

/** What a screen reader hears after the status of a hidden agent's row in the main roster. */
export const SURFACED_AGENT_LABEL = "hidden agent";

/**
 * Marks a hidden agent's row while the main roster shows it, and names what it needs. The row's
 * accessible name says both, so the mark is hidden from it.
 */
export function SurfacedAgentMark(props: {
  readonly status: { readonly label: string; readonly className: string } | null;
}) {
  return (
    <span
      aria-hidden
      data-testid="surfaced-agent-mark"
      className="inline-flex items-center gap-1 pe-1 text-2xs"
    >
      <EyeOffIcon className="size-3 text-sidebar-muted-foreground" />
      {props.status ? (
        <span
          className={cn(
            // The hovered row's card names the reason, and its button needs the room.
            "font-medium group-any-hover/sidebar-row:hidden group-focus-visible/sidebar-row:hidden",
            props.status.className,
          )}
        >
          {props.status.label}
        </span>
      ) : null}
    </span>
  );
}

/** Finished turns under Hidden that the user has not opened. One may ask something in prose. */
export function HiddenAgentsUnread(props: { readonly count: number }) {
  if (props.count === 0) return null;
  return (
    <span
      data-testid="hidden-agents-unread"
      className="inline-flex shrink-0 items-center gap-1.5 font-normal tabular-nums"
    >
      <span aria-hidden className="size-1.5 rounded-full bg-primary" />
      {props.count} unread
    </span>
  );
}
