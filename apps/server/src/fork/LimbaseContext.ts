import {
  isDeliveredProviderTurn,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";

// The Claude adapter reports no context after a Limbase `/compact`, since only the next request
// measures the view. Until then the row's last usage is that of the context the command dropped.

const onLimbase = (providerThread: OrchestrationV2ProviderThread) =>
  providerThread.nativeMetadata?.limbaseThreadId !== undefined;

/** Whether a prompt compacts a Limbase thread, with or without instructions. */
export const isCompaction = (providerThread: OrchestrationV2ProviderThread, text: string) =>
  onLimbase(providerThread) && /^\/compact(\s|$)/i.test(text.trim());

/**
 * Whether a Limbase row's last turn measured nothing, so an earlier turn's usage may be stale. A turn
 * whose prompt the provider dropped left the context as it was, so the turn before it still decides.
 */
export const isUnmeasured = (
  providerThread: OrchestrationV2ProviderThread,
  providerTurns: ReadonlyArray<
    Pick<
      OrchestrationV2ProviderTurn,
      "providerThreadId" | "ordinal" | "tokenUsage" | "promptDropped"
    >
  >,
) => {
  if (!onLimbase(providerThread)) return false;
  const last = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && isDeliveredProviderTurn(turn))
    .reduce<(typeof providerTurns)[number] | undefined>(
      (latest, turn) => (latest === undefined || turn.ordinal > latest.ordinal ? turn : latest),
      undefined,
    );
  return last !== undefined && last.tokenUsage === undefined;
};
