import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  layerTaskFoldersTestProjects,
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makeProviderThread, makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import { makeRollbackAdapter, makeRootTurnNode } from "../../testkit/CheckpointFixtures.ts";

const threadId = ThreadId.make("thread:task-folder-rewind");
const providerThreadId = ProviderThreadId.make("provider-thread:task-folder-rewind");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test" };
const branch = "feature/rewind";

interface Options {
  /** The project folder is a repository, so the task folder checks it out; otherwise it is linked. */
  readonly projectIsRepository: boolean;
  /**
   * The thread works outside the task folder: in the one worktree T3 made it, or in a folder
   * someone chose for it, which starts out as a worktree too.
   */
  readonly singleWorktree?: "made by T3" | "chosen";
  /** Change directory took the thread here, inside the project folder: such as `api`, or `.`. */
  readonly threadFolder?: string;
  /** The thread was launched in `threadFolder` instead, so it has the branch checked out there. */
  readonly launchedThere?: boolean;
  /** T3 knows the folder it keeps worktrees in by a symbolic link's name. */
  readonly linkedWorktrees?: boolean;
  /** Lays the task folder out without `api`, as when someone chose its repositories. */
  readonly withoutApi?: boolean;
}

/** What the test supplies before the layer is built; the last commit's events land in `committed`. */
interface State extends TaskFoldersTestState {
  readonly committed: Array<OrchestrationV2DomainEvent>;
  /** The server dies as soon as a command's events are committed. */
  diesAfterCommit?: boolean;
  /** Checkpoints come from a second process, which knows nothing of what the first one saw. */
  restarted?: boolean;
  /** What a rewind asked of the provider, in order. */
  readonly provider: Array<"session" | "conversation">;
}

const layerFor = (state: State, linkedWorktrees = false) => {
  const layerNode = NodeServices.layer;
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const base = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rewind-worktrees-" }),
      );
      const real = path.join(base, "real");
      yield* fileSystem.makeDirectory(real);
      const link = path.join(base, "link");
      yield* fileSystem.symlink(real, link);
      return { ...config, worktreesDir: linkedWorktrees ? link : real };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rewind-" })),
    Layer.provide(layerNode),
  );
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerNode),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(Layer.provide(layerGit));
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerProjects = layerTaskFoldersTestProjects(state).pipe(Layer.provide(layerDatabase));
  const adapter = makeRollbackAdapter({
    instanceId: providerInstanceId,
    driver,
    onRollbackThread: () => Effect.sync(() => state.provider.push("conversation")),
  });
  const layerRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-rollback-task-folder" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        ...adapter,
        openSession: (input) =>
          Effect.sync(() => state.provider.push("session")).pipe(
            Effect.andThen(adapter.openSession(input)),
          ),
      },
    ]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [providerInstanceId]: { driver, enabled: true },
        },
      },
    },
  ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerNode));
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerVcs),
    Layer.provide(layerNode),
  );
  // Two processes over the same folders and records.
  const layerProcess = Layer.fresh(
    CheckpointService.layer.pipe(Layer.provide(layerCheckpointStore)),
  );
  const layerCheckpoints = Layer.effect(
    CheckpointService.CheckpointServiceV2,
    Effect.gen(function* () {
      const first = Context.get(
        yield* Layer.build(layerProcess),
        CheckpointService.CheckpointServiceV2,
      );
      const second = Context.get(
        yield* Layer.build(layerProcess),
        CheckpointService.CheckpointServiceV2,
      );
      return new Proxy(first, {
        get: (_, name: keyof typeof first) => (state.restarted === true ? second : first)[name],
      });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        layerNode,
        WorkspaceFolders.layer.pipe(
          Layer.provide(Layer.mergeAll(layerProjects, layerTaskFolders, layerGit)),
        ),
      ),
    ),
  );
  const { committed } = state;
  const layerEventSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const realSink = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...realSink,
        commitCommand: (input) =>
          realSink.commitCommand(input).pipe(
            Effect.tap(() =>
              Effect.suspend(() => {
                committed.splice(0, committed.length, ...input.events);
                return state.diesAfterCommit === true ? Effect.interrupt : Effect.void;
              }),
            ),
          ),
        write: (input) =>
          realSink.write(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed.splice(0, committed.length, ...input.events);
              }),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(layerRuntime));
  const layerWorkflow = Layer.effect(
    GitWorkflow.GitWorkflowService,
    Effect.map(GitWorkflow.GitWorkflowService, (workflow) =>
      GitWorkflow.GitWorkflowService.of({
        ...workflow,
        createWorktree: (input, options) =>
          (state.onCreateWorktree?.(input.cwd) ?? Effect.void).pipe(
            Effect.andThen(workflow.createWorktree(input, options)),
          ),
      }),
    ),
  ).pipe(
    Layer.provide(GitWorkflow.layerGitOnly),
    Layer.provide(layerVcs),
    Layer.provide(layerGit),
    Layer.provide(layerNode),
  );
  return Layer.mergeAll(
    layerGit,
    layerTaskFolders,
    layerRuntime,
    layerCheckpoints,
    IdAllocator.layer,
    Layer.fresh(CheckpointCaptureService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRuntime,
          layerCheckpoints,
          layerEventSink,
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
    Layer.fresh(CheckpointRollbackService.layer).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRuntime,
          layerCheckpoints,
          layerEventSink,
          layerGit,
          layerWorkflow,
          layerDatabase,
          IdAllocator.layer,
          layerProjects,
          layerTaskFolders,
          layerConfig,
          layerNode,
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
};

/**
 * A worktree thread of a project tracking the `api` and `web` repositories, on real Git. `api`
 * sits inside the project folder and `web` beside it.
 */
const taskFolderThread = Effect.fn(function* (state: State, options: Options) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
  const rollbacks = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { committed } = state;
  const now = yield* DateTime.now;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rewind-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git.execute({ operation: "rewind-test", cwd, args }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );
  const write = (file: string, contents: string) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, contents)), Effect.orDie);
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => null));
  const repository = Effect.fnUntraced(function* (folder: string) {
    yield* write(path.join(folder, "README.md"), "start\n");
    yield* run(folder, "init", "-b", "main");
    yield* run(folder, "config", "user.email", "rewind@example.test");
    yield* run(folder, "config", "user.name", "Rewind");
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
  });
  const shop = path.join(tmp, "shop");
  yield* write(path.join(shop, "AGENTS.md"), "rules\n");
  if (options.projectIsRepository) yield* repository(shop);
  yield* repository(path.join(shop, "api"));
  yield* repository(path.join(tmp, "web"));
  state.workspaceRoot = shop;
  state.trackedFolders = [
    { path: path.join(shop, "api"), name: "api", discovered: true },
    { path: path.join(tmp, "web"), name: "web" },
  ];
  const plan = yield* taskFolders.plan({
    projectId,
    ...(options.withoutApi === true ? { repositories: [{ path: path.join(tmp, "web") }] } : {}),
  });
  // On the live clock a new worktree swaps in a refreshed index a second later, briefly holding
  // index.lock; a rewind landing then fails. The test clock keeps that refresh in the foreground.
  const { taskFolder } = yield* taskFolders
    .create({
      plan: plan!,
      branch,
      projectStart: { refName: "main", baseRefName: "main" },
      startFromOrigin: false,
      projectCommands: "permitted",
    })
    .pipe(Effect.provide(TestClock.layer()));
  const { worktreesDir } = yield* ServerConfig.ServerConfig;
  const projectPath =
    options.singleWorktree === undefined
      ? taskFolder.projectPath
      : options.singleWorktree === "chosen"
        ? path.join(tmp, "chosen")
        : path.join(worktreesDir, "shop", "feature-single");
  const worktreeBranch = options.singleWorktree === undefined ? branch : "feature/single";
  if (options.singleWorktree !== undefined)
    yield* run(shop, "worktree", "add", "-b", worktreeBranch, projectPath);
  // Change directory keeps the folder's real path and no branch, so no start puts worktrees back.
  const worktreePath =
    options.threadFolder === undefined
      ? projectPath
      : path.join(yield* fileSystem.realPath(projectPath), options.threadFolder);
  const folders = {
    shop: projectPath,
    api: path.join(projectPath, "api"),
    web: path.join(taskFolder.root, "web"),
  };

  const rootScope = yield* checkpoints.prepareRootRunScope({
    threadId,
    runId: RunId.make("run:rewind:1"),
    rootNodeId: NodeId.make("node:rewind:1"),
    providerThreadId,
    cwd: worktreePath,
    createdAt: now,
  });
  let sequence = 0;
  type EventInput<Event = OrchestrationV2DomainEvent> = Event extends OrchestrationV2DomainEvent
    ? Omit<Event, "id" | "occurredAt" | "threadId">
    : never;
  const apply = (event: EventInput) =>
    store
      .apply({
        ...event,
        id: EventId.make(`event:rewind:${sequence++}`),
        threadId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent)
      .pipe(Effect.orDie);
  yield* apply({
    type: "thread.created",
    payload: makeThread(threadId, now, {
      projectId,
      title: "Rewind",
      providerInstanceId,
      modelSelection,
      branch:
        options.threadFolder === undefined || options.launchedThere === true
          ? worktreeBranch
          : null,
      worktreePath,
      activeProviderThreadId: providerThreadId,
    }),
  });
  yield* apply({
    type: "provider-thread.updated",
    payload: makeProviderThread(threadId, providerThreadId, now, {
      driver,
      providerInstanceId,
      providerSessionId: ProviderSessionId.make("provider-session:rewind"),
    }),
  });
  yield* apply({ type: "checkpoint-scope.created", payload: rootScope });

  /** One turn: baseline, the turn's edits, then the capture. Returns the files each folder recorded. */
  const turn = Effect.fnUntraced(function* (ordinal: number, edits: Effect.Effect<void>) {
    const key = String(ordinal);
    const runId = RunId.make(`run:rewind:${key}`);
    const nodeId = NodeId.make(`node:rewind:${key}`);
    const attemptId = RunAttemptId.make(`attempt:rewind:${key}`);
    const turnId = ProviderTurnId.make(`turn:rewind:${key}`);
    yield* apply({
      type: "run.created",
      payload: makeRun(threadId, runId, now, {
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`message:rewind:${key}`),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "waiting",
      }),
    });
    yield* apply({
      type: "node.updated",
      payload: {
        ...makeRootTurnNode(threadId, runId, nodeId, rootScope.id, providerThreadId, now, {
          status: "waiting",
        }),
        providerTurnId: turnId,
      },
    });
    yield* apply({
      type: "run-attempt.created",
      runId,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId: turnId,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* apply({
      type: "provider-turn.updated",
      payload: {
        id: turnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: `native-turn:${key}`, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    // A turn start lets go of a found repository when something else took its worktree's place.
    if (options.singleWorktree === undefined && options.threadFolder === undefined) {
      yield* taskFolders.find(taskFolder.root).pipe(
        Effect.flatMap((current) =>
          taskFolders.restore({
            taskFolder: current!,
            branch,
            projectCommands: "permitted",
            recreate: ({ worktreePath }) => Effect.die(new Error(`${worktreePath} is missing`)),
          }),
        ),
        Effect.orDie,
      );
    }
    yield* (
      checkpoints
        .captureBaseline({
          scope: rootScope,
          ordinalWithinScope: ordinal - 1,
          thread: { projectId, worktreePath },
        })
        // As a run does, which starts without the baseline it could not take.
        .pipe(Effect.catch((cause) => Effect.logWarning("baseline capture failed", { cause })))
    );
    yield* edits;
    yield* capture.execute({ threadId, runId, scopeId: rootScope.id }).pipe(Effect.orDie);
    const scopes = yield* recordedScopes;
    return Object.fromEntries(
      committed.flatMap((event) =>
        event.type === "checkpoint.captured" && event.payload.runId !== null
          ? [
              [
                scopes.get(event.payload.scopeId) ?? "shop",
                event.payload.files.map((file) => file.path),
              ],
            ]
          : [],
      ),
    );
  });
  const records = store
    .getThreadRecords(threadId, ["runs", "checkpoints", "checkpointScopes"])
    .pipe(Effect.orDie);
  const recordedScopes = records.pipe(
    Effect.map(
      ({ checkpointScopes }) =>
        new Map(
          checkpointScopes.flatMap((scope) =>
            scope.label === undefined ? [] : [[scope.id, scope.label] as const],
          ),
        ),
    ),
  );
  /** Rewinds to the end of run `ordinal`, restoring files unless told not to. */
  const rewind = Effect.fnUntraced(function* (
    ordinal: number,
    requestId?: CommandId,
    restoreFiles = true,
  ) {
    const checkpointId = yield* ids.allocate
      .checkpoint({ checkpointScopeId: rootScope.id, name: String(ordinal) })
      .pipe(Effect.orDie);
    yield* rollbacks.execute({
      threadId,
      providerThreadId,
      checkpointId,
      scopeId: rootScope.id,
      restoreFiles,
      ...(requestId === undefined ? {} : { requestId }),
    });
  });
  /** The server dies between a rewind's commit and its cleanup, then runs its effect again. */
  const rewindAcrossRestart = Effect.fnUntraced(function* (
    ordinal: number,
    requestId: CommandId,
    beforeReplay: Effect.Effect<
      unknown,
      never,
      ChildProcessSpawner.ChildProcessSpawner
    > = Effect.void,
  ) {
    state.diesAfterCommit = true;
    const died = yield* Effect.exit(rewind(ordinal, requestId));
    state.diesAfterCommit = false;
    assert.isTrue(Exit.hasInterrupts(died));
    yield* beforeReplay;
    yield* rewind(ordinal, requestId);
  });
  /** Run statuses by ordinal, and each folder's checkpoint statuses by ordinal. */
  const recorded = Effect.gen(function* () {
    const { runs, checkpoints: all } = yield* records;
    const scopes = yield* recordedScopes;
    const statuses: Record<string, Record<number, string>> = {};
    for (const checkpoint of all) {
      (statuses[scopes.get(checkpoint.scopeId) ?? "shop"] ??= {})[checkpoint.ordinalWithinScope] =
        checkpoint.status;
    }
    return {
      runs: runs.toSorted((left, right) => left.ordinal - right.ordinal).map((run) => run.status),
      checkpoints: statuses,
    };
  });
  return {
    path,
    fileSystem,
    run,
    write,
    read,
    folders,
    taskFolder,
    turn,
    rewind,
    rewindAcrossRestart,
    recorded,
    records,
    apply,
    state,
  };
});

/** Leaves what a Git killed while it deletes refs leaves: the refs, and a lock on each. */
const killGitWhileItDeletes = Effect.fnUntraced(
  function* (cwd: string, ref: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const git = yield* spawner.spawn(
      ChildProcess.make("git", ["update-ref", "--stdin"], {
        cwd,
        extendEnv: true,
        stdin: Stream.concat(
          Stream.make(new TextEncoder().encode(`start\ndelete ${ref}\nprepare\n`)),
          Stream.never,
        ),
      }),
    );
    yield* git.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.takeUntil((line) => line === "prepare: ok"),
      Stream.runDrain,
    );
    yield* git.kill({ killSignal: "SIGKILL" });
  },
  Effect.scoped,
  Effect.orDie,
);

const withThread = <A, E>(
  options: Options,
  test: (
    thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) => {
  const state: State = {
    workspaceRoot: "/unset",
    trackedFolders: [],
    thread: null,
    committed: [],
    provider: [],
  };
  return taskFolderThread(state, options).pipe(
    Effect.flatMap(test),
    Effect.provide(layerFor(state, options.linkedWorktrees)),
    Effect.scoped,
  );
};

it.live("rewinds the project folder and every repository a discarded turn changed", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const file = (folder: keyof typeof folders, name = "a.txt") =>
        path.join(folders[folder], name);
      yield* thread.turn(
        1,
        Effect.all([write(file("shop"), "1"), write(file("api"), "1"), write(file("web"), "1")]),
      );
      yield* thread.turn(2, Effect.all([write(file("shop"), "2"), write(file("api"), "2")]));
      yield* thread.turn(
        3,
        Effect.all([
          write(file("shop", "new.txt"), "3"),
          write(file("api", "new.txt"), "3"),
          write(file("web"), "3"),
        ]),
      );

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(file("shop")),
          read(file("shop", "new.txt")),
          read(file("api")),
          read(file("api", "new.txt")),
          read(file("web")),
        ]),
        ["1", null, "1", null, "1"],
      );
      // The project folder's restore left the worktree inside it checked out.
      assert.equal(yield* thread.run(folders.api, "rev-parse", "--abbrev-ref", "HEAD"), branch);
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "rolled_back", "rolled_back"]);
      assert.deepEqual(recorded.checkpoints, {
        shop: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
        api: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
        web: { 0: "ready", 1: "ready", 2: "stale", 3: "stale" },
      });

      // The next turn starts from what the rewind restored, in every folder.
      assert.deepEqual(yield* thread.turn(4, write(file("api"), "again")), {
        shop: [],
        api: ["a.txt"],
      });
    }),
  ),
);

