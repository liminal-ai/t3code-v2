import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  agentRosterKey,
  forgetAgent,
  moveAgent,
  orderAgentThreads,
  selectAgentRoster,
  stepAgent,
  type AgentRosterThread,
} from "./agentRoster.ts";
import { threadKey } from "../../state/entities.ts";
import { AGENT_THREAD_TAG } from "./threadAgents.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

type Fixture = AgentRosterThread & {
  readonly latestUserMessageAt: string | null;
  readonly updatedAt: string;
};

function thread(id: string, overrides: Partial<Fixture> = {}): Fixture {
  return {
    id: ThreadId.make(id),
    environmentId: local,
    projectId: ProjectId.make("project-a"),
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    pinnedAt: null,
    createdAt: "2026-11-01T00:00:00.000Z",
    latestUserMessageAt: null,
    updatedAt: "2026-11-01T00:00:00.000Z",
    source: {},
    ...overrides,
  } as Fixture;
}

const agent = (id: string, pinnedAt: string, overrides: Partial<Fixture> = {}) =>
  thread(id, { pinnedAt, source: { tags: [AGENT_THREAD_TAG] }, ...overrides });

const ids = (threads: readonly { id: string }[]) => threads.map((t) => t.id);
const key = (id: string, environmentId = local) =>
  agentRosterKey({ environmentId, id: ThreadId.make(id) });

