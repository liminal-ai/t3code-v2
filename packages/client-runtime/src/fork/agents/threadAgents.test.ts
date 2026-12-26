import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { AGENT_THREAD_TAG, excludeAgentThreads, isAgentThread } from "./threadAgents.ts";

type Fixture = {
  id: ThreadId;
  pinnedAt: string | null;
  source: { tags?: string[] };
};

function thread(id: string, overrides: Partial<Fixture> = {}): Fixture {
  return { id: ThreadId.make(id), pinnedAt: null, source: {}, ...overrides };
}

const agent = (id: string) =>
  thread(id, {
    pinnedAt: "2026-11-01T00:00:00.000Z",
    source: { tags: ["work", AGENT_THREAD_TAG] },
  });

describe("isAgentThread", () => {
  it("needs both the reserved tag and a pin", () => {
    expect(isAgentThread(agent("a"))).toBe(true);
    expect(isAgentThread(thread("tagged", { source: { tags: [AGENT_THREAD_TAG] } }))).toBe(false);
    expect(isAgentThread(thread("pinned", { pinnedAt: "2026-11-01T00:00:00.000Z" }))).toBe(false);
    expect(
      isAgentThread(
        thread("upper", {
          pinnedAt: "2026-11-01T00:00:00.000Z",
          source: { tags: [AGENT_THREAD_TAG.toUpperCase()] },
        }),
      ),
    ).toBe(false);
  });
});

describe("excludeAgentThreads", () => {
  it("takes agents out of Pinned, Snoozed and Settled and keeps everything else", () => {
    const pinned = thread("pinned", { pinnedAt: "2026-11-01T00:00:00.000Z" });
    const taggedUnpinned = thread("tagged", { source: { tags: [AGENT_THREAD_TAG] } });
    const partition = {
      visibleThreads: [pinned, agent("p-agent"), taggedUnpinned],
      pinnedThreads: [pinned, agent("p-agent")],
      snoozedThreads: [agent("z-agent")],
      settledThreads: [taggedUnpinned, agent("s-agent")],
      activeThreads: [taggedUnpinned],
    };
    const inbox = excludeAgentThreads(partition);
    expect(inbox.pinnedThreads.map((t) => t.id)).toEqual(["pinned"]);
    expect(inbox.snoozedThreads).toEqual([]);
    expect(inbox.settledThreads.map((t) => t.id)).toEqual(["tagged"]);
    expect(inbox.activeThreads).toBe(partition.activeThreads);
    expect(inbox.visibleThreads).toBe(partition.visibleThreads);
  });

  it("returns a list with no agent as it was", () => {
    const pinnedThreads = [thread("pinned", { pinnedAt: "2026-11-01T00:00:00.000Z" })];
    const inbox = excludeAgentThreads({ pinnedThreads, snoozedThreads: [], settledThreads: [] });
    expect(inbox.pinnedThreads).toBe(pinnedThreads);
  });
});
