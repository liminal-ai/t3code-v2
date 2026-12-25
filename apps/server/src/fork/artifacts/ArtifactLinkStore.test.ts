import { assert, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ArtifactLinkStore from "./ArtifactLinkStore.ts";

const FAMILY = ProjectId.make("family");
const WORK = ProjectId.make("work");
const T1 = ThreadId.make("thread-1");
const T2 = ThreadId.make("thread-2");

const withStore = <A, E>(
  use: (store: ArtifactLinkStore.ArtifactLinkStore["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(ArtifactLinkStore.ArtifactLinkStore, use).pipe(
    Effect.provide(ArtifactLinkStore.layer),
  );

it.layer(SqlitePersistence.layerMemory)("ArtifactLinkStore", (it) => {
  it.effect("creates its tables without a numbered migration, and again harmlessly", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* withStore(() => Effect.void);
      yield* withStore(() => Effect.void);
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE name LIKE 'fork_artifact%' OR name LIKE 'idx_fork_artifact%'
        ORDER BY name
      `;
      expect(tables.map((row) => row.name)).toEqual([
        "fork_artifact_attachments",
        "fork_artifact_config",
        "fork_artifact_projects",
        "idx_fork_artifact_attachments_project",
      ]);
    }),
  );

  it.effect("attaches, lists, follows moves, detaches, and forgets deleted artifacts", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const first = yield* store.attach({
          threadId: T1,
          projectId: FAMILY,
          artifactId: "art_a",
          pinnedPath: "trips/florida.md",
          attachedBy: "agent:Patrick",
        });
        yield* store.attach({
          threadId: T2,
          projectId: FAMILY,
          artifactId: "art_a",
          pinnedPath: "trips/florida.md",
          attachedBy: "user:Lee",
        });
        yield* store.attach({
          threadId: T1,
          projectId: FAMILY,
          artifactId: "art_b",
          pinnedPath: "notes.md",
          attachedBy: "user:Lee",
        });
        yield* store.attach({
          threadId: T1,
          projectId: WORK,
          artifactId: "art_w",
          pinnedPath: "w.md",
          attachedBy: "user:Lee",
        });

        const again = yield* store.attach({
          threadId: T1,
          projectId: FAMILY,
          artifactId: "art_a",
          pinnedPath: "trips/florida.md",
          attachedBy: "user:Lee",
        });
        expect(again.attachedAt).toBe(first.attachedAt);
        expect(again.attachedBy).toBe("agent:Patrick");

        expect(
          (yield* store.listForThread(T1, FAMILY)).map((row) => row.artifactId).toSorted(),
        ).toEqual(["art_a", "art_b"]);
        expect((yield* store.listForThread(T1)).length).toBe(3);
        expect((yield* store.listForProject(FAMILY)).length).toBe(3);

        yield* store.updatePinnedPath(FAMILY, "art_a", "archive/florida.md");
        const moved = (yield* store.listForProject(FAMILY)).filter(
          (row) => row.artifactId === "art_a",
        );
        expect(moved.map((row) => row.pinnedPath)).toEqual([
          "archive/florida.md",
          "archive/florida.md",
        ]);

        expect(yield* store.detach(T1, "art_b")).toBe(true);
        expect(yield* store.detach(T1, "art_b")).toBe(false);

        expect((yield* store.deleteForArtifact(FAMILY, "art_a")).toSorted()).toEqual([T1, T2]);
        expect(yield* store.listForProject(FAMILY)).toEqual([]);
        expect((yield* store.listForProject(WORK)).length).toBe(1);
      }),
    ),
  );

  it.effect("relinks one thread's attachment and keeps when it was first attached", () =>
    withStore((store) =>
      Effect.gen(function* () {
        const original = yield* store.attach({
          threadId: T1,
          projectId: FAMILY,
          artifactId: "art_old",
          pinnedPath: "old.md",
          attachedBy: "user:Lee",
        });
        yield* store.attach({
          threadId: T2,
          projectId: FAMILY,
          artifactId: "art_old",
          pinnedPath: "old.md",
          attachedBy: "user:Lee",
        });
        expect(
          yield* store.relink({
            threadId: T1,
            projectId: FAMILY,
            fromArtifactId: "art_old",
            toArtifactId: "art_new",
            pinnedPath: "new.md",
          }),
        ).toBe(true);
        const t1 = yield* store.listForThread(T1, FAMILY);
        expect(t1.map((row) => [row.artifactId, row.pinnedPath, row.attachedAt])).toEqual([
          ["art_new", "new.md", original.attachedAt],
        ]);
        expect((yield* store.listForThread(T2, FAMILY)).map((row) => row.artifactId)).toEqual([
          "art_old",
        ]);
        expect(
          yield* store.relink({
            threadId: T1,
            projectId: FAMILY,
            fromArtifactId: "art_gone",
            toArtifactId: "art_new",
            pinnedPath: "new.md",
          }),
        ).toBe(false);
        yield* store.deleteForArtifact(FAMILY, "art_old");
        yield* store.deleteForArtifact(FAMILY, "art_new");
      }),
    ),
  );

  it.effect("stores each project's remote and the installation's default org", () =>
    withStore((store) =>
      Effect.gen(function* () {
        expect(yield* store.getProjectRemote(FAMILY)).toBeNull();
        expect(yield* store.getDefaultGithubOrg).toBeNull();
        const remote = {
          projectId: FAMILY,
          remoteUrl: "https://github.com/liminal/family-artifacts.git",
          remoteOwner: "liminal",
          remoteRepo: "family-artifacts",
          remoteBranch: "main",
          visibility: "private" as const,
          lastSyncedAt: null,
          lastSyncError: null,
        };
        yield* store.saveProjectRemote(remote);
        yield* store.saveProjectRemote({ ...remote, lastSyncError: "rejected" });
        const saved = yield* store.getProjectRemote(FAMILY);
        assert(saved !== null);
        expect(saved).toEqual({ ...remote, lastSyncError: "rejected" });
        yield* store.clearProjectRemote(FAMILY);
        expect(yield* store.getProjectRemote(FAMILY)).toBeNull();

        yield* store.setDefaultGithubOrg("liminal-ai");
        expect(yield* store.getDefaultGithubOrg).toBe("liminal-ai");
        yield* store.setDefaultGithubOrg("liminal");
        expect(yield* store.getDefaultGithubOrg).toBe("liminal");
        yield* store.setDefaultGithubOrg(null);
        expect(yield* store.getDefaultGithubOrg).toBeNull();
      }),
    ),
  );
});