describe("selectAgentRoster", () => {
  it("lists agents from every project and machine, and nothing else", () => {
    const roster = selectAgentRoster(
      [
        thread("plain"),
        thread("pinned-only", { pinnedAt: "2026-11-02T00:00:00.000Z" }),
        agent("a", "2026-11-02T00:00:00.000Z"),
        agent("b", "2026-11-03T00:00:00.000Z", {
          projectId: ProjectId.make("project-b"),
          environmentId: remote,
        }),
        agent("archived", "2026-11-01T00:00:00.000Z", {
          archivedAt: "2026-11-05T00:00:00.000Z",
        }),
      ],
      { savedOrder: [] },
    );
    expect(ids(roster)).toEqual(["a", "b"]);
  });

  it("keeps a place when activity changes, so rows never jump", () => {
    const quiet = agent("quiet", "2026-11-01T00:00:00.000Z");
    const busy = agent("busy", "2026-11-02T00:00:00.000Z");
    const before = selectAgentRoster([busy, quiet], { savedOrder: [] });
    const after = selectAgentRoster(
      [
        {
          ...busy,
          latestUserMessageAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
        quiet,
      ],
      { savedOrder: [] },
    );
    expect(ids(before)).toEqual(["quiet", "busy"]);
    expect(ids(after)).toEqual(["quiet", "busy"]);
  });

  it("leaves out an agent shown under its parent", () => {
    const child = agent("child", "2026-11-01T00:00:00.000Z");
    const roster = selectAgentRoster([child], {
      savedOrder: [],
      delegatedUnderParent: new Set([threadKey({ environmentId: local, threadId: child.id })]),
    });
    expect(roster).toEqual([]);
  });
});

describe("orderAgentThreads", () => {
  it("puts saved agents first in saved order, then new ones by oldest pin, oldest thread, key", () => {
    const ordered = orderAgentThreads(
      [
        agent("new-late", "2026-11-09T00:00:00.000Z"),
        agent("saved-2", "2026-11-01T00:00:00.000Z"),
        agent("new-early-b", "2026-11-05T00:00:00.000Z"),
        agent("new-early-a", "2026-11-05T00:00:00.000Z"),
        agent("new-older-thread", "2026-11-05T00:00:00.000Z", {
          createdAt: "2026-10-01T00:00:00.000Z",
        }),
        agent("saved-1", "2026-11-08T00:00:00.000Z"),
      ],
      [key("saved-1"), key("gone"), key("saved-2"), key("saved-1")],
    );
    expect(ids(ordered)).toEqual([
      "saved-1",
      "saved-2",
      "new-older-thread",
      "new-early-a",
      "new-early-b",
      "new-late",
    ]);
  });

  it("tells machines apart by key", () => {
    const ordered = orderAgentThreads(
      [
        agent("same", "2026-11-01T00:00:00.000Z"),
        agent("same", "2026-11-01T00:00:00.000Z", { environmentId: remote }),
      ],
      [key("same", remote)],
    );
    expect(ordered.map((t) => t.environmentId)).toEqual([remote, local]);
  });
});

describe("moveAgent", () => {
  const rosterKeys = [key("a"), key("b"), key("c")];

  it("moves an agent down and up", () => {
    expect(
      moveAgent({
        rosterKeys,
        listKeys: rosterKeys,
        savedOrder: [],
        activeKey: key("a"),
        overKey: key("c"),
      }),
    ).toEqual([key("b"), key("c"), key("a")]);
    expect(
      moveAgent({
        rosterKeys,
        listKeys: rosterKeys,
        savedOrder: [],
        activeKey: key("c"),
        overKey: key("a"),
      }),
    ).toEqual([key("c"), key("a"), key("b")]);
  });

  it("returns null when nothing moves", () => {
    expect(
      moveAgent({
        rosterKeys,
        listKeys: rosterKeys,
        savedOrder: [],
        activeKey: key("a"),
        overKey: key("a"),
      }),
    ).toBeNull();
    expect(
      moveAgent({
        rosterKeys,
        listKeys: rosterKeys,
        savedOrder: [],
        activeKey: key("x"),
        overKey: key("a"),
      }),
    ).toBeNull();
  });

  it("keeps an agent on a machine still connecting right after the one it followed", () => {
    const saved = [
      key("offline-first", remote),
      key("a"),
      key("offline", remote),
      key("b"),
      key("c"),
    ];
    expect(
      moveAgent({
        rosterKeys,
        listKeys: rosterKeys,
        savedOrder: saved,
        activeKey: key("c"),
        overKey: key("b"),
      }),
    ).toEqual([key("offline-first", remote), key("a"), key("offline", remote), key("c"), key("b")]);
  });
});

describe("moves around hidden agents", () => {
  const rosterKeys = [key("a"), key("hidden-1"), key("b"), key("hidden-2"), key("c")];
  const listKeys = [key("a"), key("b"), key("c")];

  it("steps past a hidden agent, which keeps its place among the rest", () => {
    expect(
      stepAgent({ rosterKeys, listKeys, savedOrder: rosterKeys, key: key("a"), step: 1 }),
    ).toEqual([key("hidden-1"), key("b"), key("a"), key("hidden-2"), key("c")]);
    expect(
      stepAgent({ rosterKeys, listKeys, savedOrder: rosterKeys, key: key("c"), step: -1 }),
    ).toEqual([key("a"), key("hidden-1"), key("c"), key("b"), key("hidden-2")]);
    expect(
      stepAgent({ rosterKeys, listKeys, savedOrder: rosterKeys, key: key("a"), step: -1 }),
    ).toBeNull();
  });

  it("never moves an agent into the other section", () => {
    const move = { rosterKeys, savedOrder: rosterKeys };
    expect(
      moveAgent({ ...move, listKeys, activeKey: key("a"), overKey: key("hidden-2") }),
    ).toBeNull();
    const hiddenKeys = [key("hidden-1"), key("hidden-2")];
    expect(
      moveAgent({ ...move, listKeys: hiddenKeys, activeKey: key("hidden-1"), overKey: key("c") }),
    ).toBeNull();
    expect(
      moveAgent({
        ...move,
        listKeys: hiddenKeys,
        activeKey: key("hidden-2"),
        overKey: key("hidden-1"),
      }),
    ).toEqual([key("a"), key("hidden-2"), key("hidden-1"), key("b"), key("c")]);
  });
});

describe("stepAgent", () => {
  const rosterKeys = [key("a"), key("b"), key("c")];

  it("moves one place and stops at either end", () => {
    expect(
      stepAgent({ rosterKeys, listKeys: rosterKeys, savedOrder: [], key: key("b"), step: -1 }),
    ).toEqual([key("b"), key("a"), key("c")]);
    expect(
      stepAgent({ rosterKeys, listKeys: rosterKeys, savedOrder: [], key: key("b"), step: 1 }),
    ).toEqual([key("a"), key("c"), key("b")]);
    expect(
      stepAgent({ rosterKeys, listKeys: rosterKeys, savedOrder: [], key: key("a"), step: -1 }),
    ).toBeNull();
    expect(
      stepAgent({ rosterKeys, listKeys: rosterKeys, savedOrder: [], key: key("c"), step: 1 }),
    ).toBeNull();
    expect(
      stepAgent({ rosterKeys, listKeys: rosterKeys, savedOrder: [], key: key("x"), step: 1 }),
    ).toBeNull();
  });
});

describe("forgetAgent", () => {
  it("drops a demoted agent, so promoting it again places it last", () => {
    const saved = forgetAgent([key("a"), key("b")], key("a"));
    expect(saved).toEqual([key("b")]);
    const ordered = orderAgentThreads(
      [agent("a", "2026-11-01T00:00:00.000Z"), agent("b", "2026-11-02T00:00:00.000Z")],
      saved,
    );
    expect(ids(ordered)).toEqual(["b", "a"]);
  });
});
