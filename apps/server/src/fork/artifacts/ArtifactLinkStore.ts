import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ArtifactError } from "@t3tools/contracts/fork/artifacts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { toStorageError } from "./ArtifactPaths.ts";

export interface ArtifactAttachment {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly artifactId: string;
  /** Where the artifact was when T3 last saw it; it follows T3 moves. */
  readonly pinnedPath: string;
  readonly attachedAt: string;
  readonly attachedBy: string;
}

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

export class ArtifactLinkStore extends Context.Service<
  ArtifactLinkStore,
  {
    readonly attach: (input: Omit<ArtifactAttachment, "attachedAt">) => Result<ArtifactAttachment>;
    readonly detach: (threadId: ThreadId, artifactId: string) => Result<boolean>;
    readonly listForThread: (
      threadId: ThreadId,
      projectId?: ProjectId,
    ) => Result<ReadonlyArray<ArtifactAttachment>>;
    readonly listForProject: (projectId: ProjectId) => Result<ReadonlyArray<ArtifactAttachment>>;
    readonly updatePinnedPath: (
      projectId: ProjectId,
      artifactId: string,
      pinnedPath: string,
    ) => Result<void>;
    readonly deleteForArtifact: (
      projectId: ProjectId,
      artifactId: string,
    ) => Result<ReadonlyArray<ThreadId>>;
    /** Points one thread's attachment at another artifact, keeping when it was first attached. */
    readonly relink: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly fromArtifactId: string;
      readonly toArtifactId: string;
      readonly pinnedPath: string;
    }) => Result<boolean>;
    readonly getProjectRemote: (projectId: ProjectId) => Result<ArtifactProjectRemote | null>;
    readonly saveProjectRemote: (remote: ArtifactProjectRemote) => Result<void>;
    readonly clearProjectRemote: (projectId: ProjectId) => Result<void>;
    readonly getDefaultGithubOrg: Result<string | null>;
    readonly setDefaultGithubOrg: (org: string | null) => Result<void>;
  }
>()("t3/fork/artifacts/ArtifactLinkStore") {}

interface AttachmentRow {
  readonly thread_id: string;
  readonly project_id: string;
  readonly artifact_id: string;
  readonly pinned_path: string;
  readonly attached_at: string;
  readonly attached_by: string;
}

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

const toAttachment = (row: AttachmentRow): ArtifactAttachment => ({
  threadId: row.thread_id as ThreadId,
  projectId: row.project_id as ProjectId,
  artifactId: row.artifact_id,
  pinnedPath: row.pinned_path,
  attachedAt: row.attached_at,
  attachedBy: row.attached_by,
});

const DEFAULT_ORG_KEY = "defaultGithubOrg";
const OrgJson = Schema.fromJsonString(Schema.NullOr(Schema.String));
const decodeOrg = Schema.decodeEffect(OrgJson);
const encodeOrg = Schema.encodeEffect(OrgJson);

