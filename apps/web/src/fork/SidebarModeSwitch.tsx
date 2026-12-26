/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import { SIDEBAR_MODES, type SidebarMode } from "@t3tools/client-runtime/fork/sidebar-mode";
import type { ThreadActivitySummary } from "@t3tools/client-runtime/fork/thread-activity";
import { BotIcon, InboxIcon, type LucideIcon } from "lucide-react";

import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { cn } from "../lib/utils";

const MODE_PRESENTATION: Record<
  SidebarMode,
  { readonly label: string; readonly Icon: LucideIcon }
> = {
  inbox: { label: "Inbox", Icon: InboxIcon },
  agents: { label: "Agents", Icon: BotIcon },
};

type ModeCue = "attention" | "working";

function resolveModeCue(summary: ThreadActivitySummary): ModeCue | null {
  return summary.attention > 0 ? "attention" : summary.working > 0 ? "working" : null;
}

function describeMode(label: string, summary: ThreadActivitySummary | null): string {
  if (summary === null) return label;
  const parts = [
    summary.attention > 0 ? `${summary.attention} need you` : null,
    summary.working > 0 ? `${summary.working} working` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? label : `${label} (${parts.join(", ")})`;
}

/**
 * Switches the sidebar between Inbox and Agents inside the search row. The segment not shown
 * carries a quiet dot when its threads need the user or are working.
 */
export function SidebarModeSwitch(props: {
  readonly mode: SidebarMode;
  readonly onModeChange: (mode: SidebarMode) => void;
  readonly activity: Readonly<Record<SidebarMode, ThreadActivitySummary>>;
}) {
  return (
    <div
      role="group"
      aria-label="Sidebar view"
      data-sidebar-mode-switch=""
      className="flex h-7 shrink-0 items-center gap-0.5 rounded-md bg-sidebar-foreground/6 p-0.5 not-pointer-fine:h-8"
    >
      {SIDEBAR_MODES.map((mode) => {
        const { label, Icon } = MODE_PRESENTATION[mode];
        const selected = mode === props.mode;
        const summary = selected ? null : props.activity[mode];
        const cue = summary === null ? null : resolveModeCue(summary);
        const name = describeMode(label, cue === null ? null : summary);
        return (
          <SharedTooltipTrigger
            key={mode}
            side="bottom"
            label={name}
            render={
              <button
                type="button"
                aria-pressed={selected}
                aria-label={name}
                data-sidebar-mode={mode}
                onClick={() => {
                  if (!selected) props.onModeChange(mode);
                }}
                className={cn(
                  "relative inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-sm outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset not-pointer-fine:h-7 not-pointer-fine:w-10",
                  selected
                    ? "bg-sidebar-row-active text-sidebar-foreground shadow-xs ring-1 ring-sidebar-border/70 ring-inset"
                    : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                )}
              />
            }
          >
            <Icon aria-hidden className="size-3.5" strokeWidth={selected ? 2.25 : 2} />
            {cue === null ? null : (
              <span
                aria-hidden
                data-mode-cue={cue}
                className={cn(
                  "pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full",
                  cue === "attention"
                    ? "bg-primary"
                    : "ring-1 ring-inset ring-sidebar-muted-foreground/80",
                )}
              />
            )}
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}
