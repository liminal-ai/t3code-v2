/** File rewinds of threads whose folder changed, over real turns, captures and Git. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { makeRollbackAdapter } from "../../testkit/CheckpointFixtures.ts";
import { makeProviderThread } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test" };
const projectId = ProjectId.make("project:moved-thread");
const REFUSED = "Nothing was rewound. This thread changed folder";

interface World {
  /** Holds the project `shop`, its worktrees `one` and `two`, and the database. */
  readonly tmp: string;
  /** What T3 asked of the provider's conversation, in order. */
  readonly rolledBack: Array<number>;
}

/** Finishes each turn at once. A message is a file name and what the turn writes to it. */
const adapterOf = (world: World): ProviderAdapter.ProviderAdapter["Service"] => {
  const base = makeRollbackAdapter({
    instanceId,
    driver,
    onRollbackThread: ({ target }) =>
      Effect.sync(() => void world.rolledBack.push(target.appRunOrdinal)),
  });
  return {
    ...base,
    openSession: Effect.fnUntraced(function* (input) {
      const session = yield* base.openSession(input);
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      return {
        ...session,
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId }) =>
          Effect.map(DateTime.now, (now) =>
            makeProviderThread(threadId, ProviderThreadId.make(`provider:${threadId}`), now, {
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              firstRunOrdinal: null,
              lastRunOrdinal: null,
            }),
          ),
        startTurn: Effect.fnUntraced(
          function* (turn) {
            const fileSystem = yield* FileSystem.FileSystem;
            const [name, contents] = turn.message.text.split("=");
            yield* fileSystem.writeFileString(`${turn.runtimePolicy.cwd}/${name}`, contents!);
            const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            const startedAt = yield* DateTime.now;
            yield* Queue.offerAll(events, [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: { driver, nativeId: providerTurnId, strength: "strong" },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt,
                  completedAt: null,
                },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ]);
          },
          Effect.provide(NodeServices.layer),
          Effect.orDie,
        ),
      };
    }),
  };
};

/** One run of the server. A second one on the same world finds the same database and folders. */
const layerServer = (world: World) => {
  const layerPlatform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
  const layerDatabase = SqlitePersistence.layerFromPath(`${world.tmp}/state.sqlite`).pipe(
    Layer.provide(layerPlatform),
  );
  return Layer.fresh(
    Layer.mergeAll(
      ProviderReplayHarness.layerWithRegistry(
        { name: "moved-thread" },
        ProviderAdapterRegistry.layerFromAdapters([adapterOf(world)]),
        {
          databaseLayer: layerDatabase,
          settings: ProviderReplayHarness.enabledInstanceSettings({ driver, modelSelection }),
        },
      ),
      ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
      layerDatabase,
      layerPlatform,
    ).pipe(Layer.provide(layerPlatform)),
  );
};

const git = Effect.fnUntraced(
  function* (cwd: string, ...args: ReadonlyArray<string>) {
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const identity = ["-c", "user.name=Moved", "-c", "user.email=moved@example.test"];
    return (yield* vcsProcess.run({
      operation: "moved-thread-test",
      command: "git",
      cwd,
      args: [...identity, ...args],
    })).stdout.trim();
  },
  Effect.provide(VcsProcess.layer.pipe(Layer.provide(NodeServices.layer))),
);

let commands = 0;
const commandId = () => CommandId.make(`command:moved-thread:${++commands}`);

