import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import type { EnvironmentThreadShell } from "../../state/models.ts";
import {
  filterVisibleThreadListThreads,
  type VisibleThreadListThread,
} from "../../state/threadList.ts";
import { isAgentThread } from "./threadAgents.ts";

export type AgentRosterThread = VisibleThreadListThread &
  Pick<EnvironmentThreadShell, "pinnedAt" | "createdAt"> & {
    readonly source: { readonly tags?: ReadonlyArray<string> | undefined };
  };

export function agentRosterKey(thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Agents the user has not placed: oldest pin, then oldest thread, then key. Never activity. */
function compareUnplacedAgents(
  left: { readonly thread: AgentRosterThread; readonly key: string },
  right: { readonly thread: AgentRosterThread; readonly key: string },
): number {
  return (
    compareStrings(left.thread.pinnedAt ?? "", right.thread.pinnedAt ?? "") ||
    compareStrings(left.thread.createdAt, right.thread.createdAt) ||
    compareStrings(left.key, right.key)
  );
}

/** Agents in the saved order, then the ones it does not name yet. */
export function orderAgentThreads<T extends AgentRosterThread>(
  agents: readonly T[],
  savedOrder: readonly string[],
): T[] {
  const placeOf = new Map<string, number>();
  savedOrder.forEach((key, index) => {
    if (!placeOf.has(key)) placeOf.set(key, index);
  });
  return agents
    .map((thread) => {
      const key = agentRosterKey(thread);
      return { thread, key, place: placeOf.get(key) };
    })
    .sort((left, right) =>
      left.place !== undefined && right.place !== undefined
        ? left.place - right.place
        : left.place !== undefined
          ? -1
          : right.place !== undefined
            ? 1
            : compareUnplacedAgents(left, right),
    )
    .map(({ thread }) => thread);
}

/**
 * Every listed agent across projects, in the user's order. Project scope never hides one; an
 * archived thread or one shown under its parent never lists.
 */
export function selectAgentRoster<T extends AgentRosterThread>(
  threads: readonly T[],
  input: {
    readonly savedOrder: readonly string[];
    readonly delegatedUnderParent?: ReadonlySet<string> | undefined;
  },
): T[] {
  const agents = threads.some(isAgentThread)
    ? filterVisibleThreadListThreads(threads, {
        delegatedUnderParent: input.delegatedUnderParent,
      }).filter(isAgentThread)
    : [];
  return agents.length === 0 ? agents : orderAgentThreads(agents, input.savedOrder);
}

/**
 * The order to save after the roster changed order. Saved agents the roster does not list, such as
 * those on a machine still connecting, stay right after the agent they followed.
 */
function mergeAgentOrder(rosterOrder: readonly string[], savedOrder: readonly string[]): string[] {
  const listed = new Set(rosterOrder);
  const unlistedAfter = new Map<string | null, string[]>();
  let anchor: string | null = null;
  for (const key of savedOrder) {
    if (listed.has(key)) {
      anchor = key;
      continue;
    }
    const followers = unlistedAfter.get(anchor);
    if (followers) followers.push(key);
    else unlistedAfter.set(anchor, [key]);
  }
  return [
    ...(unlistedAfter.get(null) ?? []),
    ...rosterOrder.flatMap((key) => [key, ...(unlistedAfter.get(key) ?? [])]),
  ];
}

interface AgentMove {
  /** Every agent in order, hidden ones too, so a move keeps the places of those not on screen. */
  readonly rosterKeys: readonly string[];
  /** The rows the moved agent lists with. It never moves past them into another section. */
  readonly listKeys: readonly string[];
  readonly savedOrder: readonly string[];
}

/** Moves `activeKey` into `overKey`'s place. Null when nothing moves. */
export function moveAgent(
  input: AgentMove & { readonly activeKey: string; readonly overKey: string },
): string[] | null {
  if (!input.listKeys.includes(input.activeKey) || !input.listKeys.includes(input.overKey)) {
    return null;
  }
  const from = input.rosterKeys.indexOf(input.activeKey);
  const to = input.rosterKeys.indexOf(input.overKey);
  if (from < 0 || to < 0 || from === to) return null;
  const moved = input.rosterKeys.filter((key) => key !== input.activeKey);
  moved.splice(to, 0, input.activeKey);
  return mergeAgentOrder(moved, input.savedOrder);
}

/** Moves an agent one place up or down among the rows it lists with. Null at either end. */
export function stepAgent(
  input: AgentMove & { readonly key: string; readonly step: -1 | 1 },
): string[] | null {
  const index = input.listKeys.indexOf(input.key);
  const overKey = index < 0 ? undefined : input.listKeys[index + input.step];
  return overKey === undefined ? null : moveAgent({ ...input, activeKey: input.key, overKey });
}

/** Drops a demoted agent, so promoting it again places it last, as a new agent. */
export function forgetAgent(savedOrder: readonly string[], key: string): string[] {
  return savedOrder.filter((candidate) => candidate !== key);
}
