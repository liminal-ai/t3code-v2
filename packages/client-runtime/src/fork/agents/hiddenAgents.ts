import { hasUnseenCompletion, type ThreadListRowStatusInput } from "../../state/threadStatus.ts";
import { agentRosterKey, type AgentRosterThread } from "./agentRoster.ts";
import { resolveThreadActivity } from "./threadActivity.ts";

/** Adds or removes one agent from the keys the user hid. Each client keeps its own, as the order. */
export function setAgentHidden(
  hiddenKeys: readonly string[],
  key: string,
  hidden: boolean,
): string[] {
  const others = hiddenKeys.filter((candidate) => candidate !== key);
  return hidden ? [...others, key] : others;
}

/** The roster as the Agents view lists it. Every agent is in `listed` or `hidden`, never both. */
export interface AgentShelves<T> {
  /** Agents the user did not hide, and each hidden one while it needs them. */
  readonly listed: readonly T[];
  /** The agents under Hidden. */
  readonly hidden: readonly T[];
  /** The agents in `listed` that are hidden and list only while they need the user. */
  readonly surfacedKeys: ReadonlySet<string>;
  /** Agents under Hidden with a finished turn the user has not opened. */
  readonly hiddenUnread: number;
}

/**
 * Splits the ordered roster around what the user hid. A hidden agent lists in its own place while
 * its row says it needs the user, and goes back once that clears. A finished turn may ask something
 * in prose, which nothing here can tell, so it only counts as unread.
 */
export function splitAgentRoster<T extends AgentRosterThread & ThreadListRowStatusInput>(
  roster: readonly T[],
  input: {
    readonly hiddenKeys: readonly string[];
    readonly lastVisitedAtOf: (thread: T) => string | undefined;
  },
): AgentShelves<T> {
  const hiddenKeys = new Set(input.hiddenKeys);
  const listed: T[] = [];
  const hidden: T[] = [];
  const surfacedKeys = new Set<string>();
  let hiddenUnread = 0;
  for (const thread of roster) {
    const key = agentRosterKey(thread);
    if (!hiddenKeys.has(key)) {
      listed.push(thread);
      continue;
    }
    const seen = { ...thread, lastVisitedAt: input.lastVisitedAtOf(thread) };
    if (resolveThreadActivity(seen).kind === "attention") {
      listed.push(thread);
      surfacedKeys.add(key);
      continue;
    }
    hidden.push(thread);
    if (hasUnseenCompletion(seen)) hiddenUnread += 1;
  }
  return { listed, hidden, surfacedKeys, hiddenUnread };
}