it.live("rewinds a linked project folder's repositories to how each was before the turn", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      // The first turn to change web: it has no checkpoint at the turn the rewind goes back to.
      yield* thread.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      assert.deepEqual((yield* thread.recorded).checkpoints, {
        shop: { 0: "missing", 1: "missing", 2: "missing", 3: "missing" },
        api: { 0: "ready", 1: "ready", 2: "ready" },
        web: { 2: "ready", 3: "ready" },
      });

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
          read(path.join(folders.web, "README.md")),
          read(path.join(folders.shop, "AGENTS.md")),
        ]),
        ["1", null, "start\n", "rules\n"],
      );
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "rolled_back", "rolled_back"]);
      // A turn that changes only web lists web's file alone, against what the rewind left.
      assert.deepEqual(yield* thread.turn(4, write(path.join(folders.web, "b.txt"), "again")), {
        shop: [],
        web: ["b.txt"],
      });
    }),
  ),
);

it.live("names the repositories a rewind could not restore when a baseline is lost", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      // web's only record of how it was before turn 3 is lost.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const web = checkpointScopes.find((scope) => scope.label === "web")!;
      const baseline = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId === null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: baseline.nodeId,
        payload: { ...baseline, status: "missing" },
      });
      const ran = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId !== null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: ran.nodeId,
        payload: { ...ran, status: "ready" },
      });
      const requestId = CommandId.make("command:rewind:unrestored");

      yield* thread.rewind(1, requestId);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["1", "3"],
      );
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: ["web"],
      });
    }),
  ),
);

it.live("puts restored folders back when a later folder's restore fails", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder } = thread;
      const edit = (contents: string) =>
        Effect.all([
          write(path.join(folders.shop, "a.txt"), contents),
          write(path.join(folders.api, "a.txt"), contents),
          write(path.join(folders.web, "a.txt"), contents),
        ]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      // Repositories restore in the order the task folder lists them: the last one's fails.
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      const lock = path.resolve(
        last,
        yield* thread.run(last, "rev-parse", "--git-path", "index.lock"),
      );
      // Staged for a commit, then edited again.
      for (const cwd of Object.values(folders)) {
        yield* write(path.join(cwd, "staged.txt"), "staged");
        yield* thread.run(cwd, "add", "a.txt", "staged.txt");
        yield* write(path.join(cwd, "staged.txt"), "edited");
      }
      const staging = Effect.forEach(Object.values(folders), (cwd) =>
        Effect.all([
          thread.run(cwd, "ls-files", "--stage"),
          thread.run(cwd, "status", "--porcelain"),
        ]),
      );
      const before = yield* staging;
      yield* write(lock, "");

      const failed = yield* thread.rewind(1).pipe(Effect.flip);

      assert.equal(failed.reason, "unexpected-failure");
      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "a.txt")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["2", "2", "2"],
      );
      assert.deepEqual(yield* staging, before);
      const recorded = yield* thread.recorded;
      assert.deepEqual(recorded.runs, ["completed", "completed"]);
      assert.deepEqual(recorded.checkpoints.api, { 0: "ready", 1: "ready", 2: "ready" });
    }),
  ),
);

