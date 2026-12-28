import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ArtifactError,
  encodeArtifactPathSegments,
  type ArtifactDeliveryGrant,
} from "@t3tools/contracts/fork/artifacts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ArtifactGit from "./ArtifactGit.ts";
import {
  SITE_ENTRY,
  archiveDirForId,
  artifactProjectDir,
  baseNameOf,
  inferMimeType,
  normalizeArtifactRelativePath,
  parseArchiveStoragePath,
  toStorageError,
} from "./ArtifactPaths.ts";
import {
  ArtifactGrantIdentity,
  ArtifactService,
  type ArtifactIdentity,
  type ArtifactTarget,
} from "./ArtifactService.ts";
import { ArtifactSigner } from "./ArtifactSigner.ts";
import { createZipBuffer, type ZipEntry } from "./ArtifactZip.ts";

export const ARTIFACT_DIRECT_ROUTE_PREFIX = "/api/artifacts/direct";
export const ARTIFACT_SERVE_ROUTE_PREFIX = "/api/artifacts/serve";
export const ARTIFACT_UPLOAD_ROUTE_PREFIX = "/api/artifacts/upload";

const DEFAULT_GRANT_TTL_MS = 15 * 60 * 1000;
const MAX_GRANT_TTL_MS = 60 * 60 * 1000;

const GrantFields = {
  projectId: ProjectId,
  entryFileName: Schema.String,
  identity: ArtifactGrantIdentity,
  revision: Schema.optionalKey(Schema.String),
  download: Schema.optionalKey(Schema.Boolean),
  expiresAt: Schema.Finite,
};

/** A file grant reaches one file; a site grant reaches only the files under its site folder. */
const GrantClaims = Schema.Union([
  Schema.Struct({
    grantKind: Schema.Literal("artifact-file"),
    relativePath: Schema.String,
    ...GrantFields,
  }),
  Schema.Struct({
    grantKind: Schema.Literal("artifact-site"),
    siteRootRelativePath: Schema.String,
    ...GrantFields,
  }),
]);
type GrantClaims = typeof GrantClaims.Type;

const GrantClaimsJson = Schema.fromJsonString(GrantClaims);
const encodeClaims = Schema.encodeSync(GrantClaimsJson);
const decodeClaims = Schema.decodeUnknownOption(GrantClaimsJson);

export interface ArtifactDeliveryFile {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly fileName: string;
  readonly download: boolean;
  readonly isHtml: boolean;
  readonly isXmlOrSvg: boolean;
}

export interface ArtifactGrantOptions {
  readonly download?: boolean | undefined;
  readonly ttlMs?: number | undefined;
}

export interface ArtifactIssueGrantInput extends ArtifactGrantOptions {
  readonly projectId: ProjectId;
  readonly key: string;
  readonly revision?: string | undefined;
}

const XML_DOCUMENT_MIME_TYPE_PATTERN = /(?:\/xml(?:$|-)|\+xml$)/i;

/** Chromium refuses module scripts without a JavaScript type once `nosniff` is set. */
export const deliveryMimeType = (relativePath: string): string => {
  const base = inferMimeType(relativePath);
  return base.startsWith("text/") || base === "application/json" ? `${base}; charset=utf-8` : base;
};

const deliveryFile = (
  relativePath: string,
  bytes: Uint8Array,
  download: boolean,
): ArtifactDeliveryFile => {
  const mimeType = deliveryMimeType(relativePath);
  const essence = mimeType.split(";", 1)[0] ?? mimeType;
  return {
    bytes,
    mimeType,
    fileName: baseNameOf(relativePath),
    download,
    isHtml: essence === "text/html",
    isXmlOrSvg: XML_DOCUMENT_MIME_TYPE_PATTERN.test(essence),
  };
};

/** Decodes each `/` segment on its own, so `%2F` cannot smuggle a separator past the checks. */
export const decodeDeliverySubpath = (raw: string): string | null => {
  const decoded: Array<string> = [];
  for (const segment of raw.split("/")) {
    let value: string;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (value.length === 0 || value.includes("/")) return null;
    decoded.push(value);
  }
  const checked = normalizeArtifactRelativePath(decoded.join("/"));
  return checked.ok ? checked.path : null;
};

interface CanonicalPath {
  readonly real: string;
  readonly inside: string;
}

