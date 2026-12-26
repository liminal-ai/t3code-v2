import type {
  LimbaseCompaction,
  LimbaseCompactionThreadView,
} from "@t3tools/contracts/fork/forkSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  compactionFieldText,
  compactionMessages,
  hasCompactionRefusal,
  instanceBlockingMessages,
  instancePlaceholders,
  observeCompactionValue,
  planCompactionCommit,
  threadBlankHint,
  threadBlockingMessages,
  threadNotices,
  threadPlaceholders,
  threadPolicyShown,
  trackCompactionDrafts,
  withCompactionDraft,
  withCompactionRefusal,
} from "./limbaseCompaction.ts";

const DEFAULTS = {
  profiles: {
    haiku: { trigger: 85_000, target: 42_000 },
    standard: { trigger: 140_000, target: 70_000 },
    "1m": { trigger: 700_000, target: 120_000 },
  },
  coldReturnSize: 300_000,
};

const view = (
  overrides: Partial<LimbaseCompactionThreadView> = {},
): LimbaseCompactionThreadView => ({
  value: {},
  instance: {},
  model: "claude-opus-4-6",
  contextWindow: 1_000_000,
  hardLimit: 920_000,
  profile: "1m",
  defaults: DEFAULTS,
  applied: { trigger: 700_000, target: 100_000 },
  ...overrides,
});

describe("thread compaction display", () => {
  it("shows the policy Limbase holds, or the one T3 would create the thread with", () => {
    expect(threadPolicyShown(view())).toEqual({ trigger: 700_000, target: 100_000 });
    expect(
      threadPolicyShown(view({ applied: null, value: { downTo: { tokens: 90_000 } } })),
    ).toEqual({ trigger: 700_000, target: 90_000 });
  });

  it("says what each blank field inherits", () => {
    expect(threadPlaceholders(view({ instance: { compactAt: { percent: 70 } } }))).toEqual({
      compactAt: "Instance: 70% (700k)",
      downTo: "Default for 1M models: 120k",
    });
    expect(
      threadPlaceholders(view({ contextWindow: null, hardLimit: null, profile: null })).compactAt,
    ).toBe("Limbase default, once the model reports its window");
  });

  it.each([
    [
      { compactAt: { tokens: 700_000 }, downTo: { tokens: 100_000 } },
      "Blank uses the instance setting.",
    ],
    [{}, "Blank uses Limbase's default for the model."],
    [
      { compactAt: { tokens: 700_000 } },
      "Blank uses the instance setting, or Limbase's default for the model.",
    ],
  ] as const)("says what a blank field uses with instance %j", (instance, hint) => {
    expect(threadBlankHint(view({ instance }))).toBe(hint);
  });

  it("says what to change and what Limbase keeps when a saved value no longer fits", () => {
    expect(
      threadNotices(
        view({
          value: { compactAt: { tokens: 500_000 } },
          contextWindow: 200_000,
          hardLimit: 184_000,
          profile: "standard",
          applied: { trigger: 500_000, target: 150_000 },
        }),
      ),
    ).toEqual([
      {
        tone: "error",
        text: "Compact at (500k) must fit the model's 200k window. Limbase keeps 500k → 150k until you change it.",
      },
    ]);
  });

  it("warns that a down to of 300k or more turns cold return off", () => {
    expect(threadNotices(view({ value: { downTo: { tokens: 300_000 } } }))).toEqual([
      { tone: "warning", text: "At 300k or more, Limbase turns cold return off." },
    ]);
  });

  it("checks a thread value against the model's window and an instance value against itself", () => {
    expect(threadBlockingMessages(view(), { compactAt: { tokens: 2_000_000 } })).toEqual([
      "Compact at (2M) must fit the model's 1M window.",
    ]);
    expect(
      instanceBlockingMessages(DEFAULTS, {
        compactAt: { tokens: 100_000 },
        downTo: { tokens: 200_000 },
      }),
    ).toEqual(["Down to (200k) must be below compact at (100k)."]);
    expect(instancePlaceholders(DEFAULTS)).toEqual({
      compactAt: "Default: 700k on 1M, 140k on 200k",
      downTo: "Default: 120k on 1M, 70k on 200k",
    });
  });
});

