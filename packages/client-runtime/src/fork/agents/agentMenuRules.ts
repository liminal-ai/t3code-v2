/**
 * Thread actions an agent row never offers. An agent stays pinned and active, so it has no pin,
 * settle, snooze or auto-settle path, and it stays out of thread groups.
 */
const AGENT_HIDDEN_THREAD_ACTION_IDS: ReadonlySet<string> = new Set([
  "pin",
  "unpin",
  "settle",
  "unsettle",
  "snooze",
  "unsnooze",
  "auto-settle",
  "groups",
  "group",
  "ungroup",
]);

/** `group:<id>` joins one group. */
const AGENT_HIDDEN_THREAD_ACTION_PREFIX = "group:";

function isAgentHiddenThreadActionId(id: string): boolean {
  return AGENT_HIDDEN_THREAD_ACTION_IDS.has(id) || id.startsWith(AGENT_HIDDEN_THREAD_ACTION_PREFIX);
}

/** Drops the actions an agent cannot take. A thread that is not an agent keeps every action. */
export function filterAgentHiddenActions<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  isAgent: boolean,
): T[] {
  return isAgent ? items.filter((item) => !isAgentHiddenThreadActionId(item.id)) : [...items];
}
