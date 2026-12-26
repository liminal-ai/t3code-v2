import { describe, expect, it } from "vite-plus/test";

import { filterAgentHiddenActions } from "./agentMenuRules.ts";

const hidden = [
  "pin",
  "unpin",
  "settle",
  "unsettle",
  "snooze",
  "unsnooze",
  "auto-settle",
  "groups",
  "group",
  "group:release",
  "ungroup",
];
const kept = [
  "agent-pin",
  "agent-unpin",
  "rename",
  "snooze:tomorrow",
  "auto-settle:enabled",
  "copy",
  "archive",
  "delete",
];
const items = [...hidden, ...kept].map((id) => ({ id, label: id }));

describe("filterAgentHiddenActions", () => {
  it("drops pin, settle, snooze and group actions from an agent, keeping order", () => {
    expect(filterAgentHiddenActions(items, true).map((item) => item.id)).toEqual(kept);
  });

  it("keeps every action on a thread that is not an agent", () => {
    expect(filterAgentHiddenActions(items, false)).toEqual(items);
  });
});
