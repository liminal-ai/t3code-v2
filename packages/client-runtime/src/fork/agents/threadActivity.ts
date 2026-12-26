import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
} from "../../state/threadStatus.ts";

/** What a thread waits on the user for. */
export type ThreadAttention = "approval" | "input" | "action" | "request" | "failed" | "limited";

/** A thread's state as the Agents roster and the mode switch show it, most urgent first. */
export type ThreadActivity =
  | { readonly kind: "attention"; readonly reason: ThreadAttention }
  | { readonly kind: "working"; readonly preparing: boolean }
  | { readonly kind: "waiting" }
  | { readonly kind: "unread" }
  | { readonly kind: "offline" }
  | { readonly kind: "idle" };

/** Reads the row status the sidebar already derives, plus whether a finished turn is unseen. */
export function classifyThreadActivity(status: ThreadListStatus, unread: boolean): ThreadActivity {
  switch (status) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "failed":
    case "limited":
      return { kind: "attention", reason: status };
    case "preparing":
    case "working":
      return { kind: "working", preparing: status === "preparing" };
    case "waiting":
      return { kind: "waiting" };
    case "connecting":
    case "reconnecting":
    case "offline":
      return { kind: "offline" };
    case "ready":
      return unread ? { kind: "unread" } : { kind: "idle" };
  }
}

export function resolveThreadActivity(thread: ThreadListRowStatusInput): ThreadActivity {
  return classifyThreadActivity(resolveThreadListRowStatus(thread), hasUnseenCompletion(thread));
}

export interface ThreadActivitySummary {
  /** Threads that wait on the user, including a finished turn they have not seen. */
  readonly attention: number;
  /** Threads running or waiting on other work. */
  readonly working: number;
}

/** Counts what a list holds that the user may want to know about while looking elsewhere. */
export function summarizeThreadActivity<T extends ThreadListRowStatusInput>(
  threads: readonly T[],
  lastVisitedAtOf: (thread: T) => string | undefined,
): ThreadActivitySummary {
  let attention = 0;
  let working = 0;
  for (const thread of threads) {
    const activity = resolveThreadActivity({ ...thread, lastVisitedAt: lastVisitedAtOf(thread) });
    if (activity.kind === "attention" || activity.kind === "unread") attention += 1;
    else if (activity.kind === "working" || activity.kind === "waiting") working += 1;
  }
  return { attention, working };
}
