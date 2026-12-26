import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, test } from "vite-plus/test";

import { agentRosterKey, selectAgentRoster } from "./agentRoster.ts";
import { AGENT_THREAD_TAG } from "./threadAgents.ts";

const environmentId = EnvironmentId.make("benchmark-environment");
const projectId = ProjectId.make("benchmark-project");
const start = Date.parse("2026-08-11T00:00:00.000Z");
const threads = Array.from({ length: 1_000 }, (_, index) => {
  const timestamp = DateTime.formatIso(
    DateTime.makeUnsafe(start + ((index * 997) % 1_000) * 60_000),
  );
  const agent = index % 100 === 0;
  return {
    id: ThreadId.make(`thread-${index}`),
    environmentId,
    projectId,
    archivedAt: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(`thread-${index}`),
    },
    createdAt: timestamp,
    pinnedAt: agent ? timestamp : null,
    source: { tags: agent ? [AGENT_THREAD_TAG] : [] },
  };
});
const savedOrder = threads
  .filter((_, index) => index % 200 === 0)
  .map(agentRosterKey)
  .reverse();

describe("agent roster performance", () => {
  test("select 10 agents from 1000 threads", async ({ bench }) => {
    await bench("select", () => {
      selectAgentRoster(threads, { savedOrder });
    }).run();
  });
});