it.live("restores a task folder storage cleanup removed before rewinding it", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder, fileSystem } = thread;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const edit = (contents: string) =>
        Effect.all([
          write(path.join(folders.api, "a.txt"), contents),
          write(path.join(folders.web, "a.txt"), contents),
        ]);
      yield* thread.turn(1, edit("1"));
      yield* thread.turn(2, edit("2"));
      const removal = yield* taskFolders.remove({
        root: taskFolder.root,
        force: true,
        forget: false,
        projectCommands: "permitted",
      });
      assert.deepEqual(removal.kept, []);
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));

      yield* thread.rewind(1);

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "AGENTS.md")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["rules\n", "1", "1"],
      );
      assert.equal(yield* thread.run(folders.web, "rev-parse", "--abbrev-ref", "HEAD"), branch);
    }),
  ),
);

it.live("a second rewind does not name a repository the first rewind already restored", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      yield* thread.rewind(0, CommandId.make("command:rewind:first"));
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
      yield* thread.turn(3, write(path.join(folders.api, "a.txt"), "3"));

      yield* thread.rewind(0, CommandId.make("command:rewind:second"));

      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        [null, null],
      );
      assert.isUndefined((yield* store.getThread(threadId)).rollbackUnrestored);
    }),
  ),
);

/** Adds to the event log what a real turn and a real Change directory leave there. */
const logTurnStart = Effect.fnUntraced(function* (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  ordinal: number,
) {
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* thread.records).runs.find((candidate) => candidate.ordinal === ordinal)!;
  yield* sink.write({
    events: (["running", run.status] as const).map((status) => ({
      id: EventId.make(`event:start:${ordinal}:${status}`),
      type: "run.updated" as const,
      threadId,
      runId: run.id,
      providerInstanceId,
      occurredAt: run.requestedAt,
      payload: { ...run, status },
    })),
  });
  return run;
});
const logMove = Effect.gen(function* () {
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  yield* receipts.upsert({
    commandId: CommandId.make("command:move"),
    threadId,
    commandType: "thread.workspace.move",
    acceptedAt: yield* DateTime.now,
    resultSequence: (yield* sink.latestSequence()) + 1,
    status: "accepted",
    error: null,
  });
  // The move's own event takes that place in the log.
  yield* sink.write({
    events: [
      {
        id: EventId.make("event:move"),
        type: "thread.metadata-updated",
        threadId,
        providerInstanceId,
        occurredAt: yield* DateTime.now,
        payload: yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(threadId),
      },
    ],
  });
});

it.live.each([{ before: "a turn changed api" }, { before: "api only held work" }])(
  "a plain project's start is from before a move, though a later turn records it ($before)",
  ({ before }) =>
    withThread({ projectIsRepository: false }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, write, read, state } = thread;
        const api = path.join(folders.api, "a.txt");
        const web = path.join(folders.web, "a.txt");
        if (before === "api only held work") yield* write(api, "held");
        yield* thread.turn(1, write(before === "a turn changed api" ? api : web, "1"));
        yield* logTurnStart(thread, 1);
        yield* logMove;
        yield* thread.turn(2, write(api, "2"));
        const second = yield* logTurnStart(thread, 2);
        yield* thread.turn(3, write(api, "3"));
        const third = yield* logTurnStart(thread, 3);
        // The project folder has no snapshots, so each turn records the missing start as its own.
        const { checkpoints, checkpointScopes } = yield* thread.records;
        const root = checkpointScopes.find((scope) => scope.label === undefined)!;
        const start = checkpoints.find(
          (checkpoint) => checkpoint.scopeId === root.id && checkpoint.ordinalWithinScope === 0,
        )!;
        assert.deepEqual([start.status, start.nodeId], ["missing", third.rootNodeId]);
        assert.notEqual(second.rootNodeId, third.rootNodeId);

        const left = yield* repositoryState(thread, folders.api);
        const failed = yield* thread.rewind(0).pipe(Effect.flip);
        assert.include(
          CheckpointRollbackService.rollbackFailureClientMessage(failed),
          "Nothing was rewound. This thread changed folder",
        );
        assert.deepEqual(yield* repositoryState(thread, folders.api), left);
        assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed", "completed"]);
        assert.deepEqual(state.provider, []);

        // A turn made after the move is still there to go back to.
        yield* thread.rewind(2);
        assert.equal(yield* read(api), "2");
      }),
    ),
);

it.live("a rewind marks a discarded turn's failed repository snapshot stale", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.web, "a.txt"), "2"));
      // web's snapshot of turn 2 failed to capture.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const web = checkpointScopes.find((scope) => scope.label === "web")!;
      const ran = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === web.id && checkpoint.runId !== null,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: ran.nodeId,
        payload: { ...ran, status: "error" },
      });

      yield* thread.rewind(1);

      assert.equal((yield* thread.recorded).checkpoints.web?.[2], "stale");
    }),
  ),
);

it.live("a rewind marks a linked project folder's discarded root checkpoints stale", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, write(path.join(folders.api, "a.txt"), "3"));

      yield* thread.rewind(1);

      assert.deepEqual((yield* thread.recorded).checkpoints.shop, {
        0: "missing",
        1: "missing",
        2: "stale",
        3: "stale",
      });
    }),
  ),
);

it.live("a rewind cut short by a restart leaves nothing it discarded for the next turn", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const web = path.join(folders.web, "a.txt");
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(
        3,
        Effect.all([write(web, "3"), write(path.join(folders.shop, "b.txt"), "3")]),
      );

      yield* thread.rewindAcrossRestart(1, CommandId.make("command:rewind:cut-short"));

      // The next run's baseline has the ordinal of the last run the rewind discarded.
      const listed = yield* thread.turn(4, write(web, "4"));
      yield* thread.rewind(1, CommandId.make("command:rewind:later"));
      assert.deepEqual(
        { listed, web: yield* read(web) },
        { listed: { shop: [], web: ["a.txt"] }, web: null },
      );
    }),
  ),
);

it.live("a rewind that runs again after a later turn started keeps that turn's baseline", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const web = path.join(folders.web, "a.txt");
      const shop = path.join(folders.shop, "a.txt");
      yield* thread.turn(1, Effect.all([write(web, "1"), write(shop, "1")]));
      yield* thread.turn(2, Effect.all([write(web, "2"), write(shop, "2")]));
      const first = CommandId.make("command:rewind:replayed-late");
      yield* thread.rewind(1, first);
      const refs = (cwd: string) =>
        thread.run(cwd, "for-each-ref", "--format=%(refname) %(objectname)", "refs/t3");
      // Its baseline is at ordinal 2, which the rewind discarded.
      yield* thread.turn(3, Effect.all([write(web, "3"), write(shop, "3")]));
      const kept = yield* Effect.all([refs(folders.web), refs(folders.shop)]);

      yield* thread.rewind(1, first);

      assert.deepEqual(yield* Effect.all([refs(folders.web), refs(folders.shop)]), kept);
      assert.deepEqual(yield* Effect.all([read(web), read(shop)]), ["3", "3"]);
    }),
  ),
);

it.live("a rewind that runs again leaves an older rewind's reused snapshots alone", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write } = thread;
      const shop = path.join(folders.shop, "a.txt");
      for (const ordinal of [1, 2, 3, 4]) yield* thread.turn(ordinal, write(shop, `${ordinal}`));
      // Run 2 was discarded once. Its record is stale, and run 3's baseline has taken its ref.
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const root = checkpointScopes.find((scope) => scope.label === undefined)!;
      const second = checkpoints.find(
        (checkpoint) => checkpoint.scopeId === root.id && checkpoint.ordinalWithinScope === 2,
      )!;
      yield* thread.apply({
        type: "checkpoint.captured",
        nodeId: second.nodeId,
        payload: { ...second, status: "stale" },
      });
      const snapshot = thread.run(folders.shop, "rev-parse", second.ref);
      const before = yield* snapshot;

      yield* thread.rewindAcrossRestart(3, CommandId.make("command:rewind:to-3"));

      assert.equal(yield* snapshot, before);
    }),
  ),
);

it.live.each([
  { lock: "is still there", listed: [], web: "4", unrestored: ["web"] },
  { lock: "is gone by then", listed: ["a.txt"], web: null, unrestored: undefined },
])("a snapshot Git could not drop is never the next turn's start: its lock $lock", (expected) =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, write, read } = thread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const web = path.join(folders.web, "a.txt");
      const shop = path.join(folders.shop, "b.txt");
      yield* thread.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* thread.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* thread.turn(3, Effect.all([write(web, "3"), write(shop, "3")]));
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const locks = yield* Effect.forEach([folders.web, folders.shop], (cwd) =>
        Effect.gen(function* () {
          const label = cwd === folders.web ? "web" : undefined;
          const scope = checkpointScopes.find((candidate) => candidate.label === label)!;
          const { ref } = checkpoints.find(
            (checkpoint) => checkpoint.scopeId === scope.id && checkpoint.ordinalWithinScope === 3,
          )!;
          const lock = yield* thread.run(cwd, "rev-parse", "--git-path", `${ref}.lock`);
          return { cwd, ref, file: path.resolve(cwd, lock) };
        }),
      );

      yield* thread.rewindAcrossRestart(
        1,
        CommandId.make("command:rewind:git-killed"),
        Effect.forEach(locks, ({ cwd, ref }) => killGitWhileItDeletes(cwd, ref)),
      );

      // The locks are not T3's to break.
      for (const { file } of locks) assert.isTrue(yield* fileSystem.exists(file));
      if (expected.unrestored === undefined) {
        for (const { file } of locks) yield* fileSystem.remove(file);
      }
      const listed = yield* thread.turn(4, write(web, "4"));
      yield* thread.rewind(1, CommandId.make("command:rewind:later"));
      const { rollbackUnrestored } = yield* store.getThread(threadId);
      assert.deepEqual(
        {
          listed,
          web: yield* read(web),
          shop: yield* read(shop),
          unrestored: rollbackUnrestored?.repositories,
        },
        {
          listed: { shop: [], web: expected.listed },
          web: expected.web,
          shop: null,
          unrestored: expected.unrestored,
        },
      );
    }),
  ),
);

