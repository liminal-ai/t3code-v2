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

const FOLLOWS_PROJECT_SCOPE: Record<SidebarMode, boolean> = { inbox: true, agents: false };

/**
 * Whether the view honors the Inbox project scope. Agents lists every project, so its search and
 * New thread ignore a scope it does not show; the scope stays stored for Inbox.
 */
export function sidebarModeFollowsProjectScope(mode: SidebarMode): boolean {
  return FOLLOWS_PROJECT_SCOPE[mode];
}

/** The view that lists a thread: an agent lists in Agents, every other thread in Inbox. */
export function sidebarModeOfThread(thread: Parameters<typeof isAgentThread>[0]): SidebarMode {
  return isAgentThread(thread) ? "agents" : "inbox";
}
