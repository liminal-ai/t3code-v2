import { assert, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ArtifactConfigStore from "./ArtifactConfigStore.ts";

const FAMILY = ProjectId.make("family");
const WORK = ProjectId.make("work");

const withStore = <A, E>(
  use: (store: ArtifactConfigStore.ArtifactConfigStore["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.flatMap(ArtifactConfigStore.ArtifactConfigStore, use).pipe(
    Effect.provide(ArtifactConfigStore.layer),
  );

it.layer(SqlitePersistence.layerMemory)("ArtifactConfigStore", (it) => {
  it.effect("creates only its two tables without a numbered migration, and again harmlessly", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* withStore(() => Effect.void);
      yield* withStore(() => Effect.void);
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE name LIKE 'fork_artifact%' OR name LIKE 'idx_fork_artifact%'
        ORDER BY name
      `;
      expect(tables.map((row) => row.name)).toEqual([
        "fork_artifact_config",
        "fork_artifact_projects",
      ]);
    }),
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
        yield* store.saveProjectRemote({ ...remote, projectId: WORK, remoteRepo: "work" });
        const saved = yield* store.getProjectRemote(FAMILY);
        assert(saved !== null);
        expect(saved).toEqual({ ...remote, lastSyncError: "rejected" });
        yield* store.clearProjectRemote(FAMILY);
        expect(yield* store.getProjectRemote(FAMILY)).toBeNull();
        expect((yield* store.getProjectRemote(WORK))?.remoteRepo).toBe("work");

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