const clampTtl = (ttlMs: number | undefined) =>
  Math.min(Math.max(ttlMs ?? DEFAULT_GRANT_TTL_MS, 1), MAX_GRANT_TTL_MS);

export class ArtifactDelivery extends Context.Service<
  ArtifactDelivery,
  {
    readonly issueGrant: (
      input: ArtifactIssueGrantInput,
    ) => Effect.Effect<ArtifactDeliveryGrant, ArtifactError>;
    readonly issueTargetGrant: (
      target: ArtifactTarget,
      options?: ArtifactGrantOptions,
    ) => Effect.Effect<ArtifactDeliveryGrant, ArtifactError>;
    /** The file a grant URL names, or null when the grant is bad, expired, or does not reach it. */
    readonly resolveGrantRequest: (
      token: string,
      rawRelativeSubpath: string,
    ) => Effect.Effect<ArtifactDeliveryFile | null, ArtifactError>;
    readonly readTarget: (
      target: ArtifactTarget,
      options?: { readonly download?: boolean },
    ) => Effect.Effect<ArtifactDeliveryFile, ArtifactError>;
    readonly readSiteZip: (
      target: ArtifactTarget,
    ) => Effect.Effect<{ readonly fileName: string; readonly bytes: Uint8Array }, ArtifactError>;
  }
