import { describe, expect, it } from "vite-plus/test";

import { summarizeT3ToolCalls, type T3ToolSummaryCall } from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeT3ToolCalls", () => {
  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: T3ToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeT3ToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 2,
    });
    expect(summarizeT3ToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
    });
  });

  it("counts artifacts by key and says when an artifact call failed", () => {
    expect(
      summarizeT3ToolCalls("artifact-update", [
        completed({ key: "art_1" }, { key: "art_1" }),
        completed({ key: "art_1" }, { key: "art_1" }),
        completed({ key: "art_2" }, { key: "art_2" }),
      ]),
    ).toEqual({ label: "Updated 2 artifacts", failedCount: 0 });
    expect(
      summarizeT3ToolCalls("artifact-create", [
        completed({ path: "notes/a.md" }, { key: "art_3" }),
        completed({ path: "notes/b.md" }, [
          { type: "text", text: JSON.stringify({ _tag: "ArtifactError", code: "already_exists" }) },
        ]),
      ]),
    ).toEqual({ label: "Saved 1 artifact", failedCount: 1 });
    expect(
      summarizeT3ToolCalls("artifact-promote", [
        completed({ attachmentId: "x" }, { isError: true }),
      ]),
    ).toEqual({ label: "Tried to save 1 attachment as an artifact", failedCount: 1 });
    expect(summarizeT3ToolCalls("artifact-list", [completed({}, { items: [] })]).label).toBe(
      "Listed artifacts 1 time",
    );
    expect(
      summarizeT3ToolCalls("artifact-archive", [completed({ key: "art_1" }, { key: "art_1" })]),
    ).toEqual({ label: "Archived 1 artifact", failedCount: 0 });
    expect(
      summarizeT3ToolCalls("artifact-unarchive", [completed({ key: "art_1" }, { isError: true })]),
    ).toEqual({ label: "Tried to unarchive 1 artifact", failedCount: 1 });
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeT3ToolCalls("delegate", [completed({}, failedChild), completed({}, failedChild)]),
    ).toEqual({
      label: "Delegated 1 task",
      failedCount: 0,
    });
    expect(
      summarizeT3ToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked task status 4 times");
    expect(
      summarizeT3ToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 thread",
      failedCount: 0,
    });
  });
});
