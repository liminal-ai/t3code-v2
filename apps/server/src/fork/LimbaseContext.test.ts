import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "vite-plus/test";

import * as LimbaseContext from "./LimbaseContext.ts";

const now = DateTime.makeUnsafe("2026-12-27T00:00:00Z");
const plain: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("provider-thread:claude"),
  driver: ProviderDriverKind.make("claudeAgent"),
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
  createdAt: now,
  updatedAt: now,
};
const onLimbase = { ...plain, nativeMetadata: { limbaseThreadId: "th_1" } };
const tokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
  usedTokens: 210_055,
  updatedAt: "2026-12-27T00:00:00Z",
};
const turn = (ordinal: number, usage?: OrchestrationV2ProviderTurnTokenUsage) => ({
  providerThreadId: plain.id,
  ordinal,
  ...(usage === undefined ? {} : { tokenUsage: usage }),
});

describe("context of a Limbase thread", () => {
  it("is unmeasured when the row's last turn made no request", () => {
    const compacted = [turn(2), turn(1, tokenUsage)];
    assert.isTrue(LimbaseContext.isUnmeasured(onLimbase, compacted));
    assert.isFalse(LimbaseContext.isUnmeasured(onLimbase, [...compacted, turn(3, tokenUsage)]));
    assert.isFalse(LimbaseContext.isUnmeasured(onLimbase, []));
    assert.isFalse(LimbaseContext.isUnmeasured(plain, compacted));
  });

  it("is as the turn before left it when the provider dropped the last prompt", () => {
    const dropped = { ...turn(3), promptDropped: true as const };
    assert.isFalse(LimbaseContext.isUnmeasured(onLimbase, [turn(2, tokenUsage), dropped]));
    assert.isTrue(LimbaseContext.isUnmeasured(onLimbase, [turn(1, tokenUsage), turn(2), dropped]));
  });

  it("knows a /compact with instructions", () => {
    for (const text of ["/compact", " /COMPACT keep the plan "]) {
      assert.isTrue(LimbaseContext.isCompaction(onLimbase, text));
      assert.isFalse(LimbaseContext.isCompaction(plain, text));
    }
    assert.isFalse(LimbaseContext.isCompaction(onLimbase, "/compacted"));
  });
});
