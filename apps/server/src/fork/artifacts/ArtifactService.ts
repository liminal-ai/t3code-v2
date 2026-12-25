import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ARTIFACT_LIST_DEFAULT_LIMIT,
  ArtifactError,
  artifactDirectPath,
  artifactViewerPath,
  type ArtifactActor,
  type ArtifactAttachInput,
  type ArtifactChangeReason,
  type ArtifactConnectRemoteInput,
  type ArtifactCreateInput,
  type ArtifactCreateRemoteInput,
  type ArtifactDeleteInput,
  type ArtifactDeleteResult,
  type ArtifactDetachInput,
  type ArtifactEvent,
  type ArtifactGetInput,
  type ArtifactHistoryEntry,
  type ArtifactHistoryInput,
  type ArtifactListInput,
  type ArtifactListResult,
  type ArtifactMoveInput,
  type ArtifactMoveResult,
  type ArtifactPresentEvent,
  type ArtifactPresentInput,
  type ArtifactPromoteInput,
  type ArtifactReadResult,
  type ArtifactRelinkInput,
  type ArtifactRemoteView,
  type ArtifactRestoreInput,
  type ArtifactSiteFileEntry,
  type ArtifactSiteFileInput,
  type ArtifactSummary,
  type ArtifactSyncRemoteInput,
  type ArtifactUpdateInput,
  type MissingThreadAttachment,
} from "@t3tools/contracts/fork/artifacts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ArtifactGit from "./ArtifactGit.ts";
import * as ArtifactLinkStore from "./ArtifactLinkStore.ts";
import {
  META_FILE,
  SITE_ENTRY,
  TEXT_KINDS,
  artifactProjectDir,
  assertContainedNoSymlinkEscape,
  baseNameOf,
  compareArtifactPaths,
  deriveTitle,
  findSiteAncestor,
  folderOf,
  inferMimeType,
  isSameOrInside,
  normalizeArtifactRelativePath,
  requireArtifactPath,
  scanProjectArtifacts,
  statArtifact,
  toStorageError,
  type ScannedArtifact,
} from "./ArtifactPaths.ts";
import { createZipBuffer, extractZipEntries, findPathClash, type ZipEntry } from "./ArtifactZip.ts";

