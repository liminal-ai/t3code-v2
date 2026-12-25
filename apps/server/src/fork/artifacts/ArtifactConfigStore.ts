import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ArtifactError } from "@t3tools/contracts/fork/artifacts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { toStorageError } from "./ArtifactPaths.ts";

export interface ArtifactProjectRemote {
  readonly projectId: ProjectId;
  readonly remoteUrl: string | null;
  readonly remoteOwner: string | null;
  readonly remoteRepo: string | null;
  readonly remoteBranch: string;
  readonly visibility: "private" | null;
  readonly lastSyncedAt: string | null;
  readonly lastSyncError: string | null;
}

type Result<A> = Effect.Effect<A, ArtifactError>;

export class ArtifactConfigStore extends Context.Service<
  ArtifactConfigStore,
  {
    readonly getProjectRemote: (projectId: ProjectId) => Result<ArtifactProjectRemote | null>;
    readonly saveProjectRemote: (remote: ArtifactProjectRemote) => Result<void>;
    readonly clearProjectRemote: (projectId: ProjectId) => Result<void>;
    readonly getDefaultGithubOrg: Result<string | null>;
    readonly setDefaultGithubOrg: (org: string | null) => Result<void>;
  }
>()("t3/fork/artifacts/ArtifactConfigStore") {}

interface ProjectRow {
  readonly project_id: string;
  readonly remote_url: string | null;
  readonly remote_owner: string | null;
  readonly remote_repo: string | null;
  readonly remote_branch: string;
  readonly visibility: string | null;
  readonly last_synced_at: string | null;
  readonly last_sync_error: string | null;
}

const DEFAULT_ORG_KEY = "defaultGithubOrg";
const OrgJson = Schema.fromJsonString(Schema.NullOr(Schema.String));
const decodeOrg = Schema.decodeEffect(OrgJson);
const encodeOrg = Schema.encodeEffect(OrgJson);

const storeError = toStorageError("The artifact config store failed");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = Effect.map(DateTime.now, DateTime.formatIso);

  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS fork_artifact_projects (
            project_id TEXT PRIMARY KEY,
            remote_url TEXT,
            remote_owner TEXT,
            remote_repo TEXT,
            remote_branch TEXT NOT NULL DEFAULT 'main',
            visibility TEXT,
            last_synced_at TEXT,
            last_sync_error TEXT,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS fork_artifact_config (
            config_key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("fork-artifacts.store-not-created", {
          retried: "at the next start",
          cause,
        }),
      ),
    );

  const getProjectRemote = Effect.fn("ArtifactConfigStore.getProjectRemote")(function* (
    projectId: ProjectId,
  ) {
    const rows = yield* sql<ProjectRow>`
      SELECT * FROM fork_artifact_projects WHERE project_id = ${projectId}
    `;
    const row = rows[0];
    if (row === undefined) return null;
    return {
      projectId: row.project_id as ProjectId,
      remoteUrl: row.remote_url,
      remoteOwner: row.remote_owner,
      remoteRepo: row.remote_repo,
      remoteBranch: row.remote_branch,
      visibility: row.visibility === "private" ? "private" : null,
      lastSyncedAt: row.last_synced_at,
      lastSyncError: row.last_sync_error,
    } satisfies ArtifactProjectRemote;
  }, Effect.mapError(storeError));

  const saveProjectRemote = Effect.fn("ArtifactConfigStore.saveProjectRemote")(function* (
    remote: ArtifactProjectRemote,
  ) {
    const updatedAt = yield* now;
    yield* sql`
      INSERT INTO fork_artifact_projects (project_id, remote_url, remote_owner, remote_repo,
        remote_branch, visibility, last_synced_at, last_sync_error, updated_at)
      VALUES (${remote.projectId}, ${remote.remoteUrl}, ${remote.remoteOwner}, ${remote.remoteRepo},
        ${remote.remoteBranch}, ${remote.visibility}, ${remote.lastSyncedAt},
        ${remote.lastSyncError}, ${updatedAt})
      ON CONFLICT (project_id) DO UPDATE SET
        remote_url = excluded.remote_url,
        remote_owner = excluded.remote_owner,
        remote_repo = excluded.remote_repo,
        remote_branch = excluded.remote_branch,
        visibility = excluded.visibility,
        last_synced_at = excluded.last_synced_at,
        last_sync_error = excluded.last_sync_error,
        updated_at = excluded.updated_at
    `;
  }, Effect.mapError(storeError));

  const clearProjectRemote = Effect.fn("ArtifactConfigStore.clearProjectRemote")(function* (
    projectId: ProjectId,
  ) {
    yield* sql`DELETE FROM fork_artifact_projects WHERE project_id = ${projectId}`;
  }, Effect.mapError(storeError));

  const getDefaultGithubOrg = sql<{ readonly value_json: string }>`
    SELECT value_json FROM fork_artifact_config WHERE config_key = ${DEFAULT_ORG_KEY}
  `.pipe(
    Effect.flatMap((rows) =>
      rows[0] === undefined ? Effect.succeed(null) : decodeOrg(rows[0].value_json),
    ),
    Effect.mapError(storeError),
  );

  const setDefaultGithubOrg = Effect.fn("ArtifactConfigStore.setDefaultGithubOrg")(function* (
    org: string | null,
  ) {
    if (org === null) {
      yield* sql`DELETE FROM fork_artifact_config WHERE config_key = ${DEFAULT_ORG_KEY}`;
      return;
    }
    const updatedAt = yield* now;
    yield* sql`
      INSERT INTO fork_artifact_config (config_key, value_json, updated_at)
      VALUES (${DEFAULT_ORG_KEY}, ${yield* encodeOrg(org)}, ${updatedAt})
      ON CONFLICT (config_key)
      DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `;
  }, Effect.mapError(storeError));

  return ArtifactConfigStore.of({
    getProjectRemote,
    saveProjectRemote,
    clearProjectRemote,
    getDefaultGithubOrg,
    setDefaultGithubOrg,
  });
});

export const layer = Layer.effect(ArtifactConfigStore, make);
