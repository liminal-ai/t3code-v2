import {
  classifyThreadActivity,
  type ThreadAttention,
} from "@t3tools/client-runtime/fork/thread-activity";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { CircleDotDashedIcon, LoaderCircleIcon, UnplugIcon } from "lucide-react";
import type { ComponentType } from "react";

import {
  CircleAlertFilledIcon,
  CircleHelpFilledIcon,
  ShieldAlertFilledIcon,
  UserAlertFilledIcon,
  UserFilledIcon,
} from "../components/Icons";
import { cn } from "../lib/utils";
import { observeVisibleAnimation } from "../lib/visibleAnimation";

/** The thread row's own status colors, so an agent reads the same as it does in Inbox. */
const ATTENTION_GLYPHS: Record<
  ThreadAttention,
  { readonly Icon: ComponentType<{ className?: string }>; readonly className: string }
> = {
  approval: { Icon: ShieldAlertFilledIcon, className: "text-warning-foreground" },
  input: { Icon: CircleHelpFilledIcon, className: "text-indigo-600 dark:text-indigo-300" },
  action: { Icon: UserAlertFilledIcon, className: "text-indigo-600 dark:text-indigo-300" },
  request: { Icon: UserFilledIcon, className: "text-guest-foreground" },
  failed: { Icon: CircleAlertFilledIcon, className: "text-error-foreground" },
  limited: { Icon: CircleAlertFilledIcon, className: "text-warning-foreground" },
};

/**
 * An agent row's status in a fixed 16px slot, so a run starting or ending never moves the title.
 * The row's accessible name already carries the status, so the glyph is hidden from it.
 */
export function AgentStatusGlyph(props: {
  readonly status: ThreadListStatus;
  readonly unread: boolean;
}) {
  const activity = classifyThreadActivity(props.status, props.unread);
  return (
    <span
      aria-hidden
      data-agent-activity={activity.kind}
      className="inline-flex size-4 shrink-0 items-center justify-center"
    >
      {activity.kind === "working" ? (
        <LoaderCircleIcon
          ref={observeVisibleAnimation}
          strokeWidth={2.5}
          className={cn(
            "size-3 motion-safe:visible-animate-spin",
            activity.preparing ? "text-muted-foreground" : "text-info-foreground",
          )}
        />
      ) : activity.kind === "waiting" ? (
        <CircleDotDashedIcon strokeWidth={2.25} className="size-3 text-muted-foreground" />
      ) : activity.kind === "attention" ? (
        (() => {
          const { Icon, className } = ATTENTION_GLYPHS[activity.reason];
          return <Icon className={cn("size-3.5", className)} />;
        })()
      ) : activity.kind === "unread" ? (
        <span className="size-1.5 rounded-full bg-primary" />
      ) : activity.kind === "offline" ? (
        <UnplugIcon className="size-3 text-muted-foreground/70" />
      ) : null}
    </span>
  );
}