it.live("a lock left on the recovery snapshot does not stop later rewinds", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const file = path.join(folders.shop, "a.txt");
      yield* thread.turn(1, write(file, "1"));
      yield* thread.turn(2, write(file, "2"));
      const { checkpoints, checkpointScopes } = yield* thread.records;
      const root = checkpointScopes.find((scope) => scope.label === undefined)!;
      const { ref } = checkpoints.find((checkpoint) => checkpoint.scopeId === root.id)!;
      const recovery = ref.replace(/ordinal\/\d+$/, "pre-rewind");
      // What a server killed while it drops the snapshot of an earlier rewind leaves.
      yield* thread.run(folders.shop, "update-ref", recovery, "HEAD");
      yield* write(
        path.resolve(
          folders.shop,
          yield* thread.run(folders.shop, "rev-parse", "--git-path", `${recovery}.lock`),
        ),
        "",
      );

      yield* thread.rewind(1, CommandId.make("command:rewind:locked-first"));
      yield* thread.turn(3, write(file, "3"));
      yield* thread.rewind(1, CommandId.make("command:rewind:locked-second"));

      assert.equal(yield* read(file), "1");
      assert.equal(
        yield* thread.run(folders.shop, "for-each-ref", "--format=%(refname)", `${recovery}*`),
        recovery,
      );
    }),
  ),
);

/** The copies rewinds took of a folder before restoring it, and did not delete. */
const recoveryCopies = (thread: Effect.Success<ReturnType<typeof taskFolderThread>>, cwd: string) =>
  thread.run(
    cwd,
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/t3/orchestration-v2/checkpoints/*/pre-rewind*",
  );

/** A Git file of `cwd` that keeps Git from writing `name`. */
const lockIn = (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  cwd: string,
  name: string,
) =>
  thread.run(cwd, "rev-parse", "--git-path", `${name}.lock`).pipe(
    Effect.map((file) => thread.path.resolve(cwd, file)),
    Effect.tap((file) => thread.write(file, "")),
  );

it.live.each([{ left: "a failed rewind" }, { left: "an older build" }])(
  "a rewind that fails puts back the work done since $left left its copy of the folder",
  ({ left }) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, fileSystem, folders, taskFolder, write, read } = thread;
        const file = (name: string) => path.join(folders.shop, name);
        // The project folder restores first, and the repository the task folder lists last does last.
        const last = taskFolder.repositories.at(-1)!.worktreePath;
        yield* thread.turn(1, write(file("a.txt"), "1"));
        yield* thread.turn(2, write(file("a.txt"), "2"));
        if (left === "a failed rewind") {
          const lock = yield* lockIn(thread, folders.shop, "index");
          yield* thread.rewind(1, CommandId.make("command:rewind:earlier")).pipe(Effect.flip);
          yield* fileSystem.remove(lock);
        } else {
          const { checkpoints, checkpointScopes } = yield* thread.records;
          const root = checkpointScopes.find((scope) => scope.label === undefined)!;
          const { ref } = checkpoints.find((checkpoint) => checkpoint.scopeId === root.id)!;
          const copy = ref.replace(/ordinal\/\d+$/, "pre-rewind");
          yield* thread.run(folders.shop, "update-ref", copy, "HEAD");
          yield* lockIn(thread, folders.shop, copy);
        }
        const earlier = yield* recoveryCopies(thread, folders.shop);
        assert.match(earlier, /^\S+ \S+$/);

        yield* thread.turn(
          3,
          Effect.all([write(file("a.txt"), "3"), write(path.join(last, "a.txt"), "3")]),
        );
        yield* write(file("a.txt"), "staged");
        yield* write(file("added.txt"), "staged");
        yield* thread.run(folders.shop, "add", "a.txt", "added.txt");
        yield* write(file("a.txt"), "unstaged");
        yield* write(file("untracked.txt"), "untracked");
        const work = Effect.all([
          Effect.forEach(["a.txt", "added.txt", "untracked.txt"], (name) => read(file(name))),
          thread.run(folders.shop, "ls-files", "--stage"),
          thread.run(folders.shop, "status", "--porcelain"),
        ]);
        const before = yield* work;
        yield* lockIn(thread, last, "index");

        yield* thread.rewind(1, CommandId.make("command:rewind:later")).pipe(Effect.flip);

        assert.deepEqual(yield* work, before);
        // The earlier copy is not this rewind's to delete, and its own is gone.
        assert.equal(yield* recoveryCopies(thread, folders.shop), earlier);
        // The locked folder could not be put back, so its copy stays.
        assert.match(yield* recoveryCopies(thread, last), /^\S+ \S+$/);
      }),
    ),
);

it.live("a rewind that runs again puts back what its first run found, and then drops it", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, taskFolder, write, read } = thread;
      const file = (name: string) => path.join(folders.shop, name);
      const contents = Effect.forEach(["a.txt", "untracked.txt"], (name) => read(file(name)));
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      const requestId = CommandId.make("command:rewind:again");
      yield* thread.turn(1, write(file("a.txt"), "1"));
      yield* thread.turn(
        2,
        Effect.all([write(file("a.txt"), "2"), write(path.join(last, "a.txt"), "2")]),
      );
      yield* write(file("untracked.txt"), "2");

      const shopLock = yield* lockIn(thread, folders.shop, "index");
      yield* thread.rewind(1, requestId).pipe(Effect.flip);
      yield* fileSystem.remove(shopLock);
      // What a restore that could be neither finished nor undone leaves.
      yield* write(file("a.txt"), "1");
      yield* fileSystem.remove(file("untracked.txt"));

      const lastLock = yield* lockIn(thread, last, "index");
      yield* thread.rewind(1, requestId).pipe(Effect.flip);
      assert.deepEqual(yield* contents, ["2", "2"]);

      yield* fileSystem.remove(lastLock);
      yield* thread.rewind(1, requestId);
      assert.deepEqual(yield* contents, ["1", null]);
      assert.deepEqual(
        yield* Effect.forEach(Object.values(folders), (cwd) => recoveryCopies(thread, cwd)),
        ["", "", ""],
      );
    }),
  ),
);

/** All a folder's repository holds: its files, index and refs. */
const repositoryState = Effect.fnUntraced(function* (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  cwd: string,
) {
  const listed = yield* thread.run(cwd, "ls-files", "--cached", "--others", "--exclude-standard");
  const files: Record<string, string | null> = {};
  for (const name of new Set(listed.split("\n")))
    if (name !== "" && !name.endsWith("/"))
      files[name] = yield* thread.read(thread.path.join(cwd, name));
  return {
    files,
    status: yield* thread.run(cwd, "status", "--porcelain"),
    index: yield* thread.run(cwd, "ls-files", "--stage"),
    head: yield* thread.run(cwd, "rev-parse", "HEAD"),
    refs: yield* thread.run(cwd, "for-each-ref", "--format=%(refname) %(objectname)"),
  };
});

/** Everything a rewind could change, in the thread's folders, the project's, and T3's records. */
const everything = Effect.fnUntraced(function* (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
) {
  const { folders, path, taskFolder, state } = thread;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const source = taskFolder.projectRoot;
  return {
    shop: yield* repositoryState(thread, folders.shop),
    api: yield* repositoryState(thread, folders.api),
    web: yield* repositoryState(thread, folders.web),
    projectShop: yield* repositoryState(thread, source),
    projectApi: yield* repositoryState(thread, path.join(source, "api")),
    projectWeb: yield* repositoryState(thread, path.join(path.dirname(source), "web")),
    recorded: yield* thread.recorded,
    thread: yield* store.getThread(threadId),
    taskFolder: yield* taskFolders.find(taskFolder.root),
    provider: [...state.provider],
  };
});

/** Puts another repository where the thread's worktree of `source` was, with work of its own. */
const replaceWorktree = Effect.fnUntraced(function* (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  input: { readonly cwd: string; readonly source: string; readonly by: "copy" | "clone" },
) {
  const { fileSystem, path, run, write } = thread;
  const { cwd, source } = input;
  yield* fileSystem.remove(cwd, { recursive: true });
  if (input.by === "copy") yield* fileSystem.copy(source, cwd);
  else yield* run(path.dirname(cwd), "clone", "--quiet", source, cwd);
  yield* write(path.join(cwd, "a.txt"), "its own");
  yield* write(path.join(cwd, "staged.txt"), "staged");
  yield* run(cwd, "add", "staged.txt");
  yield* write(path.join(cwd, "loose.txt"), "loose");
});

/** A file rewind that is refused with an explanation, before it changes anything at all. */
const assertRefused = Effect.fnUntraced(function* (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  input: { readonly to: number; readonly cwd: string },
) {
  const before = yield* everything(thread);
  const failed = yield* thread
    .rewind(input.to, CommandId.make("command:rewind:refused"))
    .pipe(Effect.flip);
  const message = CheckpointRollbackService.rollbackFailureClientMessage(failed);
  assert.include(message, `Nothing was rewound. ${input.cwd} holds a separate Git repository`);
  assert.include(message, "Rewind the conversation without restoring files instead.");
  assert.deepEqual(yield* everything(thread), before);
  assert.deepEqual(before.provider, []);
});

/** The names of a repository's files, as T3's snapshot at `ordinal` has them. */
const snapshotFiles = (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  cwd: string,
  ordinal: number,
) =>
  Effect.gen(function* () {
    const refs = yield* thread.run(cwd, "for-each-ref", "--format=%(refname)", "refs/t3");
    const ref = refs.split("\n").find((name) => name.endsWith(`/ordinal/${ordinal}`))!;
    return (yield* thread.run(cwd, "ls-tree", "-r", "--name-only", ref)).split("\n");
  });

