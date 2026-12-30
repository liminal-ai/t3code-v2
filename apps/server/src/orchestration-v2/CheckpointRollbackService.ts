import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isIntermediateCheckpointBaseline,
  latestProviderTurnForAttempt,
  repositoryRewindCheckpoint,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ServerConfig from "../config.ts";
import { MovedThreadError, refuseRewindPastFolderChange } from "../fork/MovedThread.ts";
import {
  checkoutAround,
  refuseReplacedRepositories,
  ReplacedRepositoryError,
} from "../fork/ReplacedRepository.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointRestoreError, CheckpointServiceV2 } from "./CheckpointService.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);
const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);
const isReplacedRepositoryError = Schema.is(ReplacedRepositoryError);
const isMovedThreadError = Schema.is(MovedThreadError);

/**
 * The message clients see when a rollback fails. Only a held Git index lock,
 * a replaced repository and a moved thread get their own explanation; other
 * reasons carry internal ids or raw Git output, so they fall back to the
 * generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  if (isReplacedRepositoryError(error.cause)) return error.cause.message;
  if (isMovedThreadError(error.cause)) return error.cause.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
    ? GIT_INDEX_LOCKED_DETAIL
    : ROLLBACK_FAILED_MESSAGE;
}

/** The receipt of a rewind that committed, stored with its events. */
const rewindCommitCommandId = (requestId: CommandId) =>
  CommandId.make(`command:effect:provider-thread.rollback:${requestId}`);

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /**
     * The rewind command: names the request when repositories are reported as left unrestored, and
     * keeps a request that already committed from restoring files again.
     */
    readonly requestId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | CommandReceiptStoreV2
  | GitVcsDriver.GitVcsDriver
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | SqlClient.SqlClient
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const sql = yield* SqlClient.SqlClient;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const receipts = yield* CommandReceiptStoreV2;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

    // Merges `from` into `to` by renaming; an entry `to` already has stays as it is there.
    const moveMissingEntries = Effect.fn("orchestrationV2.checkpointRollback.moveMissingEntries")(
      function* (from: string, to: string) {
        const pending = [{ from, to }];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
          for (const { name, type } of yield* fileSystem.readDirectoryEntries(next.from)) {
            const source = path.join(next.from, name);
            const target = path.join(next.to, name);
            if (!(yield* fileSystem.exists(target))) {
              yield* fileSystem.rename(source, target);
            } else if (
              (type === "Directory" || type === "Unknown") &&
              (yield* fileSystem.lstat(source)).type === "Directory" &&
              (yield* fileSystem.lstat(target)).type === "Directory"
            ) {
              pending.push({ from: source, to: target });
            }
          }
        }
      },
    );

    const dropDiscardedSnapshots = Effect.fn(
      "orchestrationV2.checkpointRollback.dropDiscardedSnapshots",
    )(function* (input: {
      readonly thread: OrchestrationV2AppThread;
      readonly scope: OrchestrationV2CheckpointScope;
      readonly checkpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
      readonly ordinals: ReadonlyArray<number>;
    }) {
      const { thread, scope } = input;
      const own = input.checkpoints.filter((checkpoint) => checkpoint.scopeId === scope.id);
      if (own.length > 0) {
        yield* checkpoints.deleteStaleRefs({ scope, checkpoints: own }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Edit from here kept stale checkpoint refs", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
      }
      yield* checkpoints.discardRepositorySnapshots({
        rootScope: scope,
        thread,
        ordinals: input.ordinals,
      });
    });

    // What a restart can leave of a committed rewind. The next run's baseline takes the ordinal of
    // the last run discarded, so a snapshot left there would pass for it. This effect holds back
    // later turns until it settles; a run that started anyway keeps its baseline.
    const finishCommitted = Effect.fn("orchestrationV2.checkpointRollback.finishCommitted")(
      function* (input: Parameters<CheckpointRollbackServiceV2Shape["execute"]>[0]) {
        const { thread, checkpoint, scope } = yield* projections.getCheckpointRollbackContext(
          input.threadId,
          input,
        );
        if (thread.deletedAt !== null || checkpoint === undefined || scope === undefined) return;
        const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
        const recorded = yield* projections.getThreadRecords(input.threadId, [
          "runs",
          "checkpoints",
        ]);
        const later = recorded.runs.filter((run) => run.ordinal > targetOrdinal);
        if (later.some((run) => run.status !== "rolled_back" && run.startedAt !== null)) return;
        yield* dropDiscardedSnapshots({
          thread,
          scope,
          checkpoints: recorded.checkpoints.filter(
            (stale) =>
              stale.status === "stale" &&
              (stale.appRunOrdinal ?? stale.ordinalWithinScope) > targetOrdinal,
          ),
          ordinals: later.filter((run) => run.status === "rolled_back").map((run) => run.ordinal),
        });
      },
    );

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
      readonly requestId?: CommandId;
    }) {
      // A leftover folder set aside for a new checkout, kept until the session opens: the
      // provider can still change (reconcile) until then, and any failure puts the folder back.
      let setAside: { readonly worktreePath: string; readonly aside: string } | undefined;
      yield* Effect.addFinalizer(() => {
        if (setAside === undefined) return Effect.void;
        const { worktreePath, aside } = setAside;
        return fileSystem.remove(worktreePath, { recursive: true, force: true }).pipe(
          Effect.andThen(fileSystem.rename(path.join(aside, "folder"), worktreePath)),
          Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      });
      const commitId =
        input.requestId === undefined ? undefined : rewindCommitCommandId(input.requestId);
      // The effect settles after its rewind commits, so a restart between the two runs it again.
      // The files may have changed since; only a new request may restore them.
      if (commitId !== undefined && Option.isSome(yield* receipts.getByCommandId(commitId))) {
        return yield* finishCommitted(input);
      }
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      if (context.thread.deletedAt !== null) return;
      if (context.hasActiveRun === true) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback } = context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath, branch } = context.thread;
      const taskFolder = worktreePath === null ? null : yield* taskFolders.find(worktreePath);
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        (checkpoint.status !== "ready" &&
          !(checkpoint.status === "error" && !restoreFiles) &&
          !(checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder)))
      ) {
        return yield* invalidTarget();
      }
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const intermediateBaseline = isIntermediateCheckpointBaseline(checkpoint);
      const rewindHandoff = context.rewindHandoff;
      if (intermediateBaseline && (restoreFiles || rewindHandoff?.delivery?.status !== "inline")) {
        return yield* invalidTarget();
      }
      const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
      let rollbackTarget: ProviderAdapter.ProviderAdapterRollbackTarget;
      if (targetOrdinal === 0 || intermediateBaseline) {
        rollbackTarget = {
          type: "thread_start",
          checkpointId: checkpoint.id,
          appRunOrdinal: 0,
        };
      } else {
        const targetTurn =
          latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
          context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
        if (
          targetAttempt === undefined ||
          targetTurn === undefined ||
          targetTurn.providerThreadId !== providerThread.id
        ) {
          return yield* new CheckpointRollbackExecutionError({
            reason: "provider-turn-unavailable",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
          });
        }
        const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
          providerThreadId: providerThread.id,
          providerTurnId: targetTurn.id,
          attemptId: targetAttempt.id,
        });
        const message =
          attempt === undefined
            ? undefined
            : yield* projections.getRunMessage(input.threadId, attempt.runId);
        rollbackTarget = {
          type: "provider_turn",
          checkpointId: checkpoint.id,
          appRunOrdinal: targetOrdinal,
          providerTurn: targetTurn,
          ...(message === undefined ? {} : { message }),
        };
      }

      const isolated = isCheckpointRestoreIsolated(context.thread, scope, taskFolder, {
        fileSystem,
        projections,
        projects,
        path,
      });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });

      const expectedDriver = providerThread.nativeThreadRef?.driver ?? providerThread.driver;
      // Recreating a checkout renames and removes files, so a provider that cannot open
      // this thread (a retired adapter, or its instance id now another driver's) stops first.
      const ensureProviderCanOpen = sessions.checkCompatible({
        providerSessionId: providerThread.providerSessionId,
        instanceId: context.thread.modelSelection.instanceId,
        expectedDriver,
      });

      const repositoriesFrom = Effect.fnUntraced(function* (folder: string | null) {
        const found = yield* checkpoints.repositoryScopesIfReadable({
          rootScope: scope,
          projectId: context.thread.projectId,
          worktreePath: folder,
        });
        // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
        if (found !== null) return found;
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      });
      // The task folder can be recorded under another name than the thread's own, through a link.
      const realPath = (folder: string) =>
        fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder)));
      /** The place of a worktree T3 made that a folder is at or below, by name. */
      const managedPlaceAround = Effect.fnUntraced(function* (folder: string) {
        let place = folder;
        while (!(yield* isManagedWorktreePath(place, { followLink: false }))) {
          const parent = path.dirname(place);
          if (parent === place) return null;
          place = parent;
        }
        return place;
      });
      // Someone can make a repository where the project has only a plain folder: that is not one.
      const ownWorktrees = new Set(
        taskFolder === null
          ? []
          : [
              ...(taskFolder.projectIsWorktree ? [taskFolder.projectPath] : []),
              ...taskFolder.repositories.map((repository) => repository.worktreePath),
            ],
      );
      /** The checkout the thread's own folder is in, and the project's checkout it stands for. */
      const readThreadCheckout = Effect.fnUntraced(function* (mayPutBack: boolean) {
        const named = path.resolve(scope.cwd);
        const cwd = yield* realPath(named);
        const managedPlace =
          taskFolder === null && worktreePath !== null ? yield* managedPlaceAround(named) : null;
        const slots = yield* Effect.forEach(
          taskFolder === null
            ? managedPlace === named
              ? [cwd]
              : []
            : [taskFolder.projectPath, ...taskFolder.repositories.map((one) => one.worktreePath)],
          realPath,
        );
        // T3 can put a slot's checkout back, and until then Git answers for a repository around it.
        // Behind a link it does not, and the restore would work in that repository.
        const awaitsCheckout =
          mayPutBack && slots.includes(cwd) && !(yield* fileSystem.exists(path.join(cwd, ".git")));
        if (awaitsCheckout) return null;
        const checkout = yield* checkoutAround(cwd);
        if (checkout === null) return null;
        // A link above the folder can make its real path deeper or shallower than its name, so only
        // Git says whether a worktree's place holds this checkout, or the folder is in one inside it.
        const holdsCheckout = (place: string) =>
          place === named
            ? Effect.succeed(true)
            : Effect.map(checkoutAround(place), (found) => found === checkout);
        if (taskFolder === null) {
          const project = yield* projects.get(context.thread.projectId, { includeDeleted: true });
          if (Option.isNone(project)) return null;
          const inSlot = managedPlace !== null && (yield* holdsCheckout(managedPlace));
          return {
            cwd: checkout,
            projectCheckout: project.value.workspaceRoot,
            isWorktreeSlot: inSlot,
            isOwnWorktree: inSlot,
          };
        }
        // By the names in the layout: a link can take a slot's place, and lead out of the folder.
        const realRoot = yield* realPath(taskFolder.root);
        const root = [path.resolve(taskFolder.root), realRoot].find((one) =>
          isWithinRoot(path, named, one),
        );
        const folder =
          root === undefined ? path.relative(realRoot, cwd) : path.relative(root, named);
        // The thread can work in one of the folder's repositories, or in a submodule of one.
        const repositories =
          checkout === (yield* realPath(taskFolder.projectPath))
            ? []
            : yield* repositoriesFrom(taskFolder.projectPath);
        const submodules = yield* Effect.forEach(
          repositories.filter((repository) => repository.isSubmodule),
          (repository) => realPath(repository.scope.cwd),
        );
        const slot = yield* Effect.findFirst(
          [
            { place: taskFolder.projectPath, projectCheckout: taskFolder.projectRoot },
            ...repositories.flatMap((repository) =>
              repository.isSubmodule || repository.scope.repositoryPath == null
                ? []
                : [
                    {
                      place: repository.scope.cwd,
                      projectCheckout: repository.scope.repositoryPath,
                    },
                  ],
            ),
          ].filter(({ place }) => isWithinRoot(path, path.join(taskFolder.root, folder), place)),
          ({ place }) => holdsCheckout(place),
        );
        // Else it is a checkout inside a worktree, below any link that took the worktree's place.
        const inside = path.join(folder, path.relative(cwd, checkout));
        return {
          cwd: checkout,
          projectCheckout: Option.isSome(slot)
            ? slot.value.projectCheckout
            : isWithinRoot(path, path.join(taskFolder.root, inside), taskFolder.root)
              ? path.join(taskFolder.anchor, inside)
              : taskFolder.projectRoot,
          isWorktreeSlot: !submodules.includes(checkout),
          isOwnWorktree: Option.isSome(slot) && ownWorktrees.has(slot.value.place),
        };
      });
      // Only folders the rewind would restore. A submodule's Git directory is never the project's.
      const refuseReplaced = Effect.fnUntraced(function* (
        repositoryTargets: ReadonlyArray<{
          readonly scope: OrchestrationV2CheckpointScope;
          readonly isSubmodule: boolean;
          readonly checkpoint: Pick<OrchestrationV2Checkpoint, "ref">;
        }>,
        mayPutBack: boolean,
      ) {
        const own = checkpoint.status === "ready" ? yield* readThreadCheckout(mayPutBack) : null;
        yield* refuseReplacedRepositories([
          ...(own === null ? [] : [{ ...own, ref: checkpoint.ref }]),
          ...repositoryTargets.map((target) => ({
            cwd: target.scope.cwd,
            projectCheckout: target.scope.repositoryPath ?? target.scope.cwd,
            ref: target.checkpoint.ref,
            isWorktreeSlot: !target.isSubmodule,
            // T3 lets go of one deleted from the project when it puts worktrees back.
            isOwnWorktree: !mayPutBack && ownWorktrees.has(target.scope.cwd),
          })),
        ]);
      });
      const readRepositories = Effect.fnUntraced(function* (mayPutBack: boolean) {
        const found =
          restoreFiles && taskFolder !== null ? yield* repositoriesFrom(worktreePath) : [];
        const recorded =
          found.length === 0
            ? []
            : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
        const repositoryTargets = found.flatMap((repository) => {
          const target = repositoryRewindCheckpoint(
            recorded.filter((candidate) => candidate.scopeId === repository.scope.id),
            targetOrdinal,
          );
          return target === null ? [] : [{ ...repository, checkpoint: target }];
        });
        if (restoreFiles) {
          yield* refuseRewindPastFolderChange({
            threadId: input.threadId,
            ordinals: [
              targetOrdinal,
              ...repositoryTargets.map((target) => target.checkpoint.ordinalWithinScope),
            ],
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          yield* refuseReplaced(repositoryTargets, mayPutBack).pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, git),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
        }
        return {
          repositories: found.map((repository) => repository.scope),
          recorded,
          repositoryTargets,
        };
      });

      // Before anything changes, and again below: putting worktrees back can turn up more folders.
      if (restoreFiles) yield* readRepositories(true);

      if (taskFolder !== null && branch != null) {
        yield* ensureProviderCanOpen;
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        yield* taskFolders.restore({
          taskFolder,
          branch,
          projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
          recreate: (checkout) =>
            gitWorkflow
              .pruneWorktrees({
                cwd: checkout.repositoryPath,
                path: checkout.worktreePath,
                branch,
              })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: checkout.repositoryPath, refName: branch, path: checkout.worktreePath },
                    // The restore that follows needs index.lock.
                    { refreshIndexBeforeReturning: true },
                  ),
                ),
              ),
        });
      } else if (worktreePath != null && branch != null) {
        // Recreated only where the server would have made it, as turn start does.
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* fileSystem.exists(path.join(worktreePath, ".git")));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          yield* ensureProviderCanOpen;
          const project = yield* projects.get(context.thread.projectId);
          if (Option.isSome(project)) {
            const recreate = gitWorkflow
              .pruneWorktrees({ cwd: project.value.workspaceRoot, path: worktreePath, branch })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: project.value.workspaceRoot, refName: branch, path: worktreePath },
                    { refreshIndexBeforeReturning: true },
                  ),
                ),
              );
            if (leftover) {
              if (!(yield* isolated)) return yield* sharedWorkspace();
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".t3-replaced-",
                  });
                  yield* fileSystem.rename(worktreePath, path.join(aside, "folder"));
                  setAside = { worktreePath, aside };
                }),
              );
              yield* recreate;
            } else {
              yield* recreate;
            }
          }
        }
      }

      if (restoreFiles && !(yield* isolated)) return yield* sharedWorkspace();

      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      const { repositories, recorded, repositoryTargets } = yield* readRepositories(false);
      // Changed by a discarded run, with no snapshot of how it was before: left as it is.
      const unrestorable = repositories.filter(
        (repository) =>
          !repositoryTargets.some((target) => target.scope.id === repository.id) &&
          recorded.some(
            (candidate) =>
              candidate.scopeId === repository.id &&
              candidate.ordinalWithinScope > targetOrdinal &&
              candidate.status !== "stale" &&
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles && restoreTargets.length === 0) return yield* invalidTarget();

      const modelSelection = context.thread.modelSelection;
      const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
        thread: context.thread,
        modelSelection,
      });
      const existingSession = context.providerSession;
      const session = yield* sessions.open({
        threadId: input.threadId,
        providerSessionId: providerThread.providerSessionId,
        modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        expectedDriver,
        ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      });
      if (setAside !== undefined) {
        const { aside } = setAside;
        const recreated = setAside.worktreePath;
        setAside = undefined;
        // The restore below resets tracked and untracked files, so ignored ones such as
        // .env.local survive as in any file rewind; a failed move keeps the set-aside copy.
        yield* moveMissingEntries(path.join(aside, "folder"), recreated).pipe(
          Effect.andThen(fileSystem.remove(aside, { recursive: true, force: true })),
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      }

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const providerThreadTurns = context.providerTurns.filter(
        (turn) =>
          turn.providerThreadId === providerThread.id &&
          (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
      );

      // A first prompt stopped before the provider started left no native conversation to rewind.
      const providerNeverStarted =
        providerThread.nativeThreadRef?.nativeId == null && providerThreadTurns.length === 0;
      const snapshot =
        runsToRollback.length === 0 || providerNeverStarted
          ? { providerThread }
          : yield* session.rollbackThread({
              providerThread,
              target: rollbackTarget,
              providerThreadTurns,
              runtimePolicy: resolvedRuntimePolicy,
            });
      if (restoreFiles) {
        yield* checkpoints.restore({
          targets: restoreTargets,
          scopes: [scope, ...repositories],
          ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        });
      }
      // Lock against full-row thread writes that could restore the old native session after rollback.
      const committed = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          // A concurrent checkpoint.capture can commit between the initial load and this lock.
          const freshContext = yield* projections.getCheckpointRollbackContext(
            input.threadId,
            input,
          );
          if (freshContext.thread.deletedAt !== null) return null;
          if (
            freshContext.providerThread === undefined ||
            freshContext.providerThread.id !== freshContext.thread.activeProviderThreadId ||
            freshContext.providerThread.providerInstanceId !==
              freshContext.thread.modelSelection.instanceId
          ) {
            return yield* new CheckpointRollbackExecutionError({
              reason: "active-provider-changed",
              threadId: input.threadId,
              providerThreadId: input.providerThreadId,
              checkpointId: input.checkpointId,
            });
          }
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          // First, so a client that sees the runs rolled back already knows what was left.
          if (input.requestId !== undefined && unrestorable.length > 0) {
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: freshContext.thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...freshContext.thread,
                  rollbackUnrestored: {
                    requestId: input.requestId,
                    repositories: unrestorable.map(
                      (repository) => repository.label ?? path.basename(repository.cwd),
                    ),
                  },
                  updatedAt: now,
                },
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...snapshot.providerThread,
                // A rewind can replace the native session. Queued and starting runs still point at this row.
                id: providerThread.id,
                createdAt: providerThread.createdAt,
                // Usage measured before the rewind counts discarded turns; the kept turns' reports remain.
                contextUsage: null,
                ...(intermediateBaseline
                  ? { firstRunOrdinal: providerThread.firstRunOrdinal }
                  : {}),
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          const freshRewindHandoff = freshContext.rewindHandoff;
          const handoffsToClear = [
            ...(freshRewindHandoff === undefined ? [] : [freshRewindHandoff]),
            ...(freshContext.discardedInlineHandoffs ?? []).filter(
              (candidate) => candidate.id !== freshRewindHandoff?.id,
            ),
          ];
          for (const discarded of handoffsToClear) {
            // Inline history was part of the discarded prompt, even if the native session kept its id.
            const { delivery: _discarded, ...handoff } = discarded;
            events.push(
              yield* makeEvent({
                type: "context-handoff.updated",
                threadId: input.threadId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  toProviderThreadId: providerThread.id,
                  updatedAt: now,
                },
              }),
            );
          }
          for (const staleCheckpoint of freshContext.staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
          for (const plan of freshContext.discardedPlans ?? []) {
            events.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId === null ? {} : { runId: plan.runId }),
                nodeId: plan.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...plan, status: "superseded" },
              }),
            );
          }
          const rootNodesById = new Map(freshContext.rootNodes.map((node) => [node.id, node]));
          for (const run of freshContext.runsToRollback) {
            const rootNode =
              run.rootNodeId === null ? undefined : rootNodesById.get(run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          if (commitId === undefined) {
            yield* eventSink.write({ events });
          } else {
            yield* eventSink.commitCommand({
              commandId: commitId,
              threadId: input.threadId,
              commandType: "checkpoint.rollback.commit",
              acceptedAt: now,
              events,
              effects: [],
            });
          }
          return freshContext;
        }),
      );
      if (committed === null) return;

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them.
      yield* dropDiscardedSnapshots({
        thread: committed.thread,
        scope,
        checkpoints: committed.staleCheckpoints.filter((stale) => stale.status !== "missing"),
        ordinals: committed.runsToRollback.map((run) => run.ordinal),
      });
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.worktreePath === null) return yield* execute(input);
          const worktreePath = path.resolve(thread.worktreePath);
          const rollback = withWorkspaceLease(worktreePath, execute(input));
          // Shared-workspace restores are rejected and conversation-only rewinds
          // touch no files; reserving for them would stall turn starts on the
          // slow provider rollback for nothing.
          yield* input.restoreFiles === false
            ? rollback
            : withCheckpointRestoreReservation(fileSystem, path, worktreePath, rollback);
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
