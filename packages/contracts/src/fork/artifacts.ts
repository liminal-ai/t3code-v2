import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { NonNegativeInt, ProjectId, ThreadId } from "../baseSchemas.ts";

export const ArtifactKind = Schema.Literals([
  "markdown",
  "html",
  "site",
  "image",
  "pdf",
  "csv",
  "json",
  "text",
  "binary",
]);
export type ArtifactKind = typeof ArtifactKind.Type;

export const ArtifactEncoding = Schema.Literals(["utf8", "base64"]);
export type ArtifactEncoding = typeof ArtifactEncoding.Type;

export const ArtifactActor = Schema.Struct({
  kind: Schema.Literals(["user", "agent", "system"]),
  label: Schema.String,
  threadId: Schema.optionalKey(ThreadId),
});
export type ArtifactActor = typeof ArtifactActor.Type;

export const ArtifactSummary = Schema.Struct({
  /** The artifact id once tracked, else `path:<path>` until a mutation or attach tracks it. */
  key: Schema.String,
  artifactId: Schema.NullOr(Schema.String),
  projectId: ProjectId,
  path: Schema.String,
  folder: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  kind: ArtifactKind,
  mimeType: Schema.String,
  sizeBytes: NonNegativeInt,
  fileCount: Schema.optionalKey(NonNegativeInt),
  entryPath: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
  /** Null while the artifact only exists out of band, never committed. */
  revision: Schema.NullOr(Schema.String),
  attachedToThread: Schema.Boolean,
  attachedThreadIds: Schema.Array(ThreadId),
  viewerPath: Schema.String,
  directPath: Schema.String,
});
export type ArtifactSummary = typeof ArtifactSummary.Type;

export const ArtifactSiteFileEntry = Schema.Struct({
  relativePath: Schema.String,
  sizeBytes: NonNegativeInt,
  mimeType: Schema.String,
});
export type ArtifactSiteFileEntry = typeof ArtifactSiteFileEntry.Type;

export const MissingThreadAttachment = Schema.Struct({
  artifactId: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  lastKnownPath: Schema.String,
  attachedAt: Schema.String,
  reason: Schema.Literal("missing_on_disk"),
});
export type MissingThreadAttachment = typeof MissingThreadAttachment.Type;

export const ARTIFACT_LIST_DEFAULT_LIMIT = 100;
const ARTIFACT_LIST_MAX_LIMIT = 500;

export const ArtifactListInput = Schema.Struct({
  projectId: ProjectId,
  scope: Schema.Literals(["project", "thread"]),
  /** Required for the thread scope; in the project scope it sets `attachedToThread`. */
  threadId: Schema.optionalKey(ThreadId),
  folder: Schema.optionalKey(Schema.String),
  /** Case-insensitive substring of the title, path, or description. */
  query: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(ArtifactKind),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
      Schema.isLessThanOrEqualTo(ARTIFACT_LIST_MAX_LIMIT),
    ),
  ),
  cursor: Schema.optionalKey(Schema.String),
});
export type ArtifactListInput = typeof ArtifactListInput.Type;

export const ArtifactListResult = Schema.Struct({
  items: Schema.Array(ArtifactSummary),
  nextCursor: Schema.NullOr(Schema.String),
  totalCount: NonNegativeInt,
  missingAttachments: Schema.Array(MissingThreadAttachment),
});
export type ArtifactListResult = typeof ArtifactListResult.Type;

