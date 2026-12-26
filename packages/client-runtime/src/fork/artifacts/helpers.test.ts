import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ArtifactError,
  type ArtifactListResult,
  type ArtifactPresentEvent,
  type ArtifactSummary,
} from "@t3tools/contracts/fork/artifacts";
import { describe, expect, it } from "vite-plus/test";

import {
  ArtifactRequestError,
  canPresent,
  listAllPages,
  toArtifactRequestError,
  uploadQuery,
} from "./helpers.ts";

const PROJECT = ProjectId.make("project-client");

const summary = (path: string): ArtifactSummary => ({
  key: `path:${path}`,
  artifactId: null,
  projectId: PROJECT,
  path,
  folder: "notes",
  title: path,
  description: null,
  kind: "markdown",
  mimeType: "text/markdown",
  sizeBytes: 0,
  updatedAt: "2026-12-20T12:00:00.000Z",
  revision: "a".repeat(40),
  viewerPath: `/artifacts/${PROJECT}/${path}`,
  directPath: `/api/artifacts/direct/${PROJECT}/${path}`,
});

describe("listAllPages", () => {
  it("follows every cursor, so a large library is never cut at one page", async () => {
    const items = Array.from({ length: 5 }, (_, index) => summary(`notes/${index}.md`));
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

  it("stops at a single page that has no next cursor", async () => {
    const listed = await listAllPages(async () => ({
      items: [summary("notes/only.md")],
      nextCursor: null,
      totalCount: 1,
    }));
    expect(listed).toEqual({ items: [summary("notes/only.md")], nextCursor: null, totalCount: 1 });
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

  it("passes a request error through unchanged", () => {
    const refusal = new ArtifactRequestError({ code: "not_found", message: "Gone." });
    expect(toArtifactRequestError(refusal)).toBe(refusal);
  });

  it("reads anything else as a server that could not be reached", () => {
    expect(toArtifactRequestError(new Error("socket closed"))).toMatchObject({
      code: "unavailable",
      message: "socket closed",
    });
    expect(toArtifactRequestError(new Error(""))).toMatchObject({
      code: "unavailable",
      message: "The server could not be reached.",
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

  it("sends the crediting thread and leaves out options that are not set", () => {
    const query = uploadQuery({
      projectId: ProjectId.make("mcp:6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b"),
      path: "notes/a b.md",
      description: "",
      extractZip: false,
      threadId: ThreadId.make("thread-1"),
    });
    expect(Object.fromEntries(query)).toEqual({
      projectId: "mcp:6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b",
      path: "notes/a b.md",
      threadId: "thread-1",
    });
  });
});

describe("canPresent", () => {
  const ENVIRONMENT = EnvironmentId.make("environment-artifacts");
  const PATRICK = ThreadId.make("thread-patrick");
  const present = (threadId = PATRICK): Pick<ArtifactPresentEvent, "threadId"> => ({ threadId });
  const onPatrick = {
    open: false,
    foregroundThread: { environmentId: ENVIRONMENT, threadId: PATRICK },
  };

  it("opens over the thread on screen while the app is visible", () => {
    expect(canPresent(onPatrick, ENVIRONMENT, present(), true)).toBe(true);
  });

  it("does nothing while the app is hidden", () => {
    expect(canPresent(onPatrick, ENVIRONMENT, present(), false)).toBe(false);
  });

  it("does nothing for another thread, another environment, or no thread on screen", () => {
    expect(canPresent(onPatrick, ENVIRONMENT, present(ThreadId.make("thread-other")), true)).toBe(
      false,
    );
    expect(canPresent(onPatrick, EnvironmentId.make("environment-other"), present(), true)).toBe(
      false,
    );
    expect(canPresent({ open: false, foregroundThread: null }, ENVIRONMENT, present(), true)).toBe(
      false,
    );
  });

  it("never opens over a library that is already open", () => {
    expect(canPresent({ ...onPatrick, open: true }, ENVIRONMENT, present(), true)).toBe(false);
  });
});
