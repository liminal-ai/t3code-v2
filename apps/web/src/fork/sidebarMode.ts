import { forgetAgent } from "@t3tools/client-runtime/fork/agent-roster";
import { setAgentHidden } from "@t3tools/client-runtime/fork/hidden-agents";
import {
  DEFAULT_SIDEBAR_MODE,
  type SidebarMode,
  SidebarModeSchema,
} from "@t3tools/client-runtime/fork/sidebar-mode";
import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

export const SIDEBAR_MODE_STORAGE_KEY = "t3code:sidebar:mode";
export const AGENT_ORDER_STORAGE_KEY = "t3code:sidebar:agent-order";
export const HIDDEN_AGENTS_STORAGE_KEY = "t3code:sidebar:hidden-agents";
export const HIDDEN_AGENTS_EXPANDED_STORAGE_KEY = "t3code:sidebar:hidden-agents-expanded";

const AgentKeysSchema = Schema.Array(Schema.String);
const NO_AGENT_KEYS: readonly string[] = [];

/** The sidebar's view, shared by the list and the layout that sizes it. */
export function useSidebarMode() {
  return useLocalStorage(SIDEBAR_MODE_STORAGE_KEY, DEFAULT_SIDEBAR_MODE, SidebarModeSchema);
}

/** The view outside React, for commands such as the New thread shortcut. */
export function readSidebarMode(): SidebarMode {
  return readLocalStorageValue(SIDEBAR_MODE_STORAGE_KEY, DEFAULT_SIDEBAR_MODE, SidebarModeSchema);
}

/** The agents' manual order, by scoped thread key. */
export function useAgentOrder() {
  return useLocalStorage(AGENT_ORDER_STORAGE_KEY, NO_AGENT_KEYS, AgentKeysSchema);
}

export function forgetAgentOrder(key: string) {
  writeLocalStorageValue(
    AGENT_ORDER_STORAGE_KEY,
    (order) => forgetAgent(order, key),
    NO_AGENT_KEYS,
    AgentKeysSchema,
  );
}

/** The agents the user hid, by scoped thread key. */
export function useHiddenAgents() {
  return useLocalStorage(HIDDEN_AGENTS_STORAGE_KEY, NO_AGENT_KEYS, AgentKeysSchema)[0];
}

/** Whether the user hid an agent, read outside React when a menu opens. */
export function readAgentHidden(key: string): boolean {
  return readLocalStorageValue(HIDDEN_AGENTS_STORAGE_KEY, NO_AGENT_KEYS, AgentKeysSchema).includes(
    key,
  );
}

export function storeAgentHidden(key: string, hidden: boolean) {
  writeLocalStorageValue(
    HIDDEN_AGENTS_STORAGE_KEY,
    (keys) => setAgentHidden(keys, key, hidden),
    NO_AGENT_KEYS,
    AgentKeysSchema,
  );
}

export function useHiddenAgentsExpanded() {
  return useLocalStorage(HIDDEN_AGENTS_EXPANDED_STORAGE_KEY, false, Schema.Boolean);
}
