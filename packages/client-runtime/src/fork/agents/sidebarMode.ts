import * as Schema from "effect/Schema";

import { isAgentThread } from "./threadAgents.ts";

/**
 * The sidebar's views. Inbox follows activity; Agents lists the threads promoted to agents, by
 * identity. Another view, such as channels, is one more entry here.
 */
export const SIDEBAR_MODES = ["inbox", "agents"] as const;

export type SidebarMode = (typeof SIDEBAR_MODES)[number];

export const DEFAULT_SIDEBAR_MODE: SidebarMode = "inbox";

/** Decodes a stored mode. A value no mode matches fails, so the caller falls back to Inbox. */
export const SidebarModeSchema = Schema.Literals(SIDEBAR_MODES);

/** The view that lists a thread: an agent lists in Agents, every other thread in Inbox. */
export function sidebarModeOfThread(thread: Parameters<typeof isAgentThread>[0]): SidebarMode {
  return isAgentThread(thread) ? "agents" : "inbox";
}