const threadOf = (world: World, name: string) => {
  const threadId = ThreadId.make(`thread:${name}`);
  const folder = (place: string) => `${world.tmp}/${place}`;
  const projection = Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.getThreadProjection(threadId),
  );
  type Command = Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0];
  const dispatch = (command: Command) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) => orchestrator.dispatch(command));
  type Projection = Effect.Success<typeof projection>;
  /** Sends `command` and follows the thread's events until its projection is `done`. */
  const dispatchUntil = Effect.fnUntraced(function* (
    command: Command,
    done: (projection: Projection) => boolean,
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { sequence } = yield* orchestrator.dispatch(command);
    yield* orchestrator.streamStoredEventsFrom({ threadId, afterSequence: sequence - 1 }).pipe(
      Stream.mapEffect(() => projection),
      Stream.takeUntil(done),
      Stream.runDrain,
    );
  });
  return {
    threadId,
    projection,
    create: (place: string | null) =>
      dispatch({
        type: "thread.create",
        commandId: commandId(),
        threadId,
        projectId,
        title: name,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: place === null ? null : folder(place),
        createdBy: "user",
        creationSource: "web",
      }),
    /** What Change directory sends for a directory. */
    move: Effect.fnUntraced(function* (place: string) {
      const { thread } = yield* projection;
      yield* dispatch({
        type: "thread.workspace.move",
        commandId: commandId(),
        threadId,
        projectId,
        worktreePath: folder(place),
        expectedProjectId: thread.projectId,
        expectedWorktreePath: thread.worktreePath,
      });
    }),
    /** What the app sends for a rename, a new branch name, and a pick in the branch picker. */
    update: (
      fields: { readonly title?: string; readonly branch?: string; readonly place?: string },
      options: { readonly id?: CommandId; readonly expectedPlace?: string } = {},
    ) => {
      const { place, ...rest } = fields;
      return dispatch({
        type: "thread.metadata.update",
        commandId: options.id ?? commandId(),
        threadId,
        ...rest,
        ...(place === undefined ? {} : { worktreePath: folder(place) }),
        ...(options.expectedPlace === undefined
          ? {}
          : { expectedWorktreePath: folder(options.expectedPlace) }),
      });
    },
    turn: Effect.fnUntraced(function* (text: string) {
      const before = (yield* projection).runs.length;
      yield* dispatchUntil(
        {
          type: "message.dispatch",
          commandId: commandId(),
          threadId,
          messageId: MessageId.make(`message:${commands}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        },
        ({ runs, checkpoints }) =>
          runs.some(
            (run) =>
              run.ordinal === before + 1 &&
              run.status === "completed" &&
              checkpoints.some((checkpoint) => checkpoint.runId === run.id),
          ),
      );
      // The capture settles after it stores its checkpoint, and until then T3 refuses a move.
      const { runs } = yield* projection;
      const run = runs.find(({ ordinal }) => ordinal === before + 1)!;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* outbox
        .awaitSettled(`effect:checkpoint.capture:${run.id}`)
        .pipe(Effect.timeout("10 seconds"));
    }),
    /** Asks for a rewind to the end of turn `ordinal`. Answers with the failure shown, if any. */
    rewind: Effect.fnUntraced(function* (ordinal: number, restoreFiles = true) {
      const { checkpoints } = yield* projection;
      const checkpoint = checkpoints.find((one) => one.ordinalWithinScope === ordinal)!;
      const requestId = commandId();
      const failureIn = ({ thread }: Projection) =>
        thread.rollbackFailure?.requestId === requestId ? thread.rollbackFailure.message : null;
      yield* dispatchUntil(
        {
          type: "checkpoint.rollback",
          commandId: requestId,
          threadId,
          scopeId: checkpoint.scopeId,
          checkpointId: checkpoint.id,
          restoreFiles,
        },
        (after) =>
          failureIn(after) !== null ||
          after.runs.every((run) => run.ordinal <= ordinal || run.status === "rolled_back"),
      );
      return failureIn(yield* projection);
    }),
  };
};

/** The project with two worktrees, each with a file of its own that no turn wrote. */
const withWorld = <A, E, R>(test: (world: World) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-moved-thread-" }),
    );
    const shop = `${tmp}/shop`;
    yield* fileSystem.makeDirectory(shop);
    yield* fileSystem.writeFileString(`${shop}/README.md`, "start\n");
    yield* git(shop, "init", "--quiet", "-b", "main");
    yield* git(shop, "add", ".");
    yield* git(shop, "commit", "--quiet", "-m", "initial");
    for (const name of ["one", "two"]) {
      yield* git(shop, "worktree", "add", "--quiet", "-b", name, `${tmp}/${name}`);
      yield* fileSystem.writeFileString(`${tmp}/${name}/loose.txt`, name);
      yield* fileSystem.writeFileString(`${tmp}/${name}/staged.txt`, name);
      yield* git(`${tmp}/${name}`, "add", "staged.txt");
    }
    const world: World = { tmp, rolledBack: [] };
    return yield* test(world);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const addProject = Effect.fnUntraced(function* (world: World) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make("seed:project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Shop",
      workspaceRoot: `${world.tmp}/shop`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });
});

const withServer = <A, E, R>(test: (world: World) => Effect.Effect<A, E, R>) =>
  withWorld((world) =>
    addProject(world).pipe(Effect.andThen(test(world)), Effect.provide(layerServer(world))),
  );

/** All a rewind could change: both folders with their index, the refs, the provider and the runs. */
const everything = Effect.fnUntraced(function* (world: World, thread: ReturnType<typeof threadOf>) {
  const fileSystem = yield* FileSystem.FileSystem;
  const folders: Record<string, unknown> = {};
  for (const name of ["one", "two"]) {
    const cwd = `${world.tmp}/${name}`;
    const files: Record<string, string> = {};
    for (const file of (yield* fileSystem.readDirectory(cwd)).toSorted())
      if (file !== ".git") files[file] = yield* fileSystem.readFileString(`${cwd}/${file}`);
    folders[name] = { files, index: yield* git(cwd, "ls-files", "--stage") };
  }
  const { runs, checkpoints, providerThreads } = yield* thread.projection;
  const refs = yield* git(`${world.tmp}/shop`, "for-each-ref", "--format=%(refname) %(objectname)");
  return { folders, refs, rolledBack: [...world.rolledBack], runs, checkpoints, providerThreads };
});

const assertRefused = Effect.fnUntraced(function* (
  world: World,
  thread: ReturnType<typeof threadOf>,
  ordinal: number,
) {
  const before = yield* everything(world, thread);
  assert.include(yield* thread.rewind(ordinal), REFUSED);
  assert.deepEqual(yield* everything(world, thread), before);
});

/** The changes of folder T3 marked itself for a thread. */
const folderChanges = Effect.fnUntraced(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly result_sequence: number }>`
    SELECT result_sequence FROM orchestration_command_receipts
    WHERE aggregate_id = ${threadId} AND command_type = 'thread.workspace.changed'
  `;
});

const read = (world: World, file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    fileSystem.readFileString(`${world.tmp}/${file}`).pipe(Effect.orElseSucceed(() => null)),
  );

it.live("a file rewind stops at the last change of directory, and no later", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const thread = threadOf(world, "moved");
      yield* thread.create("one");
      yield* thread.turn("a.txt=1");
      yield* thread.move("two");
      yield* thread.turn("a.txt=2");
      yield* thread.turn("a.txt=3");

      // Back to before the first turn in the new folder, or to the start of the thread.
      yield* assertRefused(world, thread, 1);
      yield* assertRefused(world, thread, 0);

      assert.isNull(yield* thread.rewind(2));
      assert.equal(yield* read(world, "two/a.txt"), "2");
      assert.equal(yield* read(world, "two/loose.txt"), "two");

      // The conversation alone goes back past the change, and leaves the files.
      assert.isNull(yield* thread.rewind(1, false));
      assert.equal(yield* read(world, "two/a.txt"), "2");
      assert.equal(yield* read(world, "one/a.txt"), "1");
    }),
  ),
);

it.live("a file rewind stops where the branch picker changed the folder, and no later", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const thread = threadOf(world, "picked");
      yield* thread.create("one");
      yield* thread.turn("a.txt=1");
      yield* thread.update({ branch: "two", place: "two" });
      yield* thread.turn("a.txt=2");
      yield* thread.turn("a.txt=3");

      yield* assertRefused(world, thread, 1);
      yield* assertRefused(world, thread, 0);

      assert.isNull(yield* thread.rewind(2));
      assert.equal(yield* read(world, "two/a.txt"), "2");
      assert.equal(yield* read(world, "two/loose.txt"), "two");
      assert.isNull(yield* thread.rewind(1, false));
      assert.equal(yield* read(world, "two/a.txt"), "2");
    }),
  ),
);

it.live("an update that leaves the thread in its folder, or is refused, marks no change", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const thread = threadOf(world, "renamed");
      // A launch gives a thread its worktree this way, before the first turn.
      yield* thread.create(null);
      yield* thread.update({ branch: "one", place: "one" });
      yield* thread.turn("a.txt=1");
      yield* thread.turn("a.txt=2");
      yield* thread.update({ title: "Renamed" });
      yield* thread.update({ branch: "refreshed" });
      yield* thread.update({ branch: "one", place: "one" });
      const refused = thread.update({ branch: "two", place: "two" }, { expectedPlace: "two" });
      assert.isTrue(Exit.isFailure(yield* Effect.exit(refused)));

      assert.lengthOf(yield* folderChanges(thread.threadId), 1);
      assert.isNull(yield* thread.rewind(1));
      assert.equal(yield* read(world, "one/a.txt"), "1");
      assert.isNull(yield* thread.rewind(0));
      assert.isNull(yield* read(world, "one/a.txt"));
    }),
  ),
);

it.live("a change of folder is marked once, beside the receipt of the command that made it", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const thread = threadOf(world, "once");
      yield* thread.create("one");
      yield* thread.turn("a.txt=1");
      const id = commandId();
      const first = yield* thread.update({ branch: "two", place: "two" }, { id });
      const again = yield* thread.update({ branch: "two", place: "two" }, { id });
      assert.isTrue(again.replayed);
      assert.equal(again.sequence, first.sequence);

      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const own = Option.getOrThrow(yield* receipts.getByCommandId(id));
      assert.deepEqual(
        [own.commandType, own.status, own.resultSequence],
        ["thread.metadata.update", "accepted", first.sequence],
      );
      assert.deepEqual(
        (yield* folderChanges(thread.threadId)).map((change) => change.result_sequence),
        [first.sequence],
      );
      // Change directory's own receipt says it already.
      yield* thread.move("one");
      assert.lengthOf(yield* folderChanges(thread.threadId), 1);
    }),
  ),
);

it.live("moving away and back does not bring the turns before it back", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const thread = threadOf(world, "away-and-back");
      yield* thread.create("one");
      yield* thread.turn("a.txt=1");
      yield* thread.move("two");
      yield* thread.turn("a.txt=2");
      yield* thread.move("one");
      yield* thread.turn("a.txt=3");
      yield* thread.turn("a.txt=4");

      yield* assertRefused(world, thread, 1);
      yield* assertRefused(world, thread, 2);

      assert.isNull(yield* thread.rewind(3));
      assert.equal(yield* read(world, "one/a.txt"), "3");
      assert.equal(yield* read(world, "one/loose.txt"), "one");
    }),
  ),
);

it.live("the thread's start keeps the folder of its first turn, even one rewound since", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const thread = threadOf(world, "start");
      yield* thread.create("one");
      yield* thread.turn("a.txt=1");
      yield* thread.turn("a.txt=2");
      assert.isNull(yield* thread.rewind(0));
      assert.isNull(yield* read(world, "one/a.txt"));
      yield* thread.move("two");
      // This turn's baseline takes the place of turn 2's snapshot. The one before turn 1 stays.
      yield* thread.turn("a.txt=3");
      const { runs } = yield* thread.projection;
      assert.deepEqual(
        runs.map((run) => run.status),
        ["rolled_back", "rolled_back", "completed"],
      );

      yield* assertRefused(world, thread, 0);
    }),
  ),
);

it.live("a move before the first turn, a refused one and another thread's change nothing", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const other = threadOf(world, "other");
      const thread = threadOf(world, "settled");
      yield* thread.create("one");
      yield* thread.move("two");
      yield* thread.turn("a.txt=1");
      yield* thread.turn("a.txt=2");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(thread.move("nowhere"))));
      yield* other.create("shop");
      yield* other.move("one");

      assert.isNull(yield* thread.rewind(1));
      assert.equal(yield* read(world, "two/a.txt"), "1");
      assert.isNull(yield* thread.rewind(0));
      assert.isNull(yield* read(world, "two/a.txt"));
      assert.equal(yield* read(world, "two/loose.txt"), "two");
    }),
  ),
);

it.live.each([
  { by: "Change directory", change: "move" as const },
  { by: "the branch picker", change: "update" as const },
])("a pruned log and a restart keep the last change of folder, by $by", ({ change }) =>
  withWorld((world) =>
    Effect.gen(function* () {
      const thread = threadOf(world, "pruned");
      yield* Effect.gen(function* () {
        yield* addProject(world);
        yield* thread.create("one");
        yield* thread.turn("a.txt=1");
        yield* change === "move"
          ? thread.move("two")
          : thread.update({ branch: "two", place: "two" });
        yield* thread.turn("a.txt=2");
        yield* thread.turn("a.txt=3");
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        // The first pass marks the log's end. A pass prunes up to a mark that is a day old.
        yield* maintenance.pruneEventStore();
        yield* sql`
          UPDATE orchestration_v2_projection_metadata SET updated_at = '2020-01-01T00:00:00.000Z'
          WHERE projection_name = 'event-log-prune-mark'
        `;
        const { deletedEventCount } = yield* maintenance.pruneEventStore();
        assert.isAbove(deletedEventCount, 0);
        const left = yield* sql<{ readonly event_type: string }>`
          SELECT event_type FROM orchestration_events WHERE stream_id = ${thread.threadId}
        `;
        assert.notInclude(
          left.map((event) => event.event_type),
          "checkpoint-scope.created",
        );
      }).pipe(Effect.provide(layerServer(world)));

      yield* Effect.gen(function* () {
        yield* assertRefused(world, thread, 1);
        assert.isNull(yield* thread.rewind(2));
        assert.equal(yield* read(world, "two/a.txt"), "2");
      }).pipe(Effect.provide(layerServer(world)));
    }),
  ),
);

it.live("a turn whose start is not recorded is taken to be from before a move", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const [moved, stayed] = [threadOf(world, "moved"), threadOf(world, "stayed")];
      yield* moved.create("one");
      yield* moved.move("two");
      yield* stayed.create("one");
      for (const thread of [moved, stayed]) {
        yield* thread.turn("a.txt=1");
        yield* thread.turn("a.txt=2");
      }
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        DELETE FROM orchestration_events
        WHERE event_type = 'run.updated' AND json_extract(payload_json, '$.status') = 'running'
      `;

      yield* assertRefused(world, moved, 1);
      assert.isNull(yield* stayed.rewind(1));
      assert.equal(yield* read(world, "one/a.txt"), "1");
    }),
  ),
);

it.live("a rewind that committed before a move still settles when it runs again", () =>
  withServer((world) =>
    Effect.gen(function* () {
      const thread = threadOf(world, "replayed");
      yield* thread.create("one");
      yield* thread.turn("a.txt=1");
      yield* thread.turn("a.txt=2");
      assert.isNull(yield* thread.rewind(1));
      yield* thread.move("two");
      const sql = yield* SqlClient.SqlClient;
      // The server died after the rewind committed and before its effect settled.
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'pending', lease_owner = NULL, completed_at = NULL
        WHERE thread_id = ${thread.threadId} AND effect_type = 'provider-thread.rollback'
      `;
      const { folders, rolledBack } = yield* everything(world, thread);

      yield* worker.drain();

      const [effect] = yield* sql<{ readonly effect_id: string; readonly status: string }>`
        SELECT effect_id, status FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${thread.threadId} AND effect_type = 'provider-thread.rollback'
      `;
      yield* outbox.awaitSettled(effect!.effect_id);
      const after = yield* everything(world, thread);
      assert.deepEqual([after.folders, after.rolledBack], [folders, rolledBack]);
      assert.isNotOk((yield* thread.projection).thread.rollbackFailure);
    }),
  ),
);
