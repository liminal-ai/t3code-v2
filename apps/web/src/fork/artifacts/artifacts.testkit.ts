/* oxlint-disable t3code/no-untranslated-copy -- fork copy stays English, so the catalogs stay upstream's */
import type { ForkArtifactsClient } from "@t3tools/client-runtime/fork/artifacts-client";
import { ArtifactRequestError } from "@t3tools/client-runtime/fork/artifacts-helpers";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  artifactDirectPath,
  artifactViewerPath,
  type ArtifactHistoryEntry,
  type ArtifactKind,
  type ArtifactListStatus,
  type ArtifactReadResult,
  type ArtifactRemoteView,
  type ArtifactSiteFileEntry,
  type ArtifactSummary,
} from "@t3tools/contracts/fork/artifacts";

export const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment-artifacts");
export const TEST_PROJECT_ID = ProjectId.make("project-family");
/** Requests under this path never answer in the browser tests, so frames stay as they load. */
/** Where the fake server keeps the project's artifacts, which a read error must not show. */
export const STORAGE_PATH = "/srv/t3/artifacts/projects/project-family";

export const PENDING_ORIGIN_PATH = "/__test-pending/artifacts";

const KINDS: ReadonlyArray<readonly [RegExp, ArtifactKind, string]> = [
  [/\.md$/i, "markdown", "text/markdown"],
  [/\.html?$/i, "html", "text/html"],
  [/\.csv$/i, "csv", "text/csv"],
  [/\.tsv$/i, "csv", "text/tab-separated-values"],
  [/\.json$/i, "json", "application/json"],
  [/\.txt$/i, "text", "text/plain"],
  [/\.pdf$/i, "pdf", "application/pdf"],
  [/\.(png|jpe?g|svg)$/i, "image", "image/png"],
];

export interface FakeArtifactSeed {
  readonly path: string;
  readonly title?: string;
  readonly description?: string | null;
  readonly content?: string;
  /** Makes the artifact a site whose folder is `path`. */
  readonly siteFiles?: Readonly<Record<string, string>>;
  readonly updatedAt?: string;
  readonly revision?: string;
  /** Untracked artifacts are keyed by `path:<path>` until a change tracks them. */
  readonly untracked?: boolean;
  /** Reads answer as a preview of a file too large to send whole. */
  readonly truncated?: boolean;
  readonly archivedAt?: string;
}

interface Stored {
  summary: ArtifactSummary;
  content: string | undefined;
  siteFiles: Readonly<Record<string, string>> | undefined;
  truncated: boolean;
  history: ArtifactHistoryEntry[];
  versions: Map<string, string | undefined>;
}

export interface FakeCall {
  readonly method: string;
  readonly input: unknown;
}

let revisionCount = 0;
const nextRevision = () => {
  revisionCount += 1;
  return revisionCount.toString(16).padStart(7, "0").padEnd(40, "a");
};

const idFor = (path: string) => `art_${path.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`;

function makeSummary(
  projectId: ProjectId,
  seed: FakeArtifactSeed,
  revision: string,
  taken: (id: string) => boolean,
): ArtifactSummary {
  const folder = seed.path.split("/").slice(0, -1).join("/");
  const name = seed.path.split("/").at(-1)!;
  const match = KINDS.find(([pattern]) => pattern.test(name));
  const kind: ArtifactKind = seed.siteFiles ? "site" : (match?.[1] ?? "binary");
  const pathId = idFor(seed.path);
  const artifactId = seed.untracked
    ? null
    : taken(pathId)
      ? `${pathId}_${revision.slice(0, 7)}`
      : pathId;
  return {
    key: artifactId ?? `path:${seed.path}`,
    artifactId,
    projectId,
    path: seed.path,
    folder,
    title: seed.title ?? name,
    description: seed.description ?? null,
    kind,
    mimeType: seed.siteFiles ? "text/html" : (match?.[2] ?? "application/octet-stream"),
    sizeBytes: (seed.content ?? "").length,
    ...(seed.siteFiles ? { fileCount: Object.keys(seed.siteFiles).length } : {}),
    updatedAt: seed.updatedAt ?? "2026-12-20T12:00:00.000Z",
    ...(seed.archivedAt === undefined ? {} : { archivedAt: seed.archivedAt }),
    revision,
    viewerPath: artifactViewerPath(projectId, seed.path, artifactId),
    directPath: artifactDirectPath(projectId, seed.path, artifactId),
  };
}

