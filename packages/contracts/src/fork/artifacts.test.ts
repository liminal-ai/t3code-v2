import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "../auth.ts";
import {
  ArtifactError,
  ArtifactEvent,
  ArtifactListInput,
  ArtifactSubscribeInput,
  ArtifactSummary,
  FORK_ARTIFACTS_RPCS,
  FORK_ARTIFACTS_RPC_SCOPES,
  FORK_ARTIFACTS_WS_METHODS,
  artifactDirectPath,
  artifactViewerPath,
  decodeArtifactPathSegments,
  encodeArtifactPathSegments,
} from "./artifacts.ts";

const decodeListInput = Schema.decodeUnknownExit(ArtifactListInput);
const decodeEvent = Schema.decodeUnknownSync(ArtifactEvent);
const decodeSummary = Schema.decodeUnknownExit(ArtifactSummary);

describe("artifact links", () => {
  it("encodes an mcp:<uuid> project id as one path segment", () => {
    const uuid = "6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b";
    expect(artifactViewerPath(`mcp:${uuid}`, "notes/plan.md", "art_1")).toBe(
      `/artifacts/mcp%3A${uuid}/notes/plan.md?id=art_1`,
    );
    expect(artifactDirectPath(`mcp:${uuid}`, "sites/trip")).toBe(
      `/api/artifacts/direct/mcp%3A${uuid}/sites/trip`,
    );
  });

  it("encodes each path segment and keeps the slashes between them", () => {
    expect(encodeArtifactPathSegments("trips/florida trip/100% done?.md")).toBe(
      "trips/florida%20trip/100%25%20done%3F.md",
    );
    expect(encodeArtifactPathSegments("a#b/c&d")).toBe("a%23b/c%26d");
  });

  it("round-trips unicode, reserved, and percent characters", () => {
    for (const path of [
      "trips/florida/packing-checklist.md",
      "notes/été/résumé #2.md",
      "a/b%20c/d?e=f&g",
      "emoji/🌴 beach.png",
    ]) {
      expect(decodeArtifactPathSegments(encodeArtifactPathSegments(path))).toBe(path);
    }
  });

  it("builds viewer and direct paths from the project id and relative path", () => {
    expect(artifactViewerPath("family", "trips/florida/trip-companion")).toBe(
      "/artifacts/family/trips/florida/trip-companion",
    );
    expect(artifactDirectPath("family", "trips/florida/packing list.md")).toBe(
      "/api/artifacts/direct/family/trips/florida/packing%20list.md",
    );
    expect(artifactViewerPath("a/b", "x.md")).toBe("/artifacts/a%2Fb/x.md");
  });

  it("pins the link to an artifact id when there is one", () => {
    const id = "art_0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(artifactDirectPath("family", "notes/a b.md", id)).toBe(
      `/api/artifacts/direct/family/notes/a%20b.md?id=${id}`,
    );
    expect(artifactViewerPath("family", "trips/site", id)).toBe(
      `/artifacts/family/trips/site?id=${id}`,
    );
    expect(artifactDirectPath("family", "x.md", "a&b=c")).toBe(
      "/api/artifacts/direct/family/x.md?id=a%26b%3Dc",
    );
    expect(artifactDirectPath("family", "x.md", null)).toBe("/api/artifacts/direct/family/x.md");
  });
});

