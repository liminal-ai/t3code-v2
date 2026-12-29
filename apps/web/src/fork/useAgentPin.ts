/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import {
  type AgentPinCommands,
  pinThreadAsAgent,
  unpinAgentThread,
} from "@t3tools/client-runtime/fork/agent-pin";
import { agentRosterKey } from "@t3tools/client-runtime/fork/agent-roster";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useThreadActions } from "../hooks/useThreadActions";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { forgetAgentOrder, storeAgentHidden } from "./sidebarMode";

function reportFailure(failureTitle: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: failureTitle,
      description: error instanceof Error ? error.message : "An error occurred.",
    }),
  );
}

const keyOf = (ref: ScopedThreadRef) =>
  agentRosterKey({ environmentId: ref.environmentId, id: ref.threadId });

export function useAgentPin() {
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, { reportFailure: false });
  const { pinThread } = useThreadActions();
  const unpin = useOrchestrationCommand(threadEnvironment.unpin, { reportFailure: false });
  const commands: AgentPinCommands = {
    pinThread,
    unpinThread: (ref) =>
      unpin({ environmentId: ref.environmentId, input: { threadId: ref.threadId } }),
    setTag: (ref, tag, tagged) =>
      setTag({ environmentId: ref.environmentId, input: { threadId: ref.threadId, tag, tagged } }),
  };
  const pinAsAgent = async (ref: ScopedThreadRef) => {
    // A promoted thread always shows, also one that was hidden as an agent before.
    storeAgentHidden(keyOf(ref), false);
    reportFailure("Failed to promote to agent", await pinThreadAsAgent(ref, commands));
  };
  const unpinAgent = async (ref: ScopedThreadRef) => {
    const result = await unpinAgentThread(ref, commands);
    // Promoting it again, here or on another client, then shows it last, as a new agent.
    if (result._tag === "Success") {
      forgetAgentOrder(keyOf(ref));
      storeAgentHidden(keyOf(ref), false);
    }
    reportFailure("Failed to move agent to Inbox", result);
  };
  const handleAgentMenuAction = (action: ThreadActionMenuId, ref: ScopedThreadRef): boolean => {
    switch (action) {
      case "agent-pin":
        void pinAsAgent(ref);
        return true;
      case "agent-unpin":
        void unpinAgent(ref);
        return true;
      case "agent-hide":
      case "agent-unhide":
        storeAgentHidden(keyOf(ref), action === "agent-hide");
        return true;
      default:
        return false;
    }
  };
  return { pinAsAgent, unpinAgent, handleAgentMenuAction };
}
