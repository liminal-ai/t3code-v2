import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ArtifactError,
  type ArtifactActor,
  type ArtifactSummary,
} from "@t3tools/contracts/fork/artifacts";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { loadCaller, targetRequired } from "../../../mcp/threadAccess.ts";
import { ArtifactService, type ArtifactSiteFileContent } from "../ArtifactService.ts";
import { ArtifactToolkit } from "./tools.ts";

const DEFAULT_HISTORY_LIMIT = 20;
const OUTSIDE_ACTOR: ArtifactActor = { kind: "system", label: "MCP client" };
const SHOWN_NOTE = "Shown to the user in this thread. Include markdownLink in your reply.";

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

// A storage error's cause can name server paths, so only its code, message and revision go back.
const withToolErrors = <A, R>(
  effect: Effect.Effect<A, ArtifactError | OrchestratorMcpFailure, R>,
): Effect.Effect<A, ArtifactError | OrchestratorMcpFailure, R> =>
  Effect.mapError(effect, (error) =>
    error._tag === "ArtifactError"
      ? new ArtifactError({
          code: error.code,
          message: error.message,
          ...(error.currentRevision === undefined
            ? {}
            : { currentRevision: error.currentRevision }),
        })
      : error,
  );

const PAREN = /[()]/g;

/** A chat reference that stays a link whatever the title or key holds. */
const artifactMarkdownLink = (artifact: Pick<ArtifactSummary, "key" | "title">) => {
  const title = artifact.title.replace(/\s+/g, " ").replace(/[\\[\]]/g, "\\$&");
  const ref = encodeURIComponent(artifact.key).replace(
    PAREN,
    (paren) => `%${paren.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `[${title}](t3-artifact://${ref})`;
};

const refOf = (artifact: ArtifactSummary) => ({
  key: artifact.key,
  path: artifact.path,
  title: artifact.title,
  kind: artifact.kind,
  viewerPath: artifact.viewerPath,
  directPath: artifact.directPath,
  markdownLink: artifactMarkdownLink(artifact),
});

const siteFileContent = ({
  relativePath,
  mimeType: _mimeType,
  ...content
}: ArtifactSiteFileContent) => ({
  ...content,
  siteFile: relativePath,
});

const archivedAtOf = (artifact: ArtifactSummary) =>
  artifact.archivedAt === undefined ? {} : { archivedAt: artifact.archivedAt };

const savedOf = (artifact: ArtifactSummary) => ({
  ...refOf(artifact),
  revision: artifact.revision,
  ...(artifact.fileCount === undefined ? {} : { fileCount: artifact.fileCount }),
  ...archivedAtOf(artifact),
});

/** A thread works in its own project's library; a client outside one names the project. */
const callerTarget = Effect.fn("ArtifactMcp.callerTarget")(function* (
  projectId: ProjectId | undefined,
) {
  const { scope, caller } = yield* loadCaller();
  if (caller === undefined) {
    if (projectId === undefined) return yield* targetRequired(scope, "projectId");
    return { projectId, actor: OUTSIDE_ACTOR };
  }
  if (projectId !== undefined && projectId !== caller.projectId) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "A thread reaches only its own project's artifacts. Omit projectId.",
    });
  }
  return {
    projectId: caller.projectId,
    actor: {
      kind: "agent",
      label: caller.title || "Agent",
      threadId: caller.id,
    } satisfies ArtifactActor,
  };
});

const callerThread = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "This action")),
  Effect.map((scope) => scope.thread.threadId),
);

