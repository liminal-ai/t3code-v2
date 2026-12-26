import { ArtifactError, type ArtifactKind } from "@t3tools/contracts/fork/artifacts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type * as PlatformError from "effect/PlatformError";

const META_DIR = ".t3-artifacts";
export const META_FILE = `${META_DIR}/meta.json`;
const ARCHIVE_DIR = `${META_DIR}/archive`;
export const SITE_ENTRY = "index.html";

const ARTIFACT_ID_PATTERN = /^art_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isArtifactId = (key: string) => ARTIFACT_ID_PATTERN.test(key);

const RESERVED_SEGMENTS = new Set([".git", META_DIR]);
const MAX_SEGMENT_LENGTH = 255;
const MAX_PATH_LENGTH = 1024;

export type ArtifactPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

const isReservedSegment = (segment: string) => RESERVED_SEGMENTS.has(segment.toLowerCase());

export const normalizeArtifactRelativePath = (raw: string): ArtifactPathResult => {
  const invalid = (reason: string) => ({ ok: false, reason }) as const;
  if (raw.length === 0) return invalid("The path is empty.");
  if (raw.includes("\\")) return invalid("Use / to separate folders, not \\.");
  if (raw.startsWith("/")) return invalid("The path must be relative to the project.");
  if (/^[A-Za-z]:/.test(raw)) return invalid("The path must not start with a drive letter.");
  if (/[\u0000-\u001f\u007f]/.test(raw)) return invalid("The path contains a control character.");
  const segments = raw.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return invalid("The path is empty.");
  for (const segment of segments) {
    if (segment === "." || segment === "..") return invalid("The path must not use . or ..");
    if (isReservedSegment(segment)) return invalid(`The name ${segment} is reserved.`);
    if (/[ .]$/.test(segment)) return invalid(`The name "${segment}" ends with a space or dot.`);
    if (segment.length > MAX_SEGMENT_LENGTH) return invalid("A name in the path is too long.");
  }
  const path = segments.join("/");
  if (path.length > MAX_PATH_LENGTH) return invalid("The path is too long.");
  return { ok: true, path };
};

export const requireArtifactPath = (raw: string) => {
  const result = normalizeArtifactRelativePath(raw);
  return result.ok
    ? Effect.succeed(result.path)
    : Effect.fail(new ArtifactError({ code: "invalid_path", message: `${raw}: ${result.reason}` }));
};

export const folderOf = (relativePath: string) => {
  const index = relativePath.lastIndexOf("/");
  return index < 0 ? "" : relativePath.slice(0, index);
};

export const baseNameOf = (relativePath: string) =>
  relativePath.slice(relativePath.lastIndexOf("/") + 1);

export const isSameOrInside = (relativePath: string, folder: string) =>
  folder === "" || relativePath === folder || relativePath.startsWith(`${folder}/`);

export const archiveDirForId = (artifactId: string) => `${ARCHIVE_DIR}/${artifactId}`;

export const archiveStoragePath = (artifactId: string, logicalPath: string) =>
  `${archiveDirForId(artifactId)}/${baseNameOf(logicalPath)}`;

export const parseArchiveStoragePath = (storagePath: string) => {
  const prefix = `${ARCHIVE_DIR}/`;
  if (!storagePath.startsWith(prefix)) return null;
  const rest = storagePath.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const artifactId = rest.slice(0, slash);
  const inside = normalizeArtifactRelativePath(rest.slice(slash + 1));
  return isArtifactId(artifactId) && inside.ok && inside.path === rest.slice(slash + 1)
    ? { artifactId, inside: inside.path }
    : null;
};

const PROJECT_ID_UNSAFE = /[/\\\s\u0000-\u001f\u007f]/;
const PROJECT_SEGMENT_PLAIN_BYTE = /^[A-Za-z0-9._-]$/;
const utf8 = new TextEncoder();

