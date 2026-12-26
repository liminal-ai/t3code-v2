import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SIDEBAR_MODE,
  SidebarModeSchema,
  sidebarModeFollowsProjectScope,
  sidebarModeOfThread,
} from "./sidebarMode.ts";
import { AGENT_THREAD_TAG } from "./threadAgents.ts";

describe("sidebar mode", () => {
  it("starts in Inbox", () => {
    expect(DEFAULT_SIDEBAR_MODE).toBe("inbox");
  });

  it("decodes the modes and rejects anything else", () => {
    const decode = Schema.decodeUnknownOption(SidebarModeSchema);
    expect(decode("inbox")._tag).toBe("Some");
    expect(decode("agents")._tag).toBe("Some");
    expect(decode("channels")._tag).toBe("None");
    expect(decode(null)._tag).toBe("None");
  });

  it("applies the project scope in Inbox only", () => {
    expect(sidebarModeFollowsProjectScope("inbox")).toBe(true);
    expect(sidebarModeFollowsProjectScope("agents")).toBe(false);
  });

  it("lists an agent in Agents and every other thread in Inbox", () => {
    const pinnedAt = "2026-11-01T00:00:00.000Z";
    expect(sidebarModeOfThread({ pinnedAt, source: { tags: [AGENT_THREAD_TAG] } })).toBe("agents");
    expect(sidebarModeOfThread({ pinnedAt, source: { tags: [] } })).toBe("inbox");
    expect(sidebarModeOfThread({ pinnedAt: null, source: { tags: [AGENT_THREAD_TAG] } })).toBe(
      "inbox",
    );
  });
});