describe("compaction drafts", () => {
  const blocking = (next: LimbaseCompaction) => threadBlockingMessages(view(), next);

  it("plans a save of only the field that changed, and clears a field back to inherit", () => {
    const value = { compactAt: { tokens: 625_000 } };
    expect(
      planCompactionCommit({ value, field: "downTo", text: "20%", blockingMessages: blocking }),
    ).toEqual({ kind: "save", patch: { downTo: { percent: 20 } } });
    expect(
      planCompactionCommit({ value, field: "compactAt", text: " ", blockingMessages: blocking }),
    ).toEqual({ kind: "save", patch: { compactAt: null } });
    expect(
      planCompactionCommit({
        value,
        field: "compactAt",
        text: "625k",
        blockingMessages: blocking,
      }),
    ).toEqual({ kind: "unchanged" });
  });

  it("refuses unreadable text and a value a guard rejects before anything saves", () => {
    expect(
      planCompactionCommit({ value: {}, field: "downTo", text: "abc", blockingMessages: blocking }),
    ).toEqual({
      kind: "refused",
      message: "Write tokens, like 700k, or a share of the window, like 70%.",
    });
    expect(
      planCompactionCommit({
        value: {},
        field: "downTo",
        text: "800k",
        blockingMessages: blocking,
      }),
    ).toEqual({ kind: "refused", message: "Down to (800k) must be below compact at (700k)." });
  });

  it("keeps a refused draft and its alert until its own field's saved value changes", () => {
    const saved = { compactAt: { tokens: 700_000 } };
    let state = trackCompactionDrafts(saved);
    state = withCompactionDraft(state, "downTo", "800k");
    state = withCompactionRefusal(
      state,
      "downTo",
      "Down to (800k) must be below compact at (700k).",
    );
    state = withCompactionDraft(state, "compactAt", "650k");
    expect(hasCompactionRefusal(state)).toBe(true);
    expect(compactionFieldText(state, saved, "downTo")).toBe("800k");

    expect(observeCompactionValue(state, { ...saved })).toBe(state);
    const afterSave = observeCompactionValue(state, { compactAt: { tokens: 650_000 } });
    expect(afterSave.drafts).toEqual({ downTo: "800k" });
    expect(hasCompactionRefusal(afterSave)).toBe(true);

    const cleared = observeCompactionValue(afterSave, {
      compactAt: { tokens: 650_000 },
      downTo: { tokens: 90_000 },
    });
    expect(cleared.drafts).toEqual({});
    expect(hasCompactionRefusal(cleared)).toBe(false);
    expect(compactionFieldText(cleared, cleared.seen, "downTo")).toBe("90k");
  });

  it("starts a new owner with no drafts or alerts", () => {
    const refused = withCompactionRefusal(
      withCompactionDraft(trackCompactionDrafts({}), "compactAt", "2M"),
      "compactAt",
      "Compact at (2M) must fit the model's 1M window.",
    );
    const next = trackCompactionDrafts({ downTo: { tokens: 70_000 } });
    expect(hasCompactionRefusal(refused)).toBe(true);
    expect(next).toEqual({ seen: { downTo: { tokens: 70_000 } }, drafts: {}, refusals: {} });
    expect(compactionFieldText(next, next.seen, "compactAt")).toBe("");
  });

  it("lists each refusal before the notices and shows a text once", () => {
    const state = withCompactionRefusal(trackCompactionDrafts({}), "compactAt", "Same text.");
    expect(
      compactionMessages(state, [
        { tone: "error", text: "Same text." },
        { tone: "warning", text: "A warning." },
      ]),
    ).toEqual([
      { tone: "error", text: "Same text." },
      { tone: "warning", text: "A warning." },
    ]);
  });
});