/**
 * The folder name under `projects/` for a project id. Plain ids (`[A-Za-z0-9._-]`) keep their
 * name, so existing libraries stay where they are; every other UTF-8 byte, `%` included, becomes
 * `%XX`, so `mcp:<uuid>` lives in `mcp%3A<uuid>` and no two ids share a folder.
 */
export const safeProjectSegment = (projectId: string): string | null => {
  if (projectId.length === 0 || projectId === "." || projectId === "..") return null;
  if (PROJECT_ID_UNSAFE.test(projectId)) return null;
  let segment = "";
  for (const byte of utf8.encode(projectId)) {
    const char = String.fromCharCode(byte);
    segment += PROJECT_SEGMENT_PLAIN_BYTE.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return segment.length > MAX_SEGMENT_LENGTH ? null : segment;
};

export const artifactProjectDir = Effect.fn("ArtifactPaths.artifactProjectDir")(function* (
  artifactsDir: string,
  projectId: string,
) {
  const path = yield* Path.Path;
  const segment = safeProjectSegment(projectId);
  if (segment === null) {
    return yield* new ArtifactError({
      code: "invalid_input",
      message: `The project id "${projectId}" cannot hold artifacts.`,
    });
  }
  const projectsDir = path.join(artifactsDir, "projects");
  const dir = path.join(projectsDir, segment);
  if (path.dirname(dir) !== projectsDir || path.basename(dir) !== segment) {
    return yield* new ArtifactError({
      code: "invalid_input",
      message: `The project id "${projectId}" cannot hold artifacts.`,
    });
  }
  return dir;
});

export const describeCause = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

export const toStorageError = (message: string) => (cause: unknown) =>
  new ArtifactError({
    code: "storage_error",
    message: `${message}: ${describeCause(cause)}`,
    cause,
  });

/** A path below a plain file (ENOTDIR) does not exist either. */
const isAbsent = (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound" ||
  (error.reason._tag === "BadResource" &&
    Predicate.hasProperty(error.reason.cause, "code") &&
    error.reason.cause.code === "ENOTDIR");

const lstatOption = (fs: FileSystem.FileSystem, target: string) =>
  fs.lstat(target).pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (error) => (isAbsent(error) ? Effect.succeedNone : Effect.fail(error)),
    }),
  );

/**
 * Walks every existing component from `rootDir` to `targetPath`. A symlink that resolves outside
 * the root, onto the root itself, or into a reserved folder fails; on writes any symlink fails,
 * so a write can never land behind one.
 */
