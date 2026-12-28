import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "vite-plus/test";

import * as LimbaseContext from "./LimbaseContext.ts";

const COMPACTED_AT = "2026-12-27T00:10:00.000Z";
const compactedAt = DateTime.makeUnsafe(COMPACTED_AT);
const claude = ProviderDriverKind.make("claudeAgent");
const plain: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("provider-thread:claude"),
  driver: claude,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  providerSessionId: null,
  appThreadId: null,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: compactedAt,
  updatedAt: compactedAt,
};
const onLimbase = { ...plain, nativeMetadata: { limbaseThreadId: "th_1" } };
const runId = RunId.make("run:2");
const compaction: Extract<OrchestrationV2TurnItem, { type: "compaction" }> = {
  id: TurnItemId.make("item:compaction"),
  threadId: ThreadId.make("thread:1"),
  runId,
  nodeId: NodeId.make("node:2"),
  providerThreadId: plain.id,
  providerTurnId: ProviderTurnId.make("provider-turn:2"),
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 201,
  type: "compaction",
  driver: claude,
  status: "completed",
  title: "Context compacted",
  startedAt: compactedAt,
  completedAt: compactedAt,
  updatedAt: compactedAt,
};

describe("context of a Limbase thread", () => {
  const isUnmeasured = (
    measuredAt: string | undefined,
    item: OrchestrationV2TurnItem = compaction,
    runStatus: OrchestrationV2Run["status"] = "completed",
    providerThread: OrchestrationV2ProviderThread = onLimbase,
  ) =>
    LimbaseContext.isUnmeasured({
      providerThread,
      turnItems: [item],
      runs: [{ id: runId, status: runStatus }],
      measuredAt,
    });
  const EARLIER = "2026-12-27T00:09:59.999Z";

  it("is unmeasured from a compaction without a size until the next measurement", () => {
    assert.isTrue(isUnmeasured(undefined));
    assert.isTrue(isUnmeasured(EARLIER));
    assert.isTrue(isUnmeasured(COMPACTED_AT));
    assert.isFalse(isUnmeasured("2026-12-27T00:10:00.001Z"));
    assert.isTrue(isUnmeasured(EARLIER, compaction, "interrupted"));
  });

  it("stays measured when nothing dropped its context without a size", () => {
    assert.isFalse(
      LimbaseContext.isUnmeasured({
        providerThread: onLimbase,
        turnItems: [],
        runs: [],
        measuredAt: EARLIER,
      }),
    );
    assert.isFalse(isUnmeasured(EARLIER, { ...compaction, afterTokenCount: 86_596 }));
    assert.isFalse(isUnmeasured(EARLIER, { ...compaction, status: "failed" }));
    assert.isFalse(
      isUnmeasured(EARLIER, {
        ...compaction,
        providerThreadId: ProviderThreadId.make("provider-thread:other"),
      }),
    );
    assert.isFalse(isUnmeasured(EARLIER, compaction, "rolled_back"));
    assert.isFalse(isUnmeasured(EARLIER, compaction, "completed", plain));
  });

  it("knows a /compact with instructions", () => {
    for (const text of ["/compact", " /COMPACT keep the plan "]) {
      assert.isTrue(LimbaseContext.isCompaction(onLimbase, text));
      assert.isFalse(LimbaseContext.isCompaction(plain, text));
    }
    assert.isFalse(LimbaseContext.isCompaction(onLimbase, "/compacted"));
  });
});