const storeError = toStorageError("The artifact link store failed");

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = Effect.map(DateTime.now, DateTime.formatIso);

  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`
          CREATE TABLE IF NOT EXISTS fork_artifact_attachments (
            thread_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            artifact_id TEXT NOT NULL,
            pinned_path TEXT NOT NULL,
            attached_at TEXT NOT NULL,
            attached_by TEXT NOT NULL,
            PRIMARY KEY (thread_id, artifact_id)
          )
        `;
        yield* sql`
          CREATE INDEX IF NOT EXISTS idx_fork_artifact_attachments_project
          ON fork_artifact_attachments (project_id, artifact_id)
        `;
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

  const attachmentById = (threadId: ThreadId, artifactId: string) =>
    sql<AttachmentRow>`
      SELECT * FROM fork_artifact_attachments
      WHERE thread_id = ${threadId} AND artifact_id = ${artifactId}
    `.pipe(Effect.map((rows) => rows[0]));

  const attach = Effect.fn("ArtifactLinkStore.attach")(function* (
    input: Omit<ArtifactAttachment, "attachedAt">,
  ) {
    const attachedAt = yield* now;
    yield* sql`
      INSERT INTO fork_artifact_attachments
        (thread_id, project_id, artifact_id, pinned_path, attached_at, attached_by)
      VALUES (${input.threadId}, ${input.projectId}, ${input.artifactId}, ${input.pinnedPath},
        ${attachedAt}, ${input.attachedBy})
      ON CONFLICT (thread_id, artifact_id) DO UPDATE SET pinned_path = excluded.pinned_path
    `;
    const row = yield* attachmentById(input.threadId, input.artifactId);
    return row === undefined ? { ...input, attachedAt } : toAttachment(row);
  }, Effect.mapError(storeError));

  const detach = Effect.fn("ArtifactLinkStore.detach")(function* (
    threadId: ThreadId,
    artifactId: string,
  ) {
    const existing = yield* attachmentById(threadId, artifactId);
    if (existing === undefined) return false;
    yield* sql`
      DELETE FROM fork_artifact_attachments
      WHERE thread_id = ${threadId} AND artifact_id = ${artifactId}
    `;
    return true;
  }, Effect.mapError(storeError));

  const listForThread = Effect.fn("ArtifactLinkStore.listForThread")(function* (
    threadId: ThreadId,
    projectId?: ProjectId,
  ) {
    const rows = yield* projectId === undefined
      ? sql<AttachmentRow>`
          SELECT * FROM fork_artifact_attachments WHERE thread_id = ${threadId}
          ORDER BY attached_at, artifact_id
        `
      : sql<AttachmentRow>`
          SELECT * FROM fork_artifact_attachments
          WHERE thread_id = ${threadId} AND project_id = ${projectId}
          ORDER BY attached_at, artifact_id
        `;
    return rows.map(toAttachment);
  }, Effect.mapError(storeError));

  const listForProject = Effect.fn("ArtifactLinkStore.listForProject")(function* (
    projectId: ProjectId,
  ) {
    const rows = yield* sql<AttachmentRow>`
      SELECT * FROM fork_artifact_attachments WHERE project_id = ${projectId}
      ORDER BY attached_at, thread_id, artifact_id
    `;
    return rows.map(toAttachment);
  }, Effect.mapError(storeError));

  const updatePinnedPath = Effect.fn("ArtifactLinkStore.updatePinnedPath")(function* (
    projectId: ProjectId,
    artifactId: string,
    pinnedPath: string,
  ) {
    yield* sql`
      UPDATE fork_artifact_attachments SET pinned_path = ${pinnedPath}
      WHERE project_id = ${projectId} AND artifact_id = ${artifactId}
    `;
  }, Effect.mapError(storeError));

  const deleteForArtifact = Effect.fn("ArtifactLinkStore.deleteForArtifact")(function* (
    projectId: ProjectId,
    artifactId: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM fork_artifact_attachments
          WHERE project_id = ${projectId} AND artifact_id = ${artifactId}
          ORDER BY thread_id
        `;
        yield* sql`
          DELETE FROM fork_artifact_attachments
          WHERE project_id = ${projectId} AND artifact_id = ${artifactId}
        `;
        return rows.map((row) => row.thread_id as ThreadId);
      }),
    );
  }, Effect.mapError(storeError));

  const relink = Effect.fn("ArtifactLinkStore.relink")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly fromArtifactId: string;
    readonly toArtifactId: string;
    readonly pinnedPath: string;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const from = yield* attachmentById(input.threadId, input.fromArtifactId);
        if (from === undefined) return false;
        yield* sql`
          DELETE FROM fork_artifact_attachments
          WHERE thread_id = ${input.threadId} AND artifact_id = ${input.fromArtifactId}
        `;
        yield* sql`
          INSERT INTO fork_artifact_attachments
            (thread_id, project_id, artifact_id, pinned_path, attached_at, attached_by)
          VALUES (${input.threadId}, ${input.projectId}, ${input.toArtifactId}, ${input.pinnedPath},
            ${from.attached_at}, ${from.attached_by})
          ON CONFLICT (thread_id, artifact_id) DO UPDATE SET pinned_path = excluded.pinned_path
        `;
        return true;
      }),
    );
  }, Effect.mapError(storeError));

  const getProjectRemote = Effect.fn("ArtifactLinkStore.getProjectRemote")(function* (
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

  const saveProjectRemote = Effect.fn("ArtifactLinkStore.saveProjectRemote")(function* (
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

  const clearProjectRemote = Effect.fn("ArtifactLinkStore.clearProjectRemote")(function* (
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

  const setDefaultGithubOrg = Effect.fn("ArtifactLinkStore.setDefaultGithubOrg")(function* (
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

  return ArtifactLinkStore.of({
    attach,
    detach,
    listForThread,
    listForProject,
    updatePinnedPath,
    deleteForArtifact,
    relink,
    getProjectRemote,
    saveProjectRemote,
    clearProjectRemote,
    getDefaultGithubOrg,
    setDefaultGithubOrg,
  });
});

export const layer = Layer.effect(ArtifactLinkStore, make);
