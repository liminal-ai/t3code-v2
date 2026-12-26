import { RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadListRowStatusInput, ThreadListStatus } from "../../state/threadStatus.ts";
import {
  classifyThreadActivity,
  resolveThreadActivity,
  summarizeThreadActivity,
} from "./threadActivity.ts";

const runtime = {
  status: "running" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-11-01T10:00:00.000Z",
};

const finishedRun = {
  runId: RunId.make("run-1"),
  status: "completed" as const,
  requestedAt: "2026-11-01T10:00:00.000Z",
  startedAt: "2026-11-01T10:00:00.000Z",
  completedAt: "2026-11-01T11:00:00.000Z",
  assistantMessageId: null,
};

type Fixture = ThreadListRowStatusInput & { readonly id: string };

const idle: Fixture = {
  id: "idle",
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  runtime: null,
  latestRun: null,
} as unknown as Fixture;

const fixture = (id: string, overrides: Partial<Fixture>): Fixture =>
  ({ ...idle, id, ...overrides }) as Fixture;

describe("classifyThreadActivity", () => {
  it.each<[ThreadListStatus, boolean, ReturnType<typeof classifyThreadActivity>]>([
    ["approval", false, { kind: "attention", reason: "approval" }],
    ["input", true, { kind: "attention", reason: "input" }],
    ["action", false, { kind: "attention", reason: "action" }],
    ["request", false, { kind: "attention", reason: "request" }],
    ["failed", false, { kind: "attention", reason: "failed" }],
    ["limited", false, { kind: "attention", reason: "limited" }],
    ["preparing", false, { kind: "working", preparing: true }],
    ["working", true, { kind: "working", preparing: false }],
    ["waiting", false, { kind: "waiting" }],
    ["connecting", false, { kind: "offline" }],
    ["reconnecting", false, { kind: "offline" }],
    ["offline", false, { kind: "offline" }],
    ["ready", true, { kind: "unread" }],
    ["ready", false, { kind: "idle" }],
  ])("%s (unread %s)", (status, unread, expected) => {
    expect(classifyThreadActivity(status, unread)).toEqual(expected);
  });
});

describe("resolveThreadActivity", () => {
  it("reads the run state the sidebar rows read", () => {
    expect(resolveThreadActivity(fixture("run", { runtime }))).toEqual({
      kind: "working",
      preparing: false,
    });
    expect(resolveThreadActivity(fixture("ask", { runtime, hasPendingApprovals: true }))).toEqual({
      kind: "attention",
      reason: "approval",
    });
    expect(
      resolveThreadActivity(fixture("blocked", { runtime, blockedOnThreadWait: true })),
    ).toEqual({ kind: "waiting" });
  });

  it("calls a finished turn unread until the thread is visited after it", () => {
    const done = fixture("done", { latestRun: finishedRun });
    expect(resolveThreadActivity({ ...done, lastVisitedAt: "2026-11-01T10:30:00.000Z" })).toEqual({
      kind: "unread",
    });
    expect(resolveThreadActivity({ ...done, lastVisitedAt: "2026-11-01T12:00:00.000Z" })).toEqual({
      kind: "idle",
    });
  });
});

describe("summarizeThreadActivity", () => {
  it("counts threads waiting on the user apart from threads only running", () => {
    const threads = [
      fixture("run", { runtime }),
      fixture("blocked", { runtime, blockedOnThreadWait: true }),
      fixture("ask", { hasPendingUserInput: true }),
      fixture("done", { latestRun: finishedRun }),
      fixture("seen", { latestRun: finishedRun }),
      idle,
    ];
    const visits: Record<string, string> = {
      done: "2026-11-01T10:30:00.000Z",
      seen: "2026-11-01T12:00:00.000Z",
    };
    expect(summarizeThreadActivity(threads, (thread) => visits[thread.id])).toEqual({
      attention: 2,
      working: 2,
    });
    expect(summarizeThreadActivity([idle], () => undefined)).toEqual({ attention: 0, working: 0 });
  });
});
