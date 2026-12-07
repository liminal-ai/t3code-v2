import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";

export const AGENT_THREAD_TAG = "agent";

type AgentThreadCandidate = Pick<EnvironmentThreadShell, "pinnedAt"> & {
  readonly source: { readonly tags?: ReadonlyArray<string> | undefined };
};

export function isAgentThread(thread: AgentThreadCandidate): boolean {
  return thread.pinnedAt != null && (thread.source.tags?.includes(AGENT_THREAD_TAG) ?? false);
}

type AgentSortable = Pick<
  EnvironmentThreadShell,
  "id" | "latestUserMessageAt" | "latestRun" | "updatedAt"
>;

function activityMs(thread: AgentSortable): number {
  const timestamp = resolveThreadActivityTimestamp(thread);
  return timestamp === null ? 0 : Date.parse(timestamp);
}

function sortAgentThreads<T extends AgentSortable>(threads: readonly T[]): T[] {
  return threads
    .map((thread) => ({ thread, ms: activityMs(thread) }))
    .sort(
      (left, right) =>
        right.ms - left.ms ||
        (left.thread.id < right.thread.id ? -1 : left.thread.id > right.thread.id ? 1 : 0),
    )
    .map(({ thread }) => thread);
}

export function splitAgentThreads<T extends AgentThreadCandidate & AgentSortable>(
  threads: readonly T[],
): { readonly agents: readonly T[]; readonly others: readonly T[] } {
  if (!threads.some(isAgentThread)) return { agents: [], others: threads };
  const agents: T[] = [];
  const others: T[] = [];
  for (const thread of threads) (isAgentThread(thread) ? agents : others).push(thread);
  return { agents: sortAgentThreads(agents), others };
}

interface AgentPartition<T> {
  readonly visibleThreads: readonly T[];
  readonly pinnedThreads: readonly T[];
  readonly snoozedThreads: readonly T[];
  readonly settledThreads: readonly T[];
}

export function separateAgentThreads<
  T extends AgentThreadCandidate & AgentSortable,
  P extends AgentPartition<T>,
>(partition: P & AgentPartition<T>): P & { readonly agentThreads: readonly T[] } {
  const { agents } = splitAgentThreads(partition.visibleThreads);
  if (agents.length === 0) return { ...partition, agentThreads: agents };
  const others = (threads: readonly T[]) => threads.filter((thread) => !isAgentThread(thread));
  return {
    ...partition,
    agentThreads: agents,
    pinnedThreads: others(partition.pinnedThreads),
    snoozedThreads: others(partition.snoozedThreads),
    settledThreads: others(partition.settledThreads),
  };
}

export const AGENTS_SHELF_EXPANDED_KEY = "t3code:sidebar:agents-expanded";
