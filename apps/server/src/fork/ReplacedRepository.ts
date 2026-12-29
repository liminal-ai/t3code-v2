/**
 * Keeps a file rewind away from a repository that took the place of the one its snapshots are from.
 * A full copy of a repository brings T3's refs along, so a snapshot's name does not say which
 * repository took it. Its commit does: a worktree keeps its snapshots in the project's repository,
 * and a repository of its own keeps them to itself.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

/** A snapshot a file rewind would restore. */
export interface RewindSnapshot {
  /** The folder it would be restored into. */
  readonly cwd: string;
  /** The project's own checkout, which the folder was made a worktree of. */
  readonly projectCheckout: string;
  readonly ref: string;
}

export class ReplacedRepositoryError extends Schema.TaggedError<ReplacedRepositoryError>()(
  "ReplacedRepositoryError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `Nothing was rewound. The saved files for ${this.cwd} may be from a repository that was there before, and restoring them could overwrite work in the one there now. Rewind the conversation without restoring files instead.`;
  }
}

/** Fails, having changed nothing, when a snapshot may be of a repository no longer in its folder. */
export const refuseReplacedRepositories = Effect.fn("fork.refuseReplacedRepositories")(function* (
  snapshots: ReadonlyArray<RewindSnapshot>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;

  const ask = (cwd: string, ...args: ReadonlyArray<string>) =>
    git.execute({
      operation: "fork.replacedRepository",
      cwd,
      args,
      // A partial clone would ask its remote for a commit it does not have.
      env: { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
      allowNonZeroExit: true,
    });

  /** The Git directory all of a repository's worktrees share, however it is spelled; null for none. */
  const repositoryAt = Effect.fnUntraced(function* (cwd: string) {
    if (!(yield* fileSystem.exists(cwd))) return null;
    const { exitCode, stdout, stderr } = yield* ask(cwd, "rev-parse", "--git-common-dir");
    if (exitCode !== 0) {
      if (stderr.includes("fatal: not a git repository")) return null;
      return yield* new ReplacedRepositoryError({ cwd });
    }
    const gitDir = path.resolve(yield* fileSystem.realPath(cwd), stdout.replace(/\r?\n$/, ""));
    const { dev, ino } = yield* fileSystem.stat(gitDir);
    return `${dev}:${Option.getOrElse(ino, () => gitDir)}`;
  });

  const mayBeOfAnother = Effect.fnUntraced(function* (snapshot: RewindSnapshot) {
    const { cwd, projectCheckout, ref } = snapshot;
    // Without its own `.git` nothing has taken the worktree's place: the rewind puts it back.
    if (!(yield* fileSystem.exists(path.join(cwd, ".git")))) return false;
    const here = yield* repositoryAt(cwd);
    const project = yield* repositoryAt(projectCheckout);
    if (here === null || project === null || here === project) return false;
    const commit = yield* ask(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    // The snapshot went with the repository that took it.
    if (commit.exitCode !== 0) return true;
    // Exit 1 alone says the project's repository never had it.
    return (yield* ask(projectCheckout, "cat-file", "-e", commit.stdout.trim())).exitCode !== 1;
  });

  for (const snapshot of snapshots) {
    if (yield* mayBeOfAnother(snapshot))
      return yield* new ReplacedRepositoryError({ cwd: snapshot.cwd });
  }
});
