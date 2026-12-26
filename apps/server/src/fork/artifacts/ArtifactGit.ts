import {
  ArtifactError,
  type ArtifactActor,
  type ArtifactHistoryEntry,
  type ArtifactSyncDirection,
} from "@t3tools/contracts/fork/artifacts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../../processRunner.ts";
import { describeCause, isSameOrInside, toStorageError } from "./ArtifactPaths.ts";

export interface ArtifactCommandInput {
  readonly command: "git" | "gh";
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly timeoutMs?: number;
}

export interface ArtifactCommandResult {
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}

export class ArtifactCommandRunner extends Context.Service<
  ArtifactCommandRunner,
  {
    readonly run: (
      input: ArtifactCommandInput,
    ) => Effect.Effect<ArtifactCommandResult, ArtifactError>;
  }
>()("t3/fork/artifacts/ArtifactGit/ArtifactCommandRunner") {}

const DEFAULT_TIMEOUT_MS = 60_000;
const NETWORK_TIMEOUT_MS = 180_000;

const concatChunks = (chunks: ReadonlyArray<Uint8Array>) => {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

/** Runs `git` and `gh` directly, never through a shell, and never waits on a prompt. */
export const commandRunnerLayer = Layer.effect(
  ArtifactCommandRunner,
  Effect.gen(function* () {
    const processes = yield* ProcessRunner.ProcessRunner;
    return ArtifactCommandRunner.of({
      run: Effect.fn("ArtifactCommandRunner.run")(function* (input: ArtifactCommandInput) {
        const chunks: Array<Uint8Array> = [];
        return yield* processes
          .run({
            command: input.command,
            args: input.args,
            cwd: input.cwd,
            timeout: Duration.millis(input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
            env: { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", LC_ALL: "C" },
            outputMode: "truncate",
            onStdoutChunk: (chunk) => {
              chunks.push(chunk);
            },
          })
          .pipe(
            Effect.map((output) => ({
              exitCode: output.code ?? -1,
              stdout: concatChunks(chunks),
              stderr: output.stderr,
            })),
            Effect.mapError(
              (cause) =>
                new ArtifactError({
                  code: "storage_error",
                  message: `Could not run ${input.command}: ${cause.message}`,
                  cause,
                }),
            ),
          );
      }),
    });
  }),
);

const GIT_OPTIONS = [
  "--literal-pathspecs",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.excludesFile=/dev/null",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.quotePath=false",
  "-c",
  "protocol.ext.allow=never",
];

const REVISION_PATTERN = /^[0-9a-f]{7,40}$/;
const SYMLINK_MODE = "120000";
const GITHUB_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

const decoder = new TextDecoder();
const text = (bytes: Uint8Array) => decoder.decode(bytes);

const invalidInput = (message: string) => new ArtifactError({ code: "invalid_input", message });
const remoteError = (message: string, cause?: unknown) =>
  new ArtifactError({ code: "remote_error", message, ...(cause === undefined ? {} : { cause }) });

export const isValidGithubName = (name: string) =>
  GITHUB_NAME_PATTERN.test(name) && name !== "." && name !== "..";

/** HTTPS and SSH remotes only; local paths only when the layer allows them, for tests. */
export const checkRemoteUrl = (url: string, allowLocal: boolean) => {
  if (
    url.length === 0 ||
    url.startsWith("-") ||
    url.includes("::") ||
    /[\s\u0000-\u001f]/.test(url)
  ) {
    return false;
  }
  if (/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(:\d+)?\/[^@]+$/.test(url)) return true;
  if (/^ssh:\/\/([A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*(:\d+)?\/.+$/.test(url)) return true;
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*:[^-/].*$/.test(url)) return true;
  return allowLocal && (url.startsWith("/") || url.startsWith("file:///"));
};

export const parseRemoteOwnerRepo = (url: string) => {
  const match = /[/:]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url);
  return match?.[1] === undefined || match[2] === undefined
    ? { owner: null, repo: null }
    : { owner: match[1], repo: match[2] };
};

const sanitizeIdentity = (label: string) => label.replace(/[<>\n\r\u0000]/g, "").trim() || "T3";

const ARTIFACT_ID_TRAILER = "T3-Artifact-Id";
const HISTORY_FORMAT = `%x01%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%(trailers:key=${ARTIFACT_ID_TRAILER},valueonly,separator=%x2C)`;

export interface ArtifactCommit extends ArtifactHistoryEntry {
  readonly artifactIds: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
}

export interface ArtifactHistoryRef {
  readonly artifactId: string | null;
  readonly path: string;
}

const touches = (commit: ArtifactCommit, relativePath: string) =>
  commit.files.some((file) => isSameOrInside(file, relativePath));

/**
 * A tracked artifact's commits are the ones naming its id, plus commits made outside T3 that touch
 * its current path after it was created. An untracked path's are every commit touching it.
 */
export const artifactCommits = (
  history: ReadonlyArray<ArtifactCommit>,
  ref: ArtifactHistoryRef,
): ReadonlyArray<ArtifactCommit> => {
  const { artifactId } = ref;
  if (artifactId === null) return history.filter((commit) => touches(commit, ref.path));
  const created = history.findLastIndex((commit) => commit.artifactIds.includes(artifactId));
  return history.filter(
    (commit, index) =>
      commit.artifactIds.includes(artifactId) ||
      (commit.artifactIds.length === 0 &&
        (created === -1 || index < created) &&
        touches(commit, ref.path)),
  );
};

export const toHistoryEntry = (commit: ArtifactCommit): ArtifactHistoryEntry => ({
  sha: commit.sha,
  shortSha: commit.shortSha,
  message: commit.message,
  authorName: commit.authorName,
  authoredAt: commit.authoredAt,
});

export interface ArtifactGitOptions {
  readonly allowLocalRemotes?: boolean;
}

export class ArtifactGit extends Context.Service<
  ArtifactGit,
  {
    /** Serializes every mutation of one project's folder and repository. */
    readonly withProjectLock: <A, E, R>(
      projectDir: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly isRepo: (projectDir: string) => Effect.Effect<boolean>;
    readonly ensureRepo: (projectDir: string) => Effect.Effect<void, ArtifactError>;
    readonly hasCommits: (projectDir: string) => Effect.Effect<boolean, ArtifactError>;
    /** The committed or staged files at or under each path. */
    readonly trackedFiles: (
      projectDir: string,
      paths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, ArtifactError>;
    /** Stages `paths` and commits them, naming each artifact id in a trailer; null when nothing changed. */
    readonly commit: (input: {
      readonly projectDir: string;
      readonly paths: ReadonlyArray<string>;
      readonly message: string;
      readonly actor: ArtifactActor;
      readonly artifactIds?: ReadonlyArray<string>;
    }) => Effect.Effect<string | null, ArtifactError>;
    /** Every commit, newest first. */
    readonly readHistory: (
      projectDir: string,
    ) => Effect.Effect<ReadonlyArray<ArtifactCommit>, ArtifactError>;
    /** Paths at or under `paths` whose files differ from the last commit, untracked ones included. */
    readonly uncommittedPaths: (
      projectDir: string,
      paths?: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, ArtifactError>;
    readonly resolveRevision: (
      projectDir: string,
      rev: string,
    ) => Effect.Effect<string, ArtifactError>;
    /** Fails `not_found` when no regular file was at the path, `invalid_path` for a symlink. */
    readonly checkFileAtRevision: (
      projectDir: string,
      repoRelativePath: string,
      rev: string,
    ) => Effect.Effect<void, ArtifactError>;
    readonly readFileAtRevision: (
      projectDir: string,
      repoRelativePath: string,
      rev: string,
    ) => Effect.Effect<Uint8Array, ArtifactError>;
    /** Regular files under the folder at `rev`; symlinks are left out. */
    readonly listFilesAtRevision: (
      projectDir: string,
      dirRelativePath: string,
      rev: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly relativePath: string; readonly sizeBytes: number }>,
      ArtifactError
    >;
    /**
     * Writes the file or site found at `sourcePath` in `rev` over `targetPath`, in a new commit;
     * history is never rewritten.
     */
    readonly restoreFromRevision: (input: {
      readonly projectDir: string;
      readonly sourcePath: string;
      readonly targetPath: string;
      readonly isSite: boolean;
      readonly rev: string;
      readonly actor: ArtifactActor;
      readonly artifactIds?: ReadonlyArray<string>;
    }) => Effect.Effect<string, ArtifactError>;
    readonly createPrivateGithubRepo: (input: {
      readonly projectDir: string;
      readonly org: string;
      readonly repoName: string;
      readonly description?: string | undefined;
    }) => Effect.Effect<{ readonly remoteUrl: string }, ArtifactError>;
    readonly connectRemote: (input: {
      readonly projectDir: string;
      readonly remoteUrl: string;
      readonly branch: string;
    }) => Effect.Effect<void, ArtifactError>;
    readonly syncRemote: (input: {
      readonly projectDir: string;
      readonly branch: string;
      readonly direction: ArtifactSyncDirection;
    }) => Effect.Effect<void, ArtifactError>;
    readonly disconnectRemote: (input: {
      readonly projectDir: string;
    }) => Effect.Effect<void, ArtifactError>;
  }
>()("t3/fork/artifacts/ArtifactGit") {}

const make = Effect.fn("ArtifactGit.make")(function* (options: ArtifactGitOptions = {}) {
  const runner = yield* ArtifactCommandRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const locks = new Map<string, Semaphore.Semaphore>();

  const lockFor = (projectDir: string) =>
    Effect.sync(() => {
      const existing = locks.get(projectDir);
      if (existing !== undefined) return existing;
      const created = Semaphore.makeUnsafe(1);
      locks.set(projectDir, created);
      return created;
    });

  const run = (projectDir: string, args: ReadonlyArray<string>, timeoutMs?: number) =>
    runner.run({
      command: "git",
      args: [...GIT_OPTIONS, ...args],
      cwd: projectDir,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });

  const git = Effect.fn("ArtifactGit.git")(function* (
    projectDir: string,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* run(projectDir, args);
    if (result.exitCode !== 0) {
      return yield* new ArtifactError({
        code: "storage_error",
        message: `git ${args[0] ?? ""} failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
      });
    }
    return result.stdout;
  });

  const isRepo = (projectDir: string) =>
    fs.exists(path.join(projectDir, ".git")).pipe(Effect.orElseSucceed(() => false));

  const ensureRepo = Effect.fn("ArtifactGit.ensureRepo")(function* (projectDir: string) {
    yield* fs
      .makeDirectory(projectDir, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(toStorageError("Could not create the project folder")));
    if (yield* isRepo(projectDir)) return;
    yield* git(projectDir, ["init", "-q", "-b", "main"]);
  });

  const hasCommits = Effect.fn("ArtifactGit.hasCommits")(function* (projectDir: string) {
    if (!(yield* isRepo(projectDir))) return false;
    const result = yield* run(projectDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return result.exitCode === 0;
  });

  const trackedFiles = Effect.fn("ArtifactGit.trackedFiles")(function* (
    projectDir: string,
    paths: ReadonlyArray<string>,
  ) {
    if (paths.length === 0) return [];
    const output = text(yield* git(projectDir, ["ls-files", "-z", "--", ...paths]));
    return output.split("\u0000").filter((file) => file.length > 0);
  });

  const commit = Effect.fn("ArtifactGit.commit")(function* (input: {
    readonly projectDir: string;
    readonly paths: ReadonlyArray<string>;
    readonly message: string;
    readonly actor: ArtifactActor;
    readonly artifactIds?: ReadonlyArray<string>;
  }) {
    const tracked = yield* trackedFiles(input.projectDir, input.paths);
    const present: Array<string> = [];
    for (const relativePath of input.paths) {
      const onDisk = yield* fs
        .exists(path.join(input.projectDir, ...relativePath.split("/")))
        .pipe(Effect.orElseSucceed(() => false));
      if (
        onDisk ||
        tracked.some((file) => file === relativePath || file.startsWith(`${relativePath}/`))
      ) {
        present.push(relativePath);
      }
    }
    if (present.length > 0) yield* git(input.projectDir, ["add", "-A", "-f", "--", ...present]);
    return yield* commitStaged(input);
  });

  const commitStaged = Effect.fn("ArtifactGit.commitStaged")(function* (input: {
    readonly projectDir: string;
    readonly message: string;
    readonly actor: ArtifactActor;
    readonly artifactIds?: ReadonlyArray<string>;
  }) {
    const staged = yield* run(input.projectDir, ["diff", "--cached", "--quiet"]);
    if (staged.exitCode === 0) return null;
    const name = sanitizeIdentity(input.actor.label);
    const trailers = [
      `T3-Actor: ${input.actor.kind}:${name}`,
      ...(input.actor.threadId === undefined ? [] : [`T3-Thread: ${input.actor.threadId}`]),
      ...[...new Set(input.artifactIds)].toSorted().map((id) => `${ARTIFACT_ID_TRAILER}: ${id}`),
    ].join("\n");
    yield* git(input.projectDir, [
      "-c",
      `user.name=${name}`,
      "-c",
      `user.email=${input.actor.kind}@t3.local`,
      "commit",
      "--no-verify",
      "-q",
      "-m",
      input.message,
      "-m",
      trailers,
    ]);
    return text(yield* git(input.projectDir, ["rev-parse", "HEAD"])).trim();
  });

  const readHistory = Effect.fn("ArtifactGit.readHistory")(function* (projectDir: string) {
    if (!(yield* hasCommits(projectDir))) return [];
    const output = text(
      yield* git(projectDir, [
        "log",
        "--no-renames",
        "-z",
        "--name-only",
        `--format=${HISTORY_FORMAT}`,
      ]),
    );
    return output
      .split("\u0001")
      .filter((block) => block.length > 0)
      .map((block) => {
        const [header = "", ...files] = block.split("\u0000");
        const [sha = "", shortSha = "", authorName = "", authoredAt = "", message = "", ids = ""] =
          header.split("\u001f");
        return {
          sha,
          shortSha,
          authorName,
          authoredAt,
          message,
          artifactIds: ids
            .split(",")
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
          files: files.map((file) => file.replace(/^\n/, "")).filter((file) => file.length > 0),
        } satisfies ArtifactCommit;
      });
  });

  const uncommittedPaths = Effect.fn("ArtifactGit.uncommittedPaths")(function* (
    projectDir: string,
    paths: ReadonlyArray<string> = [],
  ) {
    if (!(yield* isRepo(projectDir))) return [];
    // Reads run beside locked mutations, so status must not take the index lock to refresh it.
    const output = text(
      yield* git(projectDir, [
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        // A site's own .gitignore must not hide files; with all untracked files, git names each one.
        "--ignored",
        "--no-renames",
        "--",
        ...paths,
      ]),
    );
    return output
      .split("\u0000")
      .filter((record) => record.length > 3)
      .map((record) => record.slice(3));
  });

  const resolveRevision = Effect.fn("ArtifactGit.resolveRevision")(function* (
    projectDir: string,
    rev: string,
  ) {
    if (!REVISION_PATTERN.test(rev)) {
      return yield* invalidInput(`"${rev}" is not a commit id.`);
    }
    if (!(yield* hasCommits(projectDir))) {
      return yield* new ArtifactError({ code: "not_found", message: `No revision ${rev}.` });
    }
    const result = yield* run(projectDir, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
    const sha = text(result.stdout).trim();
    if (result.exitCode !== 0 || sha.length === 0) {
      return yield* new ArtifactError({ code: "not_found", message: `No revision ${rev}.` });
    }
    return sha;
  });

  /** The blob id of the regular file at `repoRelativePath` in commit `sha`; symlinks fail. */
  const fileBlobAt = Effect.fn("ArtifactGit.fileBlobAt")(function* (
    projectDir: string,
    repoRelativePath: string,
    sha: string,
    rev: string,
  ) {
    const output = text(yield* git(projectDir, ["ls-tree", "-z", sha, "--", repoRelativePath]));
    const record = output
      .split("\u0000")
      .find((entry) => entry.slice(entry.indexOf("\t") + 1) === repoRelativePath);
    const [mode = "", type = "", object = ""] =
      record === undefined ? [] : record.slice(0, record.indexOf("\t")).split(" ");
    if (mode === SYMLINK_MODE) {
      return yield* new ArtifactError({
        code: "invalid_path",
        message: `${repoRelativePath} was a symbolic link at ${rev}, which T3 will not read.`,
      });
    }
    if (type !== "blob" || object.length === 0) {
      return yield* new ArtifactError({
        code: "not_found",
        message: `${repoRelativePath} did not exist at ${rev}.`,
      });
    }
    return object;
  });

  const checkFileAtRevision = Effect.fn("ArtifactGit.checkFileAtRevision")(function* (
    projectDir: string,
    repoRelativePath: string,
    rev: string,
  ) {
    yield* fileBlobAt(projectDir, repoRelativePath, yield* resolveRevision(projectDir, rev), rev);
  });

  const readBlob = Effect.fn("ArtifactGit.readBlob")(function* (
    projectDir: string,
    blob: string,
    missing: string,
  ) {
    const result = yield* run(projectDir, ["cat-file", "blob", blob]);
    if (result.exitCode !== 0) {
      return yield* new ArtifactError({ code: "not_found", message: missing });
    }
    return result.stdout;
  });

  const readFileAtRevision = Effect.fn("ArtifactGit.readFileAtRevision")(function* (
    projectDir: string,
    repoRelativePath: string,
    rev: string,
  ) {
    const sha = yield* resolveRevision(projectDir, rev);
    const blob = yield* fileBlobAt(projectDir, repoRelativePath, sha, rev);
    return yield* readBlob(projectDir, blob, `${repoRelativePath} did not exist at ${rev}.`);
  });

  const folderBlobsAt = Effect.fn("ArtifactGit.folderBlobsAt")(function* (
    projectDir: string,
    dirRelativePath: string,
    sha: string,
  ) {
    const output = text(
      yield* git(projectDir, ["ls-tree", "-r", "-l", "-z", sha, "--", dirRelativePath]),
    );
    const prefix = `${dirRelativePath}/`;
    return output
      .split("\u0000")
      .filter((record) => record.length > 0)
      .flatMap((record) => {
        const tab = record.indexOf("\t");
        const [mode = "", type = "", blob = "", size = "0"] = record.slice(0, tab).split(/\s+/);
        const file = record.slice(tab + 1);
        return type === "blob" && mode !== SYMLINK_MODE && file.startsWith(prefix)
          ? [{ relativePath: file.slice(prefix.length), sizeBytes: Number(size), blob }]
          : [];
      });
  });

  const listFilesAtRevision = Effect.fn("ArtifactGit.listFilesAtRevision")(function* (
    projectDir: string,
    dirRelativePath: string,
    rev: string,
  ) {
    const sha = yield* resolveRevision(projectDir, rev);
    return (yield* folderBlobsAt(projectDir, dirRelativePath, sha)).map((file) => ({
      relativePath: file.relativePath,
      sizeBytes: file.sizeBytes,
    }));
  });

  /** Commits edits made on disk under `targetPath`, leaving any symlink out of history. */
  const snapshotUncommitted = Effect.fn("ArtifactGit.snapshotUncommitted")(function* (input: {
    readonly projectDir: string;
    readonly targetPath: string;
    readonly actor: ArtifactActor;
    readonly artifactIds?: ReadonlyArray<string>;
  }) {
    if ((yield* uncommittedPaths(input.projectDir, [input.targetPath])).length === 0) return;
    yield* git(input.projectDir, ["add", "-A", "-f", "--", input.targetPath]);
    const links = text(
      yield* git(input.projectDir, ["ls-files", "-s", "-z", "--", input.targetPath]),
    )
      .split("\u0000")
      .filter((record) => record.startsWith(`${SYMLINK_MODE} `))
      .map((record) => record.slice(record.indexOf("\t") + 1));
    if (links.length > 0) yield* git(input.projectDir, ["reset", "-q", "--", ...links]);
    yield* commitStaged({
      projectDir: input.projectDir,
      message: `Snapshot uncommitted edits to ${input.targetPath} before restore`,
      actor: input.actor,
      ...(input.artifactIds === undefined ? {} : { artifactIds: input.artifactIds }),
    });
  });

  const restoreFromRevision = Effect.fn("ArtifactGit.restoreFromRevision")(function* (input: {
    readonly projectDir: string;
    readonly sourcePath: string;
    readonly targetPath: string;
    readonly isSite: boolean;
    readonly rev: string;
    readonly actor: ArtifactActor;
    readonly artifactIds?: ReadonlyArray<string>;
  }) {
    const sha = yield* resolveRevision(input.projectDir, input.rev);
    const missing = `${input.sourcePath} did not exist at ${input.rev}.`;
    // Symlinks in history are never put back on disk.
    const blobs = input.isSite
      ? (yield* folderBlobsAt(input.projectDir, input.sourcePath, sha)).map((file) => ({
          targetPath: `${input.targetPath}/${file.relativePath}`,
          blob: file.blob,
        }))
      : [
          {
            targetPath: input.targetPath,
            blob: yield* fileBlobAt(input.projectDir, input.sourcePath, sha, input.rev),
          },
        ];
    if (blobs.length === 0) {
      return yield* new ArtifactError({ code: "not_found", message: missing });
    }
    const files = yield* Effect.forEach(blobs, (file) =>
      Effect.map(readBlob(input.projectDir, file.blob, missing), (bytes) => ({ ...file, bytes })),
    );
    const absoluteOf = (relativePath: string) =>
      path.join(input.projectDir, ...relativePath.split("/"));
    yield* snapshotUncommitted(input);
    yield* fs
      .remove(absoluteOf(input.targetPath), { recursive: true, force: true })
      .pipe(Effect.mapError(toStorageError("Could not clear the current version")));
    for (const file of files) {
      const absolute = absoluteOf(file.targetPath);
      yield* fs
        .makeDirectory(path.dirname(absolute), { recursive: true })
        .pipe(
          Effect.mapError(toStorageError(`Could not create the folder for ${file.targetPath}`)),
        );
      yield* fs
        .writeFile(absolute, file.bytes)
        .pipe(Effect.mapError(toStorageError(`Could not restore ${file.targetPath}`)));
    }
    const committed = yield* commit({
      projectDir: input.projectDir,
      paths: [input.targetPath],
      message: `Restore ${input.targetPath} from ${sha.slice(0, 7)}`,
      actor: input.actor,
      ...(input.artifactIds === undefined ? {} : { artifactIds: input.artifactIds }),
    });
    return committed ?? sha;
  });

  const hasOrigin = Effect.fn("ArtifactGit.hasOrigin")(function* (projectDir: string) {
    return (yield* run(projectDir, ["remote", "get-url", "origin"])).exitCode === 0;
  });

  const createPrivateGithubRepo = Effect.fn("ArtifactGit.createPrivateGithubRepo")(
    function* (input: {
      readonly projectDir: string;
      readonly org: string;
      readonly repoName: string;
      readonly description?: string | undefined;
    }) {
      if (!isValidGithubName(input.org)) {
        return yield* invalidInput(`"${input.org}" is not a GitHub owner name.`);
      }
      if (!isValidGithubName(input.repoName)) {
        return yield* invalidInput(`"${input.repoName}" is not a repository name.`);
      }
      if (yield* hasOrigin(input.projectDir)) {
        return yield* remoteError("This library already has a remote; disconnect it first.");
      }
      const created = yield* runner.run({
        command: "gh",
        args: [
          "repo",
          "create",
          `${input.org}/${input.repoName}`,
          "--private",
          "--source=.",
          "--remote=origin",
          "--push",
          ...(input.description === undefined || input.description.trim().length === 0
            ? []
            : ["--description", input.description.trim()]),
        ],
        cwd: input.projectDir,
        timeoutMs: NETWORK_TIMEOUT_MS,
      });
      if (created.exitCode !== 0) {
        return yield* remoteError(
          `GitHub could not create ${input.org}/${input.repoName}: ${created.stderr.trim() || `exit ${created.exitCode}`}`,
        );
      }
      const url = yield* run(input.projectDir, ["remote", "get-url", "origin"]);
      if (url.exitCode !== 0) {
        return yield* remoteError("GitHub created the repository but did not set the remote.");
      }
      return { remoteUrl: text(url.stdout).trim() };
    },
  );

  const checkBranch = (branch: string) =>
    BRANCH_PATTERN.test(branch) && !branch.includes("..") && !branch.endsWith("/")
      ? Effect.void
      : Effect.fail(invalidInput(`"${branch}" is not a branch name.`));

  const networkGit = Effect.fn("ArtifactGit.networkGit")(function* (
    projectDir: string,
    args: ReadonlyArray<string>,
    failure: string,
  ) {
    const result = yield* run(projectDir, args, NETWORK_TIMEOUT_MS).pipe(
      Effect.mapError((cause) => remoteError(`${failure}: ${describeCause(cause)}`, cause)),
    );
    if (result.exitCode !== 0) {
      return yield* remoteError(`${failure}: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
    }
    return text(result.stdout);
  });

  const connectRemote = Effect.fn("ArtifactGit.connectRemote")(function* (input: {
    readonly projectDir: string;
    readonly remoteUrl: string;
    readonly branch: string;
  }) {
    if (!checkRemoteUrl(input.remoteUrl, options.allowLocalRemotes === true)) {
      return yield* invalidInput("Use an HTTPS or SSH Git remote URL.");
    }
    yield* checkBranch(input.branch);
    const heads = yield* networkGit(
      input.projectDir,
      ["ls-remote", "--heads", "--", input.remoteUrl],
      "Could not reach the remote",
    );
    yield* git(
      input.projectDir,
      (yield* hasOrigin(input.projectDir))
        ? ["remote", "set-url", "origin", input.remoteUrl]
        : ["remote", "add", "origin", input.remoteUrl],
    );
    if (heads.trim().length > 0) {
      yield* networkGit(input.projectDir, ["fetch", "-q", "origin"], "Could not fetch the remote");
    }
  });

  const pull = Effect.fn("ArtifactGit.pull")(function* (projectDir: string, branch: string) {
    const heads = yield* networkGit(
      projectDir,
      ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
      "Could not reach the remote",
    );
    if (heads.trim().length === 0) return;
    yield* networkGit(
      projectDir,
      ["fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
      "Could not fetch the remote",
    );
    const merged = yield* run(projectDir, [
      "merge",
      "--ff-only",
      "-q",
      `refs/remotes/origin/${branch}`,
    ]);
    if (merged.exitCode !== 0) {
      return yield* remoteError(
        `The remote and this library have both changed; nothing was merged. ${merged.stderr.trim()}`.trim(),
      );
    }
  });

  const push = Effect.fn("ArtifactGit.push")(function* (projectDir: string, branch: string) {
    if (!(yield* hasCommits(projectDir))) return;
    yield* networkGit(
      projectDir,
      ["push", "-q", "origin", `HEAD:refs/heads/${branch}`],
      "The remote refused the push",
    );
  });

  const syncRemote = Effect.fn("ArtifactGit.syncRemote")(function* (input: {
    readonly projectDir: string;
    readonly branch: string;
    readonly direction: ArtifactSyncDirection;
  }) {
    yield* checkBranch(input.branch);
    if (!(yield* hasOrigin(input.projectDir))) {
      return yield* remoteError("This library has no remote to sync with.");
    }
    if (input.direction !== "push") yield* pull(input.projectDir, input.branch);
    if (input.direction !== "pull") yield* push(input.projectDir, input.branch);
  });

  const disconnectRemote = Effect.fn("ArtifactGit.disconnectRemote")(function* (input: {
    readonly projectDir: string;
  }) {
    if (!(yield* isRepo(input.projectDir)) || !(yield* hasOrigin(input.projectDir))) return;
    yield* git(input.projectDir, ["remote", "remove", "origin"]);
  });

  const withProjectLock = Effect.fn("ArtifactGit.withProjectLock")(function* <A, E, R>(
    projectDir: string,
    effect: Effect.Effect<A, E, R>,
  ) {
    const lock = yield* lockFor(projectDir);
    return yield* lock.withPermit(effect);
  });

  return ArtifactGit.of({
    withProjectLock,
    isRepo,
    ensureRepo,
    hasCommits,
    trackedFiles,
    commit,
    readHistory,
    uncommittedPaths,
    resolveRevision,
    checkFileAtRevision,
    readFileAtRevision,
    listFilesAtRevision,
    restoreFromRevision,
    createPrivateGithubRepo,
    connectRemote,
    syncRemote,
    disconnectRemote,
  });
});

export const layer = (options?: ArtifactGitOptions) => Layer.effect(ArtifactGit, make(options));