/** An in-memory library behind the client interface, recording every call. */
export function createFakeArtifactsClient(
  seeds: readonly FakeArtifactSeed[],
  projectId: ProjectId = TEST_PROJECT_ID,
) {
  const calls: FakeCall[] = [];
  const store = new Map<string, Stored>();
  const failingLists = new Map<ArtifactListStatus, ArtifactRequestError>();
  let remote: ArtifactRemoteView = {
    defaultGithubOrg: null,
    remoteUrl: null,
    remoteOwner: null,
    remoteRepo: null,
    remoteBranch: "main",
    visibility: null,
    lastSyncedAt: null,
    lastSyncError: null,
  };
  const add = (seed: FakeArtifactSeed) => {
    const revision = seed.revision ?? nextRevision();
    const summary = makeSummary(projectId, seed, revision, (id) => store.has(id));
    store.set(summary.key, {
      summary,
      content: seed.content,
      siteFiles: seed.siteFiles,
      truncated: seed.truncated ?? false,
      history: [
        {
          sha: revision,
          shortSha: revision.slice(0, 7),
          message: `Create ${seed.path}`,
          authorName: "Patrick",
          authoredAt: summary.updatedAt,
        },
      ],
      versions: new Map([[revision, seed.content]]),
    });
    return summary;
  };
  for (const seed of seeds) add(seed);

  const find = (key: string): Stored => {
    const path = key.startsWith("path:") ? key.slice(5) : key;
    const found =
      store.get(key) ??
      [...store.values()].find(
        (entry) => entry.summary.archivedAt === undefined && entry.summary.path === path,
      );
    if (!found)
      throw new ArtifactRequestError({ code: "not_found", message: `No artifact ${key}.` });
    return found;
  };
  const record = <A>(method: string, input: unknown, answer: () => A): Promise<A> => {
    calls.push({ method, input });
    try {
      return Promise.resolve(answer());
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const commit = (entry: Stored, message: string, content: string | undefined) => {
    const revision = nextRevision();
    entry.history.unshift({
      sha: revision,
      shortSha: revision.slice(0, 7),
      message,
      authorName: "You",
      authoredAt: new Date().toISOString(),
    });
    entry.versions.set(revision, content);
    entry.content = content;
    const artifactId = entry.summary.artifactId ?? idFor(entry.summary.path);
    store.delete(entry.summary.key);
    entry.summary = {
      ...entry.summary,
      key: artifactId,
      artifactId,
      revision,
      updatedAt: new Date().toISOString(),
      viewerPath: artifactViewerPath(projectId, entry.summary.path, artifactId),
      directPath: artifactDirectPath(projectId, entry.summary.path, artifactId),
    };
    store.set(artifactId, entry);
    return entry.summary;
  };
  const siteEntries = (entry: Stored): ArtifactSiteFileEntry[] =>
    Object.entries(entry.siteFiles ?? {}).map(([relativePath, text]) => ({
      relativePath,
      sizeBytes: text.length,
      mimeType: relativePath.endsWith(".css")
        ? "text/css"
        : relativePath.endsWith(".js")
          ? "text/javascript"
          : "text/html",
    }));

  const client: ForkArtifactsClient = {
    list: (inputProjectId, options) => {
      const status = options?.status ?? "active";
      return record("list", { projectId: inputProjectId, ...options }, () => {
        const failure = failingLists.get(status);
        if (failure) throw failure;
        const items = [...store.values()]
          .map((entry) => entry.summary)
          .filter(
            (item) =>
              status === "all" || (item.archivedAt !== undefined) === (status === "archived"),
          );
        return { items, nextCursor: null, totalCount: items.length };
      });
    },
    get: (input) =>
      record("get", input, (): ArtifactReadResult => {
        const entry = find(input.key);
        const content =
          input.revision === undefined ? entry.content : entry.versions.get(input.revision);
        return {
          artifact: entry.summary,
          revision: input.revision ?? entry.summary.revision,
          ...(entry.siteFiles ? { siteFiles: siteEntries(entry) } : {}),
          ...(input.includeContent === false || content === undefined
            ? {}
            : { content, encoding: "utf8" as const, truncated: entry.truncated }),
        };
      }),
    history: (input) => record("history", input, () => find(input.key).history),
    deliveryUrl: (input) =>
      record("deliveryUrl", input, () => {
        const entry = find(input.key);
        const name = entry.summary.path.split("/").at(-1)!;
        const file = !entry.siteFiles
          ? name
          : input.disposition === "download"
            ? `${name}.zip`
            : "index.html";
        const token = `${entry.summary.key}${input.revision ? `@${input.revision}` : ""}`;
        return `${globalThis.location?.origin ?? "http://localhost"}${PENDING_ORIGIN_PATH}/serve/${encodeURIComponent(token)}/${file}`;
      }),
    create: (input) =>
      record("create", input, () => {
        if (
          [...store.values()].some(
            (entry) => entry.summary.archivedAt === undefined && entry.summary.path === input.path,
          )
        ) {
          throw new ArtifactRequestError({
            code: "already_exists",
            message: `${input.path} exists.`,
          });
        }
        return add({
          path: input.path,
          ...(input.title ? { title: input.title } : {}),
          ...(input.description ? { description: input.description } : {}),
          ...(input.content === undefined ? {} : { content: input.content }),
        });
      }),
    update: (input) =>
      record("update", input, () => {
        const entry = find(input.key);
        if (
          input.expectedRevision !== undefined &&
          input.expectedRevision !== entry.summary.revision
        ) {
          throw new ArtifactRequestError({
            code: "revision_conflict",
            message: "The artifact changed since it was read.",
            currentRevision: entry.summary.revision,
          });
        }
        if (input.title !== undefined || input.description !== undefined) {
          entry.summary = {
            ...entry.summary,
            ...(input.title === undefined ? {} : { title: input.title ?? entry.summary.path }),
            ...(input.description === undefined ? {} : { description: input.description }),
          };
        }
        return commit(entry, `Update ${entry.summary.path}`, input.content ?? entry.content);
      }),
    move: (input) =>
      record("move", input, () => {
        const entry = find(input.key);
        const fromPath = entry.summary.path;
        entry.summary = {
          ...entry.summary,
          path: input.toPath,
          folder: input.toPath.split("/").slice(0, -1).join("/"),
        };
        const summary = commit(entry, `Move ${fromPath} to ${input.toPath}`, entry.content);
        return {
          fromPath,
          toPath: input.toPath,
          moved: [{ artifactId: summary.artifactId!, fromPath, toPath: input.toPath }],
        };
      }),
    delete: (input) =>
      record("delete", input, () => {
        const entry = find(input.key);
        store.delete(entry.summary.key);
        return { deletedPath: entry.summary.path, artifactId: entry.summary.artifactId };
      }),
    restore: (input) =>
      record("restore", input, () => {
        const entry = find(input.key);
        return commit(
          entry,
          `Restore ${input.revision.slice(0, 7)}`,
          entry.versions.get(input.revision),
        );
      }),
    archive: (input) =>
      record("archive", input, () => {
        const entry = find(input.key);
        entry.summary = { ...entry.summary, archivedAt: new Date().toISOString() };
        return commit(entry, `Archive ${entry.summary.path}`, entry.content);
      }),
    unarchive: (input) =>
      record("unarchive", input, () => {
        const entry = find(input.key);
        const path = input.toPath ?? entry.summary.path;
        if (
          [...store.values()].some(
            (other) =>
              other.summary.archivedAt === undefined &&
              (other.summary.path === path || path.startsWith(`${other.summary.path}/`)),
          )
        ) {
          throw new ArtifactRequestError({
            code: "already_exists",
            message: `${path} already exists. Choose another path to restore.`,
          });
        }
        const { archivedAt: _archivedAt, ...active } = entry.summary;
        entry.summary = { ...active, path, folder: path.split("/").slice(0, -1).join("/") };
        return commit(entry, `Restore ${path} from archive`, entry.content);
      }),
    promote: (input) =>
      record("promote", input, () =>
        add({ path: `promoted/${input.title ?? input.attachmentId}` }),
      ),
    upload: (input) =>
      record("upload", input, () =>
        add({
          path: input.path,
          ...(input.title ? { title: input.title } : {}),
          ...(input.extractZip ? { siteFiles: { "index.html": "<p>Uploaded</p>" } } : {}),
        }),
      ),
    getRemote: (inputProjectId) => record("getRemote", { projectId: inputProjectId }, () => remote),
    setDefaultGithubOrg: (org) =>
      record("setDefaultGithubOrg", { org }, () => {
        remote = { ...remote, defaultGithubOrg: org };
        return org;
      }),
    createRemote: (input) =>
      record("createRemote", input, () => {
        const repo = input.repoName || "artifacts";
        remote = {
          ...remote,
          remoteUrl: `git@github.com:${input.org}/${repo}.git`,
          remoteOwner: input.org ?? null,
          remoteRepo: repo,
          visibility: "private",
        };
        return remote;
      }),
    connectRemote: (input) =>
      record("connectRemote", input, () => {
        remote = { ...remote, remoteUrl: input.remoteUrl, remoteBranch: input.branch ?? "main" };
        return remote;
      }),
    syncRemote: (input) =>
      record("syncRemote", input, () => {
        remote = { ...remote, lastSyncedAt: "2026-12-24T12:00:00.000Z" };
        return remote;
      }),
    disconnectRemote: (inputProjectId) =>
      record("disconnectRemote", { projectId: inputProjectId }, () => {
        remote = { ...remote, remoteUrl: null, remoteOwner: null, remoteRepo: null };
        return remote;
      }),
    readGrantedText: (url) =>
      record("readGrantedText", { url }, () => {
        const match = /\/serve\/([^/]+)\/(.+)$/.exec(new URL(url).pathname);
        const entry = find(decodeURIComponent(match![1]!).split("@")[0]!);
        const text = entry.siteFiles?.[decodeURIComponent(match![2]!)];
        if (text === undefined)
          throw new ArtifactRequestError({ code: "not_found", message: "Gone." });
        return text;
      }),
    absoluteUrl: (path) => `https://t3.example${path}`,
  };

  return {
    client,
    calls,
    callsTo: (method: string) => calls.filter((call) => call.method === method),
    /** Changes an artifact as another writer would, behind the viewer's back. */
    editElsewhere: (key: string, content: string) => commit(find(key), "Edited elsewhere", content),
    /** Changes an artifact's file on disk outside T3: uncommitted, and with no change event. */
    editOnDisk: (key: string, content: string, revision: `dirty:${string}`) => {
      const entry = find(key);
      entry.content = content;
      entry.summary = { ...entry.summary, revision, sizeBytes: content.length };
    },
    summary: (key: string) => find(key).summary,
    add,
    /**
     * Fails every list of `status` artifacts until called again with `false`. A `storage_error`
     * carries a server path in its message, as the server's does.
     */
    failLists: (
      status: ArtifactListStatus,
      failing: boolean,
      code: "unavailable" | "storage_error" = "unavailable",
    ) => {
      if (!failing) {
        failingLists.delete(status);
        return;
      }
      failingLists.set(
        status,
        new ArtifactRequestError(
          code === "storage_error"
            ? {
                code,
                message: `EACCES: permission denied, open '${STORAGE_PATH}/.t3-artifacts/meta.json'`,
              }
            : { code, message: "The server could not be reached." },
        ),
      );
    },
  };
}
