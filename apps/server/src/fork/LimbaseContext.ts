import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

// The Claude adapter sizes a Limbase compaction by the first request after it in the same turn, and
// leaves `afterTokenCount` out when none followed: a `/compact`, or a turn stopped right after an
// automatic compact. Any usage from before that compaction measured the context it dropped.

export const onLimbase = (providerThread: OrchestrationV2ProviderThread) =>
  providerThread.nativeMetadata?.limbaseThreadId !== undefined;

/** Whether a prompt compacts a Limbase thread, with or without instructions. */
export const isCompaction = (providerThread: OrchestrationV2ProviderThread, text: string) =>
  onLimbase(providerThread) && /^\/compact(\s|$)/i.test(text.trim());

/**
 * Whether a Limbase row was compacted, without a size, since `measuredAt`, when its context was last
 * measured. A turn that made no request and compacted nothing leaves that measurement standing.
 */
export const isUnmeasured = (input: {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
  readonly measuredAt: string | undefined;
}) => {
  if (!onLimbase(input.providerThread)) return false;
  const measuredMs = input.measuredAt === undefined ? -Infinity : Date.parse(input.measuredAt);
  return input.turnItems.some(
    (item) =>
      item.type === "compaction" &&
      item.status === "completed" &&
      item.afterTokenCount === undefined &&
      item.providerThreadId === input.providerThread.id &&
      // At the same instant the usage came first: usage after a compaction gives it its size.
      DateTime.toEpochMillis(item.completedAt ?? item.updatedAt) >= measuredMs &&
      // An edit rolls the Limbase thread back past the compactions of the runs it cut.
      !input.runs.some((run) => run.id === item.runId && run.status === "rolled_back"),
  );
};
