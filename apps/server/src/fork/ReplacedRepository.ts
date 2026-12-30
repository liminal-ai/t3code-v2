/**
 * Stops a file rewind that could put one repository's snapshot over another's files. A copy or a
 * clone can take a worktree's place, and nothing in a snapshot says for sure which of them it is of.
 */
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** A checkout a file rewind would restore, in whole or in part. */
export interface RewindFolder {
  readonly cwd: string;
  readonly projectCheckout: string;
  /** The snapshot it would be restored from. */
  readonly ref: string;
  /**
   * T3 makes worktrees of the project's checkout here, so any other repository is refused. Else, as
   * for a submodule or a folder someone chose, one can be there by right.
   */
  readonly isWorktreeSlot: boolean;
  /**
   * T3 itself put a worktree here, so a repository of its own has taken that worktree's place even
   * when the project's repository is gone and there is nothing to compare it with.
   */
  readonly isOwnWorktree: boolean;
}

export class ReplacedRepositoryError extends Schema.TaggedError<ReplacedRepositoryError>()(
  "ReplacedRepositoryError",
  { cwd: Schema.String, projectCheckout: Schema.String, projectIsMissing: Schema.Boolean },
) {
  override get message(): string {
    // A task folder on its branch cannot rewind the conversation alone in this state either.
    if (this.projectIsMissing)
      return `Nothing was rewound. ${this.cwd} holds a separate Git repository, and the project's own repository at ${this.projectCheckout} cannot be found, so the saved files may be from another one. Restoring them could overwrite work there. Keep a copy of the files there, and reconnect the original project and its worktree before you try again.`;
    return `Nothing was rewound. ${this.cwd} holds a separate Git repository, not a worktree of ${this.projectCheckout}, and the saved files may be from another one. Restoring them could overwrite work there. Rewind the conversation without restoring files instead.`;
  }
}

const operation = "fork.replacedRepository";

const ask = Effect.fnUntraced(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  return yield* git.execute({
    operation,
    cwd,
    args,
    // A partial clone would ask its remote for a commit it does not have.
    env: { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
    allowNonZeroExit: true,
  });
});

/** A path of the repository Git works in from `cwd`; null when there is none. */
const repositoryPath = Effect.fnUntraced(function* (
  cwd: string,
  which: "--git-common-dir" | "--git-dir" | "--show-toplevel",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fileSystem.exists(cwd))) return null;
  const { exitCode, stdout, stderr } = yield* ask(cwd, "rev-parse", which);
  if (exitCode === 0)
    return path.resolve(yield* fileSystem.realPath(cwd), stdout.replace(/\r?\n$/, ""));
  if (stderr.includes("fatal: not a git repository")) return null;
  // Any other answer is not "none".
  return yield* new VcsProcessExitError({
    operation,
    command: "git rev-parse",
    cwd,
    exitCode,
    detail: stderr.trim() || "git rev-parse failed",
  });
});

/** The checkout Git works in from `cwd`, which can be a folder above it; null when there is none. */
export const checkoutAround = (cwd: string) => repositoryPath(cwd, "--show-toplevel");

/** Fails when a folder is in another repository than its project's and may not be the snapshot's. */
export const refuseReplacedRepositories = Effect.fn("fork.refuseReplacedRepositories")(function* (
  folders: ReadonlyArray<RewindFolder>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  /** One Git directory gives one answer, however it is spelled. */
  const gitDirAt = Effect.fnUntraced(function* (
    cwd: string,
    which: "--git-common-dir" | "--git-dir",
  ) {
    const gitDir = yield* repositoryPath(cwd, which);
    if (gitDir === null) return null;
    const { dev, ino } = yield* fileSystem.stat(gitDir);
    return `${dev}:${Option.getOrElse(ino, () => gitDir)}`;
  });

  /** The snapshot is not in the folder's repository, or the project's repository has it too. */
  const isElsewhere = Effect.fnUntraced(function* ({ cwd, projectCheckout, ref }: RewindFolder) {
    const commit = yield* ask(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    if (commit.exitCode !== 0) return true;
    // Exit 1 alone says the project's repository never had it.
    return (yield* ask(projectCheckout, "cat-file", "-e", commit.stdout.trim())).exitCode !== 1;
  });

  for (const folder of folders) {
    const { cwd, projectCheckout } = folder;
    // Without its own `.git` nothing has taken the worktree's place: the rewind puts it back.
    if (!(yield* fileSystem.exists(path.join(cwd, ".git")))) continue;
    // All of a repository's worktrees share its common Git directory.
    const here = yield* gitDirAt(cwd, "--git-common-dir");
    const project = yield* gitDirAt(projectCheckout, "--git-common-dir");
    if (here === null || here === project) continue;
    if (project === null) {
      // A linked worktree still has its repository, as when the project was moved and repaired.
      if (!folder.isOwnWorktree || (yield* gitDirAt(cwd, "--git-dir")) !== here) continue;
      return yield* new ReplacedRepositoryError({ cwd, projectCheckout, projectIsMissing: true });
    }
    if (folder.isWorktreeSlot || (yield* isElsewhere(folder)))
      return yield* new ReplacedRepositoryError({ cwd, projectCheckout, projectIsMissing: false });
  }
});
