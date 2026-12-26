import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { AtomCommandResult } from "../../state/runtime.ts";
import { AGENT_THREAD_TAG } from "./threadAgents.ts";

type StepResult = AtomCommandResult<unknown, unknown>;

/** The thread commands an agent pin runs, as each client dispatches them. */
export interface AgentPinCommands {
  readonly pinThread: (target: ScopedThreadRef) => Promise<StepResult>;
  readonly unpinThread: (target: ScopedThreadRef) => Promise<StepResult>;
  readonly setTag: (target: ScopedThreadRef, tag: string, tagged: boolean) => Promise<StepResult>;
}

/**
 * Runs the second step only once the first succeeds, and returns the result that ended the run. A
 * failed second step leaves the first in place, so the thread stays pinned where the user sees it.
 */
async function runInOrder(
  first: () => Promise<StepResult>,
  second: () => Promise<StepResult>,
): Promise<StepResult> {
  const result = await first();
  return result._tag === "Success" ? second() : result;
}

/** Pins the thread, then tags it as an agent. */
export function pinThreadAsAgent(
  target: ScopedThreadRef,
  commands: AgentPinCommands,
): Promise<StepResult> {
  return runInOrder(
    () => commands.pinThread(target),
    () => commands.setTag(target, AGENT_THREAD_TAG, true),
  );
}

/** Clears the agent tag, then unpins the thread. */
export function unpinAgentThread(
  target: ScopedThreadRef,
  commands: AgentPinCommands,
): Promise<StepResult> {
  return runInOrder(
    () => commands.setTag(target, AGENT_THREAD_TAG, false),
    () => commands.unpinThread(target),
  );
}
