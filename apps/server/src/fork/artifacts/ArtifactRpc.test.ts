import { assert, describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_ARTIFACTS_RPC_SCOPES,
  FORK_ARTIFACTS_WS_METHODS as M,
} from "@t3tools/contracts/fork/artifacts";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import { RPC_REQUIRED_SCOPES } from "../../auth/RpcAuthorization.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as ServerConfig from "../../config.ts";
import { RPC_METHOD_NAMES } from "../../observability/RpcInstrumentation.ts";
import * as ArtifactRpc from "./ArtifactRpc.ts";
import { LEE, PATRICK, makeArtifactStackLayer } from "./Artifacts.testkit.ts";

const FAMILY = ProjectId.make("family");
const THREAD = ThreadId.make("thread-rpc");
const ARTIFACT_METHODS: ReadonlyArray<string> = Object.values(M);

type ArtifactTag = (typeof M)[keyof typeof M];
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, ArtifactTag> =>
      !ARTIFACT_METHODS.includes(tag),
  ),
);

const clientWith = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  RpcTest.makeClient(group).pipe(
    Effect.provide(
      Layer.mergeAll(group.toLayer(ArtifactRpc.wsHandlers), RpcAuthorization.layer(scopes)),
    ),
  );

describe("artifact RPC wiring", () => {
  it("registers every artifact method in the server group, its scopes, and its metrics", () => {
    for (const method of ARTIFACT_METHODS) {
      expect({ method, registered: WsRpcGroup.requests.has(method) }).toEqual({
        method,
        registered: true,
      });
      expect(RPC_METHOD_NAMES.has(method)).toBe(true);
      expect(ArtifactRpc.RPC_AGGREGATES[method as ArtifactTag]).toBe("forkArtifacts");
    }
    expect(Object.keys(ArtifactRpc.RPC_AGGREGATES).toSorted()).toEqual(
      [...ARTIFACT_METHODS].toSorted(),
    );
    for (const [method, scope] of Object.entries(FORK_ARTIFACTS_RPC_SCOPES)) {
      expect({ method, scope: RPC_REQUIRED_SCOPES[method as ArtifactTag] }).toEqual({
        method,
        scope,
      });
    }
    expect(RPC_REQUIRED_SCOPES[M.list]).toBe(AuthOrchestrationReadScope);
    expect(RPC_REQUIRED_SCOPES[M.deliveryGrant]).toBe(AuthOrchestrationReadScope);
    expect(RPC_REQUIRED_SCOPES[M.subscribe]).toBe(AuthOrchestrationReadScope);
    expect(RPC_REQUIRED_SCOPES[M.create]).toBe(AuthOrchestrationOperateScope);
    expect(RPC_REQUIRED_SCOPES[M.present]).toBe(AuthOrchestrationOperateScope);
    expect(RPC_REQUIRED_SCOPES[M.setDefaultGithubOrg]).toBe(AuthSettingsWriteScope);
  });

  it.effect("runs the artifact lifecycle over RPC and streams changed and present events", () =>
    Effect.gen(function* () {
      const client = yield* clientWith([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const events = yield* client[M.subscribe]({ projectId: FAMILY }).pipe(
        Stream.take(9),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      // A full round trip through the server, so the subscription above is listening first.
      expect((yield* client[M.list]({ projectId: FAMILY, scope: "project" })).items).toEqual([]);

      const note = yield* client[M.create]({
        projectId: FAMILY,
        path: "trips/packing.md",
        content: "# Packing\n",
        actor: PATRICK,
      });
      assert(note.artifactId !== null);
      expect(note).toMatchObject({ path: "trips/packing.md", title: "Packing", kind: "markdown" });

      const read = yield* client[M.get]({ projectId: FAMILY, key: note.key });
      expect(read.content).toBe("# Packing\n");

      const updated = yield* client[M.update]({
        projectId: FAMILY,
        key: note.key,
        content: "# Packing\n\n- hat\n",
        actor: LEE,
      });
      expect(updated.revision).not.toBe(note.revision);
      expect(yield* client[M.history]({ projectId: FAMILY, key: note.key })).toHaveLength(2);

      const moved = yield* client[M.move]({
        projectId: FAMILY,
        key: note.key,
        toPath: "trips/florida/packing.md",
        actor: LEE,
      });
      expect(moved.moved).toEqual([
        {
          artifactId: note.artifactId,
          fromPath: "trips/packing.md",
          toPath: "trips/florida/packing.md",
        },
      ]);

      const attached = yield* client[M.attach]({
        projectId: FAMILY,
        threadId: THREAD,
        key: note.key,
        actor: LEE,
      });
      expect(attached.attachedThreadIds).toEqual([THREAD]);
      const threadList = yield* client[M.list]({
        projectId: FAMILY,
        scope: "thread",
        threadId: THREAD,
      });
      expect(threadList.items.map((item) => item.path)).toEqual(["trips/florida/packing.md"]);

      const grant = yield* client[M.deliveryGrant]({ projectId: FAMILY, key: note.key });
      expect(grant.entryFileName).toBe("packing.md");
      expect(grant.relativeUrl).toMatch(/^\/api\/artifacts\/serve\/[^/]+\/packing\.md$/);

      const presented = yield* client[M.present]({
        projectId: FAMILY,
        threadId: THREAD,
        key: note.key,
        presentedBy: PATRICK,
      });
      expect(presented).toMatchObject({ type: "present", path: "trips/florida/packing.md" });

      const replacement = yield* client[M.create]({
        projectId: FAMILY,
        path: "trips/florida/packing-v2.md",
        content: "# Packing v2\n",
        actor: PATRICK,
      });
      yield* fs.remove(
        path.join(config.artifactsDir, "projects", FAMILY, "trips", "florida", "packing.md"),
      );
      const relinked = yield* client[M.relink]({
        projectId: FAMILY,
        threadId: THREAD,
        fromArtifactId: note.artifactId,
        toKey: replacement.key,
        actor: LEE,
      });
      expect(relinked).toMatchObject({
        path: "trips/florida/packing-v2.md",
        attachedThreadIds: [THREAD],
      });

      expect(
        yield* client[M.detach]({ projectId: FAMILY, threadId: THREAD, key: replacement.key }),
      ).toEqual({ detached: true });
      const deleted = yield* client[M.delete]({
        projectId: FAMILY,
        key: replacement.key,
        actor: LEE,
      });
      expect(deleted.deletedPath).toBe("trips/florida/packing-v2.md");

      expect(yield* client[M.getRemote]({ projectId: FAMILY })).toMatchObject({
        remoteUrl: null,
        remoteBranch: "main",
      });

      const received = yield* Fiber.join(events);
      expect(
        received.map((event) =>
          event.type === "changed" ? `changed:${event.reason}` : event.type,
        ),
      ).toEqual([
        "changed:created",
        "changed:updated",
        "changed:moved",
        "changed:attached",
        "present",
        "changed:created",
        "changed:relinked",
        "changed:detached",
        "changed:deleted",
      ]);
    }).pipe(Effect.provide(makeArtifactStackLayer())),
  );

  it.effect("refuses mutations and settings writes to sessions without their scope", () =>
    Effect.gen(function* () {
      const reader = yield* clientWith([AuthOrchestrationReadScope]);
      expect((yield* reader[M.list]({ projectId: FAMILY, scope: "project" })).items).toEqual([]);
      expect(
        yield* reader[M.create]({
          projectId: FAMILY,
          path: "denied.md",
          content: "no",
          actor: PATRICK,
        }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
      const operator = yield* clientWith([
        AuthOrchestrationReadScope,
        AuthOrchestrationOperateScope,
      ]);
      expect(
        yield* operator[M.setDefaultGithubOrg]({ org: "liminal-ai" }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthSettingsWriteScope,
      });
      const admin = yield* clientWith([AuthOrchestrationReadScope, AuthSettingsWriteScope]);
      expect(yield* admin[M.setDefaultGithubOrg]({ org: "liminal-ai" })).toEqual({
        defaultGithubOrg: "liminal-ai",
      });
    }).pipe(Effect.provide(makeArtifactStackLayer())),
  );

  it.effect("answers with an error when the server has no artifact library", () =>
    Effect.gen(function* () {
      const client = yield* clientWith([AuthOrchestrationReadScope]);
      expect(
        yield* client[M.list]({ projectId: FAMILY, scope: "project" }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "ArtifactError",
        message: "Artifacts are not available on this server.",
      });
      expect(yield* client[M.subscribe]({}).pipe(Stream.runCollect, Effect.flip)).toMatchObject({
        _tag: "ArtifactError",
      });
    }),
  );
});