export const assertContainedNoSymlinkEscape = Effect.fn(
  "ArtifactPaths.assertContainedNoSymlinkEscape",
)(function* (rootDir: string, targetPath: string, options?: { readonly forWrite?: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const escape = (message: string) => new ArtifactError({ code: "invalid_path", message });
  const relative = path.relative(rootDir, targetPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return yield* escape("The path is outside the project.");
  }
  const rootInfo = yield* lstatOption(fs, rootDir).pipe(
    Effect.mapError(toStorageError("Could not inspect the project folder")),
  );
  if (Option.isNone(rootInfo)) return;
  const rootReal = yield* fs
    .realPath(rootDir)
    .pipe(Effect.mapError(toStorageError("Could not resolve the project folder")));
  const inside = (real: string) => real === rootReal || real.startsWith(`${rootReal}${path.sep}`);
  let current = rootDir;
  for (const segment of relative.split(path.sep).filter((part) => part.length > 0)) {
    current = path.join(current, segment);
    const info = yield* lstatOption(fs, current).pipe(
      Effect.mapError(toStorageError("Could not inspect the path")),
    );
    if (Option.isNone(info)) return;
    if (info.value.type !== "SymbolicLink") continue;
    if (options?.forWrite === true) {
      return yield* escape("The path goes through a symbolic link, which T3 will not write to.");
    }
    const real = yield* fs.realPath(current).pipe(
      Effect.mapError(
        (cause) =>
          new ArtifactError({
            code: "invalid_path",
            message: "The path goes through a broken symbolic link.",
            cause,
          }),
      ),
    );
    if (!inside(real)) return yield* escape("The path goes through a link out of the project.");
    const landed = path.relative(rootReal, real).split(path.sep).join("/");
    if (!normalizeArtifactRelativePath(landed).ok) {
      return yield* escape("The path goes through a link to a folder T3 does not serve.");
    }
  }
});

export const assertContainedArchivePath = Effect.fn("ArtifactPaths.assertContainedArchivePath")(
  function* (
    rootDir: string,
    storagePath: string,
    artifactId: string,
    options?: { readonly forWrite?: boolean },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const escape = (message: string) => new ArtifactError({ code: "invalid_path", message });
    const parsed = parseArchiveStoragePath(storagePath);
    if (parsed === null || parsed.artifactId !== artifactId) {
      return yield* escape(`${storagePath} is not in the archive of ${artifactId}.`);
    }
    let current = rootDir;
    for (const segment of archiveDirForId(artifactId).split("/")) {
      current = path.join(current, segment);
      const info = yield* lstatOption(fs, current).pipe(
        Effect.mapError(toStorageError("Could not inspect the archive")),
      );
      if (Option.isNone(info)) return;
      if (info.value.type !== "Directory") {
        return yield* escape("The archive folder is not a plain folder.");
      }
    }
    const archiveReal = yield* fs
      .realPath(current)
      .pipe(Effect.mapError(toStorageError("Could not resolve the archive folder")));
    for (const segment of parsed.inside.split("/")) {
      current = path.join(current, segment);
      const info = yield* lstatOption(fs, current).pipe(
        Effect.mapError(toStorageError("Could not inspect the path")),
      );
      if (Option.isNone(info)) return;
      if (info.value.type !== "SymbolicLink") continue;
      if (options?.forWrite === true) {
        return yield* escape("The path goes through a symbolic link, which T3 will not write to.");
      }
      const real = yield* fs.realPath(current).pipe(
        Effect.mapError(
          (cause) =>
            new ArtifactError({
              code: "invalid_path",
              message: "The path goes through a broken symbolic link.",
              cause,
            }),
        ),
      );
      if (real !== archiveReal && !real.startsWith(`${archiveReal}${path.sep}`)) {
        return yield* escape("The path goes through a link out of its archive folder.");
      }
    }
  },
);

interface KindEntry {
  readonly kind: ArtifactKind;
  readonly mimeType: string;
}

const KINDS: Record<string, KindEntry> = {
  md: { kind: "markdown", mimeType: "text/markdown" },
  mdx: { kind: "markdown", mimeType: "text/markdown" },
  markdown: { kind: "markdown", mimeType: "text/markdown" },
  html: { kind: "html", mimeType: "text/html" },
  htm: { kind: "html", mimeType: "text/html" },
  png: { kind: "image", mimeType: "image/png" },
  jpg: { kind: "image", mimeType: "image/jpeg" },
  jpeg: { kind: "image", mimeType: "image/jpeg" },
  gif: { kind: "image", mimeType: "image/gif" },
  webp: { kind: "image", mimeType: "image/webp" },
  svg: { kind: "image", mimeType: "image/svg+xml" },
  avif: { kind: "image", mimeType: "image/avif" },
  ico: { kind: "image", mimeType: "image/x-icon" },
  pdf: { kind: "pdf", mimeType: "application/pdf" },
  csv: { kind: "csv", mimeType: "text/csv" },
  tsv: { kind: "csv", mimeType: "text/tab-separated-values" },
  json: { kind: "json", mimeType: "application/json" },
  txt: { kind: "text", mimeType: "text/plain" },
  log: { kind: "text", mimeType: "text/plain" },
  yaml: { kind: "text", mimeType: "application/yaml" },
  yml: { kind: "text", mimeType: "application/yaml" },
  toml: { kind: "text", mimeType: "application/toml" },
  xml: { kind: "text", mimeType: "application/xml" },
  js: { kind: "text", mimeType: "text/javascript" },
  mjs: { kind: "text", mimeType: "text/javascript" },
  css: { kind: "text", mimeType: "text/css" },
};

const SITE_ASSET_MIME_TYPES: Record<string, string> = {
  map: "application/json",
  wasm: "application/wasm",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
};

const extensionOf = (relativePath: string) => {
  const name = baseNameOf(relativePath);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

export const inferArtifactKind = (relativePath: string): ArtifactKind =>
  KINDS[extensionOf(relativePath)]?.kind ?? "binary";

export const inferMimeType = (relativePath: string): string => {
  const extension = extensionOf(relativePath);
  return (
    KINDS[extension]?.mimeType ?? SITE_ASSET_MIME_TYPES[extension] ?? "application/octet-stream"
  );
};

export const TEXT_KINDS: ReadonlySet<ArtifactKind> = new Set([
  "markdown",
  "html",
  "csv",
  "json",
  "text",
]);

export const humanizeName = (name: string) => {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const words = stem
    .split(/[-_\s]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return words.length === 0 ? name : words.join(" ");
};

const decodeHtmlEntities = (text: string) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&");

const markdownTitle = (text: string) => {
  const heading = /^# +(.+?)\s*#*\s*$/m.exec(text)?.[1]?.trim();
  return heading === undefined || heading.length === 0 ? undefined : heading;
};

const htmlTitle = (text: string) => {
  const raw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1];
  const title = raw === undefined ? "" : decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
  return title.length === 0 ? undefined : title;
};

export const deriveTitle = (input: {
  readonly explicit: string | undefined;
  readonly kind: ArtifactKind;
  readonly path: string;
  readonly head: string | undefined;
}) => {
  const explicit = input.explicit?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const fromContent =
    input.head === undefined
      ? undefined
      : input.kind === "markdown"
        ? markdownTitle(input.head)
        : input.kind === "html" || input.kind === "site"
          ? htmlTitle(input.head)
          : undefined;
  return fromContent ?? humanizeName(baseNameOf(input.path));
};

export interface ScannedArtifact {
  readonly path: string;
  readonly kind: ArtifactKind;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  /** For sites: every file under the site folder, relative to it, sorted. */
  readonly siteFiles?: ReadonlyArray<{ readonly relativePath: string; readonly sizeBytes: number }>;
}

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const mtimeOf = (info: FileSystem.File.Info) =>
  Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() });