it.live.each([
  { by: "copy" as const, restarted: true },
  { by: "copy" as const, restarted: false },
  { by: "clone" as const, restarted: true },
  { by: "clone" as const, restarted: false },
])(
  "a file rewind refuses a $by that took a worktree's place (restarted: $restarted)",
  ({ by, restarted }) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, write, state } = thread;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const api = path.join(folders.api, "a.txt");
        const web = path.join(folders.web, "a.txt");
        yield* thread.turn(1, Effect.all([write(api, "1"), write(web, "1")]));
        yield* thread.turn(2, write(web, "2"));
        const source = path.join(taskFolder.projectRoot, "api");
        yield* replaceWorktree(thread, { cwd: folders.api, source, by });
        state.restarted = restarted;
        yield* thread.turn(3, Effect.all([write(api, "3"), write(web, "3")]));
        // The turn's start let go of the worktree, and found what is there now as another checkout.
        const current = yield* taskFolders.find(taskFolder.root);
        assert.deepEqual(
          current!.repositories.map((repository) => repository.name),
          ["web"],
        );
        assert.equal((yield* thread.recorded).checkpoints.api?.[3], "ready");

        yield* assertRefused(thread, { to: 2, cwd: folders.api });
        yield* assertRefused(thread, { to: 1, cwd: folders.api });

        // The conversation alone still rewinds, and leaves every file as it is.
        const before = yield* everything(thread);
        yield* thread.rewind(2, CommandId.make("command:rewind:conversation"), false);
        const after = yield* everything(thread);
        const files = ({ files, status, index }: typeof before.api) => ({ files, status, index });
        assert.deepEqual(files(after.api), files(before.api));
        assert.deepEqual(files(after.web), files(before.web));
        assert.deepEqual(after.recorded.runs, ["completed", "completed", "rolled_back"]);
      }),
    ),
);

it.live("a file rewind refuses a clone whose baseline an older build wrote without looking", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, taskFolder, run, write } = thread;
      const web = path.join(folders.web, "a.txt");
      yield* thread.turn(1, write(web, "1"));
      yield* thread.turn(2, write(web, "2"));
      const source = path.join(taskFolder.projectRoot, "api");
      yield* replaceWorktree(thread, { cwd: folders.api, source, by: "clone" });
      yield* thread.turn(3, write(web, "3"));
      yield* thread.turn(4, write(path.join(folders.api, "a.txt"), "4"));
      // The older build took the clone for clean, as the worktree had been, and snapshot HEAD.
      const refs = yield* run(folders.api, "for-each-ref", "--format=%(refname)", "refs/t3");
      const baseline = refs.split("\n").find((ref) => ref.endsWith("/ordinal/3"))!;
      const message = `t3 checkpoint ref=${baseline}`;
      const bad = yield* run(
        folders.api,
        "-c",
        "user.name=T3 Code",
        "-c",
        "user.email=t3@example.test",
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        message,
      );
      yield* run(folders.api, "update-ref", baseline, bad);
      assert.deepEqual(yield* snapshotFiles(thread, folders.api, 3), ["README.md"]);

      yield* assertRefused(thread, { to: 3, cwd: folders.api });
    }),
  ),
);

it.live("a file rewind refuses a copy that took a clone's place, snapshots and all", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, taskFolder, write } = thread;
      const api = path.join(folders.api, "a.txt");
      yield* thread.turn(1, write(api, "1"));
      const source = path.join(taskFolder.projectRoot, "api");
      yield* replaceWorktree(thread, { cwd: folders.api, source, by: "clone" });
      yield* thread.turn(2, write(api, "2"));
      // The project's repository never had the clone's snapshots, and this copy has them all.
      const spare = path.join(path.dirname(taskFolder.projectRoot), "spare");
      yield* fileSystem.copy(folders.api, spare);
      yield* fileSystem.remove(folders.api, { recursive: true });
      yield* fileSystem.copy(spare, folders.api);
      yield* write(path.join(folders.api, "later.txt"), "later work");
      yield* thread.turn(3, write(api, "3"));

      yield* assertRefused(thread, { to: 2, cwd: folders.api });
    }),
  ),
);

it.live("a refused rewind does not even put a missing worktree back", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, taskFolder, write, read, state } = thread;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const api = path.join(folders.api, "a.txt");
      yield* thread.turn(1, write(api, "1"));
      yield* thread.turn(2, Effect.void);
      const source = path.join(taskFolder.projectRoot, "api");
      yield* replaceWorktree(thread, { cwd: folders.api, source, by: "copy" });
      yield* thread.turn(3, write(api, "3"));
      yield* fileSystem.remove(folders.web, { recursive: true });
      const before = yield* taskFolders.find(taskFolder.root);

      yield* thread.rewind(2).pipe(Effect.flip);

      assert.isFalse(yield* fileSystem.exists(folders.web));
      assert.deepEqual(yield* taskFolders.find(taskFolder.root), before);
      assert.equal(yield* read(api), "3");
      assert.deepEqual(state.provider, []);
    }),
  ),
);

it.live("a clone that turns up while worktrees are put back is refused before the provider", () =>
  withThread({ projectIsRepository: true }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, taskFolder, write, state } = thread;
      const files = ["api", "web"] as const;
      const edit = (contents: string) =>
        Effect.forEach(files, (name) => write(path.join(folders[name], "a.txt"), contents));
      yield* thread.turn(1, edit("1").pipe(Effect.asVoid));
      yield* thread.turn(2, edit("2").pipe(Effect.asVoid));
      yield* fileSystem.remove(folders.web, { recursive: true });
      const source = path.join(taskFolder.projectRoot, "api");
      state.onCreateWorktree = () =>
        replaceWorktree(thread, { cwd: folders.api, source, by: "clone" }).pipe(Effect.orDie);

      const failed = yield* thread.rewind(1).pipe(Effect.flip);

      assert.include(
        CheckpointRollbackService.rollbackFailureClientMessage(failed),
        `Nothing was rewound. ${folders.api} holds a separate Git repository`,
      );
      assert.deepEqual(state.provider, []);
      assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);
      const { files: left } = yield* repositoryState(thread, folders.api);
      assert.deepEqual(left, {
        "README.md": "start\n",
        "a.txt": "its own",
        "loose.txt": "loose",
        "staged.txt": "staged",
      });
      // Putting worktrees back is not undone.
      assert.isTrue(yield* fileSystem.exists(path.join(folders.web, ".git")));
    }),
  ),
);

it.live(
  "a clone made after the folder was laid out counts only when the rewind would restore it",
  () =>
    withThread({ projectIsRepository: true, withoutApi: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, run, write, read } = thread;
        const api = path.join(folders.api, "a.txt");
        const web = path.join(folders.web, "a.txt");
        const source = path.join(taskFolder.projectRoot, "api");
        yield* thread.turn(1, write(web, "1"));
        yield* run(folders.shop, "clone", "--quiet", source, folders.api);
        yield* write(api, "its own");
        yield* thread.turn(2, write(web, "2"));

        // No turn has changed it, so there is nothing of it to restore.
        yield* thread.rewind(1);
        assert.deepEqual([yield* read(web), yield* read(api)], ["1", "its own"]);

        yield* thread.turn(3, write(api, "3"));
        const { state } = thread;
        state.provider.length = 0;
        yield* assertRefused(thread, { to: 1, cwd: folders.api });
      }),
    ),
);

it.live("rewinds a thread that works in one of a task folder's repositories", () =>
  withThread({ projectIsRepository: true, threadFolder: "api" }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const api = path.join(folders.api, "a.txt");
      yield* thread.turn(1, write(api, "1"));
      yield* thread.turn(2, write(api, "2"));

      yield* thread.rewind(1);

      assert.equal(yield* read(api), "1");
    }),
  ),
);

it.live.each([{ linkedWorktrees: true }, { linkedWorktrees: false }])(
  "a file rewind refuses a copy in the thread's own project folder (through a link: $linkedWorktrees)",
  ({ linkedWorktrees }) =>
    withThread({ projectIsRepository: true, threadFolder: ".", linkedWorktrees }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, write, state } = thread;
        const file = path.join(folders.shop, "a.txt");
        yield* thread.turn(1, write(file, "1"));
        yield* thread.turn(2, write(file, "2"));
        const source = taskFolder.projectRoot;
        yield* replaceWorktree(thread, { cwd: folders.shop, source, by: "copy" });

        const before = yield* repositoryState(thread, folders.shop);
        const failed = yield* thread.rewind(1).pipe(Effect.flip);
        assert.include(
          CheckpointRollbackService.rollbackFailureClientMessage(failed),
          "Nothing was rewound.",
        );
        assert.deepEqual(yield* repositoryState(thread, folders.shop), before);
        assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed"]);
        assert.deepEqual(state.provider, []);
      }),
    ),
);

it.live.each([
  { linkedWorktrees: true, threadFolder: "." },
  { linkedWorktrees: true, threadFolder: "api/lib" },
  { linkedWorktrees: false, threadFolder: "api/lib" },
])(
  "rewinds a thread that works in $threadFolder of a task folder (through a link: $linkedWorktrees)",
  ({ linkedWorktrees, threadFolder }) =>
    withThread({ projectIsRepository: true, threadFolder, linkedWorktrees }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, run, write, read } = thread;
        const library = path.join(path.dirname(taskFolder.projectRoot), "web");
        for (const cwd of [folders.api, path.join(taskFolder.projectRoot, "api")])
          yield* run(
            cwd,
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "--quiet",
            library,
            "lib",
          );
        const file = path.join(folders.shop, threadFolder, "a.txt");
        yield* thread.turn(1, write(file, "1"));
        yield* thread.turn(2, write(file, "2"));

        yield* thread.rewind(1);

        assert.equal(yield* read(file), "1");
      }),
    ),
);