export const ArtifactGetInput = Schema.Struct({
  projectId: ProjectId,
  key: Schema.String,
  /** Reads the artifact as it was at this commit. */
  revision: Schema.optionalKey(Schema.String),
  includeContent: Schema.optionalKey(Schema.Boolean),
  maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type ArtifactGetInput = typeof ArtifactGetInput.Type;

export const ArtifactReadResult = Schema.Struct({
  artifact: ArtifactSummary,
  content: Schema.optionalKey(Schema.String),
  encoding: Schema.optionalKey(ArtifactEncoding),
  truncated: Schema.optionalKey(Schema.Boolean),
  siteFiles: Schema.optionalKey(Schema.Array(ArtifactSiteFileEntry)),
  revision: Schema.NullOr(Schema.String),
});
export type ArtifactReadResult = typeof ArtifactReadResult.Type;

export const ArtifactSiteFileInput = Schema.Struct({
  relativePath: Schema.String,
  content: Schema.String,
  encoding: Schema.optionalKey(ArtifactEncoding),
});
export type ArtifactSiteFileInput = typeof ArtifactSiteFileInput.Type;

const ArtifactContentFields = {
  /** A single file's content. Give exactly one of `content`, `siteFiles`, or `siteZipBase64`. */
  content: Schema.optionalKey(Schema.String),
  encoding: Schema.optionalKey(ArtifactEncoding),
  /** Every file of a site; the set replaces the site's files and must include `index.html`. */
  siteFiles: Schema.optionalKey(Schema.Array(ArtifactSiteFileInput)),
  /** A zipped site; a single top folder holding `index.html` is unwrapped. */
  siteZipBase64: Schema.optionalKey(Schema.String),
};

export const ArtifactCreateInput = Schema.Struct({
  projectId: ProjectId,
  path: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  ...ArtifactContentFields,
  attachToThreadId: Schema.optionalKey(ThreadId),
  actor: ArtifactActor,
});
export type ArtifactCreateInput = typeof ArtifactCreateInput.Type;

export const ArtifactUpdateInput = Schema.Struct({
  projectId: ProjectId,
  key: Schema.String,
  /** Null clears the stored title or description. */
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  ...ArtifactContentFields,
  /** The revision the caller last read; a newer one fails with `revision_conflict`. */
  expectedRevision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  actor: ArtifactActor,
});
export type ArtifactUpdateInput = typeof ArtifactUpdateInput.Type;

export const ArtifactMoveInput = Schema.Struct({
  projectId: ProjectId,
  /** An artifact key, or the path of a file, site, or plain folder. */
  key: Schema.String,
  toPath: Schema.String,
  actor: ArtifactActor,
});
export type ArtifactMoveInput = typeof ArtifactMoveInput.Type;

export const ArtifactMoveResult = Schema.Struct({
  fromPath: Schema.String,
  toPath: Schema.String,
  moved: Schema.Array(
    Schema.Struct({
      artifactId: Schema.String,
      fromPath: Schema.String,
      toPath: Schema.String,
    }),
  ),
});
export type ArtifactMoveResult = typeof ArtifactMoveResult.Type;

export const ArtifactDeleteInput = Schema.Struct({
  projectId: ProjectId,
  key: Schema.String,
  actor: ArtifactActor,
});
export type ArtifactDeleteInput = typeof ArtifactDeleteInput.Type;

export const ArtifactDeleteResult = Schema.Struct({
  deletedPath: Schema.String,
  artifactId: Schema.NullOr(Schema.String),
  detachedThreadIds: Schema.Array(ThreadId),
});
export type ArtifactDeleteResult = typeof ArtifactDeleteResult.Type;

export const ArtifactHistoryInput = Schema.Struct({
  projectId: ProjectId,
  key: Schema.String,
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(500)),
  ),
});
export type ArtifactHistoryInput = typeof ArtifactHistoryInput.Type;

export const ArtifactHistoryEntry = Schema.Struct({
  sha: Schema.String,
  shortSha: Schema.String,
  message: Schema.String,
  authorName: Schema.String,
  authoredAt: Schema.String,
});
export type ArtifactHistoryEntry = typeof ArtifactHistoryEntry.Type;

export const ArtifactRestoreInput = Schema.Struct({
  projectId: ProjectId,
  key: Schema.String,
  revision: Schema.String,
  actor: ArtifactActor,
});
export type ArtifactRestoreInput = typeof ArtifactRestoreInput.Type;

export const ArtifactAttachInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  key: Schema.String,
  actor: ArtifactActor,
});
export type ArtifactAttachInput = typeof ArtifactAttachInput.Type;

export const ArtifactDetachInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  /** The artifact id, which also detaches an attachment whose artifact is missing. */
  key: Schema.String,
});
export type ArtifactDetachInput = typeof ArtifactDetachInput.Type;

export const ArtifactRelinkInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  fromArtifactId: Schema.String,
  toKey: Schema.String,
  actor: ArtifactActor,
});
export type ArtifactRelinkInput = typeof ArtifactRelinkInput.Type;

export const ArtifactPromoteInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  attachmentId: Schema.String,
  targetPath: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  attachToThread: Schema.optionalKey(Schema.Boolean),
  actor: ArtifactActor,
});
export type ArtifactPromoteInput = typeof ArtifactPromoteInput.Type;

export const ArtifactPresentInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  key: Schema.String,
  presentedBy: ArtifactActor,
});
export type ArtifactPresentInput = typeof ArtifactPresentInput.Type;

export const ArtifactDeliveryGrantInput = Schema.Struct({
  projectId: ProjectId,
  key: Schema.String,
  disposition: Schema.optionalKey(Schema.Literals(["inline", "download"])),
});
export type ArtifactDeliveryGrantInput = typeof ArtifactDeliveryGrantInput.Type;

