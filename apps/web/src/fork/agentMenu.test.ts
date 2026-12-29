import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type SidebarThreadMenuState,
  type ThreadActionMenuState,
} from "../components/threadActionMenu.logic";

const state: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: true,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [],
};

const ids = (input: ThreadActionMenuState) =>
  buildThreadActionMenuItems(input).map((item) => item.id);

const sidebarState: SidebarThreadMenuState = {
  ...state,
  supports: {
    settlement: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  confirmsDelete: false,
};

const allIds = (items: ReadonlyArray<ContextMenuItem>): string[] =>
  items.flatMap((item) => [item.id, ...allIds(item.children ?? [])]);

const GROUP_IDS = ["groups", "group", "group:g1", "ungroup"];

describe("agent menu items", () => {
  it("puts Promote to agent directly under the pin item", () => {
    expect(ids({ ...state, isPinned: false }).slice(0, 4)).toEqual([
      "pin",
      "agent-pin",
      "settle",
      "snooze",
    ]);
    expect(ids(state).slice(0, 2)).toEqual(["unpin", "agent-pin"]);
  });

  it("gives an agent Hide agent and Move to Inbox, with no pin, settle, snooze or auto-settle item", () => {
    expect(ids(state)).toContain("auto-settle");
    const agentIds = ids({ ...state, isAgent: true, isSettled: true, isSnoozed: true });
    expect(agentIds.slice(0, 2)).toEqual(["agent-hide", "agent-unpin"]);
    for (const id of [
      "pin",
      "unpin",
      "agent-pin",
      "settle",
      "unsettle",
      "snooze",
      "unsnooze",
      "auto-settle",
    ]) {
      expect(agentIds).not.toContain(id);
    }
  });

  it("needs operate access", () => {
    const items = buildThreadActionMenuItems({ ...state, isAgent: true, canOperate: false });
    expect(items.find((item) => item.id === "agent-unpin")?.disabled).toBe(true);
    // Hiding changes only this client, so a read-only connection can still do it.
    expect(items.find((item) => item.id === "agent-hide")?.disabled).toBeFalsy();
  });

  it("calls leaving Agents Move to Inbox on a shown and a hidden agent, and keeps Unpin for a pin", () => {
    const leave = (input: ThreadActionMenuState) =>
      buildThreadActionMenuItems(input).filter((item) => item.id === "agent-unpin");
    const moveToInbox = [{ id: "agent-unpin", label: "Move to Inbox", icon: "inbox" }];
    expect(leave({ ...state, isAgent: true })).toEqual(moveToInbox);
    expect(leave({ ...state, isAgent: true, isAgentHidden: true })).toEqual(moveToInbox);
    expect(buildThreadActionMenuItems(state)[0]).toMatchObject({
      id: "unpin",
      label: "Unpin thread",
    });
  });

  it("offers Unhide agent instead of Hide agent on a hidden one", () => {
    const agent = { ...state, isAgent: true };
    const hide = (input: ThreadActionMenuState) =>
      buildThreadActionMenuItems(input).filter((item) => item.id.endsWith("hide"));
    expect(hide(agent)).toEqual([{ id: "agent-hide", label: "Hide agent", icon: "eye-off" }]);
    expect(hide({ ...agent, isAgentHidden: true })).toEqual([
      { id: "agent-unhide", label: "Unhide agent", icon: "eye" },
    ]);
  });

  it("offers Hide on an agent while its machine is away, and never on a plain thread", () => {
    const supports = { ...state.supports, settlement: false, snooze: false, pinning: false };
    const away = ids({ ...state, isAgent: true, supports });
    expect(away[0]).toBe("agent-hide");
    expect(away).not.toContain("agent-unpin");
    expect(ids({ ...state, isAgentHidden: true })).not.toContain("agent-unhide");
    expect(ids({ ...state, isAgentHidden: true })).not.toContain("agent-hide");
  });
});

describe("agent items in the sidebar row menu", () => {
  it("puts a text-only Promote to agent right after Pin or Unpin", () => {
    const items = buildSidebarThreadMenuItems({ ...sidebarState, isPinned: false });
    expect(items.slice(0, 4).map((item) => item.id)).toEqual([
      "pin",
      "agent-pin",
      "snooze",
      "settle",
    ]);
    expect(items[1]).toEqual({ id: "agent-pin", label: "Promote to agent" });
    expect(
      buildSidebarThreadMenuItems(sidebarState)
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["unpin", "agent-pin"]);
  });

  it("gives an agent Hide agent and Move to Inbox, and no pin, settle, snooze or group item", () => {
    const grouped = { ...sidebarState, grouped: true, canMoveWorkspace: true };
    expect(allIds(buildSidebarThreadMenuItems(grouped))).toEqual(
      expect.arrayContaining(["group", "ungroup"]),
    );
    const items = buildSidebarThreadMenuItems({ ...grouped, isAgent: true });
    expect(items.slice(0, 2)).toEqual([
      { id: "agent-hide", label: "Hide agent" },
      { id: "agent-unpin", label: "Move to Inbox" },
    ]);
    const agentIds = allIds(items);
    for (const id of ["pin", "unpin", "agent-pin", "settle", "unsettle", "snooze", "unsnooze"]) {
      expect(agentIds).not.toContain(id);
    }
    for (const id of GROUP_IDS) expect(agentIds).not.toContain(id);
    expect(agentIds.filter((id) => id === "agent-hide")).toHaveLength(1);
    // With the group items gone, Move to project is Organize's only entry and shows directly.
    expect(agentIds).toContain("move-workspace");
    expect(agentIds).not.toContain("organize");
  });
});

describe("agent items and thread groups in the title menu", () => {
  it("drops the group items from an agent's menu", () => {
    const grouped = {
      ...state,
      grouped: true,
      groups: [{ id: "g1", name: "Group one" }],
    };
    expect(allIds(buildThreadActionMenuItems(grouped))).toEqual(
      expect.arrayContaining(["groups", "group:g1", "ungroup"]),
    );
    const agentIds = allIds(buildThreadActionMenuItems({ ...grouped, isAgent: true }));
    for (const id of GROUP_IDS) expect(agentIds).not.toContain(id);
  });
});