it.live.each([
  { place: "a task folder", options: { threadFolder: "api/src" } },
  { place: "a linked task folder", options: { threadFolder: "api/src", linkedWorktrees: true } },
  { place: "a chosen folder", options: { threadFolder: "src", singleWorktree: "chosen" as const } },
])(
  "a file rewind refuses a copy around the plain folder a thread works in ($place)",
  ({ options }) =>
    withThread({ projectIsRepository: true, ...options }, (thread) =>
      Effect.gen(function* () {
        const { path, fileSystem, folders, taskFolder, write, state } = thread;
        const folder = path.join(folders.shop, options.threadFolder);
        const file = path.join(folder, "a.txt");
        yield* thread.turn(1, write(file, "1"));
        yield* thread.turn(2, write(file, "2"));
        const [checkout, source] =
          options.threadFolder === "src"
            ? [folders.shop, taskFolder.projectRoot]
            : [folders.api, path.join(taskFolder.projectRoot, "api")];
        // Only the thread's own folder has work, so nothing else has a snapshot that is refused.
        yield* fileSystem.remove(checkout, { recursive: true });
        yield* fileSystem.copy(source, checkout);
        yield* write(file, "its own");
        yield* write(path.join(folder, "loose.txt"), "loose");
        yield* thread.turn(3, write(file, "3"));

        const before = yield* repositoryState(thread, checkout);
        const failed = yield* thread.rewind(2).pipe(Effect.flip);
        assert.include(
          CheckpointRollbackService.rollbackFailureClientMessage(failed),
          `Nothing was rewound. ${yield* fileSystem.realPath(checkout)} holds a separate`,
        );
        assert.deepEqual(yield* repositoryState(thread, checkout), before);
        assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed", "completed"]);
        assert.deepEqual(state.provider, []);
      }),
    ),
);

it.live.each([
  { place: "the project folder", options: { threadFolder: "." } },
  { place: "a plain folder of api", options: { threadFolder: "api/src" } },
  { place: "the one worktree T3 made", options: { singleWorktree: "made by T3" as const } },
])(
  "a file rewind refuses a link in a worktree's place, wherever it leads ($place)",
  ({ options }) =>
    withThread({ projectIsRepository: true, ...options }, (thread) =>
      Effect.gen(function* () {
        const { path, fileSystem, folders, taskFolder, run, write, state } = thread;
        const inApi = "threadFolder" in options && options.threadFolder === "api/src";
        const [slot, source] = inApi
          ? [folders.api, path.join(taskFolder.projectRoot, "api")]
          : [folders.shop, taskFolder.projectRoot];
        const folder = inApi ? path.join(slot, "src") : slot;
        const file = path.join(folder, "a.txt");
        yield* thread.turn(1, write(file, "1"));
        // A clone elsewhere, linked in the slot, that a turn then snapshots.
        const elsewhere = path.join(path.dirname(taskFolder.projectRoot), "elsewhere");
        yield* run(path.dirname(elsewhere), "clone", "--quiet", source, elsewhere);
        yield* fileSystem.remove(slot, { recursive: true });
        yield* fileSystem.symlink(elsewhere, slot);
        yield* write(file, "its own");
        yield* thread.turn(2, write(file, "2"));
        // A copy of it takes over the link, with the snapshots and later work.
        const later = `${elsewhere}-later`;
        yield* fileSystem.copy(elsewhere, later);
        yield* fileSystem.remove(slot);
        yield* fileSystem.symlink(later, slot);
        yield* write(path.join(folder, "loose.txt"), "loose");
        yield* thread.turn(3, write(file, "3"));

        const before = yield* repositoryState(thread, later);
        const failed = yield* thread.rewind(2).pipe(Effect.flip);
        assert.include(
          CheckpointRollbackService.rollbackFailureClientMessage(failed),
          `Nothing was rewound. ${later} holds a separate Git repository`,
        );
        assert.deepEqual(yield* repositoryState(thread, later), before);
        assert.deepEqual((yield* thread.recorded).runs, ["completed", "completed", "completed"]);
        assert.deepEqual(state.provider, []);
      }),
    ),
);

/**
 * Leads the one worktree T3 made to `target`, whose last name is the worktree's own, through a link
 * at the project's directory above it, at the worktree itself, or at both.
 */
const leadSlotTo = Effect.fnUntraced(function* (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  links: ReadonlyArray<"project" | "worktree">,
  target: string,
) {
  const { fileSystem, path, folders } = thread;
  const slot = folders.shop;
  const project = path.dirname(slot);
  // Never through a link: what an earlier one led to stays.
  const replace = Effect.fnUntraced(function* (place: string, by: string) {
    yield* fileSystem.remove(place, { recursive: true, force: true });
    yield* fileSystem.symlink(by, place);
  });
  if (!links.includes("project")) return yield* replace(slot, target);
  if (!links.includes("worktree")) return yield* replace(project, path.dirname(target));
  const holder = `${path.dirname(target)}-holder`;
  yield* fileSystem.makeDirectory(holder);
  yield* fileSystem.symlink(target, path.join(holder, path.basename(slot)));
  yield* replace(project, holder);
});

it.live.each([
  { links: ["project"] as const, holds: "a checkout" },
  { links: ["project", "worktree"] as const, holds: "a checkout" },
  { links: ["worktree"] as const, holds: "a plain folder" },
  { links: ["project"] as const, holds: "a plain folder" },
  { links: ["project", "worktree"] as const, holds: "a plain folder" },
])(
  "a file rewind refuses $holds of another repository behind links in a worktree's path (at $links)",
  ({ links, holds }) =>
    withThread({ projectIsRepository: true, singleWorktree: "made by T3" }, (thread) =>
      Effect.gen(function* () {
        const { path, fileSystem, folders, taskFolder, run, write, state } = thread;
        const file = path.join(folders.shop, "a.txt");
        yield* thread.turn(1, write(file, "1"));
        // A clone the links lead to, that a turn then snapshots.
        const name = path.basename(folders.shop);
        const elsewhere = path.join(path.dirname(taskFolder.projectRoot), "elsewhere");
        const checkoutIn = (parent: string) =>
          holds === "a checkout" ? path.join(parent, name) : parent;
        yield* fileSystem.makeDirectory(path.dirname(checkoutIn(elsewhere)), { recursive: true });
        yield* run(
          path.dirname(elsewhere),
          "clone",
          "--quiet",
          taskFolder.projectRoot,
          checkoutIn(elsewhere),
        );
        yield* write(path.join(elsewhere, name, "a.txt"), "its own");
        yield* leadSlotTo(thread, links, path.join(elsewhere, name));
        yield* thread.turn(2, write(file, "2"));
        // The links now lead to a copy with the clone's snapshots, and to work from before the turn.
        const later = `${elsewhere}-later`;
        yield* fileSystem.copy(elsewhere, later);
        yield* leadSlotTo(thread, links, path.join(later, name));
        yield* write(path.join(folders.shop, "staged.txt"), "staged");
        yield* run(folders.shop, "add", "staged.txt");
        yield* write(path.join(folders.shop, "loose.txt"), "loose");
        yield* write(file, "later work");
        yield* thread.turn(3, Effect.void);

        const everyRepository = Effect.forEach(
          [checkoutIn(later), checkoutIn(elsewhere), taskFolder.projectRoot],
          (cwd) => repositoryState(thread, cwd),
        );
        const before = yield* everyRepository;
        const records = yield* thread.records;
        const failed = yield* thread.rewind(2).pipe(Effect.flip);
        assert.include(
          CheckpointRollbackService.rollbackFailureClientMessage(failed),
          `Nothing was rewound. ${checkoutIn(later)} holds a separate Git repository`,
        );
        assert.deepEqual(yield* everyRepository, before);
        assert.deepEqual(yield* thread.records, records);
        assert.deepEqual(state.provider, []);
      }),
    ),
);

it.live.each([
  { links: ["project"] as const },
  { links: ["worktree"] as const },
  { links: ["project", "worktree"] as const },
])("rewinds T3's own worktree when it was moved behind links (at $links)", ({ links }) =>
  withThread({ projectIsRepository: true, singleWorktree: "made by T3" }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, taskFolder, write, read } = thread;
      const file = path.join(folders.shop, "a.txt");
      yield* thread.turn(1, write(file, "1"));
      const moved = path.join(
        path.dirname(taskFolder.projectRoot),
        "moved",
        path.basename(folders.shop),
      );
      yield* fileSystem.makeDirectory(path.dirname(moved));
      yield* fileSystem.rename(folders.shop, moved);
      yield* leadSlotTo(thread, links, moved);
      yield* thread.turn(2, write(file, "2"));

      yield* thread.rewind(1);

      assert.equal(yield* read(path.join(moved, "a.txt")), "1");
    }),
  ),
);

it.live.each([
  { place: "a task folder", options: { threadFolder: "api/src" } },
  { place: "a submodule", options: { threadFolder: "api/lib/src" } },
  {
    place: "the one worktree T3 made",
    options: { threadFolder: "src", singleWorktree: "made by T3" as const },
  },
  { place: "a chosen folder", options: { threadFolder: "src", singleWorktree: "chosen" as const } },
])("rewinds the plain folder a thread works in, and nothing around it ($place)", ({ options }) =>
  withThread({ projectIsRepository: true, ...options }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, taskFolder, run, write, read } = thread;
      const folder = path.join(folders.shop, options.threadFolder);
      if (options.threadFolder === "api/lib/src") {
        const library = path.join(path.dirname(taskFolder.projectRoot), "web");
        const add = ["submodule", "add", "--quiet", library, "lib"];
        yield* run(folders.api, "-c", "protocol.file.allow=always", ...add);
      }
      const file = path.join(folder, "a.txt");
      yield* thread.turn(1, write(file, "1"));
      yield* thread.turn(2, write(file, "2"));
      const beside = path.join(path.dirname(folder), "beside.txt");
      yield* write(beside, "beside");
      // Another repository with nothing to restore is no reason to refuse.
      const source = path.join(path.dirname(taskFolder.projectRoot), "web");
      yield* replaceWorktree(thread, { cwd: folders.web, source, by: "clone" });

      yield* thread.rewind(1);

      assert.deepEqual([yield* read(file), yield* read(beside)], ["1", "beside"]);
    }),
  ),
);