const readEntries = (fs: FileSystem.FileSystem, dir: string) =>
  fs
    .readDirectoryEntries(dir)
    .pipe(
      Effect.map((entries) =>
        entries
          .filter(
            (entry) =>
              (entry.type === "File" || entry.type === "Directory") &&
              !isReservedSegment(entry.name),
          )
          .toSorted((left, right) => byCodeUnit(left.name, right.name)),
      ),
    );

const scanSiteFiles = Effect.fn("ArtifactPaths.scanSiteFiles")(function* (siteDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<{ relativePath: string; sizeBytes: number }> = [];
  let mtimeMs = 0;
  const walk: (dir: string, prefix: string) => Effect.Effect<void, PlatformError.PlatformError> =
    Effect.fn("ArtifactPaths.walkSite")(function* (dir: string, prefix: string) {
      for (const entry of yield* readEntries(fs, dir)) {
        const absolute = path.join(dir, entry.name);
        const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.type === "Directory") {
          yield* walk(absolute, relativePath);
          continue;
        }
        const info = yield* fs.lstat(absolute);
        files.push({ relativePath, sizeBytes: Number(info.size) });
        mtimeMs = Math.max(mtimeMs, mtimeOf(info));
      }
    });
  yield* walk(siteDir, "").pipe(Effect.mapError(toStorageError("Could not read the site")));
  return { files: files.toSorted((a, b) => byCodeUnit(a.relativePath, b.relativePath)), mtimeMs };
});

