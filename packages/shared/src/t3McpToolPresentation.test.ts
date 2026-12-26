import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  resolveT3McpSummaryAction,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });

  it("names each artifact write and manage call by its action", () => {
    expect(
      ["create", "update", "promote", "list"].map((action) =>
        resolveT3McpSummaryAction("mcp__t3-code__artifact_write", { action }),
      ),
    ).toEqual(["artifact-create", "artifact-update", "artifact-promote", "artifact-create"]);
    expect(
      ["move", "delete", "restore", "archive", "unarchive"].map((action) =>
        resolveT3McpSummaryAction("artifact_manage", { action }),
      ),
    ).toEqual([
      "artifact-move",
      "artifact-delete",
      "artifact-restore",
      "artifact-archive",
      "artifact-unarchive",
    ]);
    expect(resolveT3McpToolPresentation("artifact_manage", { action: "archive" })).toEqual({
      displayName: "Archive an artifact",
      logo: "t3-code",
    });
    expect(resolveT3McpToolPresentation("t3-code.artifact_manage", { action: "delete" })).toEqual({
      displayName: "Delete an artifact",
      logo: "t3-code",
    });
    expect(resolveT3McpSummaryAction("artifact_show", { key: "art_1" })).toBe("artifact-show");
    expect(resolveT3McpSummaryAction("artifact_list", {})).toBe("artifact-list");
  });
});