it.live("puts a thread's missing checkout back, though Git finds the project's around it", () =>
  withThread({ projectIsRepository: true, threadFolder: "api", launchedThere: true }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, write, read } = thread;
      const file = path.join(folders.api, "a.txt");
      yield* thread.turn(1, write(file, "1"));
      yield* thread.turn(2, write(file, "2"));
      yield* fileSystem.remove(folders.api, { recursive: true });
      yield* fileSystem.makeDirectory(folders.api);

      yield* thread.rewind(1);

      assert.equal(yield* read(file), "1");
      assert.isTrue(yield* fileSystem.exists(path.join(folders.api, ".git")));
    }),
  ),
);

it.live("rewinds the one worktree T3 made for a thread", () =>
  withThread({ projectIsRepository: true, singleWorktree: "made by T3" }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = thread;
      const file = path.join(folders.shop, "a.txt");
      yield* thread.turn(1, write(file, "1"));
      yield* thread.turn(2, write(file, "2"));

      yield* thread.rewind(1);

      assert.equal(yield* read(file), "1");
    }),
  ),
);

/** A thread outside any task folder, whose worktree gives way to another repository after turn 2. */
const replacedSingleWorktree = <A, E>(
  options: { readonly folder: "made by T3" | "chosen"; readonly by: "copy" | "clone" },
  test: (
    thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) =>
  withThread({ projectIsRepository: true, singleWorktree: options.folder }, (thread) =>
    Effect.gen(function* () {
      const { folders, taskFolder, path, write, state } = thread;
      const file = path.join(folders.shop, "a.txt");
      yield* thread.turn(1, write(file, "1"));
      yield* thread.turn(2, write(file, "2"));
      const source = taskFolder.projectRoot;
      yield* replaceWorktree(thread, { cwd: folders.shop, source, by: options.by });
      state.restarted = true;
      yield* thread.turn(3, write(file, "3"));
      return yield* test(thread);
    }),
  );

const assertSingleRefused = Effect.fnUntraced(function* (
  thread: Effect.Success<ReturnType<typeof taskFolderThread>>,
  to: number,
) {
  const before = yield* repositoryState(thread, thread.folders.shop);
  const records = yield* thread.recorded;
  const failed = yield* thread.rewind(to).pipe(Effect.flip);
  assert.include(
    CheckpointRollbackService.rollbackFailureClientMessage(failed),
    `Nothing was rewound. ${thread.folders.shop} holds a separate Git repository`,
  );
  assert.deepEqual(yield* repositoryState(thread, thread.folders.shop), before);
  assert.deepEqual(yield* thread.recorded, records);
  assert.deepEqual(thread.state.provider, []);
});

it.live.each([{ by: "copy" as const }, { by: "clone" as const }])(
  "a file rewind refuses a $by that took the place of the one worktree T3 made",
  ({ by }) =>
    replacedSingleWorktree({ folder: "made by T3", by }, (thread) =>
      Effect.gen(function* () {
        yield* assertSingleRefused(thread, 2);
        yield* assertSingleRefused(thread, 1);
      }),
    ),
);

it.live("a file rewind refuses a copy around a plain folder of the one worktree T3 made", () =>
  withThread(
    { projectIsRepository: true, singleWorktree: "made by T3", threadFolder: "src" },
    (thread) =>
      Effect.gen(function* () {
        const { path, fileSystem, folders, taskFolder, run, write } = thread;
        const slot = folders.shop;
        const file = path.join(slot, "src", "a.txt");
        yield* thread.turn(1, write(file, "1"));
        // A clone takes the worktree's place, and then a copy of the clone, snapshots and all.
        yield* fileSystem.remove(slot, { recursive: true });
        yield* run(path.dirname(slot), "clone", "--quiet", taskFolder.projectRoot, slot);
        yield* write(file, "its own");
        yield* thread.turn(2, write(file, "2"));
        const kept = path.join(path.dirname(taskFolder.projectRoot), "kept");
        yield* fileSystem.copy(slot, kept);
        yield* fileSystem.remove(slot, { recursive: true });
        yield* fileSystem.copy(kept, slot);
        yield* write(path.join(slot, "src", "staged.txt"), "staged");
        yield* run(slot, "add", "src/staged.txt");
        yield* write(path.join(slot, "src", "loose.txt"), "loose");
        yield* write(file, "later work");
        yield* thread.turn(3, Effect.void);

        yield* assertSingleRefused(thread, 2);
      }),
  ),
);

it.live.each([
  { place: "the one worktree T3 made", inside: "" },
  { place: "the one worktree T3 made", inside: "nested" },
  { place: "a plain project's task folder", inside: "nested" },
])(
  "a file rewind refuses a link in a worktree's place, for a thread in its src ($place, '$inside')",
  ({ place, inside }) =>
    withThread(
      place === "the one worktree T3 made"
        ? { projectIsRepository: true, singleWorktree: "made by T3", threadFolder: "src" }
        : { projectIsRepository: false, threadFolder: "api/src" },
      (thread) =>
        Effect.gen(function* () {
          const { path, fileSystem, folders, taskFolder, run, write, state } = thread;
          const [slot, source] =
            place === "the one worktree T3 made"
              ? [folders.shop, taskFolder.projectRoot]
              : [folders.api, path.join(taskFolder.projectRoot, "api")];
          const cwd = path.join(slot, "src");
          const file = path.join(cwd, "a.txt");
          yield* thread.turn(1, write(file, "1"));
          // The link leads to a folder of a clone, so names and real folders differ in depth.
          const clone = path.join(path.dirname(taskFolder.projectRoot), "clone");
          yield* run(path.dirname(clone), "clone", "--quiet", source, clone);
          yield* write(path.join(clone, inside, "src", "a.txt"), "its own");
          yield* fileSystem.remove(slot, { recursive: true });
          yield* fileSystem.symlink(path.join(clone, inside), slot);
          yield* thread.turn(2, write(file, "2"));
          const later = `${clone}-later`;
          yield* fileSystem.copy(clone, later);
          yield* fileSystem.remove(slot);
          yield* fileSystem.symlink(path.join(later, inside), slot);
          yield* write(path.join(cwd, "staged.txt"), "staged");
          yield* run(cwd, "add", "staged.txt");
          yield* write(path.join(cwd, "loose.txt"), "loose");
          yield* write(file, "later work");
          yield* thread.turn(3, Effect.void);

          const before = yield* repositoryState(thread, later);
          const records = yield* thread.records;
          const failed = yield* thread.rewind(2).pipe(Effect.flip);
          assert.include(
            CheckpointRollbackService.rollbackFailureClientMessage(failed),
            `Nothing was rewound. ${later} holds a separate Git repository`,
          );
          assert.deepEqual(yield* repositoryState(thread, later), before);
          assert.deepEqual(yield* thread.records, records);
          assert.deepEqual(state.provider, []);
        }),
    ),
);

it.live("rewinds a separate repository inside the one worktree T3 made", () =>
  withThread(
    { projectIsRepository: true, singleWorktree: "made by T3", threadFolder: "vendor/own" },
    (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, run, write, read } = thread;
        const own = path.join(folders.shop, "vendor", "own");
        yield* run(folders.shop, "clone", "--quiet", taskFolder.projectRoot, own);
        const file = path.join(own, "a.txt");
        yield* thread.turn(1, write(file, "1"));
        yield* thread.turn(2, write(file, "2"));

        yield* thread.rewind(1);

        assert.equal(yield* read(file), "1");
      }),
  ),
);

it.live("a file rewind refuses a copy of the project in a folder someone chose", () =>
  replacedSingleWorktree({ folder: "chosen", by: "copy" }, (thread) =>
    assertSingleRefused(thread, 2),
  ),
);

it.live("a clone in a folder someone chose goes back to its own snapshots", () =>
  replacedSingleWorktree({ folder: "chosen", by: "clone" }, (thread) =>
    Effect.gen(function* () {
      yield* assertSingleRefused(thread, 1);

      yield* thread.rewind(2);

      const { files } = yield* repositoryState(thread, thread.folders.shop);
      assert.deepEqual(files, {
        "AGENTS.md": "rules\n",
        "README.md": "start\n",
        "a.txt": "its own",
        "loose.txt": "loose",
        "staged.txt": "staged",
      });
    }),
  ),
);

/** The project's folder is still there, and its repository is not: it is kept beside it. */
const removeRepository = (
  { fileSystem, path }: Effect.Success<ReturnType<typeof taskFolderThread>>,
  source: string,
) => fileSystem.rename(path.join(source, ".git"), `${source}-kept.git`);

