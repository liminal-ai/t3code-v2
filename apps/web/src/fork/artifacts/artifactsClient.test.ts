import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ArtifactError, type ArtifactListResult } from "@t3tools/contracts/fork/artifacts";
import { describe, expect, it } from "vite-plus/test";

import { createFakeArtifactsClient } from "./artifacts.testkit";
import { listAllPages, toArtifactRequestError, uploadQuery } from "./artifactsClient";

const PROJECT = ProjectId.make("project-client");

describe("listAllPages", () => {
  it("follows every cursor, so a large library is never cut at one page", async () => {
    const { client } = createFakeArtifactsClient(
      Array.from({ length: 5 }, (_, index) => ({ path: `notes/${index}.md` })),
      PROJECT,
    );
    const { items } = await client.list(PROJECT);
    const cursors: Array<string | null> = [];
    const pages: Record<string, ArtifactListResult> = {
      first: { items: items.slice(0, 2), nextCursor: "b", totalCount: 5 },
      b: { items: items.slice(2, 4), nextCursor: "c", totalCount: 5 },
      c: { items: items.slice(4), nextCursor: null, totalCount: 5 },
    };
    const listed = await listAllPages(async (cursor) => {
      cursors.push(cursor);
      return pages[cursor ?? "first"]!;
    });
    expect(cursors).toEqual([null, "b", "c"]);
    expect(listed.items.map((item) => item.path)).toEqual(items.map((item) => item.path));
    expect(listed).toMatchObject({ nextCursor: null, totalCount: 5 });
  });
});

describe("toArtifactRequestError", () => {
  it("keeps the server's code and the revision a conflict reports", () => {
    const refusal = toArtifactRequestError(
      new ArtifactError({
        code: "revision_conflict",
        message: "Changed since you read it.",
        currentRevision: "abc1234",
      }),
    );
    expect(refusal._tag).toBe("ArtifactRequestError");
    expect([refusal.code, refusal.message, refusal.currentRevision]).toEqual([
      "revision_conflict",
      "Changed since you read it.",
      "abc1234",
    ]);
  });

  it("reads anything else as a server that could not be reached", () => {
    expect(toArtifactRequestError(new Error("socket closed"))).toMatchObject({
      code: "unavailable",
      message: "socket closed",
    });
    expect(toArtifactRequestError("??").code).toBe("unavailable");
  });
});

describe("uploadQuery", () => {
  it("names the project, path, and options the upload route reads", () => {
    const query = uploadQuery({
      projectId: PROJECT,
      path: "sites/companion",
      title: "Trip Companion",
      extractZip: true,
    });
    expect(Object.fromEntries(query)).toEqual({
      projectId: "project-client",
      path: "sites/companion",
      title: "Trip Companion",
      extractZip: "1",
    });
  });
});

describe("the client contract", () => {
  it("refuses a save against a revision that moved, with the current one", async () => {
    const fake = createFakeArtifactsClient(
      [{ path: "notes/plan.md", content: "- [ ] a" }],
      PROJECT,
    );
    const read = await fake.client.get({ projectId: PROJECT, key: "art_notes_plan_md" });
    fake.editElsewhere("art_notes_plan_md", "- [x] a");
    const refusal = await fake.client
      .update({
        projectId: PROJECT,
        key: "art_notes_plan_md",
        content: "- [ ] a\n- [ ] b",
        expectedRevision: read.revision,
        actor: { kind: "user", label: "User" },
      })
      .catch(toArtifactRequestError);
    expect(refusal).toMatchObject({
      code: "revision_conflict",
      currentRevision: fake.summary("art_notes_plan_md").revision,
    });
  });
});