describe("artifact schemas", () => {
  it("bounds the list limit to 1 through 500", () => {
    const base = { projectId: "family" };
    expect(decodeListInput({ ...base, limit: 500 })._tag).toBe("Success");
    expect(decodeListInput({ ...base, limit: 501 })._tag).toBe("Failure");
    expect(decodeListInput({ ...base, limit: 0 })._tag).toBe("Failure");
  });

  it("lists active, archived, or all artifacts and nothing else", () => {
    const base = { projectId: "family" };
    for (const status of ["active", "archived", "all"]) {
      expect(decodeListInput({ ...base, status })._tag).toBe("Success");
    }
    expect(decodeListInput({ ...base, status: "deleted" })._tag).toBe("Failure");
  });

  it("accepts a site summary with its file count and entry path", () => {
    const summary = {
      key: "art_1",
      artifactId: "art_1",
      projectId: "family",
      path: "trips/florida/trip-companion",
      folder: "trips/florida",
      title: "Trip Companion",
      description: null,
      kind: "site",
      mimeType: "text/html",
      sizeBytes: 2048,
      fileCount: 4,
      entryPath: "trips/florida/trip-companion/index.html",
      updatedAt: "2026-12-24T00:00:00.000Z",
      revision: "dirty:0123456789abcdef",
      createdByThreadId: "thread-1",
      viewerPath: artifactViewerPath("family", "trips/florida/trip-companion", "art_1"),
      directPath: artifactDirectPath("family", "trips/florida/trip-companion", "art_1"),
    };
    expect(decodeSummary(summary)._tag).toBe("Success");
    expect(decodeSummary({ ...summary, kind: "folder" })._tag).toBe("Failure");
    expect(decodeSummary({ ...summary, revision: null })._tag).toBe("Failure");
    expect(decodeSummary({ ...summary, archivedAt: "2026-12-25T00:00:00.000Z" })._tag).toBe(
      "Success",
    );
    expect(decodeSummary({ ...summary, archivedAt: null })._tag).toBe("Failure");
  });

  it("decodes both changed and present events", () => {
    expect(
      decodeEvent({ type: "changed", projectId: "family", reason: "moved", path: "a.md" }),
    ).toEqual({ type: "changed", projectId: "family", reason: "moved", path: "a.md" });
    const present = {
      type: "present",
      projectId: "family",
      threadId: "thread-1",
      artifactKey: "art_1",
      path: "a.md",
      title: "A",
      kind: "markdown",
      presentedBy: { kind: "agent", label: "Patrick", threadId: "thread-1" },
      requestedAt: "2026-12-24T00:00:00.000Z",
    };
    for (const reason of ["archived", "unarchived"]) {
      expect(decodeEvent({ type: "changed", projectId: "family", reason }).type).toBe("changed");
    }
    expect(decodeEvent(present)).toEqual(present);
    expect(() => decodeEvent({ ...present, type: "shown" })).toThrow();
  });

  it("carries the current revision and content on a conflict", () => {
    const error = new ArtifactError({
      code: "revision_conflict",
      message: "Changed since you read it.",
      currentRevision: "abc1234",
      currentContent: "# New",
    });
    expect(error._tag).toBe("ArtifactError");
    expect(error.code).toBe("revision_conflict");
    expect(error.currentRevision).toBe("abc1234");
  });
});

describe("artifact rpc surface", () => {
  it("defines one rpc and one scope per method", () => {
    const methods = Object.values(FORK_ARTIFACTS_WS_METHODS);
    expect(FORK_ARTIFACTS_RPCS.map((rpc) => rpc._tag).toSorted()).toEqual(methods.toSorted());
    expect(Object.keys(FORK_ARTIFACTS_RPC_SCOPES).toSorted()).toEqual(methods.toSorted());
  });

  it("reads with the read scope, mutates with operate, and sets the org with settings write", () => {
    const reads = ["list", "get", "history", "deliveryGrant", "getRemote", "subscribe"] as const;
    for (const method of reads) {
      expect(FORK_ARTIFACTS_RPC_SCOPES[FORK_ARTIFACTS_WS_METHODS[method]]).toBe(
        AuthOrchestrationReadScope,
      );
    }
    expect(FORK_ARTIFACTS_RPC_SCOPES[FORK_ARTIFACTS_WS_METHODS.setDefaultGithubOrg]).toBe(
      AuthSettingsWriteScope,
    );
    const mutations = Object.keys(FORK_ARTIFACTS_WS_METHODS).filter(
      (method) => !(reads as ReadonlyArray<string>).includes(method),
    );
    for (const method of mutations.filter((name) => name !== "setDefaultGithubOrg")) {
      expect(
        FORK_ARTIFACTS_RPC_SCOPES[
          FORK_ARTIFACTS_WS_METHODS[method as keyof typeof FORK_ARTIFACTS_WS_METHODS]
        ],
      ).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("asks for and decodes the subscribe ready event", () => {
    const decodeSubscribe = Schema.decodeUnknownSync(ArtifactSubscribeInput);
    expect(decodeSubscribe({})).toEqual({});
    expect(decodeSubscribe({ projectId: "family", includeReady: true })).toEqual({
      projectId: "family",
      includeReady: true,
    });
    expect(decodeEvent({ type: "ready" })).toEqual({ type: "ready" });
  });

  it("streams subscribe events", () => {
    const subscribe = FORK_ARTIFACTS_RPCS.find(
      (rpc) => rpc._tag === FORK_ARTIFACTS_WS_METHODS.subscribe,
    );
    expect(subscribe !== undefined && RpcSchema.isStreamSchema(subscribe.successSchema)).toBe(true);
    const list = FORK_ARTIFACTS_RPCS.find((rpc) => rpc._tag === FORK_ARTIFACTS_WS_METHODS.list);
    expect(list !== undefined && RpcSchema.isStreamSchema(list.successSchema)).toBe(false);
  });
});