const MetaEntry = Schema.Struct({
  path: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
type MetaEntry = typeof MetaEntry.Type;

const ArtifactMeta = Schema.Struct({
  version: Schema.Literal(1),
  artifacts: Schema.Record(Schema.String, MetaEntry),
});
type ArtifactMeta = typeof ArtifactMeta.Type;

const MetaJson = Schema.fromJsonString(ArtifactMeta, { space: 2 });
const decodeMeta = Schema.decodeEffect(MetaJson);
const encodeMeta = Schema.encodeEffect(MetaJson);

const ARTIFACT_ID_PATTERN = /^art_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PATH_KEY_PREFIX = "path:";
const HEAD_BYTES = 64 * 1024;
const DEFAULT_READ_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_HISTORY_LIMIT = 50;
const SYSTEM_ACTOR: ArtifactActor = { kind: "system", label: "T3" };

const isArtifactId = (key: string) => ARTIFACT_ID_PATTERN.test(key);

export interface ArtifactTarget {
  readonly projectId: ProjectId;
  /** The artifact the file belongs to: the file itself, or its site folder. */
  readonly artifactPath: string;
  readonly isSite: boolean;
  readonly filePath: string;
  readonly absolutePath: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

type Result<A> = Effect.Effect<A, ArtifactError>;

export class ArtifactService extends Context.Service<
  ArtifactService,
  {
    readonly list: (input: ArtifactListInput) => Result<ArtifactListResult>;
    readonly get: (input: ArtifactGetInput) => Result<ArtifactReadResult>;
    readonly history: (input: ArtifactHistoryInput) => Result<ReadonlyArray<ArtifactHistoryEntry>>;
    readonly create: (input: ArtifactCreateInput) => Result<ArtifactSummary>;
    readonly update: (input: ArtifactUpdateInput) => Result<ArtifactSummary>;
    readonly move: (input: ArtifactMoveInput) => Result<ArtifactMoveResult>;
    readonly delete: (input: ArtifactDeleteInput) => Result<ArtifactDeleteResult>;
    readonly restore: (input: ArtifactRestoreInput) => Result<ArtifactSummary>;
    readonly attach: (input: ArtifactAttachInput) => Result<ArtifactSummary>;
    readonly detach: (input: ArtifactDetachInput) => Result<{ readonly detached: boolean }>;
    readonly relink: (input: ArtifactRelinkInput) => Result<ArtifactSummary>;
    readonly promoteAttachment: (input: ArtifactPromoteInput) => Result<ArtifactSummary>;
    readonly presentArtifact: (input: ArtifactPresentInput) => Result<ArtifactPresentEvent>;
    readonly subscribe: (projectId?: ProjectId) => Stream.Stream<ArtifactEvent>;
    readonly getRemote: (projectId: ProjectId) => Result<ArtifactRemoteView>;
    readonly createRemote: (input: ArtifactCreateRemoteInput) => Result<ArtifactRemoteView>;
    readonly connectRemote: (input: ArtifactConnectRemoteInput) => Result<ArtifactRemoteView>;
    readonly syncRemote: (input: ArtifactSyncRemoteInput) => Result<ArtifactRemoteView>;
    readonly disconnectRemote: (projectId: ProjectId) => Result<ArtifactRemoteView>;
    readonly setDefaultGithubOrg: (
      org: string | null,
    ) => Result<{ readonly defaultGithubOrg: string | null }>;
    readonly resolveArtifactTarget: (
      projectId: ProjectId,
      relativePath: string,
    ) => Result<ArtifactTarget>;
    readonly readArtifactFileBytes: (
      projectId: ProjectId,
      relativePath: string,
    ) => Result<Uint8Array>;
    readonly listSiteFiles: (
      projectId: ProjectId,
      key: string,
    ) => Result<ReadonlyArray<ArtifactSiteFileEntry>>;
    readonly exportSiteZip: (
      projectId: ProjectId,
      key: string,
    ) => Result<{ readonly fileName: string; readonly bytes: Uint8Array }>;
  }
>()("t3/fork/artifacts/ArtifactService") {}

interface ProjectContext {
  readonly projectId: ProjectId;
  readonly dir: string;
}

interface Resolved {
  readonly scanned: ScannedArtifact;
  readonly artifactId: string | null;
  readonly entry: MetaEntry | undefined;
}

type ContentInput =
  | { readonly type: "none" }
  | { readonly type: "file"; readonly bytes: Uint8Array }
  | { readonly type: "site"; readonly files: ReadonlyArray<ZipEntry> };

const invalidInput = (message: string) => new ArtifactError({ code: "invalid_input", message });
const invalidPath = (message: string) => new ArtifactError({ code: "invalid_path", message });
const notFound = (message: string) => new ArtifactError({ code: "not_found", message });

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const decodeContent = (content: string, encoding: "utf8" | "base64" | undefined, label: string) => {
  if (encoding !== "base64") return Effect.succeed(new TextEncoder().encode(content));
  const compact = content.replace(/\s+/g, "");
  return BASE64_PATTERN.test(compact) && compact.length % 4 === 0
    ? Effect.succeed(new Uint8Array(Buffer.from(compact, "base64")))
    : Effect.fail(invalidInput(`${label} is not valid base64.`));
};

const actorLabel = (actor: ArtifactActor) => `${actor.kind}:${actor.label}`;

const slugify = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

const encodeCursor = (path: string) => Buffer.from(path, "utf8").toString("base64url");
const decodeCursor = (cursor: string) => {
  const path = Buffer.from(cursor, "base64url").toString("utf8");
  return path.length > 0 && encodeCursor(path) === cursor
    ? Effect.succeed(path)
    : Effect.fail(invalidInput("The cursor is not one this list returned."));
};

const sortedEntries = (artifacts: Readonly<Record<string, MetaEntry>>) =>
  Object.entries(artifacts).toSorted(([left], [right]) => compareArtifactPaths(left, right));

const sortedMeta = (artifacts: Record<string, MetaEntry>): ArtifactMeta => ({
  version: 1,
  artifacts: Object.fromEntries(sortedEntries(artifacts)),
});

const idsByPath = (artifacts: Readonly<Record<string, MetaEntry>>) => {
  const ids = new Map<string, string>();
  for (const [id, entry] of sortedEntries(artifacts)) {
    if (!ids.has(entry.path)) ids.set(entry.path, id);
  }
  return ids;
};

const idForPath = (artifacts: Readonly<Record<string, MetaEntry>>, path: string) =>
  idsByPath(artifacts).get(path) ?? null;

const parseKeyPath = (key: string) =>
  requireArtifactPath(key.startsWith(PATH_KEY_PREFIX) ? key.slice(PATH_KEY_PREFIX.length) : key);

const checkNotSiteEntry = (path: string) =>
  baseNameOf(path) === SITE_ENTRY && folderOf(path) !== ""
    ? Effect.fail(
        invalidPath(
          `${path} would turn ${folderOf(path)} into a site; create the site with siteFiles instead.`,
        ),
      )
    : Effect.void;

const validateSiteFiles = (files: ReadonlyArray<ZipEntry>) => {
  if (!files.some((file) => file.relativePath === SITE_ENTRY)) {
    return Effect.fail(invalidInput(`A site needs an ${SITE_ENTRY} at its top level.`));
  }
  const clash = findPathClash(files);
  return clash === undefined
    ? Effect.succeed(files)
    : Effect.fail(invalidInput(`The site holds ${clash} more than once.`));
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const git = yield* ArtifactGit.ArtifactGit;
  const links = yield* ArtifactLinkStore.ArtifactLinkStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const events = yield* PubSub.unbounded<ArtifactEvent>();
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const provided =
    <Args extends ReadonlyArray<unknown>, A>(
      operation: (
        ...args: Args
      ) => Effect.Effect<A, ArtifactError, FileSystem.FileSystem | Path.Path>,
    ) =>
    (...args: Args) =>
      Effect.provideContext(operation(...args), platform);

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const publish = (event: ArtifactEvent) => PubSub.publish(events, event).pipe(Effect.asVoid);
  const changed = (
    ctx: ProjectContext,
    reason: ArtifactChangeReason,
    fields: { readonly artifactKey?: string; readonly path?: string; readonly threadId?: ThreadId },
  ) => publish({ type: "changed", projectId: ctx.projectId, reason, ...fields });

  const projectContext = (projectId: ProjectId) =>
    artifactProjectDir(config.artifactsDir, projectId).pipe(
      Effect.map((dir): ProjectContext => ({ projectId, dir })),
    );

  const absoluteOf = (ctx: ProjectContext, relativePath: string) =>
    path.join(ctx.dir, ...relativePath.split("/"));

  const metaPath = (ctx: ProjectContext) => absoluteOf(ctx, META_FILE);

  const readMeta = Effect.fn("ArtifactService.readMeta")(function* (ctx: ProjectContext) {
    const file = metaPath(ctx);
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) {
      return { version: 1, artifacts: {} } satisfies ArtifactMeta;
    }
    const raw = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(toStorageError("Could not read the artifact manifest")));
    return yield* decodeMeta(raw).pipe(
      Effect.mapError(toStorageError("The artifact manifest is not valid")),
    );
  });

  const writeMeta = Effect.fn("ArtifactService.writeMeta")(function* (
    ctx: ProjectContext,
    artifacts: Record<string, MetaEntry>,
  ) {
    const file = metaPath(ctx);
    const encoded = yield* encodeMeta(sortedMeta(artifacts)).pipe(
      Effect.mapError(toStorageError("Could not encode the artifact manifest")),
    );
    yield* assertContainedNoSymlinkEscape(ctx.dir, file, { forWrite: true });
    yield* fs
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.mapError(toStorageError("Could not create the manifest folder")));
    yield* fs
      .writeFileString(file, `${encoded}\n`)
      .pipe(Effect.mapError(toStorageError("Could not write the artifact manifest")));
  });

  const readHead = (absolute: string) =>
    Effect.scoped(
      fs.open(absolute).pipe(Effect.flatMap((file) => file.readAlloc(HEAD_BYTES))),
    ).pipe(
      Effect.map((bytes) =>
        Option.match(bytes, {
          onNone: () => "",
          onSome: (value) => new TextDecoder().decode(value),
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const titleOf = Effect.fn("ArtifactService.titleOf")(function* (
    ctx: ProjectContext,
    scanned: ScannedArtifact,
    entry: MetaEntry | undefined,
  ) {
    if (entry?.title !== undefined && entry.title.trim().length > 0) return entry.title.trim();
    const headPath =
      scanned.kind === "site"
        ? `${scanned.path}/${SITE_ENTRY}`
        : scanned.kind === "markdown" || scanned.kind === "html"
          ? scanned.path
          : undefined;
    const head = headPath === undefined ? undefined : yield* readHead(absoluteOf(ctx, headPath));
    return deriveTitle({ explicit: undefined, kind: scanned.kind, path: scanned.path, head });
  });

  const revisionFrom = (
    commits: ReadonlyMap<string, { readonly sha: string; readonly order: number }>,
    scanned: ScannedArtifact,
  ) => {
    if (scanned.kind !== "site") return commits.get(scanned.path)?.sha ?? null;
    const prefix = `${scanned.path}/`;
    let newest: { readonly sha: string; readonly order: number } | undefined;
    for (const [file, commit] of commits) {
      if (file.startsWith(prefix) && (newest === undefined || commit.order < newest.order)) {
        newest = commit;
      }
    }
    return newest?.sha ?? null;
  };

  const buildSummary = Effect.fn("ArtifactService.buildSummary")(function* (
    ctx: ProjectContext,
    input: {
      readonly resolved: Resolved;
      readonly revision: string | null;
      readonly attachedThreadIds: ReadonlyArray<ThreadId>;
      readonly threadId: ThreadId | undefined;
      readonly title?: string;
    },
  ) {
    const { scanned, artifactId, entry } = input.resolved;
    const isSite = scanned.kind === "site";
    return {
      key: artifactId ?? `${PATH_KEY_PREFIX}${scanned.path}`,
      artifactId,
      projectId: ctx.projectId,
      path: scanned.path,
      folder: folderOf(scanned.path),
      title: input.title ?? (yield* titleOf(ctx, scanned, entry)),
      description: entry?.description ?? null,
      kind: scanned.kind,
      mimeType: isSite ? "text/html" : inferMimeType(scanned.path),
      sizeBytes: scanned.sizeBytes,
      ...(isSite
        ? {
            fileCount: scanned.siteFiles?.length ?? 0,
            entryPath: `${scanned.path}/${SITE_ENTRY}`,
          }
        : {}),
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(scanned.mtimeMs)),
      revision: input.revision,
      attachedToThread:
        input.threadId !== undefined && input.attachedThreadIds.includes(input.threadId),
      attachedThreadIds: input.attachedThreadIds,
      viewerPath: artifactViewerPath(ctx.projectId, scanned.path),
      directPath: artifactDirectPath(ctx.projectId, scanned.path),
    } satisfies ArtifactSummary;
  });

  const summarize = Effect.fn("ArtifactService.summarize")(function* (
    ctx: ProjectContext,
    resolved: Resolved,
    threadId?: ThreadId,
  ) {
    const attachedThreadIds =
      resolved.artifactId === null
        ? []
        : (yield* links.listForProject(ctx.projectId))
            .filter((attachment) => attachment.artifactId === resolved.artifactId)
            .map((attachment) => attachment.threadId);
    return yield* buildSummary(ctx, {
      resolved,
      revision: yield* git.latestRevision(ctx.dir, resolved.scanned.path),
      attachedThreadIds,
      threadId,
    });
  });

  const statOrFail = Effect.fn("ArtifactService.statOrFail")(function* (
    ctx: ProjectContext,
    relativePath: string,
    missing: string,
  ) {
    yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, relativePath));
    const site = yield* findSiteAncestor(ctx.dir, relativePath);
    if (Option.isSome(site)) {
      return yield* invalidPath(`${relativePath} is part of the site ${site.value}; use the site.`);
    }
    const scanned = yield* statArtifact(ctx.dir, relativePath);
    if (Option.isNone(scanned)) return yield* notFound(missing);
    return scanned.value;
  });

  const resolveKey = Effect.fn("ArtifactService.resolveKey")(function* (
    ctx: ProjectContext,
    meta: ArtifactMeta,
    key: string,
  ) {
    if (isArtifactId(key)) {
      const entry = meta.artifacts[key];
      if (entry === undefined) return yield* notFound(`No artifact ${key}.`);
      const scanned = yield* statOrFail(ctx, entry.path, `Artifact ${key} is missing on disk.`);
      return { scanned, artifactId: key, entry } satisfies Resolved;
    }
    const relativePath = yield* parseKeyPath(key);
    const scanned = yield* statOrFail(ctx, relativePath, `No artifact at ${relativePath}.`);
    const artifactId = idForPath(meta.artifacts, relativePath);
    return {
      scanned,
      artifactId,
      entry: artifactId === null ? undefined : meta.artifacts[artifactId],
    } satisfies Resolved;
  });

  const resolveForRead = Effect.fn("ArtifactService.resolveForRead")(function* (
    projectId: ProjectId,
    key: string,
  ) {
    const ctx = yield* projectContext(projectId);
    const meta = yield* readMeta(ctx);
    return { ctx, meta, resolved: yield* resolveKey(ctx, meta, key) };
  });

  const mutate = <A, R>(
    projectId: ProjectId,
    body: (ctx: ProjectContext) => Effect.Effect<A, ArtifactError, R>,
  ) =>
    Effect.flatMap(projectContext(projectId), (ctx) =>
      git.withProjectLock(
        ctx.dir,
        Effect.flatMap(git.ensureRepo(ctx.dir), () => body(ctx)),
      ),
    );

  const lstatType = (absolute: string) =>
    fs.lstat(absolute).pipe(
      Effect.map((info) => Option.some(info.type)),
      Effect.orElseSucceed(() => Option.none<FileSystem.File.Type>()),
    );

  const writeBytes = Effect.fn("ArtifactService.writeBytes")(function* (
    ctx: ProjectContext,
    relativePath: string,
    bytes: Uint8Array,
  ) {
    const absolute = absoluteOf(ctx, relativePath);
    yield* assertContainedNoSymlinkEscape(ctx.dir, absolute, { forWrite: true });
    yield* fs
      .makeDirectory(path.dirname(absolute), { recursive: true })
      .pipe(Effect.mapError(toStorageError(`Could not create the folder for ${relativePath}`)));
    yield* fs
      .writeFile(absolute, bytes)
      .pipe(Effect.mapError(toStorageError(`Could not write ${relativePath}`)));
  });

  const removePath = (ctx: ProjectContext, relativePath: string) =>
    fs
      .remove(absoluteOf(ctx, relativePath), { recursive: true, force: true })
      .pipe(Effect.mapError(toStorageError(`Could not remove ${relativePath}`)));

  const writeSite = Effect.fn("ArtifactService.writeSite")(function* (
    ctx: ProjectContext,
    sitePath: string,
    files: ReadonlyArray<ZipEntry>,
  ) {
    yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, sitePath), { forWrite: true });
    yield* removePath(ctx, sitePath);
    for (const file of files) {
      yield* writeBytes(ctx, `${sitePath}/${file.relativePath}`, file.bytes);
    }
  });

  const parseSiteFiles = Effect.fn("ArtifactService.parseSiteFiles")(function* (
    files: ReadonlyArray<ArtifactSiteFileInput>,
  ) {
    const entries: Array<ZipEntry> = [];
    for (const file of files) {
      const checked = normalizeArtifactRelativePath(file.relativePath);
      if (!checked.ok) {
        return yield* invalidPath(`Site file ${file.relativePath}: ${checked.reason}`);
      }
      entries.push({
        relativePath: checked.path,
        bytes: yield* decodeContent(file.content, file.encoding, checked.path),
      });
    }
    return yield* validateSiteFiles(entries);
  });

  const parseContent = Effect.fn("ArtifactService.parseContent")(function* (input: {
    readonly content?: string | undefined;
    readonly encoding?: "utf8" | "base64" | undefined;
    readonly siteFiles?: ReadonlyArray<ArtifactSiteFileInput> | undefined;
    readonly siteZipBase64?: string | undefined;
  }) {
    const given = [input.content, input.siteFiles, input.siteZipBase64].filter(
      (value) => value !== undefined,
    ).length;
    if (given > 1) {
      return yield* invalidInput("Give only one of content, siteFiles, or siteZipBase64.");
    }
    if (input.content !== undefined) {
      return {
        type: "file",
        bytes: yield* decodeContent(input.content, input.encoding, "The content"),
      } satisfies ContentInput;
    }
    if (input.siteFiles !== undefined) {
      return { type: "site", files: yield* parseSiteFiles(input.siteFiles) } satisfies ContentInput;
    }
    if (input.siteZipBase64 !== undefined) {
      const zip = yield* decodeContent(input.siteZipBase64, "base64", "The site zip");
      const files = yield* extractZipEntries(zip, { stripSingleRootDir: true });
      return { type: "site", files: yield* validateSiteFiles(files) } satisfies ContentInput;
    }
    return { type: "none" } satisfies ContentInput;
  });

  const commitChange = (
    ctx: ProjectContext,
    paths: ReadonlyArray<string>,
    message: string,
    actor: ArtifactActor,
  ) => git.commit({ projectDir: ctx.dir, paths: [...paths, META_FILE], message, actor });

  /** Entries that still claim a path under `target`, which is free on disk, were lost out of band. */
  const dropStaleClaims = (artifacts: Record<string, MetaEntry>, target: string) => {
    for (const [id, entry] of Object.entries(artifacts)) {
      if (isSameOrInside(entry.path, target)) delete artifacts[id];
    }
  };

  const checkWritableTarget = Effect.fn("ArtifactService.checkWritableTarget")(function* (
    ctx: ProjectContext,
    relativePath: string,
  ) {
    yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, relativePath), {
      forWrite: true,
    });
    const site = yield* findSiteAncestor(ctx.dir, relativePath);
    if (Option.isSome(site)) {
      return yield* invalidPath(`${relativePath} is inside the site ${site.value}.`);
    }
    if (Option.isSome(yield* lstatType(absoluteOf(ctx, relativePath)))) {
      return yield* new ArtifactError({
        code: "already_exists",
        message: `${relativePath} already exists.`,
      });
    }
  });

  const createLocked = Effect.fn("ArtifactService.createLocked")(function* (
    ctx: ProjectContext,
    input: {
      readonly path: string;
      readonly content: Exclude<ContentInput, { readonly type: "none" }>;
      readonly title?: string | undefined;
      readonly description?: string | undefined;
      readonly actor: ArtifactActor;
      readonly message: string;
    },
  ) {
    if (input.content.type === "file") yield* checkNotSiteEntry(input.path);
    yield* checkWritableTarget(ctx, input.path);
    const meta = yield* readMeta(ctx);
    if (input.content.type === "file") yield* writeBytes(ctx, input.path, input.content.bytes);
    else yield* writeSite(ctx, input.path, input.content.files);
    const artifacts = { ...meta.artifacts };
    dropStaleClaims(artifacts, input.path);
    const artifactId = `art_${yield* randomUuidV4}`;
    const title = input.title?.trim();
    const description = input.description?.trim();
    artifacts[artifactId] = {
      path: input.path,
      ...(title === undefined || title.length === 0 ? {} : { title }),
      ...(description === undefined || description.length === 0 ? {} : { description }),
      createdAt: yield* nowIso,
    };
    yield* writeMeta(ctx, artifacts);
    yield* commitChange(ctx, [input.path], input.message, input.actor);
    return artifactId;
  });

  const resolveTracked = Effect.fn("ArtifactService.resolveTracked")(function* (
    ctx: ProjectContext,
    key: string,
    actor: ArtifactActor,
  ) {
    const meta = yield* readMeta(ctx);
    const resolved = yield* resolveKey(ctx, meta, key);
    if (resolved.artifactId !== null) return { ...resolved, artifactId: resolved.artifactId };
    const artifactId = `art_${yield* randomUuidV4}`;
    const entry: MetaEntry = { path: resolved.scanned.path, createdAt: yield* nowIso };
    yield* writeMeta(ctx, { ...meta.artifacts, [artifactId]: entry });
    yield* commitChange(ctx, [resolved.scanned.path], `Track ${resolved.scanned.path}`, actor);
    return { ...resolved, artifactId, entry };
  });

  const attachLocked = (
    ctx: ProjectContext,
    threadId: ThreadId,
    artifactId: string,
    pinnedPath: string,
    actor: ArtifactActor,
  ) =>
    links.attach({
      threadId,
      projectId: ctx.projectId,
      artifactId,
      pinnedPath,
      attachedBy: actorLabel(actor),
    });

  const reresolve = (ctx: ProjectContext, artifactId: string, threadId?: ThreadId) =>
    readMeta(ctx).pipe(
      Effect.flatMap((meta) => resolveKey(ctx, meta, artifactId)),
      Effect.flatMap((resolved) => summarize(ctx, resolved, threadId)),
    );

  const list = Effect.fn("ArtifactService.list")(function* (input: ArtifactListInput) {
    if (input.scope === "thread" && input.threadId === undefined) {
      return yield* invalidInput("The thread scope needs a threadId.");
    }
    const ctx = yield* projectContext(input.projectId);
    const meta = yield* readMeta(ctx);
    const scanned = yield* scanProjectArtifacts(ctx.dir);
    const attachments = yield* links.listForProject(ctx.projectId);
    const commits = yield* git.latestCommitByPath(ctx.dir);
    const onDisk = new Set(scanned.map((item) => item.path));
    const threadsByArtifact = new Map<string, Array<ThreadId>>();
    for (const attachment of attachments) {
      const threads = threadsByArtifact.get(attachment.artifactId) ?? [];
      threads.push(attachment.threadId);
      threadsByArtifact.set(attachment.artifactId, threads);
    }
    const threadAttachments = attachments.filter(
      (attachment) => attachment.threadId === input.threadId,
    );
    const attachedIds = new Set(threadAttachments.map((attachment) => attachment.artifactId));

    const missingAttachments: Array<MissingThreadAttachment> =
      input.scope === "thread"
        ? threadAttachments
            .filter((attachment) => {
              const entry = meta.artifacts[attachment.artifactId];
              return entry === undefined || !onDisk.has(entry.path);
            })
            .map((attachment) => ({
              artifactId: attachment.artifactId,
              threadId: attachment.threadId,
              projectId: ctx.projectId,
              lastKnownPath: attachment.pinnedPath,
              attachedAt: attachment.attachedAt,
              reason: "missing_on_disk",
            }))
        : [];

    const folder =
      input.folder === undefined || input.folder.trim() === "" || input.folder.trim() === "/"
        ? ""
        : yield* requireArtifactPath(input.folder.trim());
    const pathIds = idsByPath(meta.artifacts);
    const candidates = scanned
      .map((item) => {
        const artifactId = pathIds.get(item.path) ?? null;
        return {
          scanned: item,
          artifactId,
          entry: artifactId === null ? undefined : meta.artifacts[artifactId],
        } satisfies Resolved;
      })
      .filter(
        (item) =>
          (input.scope === "project" ||
            (item.artifactId !== null && attachedIds.has(item.artifactId))) &&
          (folder === "" || item.scanned.path.startsWith(`${folder}/`)) &&
          (input.kind === undefined || item.scanned.kind === input.kind),
      );

    const query = input.query?.trim().toLowerCase() ?? "";
    const titled: Array<{ readonly resolved: Resolved; readonly title?: string }> = [];
    for (const resolved of candidates) {
      if (query.length === 0) {
        titled.push({ resolved });
        continue;
      }
      const title = yield* titleOf(ctx, resolved.scanned, resolved.entry);
      const haystack = [title, resolved.scanned.path, resolved.entry?.description ?? ""]
        .join("\n")
        .toLowerCase();
      if (haystack.includes(query)) titled.push({ resolved, title });
    }

    const after = input.cursor === undefined ? undefined : yield* decodeCursor(input.cursor);
    const remaining =
      after === undefined
        ? titled
        : titled.filter((item) => compareArtifactPaths(item.resolved.scanned.path, after) > 0);
    const limit = input.limit ?? ARTIFACT_LIST_DEFAULT_LIMIT;
    const page = remaining.slice(0, limit);
    const items = yield* Effect.forEach(page, (item) =>
      buildSummary(ctx, {
        resolved: item.resolved,
        revision: revisionFrom(commits, item.resolved.scanned),
        attachedThreadIds:
          item.resolved.artifactId === null
            ? []
            : (threadsByArtifact.get(item.resolved.artifactId) ?? []),
        threadId: input.threadId,
        ...(item.title === undefined ? {} : { title: item.title }),
      }),
    );
    const last = page.at(-1);
    return {
      items,
      nextCursor:
        remaining.length > page.length && last !== undefined
          ? encodeCursor(last.resolved.scanned.path)
          : null,
      totalCount: titled.length,
      missingAttachments,
    } satisfies ArtifactListResult;
  });

  const readBytes = (ctx: ProjectContext, relativePath: string) =>
    fs
      .readFile(absoluteOf(ctx, relativePath))
      .pipe(Effect.mapError(toStorageError(`Could not read ${relativePath}`)));

  const get = Effect.fn("ArtifactService.get")(function* (input: ArtifactGetInput) {
    const { ctx, resolved } = yield* resolveForRead(input.projectId, input.key);
    const artifact = yield* summarize(ctx, resolved);
    const { scanned } = resolved;
    const revision =
      input.revision === undefined
        ? artifact.revision
        : yield* git.resolveRevision(ctx.dir, input.revision);
    const includeContent = input.includeContent !== false;
    const maxBytes = input.maxBytes ?? DEFAULT_READ_MAX_BYTES;
    const readAt = (relativePath: string) =>
      input.revision === undefined || revision === null
        ? readBytes(ctx, relativePath)
        : git.readFileAtRevision(ctx.dir, relativePath, revision);

    if (scanned.kind === "site") {
      const files =
        input.revision === undefined || revision === null
          ? (scanned.siteFiles ?? [])
          : yield* git.listFilesAtRevision(ctx.dir, scanned.path, revision);
      const siteFiles = files.map((file) => ({
        relativePath: file.relativePath,
        sizeBytes: file.sizeBytes,
        mimeType: inferMimeType(file.relativePath),
      }));
      if (!includeContent) return { artifact, siteFiles, revision } satisfies ArtifactReadResult;
      const entry = yield* readAt(`${scanned.path}/${SITE_ENTRY}`);
      return {
        artifact,
        siteFiles,
        revision,
        content: new TextDecoder().decode(entry.slice(0, maxBytes)),
        encoding: "utf8",
        truncated: entry.length > maxBytes,
      } satisfies ArtifactReadResult;
    }
    if (!includeContent) return { artifact, revision } satisfies ArtifactReadResult;
    const bytes = yield* readAt(scanned.path);
    if (TEXT_KINDS.has(scanned.kind)) {
      return {
        artifact,
        revision,
        content: new TextDecoder().decode(bytes.slice(0, maxBytes)),
        encoding: "utf8",
        truncated: bytes.length > maxBytes,
      } satisfies ArtifactReadResult;
    }
    return bytes.length > maxBytes
      ? ({ artifact, revision, truncated: true } satisfies ArtifactReadResult)
      : ({
          artifact,
          revision,
          content: Buffer.from(bytes).toString("base64"),
          encoding: "base64",
          truncated: false,
        } satisfies ArtifactReadResult);
  });

  const history = Effect.fn("ArtifactService.history")(function* (input: ArtifactHistoryInput) {
    const ctx = yield* projectContext(input.projectId);
    const meta = yield* readMeta(ctx);
    const limit = input.limit ?? DEFAULT_HISTORY_LIMIT;
    const relativePath = yield* resolveKey(ctx, meta, input.key).pipe(
      Effect.map((resolved) => resolved.scanned.path),
      Effect.catchIf(
        (error) => error.code === "not_found" && !isArtifactId(input.key),
        () => parseKeyPath(input.key),
      ),
    );
    return yield* git.logForArtifact(ctx.dir, relativePath, limit);
  });

  const create = (input: ArtifactCreateInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const relativePath = yield* requireArtifactPath(input.path);
        const content = yield* parseContent(input);
        if (content.type === "none") {
          return yield* invalidInput("Give the content, siteFiles, or siteZipBase64.");
        }
        const artifactId = yield* createLocked(ctx, {
          path: relativePath,
          content,
          title: input.title,
          description: input.description,
          actor: input.actor,
          message: `Create ${relativePath}`,
        });
        yield* changed(ctx, "created", { artifactKey: artifactId, path: relativePath });
        if (input.attachToThreadId !== undefined) {
          yield* attachLocked(ctx, input.attachToThreadId, artifactId, relativePath, input.actor);
          yield* changed(ctx, "attached", {
            artifactKey: artifactId,
            path: relativePath,
            threadId: input.attachToThreadId,
          });
        }
        return yield* reresolve(ctx, artifactId, input.attachToThreadId);
      }),
    );

  const contentForConflict = Effect.fn("ArtifactService.contentForConflict")(function* (
    ctx: ProjectContext,
    scanned: ScannedArtifact,
  ) {
    const file =
      scanned.kind === "site"
        ? `${scanned.path}/${SITE_ENTRY}`
        : TEXT_KINDS.has(scanned.kind)
          ? scanned.path
          : undefined;
    if (file === undefined) return undefined;
    return new TextDecoder().decode(yield* readBytes(ctx, file));
  });

  const update = (input: ArtifactUpdateInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const meta = yield* readMeta(ctx);
        const resolved = yield* resolveKey(ctx, meta, input.key);
        const { scanned } = resolved;
        if (input.expectedRevision !== undefined) {
          const current = yield* git.latestRevision(ctx.dir, scanned.path);
          if (current !== input.expectedRevision) {
            const currentContent = yield* contentForConflict(ctx, scanned);
            return yield* new ArtifactError({
              code: "revision_conflict",
              message: `${scanned.path} changed since revision ${input.expectedRevision ?? "(none)"}.`,
              currentRevision: current,
              ...(currentContent === undefined ? {} : { currentContent }),
            });
          }
        }
        const content = yield* parseContent(input);
        if (content.type === "file") {
          if (scanned.kind === "site") {
            return yield* invalidInput(`${scanned.path} is a site; update it with siteFiles.`);
          }
          yield* writeBytes(ctx, scanned.path, content.bytes);
        } else if (content.type === "site") {
          if (scanned.kind !== "site") {
            return yield* invalidInput(`${scanned.path} is a file; update it with content.`);
          }
          yield* writeSite(ctx, scanned.path, content.files);
        }
        const artifactId = resolved.artifactId ?? `art_${yield* randomUuidV4}`;
        const base: MetaEntry = resolved.entry ?? {
          path: scanned.path,
          createdAt: yield* nowIso,
        };
        const next: { -readonly [K in keyof MetaEntry]: MetaEntry[K] } = { ...base };
        for (const field of ["title", "description"] as const) {
          const value = input[field];
          if (value === undefined) continue;
          const trimmed = value?.trim() ?? "";
          if (trimmed.length === 0) delete next[field];
          else next[field] = trimmed;
        }
        yield* writeMeta(ctx, { ...meta.artifacts, [artifactId]: next });
        yield* commitChange(ctx, [scanned.path], `Update ${scanned.path}`, input.actor);
        yield* changed(ctx, "updated", { artifactKey: artifactId, path: scanned.path });
        return yield* reresolve(ctx, artifactId);
      }),
    );

  const move = (input: ArtifactMoveInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const meta = yield* readMeta(ctx);
        const toPath = yield* requireArtifactPath(input.toPath);
        const source = yield* resolveKey(ctx, meta, input.key).pipe(
          Effect.map((resolved) => ({ path: resolved.scanned.path, resolved })),
          Effect.catchIf(
            (error) => error.code === "not_found" && !isArtifactId(input.key),
            () =>
              Effect.gen(function* () {
                const folder = yield* parseKeyPath(input.key);
                yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, folder));
                const type = yield* lstatType(absoluteOf(ctx, folder));
                if (Option.getOrUndefined(type) !== "Directory") {
                  return yield* notFound(`Nothing to move at ${folder}.`);
                }
                return { path: folder, resolved: undefined };
              }),
          ),
        );
        const fromPath = source.path;
        if (isSameOrInside(toPath, fromPath)) {
          return yield* invalidPath(`Cannot move ${fromPath} into itself.`);
        }
        if (source.resolved !== undefined && source.resolved.scanned.kind !== "site") {
          yield* checkNotSiteEntry(toPath);
        }
        yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, fromPath), {
          forWrite: true,
        });
        yield* checkWritableTarget(ctx, toPath);
        const staged =
          source.resolved === undefined
            ? (yield* git.trackedFiles(ctx.dir, [fromPath])).flatMap((file) => [
                file,
                `${toPath}${file.slice(fromPath.length)}`,
              ])
            : [fromPath, toPath];
        const toAbsolute = absoluteOf(ctx, toPath);
        yield* fs
          .makeDirectory(path.dirname(toAbsolute), { recursive: true })
          .pipe(Effect.mapError(toStorageError(`Could not create the folder for ${toPath}`)));
        yield* fs
          .rename(absoluteOf(ctx, fromPath), toAbsolute)
          .pipe(Effect.mapError(toStorageError(`Could not move ${fromPath}`)));

        const artifacts = { ...meta.artifacts };
        dropStaleClaims(artifacts, toPath);
        if (source.resolved !== undefined && source.resolved.artifactId === null) {
          artifacts[`art_${yield* randomUuidV4}`] = { path: fromPath, createdAt: yield* nowIso };
        }
        const moved: Array<{ artifactId: string; fromPath: string; toPath: string }> = [];
        for (const [artifactId, entry] of Object.entries(artifacts)) {
          if (!isSameOrInside(entry.path, fromPath)) continue;
          const nextPath = `${toPath}${entry.path.slice(fromPath.length)}`;
          artifacts[artifactId] = { ...entry, path: nextPath };
          moved.push({ artifactId, fromPath: entry.path, toPath: nextPath });
        }
        yield* writeMeta(ctx, artifacts);
        yield* commitChange(ctx, staged, `Move ${fromPath} to ${toPath}`, input.actor);
        for (const item of moved) {
          yield* links.updatePinnedPath(ctx.projectId, item.artifactId, item.toPath);
        }
        yield* changed(ctx, "moved", {
          path: toPath,
          ...(source.resolved === undefined || moved[0] === undefined
            ? {}
            : { artifactKey: moved[0].artifactId }),
        });
        return {
          fromPath,
          toPath,
          moved: moved.toSorted((left, right) => compareArtifactPaths(left.toPath, right.toPath)),
        } satisfies ArtifactMoveResult;
      }),
    );

  const deleteArtifact = (input: ArtifactDeleteInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const meta = yield* readMeta(ctx);
        const resolved = yield* resolveKey(ctx, meta, input.key);
        const deletedPath = resolved.scanned.path;
        yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, deletedPath), {
          forWrite: true,
        });
        yield* removePath(ctx, deletedPath);
        const artifacts = { ...meta.artifacts };
        if (resolved.artifactId !== null) delete artifacts[resolved.artifactId];
        yield* writeMeta(ctx, artifacts);
        yield* commitChange(ctx, [deletedPath], `Delete ${deletedPath}`, input.actor);
        const detachedThreadIds =
          resolved.artifactId === null
            ? []
            : yield* links.deleteForArtifact(ctx.projectId, resolved.artifactId);
        yield* changed(ctx, "deleted", {
          path: deletedPath,
          ...(resolved.artifactId === null ? {} : { artifactKey: resolved.artifactId }),
        });
        return {
          deletedPath,
          artifactId: resolved.artifactId,
          detachedThreadIds,
        } satisfies ArtifactDeleteResult;
      }),
    );

  const restore = (input: ArtifactRestoreInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const meta = yield* readMeta(ctx);
        const sha = yield* git.resolveRevision(ctx.dir, input.revision);
        const target = yield* resolveKey(ctx, meta, input.key).pipe(
          Effect.map((resolved) => ({
            path: resolved.scanned.path,
            isSite: resolved.scanned.kind === "site",
          })),
          Effect.catchIf(
            (error) => error.code === "not_found" && !isArtifactId(input.key),
            () =>
              Effect.gen(function* () {
                const relativePath = yield* parseKeyPath(input.key);
                const files = yield* git.listFilesAtRevision(ctx.dir, relativePath, sha);
                return {
                  path: relativePath,
                  isSite: files.some((file) => file.relativePath === SITE_ENTRY),
                };
              }),
          ),
        );
        yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, target.path), {
          forWrite: true,
        });
        yield* git.restoreFromRevision({
          projectDir: ctx.dir,
          relativePath: target.path,
          isSite: target.isSite,
          rev: sha,
          actor: input.actor,
        });
        const restored = yield* resolveKey(
          ctx,
          yield* readMeta(ctx),
          `${PATH_KEY_PREFIX}${target.path}`,
        );
        yield* changed(ctx, "restored", {
          path: target.path,
          artifactKey: restored.artifactId ?? `${PATH_KEY_PREFIX}${target.path}`,
        });
        return yield* summarize(ctx, restored);
      }),
    );

  const attach = (input: ArtifactAttachInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const resolved = yield* resolveTracked(ctx, input.key, input.actor);
        const { artifactId } = resolved;
        yield* attachLocked(ctx, input.threadId, artifactId, resolved.scanned.path, input.actor);
        yield* changed(ctx, "attached", {
          artifactKey: artifactId,
          path: resolved.scanned.path,
          threadId: input.threadId,
        });
        return yield* summarize(ctx, resolved, input.threadId);
      }),
    );

  const detach = (input: ArtifactDetachInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const artifactId = isArtifactId(input.key)
          ? input.key
          : yield* readMeta(ctx).pipe(
              Effect.flatMap((meta) => resolveKey(ctx, meta, input.key)),
              Effect.map((resolved) => resolved.artifactId),
            );
        if (artifactId === null) return { detached: false };
        const detached = yield* links.detach(input.threadId, artifactId);
        if (detached) {
          yield* changed(ctx, "detached", { artifactKey: artifactId, threadId: input.threadId });
        }
        return { detached };
      }),
    );

  const relink = (input: ArtifactRelinkInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const existing = (yield* links.listForThread(input.threadId, ctx.projectId)).find(
          (attachment) => attachment.artifactId === input.fromArtifactId,
        );
        if (existing === undefined) {
          return yield* notFound(`The thread has no attachment ${input.fromArtifactId}.`);
        }
        const target = yield* resolveTracked(ctx, input.toKey, input.actor);
        const { artifactId } = target;
        yield* links.relink({
          threadId: input.threadId,
          projectId: ctx.projectId,
          fromArtifactId: input.fromArtifactId,
          toArtifactId: artifactId,
          pinnedPath: target.scanned.path,
        });
        yield* changed(ctx, "relinked", {
          artifactKey: artifactId,
          path: target.scanned.path,
          threadId: input.threadId,
        });
        return yield* summarize(ctx, target, input.threadId);
      }),
    );

  const defaultPromotePath = Effect.fn("ArtifactService.defaultPromotePath")(function* (
    ctx: ProjectContext,
    stem: string,
    extension: string,
  ) {
    for (let attempt = 1; attempt <= 1000; attempt += 1) {
      const candidate = `${stem}${attempt === 1 ? "" : `-${attempt}`}${extension}`;
      if (Option.isNone(yield* lstatType(absoluteOf(ctx, candidate)))) return candidate;
    }
    return yield* new ArtifactError({
      code: "already_exists",
      message: `Every name like ${stem}${extension} is taken; give a targetPath.`,
    });
  });

  const promoteAttachment = (input: ArtifactPromoteInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const owner = parseThreadSegmentFromAttachmentId(input.attachmentId);
        if (owner === null) {
          return yield* new ArtifactError({
            code: "attachment_invalid",
            message: `${input.attachmentId} is not an attachment id.`,
          });
        }
        if (owner !== toSafeThreadAttachmentSegment(input.threadId)) {
          return yield* new ArtifactError({
            code: "attachment_invalid",
            message: `Attachment ${input.attachmentId} belongs to another thread.`,
          });
        }
        const source = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: input.attachmentId,
        });
        if (source === null) {
          return yield* notFound(`Attachment ${input.attachmentId} is gone.`);
        }
        const bytes = yield* fs
          .readFile(source)
          .pipe(Effect.mapError(toStorageError("Could not read the attachment")));
        const extension = path.extname(source).toLowerCase();
        const targetPath =
          input.targetPath === undefined
            ? yield* defaultPromotePath(
                ctx,
                slugify(input.title ?? "") || input.attachmentId,
                extension,
              )
            : yield* requireArtifactPath(input.targetPath);
        const artifactId = yield* createLocked(ctx, {
          path: targetPath,
          content: { type: "file", bytes },
          title: input.title,
          description: input.description,
          actor: input.actor,
          message: `Promote attachment ${input.attachmentId} to ${targetPath}`,
        });
        yield* changed(ctx, "promoted", {
          artifactKey: artifactId,
          path: targetPath,
          threadId: input.threadId,
        });
        if (input.attachToThread !== false) {
          yield* attachLocked(ctx, input.threadId, artifactId, targetPath, input.actor);
          yield* changed(ctx, "attached", {
            artifactKey: artifactId,
            path: targetPath,
            threadId: input.threadId,
          });
        }
        return yield* reresolve(ctx, artifactId, input.threadId);
      }),
    );

  const presentArtifact = Effect.fn("ArtifactService.presentArtifact")(function* (
    input: ArtifactPresentInput,
  ) {
    const { ctx, resolved } = yield* resolveForRead(input.projectId, input.key);
    const summary = yield* summarize(ctx, resolved, input.threadId);
    const event = {
      type: "present",
      projectId: ctx.projectId,
      threadId: input.threadId,
      artifactKey: summary.key,
      path: summary.path,
      title: summary.title,
      kind: summary.kind,
      presentedBy: input.presentedBy,
      requestedAt: yield* nowIso,
    } satisfies ArtifactPresentEvent;
    yield* publish(event);
    return event;
  });

  const subscribe = (projectId?: ProjectId) =>
    Stream.fromPubSub(events).pipe(
      Stream.filter((event) => projectId === undefined || event.projectId === projectId),
    );

  const getRemote = Effect.fn("ArtifactService.getRemote")(function* (projectId: ProjectId) {
    const remote = yield* links.getProjectRemote(projectId);
    return {
      defaultGithubOrg: yield* links.getDefaultGithubOrg,
      remoteUrl: remote?.remoteUrl ?? null,
      remoteOwner: remote?.remoteOwner ?? null,
      remoteRepo: remote?.remoteRepo ?? null,
      remoteBranch: remote?.remoteBranch ?? "main",
      visibility: remote?.visibility ?? null,
      lastSyncedAt: remote?.lastSyncedAt ?? null,
      lastSyncError: remote?.lastSyncError ?? null,
    } satisfies ArtifactRemoteView;
  });

  const ensureFirstCommit = Effect.fn("ArtifactService.ensureFirstCommit")(function* (
    ctx: ProjectContext,
  ) {
    if (yield* git.hasCommits(ctx.dir)) return;
    yield* writeMeta(ctx, { ...(yield* readMeta(ctx)).artifacts });
    yield* commitChange(ctx, [], "Start the artifact library", SYSTEM_ACTOR);
  });

  const createRemote = (input: ArtifactCreateRemoteInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const org = input.org?.trim() || (yield* links.getDefaultGithubOrg);
        if (org === null) {
          return yield* invalidInput("Name a GitHub org, or set a default org first.");
        }
        const repoName = input.repoName?.trim() || `${ctx.projectId}-artifacts`;
        yield* ensureFirstCommit(ctx);
        const created = yield* git.createPrivateGithubRepo({
          projectDir: ctx.dir,
          org,
          repoName,
          description: input.description,
        });
        yield* links.saveProjectRemote({
          projectId: ctx.projectId,
          remoteUrl: created.remoteUrl,
          remoteOwner: org,
          remoteRepo: repoName,
          remoteBranch: "main",
          visibility: "private",
          lastSyncedAt: yield* nowIso,
          lastSyncError: null,
        });
        yield* changed(ctx, "synced", {});
        return yield* getRemote(ctx.projectId);
      }),
    );

  const connectRemote = (input: ArtifactConnectRemoteInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const branch = input.branch?.trim() || "main";
        yield* git.connectRemote({ projectDir: ctx.dir, remoteUrl: input.remoteUrl, branch });
        const { owner, repo } = ArtifactGit.parseRemoteOwnerRepo(input.remoteUrl);
        yield* links.saveProjectRemote({
          projectId: ctx.projectId,
          remoteUrl: input.remoteUrl,
          remoteOwner: owner,
          remoteRepo: repo,
          remoteBranch: branch,
          visibility: null,
          lastSyncedAt: null,
          lastSyncError: null,
        });
        return yield* getRemote(ctx.projectId);
      }),
    );

  const syncRemote = (input: ArtifactSyncRemoteInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const remote = yield* links.getProjectRemote(ctx.projectId);
        if (remote === null || remote.remoteUrl === null) {
          return yield* new ArtifactError({
            code: "remote_error",
            message: "This library has no remote to sync with.",
          });
        }
        yield* git
          .syncRemote({
            projectDir: ctx.dir,
            branch: remote.remoteBranch,
            direction: input.direction,
          })
          .pipe(
            Effect.tapError((error) =>
              links.saveProjectRemote({ ...remote, lastSyncError: error.message }),
            ),
          );
        yield* links.saveProjectRemote({
          ...remote,
          lastSyncedAt: yield* nowIso,
          lastSyncError: null,
        });
        yield* changed(ctx, "synced", {});
        return yield* getRemote(ctx.projectId);
      }),
    );

  const disconnectRemote = (projectId: ProjectId) =>
    mutate(projectId, (ctx) =>
      Effect.gen(function* () {
        yield* git.disconnectRemote({ projectDir: ctx.dir });
        yield* links.clearProjectRemote(ctx.projectId);
        return yield* getRemote(ctx.projectId);
      }),
    );

  const setDefaultGithubOrg = Effect.fn("ArtifactService.setDefaultGithubOrg")(function* (
    org: string | null,
  ) {
    const trimmed = org?.trim() ?? "";
    if (trimmed.length > 0 && !ArtifactGit.isValidGithubName(trimmed)) {
      return yield* invalidInput(`"${trimmed}" is not a GitHub owner name.`);
    }
    const value = trimmed.length === 0 ? null : trimmed;
    yield* links.setDefaultGithubOrg(value);
    return { defaultGithubOrg: value };
  });

  const resolveArtifactTarget = Effect.fn("ArtifactService.resolveArtifactTarget")(function* (
    projectId: ProjectId,
    rawPath: string,
  ) {
    const ctx = yield* projectContext(projectId);
    const relativePath = yield* requireArtifactPath(rawPath);
    yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, relativePath));
    const site = yield* findSiteAncestor(ctx.dir, relativePath);
    const scanned = Option.isSome(site)
      ? Option.none<ScannedArtifact>()
      : yield* statArtifact(ctx.dir, relativePath);
    const artifactPath = Option.isSome(site) ? site.value : relativePath;
    const isSite = Option.isSome(site) || Option.getOrUndefined(scanned)?.kind === "site";
    if (Option.isNone(site) && Option.isNone(scanned)) {
      return yield* notFound(`No artifact at ${relativePath}.`);
    }
    const filePath = Option.isNone(site) && isSite ? `${relativePath}/${SITE_ENTRY}` : relativePath;
    const absolutePath = absoluteOf(ctx, filePath);
    const info = yield* fs
      .lstat(absolutePath)
      .pipe(Effect.mapError(() => notFound(`No file at ${filePath}.`)));
    if (info.type !== "File") return yield* notFound(`No file at ${filePath}.`);
    return {
      projectId: ctx.projectId,
      artifactPath,
      isSite,
      filePath,
      absolutePath,
      mimeType: inferMimeType(filePath),
      sizeBytes: Number(info.size),
    } satisfies ArtifactTarget;
  });

  const readArtifactFileBytes = Effect.fn("ArtifactService.readArtifactFileBytes")(function* (
    projectId: ProjectId,
    relativePath: string,
  ) {
    const target = yield* resolveArtifactTarget(projectId, relativePath);
    return yield* fs
      .readFile(target.absolutePath)
      .pipe(Effect.mapError(toStorageError(`Could not read ${target.filePath}`)));
  });

  const resolveSite = Effect.fn("ArtifactService.resolveSite")(function* (
    projectId: ProjectId,
    key: string,
  ) {
    const { ctx, resolved } = yield* resolveForRead(projectId, key);
    if (resolved.scanned.kind !== "site") {
      return yield* invalidInput(`${resolved.scanned.path} is not a site.`);
    }
    return { ctx, scanned: resolved.scanned };
  });

  const listSiteFiles = Effect.fn("ArtifactService.listSiteFiles")(function* (
    projectId: ProjectId,
    key: string,
  ) {
    const { scanned } = yield* resolveSite(projectId, key);
    return (scanned.siteFiles ?? []).map((file) => ({
      relativePath: file.relativePath,
      sizeBytes: file.sizeBytes,
      mimeType: inferMimeType(file.relativePath),
    }));
  });

  const exportSiteZip = Effect.fn("ArtifactService.exportSiteZip")(function* (
    projectId: ProjectId,
    key: string,
  ) {
    const { ctx, scanned } = yield* resolveSite(projectId, key);
    const root = baseNameOf(scanned.path);
    const entries: Array<ZipEntry> = [];
    for (const file of scanned.siteFiles ?? []) {
      entries.push({
        relativePath: `${root}/${file.relativePath}`,
        bytes: yield* readBytes(ctx, `${scanned.path}/${file.relativePath}`),
      });
    }
    return { fileName: `${root}.zip`, bytes: createZipBuffer(entries) };
  });

  return ArtifactService.of({
    list: provided(list),
    get: provided(get),
    history: provided(history),
    create: provided(create),
    update: provided(update),
    move: provided(move),
    delete: provided(deleteArtifact),
    restore: provided(restore),
    attach: provided(attach),
    detach: provided(detach),
    relink: provided(relink),
    promoteAttachment: provided(promoteAttachment),
    presentArtifact: provided(presentArtifact),
    subscribe,
    getRemote,
    createRemote: provided(createRemote),
    connectRemote: provided(connectRemote),
    syncRemote: provided(syncRemote),
    disconnectRemote: provided(disconnectRemote),
    setDefaultGithubOrg,
    resolveArtifactTarget: provided(resolveArtifactTarget),
    readArtifactFileBytes: provided(readArtifactFileBytes),
    listSiteFiles: provided(listSiteFiles),
    exportSiteZip: provided(exportSiteZip),
  });
});

export const layer = Layer.effect(ArtifactService, make);