const isSiteDirectory = Effect.fn("ArtifactPaths.isSiteDirectory")(function* (absoluteDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const info = yield* lstatOption(fs, path.join(absoluteDir, SITE_ENTRY)).pipe(
    Effect.orElseSucceed(() => Option.none<FileSystem.File.Info>()),
  );
  return Option.isSome(info) && info.value.type === "File";
});

const scanSite = Effect.fn("ArtifactPaths.scanSite")(function* (
  projectDir: string,
  relativePath: string,
) {
  const path = yield* Path.Path;
  const site = yield* scanSiteFiles(path.join(projectDir, ...relativePath.split("/")));
  return {
    path: relativePath,
    kind: "site",
    sizeBytes: site.files.reduce((total, file) => total + file.sizeBytes, 0),
    mtimeMs: site.mtimeMs,
    siteFiles: site.files,
  } satisfies ScannedArtifact;
});

/**
 * Every artifact under the project, sorted by path. A folder directly holding `index.html` is one
 * site, and the walk does not enter it. Symlinks and the reserved folders are skipped.
 */
export const scanProjectArtifacts = Effect.fn("ArtifactPaths.scanProjectArtifacts")(function* (
  projectDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = yield* fs.exists(projectDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return [];
  const found: Array<ScannedArtifact> = [];
  const walk: (
    dir: string,
    prefix: string,
  ) => Effect.Effect<
    void,
    ArtifactError | PlatformError.PlatformError,
    FileSystem.FileSystem | Path.Path
  > = Effect.fn("ArtifactPaths.walkProject")(function* (dir: string, prefix: string) {
    for (const entry of yield* readEntries(fs, dir)) {
      const absolute = path.join(dir, entry.name);
      const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.type === "Directory") {
        if (yield* isSiteDirectory(absolute)) found.push(yield* scanSite(projectDir, relativePath));
        else yield* walk(absolute, relativePath);
        continue;
      }
      const info = yield* fs.lstat(absolute);
      found.push({
        path: relativePath,
        kind: inferArtifactKind(relativePath),
        sizeBytes: Number(info.size),
        mtimeMs: mtimeOf(info),
      });
    }
  });
  yield* walk(projectDir, "").pipe(
    Effect.mapError((cause) =>
      cause._tag === "PlatformError" ? toStorageError("Could not list artifacts")(cause) : cause,
    ),
  );
  return found.toSorted((left, right) => byCodeUnit(left.path, right.path));
});

/** Finds the artifact at `relativePath` on disk: a regular file, or a site folder. */
export const statArtifact = Effect.fn("ArtifactPaths.statArtifact")(function* (
  projectDir: string,
  relativePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolute = path.join(projectDir, ...relativePath.split("/"));
  const info = yield* lstatOption(fs, absolute).pipe(
    Effect.mapError(toStorageError("Could not inspect the artifact")),
  );
  if (Option.isNone(info)) return Option.none<ScannedArtifact>();
  if (info.value.type === "File") {
    return Option.some<ScannedArtifact>({
      path: relativePath,
      kind: inferArtifactKind(relativePath),
      sizeBytes: Number(info.value.size),
      mtimeMs: mtimeOf(info.value),
    });
  }
  if (info.value.type === "Directory" && (yield* isSiteDirectory(absolute))) {
    return Option.some<ScannedArtifact>(yield* scanSite(projectDir, relativePath));
  }
  return Option.none<ScannedArtifact>();
});

export const compareArtifactPaths = byCodeUnit;

export const findSiteAncestor = Effect.fn("ArtifactPaths.findSiteAncestor")(function* (
  projectDir: string,
  relativePath: string,
) {
  const path = yield* Path.Path;
  const segments = relativePath.split("/");
  for (let depth = 1; depth < segments.length; depth += 1) {
    const folder = segments.slice(0, depth).join("/");
    if (yield* isSiteDirectory(path.join(projectDir, ...segments.slice(0, depth)))) {
      return Option.some(folder);
    }
  }
  return Option.none<string>();
});
