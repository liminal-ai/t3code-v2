// oxlint-disable-next-line effecttsgo/node-builtin-import -- the working-tree digest hashes files as they stream in.
import * as NodeCrypto from "node:crypto";

import { ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ARTIFACT_LIST_DEFAULT_LIMIT,
  ArtifactError,
  artifactDirectPath,
  artifactViewerPath,
  type ArtifactActor,
  type ArtifactArchiveInput,
  type ArtifactChangeReason,
  type ArtifactConnectRemoteInput,
  type ArtifactCreateInput,
  type ArtifactCreateRemoteInput,
  type ArtifactDeleteInput,
  type ArtifactDeleteResult,
  type ArtifactEvent,
  type ArtifactGetInput,
  type ArtifactHistoryEntry,
  type ArtifactHistoryInput,
  type ArtifactKind,
  type ArtifactListInput,
  type ArtifactListResult,
  type ArtifactMoveInput,
  type ArtifactMoveResult,
  type ArtifactPresentEvent,
  type ArtifactPresentInput,
  type ArtifactPromoteInput,
  type ArtifactReadResult,
  type ArtifactRemoteView,
  type ArtifactRestoreInput,
  type ArtifactSiteFileEntry,
  type ArtifactSiteFileInput,
  type ArtifactSummary,
  type ArtifactSyncRemoteInput,
  type ArtifactUnarchiveInput,
  type ArtifactUpdateInput,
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
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ArtifactConfigStore from "./ArtifactConfigStore.ts";
import * as ArtifactGit from "./ArtifactGit.ts";
import {
  META_FILE,
  SITE_ENTRY,
  TEXT_KINDS,
  archiveDirForId,
  archiveStoragePath,
  artifactProjectDir,
  assertContainedArchivePath,
  assertContainedNoSymlinkEscape,
  baseNameOf,
  compareArtifactPaths,
  deriveTitle,
  findSiteAncestor,
  folderOf,
  inferArtifactKind,
  inferMimeType,
  isArtifactId,
  isSameOrInside,
  normalizeArtifactRelativePath,
  parseArchiveStoragePath,
  requireArtifactPath,
  scanProjectArtifacts,
  statArtifact,
  toStorageError,
  type ScannedArtifact,
} from "./ArtifactPaths.ts";
import { createZipBuffer, extractZipEntries, findPathClash, type ZipEntry } from "./ArtifactZip.ts";

const ArchiveRecord = Schema.Struct({
  archivedAt: Schema.String,
  storagePath: Schema.String,
});

const MetaEntry = Schema.Struct({
  path: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  createdByThreadId: Schema.optionalKey(ThreadId),
  archived: Schema.optionalKey(ArchiveRecord),
  grantVersion: Schema.optionalKey(Schema.Finite),
  /** The path of the untracked file or site T3 first gave this id, whose earlier commits it keeps. */
  adoptedFrom: Schema.optionalKey(Schema.String),
});
type MetaEntry = typeof MetaEntry.Type;

const storagePathOf = (entry: MetaEntry) => entry.archived?.storagePath ?? entry.path;

/** Archive and restore bump it, so no delivery grant made before either keeps serving. */
const grantVersionOf = (entry: MetaEntry) => entry.grantVersion ?? 0;

const ArtifactMeta = Schema.Struct({
  version: Schema.Literal(1),
  artifacts: Schema.Record(Schema.String, MetaEntry),
});
type ArtifactMeta = typeof ArtifactMeta.Type;

const MetaJson = Schema.fromJsonString(ArtifactMeta, { space: 2 });
const decodeMeta = Schema.decodeEffect(MetaJson);
const encodeMeta = Schema.encodeEffect(MetaJson);

const EMPTY_META: ArtifactMeta = { version: 1, artifacts: {} };
const DIRTY_PREFIX = "dirty:";
const PATH_KEY_PREFIX = "path:";
const HEAD_BYTES = 64 * 1024;
const DEFAULT_READ_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_HISTORY_LIMIT = 50;
const SYSTEM_ACTOR: ArtifactActor = { kind: "system", label: "T3" };

/** Birth time tells a new file from an old one that left its inode number free for reuse. */
const FileIdentity = Schema.Struct({
  device: Schema.String,
  inode: Schema.String,
  birthtimeMs: Schema.optionalKey(Schema.Finite),
});
type FileIdentity = typeof FileIdentity.Type;

/** What must still sit at a path for a working-tree link to keep answering for it. */
export const ArtifactIdentity = Schema.Union([
  Schema.Struct({ artifactId: Schema.String, grantVersion: Schema.optionalKey(Schema.Finite) }),
  Schema.Struct({
    untracked: Schema.Literal(true),
    fileIdentity: Schema.optionalKey(FileIdentity),
  }),
]);
export type ArtifactIdentity = typeof ArtifactIdentity.Type;

export interface ArtifactTarget {
  readonly projectId: ProjectId;
  /** Where the file is read from: the file itself, or its site folder. */
  readonly artifactPath: string;
  readonly isSite: boolean;
  readonly isSiteRoot: boolean;
  readonly filePath: string;
  readonly mimeType: string;
  readonly identity: ArtifactIdentity;
  readonly source:
    | { readonly type: "working"; readonly absolutePath: string; readonly sizeBytes: number }
    | { readonly type: "revision"; readonly revision: string };
}

export interface ArtifactTargetInput {
  readonly projectId: ProjectId;
  /** A path in the library, or with `artifactId`, the path the artifact had when the link was made. */
  readonly path: string;
  readonly artifactId?: string | undefined;
  readonly revision?: string | undefined;
}

interface ArtifactSiteFileReadInput {
  readonly projectId: ProjectId;
  readonly key: string;
  /** A file inside the site, relative to its folder. */
  readonly relativePath: string;
  readonly revision?: string | undefined;
  readonly maxBytes?: number | undefined;
}

interface ArtifactFileContent {
  readonly content?: string;
  readonly encoding?: "utf8" | "base64";
  readonly truncated: boolean;
}

export interface ArtifactSiteFileContent extends ArtifactFileContent {
  readonly relativePath: string;
  readonly mimeType: string;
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
    readonly archive: (input: ArtifactArchiveInput) => Result<ArtifactSummary>;
    readonly unarchive: (input: ArtifactUnarchiveInput) => Result<ArtifactSummary>;
    readonly promoteAttachment: (input: ArtifactPromoteInput) => Result<ArtifactSummary>;
    readonly presentArtifact: (input: ArtifactPresentInput) => Result<ArtifactPresentEvent>;
    /** With `includeReady`, the stream opens with a `ready` event once it is listening. */
    readonly subscribe: (
      projectId?: ProjectId,
      options?: { readonly includeReady?: boolean },
    ) => Stream.Stream<ArtifactEvent>;
    readonly getRemote: (projectId: ProjectId) => Result<ArtifactRemoteView>;
    readonly createRemote: (input: ArtifactCreateRemoteInput) => Result<ArtifactRemoteView>;
    readonly connectRemote: (input: ArtifactConnectRemoteInput) => Result<ArtifactRemoteView>;
    readonly syncRemote: (input: ArtifactSyncRemoteInput) => Result<ArtifactRemoteView>;
    readonly disconnectRemote: (projectId: ProjectId) => Result<ArtifactRemoteView>;
    readonly setDefaultGithubOrg: (
      org: string | null,
    ) => Result<{ readonly defaultGithubOrg: string | null }>;
    /** The file a link reaches; with an artifact id it follows that artifact and nothing else. */
    readonly resolveArtifactTarget: (input: ArtifactTargetInput) => Result<ArtifactTarget>;
    /**
     * Whether a grant made for `identity` still holds: a tracked artifact not archived, restored,
     * or deleted since, and for a working-tree grant still at `artifactPath`.
     */
    readonly holdsIdentity: (
      projectId: ProjectId,
      artifactPath: string,
      identity: ArtifactIdentity,
      options?: { readonly revision?: boolean },
    ) => Result<boolean>;
    readonly readArtifactFileBytes: (
      projectId: ProjectId,
      relativePath: string,
    ) => Result<Uint8Array>;
    readonly listSiteFiles: (
      projectId: ProjectId,
      key: string,
    ) => Result<ReadonlyArray<ArtifactSiteFileEntry>>;
    /** One file of a site, never one outside it, as it is now or at `revision`. */
    readonly readSiteFile: (input: ArtifactSiteFileReadInput) => Result<ArtifactSiteFileContent>;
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
  readonly logicalPath: string;
  readonly storagePath: string;
  readonly artifactId: string | null;
  readonly entry: MetaEntry | undefined;
}

const archiveOf = (resolved: Resolved) =>
  resolved.artifactId === null || resolved.entry?.archived === undefined
    ? undefined
    : { artifactId: resolved.artifactId, entry: resolved.entry, ...resolved.entry.archived };

interface Located {
  readonly artifactId: string | null;
  readonly root: string;
  readonly isSite: boolean;
  readonly subpath: string | undefined;
}

interface RevisionSources {
  readonly history: ReadonlyArray<ArtifactGit.ArtifactCommit>;
  readonly uncommitted: ReadonlyArray<string>;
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

/** Text up to `maxBytes`; binary whole, or nothing when it is larger. */
const encodeFileContent = (
  kind: ArtifactKind,
  bytes: Uint8Array,
  maxBytes: number,
): ArtifactFileContent =>
  TEXT_KINDS.has(kind)
    ? {
        content: new TextDecoder().decode(bytes.slice(0, maxBytes)),
        encoding: "utf8",
        truncated: bytes.length > maxBytes,
      }
    : bytes.length > maxBytes
      ? { truncated: true }
      : { content: Buffer.from(bytes).toString("base64"), encoding: "base64", truncated: false };

const slugify = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

const REMOTE_REPO_SUFFIX = "-artifacts";

/** `<projectId>-artifacts` when GitHub accepts it, else the id with its other characters as `-`. */
export const defaultGithubRepoName = (projectId: string) => {
  const plain = `${projectId}${REMOTE_REPO_SUFFIX}`;
  if (ArtifactGit.isValidGithubName(plain)) return plain;
  const stem = projectId
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 100 - REMOTE_REPO_SUFFIX.length)
    .replace(/-+$/, "");
  return `${stem.length === 0 ? "project" : stem}${REMOTE_REPO_SUFFIX}`;
};

const CURSOR_SEPARATOR = "\u0000";
const toBase64Url = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const encodeCursor = (path: string, key: string) => toBase64Url(`${path}${CURSOR_SEPARATOR}${key}`);
const decodeCursor = (cursor: string) => {
  const raw = Buffer.from(cursor, "base64url").toString("utf8");
  if (toBase64Url(raw) !== cursor) {
    return Effect.fail(invalidInput("The cursor is not one this list returned."));
  }
  const separator = raw.indexOf(CURSOR_SEPARATOR);
  return separator < 0
    ? Effect.fail(invalidInput("The cursor is not one this list returned."))
    : Effect.succeed({ path: raw.slice(0, separator), key: raw.slice(separator + 1) });
};

const sortedEntries = (artifacts: Readonly<Record<string, MetaEntry>>) =>
  Object.entries(artifacts).toSorted(([left], [right]) => compareArtifactPaths(left, right));

const sortedMeta = (artifacts: Record<string, MetaEntry>): ArtifactMeta => ({
  version: 1,
  artifacts: Object.fromEntries(sortedEntries(artifacts)),
});

const activeIdsByPath = (artifacts: Readonly<Record<string, MetaEntry>>) => {
  const ids = new Map<string, string>();
  for (const [id, entry] of sortedEntries(artifacts)) {
    if (entry.archived === undefined && !ids.has(entry.path)) ids.set(entry.path, id);
  }
  return ids;
};

const latestArchivedIdForPath = (artifacts: Readonly<Record<string, MetaEntry>>, path: string) => {
  let latest: { readonly id: string; readonly archivedAt: string } | undefined;
  for (const [id, entry] of sortedEntries(artifacts)) {
    if (entry.archived === undefined || entry.path !== path) continue;
    if (latest === undefined || entry.archived.archivedAt > latest.archivedAt) {
      latest = { id, archivedAt: entry.archived.archivedAt };
    }
  }
  return latest?.id;
};

const requireActive = (resolved: Resolved, action: string) =>
  resolved.entry?.archived === undefined
    ? Effect.void
    : Effect.fail(
        invalidInput(
          `${resolved.logicalPath} is archived; restore it from the archive before you ${action} it.`,
        ),
      );

const idForPath = (artifacts: Readonly<Record<string, MetaEntry>>, path: string) =>
  activeIdsByPath(artifacts).get(path) ?? null;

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
  const store = yield* ArtifactConfigStore.ArtifactConfigStore;
  // Optional so isolated tests can run without orchestration; the server always provides it.
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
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

  const requireProject = (projectId: ProjectId) =>
    Option.isNone(projects)
      ? Effect.void
      : projects.value.get(projectId).pipe(
          Effect.mapError(toStorageError("Could not look up the project")),
          Effect.flatMap((row) =>
            Option.isSome(row)
              ? Effect.void
              : Effect.fail(notFound(`No project has id ${projectId}.`)),
          ),
        );

  const projectContext = (projectId: ProjectId) =>
    requireProject(projectId).pipe(
      Effect.andThen(artifactProjectDir(config.artifactsDir, projectId)),
      Effect.map((dir): ProjectContext => ({ projectId, dir })),
    );

  const absoluteOf = (ctx: ProjectContext, relativePath: string) =>
    path.join(ctx.dir, ...relativePath.split("/"));

  const metaPath = (ctx: ProjectContext) => absoluteOf(ctx, META_FILE);

  const readMeta = Effect.fn("ArtifactService.readMeta")(function* (ctx: ProjectContext) {
    const file = metaPath(ctx);
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) {
      return EMPTY_META;
    }
    const raw = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError(toStorageError("Could not read the artifact manifest")));
    return yield* decodeMeta(raw).pipe(
      Effect.mapError(toStorageError("The artifact manifest is not valid")),
    );
  });

  const metaAtRevision = Effect.fn("ArtifactService.metaAtRevision")(function* (
    ctx: ProjectContext,
    revision: string,
  ) {
    const raw = yield* git.readFileAtRevision(ctx.dir, META_FILE, revision).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.code === "not_found",
        () => Effect.succeedNone,
      ),
    );
    if (Option.isNone(raw)) return EMPTY_META;
    return yield* decodeMeta(new TextDecoder().decode(raw.value)).pipe(
      Effect.mapError(toStorageError(`The artifact manifest at ${revision} is not valid`)),
    );
  });

  const existedInGitAt = (ctx: ProjectContext, relativePath: string, sha: string) => {
    const fileAt = (repoPath: string) =>
      git.checkFileAtRevision(ctx.dir, repoPath, sha).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.code === "not_found" || error.code === "invalid_path",
          () => Effect.succeed(false),
        ),
      );
    return Effect.flatMap(fileAt(relativePath), (found) =>
      found ? Effect.succeed(true) : fileAt(`${relativePath}/${SITE_ENTRY}`),
    );
  };

  /**
   * The commits naming `artifactId`; commits made outside T3 after its creation that touch the
   * path it was stored at when they were made; and for an adopted artifact, the commits to its
   * untracked file before T3 gave it the id, back to where another artifact or no file was there.
   */
  const trackedCommits = Effect.fn("ArtifactService.trackedCommits")(function* (
    ctx: ProjectContext,
    all: ReadonlyArray<ArtifactGit.ArtifactCommit>,
    artifactId: string,
    storagePath: string,
    entry: MetaEntry | undefined,
  ) {
    const own = (commit: ArtifactGit.ArtifactCommit) => commit.artifactIds.includes(artifactId);
    const touches = (commit: ArtifactGit.ArtifactCommit, path: string) =>
      commit.files.some((file) => isSameOrInside(file, path));
    const created = all.findLastIndex(own);
    const outside = all.filter(
      (commit, index) => commit.artifactIds.length === 0 && (created === -1 || index < created),
    );
    const kept = new Set<string>();
    if (outside.length > 0) {
      const pathsHeld = new Set([storagePath]);
      for (const commit of all.filter(own)) {
        const held = (yield* metaAtRevision(ctx, commit.sha)).artifacts[artifactId];
        if (held !== undefined) pathsHeld.add(storagePathOf(held));
      }
      for (const commit of outside) {
        if (![...pathsHeld].some((path) => touches(commit, path))) continue;
        const held = (yield* metaAtRevision(ctx, commit.sha)).artifacts[artifactId];
        if (held !== undefined && touches(commit, storagePathOf(held))) kept.add(commit.sha);
      }
    }
    const adoptedFrom = entry?.adoptedFrom;
    if (adoptedFrom !== undefined && created !== -1) {
      for (const commit of all.slice(created + 1)) {
        if (!touches(commit, adoptedFrom)) continue;
        const before = yield* metaAtRevision(ctx, commit.sha);
        if (idForPath(before.artifacts, adoptedFrom) !== null) break;
        if (!(yield* existedInGitAt(ctx, adoptedFrom, commit.sha))) break;
        kept.add(commit.sha);
      }
    }
    return all.filter((commit) => own(commit) || kept.has(commit.sha));
  });

  const pathAtRevision = Effect.fn("ArtifactService.pathAtRevision")(function* (
    ctx: ProjectContext,
    artifactId: string,
    revision: string,
  ) {
    const entry = (yield* metaAtRevision(ctx, revision)).artifacts[artifactId];
    if (entry !== undefined) return storagePathOf(entry);
    const current = (yield* readMeta(ctx)).artifacts[artifactId];
    if (current?.adoptedFrom !== undefined) {
      const commits = yield* trackedCommits(
        ctx,
        yield* git.readHistory(ctx.dir),
        artifactId,
        storagePathOf(current),
        current,
      );
      if (commits.some((commit) => commit.sha === revision)) return current.adoptedFrom;
    }
    return yield* notFound(`Artifact ${artifactId} did not exist at ${revision.slice(0, 7)}.`);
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

  const workingDigest = Effect.fn("ArtifactService.workingDigest")(function* (
    ctx: ProjectContext,
    scanned: ScannedArtifact,
  ) {
    const hash = NodeCrypto.createHash("sha256");
    const feed = (relativePath: string) =>
      fs.stream(absoluteOf(ctx, relativePath)).pipe(
        Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))),
        Effect.mapError(toStorageError(`Could not read ${relativePath}`)),
      );
    if (scanned.kind !== "site") {
      yield* feed(scanned.path);
    } else {
      for (const file of scanned.siteFiles ?? []) {
        hash.update(`${file.relativePath}\u0000`);
        yield* feed(`${scanned.path}/${file.relativePath}`);
        hash.update("\u0000");
      }
    }
    return `${DIRTY_PREFIX}${hash.digest("hex").slice(0, 16)}`;
  });

  const revisionSources = (ctx: ProjectContext, paths?: ReadonlyArray<string>) =>
    Effect.all({
      history: git.readHistory(ctx.dir),
      uncommitted: git.uncommittedPaths(ctx.dir, paths),
    });

  const revisionOf = (ctx: ProjectContext, sources: RevisionSources, resolved: Resolved) => {
    const artifactPath = resolved.storagePath;
    const committed = ArtifactGit.artifactCommits(sources.history, {
      artifactId: resolved.artifactId,
      path: artifactPath,
    })[0];
    return committed === undefined ||
      sources.uncommitted.some((changedPath) => isSameOrInside(changedPath, artifactPath))
      ? workingDigest(ctx, resolved.scanned)
      : Effect.succeed(committed.sha);
  };

  const buildSummary = Effect.fn("ArtifactService.buildSummary")(function* (
    ctx: ProjectContext,
    input: {
      readonly resolved: Resolved;
      readonly revision: string;
      readonly title?: string;
    },
  ) {
    const { scanned, artifactId, entry, logicalPath } = input.resolved;
    const isSite = scanned.kind === "site";
    return {
      key: artifactId ?? `${PATH_KEY_PREFIX}${logicalPath}`,
      artifactId,
      projectId: ctx.projectId,
      path: logicalPath,
      folder: folderOf(logicalPath),
      title: input.title ?? (yield* titleOf(ctx, scanned, entry)),
      description: entry?.description ?? null,
      kind: scanned.kind,
      mimeType: isSite ? "text/html" : inferMimeType(logicalPath),
      sizeBytes: scanned.sizeBytes,
      ...(isSite
        ? {
            fileCount: scanned.siteFiles?.length ?? 0,
            entryPath: `${logicalPath}/${SITE_ENTRY}`,
          }
        : {}),
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(scanned.mtimeMs)),
      revision: input.revision,
      ...(entry?.createdByThreadId === undefined
        ? {}
        : { createdByThreadId: entry.createdByThreadId }),
      ...(entry?.archived === undefined ? {} : { archivedAt: entry.archived.archivedAt }),
      viewerPath: artifactViewerPath(ctx.projectId, logicalPath, artifactId),
      directPath: artifactDirectPath(ctx.projectId, logicalPath, artifactId),
    } satisfies ArtifactSummary;
  });

  const currentRevision = (ctx: ProjectContext, resolved: Resolved) =>
    revisionSources(ctx, [resolved.storagePath]).pipe(
      Effect.flatMap((sources) => revisionOf(ctx, sources, resolved)),
    );

  const summarize = (ctx: ProjectContext, resolved: Resolved) =>
    currentRevision(ctx, resolved).pipe(
      Effect.flatMap((revision) => buildSummary(ctx, { resolved, revision })),
    );

  const lstatInfo = (absolute: string) =>
    fs.lstat(absolute).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none<FileSystem.File.Info>()),
    );

  const lstatType = (absolute: string) =>
    lstatInfo(absolute).pipe(Effect.map(Option.map((info) => info.type)));

  const statActive = Effect.fn("ArtifactService.statActive")(function* (
    ctx: ProjectContext,
    relativePath: string,
  ) {
    yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, relativePath));
    const site = yield* findSiteAncestor(ctx.dir, relativePath);
    if (Option.isSome(site)) {
      return yield* invalidPath(`${relativePath} is part of the site ${site.value}; use the site.`);
    }
    return yield* statArtifact(ctx.dir, relativePath);
  });

  const statOrFail = Effect.fn("ArtifactService.statOrFail")(function* (
    ctx: ProjectContext,
    relativePath: string,
    missing: string,
  ) {
    const scanned = yield* statActive(ctx, relativePath);
    if (Option.isNone(scanned)) return yield* notFound(missing);
    return scanned.value;
  });

  const statArchived = Effect.fn("ArtifactService.statArchived")(function* (
    ctx: ProjectContext,
    artifactId: string,
    storagePath: string,
  ) {
    yield* assertContainedArchivePath(ctx.dir, storagePath, artifactId);
    const scanned = yield* statArtifact(ctx.dir, storagePath);
    if (Option.isNone(scanned)) {
      return yield* notFound(`Archived artifact ${artifactId} is missing on disk.`);
    }
    return scanned.value;
  });

  const statEntry = (ctx: ProjectContext, artifactId: string, entry: MetaEntry) =>
    entry.archived === undefined
      ? statOrFail(ctx, entry.path, `Artifact ${artifactId} is missing on disk.`)
      : statArchived(ctx, artifactId, entry.archived.storagePath);

  const resolveId = Effect.fn("ArtifactService.resolveId")(function* (
    ctx: ProjectContext,
    meta: ArtifactMeta,
    artifactId: string,
  ) {
    const entry = meta.artifacts[artifactId];
    if (entry === undefined) return yield* notFound(`No artifact ${artifactId}.`);
    const scanned = yield* statEntry(ctx, artifactId, entry);
    return {
      scanned,
      logicalPath: entry.path,
      storagePath: storagePathOf(entry),
      artifactId,
      entry,
    } satisfies Resolved;
  });

  const resolveKey = Effect.fn("ArtifactService.resolveKey")(function* (
    ctx: ProjectContext,
    meta: ArtifactMeta,
    key: string,
  ) {
    if (isArtifactId(key)) return yield* resolveId(ctx, meta, key);
    const relativePath = yield* parseKeyPath(key);
    yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, relativePath));
    const archivedId = latestArchivedIdForPath(meta.artifacts, relativePath);
    const site = yield* findSiteAncestor(ctx.dir, relativePath);
    if (Option.isSome(site) && archivedId === undefined) {
      return yield* invalidPath(`${relativePath} is part of the site ${site.value}; use the site.`);
    }
    const active = Option.isSome(site)
      ? Option.none<ScannedArtifact>()
      : yield* statArtifact(ctx.dir, relativePath);
    if (Option.isNone(active)) {
      if (archivedId === undefined) return yield* notFound(`No artifact at ${relativePath}.`);
      return yield* resolveId(ctx, meta, archivedId);
    }
    const artifactId = idForPath(meta.artifacts, relativePath);
    return {
      scanned: active.value,
      logicalPath: relativePath,
      storagePath: relativePath,
      artifactId,
      entry: artifactId === null ? undefined : meta.artifacts[artifactId],
    } satisfies Resolved;
  });

  /** The folder a path key names when no artifact is there, archived ones aside. */
  const plainFolderAt = Effect.fn("ArtifactService.plainFolderAt")(function* (
    ctx: ProjectContext,
    key: string,
  ) {
    if (isArtifactId(key)) return Option.none<string>();
    const relativePath = yield* parseKeyPath(key);
    yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, relativePath));
    if (Option.isSome(yield* findSiteAncestor(ctx.dir, relativePath))) return Option.none<string>();
    if (Option.isSome(yield* statArtifact(ctx.dir, relativePath))) return Option.none<string>();
    const type = yield* lstatType(absoluteOf(ctx, relativePath));
    return Option.getOrUndefined(type) === "Directory"
      ? Option.some(relativePath)
      : Option.none<string>();
  });

  const resolveForRead = Effect.fn("ArtifactService.resolveForRead")(function* (
    projectId: ProjectId,
    key: string,
  ) {
    const ctx = yield* projectContext(projectId);
    const meta = yield* readMeta(ctx);
    return { ctx, meta, resolved: yield* resolveKey(ctx, meta, key) };
  });

  const sourceAtRevision = Effect.fn("ArtifactService.sourceAtRevision")(function* (
    ctx: ProjectContext,
    located: { readonly artifactId: string | null; readonly path: string },
    rawRevision: string,
  ) {
    const revision = yield* git.resolveRevision(ctx.dir, rawRevision);
    const sourcePath =
      located.artifactId === null
        ? located.path
        : yield* pathAtRevision(ctx, located.artifactId, revision);
    return { revision, path: sourcePath };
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
    change: {
      readonly paths: ReadonlyArray<string>;
      readonly message: string;
      readonly actor: ArtifactActor;
      readonly artifactIds: ReadonlyArray<string>;
    },
  ) =>
    git.commit({
      projectDir: ctx.dir,
      paths: [...change.paths, META_FILE],
      message: change.message,
      actor: change.actor,
      artifactIds: change.artifactIds,
    });

  const dropStaleClaims = (artifacts: Record<string, MetaEntry>, target: string) => {
    for (const [id, entry] of Object.entries(artifacts)) {
      if (entry.archived === undefined && isSameOrInside(entry.path, target)) delete artifacts[id];
    }
  };

  const newEntry = Effect.fn("ArtifactService.newEntry")(function* (
    entryPath: string,
    createdByThreadId: ThreadId | undefined,
  ) {
    return {
      path: entryPath,
      createdAt: yield* nowIso,
      ...(createdByThreadId === undefined ? {} : { createdByThreadId }),
    } satisfies MetaEntry;
  });

  const checkWritableTarget = Effect.fn("ArtifactService.checkWritableTarget")(function* (
    ctx: ProjectContext,
    relativePath: string,
  ) {
    const segments = relativePath.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      const ancestor = segments.slice(0, depth).join("/");
      const type = yield* lstatType(absoluteOf(ctx, ancestor));
      if (Option.isNone(type)) break;
      if (type.value === "Directory" || type.value === "SymbolicLink") continue;
      return yield* new ArtifactError({
        code: "already_exists",
        message: `${ancestor} is a file, so nothing can go inside it.`,
      });
    }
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
      readonly createdByThreadId: ThreadId | undefined;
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
      ...(yield* newEntry(input.path, input.createdByThreadId)),
      ...(title === undefined || title.length === 0 ? {} : { title }),
      ...(description === undefined || description.length === 0 ? {} : { description }),
    };
    yield* writeMeta(ctx, artifacts);
    yield* commitChange(ctx, {
      paths: [input.path],
      message: input.message,
      actor: input.actor,
      artifactIds: [artifactId],
    });
    return artifactId;
  });

  const reresolve = (ctx: ProjectContext, artifactId: string) =>
    readMeta(ctx).pipe(
      Effect.flatMap((meta) => resolveKey(ctx, meta, artifactId)),
      Effect.flatMap((resolved) => summarize(ctx, resolved)),
    );

  const archivedArtifactsOnDisk = Effect.fn("ArtifactService.archivedArtifactsOnDisk")(function* (
    ctx: ProjectContext,
    meta: ArtifactMeta,
  ) {
    const found: Array<Resolved> = [];
    for (const [artifactId, entry] of sortedEntries(meta.artifacts)) {
      if (entry.archived === undefined) continue;
      const scanned = yield* statArchived(ctx, artifactId, entry.archived.storagePath).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.code === "not_found" || error.code === "invalid_path",
          () => Effect.succeedNone,
        ),
      );
      if (Option.isSome(scanned)) {
        found.push({
          scanned: scanned.value,
          logicalPath: entry.path,
          storagePath: entry.archived.storagePath,
          artifactId,
          entry,
        });
      }
    }
    return found;
  });

  const keyOf = (resolved: Resolved) =>
    resolved.artifactId ?? `${PATH_KEY_PREFIX}${resolved.logicalPath}`;

  const compareListed = (
    left: { readonly path: string; readonly key: string },
    right: { readonly path: string; readonly key: string },
  ) => compareArtifactPaths(left.path, right.path) || compareArtifactPaths(left.key, right.key);

  const list = Effect.fn("ArtifactService.list")(function* (input: ArtifactListInput) {
    const ctx = yield* projectContext(input.projectId);
    const meta = yield* readMeta(ctx);
    const status = input.status ?? "active";
    const folder =
      input.folder === undefined || input.folder.trim() === "" || input.folder.trim() === "/"
        ? ""
        : yield* requireArtifactPath(input.folder.trim());
    const pathIds = activeIdsByPath(meta.artifacts);
    const active =
      status === "archived"
        ? []
        : (yield* scanProjectArtifacts(ctx.dir)).map((item) => {
            const artifactId = pathIds.get(item.path) ?? null;
            return {
              scanned: item,
              logicalPath: item.path,
              storagePath: item.path,
              artifactId,
              entry: artifactId === null ? undefined : meta.artifacts[artifactId],
            } satisfies Resolved;
          });
    const archived = status === "active" ? [] : yield* archivedArtifactsOnDisk(ctx, meta);
    const candidates = [...active, ...archived]
      .filter(
        (item) =>
          (folder === "" || item.logicalPath.startsWith(`${folder}/`)) &&
          (input.kind === undefined || item.scanned.kind === input.kind),
      )
      .toSorted((left, right) =>
        compareListed(
          { path: left.logicalPath, key: keyOf(left) },
          { path: right.logicalPath, key: keyOf(right) },
        ),
      );

    const query = input.query?.trim().toLowerCase() ?? "";
    const titled: Array<{ readonly resolved: Resolved; readonly title?: string }> = [];
    for (const resolved of candidates) {
      if (query.length === 0) {
        titled.push({ resolved });
        continue;
      }
      const title = yield* titleOf(ctx, resolved.scanned, resolved.entry);
      const haystack = [title, resolved.logicalPath, resolved.entry?.description ?? ""]
        .join("\n")
        .toLowerCase();
      if (haystack.includes(query)) titled.push({ resolved, title });
    }

    const after = input.cursor === undefined ? undefined : yield* decodeCursor(input.cursor);
    const remaining =
      after === undefined
        ? titled
        : titled.filter(
            (item) =>
              compareListed({ path: item.resolved.logicalPath, key: keyOf(item.resolved) }, after) >
              0,
          );
    const limit = input.limit ?? ARTIFACT_LIST_DEFAULT_LIMIT;
    const page = remaining.slice(0, limit);
    const sources = yield* revisionSources(ctx);
    const items = yield* Effect.forEach(page, (item) =>
      revisionOf(ctx, sources, item.resolved).pipe(
        Effect.flatMap((revision) =>
          buildSummary(ctx, {
            resolved: item.resolved,
            revision,
            ...(item.title === undefined ? {} : { title: item.title }),
          }),
        ),
      ),
    );
    const last = page.at(-1);
    return {
      items,
      nextCursor:
        remaining.length > page.length && last !== undefined
          ? encodeCursor(last.resolved.logicalPath, keyOf(last.resolved))
          : null,
      totalCount: titled.length,
    } satisfies ArtifactListResult;
  });

  const readBytes = (ctx: ProjectContext, relativePath: string) =>
    fs
      .readFile(absoluteOf(ctx, relativePath))
      .pipe(Effect.mapError(toStorageError(`Could not read ${relativePath}`)));

  const get = Effect.fn("ArtifactService.get")(function* (input: ArtifactGetInput) {
    const { ctx, resolved } = yield* resolveForRead(input.projectId, input.key);
    const { scanned } = resolved;
    const at =
      input.revision === undefined
        ? undefined
        : yield* sourceAtRevision(
            ctx,
            { artifactId: resolved.artifactId, path: scanned.path },
            input.revision,
          );
    const artifact = yield* summarize(ctx, resolved);
    const revision = at?.revision ?? artifact.revision;
    const includeContent = input.includeContent !== false;
    const maxBytes = input.maxBytes ?? DEFAULT_READ_MAX_BYTES;
    const readFile = (relativePath: string | undefined) => {
      const inside = (root: string) =>
        relativePath === undefined ? root : `${root}/${relativePath}`;
      return at === undefined
        ? readBytes(ctx, inside(scanned.path))
        : git.readFileAtRevision(ctx.dir, inside(at.path), at.revision);
    };

    if (scanned.kind === "site") {
      const files =
        at === undefined
          ? (scanned.siteFiles ?? [])
          : yield* git.listFilesAtRevision(ctx.dir, at.path, at.revision);
      const siteFiles = files.map((file) => ({
        relativePath: file.relativePath,
        sizeBytes: file.sizeBytes,
        mimeType: inferMimeType(file.relativePath),
      }));
      if (!includeContent) return { artifact, siteFiles, revision } satisfies ArtifactReadResult;
      const entry = yield* readFile(SITE_ENTRY);
      return {
        artifact,
        siteFiles,
        revision,
        ...encodeFileContent("html", entry, maxBytes),
      } satisfies ArtifactReadResult;
    }
    if (!includeContent) return { artifact, revision } satisfies ArtifactReadResult;
    const bytes = yield* readFile(undefined);
    return {
      artifact,
      revision,
      ...encodeFileContent(scanned.kind, bytes, maxBytes),
    } satisfies ArtifactReadResult;
  });

  const history = Effect.fn("ArtifactService.history")(function* (input: ArtifactHistoryInput) {
    const ctx = yield* projectContext(input.projectId);
    const meta = yield* readMeta(ctx);
    const limit = input.limit ?? DEFAULT_HISTORY_LIMIT;
    const ref = yield* resolveKey(ctx, meta, input.key).pipe(
      Effect.map((resolved) => ({
        artifactId: resolved.artifactId,
        path: resolved.storagePath,
        entry: resolved.entry,
      })),
      Effect.catchIf(
        (error) => error.code === "not_found" && !isArtifactId(input.key),
        () =>
          Effect.map(parseKeyPath(input.key), (keyPath) => ({
            artifactId: null,
            path: keyPath,
            entry: undefined,
          })),
      ),
    );
    const all = yield* git.readHistory(ctx.dir);
    const commits =
      ref.artifactId === null
        ? ArtifactGit.artifactCommits(all, ref)
        : yield* trackedCommits(ctx, all, ref.artifactId, ref.path, ref.entry);
    return commits.slice(0, limit).map(ArtifactGit.toHistoryEntry);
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
          createdByThreadId: input.actor.threadId,
          message: `Create ${relativePath}`,
        });
        yield* changed(ctx, "created", { artifactKey: artifactId, path: relativePath });
        return yield* reresolve(ctx, artifactId);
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
        yield* requireActive(resolved, "update");
        const { scanned } = resolved;
        if (input.expectedRevision !== undefined) {
          const current = yield* currentRevision(ctx, resolved);
          if (current !== input.expectedRevision) {
            const currentContent = yield* contentForConflict(ctx, scanned);
            return yield* new ArtifactError({
              code: "revision_conflict",
              message: `${scanned.path} changed since revision ${input.expectedRevision}.`,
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
          ...(yield* newEntry(scanned.path, input.actor.threadId)),
          adoptedFrom: scanned.path,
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
        yield* commitChange(ctx, {
          paths: [scanned.path],
          message: `Update ${scanned.path}`,
          actor: input.actor,
          artifactIds: [artifactId],
        });
        yield* changed(ctx, "updated", { artifactKey: artifactId, path: scanned.path });
        return yield* reresolve(ctx, artifactId);
      }),
    );

  const move = (input: ArtifactMoveInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const meta = yield* readMeta(ctx);
        const toPath = yield* requireArtifactPath(input.toPath);
        const folder = yield* plainFolderAt(ctx, input.key);
        const source = Option.isSome(folder)
          ? { path: folder.value, resolved: undefined }
          : yield* resolveKey(ctx, meta, input.key).pipe(
              Effect.tap((resolved) => requireActive(resolved, "move")),
              Effect.map((resolved) => ({ path: resolved.storagePath, resolved })),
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
          artifacts[`art_${yield* randomUuidV4}`] = {
            ...(yield* newEntry(fromPath, input.actor.threadId)),
            adoptedFrom: fromPath,
          };
        }
        const moved: Array<{ artifactId: string; fromPath: string; toPath: string }> = [];
        for (const [artifactId, entry] of Object.entries(artifacts)) {
          if (entry.archived !== undefined || !isSameOrInside(entry.path, fromPath)) continue;
          const nextPath = `${toPath}${entry.path.slice(fromPath.length)}`;
          artifacts[artifactId] = { ...entry, path: nextPath };
          moved.push({ artifactId, fromPath: entry.path, toPath: nextPath });
        }
        yield* writeMeta(ctx, artifacts);
        yield* commitChange(ctx, {
          paths: staged,
          message: `Move ${fromPath} to ${toPath}`,
          actor: input.actor,
          artifactIds: moved.map((item) => item.artifactId),
        });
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
        const deletedPath = resolved.logicalPath;
        const storagePath = resolved.storagePath;
        const archive = archiveOf(resolved);
        if (archive === undefined) {
          yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, storagePath), {
            forWrite: true,
          });
          yield* removePath(ctx, storagePath);
        } else {
          yield* assertContainedArchivePath(ctx.dir, storagePath, archive.artifactId, {
            forWrite: true,
          });
          yield* removePath(ctx, archiveDirForId(archive.artifactId));
        }
        const artifacts = { ...meta.artifacts };
        if (resolved.artifactId !== null) delete artifacts[resolved.artifactId];
        yield* writeMeta(ctx, artifacts);
        yield* commitChange(ctx, {
          paths: [storagePath],
          message: `Delete ${deletedPath}`,
          actor: input.actor,
          artifactIds: resolved.artifactId === null ? [] : [resolved.artifactId],
        });
        yield* changed(ctx, "deleted", {
          path: deletedPath,
          ...(resolved.artifactId === null ? {} : { artifactKey: resolved.artifactId }),
        });
        return { deletedPath, artifactId: resolved.artifactId } satisfies ArtifactDeleteResult;
      }),
    );

  const restore = (input: ArtifactRestoreInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const meta = yield* readMeta(ctx);
        const sha = yield* git.resolveRevision(ctx.dir, input.revision);
        const located = yield* resolveKey(ctx, meta, input.key).pipe(
          Effect.tap((resolved) => requireActive(resolved, "restore a revision of")),
          Effect.map((resolved) => ({
            artifactId: resolved.artifactId,
            path: resolved.storagePath,
            isSite: resolved.scanned.kind === "site",
          })),
          Effect.catchIf(
            (error) => error.code === "not_found" && !isArtifactId(input.key),
            () =>
              Effect.gen(function* () {
                const relativePath = yield* parseKeyPath(input.key);
                yield* checkWritableTarget(ctx, relativePath);
                const files = yield* git.listFilesAtRevision(ctx.dir, relativePath, sha);
                return {
                  artifactId: null,
                  path: relativePath,
                  isSite: files.some((file) => file.relativePath === SITE_ENTRY),
                };
              }),
          ),
        );
        const source = yield* sourceAtRevision(ctx, located, sha);
        yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, located.path), {
          forWrite: true,
        });
        yield* git.restoreFromRevision({
          projectDir: ctx.dir,
          sourcePath: source.path,
          targetPath: located.path,
          isSite: located.isSite,
          rev: sha,
          actor: input.actor,
          artifactIds: located.artifactId === null ? [] : [located.artifactId],
        });
        const restored = yield* resolveKey(
          ctx,
          yield* readMeta(ctx),
          located.artifactId ?? `${PATH_KEY_PREFIX}${located.path}`,
        );
        yield* changed(ctx, "restored", {
          path: located.path,
          artifactKey: restored.artifactId ?? `${PATH_KEY_PREFIX}${located.path}`,
        });
        return yield* summarize(ctx, restored);
      }),
    );

  const archive = (input: ArtifactArchiveInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const meta = yield* readMeta(ctx);
        const folder = yield* plainFolderAt(ctx, input.key);
        if (Option.isSome(folder)) {
          return yield* invalidInput(
            `${folder.value} is a folder; archive the artifacts in it one by one.`,
          );
        }
        const resolved = yield* resolveKey(ctx, meta, input.key);
        if (resolved.entry?.archived !== undefined) {
          return yield* invalidInput(`${resolved.logicalPath} is already archived.`);
        }
        const activePath = resolved.storagePath;
        const artifactId = resolved.artifactId ?? `art_${yield* randomUuidV4}`;
        const storagePath = archiveStoragePath(artifactId, activePath);
        yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, activePath), {
          forWrite: true,
        });
        yield* assertContainedArchivePath(ctx.dir, storagePath, artifactId, { forWrite: true });
        const storageAbsolute = absoluteOf(ctx, storagePath);
        yield* fs
          .makeDirectory(path.dirname(storageAbsolute), { recursive: true })
          .pipe(Effect.mapError(toStorageError(`Could not create the archive for ${activePath}`)));
        yield* fs
          .rename(absoluteOf(ctx, activePath), storageAbsolute)
          .pipe(Effect.mapError(toStorageError(`Could not archive ${activePath}`)));
        const base = resolved.entry ?? {
          ...(yield* newEntry(activePath, input.actor.threadId)),
          adoptedFrom: activePath,
        };
        yield* writeMeta(ctx, {
          ...meta.artifacts,
          [artifactId]: {
            ...base,
            archived: { archivedAt: yield* nowIso, storagePath },
            grantVersion: grantVersionOf(base) + 1,
          },
        });
        yield* commitChange(ctx, {
          paths: [activePath, storagePath],
          message: `Archive ${activePath}`,
          actor: input.actor,
          artifactIds: [artifactId],
        });
        yield* changed(ctx, "archived", { artifactKey: artifactId, path: activePath });
        return yield* reresolve(ctx, artifactId);
      }),
    );

  const removeEmptyFolder = (ctx: ProjectContext, relativePath: string) => {
    const absolute = absoluteOf(ctx, relativePath);
    return fs.readDirectory(absolute).pipe(
      Effect.flatMap((names) =>
        names.length === 0 ? fs.remove(absolute, { recursive: true }) : Effect.void,
      ),
      Effect.ignore,
    );
  };

  const unarchive = (input: ArtifactUnarchiveInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const meta = yield* readMeta(ctx);
        const resolved = yield* resolveKey(ctx, meta, input.key);
        const archived = archiveOf(resolved);
        if (archived === undefined) {
          return yield* invalidInput(`${resolved.logicalPath} is not archived.`);
        }
        const targetPath =
          input.toPath === undefined
            ? resolved.logicalPath
            : yield* requireArtifactPath(input.toPath);
        if (resolved.scanned.kind !== "site") yield* checkNotSiteEntry(targetPath);
        if (Option.isSome(yield* lstatType(absoluteOf(ctx, targetPath)))) {
          return yield* new ArtifactError({
            code: "already_exists",
            message: `${targetPath} already exists. Choose another path to restore.`,
          });
        }
        const blockingSite = yield* findSiteAncestor(ctx.dir, targetPath);
        if (Option.isSome(blockingSite)) {
          return yield* new ArtifactError({
            code: "already_exists",
            message: `${targetPath} cannot be restored because ${blockingSite.value} is now a site. Choose another path to restore.`,
          });
        }
        yield* checkWritableTarget(ctx, targetPath);
        yield* assertContainedArchivePath(ctx.dir, archived.storagePath, archived.artifactId, {
          forWrite: true,
        });
        const targetAbsolute = absoluteOf(ctx, targetPath);
        yield* fs
          .makeDirectory(path.dirname(targetAbsolute), { recursive: true })
          .pipe(Effect.mapError(toStorageError(`Could not create the folder for ${targetPath}`)));
        yield* fs
          .rename(absoluteOf(ctx, archived.storagePath), targetAbsolute)
          .pipe(Effect.mapError(toStorageError(`Could not restore ${targetPath}`)));
        const archiveDir = archiveDirForId(archived.artifactId);
        yield* removeEmptyFolder(ctx, archiveDir);
        yield* removeEmptyFolder(ctx, folderOf(archiveDir));
        const artifacts = { ...meta.artifacts };
        dropStaleClaims(artifacts, targetPath);
        const { archived: _archived, ...entry } = archived.entry;
        artifacts[archived.artifactId] = {
          ...entry,
          path: targetPath,
          grantVersion: grantVersionOf(entry) + 1,
        };
        yield* writeMeta(ctx, artifacts);
        yield* commitChange(ctx, {
          paths: [archived.storagePath, targetPath],
          message: `Restore ${targetPath} from archive`,
          actor: input.actor,
          artifactIds: [archived.artifactId],
        });
        yield* changed(ctx, "unarchived", { artifactKey: archived.artifactId, path: targetPath });
        return yield* reresolve(ctx, archived.artifactId);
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
          createdByThreadId: input.actor.threadId ?? input.threadId,
          message: `Promote attachment ${input.attachmentId} to ${targetPath}`,
        });
        yield* changed(ctx, "promoted", {
          artifactKey: artifactId,
          path: targetPath,
          threadId: input.threadId,
        });
        return yield* reresolve(ctx, artifactId);
      }),
    );

  const presentArtifact = Effect.fn("ArtifactService.presentArtifact")(function* (
    input: ArtifactPresentInput,
  ) {
    const { ctx, resolved } = yield* resolveForRead(input.projectId, input.key);
    const summary = yield* summarize(ctx, resolved);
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

  const subscribe = (projectId?: ProjectId, options?: { readonly includeReady?: boolean }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before `ready` goes out, so a client that reads on `ready` misses nothing.
        const subscription = yield* PubSub.subscribe(events);
        const changes = Stream.fromSubscription(subscription).pipe(
          Stream.filter(
            (event) =>
              projectId === undefined || event.type === "ready" || event.projectId === projectId,
          ),
        );
        return options?.includeReady === true
          ? Stream.concat(Stream.succeed<ArtifactEvent>({ type: "ready" }), changes)
          : changes;
      }),
    );

  const getRemote = Effect.fn("ArtifactService.getRemote")(function* (projectId: ProjectId) {
    yield* requireProject(projectId);
    const remote = yield* store.getProjectRemote(projectId);
    return {
      defaultGithubOrg: yield* store.getDefaultGithubOrg,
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
    yield* commitChange(ctx, {
      paths: [],
      message: "Start the artifact library",
      actor: SYSTEM_ACTOR,
      artifactIds: [],
    });
  });

  const createRemote = (input: ArtifactCreateRemoteInput) =>
    mutate(input.projectId, (ctx) =>
      Effect.gen(function* () {
        const org = input.org?.trim() || (yield* store.getDefaultGithubOrg);
        if (org === null) {
          return yield* invalidInput("Name a GitHub org, or set a default org first.");
        }
        const repoName = input.repoName?.trim() || defaultGithubRepoName(ctx.projectId);
        yield* ensureFirstCommit(ctx);
        const created = yield* git.createPrivateGithubRepo({
          projectDir: ctx.dir,
          org,
          repoName,
          description: input.description,
        });
        yield* store.saveProjectRemote({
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
        yield* store.saveProjectRemote({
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
        const remote = yield* store.getProjectRemote(ctx.projectId);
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
              store.saveProjectRemote({ ...remote, lastSyncError: error.message }),
            ),
          );
        yield* store.saveProjectRemote({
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
        yield* store.clearProjectRemote(ctx.projectId);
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
    yield* store.setDefaultGithubOrg(value);
    return { defaultGithubOrg: value };
  });

  const locateOccupant = Effect.fn("ArtifactService.locateOccupant")(function* (
    ctx: ProjectContext,
    meta: ArtifactMeta,
    linkPath: string,
  ) {
    yield* assertContainedNoSymlinkEscape(ctx.dir, absoluteOf(ctx, linkPath));
    const site = yield* findSiteAncestor(ctx.dir, linkPath);
    if (Option.isSome(site)) {
      return {
        artifactId: idForPath(meta.artifacts, site.value),
        root: site.value,
        isSite: true,
        subpath: linkPath.slice(site.value.length + 1),
      } satisfies Located;
    }
    const scanned = yield* statArtifact(ctx.dir, linkPath);
    if (Option.isNone(scanned)) return yield* notFound(`No artifact at ${linkPath}.`);
    return {
      artifactId: idForPath(meta.artifacts, linkPath),
      root: linkPath,
      isSite: scanned.value.kind === "site",
      subpath: undefined,
    } satisfies Located;
  });

  const earlierRootOf = Effect.fn("ArtifactService.earlierRootOf")(function* (
    ctx: ProjectContext,
    artifactId: string,
    linkPath: string,
  ) {
    const seen = new Set<string>();
    const own = (yield* git.readHistory(ctx.dir)).filter((commit) =>
      commit.artifactIds.includes(artifactId),
    );
    for (const commit of own) {
      const earlier = (yield* metaAtRevision(ctx, commit.sha)).artifacts[artifactId]?.path;
      if (earlier === undefined || seen.has(earlier)) continue;
      seen.add(earlier);
      if (isSameOrInside(linkPath, earlier)) return Option.some(earlier);
    }
    return Option.none<string>();
  });

  const locateIdentity = Effect.fn("ArtifactService.locateIdentity")(function* (
    ctx: ProjectContext,
    meta: ArtifactMeta,
    artifactId: string,
    linkPath: string,
  ) {
    if (!isArtifactId(artifactId))
      return yield* invalidInput(`${artifactId} is not an artifact id.`);
    const entry = meta.artifacts[artifactId];
    if (entry === undefined) return yield* notFound(`No artifact ${artifactId}.`);
    const scanned = yield* statEntry(ctx, artifactId, entry);
    const linkRoot = isSameOrInside(linkPath, entry.path)
      ? entry.path
      : Option.getOrUndefined(yield* earlierRootOf(ctx, artifactId, linkPath));
    if (linkRoot === undefined) {
      return yield* notFound(`Artifact ${artifactId} was never at ${linkPath}.`);
    }
    const subpath = linkPath === linkRoot ? undefined : linkPath.slice(linkRoot.length + 1);
    if (subpath !== undefined && scanned.kind !== "site") {
      return yield* notFound(`Artifact ${artifactId} is a file, not a site.`);
    }
    return {
      artifactId,
      root: storagePathOf(entry),
      isSite: scanned.kind === "site",
      subpath,
    } satisfies Located;
  });

  const fileIdentityOf = (info: FileSystem.File.Info): FileIdentity | undefined =>
    Option.match(info.ino, {
      onNone: () => undefined,
      onSome: (inode) => ({
        device: String(info.dev),
        inode: String(inode),
        ...Option.match(info.birthtime, {
          onNone: () => ({}),
          onSome: (birth) => ({ birthtimeMs: birth.getTime() }),
        }),
      }),
    });

  const resolveArtifactTarget = Effect.fn("ArtifactService.resolveArtifactTarget")(function* (
    input: ArtifactTargetInput,
  ) {
    const ctx = yield* projectContext(input.projectId);
    const linkPath = yield* requireArtifactPath(input.path);
    const meta = yield* readMeta(ctx);
    const located =
      input.artifactId === undefined
        ? yield* locateOccupant(ctx, meta, linkPath)
        : yield* locateIdentity(ctx, meta, input.artifactId, linkPath);
    const fileIn = (root: string) =>
      located.subpath !== undefined
        ? `${root}/${located.subpath}`
        : located.isSite
          ? `${root}/${SITE_ENTRY}`
          : root;
    const shared = {
      projectId: ctx.projectId,
      isSite: located.isSite,
      isSiteRoot: located.isSite && located.subpath === undefined,
    };
    const trackedEntry =
      located.artifactId === null ? undefined : meta.artifacts[located.artifactId];
    const trackedIdentity =
      located.artifactId === null || trackedEntry === undefined
        ? undefined
        : { artifactId: located.artifactId, grantVersion: grantVersionOf(trackedEntry) };
    const untrackedIdentity = Effect.map(lstatInfo(absoluteOf(ctx, located.root)), (rootInfo) => {
      const fileIdentity = Option.isNone(rootInfo) ? undefined : fileIdentityOf(rootInfo.value);
      return { untracked: true as const, ...(fileIdentity === undefined ? {} : { fileIdentity }) };
    });

    if (input.revision !== undefined) {
      const at = yield* sourceAtRevision(
        ctx,
        { artifactId: located.artifactId, path: located.root },
        input.revision,
      );
      const filePath = fileIn(at.path);
      yield* git.checkFileAtRevision(ctx.dir, filePath, at.revision);
      return {
        ...shared,
        artifactPath: at.path,
        filePath,
        mimeType: inferMimeType(filePath),
        identity: trackedIdentity ?? (yield* untrackedIdentity),
        source: { type: "revision", revision: at.revision },
      } satisfies ArtifactTarget;
    }

    const filePath = fileIn(located.root);
    const absolutePath = absoluteOf(ctx, filePath);
    const archived = parseArchiveStoragePath(filePath);
    yield* archived === null
      ? assertContainedNoSymlinkEscape(ctx.dir, absolutePath)
      : assertContainedArchivePath(ctx.dir, filePath, archived.artifactId);
    const info = yield* lstatInfo(absolutePath);
    if (Option.isNone(info) || info.value.type !== "File") {
      return yield* notFound(`No file at ${filePath}.`);
    }
    return {
      ...shared,
      artifactPath: located.root,
      filePath,
      mimeType: inferMimeType(filePath),
      identity: trackedIdentity ?? (yield* untrackedIdentity),
      source: { type: "working", absolutePath, sizeBytes: Number(info.value.size) },
    } satisfies ArtifactTarget;
  });

  const holdsIdentity = Effect.fn("ArtifactService.holdsIdentity")(function* (
    projectId: ProjectId,
    artifactPath: string,
    identity: ArtifactIdentity,
    options?: { readonly revision?: boolean },
  ) {
    const ctx = yield* projectContext(projectId);
    const meta = yield* readMeta(ctx);
    const atRevision = options?.revision === true;
    if ("artifactId" in identity) {
      const entry = meta.artifacts[identity.artifactId];
      return (
        entry !== undefined &&
        grantVersionOf(entry) === (identity.grantVersion ?? 0) &&
        (atRevision || storagePathOf(entry) === artifactPath)
      );
    }
    if (idForPath(meta.artifacts, artifactPath) !== null) return false;
    const info = yield* lstatInfo(absoluteOf(ctx, artifactPath));
    if (atRevision && Option.isNone(info)) return false;
    if (identity.fileIdentity === undefined) return true;
    const current = Option.isNone(info) ? undefined : fileIdentityOf(info.value);
    return (
      current !== undefined &&
      current.device === identity.fileIdentity.device &&
      current.inode === identity.fileIdentity.inode &&
      current.birthtimeMs === identity.fileIdentity.birthtimeMs
    );
  });

  const readArtifactFileBytes = Effect.fn("ArtifactService.readArtifactFileBytes")(function* (
    projectId: ProjectId,
    relativePath: string,
  ) {
    const target = yield* resolveArtifactTarget({ projectId, path: relativePath });
    if (target.source.type !== "working") return yield* notFound(`No file at ${relativePath}.`);
    return yield* fs
      .readFile(target.source.absolutePath)
      .pipe(Effect.mapError(toStorageError(`Could not read ${target.filePath}`)));
  });

  const resolveSite = Effect.fn("ArtifactService.resolveSite")(function* (
    projectId: ProjectId,
    key: string,
  ) {
    const { ctx, resolved } = yield* resolveForRead(projectId, key);
    if (resolved.scanned.kind !== "site") {
      return yield* invalidInput(`${resolved.logicalPath} is not a site.`);
    }
    return {
      ctx,
      scanned: resolved.scanned,
      logicalPath: resolved.logicalPath,
      artifactId: resolved.artifactId,
    };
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

  const readSiteFile = Effect.fn("ArtifactService.readSiteFile")(function* (
    input: ArtifactSiteFileReadInput,
  ) {
    const { ctx, logicalPath, artifactId } = yield* resolveSite(input.projectId, input.key);
    const relativePath = yield* requireArtifactPath(input.relativePath);
    const target = yield* resolveArtifactTarget({
      projectId: input.projectId,
      path: `${logicalPath}/${relativePath}`,
      artifactId: artifactId ?? undefined,
      revision: input.revision,
    });
    const bytes =
      target.source.type === "working"
        ? yield* fs
            .readFile(target.source.absolutePath)
            .pipe(Effect.mapError(toStorageError(`Could not read ${target.filePath}`)))
        : yield* git.readFileAtRevision(ctx.dir, target.filePath, target.source.revision);
    return {
      relativePath,
      mimeType: target.mimeType,
      ...encodeFileContent(
        inferArtifactKind(relativePath),
        bytes,
        input.maxBytes ?? DEFAULT_READ_MAX_BYTES,
      ),
    } satisfies ArtifactSiteFileContent;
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
    archive: provided(archive),
    unarchive: provided(unarchive),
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
    holdsIdentity: provided(holdsIdentity),
    readArtifactFileBytes: provided(readArtifactFileBytes),
    listSiteFiles: provided(listSiteFiles),
    readSiteFile: provided(readSiteFile),
    exportSiteZip: provided(exportSiteZip),
  });
});

export const layer = Layer.effect(ArtifactService, make);