it.live.each([
  { place: "the one worktree T3 made", slot: "shop", options: { singleWorktree: "made by T3" } },
  {
    place: "the one worktree T3 made, around its src",
    slot: "shop",
    options: { singleWorktree: "made by T3", threadFolder: "src" },
  },
  { place: "a task folder's project", slot: "shop", options: {} },
  { place: "a task folder's project, after a move", slot: "shop", options: { threadFolder: "." } },
  { place: "a task folder's web, after a move", slot: "web", options: { threadFolder: "." } },
  { place: "a task folder's web, from inside", slot: "web", options: { threadFolder: "../web" } },
] as const)(
  "a file rewind refuses a copy in a worktree's place when the project's repository is gone ($place)",
  ({ place, slot, options }) =>
    withThread({ projectIsRepository: true, ...options }, (thread) =>
      Effect.gen(function* () {
        const { path, fileSystem, folders, taskFolder, run, write, read, state } = thread;
        const cwd = folders[slot];
        const folder = "threadFolder" in options && options.threadFolder === "src" ? "src" : "";
        const file = path.join(cwd, folder, "a.txt");
        yield* thread.turn(1, write(file, "1"));
        yield* thread.turn(2, write(file, "2"));
        const source =
          slot === "web"
            ? path.join(path.dirname(taskFolder.projectRoot), "web")
            : taskFolder.projectRoot;
        yield* replaceWorktree(thread, { cwd, source, by: "copy" });
        yield* write(file, "its own");
        yield* write(path.join(cwd, folder, "staged-too.txt"), "staged");
        yield* run(cwd, "add", path.join(folder, "staged-too.txt"));
        yield* write(path.join(cwd, folder, "loose-too.txt"), "loose");
        yield* removeRepository(thread, source);

        const before = yield* repositoryState(thread, cwd);
        // The copy brought T3's snapshots along, so a rewind would find what it asks for.
        assert.include(before.refs, "refs/t3/");
        const records = yield* thread.records;
        const exit = yield* Effect.exit(thread.rewind(1));
        // Compared first, so that a rewind that went ahead shows what it cost.
        assert.deepEqual(yield* repositoryState(thread, cwd), before);
        assert.deepEqual(yield* thread.records, records);
        assert.deepEqual(state.provider, []);
        const failed = yield* Effect.flip(exit);
        const message = CheckpointRollbackService.rollbackFailureClientMessage(failed);
        assert.include(message, `Nothing was rewound. ${cwd} holds a separate Git repository`);
        assert.include(message, `repository at ${source} cannot be found`);
        assert.include(message, "reconnect the original project and its worktree");
        assert.notInclude(message, "Rewind the conversation");

        if (place === "a task folder's project") {
          // On its branch, a task folder puts worktrees back first, and the copy stops that too.
          yield* thread.rewind(1, undefined, false).pipe(Effect.flip);
          assert.deepEqual(yield* repositoryState(thread, cwd), before);
          assert.deepEqual(yield* thread.records, records);
          assert.deepEqual(state.provider, []);

          // What the message says to do works: T3 makes the worktree again once it has the project.
          const kept = `${source}-copy`;
          yield* fileSystem.rename(cwd, kept);
          yield* fileSystem.rename(`${source}-kept.git`, path.join(source, ".git"));
          yield* thread.rewind(1);
          assert.equal(yield* read(file), "1");
          assert.deepEqual((yield* repositoryState(thread, kept)).files, before.files);
          return;
        }
        yield* thread.rewind(1, undefined, false);

        const { files, status, index } = yield* repositoryState(thread, cwd);
        assert.deepEqual(
          { files, status, index },
          { files: before.files, status: before.status, index: before.index },
        );
        assert.deepEqual((yield* thread.recorded).runs, ["completed", "rolled_back"]);
      }),
    ),
);

it.live("a file rewind refuses a clone in a worktree's place when the repository is gone", () =>
  replacedSingleWorktree({ folder: "made by T3", by: "clone" }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, taskFolder, write } = thread;
      yield* write(path.join(folders.shop, "a.txt"), "later work");
      yield* removeRepository(thread, taskFolder.projectRoot);

      yield* assertSingleRefused(thread, 2);
    }),
  ),
);

it.live("rewinds past a copy of a repository that was deleted from the project", () =>
  withThread({ projectIsRepository: false }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, taskFolder, write, read } = thread;
      const [api, web] = [path.join(folders.api, "a.txt"), path.join(folders.web, "a.txt")];
      yield* thread.turn(1, Effect.all([write(api, "1"), write(web, "1")]));
      yield* thread.turn(2, Effect.all([write(api, "2"), write(web, "2")]));
      const source = path.join(taskFolder.projectRoot, "api");
      yield* replaceWorktree(thread, { cwd: folders.api, source, by: "copy" });
      yield* removeRepository(thread, source);
      const before = yield* repositoryState(thread, folders.api);

      yield* thread.rewind(1);

      // T3 lets go of it, so there is nothing of it to restore.
      assert.equal(yield* read(web), "1");
      const { files, status, index } = yield* repositoryState(thread, folders.api);
      assert.deepEqual(
        { files, status, index },
        { files: before.files, status: before.status, index: before.index },
      );
    }),
  ),
);

it.live("rewinds T3's own worktree after its project was moved and Git was told", () =>
  withThread({ projectIsRepository: true, singleWorktree: "made by T3" }, (thread) =>
    Effect.gen(function* () {
      const { path, fileSystem, folders, taskFolder, run, write, read } = thread;
      const file = path.join(folders.shop, "a.txt");
      yield* thread.turn(1, write(file, "1"));
      yield* thread.turn(2, write(file, "2"));
      const moved = `${taskFolder.projectRoot}-moved`;
      yield* fileSystem.rename(taskFolder.projectRoot, moved);
      yield* run(moved, "worktree", "repair", folders.shop);

      yield* thread.rewind(1);

      assert.equal(yield* read(file), "1");
    }),
  ),
);

it.live(
  "a clone in a folder someone chose is rewound though the project's repository is gone",
  () =>
    replacedSingleWorktree({ folder: "chosen", by: "clone" }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, read } = thread;
        yield* removeRepository(thread, taskFolder.projectRoot);

        yield* thread.rewind(2);

        assert.equal(yield* read(path.join(folders.shop, "a.txt")), "its own");
      }),
    ),
);

it.live.each([
  { place: "a plain tracked folder", folder: "docs", options: { projectIsRepository: false } },
  { place: "a plain project's folder", folder: "", options: { projectIsRepository: false } },
  {
    place: "a folder of a worktree",
    folder: "vendor/own",
    options: { projectIsRepository: true, threadFolder: "vendor/own" },
  },
])("rewinds a repository made in a task folder where the project has none ($place)", (made) =>
  withThread(made.options, (thread) =>
    Effect.gen(function* () {
      const { path, folders, taskFolder, run, write, read, state } = thread;
      const docs = path.join(taskFolder.projectRoot, "docs");
      yield* write(path.join(docs, "README.md"), "plain");
      state.trackedFolders = [...state.trackedFolders, { path: docs, name: "docs" }];
      const cwd = path.join(folders.shop, made.folder);
      const file = path.join(cwd, "a.txt");
      yield* write(file, "0");
      yield* run(cwd, "init", "--quiet", "-b", "main");
      yield* thread.turn(1, write(file, "1"));
      yield* thread.turn(2, write(file, "2"));

      yield* thread.rewind(1);

      assert.equal(yield* read(file), "1");
    }),
  ),
);

it.live("rewinds a worktree someone linked after the folder was laid out", () =>
  withThread({ projectIsRepository: true, withoutApi: true }, (thread) =>
    Effect.gen(function* () {
      const { path, folders, taskFolder, run, write, read } = thread;
      const api = path.join(folders.api, "a.txt");
      const source = path.join(taskFolder.projectRoot, "api");
      yield* run(source, "worktree", "add", "--quiet", "-b", "late", folders.api);
      yield* thread.turn(1, write(api, "1"));
      yield* thread.turn(2, write(api, "2"));

      yield* thread.rewind(1);

      assert.equal(yield* read(api), "1");
    }),
  ),
);

it.live.each([{ tracked: false }, { tracked: true }])(
  "rewinds submodules, whose Git directories are their own (tracked by hand: $tracked)",
  ({ tracked }) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, run, write, read, state } = thread;
        const library = path.join(path.dirname(taskFolder.projectRoot), "web");
        const add = (cwd: string, name: string) =>
          run(
            cwd,
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "--quiet",
            library,
            name,
          );
        const source = path.join(taskFolder.projectRoot, "api");
        for (const cwd of [folders.api, source]) {
          yield* add(cwd, "lib");
          yield* add(path.join(cwd, "lib"), "deep");
        }
        if (tracked)
          state.trackedFolders = [
            ...state.trackedFolders,
            { path: path.join(source, "lib"), name: "lib" },
          ];
        const lib = path.join(folders.api, "lib", "a.txt");
        const deep = path.join(folders.api, "lib", "deep", "a.txt");
        yield* thread.turn(1, Effect.all([write(lib, "1"), write(deep, "1")]));
        yield* thread.turn(2, Effect.all([write(lib, "2"), write(deep, "2")]));

        yield* thread.rewind(1);

        assert.deepEqual([yield* read(lib), yield* read(deep)], ["1", "1"]);
      }),
    ),
);

it.live.each([{ by: "copy" as const }, { by: "clone" as const }])(
  "a worktree seen clean says nothing of the $by that took its place before the next turn",
  ({ by }) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, write } = thread;
        const web = path.join(folders.web, "a.txt");
        yield* thread.turn(1, write(web, "1"));
        yield* thread.turn(2, write(web, "2"));
        const source = path.join(taskFolder.projectRoot, "api");
        yield* replaceWorktree(thread, { cwd: folders.api, source, by });

        // Work that was there before the turn is not the turn's.
        yield* thread.turn(3, write(web, "3"));
        assert.isUndefined((yield* thread.recorded).checkpoints.api);
        yield* thread.turn(4, write(path.join(folders.api, "b.txt"), "4"));

        const own = ["README.md", "a.txt", "loose.txt", "staged.txt"];
        assert.deepEqual(yield* snapshotFiles(thread, folders.api, 3), own);
      }),
    ),
);

it.live.each([{ by: "copy" as const }, { by: "clone" as const }])(
  "a worktree seen clean says nothing of the $by that took its place during the turn",
  ({ by }) =>
    withThread({ projectIsRepository: true }, (thread) =>
      Effect.gen(function* () {
        const { path, folders, taskFolder, read, write } = thread;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const web = path.join(folders.web, "a.txt");
        yield* thread.turn(1, write(web, "1"));
        const source = path.join(taskFolder.projectRoot, "api");
        yield* thread.turn(
          2,
          Effect.all([
            write(web, "2"),
            replaceWorktree(thread, { cwd: folders.api, source, by }).pipe(Effect.orDie),
          ]),
        );
        const own = yield* repositoryState(thread, folders.api);
        const requestId = CommandId.make("command:rewind:mid-turn");

        yield* thread.rewind(1, requestId);

        // Nothing says how it was before the turn, so it is left as it is and named.
        const { files, status, index } = yield* repositoryState(thread, folders.api);
        assert.deepEqual(
          { files, status, index },
          { files: own.files, status: own.status, index: own.index },
        );
        assert.equal(yield* read(web), "1");
        assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
          requestId,
          repositories: ["api"],
        });
      }),
    ),
);