>()("t3/fork/artifacts/ArtifactDelivery") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const service = yield* ArtifactService;
  const git = yield* ArtifactGit.ArtifactGit;
  const signer = yield* ArtifactSigner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const projectDir = (projectId: ProjectId) =>
    artifactProjectDir(config.artifactsDir, projectId).pipe(Effect.provideService(Path.Path, path));

  const realPathOption = (target: string) =>
    fs.realPath(target).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none<string>()),
    );

  /** The canonical path of `relativePath` under `rootReal`, if it stays inside and names no reserved folder. */
  const canonicalInside = Effect.fnUntraced(function* (rootReal: string, relativePath: string) {
    const real = yield* realPathOption(path.join(rootReal, ...relativePath.split("/")));
    if (Option.isNone(real)) return Option.none<CanonicalPath>();
    const inside = path.relative(rootReal, real.value).split(path.sep).join("/");
    return normalizeArtifactRelativePath(inside).ok
      ? Option.some<CanonicalPath>({ real: real.value, inside })
      : Option.none<CanonicalPath>();
  });

  const workingJail = Effect.fnUntraced(function* (
    projectReal: string,
    artifactPath: string,
    identity: ArtifactIdentity,
  ) {
    const archived = parseArchiveStoragePath(artifactPath);
    if (archived === null) return Option.some({ base: projectReal, artifactPath });
    if (!("artifactId" in identity) || identity.artifactId !== archived.artifactId) {
      return Option.none<{ readonly base: string; readonly artifactPath: string }>();
    }
    let base = projectReal;
    for (const segment of archiveDirForId(archived.artifactId).split("/")) {
      base = path.join(base, segment);
      const info = yield* fs.lstat(base).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "Directory") {
        return Option.none<{ readonly base: string; readonly artifactPath: string }>();
      }
    }
    return Option.some({ base, artifactPath: archived.inside });
  });

  /**
   * Reads a working-tree file. A file grant's path may not pass through any symlink; a site's
   * folder may not either, and a file in it may link only to another file inside the site.
   */
  const readWorkingFile = Effect.fnUntraced(function* (
    dir: string,
    identity: ArtifactIdentity,
    artifactPath: string,
    siteSubpath: string | undefined,
  ) {
    const projectReal = yield* realPathOption(dir);
    if (Option.isNone(projectReal)) return Option.none<Uint8Array>();
    const jail = yield* workingJail(projectReal.value, artifactPath, identity);
    if (Option.isNone(jail)) return Option.none<Uint8Array>();
    const root = yield* canonicalInside(jail.value.base, jail.value.artifactPath);
    if (Option.isNone(root) || root.value.inside !== jail.value.artifactPath) {
      return Option.none<Uint8Array>();
    }
    const file =
      siteSubpath === undefined ? root : yield* canonicalInside(root.value.real, siteSubpath);
    if (Option.isNone(file)) return Option.none<Uint8Array>();
    const info = yield* fs.stat(file.value.real).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") return Option.none<Uint8Array>();
    return yield* fs
      .readFile(file.value.real)
      .pipe(
        Effect.asSome,
        Effect.mapError(toStorageError(`Could not read ${siteSubpath ?? artifactPath}`)),
      );
  });

  const readAtRevision = (dir: string, repoPath: string, revision: string) =>
    git.readFileAtRevision(dir, repoPath, revision).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) =>
          error.code === "not_found" ||
          error.code === "invalid_input" ||
          error.code === "invalid_path",
        () => Effect.succeedNone,
      ),
    );

  const sign = Effect.fn("ArtifactDelivery.sign")(function* (claims: GrantClaims) {
    const payload = Base64Url.encode(encodeClaims(claims));
    const signature = yield* signer
      .sign(payload)
      .pipe(Effect.mapError(toStorageError("Could not sign the delivery grant")));
    return `${payload}.${signature}`;
  });

  const issueTargetGrant = Effect.fn("ArtifactDelivery.issueTargetGrant")(function* (
    target: ArtifactTarget,
    options: ArtifactGrantOptions = {},
  ) {
    const ttlMs = clampTtl(options.ttlMs);
    const expiresAtMs = (yield* Clock.currentTimeMillis) + ttlMs;
    const shared = {
      projectId: target.projectId,
      identity: yield* service.grantIdentity(target, ttlMs),
      ...(target.source.type === "revision" ? { revision: target.source.revision } : {}),
      ...(options.download === true ? { download: true } : {}),
      expiresAt: expiresAtMs,
    };
    const claims: GrantClaims = target.isSite
      ? {
          grantKind: "artifact-site",
          siteRootRelativePath: target.artifactPath,
          // A site download is the whole site as one zip.
          entryFileName:
            options.download === true
              ? `${baseNameOf(target.artifactPath)}.zip`
              : target.filePath.slice(target.artifactPath.length + 1),
          ...shared,
        }
      : {
          grantKind: "artifact-file",
          relativePath: target.filePath,
          entryFileName: baseNameOf(target.filePath),
          ...shared,
        };
    const token = yield* sign(claims);
    return {
      relativeUrl: `${ARTIFACT_SERVE_ROUTE_PREFIX}/${token}/${encodeArtifactPathSegments(claims.entryFileName)}`,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
      entryFileName: claims.entryFileName,
    } satisfies ArtifactDeliveryGrant;
  });

  const issueGrant = Effect.fn("ArtifactDelivery.issueGrant")(function* (
    input: ArtifactIssueGrantInput,
  ) {
    const { artifact } = yield* service.get({
      projectId: input.projectId,
      key: input.key,
      includeContent: false,
    });
    const target = yield* service.resolveArtifactTarget({
      projectId: input.projectId,
      path: artifact.path,
      artifactId: artifact.artifactId ?? undefined,
      revision: input.revision,
    });
    return yield* issueTargetGrant(target, input);
  });

  const verifyToken = Effect.fnUntraced(function* (token: string) {
    const dot = token.indexOf(".");
    if (dot <= 0) return Option.none<GrantClaims>();
    const payload = token.slice(0, dot);
    const valid = yield* signer
      .verify(payload, token.slice(dot + 1))
      .pipe(Effect.mapError(toStorageError("Could not verify the delivery grant")));
    if (!valid) return Option.none<GrantClaims>();
    const json = Base64Url.decodeString(payload);
    if (Result.isFailure(json)) return Option.none<GrantClaims>();
    const claims = decodeClaims(json.success);
    if (Option.isNone(claims)) return claims;
    const now = yield* Clock.currentTimeMillis;
    return claims.value.expiresAt > now ? claims : Option.none<GrantClaims>();
  });

  const siteZip = Effect.fn("ArtifactDelivery.siteZip")(function* (
    projectId: ProjectId,
    artifactPath: string,
    identity: ArtifactIdentity,
    revision: string | undefined,
  ) {
    if (revision === undefined) {
      return yield* "artifactId" in identity
        ? service.exportSiteZip(projectId, identity.artifactId)
        : service.exportSiteZip(projectId, `path:${artifactPath}`, { untracked: true });
    }
    const dir = yield* projectDir(projectId);
    const root = baseNameOf(artifactPath);
    const files = yield* git.listFilesAtRevision(dir, artifactPath, revision);
    if (!files.some((file) => file.relativePath === SITE_ENTRY)) {
      return yield* new ArtifactError({
        code: "not_found",
        message: `${artifactPath} was not a site at ${revision}.`,
      });
    }
    const entries: Array<ZipEntry> = [];
    for (const file of files) {
      entries.push({
        relativePath: `${root}/${file.relativePath}`,
        bytes: yield* git.readFileAtRevision(dir, `${artifactPath}/${file.relativePath}`, revision),
      });
    }
    return { fileName: `${root}.zip`, bytes: createZipBuffer(entries) };
  });

  const readSiteZip = (target: ArtifactTarget) =>
    siteZip(
      target.projectId,
      target.artifactPath,
      target.identity,
      target.source.type === "revision" ? target.source.revision : undefined,
    );

  const resolveGrantRequest = Effect.fn("ArtifactDelivery.resolveGrantRequest")(function* (
    token: string,
    rawRelativeSubpath: string,
  ) {
    const claims = yield* verifyToken(token);
    if (Option.isNone(claims)) return null;
    const grant = claims.value;
    // A site folder, or the site itself, serves its index page.
    const subpath = decodeDeliverySubpath(
      grant.grantKind === "artifact-site" &&
        (rawRelativeSubpath === "" || rawRelativeSubpath.endsWith("/"))
        ? `${rawRelativeSubpath}${SITE_ENTRY}`
        : rawRelativeSubpath,
    );
    if (subpath === null) return null;
    const dir = yield* projectDir(grant.projectId).pipe(Effect.option);
    if (Option.isNone(dir)) return null;
    const download = grant.download === true;
    const artifactPath =
      grant.grantKind === "artifact-file" ? grant.relativePath : grant.siteRootRelativePath;
    const holds = yield* service.holdsIdentity(grant.projectId, artifactPath, grant.identity, {
      revision: grant.revision !== undefined,
    });
    if (!holds) return null;

    if (grant.grantKind === "artifact-file") {
      if (subpath !== grant.entryFileName) return null;
      const bytes =
        grant.revision === undefined
          ? yield* readWorkingFile(dir.value, grant.identity, grant.relativePath, undefined)
          : yield* readAtRevision(dir.value, grant.relativePath, grant.revision);
      return Option.isNone(bytes) ? null : deliveryFile(grant.relativePath, bytes.value, download);
    }

    if (download) {
      if (subpath !== grant.entryFileName) return null;
      const zip = yield* siteZip(
        grant.projectId,
        grant.siteRootRelativePath,
        grant.identity,
        grant.revision,
      ).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.code === "not_found",
          () => Effect.succeedNone,
        ),
      );
      if (Option.isNone(zip)) return null;
      return {
        bytes: zip.value.bytes,
        mimeType: "application/zip",
        fileName: grant.entryFileName,
        download: true,
        isHtml: false,
        isXmlOrSvg: false,
      } satisfies ArtifactDeliveryFile;
    }

    const repoPath = `${grant.siteRootRelativePath}/${subpath}`;
    const bytes =
      grant.revision === undefined
        ? yield* readWorkingFile(dir.value, grant.identity, grant.siteRootRelativePath, subpath)
        : yield* readAtRevision(dir.value, repoPath, grant.revision);
    return Option.isNone(bytes) ? null : deliveryFile(repoPath, bytes.value, download);
  });

  const readTarget = Effect.fn("ArtifactDelivery.readTarget")(function* (
    target: ArtifactTarget,
    options: { readonly download?: boolean } = {},
  ) {
    const bytes =
      target.source.type === "working"
        ? yield* fs
            .readFile(target.source.absolutePath)
            .pipe(Effect.mapError(toStorageError(`Could not read ${target.filePath}`)))
        : yield* git.readFileAtRevision(
            yield* projectDir(target.projectId),
            target.filePath,
            target.source.revision,
          );
    return deliveryFile(target.filePath, bytes, options.download === true);
  });

  return ArtifactDelivery.of({
    issueGrant,
    issueTargetGrant,
    resolveGrantRequest,
    readTarget,
    readSiteZip,
  });
});

export const layer = Layer.effect(ArtifactDelivery, make);