/** A short-lived signed URL, unlike the durable viewer and direct paths. */
export const ArtifactDeliveryGrant = Schema.Struct({
  relativeUrl: Schema.String,
  expiresAt: Schema.String,
  entryFileName: Schema.String,
});
export type ArtifactDeliveryGrant = typeof ArtifactDeliveryGrant.Type;

export const ArtifactRemoteView = Schema.Struct({
  defaultGithubOrg: Schema.NullOr(Schema.String),
  remoteUrl: Schema.NullOr(Schema.String),
  remoteOwner: Schema.NullOr(Schema.String),
  remoteRepo: Schema.NullOr(Schema.String),
  remoteBranch: Schema.String,
  visibility: Schema.NullOr(Schema.Literal("private")),
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastSyncError: Schema.NullOr(Schema.String),
});
export type ArtifactRemoteView = typeof ArtifactRemoteView.Type;

export const ArtifactProjectInput = Schema.Struct({ projectId: ProjectId });
export type ArtifactProjectInput = typeof ArtifactProjectInput.Type;

export const ArtifactCreateRemoteInput = Schema.Struct({
  projectId: ProjectId,
  /** Defaults to the installation's default GitHub org. */
  org: Schema.optionalKey(Schema.String),
  repoName: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});
export type ArtifactCreateRemoteInput = typeof ArtifactCreateRemoteInput.Type;

export const ArtifactConnectRemoteInput = Schema.Struct({
  projectId: ProjectId,
  remoteUrl: Schema.String,
  branch: Schema.optionalKey(Schema.String),
});
export type ArtifactConnectRemoteInput = typeof ArtifactConnectRemoteInput.Type;

export const ArtifactSyncDirection = Schema.Literals(["push", "pull", "both"]);
export type ArtifactSyncDirection = typeof ArtifactSyncDirection.Type;

export const ArtifactSyncRemoteInput = Schema.Struct({
  projectId: ProjectId,
  direction: ArtifactSyncDirection,
});
export type ArtifactSyncRemoteInput = typeof ArtifactSyncRemoteInput.Type;

export const ArtifactSetDefaultGithubOrgInput = Schema.Struct({
  org: Schema.NullOr(Schema.String),
});
export type ArtifactSetDefaultGithubOrgInput = typeof ArtifactSetDefaultGithubOrgInput.Type;

export const ArtifactSubscribeInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
});
export type ArtifactSubscribeInput = typeof ArtifactSubscribeInput.Type;

export const ArtifactChangeReason = Schema.Literals([
  "created",
  "updated",
  "moved",
  "deleted",
  "restored",
  "attached",
  "detached",
  "relinked",
  "promoted",
  "synced",
]);
export type ArtifactChangeReason = typeof ArtifactChangeReason.Type;

export const ArtifactChangedEvent = Schema.Struct({
  type: Schema.Literal("changed"),
  projectId: ProjectId,
  artifactKey: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(ThreadId),
  reason: ArtifactChangeReason,
});
export type ArtifactChangedEvent = typeof ArtifactChangedEvent.Type;

export const ArtifactPresentEvent = Schema.Struct({
  type: Schema.Literal("present"),
  projectId: ProjectId,
  threadId: ThreadId,
  artifactKey: Schema.String,
  path: Schema.String,
  title: Schema.String,
  kind: ArtifactKind,
  presentedBy: ArtifactActor,
  requestedAt: Schema.String,
});
export type ArtifactPresentEvent = typeof ArtifactPresentEvent.Type;

export const ArtifactEvent = Schema.Union([ArtifactChangedEvent, ArtifactPresentEvent]);
export type ArtifactEvent = typeof ArtifactEvent.Type;

export const ArtifactErrorCode = Schema.Literals([
  "not_found",
  "invalid_path",
  "invalid_input",
  "already_exists",
  "revision_conflict",
  "attachment_invalid",
  "zip_invalid",
  "remote_error",
  "storage_error",
]);
export type ArtifactErrorCode = typeof ArtifactErrorCode.Type;

