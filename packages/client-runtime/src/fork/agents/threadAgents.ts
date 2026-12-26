import type { EnvironmentThreadShell } from "../../state/models.ts";

export const AGENT_THREAD_TAG = "agent";

type AgentThreadCandidate = Pick<EnvironmentThreadShell, "pinnedAt"> & {
  readonly source: { readonly tags?: ReadonlyArray<string> | undefined };
};

export function isAgentThread(thread: AgentThreadCandidate): boolean {
  return thread.pinnedAt != null && (thread.source.tags?.includes(AGENT_THREAD_TAG) ?? false);
}

interface InboxPartition<T> {
  readonly pinnedThreads: readonly T[];
  readonly snoozedThreads: readonly T[];
  readonly settledThreads: readonly T[];
}

/**
 * Takes agent threads out of the Inbox sections they could land in. An agent is pinned, so it is
 * never Active or Working; settling or snoozing it from a client without the fork leaves the pin.
 */
export function excludeAgentThreads<T extends AgentThreadCandidate, P extends InboxPartition<T>>(
  partition: P & InboxPartition<T>,
): P {
  const others = (threads: readonly T[]) =>
    threads.some(isAgentThread) ? threads.filter((thread) => !isAgentThread(thread)) : threads;
  return {
    ...partition,
    pinnedThreads: others(partition.pinnedThreads),
    snoozedThreads: others(partition.snoozedThreads),
    settledThreads: others(partition.settledThreads),
  };
}
