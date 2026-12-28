import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadListRowStatusInput } from "../../state/threadStatus.ts";
import { agentRosterKey, selectAgentRoster, type AgentRosterThread } from "./agentRoster.ts";
import { setAgentHidden, splitAgentRoster } from "./hiddenAgents.ts";
import { AGENT_THREAD_TAG } from "./threadAgents.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

type Fixture = AgentRosterThread & ThreadListRowStatusInput;

function agent(id: string, overrides: Record<string, unknown> = {}): Fixture {
  return {
    id: ThreadId.make(id),
    environmentId: local,
    projectId: ProjectId.make("project-a"),
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    pinnedAt: "2026-11-01T00:00:00.000Z",
    createdAt: "2026-11-01T00:00:00.000Z",
    source: { tags: [AGENT_THREAD_TAG] },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun: null,
    ...overrides,
  } as unknown as Fixture;
}

const key = (id: string, environmentId = local) =>
  agentRosterKey({ environmentId, id: ThreadId.make(id) });

const runtime = (status: string, lastErrorClass?: string) => ({
  runtime: { status, activeRunId: null, lastError: null, lastErrorClass },
});
const endedRun = (status: string) => ({
  latestRun: {
    runId: RunId.make("run-1"),
    status,
    requestedAt: "2026-11-01T10:00:00.000Z",
    startedAt: "2026-11-01T10:00:00.000Z",
    completedAt: "2026-11-01T11:00:00.000Z",
    assistantMessageId: null,
  },
});
const BEFORE_END = "2026-11-01T10:30:00.000Z";
const AFTER_END = "2026-11-01T12:00:00.000Z";

function split(
  roster: readonly Fixture[],
  hidden: readonly string[],
  visits: Record<string, string> = {},
) {
  const shelves = splitAgentRoster(roster, {
    hiddenKeys: hidden,
    lastVisitedAtOf: (thread) => visits[thread.id],
  });
  return {
    listed: shelves.listed.map((thread) => thread.id),
    hidden: shelves.hidden.map((thread) => thread.id),
    surfaced: [...shelves.surfacedKeys],
    unread: shelves.hiddenUnread,
  };
}

describe("setAgentHidden", () => {
  it("hides once and unhides, leaving the others alone", () => {
    const hidden = setAgentHidden([key("a")], key("b"), true);
    expect(hidden).toEqual([key("a"), key("b")]);
    expect(setAgentHidden(hidden, key("b"), true)).toEqual([key("a"), key("b")]);
    expect(setAgentHidden(hidden, key("a"), false)).toEqual([key("b")]);
    expect(setAgentHidden(hidden, key("never-hidden"), false)).toEqual(hidden);
  });
});

describe("splitAgentRoster", () => {
  it("moves hidden agents out of the main list and keeps the order in both", () => {
    const roster = [agent("a"), agent("b"), agent("c"), agent("d")];
    expect(split(roster, [key("d"), key("b")])).toEqual({
      listed: ["a", "c"],
      hidden: ["b", "d"],
      surfaced: [],
      unread: 0,
    });
  });

  it("hides one machine's agent and not its namesake on another", () => {
    const roster = [agent("same"), agent("same", { environmentId: remote })];
    const shelves = splitAgentRoster(roster, {
      hiddenKeys: [key("same", remote)],
      lastVisitedAtOf: () => undefined,
    });
    expect(shelves.listed.map((thread) => thread.environmentId)).toEqual([local]);
    expect(shelves.hidden.map((thread) => thread.environmentId)).toEqual([remote]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["approval", { hasPendingApprovals: true }],
    ["input", { hasPendingUserInput: true }],
    [
      "action",
      {
        hasPendingUserInput: true,
        pendingBackgroundTasks: [{ needsUserAction: true }],
      },
    ],
    ["request", { pendingGuestMessageCount: 1 }],
    ["failed", { ...runtime("failed"), ...endedRun("failed") }],
    ["limited", runtime("failed", "usage_limit")],
  ])("lists a hidden agent once, in its own place, while its state is %s", (_reason, state) => {
    const roster = [agent("a"), agent("observer", state), agent("b")];
    const hidden = [key("observer")];
    const surfaced = {
      listed: ["a", "observer", "b"],
      hidden: [],
      surfaced: [key("observer")],
      unread: 0,
    };
    expect(split(roster, hidden)).toEqual(surfaced);
    // Once it clears, the stored choice puts it back.
    expect(split([agent("a"), agent("observer"), agent("b")], hidden)).toEqual({
      listed: ["a", "b"],
      hidden: ["observer"],
      surfaced: [],
      unread: 0,
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["an approval", { hasPendingApprovals: true }],
    ["a question", { hasPendingUserInput: true }],
    ["a guest's request", { pendingGuestMessageCount: 1 }],
    ["a usage limit", { ...runtime("failed", "usage_limit"), ...endedRun("failed") }],
  ])("keeps %s in the main list after the user opened the agent", (_what, state) => {
    const roster = [agent("observer", state)];
    expect(split(roster, [key("observer")], { observer: AFTER_END }).listed).toEqual(["observer"]);
  });

  it("puts a failed run back once the user opened it, as every row stops calling it failed", () => {
    const roster = [agent("observer", { ...runtime("failed"), ...endedRun("failed") })];
    const hidden = [key("observer")];
    expect(split(roster, hidden, { observer: BEFORE_END }).listed).toEqual(["observer"]);
    expect(split(roster, hidden, { observer: AFTER_END }).hidden).toEqual(["observer"]);
  });

  it("leaves working, waiting, offline and finished agents hidden, and counts the unread", () => {
    const roster = [
      agent("working", runtime("running")),
      agent("waiting", { ...runtime("running"), blockedOnThreadWait: true }),
      agent("offline", { ...runtime("running"), connectionPhase: "offline" }),
      agent("done", endedRun("completed")),
      agent("done-with-background-work", { ...runtime("idle"), ...endedRun("completed") }),
      agent("read", endedRun("completed")),
      agent("shown", endedRun("completed")),
    ];
    const hidden = roster.map(agentRosterKey).filter((candidate) => candidate !== key("shown"));
    expect(
      split(roster, hidden, {
        done: BEFORE_END,
        "done-with-background-work": BEFORE_END,
        read: AFTER_END,
        shown: BEFORE_END,
      }),
    ).toEqual({
      listed: ["shown"],
      hidden: ["working", "waiting", "offline", "done", "done-with-background-work", "read"],
      surfaced: [],
      unread: 2,
    });
  });

  it("splits a selected roster of hidden agents only, and ignores keys of threads it lacks", () => {
    const roster = selectAgentRoster([agent("a"), agent("b")], { savedOrder: [key("b")] });
    expect(split(roster, [key("a"), key("b"), key("deleted")])).toEqual({
      listed: [],
      hidden: ["b", "a"],
      surfaced: [],
      unread: 0,
    });
  });
});