export class ArtifactError extends Schema.TaggedError<ArtifactError>()("ArtifactError", {
  code: ArtifactErrorCode,
  message: Schema.String,
  currentRevision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  currentContent: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export const encodeArtifactPathSegments = (relativePath: string): string =>
  relativePath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join("/");

export const decodeArtifactPathSegments = (encoded: string): string =>
  encoded
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(decodeURIComponent)
    .join("/");

export const artifactViewerPath = (projectId: string, relativePath: string): string =>
  `/artifacts/${encodeURIComponent(projectId)}/${encodeArtifactPathSegments(relativePath)}`;

export const artifactDirectPath = (projectId: string, relativePath: string): string =>
  `/api/artifacts/direct/${encodeURIComponent(projectId)}/${encodeArtifactPathSegments(relativePath)}`;

export const FORK_ARTIFACTS_WS_METHODS = {
  list: "forkArtifacts.list",
  get: "forkArtifacts.get",
  history: "forkArtifacts.history",
  deliveryGrant: "forkArtifacts.deliveryGrant",
  getRemote: "forkArtifacts.getRemote",
  create: "forkArtifacts.create",
  update: "forkArtifacts.update",
  move: "forkArtifacts.move",
  delete: "forkArtifacts.delete",
  restore: "forkArtifacts.restore",
  attach: "forkArtifacts.attach",
  detach: "forkArtifacts.detach",
  relink: "forkArtifacts.relink",
  promote: "forkArtifacts.promote",
  present: "forkArtifacts.present",
  createRemote: "forkArtifacts.createRemote",
  connectRemote: "forkArtifacts.connectRemote",
  syncRemote: "forkArtifacts.syncRemote",
  disconnectRemote: "forkArtifacts.disconnectRemote",
  setDefaultGithubOrg: "forkArtifacts.setDefaultGithubOrg",
  subscribe: "forkArtifacts.subscribe",
} as const;

export const FORK_ARTIFACTS_RPC_SCOPES = {
  [FORK_ARTIFACTS_WS_METHODS.list]: AuthOrchestrationReadScope,
  [FORK_ARTIFACTS_WS_METHODS.get]: AuthOrchestrationReadScope,
  [FORK_ARTIFACTS_WS_METHODS.history]: AuthOrchestrationReadScope,
  [FORK_ARTIFACTS_WS_METHODS.deliveryGrant]: AuthOrchestrationReadScope,
  [FORK_ARTIFACTS_WS_METHODS.getRemote]: AuthOrchestrationReadScope,
  [FORK_ARTIFACTS_WS_METHODS.create]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.update]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.move]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.delete]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.restore]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.attach]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.detach]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.relink]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.promote]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.present]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.createRemote]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.connectRemote]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.syncRemote]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.disconnectRemote]: AuthOrchestrationOperateScope,
  [FORK_ARTIFACTS_WS_METHODS.setDefaultGithubOrg]: AuthSettingsWriteScope,
  [FORK_ARTIFACTS_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
} as const;

const rpcError = Schema.Union([ArtifactError, EnvironmentAuthorizationError]);

export const FORK_ARTIFACTS_RPCS = [
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.list, {
    payload: ArtifactListInput,
    success: ArtifactListResult,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.get, {
    payload: ArtifactGetInput,
    success: ArtifactReadResult,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.history, {
    payload: ArtifactHistoryInput,
    success: Schema.Array(ArtifactHistoryEntry),
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.deliveryGrant, {
    payload: ArtifactDeliveryGrantInput,
    success: ArtifactDeliveryGrant,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.getRemote, {
    payload: ArtifactProjectInput,
    success: ArtifactRemoteView,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.create, {
    payload: ArtifactCreateInput,
    success: ArtifactSummary,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.update, {
    payload: ArtifactUpdateInput,
    success: ArtifactSummary,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.move, {
    payload: ArtifactMoveInput,
    success: ArtifactMoveResult,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.delete, {
    payload: ArtifactDeleteInput,
    success: ArtifactDeleteResult,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.restore, {
    payload: ArtifactRestoreInput,
    success: ArtifactSummary,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.attach, {
    payload: ArtifactAttachInput,
    success: ArtifactSummary,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.detach, {
    payload: ArtifactDetachInput,
    success: Schema.Struct({ detached: Schema.Boolean }),
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.relink, {
    payload: ArtifactRelinkInput,
    success: ArtifactSummary,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.promote, {
    payload: ArtifactPromoteInput,
    success: ArtifactSummary,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.present, {
    payload: ArtifactPresentInput,
    success: ArtifactPresentEvent,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.createRemote, {
    payload: ArtifactCreateRemoteInput,
    success: ArtifactRemoteView,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.connectRemote, {
    payload: ArtifactConnectRemoteInput,
    success: ArtifactRemoteView,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.syncRemote, {
    payload: ArtifactSyncRemoteInput,
    success: ArtifactRemoteView,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.disconnectRemote, {
    payload: ArtifactProjectInput,
    success: ArtifactRemoteView,
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.setDefaultGithubOrg, {
    payload: ArtifactSetDefaultGithubOrgInput,
    success: Schema.Struct({ defaultGithubOrg: Schema.NullOr(Schema.String) }),
    error: rpcError,
  }),
  Rpc.make(FORK_ARTIFACTS_WS_METHODS.subscribe, {
    payload: ArtifactSubscribeInput,
    success: ArtifactEvent,
    error: rpcError,
    stream: true,
  }),
] as const;