export const layer = McpToolAccess.toLayer(ArtifactToolkit, {
  artifact_list: McpToolAccess.reads(({ environmentId: _environmentId, projectId, ...filters }) =>
    withToolErrors(
      Effect.gen(function* () {
        const target = yield* callerTarget(projectId);
        const artifacts = yield* ArtifactService;
        const page = yield* artifacts.list({ projectId: target.projectId, ...filters });
        return {
          items: page.items.map((item) => ({
            key: item.key,
            title: item.title,
            description: item.description,
            path: item.path,
            kind: item.kind,
            updatedAt: item.updatedAt,
            ...(item.fileCount === undefined ? {} : { fileCount: item.fileCount }),
            ...archivedAtOf(item),
            viewerPath: item.viewerPath,
            directPath: item.directPath,
          })),
          nextCursor: page.nextCursor,
          totalCount: page.totalCount,
        };
      }),
    ),
  ),
  artifact_read: McpToolAccess.reads((input) =>
    withToolErrors(
      Effect.gen(function* () {
        const { projectId } = yield* callerTarget(input.projectId);
        const artifacts = yield* ArtifactService;
        const at = {
          ...(input.revision === undefined ? {} : { revision: input.revision }),
          ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
        };
        const { artifact, revision, siteFiles, ...content } = yield* artifacts.get({
          projectId,
          key: input.key,
          ...at,
          includeContent: input.siteFile === undefined,
        });
        const siteFile =
          input.siteFile === undefined
            ? undefined
            : yield* artifacts.readSiteFile({
                projectId,
                key: artifact.key,
                relativePath: input.siteFile,
                ...at,
              });
        const history =
          input.includeHistory === true
            ? yield* artifacts.history({
                projectId,
                key: artifact.key,
                limit: input.historyLimit ?? DEFAULT_HISTORY_LIMIT,
              })
            : undefined;
        return {
          ...refOf(artifact),
          description: artifact.description,
          revision,
          ...(artifact.createdByThreadId === undefined
            ? {}
            : { createdByThreadId: artifact.createdByThreadId }),
          ...archivedAtOf(artifact),
          ...(siteFile === undefined ? content : siteFileContent(siteFile)),
          ...(siteFiles === undefined ? {} : { siteFiles }),
          ...(history === undefined ? {} : { history }),
        };
      }),
    ),
  ),
  artifact_write: McpToolAccess.either(
    (input) => input.action === "promote",
    McpToolAccess.actsAsCaller((input) =>
      withToolErrors(
        Effect.gen(function* () {
          if (input.attachmentId === undefined) {
            return yield* invalidRequest("promote needs attachmentId.");
          }
          const threadId = yield* callerThread;
          const { projectId, actor } = yield* callerTarget(input.projectId);
          const artifacts = yield* ArtifactService;
          const promoted = yield* artifacts.promoteAttachment({
            projectId,
            threadId,
            attachmentId: input.attachmentId,
            ...(input.path === undefined ? {} : { targetPath: input.path }),
            ...(typeof input.title === "string" ? { title: input.title } : {}),
            ...(typeof input.description === "string" ? { description: input.description } : {}),
            actor,
          });
          return savedOf(promoted);
        }),
      ),
    ),
    McpToolAccess.writesThreads(
      () => [],
      ({
        action,
        environmentId: _environmentId,
        projectId: requested,
        key,
        path,
        attachmentId: _attachmentId,
        title,
        description,
        expectedRevision,
        ...content
      }) =>
        withToolErrors(
          Effect.gen(function* () {
            const { projectId, actor } = yield* callerTarget(requested);
            const artifacts = yield* ArtifactService;
            if (action === "create") {
              if (path === undefined) return yield* invalidRequest("create needs path.");
              const created = yield* artifacts.create({
                projectId,
                path,
                ...(typeof title === "string" ? { title } : {}),
                ...(typeof description === "string" ? { description } : {}),
                ...content,
                actor,
              });
              return savedOf(created);
            }
            if (key === undefined) return yield* invalidRequest("update needs key.");
            const updated = yield* artifacts.update({
              projectId,
              key,
              ...(title === undefined ? {} : { title }),
              ...(description === undefined ? {} : { description }),
              ...(expectedRevision === undefined ? {} : { expectedRevision }),
              ...content,
              actor,
            });
            return savedOf(updated);
          }),
        ),
    ),
  ),
  artifact_manage: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      withToolErrors(
        Effect.gen(function* () {
          const { projectId, actor } = yield* callerTarget(input.projectId);
          const artifacts = yield* ArtifactService;
          switch (input.action) {
            case "move": {
              if (input.toPath === undefined) return yield* invalidRequest("move needs toPath.");
              const result = yield* artifacts.move({
                projectId,
                key: input.key,
                toPath: input.toPath,
                actor,
              });
              return {
                action: "move" as const,
                fromPath: result.fromPath,
                toPath: result.toPath,
                moved: result.moved.map((item) => ({
                  key: item.artifactId,
                  fromPath: item.fromPath,
                  toPath: item.toPath,
                })),
              };
            }
            case "delete": {
              const result = yield* artifacts.delete({ projectId, key: input.key, actor });
              return {
                action: "delete" as const,
                deletedPath: result.deletedPath,
                key: result.artifactId,
              };
            }
            case "restore": {
              if (input.revision === undefined) {
                return yield* invalidRequest("restore needs revision.");
              }
              const restored = yield* artifacts.restore({
                projectId,
                key: input.key,
                revision: input.revision,
                actor,
              });
              return { action: "restore" as const, ...savedOf(restored) };
            }
            case "archive": {
              const archived = yield* artifacts.archive({ projectId, key: input.key, actor });
              return { action: "archive" as const, ...savedOf(archived) };
            }
            case "unarchive": {
              const restored = yield* artifacts.unarchive({
                projectId,
                key: input.key,
                ...(input.toPath === undefined ? {} : { toPath: input.toPath }),
                actor,
              });
              return { action: "unarchive" as const, ...savedOf(restored) };
            }
          }
        }),
      ),
  ),
  artifact_show: McpToolAccess.actsAsCaller(({ key }) =>
    withToolErrors(
      Effect.gen(function* () {
        const threadId = yield* callerThread;
        const { projectId, actor } = yield* callerTarget(undefined);
        const artifacts = yield* ArtifactService;
        const { artifact } = yield* artifacts.get({ projectId, key, includeContent: false });
        yield* artifacts.presentArtifact({
          projectId,
          threadId,
          key: artifact.key,
          presentedBy: actor,
        });
        return { ...refOf(artifact), presented: true as const, note: SHOWN_NOTE };
      }),
    ),
  ),
});
