import { describe, expect, it } from "vite-plus/test";

import { nextBoatDraftChoice } from "./boatDraft";

const kept = {
  existing: { templateId: "node" },
  projectChanged: false,
  envMode: "worktree",
  worktreePath: null,
} as const;

describe("a draft's Boat choice", () => {
  it("stays through a change of base branch, and follows an explicit pick", () => {
    expect(nextBoatDraftChoice(kept)).toEqual({ templateId: "node" });
    expect(nextBoatDraftChoice({ ...kept, chosen: { templateId: "browser" } })).toEqual({
      templateId: "browser",
    });
    expect(nextBoatDraftChoice({ ...kept, chosen: null })).toBeUndefined();
  });

  it.each([
    ["the local checkout", { envMode: "local" as const }],
    ["an existing worktree", { worktreePath: "/worktrees/other" }],
    ["another project", { projectChanged: true }],
  ])("is dropped for %s", (_workspace, change) => {
    expect(nextBoatDraftChoice({ ...kept, ...change })).toBeUndefined();
  });

  it("is never there by default", () => {
    expect(nextBoatDraftChoice({ ...kept, existing: undefined })).toBeUndefined();
  });
});
