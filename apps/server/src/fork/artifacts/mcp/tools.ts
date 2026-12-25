import { NonNegativeInt, PositiveInt, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ArtifactEncoding,
  ArtifactError,
  ArtifactHistoryEntry,
  ArtifactKind,
  ArtifactSiteFileEntry,
  ArtifactSiteFileInput,
} from "@t3tools/contracts/fork/artifacts";
import {
  clampedPositiveInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ArtifactService } from "../ArtifactService.ts";

const shared = {
  failure: Schema.Union([OrchestratorMcpFailure, ArtifactError]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ArtifactService,
  ],
};

const target = {
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optionalKey(ProjectId),
};

const ArtifactRef = Schema.Struct({
  key: Schema.String,
  path: Schema.String,
  title: Schema.String,
  kind: ArtifactKind,
  viewerPath: Schema.String,
  directPath: Schema.String,
  markdownLink: Schema.String,
});

const ArtifactSaved = Schema.Struct({
  ...ArtifactRef.fields,
  revision: Schema.String,
  fileCount: Schema.optionalKey(NonNegativeInt),
});

const ArtifactListItem = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  path: Schema.String,
  kind: ArtifactKind,
  updatedAt: Schema.String,
  fileCount: Schema.optionalKey(NonNegativeInt),
  viewerPath: Schema.String,
  directPath: Schema.String,
});

export const ArtifactListTool = Tool.make("artifact_list", {
  ...shared,
  description:
    "List the project's artifacts: saved docs, pages, sites and files. query matches title, path or description. Page with cursor.",
  parameters: Schema.Struct({
    ...target,
    folder: Schema.optionalKey(Schema.String),
    query: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(ArtifactKind),
    limit: Schema.optionalKey(clampedPositiveInt(500)),
    cursor: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    items: Schema.Array(ArtifactListItem),
    nextCursor: Schema.NullOr(Schema.String),
    totalCount: NonNegativeInt,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ArtifactReadTool = Tool.make("artifact_read", {
  ...shared,
  description:
    "Read one of the project's artifacts by key or path. revision: an older commit. siteFile: one file of a site. includeHistory: its commits.",
  parameters: Schema.Struct({
    ...target,
    key: Schema.String,
    revision: Schema.optionalKey(Schema.String),
    siteFile: Schema.optionalKey(Schema.String),
    includeHistory: Schema.optionalKey(Schema.Boolean),
    historyLimit: Schema.optionalKey(clampedPositiveInt(100)),
    maxBytes: Schema.optionalKey(PositiveInt),
  }),
  success: Schema.Struct({
    ...ArtifactRef.fields,
    description: Schema.NullOr(Schema.String),
    revision: Schema.String,
    createdByThreadId: Schema.optionalKey(ThreadId),
    content: Schema.optionalKey(Schema.String),
    encoding: Schema.optionalKey(ArtifactEncoding),
    truncated: Schema.optionalKey(Schema.Boolean),
    siteFile: Schema.optionalKey(Schema.String),
    siteFiles: Schema.optionalKey(Schema.Array(ArtifactSiteFileEntry)),
    history: Schema.optionalKey(Schema.Array(ArtifactHistoryEntry)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const clearable = Schema.optionalKey(Schema.NullOr(Schema.String)).annotateKey({
  advertiseNull: true,
});

export const ArtifactWriteTool = Tool.make("artifact_write", {
  ...shared,
  description:
    "Save to the project's artifacts. create: path, plus content (encoding base64 for binary), siteFiles or siteZipBase64; a site needs index.html. update: key, plus any of title, description (null clears), content; expectedRevision guards. promote: attachmentId of a chat attachment or html_render. Does not show it.",
  parameters: Schema.Struct({
    action: Schema.Literals(["create", "update", "promote"]),
    ...target,
    key: Schema.optionalKey(Schema.String),
    path: Schema.optionalKey(Schema.String),
    attachmentId: Schema.optionalKey(Schema.String),
    title: clearable,
    description: clearable,
    content: Schema.optionalKey(Schema.String),
    encoding: Schema.optionalKey(ArtifactEncoding),
    siteFiles: Schema.optionalKey(Schema.Array(ArtifactSiteFileInput)),
    siteZipBase64: Schema.optionalKey(Schema.String),
    expectedRevision: Schema.optionalKey(Schema.String),
  }),
  success: ArtifactSaved,
}).annotate(Tool.Destructive, false);

export const ArtifactManageTool = Tool.make("artifact_manage", {
  ...shared,
  description:
    "move one of the project's artifacts or a folder (key) to toPath, delete it, or restore it to revision as a new commit.",
  parameters: Schema.Struct({
    action: Schema.Literals(["move", "delete", "restore"]),
    ...target,
    key: Schema.String,
    toPath: Schema.optionalKey(Schema.String),
    revision: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Union([
    Schema.Struct({
      action: Schema.Literal("move"),
      fromPath: Schema.String,
      toPath: Schema.String,
      moved: Schema.Array(
        Schema.Struct({ key: Schema.String, fromPath: Schema.String, toPath: Schema.String }),
      ),
    }),
    Schema.Struct({
      action: Schema.Literal("delete"),
      deletedPath: Schema.String,
      key: Schema.NullOr(Schema.String),
    }),
    Schema.Struct({ action: Schema.Literal("restore"), ...ArtifactSaved.fields }),
  ]),
}).annotate(Tool.Destructive, true);

export const ArtifactShowTool = Tool.make("artifact_show", {
  ...shared,
  description:
    "Show one of the project's artifacts, existing or new, to the user in this thread, only when asked or delivering a finished result. Put the returned markdownLink in your reply.",
  parameters: Schema.Struct({ key: Schema.String }),
  success: Schema.Struct({
    ...ArtifactRef.fields,
    presented: Schema.Literal(true),
    note: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ArtifactToolkit = Toolkit.make(
  ArtifactListTool,
  ArtifactReadTool,
  ArtifactWriteTool,
  ArtifactManageTool,
  ArtifactShowTool,
);
